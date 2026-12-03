import { randomUUID } from 'node:crypto';
import {
  apiPath, browse, catalogIndex, catalogView, exercisePath, interviewQuestion, knownSubject,
  loadSubjects, quizPath, recordIds, reviewQuestions, singleSheetPractice, subjectConfig,
} from './catalog.mjs';
import { accountCookie, array, client, COMBINE, integer, NOW, object, OLD, StudyError, token } from './fenbi.mjs';
import { grade, normalizeQuestions, plain, questionView, validateAnswers, visibleImages } from './questions.mjs';
import { contentImages, imageView } from './content.mjs';
import { exerciseDetails, interviewNotes, reviewDetails } from './details.mjs';
import { interviewEpisodes, openInterviewMedia } from './media.mjs';
import { createTargetStore, createVault } from './vault.mjs';
import { examDirectory, scopedRemote, targetPreference } from './exams.mjs';

function diagnostic(operation, error) {
  return error?.request ? { operation, ...error.request } : undefined;
}

function required(value, message) {
  if (!value) throw new StudyError('INPUT', message);
  return value;
}

function bound(value, fallback, minimum, maximum) {
  const number = integer(value, fallback);
  if (number < minimum || number > maximum) throw new StudyError('INPUT', '题量或页码超出范围。');
  return number;
}

function keepRecent(map, key, value, size) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= size) map.delete(map.keys().next().value);
  map.set(key, value);
}

function selector(subject, key, params = COMBINE) {
  return { key, routecs: subject, ...params };
}

async function collectionState(remote, questions, subject, data, exam) {
  const { flags, requestKey } = object(data.switchVO);
  if (!token(requestKey) || (Array.isArray(flags) && !flags.includes('collect'))) return;
  try {
    const result = await remote.api('/combine/collect/getCollect', { requestKey, routecs: subject, ...NOW, examcatid: exam });
    const ids = object(object(result).data).ids;
    if (!Array.isArray(ids)) return;
    const collected = new Set(recordIds(ids));
    for (const question of questions) question.favorite = collected.has(question.id);
  } catch (error) {
    if (error.code === 'AUTH_REQUIRED') throw error;
  }
}

async function loadDocument(remote, subject, key, field, { paper, exam } = {}) {
  const action = paper ? 'getPaperSolution' : field === 'questions' ? 'getExercise' : 'getSolution';
  const selection = paper ? selector(subject, key, { ...NOW, examcatid: paper.exam, paperId: paper.id, checkId: paper.checkId })
    : selector(subject, key, { ...COMBINE, examcatid: exam });
  const envelope = object(await remote.api(exercisePath(action), { format: 'html', ...selection }));
  const data = object(envelope.data);
  const staticParams = paper
    ? (Number(object(data.staticUrl).type) === 1 ? { routecs: subject, type: 1, ...NOW, examcatid: paper.exam } : {})
    : { routecs: subject, type: 1, ...COMBINE, examcatid: exam };
  const document = await remote.document(envelope, field, staticParams);
  const questions = normalizeQuestions(document, field, data, subject, Boolean(subjectConfig(subject).essay));
  required(questions.length, '这份练习没有可显示的题目。');
  await collectionState(remote, questions, subject, data, paper?.exam ?? exam);
  const materials = paper ? array(document.materials).slice(0, 30).flatMap((value) => {
    const raw = object(value).content;
    const text = plain(raw);
    const images = contentImages(raw, 'material', plain).map((image, id) => ({ ...image, id }));
    return text || images.length ? [{ text, images }] : [];
  }) : [];
  return { questions, data, materials };
}

async function createExercise(remote, subject, kind, item, { count, yearScope, exam }) {
  const smart = item.startMode === 'smart';
  const sheet = item.startMode === 'sheet';
  const fields = sheet ? { type: 26, sheetId: item.id }
    : { type: kind === 'paper' ? 1 : smart ? 2 : 3, exerciseTimeMode: 2 };
  if (kind === 'paper') fields.paperId = item.id;
  else if (smart) {
    if (!exam) await remote.api(quizPath('updateUserTemplateInfo'), { yearScope, ...NOW }, { method: 'POST', json: {} });
    fields.yearScope = yearScope;
  } else if (!sheet && item.startMode !== 'quick') {
    const result = object(await remote.api(quizPath('getUserQuestionInfo'), OLD));
    const info = object(result.data);
    fields.keypointId = item.id;
    fields.limit = subjectConfig(subject).essay ? 1 : count;
    for (const key of ['yearScope', 'correctRatioLow', 'correctRatioHigh']) {
      const value = info[key];
      if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'string') fields[key] = value;
    }
  }
  const form = new URLSearchParams(fields).toString();
  try {
    const result = object(await remote.api(apiPath(subject, 'exercises'), { ...(smart ? NOW : OLD), examcatid: exam }, { method: 'POST', form }));
    if (token(result.key)) return token(result.key);
  } catch (error) {
    if (!UNCONFIRMED_WRITE.has(error.code)) throw error;
  }
  throw new StudyError('CREATE_UNKNOWN', '粉笔未确认建卷。当前作答已保留。');
}

const UNCONFIRMED_WRITE = new Set(['NETWORK', 'SERVER', 'BAD_RESPONSE', 'REDIRECT']);
const MAX_ELAPSED_MS = 86_400_000;
const SMART_YEARS = new Map([[0, '不限年份'], [5, '近 5 年'], [10, '近 10 年']]);
const sameAnswer = (first, second) => JSON.stringify(first) === JSON.stringify(second);

function resultOf(attempt, selections) {
  const questions = grade(attempt.questions, selections);
  const upstream = attempt.reportInfo;
  const milliseconds = attempt.local?.practice?.elapsedMs;
  const details = {
    difficulty: upstream?.difficulty ?? null,
    elapsedSeconds: upstream?.elapsedSeconds ?? (milliseconds === undefined ? null : Math.floor(milliseconds / 1000)),
    elapsedSource: upstream?.elapsedSeconds != null ? 'fenbi' : milliseconds === undefined ? null : 'local',
    courses: upstream?.courses ?? [],
  };
  return {
    id: attempt.id,
    title: attempt.title, examLabel: attempt.examLabel,
    total: questions.length,
    answered: questions.filter((question) => question.chosen !== null).length,
    correct: questions.filter((question) => question.isCorrect === true).length,
    scored: questions.filter((question) => Array.isArray(question.answer)).length,
    details,
    preview: Boolean(attempt.interview || (attempt.subject === 'shenlun' && attempt.kind === 'paper')),
    ...(attempt.review && { review: { page: attempt.review.page, count: attempt.review.item.count ?? null } }),
    ...(attempt.interview && { interview: attempt.interview }),
    ...(attempt.materials?.length && { materials: attempt.materials.map(({ text, images }) => ({ text, images: imageView(images) })) }),
    questions,
  };
}

async function getResult(remote, attempt, persist) {
  if (attempt.result) return attempt.result;
  const { subject, remoteKey, exam } = attempt;
  if (attempt.phase !== 'submitted' && attempt.phase !== 'uncertain') {
    throw new StudyError('NOT_SUBMITTED', '请交卷后查看解析。');
  }
  try {
    if (attempt.phase === 'uncertain') {
      if (!attempt.historyAllowed) throw new StudyError('SUBMISSION_UNKNOWN', '无法核对该科目的交卷状态。');
      const history = await browse(remote, subject, 'history', 1, '', { exam: attempt.exam });
      if (!history.items.some((item) => item.remoteKey === remoteKey)) {
        throw new StudyError('SUBMISSION_UNKNOWN', '练习记录尚未确认交卷。');
      }
      attempt.phase = 'submitted';
      await persist().catch(() => {});
    }
    const { questions, data } = await loadDocument(remote, subject, remoteKey, 'solutions', { exam });
    const original = attempt.local?.ids ?? attempt.questions.map(({ id }) => id);
    const order = new Map(original.map((id, index) => [id, index]));
    questions.sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size));
    attempt.questions = questions;
    await exerciseDetails(remote, attempt, data);
  } catch (error) {
    if (['AUTH_REQUIRED', 'FORBIDDEN'].includes(error.code)) throw error;
    if (attempt.phase === 'uncertain') {
      throw new StudyError('SUBMISSION_UNKNOWN', '交卷状态仍未确认。可在粉笔官网的练习记录中核对。', error.request);
    }
    throw new StudyError('REPORT_PENDING', '已交卷，解析暂时不可用。请重试查看解析。', error.request);
  }
  attempt.result = resultOf(attempt);
  return attempt.result;
}

async function finishPractice(remote, attempt, answers) {
  await reviewDetails(remote, attempt);
  const result = resultOf(attempt, answers);
  if (attempt.kind === 'mistakes') {
    const correct = result.questions.filter((question) => question.isCorrect === true);
    let removed = 0;
    for (const question of correct) {
      const id = question.id;
      if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
      try {
        await remote.api(apiPath(attempt.subject, `errors/${id}`), { ...NOW, examcatid: attempt.exam }, { method: 'DELETE' });
        removed += 1;
      } catch (error) {
        if (['AUTH_REQUIRED', 'RATE_LIMIT'].includes(error.code)) break;
      }
    }
    if (removed < correct.length) result.warning = `${correct.length - removed} 道答对的题未能移出错题本，请刷新错题目录核对。`;
  }
  attempt.result = result;
  return result;
}

function submitRejection() {
  return new StudyError('SUBMIT_BAD_REQUEST', '粉笔拒绝交卷（HTTP 400）。已保存的答案和本地作答已保留。');
}

function initialPractice(questions, data) {
  const saved = object(data?.userAnswers);
  let seconds = 0;
  for (const { globalId } of questions) {
    const time = integer(object(saved[globalId]).time, 0);
    if (time > 0) seconds += time;
  }
  return { layout: 'single', elapsedMs: Math.min(MAX_ELAPSED_MS, seconds * 1000), paused: false,
    excluded: questions.map(() => []) };
}

function validOptionIndexes(positions, limit) {
  return Array.isArray(positions) && positions.length <= limit && new Set(positions).size === positions.length &&
    positions.every((position) => Number.isInteger(position) && position >= 0 && position < limit);
}

function hasPracticeState(input, count) {
  const { layout, elapsedMs, paused, excluded } = object(input);
  return ['single', 'all'].includes(layout) && Number.isInteger(elapsedMs) && elapsedMs >= 0 && elapsedMs <= MAX_ELAPSED_MS &&
    typeof paused === 'boolean' && Array.isArray(excluded) && excluded.length === count;
}

function practiceState(questions, input, previous) {
  if (input === undefined) return previous ?? initialPractice(questions);
  if (!hasPracticeState(input, questions.length)) {
    throw new StudyError('INPUT', '练习状态与当前原卷不匹配。');
  }
  const { layout, elapsedMs, paused, excluded } = input;
  for (const [index, positions] of excluded.entries()) {
    const { kind, options } = questions[index];
    const limit = ['single', 'multiple', 'judge'].includes(kind) ? options.length : 0;
    if (!validOptionIndexes(positions, limit)) {
      throw new StudyError('INPUT', '排除标记与当前题目不匹配。');
    }
  }
  return { layout, elapsedMs: Math.max(previous?.elapsedMs ?? 0, elapsedMs), paused, excluded };
}

function rememberDraft(attempt, answers, cursor, practice) {
  const ids = attempt.questions.map(({ id }) => id);
  attempt.local = { ids, answers, cursor: Math.min(Math.max(integer(cursor, 0), 0), ids.length - 1),
    practice: practiceState(attempt.questions, practice, attempt.local?.practice) };
}

function copyDraft({ id, title, subject, kind, phase, remoteKey, review, countNotice, local, rejected, submitRejection, historyAllowed, exam, examTrail, examLabel }) {
  return { id, title, subject, kind, phase, remoteKey, review, countNotice, local, historyAllowed, exam, examTrail, examLabel,
    ...(rejected?.size && { rejected: [...rejected] }), ...(submitRejection && { blockedSubmit: true }) };
}

function isSavedDraft(record) {
  const { id, subject, phase, remoteKey, review, local, rejected } = object(record);
  const { ids, answers, practice } = object(local);
  return Boolean(token(id) && knownSubject(subject) && ['draft', 'uncertain', 'submitted'].includes(phase) &&
    (token(remoteKey) || Array.isArray(review?.item?.ids)) &&
    Array.isArray(ids) && ids.length && ids.every((id) => typeof id === 'string' && token(id)) &&
    new Set(ids).size === ids.length && Array.isArray(answers) && ids.length === answers.length &&
    // Saved records do not include question types. Check the shapes common to all supported questions.
    answers.every((value) => value === null || (typeof value === 'string' && value.length <= 12000) || validOptionIndexes(value, 10)) &&
    (practice == null || (hasPracticeState(practice, ids.length) && practice.excluded.every((positions) => validOptionIndexes(positions, 10)))) &&
    (rejected == null || (Array.isArray(rejected) && rejected.every((pair) => Array.isArray(pair) && pair.length === 2))));
}

function saveRejection(index) {
  return Object.assign(new StudyError('SAVE_BAD_REQUEST',
    '粉笔拒绝保存第 ' + (index + 1) + ' 题（HTTP 400）。作答已保留。'), { questionIndex: index });
}

async function submit(remote, attempt, args, persist) {
  if (attempt.result) return attempt.result;
  if (attempt.phase === 'submitted' || attempt.phase === 'uncertain') return getResult(remote, attempt, persist);
  if (attempt.submitRejection) throw attempt.submitRejection;
  const answers = validateAnswers(attempt.questions, args.answers);
  rememberDraft(attempt, answers, args.index, args.practice);
  await persist();
  if (attempt.kind === 'mistakes' || attempt.kind === 'favorites') return finishPractice(remote, attempt, answers);

  const elapsed = args.practice === undefined ? bound(args.elapsedSeconds, 0, 0, 86400)
    : Math.floor(attempt.local.practice.elapsedMs / 1000);
  const writes = remote.exerciseWrites(attempt.writeUrls, selector(attempt.subject, attempt.remoteKey, { ...COMBINE, examcatid: attempt.exam }));
  const saved = attempt.saved ??= attempt.questions.map((question) => question.chosen);
  const unconfirmed = attempt.unconfirmed ??= new Set();
  const rejected = attempt.rejected ??= new Map();
  const updates = [];
  for (const [index, choice] of answers.entries()) {
    if (!unconfirmed.has(index) && sameAnswer(saved[index], choice)) continue;
    if (rejected.has(index) && sameAnswer(rejected.get(index), choice)) throw saveRejection(index);
    const question = attempt.questions[index];
    if (!question.globalId) {
      throw new StudyError('WRITE_TARGET', '第 ' + (index + 1) + ' 题缺少练习题目 ID。当前作答已保留。');
    }
    const answer = question.kind === 'text'
      ? { type: 204, answer: choice ?? '' }
      : { type: 201, choice: choice?.join(',') ?? '' };
    updates.push({ index, answer, key: question.globalId });
  }

  const started = performance.now();
  const time = Math.floor(elapsed / Math.max(1, answers.filter((value) => value !== null).length));
  for (const { index, answer, key } of updates) {
    if (performance.now() - started > 65000) {
      throw new StudyError('SAVE_RETRY', '本次保存已到时间上限。可从未确认的答案继续。');
    }
    try {
      await writes.save({ key, time, answer });
      saved[index] = answers[index];
      unconfirmed.delete(index);
      rejected.delete(index);
    } catch (error) {
      if (error.code === 'BAD_REQUEST') {
        rejected.set(index, answers[index]);
        await persist();
        throw saveRejection(index);
      }
      if (error.code === 'CONFLICT') {
        attempt.phase = 'uncertain';
        await persist().catch(() => {});
        throw new StudyError('SUBMISSION_UNKNOWN', '保存时粉笔报告练习状态已变化（HTTP 409）。请检查解析或官网记录。');
      }
      if (UNCONFIRMED_WRITE.has(error.code)) unconfirmed.add(index);
      if (error.code === 'NETWORK' || error.code === 'SERVER' || error.code === 'RATE_LIMIT') {
        throw new StudyError('SAVE_RETRY', '第 ' + (index + 1) + ' 题尚未确认保存。' + error.message);
      }
      throw error;
    }
  }
  attempt.phase = 'uncertain';
  try { await persist(); }
  catch (error) { attempt.phase = 'draft'; throw error; }
  try {
    await writes.submit();
    attempt.phase = 'submitted';
  } catch (error) {
    if (UNCONFIRMED_WRITE.has(error.code) || error.code === 'CONFLICT') {
      throw new StudyError('SUBMISSION_UNKNOWN', '交卷响应未确认。请重试读取解析或在粉笔官网核对。');
    }
    attempt.phase = 'draft';
    if (error.code === 'BAD_REQUEST') attempt.submitRejection = submitRejection();
    await persist();
    throw attempt.submitRejection ?? error;
  }
  await persist().catch(() => {});
  if (performance.now() - started > 45000) {
    throw new StudyError('REPORT_PENDING', '已交卷，可继续读取解析。');
  }
  return getResult(remote, attempt, persist);
}

async function favorite(remote, account, attempt, args) {
  const question = attempt.questions.find(({ id }) => id === token(args.questionId));
  if (!question || question.favorite === null || typeof args.collected !== 'boolean') {
    throw new StudyError('INPUT', '这道题暂不能修改收藏。');
  }
  const { collected } = args;
  if (question.favorite === collected) return { collected };
  const routecs = !attempt.exam && account.subjects.has(question.subject) ? question.subject : attempt.subject;
  const method = collected ? 'POST' : 'DELETE';
  if (question.profileId && /^\d+$/.test(question.profileId)) {
    await remote.api(apiPath(routecs, `collects/${question.profileId}`), NOW, { method });
  } else {
    const action = collected ? 'collect' : 'uncollect';
    const response = object(await remote.api(`/combine/collect/${action}`, {
      questionKey: question.id, routecs, ...NOW,
    }, { method, json: collected ? {} : undefined }));
    if (!Number.isFinite(Number(response.code)) || response.code === null) {
      throw new StudyError('BAD_RESPONSE', '粉笔未确认收藏操作，请刷新目录核对。');
    }
  }
  question.favorite = collected;
  const item = attempt.result?.questions.find(({ id }) => id === question.id);
  if (item) item.favorite = collected;
  return { collected };
}

export function mountStudy(enso, fetcher = globalThis.fetch, vault = enso.dataDir ? createVault(enso.dataDir) : null) {
  let account = null;
  let phase = 'empty';
  let busy = false;
  let startup;
  // A null slot remembers that this owner has already used local draft recovery.
  const draftsByOwner = new Map();
  const choices = new Map();
  const targetStore = enso.dataDir ? createTargetStore(enso.dataDir) : null;
  let selectionQueue = Promise.resolve();
  const status = () => ({ configured: phase === 'connected', phase,
    remembered: account?.remember === true, persistence: vault?.status() ?? null });

  function attach(owner, cookie, remember) {
    const remote = cookie ? client(cookie, fetcher) : null;
    account = { owner, remember, cookie, remote, directory: remote ? examDirectory(remote, knownSubject) : null,
      target: null, subject: null, access: new Map(), subjects: new Map(), discovery: 'legacy',
      pendingTarget: false, discoveryDiagnostic: undefined,
      catalogs: new Map(), creations: new Map(), reports: new Map() };
  }

  async function restore(saved) {
    if (!saved) return;
    if (!/^[1-9]\d{0,30}$/.test(saved.owner) || !Array.isArray(saved.attempts)) {
      throw new StudyError('VAULT_DAMAGED', '本机加密记录的内容无法识别。');
    }
    const cookie = saved.cookie === null ? null : accountCookie(saved.cookie);
    let needsSave = draftsByOwner.size > 0;
    for (const entry of saved.attempts.slice().reverse()) {
      const [owner, records] = array(entry);
      if (!/^[1-9]\d{0,30}$/.test(owner) || !Array.isArray(records) || draftsByOwner.has(owner)) {
        needsSave = true;
        continue;
      }
      const record = records.findLast(isSavedDraft);
      if (records.length > (record ? 1 : 0)) needsSave = true;
      draftsByOwner.set(owner, record ? { ...record, id: token(record.id), questions: [],
        rejected: new Map(record.rejected ?? []), submitRejection: record.blockedSubmit ? submitRejection() : undefined } : null);
    }
    attach(saved.owner, cookie, Boolean(cookie || saved.expired));
    phase = cookie ? 'unverified' : saved.expired ? 'expired' : 'empty';
    if (needsSave) await persist().catch(() => {});
  }

  function initialize() {
    startup ??= (async () => {
      if (!vault) return;
      try { await restore(await vault.read()); }
      catch { phase = 'locked'; }
      if (vault.status().locked) phase = 'locked';
    })();
    return startup;
  }

  function snapshot(owner, cookie, expired = false, current = draftsByOwner.get(owner)) {
    const slots = new Map(draftsByOwner);
    if (current !== undefined) slots.set(owner, current);
    const attempts = [...slots].map(([id, draft]) => [id, draft ? [copyDraft(draft)] : []]);
    return { owner, cookie, expired, attempts };
  }

  async function persist(draft) {
    if (vault?.open && account) {
      await vault.save(snapshot(account.owner, account.remember ? account.cookie : null, phase === 'expired', draft));
    }
  }

  function findAttempt(args, { draftOnly = false } = {}) {
    const id = token(args.attemptId);
    const draft = draftsByOwner.get(account.owner);
    if (draft?.id === id) return draft;
    const report = draftOnly ? null : account.reports.get(id);
    if (!report) throw new StudyError('ATTEMPT_GONE', '当前练习已结束或过期，请返回目录重新打开。');
    return report;
  }

  async function confirmIdentity() {
    if (!account?.remote) return status();
    const owner = await account.remote.profile();
    if (owner !== account.owner) throw new StudyError('ACCOUNT_CHANGED', '粉笔返回了不同的账号身份，请明确替换登录。');
    phase = 'connected';
    return status();
  }

  async function expire() {
    phase = 'expired';
    account.cookie = null;
    account.remote = null;
    account.playback = null;
    await persist().catch(() => {});
  }

  async function verifyOptionalAuthorization(error) {
    if (error?.code !== 'AUTH_REQUIRED') return;
    try { await confirmIdentity(); }
    catch (checkError) {
      if (checkError.code === 'AUTH_REQUIRED') await expire();
      throw checkError;
    }
  }

  enso.renderer.handle('status', async () => {
    await initialize();
    return { ok: true, data: status() };
  });

  function register(name, handler, signedIn = true) {
    async function invoke(input) {
      await initialize();
      if (busy) return { ok: false, code: 'BUSY', message: '已有粉笔操作正在进行，请稍候。' };
      if (signedIn && phase !== 'connected') {
        return { ok: false, code: 'NOT_CONFIGURED', message: '请在账号设置检查或替换登录。' };
      }
      busy = true;
      try {
        const data = await handler(object(input));
        return { ok: true, data };
      } catch (error) {
        if (error instanceof StudyError) {
          if (error.code === 'AUTH_REQUIRED' && account?.remote) {
            if (['checkAccount', 'unlockAccount'].includes(name)) await expire();
            else if (signedIn) {
              try {
                await confirmIdentity();
                error = new StudyError('FORBIDDEN', '粉笔拒绝了这项题库操作，账号登录仍有效。', error.request);
              } catch (checkError) {
                if (checkError.code === 'AUTH_REQUIRED') await expire();
                error = checkError;
              }
            }
          }
          const draft = name === 'submit' || name === 'analysis' ? draftsByOwner.get(account?.owner) : null;
          const attemptState = draft?.id === token(object(input).attemptId) ? draft.phase : null;
          return { ok: false, code: error.code, message: error.message,
            ...(['submitted', 'uncertain'].includes(attemptState) && { attemptState }),
            ...(error.request && { diagnostic: diagnostic(name, error) }),
            ...(Number.isInteger(error.questionIndex) && { questionIndex: error.questionIndex }) };
        }
        return { ok: false, code: 'STUDY_ERROR', message: '无法完成粉笔操作，请重试。' };
      } finally {
        busy = false;
      }
    }
    if (name !== 'selectExam') enso.renderer.handle(name, invoke);
    else enso.renderer.handle(name, async (input) => {
      await initialize();
      const source = account;
      const result = selectionQueue.then(() => source === account ? invoke(input)
        : { ok: false, code: 'ACCOUNT_CHANGED', message: '账号已更换，请重新选择题库。' });
      selectionQueue = result.catch(() => {});
      return result;
    });
  }

  register('saveAccount', async ({ cookie, remember, passphrase }) => {
    const clean = accountCookie(cookie);
    const remote = client(clean, fetcher);
    let owner;
    try { owner = await remote.profile(); }
    catch (error) {
      if (error.code === 'AUTH_REQUIRED') throw new StudyError('INVALID_LOGIN', '粉笔未接受该 Cookie。现有登录和作答已保留。');
      throw error;
    }
    if (remember === true && !vault) throw new StudyError('VAULT_STORAGE', '当前宿主没有提供插件本机目录。可以临时登录。');
    if (remember === true) await vault.create(snapshot(owner, clean), passphrase);
    else if (vault?.open) await vault.save(snapshot(owner, null));
    attach(owner, clean, remember === true);
    phase = 'connected';
    return status();
  }, false);
  register('checkAccount', confirmIdentity, false);
  register('unlockAccount', async ({ passphrase }) => {
    if (!vault?.status().locked) return status();
    await restore(await vault.read(passphrase));
    return confirmIdentity();
  }, false);
  register('clearAccount', async () => {
    await vault?.clear();
    await targetStore?.clear();
    choices.clear();
    account = null;
    draftsByOwner.clear();
    phase = 'empty';
    return status();
  }, false);
  function examSubjects(exam, source) {
    const region = exam.path.length > 2 ? exam.path.slice(2).join('·') : exam.name;
    return exam.courses.map(({ id, title }) => ({
      id, title: title || subjectConfig(id).title, region, source, exam: exam.id,
      modes: id === 'zhyynl' ? ['practice'] : subjectConfig(id).modes,
    }));
  }

  function assignExam(exam, list, subject) {
    account.target = exam;
    account.pendingTarget = false;
    account.subject = list.some(({ id }) => id === subject) ? subject : list[0]?.id ?? null;
    account.subjects = new Map(list.map((entry) => [entry.id, entry]));
    if (exam) account.access.set(exam.id, exam);
  }

  function subjectList() {
    return [...account.subjects.values()].map(({ id, title, modes, region, source }) => ({ id, title, modes, region, source: source ?? 'legacy' }));
  }

  function targetView() {
    return { subjects: subjectList(), discovery: account.discovery,
      ...(account.discoveryDiagnostic && { diagnostic: account.discoveryDiagnostic }),
      selection: account.target ? { label: account.target.path.join(' › '), subject: account.subject, scoped: true }
        : { label: account.subjects.size ? '粉笔账号旧题库' : '', subject: account.subject, scoped: false,
          ...(account.pendingTarget && { pending: true }) } };
  }

  async function readPreference() {
    if (!choices.has(account.owner)) {
      const saved = await targetStore?.get(account.owner);
      choices.set(account.owner, targetPreference(saved));
    }
    return choices.get(account.owner);
  }

  async function rememberTarget(exam, subject) {
    const target = { id: exam.id, trail: exam.trail, subject };
    await targetStore?.set(account.owner, target);
    choices.set(account.owner, target);
  }

  function discoveryError(error) {
    return ['AUTH_REQUIRED', 'FORBIDDEN'].includes(error?.code) ? 'restricted' : 'unavailable';
  }

  register('subjects', async ({ diagnostics }) => {
    const preference = await readPreference();
    let current;
    let problem;
    let identityChecked = false;
    async function recordDiscoveryFailure(error) {
      if (error.code === 'AUTH_REQUIRED' && !identityChecked) {
        await verifyOptionalAuthorization(error);
        identityChecked = true;
      }
      problem = error;
    }
    try { current = await account.directory.current(); }
    catch (error) { await recordDiscoveryFailure(error); }
    if (current?.courseList) account.access.set(current.id, current);
    if (preference) {
      let exam;
      try {
        exam = current?.id === preference.id && current.courseList
          ? { ...current, trail: preference.trail } : await account.directory.restore(preference);
      } catch (error) { await recordDiscoveryFailure(error); }
      if (exam?.id === preference.id && exam.courses.some(({ id }) => id === preference.subject)) {
        assignExam(exam, examSubjects(exam, current?.id === exam.id ? 'current' : 'catalog'), preference.subject);
        account.discovery = current?.id === exam.id ? 'current' : problem ? discoveryError(problem) : 'catalog';
      } else {
        assignExam(null, [], null);
        account.pendingTarget = true;
        account.discovery = problem ? discoveryError(problem) : 'not-listed';
      }
    } else if (current?.courseList) {
      assignExam(current, examSubjects(current, 'current'), account.target?.id === current.id ? account.subject : current.defaultSubject);
      account.discovery = 'current';
    } else if (account.target) account.discovery = discoveryError(problem);
    else {
      const legacy = await loadSubjects(account.remote);
      assignExam(null, legacy, account.subject);
      account.discovery = current || problem ? discoveryError(problem) : 'legacy';
    }
    account.discoveryDiagnostic = diagnostic('subjects', problem);
    return diagnostics === true ? targetView() : subjectList();
  });

  register('examRoots', async () => ({ options: await account.directory.children('0', true) }));
  register('examNode', async ({ id }) => {
    const { next, exam } = await account.directory.inspect(token(id));
    return { options: next, leaf: exam ? { id: exam.id, label: exam.path.join(' › '), courses: examSubjects(exam, 'catalog')
      .map(({ id, title }) => ({ id, title })), catalogued: exam.courseList } : null };
  });

  function catalogKey(subject, kind, page, access, labelId = '') {
    const sheets = singleSheetPractice(subject, kind, access);
    return JSON.stringify([access.exam ?? null, subject, kind, kind === 'paper' || sheets ? page : 1, sheets ? labelId : '']);
  }

  async function readCatalog(subject, kind, page, labelId, access, operation) {
    const catalog = await browse(scopedRemote(account.remote, access.exam), subject, kind, page, labelId, access);
    try { await verifyOptionalAuthorization(catalog.resumeFailure); }
    catch (error) {
      if (['AUTH_REQUIRED', 'ACCOUNT_CHANGED'].includes(error.code)) throw error;
    }
    const resumeDiagnostic = diagnostic(operation, catalog.resumeFailure);
    if (draftsByOwner.has(account.owner)) catalog.items = catalog.items.filter(({ startMode }) => startMode !== 'resume');
    return { catalog, view: {
      items: catalog.items.map(catalogView), page, nextPage: catalog.nextPage,
      ...(catalog.labels && { labels: catalog.labels.map(catalogView) }),
      ...(catalog.labelId !== undefined && { labelId: catalog.labelId }),
      ...(catalog.resumeFailure && { resumeUnavailable: true }),
      ...(resumeDiagnostic && { diagnostic: resumeDiagnostic }),
    } };
  }

  register('selectExam', async ({ id, subject, current }) => {
    const exam = current === true ? await account.directory.current() : (await account.directory.inspect(token(id))).exam;
    if (!exam?.courseList) throw new StudyError('NO_REGION', '这项考试尚未提供可核实的科目，请在粉笔官网确认后刷新。');
    const allowed = examSubjects(exam, current === true ? 'current' : 'catalog');
    const selected = current === true ? allowed.find((entry) => entry.id === exam.defaultSubject) ?? allowed[0]
      : allowed.find((entry) => entry.id === subject);
    if (!selected) throw new StudyError('INPUT', '请选择考试目录中可用的科目。');
    const kind = selected.modes[0];
    const { catalog, view } = await readCatalog(selected.id, kind, 1, '', selected, 'selectExam');
    await rememberTarget(exam, selected.id);
    assignExam(exam, allowed, selected.id);
    account.discovery = current === true ? 'current' : 'catalog';
    account.discoveryDiagnostic = undefined;
    keepRecent(account.catalogs, catalogKey(selected.id, kind, 1, selected, catalog.labelId), catalogIndex(catalog.items), 16);
    return { ...targetView(), kind, browse: view };
  });

  function folder(args) {
    const subject = token(args.subject);
    const kind = token(args.kind);
    const access = account.subjects.get(subject);
    if (!access?.modes.includes(kind)) {
      throw new StudyError('INPUT', '请选择当前目标题库可用的科目与练习类型。');
    }
    const page = bound(args.page, 1, 1, 1000);
    const labelId = token(args.labelId);
    return { subject, kind, page, access, labelId, key: catalogKey(subject, kind, page, access, labelId) };
  }

  register('browse', async (args) => {
    const { subject, kind, page, access, labelId } = folder(args);
    const { catalog, view } = await readCatalog(subject, kind, page, labelId, access, 'browse');
    if (args.selectSubject === true) {
      if (account.target) await rememberTarget(account.target, subject);
      account.subject = subject;
    }
    keepRecent(account.catalogs, catalogKey(subject, kind, page, access, catalog.labelId), catalogIndex(catalog.items), 16);
    return view;
  });

  register('start', async (args) => {
    const { subject, kind, page, key, access } = folder(args);
    const { exam } = access;
    const item = required(account.catalogs.get(key)?.get(token(args.id)), '目录已变化，请刷新后重新选题。');
    required(!item.missingResumeKey, '粉笔未提供未交卷题单的续卷标识，请在粉笔官网继续原卷。');
    const smart = item.startMode === 'smart';
    if (smart && !SMART_YEARS.has(args.yearScope)) throw new StudyError('INPUT', '请选择不限、近 5 年或近 10 年。');
    const yearScope = smart ? args.yearScope : null;
    const requestedCount = kind === 'practice' && !item.remoteKey && !item.startMode &&
      !subjectConfig(subject).interview && !subjectConfig(subject).essay ? bound(args.count, 15, 1, 50) : null;
    const attempt = { id: randomUUID(), title: smart ? `${item.title} · ${SMART_YEARS.get(yearScope)}` : item.title,
      subject, kind, exam, examTrail: account.target?.trail, examLabel: account.target?.path.join(' › '),
      phase: 'draft', questions: [], historyAllowed: access.modes.includes('history') };
    const remote = scopedRemote(account.remote, exam);
    let initialData;
    let creationIntent;
    if (kind === 'history') {
      attempt.remoteKey = item.remoteKey;
      attempt.phase = 'submitted';
      await getResult(remote, attempt, persist);
    } else if (kind === 'paper' && subject === 'shenlun') {
      required(item.remoteKey && item.checkId, '粉笔未提供这份申论试卷的访问参数。');
      ({ questions: attempt.questions, materials: attempt.materials } = await loadDocument(remote, subject, item.remoteKey, 'solutions', { paper: item, exam }));
      attempt.result = resultOf(attempt);
    } else if (subjectConfig(subject).interview) {
      const { questions, ...interview } = await interviewQuestion(remote, subject, item, page);
      attempt.questions = questions;
      required(questions.length, '粉笔没有返回可显示的面试题。');
      attempt.interview = { ...interview, notes: await interviewNotes(remote, subject, interview.id) };
      attempt.result = resultOf(attempt);
    } else if (kind === 'mistakes' || kind === 'favorites') {
      attempt.questions = await reviewQuestions(remote, subject, kind, item, page);
      required(attempt.questions.length, '没有取得可重练的题目。');
      attempt.review = { item: { id: item.id, ids: item.ids, count: item.count }, page };
    } else {
      const intent = JSON.stringify([exam ?? null, subject, kind, item.id, requestedCount, yearScope]);
      const knownKey = account.creations.get(intent);
      const tracked = draftsByOwner.has(account.owner);
      const recovery = tracked ? '请在粉笔官网核对是否出现了新练习。' : '请刷新目录核对是否出现可继续的练习。';
      if (knownKey === null) {
        throw new StudyError('CREATE_UNKNOWN', '上次建卷状态未确认。' + recovery);
      }
      const originalKey = item.remoteKey || knownKey;
      const active = draftsByOwner.get(account.owner);
      if (originalKey && active?.remoteKey === originalKey && active.subject === subject && active.exam === exam) {
        const view = await openDraft(active);
        if (knownKey) account.creations.delete(intent);
        return view;
      }
      if (item.startMode === 'resume' && tracked) {
        throw new StudyError('ATTEMPT_GONE', '这份原卷已不在本机草稿中，请返回目录。');
      }
      try {
        attempt.remoteKey = originalKey || await createExercise(remote, subject, kind, item, { count: requestedCount, yearScope, exam });
      } catch (error) {
        if (error.code !== 'CREATE_UNKNOWN') throw error;
        keepRecent(account.creations, intent, null, 16);
        throw new StudyError('CREATE_UNKNOWN', error.message + recovery);
      }
      if (!item.remoteKey) {
        creationIntent = intent;
        keepRecent(account.creations, intent, attempt.remoteKey, 16);
      }
      const { questions, data } = await loadDocument(remote, subject, attempt.remoteKey, 'questions');
      initialData = data;
      attempt.questions = questions;
      attempt.writeUrls = { updateUserAnswerUrl: data.updateUserAnswerUrl, submitUrl: data.submitUrl };
      attempt.countNotice = item.remoteKey ? '继续原卷 · ' + questions.length + ' 题'
        : smart ? '粉笔组卷 · 本卷 ' + questions.length + ' 题'
        : item.id === 'quick' ? '快速练习由粉笔分配题量 · 本卷 ' + questions.length + ' 题'
        : requestedCount !== null && questions.length !== requestedCount
          ? '已请求 ' + requestedCount + ' 题，粉笔返回 ' + questions.length + ' 题。按原卷作答。' : '';
    }
    if (attempt.result) {
      keepRecent(account.reports, attempt.id, attempt, 4);
      return attempt.result;
    }
    const answers = validateAnswers(attempt.questions, attempt.questions.map(({ chosen }) => chosen));
    rememberDraft(attempt, answers, 0, initialPractice(attempt.questions, initialData));
    const view = draftView(attempt);
    await persist(attempt);
    draftsByOwner.set(account.owner, attempt);
    if (creationIntent) account.creations.delete(creationIntent);
    return view;
  });

  function draftView({ id, title, countNotice, questions, local, phase: state, rejected, submitRejection, examLabel }) {
    const questionIndex = rejected?.keys().next().value;
    const rejection = Number.isInteger(questionIndex) ? { index: questionIndex, answer: JSON.stringify(rejected.get(questionIndex)) } : null;
    return {
      id, title, countNotice, examLabel, cursor: local?.cursor ?? 0, count: local?.ids.length, state, practice: local?.practice,
      rejection, submitBlocked: Boolean(submitRejection),
      questions: questions.map((question, index) => ({ ...questionView(question),
        selected: local ? local.answers[index] : question.chosen })),
    };
  }

  async function attemptRemote(attempt) {
    if (!attempt.exam) return account.remote;
    const pref = targetPreference({ id: attempt.exam, trail: attempt.examTrail ?? [], subject: attempt.subject });
    if (!pref) throw new StudyError('DRAFT_CHANGED', '原卷的考试归属无法识别，作答仍保留。');
    const exam = account.access.get(pref.id) ?? await account.directory.restore(pref);
    if (!exam?.courses.some(({ id }) => id === attempt.subject)) {
      throw new StudyError('FORBIDDEN', '当前无法核对原卷的考试与科目。原作答已保留，请切回原题库重试。');
    }
    account.access.set(exam.id, exam);
    return scopedRemote(account.remote, exam.id);
  }

  async function openDraft(attempt) {
    const remote = await attemptRemote(attempt);
    if (attempt.questions.length || attempt.phase !== 'draft') return draftView(attempt);
    const { subject, kind, remoteKey, review } = attempt;
    if (!remoteKey && !review) throw new StudyError('DRAFT_CHANGED', '无法确认草稿的原试卷。');
    let questions;
    let data;
    if (review) questions = await reviewQuestions(remote, subject, kind, review.item, review.page);
    else ({ questions, data } = await loadDocument(remote, subject, remoteKey, 'questions'));
    const byId = new Map(questions.map((question) => [question.id, question]));
    if (questions.length !== attempt.local.ids.length || !attempt.local.ids.every((id) => byId.has(id))) {
      throw new StudyError('DRAFT_CHANGED', '原卷题目已变化。为避免错配，本地作答已保留。');
    }
    const ordered = attempt.local.ids.map((id) => byId.get(id));
    validateAnswers(ordered, attempt.local.answers);
    attempt.local.practice ??= initialPractice(ordered, data);
    attempt.questions = ordered;
    attempt.writeUrls = { updateUserAnswerUrl: data?.updateUserAnswerUrl, submitUrl: data?.submitUrl };
    return draftView(attempt);
  }

  register('drafts', () => {
    const draft = draftsByOwner.get(account.owner);
    if (!draft) return [];
    const { id, title, examLabel, local } = draft;
    return [{ id, title, examLabel, count: local.ids.length }];
  });
  register('openDraft', (args) => openDraft(findAttempt(args, { draftOnly: true })));
  register('saveDraft', async (args) => {
    const attempt = findAttempt(args, { draftOnly: true });
    if (attempt.phase !== 'draft') return null;
    rememberDraft(attempt, validateAnswers(attempt.questions, args.answers), args.index, args.practice);
    await persist();
    return null;
  });

  async function archive(attempt, result) {
    keepRecent(account.reports, attempt.id, attempt, 4);
    if (draftsByOwner.get(account.owner) === attempt) {
      draftsByOwner.set(account.owner, null);
      await persist().catch(() => {});
    }
    return result;
  }

  register('submit', async (args) => {
    const attempt = findAttempt(args);
    if (!attempt.questions.length && attempt.phase === 'draft') await openDraft(attempt);
    return archive(attempt, await submit(await attemptRemote(attempt), attempt, args, persist));
  });
  register('analysis', async (args) => {
    const attempt = findAttempt(args);
    return archive(attempt, await getResult(await attemptRemote(attempt), attempt, persist));
  });
  function interviewAttempt(args) {
    const attempt = findAttempt(args);
    if (!attempt.interview || !attempt.result) throw new StudyError('INPUT', '请先打开一道面试题。');
    return attempt;
  }

  register('mediaList', async (args) => {
    const attempt = interviewAttempt(args);
    attempt.episodes = await interviewEpisodes(await attemptRemote(attempt), attempt.interview);
    return [...attempt.episodes].map(([id, title]) => ({ id, title }));
  });
  register('mediaOpen', async (args) => {
    const attempt = interviewAttempt(args);
    const episode = token(args.episodeId);
    if (!attempt.episodes?.has(episode)) throw new StudyError('INPUT', '当前面试题没有此媒体。');
    const playback = await openInterviewMedia(await attemptRemote(attempt), episode);
    account.playback = { ...playback, attemptId: attempt.id };
    return playback.playback;
  });
  function currentPlayback(args) {
    const { playback } = account;
    if (!playback || args.ticket !== playback.ticket || args.attemptId !== playback.attemptId) {
      throw new StudyError('INPUT', '面试媒体已关闭。');
    }
    interviewAttempt(args);
    return playback;
  }
  register('mediaLoad', (args) => currentPlayback(args).load(args));
  register('mediaChunk', (args) => currentPlayback(args).chunk(args));
  register('mediaClose', (args) => {
    if (account.playback?.ticket === args.ticket && account.playback.attemptId === args.attemptId) account.playback = null;
    return null;
  });
  register('image', async (args) => {
    const attempt = findAttempt(args);
    const remote = await attemptRemote(attempt);
    const question = attempt.questions.find(({ id }) => id === token(args.questionId));
    const images = question ? visibleImages(question, Boolean(attempt.result))
      : attempt.result && Number.isInteger(args.materialIndex) ? attempt.materials?.[args.materialIndex]?.images : null;
    const image = images?.find(({ id }) => id === args.imageId);
    if (!image) throw new StudyError('INPUT', '当前内容没有此题图。');
    return remote.image(image.address);
  });
  register('favorite', async (args) => {
    const attempt = findAttempt(args);
    return favorite(await attemptRemote(attempt), account, attempt, args);
  });
}

/** @param {import('enso-plugin').EnsoMain} enso */
export function activate(enso) {
  mountStudy(enso);
}
