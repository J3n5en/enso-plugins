import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const html = await readFile(new URL('../packages/enso.tgclient/view.html', import.meta.url), 'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 宽松的假 DOM：没模拟的属性都当成空操作，只记录 innerHTML / hidden，够检查侧栏显示了什么
function fakeNode(id = '') {
  const classes = new Set();
  const node = {
    id,
    innerHTML: '',
    hidden: false,
    dataset: {},
    style: {},
    value: '',
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c), toggle: (c, on = !classes.has(c)) => (on ? classes.add(c) : classes.delete(c), on) },
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  };
  return new Proxy(node, {
    get: (t, k) => (k in t || typeof k === 'symbol' ? t[k] : () => fakeNode()),
    set: (t, k, v) => ((t[k] = v), true),
  });
}

const running = new Set();
test.afterEach(() => {
  for (const app of running) app.stop();
  running.clear();
});

function boot(call) {
  let stopped = false;
  const nodes = new Map();
  const created = [];
  const appended = [];
  const listeners = new Map();
  const byId = (id) => nodes.get(id) ?? nodes.set(id, fakeNode(id)).get(id);
  const mk = (id = '') => {
    const n = fakeNode(id);
    n.remove = () => {
      if (n.id) nodes.delete(n.id);
      const i = appended.indexOf(n);
      if (i >= 0) appended.splice(i, 1);
    };
    return n;
  };
  const document = mk('document');
  const body = mk('body');
  body.append = (node) => {
    appended.push(node);
    if (node?.id) nodes.set(node.id, node);
  };
  Object.assign(document, {
    getElementById: byId,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => {
      const n = mk();
      created.push(n);
      return n;
    },
    body,
    documentElement: mk('html'),
    visibilityState: 'visible',
    hasFocus: () => true,
    addEventListener: (type, fn) => {
      const arr = listeners.get(type) ?? [];
      arr.push(fn);
      listeners.set(type, arr);
    },
    removeEventListener() {},
  });
  const mem = new Map();
  const ctx = {
    document,
    localStorage: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) },
    ensoUI: { tooltip() {} },
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: clearTimeout,
    // 侧栏里的等待一律缩到 5ms，测试不用真等几秒
    setTimeout: (fn, ms) => (stopped ? 0 : setTimeout(fn, Math.min(ms ?? 0, 5))),
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    addEventListener: document.addEventListener,
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    navigator: { userAgent: 'test' },
    getSelection: () => '',
    innerWidth: 800,
    innerHeight: 600,
    IntersectionObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    console,
  };
  ctx.window = ctx;
  ctx.window.enso = { call: (...a) => (stopped ? new Promise(() => {}) : call(...a)) };
  createContext(ctx);
  runInContext(script, ctx);
  const app = { $: byId, stop: () => (stopped = true), ctx, created, appended, listeners };
  running.add(app);
  return app;
}

async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('等待超时');
    await sleep(5);
  }
}

const base = { me: null, phone: '', hint: '', codeVia: '', error: '', connecting: false, retryAt: 0, failures: 0, cursor: 0 };
// poll 没有新状态时挂起，模拟 25 秒长轮询，避免测试里空转
const idle = () => new Promise(() => {});

test('侧栏比后端先起来：第一次 state 失败后自动重试，连接超时显示失败原因和重试按钮而不是一直转圈', async () => {
  let n = 0;
  const calls = [];
  const { $ } = boot(async (method) => {
    calls.push(method);
    if (method === 'state') {
      if (++n === 1) throw new Error('插件还没启动');
      return { ...base, status: 'offline', error: '连接超时（30 秒没有响应）', retryAt: Date.now() + 60_000, failures: 2 };
    }
    if (method === 'poll') return idle();
    if (method === 'reconnect') return { ...base, status: 'offline', connecting: true, failures: 0 };
    throw new Error(`未预期的调用 ${method}`);
  });
  const auth = await until(() => /连接 Telegram 失败/.test($('auth').innerHTML) && $('auth').innerHTML);
  assert.equal(n, 2);
  assert.match(auth, /连接超时（30 秒没有响应）/);
  assert.match(auth, /自动重试/);
  assert.match(auth, /data-act="reconnect"/);
  assert.doesNotMatch(auth, /ui-spin/);
  assert.ok(calls.includes('poll'));
});

test('正在重连时显示转圈和上次失败原因', async () => {
  const { $ } = boot(async (method) => {
    if (method === 'state') return { ...base, status: 'connecting', connecting: true, error: '连不上 Telegram 服务器，请检查网络或代理', failures: 1 };
    if (method === 'poll') return idle();
    throw new Error(method);
  });
  const auth = await until(() => /正在连接 Telegram/.test($('auth').innerHTML) && $('auth').innerHTML);
  assert.match(auth, /ui-spin/);
  assert.match(auth, /第 2 次尝试/);
  assert.match(auth, /上次失败：连不上 Telegram 服务器/);
});

test('会话列表首次请求失败（后端还在拉取 / 超时）后退避自动重试，成功后显示列表', async () => {
  let tries = 0;
  const me = { id: '42', name: 'Me', phone: '', username: '', photo: false, premium: false };
  const { $ } = boot(async (method) => {
    if (method === 'state') return { ...base, status: 'ready', me };
    if (method === 'poll') return idle();
    if (method === 'watches') return { items: [] };
    if (method === 'dialogs') {
      if (++tries === 1) throw new Error('拉取会话列表超时，请检查网络');
      return { items: [{ id: '7', title: '测试群', kind: 'group', unread: 0, mentions: 0, date: 1_700_000_000, last: 'hi' }], more: false, folders: [] };
    }
    if (method === 'avatars') return { items: [] };
    throw new Error(method);
  });
  await until(() => /测试群/.test($('dialogs').innerHTML));
  assert.equal(tries, 2);
});

test('会话列表连续失败：自动重试有上限，最后显示原因和重试按钮', async () => {
  let tries = 0;
  const me = { id: '42', name: 'Me', phone: '', username: '', photo: false, premium: false };
  const { $ } = boot(async (method) => {
    if (method === 'state') return { ...base, status: 'ready', me };
    if (method === 'poll') return idle();
    if (method === 'watches') return { items: [] };
    if (method === 'dialogs') {
      tries++;
      throw new Error('拉取会话列表超时，请检查网络');
    }
    throw new Error(method);
  });
  await until(() => tries === 4 && /加载会话列表失败：拉取会话列表超时/.test($('dialogs').innerHTML) && !/秒后自动重试/.test($('dialogs').innerHTML));
  await sleep(100);
  assert.equal(tries, 4);
  assert.match($('dialogs').innerHTML, /data-act="dialogs"/);
});

test('Mini App 按钮有标识，点击提示后走系统浏览器；右键菜单新增转发/置顶/复制链接/投票', async () => {
  const calls = [];
  const me = { id: '42', name: 'Me', phone: '', username: '', photo: false, premium: false };
  const webapp = { t: '打开小程序', k: 'web_app', u: 'https://t.me/bot/app?startapp=1', webApp: true };
  const simple = { t: '打开网页', k: 'simple_web_view', u: 'https://example.com/page', simpleWebView: true };
  const msgs = [
    { id: 1, date: 1_700_000_001, out: false, from: '7', name: 'U7', text: 'hi', kb: [[webapp, simple]] },
    { id: 2, date: 1_700_000_002, out: false, from: '7', name: 'U7', text: '投票', media: { type: 'other', poll: true, question: '选哪个', label: '📊 投票：选哪个' } },
  ];
  const { $, ctx, appended, created, listeners } = boot(async (method, args) => {
    calls.push({ method, args });
    if (method === 'state') return { ...base, status: 'ready', me };
    if (method === 'poll') return idle();
    if (method === 'watches') return { items: [] };
    if (method === 'dialogs') return { items: [{ id: '7', title: '测试群', kind: 'group', unread: 0, mentions: 0, date: 1_700_000_000, last: 'hi', canSend: true, muted: false, pinned: false }], more: false, folders: [] };
    if (method === 'history') return { items: msgs, more: false };
    if (method === 'avatars') return {};
    if (method === 'read') return { ok: true };
    if (method === 'open') return { ok: true, kind: 'url' };
    if (method === 'press')
      return { ok: true, opened: false, needsUserGesture: true, kind: 'web_app', url: 'https://signed.example/app#tgWebAppData=abc' };
    if (method === 'mute') return { ok: true, muted: true };
    if (method === 'pinDialog') return { ok: true, pinned: true };
    if (method === 'markUnread') return { ok: true, unread: true };
    if (method === 'pollResults') return { poll: { question: '选哪个', closed: false, multiple: false, totalVoters: 2, options: [{ i: 0, text: '火锅', voters: 1, percent: 50 }, { i: 1, text: '寿司', voters: 1, percent: 50 }] } };
    throw new Error(`未预期的调用 ${method}`);
  });
  await until(() => /测试群/.test($('dialogs').innerHTML));
  await ctx.openChat('7');
  const html = $('msgs').innerHTML;
  assert.match(html, /Mini App/);
  assert.match(html, /data-act="press"/);

  await ctx.press({ dataset: { id: '1', r: '0', c: '0' }, classList: { add() {}, remove() {} } });
  const pressed = calls.find((c) => c.method === 'press');
  assert.equal(pressed?.args.chat, '7');
  assert.equal(pressed?.args.id, 1);
  assert.equal(pressed?.args.row, 0);
  assert.equal(pressed?.args.col, 0);
  assert.ok(created.some((n) => /Mini App/.test(n.textContent ?? '')));
  assert.ok(created.some((n) => /请再点一次/.test(n.textContent ?? '')), '链接没打开时要提示再点一次');

  await ctx.openCtx(2, 10, 10);
  const pollMenu = appended.find((n) => n.id === 'ctx');
  assert.match(pollMenu.innerHTML, /查看投票/);
  assert.match(pollMenu.innerHTML, /转发/);
  assert.match(pollMenu.innerHTML, /置顶/);
  assert.match(pollMenu.innerHTML, /复制链接/);

  await ctx.openCtx(1, 10, 10);
  const normalMenu = appended.find((n) => n.id === 'ctx');
  assert.doesNotMatch(normalMenu.innerHTML, /查看投票/);
  assert.match(normalMenu.innerHTML, /转发/);

  await ctx.openDialogCtx('7', 10, 10);
  const dlgMenu = appended.find((n) => n.id === 'ctx');
  assert.match(dlgMenu.innerHTML, /静音/);
  assert.match(dlgMenu.innerHTML, /置顶/);
  assert.match(dlgMenu.innerHTML, /标为未读/);

  // 点会话右键菜单里的「标为未读」会调用后端并更新本地状态
  const clickListener = (listeners.get('click') ?? []).find((fn) => String(fn).includes('markunread'));
  const t = fakeNode();
  t.dataset = { act: 'markunread', chat: '7' };
  t.closest = (sel) => (sel.startsWith('[data-href]') ? t : null);
  const target = { closest: (sel) => (sel.startsWith('[data-href]') ? t : null) };
  await clickListener({ target });
  await sleep(20);
  assert.ok(calls.some((c) => c.method === 'markUnread' && c.args.chat === '7'));

  await ctx.openPoll(2);
  await sleep(20);
  assert.ok(calls.some((c) => c.method === 'pollResults' && c.args.id === 2));
  const pollBox = appended.find((n) => n.id === 'ctx');
  assert.match(pollBox.innerHTML, /火锅/);
  assert.match(pollBox.innerHTML, /寿司/);
});

test('入群深链先弹确认框，确认后才带 confirm 重新调用 open', async () => {
  const calls = [];
  const me = { id: '42', name: 'Me', phone: '', username: '', photo: false, premium: false };
  let opens = 0;
  const { ctx, appended, listeners } = boot(async (method, args) => {
    calls.push({ method, args });
    if (method === 'state') return { ...base, status: 'ready', me };
    if (method === 'poll') return idle();
    if (method === 'watches') return { items: [] };
    if (method === 'dialogs') return { items: [], more: false, folders: [] };
    if (method === 'avatars') return { items: [] };
    if (method === 'open') {
      opens++;
      if (args.confirm === true) return { ok: true, kind: 'join', joined: true };
      return { ok: true, kind: 'join', requiresConfirm: true, invite: 'InviteHash', title: '邀请群', participants: 12, megagroup: true };
    }
    throw new Error(`未预期的调用 ${method}`);
  });
  await until(() => calls.some((c) => c.method === 'dialogs'));
  await ctx.openLink('https://t.me/+InviteHash');
  const box = appended.find((n) => n.id === 'ctx');
  assert.ok(box, '应弹出确认框');
  assert.match(box.innerHTML, /确认后将加入/);
  assert.match(box.innerHTML, /邀请群/);
  assert.match(box.innerHTML, /data-act="joinok"/);
  assert.equal(opens, 1, '首次只请求 open，不应入群');
  assert.ok(!calls.some((c) => c.method === 'open' && c.args.confirm), '首次不应带 confirm');

  const click = (listeners.get('click') ?? []).find((fn) => String(fn).includes("case 'joinok'"));
  assert.ok(click, '点击处理里应有 joinok 分支');
  const btn = fakeNode();
  btn.dataset = { act: 'joinok', url: 'https://t.me/+InviteHash' };
  btn.closest = (sel) => (sel.startsWith('[data-href]') ? btn : null);
  await click({ target: { closest: (sel) => (sel.startsWith('[data-href]') ? btn : null) } });
  await until(() => calls.some((c) => c.method === 'open' && c.args.confirm === true));
  assert.ok(
    calls.some((c) => c.method === 'open' && c.args.confirm === true && c.args.url === 'https://t.me/+InviteHash'),
    '确认后应带 confirm 重新调用',
  );
});

test('验证码登录页展示发送方式和重发/短信入口', async () => {
  const { $ } = boot(async (method) => {
    if (method === 'state') return { ...base, status: 'code', phone: '+8613800000000', codeVia: 'flashcall', codeNextType: 'sms' };
    if (method === 'accounts') return { activeAccountId: null, accounts: [] };
    if (method === 'poll') return idle();
    throw new Error(`未预期的调用 ${method}`);
  });
  const auth = await until(() => /闪信/.test($('auth').innerHTML) && $('auth').innerHTML);
  assert.match(auth, /data-act="resendCode"/);
  assert.match(auth, /data-act="forceSMS"/);
  // 下一步的投递方式要翻成人话，不能把 SentCodeTypeSms 这类类名塞给用户
  assert.match(auth, /接下来可能会改用你的手机短信/);
  assert.doesNotMatch(auth, /SentCodeType/);
});

test('二维码登录页展示二维码、刷新、取消和改用手机号入口', async () => {
  const calls = [];
  const booted = boot(async (method) => {
    calls.push(method);
    if (method === 'state')
      return { ...base, status: 'qr', loginMethod: 'qr', qrSvg: '<svg data-qr="1"></svg>', qrExpiresAt: Date.now() + 60_000, hasAccounts: false };
    if (method === 'accounts') return { activeAccountId: null, accounts: [] };
    if (method === 'poll') return idle();
    if (method === 'refreshQr')
      return { ...base, status: 'qr', loginMethod: 'qr', qrSvg: '<svg data-qr="2"></svg>', qrExpiresAt: Date.now() + 60_000, hasAccounts: false };
    if (method === 'cancel') return { ...base, status: 'setup', hasAccounts: false };
    throw new Error(`未预期的调用 ${method}`);
  });
  const auth = await until(() => /data-qr="1"/.test(booted.$('auth').innerHTML) && booted.$('auth').innerHTML);
  assert.match(auth, /data-act="refreshQr"/);
  assert.match(auth, /data-act="cancel"/);
  assert.match(auth, /data-act="authMethod" data-method="phone"/);
  const click = (booted.listeners.get('click') ?? []).find((fn) => String(fn).includes("case 'refreshQr'"));
  assert.ok(click, '点击处理里应有 refreshQr 分支');
  const makeBtn = (dataset) => {
    const btn = fakeNode();
    btn.dataset = dataset;
    btn.closest = (sel) => (sel.startsWith('[data-href]') ? btn : null);
    return btn;
  };
  const refresh = makeBtn({ act: 'refreshQr' });
  await click({ target: { closest: (sel) => (sel.startsWith('[data-href]') ? refresh : null) } });
  await until(() => /data-qr="2"/.test(booted.$('auth').innerHTML));
  assert.ok(calls.includes('refreshQr'));
  const phone = makeBtn({ act: 'authMethod', method: 'phone' });
  await click({ target: { closest: (sel) => (sel.startsWith('[data-href]') ? phone : null) } });
  await until(() => calls.includes('cancel'));
  await until(() => /data-form="login"/.test(booted.$('auth').innerHTML));
});

test('登录页提供手机号、二维码、导入 session、导入 tdata 四种方式', async () => {
  const booted = boot(async (method) => {
    if (method === 'state') return { ...base, status: 'setup', hasAccounts: false };
    if (method === 'accounts') return { activeAccountId: null, accounts: [] };
    if (method === 'poll') return idle();
    throw new Error(`未预期的调用 ${method}`);
  });
  const auth = await until(() => /data-method="session"/.test(booted.$('auth').innerHTML) && booted.$('auth').innerHTML);
  assert.match(auth, /data-method="qr"/);
  assert.match(auth, /data-method="tdata"/);
  assert.match(auth, /data-form="login"/);
  const click = (booted.listeners.get('click') ?? []).find((fn) => String(fn).includes("case 'authMethod'"));
  assert.ok(click, '点击处理里应有 authMethod 分支');
  const makeBtn = (dataset) => {
    const btn = fakeNode();
    btn.dataset = dataset;
    btn.closest = (sel) => (sel.startsWith('[data-href]') ? btn : null);
    return btn;
  };
  const pick = async (method) => {
    const btn = makeBtn({ act: 'authMethod', method });
    await click({ target: { closest: (sel) => (sel.startsWith('[data-href]') ? btn : null) } });
  };
  await pick('session');
  assert.match(booted.$('auth').innerHTML, /data-form="importSession"/);
  assert.match(booted.$('auth').innerHTML, /name="session"/);
  await pick('tdata');
  assert.match(booted.$('auth').innerHTML, /data-form="importTdata"/);
  assert.match(booted.$('auth').innerHTML, /name="passcode"/);
  await pick('qr');
  assert.match(booted.$('auth').innerHTML, /data-form="qr"/);
});

test('账号菜单列出账号、异常状态、添加/管理/退出/移除入口', async () => {
  const calls = [];
  const booted = boot(async (method) => {
    calls.push(method);
    if (method === 'state') return { ...base, status: 'ready', accountId: 'a', me: { id: '101', name: 'Alice', phone: '+1001', username: 'alice', photo: false, premium: false } };
    if (method === 'accounts') {
      return {
        activeAccountId: 'a',
        accounts: [
          { id: 'a', label: 'Alice', phone: '+1001', username: '@alice', active: true, status: 'ready', hasSession: true, authRequired: false },
          { id: 'b', label: 'Bob', phone: '+1002', username: '@bob', active: false, status: 'setup', hasSession: false, authRequired: true, authError: '登录已失效' },
        ],
      };
    }
    if (method === 'poll') return idle();
    if (method === 'watches') return { items: [] };
    if (method === 'dialogs') return { items: [], more: false, folders: [] };
    throw new Error(`未预期的调用 ${method}`);
  });
  await until(() => calls.includes('accounts') && /accountsMenu/.test(booted.$('me').innerHTML));
  await sleep(10);
  const box = { innerHTML: '' };
  booted.ctx.renderAccountMenu(box);
  assert.match(box.innerHTML, /Alice/);
  assert.match(box.innerHTML, /Bob/);
  assert.match(box.innerHTML, /登录已失效/);
  assert.match(box.innerHTML, /添加账号/);
  assert.match(box.innerHTML, /管理账号/);
  assert.match(box.innerHTML, /退出当前账号/);
  assert.match(box.innerHTML, /移除本地账号/);
});

test('机器人聊天头部有 Mini App 入口，点击按 auto 取链接打开，非机器人聊天不显示', async () => {
  const calls = [];
  const me = { id: '42', name: 'Me', phone: '', username: '', photo: false, premium: false };
  const { $, ctx } = boot(async (method, args) => {
    calls.push({ method, args });
    if (method === 'state') return { ...base, status: 'ready', me };
    if (method === 'poll') return idle();
    if (method === 'watches') return { items: [] };
    if (method === 'dialogs')
      return {
        items: [
          { id: '99', title: 'Bot', kind: 'bot', unread: 0, mentions: 0, date: 1_700_000_000, last: '', canSend: true },
          { id: '7', title: '测试群', kind: 'group', unread: 0, mentions: 0, date: 1_700_000_000, last: 'hi', canSend: true },
        ],
        more: false,
        folders: [],
      };
    if (method === 'avatars') return {};
    if (method === 'history') return { items: [], more: false };
    if (method === 'read') return { ok: true };
    if (method === 'openMiniApp')
      return { ok: true, opened: true, kind: 'main_mini_app', url: 'https://signed.example/app#tgWebAppData=abc' };
    throw new Error(`未预期的调用 ${method}`);
  });
  await until(() => /Bot/.test($('dialogs').innerHTML));
  await ctx.openChat('99');
  assert.match($('chat').innerHTML, /data-act="miniapp"/);
  await ctx.openMiniAppFromHeader();
  assert.ok(calls.some((c) => c.method === 'openMiniApp' && c.args.chat === '99' && c.args.kind === 'auto'));
  assert.ok(!calls.some((c) => c.method === 'miniappEntries'), '一次点击只取一个链接，不再额外查询入口');

  await ctx.openChat('7');
  assert.doesNotMatch($('chat').innerHTML, /data-act="miniapp"/);
});

test('侧栏 Mini App 入口没有可用入口时提示中文原因', async () => {
  const calls = [];
  const me = { id: '42', name: 'Me', phone: '', username: '', photo: false, premium: false };
  const { $, ctx, created } = boot(async (method, args) => {
    calls.push({ method, args });
    if (method === 'state') return { ...base, status: 'ready', me };
    if (method === 'poll') return idle();
    if (method === 'watches') return { items: [] };
    if (method === 'dialogs')
      return {
        items: [{ id: '99', title: 'Bot', kind: 'bot', unread: 0, mentions: 0, date: 1_700_000_000, last: '', canSend: true }],
        more: false,
        folders: [],
      };
    if (method === 'avatars') return {};
    if (method === 'history') return { items: [], more: false };
    if (method === 'read') return { ok: true };
    if (method === 'openMiniApp') throw new Error('这个机器人没有 Mini App 或网页菜单');
    throw new Error(`未预期的调用 ${method}`);
  });
  await until(() => /Bot/.test($('dialogs').innerHTML));
  await ctx.openChat('99');
  await ctx.openMiniAppFromHeader();
  assert.ok(created.some((n) => /没有 Mini App 或网页菜单/.test(n.textContent ?? '')));
});

test('旧缓存里的回复键盘只有 rows 文本数组也能渲染，不出现 undefined', async () => {
  const me = { id: '42', name: 'Me', phone: '', username: '', photo: false, premium: false };
  const { $, ctx } = boot(async (method) => {
    if (method === 'state') return { ...base, status: 'ready', me };
    if (method === 'poll') return idle();
    if (method === 'watches') return { items: [] };
    if (method === 'dialogs')
      return {
        items: [{ id: '7', title: 'Bot', kind: 'bot', unread: 0, mentions: 0, date: 1_700_000_000, last: 'hi', canSend: true }],
        more: false,
        folders: [],
      };
    if (method === 'avatars') return {};
    if (method === 'history')
      return { items: [{ id: 5, date: 1_700_000_001, out: false, from: '7', name: 'U7', text: 'hi', rk: { rows: [['甲', '乙']], once: false } }], more: false };
    if (method === 'read') return { ok: true };
    throw new Error(`未预期的调用 ${method}`);
  });
  await until(() => /Bot/.test($('dialogs').innerHTML));
  await ctx.openChat('7');
  await until(() => /甲/.test($('rkbd').innerHTML));
  assert.match($('rkbd').innerHTML, /乙/);
  assert.doesNotMatch($('rkbd').innerHTML, /undefined/);
});
