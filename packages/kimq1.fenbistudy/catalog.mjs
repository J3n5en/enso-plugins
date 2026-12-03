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

export function list(value, fields, depth = 0) {
  if (Array.isArray(value)) return value;
  if (depth >= 5) return null;
  const entry = object(value);
  for (const field of fields) {
    if (entry[field] === undefined) continue;
    const result = list(entry[field], fields, depth + 1);
    if (result) return result;
  }
  return null;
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
  const text = token(value);
  if (text) return text.split(',').map(token).filter(Boolean);
  const entry = object(value);
  return [...new Set(['questionIds', 'ids', 'globalIds', 'questionId', 'globalId', 'id', 'records', 'rows', 'items', 'list',
    'result', 'values', 'questions', 'data', 'datas'].flatMap((field) =>
    entry[field] === undefined ? [] : recordIds(entry[field], depth + 1)))];
}

function tree(raw, review = false, depth = 0, questionTypes = false) {
  if (depth >= 8) return [];
  return array(raw).slice(0, 1000).flatMap((item) => {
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

export function catalogView({ id, title, children, count, startMode, answered }) {
  return { id, title, children: array(children).map(catalogView), count: count ?? null,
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

export async function loadSubjects(remote) {
  const results = await Promise.allSettled(['xingce', 'sydw'].map((courseSetPrefix) =>
    remote.api(quizPath('getCourseSetFavoriteQuiz'), { courseSetPrefix, ...NOW }).then((value) => {
      const info = object(value?.data ?? value);
      if (!Array.isArray(info.courseVOList)) throw new StudyError('BAD_RESPONSE', '粉笔未返回账号的已选科目。');
      return { info, courseSetPrefix };
    })));
  const expired = results.find((result) => result.status === 'rejected' && result.reason.code === 'AUTH_REQUIRED');
  if (expired) throw expired.reason;
  const catalogs = results.filter((result) => result.status === 'fulfilled');
  if (!catalogs.length) throw results[0].reason;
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
    const id = token(row.id ?? row.paperId);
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
    const items = requireList(payload, ['datas', 'list', 'data']).flatMap((item) => {
      const row = object(item);
      const id = token(row.id);
      const remoteKey = token(row.key);
      const origin = token(row.examCategoryId ?? row.examcatid);
      if (!id || !remoteKey || Number(row.status) !== 1 || (access.exam && origin && origin !== access.exam)) return [];
      return [{ id, remoteKey, title: plain(object(row.sheet).name) || '练习记录', count: integer(row.questionCount) }];
    });
    return { items, nextPage: null };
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
    const resumeKey = token(pending.combineKey);
    if (resumeKey && recordIds(pending.keypointIds).length) {
      const count = integer(pending.questionCount ?? object(pending.sheet).questionCount);
      items.unshift({ id: 'resume', title: '继续上次练习', remoteKey: resumeKey, startMode: 'resume',
        count: count > 0 ? count : null });
    }
  }
  return { items, nextPage: null, resumeFailure };
}

export async function reviewQuestions(remote, subject, kind, item, page) {
  const collection = kind === 'favorites';
  const offset = (page - 1) * REVIEW_SIZE;
  let ids = item.ids.slice(offset, offset + REVIEW_SIZE);
  if (!ids.length && !collection) {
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
  const solutions = requireList(payload, ['solutions', 'list', 'data', 'datas', 'questions']);
  const document = { solutions, materials: payload?.materials ?? payload?.data?.materials ?? payload?.datas?.materials };
  const order = new Map(ids.map((id, index) => [id, index]));
  const position = (question) => order.get(question.profileId) ?? order.get(question.id) ?? ids.length;
  const questions = normalizeQuestions(document, 'solutions', {}, subject, false, true).filter((question) => position(question) < ids.length);
  questions.sort((a, b) => position(a) - position(b));
  if (collection) for (const question of questions) if (/^\d+$/.test(question.profileId)) question.favorite = true;
  return questions;
}

export async function interviewQuestion(remote, subject, item, page) {
  const ids = recordIds(await remote.api(apiPath(subject, 'giants'), { keypointId: item.id, ...INTERVIEW }));
  const id = ids[page - 1];
  if (!id) throw new StudyError('EMPTY', '这个知识点没有对应的面试题。');
  const payload = await remote.api(apiPath(subject, 'universal/auth/solutions'), { type: 9, questionIds: id, ...INTERVIEW });
  const solutions = requireList(payload, ['solutions', 'list', 'data', 'datas', 'questions']);
  const document = { solutions, materials: payload?.materials ?? payload?.data?.materials ?? payload?.datas?.materials };
  const questions = normalizeQuestions(document, 'solutions', {}, subject, true, true)
    .filter((question) => question.id === id || question.profileId === id);
  return { questions, id, page, total: ids.length, keypointId: item.id, subject };
}
