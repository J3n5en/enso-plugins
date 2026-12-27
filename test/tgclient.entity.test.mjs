import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Api, getPeerId } from '../packages/enso.tgclient/vendor/gramjs.mjs';
import { mountMain } from './enso-testing.mjs';
import { activate, deactivate } from '../packages/enso.tgclient/main.mjs';

const INPUT_ENTITY_ERROR =
  'Could not find the input entity for {"userId":"1111111","className":"PeerUser"}.\n' +
  '         Please read https://docs.telethon.dev/en/stable/concepts/entities.html to find out more details.';

const user = (id) => new Api.User({ id: BigInt(id), accessHash: 1n, firstName: `U${id}` });
// 会话列表里的 Dialog 形状：id 与 entities 的键一致（用户正数、频道 -100…），entity 才是 accessHash 的来源
const dialogOf = (entity, extra = {}) => ({
  id: String(getPeerId(entity)),
  entity,
  dialog: { notifySettings: { muteUntil: 0 }, readOutboxMaxId: 0 },
  isUser: entity instanceof Api.User,
  title: entity.firstName ?? entity.title ?? '',
  unreadCount: 0,
  unreadMentionsCount: 0,
  date: 1_700_000_000,
  message: { id: 1, date: 1_700_000_000, out: false, message: 'hi', sender: null },
  pinned: false,
  ...extra,
});
const message = (chatId, sender) => ({
  id: 7,
  date: 1_700_000_000,
  out: false,
  chatId: BigInt(chatId),
  senderId: sender.id,
  sender,
  message: 'hello',
});

async function setup(t, { getEntity, getMessages, dialogs = [], getDialogs, invoke, opts = {} } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'tg-entity-'));
  const handlers = new Map();
  const calls = [];
  t.after(async () => {
    await deactivate().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });
  const client = {
    session: { save: () => 'sess' },
    async connect() {},
    async checkAuthorization() { return true; },
    async getMe() { return user('1'); },
    async destroy() {},
    addEventHandler() {},
    async getDialogs() { return getDialogs ? getDialogs() : dialogs; },
    async getEntity(ref) {
      calls.push({ kind: 'getEntity', ref });
      return getEntity ? getEntity(ref) : null;
    },
    async getMessages(entity, opts = {}) {
      calls.push({ kind: 'getMessages', entity });
      if (getMessages) return getMessages(entity, opts);
      // 模拟 GramJS：只拿裸数字 id 时 entity 缓存里找不到 PeerUser
      if (!(entity instanceof Api.User)) throw new Error(INPUT_ENTITY_ERROR);
      return [message('1111111', entity)];
    },
    async invoke(req) {
      calls.push({ kind: 'invoke', req });
      if (invoke) {
        const r = invoke(req);
        if (r !== undefined) return r;
      }
      if (req instanceof Api.messages.GetDialogFilters) return { filters: [] };
      if (req instanceof Api.account.GetNotifySettings) return { muteUntil: 0 };
      return {};
    },
  };
  await mountMain(
    (enso) => {
      const handle = enso.renderer.handle.bind(enso.renderer);
      enso.renderer.handle = (name, fn) => {
        handlers.set(name, fn);
        return handle(name, fn);
      };
      return activate(enso, { client, ...opts });
    },
    {
      dir: new URL('../packages/enso.tgclient/', import.meta.url),
      dataDir,
      config: { notify: false },
    },
  );
  const call = (name, args = {}) => handlers.get(name)(args);
  for (let i = 0; i < 200; i++) {
    if ((await call('state')).status === 'ready') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  return { calls, call, client };
}

test('history：聊天 entity 未缓存时先解析 PeerUser 再 getMessages', async (t) => {
  const { calls, call } = await setup(t, {
    getEntity: (ref) => (String(ref) === '1111111' ? user('1111111') : null),
  });
  const r = await call('history', { chat: '1111111', limit: 10 });
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].text, 'hello');
  const resolved = calls.findIndex((c) => c.kind === 'getEntity' && String(c.ref) === '1111111');
  const fetched = calls.findIndex((c) => c.kind === 'getMessages');
  assert.ok(resolved >= 0, '应当先解析未缓存的 entity');
  assert.ok(resolved < fetched, '解析必须发生在 getMessages 之前');
  const peer = calls[fetched].entity;
  assert.ok(peer instanceof Api.User, 'getMessages 应收到解析后的 User，而不是裸数字 id');
  assert.equal(String(peer.id), '1111111');
});

test('history：entity 解析失败时返回清晰错误而不是 GramJS 原始堆栈', async (t) => {
  const { call } = await setup(t, {
    getEntity: () => null,
  });
  await assert.rejects(call('history', { chat: '1111111', limit: 10 }), (e) => {
    assert.match(e.message, /找不到.*1111111|找不到.*聊天/);
    assert.doesNotMatch(e.message, /Could not find the input entity/);
    return true;
  });
});

test('history：getMessages 仍报找不到 entity 时也转成清晰错误', async (t) => {
  const { call } = await setup(t, {
    getEntity: (ref) => (String(ref) === '1111111' ? user('1111111') : null),
    getMessages: () => { throw new Error(INPUT_ENTITY_ERROR); },
  });
  await assert.rejects(call('history', { chat: '1111111', limit: 10 }), (e) => {
    assert.match(e.message, /找不到.*1111111|找不到.*聊天/);
    assert.doesNotMatch(e.message, /Could not find the input entity/);
    return true;
  });
});

test('history：会话列表已加载时直接用列表里的 entity，不再请求 getEntity', async (t) => {
  const target = user('1111111');
  const { calls, call } = await setup(t, {
    dialogs: [dialogOf(target)],
    getEntity: () => null,
  });
  const r = await call('history', { chat: '1111111', limit: 10 });
  assert.equal(r.items.length, 1);
  assert.equal(calls.filter((c) => c.kind === 'getEntity').length, 0, '列表里有 entity 时不该再走网络解析');
  const fetched = calls.find((c) => c.kind === 'getMessages');
  assert.ok(fetched.entity instanceof Api.User, 'getMessages 应收到解析后的 User');
  assert.equal(String(fetched.entity.id), '1111111');
});

test('history：会话列表卡住时有界失败，不会永久挂住', { timeout: 5000 }, async (t) => {
  const { call } = await setup(t, {
    getDialogs: () => new Promise(() => {}),
    opts: { listTimeoutMs: 60 },
  });
  const started = Date.now();
  await assert.rejects(call('history', { chat: '1111111', limit: 10 }), (e) => {
    assert.match(e.message, /找不到|超时/);
    assert.doesNotMatch(e.message, /Could not find the input entity/);
    return true;
  });
  assert.ok(Date.now() - started < 3000, '会话列表超时后必须尽快返回');
});

test('history：解析 entity 超时时报超时，不伪装成「找不到聊天」', { timeout: 5000 }, async (t) => {
  const { call } = await setup(t, {
    getEntity: () => new Promise(() => {}),
    opts: { resolveTimeoutMs: 60 },
  });
  const started = Date.now();
  await assert.rejects(call('history', { chat: '1111111', limit: 10 }), (e) => {
    assert.match(e.message, /超时/);
    assert.doesNotMatch(e.message, /找不到/);
    return true;
  });
  assert.ok(Date.now() - started < 3000, 'getEntity 卡住时必须按超时返回');
});

test('topics：论坛群的 entity 未缓存时先解析再请求话题列表', async (t) => {
  const forum = new Api.Channel({ id: 1234567890n, accessHash: 2n, title: 'Forum', forum: true, megagroup: true });
  const chat = String(getPeerId(forum));
  // 会话列表为空（模拟主进程刚重启、预加载还没回填），entity 只能靠 getEntity 拿到
  const { calls, call } = await setup(t, {
    getDialogs: () => [],
    getEntity: (ref) => (String(ref) === chat ? forum : null),
    invoke: (req) => {
      if (!(req instanceof Api.channels.GetForumTopics)) return undefined;
      if (!(req.channel instanceof Api.Channel)) throw new Error(INPUT_ENTITY_ERROR);
      return { users: [], chats: [], messages: [], topics: [], count: 0 };
    },
  });
  const r = await call('topics', { chat });
  assert.deepEqual(r.items, []);
  const called = calls.find((c) => c.kind === 'invoke' && c.req instanceof Api.channels.GetForumTopics);
  assert.ok(called.req.channel instanceof Api.Channel, '话题列表请求应收到解析后的 Channel，而不是裸数字 id');
});

const sessionFor = (key) => {
  const dc = Buffer.from([2]);
  const addr = Buffer.from('127.0.0.1');
  const alen = Buffer.alloc(2);
  alen.writeInt16BE(addr.length, 0);
  const port = Buffer.alloc(2);
  port.writeInt16BE(443, 0);
  return `1${Buffer.concat([dc, alen, addr, port, Buffer.alloc(256, key)]).toString('base64')}`;
};
const accountRecord = (id, key) => ({
  id,
  phone: `+100${key}`,
  session: sessionFor(key),
  userId: String(key),
  label: `A${key}`,
  me: { id: String(key), name: `A${key}`, phone: `+100${key}`, photo: false, premium: false },
  authRequired: false,
  authError: '',
  watches: [],
});

async function setupAccounts(t, keys) {
  const dataDir = await mkdtemp(join(tmpdir(), 'tg-entities-'));
  await writeFile(
    join(dataDir, 'accounts.json'),
    JSON.stringify({ version: 1, activeAccountId: `acc${keys[0]}`, accounts: keys.map((k) => accountRecord(`acc${k}`, k)) }),
    { mode: 0o600 },
  );
  const handlers = new Map();
  const calls = new Map();
  const clients = new Map();
  const clientOf = (key) => {
    if (!clients.has(key)) {
      const list = [];
      calls.set(key, list);
      clients.set(key, {
        session: { save: () => sessionFor(key) },
        async connect() {},
        async checkAuthorization() { return true; },
        async getMe() { return user(String(key)); },
        async destroy() {},
        addEventHandler() {},
        // 只有 1 号账号的会话列表里有 1111111
        async getDialogs() { return key === 1 ? [dialogOf(user('1111111'))] : []; },
        async getEntity(ref) { list.push({ kind: 'getEntity', ref }); return null; },
        async getMessages(entity, opts = {}) {
          list.push({ kind: 'getMessages', entity, opts });
          if (!(entity instanceof Api.User) || String(entity.id) !== '1111111') throw new Error(INPUT_ENTITY_ERROR);
          return [message('1111111', entity)];
        },
        async invoke(req) {
          list.push({ kind: 'invoke', req });
          if (req instanceof Api.messages.GetDialogFilters) return { filters: [] };
          if (req instanceof Api.account.GetNotifySettings) return { muteUntil: 0 };
          return {};
        },
      });
    }
    return clients.get(key);
  };
  t.after(async () => {
    await deactivate().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });
  await mountMain(
    (enso) => {
      const handle = enso.renderer.handle.bind(enso.renderer);
      enso.renderer.handle = (name, fn) => {
        handlers.set(name, fn);
        return handle(name, fn);
      };
      return activate(enso, { client: (owner) => clientOf(Number(owner.id.replace('acc', ''))) });
    },
    {
      dir: new URL('../packages/enso.tgclient/', import.meta.url),
      dataDir,
      config: { notify: false },
    },
  );
  const call = (name, args = {}) => handlers.get(name)(args);
  const ready = async () => {
    for (let i = 0; i < 300; i++) {
      const st = await call('state');
      if (st.status === 'ready') return st;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('等待账号连接超时');
  };
  return { call, calls, ready };
}

test('多账号：切换账号后不用旧账号的 entity，也不把旧 entity 交给新账号的客户端', async (t) => {
  const { call, calls, ready } = await setupAccounts(t, [1, 2]);
  await ready();
  const first = await call('history', { chat: '1111111', limit: 10 });
  assert.equal(first.items.length, 1);
  assert.equal(String(calls.get(1).find((c) => c.kind === 'getMessages').entity.id), '1111111');

  await call('switchAccount', { id: 'acc2' });
  await ready();
  await assert.rejects(call('history', { chat: '1111111', limit: 10 }), /找不到/);
  assert.equal(calls.get(2).filter((c) => c.kind === 'getMessages').length, 0, '2 号账号不该收到 1 号账号的聊天');
});
