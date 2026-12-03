import { array, integer, object, StudyError, token } from './fenbi.mjs';
import { contentImages, imageView, NON_CONTENT } from './content.mjs';

const SECTION_NAMES = new Map([
  ['reference', '参考答案'], ['demonstrate', '答题演示'], ['zstz', '知识拓展'],
  ['sfdt', '示范作答'], ['swdt', '作答思路'], ['stzd', '试题解读'],
]);
const INTERVIEW_TAGS = new Set(['year', 'exam_category', 'applicable_region', 'usage_scenario', 'interview_format', 'topic', 'background']);

const ENTITIES = new Map([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"],
  ['nbsp', ' '], ['times', '×'], ['divide', '÷'], ['plusmn', '±'],
  ['le', '≤'], ['ge', '≥'], ['ne', '≠'], ['hellip', '…'], ['mdash', '—'],
]);

export function plain(value) {
  if (typeof value !== 'string') return '';
  return value.slice(0, 64_000)
    .replace(NON_CONTENT, '')
    .replace(/<(?:img|video|audio|math)\b[^>]*>/gi, ' [内嵌内容] ')
    .replace(/<br\s*\/?>|<\/(?:p|div|li|tr|h[1-6])\s*>/gi, '\n')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name) => {
      if (!name.startsWith('#')) return ENTITIES.get(name.toLowerCase()) ?? entity;
      const point = name[1]?.toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      if (point < 32 || point > 0x10FFFF || (point >= 0xD800 && point <= 0xDFFF)) return '';
      return String.fromCodePoint(point);
    })
    .replace(/\r\n?/g, '\n').replace(/\n[ \t]*\n[ \t]*\n+/g, '\n\n').trim();
}

export function choices(value, multiple, size) {
  const indexes = Array.isArray(value) ? value.flatMap((entry) => choices(entry, false, size)) : (() => {
    const text = token(value);
    if (!text || !/^[\d\s,，;；|]+$/.test(text)) return [];
    const fields = multiple && /^\d{2,}$/.test(text) ? [...text] : text.split(/\D+/).filter(Boolean);
    return fields.map(Number);
  })();
  if (indexes.some((index) => !Number.isInteger(index) || index < 0 || index >= size)) return [];
  return indexes.sort((a, b) => a - b);
}

function answer(value, kind, size, remote = true) {
  if (kind === 'text') return (remote ? plain(object(value).answer) : value.trim()) || null;
  if (kind === 'unsupported') return null;
  const input = remote ? object(value).choice : value;
  if (kind === 'judge' && typeof input === 'boolean') return [input ? 0 : 1];
  const indexes = choices(input, kind === 'multiple', size);
  if (kind === 'judge' && indexes.length !== 1) return null;
  return indexes.length ? indexes : null;
}

export function normalizeQuestions(document, field, data, subject, essay, profile = false) {
  const materials = array(document.materials).map(object);
  const byId = new Map(materials.map((entry) => [token(entry.globalId), entry]));
  const cards = array(object(document.card).children).flatMap((section) => array(object(section).children));
  const answers = object(data.userAnswers);
  const ids = new Set();
  const questions = [];
  for (const [index, raw] of array(document[field]).entries()) {
    const question = object(raw);
    const profileId = token(question.id);
    const globalId = token(question.globalId);
    const id = globalId || profileId || token(question.questionId);
    if (!id || ids.has(id)) continue;
    const accessories = array(question.accessories).map(object);
    const judgment = integer(question.type) === 5;
    const rawOptions = judgment ? ['正确', '错误']
      : array(accessories.find((entry) => Array.isArray(entry.options))?.options);
    const options = rawOptions.map(plain);
    const kind = judgment ? 'judge' : options.length && options.length <= 10
      ? (Number(question.type) === 2 ? 'multiple' : 'single')
      : essay ? 'text' : 'unsupported';
    const keys = array(object(cards[index]).materialKeys);
    const materialKeys = keys.length ? keys : array(question.materialKeys);
    const keyed = materialKeys.map((key) => byId.get(token(key))).filter(Boolean);
    const linked = keyed.length ? keyed : array(question.materialIndexes)
      .map((key) => materials[integer(key, -1)]).filter(Boolean);
    const rawMaterial = plain(question.materialContent) ? question.materialContent
      : linked.map(({ content }) => content).filter((text) => typeof text === 'string').join('\n\n');
    const rawStem = plain(question.content) ? question.content : question.stem;
    const [stem, material] = [plain(rawStem), plain(rawMaterial)];
    if (!stem && !material && !options.length) continue;
    const user = Object.hasOwn(answers, id) ? object(answers[id]) : {};
    const seconds = integer(user.time ?? question.answerTime);
    const keypoints = array(question.keypoints).map((point) => plain(object(point).name)).filter(Boolean).slice(0, 12);
    const stats = { elapsedSeconds: seconds !== null && seconds >= 0 ? seconds : null, keypoints };
    const supplements = [];
    const images = [
      ...contentImages(rawStem, 'stem', plain), ...contentImages(rawMaterial, 'material', plain),
      ...rawOptions.slice(0, 10).flatMap((value, index) => contentImages(value, 'option:' + index, plain)),
    ];
    if (field === 'solutions') {
      images.push(...contentImages(question.solution, 'explanation', plain),
        ...contentImages(object(question.correctAnswer).answer, 'answer', plain));
      for (const rawPart of array(question.solutionAccessories).slice(0, 20)) {
        const part = object(rawPart);
        if ((!essay && !SECTION_NAMES.has(part.label)) || INTERVIEW_TAGS.has(part.label)) continue;
        const content = plain(part.content);
        if (!content) continue;
        const title = SECTION_NAMES.get(part.label) || plain(part.title ?? part.name) || '补充解析';
        images.push(...contentImages(part.content, 'supplement:' + supplements.length, plain));
        supplements.push({ title, content });
      }
    }
    const item = {
      id, globalId, profileId: profile ? profileId : '', subject: token(question.tikuPrefix) || subject,
      stem, material, options, kind, favorite: null, stats, supplements,
      images: images.slice(0, 30).map((image, index) => ({ ...image, id: index })),
      chosen: answer(user.answer ?? question.userAnswer, kind, options.length),
      answer: answer(question.correctAnswer, kind, options.length), explanation: plain(question.solution),
    };
    if (field === 'solutions' && question.meta) addStats(item, question.meta);
    questions.push(item);
    ids.add(id);
  }
  return questions;
}

export function validateAnswers(questions, input) {
  if (!Array.isArray(input) || input.length !== questions.length) {
    throw new StudyError('INPUT', '答题数量与当前练习不匹配。');
  }
  return questions.map((question, index) => {
    const value = input[index];
    if (value === null) return null;
    if (question.kind === 'text' && typeof value === 'string' && value.length <= 12000) {
      return answer(value, question.kind, 0, false);
    }
    if (['single', 'multiple', 'judge'].includes(question.kind) && Array.isArray(value) &&
        value.length <= (question.kind === 'multiple' ? question.options.length : 1) &&
        new Set(value).size === value.length && value.every((entry) =>
          Number.isInteger(entry) && entry >= 0 && entry < question.options.length)) {
      return answer(value, question.kind, question.options.length, false);
    }
    throw new StudyError('INPUT', '答案格式与题型不匹配。');
  });
}

export function visibleImages(question, solved) {
  return question.images.filter(({ field }) => solved || field === 'stem' || field === 'material' || field.startsWith('option:'));
}

export function questionView(question, solved = false) {
  const { id, stem, material, options, kind, favorite } = question;
  const images = imageView(visibleImages(question, solved));
  return { id, stem, material, options, kind, favorite, ...(images.length && { images }) };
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
