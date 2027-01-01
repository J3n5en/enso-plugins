import { contentUrl } from './fenbi.mjs';

const MAX_SOURCE = 64_000;
// Allow markup-heavy fields more source bytes when recovering text and image positions.
const MAX_IMAGE_SOURCE = 4 * MAX_SOURCE;
export const MAX_IMAGES = 64;
const MAX_NODES = 2_000;
const HIDDEN = new Set(['script', 'style', 'iframe', 'object', 'svg', 'template', 'annotation', 'annotation-xml', 'mphantom']);
const TAG = /<!--[^]*?(?:-->|$)|<(\/?)([a-z][\w:-]*)(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'"<>])*>|<[a-z][\w:-]*\s+[\w:-]+\s*=[^<]*/gi;
const GROUPS = new Set(['sup', 'sub', 'table', 'tr', 'td', 'th', 'math', 'mrow', 'mfenced', 'msup', 'msub', 'msubsup', 'mfrac', 'msqrt', 'mroot']);
const HTML = new Set(['sup', 'sub', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'math']);
const MATH = new Set(['mi', 'mn', 'mo', 'mtext', 'ms', 'mrow', 'mfenced', 'mfrac', 'msqrt', 'mroot', 'msup', 'msub',
  'msubsup', 'munder', 'mover', 'munderover', 'mtable', 'mtr', 'mtd']);
const SECTIONS = new Set(['thead', 'tbody', 'tfoot']);
const ENTITIES = new Map([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"],
  ['nbsp', ' '], ['times', '×'], ['divide', '÷'], ['plusmn', '±'],
  ['le', '≤'], ['ge', '≥'], ['ne', '≠'], ['hellip', '…'], ['mdash', '—'],
  ['sup1', '¹'], ['sup2', '²'], ['sup3', '³'], ['minus', '−'], ['radic', '√'],
  ['infin', '∞'], ['pi', 'π'], ['deg', '°'], ['asymp', '≈'], ['middot', '·'],
]);

export function decode(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z\d]*);/gi, (entity, name) => {
    if (!name.startsWith('#')) return ENTITIES.get(name.toLowerCase()) ?? entity;
    const point = name[1]?.toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    if (point < 32 || point > 0x10FFFF || (point >= 0xD800 && point <= 0xDFFF)) return '';
    return String.fromCodePoint(point);
  });
}

function displayText(value) {
  // Remove resource arguments before producing either the fallback or TeX nodes.
  return decode(value).replace(/\\(?:href|url|includegraphics|html\w+)\s*(?:\[[^\[\]]*\]\s*)?\{[^{}]*\}/gi, '');
}

function label(text) {
  return /\/\/|(?:javascript|data|file):|<[^>]*>/i.test(text) ? '' : text;
}

// Text, structured content and image references must agree on which markup is visible.
export function* tokens(value, limit = MAX_SOURCE) {
  const source = value.slice(0, limit).replace(/\r\n?/g, '\n');
  let offset = 0;
  let hidden = '';
  let depth = 0;
  for (const match of source.matchAll(TAG)) {
    const [tag, closing, rawName] = match;
    // In e.g. 5<x 且 y>8 the two comparisons look like a tag with attributes.
    // Only keep simple operands and conjunctions, never HTML attribute values.
    if (!hidden && !closing && rawName?.length === 1 &&
        /^<[a-z]\s+(?:且|或|并且|或者|和|and|or|&&|\|\|)\s*[a-z\d]+\s*>$/i.test(tag)) continue;
    if (!hidden && match.index > offset) yield { text: displayText(source.slice(offset, match.index)) };
    offset = match.index + tag.length;
    if (!rawName) continue; // comment or truncated attributes
    const name = rawName.toLowerCase();
    if (hidden) {
      if (name === hidden) {
        if (closing && --depth === 0) hidden = '';
        else if (!closing && !tag.endsWith('/>')) depth++;
      }
    } else if (HIDDEN.has(name)) {
      if (!closing && !tag.endsWith('/>')) {
        hidden = name;
        depth = 1;
      }
    } else yield { tag, closing, name };
  }
  if (!hidden && offset < source.length) yield { text: displayText(source.slice(offset)) };
}

export function attributes(tag) {
  const attrs = new Map();
  for (const [, name, , quoted, bare] of tag.slice(1, -1).matchAll(/\s([^\s=/>]+)(?:\s*=\s*(?:(["'])([\s\S]*?)\2|([^\s>]+)))?/g)) {
    const key = name.toLowerCase();
    if (!attrs.has(key)) attrs.set(key, quoted ?? bare);
  }
  return attrs;
}

function script(value, upper) {
  const text = value.trim().replaceAll('−', '-');
  if (!/^[\d+=()-]+$/.test(text)) return (upper ? '^(' : '_(') + text + ')';
  const glyphs = upper ? '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾' : '₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎';
  return [...text].map((char) => glyphs['0123456789+-=()'.indexOf(char)]).join('');
}

function cell(tag, text) {
  const attrs = attributes(tag);
  const rows = Number(attrs.get('rowspan'));
  const cols = Number(attrs.get('colspan'));
  const height = rows === 0 ? '[跨至末行]' : Number.isSafeInteger(rows) && rows > 1 ? `[跨${rows}行]` : '';
  const width = Number.isSafeInteger(cols) && cols > 1 ? `[跨${cols}列]` : '';
  return `| ${height}${width}${text.trim().replace(/\n+/g, ' ↵ ')} `;
}

// Older MathML uses mfenced around matrices. Chromium needs explicit operator nodes.
function fencedRow({ tag, parts }, rich) {
  const attrs = attributes(tag);
  const children = [];
  const operator = (text) => {
    if (text) children.push(rich ? { tag: 'mo', children: [text] } : text);
  };
  const left = decode(attrs.get('open') ?? '(').trim();
  const right = decode(attrs.get('close') ?? ')').trim();
  const marks = decode(attrs.get('separators') ?? ',').replace(/\s/g, '');
  const separators = /^[,;|:.，；、]*$/.test(marks) ? marks : ',';
  operator(/^[()[\]{}|‖⟨⟩]?$/.test(left) ? left : '(');
  parts.forEach((part, index) => {
    if (index) operator(separators[index - 1] ?? separators.at(-1));
    children.push(part);
  });
  operator(/^[()[\]{}|‖⟨⟩]?$/.test(right) ? right : ')');
  return { name: 'mrow', parts: children };
}

function renderGroup({ name, tag, parts }) {
  if (name === 'table') return `\n${parts.join('').trim()}\n`;
  if (name === 'tr') return parts.join('') + '|\n';
  if (name === 'td' || name === 'th') return cell(tag, parts.join(''));
  if (name === 'sup' || name === 'sub') return script(parts.join(''), name === 'sup');
  const values = parts.map((part) => part.trim()).filter(Boolean);
  const [base, index, power] = values;
  if (name === 'math') return ` ${values.join(' ') || label(displayText(attributes(tag).get('alttext') || '')) || '[公式]'} `;
  if (name === 'mrow') return values.join(' ');
  if (name === 'msqrt') return `√(${values.join(' ')})`;
  if (values.length !== (name === 'msubsup' ? 3 : 2)) return '[公式]';
  if (name === 'mroot') return `${script(index, true)}√(${base})`;
  if (name === 'mfrac') return `(${base})/(${index})`;
  const operand = /^[\p{L}\d.]+$/u.test(base) ? base : `(${base})`;
  return operand + script(index, name === 'msup') + (power ? script(power, true) : '');
}

function richGroup({ name, tag, parts }) {
  const node = { tag: name, children: parts };
  if (name === 'td' || name === 'th') {
    const attrs = attributes(tag);
    for (const key of ['rowSpan', 'colSpan']) {
      const raw = attrs.get(key.toLowerCase());
      if (!/^\d+$/.test(raw)) continue;
      const span = Number(raw);
      if ((key === 'rowSpan' && span === 0) || (span > 1 && span <= 64)) node[key] = span;
    }
  } else if (name === 'math') {
    if (!parts.length) return renderGroup({ name, tag, parts });
    if (attributes(tag).get('display')?.toLowerCase() === 'block') node.display = true;
  }
  return node;
}

// Single dollar signs are also used for prices. Require a variable, command or operation.
function inlineFormula(text, after) {
  if (/^\s|\s$|\n/.test(text) || (/^\d/.test(text) && /^\s*\d/.test(after))) return false;
  if (/\\[a-zA-Z]+/.test(text)) return true;
  return !/[\p{Script=Han}，。；：]/u.test(text) && /^[a-zA-Z]$|[_^]|[\w)}]\s*[-+*/=<>×÷≤≥]\s*[\w({]/.test(text);
}

function* splitTeX(value) {
  let offset = 0;
  let open;
  let end;
  // Consume escaped dollar signs and pairs of backslashes without opening a formula.
  const delimiters = /\\[\\$()[\]]|\$\$?/g;
  let match;
  while ((match = delimiters.exec(value))) {
    const mark = match[0];
    if (mark === '\\\\' || mark === '\\$') continue;
    if (mark === end || (mark === '$$' && end === '$')) {
      const body = value.slice(open.index + open[0].length, match.index);
      if (body.trim() && (end !== '$' || inlineFormula(body, value.slice(match.index + 1)))) {
        if (open.index > offset) yield value.slice(offset, open.index);
        yield { tag: 'tex', text: body.trim(), display: end === '$$' || end === '\\]' };
        offset = match.index + end.length;
        delimiters.lastIndex = offset; // Adjacent inline formulas can share a pair of dollar signs.
        end = undefined;
        continue;
      }
    }
    if (mark === '\\(' || mark === '\\[' || mark === '$$' || mark === '$') {
      open = match;
      end = mark === '\\(' ? '\\)' : mark === '\\[' ? '\\]' : mark;
    }
  }
  if (offset < value.length) yield value.slice(offset);
}

export function pixel(value) {
  const match = /^(\d{1,4})(?:px)?$/i.exec(value?.trim() ?? '');
  if (match && +match[1] > 0 && +match[1] <= 8192) return +match[1];
}

function imageReference(tag) {
  const attrs = attributes(tag);
  try {
    const image = { address: contentUrl(plain(attrs.get('src'))).href, alt: label(plain(attrs.get('alt'))).slice(0, 100) };
    for (const key of ['width', 'height']) {
      const value = pixel(attrs.get(key));
      if (value) image[key] = value;
    }
    return image;
  } catch { return null; }
}

function parse(value, rich, imageLimit) {
  const stack = [{ parts: [] }];
  let mathDepth = 0;
  let images = 0;
  let nodes = 0;
  let formulas = 0;
  const append = (part) => {
    const parent = stack.at(-1);
    if (typeof part === 'string') {
      if (!part.trim() && (parent.name === 'table' || parent.name === 'tr' || parent.name === 'mfenced' || SECTIONS.has(parent.name))) return;
      if (rich && mathDepth && !/^(mi|mn|mo|mtext|ms)$/.test(parent.name)) {
        if (!part.trim()) return;
        part = { tag: 'mtext', children: [part] };
        nodes++;
      } else if (rich && typeof parent.parts.at(-1) === 'string') {
        parent.parts[parent.parts.length - 1] += part;
        return;
      }
    }
    parent.parts.push(part);
    nodes++;
  };
  const close = () => {
    let group = stack.pop();
    if (group.name === 'mfenced') {
      const row = fencedRow(group, rich);
      nodes += 2 * (row.parts.length - group.parts.length);
      group = row;
    }
    if (group.name === 'math') mathDepth--;
    append(rich ? richGroup(group) : renderGroup(group));
  };
  for (const { text, tag, closing, name: rawName } of tokens(value)) {
    if (rich && nodes > MAX_NODES) return;
    if (text !== undefined) {
      if (rich && !mathDepth && /[$\\]/.test(text)) {
        for (const part of splitTeX(text)) {
          if (typeof part !== 'string' && (++formulas > 32 || part.text.length > 2_048)) return;
          append(part);
        }
      } else append(text);
      continue;
    }
    const name = rich ? rawName : rawName.replace(/^m(table|tr|td)$/, '$1');
    const groups = rich ? (mathDepth ? MATH : HTML) : GROUPS;
    if (rich && mathDepth && name === 'math' && !closing) return;
    if (groups.has(name) || name === 'math') {
      // HTML allows the next row or cell to end the preceding one implicitly.
      const rowEnd = (name === 'table' && closing) || name === 'tr' || SECTIONS.has(name);
      if (rowEnd || (!closing && (name === 'td' || name === 'th'))) {
        if (stack.at(-1).name === 'td' || stack.at(-1).name === 'th') close();
        if (rowEnd && stack.at(-1).name === 'tr') close();
        if ((name === 'table' || (!closing && SECTIONS.has(name))) && SECTIONS.has(stack.at(-1).name)) close();
      }
      if (closing) {
        if (stack.at(-1).name === name) close();
        else if (rich && stack.some((group) => group.name === name)) return;
      } else {
        if (rich && stack.length > (name === 'mfenced' ? 31 : 32)) return;
        if (stack.length > 64) return '[内容嵌套过深]';
        if (name === 'math') mathDepth++;
        stack.push({ name, tag, parts: [] });
        if (tag.endsWith('/>')) close();
      }
    } else if (rich && mathDepth) continue;
    else if (!closing && /^(img|video|audio)$/.test(name)) {
      const linked = rich && name === 'img' && images < imageLimit && imageReference(tag);
      append(linked ? { tag: 'image', index: images++ } : ' [内嵌内容] ');
    } else if (name === 'br' || (closing && /^(p|div|li|h[1-6])$/.test(name))) append('\n');
  }
  while (stack.length > 1) close();
  const { parts } = stack[0];
  if (!rich) return parts.join('').replace(/\n[ \t]*\n[ \t]*\n+/g, '\n\n').trim();
  if (nodes > MAX_NODES || (!images && !parts.some((part) => typeof part !== 'string'))) return;
  if (typeof parts[0] === 'string') parts[0] = parts[0].trimStart();
  if (typeof parts.at(-1) === 'string') parts[parts.length - 1] = parts.at(-1).trimEnd();
  return parts.filter(Boolean);
}

export function plain(value) {
  return typeof value === 'string' ? parse(value, false) : '';
}

// An image-only question or option may start after a long invisible prefix.
// Recover its fallback text before the question is classified as empty.
export function questionText(value) {
  const text = plain(value);
  if (text || typeof value !== 'string' || value.length <= MAX_SOURCE || !hasImage(value)) return text;
  const parts = richContent(value);
  return parts?.map((part) => typeof part === 'string' ? part : ' [内嵌内容] ').join('').trim() ?? '';
}

export function richContent(value, imageLimit = MAX_IMAGES) {
  if (typeof value !== 'string' || !/[<&$\\]/.test(value.slice(0, MAX_IMAGE_SOURCE))) return;
  const limit = Math.min(imageLimit, MAX_IMAGES);
  const rich = value.length <= MAX_SOURCE ? parse(value, true, limit) : undefined;
  if (rich || !limit || !hasImage(value)) return rich;
  // When the structure is too expensive or malformed, keep the visible text and
  // real image tokens. Never infer an image position from a literal [题图 N].
  const parts = [];
  let index = 0, remaining = MAX_SOURCE;
  for (const { name, closing, text, image } of imageTokens(value)) {
    if (image && index < limit) {
      parts.push({ tag: 'image', index: index++ });
      continue;
    }
    let label = text;
    if (!closing && /^(img|video|audio)$/.test(name)) label = ' [内嵌内容] ';
    if (name === 'br' || (closing && /^(p|div|li|h[1-6]|tr)$/.test(name))) label = '\n';
    if (closing && (name === 'td' || name === 'th')) label = ' | ';
    if (!parts.length) label = label?.trimStart();
    if (!label) continue;
    const chunk = label.slice(0, remaining).toWellFormed();
    if (typeof parts.at(-1) === 'string') parts[parts.length - 1] += chunk;
    else parts.push(chunk);
    remaining -= chunk.length;
    if (!remaining) break;
  }
  if (index) return parts;
}

export function materialContent(value) {
  return { rich: richContent(value), images: contentImages(value, 'material') };
}

function hasImage(source) {
  return typeof source === 'string' && /<img[\s/>]/i.test(source.slice(0, MAX_IMAGE_SOURCE));
}

function* imageTokens(source) {
  let mathDepth = 0;
  for (const token of tokens(source, MAX_IMAGE_SOURCE)) {
    const { name, tag, closing } = token;
    if (name === 'math') {
      if (closing) mathDepth = Math.max(0, mathDepth - 1);
      else if (!tag.endsWith('/>')) mathDepth++;
    }
    if (!mathDepth && !closing && name === 'img') token.image = imageReference(tag);
    yield token;
  }
}

export function contentImages(source, field) {
  if (!hasImage(source)) return [];
  const images = [];
  for (const { image } of imageTokens(source)) {
    if (image) images.push({ ...image, field });
    if (images.length >= MAX_IMAGES) break;
  }
  return images;
}

export function imageView(images) {
  return images.map(({ id, field, alt, width, height }) => ({ id, field, alt,
    ...(width && { width }), ...(height && { height }) }));
}
