// 看板页：秘书会话的「发送到当前会话」走 submitAsOwner，其余走 send。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

function textOf(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return (node.children || []).map(textOf).join('');
}

function matches(node, sel) {
  if (!node || typeof node === 'string' || !sel.startsWith('.')) return false;
  const tokens = String(node.className || '').split(/\s+/).filter(Boolean);
  return sel.slice(1).split('.').every((token) => tokens.includes(token));
}

function walk(node, visit) {
  if (!node || typeof node === 'string') return;
  visit(node);
  for (const child of node.children || []) walk(child, visit);
}

function find(node, sel) {
  let hit = null;
  walk(node, (item) => {
    if (!hit && matches(item, sel)) hit = item;
  });
  return hit;
}

function element(tag) {
  const node = {
    tag,
    children: [],
    style: {},
    dataset: {},
    attrs: {},
    className: '',
    parentElement: null,
    offsetWidth: 160,
    offsetHeight: 40,
    classList: {
      add(token) {
        const tokens = new Set(node.className.split(/\s+/).filter(Boolean));
        tokens.add(token);
        node.className = [...tokens].join(' ');
      },
      remove(token) {
        node.className = node.className.split(/\s+/).filter((item) => item && item !== token).join(' ');
      },
      toggle(token, on) {
        const has = node.className.split(/\s+/).includes(token);
        const next = on === undefined ? !has : on;
        next ? node.classList.add(token) : node.classList.remove(token);
        return next;
      },
    },
    setAttribute(key, value) {
      node.attrs[key] = String(value);
      if (key.startsWith('data-')) node.dataset[key.slice(5)] = String(value);
    },
    getAttribute(key) {
      return node.attrs[key];
    },
    append(...kids) {
      for (const kid of kids) {
        if (kid == null || kid === false) continue;
        if (typeof kid !== 'string' && typeof kid !== 'number') kid.parentElement = node;
        node.children.push(kid);
      }
    },
    replaceChildren(...kids) {
      node.children = [];
      node.append(...kids);
    },
    querySelector(sel) {
      return find(node, sel);
    },
    querySelectorAll(sel) {
      const found = [];
      walk(node, (item) => {
        if (matches(item, sel)) found.push(item);
      });
      return found;
    },
    getBoundingClientRect() {
      return { top: 10, right: 180, bottom: 30, left: 20, width: 160, height: 20 };
    },
    contains() {
      return false;
    },
    focus() {},
    remove() {},
    addEventListener() {},
  };
  return node;
}

async function mount(page) {
  const html = await readFile(new URL('../packages/enso.kanban/kanban.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const calls = [];
  const submits = [];
  const ids = { stat: element('span'), toasts: element('div'), board: element('div') };
  ids.stat.id = 'stat';
  ids.toasts.id = 'toasts';
  ids.board.id = 'board';
  const body = element('body');
  body.append(ids.stat, ids.toasts, ids.board);
  const document = {
    body,
    documentElement: { clientWidth: 800, clientHeight: 600 },
    activeElement: null,
    createElement: (tag) => element(tag),
    getElementById: (id) => ids[id] ?? null,
    addEventListener() {},
    querySelector: (sel) => find(body, sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
  };
  const enso = {
    session: page.session,
    call: async (method, args) => {
      calls.push({ method, args });
      if (method === 'sessions') return { current: 's1', sessions: [] };
      if (method === 'rev') return 1;
      if (method === 'list') return page.board;
      if (method === 'compose') return page.compose;
      if (method === 'markSent') return page.board;
      if (method === 'send') return page.board;
      return null;
    },
  };
  if (page.submit === true) {
    enso.submitAsOwner = async (input) => {
      submits.push(input);
      return { sent: page.sent !== false };
    };
  } else if (page.submit === 'reject') {
    enso.submitAsOwner = async () => {
      throw new Error('确认条失败');
    };
  }
  const ctx = {
    document,
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: () => 0,
    setInterval: () => 0,
    requestAnimationFrame: () => 0,
    console,
    ensoUI: { tooltip() {}, swap() {}, stagger() {}, fill() {}, pop() {}, close() {}, leave() {} },
    enso,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(script, ctx);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const button = (label) => {
    let hit = null;
    walk(body, (node) => {
      if (hit || node.tag !== 'button') return;
      const aria = node.getAttribute?.('aria-label');
      if (aria === label || textOf(node).includes(label)) hit = node;
    });
    return hit;
  };
  const click = async (label) => {
    const node = button(label);
    assert.ok(node?.onclick, `找不到按钮 ${label}`);
    await node.onclick({ stopPropagation() {}, currentTarget: node, target: node });
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { calls, submits, click, textOf };
}

const board = {
  rev: 1,
  sessionId: 's1',
  columns: [
    { id: 'todo', name: '待办' },
    { id: 'doing', name: '进行中' },
    { id: 'done', name: '完成' },
  ],
  cards: [
    {
      id: 'c1',
      title: '修登录',
      body: '正文',
      column: 'todo',
      order: 0,
      createdBy: { kind: 'user' },
      updatedAt: Date.now(),
    },
  ],
};

const compose = {
  cardId: 'c1',
  title: '修登录',
  column: '待办',
  text: '请处理看板卡片「修登录」\n\n正文',
};

async function sendCurrent(page) {
  const view = await mount({ board, compose, ...page });
  await view.click('发送到会话');
  await view.click('发送到当前会话');
  return view;
}

test('sendsAsOwner 只在秘书会话且宿主有 submitAsOwner 时为真', async () => {
  const html = await readFile(new URL('../packages/enso.kanban/kanban.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const start = script.indexOf('function sendsAsOwner');
  const end = script.indexOf('function openSendMenu');
  assert.ok(start >= 0 && end > start, '页面里要有 sendsAsOwner');
  const ctx = {};
  vm.runInNewContext(`${script.slice(start, end)}\nthis.sendsAsOwner = sendsAsOwner;\nthis.ownerSummary = ownerSummary;`, ctx);
  const fn = () => {};
  assert.equal(ctx.sendsAsOwner({ kind: 'secretary' }, fn), true);
  assert.equal(ctx.sendsAsOwner({ kind: 'normal' }, fn), false);
  assert.equal(ctx.sendsAsOwner(null, fn), false);
  assert.equal(ctx.sendsAsOwner({}, fn), false);
  assert.equal(ctx.sendsAsOwner({ kind: 'secretary' }, undefined), false);
  const long = '名'.repeat(200);
  assert.equal(ctx.ownerSummary(long).length, 200);
  assert.equal(ctx.ownerSummary('修登录'), '处理看板卡片「修登录」');
});

test('秘书会话且有 submitAsOwner：调确认条，不调 send', async () => {
  const view = await sendCurrent({ session: { kind: 'secretary', sessionId: 's1' }, submit: true, sent: true });
  assert.equal(view.submits.length, 1);
  assert.equal(view.submits[0].formId, 'kanban.send');
  assert.equal(view.submits[0].summary, '处理看板卡片「修登录」');
  assert.equal(view.submits[0].payload.cardId, 'c1');
  assert.equal(view.submits[0].payload.text, compose.text);
  assert.deepEqual(
    view.calls.map((call) => call.method).filter((method) => method === 'send' || method === 'compose' || method === 'markSent'),
    ['compose', 'markSent']
  );
});

test('kind 缺失：走 send，不调 submitAsOwner', async () => {
  const view = await sendCurrent({ session: { sessionId: 's1' }, submit: true });
  assert.equal(view.submits.length, 0);
  assert.ok(view.calls.some((call) => call.method === 'send' && call.args.target === 'current'));
});

const sendPaths = (view) =>
  view.calls.map((call) => call.method).filter((method) => method === 'send' || method === 'compose' || method === 'markSent');

test('普通会话即使有 submitAsOwner 也走 send', async () => {
  const view = await sendCurrent({ session: { kind: 'normal', sessionId: 's1' }, submit: true });
  assert.equal(view.submits.length, 0);
  assert.deepEqual(sendPaths(view), ['send']);
  assert.equal(view.calls.find((call) => call.method === 'send').args.target, 'current');
});

test('没有当前会话：不调 submitAsOwner，走 send', async () => {
  const view = await sendCurrent({ session: null, submit: true });
  assert.equal(view.submits.length, 0);
  assert.deepEqual(sendPaths(view), ['send']);
  assert.equal(view.calls.find((call) => call.method === 'send').args.target, 'current');
});

test('确认条取消：只 compose，不 markSent 也不 send', async () => {
  const view = await sendCurrent({ session: { kind: 'secretary', sessionId: 's1' }, submit: true, sent: false });
  assert.equal(view.submits.length, 1);
  assert.deepEqual(sendPaths(view), ['compose']);
});

test('确认条失败：不 markSent、不降级为 send', async () => {
  const view = await sendCurrent({ session: { kind: 'secretary', sessionId: 's1' }, submit: 'reject' });
  assert.deepEqual(sendPaths(view), ['compose']);
});
