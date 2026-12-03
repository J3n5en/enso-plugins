import { array, NOW, object, StudyError, token } from './fenbi.mjs';
import { plain } from './questions.mjs';

const BASE = '/activity/userexamcategory/';
const MAX_DEPTH = 8;

function examId(value) {
  const id = token(value);
  return /^[1-9]\d{0,30}$/.test(id) ? id : '';
}

function label(value) {
  return plain(value).slice(0, 80);
}

function payload(response) {
  return Object.hasOwn(object(response), 'data') ? response.data : response;
}

export function targetPreference(value) {
  const { id, trail, subject } = object(value);
  if (!examId(id) || !token(subject) || !Array.isArray(trail) || trail.length > MAX_DEPTH ||
      trail.some((node) => !examId(node)) || (trail.length && trail.at(-1) !== id)) return null;
  return { id, trail, subject };
}

export function examDirectory(remote, supported) {
  const nodes = new Map();
  const levels = new Map();
  let favorites;

  function read(action, query) {
    return remote.api(BASE + action, { ...NOW, noCacheTag: Date.now(), ...query }).then(payload);
  }

  function normalize(raw, parent) {
    const row = object(raw);
    const id = examId(row.examCategoryId);
    const path = array(row.path).slice(0, MAX_DEPTH).map(label).filter(Boolean);
    const name = label(row.name) || path.at(-1);
    if (!id || !name) return null;
    const courses = new Map();
    for (const course of array(row.courses).slice(0, 100)) {
      const prefix = token(course?.prefix);
      if (supported(prefix) && !courses.has(prefix)) courses.set(prefix, { id: prefix, title: label(course.name) });
    }
    return {
      id, name, path: path.length ? path : [...(parent?.path ?? []), name],
      trail: parent ? [...parent.trail, id] : [], courses: [...courses.values()],
      courseList: Array.isArray(row.courses),
      defaultSubject: token(object(row.currentCourse).prefix),
      children: Array.isArray(row.children) ? row.children : null,
    };
  }

  async function selected() {
    if (!favorites) {
      const data = await read('getUserSelectedList');
      const record = object(data);
      const rows = Array.isArray(data) ? data : Array.isArray(record.favoriteList) || Object.hasOwn(record, 'currentFavorite')
        ? [record.currentFavorite, ...array(record.favoriteList)] : null;
      if (!rows) throw new StudyError('BAD_RESPONSE', '粉笔返回的已选考试列表无法识别。');
      favorites = new Map();
      for (const row of rows.slice(0, 100)) {
        const exam = normalize(row);
        if (!exam) continue;
        const previous = favorites.get(exam.id);
        if (!previous || (!previous.courseList && exam.courseList)) favorites.set(exam.id, exam);
      }
    }
    return favorites;
  }

  async function withCourses(exam) {
    if (exam.courseList) return exam;
    const saved = (await selected()).get(exam.id);
    return saved?.courseList ? { ...exam, courses: saved.courses, courseList: true, defaultSubject: saved.defaultSubject } : exam;
  }

  async function current() {
    favorites = undefined;
    const raw = await read('getCurrent');
    if (raw === null) {
      const exams = await selected();
      return exams.values().next().value ?? null;
    }
    const exam = normalize(raw);
    if (!exam) throw new StudyError('BAD_RESPONSE', '粉笔未返回有效的当前考试。');
    return withCourses(exam);
  }

  async function children(parentId, reload = false) {
    if (!reload && levels.has(parentId)) return levels.get(parentId);
    const parent = parentId === '0' ? null : nodes.get(parentId);
    if (parentId !== '0' && !parent) throw new StudyError('INPUT', '请从已读取的考试目录逐级选择。');
    if (parent?.trail.length >= MAX_DEPTH) return [];
    const embedded = parent?.children?.length ? parent.children : null;
    const rows = embedded ?? await read('listByParent', { parentId });
    if (!Array.isArray(rows)) throw new StudyError('BAD_RESPONSE', '粉笔返回的考试目录格式无法识别。');
    const entries = new Map();
    for (const row of rows.slice(0, 512)) {
      const exam = normalize(row, parent ?? { path: [], trail: [] });
      if (!exam || exam.trail.slice(0, -1).includes(exam.id) || entries.has(exam.id)) continue;
      entries.set(exam.id, exam);
      nodes.set(exam.id, exam);
    }
    const options = [...entries.values()].map(({ id, name }) => ({ id, title: name }));
    levels.set(parentId, options);
    return options;
  }

  async function inspect(id) {
    const exam = nodes.get(id);
    if (!exam) throw new StudyError('INPUT', '请从已读取的考试目录选择。');
    const next = exam.children?.length || (!exam.courseList && (!exam.children || exam.trail.length === 1))
      ? await children(id) : [];
    return { next, exam: next.length ? null : await withCourses(exam) };
  }

  async function restore(pref) {
    let parent = '0';
    if (!pref.trail.length) return (await selected()).get(pref.id) ?? null;
    for (const id of pref.trail) {
      if (!(await children(parent)).some((choice) => choice.id === id)) return null;
      parent = id;
    }
    return (await inspect(parent)).exam;
  }

  return { current, children, inspect, restore };
}

export function scopedRemote(remote, id) {
  if (!id) return remote;
  const scope = (query) => ({ ...query, examcatid: id });
  return {
    ...remote,
    api: (path, query, options) => remote.api(path, /^\/(?:api|combine)\//.test(path) ? scope(query) : query, options),
    document: (envelope, field, query) => remote.document(envelope, field, scope(query)),
    exerciseWrites: (data, query) => remote.exerciseWrites(data, scope(query)),
  };
}
