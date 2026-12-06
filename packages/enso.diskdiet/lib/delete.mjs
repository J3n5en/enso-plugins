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

const SEPARATORS = /(\|\||&&|;|\||\n|\r\n)/;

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
  const segments = text.split(SEPARATORS);
  const out = [];
  for (const segment of segments) {
    if (!segment || SEPARATORS.test(segment)) {
      SEPARATORS.lastIndex = 0;
      continue;
    }
    const tokens = tokenize(segment);
    const analyzed = analyzeSegment(tokens);
    if (!analyzed) continue;
    if (analyzed.kind === 'other' || analyzed.kind === 'trash') continue;
    out.push({ ...analyzed, text: segment.trim() });
  }
  return out;
}

export const DELETE_META = { DELETE_COMMANDS, TRASH_COMMANDS, RECURSIVE_FLAGS };
