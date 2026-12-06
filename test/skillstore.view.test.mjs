import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

function textOf(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return (node.children || []).map(textOf).join('');
}

function visibleText(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (node.hidden) return '';
  return (node.children || []).map(visibleText).join('');
}

function matches(node, sel) {
  if (!node || typeof node === 'string') return false;
  if (sel.startsWith('.')) {
    const tokens = String(node.className || '').split(/\s+/).filter(Boolean);
    return sel.slice(1).split('.').every((token) => tokens.includes(token));
  }
  return node.tag === sel;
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

function findByText(node, text) {
  let hit = null;
  walk(node, (item) => {
    if (!hit && textOf(item) === text) hit = item;
  });
  return hit;
}

function element(tag, ids) {
  const node = {
    tag,
    children: [],
    className: '',
    attrs: {},
    dataset: {},
    value: '',
    disabled: false,
    hidden: false,
    type: '',
    listeners: {},
    setAttribute(key, value) {
      node.attrs[key] = String(value);
      if (key === 'id') node.id = String(value);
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
    addEventListener(type, fn) {
      (node.listeners[type] ||= []).push(fn);
    },
    click() {
      for (const fn of node.listeners.click || []) fn({ target: node });
    },
    dispatch(type) {
      for (const fn of node.listeners[type] || []) fn({ target: node });
    },
    querySelector(sel) {
      return find(node, sel);
    },
  };
  Object.defineProperty(node, 'id', {
    get() {
      return node._id || '';
    },
    set(value) {
      node._id = String(value);
      ids[node._id] = node;
    },
  });
  Object.defineProperty(node, 'textContent', {
    get() {
      return textOf(node);
    },
    set(value) {
      node.children = [String(value)];
    },
  });
  Object.defineProperty(node, 'innerHTML', {
    set(value) {
      node.children = [];
      if (String(value).includes('<img')) node.children.push(element('img', ids));
      if (String(value).includes('<script')) node.children.push(element('script', ids));
      node.children.push(String(value));
    },
  });
  return node;
}

async function settle() {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function mount(call) {
  const ids = {};
  const body = element('body', ids);
  for (const [id, tag] of [
    ['q', 'input'],
    ['tab-all', 'button'],
    ['tab-installed', 'button'],
    ['status', 'div'],
    ['browser', 'div'],
    ['list', 'div'],
    ['more', 'button'],
    ['detail', 'div'],
    ['confirm', 'div'],
  ]) {
    const node = element(tag, ids);
    node.id = id;
    if (id === 'list' || id === 'more') ids.browser.append(node);
    else body.append(node);
  }
  const calls = [];
  const document = {
    body,
    readyState: 'complete',
    documentElement: { dataset: {} },
    createElement: (tag) => element(tag, ids),
    createTextNode: (text) => String(text),
    getElementById: (id) => ids[id] || null,
    querySelector: (sel) => find(body, sel),
    addEventListener() {},
  };
  const window = {
    enso: {
      theme: 'dark',
      call(method, args) {
        calls.push({ method, args });
        return Promise.resolve(call(method, args, calls));
      },
    },
  };
  const sandbox = {
    window,
    document,
    setTimeout(fn) {
      fn();
      return 1;
    },
    clearTimeout() {},
    console,
  };
  sandbox.globalThis = sandbox;
  const script = await readFile(new URL('../packages/enso.skillstore/view.js', import.meta.url), 'utf8');
  vm.runInContext(script, vm.createContext(sandbox));
  await settle();
  return { ids, calls, body, document };
}

const entry = {
  id: 'acme/widgets/demo-skill',
  source: 'acme/widgets',
  skillId: 'demo-skill',
  name: '<img src=x onerror=alert(1)>',
  installs: 1200,
};

function plan(overrides = {}) {
  return {
    id: entry.id,
    source: entry.source,
    skillId: entry.skillId,
    name: entry.skillId,
    description: '一个演示',
    repoDir: 'skills/demo-skill',
    treeSha: 'abc123def456',
    files: [{ path: 'SKILL.md', sha: 'a'.repeat(40), size: 12 }],
    totalSize: 12,
    skillMd: '---\nname: demo-skill\n---\n<script>alert(1)</script>\n',
    sourceUrl: 'https://github.com/acme/widgets/tree/HEAD/skills/demo-skill',
    target: '/tmp/skills/demo-skill',
    state: 'absent',
    shadows: [],
    ...overrides,
  };
}

test('列表用文本显示名字，确认后才安装', async () => {
  const page = await mount((method) => {
    if (method === 'list') return { skills: [entry], count: 1, hasMore: false, origin: 'search' };
    if (method === 'installed') return { skills: [] };
    if (method === 'detail') return plan();
    if (method === 'install') return { name: 'demo-skill' };
    return { skills: [] };
  });
  assert.equal(page.document.documentElement.dataset.theme, 'dark');
  assert.match(textOf(page.ids.list), /1\.2K/);
  assert.match(textOf(page.ids.list), /<img src=x onerror=alert\(1\)>/);
  assert.equal(page.ids.list.querySelector('img'), null);
  assert.equal(page.calls.some((item) => item.method === 'install'), false);

  page.ids.list.querySelector('.card').click();
  await settle();
  assert.match(textOf(page.ids.detail), /<script>alert\(1\)<\/script>/);
  assert.equal(page.ids.detail.querySelector('script'), null);
  findByText(page.ids.detail, '安装').click();
  await settle();
  assert.match(textOf(page.ids.confirm), /\/tmp\/skills\/demo-skill/);
  assert.match(textOf(page.ids.confirm), /1 个文件/);
  assert.equal(page.calls.some((item) => item.method === 'install'), false);
  page.document.getElementById('confirm-ok').click();
  await settle();
  const sent = page.calls.filter((item) => item.method === 'install');
  assert.equal(sent.length, 1);
  const args = JSON.parse(JSON.stringify(sent[0].args));
  assert.equal(args.overwrite, false);
  assert.equal(args.expect.treeSha, 'abc123def456');
  assert.deepEqual(args.expect.files, [{ path: 'SKILL.md', sha: 'a'.repeat(40) }]);
});

test('详情的安装按钮在 SKILL.md 之前，确认面板排在详情上方', async () => {
  const page = await mount((method) => {
    if (method === 'list') return { skills: [entry], count: 1, hasMore: false, origin: 'search' };
    if (method === 'installed') return { skills: [] };
    if (method === 'detail') return plan({ skillMd: 'x\n'.repeat(400) });
    return { skills: [] };
  });
  page.ids.list.querySelector('.card').click();
  await settle();
  const order = [];
  walk(page.ids.detail, (node) => {
    if (node.tag === 'pre') order.push('pre');
    if (node.tag === 'button' && textOf(node) === '安装') order.push('install');
  });
  assert.deepEqual(order, ['install', 'pre']);
  const html = await readFile(new URL('../packages/enso.skillstore/view.html', import.meta.url), 'utf8');
  assert.ok(html.indexOf('id="confirm"') < html.indexOf('id="detail"'));
});

test('页面让 hidden 属性压过组件自带的 display', async () => {
  const html = await readFile(new URL('../packages/enso.skillstore/view.html', import.meta.url), 'utf8');
  assert.match(html, /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/);
});

test('已安装技能要再次确认才覆盖，卸载也要确认', async () => {
  const page = await mount((method) => {
    if (method === 'list') return { skills: [entry], count: 1, hasMore: false, origin: 'directory' };
    if (method === 'installed') {
      return { skills: [{ name: 'demo-skill', id: entry.id, source: entry.source, target: '/tmp/skills/demo-skill' }] };
    }
    if (method === 'detail') return plan({ state: 'store-same' });
    if (method === 'install') return { name: 'demo-skill' };
    if (method === 'uninstall') return { name: 'demo-skill' };
    return { skills: [] };
  });
  assert.match(textOf(page.ids.list), /已安装/);
  page.ids.list.querySelector('.card').click();
  await settle();
  findByText(page.ids.detail, '重新安装').click();
  await settle();
  assert.match(textOf(page.ids.confirm), /覆盖/);
  page.document.getElementById('confirm-ok').click();
  await settle();
  const sent = page.calls.filter((item) => item.method === 'install');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].args.overwrite, true);

  page.ids['tab-installed'].click();
  await settle();
  findByText(page.body, '卸载').click();
  await settle();
  assert.match(textOf(page.ids.confirm), /\/tmp\/skills\/demo-skill/);
  assert.equal(page.calls.some((item) => item.method === 'uninstall'), false);
  page.document.getElementById('confirm-ok').click();
  await settle();
  const removed = page.calls.filter((item) => item.method === 'uninstall');
  assert.equal(removed.length, 1);
  assert.equal(removed[0].args.name, 'demo-skill');
});

test('列表失败时可以重试', async () => {
  let failed = true;
  const page = await mount((method) => {
    if (method === 'list') {
      if (failed) throw new Error('网络断开了');
      return { skills: [entry], count: 1, hasMore: false, origin: 'directory' };
    }
    if (method === 'installed') return { skills: [] };
    return { skills: [] };
  });
  assert.match(textOf(page.ids.status), /网络断开了/);
  failed = false;
  findByText(page.ids.status, '重试').click();
  await settle();
  assert.match(textOf(page.ids.list), /acme\/widgets/);
});

test('卸载确认只显示要删的技能，不带上次看过的详情', async () => {
  const page = await mount((method) => {
    if (method === 'list') return { skills: [entry], count: 1, hasMore: false, origin: 'directory' };
    if (method === 'installed') {
      return { skills: [{ name: 'other-skill', id: 'acme/tools/other-skill', source: 'acme/tools', target: '/tmp/skills/other-skill' }] };
    }
    if (method === 'detail') return plan();
    return { skills: [] };
  });
  page.ids.list.querySelector('.card').click();
  await settle();
  findByText(page.ids.detail, '返回').click();
  await settle();
  page.ids['tab-installed'].click();
  await settle();
  findByText(page.body, '卸载').click();
  await settle();
  const shown = visibleText(page.body);
  assert.match(shown, /将删除 \/tmp\/skills\/other-skill/);
  assert.doesNotMatch(shown, /<img src=x/);
  assert.doesNotMatch(shown, /demo-skill/);
  assert.doesNotMatch(shown, /目标路径不可用/);
});

test('改过的商店技能在详情里说明原因，不给覆盖按钮', async () => {
  const page = await mount((method) => {
    if (method === 'list') return { skills: [entry], count: 1, hasMore: false, origin: 'directory' };
    if (method === 'installed') return { skills: [] };
    if (method === 'detail') return plan({ state: 'store-changed', changed: ['notes/mine.txt'] });
    return { skills: [] };
  });
  page.ids.list.querySelector('.card').click();
  await settle();
  assert.equal(findByText(page.ids.detail, '安装'), null);
  assert.equal(findByText(page.ids.detail, '重新安装'), null);
  assert.match(visibleText(page.ids.detail), /改过.*notes\/mine\.txt/);
});
