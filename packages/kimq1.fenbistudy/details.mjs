import { apiPath, exercisePath, list, subjectConfig } from './catalog.mjs';
import { array, integer, INTERVIEW, NOW, object, token } from './fenbi.mjs';
import { addStats, plain } from './questions.mjs';

export async function readOptional(remote, path, query) {
  try { return await remote.api(path, query); }
  catch { return null; }
}

export async function exerciseDetails(remote, attempt, data) {
  const { subject, remoteKey, questions } = attempt;
  const requestKey = token(object(data.switchVO).requestKey);
  const [report, meta] = await Promise.all([
    readOptional(remote, exercisePath('getReport'), { format: 'html', no_toast: 1, key: remoteKey, routecs: subject, ...NOW }),
    requestKey && !subjectConfig(subject).essay
      ? readOptional(remote, '/combine/question/getMeta', { requestKey, routecs: subject, ...NOW }) : null,
  ]);
  const envelope = object(report);
  const subReports = array(object(envelope.data ?? envelope).subReports).map(object);
  const difficulty = subReports.find((row) => integer(row.type) === 0)?.difficulty ?? object(data.sheet).difficulty;
  const courses = subReports.filter((row) => integer(row.type) === 1).flatMap(({ courseReports }) => array(courseReports))
    .flatMap((course, index) => {
      const seconds = integer(object(object(course).courseStat).elapseTime);
      return seconds !== null && seconds >= 0 ? [{ index: index + 1, seconds }] : [];
    }).slice(0, 30);
  const elapsed = courses.reduce((sum, { seconds }) => sum + seconds, 0);
  attempt.reportInfo = {
    difficulty: Number.isFinite(difficulty) && difficulty >= 0 ? difficulty : null,
    courses, elapsedSeconds: courses.length && Number.isSafeInteger(elapsed) ? elapsed : null,
  };
  const byId = object(object(meta).data);
  for (const question of questions) {
    if (question.globalId && Object.hasOwn(byId, question.globalId)) addStats(question, byId[question.globalId]);
  }
}

export async function reviewDetails(remote, { subject, questions }) {
  const ids = [...new Set(questions.map(({ profileId }) => profileId).filter((id) => /^\d+$/.test(id)))];
  if (!ids.length) return;
  const response = await readOptional(remote, apiPath(subject, 'question/meta'), { ids: ids.join(','), ...NOW });
  const rows = list(response, ['data', 'datas', 'list', 'metas']) ?? [];
  const byId = new Map(rows.map((record) => [token(object(record).id), record]));
  for (const question of questions) {
    if (byId.has(question.profileId)) addStats(question, byId.get(question.profileId));
  }
}

export async function interviewNotes(remote, subject, id) {
  const response = await readOptional(remote, apiPath(subject, 'notes'), { questionIds: id, ...INTERVIEW });
  const notes = new Set();
  function collect(value, depth) {
    if (depth > 6 || notes.size >= 20) return;
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 100)) collect(item, depth + 1);
      return;
    }
    const row = object(value);
    const related = token(row.questionId ?? row.tikuId ?? row.id);
    if (related && related !== id) return;
    for (const field of ['content', 'note', 'text']) {
      const text = plain(row[field]);
      if (text && notes.size < 20) notes.add(text.slice(0, 4000));
    }
    for (const [key, nested] of Object.entries(row).slice(0, 100)) {
      if (!/^\d+$/.test(key) || key === id) collect(nested, depth + 1);
    }
  }
  collect(response?.data ?? response?.datas ?? response?.notes ?? response, 0);
  return [...notes];
}
