/**
 * C盘防垃圾 — EnsoCode 插件入口。
 *
 * 三层护栏：
 *   1. before_agent_start 拦截 → 每轮往 system prompt 追加一段垃圾文件纪律；
 *   2. tool_call 拦截 → write / edit / apply_patch 的目标路径越界直接拒绝，
 *      bash / powershell 只在明显往垃圾目录写（重定向、-o、tee、cp 目标）时拒绝；
 *   3. 四个只读工具（project_root / check_path / temp_env / tmp_layout）+ 一个 skill。
 */

import os from 'node:os';
import path from 'node:path';
import {
  classify,
  defaultShell,
  envAssignments,
  expandUser,
  formatEnv,
  resolveToolRoot,
  tmpLayout,
} from './lib/guard.mjs';

const TOOL_PREFIX = 'plugin_enso-fileguard__';
const TOOLS = ['project_root', 'check_path', 'temp_env', 'tmp_layout'];
const SHELL_TOOLS = new Set(['bash', 'powershell']);
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch']);
const PATH_KEYS = new Set(['path', 'file_path', 'filepath', 'filename']);
const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+?)\s*$/gm;
const PATCH_MOVE = /^\*\*\* Move to: (.+?)\s*$/gm;
const NULL_SINKS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty', 'nul', '$null', 'con', 'con:', 'nul:']);
const CONFIG_TTL_MS = 10_000;
const CONFIG_PRIME_MS = 1_500;
const CONFIG_WAIT_MS = 300;

let ensoRef = null;
let configCache = { at: 0, value: {} };
let configPending = null;
let toolDisposables = [];
let eventDisposables = [];
const prompts = new Map();

/* ------------------------------------------------------------------ 配置 */

function configValue() {
  return configCache.value || {};
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer?.unref?.();
  });
}

/** 起一次异步配置刷新；返回 job 方便 activate 或过期时短暂等待 */
function refreshConfig({ force = false } = {}) {
  if (configPending) return configPending;
  if (!force && Date.now() - configCache.at < CONFIG_TTL_MS) return null;
  const get = ensoRef?.config?.get;
  if (typeof get !== 'function') return null;
  configPending = Promise.resolve()
    .then(() => get.call(ensoRef.config))
    .then((value) => {
      configCache = { at: Date.now(), value: value && typeof value === 'object' ? value : {} };
    })
    .catch(() => {
      configCache = { at: Date.now(), value: configCache.value || {} };
    })
    .finally(() => {
      configPending = null;
    });
  return configPending;
}

function flag(name, fallback) {
  const value = configValue()[name];
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return !/^(false|0|off|no)$/i.test(value.trim());
  return fallback;
}

function extraRoots() {
  const raw = configValue().extraAllowed;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw
    .split(/[\r\n;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/* ------------------------------------------------------------------ 工具 */

function resolveRoot(ctx, override) {
  const explicit = typeof override === 'string' && override.trim() ? override.trim() : null;
  return resolveToolRoot({ explicit, workspace: ctx?.projectRoot ?? null });
}

function layoutText(root) {
  const layout = tmpLayout(root);
  return [
    `projectRoot: ${root}`,
    `tmp: ${layout.tmp}`,
    `tests: ${layout.tests}`,
    `scripts: ${layout.scripts}`,
    `cache: ${layout.cache}`,
    `out: ${layout.out}`,
  ].join('\n');
}

async function toolProjectRoot(args, ctx) {
  const resolved = resolveRoot(ctx, args?.root);
  if (!resolved.ok) {
    return {
      content: `ok=false\nerror: ${resolved.error}\n打开一个项目，或用 root 传入用户明确选择的项目根。`,
      details: { ok: false, error: resolved.error },
    };
  }
  const projectRoot = resolved.projectRoot;
  return {
    content: `ok=true\n${layoutText(projectRoot)}`,
    details: { ok: true, projectRoot, tmp: tmpLayout(projectRoot) },
  };
}

async function toolCheckPath(args, ctx) {
  const refreshing = refreshConfig();
  if (refreshing) await Promise.race([refreshing, sleep(CONFIG_WAIT_MS)]);
  const target = String(args?.path ?? '').trim();
  if (!target) {
    return { content: 'ok=false\nerror: path is required', details: { ok: false, error: 'path is required' } };
  }
  const resolved = resolveRoot(ctx, args?.root);
  if (!resolved.ok) {
    return {
      content: `ok=false\nerror: ${resolved.error}\n打开一个项目，或用 root 传入用户明确选择的项目根。`,
      details: { ok: false, error: resolved.error },
    };
  }
  const result = classify(target, resolved.projectRoot, {
    explicit: args?.explicit === true,
    extraRoots: extraRoots(),
    allowSessionTemp: flag('allowSessionTemp', false),
  });
  const lines = [
    `ok=true`,
    `allowed=${result.allowed ? 'true' : 'false'}`,
    `path: ${result.path}`,
    `projectRoot: ${result.projectRoot}`,
    ...result.reasons.map((reason) => `reason: ${reason}`),
  ];
  if (!result.allowed) {
    lines.push(
      `改写到 ${tmpLayout(resolved.projectRoot).tmp}/{tests,scripts,cache,out}；不要重试同一路径。`
    );
  }
  return {
    content: lines.join('\n'),
    details: {
      ok: true,
      allowed: result.allowed,
      path: result.path,
      projectRoot: result.projectRoot,
      reasons: result.reasons,
    },
  };
}

async function toolTempEnv(args, ctx) {
  const resolved = resolveRoot(ctx, args?.root);
  if (!resolved.ok) {
    return {
      content: `ok=false\nerror: ${resolved.error}`,
      details: { ok: false, error: resolved.error },
    };
  }
  const projectRoot = resolved.projectRoot;
  const mapping = envAssignments({ projectRoot });
  const shell = ['powershell', 'cmd', 'bash', 'json'].includes(args?.shell) ? args.shell : defaultShell();
  const script = formatEnv(mapping, shell);
  return {
    content: `ok=true\nshell: ${shell}\n\n${script}`,
    details: { ok: true, projectRoot, shell, env: mapping, script },
  };
}

async function toolTmpLayout(args, ctx) {
  const resolved = resolveRoot(ctx, args?.root);
  if (!resolved.ok) {
    return {
      content: `ok=false\nerror: ${resolved.error}`,
      details: { ok: false, error: resolved.error },
    };
  }
  const projectRoot = resolved.projectRoot;
  return {
    content: `ok=true\n${layoutText(projectRoot)}\n\n按需创建这些目录；一次性文件放 Temp，正式源码留在项目树里。`,
    details: { ok: true, projectRoot, layout: tmpLayout(projectRoot) },
  };
}

/* -------------------------------------------------------------- 目标抽取 */

function cleanToken(raw) {
  let text = String(raw ?? '').trim();
  if (text.length > 1) {
    const first = text[0];
    if ((first === '"' || first === "'" || first === '`') && text.endsWith(first)) text = text.slice(1, -1);
  }
  return text.trim();
}

function looksLikePath(token) {
  if (!token) return false;
  const expanded = expandUser(token);
  if (!expanded) return false;
  if (expanded.startsWith('$') || expanded.startsWith('%') || expanded.includes('*') || expanded.includes('?')) {
    return false;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(expanded)) return false;
  return expanded.includes('/') || expanded.includes('\\') || /^[a-zA-Z]:/.test(expanded) || expanded.startsWith('~');
}

function patchTargets(text, push) {
  for (const pattern of [PATCH_FILE, PATCH_MOVE]) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) push(cleanToken(match[1]));
  }
}

function fileToolTargets(toolName, input) {
  const out = [];
  const seen = new Set();
  const push = (value) => {
    const text = cleanToken(value);
    if (!text || seen.has(text)) return;
    seen.add(text);
    out.push(text);
  };
  if (toolName === 'apply_patch') {
    for (const value of Object.values(input)) {
      if (typeof value === 'string' && value.includes('*** ')) patchTargets(value, push);
    }
  }
  for (const [key, value] of Object.entries(input)) {
    const lower = key.toLowerCase();
    if (PATH_KEYS.has(lower) && typeof value === 'string') push(value);
    if ((lower === 'edits' || lower === 'files') && Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === 'object' && typeof item.path === 'string') push(item.path);
      }
    }
  }
  return out;
}

/* ---------------------------------------------------------- shell 词法分析 */

const ESCAPABLE_OUTSIDE = new Set([' ', '\t', '"', "'", ';', '&', '|', '>', '<', '(', ')']);

/** 按未加引号的分隔符切分成命令段，并把每段切成词法 token（保留引号状态与重定向操作符） */
function parseShellSegments(command) {
  const text = String(command ?? '');
  const segments = [];
  let tokens = [];
  let current = '';
  let hasToken = false;
  let quoted = false;
  let quote = '';

  const flushToken = () => {
    if (!hasToken) return;
    tokens.push({ type: 'word', value: current, quoted });
    current = '';
    hasToken = false;
    quoted = false;
  };

  const flushSegment = () => {
    flushToken();
    if (tokens.length > 0) {
      segments.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === '\\')) {
        current += text[++i];
        continue;
      }
      if (ch === quote) {
        quote = '';
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      quoted = true;
      continue;
    }

    if (ch === '\\' && i + 1 < text.length && ESCAPABLE_OUTSIDE.has(text[i + 1])) {
      current += text[++i];
      hasToken = true;
      continue;
    }

    if (ch === '\n' || ch === '\r' || ch === ';') {
      flushSegment();
      continue;
    }

    if (ch === '|' || ch === '&') {
      const next = text[i + 1];
      if (ch === '&' && next === '>') {
        flushToken();
        if (text[i + 2] === '>') {
          tokens.push({ type: 'redir', value: '&>>' });
          i += 2;
        } else {
          tokens.push({ type: 'redir', value: '&>' });
          i += 1;
        }
        continue;
      }
      if (next === ch) i++;
      flushSegment();
      continue;
    }

    if (ch === '(' || ch === ')') {
      flushSegment();
      continue;
    }

    if (ch === '>') {
      // 检查紧挨在前面的单个 fd 数字（如 1> / 2>>）
      if (hasToken && !quoted && /^\d+$/.test(current)) {
        current = '';
        hasToken = false;
      } else {
        flushToken();
      }
      const next = text[i + 1];
      if (next === '&') {
        // fd 重定向（如 2>&1 / >&2），跳过紧跟的 fd
        tokens.push({ type: 'fdredir', value: '>&' });
        i += 1;
      } else if (next === '>' || next === '|') {
        tokens.push({ type: 'redir', value: `>${next}` });
        i += 1;
      } else {
        tokens.push({ type: 'redir', value: '>' });
      }
      continue;
    }

    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }

    current += ch;
    hasToken = true;
  }

  flushSegment();
  return segments;
}

const WRAPPER_COMMANDS = new Set(['sudo', 'env', 'command', 'nohup', 'time']);
const WRAPPER_VALUE_FLAGS = new Set(['-u', '-g', '-C', '--chdir', '-h', '-p', '-S']);
const COPY_MOVE_COMMANDS = new Set(['cp', 'mv', 'copy', 'move', 'copy-item', 'move-item', 'ln', 'install']);
const CREATE_COMMANDS = new Set(['touch', 'mkdir']);
const PS_WRITE_COMMANDS = new Set(['new-item', 'out-file', 'set-content', 'add-content']);

function commandBaseName(word) {
  const clean = String(word ?? '').replace(/\\/g, '/');
  const base = clean.split('/').pop() || '';
  return base.replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
}

function stripCommandLead(words) {
  let i = 0;
  while (i < words.length) {
    const word = words[i].value;
    if (!words[i].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      i++;
      continue;
    }
    const base = commandBaseName(word);
    if (!WRAPPER_COMMANDS.has(base)) break;
    i++;
    while (i < words.length && words[i].value.startsWith('-')) {
      const flag = words[i].value;
      i++;
      if (WRAPPER_VALUE_FLAGS.has(flag) && i < words.length) i++;
    }
  }
  return words.slice(i);
}

function collectPositional(args, valueFlags) {
  const out = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const val = args[i].value;
    if (!afterDoubleDash && val === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && val.startsWith('-') && val.length > 1) {
      if (valueFlags.has(val) || valueFlags.has(val.toLowerCase())) i++;
      continue;
    }
    out.push(val);
  }
  return out;
}

function shellTargets(command) {
  const text = String(command ?? '');
  if (!text.trim()) return [];
  const out = [];
  const seen = new Set();

  const push = (raw) => {
    const token = cleanToken(raw);
    if (!looksLikePath(token)) return;
    const key = token.toLowerCase();
    if (NULL_SINKS.has(key) || seen.has(key)) return;
    seen.add(key);
    out.push(token);
  };

  for (const segment of parseShellSegments(text)) {
    const words = [];
    for (let i = 0; i < segment.length; i++) {
      const tok = segment[i];
      if (tok.type === 'redir') {
        if (segment[i + 1]?.type === 'word') {
          push(segment[i + 1].value);
          i++;
        }
        continue;
      }
      if (tok.type === 'fdredir') {
        if (segment[i + 1]?.type === 'word') i++;
        continue;
      }
      words.push(tok);
    }

    const cmdWords = stripCommandLead(words);
    if (cmdWords.length === 0) continue;
    const cmd = commandBaseName(cmdWords[0].value);
    const args = cmdWords.slice(1);

    if (cmd === 'tee') {
      for (const target of collectPositional(args, new Set())) push(target);
      continue;
    }

    if (cmd === 'curl') {
      for (let i = 0; i < args.length; i++) {
        const val = args[i].value;
        if ((val === '-o' || val === '--output') && args[i + 1]) {
          push(args[++i].value);
        } else if (val.startsWith('--output=')) {
          push(val.slice('--output='.length));
        } else if (val.startsWith('-o') && val.length > 2) {
          push(val.slice(2));
        }
      }
      continue;
    }

    if (cmd === 'wget') {
      for (let i = 0; i < args.length; i++) {
        const val = args[i].value;
        if ((val === '-O' || val === '--output-document' || val === '-P' || val === '--directory-prefix') && args[i + 1]) {
          push(args[++i].value);
        } else if (val.startsWith('--output-document=')) {
          push(val.slice('--output-document='.length));
        } else if (val.startsWith('--directory-prefix=')) {
          push(val.slice('--directory-prefix='.length));
        }
      }
      continue;
    }

    if (cmd === 'xh' || cmd === 'aria2c' || cmd === 'iwr' || cmd === 'invoke-webrequest') {
      for (let i = 0; i < args.length; i++) {
        const val = args[i].value;
        const lower = val.toLowerCase();
        if ((lower === '-o' || lower === '--output' || lower === '-outfile' || lower === '-d' || lower === '--dir') && args[i + 1]) {
          push(args[++i].value);
        } else if (lower.startsWith('--output=')) {
          push(val.slice('--output='.length));
        } else if (lower.startsWith('--dir=')) {
          push(val.slice('--dir='.length));
        }
      }
      continue;
    }

    if (CREATE_COMMANDS.has(cmd)) {
      const valueFlags = cmd === 'mkdir' ? new Set(['-m', '--mode', '-Z', '--context']) : new Set(['-d', '--date', '-r', '--reference', '-t']);
      for (const target of collectPositional(args, valueFlags)) push(target);
      continue;
    }

    if (PS_WRITE_COMMANDS.has(cmd)) {
      let explicitPath = false;
      const valueFlags = new Set(['-encoding', '-value', '-itemtype', '-type', '-width', '-stream', '-delimiter']);
      for (let i = 0; i < args.length; i++) {
        const lower = args[i].value.toLowerCase();
        if ((lower === '-filepath' || lower === '-path' || lower === '-literalpath') && args[i + 1]) {
          push(args[++i].value);
          explicitPath = true;
        }
      }
      if (!explicitPath) {
        const positional = collectPositional(args, valueFlags);
        if (positional.length > 0) push(positional[0]);
      }
      continue;
    }

    if (COPY_MOVE_COMMANDS.has(cmd)) {
      let explicitDest = false;
      const valueFlags = new Set(['-S', '--suffix', '-m', '--mode', '-o', '--owner', '-g', '--group', '-t', '--target-directory', '-destination']);
      for (let i = 0; i < args.length; i++) {
        const val = args[i].value;
        const lower = val.toLowerCase();
        if ((val === '-t' || val === '--target-directory' || lower === '-destination') && args[i + 1]) {
          push(args[++i].value);
          explicitDest = true;
        } else if (val.startsWith('--target-directory=')) {
          push(val.slice('--target-directory='.length));
          explicitDest = true;
        }
      }
      if (!explicitDest) {
        const positional = collectPositional(args, valueFlags);
        if (positional.length >= 2) push(positional[positional.length - 1]);
      }
    }
  }

  return out;
}

function shellCommand(input) {
  for (const key of ['command', 'cmd', 'script']) {
    const value = input?.[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

/* -------------------------------------------------------------- 用户原话 */

function rememberPrompt(ctx, text) {
  const sessionId = ctx?.sessionId;
  if (!sessionId || typeof text !== 'string') return;
  prompts.set(sessionId, text.slice(0, 64 * 1024));
  if (prompts.size > 200) {
    const oldest = prompts.keys().next().value;
    if (oldest) prompts.delete(oldest);
  }
}

function normalizeForMatch(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isBroadRoot(normalized) {
  if (!normalized || normalized === '.' || normalized === '/' || normalized === '~') return true;
  if (/^[a-z]:$/.test(normalized)) return true;
  if (/^\/\/[^/]+(?:\/[^/]+)?$/.test(normalized)) return true;
  const homeNorm = normalizeForMatch(os.homedir());
  if (homeNorm && normalized === homeNorm) return true;
  return false;
}

function containsPathToken(haystack, needle) {
  if (!needle) return false;
  let from = 0;
  while (true) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) return false;
    const before = idx > 0 ? haystack[idx - 1] : '';
    const after = idx + needle.length < haystack.length ? haystack[idx + needle.length] : '';
    const leftOk = !before || !/[a-z0-9_.\-/]/.test(before);
    const rightOk = !after || after === '/' || !/[a-z0-9_-]/.test(after);
    if (leftOk && rightOk) return true;
    from = idx + 1;
  }
}

function pathVariants(rawPath) {
  const out = [];
  const norm = normalizeForMatch(rawPath);
  if (!isBroadRoot(norm)) out.push(norm);
  const homeNorm = normalizeForMatch(os.homedir());
  if (homeNorm && norm.startsWith(`${homeNorm}/`)) {
    const tilde = `~${norm.slice(homeNorm.length)}`;
    if (!isBroadRoot(tilde)) out.push(tilde);
  }
  return out;
}

/** 用户这轮点过这个路径（或其所在非根/非主目录的父目录）就当作 explicit */
function mentionedByUser(ctx, target) {
  const text = prompts.get(ctx?.sessionId);
  if (!text || !target) return false;
  const haystack = text.replace(/\\/g, '/').toLowerCase();
  const expanded = expandUser(target);
  const candidates = new Set([
    ...pathVariants(target),
    ...pathVariants(expanded),
    ...pathVariants(path.dirname(expanded)),
  ]);
  for (const item of candidates) {
    if (containsPathToken(haystack, item)) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ 规则 */

function rulesText(ctx) {
  const resolved = resolveToolRoot({ workspace: ctx?.projectRoot ?? null });
  const root = resolved.ok ? resolved.projectRoot : '(未打开项目)';
  const tmp = resolved.ok ? tmpLayout(resolved.projectRoot).tmp : '<project>/Temp';
  const sessionTempNote = flag('allowSessionTemp', false)
    ? '例外：已开启设置，shell 工具说明里点名给你的 `enso-session-temp` 会话临时目录可以用。'
    : '包括 `enso-session-temp` 会话临时目录也禁止（除非用户在插件设置里开启「放行宿主会话临时目录」）。';
  return [
    '[C盘防垃圾] 项目垃圾文件纪律（插件 enso.fileguard 每轮注入，优先于默认习惯）',
    `- 垃圾只待在当前项目的 Temp：测试、临时、草稿、日志、缓存、转储、截图产物只写 ${tmp}/{tests,scripts,cache,out}。当前项目根 ${root}。`,
    `- 禁止写：桌面、下载、文档、图片、音乐、视频、系统临时目录（%TEMP%、/tmp、/var/tmp、%LOCALAPPDATA%\\Temp）、Windows、Program Files、ProgramData、/usr、/etc、/opt、/Applications、Enso 的 logs / cache / scratch。${sessionTempNote}`,
    '- 项目不在系统盘时，不要往系统盘写任何项目产物；正式源码留在项目树里，不要塞进 Temp。',
    `- 写盘前用 ${TOOL_PREFIX}check_path 判断路径；allowed=false 必须换到 ${tmp}/{tests,scripts,cache,out}，不要原样重试。`,
    `- 跑会读 TMP/TEMP/缓存变量的工具前，先取 ${TOOL_PREFIX}temp_env，并在该 shell 里应用。`,
    '- 用户本轮明确点名的绝对路径可以写；桌面、下载、文档和系统临时目录仍然不行。完整规则见 skill `fileguard`。',
  ].join('\n');
}

/* ------------------------------------------------------------ tool_call */

function blockReason(result, label, remote) {
  const layout = result.projectRoot ? tmpLayout(result.projectRoot) : null;
  const where = layout ? `${layout.tmp}/{tests,scripts,cache,out}` : '<project>/Temp/';
  const reasons = result.reasons.length ? result.reasons.join('；') : 'outside project root';
  const advice = layout
    ? `改写到 ${where} 后重试；一次性文件用完即可删除，正式产物留在项目树里。`
    : remote
      ? '这是 SSH 远端项目，不需要打开本地项目：这里只拦桌面、下载、系统临时目录这类垃圾目录。换一个不在这些目录里的落点（例如远端项目里的 Temp/），不要原样重试。'
      : '没有已打开的项目，无从核实这个落点：先打开项目，或请用户点名一个具体的绝对路径。';
  return [
    `C盘防垃圾：拒绝写入 ${label}（${result.path}）。`,
    `原因：${reasons}。`,
    advice,
  ].join('');
}

function evaluate(ctx, targets, shell) {
  const root = resolveToolRoot({ workspace: ctx?.projectRoot ?? null });
  const projectRoot = root.ok ? root.projectRoot : null;
  // 宿主对 SSH 项目不给本机项目根，并标 projectRemote=true；旧宿主没有该字段，那时没有项目根只会是 SSH 会话。
  const remote = ctx?.projectRoot == null && ctx?.projectRemote !== false;
  const allowSessionTemp = flag('allowSessionTemp', false);
  for (const target of targets) {
    const result = classify(target, projectRoot, {
      explicit: mentionedByUser(ctx, target),
      extraRoots: extraRoots(),
      allowSessionTemp,
      shell,
      remote,
    });
    if (!result.allowed) return { result, target, remote };
  }
  return null;
}

async function onToolCall(data, ctx) {
  const refreshing = refreshConfig();
  if (refreshing) await Promise.race([refreshing, sleep(CONFIG_WAIT_MS)]);
  if (!flag('enforce', true)) return undefined;
  const toolName = String(data?.toolName ?? '');
  const rawInput = data?.input;
  const input =
    typeof rawInput === 'string'
      ? { input: rawInput }
      : rawInput && typeof rawInput === 'object'
        ? rawInput
        : {};

  if (WRITE_TOOLS.has(toolName)) {
    const targets = fileToolTargets(toolName, input);
    if (targets.length === 0) return undefined;
    const hit = evaluate(ctx, targets);
    if (!hit) return undefined;
    return { block: true, reason: blockReason(hit.result, `工具 ${toolName} 的目标`, hit.remote) };
  }

  if (SHELL_TOOLS.has(toolName)) {
    if (!flag('guardShell', true)) return undefined;
    const targets = shellTargets(shellCommand(input));
    if (targets.length === 0) return undefined;
    const hit = evaluate(ctx, targets, toolName);
    if (!hit) return undefined;
    return { block: true, reason: blockReason(hit.result, `${toolName} 命令的写入目标`, hit.remote) };
  }

  return undefined;
}

/* -------------------------------------------------------------- activate */

export async function activate(enso) {
  ensoRef = enso;
  // 配置读取不阻塞加载：宿主可能仍在处理 init，卡住会让整个插件超时。
  const priming = refreshConfig({ force: true });
  if (priming) {
    await Promise.race([priming, sleep(CONFIG_PRIME_MS)]);
  }

  const disposables = [];
  try {
    disposables.push(
      await enso.tools.register('project_root', toolProjectRoot, {
        description:
          '解析当前打开的 EnsoCode 项目根与推荐的 Temp 布局。未打开项目且未传 root 时返回 ok=false；不要用 cwd、插件目录或猜出来的 git 根。',
        parameters: {
          type: 'object',
          properties: {
            root: {
              type: 'string',
              description: '可选的项目根覆盖；只在用户明确选择时使用，工具无法核实该选择。',
            },
          },
          additionalProperties: false,
        },
        timeoutMs: 20_000,
      })
    );
    disposables.push(
      await enso.tools.register('check_path', toolCheckPath, {
        description:
          '判断一次写入的路径是否允许。看 allowed，不要看 ok：ok=true 只表示分类成功。相对路径相对项目根解析，不是插件进程 cwd。allowed=false 时必须改到项目的 Temp。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '将要写入的路径' },
            root: {
              type: 'string',
              description: '可选的项目根覆盖；只在用户明确选择时使用。',
            },
            explicit: {
              type: 'boolean',
              description: '仅当本轮用户明确点名了这个绝对路径时置 true；桌面、下载、文档、系统临时目录仍然禁止。',
            },
          },
          required: ['path'],
          additionalProperties: false,
        },
        timeoutMs: 20_000,
      })
    );
    disposables.push(
      await enso.tools.register('temp_env', toolTempEnv, {
        description:
          '返回把 TMP/TEMP 与各类工具缓存关进项目 Temp 的环境变量赋值脚本（powershell / cmd / bash / json）。',
        parameters: {
          type: 'object',
          properties: {
            root: { type: 'string', description: '可选的项目根覆盖；只在用户明确选择时使用。' },
            shell: {
              type: 'string',
              enum: ['powershell', 'cmd', 'bash', 'json'],
              description: '脚本方言，缺省 Windows 用 powershell，其他系统用 bash。',
            },
          },
          additionalProperties: false,
        },
        timeoutMs: 20_000,
      })
    );
    disposables.push(
      await enso.tools.register('tmp_layout', toolTmpLayout, {
        description:
          '返回推荐的 <project>/Temp/{tests,scripts,cache,out} 布局，不创建任何文件。',
        parameters: {
          type: 'object',
          properties: {
            root: { type: 'string', description: '可选的项目根覆盖；只在用户明确选择时使用。' },
          },
          additionalProperties: false,
        },
        timeoutMs: 20_000,
      })
    );
    toolDisposables = disposables;
  } catch (error) {
    for (const dispose of disposables.reverse()) {
      try {
        dispose?.();
      } catch {
        /* 尽力回滚 */
      }
    }
    toolDisposables = [];
    throw error;
  }

  // 只订阅清单里声明过的两个拦截事件：多订阅未声明的事件会被宿主整包拒载。
  // 会话结束不清理 prompts 也无害：rememberPrompt 里按 200 条上限滚动淘汰。
  eventDisposables = [
    enso.events.on('before_agent_start', async (data, ctx) => {
      rememberPrompt(ctx, data?.prompt);
      const refreshing = refreshConfig();
      if (refreshing) await Promise.race([refreshing, sleep(CONFIG_WAIT_MS)]);
      return { append: rulesText(ctx) };
    }),
    enso.events.on('tool_call', onToolCall),
  ];
}

export function deactivate() {
  for (const dispose of toolDisposables) {
    try {
      dispose?.();
    } catch {
      /* 已经卸载 */
    }
  }
  toolDisposables = [];
  for (const dispose of eventDisposables) {
    try {
      dispose?.();
    } catch {
      /* 已经卸载 */
    }
  }
  eventDisposables = [];
  prompts.clear();
  configCache = { at: 0, value: {} };
  configPending = null;
  ensoRef = null;
}

export {
  TOOLS,
  TOOL_PREFIX,
  blockReason,
  evaluate,
  fileToolTargets,
  mentionedByUser,
  onToolCall,
  rememberPrompt,
  rulesText,
  shellTargets,
  toolCheckPath,
  toolProjectRoot,
  toolTempEnv,
  toolTmpLayout,
};
