import { randomUUID } from 'node:crypto';
import {
  apiPath, browse, catalogIndex, catalogView, exercisePath, interviewQuestion, knownSubject,
  loadSubjects, quizPath, recordIds, reviewQuestions, singleSheetPractice, subjectConfig,
} from './catalog.mjs';
import { accountCookie, array, client, COMBINE, integer, NOW, object, OLD, StudyError, token } from './fenbi.mjs';
import { grade, normalizeQuestions, questionView, validateAnswers, visibleImages } from './questions.mjs';
import { imageView, materialContent, questionText } from './content.mjs';
import { exerciseDetails, interviewNotes, reviewDetails } from './details.mjs';
import { discussionImage, discussionSession, discussionTargets } from './discussion.mjs';
import { interviewEpisodes, openInterviewMedia } from './media.mjs';
import { createTargetStore, createVault } from './vault.mjs';
import { examDirectory, scopedRemote, targetPreference } from './exams.mjs';

function diagnostic(operation, error) {
  return error?.request ? { operation, ...error.request } : undefined;
}

// Enso limits the entire renderer response, including errors, to 1 MiB of UTF-8 JSON.
const fitsSidebar = (reply) => Buffer.byteLength(JSON.stringify(reply), 'utf8') <= 1024 * 1024;
// JSON.stringify has already escaped controls and lone surrogates. Quoting a
// chunk again costs at most three bytes per code unit plus a split pair at each edge.
const CHUNK_LENGTH = 256 * 1024;
const prepared = Symbol('prepared sidebar reply');

function sidebarReply(reply) {
  const key = reply.ok ? 'data' : 'draft';
  const source = reply[key];
  if (!Array.isArray(source?.questions) || fitsSidebar(reply)) return reply;

  // Only copy the visible fields. The cached report must retain its node arrays.
  const page = { ...source, questions: source.questions.map((question) => ({ ...question })) };
  const richPool = [];
  const seen = new Map();
  function share(holder, field) {
    const nodes = holder[field];
    if (!Array.isArray(nodes)) return;
    const content = JSON.stringify(nodes);
    if (!seen.has(content)) {
      seen.set(content, [holder, field]);
      return;
    }
    // Replace the first occurrence only when a duplicate actually appears.
    const [first, name] = seen.get(content);
    if (Array.isArray(first[name])) first[name] = richPool.push(nodes) - 1;
    holder[field] = first[name];
  }
  for (const question of page.questions) {
    if (!question.rich) continue;
    question.rich = { ...question.rich };
    for (const field of Object.keys(question.rich)) share(question.rich, field);
  }
  if (source.materials) {
    page.materials = source.materials.map((material) => ({ ...material }));
    for (const material of page.materials) share(material, 'rich');
  }
  const compact = { ...reply, [key]: page, ...(richPool.length && { richPool }) };
  if (richPool.length && fitsSidebar(compact)) return compact;
  const rows = [...page.questions, ...(page.materials ?? [])];
  // Repeated captions are optional. Keep the image dimensions and positions.
  if (rows.some((row) => row.images?.some(({ alt }) => alt))) {
    for (const row of rows) {
      if (row.images) row.images = row.images.map((image) => ({ ...image, alt: '' }));
    }
    if (fitsSidebar(compact)) return compact;
  }
  // Drop unrelated formatting before falling back to plain text and attachments.
  // Resolve pooled fields from the original visible arrays, leaving the cache intact.
  page.questions.forEach((row, index) => {
    const fields = new Set(row.images?.map(({ field }) => field));
    const keep = Object.entries(source.questions[index].rich ?? {}).filter(([field]) => fields.has(field));
    if (keep.length) row.rich = Object.fromEntries(keep);
    else delete row.rich;
  });
  page.materials?.forEach((row, index) => {
    if (row.images.length) row.rich = source.materials[index].rich;
    else delete row.rich;
  });
  const fallback = { ...reply, [key]: page };
  if (fitsSidebar(fallback)) return fallback;
  for (const row of rows) delete row.rich;
  return fitsSidebar(fallback) ? fallback : null;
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

function exerciseStatus(data, subject, key, exam) {
  const records = [data, object(data.exercise)];
  const differs = (value, expected) => token(value) && token(value) !== expected;
  for (const row of records) {
    if (differs(row.key, key) || differs(row.combineKey, key) || differs(row.routecs, subject) ||
        (exam && (differs(row.examcatid, exam) || differs(row.examCategoryId, exam)))) {
      throw new StudyError('DRAFT_CHANGED', '粉笔返回的原卷、科目或考区不匹配。当前作答已保留。');
    }
  }
  const submitted = records.some((row) => integer(row.status) === 1 || row.submitted === true);
  if (submitted && records.some((row) => integer(row.status) === 0 || row.submitted === false)) {
    throw new StudyError('SUBMISSION_UNKNOWN', '粉笔返回的交卷状态不一致，请核对原卷。');
  }
  return submitted;
}

async function loadDocument(remote, subject, key, field, { paper, exam, statusOnly = false } = {}) {
  const action = paper ? 'getPaperSolution' : field === 'questions' ? 'getExercise' : 'getSolution';
  const selection = paper ? selector(subject, key, { ...NOW, examcatid: paper.exam, paperId: paper.id, checkId: paper.checkId })
    : selector(subject, key, { ...COMBINE, examcatid: exam });
  const envelope = object(await remote.api(exercisePath(action), { format: 'html', ...selection }));
  const data = object(envelope.data);
  const submitted = !paper && exerciseStatus(data, subject, key, exam);
  // A completed exercise may no longer have a question document or write URLs.
  if (field === 'questions' && (submitted || statusOnly)) return { submitted, data };
  const staticParams = paper
    ? (Number(object(data.staticUrl).type) === 1 ? { routecs: subject, type: 1, ...NOW, examcatid: paper.exam } : {})
    : { routecs: subject, type: 1, ...COMBINE, examcatid: exam };
  const document = await remote.document(envelope, field, staticParams);
  const questions = normalizeQuestions(document, field, data, subject, Boolean(subjectConfig(subject).essay));
  required(questions.length, '这份练习没有可显示的题目。');
  await collectionState(remote, questions, subject, data, paper?.exam ?? exam);
  const materials = paper ? array(document.materials).slice(0, 30).flatMap((value) => {
    const row = object(value);
    const raw = typeof value === 'string' ? value : row.content ?? row.text;
    const text = questionText(raw);
    const { rich, images: references } = materialContent(raw);
    const images = references.map((image, id) => ({ ...image, id }));
    return text || images.length || rich ? [{ text, images, rich }] : [];
  }) : [];
  return { questions, data, materials, sourceCount: array(document[field]).length };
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
const MAX_PENDING_CREATIONS = 16;
const MAX_ELAPSED_MS = 86_400_000;
const ACTIVITY_WAIT_MS = 2000;
const SMART_YEARS = new Map([[0, '不限年份'], [5, '近 5 年'], [10, '近 10 年']]);
const sameAnswer = (first, second) => JSON.stringify(first) === JSON.stringify(second);

function activityNotice(local, completed = false) {
  if (local?.activityUnconfirmed?.some((seconds) => seconds > 0)) {
    return '部分学习时长未确认，不重复上报。本机用时已保留。';
  }
  if ((completed || local?.practice?.paused) && local?.practice?.perQuestionMs?.some((ms, i) =>
    Math.floor(ms / 1000) > local.activitySeconds[i])) {
    return completed ? '部分学习时长未能上报。本机用时已保留。' : '有学习时长待上报。本机用时已保留。';
  }
  return '';
}

function attemptImage(attempt, args) {
  const { questionId, materialIndex, noteIndex, imageId } = args;
  if ([questionId, materialIndex, noteIndex].filter((value) => value !== undefined).length !== 1) return;
  if (args.discussionImage !== undefined) {
    if (args.discussionImage !== true || !attempt.result || questionId === undefined) return;
    return discussionImage(attempt.discussions?.get(token(questionId)), imageId);
  }
  let images;
  if (questionId !== undefined) {
    const question = attempt.questions.find(({ id }) => id === token(questionId));
    if (question) images = visibleImages(question, Boolean(attempt.result));
  } else if (attempt.result && Number.isInteger(materialIndex)) {
    images = attempt.materials?.[materialIndex]?.images;
  } else if (attempt.result && Number.isInteger(noteIndex)) {
    images = attempt.noteContent?.[noteIndex]?.images;
  }
  return images?.find(({ id }) => id === imageId);
}

function resultOf(attempt, selections) {
  const questions = grade(attempt.questions, selections);
  const times = attempt.local?.practice?.perQuestionMs;
  questions.forEach((question, index) => {
    if (attempt.discussions?.has(question.id)) question.discussion = true;
    // Review solutions may carry answerTime from an earlier exercise.
    question.stats = { ...question.stats, ...(attempt.review && { elapsedSeconds: null }),
      ...(times && { localElapsedSeconds: Math.floor(times[index] / 1000) }) };
  });
  const upstream = attempt.reportInfo;
  const milliseconds = attempt.local?.practice?.elapsedMs;
  const warning = activityNotice(attempt.local, true);
  const details = {
    difficulty: upstream?.difficulty ?? null,
    elapsedSeconds: upstream?.elapsedSeconds ?? (milliseconds === undefined ? null : Math.floor(milliseconds / 1000)),
    elapsedSource: upstream?.elapsedSeconds != null ? 'fenbi' : milliseconds === undefined ? null : 'local',
    courses: upstream?.courses ?? [],
    ...(attempt.phase === 'submitted' && upstream?.official && { official: upstream.official }),
  };
  return {
    id: attempt.id,
    title: attempt.title, examLabel: attempt.examLabel,
    total: questions.length,
    answered: questions.filter((question) => question.chosen !== null).length,
    correct: questions.filter((question) => question.isCorrect === true).length,
    scored: questions.filter((question) => Array.isArray(question.answer)).length,
    details,
    ...(warning && { warning }),
    preview: Boolean(attempt.interview || (attempt.subject === 'shenlun' && attempt.kind === 'paper')),
    ...(attempt.review && { review: { page: attempt.review.page, count: attempt.review.item.count ?? null } }),
    ...(attempt.interview && { interview: attempt.interview }),
    ...(attempt.materials?.length && { materials: attempt.materials.map(({ text, images, rich }) => ({
      text, images: imageView(images), ...(rich && { rich }),
    })) }),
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
      const confirmed = attempt.historyAllowed
        ? (await browse(remote, subject, 'history', 1, '', { exam })).items.some((item) => item.submitted && item.remoteKey === remoteKey)
        : (await loadDocument(remote, subject, remoteKey, 'questions', { exam, statusOnly: true })).submitted;
      if (!confirmed) throw new StudyError('SUBMISSION_UNKNOWN', '练习记录尚未确认交卷。');
      attempt.phase = 'submitted';
      await persist().catch(() => {});
    }
    const { questions, data, sourceCount } = await loadDocument(remote, subject, remoteKey, 'solutions', { exam });
    const { local } = attempt;
    if (local) {
      const byId = new Map(questions.map((question) => [question.id, question]));
      const ordered = local.ids.map((id) => byId.get(id));
      const expected = local.externalAnswers ?? local.answers.map((answer) => answer !== null);
      if (sourceCount !== ordered.length || byId.size !== ordered.length ||
          ordered.some((question, index) => !question || (expected[index] && question.chosen === null))) {
        throw new StudyError('REPORT_PENDING', '粉笔返回的题目或作答记录不完整。');
      }
      attempt.questions = ordered;
    } else attempt.questions = questions;
    await exerciseDetails(remote, attempt, data);
    attempt.discussions = discussionTargets(attempt.questions, data.comment);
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

async function removeCorrect(remote, attempt, checkLogin) {
  const { result } = attempt;
  if (attempt.kind === 'mistakes' && result.review.removed === undefined) {
    // The display id falls back to a personal id. Only a genuine global id
    // may address an entry in the error notebook.
    const correct = attempt.questions.filter((_, index) => result.questions[index].isCorrect === true);
    let removed = 0;
    let denied;
    for (const { globalId: id } of correct) {
      if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) continue;
      try {
        await remote.api(apiPath(attempt.subject, `errors/${id}`), { ...NOW, examcatid: attempt.exam }, { method: 'DELETE' });
        removed += 1;
      } catch (error) {
        if (error.code === 'AUTH_REQUIRED') denied = error;
        if (denied || error.code === 'RATE_LIMIT') break;
      }
    }
    result.review.removed = removed;
    if (removed < correct.length) result.warning = `${correct.length - removed} 道答对的题未能确认移出错题本，请刷新错题目录核对。` + (result.warning ?? '');
    if (denied) await checkLogin(denied, result);
  }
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

function validQuestionTimes(times, count, elapsedMs) {
  if (times === undefined) return true;
  if (!Array.isArray(times) || times.length !== count) return false;
  let total = 0;
  for (const ms of times) {
    if (!Number.isInteger(ms) || ms < 0 || ms > MAX_ELAPSED_MS) return false;
    total += ms;
  }
  return total <= elapsedMs;
}

function practiceState(questions, input, previous) {
  if (input === undefined) return previous ?? initialPractice(questions);
  if (!hasPracticeState(input, questions.length) || !validQuestionTimes(input.perQuestionMs, questions.length, input.elapsedMs)) {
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
  const perQuestionMs = input.perQuestionMs ?? previous?.perQuestionMs;
  return { layout, elapsedMs: Math.max(previous?.elapsedMs ?? 0, elapsedMs), paused, excluded,
    ...(perQuestionMs && { perQuestionMs }) };
}

function rememberDraft(attempt, answers, cursor, practice, revision) {
  const ids = attempt.local?.ids ?? attempt.questions.map(({ id }) => id);
  const state = practiceState(attempt.questions, practice, attempt.local?.practice);
  const previous = attempt.local;
  attempt.local = { ...attempt.local, ids, answers, cursor: Math.min(Math.max(integer(cursor, 0), 0), ids.length - 1),
    ...(!attempt.local && { signatures: attempt.questions.map(({ signature }) => signature),
      answerSeconds: ids.map(() => 0), activitySeconds: ids.map(() => 0), activityUnconfirmed: ids.map(() => 0) }),
    practice: state, ...(!attempt.local && !attempt.review && { baseline: answers.slice(), conflicts: [], initialElapsedMs: state.elapsedMs }) };
  if (revision !== undefined && (attempt.local.cursor !== previous.cursor || !sameAnswer(previous.answers, answers) ||
      !sameAnswer(previous.practice, state))) attempt.local.revision = revision + 1;
}

function numericId(value) {
  const id = token(value);
  if (!/^[1-9]\d{0,30}$/.test(id)) return null;
  return id.length < 16 ? Number(id) : JSON.rawJSON?.(id) ?? null;
}

// The web endpoint expects questionIds for an ancient exercise. A review
// without a paper uses the single-question form. Send each interval only once.
function studyEvents(attempt) {
  const { local, subject, ancientExerciseId: legacy } = attempt;
  const times = local.practice?.perQuestionMs;
  if (!times || attempt.phase !== 'draft' || local.conflicts?.length) return [];
  const exerciseId = legacy?.id == null || legacy.id === '0' || legacy.id === 0 ? 0 : numericId(legacy.id);
  const prefix = token(legacy?.tikuPrefix);
  if (exerciseId === null || (prefix && !knownSubject(prefix))) return [];
  const tikuPrefix = exerciseId && prefix ? prefix : subject;
  const events = [];
  for (const [index, ms] of times.entries()) {
    const seconds = Math.floor(ms / 1000);
    if (seconds <= local.activitySeconds[index]) continue;
    const questionId = numericId(local.ids[index]);
    if (questionId === null) continue;
    events.push({ index, seconds, exerciseId, ...(exerciseId && prefix ? { questionIds: [questionId] } : { questionId }),
      subType: 1, tikuPrefix });
  }
  return events;
}

function releaseReservation(attempt, queue, index) {
  const delta = queue.reserving.get(index);
  if (!delta) return;
  attempt.local.activitySeconds[index] -= delta;
  attempt.local.activityUnconfirmed[index] -= delta;
  queue.reserving.delete(index);
}

async function sendActivity(remote, attempt, persist, queue, { index, seconds, ...event }) {
  const { signal } = queue.controller;
  const active = () => !signal.aborted && attempt.phase === 'draft' && attempt.activity === queue;
  if (!active()) return;
  // Recompute once this question gets its turn. An earlier refused interval
  // remains due, while a successful or ambiguous interval is never replayed.
  const local = attempt.local;
  const delta = seconds - local.activitySeconds[index];
  if (delta <= 0) return;
  try {
    await persist(undefined, queue, () => {
      // Reserve inside the writer so another question's successful save
      // cannot commit this interval before its own write has even started.
      queue.reserving.set(index, delta);
      local.activitySeconds[index] += delta;
      local.activityUnconfirmed[index] += delta;
    });
  } catch {
    releaseReservation(attempt, queue, index);
    return;
  }
  if (!active() || !queue.reserving.delete(index)) return;
  const studyTime = delta * 1000;
  try {
    await remote.api('/activity/report/studyTime', { ...COMBINE, version: NOW.version }, {
      method: 'POST', json: [{ ...event, studyTime, startTime: Date.now() - studyTime }], budget: signal,
    });
  } catch (error) {
    if (!active() || !error.activityRejected) return;
    local.activitySeconds[index] -= delta;
  }
  if (!active()) return;
  local.activityUnconfirmed[index] -= delta;
  await persist(undefined, queue);
}

async function saveProgress(remote, attempt, persist, settle) {
  await persist();
  const events = settle ? studyEvents(attempt) : [];
  if (!events.length) return;
  // At most two requests per paper. Always sequence intervals for the same ID.
  const queue = attempt.activity ??= { attempt, controller: new AbortController(), scheduled: new Map(),
    reserving: new Map(), pending: [Promise.resolve(), Promise.resolve()] };
  for (const event of events) {
    const { index, seconds } = event;
    if (queue.scheduled.get(index) >= seconds) continue;
    queue.scheduled.set(index, seconds);
    const slot = index % queue.pending.length;
    queue.pending[slot] = queue.pending[slot].then(() => sendActivity(remote, attempt, persist, queue, event))
      .catch(() => {}).finally(() => {
        if (queue.scheduled.get(index) === seconds) queue.scheduled.delete(index);
      });
  }
}

function stopActivity(attempt) {
  if (!attempt?.activity) return;
  for (const index of attempt.activity.reserving.keys()) releaseReservation(attempt, attempt.activity, index);
  attempt.activity.controller.abort();
  delete attempt.activity;
}

async function settleActivity(attempt) {
  if (!attempt.activity) return;
  // The whole queue, including a saveDraft already in flight, shares one budget.
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(resolve, ACTIVITY_WAIT_MS); });
  try { await Promise.race([Promise.all(attempt.activity.pending), deadline]); }
  finally {
    clearTimeout(timer);
    stopActivity(attempt);
  }
}

function copyDraft({ id, title, subject, kind, phase, remoteKey, review, countNotice, local, rejected, submitRejection, historyAllowed, exam, examTrail, examLabel, saving }) {
  // Activity completion can also write the vault while incrUpdate is in flight.
  // Every snapshot in that window must survive a 409 followed by a failed save.
  if (saving) {
    phase = 'uncertain';
    local = { ...local, externalAnswers: local.ids.map(() => false) };
  }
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

// Invalid optional sync metadata must not discard the answers or authorize a write.
function restoredLocal(record) {
  const { baseline, conflicts, initialElapsedMs, ...local } = record.local;
  if (!Number.isSafeInteger(local.revision) || local.revision < 0) delete local.revision;
  const { ids, practice } = local;
  if (practice && !validQuestionTimes(practice.perQuestionMs, ids.length, practice.elapsedMs)) {
    local.practice = { ...practice };
    delete local.practice.perQuestionMs;
  }
  // A missing or damaged watermark cannot authorize replay of an old draft.
  for (const key of ['answerSeconds', 'activitySeconds']) {
    const saved = local[key];
    local[key] = ids.map((_, index) => {
      const recorded = Math.floor((local.practice?.perQuestionMs?.[index] ?? 0) / 1000);
      const value = Array.isArray(saved) && saved.length === ids.length ? saved[index] : null;
      return Number.isInteger(value) && value >= 0 && value <= recorded ? value : recorded;
    });
  }
  const unconfirmed = local.activityUnconfirmed;
  local.activityUnconfirmed = ids.map((_, i) => {
    const value = Array.isArray(unconfirmed) && unconfirmed.length === ids.length ? unconfirmed[i] : 0;
    return Number.isInteger(value) && value > 0 && value <= local.activitySeconds[i] ? value : 0;
  });
  if (record.phase === 'draft' && !record.review) {
    if (Array.isArray(baseline) && baseline.length === ids.length && validOptionIndexes(conflicts, ids.length)) {
      local.baseline = baseline;
      local.conflicts = conflicts;
    }
    if (Number.isInteger(initialElapsedMs) && initialElapsedMs >= 0 && initialElapsedMs <= practice?.elapsedMs) {
      local.initialElapsedMs = initialElapsedMs;
    }
  }
  return local;
}

function saveRejection(index) {
  return Object.assign(new StudyError('SAVE_BAD_REQUEST',
    '粉笔拒绝保存第 ' + (index + 1) + ' 题（HTTP 400）。作答已保留。'), { questionIndex: index });
}

// The baseline is the last value observed or successfully saved on this paper.
// A missing baseline in an old draft cannot distinguish a local edit from a remote edit.
function mergeAnswers(questions, local) {
  let baseline;
  try { baseline = local.baseline && validateAnswers(questions, local.baseline, { restoring: true }); }
  catch (error) {
    if (error.code !== 'INPUT') throw error;
    // The stored choices no longer fit these questions. Treat the baseline as unknown.
  }
  const latest = validateAnswers(questions, questions.map(({ chosen }) => chosen));
  const pending = local.pendingSave;
  if (pending && Number.isInteger(pending.index) && pending.index >= 0 && pending.index < latest.length &&
      sameAnswer(pending.answer, latest[pending.index]) && baseline && Number.isInteger(pending.seconds) &&
      pending.seconds >= 0 && pending.seconds <= local.practice?.perQuestionMs?.[pending.index] / 1000) {
    // The next read confirms a save whose response was lost. A further edit
    // made locally is still a local edit, not a concurrent change.
    baseline[pending.index] = pending.answer;
    local.answerSeconds = local.answerSeconds.slice();
    local.answerSeconds[pending.index] = Math.max(local.answerSeconds[pending.index], pending.seconds);
  }
  delete local.pendingSave;
  const unresolved = new Set(local.conflicts);
  const conflicts = [];
  const answers = local.answers.map((answer, index) => {
    const remote = latest[index];
    if (sameAnswer(answer, remote)) return remote;
    if (baseline && !unresolved.has(index)) {
      if (sameAnswer(answer, baseline[index])) return remote;
      if (sameAnswer(remote, baseline[index])) return answer;
    }
    conflicts.push(index);
    return answer;
  });
  return { answers, baseline: latest, conflicts };
}

function draftConflict() {
  return new StudyError('DRAFT_CONFLICT', '本机和粉笔的部分作答不同。请逐题选择要保留的答案，再确认交卷。');
}

function draftUpdated() {
  return new StudyError('DRAFT_UPDATED', '作答有更新，已同步到原卷。请核对后再次确认交卷。');
}

function checkRevision(local, args) {
  if (args.revision === (local.revision ?? 0)) return;
  // Older sidebars cannot attest a merge. Only an unchanged answer sheet is safe.
  if (args.revision === undefined && (!local.revision || sameAnswer(args.answers, local.answers))) return;
  throw draftUpdated();
}

async function refreshDraft(remote, attempt, persist, submitting = false) {
  const { subject, kind, remoteKey, review, local } = attempt;
  if (!remoteKey && !review) throw new StudyError('DRAFT_CHANGED', '无法确认草稿的原试卷。');
  let questions;
  let data;
  if (review) questions = await reviewQuestions(remote, subject, kind, review.item, review.page, local.ids);
  else {
    let current;
    try { current = await loadDocument(remote, subject, remoteKey, 'questions', { exam: attempt.exam }); }
    catch (error) {
      if (error.code !== 'SUBMISSION_UNKNOWN') throw error;
      stopActivity(attempt);
      attempt.phase = 'uncertain';
      local.externalAnswers = local.ids.map(() => false);
      await persist();
      throw error;
    }
    if (current.submitted) {
      stopActivity(attempt);
      // Another client submitted the paper before these edits were uploaded.
      // Only require echoes for answers we observed on that submitted paper.
      const recorded = object(current.data.userAnswers);
      local.externalAnswers = local.ids.map((id) => {
        const answer = recorded[id]?.answer;
        const value = answer?.choice ?? answer?.answer ?? (typeof answer === 'string' ? answer : null);
        return value != null && String(value).trim() !== '';
      });
      attempt.phase = 'submitted';
      await persist();
      return;
    }
    ({ questions, data } = current);
  }
  const byId = new Map(questions.map((question) => [question.id, question]));
  if (questions.length !== local.ids.length || !local.ids.every((id) => byId.has(id))) {
    throw new StudyError('DRAFT_CHANGED', '原卷题目已变化。为避免错配，本地作答已保留。');
  }
  const ordered = local.ids.map((id) => byId.get(id));
  // Choices are positional. Reorder questions by id first, then compare each
  // option list with the one originally shown (or first reopened for old drafts).
  const signatures = ordered.map(({ signature }) => signature);
  if (local.signatures !== undefined && !sameAnswer(signatures, local.signatures)) {
    throw new StudyError('DRAFT_CHANGED', '原卷题型或选项已变化。为避免错配，本地作答已保留。');
  }
  const answers = validateAnswers(ordered, local.answers, { restoring: true });
  const initial = initialPractice(ordered, data);
  const next = { ...local, answers, signatures, practice: local.practice ?? initial };
  if (!review) {
    next.initialElapsedMs ??= initial.elapsedMs;
    Object.assign(next, mergeAnswers(ordered, next));
    if (!sameAnswer(answers, next.answers) || !sameAnswer(local.conflicts ?? [], next.conflicts)) {
      next.revision = (local.revision ?? 0) + 1;
    }
  }
  if (!sameAnswer(local, next)) await persist({ ...attempt, local: next });
  attempt.local = next;
  attempt.questions = ordered;
  attempt.writeUrls = { updateUserAnswerUrl: data?.updateUserAnswerUrl, submitUrl: data?.submitUrl };
  attempt.ancientExerciseId = data?.ancientExerciseId;
  if (submitting) {
    if (next.conflicts?.length) throw draftConflict();
    if (!sameAnswer(answers, next.answers)) throw draftUpdated();
  }
}

function checkSaveBudget(started) {
  if (performance.now() - started > 65000) {
    throw new StudyError('SAVE_RETRY', '本次保存已到时间上限。可从未确认的答案继续。');
  }
}

function uncertainConflict(action, error) {
  const reason = error.request?.business === '409' ? '业务码 409' : 'HTTP 409';
  return new StudyError('SUBMISSION_UNKNOWN', `${action}时粉笔报告练习状态已变化（${reason}）。请检查解析或官网记录。`, error.request);
}

async function submit(remote, attempt, args, persist, started) {
  if (attempt.result) return attempt.result;
  if (attempt.phase === 'submitted' || attempt.phase === 'uncertain') return getResult(remote, attempt, persist);
  if (attempt.submitRejection) throw attempt.submitRejection;
  const loaded = attempt.questions.length > 0;
  if (!loaded) await refreshDraft(remote, attempt, persist, true);
  if (attempt.phase === 'submitted') return getResult(remote, attempt, persist);
  if (attempt.local.conflicts?.length) throw draftConflict();
  checkRevision(attempt.local, args);
  const answers = validateAnswers(attempt.questions, args.answers);
  const practice = args.practice === undefined && args.elapsedSeconds !== undefined
    ? { ...attempt.local.practice, elapsedMs: bound(args.elapsedSeconds, 0, 0, 86400) * 1000 } : args.practice;
  rememberDraft(attempt, answers, args.index, practice, args.revision);
  await saveProgress(remote, attempt, persist, Boolean(attempt.review));
  if (attempt.review) {
    await settleActivity(attempt);
    await reviewDetails(remote, attempt);
    attempt.result = resultOf(attempt, answers);
    return attempt.result;
  }

  // Save the user's input locally before the network check. A retry always checks
  // the server, including after a lost response to an individual answer write.
  if (loaded) await refreshDraft(remote, attempt, persist, true);
  if (attempt.phase === 'submitted') return getResult(remote, attempt, persist);
  validateAnswers(attempt.questions, answers);
  const writes = remote.exerciseWrites(attempt.writeUrls, selector(attempt.subject, attempt.remoteKey, { ...COMBINE, examcatid: attempt.exam }));
  const { baseline, initialElapsedMs, practice: state } = attempt.local;
  const rejected = attempt.rejected ??= new Map();
  const updates = [];
  for (const [index, choice] of answers.entries()) {
    if (sameAnswer(baseline[index], choice)) continue;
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

  // Older sidebars only sent the total. Estimate once across the pending edits,
  // excluding the time already on the paper and retaining the estimate on retry.
  if (!state.perQuestionMs && updates.length) {
    const share = Math.floor(Math.max(0, state.elapsedMs - initialElapsedMs) / updates.length);
    state.perQuestionMs = answers.map(() => 0);
    for (const { index } of updates) state.perQuestionMs[index] = share;
    // A legacy total is an estimate, not a measured activity interval.
    attempt.local.activitySeconds = state.perQuestionMs.map((ms) => Math.floor(ms / 1000));
    await persist();
  }
  for (const { index, answer, key } of updates) {
    checkSaveBudget(started);
    const seconds = Math.floor(state.perQuestionMs[index] / 1000);
    const time = Math.max(0, seconds - attempt.local.answerSeconds[index]);
    attempt.saving = true;
    try { await persist(); }
    catch (error) { delete attempt.saving; throw error; }
    try {
      await writes.save({ key, time, answer });
    } catch (error) {
      delete attempt.saving;
      if (error.code === 'CONFLICT') {
        stopActivity(attempt);
        attempt.local.externalAnswers = attempt.local.ids.map(() => false);
        attempt.phase = 'uncertain';
        await persist().catch(() => {});
        throw uncertainConflict('保存', error);
      }
      if (UNCONFIRMED_WRITE.has(error.code)) attempt.local.pendingSave = { index, answer: answers[index], seconds };
      if (error.code === 'BAD_REQUEST') rejected.set(index, answers[index]);
      await persist();
      if (error.code === 'BAD_REQUEST') throw saveRejection(index);
      if (error.code === 'NETWORK' || error.code === 'SERVER' || error.code === 'RATE_LIMIT') {
        throw new StudyError('SAVE_RETRY', '第 ' + (index + 1) + ' 题尚未确认保存。' + error.message);
      }
      throw error;
    }
    delete attempt.saving;
    attempt.local.answerSeconds[index] += time;
    baseline[index] = answers[index];
    rejected.delete(index);
    await persist();
  }
  checkSaveBudget(started);
  await saveProgress(remote, attempt, persist, true);
  await settleActivity(attempt);
  checkSaveBudget(started);
  attempt.phase = 'uncertain';
  try { await persist(); }
  catch (error) { attempt.phase = 'draft'; throw error; }
  try {
    await writes.submit();
    attempt.phase = 'submitted';
  } catch (error) {
    if (error.code === 'CONFLICT') throw uncertainConflict('交卷', error);
    if (UNCONFIRMED_WRITE.has(error.code)) {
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
  let sessionId = randomUUID();
  let sessionBound = false;
  let phase = 'empty';
  let busy = false;
  let startup;
  // A null slot remembers that this owner has already used local draft recovery.
  let draftsByOwner = new Map();
  const choices = new Map();
  const targetStore = enso.dataDir ? createTargetStore(enso.dataDir) : null;
  let selectionQueue = Promise.resolve();
  let vaultWrites = Promise.resolve();

  function writeVault(operation) {
    const result = vaultWrites.then(operation);
    vaultWrites = result.catch(() => {});
    return result;
  }
  const status = () => ({ configured: phase === 'connected', phase, sessionId,
    remembered: account?.remember === true, persistence: vault?.status() ?? null });

  // Status is the handshake. Once a sidebar has bound, never silently upgrade
  // an older queued request or a missing identity to the current account.
  function stale(input) {
    return (sessionBound || input?.sessionId !== undefined) && input?.sessionId !== sessionId;
  }
  const changed = () => ({ ok: false, code: 'ACCOUNT_CHANGED', message: '登录已变化，请重新检查账号后再继续。' });

  function attach(owner, cookie, remember) {
    sessionId = randomUUID();
    stopActivity(draftsByOwner.get(account?.owner));
    account?.discussions.abort();
    const remote = cookie ? client(cookie, fetcher) : null;
    account = { owner, remember, cookie, remote, directory: remote ? examDirectory(remote, knownSubject) : null,
      target: null, subject: null, access: new Map(), subjects: new Map(), discovery: 'legacy',
      pendingTarget: false, discoveryDiagnostic: undefined,
      catalogs: new Map(), creations: new Map(), reports: new Map(), transfers: new Map(),
      discussions: discussionSession(), reading: new Set(), imageReads: 0 };
  }

  async function restore(saved) {
    if (!saved) return;
    if (!/^[1-9]\d{0,30}$/.test(saved.owner) || !Array.isArray(saved.attempts)) {
      throw new StudyError('VAULT_DAMAGED', '本机加密记录的内容无法识别。');
    }
    const cookie = saved.cookie === null ? null : accountCookie(saved.cookie);
    // Keep temporary work (including a deliberately emptied slot) authoritative.
    // The old identity and the live drafts stay intact until the merge is durable.
    const slots = new Map(draftsByOwner);
    let needsSave = slots.size > 0;
    for (const entry of saved.attempts.slice().reverse()) {
      const [owner, records] = array(entry);
      if (!/^[1-9]\d{0,30}$/.test(owner) || !Array.isArray(records) || slots.has(owner)) {
        needsSave = true;
        continue;
      }
      const record = records.findLast(isSavedDraft);
      if (records.length > (record ? 1 : 0)) needsSave = true;
      slots.set(owner, record ? { ...record, id: token(record.id), questions: [], local: restoredLocal(record),
        rejected: new Map(record.rejected ?? []), submitRejection: record.blockedSubmit ? submitRejection() : undefined } : null);
    }
    if (needsSave) await vault.save(snapshot(saved.owner, cookie, !cookie && Boolean(saved.expired), undefined, slots));
    draftsByOwner = slots;
    attach(saved.owner, cookie, Boolean(cookie || saved.expired));
    phase = cookie ? 'unverified' : saved.expired ? 'expired' : 'empty';
  }

  async function readVault(passphrase) {
    try { await restore(await vault.read(passphrase)); }
    catch (error) {
      vault.lock?.();
      throw error;
    }
  }

  function initialize() {
    startup ??= (async () => {
      if (!vault) return;
      try { await readVault(); }
      catch { phase = 'locked'; }
      if (vault.status().locked) phase = 'locked';
    })();
    return startup;
  }

  function snapshot(owner, cookie, expired = false, current, slots = new Map(draftsByOwner)) {
    if (current !== undefined) slots.set(owner, current);
    const attempts = [...slots].map(([id, draft]) => [id, draft ? [copyDraft(draft)] : []]);
    return { owner, cookie, expired, attempts };
  }

  function persist(draft, activity, reserve) {
    const session = account;
    // Snapshot the latest answers inside the writer. Late activity completions
    // must not recreate a removed draft or overwrite an account switch.
    function save() {
      if (!session || session !== account || (activity && (activity.controller.signal.aborted ||
        draftsByOwner.get(session.owner) !== activity.attempt))) return;
      reserve?.();
      if (vault?.open) return vault.save(snapshot(session.owner, session.remember ? session.cookie : null, phase === 'expired', draft));
    }
    return vault?.open ? writeVault(save) : Promise.resolve(save());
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
    if (owner !== account.owner) {
      stopActivity(draftsByOwner.get(account.owner));
      phase = 'unverified';
      throw new StudyError('ACCOUNT_CHANGED', '粉笔返回了不同的账号身份，请明确替换登录。');
    }
    phase = 'connected';
    return status();
  }

  async function expire() {
    stopActivity(draftsByOwner.get(account.owner));
    account.discussions.abort();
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

  async function checkReviewLogin(error, result) {
    try {
      await verifyOptionalAuthorization(error);
      result.warning += ' 当前登录有效，粉笔拒绝了移出操作。';
    } catch {
      if (phase === 'connected') phase = 'unverified';
      result.accountPhase = phase;
      result.warning += phase === 'expired' ? ' 登录已失效，请在账号设置重新登录。'
        : ' 无法确认原账号身份，请在账号设置重新核对登录。';
    }
  }

  enso.renderer.handle('status', async (input) => {
    await initialize();
    if (input?.bindSession === true) sessionBound = true;
    else if (stale(input)) return changed();
    return { ok: true, data: status() };
  });

  // Optional reads do not acquire the draft/write lock. Check the captured
  // session again after each network hop, including an identity recheck.
  enso.renderer.handle('discussion', async (input) => {
    await initialize();
    if (stale(input)) return changed();
    const session = account;
    if (!session || phase !== 'connected') return { ok: false, code: 'NOT_CONFIGURED', message: '请先登录。' };
    const { sessionId: _, ...args } = object(input);
    const report = session.reports.get(token(args.attemptId));
    const target = report?.discussions?.get(token(args.questionId));
    const unavailable = { ok: false, code: 'INPUT', message: '该题暂无可用的讨论入口。' };
    if (!target || !fitsSidebar(args)) return unavailable;
    if (session.reading.has(target) || session.reading.size >= 3) {
      return { ok: false, code: 'BUSY', message: '正在加载讨论，请稍后再试。' };
    }
    const current = () => session === account && phase === 'connected' && session.reports.get(report.id) === report;
    session.reading.add(target);
    try {
      const data = await session.discussions.read(session.remote, target, args);
      if (!current()) return unavailable;
      const reply = { ok: true, data };
      return fitsSidebar(reply) ? reply : { ok: false, code: 'BAD_RESPONSE', message: '本页讨论过长。' };
    } catch (error) {
      if (!current()) return unavailable;
      if (error.code === 'AUTH_REQUIRED') {
        try {
          const owner = await session.remote.profile();
          if (!current()) return unavailable;
          if (owner === session.owner) return { ok: false, code: 'FORBIDDEN', message: '当前账号无权读取此讨论。' };
          phase = 'unverified';
          return { ok: false, code: 'ACCOUNT_CHANGED', message: '账号已变化，请在账号设置重新登录。' };
        } catch (check) {
          if (!current()) return unavailable;
          if (check.code === 'AUTH_REQUIRED') await expire();
          else phase = 'unverified';
          return { ok: false, code: check.code ?? 'NETWORK', message: '无法核实登录，请在账号设置检查登录。' };
        }
      }
      if (error instanceof StudyError) return { ok: false, code: error.code, message: error.message };
      return { ok: false, code: 'STUDY_ERROR', message: '暂时无法读取讨论。' };
    } finally {
      session.reading.delete(target);
    }
  });

  function transferReply(reply, attempt) {
    const id = randomUUID();
    const json = JSON.stringify(reply);
    const parts = Math.ceil(json.length / CHUNK_LENGTH);
    keepRecent(account.transfers, id, { json, parts, attempt, read: new Set() }, 4);
    return { ok: true, data: { transfer: { id, parts, ...(attempt && { commit: true }) } } };
  }

  function deliver(reply) {
    return sidebarReply(reply) ?? transferReply(reply);
  }

  function register(name, handler, signedIn = true) {
    async function invoke(input) {
      await initialize();
      if (stale(input)) return changed();
      if (busy) return { ok: false, code: 'BUSY', message: '已有粉笔操作正在进行，请稍候。' };
      if (signedIn && phase !== 'connected') {
        return { ok: false, code: 'NOT_CONFIGURED', message: '请在账号设置检查或替换登录。' };
      }
      busy = true;
      try {
        const { sessionId: _, ...args } = object(input);
        if (sessionBound && ['saveDraft', 'submit', 'resolveConflict'].includes(name) && args.revision === undefined) {
          throw draftUpdated();
        }
        const data = await handler(args);
        return data?.[prepared] ?? deliver({ ok: true, data });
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
          const draft = ['submit', 'analysis', 'saveDraft', 'resolveConflict'].includes(name) ? draftsByOwner.get(account?.owner) : null;
          const attemptState = draft?.id === token(object(input).attemptId) ? draft.phase : null;
          return deliver({ ok: false, code: error.code, message: error.message,
            ...(['submitted', 'uncertain'].includes(attemptState) && { attemptState }),
            ...(attemptState === 'draft' && ['DRAFT_CONFLICT', 'DRAFT_UPDATED'].includes(error.code) && { draft: draftView(draft) }),
            ...(error.request && { diagnostic: diagnostic(name, error) }),
            ...(Number.isInteger(error.questionIndex) && { questionIndex: error.questionIndex }) });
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
    stopActivity(draftsByOwner.get(account?.owner));
    if (remember === true) await writeVault(() => vault.create(snapshot(owner, clean), passphrase));
    else if (vault?.open) await writeVault(() => vault.save(snapshot(owner, null)));
    attach(owner, clean, remember === true);
    phase = 'connected';
    return status();
  }, false);
  register('checkAccount', confirmIdentity, false);
  register('unlockAccount', async ({ passphrase }) => {
    if (!vault?.status().locked) return status();
    stopActivity(draftsByOwner.get(account?.owner));
    await writeVault(() => readVault(passphrase));
    return confirmIdentity();
  }, false);
  register('clearAccount', async () => {
    stopActivity(draftsByOwner.get(account?.owner));
    await writeVault(() => vault ? vault.clear(targetStore) : targetStore?.clear());
    choices.clear();
    stopActivity(draftsByOwner.get(account?.owner));
    account?.discussions.abort();
    account = null;
    sessionId = randomUUID();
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
    // Recheck this selection without discarding a separately verified draft exam.
    if (preference) account.access.delete(preference.id);
    if (current) account.access.set(current.id, current);
    if (preference) {
      let exam;
      try {
        exam = current?.id === preference.id && current.hasCourses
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
      const legacy = await loadSubjects(account.remote, recordDiscoveryFailure);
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
    if (draftsByOwner.has(account.owner)) {
      if (singleSheetPractice(subject, kind, access)) {
        for (const item of catalog.items) if (item.startMode === 'resume') item.blockedResume = true;
      } else catalog.items = catalog.items.filter(({ startMode }) => startMode !== 'resume');
    }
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

  // A failed first read and a subsequent resume can refer to the same paper.
  // Retire all matching creation requests, including ones from a different entry.
  function clearCreations({ remoteKey, exam, subject }) {
    if (!remoteKey) return;
    for (const [intent, pending] of account.creations) {
      if (pending?.key === remoteKey && pending.exam === exam && pending.subject === subject) account.creations.delete(intent);
    }
  }

  register('start', async (args) => {
    const { subject, kind, page, key, access } = folder(args);
    const { exam } = access;
    const item = required(account.catalogs.get(key)?.get(token(args.id)), '目录已变化，请刷新后重新选题。');
    required(!item.missingResumeKey, '粉笔未提供未交卷题单的续卷标识，请在粉笔官网继续原卷。');
    required(!item.blockedResume, '该题单已有未交卷原卷，请从本机草稿或粉笔官网继续作答。');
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
    if (kind === 'history' && item.submitted) {
      attempt.remoteKey = item.remoteKey;
      attempt.phase = 'submitted';
      clearCreations(attempt);
      await getResult(remote, attempt, persist);
    } else if (kind === 'paper' && subject === 'shenlun') {
      required(item.remoteKey && item.checkId, '粉笔未提供这份申论试卷的访问参数。');
      ({ questions: attempt.questions, materials: attempt.materials } = await loadDocument(remote, subject, item.remoteKey, 'solutions', { paper: item, exam }));
      attempt.result = resultOf(attempt);
    } else if (subjectConfig(subject).interview) {
      const { questions, ...interview } = await interviewQuestion(remote, subject, item, page);
      attempt.questions = questions;
      required(questions.length, '粉笔没有返回可显示的面试题。');
      const noteContent = [];
      attempt.interview = { ...interview, notes: await interviewNotes(remote, subject, interview.id, noteContent) };
      if (noteContent.some(Boolean)) {
        attempt.noteContent = noteContent;
        attempt.interview.noteContent = noteContent.map((note) => note && ({ rich: note.rich, images: imageView(note.images) }));
      }
      attempt.result = resultOf(attempt);
    } else if (kind === 'mistakes' || kind === 'favorites') {
      attempt.questions = await reviewQuestions(remote, subject, kind, item, page);
      required(attempt.questions.length, '没有取得可重练的题目。');
      const ids = attempt.questions.map(({ reviewId }) => reviewId);
      attempt.review = { item: { id: item.id, ids, count: item.count, pinned: true }, page };
    } else {
      const intent = JSON.stringify([exam ?? null, subject, kind, item.id, requestedCount, yearScope]);
      const pending = account.creations.get(intent);
      const tracked = draftsByOwner.has(account.owner);
      function recovery() {
        const full = account.creations.size >= MAX_PENDING_CREATIONS;
        const notice = full ? '待核对的建卷请求已达上限。' : tracked ? '' : '可刷新目录查看可继续的练习。';
        return notice + '请先在粉笔官网核对原卷。确认需要新卷后，在「账号设置」填写 Cookie 并点击「保存账号」重新连接' +
          (full || requestedCount === null ? '。' : '，或更改题量再试。');
      }
      if (!item.remoteKey && (pending === null || pending?.blocked)) {
        throw new StudyError('CREATE_UNKNOWN', '上次建卷状态未确认。' + recovery());
      }
      const originalKey = item.remoteKey || pending?.key;
      const active = draftsByOwner.get(account.owner);
      if (originalKey && active?.remoteKey === originalKey && active.subject === subject && active.exam === exam) {
        const view = await openDraft(active);
        clearCreations(active);
        return view;
      }
      if (item.startMode === 'resume' && tracked) {
        throw new StudyError('ATTEMPT_GONE', '这份原卷已不在本机草稿中，请返回目录。');
      }
      if (!originalKey && account.creations.size >= MAX_PENDING_CREATIONS) {
        throw new StudyError('CREATE_UNKNOWN', recovery());
      }
      try {
        attempt.remoteKey = originalKey || await createExercise(remote, subject, kind, item, { count: requestedCount, yearScope, exam });
      } catch (error) {
        if (error.code !== 'CREATE_UNKNOWN') throw error;
        account.creations.set(intent, null);
        throw new StudyError('CREATE_UNKNOWN', error.message + recovery());
      }
      if (!originalKey) account.creations.set(intent, { key: attempt.remoteKey, subject, exam });
      let document;
      try { document = await loadDocument(remote, subject, attempt.remoteKey, 'questions', { exam }); }
      catch (error) {
        if (!item.remoteKey && ['CONFLICT', 'BAD_REQUEST', 'HTTP_ERROR', 'FORBIDDEN', 'DRAFT_CHANGED', 'SUBMISSION_UNKNOWN'].includes(error.code)) {
          account.creations.get(intent).blocked = true;
          throw new StudyError(error.code, error.message + recovery(), error.request);
        }
        throw error;
      }
      if (document.submitted) {
        attempt.phase = 'submitted';
        clearCreations(attempt);
        await getResult(remote, attempt, persist);
        keepRecent(account.reports, attempt.id, attempt, 4);
        return attempt.result;
      }
      const { questions, data } = document;
      initialData = data;
      attempt.ancientExerciseId = data.ancientExerciseId;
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
    // A review solution can include an answer from an earlier exercise.
    const answers = attempt.review ? attempt.questions.map(() => null)
      : validateAnswers(attempt.questions, attempt.questions.map(({ chosen }) => chosen));
    rememberDraft(attempt, answers, 0, initialPractice(attempt.questions, initialData));
    const view = draftView(attempt);
    const reply = sidebarReply({ ok: true, data: view });
    if (!reply) throw new StudyError('BAD_RESPONSE', '本卷内容过长，无法在侧栏显示。原有作答已保留。');
    stopActivity(draftsByOwner.get(account.owner));
    await persist(attempt);
    draftsByOwner.set(account.owner, attempt);
    clearCreations(attempt);
    return { [prepared]: reply };
  });

  function draftProgress(local) {
    return { count: local.ids.length, answered: local.answers.filter((answer) => answer !== null).length };
  }

  function draftView({ id, title, countNotice, questions, local, phase: state, rejected, submitRejection, examLabel, result }) {
    const questionIndex = rejected?.keys().next().value;
    const rejection = Number.isInteger(questionIndex) ? { index: questionIndex, answer: JSON.stringify(rejected.get(questionIndex)) } : null;
    return {
      id, title, countNotice, examLabel, cursor: local.cursor, revision: local.revision ?? 0,
      ...draftProgress(local), state: result ? 'submitted' : state, practice: local.practice,
      rejection, submitBlocked: Boolean(submitRejection), activityWarning: activityNotice(local),
      conflicts: (local?.conflicts ?? []).map((index) => ({ index, local: local.answers[index], remote: local.baseline[index] })),
      questions: questions.map((question, index) => ({ ...questionView(question),
        selected: local ? local.answers[index] : question.chosen })),
    };
  }

  async function attemptRemote(attempt, session = account) {
    if (!attempt.exam) return session.remote;
    const pref = targetPreference({ id: attempt.exam, trail: attempt.examTrail ?? [], subject: attempt.subject });
    if (!pref) throw new StudyError('DRAFT_CHANGED', '原卷的考试归属无法识别，作答仍保留。');
    const cached = session.access.get(pref.id);
    const exam = cached?.hasCourses ? cached : await session.directory.restore(pref);
    if (!exam?.courses.some(({ id }) => id === attempt.subject)) {
      throw new StudyError('FORBIDDEN', '当前无法核对原卷的考试与科目。原作答已保留，请切回原题库重试。');
    }
    session.access.set(exam.id, exam);
    return scopedRemote(session.remote, exam.id);
  }

  async function openDraft(attempt) {
    const remote = await attemptRemote(attempt);
    if (attempt.phase === 'draft' && (!attempt.review || !attempt.questions.length)) {
      await refreshDraft(remote, attempt, persist);
    }
    return draftView(attempt);
  }

  register('drafts', () => {
    const draft = draftsByOwner.get(account.owner);
    if (!draft) return [];
    const { id, title, examLabel, local, phase: state } = draft;
    return [{ id, title, examLabel, state: draft.result ? 'submitted' : state, ...draftProgress(local) }];
  });
  register('openDraft', (args) => openDraft(findAttempt(args, { draftOnly: true })));
  register('saveDraft', async (args) => {
    const attempt = findAttempt(args, { draftOnly: true });
    if (attempt.phase !== 'draft' || attempt.result) return null;
    required(attempt.questions.length, '请先打开原卷再保存作答。');
    const { local } = attempt;
    // A lost response may be retried after the user has typed more. Return the
    // receipt only for the immediately preceding, identical successful save.
    const signature = args.revision === undefined ? null : JSON.stringify(args);
    if (signature && args.revision + 1 === local.revision && attempt.lastSave === signature) {
      return { revision: local.revision };
    }
    checkRevision(local, args);
    const answers = validateAnswers(attempt.questions, args.answers, { previous: local.answers });
    if (local.conflicts?.some((index) => !sameAnswer(local.answers[index], answers[index]))) throw draftConflict();
    rememberDraft(attempt, answers, args.index, args.practice, args.revision);
    const settle = args.leaving === true || attempt.local.cursor !== local.cursor || attempt.local.practice.paused;
    try { await saveProgress(account.remote, attempt, persist, settle); }
    catch (error) { attempt.local = local; throw error; }
    attempt.lastSave = signature;
    return { revision: attempt.local.revision ?? 0 };
  });
  register('resolveConflict', async (args) => {
    const attempt = findAttempt(args, { draftOnly: true });
    const { local } = attempt;
    const { index, choice, remote } = args;
    if (args.revision !== undefined) checkRevision(local, args);
    if (attempt.phase !== 'draft' || !attempt.questions.length || !local.conflicts?.includes(index) ||
        !['local', 'remote'].includes(choice) || !sameAnswer(remote, local.baseline[index])) {
      throw new StudyError('INPUT', '这道题的作答状态已变化，请重新打开原卷核对。');
    }
    const answers = local.answers.slice();
    if (choice === 'remote') answers[index] = local.baseline[index];
    const next = { ...local, answers, revision: (local.revision ?? 0) + 1,
      conflicts: local.conflicts.filter((entry) => entry !== index) };
    await persist({ ...attempt, local: next });
    attempt.local = next;
    return draftView(attempt);
  });

  async function archive(attempt) {
    if (attempt.kind === 'mistakes') await removeCorrect(await attemptRemote(attempt), attempt, checkReviewLogin);
    keepRecent(account.reports, attempt.id, attempt, 4);
    clearCreations(attempt);
    if (draftsByOwner.get(account.owner) === attempt) {
      draftsByOwner.set(account.owner, null);
      await persist().catch(() => {});
    }
  }

  async function deliverReport(attempt, result) {
    const reply = { ok: true, data: result };
    if (draftsByOwner.get(account.owner) !== attempt) return result;
    // Reserve space for the removal count and any login/removal warning. If
    // the report needs chunks, wait for receipt before modifying the notebook.
    const preflight = attempt.kind === 'mistakes' ? { ...reply, reserve: ' '.repeat(1024) } : reply;
    const direct = sidebarReply(preflight);
    if (!direct) return { [prepared]: transferReply(reply, attempt) };
    await archive(attempt);
    return preflight === reply ? { [prepared]: direct } : result;
  }

  async function readTransfer({ transferId, part, commit }) {
    const entry = account.transfers.get(transferId);
    const gone = () => new StudyError('TRANSFER_GONE', '本次读取已过期，请重新打开原卷或解析。');
    if (!entry) throw gone();
    const { json, parts, attempt, read } = entry;
    if (commit === true) {
      if (entry.receipt) return entry.receipt;
      required(attempt && read.size === parts, '请先读取完整解析。');
      if (draftsByOwner.get(account.owner) !== attempt && account.reports.get(attempt.id) !== attempt) throw gone();
      await archive(attempt);
      const { review, warning, accountPhase } = attempt.result;
      entry.receipt = { ...(review && { review }), ...(warning && { warning }), ...(accountPhase && { accountPhase }) };
      return entry.receipt;
    }
    required(Number.isInteger(part) && part >= 0 && part < parts, '分片序号无效。');
    read.add(part);
    return json.slice(part * CHUNK_LENGTH, (part + 1) * CHUNK_LENGTH);
  }

  register('submit', async (args) => {
    const started = performance.now();
    const attempt = findAttempt(args);
    return deliverReport(attempt, await submit(await attemptRemote(attempt), attempt, args, persist, started));
  });
  register('analysis', async (args) => {
    if (args.transferId !== undefined) return readTransfer(args);
    const attempt = findAttempt(args);
    const remote = await attemptRemote(attempt);
    if (attempt.phase === 'draft' && !attempt.result) {
      if (!attempt.questions.length) await refreshDraft(remote, attempt, persist);
      if (attempt.phase === 'draft') checkRevision(attempt.local, args);
    }
    return deliverReport(attempt, await getResult(remote, attempt, persist));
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
  // Inline reads must not hold the draft/write lock during a network request.
  enso.renderer.handle('image', async (input) => {
    await initialize();
    if (stale(input)) return changed();
    const session = account;
    if (!session || phase !== 'connected') return { ok: false, code: 'NOT_CONFIGURED', message: '请先登录。' };
    if (session.imageReads >= 4) return { ok: false, code: 'BUSY', message: '正在加载题图，请稍后再试。' };
    const args = object(input);
    const unavailable = { ok: false, code: 'INPUT', message: '当前内容没有此题图。' };
    session.imageReads++;
    try {
      const attempt = findAttempt(args);
      const image = attemptImage(attempt, args);
      if (!image) return unavailable;
      const current = () => session === account && phase === 'connected' &&
        (draftsByOwner.get(session.owner) === attempt || session.reports.get(attempt.id) === attempt) &&
        attemptImage(attempt, args) === image;
      const remote = await attemptRemote(attempt, session);
      if (!current()) return unavailable;
      const data = await remote.image(image.address);
      return current() ? { ok: true, data } : unavailable;
    } catch (error) {
      if (session !== account || phase !== 'connected') return unavailable;
      if (error instanceof StudyError) return { ok: false, code: error.code, message: error.message };
      return { ok: false, code: 'STUDY_ERROR', message: '暂时无法读取题图。' };
    } finally {
      session.imageReads--;
    }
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
