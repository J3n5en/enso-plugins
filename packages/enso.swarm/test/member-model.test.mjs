// The Members tab shows which model each member runs on, the way AGY's does:
// "<model> · #<last post>" on the right of every row, retired rows included.
// These tests drive the real plugin against a fake host, then render the real
// pane (hive.js) from the sidecar's /api/swarm snapshot and read the rows.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const dataDir = mkdtempSync(join(tmpdir(), 'enso-swarm-model-'));
const tools = new Map();
const methods = new Map();
const handlers = new Map();
const enso = {
  pluginId: 'enso.swarm',
  dataDir,
  tools: { register: (name, fn) => tools.set(name, fn) },
  renderer: { handle: (name, fn) => methods.set(name, fn) },
  schedules: { register() {} },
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

const board = join(dirname(new URL(import.meta.url).pathname), '..', 'swarm_board');
const call = (name, args, ctx) => tools.get(name)(args, ctx);
const roster = (lead) =>
  JSON.parse(
    readFileSync(
      join(dataDir, 'state', 'brain', createHash('sha256').update(lead).digest('hex').slice(0, 32), '.system_generated', 'swarm', 'members.json'),
      'utf8'
    )
  );
/** Host events as the host delivers them: a child's carry ctx.agent, the lead's do not. */
const fire = (event, data, lead, child) => {
  const fn = handlers.get(event);
  if (fn) fn(data, child ? { sessionId: lead, agent: child } : { sessionId: lead });
};
const spawned = (lead, args, content = '{"agentId":"a1","runId":"r1","mode":"coworker","status":"running"}') =>
  fire('tool_result', {
    toolCallId: `spawn-${args.name}`,
    toolName: 'subagent',
    input: { operation: 'spawn', mode: 'coworker', agent_type: 'swarm:worker', prompt: 'brief', ...args },
    content,
    isError: false,
  }, lead);

async function swarmWith(lead, names) {
  await call('swarm', { action: 'open', title: lead }, { sessionId: lead });
  const kids = {};
  for (const name of names) {
    await call('swarm', { action: 'add', name, brief: `Brief for ${name}.` }, { sessionId: lead });
    kids[name] = { kind: 'coworker', sessionId: `${lead}::cw-${name}`, name };
  }
  return kids;
}
async function bindAndPost(lead, child) {
  const ctx = { sessionId: lead, agent: child };
  await call('swarm', { action: 'bind', key: roster(lead).members[child.name].key }, ctx);
  await call('swarm_post', { text: `@coordinator ${child.name} reporting` }, ctx);
}
const snapshot = async (lead) =>
  JSON.parse((await methods.get('api')({ url: '/api/swarm' }, { sessionId: lead })).text);

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/**
 * The Members tab as the user sees it: hive.js renders the snapshot and the
 * Retired section is opened with its own toggle.
 */
function membersTabRoot(snap) {
  const buttons = [];
  const node = () => {
    const el = {
      html: '',
      dataset: {},
      isConnected: true,
      parentNode: null,
      className: '',
      classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
      closest: () => null,
      contains: () => false,
      appendChild(child) { child.parentNode = el; el.child = child; return child; },
      querySelector: () => null,
      querySelectorAll(sel) {
        if (sel !== '[data-o2]') return [];
        return [...el.html.matchAll(/data-o2="([^"]+)"/g)].map((m) => {
          const b = { dataset: { o2: m[1] }, onclick: null };
          buttons.push(b);
          return b;
        });
      },
    };
    Object.defineProperty(el, 'innerHTML', { get: () => el.html, set: (v) => { el.html = String(v); } });
    return el;
  };
  const sandbox = {
    console,
    document: { createElement: node, querySelector: () => null, querySelectorAll: () => [], activeElement: null },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 0,
    matchMedia: () => ({ matches: true }),
    addEventListener() {},
    removeEventListener() {},
    URL,
    URLSearchParams,
    location: { search: '', hash: '', href: 'about:blank' },
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(join(board, 'hive.js'), 'utf8'), sandbox);
  const host = node();
  sandbox.SwarmHive.update(snap, host, { view: 'cards' });
  const root = host.child;
  assert.ok(root && root.html, 'the Members tab rendered');
  const toggle = buttons.find((b) => b.dataset.o2 === 'mRetired');
  if (toggle) toggle.onclick({ stopPropagation() {} });
  return { host: root, buttons };
}

/** Each row read back as {meta, role, html}: "<model> · #<seq>" on the right, the label beside the name. */
function rows(snap) {
  const { host } = membersTabRoot(snap);
  const out = {};
  for (const m of host.html.matchAll(/<article class="o2-mrow[^"]*"\s+data-open-member="([^"]+)"[\s\S]*?<\/article>/g)) {
    const meta = /<span class="o2-mts">([^<]*)<\/span>/.exec(m[0]);
    const role = /<span class="o2-mstat[^"]*">([^<]*)<\/span>/.exec(m[0]);
    out[m[1]] = { meta: meta ? decode(meta[1]) : '', role: role ? decode(role[1]) : '', html: m[0] };
  }
  return out;
}

const i18n = (() => {
  const sandbox = { window: {}, document: {}, NodeFilter: {}, MutationObserver: function () {} };
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(join(board, 'i18n.js'), 'utf8'), sandbox);
  return sandbox.window.__swarmZh;
})();

test('every member row names its model, the coordinator and retired members included', async () => {
  const lead = 'model-lead';
  const kids = await swarmWith(lead, ['picked', 'switched', 'reported', 'gone']);
  // The coordinator picks a model on spawn; the host's receipt is the proof it ran.
  spawned(lead, { name: 'picked', model: 'magpie/grok/grok-4.7' });
  for (const kid of Object.values(kids)) await bindAndPost(lead, kid);
  // A session that switches models says so with model_select (lead and child alike).
  fire('model_select', { provider: 'anthropic', modelId: 'claude-opus-5-5', source: 'set' }, lead);
  fire('model_select', { provider: 'openai', modelId: 'gpt-6', source: 'set' }, lead, kids.switched);
  // A turn that starts with its model named on agent_start.
  fire('agent_start', { model: { provider: 'google', modelId: 'gemini-4-neon' } }, lead, kids.reported);
  fire('agent_start', { model: { provider: 'google', modelId: 'gemini-4-neon' } }, lead, kids.gone);
  await call('swarm', { action: 'kill', name: 'gone' }, { sessionId: lead });

  const r = rows(await snapshot(lead));
  assert.match(r.coordinator.meta, /^claude-opus-5-5 · #\d+$/, `coordinator: ${r.coordinator.meta}`);
  assert.match(r.picked.meta, /^grok-4\.7 · #\d+$/, `picked: ${r.picked.meta}`);
  assert.match(r.switched.meta, /^gpt-6 · #\d+$/, `switched: ${r.switched.meta}`);
  assert.match(r.reported.meta, /^gemini-4-neon · #\d+$/, `reported: ${r.reported.meta}`);
  assert.ok(r.gone, 'the retired member is listed once Retired is opened');
  assert.match(r.gone.html, /retired/);
  assert.match(r.gone.meta, /^gemini-4-neon · #\d+$/, `retired: ${r.gone.meta}`);
});

test('a member whose model is unknown says it runs on the default model, in Chinese too', async () => {
  const lead = 'default-lead';
  const kids = await swarmWith(lead, ['plain']);
  spawned(lead, { name: 'plain' });
  await bindAndPost(lead, kids.plain);
  await call('swarm', { action: 'kill', name: 'plain' }, { sessionId: lead });

  const r = rows(await snapshot(lead));
  assert.match(r.coordinator.meta, /^default model · #\d+$/, 'the coordinator row is never blank');
  assert.match(r.plain.meta, /^default model · #\d+$/, `retired, unknown: ${r.plain.meta}`);
  assert.match(i18n.translateText(r.plain.meta), /^默认模型 · #\d+$/);
  assert.equal(i18n.translateText('default model'), '默认模型');
  // The member tooltip carries the same words.
  assert.equal(
    i18n.translateText('plain · worker · default model · Waiting · 1 post'),
    'plain · worker · 默认模型 · 等待中 · 1 条消息'
  );
  // A post body that happens to say it stays as written.
  assert.equal(i18n.translateText('I ran this on the default model'), 'I ran this on the default model');
});

test('a model the coordinator only asked for is not shown as the one the worker runs on', async () => {
  const lead = 'asked-lead';
  await call('swarm', { action: 'open', title: lead }, { sessionId: lead });
  // swarm add{model} never reaches the spawn, so it is a wish, not a fact.
  await call('swarm', { action: 'add', name: 'wish', brief: 'Brief.', model: 'made-up-model' }, { sessionId: lead });
  spawned(lead, { name: 'wish' });
  await bindAndPost(lead, { kind: 'coworker', sessionId: `${lead}::cw-wish`, name: 'wish' });

  const r = rows(await snapshot(lead));
  assert.doesNotMatch(r.wish.meta, /made-up-model/);
  assert.match(r.wish.meta, /^default model · #\d+$/);
});

test('a spawn the host defaulted names the model it picked', async () => {
  const lead = 'defaulted-lead';
  const kids = await swarmWith(lead, ['auto']);
  spawned(
    lead,
    { name: 'auto' },
    JSON.stringify({
      agentId: 'a2',
      runId: 'r2',
      mode: 'coworker',
      status: 'running',
      modelNote: 'No model was given; used magpie/group/deepseek-v4.1-flash-1017, the first configured subagent model. Pass model to choose another.',
    })
  );
  await bindAndPost(lead, kids.auto);
  assert.match(rows(await snapshot(lead)).auto.meta, /^deepseek-v4\.1-flash-1017 · #\d+$/);
});

test('a retired member shows its task, not its last tool call or a local path', async () => {
  const lead = 'retired-lead';
  const kids = await swarmWith(lead, ['reader']);
  await bindAndPost(lead, kids.reader);
  fire('tool_call', { toolName: 'read', input: { path: '/Users/someone/.config/plugins/pstack/SKILL.md' } }, lead, kids.reader);
  await call('swarm', { action: 'kill', name: 'reader' }, { sessionId: lead });

  const snap = await snapshot(lead);
  assert.match(snap.members.find((m) => m.name === 'reader').activity, /\/Users\//, 'the pane does hold that last call');
  const r = rows(snap);
  assert.ok(r.reader, 'the retired member is listed once Retired is opened');
  assert.match(r.reader.role, /^Brief for reader/);
  assert.doesNotMatch(r.reader.html, /\/Users\//);
  assert.doesNotMatch(r.reader.html, /SKILL\.md/);
});
