import { apiPath, exercisePath, list, matchesInterview, subjectConfig } from './catalog.mjs';
import { array, integer, INTERVIEW, NOW, object, token } from './fenbi.mjs';
import { addStats, plain } from './questions.mjs';
import { annotatedContent } from './discussion.mjs';

export async function readOptional(remote, path, query) {
  try { return await remote.api(path, query); }
  catch { return null; }
}

function reportNumber(value) {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null;
}

// Fenbi's ti/chunk-5B5X3H3M.js (processReportData) distinguishes points from
// question counts. Never send the underlying score when the display is capped.
function officialScore(basic) {
  if (integer(basic?.basicType) !== 2) return {};
  const score = reportNumber(basic.score);
  const fullScore = reportNumber(basic.fullmark);
  const limit = reportNumber(basic.limitScore?.limitScore);
  if (score === null || (basic.fullmark != null && (!fullScore || score > fullScore)) ||
      (basic.limitScore != null && limit === null)) return {};
  return {
    ...(limit !== null && score > limit ? { score: limit, scoreCapped: true } : { score }),
    ...(fullScore !== null && { fullScore }),
  };
}

function officialReport(subReports, basic) {
  const official = officialScore(basic);
  const overall = subReports.find((row) => integer(row.type) === 3);
  const uiType = integer(overall?.uiType ?? 0);
  // The website can fill awardExamRankPage via a separate request. Only use
  // data already present in this report, keeping the two rankings distinct.
  if (uiType === 6 && overall.awardExamRankPage) {
    const rank = integer(overall.awardExamRankPage.myRankNo);
    if (rank > 0) official.awardRank = rank;
  } else {
    const rate = reportNumber(overall?.beatRate);
    if (uiType !== null && uiType >= 0 && uiType !== 5 && rate !== null && rate <= 100) official.beatRate = rate;
    const award = subReports.find((row) => integer(row.type) === 15)?.awardExamRankPage;
    const rank = integer(award?.myRankNo);
    if (rank > 0 && [1, 2].includes(integer(award.awardBasis))) official.awardRank = rank;
  }
  const position = subReports.find((row) => integer(row.type) === 4);
  const rank = integer(position?.rank);
  const total = integer(position?.total);
  if (rank > 0 && (position.total == null || total >= rank)) {
    official.rank = rank;
    if (total !== null) official.total = total;
  }
  return Object.keys(official).length ? official : undefined;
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
  const basic = subReports.find((row) => integer(row.type) === 0);
  const difficulty = basic?.difficulty ?? object(data.sheet).difficulty;
  const official = officialReport(subReports, basic);
  const courses = subReports.filter((row) => integer(row.type) === 1).flatMap(({ courseReports }) => array(courseReports))
    .flatMap((course, index) => {
      const seconds = integer(object(object(course).courseStat).elapseTime);
      return seconds !== null && seconds >= 0 ? [{ index: index + 1, seconds }] : [];
    });
  const elapsed = courses.reduce((sum, { seconds }) => sum + seconds, 0);
  attempt.reportInfo = {
    difficulty: Number.isFinite(difficulty) && difficulty >= 0 ? difficulty : null,
    courses: courses.slice(0, 30), elapsedSeconds: courses.length && Number.isSafeInteger(elapsed) ? elapsed : null,
    ...(official && { official }),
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

export async function interviewNotes(remote, subject, id, noteContent) {
  const response = await readOptional(remote, apiPath(subject, 'notes'), { questionIds: id, ...INTERVIEW });
  const notes = new Map();
  function collect(value, depth) {
    if (depth > 6 || notes.size >= 20) return;
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 100)) collect(item, depth + 1);
      return;
    }
    const row = object(value);
    const fallback = token(row.id) || token(row.idStr);
    if (!matchesInterview(row, { id, subject }, !fallback || fallback === id)) return;
    for (const field of ['content', 'note', 'text']) {
      const source = row[field];
      const text = plain(source).slice(0, 4000).toWellFormed();
      if (!text || notes.size >= 20) continue;
      const content = noteContent && /<img\b/i.test(source) ? annotatedContent(source, 'note', 4000) : null;
      // Two image-only notes can have identical plain placeholders.
      const key = JSON.stringify([text, content?.images.map(({ address }) => address)]);
      if (notes.has(key)) continue;
      notes.set(key, text);
      noteContent?.push(content);
    }
    for (const [key, nested] of Object.entries(row).slice(0, 100)) {
      if (!/^\d+$/.test(key) || key === id) collect(nested, depth + 1);
    }
  }
  collect(response?.data ?? response?.datas ?? response?.notes ?? response, 0);
  return [...notes.values()];
}
