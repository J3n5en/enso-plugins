// swarm_wait and the stall check, against AGY's semantics:
//   - mentionsOnly only decides what wakes you; the wake hands back every post
//     after since, so nothing addressed to nobody is lost on the way.
//   - a timeout never moves since; you have not read what came after it.
//   - "@name" counts when the characters around it are not ASCII name runes,
//     so Chinese text may touch it ("请@worker回答") and email stays out.
//   - "@shard" calls on every "shard-<n>", as in board/mentions.go.
//   - who wakes, the pane's "→ @name" chips and the pane's highlight agree.
//   - "@#channel" wakes the members the pane marks, through the same rule.
//   - a member never gets a post from a channel it cannot see.
//   - the hover title lists every member a token calls on (shard and shard-1).
//   - a [stall] post is not repeated within 15 minutes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const dataDir = mkdtempSync(join(tmpdir(), 'enso-swarm-wait-'));
const tools = new Map();
const methods = new Map();
const schedules = new Map();
const handlers = new Map();
const enso = {
  pluginId: 'enso.swarm',
  dataDir,
  tools: { register: (name, fn) => tools.set(name, fn) },
  renderer: { handle: (name, fn) => methods.set(name, fn) },
  schedules: { register: (id, fn) => schedules.set(id, fn) },
  commands: { register() {} },
  session: {
    inject: async () => {},
    list: async () => ({ sessions: [] }),
    status: async () => ({ state: 'idle' }),
    focusSubagent: async () => {},
    focus: async () => {},
    openChildRun: async () => {},
  },
  ui: { view: { emit() {}, open: async () => {}, close() {} }, notify() {} },
  fs: { readText: async () => '', writeText: async () => {} },
  config: { get: () => undefined },
  events: { on: (event, fn) => handlers.set(event, fn) },
};

const { activate, deactivate } = await import('../main.mjs');
await activate(enso);
test.after(() => {
  deactivate();
  rmSync(dataDir, { recursive: true, force: true });
});

const call = (name, args, ctx) => tools.get(name)(args, ctx);
const swarmDir = (lead) =>
  join(dataDir, 'state', 'brain', createHash('sha256').update(lead).digest('hex').slice(0, 32), '.system_generated', 'swarm');
const roster = (lead) => JSON.parse(readFileSync(join(swarmDir(lead), 'members.json'), 'utf8'));
const board = (lead) =>
  readFileSync(join(swarmDir(lead), 'board.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

/** Opens a swarm led by `lead` with bound workers; returns each member's ctx. */
async function swarmWith(lead, names) {
  const ctx = { coordinator: { sessionId: lead } };
  await call('swarm', { action: 'open', title: lead }, ctx.coordinator);
  for (const name of names) {
    await call('swarm', { action: 'add', name, brief: `Brief for ${name}.` }, ctx.coordinator);
    ctx[name] = { sessionId: lead, agent: { kind: 'coworker', sessionId: `${lead}::cw-${name}`, name } };
    const bound = await call('swarm', { action: 'bind', key: roster(lead).members[name].key }, ctx[name]);
    assert.match(bound.content, new RegExp(`Bound as ${name}`));
  }
  return ctx;
}
const post = async (text, ctx, channel) => {
  const out = await call('swarm_post', channel ? { text, channel } : { text }, ctx);
  return Number(/#(\d+)/.exec(out.content)[1]);
};
/** Appends a board line the way the CLI does: next seq, then the fields. */
function rawLine(lead, msg) {
  const last = board(lead).at(-1);
  const seq = (last ? Number(last.seq) || 0 : 0) + 1;
  appendFileSync(
    join(swarmDir(lead), 'board.jsonl'),
    `${JSON.stringify({ seq, time: new Date().toISOString(), ...msg })}\n`
  );
  return seq;
}
/** A member's stored channel set, as subscribe controls leave it. */
function subscribe(lead, name, channels) {
  const file = join(swarmDir(lead), 'members.json');
  const roster = JSON.parse(readFileSync(file, 'utf8'));
  roster.members[name].channels = channels;
  writeFileSync(file, `${JSON.stringify(roster, null, 2)}\n`);
}
const seqsIn = (content) => [...content.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]));

const lead = 'wait-coordinator';
const crew = ['worker', 'receipts', 'shard', 'shard-1', 'shard-2'];
const m = await swarmWith(lead, crew);

test('a mention wakes the waiter with every post after since, not just the mention', async () => {
  const since = board(lead).at(-1).seq;
  const result = await post('receipts: 3 of 4 files checked, nobody addressed', m.receipts);
  const ping = await post('@worker see the post above', m.coordinator);

  const out = await call('swarm_wait', { since, mentionsOnly: true, timeoutSec: 5 }, m.worker);
  assert.deepEqual(seqsIn(out.content), [result, ping], out.content);
});

test('a timeout keeps since where it was and says what is still unread', async () => {
  const since = board(lead).at(-1).seq;
  const first = await post('unaddressed progress note', m.receipts);
  const head = await post('another unaddressed note', m.coordinator);

  const out = await call('swarm_wait', { since, mentionsOnly: true, timeoutSec: 1 }, m.worker);
  assert.deepEqual(seqsIn(out.content), [], 'nothing addressed the waiter, so nothing is handed back');
  assert.ok(out.content.includes(`since:${since}`), out.content);
  assert.ok(!out.content.includes(`since:${head}`), `must not steer the waiter past #${first}: ${out.content}`);
  assert.ok(out.content.includes(`#${since}`), out.content);

  // Waiting again from the same since still finds the posts once someone calls.
  const ping = await post('@worker now it is for you', m.coordinator);
  const woke = await call('swarm_wait', { since, mentionsOnly: true, timeoutSec: 5 }, m.worker);
  assert.deepEqual(seqsIn(woke.content), [first, head, ping], woke.content);
});

test('a plain timeout with nothing new keeps since too', async () => {
  const since = board(lead).at(-1).seq;
  const out = await call('swarm_wait', { since, timeoutSec: 1 }, m.worker);
  assert.ok(out.content.includes(`since:${since}`), out.content);
});

/** Who actually wakes: every member waits, mentionsOnly, right before the post. */
async function woken(text) {
  const since = board(lead).at(-1).seq;
  const seq = await post(text, m.coordinator);
  const outs = await Promise.all(
    crew.map((name) => call('swarm_wait', { since, mentionsOnly: true, timeoutSec: 1 }, m[name]))
  );
  return { seq, names: crew.filter((_, i) => seqsIn(outs[i].content).length > 0) };
}

/** The pane's payload for a conversation: what the sidebar renders from. */
async function payload(ctx = m.coordinator) {
  const res = await methods.get('api')({ url: '/api/swarm?tail=200' }, ctx);
  return JSON.parse(res.text);
}

/** The "→ @name" chips: the pane's /api/swarm payload for that post. */
async function chips(seq) {
  const msg = (await payload()).messages.find((x) => x.seq === seq);
  assert.ok(msg, `the pane has #${seq}`);
  return (msg.all ? [...crew] : [...msg.mentions]).sort();
}

/**
 * The highlight: app.js's own MENTION_RE run over the escaped text, resolved
 * through the payload's mention index, which is also what its hover title
 * prints (mentionIndex in channels.mjs).
 */
const appJs = readFileSync(join(dirname(new URL(import.meta.url).pathname), '..', 'swarm_board', 'app.js'), 'utf8');
const MENTION_RE = new Function(`return ${/const MENTION_RE = (\/.+\/[a-z]*);/.exec(appJs)[1]}`)();
function highlighted(text, index) {
  const esc = String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const out = new Set();
  for (const [, , name] of esc.matchAll(MENTION_RE)) {
    const lower = name.toLowerCase();
    if (lower === 'all') crew.forEach((n) => out.add(n));
    else for (const n of index[lower] || []) out.add(n);
  }
  return [...out].sort();
}

/** app.js's hover-title builder, evaled from its own source (marker block). */
const tipBlock = /\/\/ <mention-tip>\n([\s\S]*?)\/\/ <\/mention-tip>/.exec(appJs);
const mentionTip = tipBlock
  ? new Function(`${tipBlock[1]}return mentionTip;`)()
  : () => assert.fail('app.js has no <mention-tip> block');

const CASES = [
  ['请@worker回答', ['worker']],
  ['@worker和@receipts一起看', ['receipts', 'worker']],
  ['@worker和@receipts', ['receipts', 'worker']],
  ['（@worker）', ['worker']],
  ['@worker，看一下', ['worker']],
  ['done @worker.', ['worker']],
  ['@WORKER: ping', ['worker']],
  ['@worker', ['worker']],
  ['mail foo@worker.com', []],
  ['@workers please', []],
  ['@worker-2 please', []],
  ['@worker_x please', []],
  ['请@shard看一下', ['shard', 'shard-1', 'shard-2']],
  ['@shard-2 only', ['shard-2']],
  ['@shard-3 nobody', []],
  ['a@shard.io', []],
  ['请@all收尾', [...crew].sort()],
];

for (const [text, expected] of CASES) {
  test(`"${text}" calls on ${expected.join(', ') || 'nobody'}, the same in wake, chips and highlight`, async () => {
    const { seq, names } = await woken(text);
    const { mentionTargets } = await payload();
    assert.deepEqual([...names].sort(), expected, 'who wakes');
    assert.deepEqual(await chips(seq), expected, 'pane chips');
    assert.deepEqual(highlighted(text, mentionTargets), expected, 'pane highlight');
  });
}

test('the hover title lists every member a token calls on, shard and shard-1 alike', async () => {
  const { mentionTargets } = await payload();
  assert.deepEqual(mentionTargets.shard, ['shard', 'shard-1', 'shard-2'], 'the prefix names the whole group');
  assert.deepEqual(mentionTargets['shard-1'], ['shard-1'], 'a numbered shard is never folded back into its prefix');
  assert.equal(mentionTip(mentionTargets.shard, () => ''), 'shard, shard-1, shard-2');
  assert.equal(mentionTip(mentionTargets['shard-1'], () => 'working'), 'shard-1 · working');
  assert.deepEqual(mentionTargets.worker, ['worker']);
  assert.equal(mentionTargets.nobody, undefined);
});

/** app.js's own highlightMentions, evaled from its source with the pane state it reads. */
const highlightSrc = /\n([ \t]*const MENTION_RE = [\s\S]*?)\/\/ <\/mention-tip>/.exec(appJs)[1];
const escHtml = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
function paneHighlight(html, snap) {
  const make = new Function(
    'state', 'memberByLower', 'statusLabel', 'esc', 'hasChannels', 'swarmChannels',
    `${highlightSrc}\nreturn highlightMentions;`
  );
  return make({ snap }, () => null, (s) => s, escHtml, () => false, () => [])(html);
}

test('a word every object answers to (@constructor) is no member: the pane leaves it plain', async () => {
  const snap = await payload();
  const html = 'JSDoc 的 <code>@constructor</code> 和 @__proto__ 不是成员，@shard-1 才是';
  let out;
  assert.doesNotThrow(() => { out = paneHighlight(html, snap); });
  assert.ok(out.includes('<code>@constructor</code>'), out);
  assert.ok(out.includes('@__proto__ '), out);
  assert.ok(out.includes('<span class="mention" title="shard-1">@shard-1</span>'), out);
});

test('a swarm that never created a channel hands every post to everyone, as the pane shows it', async () => {
  const legacyLead = 'legacy-coordinator';
  const legacy = await swarmWith(legacyLead, ['plain']);
  const since = board(legacyLead).at(-1).seq;
  const seq = await post('tagged #ops before any channel exists', legacy.coordinator, 'ops');

  assert.equal((await payload(legacy.coordinator)).channels, undefined, 'the pane has no channels, so everyone sees it');
  assert.deepEqual(seqsIn((await call('swarm_read', { since }, legacy.plain)).content), [seq], 'swarm_read');
  assert.deepEqual(seqsIn((await call('swarm_wait', { since, timeoutSec: 1 }, legacy.plain)).content), [seq], 'swarm_wait');
});

// #ops exists from this line on; secops holds it, walker holds every channel
// ("*"), reader holds none of them.
const chanLead = 'channel-coordinator';
const chanCrew = ['secops', 'reader', 'walker'];
const c = await swarmWith(chanLead, chanCrew);
rawLine(chanLead, { agent: 'coordinator', text: '', control: { op: 'create', channel: 'ops', topic: '' } });
subscribe(chanLead, 'secops', ['ops']);
subscribe(chanLead, 'walker', ['*']);

test('"@#channel" wakes every member the pane chips, and only those', async () => {
  const since = board(chanLead).at(-1).seq;
  const seq = await post('@#ops stand-up in ten', c.coordinator);
  const outs = await Promise.all(
    chanCrew.map((name) => call('swarm_wait', { since, mentionsOnly: true, timeoutSec: 1 }, c[name]))
  );
  const woke = chanCrew.filter((_, i) => seqsIn(outs[i].content).length > 0).sort();
  assert.deepEqual(woke, ['secops', 'walker'], 'the members whose set holds #ops');
  const msg = (await payload(c.coordinator)).messages.find((x) => x.seq === seq);
  assert.deepEqual([...msg.channel_mentions], ['ops']);
  assert.deepEqual([...msg.via_channel].sort(), ['secops', 'walker'], 'the pane marks the same members');
});

test('a post in a channel a member cannot see never wakes it and never comes back', async () => {
  const since = board(chanLead).at(-1).seq;
  const seq = await post('@#ops only subscribers read this', c.coordinator, 'ops');

  const quiet = await call('swarm_wait', { since, timeoutSec: 1 }, c.reader);
  assert.deepEqual(seqsIn(quiet.content), [], 'reader does not get it, even with mentionsOnly off');
  assert.ok(quiet.content.includes(`No new posts after #${since}`), quiet.content);
  assert.deepEqual(seqsIn((await call('swarm_read', { since }, c.reader)).content), [], 'swarm_read hides it too');

  assert.deepEqual(seqsIn((await call('swarm_wait', { since, timeoutSec: 1 }, c.secops)).content), [seq], 'a holder gets it');
  assert.deepEqual(
    seqsIn((await call('swarm_wait', { since, mentionsOnly: true, timeoutSec: 1 }, c.secops)).content),
    [seq],
    '"@#ops" is what calls on it'
  );
});

test('the stall check does not repeat itself within 15 minutes', async () => {
  const stalled = 'stall-coordinator';
  const s = await swarmWith(stalled, ['solo']);
  await post('solo: done with my part', s.solo);
  handlers.get('agent_end')({}, s.solo);

  // The board went quiet 11 minutes ago, which is what the check waits for.
  const age = () => {
    const old = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    const lines = board(stalled).map((msg) => JSON.stringify({ ...msg, time: old }));
    writeFileSync(join(swarmDir(stalled), 'board.jsonl'), `${lines.join('\n')}\n`);
  };
  const stalls = () => board(stalled).filter((msg) => msg.agent === 'monitor').length;

  age();
  await schedules.get('stall-check')();
  assert.equal(stalls(), 1, 'a quiet board with everyone waiting is a stall');
  assert.ok(Number.isFinite(roster(stalled).stall?.at), 'the nudge is recorded');

  age();
  await schedules.get('stall-check')();
  assert.equal(stalls(), 1, 'the same stall is not posted again inside 15 minutes');

  const r = roster(stalled);
  r.stall.at = Date.now() - 16 * 60 * 1000;
  writeFileSync(join(swarmDir(stalled), 'members.json'), JSON.stringify(r));
  age();
  await schedules.get('stall-check')();
  assert.equal(stalls(), 2, 'after 15 minutes it may nudge again');
});

/** Rewinds every board line's timestamp, the way a lull looks to the check. */
function ageBoard(lead, ageMs) {
  const old = new Date(Date.now() - ageMs).toISOString();
  const lines = board(lead).map((msg) => JSON.stringify({ ...msg, time: old }));
  writeFileSync(join(swarmDir(lead), 'board.jsonl'), `${lines.join('\n')}\n`);
}

/** Rewinds the last nudge's clock so the 15-minute repeat wait has elapsed. */
function repeatSoon(lead) {
  const file = join(swarmDir(lead), 'members.json');
  const r = JSON.parse(readFileSync(file, 'utf8'));
  r.stall.at = Date.now() - 16 * 60 * 1000;
  writeFileSync(file, JSON.stringify(r));
}

test('the monitor own posts are not activity and do not reset the quiet clock', async () => {
  const stalled = 'stall-monitor-ignore';
  const s = await swarmWith(stalled, ['solo']);
  const workerPost = await post('solo: done with my part', s.solo);
  handlers.get('agent_end')({}, s.solo);
  ageBoard(stalled, 11 * 60 * 1000);
  const monitors = () => board(stalled).filter((msg) => msg.agent === 'monitor');

  await schedules.get('stall-check')();
  assert.equal(monitors().length, 1);
  assert.match(monitors()[0].text, new RegExp(`since #${workerPost}\\b`), 'head is the last non-monitor post');

  // The monitor's fresh post is not quiet activity: age only its own record.
  repeatSoon(stalled);
  await schedules.get('stall-check')();
  assert.equal(monitors().length, 2, 'the fresh monitor post does not make the board look active');
  assert.match(monitors()[1].text, new RegExp(`since #${workerPost}\\b`), 'still the non-monitor head');
  assert.ok(!monitors()[1].text.includes(`#${monitors()[0].seq}`), 'never cites the monitor post seq');
});

test('the stall check stops after three reminders for the same stall', async () => {
  const stalled = 'stall-cap';
  const s = await swarmWith(stalled, ['solo']);
  const workerPost = await post('solo: finished', s.solo);
  handlers.get('agent_end')({}, s.solo);
  ageBoard(stalled, 11 * 60 * 1000);
  const monitors = () => board(stalled).filter((msg) => msg.agent === 'monitor').length;

  await schedules.get('stall-check')();
  assert.equal(monitors(), 1, 'first reminder');
  for (const [reminder, reasoning] of [[2, 'second'], [3, 'third']]) {
    repeatSoon(stalled);
    ageBoard(stalled, 11 * 60 * 1000);
    await schedules.get('stall-check')();
    assert.equal(monitors(), reminder, `${reasoning} reminder after 15 minutes`);
  }
  assert.equal(roster(stalled).stall.count, 3);
  assert.equal(roster(stalled).stall.seq, workerPost);

  repeatSoon(stalled);
  ageBoard(stalled, 11 * 60 * 1000);
  await schedules.get('stall-check')();
  assert.equal(monitors(), 3, 'a fourth reminder for the same stall is never posted');
  const r = roster(stalled);
  r.stall.at = Date.now() - 24 * 60 * 60 * 1000;
  writeFileSync(join(swarmDir(stalled), 'members.json'), JSON.stringify(r));
  ageBoard(stalled, 11 * 60 * 1000);
  await schedules.get('stall-check')();
  assert.equal(monitors(), 3, 'no reminder no matter how long the same stall lasts');
});

test('a new non-monitor post after a capped stall re-arms the stall check', async () => {
  const stalled = 'stall-rearm';
  const s = await swarmWith(stalled, ['solo']);
  await post('solo: finished', s.solo);
  handlers.get('agent_end')({}, s.solo);
  ageBoard(stalled, 11 * 60 * 1000);
  const monitors = () => board(stalled).filter((msg) => msg.agent === 'monitor').length;

  await schedules.get('stall-check')();
  for (let i = 0; i < 2; i++) {
    repeatSoon(stalled);
    ageBoard(stalled, 11 * 60 * 1000);
    await schedules.get('stall-check')();
  }
  assert.equal(monitors(), 3);
  repeatSoon(stalled);
  ageBoard(stalled, 11 * 60 * 1000);
  await schedules.get('stall-check')();
  assert.equal(monitors(), 3, 'capped for the old head');

  const next = await post('@solo next piece of work', s.coordinator);
  ageBoard(stalled, 11 * 60 * 1000);
  await schedules.get('stall-check')();
  assert.equal(monitors(), 4, 'the new head is a new stall episode');
  const r = roster(stalled);
  assert.equal(r.stall.count, 1, 'the reminder count starts over');
  assert.equal(r.stall.seq, next);
});

test('a worker working again re-arms the stall check', async () => {
  const stalled = 'stall-working-rearm';
  const s = await swarmWith(stalled, ['solo']);
  await post('solo: finished', s.solo);
  handlers.get('agent_end')({}, s.solo);
  ageBoard(stalled, 11 * 60 * 1000);
  const monitors = () => board(stalled).filter((msg) => msg.agent === 'monitor').length;

  await schedules.get('stall-check')();
  for (let i = 0; i < 2; i++) {
    repeatSoon(stalled);
    ageBoard(stalled, 11 * 60 * 1000);
    await schedules.get('stall-check')();
  }
  assert.equal(monitors(), 3);
  repeatSoon(stalled);
  ageBoard(stalled, 11 * 60 * 1000);
  await schedules.get('stall-check')();
  assert.equal(monitors(), 3, 'capped for the current stall');

  // Real work, not a board post: the member is working again.
  handlers.get('agent_start')({}, s.solo);
  const memberConv = roster(stalled).members.solo.conversation_id;
  const logDir = join(dataDir, 'state', 'brain', memberConv, '.system_generated', 'logs');
  mkdirSync(logDir, { recursive: true });
  writeFileSync(
    join(logDir, 'transcript.jsonl'),
    `${JSON.stringify({
      step_index: Date.now(),
      type: 'PLANNER_RESPONSE',
      status: 'RUNNING',
      tool_calls: [{ name: 'bash', args: { toolSummary: 'run the tests' } }],
    })}\n`
  );
  await schedules.get('stall-check')();
  assert.ok(!roster(stalled).stall, 'working again clears the old stall record');

  handlers.get('agent_end')({}, s.solo);
  ageBoard(stalled, 11 * 60 * 1000);
  await schedules.get('stall-check')();
  assert.equal(monitors(), 4, 'the next quiet spell nudges once');
  assert.equal(roster(stalled).stall.count, 1);
});
