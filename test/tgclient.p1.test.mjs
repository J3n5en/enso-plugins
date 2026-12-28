import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Api, StringSession, returnBigInt } from '../packages/enso.tgclient/vendor/gramjs.mjs';
import { readTdataAccounts } from '../packages/enso.tgclient/tdata.mjs';
import { mountMain } from './enso-testing.mjs';
import { activate, deactivate, useTelegramClient } from '../packages/enso.tgclient/main.mjs';

const { createCipheriv, createHash, pbkdf2Sync, scryptSync } = nodeCrypto;
const argon2Sync = nodeCrypto.argon2Sync;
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

const telethonSessionFor = (key, dc = 2) => {
  const ip = Buffer.from([149, 154, 167, 51]);
  const port = Buffer.alloc(2);
  port.writeUInt16BE(443, 0);
  const buf = Buffer.concat([Buffer.from([dc]), ip, port, Buffer.alloc(256, key)]);
  const body = buf.toString('base64url');
  return `1${body}${'='.repeat((4 - (body.length % 4)) % 4)}`;
};

const USERS = {
  1: { id: 101, name: 'Alice', phone: '+1001', username: 'alice' },
  2: { id: 202, name: 'Bob', phone: '+1002', username: 'bob' },
};
const userOf = (key) => {
  const u = USERS[key] ?? USERS[1];
  return new Api.User({ id: u.id, firstName: u.name, phone: u.phone, username: u.username, accessHash: 1n });
};
const meOf = (key) => {
  const u = USERS[key] ?? USERS[1];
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
const readStore = async (dataDir) => JSON.parse(await readFile(join(dataDir, 'accounts.json'), 'utf8'));

async function withLogin(t, { accounts, activeAccountId, behavior = {} } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'tgp1-'));
  const handlers = new Map();
  const clients = [];
  t.after(async () => {
    await deactivate().catch(() => {});
    useTelegramClient(null);
    await rm(dataDir, { recursive: true, force: true });
  });
  if (accounts) {
    await writeFile(join(dataDir, 'accounts.json'), JSON.stringify({ version: 1, activeAccountId, accounts }), { mode: 0o600 });
  }
  class FakeClient {
    constructor(session) {
      this.keyByte = session?._key?.[0] ?? 0;
      this.dcId = session?._dcId ?? 2;
      this.handlers = [];
      this.invokes = [];
      this.destroyed = false;
      this.switchedDc = null;
      this.sessionString = sessionFor(this.keyByte || 1);
      clients.push(this);
    }
    setLogLevel() {}
    async connect() { return behavior.connect ? behavior.connect(this) : true; }
    async destroy() { this.destroyed = true; }
    async _switchDC(dcId) {
      this.switchedDc = dcId;
      this.dcId = dcId;
      behavior.switched?.(dcId, this);
    }
    async getMe() {
      if (behavior.getMe) return behavior.getMe(this);
      return userOf(this.keyByte || 1);
    }
    async getDialogs() { return []; }
    async getEntity() { return null; }
    async getInputEntity() { return null; }
    async invoke(req) {
      this.invokes.push(req);
      if (req instanceof Api.auth.ExportLoginToken) {
        if (behavior.exportLoginToken) return behavior.exportLoginToken(req, this);
        throw new Error('没有配置 ExportLoginToken');
      }
      if (req instanceof Api.auth.ImportLoginToken) {
        if (behavior.importLoginToken) return behavior.importLoginToken(req, this);
        throw new Error('没有配置 ImportLoginToken');
      }
      if (req instanceof Api.account.GetPassword) return behavior.getPassword ? behavior.getPassword(req, this) : { hint: '宠物名' };
      if (req instanceof Api.auth.CheckPassword) {
        if (behavior.checkPassword) return behavior.checkPassword(req, this);
        return { user: userOf(this.keyByte || 1) };
      }
      if (req instanceof Api.account.GetNotifySettings) return { muteUntil: 0 };
      if (req instanceof Api.messages.GetDialogFilters) return { filters: [] };
      if (req instanceof Api.auth.LogOut) return true;
      return {};
    }
    addEventHandler(fn) { this.handlers.push(fn); }
    get session() { return { save: () => this.sessionString, dcId: this.dcId }; }
  }
  useTelegramClient(FakeClient);
  await mountMain(
    (enso) => {
      const handle = enso.renderer.handle.bind(enso.renderer);
      enso.renderer.handle = (name, fn) => {
        handlers.set(name, fn);
        return handle(name, fn);
      };
      return activate(enso, { connectTimeoutMs: 300, retryMs: [60_000] });
    },
    {
      dir: new URL('../packages/enso.tgclient/', import.meta.url),
      dataDir,
      config: { notify: false },
    },
  );
  const call = (name, args = {}) => handlers.get(name)(args);
  return { dataDir, clients, behavior, call, client: () => clients.at(-1) };
}

const nowSec = () => Math.floor(Date.now() / 1000);

const GOOD_PRIME = Buffer.from([
  0xc7, 0x1c, 0xae, 0xb9, 0xc6, 0xb1, 0xc9, 0x04, 0x8e, 0x6c, 0x52, 0x2f,
  0x70, 0xf1, 0x3f, 0x73, 0x98, 0x0d, 0x40, 0x23, 0x8e, 0x3e, 0x21, 0xc1,
  0x49, 0x34, 0xd0, 0x37, 0x56, 0x3d, 0x93, 0x0f, 0x48, 0x19, 0x8a, 0x0a,
  0xa7, 0xc1, 0x40, 0x58, 0x22, 0x94, 0x93, 0xd2, 0x25, 0x30, 0xf4, 0xdb,
  0xfa, 0x33, 0x6f, 0x6e, 0x0a, 0xc9, 0x25, 0x13, 0x95, 0x43, 0xae, 0xd4,
  0x4c, 0xce, 0x7c, 0x37, 0x20, 0xfd, 0x51, 0xf6, 0x94, 0x58, 0x70, 0x5a,
  0xc6, 0x8c, 0xd4, 0xfe, 0x6b, 0x6b, 0x13, 0xab, 0xdc, 0x97, 0x46, 0x51,
  0x29, 0x69, 0x32, 0x84, 0x54, 0xf1, 0x8f, 0xaf, 0x8c, 0x59, 0x5f, 0x64,
  0x24, 0x77, 0xfe, 0x96, 0xbb, 0x2a, 0x94, 0x1d, 0x5b, 0xcd, 0x1d, 0x4a,
  0xc8, 0xcc, 0x49, 0x88, 0x07, 0x08, 0xfa, 0x9b, 0x37, 0x8e, 0x3c, 0x4f,
  0x3a, 0x90, 0x60, 0xbe, 0xe6, 0x7c, 0xf9, 0xa4, 0xa4, 0xa6, 0x95, 0x81,
  0x10, 0x51, 0x90, 0x7e, 0x16, 0x27, 0x53, 0xb5, 0x6b, 0x0f, 0x6b, 0x41,
  0x0d, 0xba, 0x74, 0xd8, 0xa8, 0x4b, 0x2a, 0x14, 0xb3, 0x14, 0x4e, 0x0e,
  0xf1, 0x28, 0x47, 0x54, 0xfd, 0x17, 0xed, 0x95, 0x0d, 0x59, 0x65, 0xb4,
  0xb9, 0xdd, 0x46, 0x58, 0x2d, 0xb1, 0x17, 0x8d, 0x16, 0x9c, 0x6b, 0xc4,
  0x65, 0xb0, 0xd6, 0xff, 0x9c, 0xa3, 0x92, 0x8f, 0xef, 0x5b, 0x9a, 0xe4,
  0xe4, 0x18, 0xfc, 0x15, 0xe8, 0x3e, 0xbe, 0xa0, 0xf8, 0x7f, 0xa9, 0xff,
  0x5e, 0xed, 0x70, 0x05, 0x0d, 0xed, 0x28, 0x49, 0xf4, 0x7b, 0xf9, 0x59,
  0xd9, 0x56, 0x85, 0x0c, 0xe9, 0x29, 0x85, 0x1f, 0x0d, 0x81, 0x15, 0xf6,
  0x35, 0xb1, 0x05, 0xee, 0x2e, 0x4e, 0x15, 0xd0, 0x4b, 0x24, 0x54, 0xbf,
  0x6f, 0x4f, 0xad, 0xf0, 0x34, 0xb1, 0x04, 0x03, 0x11, 0x9c, 0xd8, 0xe3,
  0xb9, 0x2f, 0xcc, 0x5b,
]);
const modPow = (base, exp, mod) => {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
};
const passwordObject = (hint = '宠物名') => {
  const p = BigInt(`0x${GOOD_PRIME.toString('hex')}`);
  const B = modPow(3n, 0x123456789abcdef123456789n, p);
  const srpB = Buffer.from(B.toString(16).padStart(512, '0'), 'hex');
  const currentAlgo = new Api.PasswordKdfAlgoSHA256SHA256PBKDF2HMACSHA512iter100000SHA256ModPow({
    salt1: Buffer.alloc(16, 1),
    salt2: Buffer.alloc(16, 2),
    g: 3,
    p: GOOD_PRIME,
  });
  return new Api.account.Password({ srpId: 1n, currentAlgo, srp_B: srpB, hint });
};

test('二维码登录：展示、手动刷新、DC 迁移/多步新 token 后完成并保存账号', async (t) => {
  const tokenA = Buffer.from('qr-token-a');
  const tokenB = Buffer.from('qr-token-b');
  const migrateToken = Buffer.from('qr-migrate-token');
  const tokenC = Buffer.from('qr-token-c');
  const expires = nowSec() + 120;
  const queue = [
    new Api.auth.LoginToken({ expires, token: tokenA }),
    new Api.auth.LoginToken({ expires, token: tokenB }),
    new Api.auth.LoginTokenMigrateTo({ dcId: 4, token: migrateToken }),
    new Api.auth.LoginTokenSuccess({ authorization: new Api.auth.Authorization({ user: userOf(1) }) }),
  ];
  let importCount = 0;
  const ctx = await withLogin(t, {
    behavior: {
      exportLoginToken: () => queue.shift(),
      importLoginToken: (req) => {
        importCount++;
        if (importCount === 1) return new Api.auth.LoginToken({ expires, token: tokenC });
        throw new Error('不应再次 ImportLoginToken');
      },
    },
  });

  let v = await ctx.call('qr');
  assert.equal(v.status, 'qr');
  assert.equal(v.loginMethod, 'qr');
  assert.match(v.qrSvg, /^<svg /);
  assert.ok(v.qrExpiresAt > Date.now());
  const svgA = v.qrSvg;
  assert.ok(!JSON.stringify(v).includes(tokenA.toString('base64url')), '状态里不应出现二维码 token 明文');
  assert.equal('qrToken' in v, false);
  const c = ctx.client();
  assert.equal(c.invokes.filter((r) => r instanceof Api.auth.ExportLoginToken).length, 1);

  v = await ctx.call('refreshQr');
  assert.equal(v.status, 'qr');
  assert.notEqual(v.qrSvg, svgA);
  const svgB = v.qrSvg;
  assert.equal(c.invokes.filter((r) => r instanceof Api.auth.ExportLoginToken).length, 2);

  c.handlers[0](new Api.UpdateLoginToken({}));
  await until(() => importCount === 1 && v && ctx.client().switchedDc === 4);
  v = await ctx.call('state');
  assert.equal(v.status, 'qr');
  assert.notEqual(v.qrSvg, svgB, 'DC 迁移后返回的新 token 应刷新二维码');
  const importReq = c.invokes.find((r) => r instanceof Api.auth.ImportLoginToken);
  assert.ok(importReq.token.equals(migrateToken));
  await sleep(30);

  c.handlers[0](new Api.UpdateLoginToken({}));
  v = await until(async () => {
    const s = await ctx.call('state');
    return s.status === 'ready' && s;
  });
  assert.equal(v.me.name, 'Alice');
  assert.equal(v.loginMethod, null);
  assert.ok(v.accountId);
  assert.equal(c.destroyed, false);
  const store = await readStore(ctx.dataDir);
  assert.equal(store.accounts.length, 1);
  assert.equal(store.activeAccountId, store.accounts[0].id);
  assert.equal(store.accounts[0].userId, '101');
  assert.equal(!!store.accounts[0].session, true);
  assert.ok(!JSON.stringify(v).includes(tokenC.toString('base64url')));
});

test('二维码登录：过期自动刷新、取消与两步验证密码', async (t) => {
  const tokenA = Buffer.from('qr-expire-a');
  const tokenB = Buffer.from('qr-expire-b');
  let n = 0;
  const ctx = await withLogin(t, {
    behavior: {
      exportLoginToken: () => {
        n++;
        return new Api.auth.LoginToken({
          expires: n === 1 ? nowSec() + 1 : nowSec() + 120,
          token: n === 1 ? tokenA : tokenB,
        });
      },
    },
  });
  let v = await ctx.call('qr');
  assert.equal(v.status, 'qr');
  const firstSvg = v.qrSvg;
  await until(() => n >= 2, 3500);
  v = await ctx.call('state');
  assert.notEqual(v.qrSvg, firstSvg);
  const c = ctx.client();
  v = await ctx.call('cancel');
  assert.equal(v.status, 'setup');
  assert.equal(c.destroyed, true);
  assert.equal(c.invokes.some((r) => r instanceof Api.auth.CancelCode), false);
  await deactivate();

  let passwordCalls = 0;
  const ctx2 = await withLogin(t, {
    behavior: {
      exportLoginToken: (() => {
        let first = true;
        return () => {
          if (first) {
            first = false;
            return new Api.auth.LoginToken({ expires: nowSec() + 120, token: tokenA });
          }
          const e = new Error('SESSION_PASSWORD_NEEDED');
          e.errorMessage = 'SESSION_PASSWORD_NEEDED';
          throw e;
        };
      })(),
      getPassword: () => passwordObject(),
      checkPassword: () => {
        passwordCalls++;
        if (passwordCalls === 1) {
          const e = new Error('PASSWORD_HASH_INVALID');
          e.errorMessage = 'PASSWORD_HASH_INVALID';
          throw e;
        }
        return { user: userOf(2) };
      },
      getMe: () => userOf(2),
    },
  });
  v = await ctx2.call('qr');
  assert.equal(v.status, 'qr');
  const c2 = ctx2.client();
  c2.handlers[0](new Api.UpdateLoginToken({}));
  v = await until(async () => {
    const s = await ctx2.call('state');
    return s.status === 'password' && s;
  });
  assert.equal(v.hint, '宠物名');
  assert.equal(v.loginMethod, 'qr');
  v = await ctx2.call('password', { password: 'wrong' });
  assert.equal(v.status, 'password');
  assert.equal(v.error, '两步验证密码不对');
  v = await ctx2.call('password', { password: 'right' });
  v = await until(async () => {
    const s = await ctx2.call('state');
    return s.status === 'ready' && s;
  });
  assert.equal(v.me.name, 'Bob');
  const store = await readStore(ctx2.dataDir);
  assert.equal(store.accounts.length, 1);
  assert.equal(store.accounts[0].userId, '202');
});

test('二维码登录：首次生成超时后迟到的 token 不会覆盖错误状态', async (t) => {
  const token = Buffer.from('qr-late-token');
  const ctx = await withLogin(t, {
    behavior: {
      exportLoginToken: () =>
        new Promise((resolve) => {
          setTimeout(() => resolve(new Api.auth.LoginToken({ expires: nowSec() + 120, token })), 450);
        }),
    },
  });
  let v = await ctx.call('qr');
  assert.equal(v.status, 'setup');
  assert.match(v.error, /连接超时/);
  assert.equal(v.qrSvg, '');
  await sleep(250);
  v = await ctx.call('state');
  assert.equal(v.status, 'setup');
  assert.match(v.error, /连接超时/);
  assert.equal(v.qrSvg, '');
});

test('二维码登录：扫码后获取两步验证信息失败时显示错误且不产生未处理拒绝', async (t) => {
  const token = Buffer.from('qr-pwd-fail');
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  let exportCount = 0;
  const ctx = await withLogin(t, {
    behavior: {
      exportLoginToken: () => {
        exportCount++;
        if (exportCount === 1) return new Api.auth.LoginToken({ expires: nowSec() + 120, token });
        const e = new Error('SESSION_PASSWORD_NEEDED');
        e.errorMessage = 'SESSION_PASSWORD_NEEDED';
        throw e;
      },
      getPassword: () => {
        throw new Error('获取两步验证信息失败');
      },
    },
  });
  let v = await ctx.call('qr');
  assert.equal(v.status, 'qr');
  ctx.client().handlers[0](new Api.UpdateLoginToken({}));
  v = await until(async () => {
    const s = await ctx.call('state');
    return s.error && s;
  }, 1000);
  assert.equal(v.status, 'qr');
  assert.match(v.error, /获取两步验证信息失败/);
  await sleep(20);
  assert.equal(unhandled.length, 0);
});

test('二维码登录：取消后迟到的登录令牌不会重新显示二维码', async (t) => {
  const token = Buffer.from('qr-cancel-late');
  let startExport;
  const exportStarted = new Promise((r) => {
    startExport = r;
  });
  let finishExport;
  const ctx = await withLogin(t, {
    behavior: {
      exportLoginToken: () =>
        new Promise((resolve) => {
          finishExport = () => resolve(new Api.auth.LoginToken({ expires: nowSec() + 120, token }));
          startExport();
        }),
    },
  });
  const pending = ctx.call('qr');
  await exportStarted;
  await ctx.call('cancel');
  finishExport();
  await pending;
  const s = await ctx.call('state');
  assert.equal(s.status, 'setup');
  assert.equal(s.qrSvg, '');
});

test('二维码登录：DC 迁移后需要两步验证密码再完成', async (t) => {
  const token = Buffer.from('qr-migrate-password');
  let exportCount = 0;
  let importCount = 0;
  const ctx = await withLogin(t, {
    behavior: {
      exportLoginToken: () => {
        exportCount++;
        if (exportCount === 1) return new Api.auth.LoginToken({ expires: nowSec() + 120, token });
        return new Api.auth.LoginTokenMigrateTo({ dcId: 4, token: Buffer.from('migrate-password') });
      },
      importLoginToken: () => {
        importCount++;
        const e = new Error('SESSION_PASSWORD_NEEDED');
        e.errorMessage = 'SESSION_PASSWORD_NEEDED';
        throw e;
      },
      getPassword: () => passwordObject(),
      checkPassword: () => ({ user: userOf(1) }),
      getMe: () => userOf(1),
    },
  });
  let v = await ctx.call('qr');
  assert.equal(v.status, 'qr');
  ctx.client().handlers[0](new Api.UpdateLoginToken({}));
  v = await until(async () => {
    const s = await ctx.call('state');
    return s.status === 'password' && s;
  }, 1000);
  assert.equal(ctx.client().switchedDc, 4);
  assert.equal(importCount, 1);
  v = await ctx.call('password', { password: 'right' });
  assert.equal(v.status, 'ready');
  assert.equal(v.me.name, 'Alice');
});

test('导入 session string：GramJS / Telethon 格式、失效与格式错误脱敏', async (t) => {
  const ctx = await withLogin(t);
  const good = sessionFor(1);
  let v = await ctx.call('importSession', { session: good });
  assert.equal(v.status, 'ready');
  assert.equal(v.me.name, 'Alice');
  assert.equal(v.loginMethod, null);
  assert.ok(!JSON.stringify(v).includes(good));
  let store = await readStore(ctx.dataDir);
  assert.equal(store.accounts.length, 1);
  assert.equal(store.activeAccountId, store.accounts[0].id);
  assert.equal(store.accounts[0].phone, '+1001');
  assert.equal(store.accounts[0].session, good);

  const telethon = telethonSessionFor(2);
  v = await ctx.call('importSession', { session: telethon });
  assert.equal(v.status, 'ready');
  assert.equal(v.me.name, 'Bob');
  store = await readStore(ctx.dataDir);
  assert.equal(store.accounts.length, 2);
  assert.equal(store.accounts.find((a) => a.id === store.activeAccountId).userId, '202');

  const bad = 'not-a-session-string';
  v = await ctx.call('importSession', { session: bad });
  assert.equal(v.status, 'setup');
  assert.equal(v.loginMethod, 'session');
  assert.match(v.error, /session string 格式不对/);
  assert.ok(!JSON.stringify(v).includes(bad));
  v = await ctx.call('cancel');
  assert.equal(v.status, 'ready');

  const short = '1AAAA';
  v = await ctx.call('importSession', { session: short });
  assert.equal(v.status, 'setup');
  assert.match(v.error, /格式不对|损坏/);
  assert.ok(!v.error.includes(short));
  await ctx.call('cancel');

  const expired = sessionFor(3);
  ctx.behavior.getMe = () => {
    const e = new Error('AUTH_KEY_UNREGISTERED');
    e.errorMessage = 'AUTH_KEY_UNREGISTERED';
    throw e;
  };
  v = await ctx.call('importSession', { session: expired });
  assert.equal(v.status, 'setup');
  assert.match(v.error, /已失效/);
  assert.ok(!JSON.stringify(v).includes(expired));
  store = await readStore(ctx.dataDir);
  assert.equal(store.accounts.length, 2);
});

test('导入 session string：同一账号不重复创建', async (t) => {
  const ctx = await withLogin(t, {
    accounts: [accountRecord('a', 1)],
    activeAccountId: 'a',
  });
  await until(async () => (await ctx.call('state')).status === 'ready');
  const v = await ctx.call('importSession', { session: sessionFor(1) });
  assert.equal(v.status, 'ready');
  assert.equal(v.accountId, 'a');
  const store = await readStore(ctx.dataDir);
  assert.equal(store.accounts.length, 1);
  assert.equal(store.accounts[0].id, 'a');
  assert.equal(store.activeAccountId, 'a');
});

const sha1 = (...parts) => {
  const h = createHash('sha1');
  for (const p of parts) h.update(p);
  return h.digest();
};
const aesKeyAndIv = (key, msgKey) => {
  const a = sha1(msgKey, key.subarray(8, 40));
  const b = sha1(key.subarray(40, 56), msgKey, key.subarray(56, 72));
  const c = sha1(key.subarray(72, 104), msgKey);
  const d = sha1(msgKey, key.subarray(104, 136));
  return {
    aesKey: Buffer.concat([a.subarray(0, 8), b.subarray(8, 20), c.subarray(4, 16)]),
    iv: Buffer.concat([a.subarray(8, 20), b.subarray(0, 8), c.subarray(16, 20), d.subarray(0, 8)]),
  };
};
const igeEncrypt = (key, iv, data) => {
  const cipher = createCipheriv('aes-256-ecb', key, null);
  cipher.setAutoPadding(false);
  const out = Buffer.alloc(data.length);
  let prevCipher = iv.subarray(0, 16);
  let prevPlain = iv.subarray(16, 32);
  for (let off = 0; off < data.length; off += 16) {
    const block = data.subarray(off, off + 16);
    const x = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) x[i] = block[i] ^ prevCipher[i];
    const enc = cipher.update(x);
    for (let i = 0; i < 16; i++) out[off + i] = enc[i] ^ prevPlain[i];
    prevCipher = out.subarray(off, off + 16);
    prevPlain = block;
  }
  cipher.final();
  return out;
};
const encryptLocal = (key, data) => {
  const len = 4 + data.length;
  const pad = (16 - (len % 16)) % 16;
  const plain = Buffer.alloc(len + pad);
  plain.writeUInt32LE(len, 0);
  data.copy(plain, 4);
  const msgKey = sha1(plain).subarray(0, 16);
  const { aesKey, iv } = aesKeyAndIv(key, msgKey);
  return Buffer.concat([msgKey, igeEncrypt(aesKey, iv, plain)]);
};
const qba = (buf) => {
  const l = Buffer.alloc(4);
  l.writeUInt32BE(buf.length, 0);
  return Buffer.concat([l, buf]);
};
const qbaNull = () => Buffer.from([0xff, 0xff, 0xff, 0xff]);
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n, 0);
  return b;
};
const tdfFile = (version, payload) => {
  const magic = Buffer.from('TDF$');
  const v = Buffer.alloc(4);
  v.writeUInt32LE(version, 0);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(payload.length, 0);
  const digest = createHash('md5').update(payload).update(size).update(v).update(magic).digest();
  return Buffer.concat([magic, v, payload, digest]);
};
const i32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n, 0);
  return b;
};
const i64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(BigInt(n), 0);
  return b;
};
const dirNameFor = (dataName) => {
  const d = createHash('md5').update(dataName, 'utf8').digest();
  let out = '';
  for (let i = 0; i < 8; i++) {
    const byte = d[i].toString(16).padStart(2, '0').toUpperCase();
    out += byte[1] + byte[0];
  }
  return out;
};
const accountDataName = (index) => (index > 0 ? `data#${index + 1}` : 'data');
const modernLocalKey = (passBuf, salt) => {
  const hash = createHash('sha512').update(salt).update(passBuf).update(salt).digest();
  return pbkdf2Sync(hash, salt, passBuf.length ? 100000 : 1, 256, 'sha512');
};

async function buildTdata({
  version = 3001014,
  passcode = '',
  accounts,
  salt = Buffer.alloc(32, 7),
  newKeyFormat = false,
  kdf = { kind: 2, memory: 1024, time: 8, parallel: 1 },
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'tdata-'));
  const localKey = Buffer.from(Array.from({ length: 256 }, (_, i) => (i * 7 + 3) & 255));
  const passBuf = Buffer.from(passcode, 'utf8');
  const mainIndex = accounts.find((a) => a.main)?.index ?? accounts[0].index;
  const info = Buffer.concat([i32(accounts.length), ...accounts.map((a) => i32(a.index)), i32(mainIndex)]);
  const infoEnc = encryptLocal(localKey, info);
  let keyPayload;
  if (newKeyFormat) {
    const openSalt = Buffer.alloc(32, 9);
    let openKeyEnc = null;
    const wraps = [];
    if (passcode) {
      const wrapSalt = Buffer.alloc(16, 13);
      let wrapKey;
      if (kdf.kind === 0) {
        wrapKey = modernLocalKey(passBuf, wrapSalt);
      } else if (kdf.kind === 2) {
        wrapKey = scryptSync(passBuf, wrapSalt, 256, { N: kdf.memory, r: kdf.time, p: kdf.parallel, maxmem: 192 * 1024 * 1024 });
      } else if (kdf.kind === 1) {
        if (typeof argon2Sync !== 'function') throw new Error('当前 Node 不支持 argon2Sync');
        wrapKey = argon2Sync('argon2id', {
          message: passBuf,
          nonce: wrapSalt,
          parallelism: kdf.parallel,
          tagLength: 256,
          memory: kdf.memory,
          passes: kdf.time,
        });
      } else {
        throw new Error(`未知 KDF ${kdf.kind}`);
      }
      wraps.push(
        Buffer.concat([
          u32(kdf.kind),
          u32(1),
          u32(kdf.memory),
          u32(kdf.time),
          u32(kdf.parallel),
          qba(wrapSalt),
          qba(encryptLocal(wrapKey, localKey)),
        ]),
      );
    } else {
      openKeyEnc = encryptLocal(modernLocalKey(Buffer.alloc(0), openSalt), localKey);
    }
    const trailer = Buffer.concat([u32(0x4b443200), u32(2), u32(passcode ? 1 : 0), u32(wraps.length), ...wraps]);
    keyPayload = Buffer.concat([qba(openSalt), openKeyEnc ? qba(openKeyEnc) : qbaNull(), qba(infoEnc), qba(trailer)]);
  } else {
    let passKey;
    if (version < 2001014) {
      passKey = pbkdf2Sync(passBuf, salt, passBuf.length ? 4000 : 4, 136, 'sha1');
    } else {
      const passHash = createHash('sha512').update(salt).update(passBuf).update(salt).digest();
      passKey = pbkdf2Sync(passHash, salt, passBuf.length ? 100000 : 1, 256, 'sha512');
    }
    keyPayload = Buffer.concat([qba(salt), qba(encryptLocal(passKey, localKey)), qba(infoEnc)]);
  }
  await writeFile(
    join(dir, 'key_datas'),
    tdfFile(version, keyPayload),
  );
  for (const acct of accounts) {
    const mtp = Buffer.concat([
      i32(-1),
      i32(-1),
      i64(acct.userId),
      i32(acct.dcId),
      i32(1),
      i32(acct.dcId),
      acct.authKey,
      i32(0),
    ]);
    const blocks = Buffer.concat([i32(0x4b), i32(mtp.length), mtp]);
    const enc = encryptLocal(localKey, blocks);
    const name = dirNameFor(accountDataName(acct.index));
    await mkdir(join(dir, name), { recursive: true });
    await writeFile(join(dir, `${name}s`), tdfFile(version, qba(enc)));
  }
  return dir;
}

test('导入 tdata：新版格式、多账号与主账号、session 正确且输出脱敏', async (t) => {
  const key1 = Buffer.alloc(256, 1);
  const key2 = Buffer.alloc(256, 2);
  const dir = await buildTdata({
    accounts: [
      { index: 0, dcId: 2, userId: 101, authKey: key1 },
      { index: 1, dcId: 4, userId: 202, authKey: key2, main: true },
    ],
  });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const parsed = await readTdataAccounts(dir);
  assert.equal(parsed.accounts.length, 2);
  assert.equal(parsed.accounts[0].main, true);
  assert.equal(parsed.accounts[0].dcId, 4);
  assert.equal(parsed.accounts[0].userId, '202');
  const mainSession = new StringSession(parsed.accounts[0].session);
  assert.equal(mainSession._dcId, 4);
  assert.ok(mainSession._key.equals(key2));
  assert.ok(!JSON.stringify(parsed).includes(key2.toString('hex')));

  const ctx = await withLogin(t);
  let v = await ctx.call('importTdata', { path: dir });
  assert.equal(v.status, 'ready');
  assert.equal(v.me.name, 'Bob');
  assert.equal(v.loginMethod, null);
  const stateJson = JSON.stringify(v);
  assert.ok(!stateJson.includes(key2.toString('hex')));
  assert.ok(!stateJson.includes(key2.toString('base64')));
  const store = await readStore(ctx.dataDir);
  assert.equal(store.accounts.length, 2);
  assert.equal(store.accounts.find((a) => a.id === store.activeAccountId).userId, '202');
  assert.equal(store.accounts.filter((a) => a.session).length, 2);
});

test('导入 tdata：本地密码、旧版本格式与明确错误提示', async (t) => {
  const key1 = Buffer.alloc(256, 1);
  const dir = await buildTdata({
    passcode: '1234',
    accounts: [{ index: 0, dcId: 2, userId: 101, authKey: key1, main: true }],
  });
  const legacyDir = await buildTdata({
    version: 1000000,
    accounts: [{ index: 0, dcId: 2, userId: 101, authKey: key1, main: true }],
  });
  const badDir = await mkdtemp(join(tmpdir(), 'tdata-bad-'));
  const emptyDir = await mkdtemp(join(tmpdir(), 'tdata-empty-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(legacyDir, { recursive: true, force: true });
    await rm(badDir, { recursive: true, force: true });
    await rm(emptyDir, { recursive: true, force: true });
  });
  await writeFile(join(badDir, 'key_datas'), Buffer.from('TDF$garbage'));

  const ctx = await withLogin(t);
  let v = await ctx.call('importTdata', { path: dir });
  assert.equal(v.status, 'setup');
  assert.equal(v.loginMethod, 'tdata');
  assert.match(v.error, /本地密码/);
  assert.ok(!JSON.stringify(v).includes(key1.toString('hex')));
  v = await ctx.call('importTdata', { path: dir, passcode: 'wrong' });
  assert.equal(v.status, 'setup');
  assert.match(v.error, /密码不对/);
  v = await ctx.call('importTdata', { path: dir, passcode: '1234' });
  assert.equal(v.status, 'ready');
  assert.equal(v.me.name, 'Alice');
  assert.equal((await readStore(ctx.dataDir)).accounts.length, 1);

  v = await ctx.call('importTdata', { path: join(dir, 'missing') });
  assert.equal(v.status, 'setup');
  assert.match(v.error, /找不到 tdata 目录/);
  v = await ctx.call('importTdata', { path: emptyDir });
  assert.match(v.error, /找不到 key_datas/);
  v = await ctx.call('importTdata', { path: badDir });
  assert.match(v.error, /TDF\$|太短/);

  const legacy = await ctx.call('importTdata', { path: legacyDir });
  assert.equal(legacy.status, 'ready');
  assert.equal(legacy.me.name, 'Alice');
});

test('导入 tdata：新版 key_datas 支持无密码与 scrypt 本地密码包装', async (t) => {
  const key1 = Buffer.alloc(256, 1);
  const accounts = [{ index: 0, dcId: 2, userId: 101, authKey: key1, main: true }];
  const noPwdDir = await buildTdata({ version: 7005004, newKeyFormat: true, accounts });
  const pwdDir = await buildTdata({
    version: 7005004,
    newKeyFormat: true,
    passcode: '1234',
    kdf: { kind: 2, memory: 1024, time: 8, parallel: 1 },
    accounts,
  });
  t.after(async () => {
    await rm(noPwdDir, { recursive: true, force: true });
    await rm(pwdDir, { recursive: true, force: true });
  });

  const ctx = await withLogin(t);
  let v = await ctx.call('importTdata', { path: noPwdDir });
  assert.equal(v.status, 'ready');
  assert.equal(v.me.name, 'Alice');
  assert.equal((await readStore(ctx.dataDir)).accounts.length, 1);

  v = await ctx.call('importTdata', { path: pwdDir });
  assert.equal(v.status, 'setup');
  assert.match(v.error, /本地密码/);
  v = await ctx.call('importTdata', { path: pwdDir, passcode: 'wrong' });
  assert.equal(v.status, 'setup');
  assert.match(v.error, /密码不对/);
  v = await ctx.call('importTdata', { path: pwdDir, passcode: '1234' });
  assert.equal(v.status, 'ready');
  assert.equal(v.me.name, 'Alice');
  assert.equal((await readStore(ctx.dataDir)).accounts.length, 1);
});

test('导入 tdata：新版 key_datas 的 Argon2id 本地密码包装', { skip: typeof argon2Sync !== 'function' }, async (t) => {
  const key1 = Buffer.alloc(256, 1);
  const dir = await buildTdata({
    version: 7005004,
    newKeyFormat: true,
    passcode: '1234',
    kdf: { kind: 1, memory: 1024, time: 1, parallel: 1 },
    accounts: [{ index: 0, dcId: 2, userId: 101, authKey: key1, main: true }],
  });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ctx = await withLogin(t);
  let v = await ctx.call('importTdata', { path: dir, passcode: 'wrong' });
  assert.equal(v.status, 'setup');
  assert.match(v.error, /密码不对/);
  v = await ctx.call('importTdata', { path: dir, passcode: '1234' });
  assert.equal(v.status, 'ready');
  assert.equal(v.me.name, 'Alice');
});
