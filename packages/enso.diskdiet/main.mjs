/**
 * C盘瘦身 — EnsoCode 插件入口。把「给 AI 定的 5 条硬盘规矩」变成可执行的东西：
 *
 *   1. 工具包只装一份 → deps 工具体检共享缓存与重复依赖；
 *   2. 干完活必须验收收尾 → sweep 工具列出/清理本轮过程文件；
 *   3. 开工前先建草稿文件夹 → draft_dir 工具建草稿夹，规则里写死只往这里丢；
 *   4. 每月给隐藏文件夹体检 → health 工具列清单，月度定时提醒；
 *   5. 删除一律先进回收站 → tool_call 拦截 rm/del/git clean，改走 trash 工具。
 */

import fs from 'node:fs';
import path from 'node:path';
import { findDeletes } from './lib/delete.mjs';
import {
  DEFAULT_DRAFT_DIR,
  draftDir,
  ensoDataRoot,
  ensureDir,
  exists,
  expandUser,
  expectedProjectSessionTempRoot,
  homeDir,
  humanSize,
  isInside,
  measure,
  projectSessionTempRoot,
  realLocation,
  resolvePath,
  resolveProjectRoot,
  sessionSegments,
} from './lib/paths.mjs';
import { HEALTH_SCOPES, SWEEP_KINDS, scanDeps, scanHealth, scanSweep } from './lib/scan.mjs';
import { fallbackTrashRoot, toTrash } from './lib/trash.mjs';

const TOOL_PREFIX = 'plugin_enso-diskdiet__';
const TOOLS = ['draft_dir', 'sweep', 'trash', 'health', 'deps'];
const SHELL_TOOLS = new Set(['bash', 'powershell']);
const CONFIG_TTL_MS = 10_000;
const CONFIG_PRIME_MS = 1_500;
const DAY_MS = 86_400_000;
const NOTIFY_GAP_MS = 7 * DAY_MS;
const MAX_TRASH_BATCH = 200;

let ensoRef = null;
let configCache = { at: 0, value: {} };
let configPending = null;
let toolDisposables = [];
let eventDisposables = [];
let scheduleDisposables = [];

/* ------------------------------------------------------------------ 配置 */

function configValue() {
  return configCache.value || {};
}

function flag(name, fallback) {
  const value = configValue()[name];
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return !/^(false|0|off|no)$/i.test(value.trim());
  return fallback;
}

function number(name, fallback, min, max) {
  const raw = configValue()[name];
  const value = typeof raw === 'number' ? raw : Number.parseFloat(String(raw ?? ''));
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function text(name, fallback = '') {
  const raw = configValue()[name];
  return typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
}

function list(name) {
  const raw = configValue()[name];
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw
    .split(/[\r\n;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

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

/* ------------------------------------------------------------------ 状态 */

function statePath() {
  const dir = ensoRef?.dataDir;
  if (!dir) return null;
  return path.join(dir, 'checkup.json');
}

function readState() {
  const file = statePath();
  if (!file) return {};
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeState(patch) {
  const file = statePath();
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ ...readState(), ...patch }, null, 2)}\n`, 'utf8');
  } catch {
    /* 状态写不进去只影响提醒频率 */
  }
}

/* ------------------------------------------------------------------ 工具 */

function resolveRoot(ctx, override) {
  const explicit = typeof override === 'string' && override.trim() ? override.trim() : null;
  return resolveProjectRoot({ explicit, workspace: ctx?.projectRoot ?? null });
}

function draftName() {
  return text('draftDir', DEFAULT_DRAFT_DIR);
}

function projectDraft(projectRoot, sessionId) {
  return draftDir(projectRoot, draftName(), { sessionId });
}

/**
 * 允许直接删除的根：
 * - 无 sessionId（旧行为）：项目 Temp（草稿夹所在）+ 用户加的额外根；
 * - 有 sessionId：只允许本会话的 Temp 根 + 配置在 Temp 之外的草稿夹 + 用户加的额外根。
 * 经符号链接指到项目外的 Temp / 草稿夹不算。
 */
function directDeleteRoots(projectRoot, sessionId) {
  const roots = [];
  if (flag('deleteAllowTemp', true) && projectRoot) {
    const realProject = realLocation(projectRoot);
    const draft = projectDraft(projectRoot, sessionId);
    const hasSession = sessionSegments(sessionId).length > 0;
    if (hasSession) {
      const expectedOwn = expectedProjectSessionTempRoot(projectRoot, sessionId);
      if (expectedOwn && realProject && isInside(expectedOwn, realProject)) roots.push(expectedOwn);
      const tempBase = path.join(resolvePath(projectRoot), 'Temp');
      if (draft.ok && !isInside(draft.dir, tempBase) && isInside(realLocation(draft.dir), realProject)) {
        roots.push(draft.dir);
      }
    } else {
      for (const candidate of [path.join(resolvePath(projectRoot), 'Temp'), draft.ok ? draft.dir : null]) {
        if (candidate && isInside(realLocation(candidate), realProject)) roots.push(candidate);
      }
    }
  }
  for (const item of list('deleteAllowRoots')) roots.push(resolvePath(item));
  return roots;
}

/**
 * 直接删除判定用的物理允许根：本会话根用期望路径（不跟随会话目录段本身），
 * 旧版行为、Temp 外草稿夹与 deleteAllowRoots 仍按其物理位置比较。
 */
function directDeletePhysicalRoots(projectRoot, sessionId) {
  const roots = [];
  if (flag('deleteAllowTemp', true) && projectRoot) {
    const realProject = realLocation(projectRoot);
    if (realProject) {
      const draft = projectDraft(projectRoot, sessionId);
      const hasSession = sessionSegments(sessionId).length > 0;
      if (hasSession) {
        const expectedOwn = expectedProjectSessionTempRoot(projectRoot, sessionId);
        if (expectedOwn && isInside(expectedOwn, realProject)) roots.push(expectedOwn);
        const tempBase = path.join(resolvePath(projectRoot), 'Temp');
        if (draft.ok && !isInside(draft.dir, tempBase)) {
          const draftReal = realLocation(draft.dir);
          if (draftReal && isInside(draftReal, realProject)) roots.push(draftReal);
        }
      } else {
        for (const candidate of [path.join(resolvePath(projectRoot), 'Temp'), draft.ok ? draft.dir : null]) {
          if (!candidate) continue;
          const real = realLocation(candidate);
          if (real && isInside(real, realProject)) roots.push(real);
        }
      }
    }
  }
  for (const item of list('deleteAllowRoots')) {
    const real = realLocation(resolvePath(item));
    if (real) roots.push(real);
  }
  return roots;
}

async function toolDraftDir(args, ctx) {
  const resolved = resolveRoot(ctx, args?.root);
  if (!resolved.ok) {
    return {
      content: `ok=false\nerror: ${resolved.error}\n打开一个项目，或用 root 传入用户明确选择的项目根。`,
      details: { ok: false, error: resolved.error },
    };
  }
  const draft = projectDraft(resolved.projectRoot, ctx?.sessionId);
  if (!draft.ok) {
    return { content: `ok=false\nerror: ${draft.error}`, details: { ok: false, error: draft.error } };
  }
  const create = args?.create !== false;
  if (create) ensureDir(draft.dir);
  const existing = exists(draft.dir)
    ? await measure(draft.dir, { deadline: Date.now() + 2_000 })
    : { bytes: 0, files: 0 };
  return {
    content: [
      'ok=true',
      `draft: ${draft.dir}`,
      `exists: ${exists(draft.dir) ? 'true' : 'false'}`,
      `size: ${humanSize(existing.bytes)}（${existing.files} 个文件）`,
      '',
      '规矩：本轮所有过程文件（临时脚本、测试截图、转储、半成品、日志）都放这里。',
      '收尾时整目录清空即可，不用逐个判断；确认成果没问题再清。',
    ].join('\n'),
    details: { ok: true, draft: draft.dir, relative: draft.relative, bytes: existing.bytes },
  };
}

function sweepReport(result, applied) {
  const lines = [
    `ok=true`,
    `draft: ${result.draftDir ?? '(未知)'}`,
    `total: ${humanSize(result.totalBytes)}（${result.items.length} 项）`,
    applied ? 'mode: 已移入回收站' : 'mode: 只列清单（apply=false，什么都没动）',
    '',
  ];
  for (const item of result.items) {
    const mark = item.safe ? '可清' : '需确认';
    lines.push(`- [${mark}] ${humanSize(item.bytes)}  ${item.label}  ${item.path}`);
  }
  if (result.items.length === 0) lines.push('（没有找到过程文件）');
  if (result.truncated) lines.push('（结果已截断，先清一批再看）');
  lines.push('');
  lines.push(
    applied
      ? '都进了回收站，误删可还原。'
      : '把清单给用户过目；用户点头后用 apply=true，并在 paths 里写上要清的路径（只清点名且仍在清单里的项）。'
  );
  return lines.join('\n');
}

async function toolSweep(args, ctx) {
  const resolved = resolveRoot(ctx, args?.root);
  if (!resolved.ok) {
    return {
      content: `ok=false\nerror: ${resolved.error}`,
      details: { ok: false, error: resolved.error },
    };
  }
  const include = Array.isArray(args?.include)
    ? args.include.filter((item) => SWEEP_KINDS.includes(item))
    : SWEEP_KINDS;
  const result = await scanSweep(resolved.projectRoot, {
    include,
    draftName: draftName(),
    sessionId: ctx?.sessionId,
  });
  const apply = args?.apply === true;
  if (!apply) {
    return {
      content: sweepReport(result, false),
      details: { ok: true, applied: false, ...result },
    };
  }
  const named = (Array.isArray(args?.paths) ? args.paths : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
    .map((item) => resolvePath(item, resolved.projectRoot));
  if (named.length === 0) {
    return {
      content: `ok=false\nerror: apply=true 需要 paths：从清单里点名要清的路径，什么都没动。\n\n${sweepReport(result, false)}`,
      details: { ok: false, applied: false, error: 'paths is required', ...result },
    };
  }
  const listed = new Map(result.items.map((item) => [item.path, item]));
  const chosen = [...new Set(named)].map((item) => listed.get(item)).filter(Boolean);
  const notListed = [...new Set(named)].filter((item) => !listed.has(item));
  const picked = chosen.filter((item) => item.safe || args?.includeUnsafe === true);
  const skipped = chosen.filter((item) => !item.safe && args?.includeUnsafe !== true);
  const targets = picked.map((item) => item.path);
  const trashed = targets.length
    ? await toTrash(targets.slice(0, MAX_TRASH_BATCH), { trashRoot: trashRootOverride() })
    : [];
  const failed = trashed.filter((item) => !item.ok);
  const lines = [
    sweepReport({ ...result, items: picked, totalBytes: picked.reduce((sum, item) => sum + item.bytes, 0) }, true),
  ];
  if (skipped.length) lines.push(`跳过 ${skipped.length} 项需要确认的文件（includeUnsafe=true 才清）。`);
  if (notListed.length) lines.push(`没动 ${notListed.length} 项不在当前清单里的路径：${notListed.join('、')}`);
  if (failed.length) lines.push(`失败 ${failed.length} 项：${failed.map((item) => item.path).join('、')}`);
  return {
    content: lines.join('\n'),
    details: { ok: failed.length === 0, applied: true, trashed, skipped: skipped.length, notListed, ...result },
  };
}

function trashRootOverride() {
  const raw = text('trashDir');
  return raw ? resolvePath(raw) : undefined;
}

/** 文件系统里的身份（dev + inode）：大小写、Unicode 写法、8.3 短名、.. 都绕不过去 */
function entryKey(target, { follow }) {
  try {
    const stat = follow ? fs.statSync(target) : fs.lstatSync(target);
    return stat.ino ? `${stat.dev}:${stat.ino}` : null;
  } catch {
    return null;
  }
}

/** 不许整个移走的目录：家目录、项目根、EnsoCode 数据目录、回收站本身，以及它们的每一级上级 */
function guardedKeys(projectRoot) {
  const keys = new Set();
  const anchors = [
    homeDir(),
    path.join(homeDir(), '.Trash'),
    ensoDataRoot(),
    fallbackTrashRoot(trashRootOverride()),
    projectRoot,
  ];
  for (const anchor of anchors) {
    if (!anchor) continue;
    let current = resolvePath(anchor);
    for (;;) {
      const key = entryKey(current, { follow: true });
      if (key) keys.add(key);
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return keys;
}

function refuseTrash(target, guarded) {
  const resolved = resolvePath(target);
  if (!resolved) return 'empty path';
  const { root } = path.parse(resolved);
  if (resolved === root) return 'refuse to trash a filesystem root';
  const normalized = resolved.replace(/[\\/]+$/, '');
  if (/^[A-Za-z]:$/.test(normalized)) return 'refuse to trash a drive root';
  if (path.dirname(resolved) === root) return 'refuse to trash a top-level system directory';
  const key = entryKey(resolved, { follow: false });
  if (key && guarded.has(key)) {
    return 'refuse to trash the home / project / app data / trash directory or one of their parents';
  }
  const home = resolvePath(process.env.USERPROFILE || process.env.HOME || '');
  if (home && normalized.toLowerCase() === home.toLowerCase()) return 'refuse to trash the home directory';
  return null;
}

async function toolTrash(args, ctx) {
  const raw = Array.isArray(args?.paths) ? args.paths : typeof args?.path === 'string' ? [args.path] : [];
  const paths = raw.map((item) => String(item ?? '').trim()).filter(Boolean);
  if (paths.length === 0) {
    return { content: 'ok=false\nerror: paths is required', details: { ok: false, error: 'paths is required' } };
  }
  if (paths.length > MAX_TRASH_BATCH) {
    return {
      content: `ok=false\nerror: 一次最多 ${MAX_TRASH_BATCH} 项`,
      details: { ok: false, error: 'too many paths' },
    };
  }
  const resolved = resolveRoot(ctx, args?.root);
  const projectRoot = resolved.ok ? resolved.projectRoot : null;
  const guarded = guardedKeys(projectRoot);
  const refused = [];
  const accepted = [];
  for (const item of paths) {
    const target = projectRoot && !path.isAbsolute(item) ? resolvePath(item, projectRoot) : resolvePath(item);
    const reason = refuseTrash(target, guarded);
    if (reason) {
      refused.push({ path: target, error: reason });
      continue;
    }
    if (!exists(target)) {
      refused.push({ path: target, error: 'nothing to trash (missing or empty)' });
      continue;
    }
    accepted.push(target);
  }
  const dryRun = args?.dryRun === true;
  const results = await toTrash(accepted, { dryRun, trashRoot: trashRootOverride() });
  const failed = [...refused, ...results.filter((item) => !item.ok)];
  const lines = [`ok=${failed.length === 0 ? 'true' : 'false'}`, dryRun ? 'mode: 干跑，什么都没动' : 'mode: 已移入回收站', ''];
  for (const item of results) {
    lines.push(`- ${item.ok ? 'ok' : 'fail'} ${item.method}  ${item.path}${item.destination ? ` → ${item.destination}` : ''}${item.error ? `  ${item.error}` : ''}`);
  }
  for (const item of refused) lines.push(`- fail refused  ${item.path}  ${item.error}`);
  if (!dryRun && failed.length === 0) lines.push('', '需要还原时去系统回收站（插件兜底目录见设置 trashDir）。');
  return {
    content: lines.join('\n'),
    details: { ok: failed.length === 0, dryRun, results, refused },
  };
}

function healthReport(result, scope) {
  const lines = [
    'ok=true',
    `scope: ${scope}`,
    `阈值: ≥${result.minSizeMB} MB`,
    `合计: ${humanSize(result.totalBytes)}（列出 ${result.entries.length} 项，命中 ${result.scanned} 项）`,
    `插件兜底回收站: ${result.trash.root}（${result.trash.text}）`,
    '',
  ];
  for (const item of result.entries) {
    lines.push(`- ${item.text}  ${item.label}  ${item.path}`);
    if (item.note) lines.push(`    ${item.note}`);
  }
  if (result.entries.length === 0) lines.push('（没有超过阈值的目录，磁盘挺干净）');
  if (result.truncated) lines.push('（还有更多，调大 top 或缩小 scope 再看）');
  lines.push('');
  lines.push('这是体检清单：把清单交给用户确认，别自己动手删。用户点头后用 trash 工具。');
  return lines.join('\n');
}

async function toolHealth(args, ctx) {
  const scope = HEALTH_SCOPES.includes(args?.scope) ? args.scope : 'all';
  const resolved = resolveRoot(ctx, args?.root);
  const projectRoot = resolved.ok ? resolved.projectRoot : null;
  if (scope !== 'home' && scope !== 'enso' && !projectRoot) {
    return {
      content: `ok=false\nerror: ${resolved.error ?? 'project root unavailable'}`,
      details: { ok: false, error: 'project root unavailable' },
    };
  }
  const result = await scanHealth({
    projectRoot,
    scope,
    top: args?.top,
    minSizeMB: args?.minSizeMB ?? number('healthMinMB', 100, 0, 1_000_000),
    budgetMs: 8_000,
  });
  writeState({ lastHealthAt: Date.now() });
  return { content: healthReport(result, scope), details: { ok: true, scope, ...result } };
}

async function toolDeps(args, ctx) {
  const resolved = resolveRoot(ctx, args?.root);
  const projectRoot = resolved.ok ? resolved.projectRoot : null;
  const result = await scanDeps({ projectRoot, budgetMs: 6_000 });
  const lines = [
    'ok=true',
    `项目依赖目录合计: ${humanSize(result.totalDuplicateBytes)}（${result.duplicates.length} 处）`,
    '',
    '共享缓存位置：',
  ];
  for (const item of result.locations) {
    const size = item.exists ? item.text : '未使用';
    lines.push(`- ${size.padStart(10)}  ${item.key}  ${item.path}`);
  }
  if (result.duplicates.length) {
    lines.push('', '项目内依赖目录：');
    for (const item of result.duplicates) lines.push(`- ${item.text.padStart(10)}  ${item.relative}`);
  }
  lines.push('');
  if (result.suggestions.length) {
    lines.push('只装一份的建议：');
    for (const item of result.suggestions) lines.push(`- ${item}`);
  } else {
    lines.push('没发现明显重复：依赖与缓存已经是单份。');
  }
  lines.push('', '这是只读体检；要清哪一份，先用 health 看清单，再让用户确认。');
  return { content: lines.join('\n'), details: { ok: true, ...result } };
}

/* ------------------------------------------------------------------ 规矩 */

function rulesText(ctx) {
  const resolved = resolveProjectRoot({ workspace: ctx?.projectRoot ?? null });
  const root = resolved.ok ? resolved.projectRoot : '(未打开项目)';
  const sessionId = ctx?.sessionId;
  const hasSession = sessionSegments(sessionId).length > 0;
  const draft = resolved.ok ? projectDraft(resolved.projectRoot, sessionId) : null;
  const sessionRoot = resolved.ok ? projectSessionTempRoot(resolved.projectRoot, sessionId) : null;
  const sessionTempPath = sessionRoot ?? (hasSession ? '<project>/Temp/sessions/<会话>' : null);
  const draftPath = draft?.ok
    ? draft.dir
    : hasSession
      ? '<project>/Temp/sessions/<会话>/draft'
      : '<project>/Temp/draft';
  const days = number('healthEveryDays', 30, 1, 365);
  return [
    '[C盘瘦身] 硬盘五规矩（插件 enso.diskdiet 每轮注入，优先于默认习惯）',
    `1. 工具包只装一份：能公用的依赖 / 缓存只留一份，放固定位置，所有项目调用同一份，不要每个项目重装一遍。查重先用 ${TOOL_PREFIX}deps。当前项目根 ${root}。`,
    `2. 干完活必须验收收尾：确认成果没问题后，把本轮的过程文件清掉。用 ${TOOL_PREFIX}sweep 先列清单给用户看，用户点头后 apply=true 并在 paths 里点名要清的路径。`,
    `3. 开工前先建草稿文件夹：过程文件（临时脚本、测试截图、转储、半成品、日志）只写 ${draftPath}${hasSession ? `（本会话临时目录 ${sessionTempPath}）` : ''}，不要和正式文件混在一起。用 ${TOOL_PREFIX}draft_dir 拿路径并建目录。`,
    `4. 每 ${days} 天给隐藏文件夹体检一次：用 ${TOOL_PREFIX}health 列清单交用户人工确认，不要自己删应用数据。`,
    `5. 删除一律先进回收站：不要用 rm / del / Remove-Item / git clean 直接删，改用 ${TOOL_PREFIX}trash。只有草稿夹里的过程文件可以直接清空。`,
    ...(hasSession
      ? [`清理和直接删除只覆盖本会话自己的临时目录 ${sessionTempPath}，不会也不能碰其他会话的临时目录。`]
      : []),
    '桌面、下载、系统临时目录不是倾倒场；正式源码留在项目树里，不要塞进草稿夹。完整规则见 skill `diskdiet`。',
  ].join('\n');
}

/* ------------------------------------------------------------ 删除拦截 */

function shellCommand(input) {
  for (const key of ['command', 'cmd', 'script']) {
    const value = input?.[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function classifyDelete(projectRoot, deletion, sessionId) {
  const allowed = directDeletePhysicalRoots(projectRoot, sessionId);
  const base = projectRoot ?? process.cwd();
  const targets = deletion.targets.length ? deletion.targets : ['.'];
  const unresolved = [];
  const outside = [];
  for (const target of targets) {
    if (/[$%*?]/.test(target)) {
      unresolved.push(target);
      continue;
    }
    const resolved = path.isAbsolute(target) ? resolvePath(target) : resolvePath(target, base);
    const expanded = expandUser(target);
    const rawAbs = path.isAbsolute(expanded) ? expanded : `${base}${path.sep}${expanded}`;
    const real = realLocation(rawAbs, { follow: false });
    if (allowed.some((root) => isInside(real, root))) continue;
    outside.push(resolved);
  }
  if (unresolved.length === 0 && outside.length === 0) return null;
  return { outside, unresolved };
}

function deleteReason(projectRoot, deletion, verdict, sessionId) {
  const hasSession = sessionSegments(sessionId).length > 0;
  const draft = projectRoot ? projectDraft(projectRoot, sessionId) : null;
  const draftPath = draft?.ok
    ? draft.dir
    : hasSession
      ? '<project>/Temp/sessions/<会话>/draft'
      : '<project>/Temp/draft';
  const sessionRoot = projectRoot ? projectSessionTempRoot(projectRoot, sessionId) : null;
  const sessionTempPath = sessionRoot ?? (hasSession ? '<project>/Temp/sessions/<会话>' : null);
  const where = verdict.outside.length
    ? verdict.outside.map((item) => path.basename(item) || item).join('、')
    : verdict.unresolved.join('、');
  return [
    `C盘瘦身：拒绝直接删除（${deletion.kind}${deletion.recursive ? ' 递归' : ''} → ${where}）。`,
    '删除一律先进回收站。改用 ',
    `${TOOL_PREFIX}trash 工具（paths 传目标路径），误删可还原。`,
    hasSession
      ? `只有本会话临时目录 ${sessionTempPath}（草稿夹 ${draftPath}）里的过程文件可以直接清空，不能碰其他会话的临时目录；真要直接删，请让用户把路径加进设置 deleteAllowRoots，或由用户关掉 guardDelete。`
      : `只有草稿夹 ${draftPath} 里的过程文件可以直接清空；真要直接删，请让用户把路径加进设置 deleteAllowRoots，或由用户关掉 guardDelete。`,
    '如果这条命令其实只是在搜索 rm、unlink 这类字样，并不删除，把搜索模式用单引号包起来，或拆成多次 grep。',
  ].join('');
}

async function onToolCall(data, ctx) {
  refreshConfig();
  if (!flag('guardDelete', true)) return undefined;
  const toolName = String(data?.toolName ?? '');
  if (!SHELL_TOOLS.has(toolName)) return undefined;
  const rawInput = data?.input;
  const input = rawInput && typeof rawInput === 'object' ? rawInput : typeof rawInput === 'string' ? { command: rawInput } : {};
  const command = shellCommand(input);
  if (!command) return undefined;
  const deletions = findDeletes(command);
  if (deletions.length === 0) return undefined;
  const resolved = resolveProjectRoot({ workspace: ctx?.projectRoot ?? null });
  const projectRoot = resolved.ok ? resolved.projectRoot : null;
  const sessionId = ctx?.sessionId;
  for (const deletion of deletions) {
    const verdict = classifyDelete(projectRoot, deletion, sessionId);
    if (verdict) return { block: true, reason: deleteReason(projectRoot, deletion, verdict, sessionId) };
  }
  return undefined;
}

/* -------------------------------------------------------------- 定时体检 */

function checkupDue(now = Date.now()) {
  const state = readState();
  const days = number('healthEveryDays', 30, 1, 365);
  const last = Number(state.lastHealthAt ?? 0);
  const notified = Number(state.notifiedAt ?? 0);
  const dueAt = last > 0 ? last + days * DAY_MS : 0;
  const due = last === 0 ? false : now >= dueAt;
  const notify = due && now - notified > NOTIFY_GAP_MS;
  return { due, notify, last, days };
}

/* -------------------------------------------------------------- activate */

export async function activate(enso) {
  ensoRef = enso;
  const priming = refreshConfig({ force: true });
  if (priming) {
    await Promise.race([
      priming,
      new Promise((resolve) => {
        const timer = setTimeout(resolve, CONFIG_PRIME_MS);
        timer?.unref?.();
      }),
    ]);
  }

  try {
    const handlers = { draft_dir: toolDraftDir, sweep: toolSweep, trash: toolTrash, health: toolHealth, deps: toolDeps };
    for (const [name, handler] of Object.entries(handlers)) {
      toolDisposables.push(await enso.tools.register(name, handler));
    }
  } catch (error) {
    for (const dispose of toolDisposables.reverse()) {
      try {
        dispose?.();
      } catch {
        /* 尽力回滚 */
      }
    }
    toolDisposables = [];
    throw error;
  }

  eventDisposables = [
    enso.events.on('before_agent_start', (_data, ctx) => {
      refreshConfig();
      return { append: rulesText(ctx) };
    }),
    enso.events.on('tool_call', onToolCall),
  ];

  scheduleDisposables = [enso.schedules.register('checkup', async () => {
    refreshConfig();
    const due = checkupDue();
    if (!due.notify) return;
    writeState({ notifiedAt: Date.now() });
    try {
      await enso.ui?.notify?.(
        '该给硬盘做体检了',
        `已经 ${due.days} 天没体检。在任意会话里说「体检一下磁盘」，我会列一张隐藏目录清单交你确认。`,
        { key: 'disk-checkup' }
      );
    } catch {
      /* 通知失败不影响规则 */
    }
  })];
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
  for (const dispose of scheduleDisposables) {
    try {
      dispose?.();
    } catch {
      /* 已经卸载 */
    }
  }
  scheduleDisposables = [];
  configCache = { at: 0, value: {} };
  ensoRef = null;
}

export {
  TOOLS,
  TOOL_PREFIX,
  checkupDue,
  classifyDelete,
  deleteReason,
  directDeleteRoots,
  onToolCall,
  rulesText,
  toolDeps,
  toolDraftDir,
  toolHealth,
  toolSweep,
  toolTrash,
};
