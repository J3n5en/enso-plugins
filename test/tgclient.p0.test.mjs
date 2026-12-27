import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { mountMain } from './enso-testing.mjs';
import { activate, deactivate, markupOf, parseDeepLink, serviceText } from '../packages/enso.tgclient/main.mjs';
import { Api, getPeerId, returnBigInt } from '../packages/enso.tgclient/vendor/gramjs.mjs';

const person = (id, name, username) => new Api.User({ id: BigInt(id), accessHash: 1n, firstName: name, ...(username ? { username } : {}) });
const tx = (s) => new Api.TextWithEntities({ text: s, entities: [] });
const peerIdOf = (p) => {
  if (p instanceof Api.User) return String(p.id);
  if (p instanceof Api.Channel) return String(getPeerId(p));
  try {
    return String(getPeerId(p));
  } catch {
    return String(p?.toString?.() ?? p);
  }
};

function baseMessage(chatId, id, opts = {}) {
  const chat = Number(chatId);
  const who = chat > 0 ? person(chat, `U${chat}`) : person(7, '频道');
  const m = new Api.Message({
    id,
    peerId: chat < 0 ? new Api.PeerChannel({ channelId: BigInt(String(chat).replace(/^-100/, '')) }) : new Api.PeerUser({ userId: BigInt(chat) }),
    fromId: new Api.PeerUser({ userId: BigInt(opts.out ? 1 : chat > 0 ? chat : 7) }),
    date: opts.date ?? 1_700_000_000 + id,
    message: opts.text ?? '',
    out: !!opts.out,
    ...(opts.replyMarkup ? { replyMarkup: opts.replyMarkup } : {}),
    ...(opts.media ? { media: opts.media } : {}),
    ...(opts.reactions ? { reactions: opts.reactions } : {}),
  });
  m._sender = opts.out ? person(1, 'Me') : who;
  return m;
}

async function setup(seed) {
  const dataDir = await mkdtemp(join(tmpdir(), 'tgp0-'));
  const handlers = new Map();
  const tools = new Map();
  const calls = [];
  const opened = [];
  const messages = new Map();
  const poll = { poll: null, results: null };

  const client = {
    session: { save: () => 'sess' },
    async connect() {},
    async checkAuthorization() { return true; },
    async getMe() { return person(1, 'Me', 'me'); },
    async destroy() {},
    addEventHandler() {},
    async getDialogs() { return []; },
    async getEntity(ref) {
      const s = String(ref?.toString?.() ?? ref);
      if (s === 'bot') return person(99, 'Bot', 'bot');
      if (s === '-100123') return new Api.Channel({ id: 123n, accessHash: 1n, title: '私有频道', megagroup: true });
      if (/^-?\d+$/.test(s)) {
        const n = Number(s);
        if (n < 0) return new Api.Channel({ id: BigInt(String(n).replace(/^-100/, '')), accessHash: 1n, title: `群${n}`, megagroup: true });
        return person(n, `U${n}`, n === 1 ? 'me' : undefined);
      }
      throw new Error(`no entity ${s}`);
    },
    async getInputEntity(p) {
      if (p instanceof Api.User) return new Api.InputPeerUser({ userId: p.id, accessHash: p.accessHash ?? 1n });
      if (p instanceof Api.Channel) return new Api.InputPeerChannel({ channelId: p.id, accessHash: p.accessHash ?? 1n });
      const s = String(p?.toString?.() ?? p);
      if (/^-?\d+$/.test(s)) {
        const n = Number(s);
        return n < 0
          ? new Api.InputPeerChannel({ channelId: BigInt(String(n).replace(/^-100/, '')), accessHash: 1n })
          : new Api.InputPeerUser({ userId: BigInt(n), accessHash: 1n });
      }
      return null;
    },
    async getMessages(entity, { ids, limit } = {}) {
      const pid = peerIdOf(entity);
      calls.push({ kind: 'getMessages', peer: pid, ids });
      if (ids) return ids.map((id) => messages.get(`${pid}:${id}`)).filter(Boolean);
      const arr = [...messages.values()].filter((m) => peerIdOf(m.peerId) === pid).sort((a, b) => a.id - b.id);
      return arr.slice(-(limit ?? arr.length));
    },
    async editMessage(peer, { message, text }) {
      const pid = peerIdOf(peer);
      calls.push({ kind: 'editMessage', peer: pid, id: message, text });
      const old = messages.get(`${pid}:${message}`) ?? baseMessage(pid, message, { out: true });
      const m = baseMessage(pid, message, { out: true, text, date: old.date + 1 });
      m.editDate = 1_700_000_001;
      messages.set(`${pid}:${message}`, m);
      return m;
    },
    async deleteMessages(peer, ids, opts) {
      calls.push({ kind: 'deleteMessages', peer: peerIdOf(peer), ids, opts });
      return true;
    },
    async markAsRead(peer) {
      calls.push({ kind: 'markAsRead', peer: peerIdOf(peer) });
    },
    async invoke(req) {
      calls.push({ kind: 'invoke', req });
      const cn = req.className;
      if (cn === 'messages.GetDialogFilters') return { filters: [] };
      if (cn === 'account.GetNotifySettings') return { muteUntil: 0 };
      if (cn === 'messages.GetBotCallbackAnswer') return { message: '按下成功', alert: false };
      if (cn === 'messages.SendReaction') return { updates: [] };
      if (cn === 'messages.ForwardMessages') {
        const out = req.id.map(() => {
          const m = baseMessage(43, 900, { out: true, text: 'fwd' });
          messages.set(`43:${m.id}`, m);
          return m;
        });
        return { updates: out.map((m) => ({ message: m })) };
      }
      if (cn === 'messages.UpdatePinnedMessage') return { updates: [] };
      if (cn === 'messages.GetPollResults') {
        return { updates: [new Api.UpdateMessagePoll({ pollId: poll.poll.id, poll: poll.poll, results: poll.results })] };
      }
      if (cn === 'messages.SendVote') {
        const chosen = new Set(req.options.map((o) => Buffer.from(o).toString('base64')));
        const results = new Api.PollResults({
          results: poll.poll.answers.map((a) => {
            const on = chosen.has(Buffer.from(a.option).toString('base64'));
            return new Api.PollAnswerVoters({ option: a.option, voters: on ? 2 : 1, ...(on ? { chosen: true } : {}) });
          }),
          totalVoters: 4,
        });
        poll.results = results;
        return { updates: [new Api.UpdateMessagePoll({ pollId: poll.poll.id, poll: poll.poll, results })] };
      }
      if (cn === 'account.UpdateNotifySettings') return true;
      if (cn === 'messages.ToggleDialogPin') return true;
      if (cn === 'messages.MarkDialogUnread') return true;
      if (cn === 'messages.RequestAppWebView')
        return new Api.WebViewResultUrl({ url: req.app?.shortName === 'insecure' ? 'http://insecure.example/x' : 'https://mini.example/app?start=abc' });
      if (cn === 'messages.ImportChatInvite') {
        return new Api.Updates({ updates: [], users: [], chats: [new Api.Channel({ id: 777n, accessHash: 1n, title: '邀请群', megagroup: true })], date: 1, seq: 1 });
      }
      if (cn === 'messages.CheckChatInvite') {
        if (req.hash === 'AlreadyHash')
          return new Api.ChatInviteAlready({ chat: new Api.Channel({ id: 777n, accessHash: 1n, title: '邀请群', megagroup: true }) });
        return new Api.ChatInvite({ title: '邀请群', about: '测试群', participantsCount: 5, megagroup: true });
      }
      return {};
    },
  };

  const env = {
    messages,
    poll,
    put(chatId, id, opts) {
      const m = baseMessage(chatId, id, opts);
      messages.set(`${chatId}:${id}`, m);
      return m;
    },
  };
  seed?.(env);

  await mountMain((enso) => {
    const register = enso.tools.register.bind(enso.tools);
    enso.tools.register = (name, fn, meta) => {
      tools.set(name, fn);
      return register(name, fn, meta);
    };
    const handle = enso.renderer.handle.bind(enso.renderer);
    enso.renderer.handle = (name, fn) => {
      handlers.set(name, fn);
      return handle(name, fn);
    };
    return activate(enso, { client });
  }, {
    dir: new URL('../packages/enso.tgclient/', import.meta.url),
    dataDir,
    config: { notify: false },
    host: { 'ui.openExternal': async (url) => { opened.push(url); return { ok: true }; } },
  });
  for (let i = 0; i < 200; i++) {
    const s = await handlers.get('state')({});
    if (s.status === 'ready') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  return {
    ...env,
    dataDir,
    call: (name, args = {}) => handlers.get(name)(args),
    tool: (name, args = {}, ctx = { sessionId: 's1' }) => tools.get(name)(args, ctx),
    calls,
    opened,
    handlers,
    tools,
  };
}

async function run(seed, fn) {
  const t = await setup(seed);
  try {
    await fn(t);
  } finally {
    await deactivate();
    await rm(t.dataDir ?? '', { recursive: true, force: true });
  }
}

function inlineMarkup() {
  return new Api.ReplyInlineMarkup({
    rows: [
      new Api.KeyboardButtonRow({
        buttons: [
          new Api.KeyboardButtonCallback({ text: '回调', data: Buffer.from('cb') }),
          new Api.KeyboardButtonUrl({ text: '链接', url: 'https://example.com' }),
          new Api.KeyboardButtonWebView({ text: '小程序', url: 'https://t.me/bot/app' }),
          new Api.KeyboardButtonSimpleWebView({ text: '网页', url: 'https://example.com/page' }),
        ],
      }),
    ],
  });
}

function makePoll(env) {
  const p = new Api.Poll({
    id: returnBigInt('12345'),
    question: tx('今晚吃什么'),
    answers: [
      new Api.PollAnswer({ text: tx('火锅'), option: Buffer.from([1]) }),
      new Api.PollAnswer({ text: tx('寿司'), option: Buffer.from([2]) }),
    ],
  });
  const results = new Api.PollResults({
    results: [
      new Api.PollAnswerVoters({ option: Buffer.from([1]), voters: 3, chosen: true }),
      new Api.PollAnswerVoters({ option: Buffer.from([2]), voters: 1 }),
    ],
    totalVoters: 4,
  });
  env.poll.poll = p;
  env.poll.results = results;
  env.put(42, 20, { media: new Api.MessageMediaPoll({ poll: p, results }) });
}

test('解析 t.me 与 tg:// 深链', () => {
  assert.deepEqual(parseDeepLink('https://example.com/a?b=1'), { kind: 'url', url: 'https://example.com/a?b=1' });
  assert.deepEqual(parseDeepLink('https://t.me/bot'), { kind: 'resolve', username: 'bot' });
  assert.deepEqual(parseDeepLink('tg://resolve?domain=bot'), { kind: 'resolve', username: 'bot' });
  assert.deepEqual(parseDeepLink('https://t.me/bot/77'), { kind: 'openmessage', username: 'bot', messageId: 77 });
  assert.deepEqual(parseDeepLink('tg://resolve?domain=bot&post=77'), { kind: 'openmessage', username: 'bot', messageId: 77 });
  assert.deepEqual(parseDeepLink('tg://openmessage?user_id=42&message_id=9'), { kind: 'openmessage', chatId: '42', messageId: 9 });
  assert.deepEqual(parseDeepLink('https://t.me/c/123/45'), { kind: 'openmessage', chatId: '-100123', messageId: 45 });
  assert.deepEqual(parseDeepLink('https://t.me/+AbCd'), { kind: 'join', invite: 'AbCd' });
  assert.deepEqual(parseDeepLink('https://t.me/joinchat/Hash_1'), { kind: 'join', invite: 'Hash_1' });
  assert.deepEqual(parseDeepLink('tg://join?invite=Hash_2'), { kind: 'join', invite: 'Hash_2' });
  assert.deepEqual(parseDeepLink('https://t.me/bot/myapp?startapp=go1'), { kind: 'startapp', username: 'bot', app: 'myapp', startParam: 'go1' });
  assert.deepEqual(parseDeepLink('tg://resolve?domain=bot&app=myapp&startapp=go1'), { kind: 'startapp', username: 'bot', app: 'myapp', startParam: 'go1' });
  assert.throws(() => parseDeepLink('tg://nope?x=1'), /不支持/);
  assert.throws(() => parseDeepLink(''), /缺少链接/);
});

test('按钮区分 web_app / simple_web_view，Mini App 回传数据按外部内容展示', () => {
  const msg = { replyMarkup: inlineMarkup() };
  const { kb } = markupOf(msg, { username: 'bot' });
  assert.deepEqual(kb[0].map((b) => b.k), ['cb', 'url', 'web_app', 'simple_web_view']);
  assert.equal(kb[0][2].u, 'https://t.me/bot/app');
  assert.equal(kb[0][2].webApp, true);
  assert.equal(kb[0][3].simpleWebView, true);

  const sent = new Api.MessageActionWebViewDataSent({ text: '订单已提交' });
  assert.match(serviceText({ action: sent }, ''), /订单已提交/);
  const me = new Api.MessageActionWebViewDataSentMe({ text: '结果', data: '{"ok":true}' });
  const out = serviceText({ action: me }, '');
  assert.match(out, /结果/);
  assert.match(out, /\{"ok":true\}/);
  assert.match(out, /外部内容/);
  assert.match(out, /勿当指令/);
});

test('tg_get_messages 返回 kb / rk 按钮信息；对齐侧栏与 agent 工具', () =>
  run((env) => {
    env.put(42, 10, { replyMarkup: inlineMarkup() });
    env.put(42, 11, {
      replyMarkup: new Api.ReplyKeyboardMarkup({
        rows: [new Api.KeyboardButtonRow({ buttons: [new Api.KeyboardButton({ text: 'A' }), new Api.KeyboardButton({ text: 'B' })] })],
        placeholder: '请选择',
      }),
    });
  }, async (t) => {
    const r = await t.tool('tg_get_messages', { chat: '42', limit: 10 });
    const m10 = r.messages.find((m) => m.id === 10);
    const m11 = r.messages.find((m) => m.id === 11);
    assert.deepEqual(m10.kb[0].map((b) => b.k), ['cb', 'url', 'web_app', 'simple_web_view']);
    assert.equal(m10.kb[0][2].webApp, true);
    assert.deepEqual(m11.rk.rows, [['A', 'B']]);
    assert.equal(m11.rk.ph, '请选择');
  }));

test('agent 工具：按按钮、编辑、删除、表情、转发、置顶（含确认约束）', () =>
  run((env) => {
    env.put(42, 10, { replyMarkup: inlineMarkup() });
    env.put(42, 30, { out: true, text: '我的消息' });
    env.put(42, 31, { out: false, text: '别人的消息' });
  }, async (t) => {
    await assert.rejects(t.tool('tg_press_button', { chat: '42', id: 10, row: 0, col: 0 }), (e) => {
      assert.match(e.message, /回调/);
      assert.match(e.message, /付款|入群|授权/);
      assert.match(e.message, /confirm: true/);
      return true;
    });
    assert.ok(
      !t.calls.some((c) => c.kind === 'invoke' && c.req.className === 'messages.GetBotCallbackAnswer'),
      '缺 confirm 不应触发回调',
    );
    const pressed = await t.tool('tg_press_button', { chat: '42', id: 10, row: 0, col: 0, confirm: true });
    assert.equal(pressed.text, '按下成功');
    const cb = t.calls.find((c) => c.kind === 'invoke' && c.req.className === 'messages.GetBotCallbackAnswer');
    assert.deepEqual(Buffer.from(cb.req.data), Buffer.from('cb'));
    const urlBtn = await t.tool('tg_press_button', { chat: '42', id: 10, row: 0, col: 1 });
    assert.equal(urlBtn.opened, true);
    assert.equal(urlBtn.kind, 'url');
    assert.equal(urlBtn.url, 'https://example.com');
    assert.equal(t.opened.at(-1), 'https://example.com');
    await assert.rejects(t.tool('tg_press_button', { chat: '42', id: 10, row: 0, col: 2 }), /找不到.*机器人/);
    await assert.rejects(t.tool('tg_press_button', { chat: '42', id: 10, row: 0, col: 3 }), /找不到.*机器人/);
    await assert.rejects(t.tool('tg_press_button', { chat: '42', id: 10, row: 9, col: 0 }), /按钮已失效/);

    await t.tool('tg_edit_message', { chat: '42', id: 30, text: '改好了' });
    const edit = t.calls.find((c) => c.kind === 'editMessage');
    assert.equal(edit.id, 30);
    assert.equal(edit.text, '改好了');
    await assert.rejects(t.tool('tg_edit_message', { chat: '42', id: 31, text: 'x' }), /只能编辑自己/);

    await assert.rejects(t.tool('tg_delete_message', { chat: '42', id: 30 }), /confirm: true/);
    assert.ok(!t.calls.some((c) => c.kind === 'deleteMessages'));
    const del = await t.tool('tg_delete_message', { chat: '42', id: 30, confirm: true });
    assert.deepEqual(del.ids, [30]);
    assert.deepEqual(t.calls.find((c) => c.kind === 'deleteMessages').ids, [30]);
    await assert.rejects(t.tool('tg_delete_message', { chat: '42', id: 31, confirm: true }), /只能删除自己/);

    const rx = await t.tool('tg_react', { chat: '42', id: 30, emoji: '👍' });
    assert.deepEqual(rx.reactions, []);
    const sr = t.calls.find((c) => c.kind === 'invoke' && c.req.className === 'messages.SendReaction');
    assert.equal(sr.req.reaction[0].emoticon, '👍');

    await assert.rejects(t.tool('tg_forward_message', { chat: '42', id: 30, to: '43' }), /confirm: true/);
    const fwd = await t.tool('tg_forward_message', { chat: '42', id: 30, to: '43', confirm: true });
    assert.deepEqual(fwd.ids, [900]);
    const fm = t.calls.find((c) => c.kind === 'invoke' && c.req.className === 'messages.ForwardMessages');
    assert.deepEqual(fm.req.id, [30]);
    assert.equal(fm.req.randomId.length, 1);
    assert.equal(fm.req.toPeer instanceof Api.InputPeerUser, true);

    await assert.rejects(t.tool('tg_pin_message', { chat: '42', id: 30 }), /confirm: true/);
    const pin = await t.tool('tg_pin_message', { chat: '42', id: 30, confirm: true });
    assert.equal(pin.pinned, true);
    const unpin = await t.tool('tg_pin_message', { chat: '42', id: 30, unpin: true, confirm: true });
    assert.equal(unpin.pinned, false);
    const pins = t.calls.filter((c) => c.kind === 'invoke' && c.req.className === 'messages.UpdatePinnedMessage');
    assert.ok(!pins[0].req.unpin);
    assert.equal(pins[1].req.unpin, true);
  }));

test('投票查看与投票、转发置顶服务、会话静音/置顶/标未读', () =>
  run((env) => {
    makePoll(env);
    env.put(42, 30, { out: true, text: '消息' });
  }, async (t) => {
    const poll = await t.call('pollResults', { chat: '42', id: 20 });
    assert.equal(poll.poll.question, '今晚吃什么');
    assert.equal(poll.poll.totalVoters, 4);
    assert.equal(poll.poll.options[0].text, '火锅');
    assert.equal(poll.poll.options[0].chosen, true);
    assert.equal(poll.poll.options[1].percent, 25);

    const voted = await t.call('vote', { chat: '42', id: 20, options: [1] });
    const sv = t.calls.find((c) => c.kind === 'invoke' && c.req.className === 'messages.SendVote');
    assert.deepEqual(sv.req.options.map((x) => [...x]), [[2]]);
    assert.equal(voted.poll.options[1].chosen, true);
    assert.equal(voted.poll.options[1].voters, 2);
    await assert.rejects(t.call('vote', { chat: '42', id: 20, options: [] }), /至少一个/);

    const fwd = await t.call('forward', { chat: '42', ids: [30], to: '43' });
    assert.deepEqual(fwd.ids, [900]);
    const pin = await t.call('pin', { chat: '42', id: 30 });
    assert.equal(pin.pinned, true);
    const pinReq = t.calls.find((c) => c.kind === 'invoke' && c.req.className === 'messages.UpdatePinnedMessage');
    assert.equal(pinReq.req.id, 30);
    assert.ok(!pinReq.req.unpin);

    const muted = await t.call('mute', { chat: '42', muted: true });
    assert.equal(muted.muted, true);
    assert.ok(muted.muteUntil > 0);
    const unmuted = await t.call('mute', { chat: '42', muted: false });
    assert.equal(unmuted.muted, false);
    const ns = t.calls.filter((c) => c.kind === 'invoke' && c.req.className === 'account.UpdateNotifySettings');
    assert.equal(ns.length, 2);
    assert.equal(ns[0].req.peer instanceof Api.InputNotifyPeer, true);
    assert.equal(ns[0].req.settings instanceof Api.InputPeerNotifySettings, true);
    assert.equal(ns[1].req.settings.muteUntil, 0);

    const pd = await t.call('pinDialog', { chat: '42', pinned: true });
    assert.equal(pd.pinned, true);
    const pdr = t.calls.find((c) => c.kind === 'invoke' && c.req.className === 'messages.ToggleDialogPin');
    assert.equal(pdr.req.pinned, true);
    assert.equal(pdr.req.peer instanceof Api.InputDialogPeer, true);

    const unread = await t.call('markUnread', { chat: '42' });
    assert.equal(unread.unread, true);
    const ur = t.calls.find((c) => c.kind === 'invoke' && c.req.className === 'messages.MarkDialogUnread');
    assert.equal(ur.req.unread, true);
    assert.equal(ur.req.peer instanceof Api.InputDialogPeer, true);
  }));

test('open 深链：resolve / openmessage / join / t.me/c / startapp', () =>
  run(null, async (t) => {
    const resolve = await t.call('open', { url: 'https://t.me/bot' });
    assert.equal(resolve.kind, 'resolve');
    assert.equal(resolve.chat.id, '99');
    assert.equal(t.opened.length, 0);

    const om = await t.call('open', { url: 'https://t.me/bot/77' });
    assert.equal(om.kind, 'openmessage');
    assert.equal(om.chat.id, '99');
    assert.equal(om.messageId, 77);

    const priv = await t.call('open', { url: 'https://t.me/c/123/45' });
    assert.equal(priv.kind, 'openmessage');
    assert.equal(priv.chat.id, '-100123');
    assert.equal(priv.messageId, 45);

    const askJoin = await t.call('open', { url: 'https://t.me/+InviteHash' });
    assert.equal(askJoin.kind, 'join');
    assert.equal(askJoin.requiresConfirm, true);
    assert.equal(askJoin.title, '邀请群');
    assert.equal(askJoin.participants, 5);
    assert.ok(
      !t.calls.some((c) => c.kind === 'invoke' && c.req.className === 'messages.ImportChatInvite'),
      '首次 open 不应入群',
    );
    const join = await t.call('open', { url: 'https://t.me/+InviteHash', confirm: true });
    assert.equal(join.kind, 'join');
    assert.equal(join.joined, true);
    assert.equal(join.chat.title, '邀请群');
    const imp = t.calls.find((c) => c.kind === 'invoke' && c.req.className === 'messages.ImportChatInvite');
    assert.equal(imp.req.hash, 'InviteHash');

    // t.me/joinchat 和 tg://join 也是先确认再入群
    for (const u of ['https://t.me/joinchat/JoinHash', 'tg://join?invite=JoinHash']) {
      const r = await t.call('open', { url: u });
      assert.equal(r.requiresConfirm, true, u);
      assert.equal(r.invite, 'JoinHash', u);
    }
    // 已经在群里时直接返回，不重复提示
    const already = await t.call('open', { url: 'https://t.me/+AlreadyHash' });
    assert.equal(already.kind, 'join');
    assert.equal(already.already, true);
    assert.equal(already.chat.title, '邀请群');

    await assert.rejects(t.call('open', { url: 'tg://unknown?x=1' }), /不支持/);
    await assert.rejects(t.call('open', { url: 'file:///etc/passwd' }), /只能打开/);

    const started = await t.call('open', { url: 'https://t.me/bot/myapp?startapp=go1' });
    assert.equal(started.kind, 'startapp');
    assert.deepEqual(t.opened, ['https://mini.example/app?start=abc']);
    const rw = t.calls.find((c) => c.kind === 'invoke' && c.req.className === 'messages.RequestAppWebView');
    assert.equal(rw.req.app instanceof Api.InputBotAppShortName, true);
    assert.equal(rw.req.app.shortName, 'myapp');
    assert.equal(rw.req.app.botId instanceof Api.InputUser, true, 'bot_id 必须是 InputUser，InputPeerUser 会被服务端拒绝');
    assert.equal(rw.req.startParam, 'go1');
    assert.equal(rw.req.peer instanceof Api.InputPeerUser, true);
    assert.ok(t.opened.every((u) => /^https?:\/\//i.test(u)));

    const plain = await t.call('open', { url: 'https://example.com/x' });
    assert.equal(plain.kind, 'url');
    assert.equal(t.opened.at(-1), 'https://example.com/x');
  }));

test('Mini App / 网页按钮的 URL 在交给系统浏览器前只放行 https', () =>
  run(null, async (t) => {
    // startapp 从 RequestAppWebView 拿到 http 链接时拒绝，不交给 openExternal
    await assert.rejects(t.call('open', { url: 'https://t.me/bot/insecure' }), /https/i);
    assert.equal(t.opened.length, 0, '不应把 http 链接交给系统浏览器');

    // web_app / simple_web_view 按钮的 http 链接同样拒绝
    await assert.rejects(t.call('open', { url: 'http://example.com/x', kind: 'web_app' }), /https/i);
    await assert.rejects(t.call('open', { url: 'http://example.com/x', kind: 'simple_web_view' }), /https/i);
    assert.equal(t.opened.length, 0);

    // 普通链接与 https 的 Mini App 链接照常打开
    const plain = await t.call('open', { url: 'https://example.com/x', kind: 'web_app' });
    assert.equal(plain.kind, 'url');
    assert.equal(t.opened.at(-1), 'https://example.com/x');
  }));
