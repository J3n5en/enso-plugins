(function () {
  const EMPTY_ALL =
    '还没有记录。启用插件后，你在会话里发出的提示词会自动出现在这里（启用前的历史不会导入）。';
  const EMPTY_SEARCH = '没有匹配的提示词';
  const STAR_SVG =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
  const DELETE_SVG =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';

  const search = document.getElementById('search');
  const scopeEl = document.getElementById('scope');
  const notice = document.getElementById('notice');
  const list = document.getElementById('list');
  const empty = document.getElementById('empty');
  const statusEl = document.getElementById('status');
  const errorEl = document.getElementById('error');
  const totalEl = document.getElementById('total');
  const clearBtn = document.getElementById('clear');
  const open = new Set();
  let scope = 'all';
  let timer = 0;
  let armTimer = 0;
  let statusTimer = 0;
  let loadSeq = 0;

  try {
    if (window.enso?.storage?.get('scope') === 'project') scope = 'project';
  } catch {
    scope = 'all';
  }

  function relativeTime(ts) {
    if (!Number.isFinite(ts)) return '';
    const delta = Date.now() - ts;
    if (delta < 60 * 1000) return '刚刚';
    const minutes = Math.floor(delta / 60000);
    if (minutes < 60) return `${minutes} 分钟前`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} 小时前`;
    const date = new Date(ts);
    const month = date.getMonth() + 1;
    const day = date.getDate();
    if (date.getFullYear() === new Date().getFullYear()) return `${month}月${day}日`;
    return `${date.getFullYear()}年${month}月${day}日`;
  }

  function highlight(parent, text, query) {
    const terms = String(query ?? '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    parent.replaceChildren();
    if (!terms.length) {
      parent.append(document.createTextNode(text));
      return;
    }
    const lower = text.toLowerCase();
    const ranges = [];
    for (const term of terms) {
      let from = 0;
      while (from < lower.length) {
        const at = lower.indexOf(term, from);
        if (at < 0) break;
        ranges.push([at, at + term.length]);
        from = at + Math.max(term.length, 1);
      }
    }
    ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged = [];
    for (const range of ranges) {
      const last = merged[merged.length - 1];
      if (!last || range[0] > last[1]) merged.push([range[0], range[1]]);
      else last[1] = Math.max(last[1], range[1]);
    }
    let cursor = 0;
    for (const [start, end] of merged) {
      if (start > cursor) parent.append(document.createTextNode(text.slice(cursor, start)));
      const mark = document.createElement('mark');
      mark.textContent = text.slice(start, end);
      parent.append(mark);
      cursor = end;
    }
    if (cursor < text.length) parent.append(document.createTextNode(text.slice(cursor)));
  }

  function iconButton(svg, tip) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ui-btn ui-btn--icon ui-btn--sm';
    button.dataset.tip = tip;
    button.setAttribute('aria-label', tip);
    button.innerHTML = svg;
    return button;
  }

  async function run(method, args) {
    errorEl.textContent = '';
    try {
      if (!window.enso || typeof window.enso.call !== 'function') throw new Error('侧栏还没准备好');
      return await window.enso.call(method, args);
    } catch (error) {
      errorEl.textContent = error && error.message ? error.message : '操作失败';
      return null;
    }
  }

  function showStatus(text) {
    statusEl.textContent = text;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      statusEl.textContent = '';
    }, 2000);
  }

  function paintScope(hasProject) {
    const active = scope === 'project' && hasProject ? 'project' : 'all';
    for (const button of scopeEl.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', button.dataset.scope === active ? 'true' : 'false');
      if (button.dataset.scope === 'project') button.disabled = !hasProject;
    }
    window.ensoUI?.seg(scopeEl);
  }

  function addSection(title, items) {
    if (!items.length) return;
    const heading = document.createElement('h2');
    heading.className = 'section';
    heading.textContent = `${title} ${items.length}`;
    list.append(heading);
    for (const item of items) list.append(card(item));
  }

  function card(item) {
    const node = document.createElement('div');
    node.className = 'ui-card card';
    node.setAttribute('data-pl-id', item.id);
    node.setAttribute('data-pl-starred', item.starred ? 'true' : 'false');
    const text = document.createElement('div');
    text.className = 'text';
    text.setAttribute('data-pl-text', '');
    if (open.has(item.id)) text.classList.add('is-open');
    highlight(text, item.text, search.value);
    text.addEventListener('click', () => {
      const opened = text.classList.toggle('is-open');
      if (opened) open.add(item.id);
      else open.delete(item.id);
    });
    const meta = document.createElement('div');
    meta.className = 'meta';
    const grow = document.createElement('span');
    grow.className = 'grow';
    const bits = [relativeTime(item.usedAt)];
    if (item.project) bits.push(item.project);
    if (item.count > 1) bits.push(`×${item.count}`);
    grow.textContent = bits.join(' · ');
    const actions = document.createElement('span');
    actions.className = 'actions';
    const starBtn = iconButton(STAR_SVG, item.starred ? '取消收藏' : '收藏');
    starBtn.setAttribute('data-pl-star', '');
    if (item.starred) {
      starBtn.classList.add('is-starred');
      const polygon = starBtn.querySelector('polygon');
      if (polygon) polygon.setAttribute('fill', 'currentColor');
    }
    starBtn.addEventListener('click', async () => {
      const result = await run('star', { id: item.id, starred: !item.starred });
      if (result) load();
    });
    const insertBtn = document.createElement('button');
    insertBtn.type = 'button';
    insertBtn.className = 'ui-btn ui-btn--primary ui-btn--sm';
    insertBtn.textContent = '插入';
    insertBtn.dataset.tip = '插入输入框';
    insertBtn.setAttribute('data-pl-insert', '');
    insertBtn.addEventListener('click', async () => {
      const result = await run('insert', { id: item.id });
      if (result) showStatus('已插入输入框');
    });
    const deleteBtn = iconButton(DELETE_SVG, '删除');
    deleteBtn.classList.add('ui-btn--destructive');
    deleteBtn.setAttribute('data-pl-delete', '');
    deleteBtn.addEventListener('click', async () => {
      const result = await run('remove', { id: item.id });
      if (result) load();
    });
    actions.append(starBtn, insertBtn, deleteBtn);
    meta.append(grow, actions);
    node.append(text, meta);
    return node;
  }

  function render(data) {
    notice.hidden = data.recording !== false;
    paintScope(data.hasProject === true);
    const shown = data.items || [];
    totalEl.textContent =
      shown.length < data.total ? `共 ${data.total} 条，显示 ${shown.length} 条` : `共 ${data.total} 条`;
    list.replaceChildren();
    const active = scope === 'project' && data.hasProject ? 'project' : 'all';
    if (!shown.length) {
      empty.hidden = false;
      empty.textContent =
        data.total === 0 && !search.value.trim() && active === 'all' ? EMPTY_ALL : EMPTY_SEARCH;
      return;
    }
    empty.hidden = true;
    addSection(
      '收藏',
      shown.filter((item) => item.starred),
    );
    addSection(
      '最近',
      shown.filter((item) => !item.starred),
    );
    window.ensoUI?.stagger(list);
  }

  async function load() {
    const seq = ++loadSeq;
    const data = await run('list', { query: search.value, scope: scope === 'project' ? 'project' : 'all' });
    if (!data || seq !== loadSeq) return;
    render(data);
  }

  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(load, 150);
  });
  search.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    search.value = '';
    clearTimeout(timer);
    load();
  });
  scopeEl.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    scope = button.dataset.scope === 'project' ? 'project' : 'all';
    try {
      window.enso?.storage?.set('scope', scope);
    } catch {
      // 配额满时下次再记
    }
    load();
  });
  clearBtn.addEventListener('click', async () => {
    if (clearBtn.dataset.armed !== '1') {
      clearBtn.dataset.armed = '1';
      clearBtn.textContent = '再点一次确认清空';
      clearTimeout(armTimer);
      armTimer = setTimeout(() => {
        clearBtn.dataset.armed = '';
        clearBtn.textContent = '清空未收藏';
      }, 3000);
      return;
    }
    clearTimeout(armTimer);
    clearBtn.dataset.armed = '';
    clearBtn.textContent = '清空未收藏';
    const result = await run('clear', {});
    if (result) load();
  });
  window.addEventListener('resize', () => window.ensoUI?.seg(scopeEl));
  window.ensoUI?.tooltip();
  window.enso?.on?.('prompts.changed', () => load());
  load();
})();
