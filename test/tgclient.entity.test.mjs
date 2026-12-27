import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Api } from '../packages/enso.tgclient/vendor/gramjs.mjs';
import { mountMain } from './enso-testing.mjs';
import { activate, deactivate } from '../packages/enso.tgclient/main.mjs';

const INPUT_ENTITY_ERROR =
  'Could not find the input entity for {"userId":"1111111","className":"PeerUser"}.\n' +
  '         Please read https://docs.telethon.dev/en/stable/concepts/entities.html to find out more details.';

const user = (id) => new Api.User({ id: BigInt(id), accessHash: 1n, firstName: `U${id}` });
const message = (chatId, sender) => ({
  id: 7,
  date: 1_700_000_000,
  out: false,
  chatId: BigInt(chatId),
  senderId: sender.id,
  sender,
  message: 'hello',
});

async function setup(t, { getEntity, getMessages, dialogs = [] } = {}) {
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
    async getDialogs() { return dialogs; },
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
      return activate(enso, { client });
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
  return { calls, call };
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
