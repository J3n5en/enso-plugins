import { createHash } from 'node:crypto';
import { array, integer, object, StudyError, token } from './fenbi.mjs';
import { contentImages, imageView, MAX_IMAGES, plain, questionText, richContent } from './content.mjs';

export { plain };

const SECTION_NAMES = new Map([
  ['reference', '参考答案'], ['demonstrate', '答题演示'], ['zstz', '知识拓展'],
  ['sfdt', '示范作答'], ['swdt', '作答思路'], ['stzd', '试题解读'],
]);
const INTERVIEW_TAGS = new Set(['year', 'exam_category', 'applicable_region', 'usage_scenario', 'interview_format', 'topic', 'background']);
const MAX_OPTIONS = 10;
const MAX_TEXT = 12_000;

// Keep the original first eight per field (up to 30 in order), then share the
// remaining slots across fields. A large stem must not crowd out the solution.
function questionContent(fields, kind) {
  const shared = fields.filter(({ name }) => name !== 'material');
  let remaining = MAX_IMAGES;
  for (const field of shared) {
    field.limit = Math.min(8, field.refs.length, Math.max(0, remaining - (MAX_IMAGES - 30)));
    remaining -= field.limit;
  }
  while (remaining > 0) {
    const before = remaining;
    for (const field of shared) {
      if (field.limit === field.refs.length) continue;
      field.limit++;
      if (!--remaining) break;
    }
    if (remaining === before) break;
  }
  const rich = {};
  const images = [];
  for (const { raw, name, refs, limit = MAX_IMAGES } of fields) {
    images.push(...refs.slice(0, limit));
    // Reference prose must not replace the graded option letters of an objective item.
    if (name === 'answer' && kind !== 'text') continue;
    const nodes = richContent(raw, limit);
    if (nodes) rich[name] = nodes;
  }
  return { images, rich };
}

export function choices(value, multiple, size) {
  const indexes = [];
  for (const entry of Array.isArray(value) ? value : [value]) {
    const text = token(entry);
    if (!text || !/^[\d\s,，、;；|]+$/.test(text)) return [];
    const compact = multiple && !Array.isArray(value) && /^\d{2,}$/.test(text);
    const fields = compact ? [...text] : text.split(/\D+/).filter(Boolean);
    if (!fields.length) return [];
    for (const field of fields) {
      const index = Number(field);
      if (!Number.isSafeInteger(index) || index >= size) return [];
      indexes.push(index);
    }
  }
  if ((!multiple && indexes.length > 1) || new Set(indexes).size !== indexes.length) return [];
  return indexes.sort((a, b) => a - b);
}

function textAnswer(value) {
  return typeof value === 'string' && value.trim() ? value : null;
}

function answer(value, kind, size, requireValid = false) {
  if (kind === 'text') return textAnswer(typeof value === 'string' ? value : object(value).answer);
  if (kind === 'unsupported') return null;
  const input = object(value).choice;
  if (input == null || (typeof input === 'string' && !input.trim()) || (Array.isArray(input) && !input.length)) return null;
  if (kind === 'judge' && typeof input === 'boolean') return [input ? 0 : 1];
  // A solution can carry the original choice without repeating the options.
  const indexes = choices(input, kind === 'multiple', size || MAX_OPTIONS);
  if (requireValid && !indexes.length) throw new StudyError('INPUT', '原卷的选项作答无效，无法核对。');
  return indexes.length ? indexes : null;
}

function pickText(row, keys, depth = 0) {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string' && value.trim()) return value;
    if (depth < 4 && value && typeof value === 'object') {
      const nested = pickText(value, keys, depth + 1);
      if (nested) return nested;
    }
  }
  return '';
}

function optionGroup(accessories) {
  for (const { options } of accessories) {
    if (!array(options).length || options.length > MAX_OPTIONS) continue;
    const labels = options.map(questionText);
    // Skipping a single blank entry would shift every choice after it.
    if (labels.every(Boolean)) return { rawOptions: options, options: labels };
  }
  return { rawOptions: [], options: [] };
}

export function normalizeQuestions(document, field, data, subject, essay, profile = false) {
  const interview = subject === 'gwyms' || subject === 'sydwms';
  const materials = array(document.materials).map((entry) => typeof entry === 'string' ? { content: entry } : object(entry));
  const byId = new Map(materials.map((entry) => [token(entry.globalId), entry]));
  const cards = array(object(document.card).children).flatMap((section) => array(object(section).children));
  const answers = object(data.userAnswers);
  const ids = new Set();
  const questions = [];
  const rows = array(document[field]);
  for (const [index, raw] of rows.entries()) {
    const question = object(raw);
    const profileId = token(question.id) || (interview && token(question.questionId)) || token(question.idStr);
    const globalId = token(question.globalId);
    const id = globalId || profileId || token(question.questionId);
    if (!id || ids.has(id)) continue;
    const user = Object.hasOwn(answers, id) ? object(answers[id]) : {};
    const submitted = Object.hasOwn(user, 'answer') ? user.answer : question.userAnswer;
    const accessories = array(question.accessories).map(object);
    const type = integer(question.type);
    const { rawOptions, options } = type === 5 ? { rawOptions: [], options: ['正确', '错误'] } : optionGroup(accessories);
    const choiceOnly = !options.length && (type === 1 || type === 2) &&
      [submitted, question.correctAnswer].some((entry) => choices(object(entry).choice, type === 2, MAX_OPTIONS).length);
    const objective = options.length || (field === 'solutions' && choiceOnly);
    const kind = type === 5 ? 'judge' : objective ? (type === 2 ? 'multiple' : 'single')
      : essay && !choiceOnly ? 'text' : 'unsupported';
    const wordCount = kind === 'text' && [...accessories, question].map((entry) => integer(entry.wordCount)).find((n) => n > 0);
    const keys = array(object(cards[index]).materialKeys);
    const materialKeys = keys.length ? keys : array(question.materialKeys);
    const keyed = materialKeys.map((key) => byId.get(token(key))).filter(Boolean);
    const linked = keyed.length ? keyed : array(question.materialIndexes ?? question.material)
      .map((key) => materials[integer(key, -1)]).filter(Boolean);
    const related = interview && !linked.length ? materials : linked;
    const materialText = questionText(question.materialContent);
    const rawMaterial = materialText ? question.materialContent
      : related.map((entry) => pickText(entry, ['content', 'text'])).filter(Boolean).join('\n\n') ||
        (typeof question.material === 'string' ? question.material : '');
    const stemText = questionText(question.content);
    const rawStem = stemText ? question.content : question.stem;
    const reference = interview ? pickText(question, ['correctAnswer', 'answer']) : object(question.correctAnswer).answer;
    const solution = interview ? pickText(question, ['solution', 'analysis', 'parse']) : question.solution;
    const stem = stemText || questionText(rawStem);
    const material = materialText || questionText(rawMaterial);
    const chosen = answer(submitted, kind, options.length, field === 'questions');
    const expected = kind === 'text' ? questionText(reference) || null : answer(question.correctAnswer, kind, options.length);
    if (!stem && !material && !options.length && !(field === 'solutions' && (chosen || expected))) continue;
    const seconds = integer(user.time ?? question.answerTime);
    const keypoints = array(question.keypoints).map((point) => plain(object(point).name)).filter(Boolean).slice(0, 12);
    const stats = { elapsedSeconds: seconds !== null && seconds >= 0 ? seconds : null, keypoints };
    const supplements = [];
    const fields = [];
    function addContent(raw, name) {
      fields.push({ raw, name, refs: contentImages(raw, name) });
    }
    addContent(rawStem, 'stem');
    addContent(rawMaterial, 'material');
    rawOptions.forEach((value, index) => addContent(value, 'option:' + index));
    if (field === 'solutions') {
      addContent(solution, 'explanation');
      addContent(reference, 'answer');
      for (const rawPart of array(question.solutionAccessories).slice(0, 20)) {
        const part = object(rawPart);
        if ((!essay && !SECTION_NAMES.has(part.label)) || INTERVIEW_TAGS.has(part.label)) continue;
        const rawContent = interview ? pickText(part, ['content', 'title', 'name']) : part.content;
        const content = questionText(rawContent);
        if (!content) continue;
        const title = SECTION_NAMES.get(part.label) || plain(part.title ?? part.name) || '补充解析';
        addContent(rawContent, 'supplement:' + supplements.length);
        supplements.push({ title, content });
      }
      const source = interview && plain(pickText(question, ['source', 'shortSource']));
      if (source) supplements.push({ title: '题目来源', content: source });
    }
    const { images, rich } = questionContent(fields, kind);
    const item = {
      id, globalId, profileId: profile ? profileId : '', subject: token(question.tikuPrefix) || subject,
      // Choice indices depend on the original order, even when image captions match.
      signature: createHash('sha256').update(JSON.stringify([kind, rawOptions])).digest('base64'),
      stem, material, options, kind, favorite: null, stats, supplements,
      ...(wordCount && { wordCount: Math.min(wordCount, MAX_TEXT) }),
      images: images.map((image, index) => ({ ...image, id: index })),
      ...(Object.keys(rich).length && { rich }),
      chosen, answer: expected, explanation: questionText(solution),
    };
    if (field === 'solutions' && question.meta) addStats(item, question.meta);
    questions.push(item);
    ids.add(id);
  }
  if (field === 'questions') {
    const counts = [data.questionCount, object(data.sheet).questionCount].map((value) => integer(value));
    if (questions.length !== rows.length || counts.some((count) => count !== null && count !== rows.length)) {
      throw new StudyError('DRAFT_CHANGED', '原卷题数不符、题号重复或题目缺失。请刷新原卷后重试。');
    }
  }
  return questions;
}

export function validateAnswers(questions, input, { restoring = false, previous } = {}) {
  if (!Array.isArray(input) || input.length !== questions.length) {
    throw new StudyError('INPUT', '答题数量与当前练习不匹配。');
  }
  return questions.map((question, index) => {
    const value = input[index];
    if (value === null) return null;
    if (question.kind === 'text' && typeof value === 'string' && value.length <= MAX_TEXT) {
      if (!textAnswer(value)) return null;
      const old = previous?.[index];
      const editingOld = typeof old === 'string' && (old === value || old.length > value.length);
      if (question.wordCount && value.length > question.wordCount && !restoring && !editingOld && value !== question.chosen) {
        throw new StudyError('INPUT', `第 ${index + 1} 题的答案不能超过 ${question.wordCount} 字。`);
      }
      return value;
    }
    if (['single', 'multiple', 'judge'].includes(question.kind) && Array.isArray(value) &&
        value.length <= (question.kind === 'multiple' ? question.options.length : 1) &&
        new Set(value).size === value.length && value.every((entry) =>
          Number.isInteger(entry) && entry >= 0 && entry < question.options.length)) {
      return value.length ? [...value].sort((a, b) => a - b) : null;
    }
    throw new StudyError('INPUT', '答案格式与题型不匹配。');
  });
}

// Review exercises can be built from solutions before the learner submits an answer.
function visibleField(field, solved) {
  return solved || field === 'stem' || field === 'material' || /^option:\d+$/.test(field);
}

export function visibleImages(question, solved) {
  return question.images.filter(({ field }) => visibleField(field, solved));
}

export function questionView(question, solved = false) {
  const { id, stem, material, options, favorite, wordCount } = question;
  const kind = !solved && !options.length && question.kind !== 'text' ? 'unsupported' : question.kind;
  const images = imageView(visibleImages(question, solved));
  const rich = Object.entries(question.rich ?? {}).filter(([field]) => visibleField(field, solved));
  return { id, stem, material, options, kind, favorite, ...(wordCount && { wordCount }), ...(images.length && { images }),
    ...(rich.length && { rich: Object.fromEntries(rich) }) };
}

export function addStats(question, raw) {
  const meta = object(raw);
  const ratio = meta.correctRatio;
  const correctRatio = Number.isFinite(ratio) && ratio >= 0 && ratio <= 100 ? ratio : null;
  const wrong = answer(meta.mostWrongAnswer, question.kind, question.options.length);
  question.stats = { ...question.stats, correctRatio, wrong };
}

export function grade(questions, selections) {
  return questions.map((question, index) => {
    const chosen = selections ? selections[index] : question.chosen;
    const { answer, explanation } = question;
    const isCorrect = Array.isArray(chosen) && Array.isArray(answer)
      ? chosen.length === answer.length && chosen.every((entry, offset) => entry === answer[offset])
      : null;
    const { stats, supplements } = question;
    return { ...questionView(question, true), chosen, answer, explanation, isCorrect, stats,
      ...(supplements.length && { supplements }) };
  });
}
