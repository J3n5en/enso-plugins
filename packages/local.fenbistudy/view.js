(() => {
  'use strict';

  const kinds = new Map([
    ['practice', '专项练习'], ['paper', '历年真题'], ['mistakes', '错题'],
    ['favorites', '收藏'], ['history', '历史记录'],
  ]);
  const questionKinds = new Map([
    ['single', '单选题'], ['multiple', '多选题'], ['judge', '判断题'], ['text', '主观题'], ['unsupported', '其他题型'],
  ]);
  const MAX_ELAPSED_MS = 86_400_000;
  const authErrors = new Set(['NOT_CONFIGURED', 'AUTH_REQUIRED']);
  const state = {
    configured: null,
    loginPhase: 'empty',
    persistence: null,
    view: 'account',
    returnView: 'browse',
    busy: false,
    subjects: null,
    target: null,
    discovery: null,
    picker: null,
    subject: null,
    kind: 'practice',
    labelId: null,
    labels: [],
    browse: null,
    path: [],
    attempt: null,
    savedDraft: null,
    report: null,
  };
  let confirmation = null;
  let focusId = null;
  let draftFlush = null;
  let dirtyDraft = null;
  let clockDraft = null;
  let clockStarted = 0;
  let mediaPlayer;

  const byId = (id) => document.getElementById(id);
  const cookieInput = byId('cookie');
  const pageInput = byId('question-page');
  const rememberLogin = byId('remember-login');
  const newPassphrase = byId('new-passphrase');
  const unlockPassphrase = byId('unlock-passphrase');
  byId('error').tabIndex = -1;

  function text(id, value) {
    byId(id).textContent = value ?? '';
  }

  function element(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value != null) node.textContent = value;
    return node;
  }

  function button(label, action, className) {
    const node = element('button', className, label);
    node.type = 'button';
    node.addEventListener('click', () => action(node));
    return node;
  }

  function setView(view) {
    if (state.view === view) return;
    state.view = view;
    focusId = view === 'account' ? 'account-title' : view === 'browse' ? 'browse-title' : 'study-title';
  }

  function syncControls() {
    const disabled = state.busy || confirmation !== null;
    byId('controls').disabled = disabled;
    byId('controls').setAttribute('aria-busy', String(state.busy));
    byId('account-settings').disabled = disabled;
  }

  function workerError(message, code) {
    return Object.assign(new Error(message), { code });
  }

  let bridgeQueue = Promise.resolve();
  let lastBridgeStart = 0;

  async function call(method, args = {}) {
    const request = bridgeQueue.then(async () => {
      // Enso admits up to ten sidebar calls per second, including draft checkpoints.
      const delay = 125 - (Date.now() - lastBridgeStart);
      if (delay > 0) await new Promise((resolve) => window.setTimeout(resolve, delay));
      lastBridgeStart = Date.now();
      return window.enso.call(method, args);
    });
    bridgeQueue = request.then(() => {}, () => {});
    let result;
    try {
      result = await request;
    } catch (error) {
      if (error?.message === '调用过于频繁') throw workerError('侧栏请求过于频繁，请稍候重试。', 'BRIDGE_RATE_LIMIT');
      throw workerError('插件进程未能返回结果，请重试。', 'BRIDGE_ERROR');
    }
    if (result?.ok === true) return result.data;
    if (result?.code === 'ATTEMPT_GONE' && state.savedDraft?.id === args.attemptId) setSavedDraft(null);
    throw Object.assign(workerError(result?.message || '粉笔操作未完成，请重试。', result?.code), {
      questionIndex: result?.questionIndex, diagnostic: result?.diagnostic, attemptState: result?.attemptState,
    });
  }

  function applyStatus(data, setPreference = false) {
    state.configured = data.configured;
    state.loginPhase = data.phase;
    state.persistence = data.persistence;
    if (setPreference) rememberLogin.checked = (data.remembered || data.persistence?.preferred === 'windows') &&
      !data.persistence?.locked && !data.persistence?.damaged;
  }

  function setSavedDraft(summary) {
    state.savedDraft = summary;
    if (summary && state.browse) {
      state.browse.items = state.browse.items.filter(({ startMode }) => startMode !== 'resume');
    }
    if (!state.attempt || state.attempt.data.id === summary?.id) return;
    state.attempt = null;
    dirtyDraft = null;
    clockDraft = null;
    if (state.returnView === 'attempt') state.returnView = 'browse';
    if (state.view === 'attempt') {
      if (confirmation) closeConfirmation(false);
      setView('browse');
    }
  }

  function flushDraft() {
    if (!draftFlush && dirtyDraft) {
      draftFlush = (async () => {
        while (dirtyDraft) {
          const draft = dirtyDraft;
          dirtyDraft = null;
          try {
            await call('saveDraft', { attemptId: draft.data.id, answers: draft.answers, index: draft.index, practice: snapshotPractice(draft) });
          } catch (error) {
            if (error.code === 'ATTEMPT_GONE') {
              if (!state.busy) {
                text('error', error.message);
                render();
              }
            } else if (state.attempt === draft) {
              dirtyDraft = draft;
              throw error;
            }
          }
        }
      })().finally(() => { draftFlush = null; });
    }
    return draftFlush;
  }

  function elapsed(draft) {
    const active = draft === clockDraft ? Math.max(0, performance.now() - clockStarted) : 0;
    return Math.min(MAX_ELAPSED_MS, Math.floor(draft.practice.elapsedMs + active));
  }

  function snapshotPractice(draft) {
    return { ...draft.practice, elapsedMs: elapsed(draft) };
  }

  function stopClock() {
    if (!clockDraft) return;
    clockDraft.practice.elapsedMs = elapsed(clockDraft);
    dirtyDraft = clockDraft;
    clockDraft = null;
  }

  function syncClock() {
    const draft = state.attempt;
    const active = state.view === 'attempt' && draft?.data.questions.length && !draft.analysisState &&
      !draft.practice.paused && !document.hidden && !confirmation && !state.busy ? draft : null;
    if (clockDraft === active) return;
    stopClock();
    if (active) {
      clockDraft = active;
      clockStarted = performance.now();
    }
  }

  function flushChanges() {
    void flushDraft()?.catch((error) => text('error', error.message));
  }

  function recordDraft(draft) {
    dirtyDraft = draft;
    draft.lastCheckpoint = elapsed(draft);
    flushChanges();
  }

  function renderTimer() {
    const draft = state.attempt;
    if (state.view !== 'attempt' || !draft || draft.analysisState) return;
    const seconds = Math.floor(elapsed(draft) / 1000);
    const digits = (value) => String(value).padStart(2, '0');
    const minutes = digits(Math.floor(seconds / 60) % 60);
    const duration = seconds >= 3600 ? `${digits(Math.floor(seconds / 3600))}:${minutes}` : minutes;
    const time = byId('study-timer');
    time.dateTime = `PT${seconds}S`;
    time.textContent = `${duration}:${digits(seconds % 60)}`;
    text('toggle-timer', draft.practice.paused ? '继续计时' : '暂停计时');
  }

  const diagnosticOperations = new Map([
    ['saveAccount', '保存账号'], ['checkAccount', '检查登录'], ['unlockAccount', '恢复登录'],
    ['subjects', '载入题库科目'], ['examRoots', '读取考试类型'], ['examNode', '读取考区'], ['selectExam', '应用题库'],
    ['browse', '载入练习列表'], ['start', '打开练习'], ['openDraft', '继续原卷'], ['submit', '提交作答'],
    ['analysis', '读取解析'], ['mediaList', '列出面试媒体'], ['mediaOpen', '打开面试媒体'], ['favorite', '修改收藏'],
  ]);

  function showDiagnostic(data, note = '') {
    const panel = byId('request-diagnostic');
    const operation = data && diagnosticOperations.get(data.operation);
    panel.hidden = !operation;
    panel.open = Boolean(operation);
    text('request-copy-help', '');
    text('request-note', operation ? note : '');
    byId('request-note').hidden = !note;
    byId('request-summary').value = operation ? [
      `操作 ${operation}`, `请求 ${data.name}`, `主机 ${data.host}`,
      Number.isInteger(data.http) ? `HTTP ${data.http}` : 'HTTP 未收到状态',
      ...(data.business ? [`业务 ${data.business}`] : []),
    ].join('\n') : '';
  }

  async function run(message, operation, flush = true) {
    if (state.busy) return;
    state.busy = true;
    syncClock();
    text('status', message);
    text('error', '');
    showDiagnostic(null);
    syncControls();
    try {
      if (flush) await flushDraft();
      await operation();
    } catch (error) {
      if (authErrors.has(error.code)) {
        resetAccountData();
        const data = await call('status').catch(() => null);
        if (data) applyStatus(data, true);
        else { state.configured = false; state.loginPhase = 'unverified'; }
        setView('account');
      } else {
        focusId = 'error';
      }
      text('error', error.message);
      showDiagnostic(error.diagnostic);
    } finally {
      state.busy = false;
      text('status', '');
      render();
    }
  }

  function render() {
    syncClock();
    const account = state.view === 'account';
    const browse = state.view === 'browse';
    byId('account-settings').hidden = account;
    byId('account-panel').hidden = !account;
    byId('browse-panel').hidden = !browse;
    byId('study-panel').hidden = account || browse;
    if (account) renderAccount();
    else if (browse) renderBrowse();
    else renderStudy();
    syncControls();
    if (focusId) {
      byId(focusId)?.focus();
      focusId = null;
    }
    if (!state.busy) flushChanges();
  }

  function renderAccount() {
    const configured = state.configured === true;
    const { persistence, loginPhase } = state;
    const messages = {
      connected: '已设置粉笔账号', unverified: '已保留本机登录，等待粉笔确认。',
      expired: '粉笔登录已失效。同一账号重新授权后可继续本机草稿。',
      locked: persistence?.damaged ? '本机加密记录损坏，可临时登录或清除记录。' : '本机加密记录尚未解锁。',
    };
    text('account-state', messages[loginPhase] ?? '请填写你自己的粉笔账号凭据。');
    byId('clear-account').hidden = !configured && !persistence?.stored && loginPhase !== 'expired';
    byId('check-account').hidden = !['unverified', 'connected'].includes(loginPhase);
    byId('return-from-settings').hidden = !configured;
    byId('remember-field').hidden = !persistence;
    byId('remember-help').hidden = !persistence;
    byId('unlock-panel').hidden = !persistence?.locked || persistence.damaged;
    byId('unlock-passphrase-field').hidden = persistence?.mode !== 'passphrase';
    renderRemember();
  }

  function renderRemember() {
    const persistence = state.persistence;
    if (!persistence) return;
    byId('new-passphrase-field').hidden = !rememberLogin.checked || persistence.stored || persistence.preferred !== 'passphrase';
    text('remember-help', persistence.locked || persistence.damaged
      ? '临时登录保留原加密记录。使用记住登录前，请解锁或清除原记录。'
      : !rememberLogin.checked ? '当前选择临时登录，退出应用后需重新填写。'
      : persistence.preferred === 'windows' ? '由 Windows 当前用户保护，重启后自动检查登录。'
      : '重启后用本地口令解锁。检查登录只核对状态。');
  }

  function allowedKinds(subject) {
    if (!subject) return [];
    return [...kinds.keys()].filter((key) => !Array.isArray(subject.modes) || subject.modes.includes(key));
  }

  function resetList() {
    state.browse = null;
    state.path = [];
    state.labels = [];
    state.labelId = null;
    pageInput.value = '1';
  }

  function resetAccountData() {
    state.subjects = null;
    state.target = null;
    state.discovery = null;
    state.picker = null;
    state.subject = null;
    state.kind = 'practice';
    setSavedDraft(null);
    state.report = null;
    closeMedia();
    clearBoard();
    state.returnView = 'browse';
    resetList();
    byId('saved-attempts').hidden = true;
    byId('saved-attempts').replaceChildren();
    byId('practice-shortcuts').replaceChildren();
    byId('entries').replaceChildren();
    byId('question-map').replaceChildren();
    byId('question-list').replaceChildren();
    renderReportDetails(null);
    closeImage();
    for (const id of ['study-title', 'study-progress', 'report-warning', 'study-timer']) text(id, '');
  }

  function applySubjects({ subjects, selection, discovery, diagnostic }) {
    if (diagnostic) showDiagnostic(diagnostic, selection?.pending
      ? '上次选择已保留。核对原考区和科目后即可恢复。'
      : selection?.scoped ? '已核对原考区，可继续使用。' : '已加载账号授权的默认题库。');
    if (selection?.label !== state.target?.label) resetList();
    state.target = selection;
    state.discovery = discovery;
    const subject = subjects.find(({ id }) => id === selection?.subject) ?? subjects[0] ?? null;
    const available = allowedKinds(subject);
    const kind = available.includes(state.kind) ? state.kind : available[0] ?? null;
    if (subject?.id !== state.subject?.id || kind !== state.kind) resetList();
    state.subjects = subjects;
    state.subject = subject;
    state.kind = kind;
  }

  async function readSubjects() {
    applySubjects(await call('subjects', { diagnostics: true }));
  }

  function openTargetPicker() {
    return run('正在读取粉笔考试目录…', async () => {
      const { options } = await call('examRoots');
      state.picker = { levels: [{ options, id: '' }], leaf: null, subject: '' };
      focusId = 'exam-level-0';
    });
  }

  function chooseExamNode(depth, id) {
    const previous = state.picker.levels.slice(0, depth + 1);
    return run('正在读取下一级考试目录…', async () => {
      const { options, leaf } = id ? await call('examNode', { id }) : { options: [], leaf: null };
      previous[depth] = { ...previous[depth], id };
      if (options.length) previous.push({ options, id: '' });
      state.picker = { levels: previous, leaf, subject: leaf?.courses.length === 1 ? leaf.courses[0].id : '' };
      focusId = options.length ? 'exam-level-' + (depth + 1) : leaf?.courses.length ? 'target-subject' : 'exam-level-' + depth;
    });
  }

  function selectTarget(request) {
    return run('正在核对并打开目标题库…', async () => {
      const data = await call('selectExam', request);
      resetList();
      applySubjects(data);
      state.kind = data.kind;
      state.browse = data.browse;
      state.labels = data.browse.labels ?? [];
      state.labelId = data.browse.labelId ?? null;
      showResumeFailure(data.browse);
      state.picker = null;
      focusId = 'browse-title';
    });
  }

  function renderTargetPicker() {
    const picker = state.picker;
    text('target-summary', state.target?.pending
      ? '已保留上次选择，暂时无法核对原考区或科目。可刷新重试。'
      : state.target?.label || '请选择报考题库。');
    byId('target-picker').hidden = !picker;
    byId('edit-target').setAttribute('aria-expanded', String(Boolean(picker)));
    const diagnostic = new Map([
      ['current', '当前考试由官网配置发现。'], ['catalog', '当前题库由官网可选目录发现。'],
      ['legacy', '没有当前考试配置。沿用旧题库。'], ['not-listed', '本机上次选择暂未在可用目录中找到。'],
      ['restricted', '粉笔暂未开放考试配置访问。'], ['unavailable', '暂时无法核对官网考试配置。可刷新重试。'],
    ]);
    text('discovery-status', diagnostic.get(state.discovery));
    byId('discovery-subjects').replaceChildren(...(state.subjects ?? []).map(({ id, title, region, source }) => element('li', null,
      [title, id, region && !title.includes(region) ? region : '', source === 'legacy' ? '旧题库' : '考试目录'].filter(Boolean).join(' · '))));
    if (!picker) return;
    const levels = byId('exam-levels');
    levels.replaceChildren(...picker.levels.map(({ options, id }, depth) => {
      const label = element('label', 'stack', depth === 0 ? '考试类型' : depth === 1 ? '报考方向／地区' : '下一级报考方向／地区');
      const select = element('select');
      select.id = 'exam-level-' + depth;
      select.addEventListener('change', () => chooseExamNode(depth, select.value));
      label.append(select);
      return label;
    }));
    picker.levels.forEach(({ options, id }, depth) => fillSelect('exam-level-' + depth,
      [['', '请选择'], ...options.map(({ id, title }) => [id, title])], id));
    const courses = picker.leaf?.courses ?? [];
    byId('target-subject-field').hidden = !courses.length;
    fillSelect('target-subject', [['', '请选择'], ...courses.map(({ id, title }) => [id, title])], picker.subject);
    byId('apply-target').disabled = !picker.subject;
    const last = picker.levels.at(-1);
    text('target-picker-status', last.options.length === 0 ? '当前没有粉笔可选的考试。' : picker.leaf && !courses.length
      ? (picker.leaf.catalogued ? '这项考试暂无插件支持的科目。' : '尚未取得这项考试的科目。可在粉笔官网添加或切换后刷新。') : '');
  }

  function restorePath(items, previousPath) {
    const path = [];
    for (const { id } of previousPath) {
      const next = items.find((item) => item.id === id && item.children?.length);
      if (!next) break;
      path.push(next);
      items = next.children;
    }
    return path;
  }

  async function readBrowse(subject, kind, page, labelId = null, preservePath = false, selectSubject = false) {
    const args = { subject: subject.id, kind, page, selectSubject };
    if (labelId !== null) args.labelId = labelId;
    const data = await call('browse', args);
    const sameSource = state.subject?.id === subject.id && state.kind === kind;
    if (!sameSource) pageInput.value = '1';
    state.path = preservePath ? restorePath(data.items, state.path) : [];
    state.labels = data.labels ?? (sameSource ? state.labels : []);
    state.subject = subject;
    state.kind = kind;
    state.labelId = data.labelId ?? labelId;
    state.browse = data;
    showResumeFailure(data);
  }

  function showResumeFailure(data) {
    if (data.diagnostic && data.resumeUnavailable) {
      showDiagnostic(data.diagnostic, '暂时无法读取粉笔续卷。练习目录和本机草稿仍可使用。');
    }
  }

  async function readCurrentList() {
    if (state.subject && state.kind) {
      await readBrowse(state.subject, state.kind, state.browse?.page ?? 1, state.labelId, true);
    }
  }

  function reload() {
    return run('正在刷新题目列表…', async () => {
      applyStatus(await call('checkAccount'));
      await readDrafts();
      await readSubjects();
      await readCurrentList();
    });
  }

  function leaveAccount() {
    cookieInput.value = '';
    setView(state.returnView);
  }

  async function loadAccount(data) {
    applyStatus(data);
    if (!data.configured) return;
    await readDrafts();
    await readSubjects();
    await readCurrentList();
  }

  async function readDrafts() {
    const [draft] = await call('drafts');
    setSavedDraft(draft ?? null);
  }

  function saveAccount() {
    if (state.busy || !cookieInput.reportValidity()) return;
    let cookie = cookieInput.value;
    let passphrase = newPassphrase.value;
    cookieInput.value = '';
    newPassphrase.value = '';
    return run('正在核对粉笔账号…', async () => {
      let data;
      try {
        data = await call('saveAccount', { cookie, remember: rememberLogin.checked, passphrase });
      } finally {
        cookie = '';
        passphrase = '';
      }
      resetAccountData();
      applyStatus(data);
      leaveAccount();
      await loadAccount(data);
    });
  }

  function unlockAccount() {
    let passphrase = unlockPassphrase.value;
    unlockPassphrase.value = '';
    return run('正在解锁本机登录…', async () => {
      try {
        const data = await call('unlockAccount', { passphrase });
        resetAccountData();
        applyStatus(data, true);
        if (data.configured) leaveAccount();
        await loadAccount(data);
      } catch (error) {
        const data = await call('status');
        if (!data.persistence?.locked) resetAccountData();
        applyStatus(data, true);
        throw error;
      } finally { passphrase = ''; }
    });
  }

  function checkAccount() {
    return run('正在检查登录…', async () => {
      const data = await call('checkAccount');
      applyStatus(data);
      if (!data.configured) return;
      leaveAccount();
      await loadAccount(data);
    });
  }

  function clearAccount() {
    return run('正在清除本机记录…', async () => {
      applyStatus(await call('clearAccount'), true);
      cookieInput.value = '';
      newPassphrase.value = '';
      unlockPassphrase.value = '';
      resetAccountData();
    }, false);
  }

  function fillSelect(id, options, value) {
    const select = byId(id);
    select.replaceChildren(...options.map(([key, title]) => {
      const option = element('option', null, title);
      option.value = key;
      return option;
    }));
    select.value = value;
    select.disabled = options.length === 0;
  }

  function flattenLabels(labels, depth = 0) {
    return labels.flatMap((label) => [
      { id: label.id, title: `${'　'.repeat(depth)}${label.title}` },
      ...flattenLabels(label.children ?? [], depth + 1),
    ]);
  }

  function numberedQuestions() {
    return state.kind === 'mistakes' || state.kind === 'favorites' || ['gwyms', 'sydwms'].includes(state.subject?.id);
  }

  function acceptsPracticeCount(item) {
    return state.kind === 'practice' && !item.startMode &&
      !['gwyms', 'sydwms', 'shenlun', 'zhyynl'].includes(state.subject?.id);
  }

  function renderBrowse() {
    renderTargetPicker();
    const subjects = state.subjects ?? [];
    const subjectIndex = subjects.findIndex(({ id }) => id === state.subject?.id);
    fillSelect('subject', subjects.map(({ title }, index) => [String(index), title]), String(subjectIndex));
    fillSelect('kind', allowedKinds(state.subject).map((kind) => [kind, kinds.get(kind)]), state.kind ?? '');
    const labels = flattenLabels(state.labels);
    const labelIndex = labels.findIndex(({ id }) => id === state.labelId);
    fillSelect('paper-label', labels.map(({ title }, index) => [String(index), title]), String(Math.max(0, labelIndex)));
    const sheets = state.browse?.labelId !== undefined;
    text('catalog-label-title', sheets ? '专项分类' : '试卷标签');
    byId('paper-label-field').hidden = sheets ? labels.length === 0 : state.kind !== 'paper' || labels.length < 2;
    const interview = ['gwyms', 'sydwms'].includes(state.subject?.id);
    byId('question-page-field').hidden = !numberedQuestions();
    text('question-page-label', interview ? '题序' : '重练页码（每页 10 题）');
    text('subject-region', state.subject?.region);
    text('source-scope', !state.subject ? '' : !state.target?.scoped ? '沿用旧题库的科目范围。'
      : state.kind === 'paper' ? '目录按所选考试请求，打开后按原试卷作答。'
      : state.kind === 'history' ? '读取所选科目的账号历史。'
      : ['mistakes', 'favorites'].includes(state.kind) ? '读取账号的该科目记录，粉笔决定可用范围。'
      : '按所选考试请求。快速练习和智能组卷的题量与具体出题范围由粉笔确定。');
    byId('subject-region').hidden = !state.subject?.region;
    const drafts = byId('saved-attempts');
    drafts.hidden = !state.savedDraft;
    drafts.replaceChildren();
    if (state.savedDraft) {
      const { id, title, count, examLabel } = state.savedDraft;
      drafts.append(button('继续作答 · ' + title + ' · ' + count + ' 题' + (examLabel ? ' · ' + examLabel : ''), () => {
        if (state.attempt?.data.id === id) {
          setView('attempt');
          render();
        } else run('正在读取原卷…', async () => showDraft(await call('openDraft', { attemptId: id })));
      }));
    }
    byId('resume-report').hidden = state.report === null;

    const folder = state.path.at(-1);
    const items = folder?.children ?? state.browse?.items ?? [];
    const canStartFolder = folder?.count > 0;
    renderTreePath(state.path);
    const showCount = (canStartFolder && acceptsPracticeCount(folder)) ||
      items.some((item) => !item.children?.length && acceptsPracticeCount(item));
    byId('category-actions').hidden = !showCount && !canStartFolder;
    byId('count-field').hidden = !showCount;
    const startFolder = byId('start-folder');
    startFolder.hidden = !canStartFolder;
    startFolder.disabled = !canStartFolder;
    const separateShortcuts = !folder && showCount;
    const shortcuts = separateShortcuts ? items.filter((item) => item.startMode) : [];
    const entries = separateShortcuts ? items.filter((item) => !item.startMode) : items;
    byId('practice-shortcuts').hidden = shortcuts.length === 0;
    byId('practice-shortcuts').replaceChildren(...shortcuts.map(renderEntry));
    byId('entries').replaceChildren(...entries.map(renderEntry));
    byId('browse-empty').hidden = items.length > 0;
    if (!items.length) {
      let message = '这里没有题目条目。';
      if (state.subjects === null) message = '请刷新以加载可用科目。';
      else if (state.target?.pending) message = '当前未加载原题库。可刷新重试或手动选择题库。';
      else if (!state.subject || !state.kind) message = '此账号暂无可用科目。请先在粉笔官网选择题库和考区。';
      else if (!state.browse) message = '请刷新以加载题目列表。';
      text('browse-empty', message);
    }

    const page = state.browse?.page ?? 1;
    const next = state.browse?.nextPage;
    const hasNext = Number.isInteger(next) && next > page && next <= 1000;
    byId('pagination').hidden = Boolean(folder) || (page <= 1 && !hasNext);
    byId('page-prev').disabled = page <= 1;
    byId('page-next').disabled = !hasNext;
    text('page-number', `第 ${page} 页`);
  }

  function renderTreePath(path) {
    const nav = byId('tree-path');
    nav.hidden = path.length === 0;
    if (nav.hidden) {
      nav.replaceChildren();
      return;
    }
    const names = ['全部分类', ...path.map(({ title }) => title)];
    nav.replaceChildren(...names.map((title, index) => {
      if (index === path.length) {
        const leaf = element('span', null, title);
        leaf.setAttribute('aria-current', 'location');
        return leaf;
      }
      return button(title, () => {
        state.path = path.slice(0, index);
        focusId = 'browse-title';
        render();
      }, 'quiet');
    }));
  }

  function renderEntry(item) {
    const folder = Boolean(item.children?.length);
    const control = button('', () => {
      if (folder) {
        state.path = [...state.path, item];
        focusId = 'browse-title';
        render();
      } else {
        chooseEntry(item);
      }
    }, 'entry');
    control.dataset.action = folder ? 'open-folder' : 'start';
    control.dataset.startMode = item.startMode ?? '';
    control.append(element('span', null, item.title));
    if (item.startMode === 'smart') control.append(element('span', 'entry-meta', '按年份'));
    else if (item.startMode === 'quick') control.append(element('span', 'entry-meta', '题量由粉笔分配'));
    else if (item.startMode === 'resume') {
      const count = Number.isInteger(item.count) ? '原卷 ' + item.count + ' 题' : '原卷题量';
      control.append(element('span', 'entry-meta', count));
    } else if (Number.isInteger(item.count)) control.append(element('span', 'entry-meta',
      Number.isInteger(item.answered) ? `已答 ${item.answered}/${item.count}` : `${item.count} 题`));
    const arrow = element('span', 'entry-meta', folder ? '›' : '→');
    arrow.setAttribute('aria-hidden', 'true');
    control.append(arrow);
    const row = element('li');
    row.append(control);
    return row;
  }

  function changeList(subject, kind, page, labelId = null, selectSubject = false) {
    if (!subject || !kind) return;
    return run('正在读取题目列表…', () => readBrowse(subject, kind, page, labelId, false, selectSubject));
  }

  function chooseEntry(item) {
    const { subject, kind, browse } = state;
    const countInput = byId('count');
    const setCount = acceptsPracticeCount(item);
    const setPage = numberedQuestions();
    if (setCount && !countInput.reportValidity()) return;
    if (setPage && !pageInput.reportValidity()) return;
    const args = {
      subject: subject.id,
      kind,
      id: item.id,
      ...(setCount && { count: countInput.valueAsNumber }),
      ...(browse.labelId !== undefined && { labelId: browse.labelId }),
      page: setPage ? pageInput.valueAsNumber : browse.page,
    };
    if (item.startMode === 'smart') {
      ask('智能组卷', '粉笔会按所选年份生成试卷并分配题量。', '生成试卷',
        () => start({ ...args, yearScope: Number(byId('smart-year').value) }), document.activeElement, true);
    } else start(args);
  }

  function start(args, layout = 'single') {
    return run('正在读取练习…', async () => {
      const data = await call('start', args);
      if (typeof data.total === 'number') openReport(data, 0, layout);
      else showDraft(data);
    });
  }

  function showDraft(data) {
    const { id, title, count, examLabel, questions } = data;
    setSavedDraft({ id, title, count: count ?? questions.length, examLabel });
    const practice = data.practice ?? { layout: 'single', elapsedMs: 0, paused: false,
      excluded: questions.map(() => []) };
    state.attempt ??= {
      data, index: data.cursor ?? 0, answers: questions.map(({ selected }) => selected ?? null), practice,
      lastCheckpoint: practice.elapsedMs, analysisState: data.state === 'uncertain' ? 'unknown' : data.state === 'submitted' ? 'pending' : null,
      savePending: false, rejected: data.rejection, submitBlocked: data.submitBlocked,
    };
    setView('attempt');
  }

  function openReport(data, index, layout = 'single') {
    state.report = { data, layout, index: Math.min(index, Math.max(0, data.questions.length - 1)) };
    setView('report');
  }

  function currentActivity() {
    return state.view === 'report' ? state.report : state.attempt;
  }

  function isAnswered(answer) {
    if (Array.isArray(answer)) return answer.length > 0;
    return typeof answer === 'string' && answer.trim().length > 0;
  }

  function optionCode(index) {
    return String.fromCharCode(65 + index);
  }

  function answerLabel(question, answer, fallback) {
    if (!isAnswered(answer)) return fallback;
    if (question.kind === 'judge') return question.options[answer[0]];
    return Array.isArray(answer) ? answer.map(optionCode).join('、') : answer;
  }

  function markQuestion(control, index, answer) {
    const answered = isAnswered(answer);
    control.classList.toggle('answered', answered);
    control.setAttribute('aria-label', `第 ${index + 1} 题，${answered ? '已作答' : '未作答'}`);
  }

  function answeredCount(draft) {
    return draft.answers.filter(isAnswered).length;
  }

  function addStat(list, name, value) {
    if (value != null) list.append(element('dt', null, name), element('dd', 'plain-text', String(value)));
  }

  function elapsedLabel(seconds) {
    return seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
  }

  function renderReportDetails(data) {
    const summary = byId('report-details');
    const stats = byId('report-stats');
    summary.hidden = !data || data.preview === true;
    stats.replaceChildren();
    if (!summary.hidden) {
      const wrong = data.questions.filter(({ isCorrect }) => isCorrect === false).length;
      addStat(stats, '题量', `${data.total} 题`);
      addStat(stats, '已答／未答', `${data.answered}／${data.total - data.answered} 题`);
      if (data.scored > 0) {
        addStat(stats, '答对／答错', `${data.correct}／${wrong} 题`);
        const graded = data.correct + wrong;
        if (graded) addStat(stats, '已评分作答正确率', `${Math.round(data.correct / graded * 100)}%`);
      }
      const { difficulty, elapsedSeconds, elapsedSource, courses } = data.details ?? {};
      if (difficulty != null) addStat(stats, '试卷难度', difficulty);
      if (elapsedSeconds != null) addStat(stats, elapsedSource === 'fenbi' ? '粉笔报告用时' : '本次本地用时', elapsedLabel(elapsedSeconds));
      if (courses?.length > 1) for (const { index, seconds } of courses) addStat(stats, `科目 ${index} 用时`, elapsedLabel(seconds));
      if (data.review) addStat(stats, '重练页', `第 ${data.review.page} 页${Number.isInteger(data.review.count) ? ` · 分类共 ${data.review.count} 题` : ''}`);
    }
    const materials = byId('paper-materials');
    materials.hidden = !data?.materials?.length;
    materials.replaceChildren(...(data?.materials ?? []).map(({ text, images }, index) =>
      disclosure(`材料 ${index + 1}`, text, imageLinks(images, 'material', { attemptId: data.id, materialIndex: index }))));
    const interview = data?.interview;
    const notes = byId('interview-notes');
    notes.hidden = !interview;
    notes.replaceChildren();
    byId('interview-pagination').hidden = !interview || interview.total <= 1;
    renderInterviewMedia(data);
    if (interview) {
      text('interview-number', `${interview.page} / ${interview.total}`);
      byId('interview-prev').disabled = interview.page <= 1;
      byId('interview-next').disabled = interview.page >= interview.total;
      const block = disclosure('笔记', interview.notes?.length ? interview.notes.join('\n\n') : '暂无可显示的笔记。');
      block.id = 'notes-section';
      notes.append(block);
    }
  }

  function renderInterviewMedia(data) {
    const area = byId('interview-media');
    area.hidden = !data?.interview;
    area.replaceChildren();
    if (area.hidden) return;
    const episodes = state.report.episodes;
    if (!episodes) {
      area.append(button('查看面试媒体', () => run('正在读取面试媒体目录…', async () => {
        state.report.episodes = await call('mediaList', { attemptId: data.id });
      })));
    } else if (!episodes.length) area.append(element('p', 'muted', '这道题暂无可显示的面试媒体。'));
    else for (const { id, title } of episodes) area.append(button(title, () => playEpisode(data.id, id, title)));
  }

  function playEpisode(attemptId, episodeId, title) {
    return run('正在打开面试媒体…', async () => {
      const descriptor = await call('mediaOpen', { attemptId, episodeId });
      const dialog = byId('media-dialog');
      const status = (message) => message === undefined ? byId('media-status').textContent : text('media-status', message);
      mediaPlayer ??= createFenbiPlayer(call, byId('media-video'), status);
      text('media-title', title);
      dialog.showModal();
      byId('media-close').focus();
      try { await mediaPlayer.open(attemptId, descriptor); }
      catch (error) { status(error.message); }
    });
  }

  function closeMedia() {
    mediaPlayer?.close();
    const dialog = byId('media-dialog');
    if (dialog.open) dialog.close();
  }

  function disclosure(title, body, links) {
    const details = element('details', 'disclosure');
    details.append(element('summary', null, title), element('p', 'plain-text', body));
    if (links) details.append(links);
    return details;
  }

  function turnInterview(step) {
    const activity = state.report;
    const { subject, keypointId, page, total } = activity.data.interview;
    const next = page + step;
    if (next >= 1 && next <= total) start({ subject, kind: 'practice', id: keypointId, page: next }, activity.layout);
  }

  function renderProgress(activity, report) {
    if (report) {
      const { answered, total, correct, scored, preview } = activity.data;
      if (preview) {
        text('study-progress', '查看原题及解析');
        return;
      }
      const result = scored > 0 ? `答对 ${correct}/${scored} 题` : '未评分';
      text('study-progress', `已答 ${answered}/${total} 题 · ${result}`);
    } else {
      text('study-progress', `已答 ${answeredCount(activity)}/${activity.answers.length} 题`);
    }
  }

  function layoutOf(activity) {
    return activity.practice?.layout ?? activity.layout;
  }

  function questionSuffix(layout, index) {
    return layout === 'all' ? '-' + index : '';
  }

  function changeLayout(layout) {
    const activity = currentActivity();
    if (!activity || layoutOf(activity) === layout) return;
    if (state.view === 'report') activity.layout = layout;
    else {
      activity.practice.layout = layout;
      recordDraft(activity);
    }
    focusId = 'question-title' + questionSuffix(layout, activity.index);
    render();
  }

  function selectQuestion(index) {
    const activity = currentActivity();
    if (index < 0 || index >= activity.data.questions.length) return;
    activity.index = index;
    if (state.view === 'attempt' && !activity.analysisState) recordDraft(activity);
    const heading = 'question-title' + questionSuffix(layoutOf(activity), index);
    if (layoutOf(activity) === 'all') {
      updateQuestionPosition(activity);
      byId(heading)?.focus();
    } else {
      focusId = heading;
      render();
    }
  }

  function updateSubmitButton(draft) {
    const rejection = draft.rejected;
    const sameRejectedAnswer = rejection && JSON.stringify(draft.answers[rejection.index]) === rejection.answer;
    byId('submit-attempt').disabled = Boolean(draft.submitBlocked || sameRejectedAnswer);
  }

  function updateQuestionPosition({ data, index }) {
    byId('question-prev').disabled = index <= 0;
    byId('question-next').disabled = index >= data.questions.length - 1;
    text('question-number', `${index + 1} / ${data.questions.length}`);
    const map = byId('question-map');
    map.querySelector('[aria-current]')?.removeAttribute('aria-current');
    map.children[index]?.setAttribute('aria-current', 'step');
    const favorite = byId('favorite-question');
    const question = data.questions[index];
    favorite.hidden = typeof question?.favorite !== 'boolean';
    favorite.setAttribute('aria-pressed', String(question?.favorite === true));
    favorite.textContent = question?.favorite ? '已收藏' : '收藏';
  }

  function renderStudy() {
    const report = state.view === 'report';
    const activity = currentActivity();
    const { data, index } = activity;
    const hasQuestions = data.questions.length > 0;
    const locked = !report && activity.analysisState !== null;
    const layout = layoutOf(activity);
    text('study-title', data.title);
    text('attempt-scope', data.examLabel);
    byId('attempt-scope').hidden = !data.examLabel;
    text('exercise-count', data.countNotice);
    byId('exercise-count').hidden = !data.countNotice;
    renderProgress(activity, report);
    renderReportDetails(report ? data : null);
    const warning = report ? data.warning : locked
      ? (activity.analysisState === 'pending' ? '已交卷，正在等待解析。' : '交卷状态待确认。')
      : activity.submitBlocked ? '粉笔拒绝了此次交卷。作答保留，可返回列表。'
      : activity.rejected ? '修改被拒绝题目的作答后，可重新确认交卷。'
      : activity.savePending ? '再次确认时会从未确认的答案继续。' : '';
    byId('report-warning').hidden = !warning;
    text('report-warning', warning);
    byId('study-empty').hidden = hasQuestions;
    byId('study-modes').hidden = !hasQuestions;
    byId('layout-single').setAttribute('aria-pressed', String(layout === 'single'));
    byId('layout-all').setAttribute('aria-pressed', String(layout === 'all'));
    byId('layout-single').disabled = locked;
    byId('layout-all').disabled = locked;
    byId('timer-controls').hidden = !hasQuestions || report || locked;
    renderTimer();
    byId('question-picker').hidden = !hasQuestions;
    byId('question-pagination').hidden = !hasQuestions || layout === 'all';
    byId('submit-attempt').hidden = report || locked || !hasQuestions;
    text('submit-attempt', !report && activity.savePending ? '继续保存并交卷' : '交卷');
    if (!report) updateSubmitButton(activity);
    byId('retry-analysis').hidden = !locked;

    byId('question-map').replaceChildren(...data.questions.map((item, position) => {
      const control = button(String(position + 1), () => selectQuestion(position));
      markQuestion(control, position, report ? item.chosen : activity.answers[position]);
      return control;
    }));
    updateQuestionPosition(activity);
    const list = byId('question-list');
    list.dataset.layout = layout;
    const positions = layout === 'all' ? data.questions.map((_, position) => position) : hasQuestions ? [index] : [];
    const content = document.createDocumentFragment();
    for (const position of positions) content.append(renderQuestion(activity, position, report, locked, layout));
    list.replaceChildren(content);
  }

  function updateAnswer(index, answer, clear) {
    const draft = state.attempt;
    if (state.view !== 'attempt' || state.busy || confirmation || draft.analysisState) return;
    draft.index = index;
    draft.answers[index] = answer;
    recordDraft(draft);
    updateSubmitButton(draft);
    updateQuestionPosition(draft);
    markQuestion(byId('question-map').children[index], index, answer);
    if (clear) clear.hidden = !isAnswered(answer);
    renderProgress(draft, false);
  }

  function closeImage() {
    const dialog = byId('image-preview');
    if (!dialog.open) return;
    byId('image-content').removeAttribute('src');
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
    byId('study-title').focus();
  }

  function imageLinks(images, field, scope) {
    const refs = images?.filter((image) => image.field === field) ?? [];
    if (!refs.length) return null;
    const links = element('div', 'actions image-links');
    refs.forEach(({ id, alt }, index) => links.append(button(
      alt ? `查看题图 · ${alt}` : refs.length === 1 ? '查看题图' : `查看题图 ${index + 1}`,
      () => run('正在读取题图…', async () => {
        const data = await call('image', { ...scope, imageId: id });
        if (!/^image\/(?:png|jpeg|gif|webp)$/.test(data.mime) || !/^[A-Za-z0-9+/]+={0,2}$/.test(data.base64)) {
          throw workerError('粉笔返回的题图无法显示。', 'RESOURCE_FORMAT');
        }
        const dialog = byId('image-preview');
        const image = byId('image-content');
        image.alt = alt || '题图';
        image.src = `data:${data.mime};base64,${data.base64}`;
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open', '');
        byId('image-close').focus();
      }),
    )));
    return links;
  }

  function renderQuestion(activity, index, report, locked, layout) {
    const question = activity.data.questions[index];
    const chosen = report ? question.chosen : activity.answers[index];
    const suffix = questionSuffix(layout, index);
    const node = byId('question-template').content.firstElementChild.cloneNode(true);
    node.dataset.position = String(index);
    const parts = new Map([node, ...node.querySelectorAll('[id]')].map((part) => [part.id, part]));
    const part = (id) => parts.get(id);
    if (suffix) {
      for (const [id, field] of parts) field.id = id + suffix;
      for (const field of [node, ...node.querySelectorAll('[for], [aria-labelledby]')]) {
        for (const attr of ['for', 'aria-labelledby']) {
          const id = field.getAttribute(attr);
          if (parts.has(id)) field.setAttribute(attr, id + suffix);
        }
      }
    }
    part('question-title').textContent = `第 ${index + 1} 题 · ${questionKinds.get(question.kind) ?? '题目'}`;
    const scope = { attemptId: activity.data.id, questionId: question.id };
    const linksFor = (field) => imageLinks(question.images, field, scope);
    part('question-stem').textContent = question.stem;
    const stemImages = linksFor('stem');
    if (stemImages) part('question-stem').after(stemImages);
    part('question-material').textContent = question.material;
    const materialImages = linksFor('material');
    if (materialImages) part('material').append(materialImages);
    part('material').hidden = !question.material && !materialImages;
    const objective = ['single', 'multiple', 'judge'].includes(question.kind);
    part('question-options').hidden = !objective;
    part('text-answer-field').hidden = report || question.kind !== 'text';
    const input = part('text-answer');
    input.value = !report && typeof chosen === 'string' ? chosen : '';
    input.readOnly = locked;
    input.addEventListener('input', () => updateAnswer(index, input.value));
    part('unsupported-answer').hidden = report || question.kind !== 'unsupported';
    part('question-result').hidden = !report;
    if (objective) {
      const excluded = report ? [] : activity.practice.excluded[index];
      renderOptions(part, question, chosen, excluded, index, report, locked, suffix, linksFor);
    }
    if (report) {
      part('chosen-answer').textContent = answerLabel(question, chosen, '未作答');
      part('reference-answer').textContent = answerLabel(question, question.answer, '暂无参考答案');
      part('answer-outcome').textContent = question.isCorrect === true ? '正确' : question.isCorrect === false ? '错误' : '未评分';
      part('explanation').textContent = question.explanation || (question.supplements?.length ? '' : '暂无解析。');
      for (const [field, anchor] of [['answer', 'reference-answer'], ['explanation', 'explanation']]) {
        const links = linksFor(field);
        if (links) part(anchor).append(links);
      }
      const stats = part('question-stats');
      if (question.stats) {
        const { elapsedSeconds, correctRatio, wrong, keypoints } = question.stats;
        if (elapsedSeconds != null) addStat(stats, '答题用时', elapsedLabel(elapsedSeconds));
        if (correctRatio != null) addStat(stats, '全站正确率', `${Math.round(correctRatio)}%`);
        if (wrong) addStat(stats, '易错项', answerLabel(question, wrong, ''));
        if (keypoints?.length) addStat(stats, '考点', keypoints.join('、'));
      }
      stats.hidden = stats.children.length === 0;
      const supplements = part('question-supplements');
      for (const [position, { title, content }] of (question.supplements ?? []).entries()) {
        supplements.append(disclosure(title, content, linksFor('supplement:' + position)));
      }
      supplements.hidden = supplements.children.length === 0;
    }
    return node;
  }

  function renderOptions(part, question, chosen, excluded, position, report, locked, suffix, linksFor) {
    const options = part('options');
    const multiple = question.kind === 'multiple';
    part('option-legend').textContent = report ? '选项' : multiple ? '请选择一项或多项' : '请选择一项';
    let clear;
    options.replaceChildren(...question.options.map((option, index) => {
      const label = element(report ? 'div' : 'label', 'option');
      const selected = Array.isArray(chosen) && chosen.includes(index);
      if (report) {
        label.classList.toggle('chosen', selected);
        label.classList.toggle('correct', Array.isArray(question.answer) && question.answer.includes(index));
      } else {
        const input = element('input');
        input.type = multiple ? 'checkbox' : 'radio';
        input.id = `option-${index}${suffix}`;
        input.name = 'question-answer' + suffix;
        input.value = String(index);
        input.checked = selected;
        input.disabled = locked;
        input.addEventListener('change', () => {
          const selectedOptions = Array.from(options.querySelectorAll('input:checked'), ({ value }) => Number(value));
          updateAnswer(position, selectedOptions.length ? selectedOptions : null, clear);
        });
        label.append(input);
      }
      const name = question.kind === 'judge' ? option : optionCode(index);
      if (question.kind !== 'judge') label.append(element('span', 'option-code', name + '.'));
      label.append(element('span', 'option-text plain-text', option));
      const links = linksFor('option:' + index);
      if (report || locked) {
        if (!links) return label;
        const group = element('div');
        group.append(label, links);
        return group;
      }
      const row = element('div', 'option-row');
      const exclude = button('', () => {
        if (excluded.includes(index)) excluded.splice(excluded.indexOf(index), 1);
        else excluded.push(index);
        paintExclusion();
        state.attempt.index = position;
        updateQuestionPosition(state.attempt);
        recordDraft(state.attempt);
      }, 'quiet');
      exclude.id = `exclude-${index}${suffix}`;
      function paintExclusion() {
        const marked = excluded.includes(index);
        row.classList.toggle('excluded', marked);
        exclude.setAttribute('aria-pressed', String(marked));
        exclude.setAttribute('aria-label', `${marked ? '撤回排除' : '排除'}选项 ${name}`);
        exclude.textContent = marked ? '撤回' : '排除';
      }
      paintExclusion();
      row.append(label, exclude);
      if (links) row.append(links);
      return row;
    }));
    if (!report && !locked && !multiple) {
      clear = button('清除作答', () => {
        const selected = options.querySelector('input:checked');
        if (selected) selected.checked = false;
        updateAnswer(position, null, clear);
        selected?.focus();
      }, 'quiet');
      clear.id = 'clear-answer' + suffix;
      clear.hidden = !isAnswered(chosen);
      options.append(clear);
    }
  }

  function ask(title, description, label, action, origin, chooseYear = false) {
    confirmation = { action, origin };
    byId('smart-year-field').hidden = !chooseYear;
    text('confirm-title', title);
    text('confirm-description', description);
    text('confirm-action', label);
    byId('confirm-panel').hidden = false;
    syncClock();
    flushChanges();
    syncControls();
    byId('confirm-title').focus();
    byId('confirm-panel').scrollIntoView?.({ block: 'nearest' });
  }

  function closeConfirmation(confirmed) {
    if (!confirmation) return;
    const pending = confirmation;
    confirmation = null;
    byId('confirm-panel').hidden = true;
    syncControls();
    if (confirmed) pending.action();
    else {
      syncClock();
      pending.origin?.focus();
    }
  }

  function requestSubmit() {
    const draft = state.attempt;
    const answered = answeredCount(draft);
    const unanswered = draft.answers.length - answered;
    ask('确认交卷', `已答 ${answered} 题，未答 ${unanswered} 题。现在提交本次作答？`,
      '确认交卷', () => submit(draft), byId('submit-attempt'));
  }

  function updateAnalysisState(activity, error) {
    if (error.attemptState === 'submitted' || error.code === 'REPORT_PENDING') activity.analysisState = 'pending';
    else if (error.attemptState === 'uncertain' || error.code === 'SUBMISSION_UNKNOWN') activity.analysisState = 'unknown';
  }

  function submit(draft) {
    const answers = draft.answers.map((answer) => isAnswered(answer) ? answer : null);
    const practice = snapshotPractice(draft);
    return run('正在交卷并读取解析…', async () => {
      try {
        const data = await call('submit', { attemptId: draft.data.id, answers, practice, index: draft.index });
        openReport(data, draft.index, draft.practice.layout);
        setSavedDraft(null);
      } catch (error) {
        if (error.code === 'SAVE_RETRY') draft.savePending = true;
        if (error.code === 'SAVE_BAD_REQUEST') {
          draft.savePending = false;
          draft.rejected = { index: error.questionIndex, answer: JSON.stringify(answers[error.questionIndex]) };
          if (Number.isInteger(error.questionIndex)) draft.index = error.questionIndex;
        }
        if (['SUBMIT_BAD_REQUEST', 'WRITE_TARGET'].includes(error.code)) draft.submitBlocked = true;
        updateAnalysisState(draft, error);
        if (error.code === 'BRIDGE_ERROR') draft.analysisState = 'unknown';
        throw error;
      }
    });
  }

  function retryAnalysis() {
    const activity = currentActivity();
    return run('正在读取解析…', async () => {
      try {
        const data = await call('analysis', { attemptId: activity.data.id });
        openReport(data, activity.index, activity.practice.layout);
        setSavedDraft(null);
      } catch (error) {
        updateAnalysisState(activity, error);
        if (error.code === 'NOT_SUBMITTED') activity.analysisState = null;
        throw error;
      }
    });
  }

  function toggleFavorite() {
    const activity = currentActivity();
    const question = activity.data.questions[activity.index];
    if (typeof question.favorite !== 'boolean') return;
    return run('正在更新收藏…', async () => {
      const result = await call('favorite', {
        attemptId: activity.data.id, questionId: question.id, collected: !question.favorite,
      });
      question.favorite = result.collected;
    });
  }

  function backToList() {
    setView('browse');
    render();
    if (!state.browse) reload();
  }

  const board = byId('board-canvas');
  let drawingPointer = null;
  let boardUsed = false;
  let lastPoint = null;

  function clearBoard() {
    if (!boardUsed) return;
    board.getContext('2d').clearRect(0, 0, board.width, board.height);
    boardUsed = false;
  }

  function draw(event) {
    const rect = board.getBoundingClientRect();
    const point = [(event.clientX - rect.left) * board.width / rect.width, (event.clientY - rect.top) * board.height / rect.height];
    const pencil = board.getContext('2d');
    pencil.strokeStyle = getComputedStyle(board).color;
    pencil.lineWidth = 4;
    pencil.lineCap = 'round';
    pencil.beginPath();
    pencil.moveTo(...(lastPoint ?? [point[0] - 0.1, point[1]]));
    pencil.lineTo(...point);
    pencil.stroke();
    boardUsed = true;
    lastPoint = point;
  }

  const on = (id, event, handler) => byId(id).addEventListener(event, handler);
  on('open-board', 'click', () => byId('drawing-board').showModal());
  on('clear-board', 'click', clearBoard);
  on('close-board', 'click', () => byId('drawing-board').close());
  on('board-canvas', 'pointerdown', (event) => {
    if (drawingPointer !== null || event.button !== 0 || !board.getContext('2d')) return;
    drawingPointer = event.pointerId;
    board.setPointerCapture(event.pointerId);
    draw(event);
  });
  on('board-canvas', 'pointermove', (event) => { if (drawingPointer === event.pointerId) draw(event); });
  on('board-canvas', 'lostpointercapture', () => { drawingPointer = null; lastPoint = null; });
  on('account-settings', 'click', () => {
    state.returnView = state.view;
    setView('account');
    render();
  });
  on('account-form', 'submit', (event) => {
    event.preventDefault();
    saveAccount();
  });
  on('cookie', 'keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      saveAccount();
    }
  });
  on('save-account', 'click', saveAccount);
  on('remember-login', 'change', renderRemember);
  on('check-account', 'click', checkAccount);
  on('unlock-account', 'click', unlockAccount);
  on('unlock-passphrase', 'keydown', (event) => { if (event.key === 'Enter') unlockAccount(); });
  on('clear-account', 'click', () => ask('清除本机记录？', '这会移除本机登录和加密草稿。', '清除', clearAccount, byId('clear-account')));
  on('return-from-settings', 'click', () => {
    leaveAccount();
    render();
    if (state.view === 'browse' && !state.browse) reload();
  });
  on('select-request-summary', 'click', () => {
    const field = byId('request-summary');
    field.focus();
    field.select();
    text('request-copy-help', '已选中脱敏摘要，可按 Ctrl+C 或 ⌘C 复制。');
  });
  on('reload', 'click', reload);
  on('edit-target', 'click', openTargetPicker);
  on('close-target', 'click', () => { state.picker = null; render(); byId('edit-target').focus(); });
  on('use-current-target', 'click', () => selectTarget({ current: true }));
  on('target-subject', 'change', (event) => {
    state.picker.subject = event.target.value;
    byId('apply-target').disabled = !event.target.value;
  });
  on('apply-target', 'click', () => selectTarget({ id: state.picker.leaf.id, subject: state.picker.subject }));
  on('subject', 'change', (event) => {
    const subject = state.subjects[event.target.selectedIndex];
    const available = allowedKinds(subject);
    const kind = available.includes(state.kind) ? state.kind : available[0];
    changeList(subject, kind, 1, null, true);
  });
  on('kind', 'change', (event) => changeList(state.subject, event.target.value, 1));
  on('paper-label', 'change', (event) => {
    const label = flattenLabels(state.labels)[event.target.selectedIndex];
    if (label) changeList(state.subject, state.kind, 1, label.id);
  });
  on('page-prev', 'click', () => changeList(state.subject, state.kind, state.browse.page - 1, state.labelId));
  on('page-next', 'click', () => changeList(state.subject, state.kind, state.browse.nextPage, state.labelId));
  on('start-folder', 'click', () => chooseEntry(state.path.at(-1)));
  on('resume-report', 'click', () => { setView('report'); render(); });
  on('interview-prev', 'click', () => turnInterview(-1));
  on('interview-next', 'click', () => turnInterview(1));
  on('media-close', 'click', closeMedia);
  on('media-dialog', 'cancel', (event) => { event.preventDefault(); closeMedia(); });
  on('image-close', 'click', closeImage);
  on('image-preview', 'cancel', (event) => { event.preventDefault(); closeImage(); });
  on('back-to-list', 'click', backToList);
  on('question-prev', 'click', () => selectQuestion(currentActivity().index - 1));
  on('question-next', 'click', () => selectQuestion(currentActivity().index + 1));
  on('layout-single', 'click', () => changeLayout('single'));
  on('layout-all', 'click', () => changeLayout('all'));
  on('toggle-timer', 'click', () => {
    const draft = state.attempt;
    draft.practice.paused = !draft.practice.paused;
    syncClock();
    renderTimer();
    recordDraft(draft);
  });
  on('favorite-question', 'click', toggleFavorite);
  on('submit-attempt', 'click', requestSubmit);
  on('retry-analysis', 'click', retryAnalysis);
  on('confirm-cancel', 'click', () => closeConfirmation(false));
  on('confirm-action', 'click', () => closeConfirmation(true));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && confirmation) closeConfirmation(false);
    if (!['attempt', 'report'].includes(state.view) || state.busy || confirmation || event.defaultPrevented || event.isComposing ||
      event.ctrlKey || event.altKey || event.metaKey || event.shiftKey ||
      event.target.closest?.('input, textarea, select, [contenteditable], dialog') || document.querySelector('dialog[open]')) return;
    if (event.repeat && !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    const action = new Map([['ArrowLeft', 'question-prev'], ['ArrowRight', 'question-next'], ['d', 'open-board'], ['p', 'toggle-timer']]).get(event.key);
    const control = action && byId(action);
    if (control && !control.matches(':disabled') && !control.closest('[hidden]')) {
      event.preventDefault();
      control.click();
    } else if (control && ['ArrowLeft', 'ArrowRight'].includes(event.key) && layoutOf(currentActivity()) === 'all') {
      event.preventDefault();
      selectQuestion(currentActivity().index + (event.key === 'ArrowLeft' ? -1 : 1));
    }
  });

  document.addEventListener('visibilitychange', () => {
    syncClock();
    flushChanges();
    renderTimer();
  });
  window.addEventListener('pagehide', () => { stopClock(); flushChanges(); closeMedia(); });
  window.addEventListener('pageshow', () => { syncClock(); renderTimer(); });
  window.setInterval(() => {
    if (!clockDraft) return;
    renderTimer();
    if (elapsed(clockDraft) - clockDraft.lastCheckpoint >= 5000) recordDraft(clockDraft);
  }, 1000);

  run('正在检查账号状态…', async () => {
    const data = await call('status');
    applyStatus(data, true);
    if (data.configured || data.phase === 'unverified') {
      const verified = await call('checkAccount');
      if (verified.configured) setView('browse');
      await loadAccount(verified);
    }
  });
})();
