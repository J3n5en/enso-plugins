import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Api } from '../packages/enso.tgclient/vendor/gramjs.mjs';
import { mountMain } from './enso-testing.mjs';
import { activate, classifySentCode, deactivate, useTelegramClient } from '../packages/enso.tgclient/main.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('等待超时');
    await sleep(10);
  }
};

const sessionFor = (key) => {
  const dc = Buffer.from([2]);
  const addr = Buffer.from('127.0.0.1');
  const alen = Buffer.alloc(2);
  alen.writeInt16BE(addr.length, 0);
  const port = Buffer.alloc(2);
  port.writeInt16BE(443, 0);
  return `1${Buffer.concat([dc, alen, addr, port, Buffer.alloc(256, key)]).toString('base64')}`;
};

const USERS = {
  1: { id: 101, name: 'Alice', phone: '+1001', username: 'alice' },
  2: { id: 202, name: 'Bob', phone: '+1002', username: 'bob' },
};
const userOf = (key) => {
  const u = USERS[key];
  return new Api.User({ id: u.id, firstName: u.name, phone: u.phone, username: u.username, accessHash: 1n });
};
const meOf = (key) => {
  const u = USERS[key];
  return { id: String(u.id), name: u.name, phone: u.phone, username: u.username, photo: false, premium: false };
};
const accountRecord = (id, key) => ({
  id,
  phone: USERS[key].phone,
  session: sessionFor(key),
  userId: String(USERS[key].id),
  label: USERS[key].name,
  me: meOf(key),
  authRequired: false,
  authError: '',
  watches: [],
});

function dialog(id, title) {
  return {
    id: String(id),
    entity: new Api.Chat({ id: Number(id), title }),
    dialog: { notifySettings: { muteUntil: 0 }, readOutboxMaxId: 0 },
    isUser: false,
    title,
    unreadCount: 0,
    unreadMentionsCount: 0,
    date: 1_700_000_000,
    message: { id: 1, date: 1_700_000_000, out: false, message: 'hi', sender: null, peerId: { chatId: id } },
    pinned: false,
  };
}

function incoming(id, chatId, text, extra = {}) {
  return {
    id,
    date: 1_700_000_000,
    out: false,
    chatId,
    senderId: 7,
    sender: new Api.User({ id: 7, firstName: 'Guest' }),
    message: text,
    getChat: async () => new Api.Chat({ id: chatId, title: '群' }),
    getSender: async () => new Api.User({ id: 7, firstName: 'Guest' }),
    ...extra,
  };
}

async function withAccounts(t, { accounts, activeAccountId, opts = {}, host = {}, config = { notify: false } } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'tgacc-'));
  const clients = [];
  const behavior = { failMe: new Set(), meGate: new Map(), dialogs: new Map() };
  const handlers = new Map();
  const tools = new Map();
  t.after(async () => {
    await deactivate().catch(() => {});
    useTelegramClient(null);
    await rm(dataDir, { recursive: true, force: true });
  });
  if (accounts) {
    await writeFile(
      join(dataDir, 'accounts.json'),
      JSON.stringify({ version: 1, activeAccountId, accounts }),
      { mode: 0o600 },
    );
  }
  class FakeClient {
    constructor(session) {
      this.key = session?._key?.length ? session._key[0] : 0;
      this.handlers = [];
      this.invokes = [];
      this.sent = [];
      this.destroyed = false;
      this.sessionString = sessionFor(this.key || 1);
      clients.push(this);
    }
    setLogLevel() {}
    async connect() { return true; }
    async destroy() { this.destroyed = true; }
    async getMe() {
      const gate = behavior.meGate.get(this.key);
      if (gate) await gate;
      if (behavior.failMe.has(this.key)) {
        const e = new Error('AUTH_KEY_UNREGISTERED');
        e.errorMessage = 'AUTH_KEY_UNREGISTERED';
        throw e;
      }
      return userOf(this.key);
    }
    async getDialogs() {
      return behavior.dialogs.get(this.key) ?? [];
    }
    async getEntity(ref) {
      const n = Number(ref?.toString?.() ?? ref);
      const title = this.key === 1 ? `A群${n}` : `B群${n}`;
      return new Api.Chat({ id: n, title });
    }
    async getInputEntity() { return null; }
    async getMessages() {
      return [{
        id: 1,
        date: 1_700_000_000,
        out: false,
        chatId: 100,
        senderId: USERS[this.key]?.id ?? 1,
        sender: userOf(this.key || 1),
        message: `from ${USERS[this.key]?.name ?? 'unknown'}`,
      }];
    }
    async sendMessage(entity, opts) {
      this.sent.push({ entity, ...opts });
      return { id: 900 + this.sent.length, date: 1_700_000_001, chatId: 100, out: true, message: opts.message, senderId: USERS[this.key]?.id ?? 1 };
    }
    async invoke(req) {
      this.invokes.push(req);
      if (req instanceof Api.account.GetNotifySettings) return { muteUntil: 0 };
      if (req instanceof Api.messages.GetDialogFilters) return { filters: [] };
      return {};
    }
    addEventHandler(fn) { this.handlers.push(fn); }
    get session() { return { save: () => this.sessionString, dcId: 2 }; }
  }
  useTelegramClient(FakeClient);
  await mountMain(
    (enso) => {
      const handle = enso.renderer.handle.bind(enso.renderer);
      enso.renderer.handle = (name, fn) => {
        handlers.set(name, fn);
        return handle(name, fn);
      };
      const register = enso.tools.register.bind(enso.tools);
      enso.tools.register = (name, fn, meta) => {
        tools.set(name, fn);
        return register(name, fn, meta);
      };
      for (const key of ['claim', 'renew', 'list', 'release']) {
        if (!(`claims.${key}` in host)) delete enso.claims[key];
      }
      return activate(enso, { watchAccountStaggerMs: 0, connectTimeoutMs: 200, ...opts });
    },
    {
      dir: new URL('../packages/enso.tgclient/', import.meta.url),
      dataDir,
      config,
      host,
    },
  );
  const call = (name, args = {}) => handlers.get(name)(args);
  const clientOf = (key) => clients.find((c) => c.key === key);
  return { dataDir, clients, behavior, call, clientOf, tools };
}

const readStore = async (dataDir) => JSON.parse(await readFile(join(dataDir, 'accounts.json'), 'utf8'));

test('旧 account.json 自动迁移到 accounts.json，并保留 activeAccountId', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'tglegacy-'));
  const handlers = new Map();
  t.after(async () => {
    await deactivate().catch(() => {});
    useTelegramClient(null);
    await rm(dataDir, { recursive: true, force: true });
  });
  await writeFile(join(dataDir, 'account.json'), JSON.stringify({ phone: '+1001', session: sessionFor(1), watches: [{ sessionId: 's1', chat: '100', debounceSec: 3 }] }), { mode: 0o600 });
  class FakeClient {
    setLogLevel() {}
    async connect() {}
    async destroy() {}
    async getMe() { return userOf(1); }
    async getDialogs() { return []; }
    async getInputEntity() { return null; }
    async invoke(req) {
      if (req instanceof Api.account.GetNotifySettings) return { muteUntil: 0 };
      if (req instanceof Api.messages.GetDialogFilters) return { filters: [] };
      return {};
    }
    addEventHandler() {}
    get session() { return { save: () => sessionFor(1) }; }
  }
  useTelegramClient(FakeClient);
  await mountMain(
    (enso) => {
      const handle = enso.renderer.handle.bind(enso.renderer);
      enso.renderer.handle = (name, fn) => { handlers.set(name, fn); return handle(name, fn); };
      return activate(enso);
    },
    { dir: new URL('../packages/enso.tgclient/', import.meta.url), dataDir, config: { notify: false } },
  );
  const state = await until(async () => {
    const s = await handlers.get('state')({});
    return s.status === 'ready' && s;
  });
  assert.equal(state.status, 'ready');
  const data = await readStore(dataDir);
  assert.equal(data.accounts.length, 1);
  assert.equal(data.activeAccountId, data.accounts[0].id);
  assert.equal(data.accounts[0].phone, '+1001');
  assert.equal(data.accounts[0].watches[0].accountId, data.accounts[0].id);
  await assert.rejects(stat(join(dataDir, 'account.json')));
});

test('多账号各自连接与缓存隔离；切换不注销旧账号；旧账号事件不串到新账号', async (t) => {
  const ctx = await withAccounts(t, {
    accounts: [accountRecord('a', 1), accountRecord('b', 2)],
    activeAccountId: 'a',
  });
  ctx.behavior.dialogs.set(1, [dialog(100, 'A群')]);
  ctx.behavior.dialogs.set(2, [dialog(100, 'B群')]);
  // 启动时只有活动账号立即连接，非活动账号按需
  await until(async () => (await ctx.call('state')).status === 'ready');
  assert.equal((await ctx.call('state')).me.name, 'Alice');
  assert.equal(ctx.clients.length, 1);
  assert.equal((await ctx.call('dialogs')).items[0].title, 'A群');

  const switched = await ctx.call('switchAccount', { id: 'b' });
  assert.equal(switched.accountId, 'b');
  assert.equal(switched.me.name, 'Bob');
  await until(async () => (await ctx.call('state')).status === 'ready');
  assert.equal(ctx.clients.length, 2);
  assert.equal(ctx.clientOf(1).destroyed, false);
  assert.equal(ctx.clientOf(1).invokes.some((r) => r instanceof Api.auth.LogOut), false);
  assert.equal((await ctx.call('dialogs')).items[0].title, 'B群');
  const acc = await ctx.call('accounts');
  assert.equal(acc.activeAccountId, 'b');
  assert.deepEqual(acc.accounts.map((a) => a.active), [false, true]);

  // 旧账号迟到事件不进入新账号的 poll
  const cursor = (await ctx.call('state')).cursor;
  const handlerA = ctx.clientOf(1).handlers[0];
  await handlerA({ message: incoming(1, 100, 'A 来的消息') });
  const polled = await ctx.call('poll', { cursor });
  assert.equal(polled.events.some((e) => e.type === 'message' && e.message.text === 'A 来的消息'), false);
  const cursor2 = polled.cursor;
  await ctx.clientOf(2).handlers[0]({ message: incoming(2, 100, 'B 来的消息') });
  const polledB = await ctx.call('poll', { cursor: cursor2 });
  assert.ok(polledB.events.some((e) => e.type === 'message' && e.accountId === 'b' && e.message.text === 'B 来的消息'));

  // 切回 A 仍复用各自 runtime 与缓存
  await ctx.call('switchAccount', { id: 'a' });
  await until(async () => (await ctx.call('state')).status === 'ready');
  assert.equal((await ctx.call('state')).me.name, 'Alice');
  assert.equal(ctx.clients.length, 2);
  assert.equal((await ctx.call('dialogs')).items[0].title, 'A群');
});

test('旧连接迟到响应（c !== acct.client）被丢弃，不覆盖新连接状态', async (t) => {
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  const ctx = await withAccounts(t, {
    accounts: [accountRecord('a', 1)],
    activeAccountId: 'a',
    opts: { connectTimeoutMs: 40, retryMs: [30, 60] },
  });
  ctx.behavior.meGate.set(1, gate);
  const failed = await until(async () => {
    const s = await ctx.call('state');
    return s.status === 'offline' && !s.connecting && s;
  });
  assert.match(failed.error, /连接超时/);
  // 第二次连接看到的不再是卡住的 gate
  ctx.behavior.meGate.delete(1);
  const ready = await until(async () => {
    const s = await ctx.call('state');
    return s.status === 'ready' && s;
  });
  assert.equal(ready.me.name, 'Alice');
  const first = ctx.clients[0];
  assert.equal(first.destroyed, true);
  // 放行旧连接的迟到 getMe：不能把状态退回或换成旧结果
  releaseFirst();
  await sleep(50);
  const final = await ctx.call('state');
  assert.equal(final.status, 'ready');
  assert.equal(final.me.name, 'Alice');
});

test('退出当前账号调用 LogOut 并清该账号 session/缓存/订阅认领，不影响其他账号', async (t) => {
  const claims = { listed: [], released: [] };
  const host = {
    'session.inject': async () => {},
    'claims.claim': async (input) => ({ ownerSessionId: input.sessionId }),
    'claims.renew': async () => {},
    'claims.list': async (filter) => {
      claims.listed.push(filter);
      return [{ key: `tg:a:100:1` }];
    },
    'claims.release': async (key, sessionId) => { claims.released.push({ key, sessionId }); return true; },
  };
  const ctx = await withAccounts(t, {
    accounts: [accountRecord('a', 1), accountRecord('b', 2)],
    activeAccountId: 'a',
    host,
  });
  ctx.behavior.dialogs.set(1, [dialog(100, 'A群')]);
  await until(async () => (await ctx.call('state')).status === 'ready');
  await ctx.call('dialogs');
  await ctx.tools.get('tg_watch')({ chat: '100', debounceSec: 1 }, { sessionId: 's1' });

  const out = await ctx.call('logout');
  assert.equal(out.status, 'setup');
  assert.equal(out.phone, '+1001');
  const clientA = ctx.clientOf(1);
  assert.equal(clientA.invokes.some((r) => r instanceof Api.auth.LogOut), true);
  assert.equal(clientA.destroyed, true);
  const store = await readStore(ctx.dataDir);
  const recA = store.accounts.find((a) => a.id === 'a');
  const recB = store.accounts.find((a) => a.id === 'b');
  assert.equal(!!recA.session, false);
  assert.equal(recA.watches.length, 0);
  assert.equal(!!recB.session, true);
  assert.equal(recA.authRequired, false);
  assert.equal(recB.authRequired, false);
  assert.ok(claims.listed.some((f) => f.prefix === 'tg:a:' && f.sessionId === 's1'));
  assert.deepEqual(claims.released, [{ key: 'tg:a:100:1', sessionId: 's1' }]);
  assert.deepEqual((await ctx.call('watches')).items, []);
  const accounts = await ctx.call('accounts');
  const afterA = accounts.accounts.find((a) => a.id === 'a');
  assert.equal(afterA.hasSession, false);
  assert.equal(afterA.status, 'setup');
  assert.equal(accounts.accounts.find((a) => a.id === 'b').hasSession, true);

  // 切到 B 仍正常
  await ctx.call('switchAccount', { id: 'b' });
  await until(async () => (await ctx.call('state')).status === 'ready');
  assert.equal((await ctx.call('state')).me.name, 'Bob');
});

test('从本机移除只删本地 session 与缓存并提示服务端会话仍有效；删除活动账号自动切下一个', async (t) => {
  const ctx = await withAccounts(t, {
    accounts: [accountRecord('a', 1), accountRecord('b', 2)],
    activeAccountId: 'a',
  });
  ctx.behavior.dialogs.set(1, [dialog(100, 'A群')]);
  ctx.behavior.dialogs.set(2, [dialog(100, 'B群')]);
  await until(async () => (await ctx.call('state')).status === 'ready');
  const clientA = ctx.clientOf(1);

  const removed = await ctx.call('removeAccount', { id: 'a' });
  assert.match(removed.warning, /服务端.*仍然有效/);
  assert.equal(removed.accountId, 'b');
  assert.equal(clientA.invokes.some((r) => r instanceof Api.auth.LogOut), false);
  assert.equal(clientA.destroyed, true);
  await until(async () => (await ctx.call('state')).status === 'ready');
  assert.equal((await ctx.call('state')).me.name, 'Bob');
  const store = await readStore(ctx.dataDir);
  assert.deepEqual(store.accounts.map((a) => a.id), ['b']);
  assert.equal(store.activeAccountId, 'b');

  const removedLast = await ctx.call('removeAccount', { id: 'b' });
  assert.equal(removedLast.status, 'setup');
  assert.equal(removedLast.accountId, null);
  assert.equal(ctx.clientOf(2).invokes.some((r) => r instanceof Api.auth.LogOut), false);
  const empty = await readStore(ctx.dataDir);
  assert.deepEqual(empty.accounts, []);
  assert.equal(empty.activeAccountId, null);
});

test('后台账号 session 失效只标记该账号 authRequired，不影响活动账号', async (t) => {
  const recB = { ...accountRecord('b', 2), watches: [{ sessionId: 'sbg', accountId: 'b', chat: '100', title: '群', debounceSec: 3, minIntervalSec: 0, since: 1, delivered: 0 }] };
  const ctx = await withAccounts(t, {
    accounts: [accountRecord('a', 1), recB],
    activeAccountId: 'a',
  });
  ctx.behavior.failMe.add(2);
  await until(async () => (await ctx.call('state')).status === 'ready');
  const accounts = await until(async () => {
    const data = await ctx.call('accounts');
    return data.accounts.find((a) => a.id === 'b')?.authRequired && data;
  });
  assert.equal(accounts.accounts.find((a) => a.id === 'a').status, 'ready');
  assert.equal(accounts.accounts.find((a) => a.id === 'a').authRequired, false);
  const b = accounts.accounts.find((a) => a.id === 'b');
  assert.equal(b.authRequired, true);
  assert.equal(b.hasSession, false);
  assert.match(b.authError, /登录已失效/);
  assert.equal((await ctx.call('state')).status, 'ready');
  assert.equal((await ctx.call('state')).me.name, 'Alice');
  const store = await readStore(ctx.dataDir);
  const savedB = store.accounts.find((a) => a.id === 'b');
  assert.equal(savedB.authRequired, true);
  assert.equal(!!savedB.session, false);
  assert.equal(!!store.accounts.find((a) => a.id === 'a').session, true);
});

test('watcher 绑定账号维度：只收该账号消息，投递带账号标签，claim key 含 accountId', async (t) => {
  const injected = [];
  const claims = [];
  const host = {
    'session.inject': async (input) => { injected.push(input); return { delivered: true }; },
    'claims.claim': async (input) => { claims.push(input); return { ownerSessionId: input.sessionId }; },
    'claims.renew': async () => true,
    'claims.list': async () => [],
    'claims.release': async () => true,
  };
  const ctx = await withAccounts(t, {
    accounts: [accountRecord('a', 1), accountRecord('b', 2)],
    activeAccountId: 'a',
    host,
  });
  ctx.behavior.dialogs.set(2, [dialog(100, 'B群')]);
  await until(async () => (await ctx.call('state')).status === 'ready');
  const watching = await ctx.tools.get('tg_watch')(
    { account: 'b', chat: '100', debounceSec: 1, minIntervalSec: 0 },
    { sessionId: 's1' },
  );
  assert.equal(watching.watching.accountId, 'b');
  assert.equal(watching.watching.accountLabel, 'Bob');
  const clientB = ctx.clientOf(2);
  assert.ok(clientB);
  ctx.behavior.dialogs.set(1, [dialog(100, 'A群')]);
  // 让 A 也完成连接并注册事件
  await ctx.tools.get('tg_list_chats')({ account: 'a' });
  const clientA = ctx.clientOf(1);

  await clientA.handlers[0]({ message: incoming(1, 100, 'A 的消息') });
  await sleep(1200);
  assert.equal(injected.length, 0);
  await clientB.handlers[0]({ message: incoming(1, 100, 'B 的消息') });
  await sleep(1200);
  assert.equal(injected.length, 1);
  assert.match(injected[0].text, /Bob/);
  assert.match(injected[0].text, /B 的消息/);
  assert.ok(claims.some((c) => c.key === 'tg:b:100:1'));
  assert.equal(injected[0].claimKey, 'tg:b:100:1');
  const store = await readStore(ctx.dataDir);
  assert.equal(store.accounts.find((a) => a.id === 'b').watches[0].accountId, 'b');
  assert.deepEqual(store.accounts.find((a) => a.id === 'a').watches, []);
});

test('agent 工具 account 参数支持 id/label/手机号/@username；非活动账号必须给 chat', async (t) => {
  const ctx = await withAccounts(t, {
    accounts: [accountRecord('a', 1), accountRecord('b', 2)],
    activeAccountId: 'a',
  });
  ctx.behavior.dialogs.set(1, [dialog(100, 'A群')]);
  ctx.behavior.dialogs.set(2, [dialog(100, 'B群')]);
  await until(async () => (await ctx.call('state')).status === 'ready');
  const tools = ctx.tools;
  const listed = await tools.get('tg_list_accounts')({});
  assert.equal(listed.activeAccountId, 'a');
  assert.deepEqual(listed.accounts.map((a) => a.label), ['Alice', 'Bob']);

  for (const ref of ['b', 'Bob', '+1002', '@bob', 'bob']) {
    const chats = await tools.get('tg_list_chats')({ account: ref });
    assert.equal(chats.chats[0].title, 'B群', ref);
  }
  await assert.rejects(
    () => tools.get('tg_get_messages')({ account: 'b' }),
    /必须提供 chat/,
  );
  await assert.rejects(
    () => tools.get('tg_current_chat')({ account: 'b' }),
    /当前活动账号/,
  );
  const msgs = await tools.get('tg_get_messages')({ account: '+1002', chat: '100' });
  assert.equal(msgs.messages.at(-1).text, 'from Bob');
  await tools.get('tg_send_message')({ account: '@bob', chat: '100', text: 'hello B' });
  assert.equal(ctx.clientOf(2).sent.length, 1);
  assert.equal(ctx.clientOf(2).sent[0].message, 'hello B');
  assert.equal(ctx.clientOf(1).sent.length, 0);
  await assert.rejects(
    () => tools.get('tg_list_chats')({ account: 'nobody' }),
    /找不到账号「nobody」.*可用账号.*Alice.*Bob/,
  );
});

test('手机登录：验证码类型展示、ResendCode、CancelCode、forceSMS、错误码与登录成功', async (t) => {
  assert.equal(classifySentCode(new Api.auth.SentCodeTypeApp({ length: 5 })), 'app');
  assert.equal(classifySentCode(new Api.auth.SentCodeTypeCall({ length: 5 })), 'call');
  assert.equal(classifySentCode(new Api.auth.SentCodeTypeFlashCall({ pattern: '123' })), 'flashcall');
  assert.equal(classifySentCode(new Api.auth.SentCodeTypeEmailCode({ emailPattern: 'x', length: 6 })), 'email');

  const dataDir = await mkdtemp(join(tmpdir(), 'tglogin-'));
  const handlers = new Map();
  const clients = [];
  const behavior = {};
  t.after(async () => {
    await deactivate().catch(() => {});
    useTelegramClient(null);
    await rm(dataDir, { recursive: true, force: true });
  });
  const sentCode = (type, hash = 'h1') => new Api.auth.SentCode({ type, phoneCodeHash: hash, timeout: 60 });
  class FakeLoginClient {
    constructor() {
      this.invokes = [];
      this.handlers = [];
      this.destroyed = false;
      clients.push(this);
    }
    setLogLevel() {}
    async connect() { return true; }
    async destroy() { this.destroyed = true; }
    async getMe() {
      const u = behavior.user ?? USERS[1];
      return new Api.User({ id: u.id, firstName: u.name, phone: u.phone, username: u.username, accessHash: 1n });
    }
    async getDialogs() { return []; }
    async getEntity() { return null; }
    async getInputEntity() { return null; }
    async invoke(req) {
      this.invokes.push(req);
      if (req instanceof Api.auth.SendCode) return behavior.sendCode(req);
      if (req instanceof Api.auth.ResendCode) return behavior.resendCode(req);
      if (req instanceof Api.auth.CancelCode) return behavior.cancelCode?.(req) ?? true;
      if (req instanceof Api.auth.SignIn) return behavior.signIn(req);
      if (req instanceof Api.account.GetPassword) return behavior.getPassword?.(req) ?? { hint: 'hint' };
      if (req instanceof Api.auth.CheckPassword) return behavior.checkPassword(req);
      if (req instanceof Api.account.GetNotifySettings) return { muteUntil: 0 };
      if (req instanceof Api.messages.GetDialogFilters) return { filters: [] };
      return {};
    }
    addEventHandler(fn) { this.handlers.push(fn); }
    get session() { return { save: () => behavior.session ?? sessionFor(1), dcId: 2 }; }
  }
  useTelegramClient(FakeLoginClient);
  await mountMain(
    (enso) => {
      const handle = enso.renderer.handle.bind(enso.renderer);
      enso.renderer.handle = (name, fn) => { handlers.set(name, fn); return handle(name, fn); };
      return activate(enso, { connectTimeoutMs: 200 });
    },
    { dir: new URL('../packages/enso.tgclient/', import.meta.url), dataDir, config: { notify: false } },
  );
  const call = (name, args = {}) => handlers.get(name)(args);

  behavior.sendCode = () => sentCode(new Api.auth.SentCodeTypeCall({ length: 5 }), 'h1');
  const phone = '+1001000001';
  let v = await call('login', { phone });
  assert.equal(v.status, 'code');
  assert.equal(v.codeVia, 'call');
  const loginClient = clients[0];

  behavior.resendCode = () => sentCode(new Api.auth.SentCodeTypeFlashCall({ pattern: '555' }), 'h2');
  v = await call('resendCode');
  assert.equal(v.status, 'code');
  assert.equal(v.codeVia, 'flashcall');
  const resendReq = loginClient.invokes.find((r) => r instanceof Api.auth.ResendCode);
  assert.equal(resendReq.phoneNumber, phone);
  assert.equal(resendReq.phoneCodeHash, 'h1');

  behavior.signIn = () => { const e = new Error('PHONE_CODE_INVALID'); e.errorMessage = 'PHONE_CODE_INVALID'; throw e; };
  v = await call('code', { code: '1' });
  assert.equal(v.error, '验证码不对');
  behavior.signIn = () => { const e = new Error('PHONE_CODE_EXPIRED'); e.errorMessage = 'PHONE_CODE_EXPIRED'; throw e; };
  v = await call('code', { code: '1' });
  assert.equal(v.error, '验证码已过期，请重新获取');
  behavior.signIn = () => { const e = new Error('FLOOD'); e.errorMessage = 'FLOOD_WAIT_7'; e.seconds = 7; throw e; };
  v = await call('code', { code: '1' });
  assert.equal(v.error, '操作太频繁，请 7 秒后再试');

  v = await call('cancel');
  assert.equal(v.status, 'setup');
  const cancelReq = loginClient.invokes.find((r) => r instanceof Api.auth.CancelCode);
  assert.equal(cancelReq.phoneNumber, phone);
  assert.equal(cancelReq.phoneCodeHash, 'h2');
  assert.equal(loginClient.destroyed, true);

  // forceSMS：先 SendCode 返回 App，客户端再调 ResendCode 要求短信，成功后登录
  behavior.sendCode = () => sentCode(new Api.auth.SentCodeTypeApp({ length: 5 }), 'ha');
  behavior.resendCode = () => sentCode(new Api.auth.SentCodeTypeSms(), 'hs');
  behavior.signIn = () => ({ user: new Api.User({ id: 101, firstName: 'Alice' }) });
  behavior.session = sessionFor(1);
  v = await call('login', { phone, forceSMS: true });
  assert.equal(v.status, 'code');
  assert.equal(v.codeVia, 'sms');
  const loginClient2 = clients[1];
  assert.equal(loginClient2.invokes.filter((r) => r instanceof Api.auth.SendCode).length, 1);
  assert.equal(loginClient2.invokes.filter((r) => r instanceof Api.auth.ResendCode).length, 1);
  v = await call('code', { code: '123456' });
  assert.equal(v.status, 'ready');
  assert.equal(v.me.name, 'Alice');
  assert.ok(v.accountId);
  const store = await readStore(dataDir);
  assert.equal(store.accounts.length, 1);
  assert.equal(store.activeAccountId, store.accounts[0].id);
  assert.equal(store.accounts[0].phone, phone);
  assert.equal(!!store.accounts[0].session, true);
});
