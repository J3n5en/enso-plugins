const state = {
  tab: 'all',
  query: '',
  skills: [],
  installed: [],
  count: 0,
  hasMore: false,
  origin: 'directory',
  view: 'list',
  entry: null,
  plan: null,
  confirm: '',
  error: '',
  loading: false,
  retry: null,
};

const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function formatInstalls(n) {
  const value = Number(n) || 0;
  if (value >= 1000000) return `${trimNum(value / 1000000)}M`;
  if (value >= 1000) return `${trimNum(value / 1000)}K`;
  return String(value);
}

function trimNum(n) {
  return n.toFixed(1).replace(/\.0$/, '');
}

function formatBytes(n) {
  const value = Number(n) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function applyTheme(theme) {
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
}

async function run(task, retry) {
  state.loading = true;
  state.error = '';
  state.retry = retry;
  render();
  try {
    await task();
  } catch (error) {
    state.error = error && error.message ? error.message : '请求失败';
  } finally {
    state.loading = false;
    render();
  }
}

async function loadList(reset) {
  if (reset) state.skills = [];
  await run(async () => {
    const offset = reset ? 0 : state.skills.length;
    const page = await window.enso.call('list', { query: state.query, offset });
    if (reset) {
      const inst = await window.enso.call('installed', {});
      state.installed = inst.skills || [];
    }
    state.count = page.count || 0;
    state.hasMore = Boolean(page.hasMore);
    state.origin = page.origin || 'directory';
    state.skills = reset ? page.skills || [] : state.skills.concat(page.skills || []);
    state.view = 'list';
    state.confirm = '';
  }, () => loadList(reset));
}

async function showInstalled() {
  state.tab = 'installed';
  state.view = 'list';
  state.confirm = '';
  await run(async () => {
    const inst = await window.enso.call('installed', {});
    state.installed = inst.skills || [];
  }, showInstalled);
}

async function showDetail(entry) {
  state.entry = entry;
  await run(async () => {
    state.plan = await window.enso.call('detail', { source: entry.source, skillId: entry.skillId });
    state.view = 'detail';
    state.confirm = '';
  }, () => showDetail(entry));
}

async function doInstall() {
  const plan = state.plan;
  if (!plan) return;
  await run(async () => {
    await window.enso.call('install', {
      source: plan.source,
      skillId: plan.skillId,
      expect: {
        treeSha: plan.treeSha,
        files: (plan.files || []).map((file) => ({ path: file.path, sha: file.sha })),
      },
      overwrite: plan.state === 'store-same',
    });
    const inst = await window.enso.call('installed', {});
    state.installed = inst.skills || [];
    state.tab = 'installed';
    state.view = 'list';
    state.confirm = '';
    state.plan = null;
  }, doInstall);
}

async function doUninstall(name) {
  await run(async () => {
    await window.enso.call('uninstall', { name });
    const inst = await window.enso.call('installed', {});
    state.installed = inst.skills || [];
    state.view = 'list';
    state.confirm = '';
  }, () => doUninstall(name));
}

function installedIdSet() {
  return new Set(state.installed.map((item) => item.id));
}

function renderStatus() {
  const node = $('status');
  node.className = state.error ? 'status error' : 'status';
  node.replaceChildren();
  if (state.loading) {
    node.textContent = '加载中…';
    return;
  }
  if (state.error) {
    node.append(el('span', '', state.error), document.createTextNode(' '));
    const retry = el('button', 'ui-btn ui-btn--sm', '重试');
    retry.type = 'button';
    retry.addEventListener('click', () => state.retry && state.retry());
    node.append(retry);
    return;
  }
  if (state.view === 'list' && state.tab === 'all' && state.origin === 'fallback') {
    node.textContent = '搜索接口不可用，当前结果来自已加载的目录';
  }
}

function renderList() {
  const list = $('list');
  const more = $('more');
  list.replaceChildren();
  if (state.tab === 'installed') {
    more.hidden = true;
    if (!state.installed.length) {
      list.append(el('div', 'ui-empty', '还没有从技能商店安装技能'));
      return;
    }
    for (const item of state.installed) {
      const card = el('div', 'ui-card card');
      const top = el('div', 'card-top');
      top.append(el('div', 'name', item.name));
      top.append(el('span', 'ui-badge ui-badge--success', '已安装'));
      const meta = el('div', 'meta', `${item.source || ''} · ${item.id || ''}`);
      const button = el('button', 'ui-btn ui-btn--sm ui-btn--destructive', '卸载');
      button.type = 'button';
      button.addEventListener('click', () => {
        state.confirm = 'uninstall';
        state.plan = { name: item.name, target: item.target };
        state.view = 'confirm';
        render();
      });
      card.append(top, meta, button);
      list.append(card);
    }
    return;
  }
  more.hidden = !state.hasMore;
  if (!state.skills.length) {
    list.append(el('div', 'ui-empty', '没有匹配的技能'));
    return;
  }
  const known = installedIdSet();
  for (const entry of state.skills) {
    const card = el('button', 'ui-card card');
    card.type = 'button';
    const top = el('div', 'card-top');
    top.append(el('div', 'name', entry.name));
    if (known.has(entry.id)) top.append(el('span', 'ui-badge ui-badge--success', '已安装'));
    const meta = el('div', 'meta', `${entry.source} · ${formatInstalls(entry.installs)}`);
    card.append(top, meta);
    card.addEventListener('click', () => showDetail(entry));
    list.append(card);
  }
}

function actionFor(plan) {
  if (plan.state === 'absent') return { label: '安装', enabled: true };
  if (plan.state === 'store-same') return { label: '重新安装', enabled: true };
  if (plan.state === 'store-changed') {
    return { label: `你改过这些文件，商店不会覆盖：${(plan.changed || []).join('、')}`, enabled: false };
  }
  if (plan.state === 'store-other') return { label: '请先卸载同目录的其他技能', enabled: false };
  if (plan.state === 'local') return { label: '本机技能，不能覆盖', enabled: false };
  return { label: '目标路径不可用', enabled: false };
}

function renderDetail() {
  const host = $('detail');
  const plan = state.plan;
  host.replaceChildren();
  if (!plan) return;
  const back = el('button', 'ui-btn ui-btn--sm', '返回');
  back.type = 'button';
  back.addEventListener('click', () => {
    state.view = 'list';
    state.confirm = '';
    render();
  });
  const title = state.entry && state.entry.name ? state.entry.name : plan.name;
  const bar = el('div', 'actions');
  bar.append(back);
  host.append(bar, el('h2', 'name', title), el('p', 'block', plan.description || ''));
  host.append(el('p', 'meta', `${plan.source} / ${plan.repoDir || '仓库根目录'}`));
  host.append(el('p', 'meta', `tree ${(plan.treeSha || '').slice(0, 7)}`));
  host.append(el('p', 'meta', plan.target || ''));
  if (plan.shadows && plan.shadows.length) {
    host.append(el('p', 'warn', `项目里有同名技能，会话会优先用这些路径：${plan.shadows.join('，')}`));
  }
  const action = actionFor(plan);
  if (!action.enabled) {
    host.append(el('p', 'warn', action.label));
  } else if (state.view !== 'confirm') {
    const button = el('button', 'ui-btn ui-btn--sm ui-btn--primary', action.label);
    button.type = 'button';
    button.addEventListener('click', () => {
      state.confirm = 'install';
      state.view = 'confirm';
      render();
    });
    bar.append(button);
  }
  const files = el('ul', 'files');
  for (const file of plan.files || []) files.append(el('li', '', `${file.path} · ${formatBytes(file.size)}`));
  host.append(files);
  const pre = el('pre', 'md');
  pre.textContent = plan.skillMd || '';
  host.append(pre);
}

function renderConfirm() {
  const host = $('confirm');
  host.replaceChildren();
  if (state.confirm === 'install' && state.plan) {
    const plan = state.plan;
    host.append(el('p', 'block', `将写入 ${plan.target}`));
    host.append(el('p', 'block', `${(plan.files || []).length} 个文件，合计 ${formatBytes(plan.totalSize)}`));
    host.append(el('p', 'block', `来源 ${plan.sourceUrl || plan.source}`));
    if (plan.state === 'store-same') host.append(el('p', 'warn', '将覆盖已安装的文件'));
    const row = el('div', 'actions');
    const ok = el('button', 'ui-btn ui-btn--primary', '确认安装');
    ok.id = 'confirm-ok';
    ok.type = 'button';
    ok.addEventListener('click', () => doInstall());
    const cancel = el('button', 'ui-btn', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', () => {
      state.confirm = '';
      state.view = 'detail';
      render();
    });
    row.append(ok, cancel);
    host.append(row);
    return;
  }
  if (state.confirm === 'uninstall' && state.plan) {
    host.append(el('p', 'block', `将删除 ${state.plan.target || state.plan.name}`));
    host.append(el('p', 'warn', '只会删除技能商店留下来源记录的目录'));
    const row = el('div', 'actions');
    const ok = el('button', 'ui-btn ui-btn--destructive', '确认卸载');
    ok.id = 'confirm-ok';
    ok.type = 'button';
    ok.addEventListener('click', () => doUninstall(state.plan.name));
    const cancel = el('button', 'ui-btn', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', () => {
      state.confirm = '';
      state.view = 'list';
      render();
    });
    row.append(ok, cancel);
    host.append(row);
  }
}

function render() {
  $('tab-all').className = state.tab === 'all' ? 'ui-btn ui-btn--sm ui-btn--primary' : 'ui-btn ui-btn--sm';
  $('tab-installed').className = state.tab === 'installed' ? 'ui-btn ui-btn--sm ui-btn--primary' : 'ui-btn ui-btn--sm';
  const browsing = state.view === 'list';
  const detailShown = state.view === 'detail' || (state.view === 'confirm' && state.confirm === 'install');
  $('browser').hidden = !browsing;
  $('detail').hidden = !detailShown;
  $('confirm').hidden = state.view !== 'confirm';
  renderStatus();
  if (browsing) renderList();
  if (detailShown) renderDetail();
  if (state.view === 'confirm') renderConfirm();
}

function boot() {
  const enso = window.enso || {};
  applyTheme(enso.theme);
  if (typeof enso.onTheme === 'function') enso.onTheme(applyTheme);
  let timer = 0;
  $('q').addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      state.query = $('q').value.trim();
      state.tab = 'all';
      loadList(true);
    }, 300);
  });
  $('tab-all').addEventListener('click', () => {
    state.tab = 'all';
    state.view = 'list';
    state.confirm = '';
    render();
  });
  $('tab-installed').addEventListener('click', () => showInstalled());
  $('more').addEventListener('click', () => loadList(false));
  loadList(true);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
