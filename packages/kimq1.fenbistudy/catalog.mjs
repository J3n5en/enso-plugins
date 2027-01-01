import { randomUUID } from 'node:crypto';
import { array, integer, INTERVIEW, NOW, object, OLD, StudyError, token } from './fenbi.mjs';
import { normalizeQuestions, plain } from './questions.mjs';

const FULL = ['practice', 'paper', 'mistakes', 'favorites', 'history'];
const BASIC = ['practice', 'paper', 'history'];
const SICHUAN_SINGLE_ADMISSION = new Map([['syzc', '职测'], ['zhyynl', '综应'], ['sydw', '公基']]);
const SUBJECTS = new Map([
  ['xingce', { title: '行测', modes: FULL, quick: true }],
  ['shenlun', { title: '申论', modes: BASIC, essay: true }],
  ['gazj', { title: '公安专业', modes: BASIC }],
  ['syzc', { title: '事业单位职测', modes: FULL, quick: true }],
  ['sydw', { title: '事业单位公基', modes: FULL, quick: true }],
  ['zhyynl', { title: '综合应用能力', modes: BASIC, course: 'sydw', essay: true }],
  ['gwyms', { title: '公务员面试', modes: ['practice'], interview: true, essay: true }],
  ['sydwms', { title: '事业单位面试', modes: ['practice'], interview: true, essay: true }],
]);

export const apiPath = (subject, path) => `/api/${subject}/${path}`;
export const exercisePath = (action) => `/combine/exercise/${action}`;
export const quizPath = (action) => `/activity/userquiz/${action}`;
export const knownSubject = (value) => SUBJECTS.has(value);
export const subjectConfig = (value) => SUBJECTS.get(value);
export const singleSheetPractice = (subject, kind, access) => subject === 'zhyynl' && kind === 'practice' && Boolean(access.exam);
const PAPER_SIZE = 12;
const REVIEW_SIZE = 10;
const INDEX_ID = /^[1-9]\d{0,30}$/;

function indexedRows(value) {
  if (Array.isArray(value)) return value;
  const rows = [];
  for (const [id, row] of Object.entries(object(value))) {
    if (!INDEX_ID.test(id) || !row || typeof row !== 'object' || Array.isArray(row)) continue;
    // Preserve explicit IDs and keep large index keys as strings.
    rows.push(token(row.id) || token(row.idStr) || token(row.questionId) ? row : { ...row, id });
  }
  return rows.length ? rows : null;
}

export function list(value, fields, depth = 0) {
  if (Array.isArray(value)) return value;
  if (depth >= 5) return null;
  const entry = object(value);
  for (const field of fields) {
    if (entry[field] === undefined) continue;
    const result = list(entry[field], fields, depth + 1);
    if (result) return result;
  }
  return indexedRows(entry);
}

function total(value, depth = 0) {
  if (depth >= 5) return null;
  const entry = object(value);
  for (const field of ['total', 'totalCount', 'totalItem', 'count']) {
    const count = integer(entry[field]);
    if (count !== null && count >= 0) return count;
  }
  for (const field of ['data', 'datas', 'result', 'pagination', 'pageInfo', 'page']) {
    if (!entry[field]) continue;
    const count = total(entry[field], depth + 1);
    if (count !== null) return count;
  }
  return null;
}

export function recordIds(value, depth = 0) {
  if (depth >= 6) return [];
  if (Array.isArray(value)) return [...new Set(value.flatMap((item) => recordIds(item, depth + 1)))];
  if (typeof value === 'string') return value.split(',').map(token).filter(Boolean);
  if (Number.isSafeInteger(value)) return [String(value)];
  const entry = object(value);
  const ids = ['questionIds', 'ids', 'globalIds', 'records', 'rows', 'items', 'list', 'result', 'values', 'questions', 'data', 'datas']
    .flatMap((field) => entry[field] === undefined ? [] : recordIds(entry[field], depth + 1));
  if (ids.length) return [...new Set(ids)];
  const id = token(entry.questionId) || token(entry.id) || token(entry.idStr) || token(entry.globalId);
  return id ? [id] : Object.keys(entry).filter((key) => INDEX_ID.test(key));
}

function tree(raw, review = false, depth = 0, questionTypes = false) {
  if (depth >= 8) return [];
  return (indexedRows(raw) ?? []).slice(0, 1000).flatMap((item) => {
    const entry = object(item);
    const meta = object(entry.labelMeta);
    const sourceId = review ? entry.categoryId ?? entry.keypointId ?? entry.id : entry.id ?? entry.labelId ?? meta.id;
    const id = token(questionTypes && entry.type ? entry.type : sourceId);
    const title = plain(entry.name ?? entry.title ?? entry.labelName ?? meta.name);
    if (!id || !title || (questionTypes && !/^-?(?:0|[1-9]\d{0,30})$/.test(id))) return [];
    const children = tree(entry.childrenLabels ?? entry.children, review, depth + 1, questionTypes);
    const ids = review ? [...new Set([...recordIds(entry.questionIds), ...children.flatMap((child) => child.ids)])] : [];
    const count = integer(entry.wrongCount ?? entry.count ?? meta.paperCount, ids.length || null);
    const answered = !review ? integer(entry.answerCount) : null;
    return [{ id, title, children, ids, count: count !== null && count >= 0 ? count : null,
      ...(answered !== null && answered >= 0 && { answered }) }];
  });
}

export function catalogView({ id, title, children, count, startMode, answered, blockedResume, missingResumeKey }) {
  return { id, title, children: array(children).map(catalogView), count: count ?? null,
    ...((blockedResume || missingResumeKey) && { blockedResume: true }),
    ...(startMode && { startMode }), ...(answered !== undefined && { answered }) };
}

export function catalogIndex(items) {
  const index = new Map();
  function visit(nodes) {
    for (const node of nodes) {
      if (!index.has(node.id)) index.set(node.id, node);
      if (node.children) visit(node.children);
    }
  }
  visit(items);
  return index;
}

function requireList(value, fields) {
  const rows = list(value, fields);
  if (!rows) throw new StudyError('BAD_RESPONSE', '粉笔返回的目录格式无法识别。');
  return rows;
}

export async function loadSubjects(remote, onRestricted) {
  const results = await Promise.allSettled(['xingce', 'sydw'].map((courseSetPrefix) =>
    remote.api(quizPath('getCourseSetFavoriteQuiz'), { courseSetPrefix, ...NOW }).then((value) => {
      const info = object(value?.data ?? value);
      if (!Array.isArray(info.courseVOList)) throw new StudyError('BAD_RESPONSE', '粉笔未返回账号的已选科目。');
      return { info, courseSetPrefix };
    })));
  const expired = results.find((result) => result.status === 'rejected' && result.reason.code === 'AUTH_REQUIRED');
  const catalogs = results.filter((result) => result.status === 'fulfilled');
  if (!catalogs.length) throw expired?.reason ?? results[0].reason;
  if (expired) {
    if (!onRestricted) throw expired.reason;
    await onRestricted(expired.reason);
  }
  const available = new Map();
  for (const { value: { info, courseSetPrefix } } of catalogs) {
    const current = token(object(info.currentQuizVO).quizId);
    const region = plain(array(info.favoriteQuizVO).find((item) => token(object(item).id) === current)?.name);
    const prefixes = info.courseVOList.map((item) => token(object(item).prefix));
    if (current === '1231') prefixes.push('gazj');
    for (const prefix of prefixes) {
      const config = SUBJECTS.get(prefix);
      if (!config) continue;
      const sichuanSingleAdmission = courseSetPrefix === 'sydw' &&
        /^四川\s*[·・]\s*单招$/.test(region) && SICHUAN_SINGLE_ADMISSION.has(prefix);
      available.set(prefix, {
        id: prefix,
        title: sichuanSingleAdmission ? SICHUAN_SINGLE_ADMISSION.get(prefix)
          : region ? config.title + ' · ' + region : config.title,
        modes: sichuanSingleAdmission && prefix === 'zhyynl' ? ['practice'] : config.modes,
        courseSetPrefix: sichuanSingleAdmission || prefix === 'syzc' ? 'sydw' : prefix,
        ...(sichuanSingleAdmission && { sichuanSingleAdmission: true, region }),
      });
    }
  }
  const ids = [...SUBJECTS.keys()].filter((id) => available.has(id));
  const sichuan = [...SICHUAN_SINGLE_ADMISSION.keys()].filter((id) => available.get(id)?.sichuanSingleAdmission);
  return ids.map((id) => available.get(available.get(id).sichuanSingleAdmission ? sichuan.shift() : id));
}

async function withFallback(remote, primary, fallback, query) {
  try {
    return await remote.api(primary, query);
  } catch (error) {
    if (!['HTTP_ERROR', 'BAD_RESPONSE', 'REJECTED'].includes(error.code)) throw error;
    return remote.api(fallback, query);
  }
}

async function papers(remote, subject, page, labelId, exam, scoped) {
  const course = SUBJECTS.get(subject).course ?? subject;
  const essay = subject === 'shenlun';
  const params = { toPage: page - 1, pageSize: PAPER_SIZE, labelId: labelId || (essay ? '0' : '') };
  const paperPrefix = apiPath(course, 'papers/');
  const labelPrefix = apiPath(course, 'subLabels');
  const extra = essay ? { ...NOW, examcatid: exam } : {};
  const [rawLabels, payload] = await Promise.all([
    essay || scoped ? remote.api(`${labelPrefix}/v2`, { ...NOW, ...extra }) : withFallback(remote, labelPrefix, `${labelPrefix}/v2`, NOW),
    essay ? remote.api(`${paperPrefix}${params.labelId === '0' ? 'recommend' : 'v2'}`, { ...params, ...extra })
      : scoped ? remote.api(`${paperPrefix}v2`, params) : withFallback(remote, paperPrefix, `${paperPrefix}v2`, params),
  ]);
  const labels = tree(requireList(rawLabels, ['labels', 'list', 'data', 'datas', 'childrenLabels']));
  if (essay) {
    const recommended = labels.findIndex(({ id }) => id === '0');
    if (recommended >= 0) labels.splice(recommended, 1);
  }
  labels.unshift({ id: essay ? '0' : '', title: essay ? '推荐' : '全部', children: [] });
  const rows = requireList(payload, ['list', 'papers', 'rows', 'data', 'datas', 'result']);
  const items = rows.flatMap((item) => {
    const row = object(item);
    const id = essay ? token(row.id) || token(row.paperId) : token(row.paperId) || token(row.id);
    const title = plain((essay ? row.content : row.name) || row.name || row.title || row.paperName || row.sheetName);
    if (!id || !title) return [];
    return [{ id, title, count: integer(row.questionCount ?? row.count),
      exam, remoteKey: essay ? token(row.combineKey) : '', checkId: essay ? token(row.encodeCheckInfo) : '' }];
  });
  const count = total(payload);
  return { items, labels, nextPage: (count === null ? rows.length >= PAPER_SIZE : page * PAPER_SIZE < count) ? page + 1 : null };
}


async function singleSheets(remote, subject, page, labelId) {
  const menu = await remote.api(apiPath(subject, 'categories/home'), { filter: 'single', ...OLD });
  const labels = tree(requireList(menu, ['data', 'baseKeypointVOS']), false, 0, true);
  const category = labelId || labels[0]?.id || '';
  if (!category) return { items: [], labels, labelId: '', nextPage: null };
  if (!catalogIndex(labels).has(category)) throw new StudyError('INPUT', '请选择当前目录中的综应分类。');

  const payload = await remote.api(apiPath(subject, 'etRuleQuestion/question-list'), { questionType: category, toPage: page - 1, ...OLD });
  const items = requireList(payload, ['list', 'data']).flatMap((entry) => {
    const row = object(entry);
    const id = token(row.id || row.sheetId);
    const title = plain(row.content || row.name || row.paperName || row.sheetName);
    if (!/^[1-9]\d{0,30}$/.test(id) || !title) return [];
    const exercise = object(row.exercise);
    const exerciseId = token(exercise.id ?? row.exerciseId);
    const unfinished = exerciseId && exerciseId !== '0' && integer(exercise.status ?? row.status) !== 1;
    const remoteKey = unfinished ? token(exercise.key ?? row.exerciseKey ?? row.key) : '';
    return [{ id, title, startMode: remoteKey ? 'resume' : 'sheet', remoteKey, count: integer(row.questionCount),
      missingResumeKey: unfinished && !remoteKey }];
  });
  const pageInfo = object(object(payload?.data ?? payload).pageInfo);
  const size = integer(pageInfo.pageSize, 0);
  const nextPage = size > 0 && page * size < integer(pageInfo.totalItem, 0) ? page + 1 : null;
  return { items, labels, labelId: category, nextPage };
}

function matchesExam(row, exam) {
  const origin = token(row.examCategoryId ?? row.examcatid);
  return !exam || !origin || origin === exam;
}

function historyItems(payload, exam) {
  const records = new Map();
  const ids = new Set();
  for (const item of requireList(payload, ['datas', 'list', 'data'])) {
    const row = object(item);
    const remoteKey = token(row.key);
    const status = integer(row.status);
    if (!remoteKey || (status !== 0 && status !== 1) || !matchesExam(row, exam)) continue;
    // A submitted entry supersedes an older unfinished copy of the same exercise.
    if (records.has(remoteKey) && (records.get(remoteKey).submitted || status === 0)) continue;
    const submitted = status === 1;
    const sourceId = token(row.id);
    const id = sourceId && sourceId !== remoteKey && !ids.has(sourceId) ? sourceId : randomUUID();
    ids.add(id);
    const sheet = object(row.sheet);
    records.set(remoteKey, { id, remoteKey, submitted, ...(!submitted && { startMode: 'resume' }),
      title: plain(sheet.name) || '练习记录', count: integer(row.questionCount ?? sheet.questionCount) });
  }
  return [...records.values()];
}

export async function browse(remote, subject, kind, page, labelId, access = {}) {
  if (singleSheetPractice(subject, kind, access)) return singleSheets(remote, subject, page, labelId);
  const config = SUBJECTS.get(subject);
  const course = config.course ?? subject;
  if (kind === 'paper') {
    const exam = access.exam || (subject === 'shenlun'
      ? token(object(object(await remote.api('/activity/userexamcategory/getCurrent', NOW)).data).examCategoryId) : '');
    if (subject === 'shenlun' && !exam) throw new StudyError('NO_REGION', '请先在粉笔官网选择申论考试地区。');
    return papers(remote, subject, page, labelId, exam, Boolean(access.exam));
  }
  if (kind === 'history') {
    const payload = await remote.api(apiPath(course, 'category-exercises'), { cursor: 0, count: 30, categoryId: 4, ...OLD });
    return { items: historyItems(payload, access.exam), nextPage: null };
  }
  if (kind === 'mistakes' || kind === 'favorites') {
    const path = kind === 'mistakes' ? 'errors/keypoint-tree' : 'collects/keypoint-tree';
    const value = await remote.api(apiPath(subject, path), { timeRange: 0, order: 'desc', ...NOW });
    const items = tree(requireList(value, ['data', 'datas', 'keypointTree', 'list', 'children']), true);
    return { items, nextPage: null };
  }
  const path = subject === 'shenlun' ? 'pdpg/categories' : subject === 'zhyynl' ? 'etRuleQuestion/categories' : 'categories';
  const query = config.interview ? { filter: 'giant', ...NOW } : { filter: path === 'categories' ? 'keypoint' : '', ...OLD };
  const value = await remote.api(apiPath(subject, path), query);
  const items = tree(requireList(value, ['categories', 'list', 'data', 'datas']));
  if (config.quick) items.unshift(
    { id: 'quick', title: '快速练习', startMode: 'quick' },
    { id: 'smart', title: '智能组卷', startMode: 'smart' },
  );
  let resumeFailure;
  if (!config.interview && !((access.exam || access.sichuanSingleAdmission) && subject === 'zhyynl')) {
    let response;
    try { response = await remote.api(apiPath(course, 'category-exercises-unfinished'), OLD); }
    catch (error) { resumeFailure = error; }
    const pending = object(response?.data ?? response);
    const resumeKey = token(pending.combineKey) || token(pending.key);
    if (resumeKey && matchesExam(pending, access.exam) && (pending.status === undefined || integer(pending.status) === 0)) {
      const count = integer(pending.questionCount ?? object(pending.sheet).questionCount);
      items.unshift({ id: 'resume', title: '继续上次练习', remoteKey: resumeKey, startMode: 'resume',
        count: count > 0 ? count : null });
    }
  }
  return { items, nextPage: null, resumeFailure };
}

export function matchesInterview(row, { id, subject }, grouped = true) {
  const prefix = token(row?.tikuPrefix ?? row?.tiku_prefix);
  const question = token(row?.tikuId ?? row?.tiku_id ?? row?.questionId ?? row?.question_id);
  return (!prefix || prefix === subject) && (question ? question === id : grouped);
}

function solutionDocument(payload, interview) {
  const solutions = requireList(payload, ['solutions', 'list', 'data', 'datas', 'questions']);
  const source = payload?.materials ?? payload?.data?.materials ?? payload?.datas?.materials;
  const materials = (indexedRows(source) ?? []).map((row) => {
    // Keep original positions for materialIndexes, even when this material belongs to another question.
    if (interview && !matchesInterview(row, interview)) return null;
    if (!Array.isArray(source) && !token(row.globalId)) return { ...row, globalId: row.id };
    return row;
  });
  return { solutions: interview ? solutions.filter((row) => matchesInterview(row, interview)) : solutions, materials };
}

export async function reviewQuestions(remote, subject, kind, item, page, savedIds) {
  const collection = kind === 'favorites';
  // Pinned drafts store only the requested page. Older records contain the entire directory or no IDs.
  const pinned = item.pinned === true;
  const offset = pinned ? 0 : (page - 1) * REVIEW_SIZE;
  let ids = item.ids.slice(offset, offset + REVIEW_SIZE);
  // Older drafts could pin one profile ID twice. The saved answer sheet still
  // carries the distinct question IDs, which refreshDraft checks after loading.
  if (pinned && savedIds?.length === ids.length && new Set(ids).size < ids.length) ids = savedIds;
  if (!ids.length && !collection && !pinned) {
    const payload = await remote.api(apiPath(subject, 'questionIds'), {
      type: 'errors', categoryId: item.id, offset, limit: REVIEW_SIZE, order: 'desc', timeRange: 0, ...NOW,
    });
    ids = recordIds(payload);
    if (ids.length > REVIEW_SIZE) ids = ids.slice(offset, offset + REVIEW_SIZE);
  }
  if (!ids.length) throw new StudyError('EMPTY', '这一页没有可重练的题目，请返回目录刷新。');
  const payload = await remote.api(apiPath(subject, 'universal/auth/solutions'), {
    type: collection ? 2 : 1, questionIds: ids.join(','), ...NOW,
  });
  const document = solutionDocument(payload);
  // Filter before normalization so another subject cannot shadow a local ID.
  document.solutions = document.solutions.filter((row) => {
    const prefix = token(row?.tikuPrefix ?? row?.tiku_prefix);
    return !prefix || prefix === subject;
  });
  const requested = new Set(ids);
  const matched = new Map();
  // Prefer global IDs. If another row needs that slot, move its occupant to
  // an alternate ID only when all rows can still have distinct request IDs.
  function assign(question, seen) {
    for (const id of [question.id, question.profileId]) {
      if (!requested.has(id) || seen.has(id)) continue;
      seen.add(id);
      const other = matched.get(id);
      if (!other || assign(other, seen)) {
        matched.set(id, question);
        return true;
      }
    }
    return false;
  }
  for (const question of normalizeQuestions(document, 'solutions', {}, subject, false, true)) {
    if (!requested.has(question.id) && !requested.has(question.profileId)) continue;
    if (!assign(question, new Set())) {
      throw new StudyError('DRAFT_CHANGED', '重练题号对应多道题，请刷新目录后重试。');
    }
    if (collection && /^\d+$/.test(question.profileId)) question.favorite = true;
  }
  return [...requested].flatMap((reviewId) => {
    const question = matched.get(reviewId);
    return question ? [{ ...question, reviewId }] : [];
  });
}

export async function interviewQuestion(remote, subject, item, page) {
  const ids = recordIds(await remote.api(apiPath(subject, 'giants'), { keypointId: item.id, ...INTERVIEW }));
  const id = ids[page - 1];
  if (!id) throw new StudyError('EMPTY', '这个知识点没有对应的面试题。');
  const payload = await remote.api(apiPath(subject, 'universal/auth/solutions'), { type: 9, questionIds: id, ...INTERVIEW });
  const document = solutionDocument(payload, { id, subject });
  const questions = normalizeQuestions(document, 'solutions', {}, subject, true, true)
    .filter((question) => question.id === id || question.profileId === id);
  return { questions, id, page, total: ids.length, keypointId: item.id, subject };
}
