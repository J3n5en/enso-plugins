import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mountMain } from './enso-testing.mjs';
import { activate, deactivate, markupOf, miniAppEntries } from '../packages/enso.tgclient/main.mjs';
import { Api, getPeerId, returnBigInt } from '../packages/enso.tgclient/vendor/gramjs.mjs';

const person = (id, name, username, bot = false, botHasMainApp = false) =>
  new Api.User({
    id: BigInt(id),
    accessHash: 1n,
    firstName: name,
    ...(username ? { username } : {}),
    ...(bot ? { bot: true } : {}),
    ...(botHasMainApp ? { botHasMainApp: true } : {}),
  });

const peerIdOf = (p) => {
  try {
    return String(getPeerId(p));
  } catch {
    return String(p?.toString?.() ?? p);
  }
};

function baseMessage(chatId, id, opts = {}) {
  const chat = Number(chatId);
  const peerId = chat < 0
    ? new Api.PeerChannel({ channelId: BigInt(String(chat).replace(/^-100/, '')) })
    : new Api.PeerUser({ userId: BigInt(chat) });
  const defaultSender =
    chat === 99 ? person(99, 'Bot', 'bot', true, true)
      : chat === 97 ? person(97, 'NoMainBot', 'nom', true, false)
        : person(chat, `U${chat}`);
  const m = new Api.Message({
    id,
    peerId,
    fromId: new Api.PeerUser({ userId: BigInt(opts.senderId ?? (chat === 99 ? 99 : chat === 97 ? 97 : chat)) }),
    date: 1_700_000_000 + id,
    message: opts.text ?? '',
    out: !!opts.out,
    ...(opts.replyMarkup ? { replyMarkup: opts.replyMarkup } : {}),
  });
  m._sender = opts.sender ?? defaultSender;
  m.getSender = async () => m._sender;
  return m;
}

function inlineWebAppMarkup() {
  return new Api.ReplyInlineMarkup({
    rows: [
      new Api.KeyboardButtonRow({
        buttons: [
          new Api.KeyboardButtonWebView({ text: '打开小程序', url: 'https://t.me/bot/app' }),
          new Api.KeyboardButtonSimpleWebView({ text: '网页', url: 'https://example.com/page' }),
          new Api.KeyboardButtonUrl({ text: '官网', url: 'https://example.com/site' }),
        ],
      }),
    ],
  });
}

function replyKeyboardMarkup() {
  return new Api.ReplyKeyboardMarkup({
    rows: [
      new Api.KeyboardButtonRow({
        buttons: [
          new Api.KeyboardButton({ text: '普通' }),
          new Api.KeyboardButtonWebView({ text: '回复小程序', url: 'https://t.me/bot/reply-app' }),
          new Api.KeyboardButtonSimpleWebView({ text: '回复网页', url: 'https://example.com/reply-page' }),
          new Api.KeyboardButtonUrl({ text: '回复链接', url: 'https://example.com/reply-link' }),
        ],
      }),
    ],
    placeholder: '请选择',
    singleUse: true,
  });
}

async function setup(seed) {
  const dataDir = await mkdtemp(join(tmpdir(), 'tgmini-'));
  const handlers = new Map();
  const tools = new Map();
  const calls = [];
  const opened = [];
  const messages = new Map();
  const state = {
    fullUserMode: 'menu',
    fullUserError: false,
    webViewResult: null,
    failOpen: false,
    gestureRequired: false,
    openError: null,
    callbackUrl: null,
  };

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
      if (s === 'bot' || s === '99') return person(99, 'Bot', 'bot', true, true);
      if (s === '97') return person(97, 'NoMainBot', 'nom', true, false);
      if (s === '98') return person(98, 'Alice', 'alice');
      if (/^-?\d+$/.test(s)) {
        const n = Number(s);
        if (n < 0) return new Api.Channel({ id: BigInt(String(n).replace(/^-100/, '')), accessHash: 1n, title: `群${n}`, megagroup: true });
        return person(n, `U${n}`);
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
    async invoke(req) {
      calls.push({ kind: 'invoke', req });
      const cn = req.className;
      if (cn === 'messages.GetDialogFilters') return { filters: [] };
      if (cn === 'account.GetNotifySettings') return { muteUntil: 0 };
      if (cn === 'messages.RequestWebView' || cn === 'messages.RequestSimpleWebView' || cn === 'messages.RequestMainWebView') {
        if (state.webViewResult) return state.webViewResult(req, cn);
        const tag = cn === 'messages.RequestWebView' ? 'webview' : cn === 'messages.RequestSimpleWebView' ? 'simple' : 'main';
        return new Api.WebViewResultUrl({
          url: `https://mini.example/${tag}?from=${encodeURIComponent(req.url ?? '')}#tgWebAppData=query_id%3D1%26hash%3Dabc`,
          queryId: returnBigInt(123),
        });
      }
      if (cn === 'users.GetFullUser') {
        if (state.fullUserError) throw new Error('GET_FULL_USER_FAILED');
        const menuButton = state.fullUserMode === 'none' ? undefined : new Api.BotMenuButton({ text: '打开菜单', url: 'https://bot.example/menu' });
        const fullUser = new Api.UserFull({
          id: req.id?.userId ?? 99n,
          ...(menuButton ? { botInfo: new Api.BotInfo({ menuButton }) } : { botInfo: new Api.BotInfo({}) }),
        });
        return new Api.users.UserFull({ fullUser, users: [], chats: [] });
      }
      if (cn === 'bots.GetBotMenuButton') {
        return new Api.BotMenuButton({ text: '兜底菜单', url: 'https://bot.example/fallback' });
      }
      if (cn === 'messages.GetBotCallbackAnswer')
        return { message: '按下成功', alert: false, ...(state.callbackUrl ? { url: state.callbackUrl } : {}) };
      return {};
    },
  };

  const env = {
    messages,
    state,
    calls,
    opened,
    handlers,
    tools,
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
    host: {
      'ui.openExternal': async (url) => {
        if (state.gestureRequired) {
          const err = new Error('只能在用户操作触发的调用里打开链接');
          err.code = 'GESTURE_REQUIRED';
          throw err;
        }
        if (state.openError) throw new Error(String(state.openError).replaceAll('{url}', url));
        if (state.failOpen) throw new Error('OPEN_FAILED');
        opened.push(url);
        return { ok: true };
      },
    },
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

test('回复键盘按钮结构保留类型与 url，同时兼容旧的 rows 文本数组', () => {
  const { rk } = markupOf({ replyMarkup: replyKeyboardMarkup() }, { username: 'bot' });
  assert.deepEqual(rk.rows, [['普通', '回复小程序', '回复网页', '回复链接']]);
  assert.deepEqual(rk.buttons[0].map((b) => b.k), ['text', 'web_app', 'simple_web_view', 'url']);
  assert.equal(rk.buttons[0][1].u, 'https://t.me/bot/reply-app');
  assert.equal(rk.buttons[0][1].webApp, true);
  assert.equal(rk.buttons[0][2].simpleWebView, true);
  assert.equal(rk.buttons[0][3].u, 'https://example.com/reply-link');
  assert.equal(rk.once, true);
  assert.equal(rk.ph, '请选择');
});

test('入口提取：Main Mini App、bot 菜单按钮、内联与回复键盘按钮', () => {
  const bot = person(99, 'Bot', 'bot', true, true);
  const fullUser = new Api.users.UserFull({
    fullUser: new Api.UserFull({
      id: 99n,
      botInfo: new Api.BotInfo({ menuButton: new Api.BotMenuButton({ text: '打开菜单', url: 'https://bot.example/menu' }) }),
    }),
    users: [],
    chats: [],
  });
  const inline = baseMessage(99, 10, { replyMarkup: inlineWebAppMarkup() });
  const reply = baseMessage(99, 11, { replyMarkup: replyKeyboardMarkup() });
  const entries = miniAppEntries({ bot, fullUser, messages: [inline, reply] });
  assert.deepEqual(
    entries.map((e) => `${e.source}:${e.kind}`),
    [
      'bot:main_mini_app',
      'bot_menu:menu_button',
      'inline_keyboard:web_app',
      'inline_keyboard:simple_web_view',
      'inline_keyboard:url',
      'reply_keyboard:web_app',
      'reply_keyboard:simple_web_view',
      'reply_keyboard:url',
    ],
  );
  const inlineApp = entries.find((e) => e.source === 'inline_keyboard' && e.kind === 'web_app');
  assert.equal(inlineApp.messageId, 10);
  assert.equal(inlineApp.row, 0);
  assert.equal(inlineApp.col, 0);
  const replySimple = entries.find((e) => e.source === 'reply_keyboard' && e.kind === 'simple_web_view');
  assert.equal(replySimple.messageId, 11);
  assert.equal(replySimple.url, 'https://example.com/reply-page');
  assert.equal(entries[0].bot, '@bot');
});

test('tg_press_button：内联 web_app 走 RequestWebView 拿签名 URL 并在系统浏览器打开', () =>
  run((env) => {
    env.put(99, 10, { replyMarkup: inlineWebAppMarkup() });
  }, async (t) => {
    const r = await t.tool('tg_press_button', { chat: '99', id: 10, row: 0, col: 0 });
    assert.equal(r.ok, true);
    assert.equal(r.opened, true);
    assert.equal(r.kind, 'web_app');
    assert.equal(r.text, '打开小程序');
    assert.match(r.url, /^https:\/\/mini\.example\/webview/);
    assert.match(r.url, /#tgWebAppData=/);
    assert.deepEqual(t.opened, [r.url]);
    const rw = t.calls.find((c) => c.kind === 'invoke' && c.req.className === 'messages.RequestWebView');
    assert.ok(rw);
    assert.equal(rw.req.url, 'https://t.me/bot/app');
    assert.equal(rw.req.platform, 'ios');
    assert.equal(rw.req.peer instanceof Api.InputPeerUser, true);
    assert.equal(rw.req.peer.userId, 99n);
    assert.equal(rw.req.bot instanceof Api.InputUser, true);
    assert.equal(rw.req.bot.userId, 99n);
    assert.ok(!rw.req.fromBotMenu);
    assert.ok(!t.calls.some((c) => c.kind === 'invoke' && c.req.className === 'messages.GetBotCallbackAnswer'));
  }));

test('tg_press_button：url 按钮直接用系统浏览器打开，simple_web_view 走 RequestSimpleWebView', () =>
  run((env) => {
    env.put(99, 10, { replyMarkup: inlineWebAppMarkup() });
    env.put(99, 11, { replyMarkup: replyKeyboardMarkup() });
  }, async (t) => {
    const urlBtn = await t.tool('tg_press_button', { chat: '99', id: 10, row: 0, col: 2 });
    assert.equal(urlBtn.opened, true);
    assert.equal(urlBtn.kind, 'url');
    assert.equal(urlBtn.url, 'https://example.com/site');
    assert.equal(t.opened.at(-1), 'https://example.com/site');
    assert.ok(!t.calls.some((c) => c.kind === 'invoke' && c.req.className === 'messages.RequestWebView'));

    // 回复键盘里的 simple_web_view：只带 bot InputUser，不带 peer
    const simple = await t.tool('tg_press_button', { chat: '99', id: 11, row: 0, col: 2 });
    assert.equal(simple.opened, true);
    assert.equal(simple.kind, 'simple_web_view');
    assert.match(simple.url, /#tgWebAppData=/);
    const rsw = t.calls.find((c) => c.kind === 'invoke' && c.req.className === 'messages.RequestSimpleWebView');
    assert.ok(rsw);
    assert.equal(rsw.req.url, 'https://example.com/reply-page');
    assert.equal(rsw.req.bot instanceof Api.InputUser, true);
    assert.equal(rsw.req.bot.userId, 99n);
    assert.equal('peer' in rsw.req, false);

    // 回复键盘里的 web_app 走 RequestWebView，url 按钮直接打开
    const replyApp = await t.tool('tg_press_button', { chat: '99', id: 11, row: 0, col: 1 });
    assert.equal(replyApp.kind, 'web_app');
    const rw = t.calls.filter((c) => c.kind === 'invoke' && c.req.className === 'messages.RequestWebView').at(-1);
    assert.equal(rw.req.url, 'https://t.me/bot/reply-app');
    const replyLink = await t.tool('tg_press_button', { chat: '99', id: 11, row: 0, col: 3 });
    assert.equal(replyLink.kind, 'url');
    assert.equal(t.opened.at(-1), 'https://example.com/reply-link');
  }));

test('tg_press_button：找不到机器人实体、非 https、空返回与打开失败都有清晰中文错误', () =>
  run((env) => {
    env.put(98, 20, {
      replyMarkup: new Api.ReplyInlineMarkup({
        rows: [new Api.KeyboardButtonRow({ buttons: [new Api.KeyboardButtonWebView({ text: '小程序', url: 'https://t.me/bot/app' })] })],
      }),
    });
    env.put(99, 10, { replyMarkup: inlineWebAppMarkup() });
  }, async (t) => {
    await assert.rejects(t.tool('tg_press_button', { chat: '98', id: 20, row: 0, col: 0 }), /找不到.*机器人/);
    assert.equal(t.opened.length, 0);
    assert.ok(!t.calls.some((c) => c.kind === 'invoke' && c.req.className === 'messages.RequestWebView'));

    t.state.webViewResult = () => new Api.WebViewResultUrl({ url: 'http://insecure.example/app' });
    await assert.rejects(t.tool('tg_press_button', { chat: '99', id: 10, row: 0, col: 0 }), /https/);
    assert.equal(t.opened.length, 0);

    t.state.webViewResult = () => ({});
    await assert.rejects(t.tool('tg_press_button', { chat: '99', id: 10, row: 0, col: 0 }), /没有返回 https 链接/);
    assert.equal(t.opened.length, 0);

    t.state.webViewResult = null;
    t.state.failOpen = true;
    await assert.rejects(t.tool('tg_press_button', { chat: '99', id: 10, row: 0, col: 0 }), /打开系统浏览器失败/);
    assert.equal(t.opened.length, 0);
  }));

test('入口提取工具与打开菜单/Main Mini App（含 GetBotMenuButton 兜底与非机器人报错）', () =>
  run((env) => {
    env.put(99, 10, { replyMarkup: inlineWebAppMarkup() });
    env.put(99, 11, { replyMarkup: replyKeyboardMarkup() });
    env.put(97, 12, { replyMarkup: replyKeyboardMarkup() });
    env.put(98, 13, { replyMarkup: replyKeyboardMarkup() });
  }, async (t) => {
    const listed = await t.tool('tg_miniapp_entries', { chat: '99' });
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.bot, { id: '99', username: 'bot', mainMiniApp: true });
    assert.deepEqual(listed.menuButton, { text: '打开菜单', url: 'https://bot.example/menu' });
    assert.deepEqual(listed.entries.map((e) => `${e.source}:${e.kind}`), [
      'bot:main_mini_app',
      'bot_menu:menu_button',
      'inline_keyboard:web_app',
      'inline_keyboard:simple_web_view',
      'inline_keyboard:url',
      'reply_keyboard:web_app',
      'reply_keyboard:simple_web_view',
      'reply_keyboard:url',
    ]);
    const gu = t.calls.find((c) => c.kind === 'invoke' && c.req.className === 'users.GetFullUser');
    assert.equal(gu.req.id instanceof Api.InputUser, true);
    assert.equal(gu.req.id.userId, 99n);

    const main = await t.tool('tg_open_miniapp', { chat: '99', kind: 'main' });
    assert.equal(main.opened, true);
    assert.equal(main.kind, 'main_mini_app');
    assert.match(main.url, /^https:\/\/mini\.example\/main/);
    assert.match(main.url, /#tgWebAppData=/);
    const rmw = t.calls.find((c) => c.kind === 'invoke' && c.req.className === 'messages.RequestMainWebView');
    assert.ok(rmw);
    assert.equal(rmw.req.peer instanceof Api.InputPeerUser, true);
    assert.equal(rmw.req.bot instanceof Api.InputUser, true);
    assert.equal(rmw.req.bot.userId, 99n);

    const menu = await t.tool('tg_open_miniapp', { chat: '99', kind: 'menu' });
    assert.equal(menu.opened, true);
    assert.equal(menu.kind, 'menu_button');
    assert.match(menu.url, /^https:\/\/mini\.example\/webview/);
    const rw = t.calls.filter((c) => c.kind === 'invoke' && c.req.className === 'messages.RequestWebView').at(-1);
    assert.equal(rw.req.url, 'https://bot.example/menu');
    assert.equal(rw.req.fromBotMenu, true);
    assert.equal(rw.req.peer instanceof Api.InputPeerUser, true);
    assert.equal(rw.req.bot instanceof Api.InputUser, true);

    // auto：有 Main Mini App 就用它，没有就退回菜单按钮
    const autoMain = await t.tool('tg_open_miniapp', { chat: '99', kind: 'auto' });
    assert.equal(autoMain.kind, 'main_mini_app');
    const autoMenu = await t.tool('tg_open_miniapp', { chat: '97', kind: 'auto' });
    assert.equal(autoMenu.kind, 'menu_button');
    const autoMenuReq = t.calls.filter((c) => c.kind === 'invoke' && c.req.className === 'messages.RequestWebView').at(-1);
    assert.equal(autoMenuReq.req.fromBotMenu, true);

    await assert.rejects(t.tool('tg_open_miniapp', { chat: '98', kind: 'main' }), /不是机器人/);
    await assert.rejects(t.tool('tg_open_miniapp', { chat: '97', kind: 'main' }), /没有设置 Main Mini App/);

    // GetFullUser 没带 menuButton 时退回 bots.GetBotMenuButton
    t.state.fullUserMode = 'none';
    const fallback = await t.tool('tg_miniapp_entries', { chat: '97' });
    assert.deepEqual(fallback.menuButton, { text: '兜底菜单', url: 'https://bot.example/fallback' });
    assert.ok(t.calls.some((c) => c.kind === 'invoke' && c.req.className === 'bots.GetBotMenuButton'));
    assert.ok(fallback.entries.some((e) => e.kind === 'menu_button' && e.url === 'https://bot.example/fallback'));

    // 侧栏渲染器入口同样可用
    const uiList = await t.call('miniappEntries', { chat: '99' });
    assert.equal(uiList.entries.some((e) => e.kind === 'main_mini_app'), true);
    const uiOpen = await t.call('openMiniApp', { chat: '99', kind: 'main' });
    assert.equal(uiOpen.opened, true);
    const uiPress = await t.call('press', { chat: '99', id: 10, row: 0, col: 0 });
    assert.equal(uiPress.kind, 'web_app');
    assert.equal(uiPress.opened, true);
  }));

test('agent 工具拿不到用户手势时返回待点击的签名链接，不抛宿主错误', () =>
  run((env) => {
    env.put(99, 10, { replyMarkup: inlineWebAppMarkup() });
  }, async (t) => {
    t.state.gestureRequired = true;
    const press = await t.tool('tg_press_button', { chat: '99', id: 10, row: 0, col: 0 });
    assert.equal(press.opened, false);
    assert.equal(press.needsUserGesture, true);
    assert.match(press.url, /#tgWebAppData=/);
    assert.match(press.hint, /侧栏/);
    assert.equal(t.opened.length, 0);

    const main = await t.tool('tg_open_miniapp', { chat: '99', kind: 'main' });
    assert.equal(main.opened, false);
    assert.equal(main.needsUserGesture, true);
    assert.match(main.url, /#tgWebAppData=/);
    assert.equal(t.opened.length, 0);

    const link = await t.tool('tg_press_button', { chat: '99', id: 10, row: 0, col: 2 });
    assert.equal(link.opened, false);
    assert.equal(link.url, 'https://example.com/site');
    assert.equal(t.opened.length, 0);
  }));

test('打开浏览器失败时不把签名 URL 的 hash / query_id 写进错误信息', () =>
  run((env) => {
    env.put(99, 10, { replyMarkup: inlineWebAppMarkup() });
  }, async (t) => {
    t.state.openError = '系统拒绝打开 {url}';
    await assert.rejects(
      t.tool('tg_press_button', { chat: '99', id: 10, row: 0, col: 0 }),
      (e) => {
        assert.match(e.message, /打开系统浏览器失败/);
        assert.doesNotMatch(e.message, /tgWebAppData/);
        assert.doesNotMatch(e.message, /query_id/);
        return true;
      },
    );
  }));

test('回调按钮返回的链接带进工具结果，不静默丢弃', () =>
  run((env) => {
    env.put(99, 30, {
      replyMarkup: new Api.ReplyInlineMarkup({
        rows: [new Api.KeyboardButtonRow({ buttons: [new Api.KeyboardButtonCallback({ text: '回调', data: Buffer.from('cb') })] })],
      }),
    });
  }, async (t) => {
    t.state.callbackUrl = 'https://example.com/after-callback';
    t.state.gestureRequired = true;
    const r = await t.tool('tg_press_button', { chat: '99', id: 30, row: 0, col: 0, confirm: true });
    assert.equal(r.text, '按下成功');
    assert.equal(r.url, 'https://example.com/after-callback');
    assert.equal(r.opened, false);
    assert.equal(r.needsUserGesture, true);
  }));
