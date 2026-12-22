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
  let currentExam;

  function resetDirectory() {
    nodes.clear();
    levels.clear();
    favorites = undefined;
    currentExam = undefined;
  }

  function read(action, query) {
    return remote.api(BASE + action, { ...NOW, noCacheTag: Date.now(), ...query }).then(payload);
  }

  function normalize(raw, parent) {
    const row = object(raw);
    const id = examId(row.examCategoryId);
    const path = array(row.path).slice(0, MAX_DEPTH).map(label).filter(Boolean);
    const name = label(row.name) || path.at(-1);
    if (!id) return null;
    const courses = new Map();
    for (const course of array(row.courses).slice(0, 100)) {
      const prefix = token(course?.prefix);
      if (supported(prefix) && !courses.has(prefix)) courses.set(prefix, { id: prefix, title: label(course.name) });
    }
    return {
      id, name, path: path.length ? path : [...(parent?.path ?? []), name],
      trail: parent ? [...parent.trail, id] : [], courses: [...courses.values()],
      courseList: Array.isArray(row.courses), hasCourses: array(row.courses).length > 0,
      defaultSubject: token(object(row.currentCourse).prefix),
      children: Array.isArray(row.children) ? row.children : null,
    };
  }

  function fillCourses(exam, saved) {
    if (exam.hasCourses || !saved?.courseList) return exam;
    return { ...exam, courses: saved.courses, courseList: true, hasCourses: saved.hasCourses,
      defaultSubject: exam.defaultSubject || saved.defaultSubject };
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
        // Some entries only supply a course list. Never use them as a stand-alone target.
        favorites.set(exam.id, previous?.name ? fillCourses(previous, exam) : fillCourses(exam, previous));
      }
    }
    return favorites;
  }

  async function readCurrent() {
    if (currentExam === undefined) {
      const raw = await read('getCurrent');
      const exam = raw === null ? null : normalize(raw);
      if (raw !== null && !exam?.name) throw new StudyError('BAD_RESPONSE', '粉笔未返回有效的当前考试。');
      currentExam = exam;
    }
    return currentExam;
  }

  async function withCourses(exam) {
    // Non-empty lists may intentionally contain only unsupported course variants.
    if (exam.hasCourses) return exam;
    const saved = fillCourses(exam, (await selected()).get(exam.id));
    const active = await readCurrent();
    if (active?.id !== exam.id) return saved;
    if (!saved.hasCourses || !active.hasCourses) return fillCourses(saved, active);
    // Both sources describe this leaf. Keep their intersection in the current exam's order.
    const allowed = new Set(saved.courses.map(({ id }) => id));
    return { ...fillCourses(exam, active), courses: active.courses.filter(({ id }) => allowed.has(id)) };
  }

  async function current() {
    resetDirectory();
    const exam = await readCurrent();
    if (!exam) {
      const exams = await selected();
      return [...exams.values()].find((exam) => exam.name) ?? null;
    }
    return withCourses(exam);
  }

  async function children(parentId, reload = false) {
    if (reload && parentId === '0') resetDirectory();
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
      if (!exam?.name || exam.trail.slice(0, -1).includes(exam.id) || entries.has(exam.id)) continue;
      entries.set(exam.id, exam);
      nodes.set(exam.id, exam);
    }
    const options = [...entries.values()].map(({ id, name }) => ({ id, title: name }));
    levels.set(parentId, options);
    return options;
  }

  async function inspect(id) {
    // A refreshed branch may already contain the requested sibling in its embedded children.
    if (!nodes.has(id) && examId(id)) {
      for (const parent of nodes.values()) {
        if (levels.has(parent.id) || !parent.children?.slice(0, 512).some((row) => examId(row?.examCategoryId) === id)) continue;
        await children(parent.id);
        break;
      }
    }
    const exam = nodes.get(id);
    if (!exam) throw new StudyError('INPUT', '请从已读取的考试目录选择。');
    const next = exam.children?.length || (!exam.courseList && (!exam.children || exam.trail.length === 1))
      ? await children(id) : [];
    return { next, exam: next.length ? null : await withCourses(exam) };
  }

  async function restore(pref) {
    let parent = '0';
    if (!pref.trail.length) {
      const exam = (await selected()).get(pref.id);
      if (exam?.name && exam.hasCourses) return exam;
      const active = await readCurrent();
      if (active?.id === pref.id) return fillCourses(active, exam);
      return exam?.name ? exam : null;
    }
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
