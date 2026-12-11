/**
 * 从 shell 命令里认出「直接删除」的动作和目标。
 * 只做静态判断：认不出来的目标算 unknown，交给调用方决定是否拦。
 */

const DELETE_COMMANDS = new Set([
  'rm',
  'unlink',
  'rmdir',
  'rd',
  'del',
  'erase',
  'remove-item',
  'ri',
  'shred',
  'srm',
  'wipe',
]);

/** 这些命令本身就是「进回收站」，不算直接删除 */
const TRASH_COMMANDS = new Set(['trash-put', 'trash', 'trash-cli', 'recycle']);

const RECURSIVE_FLAGS = new Set(['-r', '-rf', '-fr', '-recursive', '-recurse', '-R', '/s', '-Rf']);

/** 命令之间的分隔：`&&`、`||`、`;`、`|`、换行 */
const SEPARATORS = /&&|\|\||[;|\r\n]/;

/**
 * 这些写法里 bash 和 PowerShell 认引号的规则不一样，静态猜不准哪个引号算数：
 * 引号前的转义（`\"`、`\'`）、反引号（PowerShell 转义 / bash 命令替换）、
 * `$( … )` 和 `${ … "}` 里的嵌套引号、heredoc 与 here-string、PowerShell 认的弯引号。
 */
const AMBIGUOUS_QUOTING = /\\["']|`|\$\(|\$\{[^}]*["']|<<|@["']|[\u2018-\u201f]/;

/**
 * 先切段再分词，切段这一步必须自己认引号。
 * 用正则按 `|` 裸切会把 `"cleanup|delete|unlink"` 里的分支当成命令边界，
 * 切出来的孤立 `unlink` 段首就是命令名，于是只读的 grep 被判成删除。
 *
 * 认错引号的代价不对称：把引号外的分隔符当成在引号里，后面的真删除就整段被吞。
 * 所以只在引号是成对的普通 `'…'` / `"…"` 时才按引号切；有歧义写法、`#` 注释
 * 或未闭合的引号时，退回按分隔符全切，宁可多拦。
 */
function splitSegments(text) {
  if (AMBIGUOUS_QUOTING.test(text)) return text.split(SEPARATORS);
  const segments = [];
  let current = '';
  let quote = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === '#') return text.split(SEPARATORS);
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if ((char === '&' || char === '|') && text[index + 1] === char) {
      segments.push(current);
      current = '';
      index += 1;
      continue;
    }
    if (char === ';' || char === '|' || char === '\n' || char === '\r') {
      segments.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (quote) return text.split(SEPARATORS);
  segments.push(current);
  return segments;
}

function tokenize(segment) {
  const tokens = [];
  let current = '';
  let quote = null;
  let started = false;
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index];
    if (quote) {
      if (char === quote) {
        quote = null;
        continue;
      }
      if (char === '\\' && quote === '"' && index + 1 < segment.length) {
        current += segment[index + 1];
        index += 1;
        continue;
      }
      current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started || current) {
        tokens.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }
  if (started || current) tokens.push(current);
  return tokens.filter((token) => token !== '');
}

function isFlag(token) {
  if (!token) return false;
  if (token.startsWith('-') && token !== '-') return true;
  return /^\/[A-Za-z]+$/.test(token);
}

function baseName(token) {
  const cleaned = String(token ?? '').replace(/\\/g, '/');
  const parts = cleaned.split('/');
  return (parts[parts.length - 1] || '').toLowerCase();
}

function collectTargets(tokens) {
  const targets = [];
  for (const token of tokens) {
    if (isFlag(token)) continue;
    for (const part of token.split(/[,;]/)) {
      const value = part.trim();
      if (value) targets.push(value);
    }
  }
  return targets;
}

function looksUnresolvable(target) {
  if (!target) return true;
  if (/[$%]/.test(target)) return true;
  if (/[*?]/.test(target)) return true;
  return false;
}

function analyzeSegment(tokens) {
  if (tokens.length === 0) return null;
  // 跳过 sudo / env / 变量赋值等前缀
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === 'sudo' || token === 'doas' || token === 'command' || token === 'time') {
      index += 1;
      while (index < tokens.length && isFlag(tokens[index])) index += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index += 1;
      continue;
    }
    break;
  }
  const rest = tokens.slice(index);
  if (rest.length === 0) return null;
  const name = baseName(rest[0]).replace(/\.exe$/, '');

  if (TRASH_COMMANDS.has(name)) return { kind: 'trash', targets: [], recursive: false };

  if (name === 'git' && (rest[1] ?? '').toLowerCase() === 'clean') {
    const flags = rest.slice(2).filter((token) => isFlag(token));
    const forced = flags.some((flag) => /^-.*f/i.test(flag));
    if (!forced) return { kind: 'other', targets: [], recursive: false };
    return { kind: 'git-clean', targets: ['.'], recursive: true };
  }

  if (name === 'find') {
    if (!rest.some((token) => token === '-delete')) return { kind: 'other', targets: [], recursive: false };
    const roots = [];
    for (const token of rest.slice(1)) {
      if (token.startsWith('-') || token === '(' || token === '!') break;
      roots.push(token);
    }
    return { kind: 'find-delete', targets: roots.length ? roots : ['.'], recursive: true };
  }

  if (!DELETE_COMMANDS.has(name)) return { kind: 'other', targets: [], recursive: false };

  const targets = collectTargets(rest.slice(1));
  const recursive = rest
    .slice(1)
    .filter((token) => isFlag(token))
    .some((flag) => RECURSIVE_FLAGS.has(flag) || /^-[a-z]*r[a-z]*$/i.test(flag));
  return {
    kind: name === 'remove-item' || name === 'ri' ? 'remove-item' : name,
    targets,
    recursive,
    unresolved: targets.filter((target) => looksUnresolvable(target)),
  };
}

/**
 * 解析一条命令里的删除动作。
 * 返回 `[{ kind, targets, recursive, unresolved, text }]`，只含删除类动作。
 */
export function findDeletes(command) {
  const text = String(command ?? '');
  if (!text.trim()) return [];
  const out = [];
  for (const segment of splitSegments(text)) {
    if (!segment.trim()) continue;
    const tokens = tokenize(segment);
    const analyzed = analyzeSegment(tokens);
    if (!analyzed) continue;
    if (analyzed.kind === 'other' || analyzed.kind === 'trash') continue;
    out.push({ ...analyzed, text: segment.trim() });
  }
  return out;
}

export const DELETE_META = { DELETE_COMMANDS, TRASH_COMMANDS, RECURSIVE_FLAGS };
