(() => {
  const root = document.getElementById('forms');
  const empty = document.getElementById('empty');
  const count = document.getElementById('count');
  const forms = new Map();
  const closed = new Set();
  const api = window.EnsoA2UI;
  const enso = window.enso;

  function errorText(err) {
    if (err && typeof err.message === 'string' && err.message) return err.message;
    if (typeof err === 'string' && err) return err;
    return '操作失败，请重试';
  }

  function clone(value) {
    if (value == null) return {};
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return {};
    }
  }

  function snapshot(surface) {
    const value = surface?.dataModel?.get?.('/');
    return value == null ? {} : clone(value);
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
  }

  function paintChrome() {
    count.textContent = forms.size ? String(forms.size) : '';
    empty.hidden = forms.size > 0;
  }

  function updateSection(entry) {
    const locked = Boolean(entry.sent);
    entry.section.classList.toggle('busy', entry.busy);
    entry.section.classList.toggle('locked', locked);
    entry.section.setAttribute('aria-busy', entry.busy ? 'true' : 'false');
    entry.dismissBtn.disabled = entry.busy || locked;
    entry.dismissBtn.hidden = locked;
    entry.dismissBtn.textContent = entry.busy ? '处理中…' : '忽略';
    entry.retryBtn.hidden = !(locked && !entry.busy && entry.error);
    entry.errorEl.className = entry.tone === 'note' ? 'form-note' : 'form-error';
    entry.errorEl.hidden = !entry.error;
    entry.errorEl.textContent = entry.error || '';
  }

  function buildSection(entry) {
    const section = document.createElement('section');
    section.className = 'form';
    section.dataset.id = entry.form.id;

    const head = document.createElement('div');
    head.className = 'form-head';
    const title = document.createElement('h2');
    title.textContent = entry.form.title || '未命名表单';
    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'ui-btn ui-btn--sm';
    dismissBtn.textContent = '忽略';
    dismissBtn.addEventListener('click', () => dismissForm(entry.form.id));
    head.append(title, dismissBtn);

    const host = document.createElement('div');
    host.className = 'surface';
    if (entry.surface) {
      const el = document.createElement('a2ui-surface');
      el.surface = entry.surface;
      host.append(el);
    }

    const errorEl = document.createElement('p');
    errorEl.className = 'form-error';
    errorEl.hidden = true;
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'ui-btn ui-btn--sm';
    retryBtn.textContent = '重试标记';
    retryBtn.hidden = true;
    retryBtn.addEventListener('click', () => retryMark(entry.form.id));
    section.append(head, host, errorEl, retryBtn);
    entry.section = section;
    entry.dismissBtn = dismissBtn;
    entry.errorEl = errorEl;
    entry.retryBtn = retryBtn;
    updateSection(entry);
    return section;
  }

  function paint() {
    const seen = new Set();
    for (const entry of forms.values()) {
      seen.add(entry.form.id);
      if (!entry.section) root.append(buildSection(entry));
      else updateSection(entry);
    }
    for (const child of [...root.children]) {
      if (!seen.has(child.dataset.id)) child.remove();
    }
    paintChrome();
  }

  function remove(id) {
    const entry = forms.get(id);
    if (!entry) return;
    forms.delete(id);
    entry.section?.remove();
    try { entry.processor?.dispose?.(); } catch { /* 渲染器没有 dispose 时直接丢掉引用 */ }
    paintChrome();
  }

  function closeLocal(formId) {
    forgetSent(formId);
    closed.add(formId);
    remove(formId);
  }

  function sentKey(formId) {
    return `genui.sent.${formId}`;
  }

  function storageCall(method, key, value) {
    try {
      const fn = enso.storage?.[method];
      if (typeof fn !== 'function') return undefined;
      return fn.call(enso.storage, key, value);
    } catch {
      return undefined;
    }
  }

  function readSent(formId) {
    const raw = storageCall('get', sentKey(formId));
    if (typeof raw !== 'string' || !raw) return null;
    try {
      const args = JSON.parse(raw);
      if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
      return args;
    } catch {
      return null;
    }
  }

  function rememberSent(formId, args) {
    let encoded = '';
    try {
      encoded = JSON.stringify(args);
    } catch {
      return;
    }
    storageCall('set', sentKey(formId), encoded);
  }

  function forgetSent(formId) {
    storageCall('remove', sentKey(formId));
  }

  function settle(formId, call) {
    Promise.resolve(call).then(
      () => closeLocal(formId),
      (err) => {
        showFeedback(formId, errorText(err), 'error');
      },
    );
  }

  function showFeedback(formId, text, tone) {
    const current = forms.get(formId);
    if (!current) return;
    current.busy = false;
    current.error = text;
    current.tone = tone;
    updateSection(current);
  }

  function sendsAsOwner() {
    return enso.session?.kind === 'secretary' && typeof enso.submitAsOwner === 'function';
  }

  function actionArgs(formId, action, entry) {
    const args = {
      formId,
      action: action.name,
      context: clone(action.context ?? {}),
      dataModel: snapshot(entry.surface),
    };
    if (typeof action.sourceComponentId === 'string' && action.sourceComponentId) {
      args.sourceComponentId = action.sourceComponentId;
    }
    return args;
  }

  async function submitOwner(formId, args) {
    let prep;
    try {
      prep = await enso.call('prepare', args);
    } catch (err) {
      showFeedback(formId, errorText(err), 'error');
      return;
    }
    let result;
    try {
      result = await enso.submitAsOwner({
        formId,
        summary: prep.summary,
        payload: prep.payload,
      });
    } catch (err) {
      showFeedback(formId, errorText(err), 'error');
      return;
    }
    if (!result || result.sent !== true) {
      showFeedback(formId, '已取消，表单仍未提交', 'note');
      return;
    }
    const current = forms.get(formId);
    if (current) current.sent = args;
    rememberSent(formId, args);
    if (current) updateSection(current);
    await markSent(formId, args);
  }

  async function markSent(formId, args) {
    try {
      await enso.call('markSubmitted', args);
    } catch (err) {
      showFeedback(formId, `已发送给秘书，但标记表单失败：${errorText(err)}`, 'error');
      return;
    }
    closeLocal(formId);
  }

  function retryMark(formId) {
    const entry = forms.get(formId);
    if (!entry?.sent || entry.busy) return;
    entry.busy = true;
    entry.error = '';
    updateSection(entry);
    markSent(formId, entry.sent);
  }

  function onAction(formId, action) {
    const entry = forms.get(formId);
    if (!entry || entry.busy || !entry.surface) return;
    if (entry.sent) return;
    if (!action || typeof action.name !== 'string' || action.name.length === 0) return;
    entry.busy = true;
    entry.error = '';
    entry.tone = 'error';
    updateSection(entry);
    const args = actionArgs(formId, action, entry);
    if (sendsAsOwner()) {
      submitOwner(formId, args);
      return;
    }
    settle(formId, enso.call('submit', args));
  }

  function dismissForm(formId) {
    const entry = forms.get(formId);
    if (!entry || entry.busy || entry.sent) return;
    entry.busy = true;
    entry.error = '';
    updateSection(entry);
    settle(formId, enso.call('dismiss', { formId }));
  }

  function create(form) {
    const entry = { form, processor: null, surface: null, busy: false, error: '' };
    try {
      const messages = Array.isArray(form.messages) ? form.messages : [];
      const surfaceId = messages[0]?.createSurface?.surfaceId;
      if (typeof surfaceId !== 'string' || !surfaceId) throw new Error('表单缺少 surfaceId');
      const processor = new api.MessageProcessor([api.catalog], (action) => onAction(form.id, action));
      processor.processMessages(messages);
      const surface = processor.model.getSurface(surfaceId);
      if (!surface) throw new Error('表单没有可渲染的 surface');
      entry.processor = processor;
      entry.surface = surface;
    } catch (err) {
      entry.error = errorText(err);
    }
    return entry;
  }

  function upsert(form) {
    if (!form || typeof form.id !== 'string' || !form.id) return;
    if (closed.has(form.id) || forms.has(form.id)) return;
    const entry = create(form);
    const sent = readSent(form.id);
    if (sent) entry.sent = sent;
    forms.set(form.id, entry);
    paint();
    if (sent) retryMark(form.id);
  }

  function showFatal(message) {
    empty.hidden = false;
    empty.textContent = message;
  }

  function boot() {
    if (!api?.catalog || !api.MessageProcessor) {
      showFatal('渲染包没有加载');
      document.documentElement.dataset.genui = 'ready';
      return;
    }
    if (!enso || typeof enso.call !== 'function' || typeof enso.on !== 'function') {
      showFatal('宿主没有提供 enso');
      document.documentElement.dataset.genui = 'ready';
      return;
    }
    applyTheme(enso.theme);
    if (typeof enso.onTheme === 'function') enso.onTheme(applyTheme);
    enso.on('form.shown', (data) => {
      if (data?.replaces) {
        forgetSent(data.replaces);
        closed.add(data.replaces);
        remove(data.replaces);
      }
      upsert(data?.form);
    });
    enso.on('form.closed', (data) => {
      if (!data?.formId) return;
      forgetSent(data.formId);
      closed.add(data.formId);
      remove(data.formId);
    });
    Promise.resolve(enso.call('forms'))
      .then((result) => {
        const list = Array.isArray(result?.forms) ? result.forms : [];
        for (const form of list) upsert(form);
        paintChrome();
      })
      .catch((err) => {
        showFatal(errorText(err));
      })
      .finally(() => {
        document.documentElement.dataset.genui = 'ready';
      });
  }

  boot();
})();
