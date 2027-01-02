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
  const REVIEW_SIZE = 10;
  const MAX_PAGE = 1000;
  const authErrors = new Set(['NOT_CONFIGURED', 'AUTH_REQUIRED', 'ACCOUNT_CHANGED']);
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
  let panelVisible = true;
  let clockStarted = 0;
  let mediaPlayer;
  let hiddenStudy = null;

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

  const mathNamespace = 'http://www.w3.org/1998/Math/MathML';
  const htmlTags = new Set(['sup', 'sub', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th']);
  const mathTags = new Set(['mi', 'mn', 'mo', 'mtext', 'ms', 'mrow', 'mfrac', 'msqrt', 'mroot', 'msup', 'msub',
    'msubsup', 'munder', 'mover', 'munderover', 'mtable', 'mtr', 'mtd']);
  // In addition to per-field limits, bound the cost of rendering the entire paper at once.
  const newBudget = () => ({ nodes: 50_000, formulas: 256 });
  let pageBudget;

  function renderTex(expression, display, budget) {
    if (typeof expression !== 'string' || !expression.trim() || expression.length > 2048 || --budget.formulas < 0 ||
        /\\(?:href|url|html\w+|includegraphics|[egx]?def|global|let|futurelet|(?:new|renew|provide)command)\b/.test(expression)) {
      throw new Error('Unsupported formula');
    }
    const buffer = element('span');
    window.katex.render(expression, buffer, {
      output: 'mathml', displayMode: display, trust: false, strict: 'error', throwOnError: true, maxExpand: 200, maxSize: 8,
    });
    const math = buffer.querySelector('math');
    if (math?.namespaceURI !== mathNamespace) throw new Error('Missing MathML');
    math.querySelector('annotation')?.remove();
    const size = math.getElementsByTagName('*').length;
    if (size > 2000 || (budget.nodes -= size) < 0) throw new Error('Formula too large');
    return math;
  }

  const richFields = new WeakSet();
  function renderContent(target, plain, rich, budget = pageBudget) {
    let nodes = 0, length = 0, formulas = 0;
    let failedTex = false;
    function append(parent, children, inMath = false, depth = 0) {
      if (!Array.isArray(children) || depth > 32) throw new Error('Invalid content');
      for (const child of children) {
        if (++nodes > 2000 || --budget.nodes < 0) throw new Error('Too many nodes');
        if (typeof child === 'string') {
          if ((length += child.length) > 64_000) throw new Error('Text too long');
          parent.append(child);
          continue;
        }
        const { tag } = child;
        if (!inMath && tag === 'image' && Number.isInteger(child.index) && child.index >= 0 && child.index < 64) {
          const slot = element('span', null, `[题图 ${child.index + 1}]`);
          slot.dataset.imageIndex = child.index;
          parent.append(slot);
          continue;
        }
        if (!inMath && (tag === 'math' || tag === 'tex')) {
          const display = child.display === true;
          const wrapper = element('span', display ? 'formula formula-block' : 'formula');
          if (tag === 'tex') {
            if (++formulas > 32) throw new Error('Too many formulas');
            try { wrapper.append(renderTex(child.text, display, budget)); }
            catch (error) {
              // Keep adjacent image positions if a single formula cannot be typeset.
              if (typeof child.text !== 'string' || child.text.length > 2048) throw error;
              failedTex = true;
              parent.append(child.text);
              continue;
            }
          } else {
            const math = document.createElementNS(mathNamespace, 'math');
            if (display) math.setAttribute('display', 'block');
            append(math, child.children, true, depth + 1);
            wrapper.append(math);
          }
          parent.append(wrapper);
          continue;
        }
        if (!(inMath ? mathTags : htmlTags).has(tag)) throw new Error('Unsupported element');
        const node = inMath ? document.createElementNS(mathNamespace, tag) : element(tag);
        if (tag === 'td' || tag === 'th') {
          for (const key of ['rowSpan', 'colSpan']) {
            const value = child[key];
            if (Number.isInteger(value) && value >= (key === 'rowSpan' ? 0 : 1) && value <= 64) node[key] = value;
          }
        }
        append(node, child.children, inMath, depth + 1);
        if (tag === 'table') {
          const scroll = element('span', 'table-scroll');
          scroll.append(node);
          parent.append(scroll);
        } else parent.append(node);
      }
    }
    if (Array.isArray(rich) && rich.length && budget.nodes > 0) {
      try {
        const fragment = document.createDocumentFragment();
        append(fragment, rich);
        if (failedTex && !fragment.querySelector('[data-image-index]')) throw new Error('Unsupported formula');
        target.replaceChildren(fragment);
        richFields.add(target);
        return target;
      } catch { /* Use the complete text if the field is malformed or cannot be typeset. */ }
    }
    richFields.delete(target);
    target.textContent = plain ?? '';
    return target;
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
    const disabled = state.busy || confirmation !== null || hiddenStudy !== null;
    byId('controls').disabled = disabled;
    byId('controls').setAttribute('aria-busy', String(state.busy));
    byId('account-settings').disabled = disabled || hasSidebarConflict(state.attempt);
  }

  function workerError(message, code) {
    return Object.assign(new Error(message), { code });
  }

  let bridgeQueue = Promise.resolve();
  let bridgeStarts = Promise.resolve();
  let lastBridgeStart = 0;
  let discussionReads = 0;
  let discussionRequest = 0;

  function expandRichPool(reply) {
    if (!Array.isArray(reply?.richPool)) return;
    const data = reply.ok ? reply.data : reply.draft;
    function expand(holder, key) {
      const index = holder[key];
      if (Number.isInteger(index) && index >= 0) holder[key] = reply.richPool[index];
    }
    for (const { rich } of data?.questions ?? []) {
      if (rich) for (const field of Object.keys(rich)) expand(rich, field);
    }
    for (const material of data?.materials ?? []) expand(material, 'rich');
  }

  // Share the host rate limit, but do not put discussion or inline image waits ahead
  // of draft saves or navigation. Main operations still run in sequence.
  async function startCall(method, args, current) {
    bridgeStarts = bridgeStarts.then(async () => {
      if (current && !current()) return;
      const delay = 125 - (Date.now() - lastBridgeStart);
      if (delay > 0) await new Promise((resolve) => window.setTimeout(resolve, delay));
      lastBridgeStart = Date.now();
    });
    await bridgeStarts;
    if (current && !current()) return null;
    return window.enso.call(method, args);
  }

  async function call(method, args = {}, current) {
    // Bind before queueing so a delayed request cannot inherit a new login.
    const sessionId = state.sessionId;
    if (method === 'status') args = { bindSession: true };
    else if (sessionId !== undefined) args = { ...args, sessionId };
    const independent = method === 'discussion' || (method === 'image' && current);
    const request = independent ? startCall(method, args, current) : bridgeQueue.then(() => startCall(method, args));
    if (!independent) bridgeQueue = request.then(() => {}, () => {});
    let result;
    try {
      result = await request;
    } catch (error) {
      if (error?.message === '调用过于频繁') throw workerError('侧栏请求过于频繁，请稍候重试。', 'BRIDGE_RATE_LIMIT');
      if (['saveAccount', 'unlockAccount', 'clearAccount'].includes(method)) {
        throw workerError('登录变更未能确认，请重新检查登录。', 'ACCOUNT_CHANGED');
      }
      throw workerError('插件进程未能返回结果，请重试。', 'BRIDGE_ERROR');
    }
    if (sessionId !== state.sessionId) throw workerError('登录已变化。', 'ACCOUNT_CHANGED');
    if (result?.code === 'ACCOUNT_CHANGED' && (independent || method === 'saveDraft' || method === 'mediaChunk')) {
      // Background requests can fail outside run(), while the previous paper is still on screen.
      resetAccountData();
      state.configured = false;
      state.loginPhase = 'unverified';
      setView('account');
      text('error', result.message);
      render();
    }
    if (method === 'image' && current && !current()) return null;
    // Media descriptors also use `transfer`, with a string token and a separate byte protocol.
    if (result?.ok && result.data?.transfer?.id && !args.transferId) return readTransfer(result.data.transfer, args);
    return unpackReply(result, args);
  }

  function unpackReply(result, args) {
    expandRichPool(result);
    if (result?.ok === true) return result.data;
    if (result?.code === 'ATTEMPT_GONE' && state.savedDraft?.id === args.attemptId) setSavedDraft(null);
    throw Object.assign(workerError(result?.message || '粉笔操作未完成，请重试。', result?.code), {
      questionIndex: result?.questionIndex, diagnostic: result?.diagnostic, attemptState: result?.attemptState, draft: result?.draft,
    });
  }

  async function readTransfer(transfer, args) {
    const { id: transferId, parts, commit } = transfer;
    let result;
    try {
      if (!transferId || !Number.isInteger(parts) || parts < 1 || parts > 2048) throw new Error();
      const chunks = [];
      for (let part = 0; part < parts; part++) {
        const chunk = await call('analysis', { transferId, part });
        if (typeof chunk !== 'string') throw new Error();
        chunks.push(chunk);
      }
      result = JSON.parse(chunks.join(''));
      const page = result.ok ? result.data : result.draft;
      if (!Array.isArray(page?.questions) || (args.attemptId && page.id !== args.attemptId) ||
          (commit && (!result.ok || typeof page.total !== 'number'))) throw new Error();
    } catch (error) {
      if (authErrors.has(error.code) || error.code === 'TRANSFER_GONE') throw error;
      throw Object.assign(workerError('卷面读取中断，请重试读取。无需重新交卷。', 'TRANSFER_PENDING'), { transfer });
    }
    const data = unpackReply(result, args);
    if (commit) {
      // Only acknowledge a complete report. An ambiguous acknowledgement must not hide the report.
      try { Object.assign(data, await call('analysis', { transferId, commit: true })); }
      catch (error) {
        if (authErrors.has(error.code)) throw error;
        data.pendingCommit = transferId;
      }
    }
    return data;
  }

  function applyStatus(data, setPreference = false) {
    if (state.sessionId && state.sessionId !== data.sessionId) resetAccountData();
    state.sessionId = data.sessionId;
    state.configured = data.configured;
    state.loginPhase = data.phase;
    state.persistence = data.persistence;
    if (setPreference) rememberLogin.checked = (data.remembered || data.persistence?.preferred === 'windows') &&
      !data.persistence?.locked && !data.persistence?.damaged;
  }

  function setSavedDraft(summary) {
    state.savedDraft = summary;
    if (summary && state.browse) {
      // A single-question sheet uses its only catalog row as the resume action.
      const sheets = state.kind === 'practice' && state.browse.labelId !== undefined;
      state.browse.items = sheets
        ? state.browse.items.map((item) => item.startMode === 'resume' ? { ...item, blockedResume: true } : item)
        : state.browse.items.filter(({ startMode }) => startMode !== 'resume');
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

  function draftRef(draft) {
    return { attemptId: draft.data.id, revision: draft.data.revision };
  }

  function hasSidebarConflict(draft) {
    return draft && [...draft.conflicts.values()].some((entry) => entry.sidebar);
  }

  // The worker owns the latest saved answers. Overlay only edits made since this
  // sidebar's last acknowledgement, keeping disputed values out of automatic saves.
  function mergeSidebarDraft(previous, data) {
    if (previous.data.id !== data.id || data.state !== 'draft' || data.questions.length !== previous.answers.length ||
        data.questions.some((item, index) => item.id !== previous.data.questions[index].id)) return showDraft(data);
    const view = state.view;
    const practice = snapshotPractice(previous);
    dirtyDraft = clockDraft = null;
    showDraft(data);
    const next = state.attempt;
    next.index = previous.index;
    next.practice.layout = practice.layout;
    next.practice.paused = practice.paused;
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    let firstConflict;
    next.answers.forEach((remote, index) => {
      const pending = previous.conflicts.get(index);
      const local = pending?.sidebar ? pending.local : previous.answers[index];
      const base = previous.confirmed[index];
      if (same(local, remote) || (!pending?.sidebar && !previous.edited.has(index))) return;
      if (pending?.sidebar || !same(remote, base) || next.conflicts.has(index)) {
        firstConflict ??= index;
        next.conflicts.set(index, { index, local, remote, sidebar: true, upstream: next.conflicts.get(index) });
      } else {
        next.answers[index] = local;
        next.edited.add(index);
        dirtyDraft = next;
      }
    });
    if (firstConflict !== undefined) next.index = firstConflict;
    else if (view !== 'attempt') setView(view);
  }

  async function saveSnapshot(draft, args) {
    draft.unconfirmedSave = args;
    try {
      const saved = await call('saveDraft', args);
      if (saved?.revision !== undefined) draft.data.revision = saved.revision;
      draft.confirmed = args.answers;
      // A later edit may restore the original value while this save is in flight.
      // Clear only edits whose current answer was actually acknowledged.
      for (const index of draft.edited) {
        if (draft.answers[index] === args.answers[index]) draft.edited.delete(index);
      }
      draft.unconfirmedSave = null;
    } catch (error) {
      if (error.code !== 'BRIDGE_ERROR') draft.unconfirmedSave = null;
      throw error;
    }
  }

  function flushDraft() {
    if (!draftFlush && dirtyDraft) {
      draftFlush = (async () => {
        while (dirtyDraft) {
          const draft = dirtyDraft;
          dirtyDraft = null;
          try {
            const leaving = state.view !== 'attempt' || Boolean(hiddenStudy) || document.hidden || draft.leaving;
            draft.leaving = false;
            // Recover the revision of a lost acknowledgement before sending any subsequent edits.
            if (draft.unconfirmedSave) await saveSnapshot(draft, draft.unconfirmedSave);
            await saveSnapshot(draft, { ...draftRef(draft), answers: [...draft.answers], index: draft.index,
              practice: snapshotPractice(draft), ...(leaving && { leaving: true }) });
          } catch (error) {
            if (authErrors.has(error.code)) throw error;
            if (error.code === 'ATTEMPT_GONE') {
              if (!state.busy) render();
              throw error;
            } else if (state.attempt === draft) {
              if (['DRAFT_CONFLICT', 'DRAFT_UPDATED', 'TRANSFER_PENDING', 'TRANSFER_GONE'].includes(error.code)) {
                if (confirmation) closeConfirmation(false);
                if (error.draft?.id === draft.data.id) {
                  mergeSidebarDraft(draft, error.draft);
                  error.merged = true;
                } else {
                  dirtyDraft = clockDraft = null;
                  draft.recoverEdits = true;
                  updateAnalysisState(draft, error);
                }
                if (!state.busy) render();
                if (dirtyDraft && !state.busy) continue;
              } else dirtyDraft = draft;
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
    const elapsedMs = elapsed(draft);
    const perQuestionMs = [...draft.practice.perQuestionMs];
    if (draft === clockDraft) perQuestionMs[draft.index] += elapsedMs - draft.practice.elapsedMs;
    return { ...draft.practice, elapsedMs, perQuestionMs, excluded: draft.practice.excluded.map((items) => [...items]) };
  }

  function stopClock() {
    if (!clockDraft) return;
    const { elapsedMs, perQuestionMs } = snapshotPractice(clockDraft);
    clockDraft.practice.elapsedMs = elapsedMs;
    clockDraft.practice.perQuestionMs = perQuestionMs;
    dirtyDraft = clockDraft;
    clockDraft = null;
  }

  function syncClock() {
    const draft = state.attempt;
    const active = state.view === 'attempt' && draft?.data.questions.length && !draft.analysisState &&
      !draft.practice.paused && panelVisible && !document.hidden && !hiddenStudy && !confirmation && !state.busy ? draft : null;
    if (clockDraft === active) return;
    stopClock();
    if (active) {
      clockDraft = active;
      clockStarted = performance.now();
    }
  }

  function setQuestionIndex(activity, index) {
    if (index === activity.index) return;
    // Close this question's time interval before moving the cursor, including in full-page mode.
    if (clockDraft === activity) stopClock();
    activity.index = index;
    syncClock();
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

  function pageScroll() {
    return document.scrollingElement ?? document.documentElement;
  }

  async function run(message, operation, flush = true, returnTo) {
    if (state.busy) return;
    state.busy = true;
    syncClock();
    text('status', message);
    text('error', '');
    text('submit-error', '');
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
        if (!data || (data.configured && error.code === 'ACCOUNT_CHANGED')) {
          state.configured = false;
          state.loginPhase = 'unverified';
        }
        setView('account');
      } else {
        if (!error.merged && error.draft && error.draft.id === state.attempt?.data.id && ['DRAFT_CONFLICT', 'DRAFT_UPDATED'].includes(error.code)) {
          if (state.attempt.recoverEdits || hasSidebarConflict(state.attempt)) mergeSidebarDraft(state.attempt, error.draft);
          else showDraft(error.draft);
        }
        if (returnTo !== undefined && state.view === 'attempt') {
          text('submit-error', error.message);
          focusId = null;
        } else focusId = 'error';
      }
      text('error', error.message);
      showDiagnostic(error.diagnostic);
    } finally {
      state.busy = false;
      text('status', '');
      render();
      if (returnTo !== undefined && state.view === 'attempt') {
        const retry = state.attempt.analysisState ? 'retry-analysis' : 'submit-attempt';
        byId(retry).focus({ preventScroll: true });
        pageScroll().scrollTop = returnTo;
      }
    }
  }

  function render() {
    imageObserver?.disconnect();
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
    if (focusId && !hiddenStudy) {
      if (focusId === 'study-title' && state.view === 'report') {
        byId(focusId).focus({ preventScroll: true });
        pageScroll().scrollTop = 0;
      } else byId(focusId)?.focus();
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
    if (confirmation) closeConfirmation(false);
    if (hiddenStudy) toggleStudyVisibility();
    closeMedia();
    if (byId('drawing-board').open) byId('drawing-board').close();
    clearBoard();
    state.returnView = 'browse';
    resetList();
    cookieInput.value = newPassphrase.value = unlockPassphrase.value = '';
    byId('resume-report').hidden = true;
    byId('saved-attempts').hidden = true;
    for (const id of ['saved-attempts', 'practice-shortcuts', 'entries', 'question-map', 'question-list', 'tree-path',
      'subject', 'paper-label', 'exam-levels', 'target-subject', 'discovery-subjects']) byId(id).replaceChildren();
    renderReportDetails(null);
    closeImage();
    for (const id of ['study-title', 'attempt-scope', 'exercise-count', 'study-progress', 'report-warning', 'study-timer',
      'submit-error', 'media-title', 'media-status', 'target-summary', 'subject-region', 'confirm-description']) text(id, '');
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

  function pickerSelection(levels, leaf, previous = '') {
    const courses = leaf?.courses ?? [];
    const subject = previous ? courses.find(({ id }) => id === previous)?.id ?? ''
      : courses.length === 1 ? courses[0].id : '';
    return { levels, leaf, subject };
  }

  async function readTargetPicker(previous) {
    // Reloading the root invalidates the old node IDs until their path is checked again.
    if (previous) previous.refreshFailed = true;
    let { options } = await call('examRoots');
    const levels = [];
    let leaf = null;
    do {
      const id = previous?.levels[levels.length]?.id;
      const found = id && options.some((item) => item.id === id);
      levels.push({ options, id: found ? id : '' });
      if (!found) break;
      ({ options, leaf } = await call('examNode', { id }));
    } while (options.length);
    state.picker = pickerSelection(levels, leaf, leaf?.id === previous?.leaf?.id ? previous?.subject : '');
  }

  function openTargetPicker() {
    return run('正在读取粉笔考试目录…', async () => {
      await readTargetPicker();
      focusId = 'exam-level-0';
    });
  }

  function chooseExamNode(depth, id) {
    const previous = state.picker.levels.slice(0, depth + 1);
    return run('正在读取下一级考试目录…', async () => {
      const { options, leaf } = id ? await call('examNode', { id }) : { options: [], leaf: null };
      previous[depth] = { ...previous[depth], id };
      if (options.length) previous.push({ options, id: '' });
      state.picker = pickerSelection(previous, leaf);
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
    const levels = byId('exam-levels');
    if (!picker) {
      levels.replaceChildren();
      byId('target-subject').replaceChildren();
      text('target-picker-status', '');
      return;
    }
    levels.replaceChildren(...picker.levels.map(({ options, id }, depth) => {
      const label = element('label', 'stack', depth === 0 ? '考试类型' : depth === 1 ? '报考方向／地区' : '下一级报考方向／地区');
      const select = element('select');
      select.id = 'exam-level-' + depth;
      select.disabled = Boolean(picker.refreshFailed);
      select.addEventListener('change', () => chooseExamNode(depth, select.value));
      label.append(select);
      return label;
    }));
    picker.levels.forEach(({ options, id }, depth) => fillSelect('exam-level-' + depth,
      [['', '请选择'], ...options.map(({ id, title }) => [id, title])], id));
    const courses = picker.leaf?.courses ?? [];
    byId('target-subject-field').hidden = !courses.length;
    fillSelect('target-subject', [['', '请选择'], ...courses.map(({ id, title }) => [id, title])], picker.subject);
    byId('target-subject').disabled = Boolean(picker.refreshFailed);
    byId('apply-target').disabled = !picker.subject || Boolean(picker.refreshFailed);
    const last = picker.levels.at(-1);
    let message = '';
    if (picker.refreshFailed) message = '考试目录更新失败，请刷新重试。';
    else if (!last.options.length) message = '当前没有粉笔可选的考试。';
    else if (picker.leaf && !courses.length) message = picker.leaf.catalogued ? '这项考试暂无插件支持的科目。'
      : '尚未取得这项考试的科目。目录缺少科目时，只能从账号当前或已添加的同一考试补齐。请在粉笔官网添加或切换后刷新。';
    text('target-picker-status', message);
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
    return run('正在刷新题目列表…', async () => loadAccount(await call('checkAccount')));
  }

  function leaveAccount() {
    cookieInput.value = '';
    setView(state.returnView);
  }

  async function resumeCachedView(view) {
    if (state.busy) return;
    const hidden = hiddenStudy;
    let verified = false;
    if (hidden) text('show-study', '正在核对登录…');
    await run('正在核对登录…', async () => {
      const data = await call('status');
      if (!data.configured || data.sessionId !== state.sessionId) {
        throw workerError('登录已变化，请重新检查账号后再继续。', 'ACCOUNT_CHANGED');
      }
      cookieInput.value = '';
      setView(view);
      if (view === 'browse' && !state.browse) await loadAccount(await call('checkAccount'));
      verified = true;
    });
    if (hidden) {
      text('show-study', !hiddenStudy || verified ? '显示内容' : '核对未完成，重试显示');
      if (verified && hidden === hiddenStudy) toggleStudyVisibility();
    }
  }

  async function loadAccount(data) {
    applyStatus(data);
    if (!data.configured) return;
    await readDrafts();
    applySubjects(await call('subjects', { diagnostics: true }));
    if (state.picker) await readTargetPicker(state.picker);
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
      if (!state.configured) applyStatus(await call('status'), true);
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
    return reviewing() || ['gwyms', 'sydwms'].includes(state.subject?.id);
  }

  function reviewing() {
    return state.kind === 'mistakes' || state.kind === 'favorites';
  }

  function reviewPages(item) {
    return Number.isInteger(item.count) ? Math.min(MAX_PAGE, Math.ceil(item.count / REVIEW_SIZE)) : MAX_PAGE;
  }

  function renderQuestionPage(items, folder) {
    byId('question-page-field').hidden = !numberedQuestions();
    const review = reviewing();
    const entries = review ? items.filter((item) => !item.children?.length) : [];
    if (review && folder?.count > 0) entries.push(folder);
    const limit = entries.length ? Math.max(1, ...entries.map(reviewPages)) : MAX_PAGE;
    pageInput.max = String(limit);
    if (pageInput.valueAsNumber > limit) pageInput.value = String(limit);
    text('question-page-label', review ? `重练页码（每页 ${REVIEW_SIZE} 题）` : '题序');
    const notice = review && state.browse?.reviewChanged;
    byId('review-page-help').hidden = !notice;
    text('review-page-help', notice ? '目录已更新，后面的题可能前移。请从第 1 页重新核对，避免漏题。' : '');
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
      const { id, title, count, examLabel, state: phase, answered } = state.savedDraft;
      const label = phase === 'uncertain' ? '核对交卷状态' : phase === 'submitted' ? '已交卷，待解析' : '继续作答';
      const progress = ['uncertain', 'submitted'].includes(phase) && Number.isInteger(answered)
        ? `已答 ${answered}/${count} 题` : `${count} 题`;
      drafts.append(button([label, title, progress, examLabel].filter(Boolean).join(' · '), () => {
        run('正在读取原卷…', async () => showDraft(await call('openDraft', { attemptId: id })));
      }));
    }
    byId('resume-report').hidden = state.report === null;

    const folder = state.path.at(-1);
    const items = folder?.children ?? state.browse?.items ?? [];
    renderQuestionPage(items, folder);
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
    if (item.blockedResume) {
      const row = element('li', 'stack unavailable-sheet');
      const reason = item.startMode === 'sheet' ? '粉笔未提供续卷标识。' : '本机只在首次建立草稿时导入原卷。';
      const action = state.savedDraft ? '如有对应草稿，请从上方打开，或在粉笔官网核对。' : '请在粉笔官网核对原卷。';
      row.append(element('span', null, item.title), element('span', 'muted', reason + action));
      return row;
    }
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
      control.append(element('span', 'entry-meta', state.kind === 'history' ? '继续作答 · ' + count : count));
    } else if (Number.isInteger(item.count)) {
      const count = Number.isInteger(item.answered) ? `已答 ${item.answered}/${item.count}` : `${item.count} 题`;
      const pages = reviewing() && item.count > 0 ? ` · ${reviewPages(item)} 页` : '';
      control.append(element('span', 'entry-meta', count + pages));
      if (reviewing() && !folder && item.count === 0) control.disabled = true;
    }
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
    if (reviewing() && pageInput.valueAsNumber > reviewPages(item)) {
      text('error', `该分类目前只有 ${reviewPages(item)} 页。请修改重练页码。`);
      pageInput.focus();
      return;
    }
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
    const { id, title, count, examLabel, questions, state: phase, answered } = data;
    setSavedDraft({ id, title, count: count ?? questions.length, examLabel, state: phase, answered });
    const practice = data.practice ?? { layout: 'single', elapsedMs: 0, paused: false,
      excluded: questions.map(() => []) };
    practice.perQuestionMs ??= questions.map(() => 0);
    const conflicts = new Map((data.conflicts ?? []).map((item) => [item.index, item]));
    const answers = questions.map(({ selected }) => selected ?? null);
    state.attempt = {
      data, index: data.conflicts?.[0]?.index ?? data.cursor ?? 0, answers, confirmed: [...answers], edited: new Set(), practice, conflicts,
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

  function markQuestion(control, index, answer, isCorrect) {
    const answered = isAnswered(answer);
    control.classList.toggle('answered', answered);
    const graded = typeof isCorrect === 'boolean';
    if (graded) control.classList.add(isCorrect ? 'correct' : 'incorrect');
    const label = graded ? isCorrect ? '正确' : '错误' : answered ? '已作答' : '未作答';
    control.setAttribute('aria-label', `第 ${index + 1} 题，${label}`);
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

  function renderOfficialReport(data) {
    const stats = byId('official-stats');
    stats.replaceChildren();
    const official = !data?.preview && !data?.review && data?.details?.official;
    if (official) {
      const { score, scoreCapped, fullScore, beatRate, rank, total, awardRank } = official;
      if (Number.isFinite(score) && score >= 0) {
        const scale = Number.isFinite(fullScore) && fullScore > 0 ? ` / ${fullScore}` : '';
        addStat(stats, '得分', `${score}${scoreCapped === true ? '+' : ''}${scale}`);
      }
      if (Number.isFinite(beatRate) && beatRate >= 0 && beatRate <= 100) addStat(stats, '已击败考生', `${beatRate}%`);
      if (Number.isSafeInteger(rank) && rank > 0 && (total == null || (Number.isSafeInteger(total) && total >= rank))) {
        addStat(stats, '同职位模考排名', `第 ${rank} 名` + (total == null ? '' : ` / ${total} 人`));
      }
      if (Number.isSafeInteger(awardRank) && awardRank > 0) addStat(stats, '奖学金赛排名', `第 ${awardRank} 名`);
    }
    byId('official-report').hidden = !stats.childElementCount;
  }

  function renderReportDetails(data) {
    renderOfficialReport(data);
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
    materials.replaceChildren(...(data?.materials ?? []).map(({ text, images, rich }, index) => {
      const details = disclosure(`材料 ${index + 1}`);
      renderMaterial(details, details.lastElementChild, text, rich, images, { attemptId: data.id, materialIndex: index });
      return details;
    }));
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
      if (state.configured && interview.noteContent?.length) {
        const body = block.lastElementChild;
        body.replaceChildren();
        interview.notes.forEach((note, noteIndex) => {
          const content = interview.noteContent[noteIndex];
          const text = renderContent(element('div', 'note-text'), note, content?.rich);
          placeImages(text, block, content?.images ?? [], 'note', { attemptId: data.id, noteIndex });
          body.append(text);
        });
        block.addEventListener('toggle', () => { if (block.open) loadInlineImages(); });
      }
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

  function disclosure(title, body, rich) {
    const details = element('details', 'disclosure');
    details.append(element('summary', null, title), renderContent(element('div', 'plain-text'), body, rich));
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
    } else if (activity.analysisState && !activity.answers.length) {
      const { count, answered } = activity.data;
      text('study-progress', Number.isInteger(answered) ? `已答 ${answered}/${count} 题` : `原卷 ${count} 题`);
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
    setQuestionIndex(activity, index);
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
    byId('submit-attempt').disabled = Boolean(draft.conflicts.size || draft.submitBlocked || sameRejectedAnswer);
  }

  function updateQuestionPosition(activity) {
    const { data, index } = activity;
    byId('question-prev').disabled = index <= 0;
    byId('question-next').disabled = index >= data.questions.length - 1;
    text('question-number', data.questions.length ? `${index + 1} / ${data.questions.length}` : '');
    const map = byId('question-map');
    map.querySelector('[aria-current]')?.removeAttribute('aria-current');
    map.children[index]?.setAttribute('aria-current', 'step');
    paintFavorite(byId('favorite-question'), layoutOf(activity) === 'single' ? data.questions[index] : null, index);
  }

  function paintFavorite(favorite, question, index) {
    favorite.hidden = !state.configured || typeof question?.favorite !== 'boolean';
    favorite.setAttribute('aria-pressed', String(question?.favorite === true));
    favorite.textContent = question?.favorite ? '已收藏' : '收藏';
    favorite.setAttribute('aria-label', `第 ${index + 1} 题，${question?.favorite ? '取消收藏' : '收藏'}`);
  }

  function renderStudy() {
    pageBudget = newBudget();
    const report = state.view === 'report';
    const activity = currentActivity();
    const { data, index } = activity;
    const hasQuestions = data.questions.length > 0;
    const locked = !report && activity.analysisState !== null;
    const sidebarConflict = !report && hasSidebarConflict(activity);
    const layout = layoutOf(activity);
    byId('back-to-list').hidden = !state.configured;
    byId('back-to-list').disabled = sidebarConflict;
    text('study-title', data.title);
    text('attempt-scope', data.examLabel);
    byId('attempt-scope').hidden = !data.examLabel;
    text('exercise-count', data.countNotice);
    byId('exercise-count').hidden = !data.countNotice;
    renderProgress(activity, report);
    renderReportDetails(report ? data : null);
    const warning = report ? data.warning : locked
      ? (activity.transfer ? '卷面读取中断。重试读取不会重复交卷。'
        : activity.analysisState === 'pending' ? '已交卷，解析暂时不可用。可稍后重试读取。' : '交卷状态待确认。核对时不会重复提交。')
      : sidebarConflict ? '本栏和另一栏对同一题的作答不同。请先逐题选择要保留的答案。'
      : activity.conflicts.size ? `有 ${activity.conflicts.size} 道题在本机和粉笔的作答不同。逐题选择后再确认交卷。`
      : activity.submitBlocked ? '粉笔拒绝了此次交卷。作答保留，可返回列表。'
      : activity.rejected ? '修改被拒绝题目的作答后，可重新确认交卷。'
      : activity.savePending ? '再次确认时会从未确认的答案继续。' : '';
    const notice = [warning, !report && data.activityWarning, report && data.pendingCommit &&
      (data.review ? '归档和错题移出结果尚未确认。' : '解析已读取，归档结果尚未确认。')].filter(Boolean).join(' ');
    byId('report-warning').hidden = !notice;
    text('report-warning', notice);
    if (report && data.pendingCommit) {
      byId('report-warning').append(button('重新确认归档', () => run('正在确认归档…', async () => {
        Object.assign(data, await call('analysis', { transferId: data.pendingCommit, commit: true }));
        delete data.pendingCommit;
        updateReportStatus(data);
      }), 'quiet'));
    }
    if (!report && activity.conflicts.size) {
      const first = [...activity.conflicts.values()].find((item) => item.sidebar)?.index ?? activity.conflicts.keys().next().value;
      byId('report-warning').append(button(`查看第 ${first + 1} 题`, () => selectQuestion(first), 'quiet'));
    }
    byId('study-empty').hidden = hasQuestions || locked;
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
    text('retry-analysis', activity.transfer ? '重试读取卷面' : activity.analysisState === 'unknown' ? '核对交卷状态' : '重试读取解析');

    byId('question-map').replaceChildren(...data.questions.map((item, position) => {
      const control = button(String(position + 1), () => selectQuestion(position));
      markQuestion(control, position, report ? item.chosen : activity.answers[position], report ? item.isCorrect : null);
      return control;
    }));
    updateQuestionPosition(activity);
    const list = byId('question-list');
    list.dataset.layout = layout;
    if (!report) activity.editors = [];
    const positions = layout === 'all' ? data.questions.map((_, position) => position) : hasQuestions ? [index] : [];
    const content = document.createDocumentFragment();
    for (const position of positions) content.append(renderQuestion(activity, position, report, locked, layout));
    list.replaceChildren(content);
    const fields = list.querySelectorAll('[data-image-field]');
    if (layout === 'all' && window.IntersectionObserver) {
      imageObserver = new IntersectionObserver((entries) => {
        for (const { target, isIntersecting } of entries) target.toggleAttribute('data-visible', isIntersecting);
        loadInlineImages();
      });
      for (const field of fields) imageObserver.observe(field);
    } else if (layout === 'all') {
      updateVisibleImages();
    } else {
      for (const field of fields) field.setAttribute('data-visible', '');
      loadInlineImages();
    }
  }

  function updateAnswer(index, answer, clear) {
    const draft = state.attempt;
    if (state.view !== 'attempt' || state.busy || confirmation || hiddenStudy || draft.analysisState || draft.conflicts.has(index)) return;
    setQuestionIndex(draft, index);
    draft.answers[index] = answer;
    draft.edited.add(index);
    recordDraft(draft);
    updateSubmitButton(draft);
    updateQuestionPosition(draft);
    markQuestion(byId('question-map').children[index], index, answer);
    if (clear) clear.hidden = !isAnswered(answer);
    renderProgress(draft, false);
  }

  let previewOrigin;
  function closeImage() {
    const dialog = byId('image-preview');
    if (!dialog.open) return;
    byId('image-content').removeAttribute('src');
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
    if (previewOrigin?.isConnected) previewOrigin.focus({ preventScroll: true });
    else byId('study-title').focus();
    previewOrigin = null;
  }

  async function imageSource(args, current) {
    const data = await call('image', args, current);
    if (current && !current()) return null;
    if (!/^image\/(?:png|jpeg|gif|webp)$/.test(data?.mime) || typeof data.base64 !== 'string' ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(data.base64)) {
      throw workerError('粉笔返回的题图无法显示。', 'RESOURCE_FORMAT');
    }
    return `data:${data.mime};base64,${data.base64}`;
  }

  function previewImage(src, alt, origin) {
    previewOrigin = origin;
    const dialog = byId('image-preview');
    const image = byId('image-content');
    image.alt = alt || '题图';
    image.src = src;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    byId('image-close').focus();
  }

  // Without IntersectionObserver, check the viewport on scroll and on initial render.
  let imageObserver;
  function updateVisibleImages() {
    for (const field of document.querySelectorAll('#question-list[data-layout="all"] [data-image-field]')) {
      const { top, bottom, height } = field.getBoundingClientRect();
      const visible = height ? bottom > 0 && top < window.innerHeight
        : Number(field.closest('.study-question')?.dataset.position) === currentActivity()?.index;
      field.toggleAttribute('data-visible', visible);
    }
    loadInlineImages();
  }
  if (!window.IntersectionObserver) document.addEventListener('scroll', updateVisibleImages, true);

  // Only visible fields and expanded disclosures are queued, even when rendering a whole paper.
  const imageLoaders = new WeakMap();
  let readingImages = 0;
  function loadInlineImages() {
    if (readingImages >= 3 || !state.configured || state.busy || hiddenStudy || document.hidden || byId('study-panel').hidden) return;
    for (const control of document.querySelectorAll('#study-panel :is(details[open], [data-visible], .discussion:not([hidden])) .inline-image[data-pending]')) {
      if (readingImages >= 3) break;
      if (control.closest('[hidden]')) continue;
      delete control.dataset.pending;
      readingImages++;
      imageLoaders.get(control)().finally(() => {
        readingImages--;
        loadInlineImages();
      });
    }
  }

  function inlineImage(container, scope, ref, index) {
    const name = ref.alt || `题图 ${index + 1}`;
    const control = button('', () => {
      const image = control.querySelector('img');
      if (image) previewImage(image.src, image.alt, control);
      else { queue(); loadInlineImages(); }
    }, 'inline-image');
    function queue() {
      control.textContent = `[题图 ${index + 1}]`;
      control.disabled = true;
      control.dataset.pending = '';
      control.setAttribute('aria-label', `正在读取${name}`);
    }
    function retry() {
      control.textContent = `重试题图 ${index + 1}`;
      control.disabled = false;
      control.setAttribute('aria-label', `重试读取${name}`);
    }
    const current = () => control.isConnected && (container.open || container.hasAttribute('data-visible') || scope.discussionImage) &&
      !container.closest('[hidden]') && !document.hidden && state.configured && currentActivity()?.data.id === scope.attemptId;
    imageLoaders.set(control, async () => {
      try {
        const src = await imageSource({ ...scope, imageId: ref.id }, current);
        if (!src || !current()) return queue();
        const image = element('img');
        image.alt = name;
        image.onload = () => sizeFigure(image, ref);
        image.onerror = retry;
        control.setAttribute('aria-label', `查看${name}`);
        control.replaceChildren(image);
        control.disabled = false;
        image.src = src;
      } catch { if (current()) retry(); else queue(); }
    });
    queue();
    return control;
  }

  function sizeFigure(image, ref) {
    const control = image.parentElement;
    if (!control || !image.naturalWidth || !image.naturalHeight) return;
    const ratio = image.naturalWidth / image.naturalHeight;
    // Use the supplied dimensions as bounds, keeping the bitmap's original proportions.
    const width = Math.min(ref.width || Infinity, ref.height ? ref.height * ratio : Infinity, image.naturalWidth);
    const height = width / ratio;
    const position = control.closest('.image-group') ?? control;
    const before = position.previousSibling?.textContent?.trimEnd() ?? '';
    // Backing pixels alone do not distinguish a high-DPI percentage from a chart.
    const percent = /\d[.\d]*\s*[%％‰]/.test(ref.alt ?? '');
    const numeric = /(?:增长|增幅|涨幅|下降|提高|减少|达到|超过|同比|占比|比重|为|约|占|在|和)$/.test(before);
    const chart = /图表|示意|折线|散点|柱状|饼图/.test(ref.alt ?? '') || /图(?:表|形)?(?:为|是|如下)?$/.test(before);
    const unmarked = !ref.width && !ref.height;
    const highDpi = !chart && ratio >= 1.7 && ratio <= 6 && (
      (unmarked && width <= 192 && height <= 72) ||
      (numeric && width <= 384 && height <= 160 && (unmarked || height <= 72)) ||
      (percent && width <= 512 && height <= 180)
    );
    if (highDpi || (width <= 192 && height <= 24)) {
      image.classList.add('inline-figure');
      image.style.width = `${ratio * 1.2}em`;
      return;
    }
    if (width < image.naturalWidth) control.style.setProperty('--figure-width', `${width}px`);
    if (width > 160 || height > 72 || (height > 40 && control.closest('.long-illustrated-text'))) {
      control.classList.add('standalone-figure');
    }
  }

  // Keep each figure in a sequence with its separator and any blank to be filled in.
  function groupFigureSequence(body) {
    const images = [...body.children];
    if (images.length < 2 || !images.every((image) => image.matches('.inline-image'))) return false;
    body.normalize();
    if (images[0].previousSibling?.textContent.trim()) return false;
    for (const [index, image] of images.entries()) {
      const separator = image.nextSibling?.textContent.trim() ?? '';
      const pattern = index === images.length - 1 ? /^[。.？?]?$/ : /^[，,、]\s*(?:[（(]\s*[）)]\s*[，,、])?$/;
      if (!pattern.test(separator)) return false;
    }
    body.classList.add('figure-sequence');
    for (const image of images) {
      const item = element('span', 'sequence-item');
      const separator = image.nextSibling;
      image.before(item);
      item.append(image);
      if (separator) item.append(separator);
    }
    return true;
  }

  function groupAdjacentImages(body) {
    for (const first of body.querySelectorAll('.inline-image')) {
      if (first.closest('.image-group')) continue;
      const group = element('span', 'image-group');
      let next = first.nextSibling;
      while (next) {
        if (next.nodeType === Node.TEXT_NODE && !next.data.trim()) { next = next.nextSibling; continue; }
        if (!next.matches?.('.inline-image')) break;
        if (!group.parentNode) { first.before(group); group.append(first); }
        while (group.nextSibling !== next) group.nextSibling.remove();
        group.append(next);
        next = group.nextSibling;
      }
    }
  }

  function placeImages(body, container, refs, field, scope) {
    if (!refs.length) return;
    const longText = body.textContent.length > 300;
    body.classList.toggle('long-illustrated-text', longText);
    const used = new Set();
    function place(index, fallback) {
      if (!refs[index] || used.has(index)) return fallback;
      used.add(index);
      return inlineImage(container, scope, refs[index], index);
    }
    const slots = body.querySelectorAll('[data-image-index]');
    for (const slot of slots) slot.replaceWith(place(Number(slot.dataset.imageIndex), slot.textContent));
    const questionText = field !== 'discussion' && field !== 'note';
    if (questionText && !richFields.has(body)) {
      // Plain question data can lose its image nodes. Only restore a complete field-local match.
      const parts = body.textContent.split('[内嵌内容]');
      if (parts.length === refs.length + 1) {
        body.replaceChildren(parts[0]);
        refs.forEach((_, index) => body.append(place(index), parts[index + 1]));
      }
    } else if (questionText && !slots.length) {
      // Numbered markers belong only to legacy rich content. Never guess between duplicate markers.
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      const marked = [];
      const counts = new Map();
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!node.data.includes('[题图') || node.parentElement.closest('math')) continue;
        marked.push(node);
        for (const match of node.data.matchAll(/\[题图\s*(\d+)\]/g)) {
          const index = Number(match[1]) - 1;
          counts.set(index, (counts.get(index) ?? 0) + 1);
        }
      }
      let unique = 0;
      while (unique < refs.length && counts.get(unique) === 1) unique++;
      for (const node of marked) {
        const parts = node.data.split(/(\[题图\s*\d+\])/g);
        node.replaceWith(...parts.map((part, i) => {
          if (!(i % 2)) return part;
          const index = Number(part.match(/\d+/)[0]) - 1;
          return index < unique ? place(index, part) : part;
        }));
      }
    }
    // Keep unpositioned attachments with their field and use the same lazy loading and retry path.
    refs.forEach((_, index) => { if (!used.has(index)) body.append(place(index)); });
    if (used.size > 1 && !(field === 'stem' && groupFigureSequence(body))) groupAdjacentImages(body);
    if (used.size && container === body) body.dataset.imageField = field;
  }

  function renderMaterial(details, body, plain, rich, images, scope, lazy = false) {
    const refs = state.configured ? images?.filter(({ field }) => field === 'material') ?? [] : [];
    details.hidden = !plain && !rich?.length && !refs.length;
    if (details.hidden) return;
    function build() {
      renderContent(body, plain, rich, lazy ? newBudget() : pageBudget);
      placeImages(body, details, refs, 'material', scope);
    }
    if (lazy) body.textContent = plain ?? '';
    else build();
    details.addEventListener('toggle', () => {
      if (lazy) {
        if (details.open) build();
        else body.textContent = plain ?? '';
      }
      if (details.open) loadInlineImages();
    });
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
      for (const field of [node, ...node.querySelectorAll('[for], [aria-labelledby], [aria-describedby]')]) {
        for (const attr of ['for', 'aria-labelledby', 'aria-describedby']) {
          const id = field.getAttribute(attr);
          if (parts.has(id)) field.setAttribute(attr, id + suffix);
        }
      }
      const favorite = part('question-favorite');
      paintFavorite(favorite, question, index);
      favorite.addEventListener('click', () => toggleFavorite(index));
      node.addEventListener('focusin', () => {
        if (activity.index === index || state.busy || confirmation || hiddenStudy) return;
        setQuestionIndex(activity, index);
        updateQuestionPosition(activity);
        if (!report && !locked) recordDraft(activity);
      });
    }
    part('question-title').textContent = `第 ${index + 1} 题 · ${questionKinds.get(question.kind) ?? '题目'}`;
    const scope = { attemptId: activity.data.id, questionId: question.id };
    function placeFieldImages(field, body, container = body) {
      const refs = state.configured ? question.images?.filter((image) => image.field === field) ?? [] : [];
      placeImages(body, container, refs, field, scope);
    }
    const stem = renderContent(part('question-stem'), question.stem, question.rich?.stem);
    placeFieldImages('stem', stem);
    renderMaterial(part('material'), part('question-material'), question.material, question.rich?.material,
      question.images, scope, layout === 'all');
    const conflict = !report && activity.conflicts.get(index);
    if (conflict) renderConflict(part, activity, question, conflict);
    const readOnly = locked || Boolean(conflict);
    const objective = ['single', 'multiple', 'judge'].includes(question.kind) && question.options.length > 0;
    part('question-options').hidden = !objective;
    part('text-answer-field').hidden = report || Boolean(conflict) || question.kind !== 'text';
    if (!part('text-answer-field').hidden) renderTextAnswer(part, question, index, chosen, readOnly);
    part('unsupported-answer').hidden = report || question.kind !== 'unsupported';
    part('question-result').hidden = !report;
    if (objective) {
      const excluded = report ? [] : activity.practice.excluded[index];
      renderOptions(part, question, chosen, excluded, index, report, readOnly, suffix, placeFieldImages);
    }
    if (report) {
      part('chosen-answer').textContent = answerLabel(question, chosen, '未作答');
      renderContent(part('reference-answer'), answerLabel(question, question.answer, '暂无参考答案'), objective ? null : question.rich?.answer);
      part('answer-outcome').textContent = question.isCorrect === true ? '正确' : question.isCorrect === false ? '错误' : '未评分';
      if (typeof question.isCorrect === 'boolean') part('answer-outcome').className = question.isCorrect ? 'correct' : 'incorrect';
      renderContent(part('explanation'), question.explanation || (question.supplements?.length ? '' : '暂无解析。'), question.rich?.explanation);
      placeFieldImages('answer', part('reference-answer'));
      placeFieldImages('explanation', part('explanation'));
      const stats = part('question-stats');
      if (question.stats) {
        const { elapsedSeconds, correctRatio, wrong, keypoints } = question.stats;
        if (elapsedSeconds != null) addStat(stats, '粉笔用时', elapsedLabel(elapsedSeconds));
        if (question.stats.localElapsedSeconds != null) addStat(stats, '本机用时', elapsedLabel(question.stats.localElapsedSeconds));
        if (correctRatio != null) addStat(stats, '全站正确率', `${Math.round(correctRatio)}%`);
        if (wrong) {
          addStat(stats, '易错项', answerLabel(question, wrong, ''));
          stats.lastElementChild.classList.add('common-mistake');
        }
        if (keypoints?.length) addStat(stats, '考点', keypoints.join('、'));
      }
      stats.hidden = stats.children.length === 0;
      const supplements = part('question-supplements');
      for (const [position, { title, content }] of (question.supplements ?? []).entries()) {
        const field = 'supplement:' + position;
        const details = disclosure(title, content, question.rich?.[field]);
        placeFieldImages(field, details.lastElementChild, details);
        details.addEventListener('toggle', () => { if (details.open) loadInlineImages(); });
        supplements.append(details);
      }
      supplements.hidden = supplements.children.length === 0;
      if (state.configured && question.discussion) renderDiscussion(part, scope, activity);
    }
    return node;
  }

  function discussionText(item, panel, scope) {
    const row = element('div', 'discussion-item');
    const meta = element('div', 'discussion-meta');
    meta.append(element('strong', null, item.sender || '粉笔用户'));
    if (item.refer) meta.append(element('span', null, `回复 ${item.refer}`));
    if (Number.isFinite(item.createdAt)) {
      const time = new Date(item.createdAt < 1e11 ? item.createdAt * 1000 : item.createdAt);
      if (Number.isFinite(time.valueOf())) meta.append(element('span', null, time.toLocaleDateString('zh-CN')));
    }
    if (Number.isInteger(item.likes)) meta.append(element('span', 'discussion-likes', `${item.likes} 赞`));
    const body = renderContent(element('p', 'discussion-text plain-text'), item.text, item.rich, newBudget());
    row.append(meta, body);
    placeImages(body, panel, item.images ?? [], 'discussion', { ...scope, discussionImage: true });
    if (item.hasImage && !item.images?.length) row.append(element('p', 'muted', '含图片，请在粉笔查看。'));
    return row;
  }

  function renderDiscussion(part, scope, report) {
    const toggle = part('discussion-toggle');
    const panel = part('discussion');
    toggle.hidden = false;
    toggle.setAttribute('aria-controls', panel.id);
    const items = [];
    const current = () => state.view === 'report' && state.report === report && panel.isConnected;
    let loading = false;
    let loadingParent;
    let loaded = false;
    let hot = false;
    let nextScore = null;
    const failures = new Map();
    const rows = new WeakMap();

    // Keep each image and its pending read attached to the same comment through sorting and paging.
    function rowFor(item) {
      if (!rows.has(item)) rows.set(item, discussionText(item, panel, scope));
      return rows.get(item);
    }

    function action(label, name, handler) {
      const control = button(label, handler);
      control.dataset.action = name;
      control.disabled = loading;
      return control;
    }

    function status(container, parent) {
      if (loading && loadingParent === parent) {
        container.append(element('p', 'muted', parent ? '正在加载回复…' : '正在加载讨论…'));
        return;
      }
      const failure = failures.get(parent);
      if (failure) {
        const { error } = failure;
        const denied = ['FORBIDDEN', 'AUTH_REQUIRED', 'ACCOUNT_CHANGED', 'NOT_CONFIGURED'].includes(error.code);
        const message = error.code === 'FORBIDDEN' ? '当前账号无权查看本题讨论。' : error.message;
        container.append(element('p', 'notice warning', message));
        if (!denied) container.append(action('重试', 'retry', () => load(parent)));
      } else if (parent?.nextScore != null) {
        container.append(action(parent.replies.length ? '更多回复' : '查看回复', 'replies', () => load(parent)));
      } else if (!parent && nextScore != null) {
        container.append(action('加载更多讨论', 'more', () => load()));
      }
    }

    function paint(focus) {
      panel.setAttribute('aria-busy', String(loading));
      const fragment = document.createDocumentFragment();
      if (items.length) {
        const sort = element('div', 'actions');
        for (const [name, label] of [['recent', '原序'], ['hot', '热门']]) {
          const control = action(label, name, () => { hot = name === 'hot'; paint(name); });
          control.setAttribute('aria-pressed', String(hot === (name === 'hot')));
          sort.append(control);
        }
        fragment.append(sort, element('p', 'muted', hot ? '仅按本题已加载讨论的点赞数排序。' : `本题已加载 ${items.length} 条讨论`));
        const ordered = hot ? [...items].sort((a, b) => (b.likes ?? -1) - (a.likes ?? -1)) : items;
        for (const item of ordered) {
          const row = rowFor(item);
          row.querySelector(':scope > .discussion-replies')?.remove();
          const replies = element('div', 'discussion-replies');
          for (const reply of item.replies) replies.append(rowFor(reply));
          status(replies, item);
          if (replies.childElementCount) row.append(replies);
          fragment.append(row);
        }
      } else if (loaded && !failures.has(undefined)) fragment.append(element('p', 'muted', '这道题暂无讨论。'));
      status(fragment);
      panel.replaceChildren(fragment);
      if (!panel.hidden) loadInlineImages();
      if (focus) panel.querySelector(`[data-action="${focus}"]`)?.focus({ preventScroll: true });
    }

    async function load(parent) {
      if (loading || !current()) return;
      const requestId = failures.get(parent)?.requestId ?? ++discussionRequest;
      if (discussionReads >= 3) {
        failures.set(parent, { requestId, error: workerError('正在读取其他题目的讨论，请稍后重试。', 'BUSY') });
        paint();
        return;
      }
      loading = true;
      loadingParent = parent;
      failures.delete(parent);
      discussionReads++;
      paint();
      try {
        const score = parent ? parent.nextScore : nextScore;
        const data = await call('discussion', { ...scope, requestId, ...(score != null && { score }), ...(parent && { parentId: parent.id }) }, current);
        if (!current()) return;
        if (parent) {
          parent.replies.push(...data.items);
          parent.nextScore = data.nextScore;
        } else {
          items.push(...data.items);
          nextScore = data.nextScore;
          loaded = true;
        }
      } catch (error) {
        failures.set(parent, { error, requestId });
      } finally {
        discussionReads--;
        loading = false;
        loadingParent = undefined;
        if (current()) paint();
      }
    }

    toggle.addEventListener('click', () => {
      panel.hidden = !panel.hidden;
      toggle.setAttribute('aria-expanded', String(!panel.hidden));
      toggle.textContent = panel.hidden ? '查看讨论' : '收起讨论';
      if (!panel.hidden && !loaded && !failures.has(undefined)) void load();
      else if (!panel.hidden) loadInlineImages();
    });
  }

  function renderConflict(part, draft, question, conflict) {
    const panel = part('answer-conflict');
    panel.hidden = false;
    panel.disabled = !!draft.analysisState || (!conflict.sidebar && hasSidebarConflict(draft));
    const localName = conflict.sidebar ? '本栏' : '本机';
    const remoteName = conflict.sidebar ? '另一栏' : '粉笔';
    if (question.kind === 'text' && conflict.local && conflict.remote) {
      const local = Array.from(conflict.local);
      const remote = Array.from(conflict.remote);
      let index = 0;
      while (index < local.length && local[index] === remote[index]) index++;
      const whitespace = { ' ': '半角空格', '　': '全角空格', '\n': '换行', '\t': '制表符', '\r': '回车' };
      const describe = (char) => !char ? '文末' : whitespace[char] ?? `“${char}”`;
      part('use-local').before(element('p', 'muted',
        `首处差异在第 ${index + 1} 个字符。${localName}为${describe(local[index])}，${remoteName}为${describe(remote[index])}。`));
    }
    for (const [choice, label] of [['local', `保留${localName}作答`], ['remote', `采用${remoteName}作答`]]) {
      const control = part('use-' + choice);
      const value = conflict[choice];
      if (question.kind === 'text' && value) {
        const preview = element('textarea');
        preview.readOnly = true;
        preview.rows = 4;
        preview.value = value;
        preview.setAttribute('aria-label', `${choice === 'local' ? localName : remoteName}作答全文`);
        control.after(preview);
        control.textContent = `${label} · ${value.length} 字`;
      } else control.textContent = `${label} · ${answerLabel(question, value, '未作答')}`;
      control.addEventListener('click', () => resolveConflict(draft, conflict, choice));
    }
  }

  function renderTextAnswer(part, question, index, chosen, readOnly) {
    const input = part('text-answer');
    const count = part('answer-count');
    input.readOnly = readOnly;
    input.maxLength = question.wordCount ?? 12000;
    input.value = chosen ?? '';
    function countWords() {
      const length = input.value.length;
      const over = length > input.maxLength;
      count.classList.toggle('over-limit', over);
      count.textContent = `${length} / ${input.maxLength} 字${over ? ' · 原作答超过题限，修改时请缩短' : ''}`;
    }
    countWords();
    let composing = false;
    function acceptText(event) {
      countWords();
      if (readOnly || composing || event?.isComposing) return;
      const previous = state.attempt.answers[index] ?? '';
      if (input.value === previous) return;
      // Keep a restored over-limit answer intact while the author shortens it.
      if (input.value.length > input.maxLength && input.value.length >= previous.length) {
        input.value = previous;
        countWords();
        count.textContent += ' · 本次输入超出题限，未录入';
        return;
      }
      updateAnswer(index, input.value);
    }
    input.addEventListener('input', acceptText);
    input.addEventListener('change', acceptText);
    input.addEventListener('compositionstart', () => { composing = true; });
    input.addEventListener('compositionend', () => { composing = false; acceptText(); });
    if (!readOnly) state.attempt.editors.push(() => {
      if (composing) {
        text('error', '请先完成输入法选字，再确认交卷。');
        input.focus();
        return false;
      }
      acceptText();
      return true;
    });
  }

  function renderOptions(part, question, chosen, excluded, position, report, locked, suffix, placeFieldImages) {
    const options = part('options');
    const multiple = question.kind === 'multiple';
    part('option-legend').textContent = report ? '选项' : multiple ? '请选择一项或多项' : '请选择一项';
    let clear;
    function acceptOptions() {
      const selected = Array.from(options.querySelectorAll('input:checked'), ({ value }) => Number(value));
      const previous = state.attempt.answers[position] ?? [];
      if (selected.length !== previous.length || selected.some((value, i) => value !== previous[i])) {
        updateAnswer(position, selected.length ? selected : null, clear);
      }
      return true;
    }
    if (!report && !locked) state.attempt.editors.push(acceptOptions);
    options.replaceChildren(...question.options.map((option, index) => {
      const field = 'option:' + index;
      const body = renderContent(element('span', 'option-text plain-text'), option, question.rich?.[field]);
      placeFieldImages(field, body);
      const hasImage = body.hasAttribute('data-image-field');
      const label = element(report || hasImage ? 'div' : 'label', 'option');
      const name = question.kind === 'judge' ? option : optionCode(index);
      const selected = Array.isArray(chosen) && chosen.includes(index);
      if (report) {
        label.classList.toggle('chosen', selected);
        label.classList.toggle('correct', Array.isArray(question.answer) && question.answer.includes(index));
        label.classList.toggle('incorrect', selected && Array.isArray(question.answer) && !question.answer.includes(index));
      } else {
        const input = element('input');
        input.type = multiple ? 'checkbox' : 'radio';
        input.id = `option-${index}${suffix}`;
        input.name = 'question-answer' + suffix;
        input.value = String(index);
        input.checked = selected;
        input.disabled = locked;
        input.addEventListener('change', acceptOptions);
        if (hasImage) {
          // The preview button must not be nested in a label or trigger the input.
          input.setAttribute('aria-label', question.kind === 'judge' ? option : `${name}. ${option}`);
          label.addEventListener('click', (event) => {
            if (event.target !== input && !event.target.closest('button')) input.click();
          });
        }
        label.append(input);
      }
      if (question.kind !== 'judge') label.append(element('span', 'option-code', name + '.'));
      label.append(body);
      if (report || locked) return label;
      const row = element('div', 'option-row');
      const exclude = button('', () => {
        if (excluded.includes(index)) excluded.splice(excluded.indexOf(index), 1);
        else excluded.push(index);
        paintExclusion();
        setQuestionIndex(state.attempt, position);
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
    confirmation = { action, origin, scrollTop: pageScroll().scrollTop };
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
    if (confirmed) pending.action(pending.scrollTop);
    else {
      syncClock();
      pending.origin?.focus({ preventScroll: true });
      pageScroll().scrollTop = pending.scrollTop;
    }
  }

  function requestSubmit() {
    const draft = state.attempt;
    if (!draft || state.view !== 'attempt' || state.busy || confirmation || draft.analysisState || draft.conflicts.size) return;
    // An IME or accessibility tool can commit a value before the final change event.
    if (!draft.editors.every((apply) => apply()) || byId('submit-attempt').disabled) return;
    const answered = answeredCount(draft);
    const unanswered = draft.answers.length - answered;
    ask('确认交卷', `已答 ${answered} 题，未答 ${unanswered} 题。现在提交本次作答？`,
      '确认交卷', (scrollTop) => submit(draft, scrollTop), byId('submit-attempt'));
  }

  function resolveConflict(draft, { index, remote, local, sidebar, upstream }, choice) {
    return run('正在更新本机作答…', async () => {
      if (draft !== state.attempt) return;
      if (sidebar) {
        if (upstream && choice === 'local') {
          const data = await call('resolveConflict', { ...draftRef(draft), index, remote: upstream.remote, choice: 'local' });
          draft.data.revision = data.revision;
        }
        if (upstream && choice === 'remote') draft.conflicts.set(index, upstream);
        else draft.conflicts.delete(index);
        draft.answers[index] = choice === 'local' ? local : remote;
        if (choice === 'local') draft.edited.add(index);
        dirtyDraft = draft;
        await flushDraft();
        return;
      }
      try { showDraft(await call('resolveConflict', { ...draftRef(draft), index, remote, choice })); }
      catch (error) {
        updateAnalysisState(draft, error);
        throw error;
      }
      focusId = 'question-title' + questionSuffix(state.attempt.practice.layout, state.attempt.index);
    });
  }

  function updateReportStatus(data) {
    if (data.accountPhase === 'expired' || data.accountPhase === 'unverified') {
      state.configured = false;
      state.loginPhase = data.accountPhase;
    }
    // A failed deletion response can also mean the server has already removed the question.
    if (state.browse && ((state.kind === 'mistakes' && (data.review?.removed !== undefined || data.pendingCommit) && data.correct > 0) ||
        (state.kind === 'history' && !data.review))) state.browse.needsRefresh = true;
  }

  function finishDraft(data, draft) {
    updateReportStatus(data);
    openReport(data, draft.index, draft.practice.layout);
    setSavedDraft(null);
  }

  function updateAnalysisState(activity, error) {
    if (error.transfer) {
      activity.transfer = error.transfer;
      activity.analysisState = error.transfer.commit ? 'pending' : 'unknown';
    } else if (error.attemptState === 'submitted' || error.code === 'REPORT_PENDING') activity.analysisState = 'pending';
    else if (error.attemptState === 'uncertain' || error.code === 'SUBMISSION_UNKNOWN') activity.analysisState = 'unknown';
    else if (['BRIDGE_ERROR', 'TRANSFER_GONE', 'DRAFT_UPDATED'].includes(error.code) && !activity.analysisState) activity.analysisState = 'unknown';
    const summary = state.savedDraft;
    if (summary?.id === activity.data.id) {
      summary.state = activity.analysisState === 'unknown' ? 'uncertain' : activity.analysisState ? 'submitted' : 'draft';
      if (activity.answers.length) summary.answered = answeredCount(activity);
    }
  }

  function submit(draft, scrollTop) {
    return run('正在交卷并读取解析…', async () => {
      if (draft !== state.attempt || draft.analysisState) return;
      const answers = draft.answers.map((answer) => isAnswered(answer) ? answer : null);
      const practice = snapshotPractice(draft);
      try {
        const data = await call('submit', { ...draftRef(draft), answers, practice, index: draft.index });
        finishDraft(data, draft);
      } catch (error) {
        if (error.code === 'SAVE_RETRY') draft.savePending = true;
        if (error.code === 'SAVE_BAD_REQUEST') {
          draft.savePending = false;
          draft.rejected = { index: error.questionIndex, answer: JSON.stringify(answers[error.questionIndex]) };
          if (Number.isInteger(error.questionIndex)) draft.index = error.questionIndex;
        }
        if (['SUBMIT_BAD_REQUEST', 'WRITE_TARGET'].includes(error.code)) draft.submitBlocked = true;
        updateAnalysisState(draft, error);
        throw error;
      }
    }, true, scrollTop);
  }

  function retryAnalysis() {
    const activity = currentActivity();
    return run(activity.analysisState === 'unknown' ? '正在核对交卷状态…' : '正在读取解析…', async () => {
      try {
        const args = draftRef(activity);
        let data;
        if (activity.transfer) {
          try { data = await readTransfer(activity.transfer, args); }
          catch (error) {
            if (error.code !== 'TRANSFER_GONE') throw error;
            activity.transfer = null;
          }
        }
        if (!data) {
          try { data = await call('analysis', args); }
          catch (error) {
            if (error.code !== 'NOT_SUBMITTED') throw error;
            // Even if the worker reports no submission, the preflight may have merged new answers.
            data = await call('openDraft', { attemptId: activity.data.id });
            text('error', '已重新读取原卷。请核对作答后再交卷。');
          }
        }
        if (typeof data.total !== 'number') return activity.recoverEdits ? mergeSidebarDraft(activity, data) : showDraft(data);
        finishDraft(data, activity);
      } catch (error) {
        updateAnalysisState(activity, error);
        throw error;
      }
    }, true, pageScroll().scrollTop);
  }

  function toggleFavorite(index) {
    const activity = currentActivity();
    const question = activity.data.questions[index];
    if (typeof question.favorite !== 'boolean') return;
    return run('正在更新收藏…', async () => {
      const result = await call('favorite', {
        attemptId: activity.data.id, questionId: question.id, collected: !question.favorite,
      });
      question.favorite = result.collected;
      if (state.browse && state.kind === 'favorites') state.browse.needsRefresh = true;
      focusId = layoutOf(activity) === 'all' ? `question-favorite-${index}` : 'favorite-question';
    });
  }

  function backToList() {
    setView('browse');
    if (state.browse?.needsRefresh) {
      // A removed ID must not be usable from the old catalog if reloading fails.
      return run('正在刷新题目列表…', async () => {
        try {
          await readCurrentList();
          if (reviewing()) {
            pageInput.value = '1';
            state.browse.reviewChanged = true;
          }
        } catch (error) { resetList(); throw error; }
      });
    }
    render();
    if (!state.browse) reload();
  }

  function toggleStudyVisibility() {
    const previous = hiddenStudy;
    if (previous) {
      hiddenStudy = null;
    } else {
      const playing = byId('media-dialog').open;
      hiddenStudy = {
        focus: playing ? byId('study-title') : document.activeElement,
        focusId: playing ? 'study-title' : document.activeElement.id,
        scrollTop: document.scrollingElement?.scrollTop,
      };
      if (playing) closeMedia();
    }
    document.querySelector('header').hidden = Boolean(hiddenStudy);
    document.querySelector('main').hidden = Boolean(hiddenStudy);
    byId('hidden-study').hidden = !hiddenStudy;
    syncClock();
    syncControls();
    renderTimer();
    if (hiddenStudy) {
      byId('show-study').focus();
      flushChanges();
    } else {
      loadInlineImages();
      if (document.scrollingElement) document.scrollingElement.scrollTop = previous.scrollTop;
      const origin = byId(previous.focusId) ?? previous.focus;
      const target = origin?.isConnected && origin !== document.body && !origin.closest('[hidden]') ? origin : byId('study-title');
      target.focus({ preventScroll: true });
    }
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
  on('hide-study', 'click', toggleStudyVisibility);
  on('show-study', 'click', () => resumeCachedView(state.view));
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
  on('return-from-settings', 'click', () => resumeCachedView(state.returnView));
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
  on('resume-report', 'click', () => resumeCachedView('report'));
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
  on('favorite-question', 'click', () => toggleFavorite(currentActivity().index));
  on('submit-attempt', 'click', requestSubmit);
  on('retry-analysis', 'click', retryAnalysis);
  on('confirm-cancel', 'click', () => closeConfirmation(false));
  on('confirm-action', 'click', () => closeConfirmation(true));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && confirmation) closeConfirmation(false);
    if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey || confirmation ||
      event.target.closest?.('input, textarea, select, [contenteditable]')) return;
    if (event.repeat && !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    const modified = event.ctrlKey !== event.metaKey;
    const key = modified ? event.key.toLowerCase() : event.key;
    if (hiddenStudy) {
      if (modified && key === 'k') {
        event.preventDefault();
        resumeCachedView(state.view);
      }
      return;
    }
    if (!['attempt', 'report'].includes(state.view) || (event.ctrlKey && event.metaKey)) return;
    const dialog = document.querySelector('dialog[open]');
    if (modified && key === 'k' && (dialog?.id === 'media-dialog' || (!dialog && !state.busy))) {
      event.preventDefault();
      toggleStudyVisibility();
      return;
    }
    if (state.busy || dialog || event.target.closest?.('dialog')) return;
    if (['ArrowLeft', 'ArrowRight'].includes(event.key) && event.target.closest?.('.formula, .table-scroll')) return;
    const action = modified ? (key === 'h' ? 'open-board' : null)
      : new Map([['ArrowLeft', 'question-prev'], ['ArrowRight', 'question-next'], ['d', 'open-board'], ['p', 'toggle-timer']]).get(key);
    const control = action && byId(action);
    if (control && !control.matches(':disabled') && !control.closest('[hidden]')) {
      event.preventDefault();
      control.click();
    } else if (control && ['ArrowLeft', 'ArrowRight'].includes(event.key) && layoutOf(currentActivity()) === 'all') {
      event.preventDefault();
      selectQuestion(currentActivity().index + (event.key === 'ArrowLeft' ? -1 : 1));
    }
  });

  function visibilityChanged() {
    if (panelVisible && !document.hidden) loadInlineImages();
    else if (clockDraft) clockDraft.leaving = true;
    syncClock();
    flushChanges();
    renderTimer();
  }

  // The host hides its sandboxed iframe with CSS, leaving document.hidden false.
  // Observe actual visibility, since its rectangle can still intersect the viewport.
  if (window.IntersectionObserver && window.IntersectionObserverEntry && 'isVisible' in IntersectionObserverEntry.prototype) {
    panelVisible = false;
    const visibility = new IntersectionObserver((entries) => {
      const visible = entries.at(-1).isVisible;
      if (visible === panelVisible) return;
      panelVisible = visible;
      visibilityChanged();
    }, { trackVisibility: true, delay: 100 });
    visibility.observe(document.documentElement);
  }
  document.addEventListener('visibilitychange', visibilityChanged);
  window.addEventListener('pagehide', () => {
    if (clockDraft) clockDraft.leaving = true;
    stopClock();
    flushChanges();
    closeMedia();
  });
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
