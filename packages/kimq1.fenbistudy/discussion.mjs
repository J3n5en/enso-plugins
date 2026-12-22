import { randomUUID } from 'node:crypto';
import { array, contentUrl, integer, object, StudyError, token } from './fenbi.mjs';
import { attributes, decode, imageView, MAX_IMAGES, pixel, plain, tokens } from './content.mjs';

const PAGE_SIZE = 20;
const PAGE_IMAGES = 256;
const SESSION_IMAGES = 1024;
const INPUT_FIELDS = new Set(['attemptId', 'questionId', 'score', 'parentId', 'requestId']);
const invalid = () => new StudyError('INPUT', '这道题没有可读取的讨论，或分页已失效。请重新展开。');

// Keep only projected pages, at most 1 MiB total per account. The key
// is the last request object of a specific paper, question and reply thread.
function forget(cache, key) {
  clearTimeout(cache.get(key)?.timer);
  cache.delete(key);
}

function remember(cache, key, page, imageIds) {
  const json = JSON.stringify(page);
  if (Buffer.byteLength(json) > 128 * 1024) return;
  if (cache.size >= 8) forget(cache, cache.keys().next().value);
  const timer = setTimeout(() => cache.delete(key), 30_000);
  timer.unref();
  cache.set(key, { json, timer, imageIds });
}

export function discussionSession() {
  const controller = new AbortController();
  const cache = new Map();
  const images = new Map();
  return {
    read: (remote, target, args) => discussionPage(remote, target, args, controller.signal, cache, images),
    abort() {
      controller.abort();
      images.clear();
      for (const key of cache.keys()) forget(cache, key);
    },
  };
}

export function discussionImage(target, id) {
  const entry = target?.images?.get(id);
  if (entry && entry.scope === target.scope) return entry.image;
}

function id(value) {
  if (typeof value === 'string' && /[\x00-\x1f\x7f]/.test(value)) return null;
  const text = token(value);
  return text && !/\s|[<>]|:\/\/|^(?:null|undefined)$/i.test(text) ? text : null;
}

function cursor(value) {
  const text = typeof value === 'number' ? String(value) : token(value);
  if (!/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text) || !Number.isFinite(Number(text))) return null;
  return text;
}

function thread(nextScore = '-1') {
  return { nextScore, scores: new Set(), ids: new Set() };
}

// Targets belong to a single completed paper. Keep only its verified IDs in memory.
export function discussionTargets(questions, comment) {
  const targets = new Map();
  const type = integer(comment?.commentTargetType);
  if (!(type > 0)) return targets;
  const items = object(comment.items);
  for (const question of questions) {
    if (!question.globalId || !Object.hasOwn(items, question.globalId)) continue;
    const target = id(items[question.globalId]?.commentTargetId);
    if (target) targets.set(question.id, { target, type });
  }
  return targets;
}

function clean(value, length) {
  if (typeof value !== 'string') return '';
  const text = plain(value).replace(/\[内嵌内容\]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim().toWellFormed();
  if (text.length <= length) return text;
  const chars = Array.from(text);
  return chars.length > length ? chars.slice(0, length).join('') + '…' : text;
}

// User-authored content never supplies an API path, request headers or alt text.
// Check the absolute origin before contentUrl can resolve or upgrade the source.
function picture(source, field, dimensions) {
  if (typeof source !== 'string' || source.length > 8192 || source.includes('#') ||
      !/^https:\/\/(?:[a-z0-9-]+\.)+fbstatic\.cn(?::443)?(?:[/?]|$)/i.test(source)) return;
  let address;
  try { address = contentUrl(source).href; } catch { return; }
  const image = { id: randomUUID(), field, address, alt: '' };
  for (const key of ['width', 'height']) {
    const raw = dimensions?.[key];
    const value = pixel(typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw : '');
    if (value) image[key] = value;
  }
  return image;
}

function* attachments(raw) {
  yield* array(raw.pics);
  yield raw.imageUrl;
  yield raw.image;
  yield* array(raw.images);
  yield* array(raw.imageUrls);
}

// Preserve image positions from actual tags only. Keep the original plain text
// as a separate fallback and apply its length budget to the displayed text too.
export function annotatedContent(value, field, limit, raw, capacity = MAX_IMAGES) {
  const rich = [], images = [];
  const add = (source, dimensions) => {
    if (images.length >= Math.min(capacity, MAX_IMAGES)) return false;
    const image = picture(source, field, dimensions);
    if (!image) return false;
    rich.push({ tag: 'image', index: images.length });
    images.push(image);
    return true;
  };
  let pending = '';
  const flush = () => {
    const text = (rich.length ? pending : pending.trimStart()).toWellFormed();
    pending = '';
    const chars = field === 'note' ? text : Array.from(text);
    const chunk = chars.slice(0, limit);
    const clipped = chars.length > limit;
    if (text) rich.push(field === 'note' ? chunk.toWellFormed() : chunk.join('') + (clipped ? '…' : ''));
    limit -= chunk.length;
    return !clipped;
  };
  for (const { text, tag, closing, name } of tokens(typeof value === 'string' ? value : '')) {
    if (text !== undefined) pending += text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
    else if (!closing && name === 'img') {
      if (!flush()) break;
      const attrs = attributes(tag);
      if (!add(decode(attrs.get('src') ?? ''), { width: attrs.get('width'), height: attrs.get('height') })) {
        pending += ' [图片不可用] ';
      }
    } else if (name === 'br' || (closing && /^(p|div|li|h[1-6]|tr)$/.test(name))) pending += '\n';
    else if (closing && /^(td|th)$/.test(name)) pending += ' | ';
  }
  pending = pending.trimEnd();
  flush();
  if (raw) {
    for (const pic of attachments(raw)) {
      if (images.length >= Math.min(capacity, MAX_IMAGES)) break;
      add(typeof pic === 'string' ? pic : pic?.picUrl ?? pic?.imageUrl ?? pic?.url, pic);
    }
  }
  return images.length ? { rich, images } : null;
}

function row(raw, state, pageImages, limit = 3000) {
  const key = id(raw?.id);
  if (!key || state.ids.has(key)) return null;
  const text = clean(raw.comment, limit);
  const hasImage = Boolean(array(raw.pics).some((pic) => typeof pic === 'string' || pic?.picUrl || pic?.url || pic?.imageUrl) || raw.imageUrl || raw.image ||
    array(raw.images).length || array(raw.imageUrls).length ||
    (typeof raw.comment === 'string' && /<img\b/i.test(raw.comment)));
  if (!text && !hasImage) return null;
  state.ids.add(key);
  const content = hasImage && pageImages.length < PAGE_IMAGES &&
    annotatedContent(raw.comment, 'discussion', limit, raw, PAGE_IMAGES - pageImages.length);
  if (content) pageImages.push(...content.images);
  const sender = clean(raw.senderUser?.displayName, 80);
  const refer = clean(raw.referUser?.displayName, 80);
  const likes = integer(raw.likeNum);
  const createdAt = integer(raw.createTime);
  return { id: key, sender, text, ...(refer && { refer }), ...(hasImage && { hasImage }),
    ...(content && { rich: content.rich, images: imageView(content.images) }),
    ...(likes !== null && likes >= 0 && { likes }), ...(createdAt > 0 && { createdAt }) };
}

function includeReplies(raw, item, parents, pageImages) {
  const replies = thread();
  const children = array(raw.childComments);
  const sample = children.slice(0, 4);
  item.replies = sample.map((r) => row(r, replies, pageImages, 800)).filter(Boolean);
  item.replyCount = Math.max(integer(raw.childCommentNum, 0), children.length);
  item.nextScore = null;
  if (item.replyCount > item.replies.length) {
    replies.nextScore = cursor(sample.at(-1)?.score) ?? '-1';
    replies.total = item.replyCount;
    parents.set(item.id, replies);
    item.nextScore = replies.nextScore;
  }
}

// On a dense page, reclaim only duplicate plain fallbacks. The bounded rich
// arrays still carry each visible string and the exact position of every image.
function fitDiscussion(result) {
  let excess = Buffer.byteLength(JSON.stringify({ ok: true, data: result })) - 1024 * 1024;
  if (excess <= 0) return;
  for (const row of result.items.flatMap((item) => [item, ...item.replies ?? []])) {
    if (!row.rich || !row.text) continue;
    excess -= Buffer.byteLength(JSON.stringify(row.text)) - 2;
    row.text = '';
    if (excess <= 0) break;
  }
}

async function discussionPage(remote, target, args, signal, cache, images) {
  if (!target || Object.keys(args).some((field) => !INPUT_FIELDS.has(field))) throw invalid();
  const { requestId } = args;
  if (Object.hasOwn(args, 'requestId') && (!Number.isSafeInteger(requestId) || requestId <= 0)) throw invalid();
  const hasParent = Object.hasOwn(args, 'parentId');
  const parent = hasParent ? id(args.parentId) : null;
  const score = Object.hasOwn(args, 'score') ? cursor(args.score) : '-1';
  const first = !hasParent && score === '-1';
  if (first) {
    for (const [id, entry] of images) if (entry.scope === target.scope) images.delete(id);
    target.scope = Symbol();
    target.images = images;
    forget(cache, target.list?.last);
    for (const replies of target.parents?.values() ?? []) forget(cache, replies.last);
    target.list = null;
    target.parents = new Map();
  }
  const state = first ? thread() : hasParent ? target.parents?.get(parent) : target.list;
  if (!score || !state) throw invalid();
  const retry = requestId && requestId === state.last?.requestId;
  if (score !== (retry ? state.last.score : state.nextScore)) throw invalid();
  const saved = retry && cache.get(state.last);
  if (saved && saved.imageIds.every((id) => discussionImage(target, id))) return JSON.parse(saved.json);
  const response = await remote.discussion(parent ?? target.target, parent ? 2 : target.type, score, signal);
  if (signal.aborted) throw invalid();
  if (integer(response?.code) !== 1 || !Array.isArray(response.datas)) {
    throw new StudyError('BAD_RESPONSE', '粉笔返回的讨论格式无法识别，请稍后重试。');
  }
  // An evicted page can be read again at its exact cursor. Roll back only
  // that page's newly accepted IDs, and only after the replacement succeeds.
  if (retry) {
    for (const key of state.last.added) {
      state.ids.delete(key);
      if (!parent) {
        forget(cache, target.parents.get(key)?.last);
        target.parents.delete(key);
      }
    }
  }
  if (first) target.list = state;
  const rows = response.datas.slice(0, PAGE_SIZE);
  const items = [];
  const pageImages = [];
  for (const raw of rows) {
    const item = row(raw, state, pageImages);
    if (!item) continue;
    if (!parent) includeReplies(raw, item, target.parents, pageImages);
    items.push(item);
  }
  for (const image of pageImages) {
    if (images.size >= SESSION_IMAGES) images.delete(images.keys().next().value);
    images.set(image.id, { scope: target.scope, image });
  }
  state.scores.add(score);
  const next = cursor(rows.at(-1)?.score);
  const more = parent ? state.ids.size < state.total : rows.length === PAGE_SIZE;
  state.nextScore = items.length && more && next && next !== '-1' && !state.scores.has(next) ? next : null;
  const result = { items, nextScore: state.nextScore };
  if (pageImages.length) fitDiscussion(result);
  forget(cache, state.last);
  state.last = null;
  if (requestId && !first) {
    state.last = { requestId, score, added: items.map((item) => item.id) };
    remember(cache, state.last, result, pageImages.map((image) => image.id));
  }
  return result;
}
