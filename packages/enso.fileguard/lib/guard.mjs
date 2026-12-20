/**
 * 路径分类器：判断一次写入是「项目内」还是「系统盘、桌面、下载、临时目录」。
 * 纯本地判断，不写盘、不联网。ESM，供 main.mjs 与单元测试共用。
 */

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const TMP_DIRNAME = 'Temp';
export const PROJECT_SESSIONS_DIR = 'sessions';
const SESSION_SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const WIN = process.platform === 'win32';
const DARWIN = process.platform === 'darwin';
const CASE_INSENSITIVE = WIN || DARWIN;

/**
 * 没有项目根时的两条拒绝理由。此时没有「项目盘」可比，进程 cwd 也不是写入方的工作目录，
 * 所以任何落点都没法核实：只有用户本轮点名的目标放行。
 */
const NO_PROJECT_ROOT = 'no project root; destination needs an explicit user request';
const NO_PROJECT_ROOT_RELATIVE = 'relative path without a known project root';
const REMOTE_RELATIVE = 'remote project; relative path resolves on the remote host';
const REMOTE_ABSOLUTE = 'remote project; destination is not a denied junk path';
const REMOTE_BLOCKED = 'remote (SSH) project: no project root check, only desktop/downloads/temp junk paths are blocked';

function lookupEnv(name) {
  if (Object.prototype.hasOwnProperty.call(process.env, name)) return process.env[name];
  if (WIN) {
    const lower = name.toLowerCase();
    for (const key of Object.keys(process.env)) {
      if (key.toLowerCase() === lower) return process.env[key];
    }
  }
  return undefined;
}

export function expandEnv(input) {
  let out = String(input ?? '');
  const replaceName = (name, original) => {
    const value = lookupEnv(name);
    return value == null ? original : value;
  };
  if (WIN) {
    out = out.replace(/%([^%]+)%/g, (all, name) => replaceName(name, all));
  }
  out = out.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (all, name) => replaceName(name, all));
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (all, name) => replaceName(name, all));
  out = out.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, name) => replaceName(name, all));
  return out;
}

export function expandUser(input) {
  const raw = expandEnv(String(input ?? '').trim());
  if (!raw) return raw;
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

export function isAbsolutePath(target) {
  if (!target) return false;
  if (path.isAbsolute(target)) return true;
  if (WIN && /^[a-zA-Z]:[\\/]/.test(target)) return true;
  if (target.startsWith('\\\\') || target.startsWith('//')) return true;
  return false;
}

/**
 * win32 的 path.resolve 会用「当前盘根 + 剩余段」解释 `/j/...`，当前盘取自进程 cwd，
 * 于是 `J:\code` 下的项目被算到 C 盘。
 *
 * 只认「单字母整段 + 至少一段后续路径」：`/j`、`/json/x` 这类不是盘符方言的 posix 路径
 * 原样返回，仍按当前盘解释。
 *
 * 方言按写入入口区分：
 * - 文件工具（shell 省略）跟 pi 的 normalizeWindowsShellPath 一致：/j、/mnt/j、/cygdrive/j 都是 J:；
 * - bash 是 Git Bash：只有 /j 是盘符，/mnt/j、/cygdrive/j 是 MSYS 根下的普通目录；`..` 先按 posix 收拢，
 *   因为 `/j/..` 是 MSYS 根而不是 J:\；
 * - powershell 不认盘符方言。
 */
function win32DrivePath(input, shell) {
  if (!WIN || shell === 'powershell') return input;
  const value = String(input ?? '');
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return value;
  const match =
    shell === 'bash'
      ? /^\/([a-z])\/(.+)$/i.exec(path.posix.normalize(value))
      : /^\/(?:mnt\/|cygdrive\/)?([a-z])\/(.+)$/i.exec(value);
  if (!match) return value;
  return `${match[1].toUpperCase()}:\\${match[2].replace(/\//g, '\\')}`;
}

export function resolvePath(input, base, shell) {
  const expanded = win32DrivePath(expandUser(input), shell);
  try {
    if (base && expanded && !isAbsolutePath(expanded)) {
      return path.resolve(resolvePath(base), expanded);
    }
    return path.resolve(expanded);
  } catch {
    return path.resolve(String(input ?? ''));
  }
}

function compareKey(target) {
  const normalized = path.normalize(String(target || ''));
  return CASE_INSENSITIVE ? normalized.toLowerCase() : normalized;
}

function foldKey(target) {
  return path.normalize(String(target || '')).toLowerCase();
}

/** 相对路径本身是否落在 root 内（不含 `..` 逃逸、不是绝对路径） */
function relativeInside(root, target) {
  const rel = path.relative(root, target);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

export function isRelativeTo(target, root, { caseInsensitive = CASE_INSENSITIVE } = {}) {
  if (!target || !root) return false;
  const resolvedTarget = resolvePath(target);
  const resolvedRoot = resolvePath(root);
  if (relativeInside(resolvedRoot, resolvedTarget)) return true;
  if (caseInsensitive) {
    // 大小写不敏感平台（或显式测试）：区分大小写的相对判定失败了也要再试折叠大小写的一次。
    if (relativeInside(foldKey(resolvedRoot), foldKey(resolvedTarget))) return true;
  }
  return false;
}

/**
 * 不折叠 `..` 的原始拼接：`path.resolve` 会按字面收拢 `..`，但 OS 是先把软链展开再处理 `..`，
 * 所以判定前必须保留原始字面路径，让 canonicalPath 按物理顺序走一遍。
 */
function rawJoin(base, ...parts) {
  let out = String(base ?? '');
  for (const part of parts) {
    const text = String(part ?? '');
    if (!text) continue;
    if (!out) {
      out = text;
      continue;
    }
    const hasSeparator = out.endsWith('/') || out.endsWith('\\');
    out = `${out}${hasSeparator ? '' : path.sep}${text}`;
  }
  return out;
}

/** 展开 ~ / 环境变量和 win32 盘符方言后，相对 base 拼出未规范化的原始绝对路径 */
export function rawAbsoluteTarget(input, base, shell) {
  const expanded = win32DrivePath(expandUser(input), shell);
  if (!expanded) return base ? String(base) : '';
  if (base && !isAbsolutePath(expanded)) return rawJoin(base, expanded);
  return expanded;
}

const SYMLINK_EXPANSION_LIMIT = 40;
const PATH_SEGMENT_SEPARATOR = WIN || path.sep === '\\' ? /[\\/]+/ : /\/+/;

/**
 * 解析到真实路径，按操作系统的方式逐段物理解析（不提前折叠 `..`）：
 * - 逐段 lstat，遇到软链就 readlink 并把剩余段接在软链目标后面从头再走一遍
 *   （于是「软链 + ..」、链式软链、悬空软链都和真实落盘一致）；
 * - `..` 作用在已经物理解析过的当前目录上；
 * - 不存在的尾段直接保留（路径不存在也能判定落点）；
 * - 根目录 lstat 失败（如 Linux 上的 `J:\` 模拟）返回 ok:false。
 */
export function canonicalPath(target) {
  const absolute = rawAbsoluteTarget(target, process.cwd());
  if (!absolute) return { ok: false };
  const initialRoot = path.parse(absolute).root;
  if (!initialRoot) return { ok: false };
  try {
    fs.lstatSync(initialRoot);
  } catch {
    return { ok: false };
  }

  let hadSymlink = false;
  let expansions = 0;
  let raw = absolute;

  while (true) {
    const rawRoot = path.parse(raw).root || initialRoot;
    let current = rawRoot;
    const segments = raw.slice(rawRoot.length).split(PATH_SEGMENT_SEPARATOR);
    let restarted = null;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        const parent = path.dirname(current);
        current = parent && parent !== current ? parent : current;
        continue;
      }
      const candidate = path.join(current, seg);
      let stat;
      try {
        stat = fs.lstatSync(candidate);
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
          current = candidate;
          continue;
        }
        return { ok: false };
      }
      if (stat.isSymbolicLink()) {
        hadSymlink = true;
        expansions += 1;
        if (expansions > SYMLINK_EXPANSION_LIMIT) return { ok: false };
        let linkTarget;
        try {
          linkTarget = fs.readlinkSync(candidate);
        } catch {
          return { ok: false };
        }
        const targetRaw = isAbsolutePath(linkTarget) ? linkTarget : rawJoin(path.dirname(candidate), linkTarget);
        const remaining = segments.slice(i + 1);
        restarted = remaining.length ? rawJoin(targetRaw, ...remaining) : targetRaw;
        break;
      }
      let real = candidate;
      try {
        real = fs.realpathSync(candidate);
      } catch {
        real = candidate;
      }
      if (compareKey(real) !== compareKey(candidate)) hadSymlink = true;
      current = real;
    }
    if (restarted == null) {
      return { ok: true, path: path.resolve(current), hadSymlink };
    }
    raw = restarted;
  }
}

export function driveOf(target) {
  const resolved = resolvePath(target);
  const parsed = path.parse(resolved);
  const root = String(parsed.root || '').replace(/\\/g, '/').toLowerCase();
  if (root && /^[a-z]:/.test(root)) return root.slice(0, 2);
  if (resolved.startsWith('\\\\') || resolved.startsWith('//')) return 'unc';
  if (root === '/') return '/';
  return '';
}

export function systemDrive() {
  if (!WIN) return '';
  const raw = process.env.SystemDrive || 'C:';
  return `${String(raw).replace(/[:\\]/g, '').slice(0, 1).toLowerCase()}:`;
}

function uniquePaths(items) {
  const unique = [];
  const seen = new Set();
  for (const item of items) {
    if (!item) continue;
    const resolved = resolvePath(item);
    const key = compareKey(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(resolved);
  }
  return unique;
}

function home() {
  return resolvePath(os.homedir());
}

function ensoDataCandidates() {
  const h = home();
  const base = WIN
    ? process.env.APPDATA || path.join(h, 'AppData', 'Roaming')
    : DARWIN
      ? path.join(h, 'Library', 'Application Support')
      : process.env.XDG_CONFIG_HOME || path.join(h, '.config');
  const override = process.env.ENSO_USER_DATA_DIR;
  return uniquePaths([
    override && isAbsolutePath(override) ? override : null,
    path.join(base, 'enso-code'),
    path.join(base, 'enso-code-dev'),
  ]);
}

/**
 * EnsoCode 的 userData 目录：打包版 `<appData>/enso-code`，开发版 `<appData>/enso-code-dev`，
 * 自动化可用 ENSO_USER_DATA_DIR 覆盖。优先取实际存在的那个。
 */
export function ensoDataRoot() {
  const candidates = ensoDataCandidates();
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      /* 不存在就看下一个 */
    }
  }
  return candidates[0];
}

/**
 * 宿主给每个会话的临时目录根：`<系统 Temp>/enso-session-temp[-<uid>]`，
 * 会话目录是它下面的一层（子会话再嵌一层）。PowerShell 工具说明会直接点名这个路径，
 * 所以它虽然长在系统临时目录里，仍然算「宿主认可的一次性文件去处」。
 */
export function sessionTempRoot() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  return resolvePath(path.join(os.tmpdir(), uid >= 0 ? `enso-session-temp-${uid}` : 'enso-session-temp'));
}

/**
 * 会话 id 的单段目录名，必须和宿主 EnsoCode（src/agent/sessionTempDir.ts）一致：
 * 安全字符原样使用，其余（含超长、路径分隔符、`..`）取 sha256 前 16 位十六进制。
 */
function sessionSegment(id) {
  const text = String(id ?? '');
  if (SESSION_SEGMENT_RE.test(text)) return text;
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * 会话 id 拆成目录段：`parent::child` 拆成两段（`parent` 下一层 `child`），
 * 多于两级子会话时把剩余部分（含 `::`）合成第二段，与宿主一致。
 * 没有会话 id 时返回空数组（老调用保持原布局）。
 */
export function sessionSegments(sessionId) {
  const text = sessionId == null ? '' : String(sessionId);
  if (!text) return [];
  const [conversation, ...rest] = text.split('::');
  return [sessionSegment(conversation), ...(rest.length ? [sessionSegment(rest.join('::'))] : [])];
}

/** 项目里当前会话的临时目录根：`<project>/Temp/sessions/<seg...>`；没有会话 id 时返回 null */
export function projectSessionTempRoot(projectRoot, sessionId) {
  const segments = sessionSegments(sessionId);
  if (!segments.length || !projectRoot) return null;
  return path.join(resolvePath(projectRoot), TMP_DIRNAME, PROJECT_SESSIONS_DIR, ...segments);
}

/** 宿主给该会话的临时目录：`<sessionTempRoot>/<seg...>`；没有会话 id 时返回 null */
export function hostSessionTempDir(sessionId) {
  const segments = sessionSegments(sessionId);
  if (!segments.length) return null;
  return path.join(sessionTempRoot(), ...segments);
}

function readXdgUserDirs(h) {
  const file = path.join(h, '.config', 'user-dirs.dirs');
  const out = {};
  let text = '';
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return out;
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^XDG_([A-Z_]+)_DIR="?([^"]+)"?/);
    if (!match) continue;
    let value = expandEnv(match[2]);
    if (value.startsWith('$HOME')) value = h + value.slice(5);
    out[match[1].toLowerCase()] = value;
  }
  return out;
}

const USER_MEDIA_XDG = {
  Desktop: 'desktop',
  Downloads: 'download',
  Documents: 'documents',
  Pictures: 'pictures',
  Music: 'music',
  Videos: 'videos',
  Movies: 'videos',
};

function userMediaRoots(h) {
  const xdg = readXdgUserDirs(h);
  const roots = Object.entries(USER_MEDIA_XDG).map(([name, xdgKey]) => xdg[xdgKey] || path.join(h, name));
  roots.push(path.join(h, 'OneDrive', 'Desktop'));
  roots.push(path.join(h, 'OneDrive', 'Documents'));
  roots.push(path.join(h, 'OneDrive', 'Downloads'));
  const pub = process.env.PUBLIC;
  if (pub) {
    roots.push(path.join(pub, 'Desktop'));
    roots.push(path.join(pub, 'Documents'));
    roots.push(path.join(pub, 'Downloads'));
  }
  return roots;
}

function windowsSystemRoots() {
  if (!WIN) return [];
  const systemRoot = process.env.SystemRoot || process.env.windir;
  const systemDriveLetter = systemDrive();
  const driveRoot = systemDriveLetter ? `${systemDriveLetter}\\` : '';
  return [
    process.env.TEMP,
    process.env.TMP,
    process.env.TMPDIR,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Temp'),
    systemRoot && path.join(systemRoot, 'Temp'),
    systemRoot,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.ProgramW6432,
    process.env.ProgramData,
    driveRoot && path.join(driveRoot, 'Temp'),
    driveRoot && path.join(driveRoot, 'Windows'),
  ];
}

function posixSystemRoots() {
  if (WIN) return [];
  return [
    '/tmp',
    '/var/tmp',
    '/var/cache',
    '/var/log',
    '/private/tmp',
    '/private/var/tmp',
    '/usr',
    '/bin',
    '/sbin',
    '/etc',
    '/opt',
    '/System',
    '/Library',
    '/Applications',
  ];
}

export function junkRoots() {
  const h = home();
  const dataDirs = ensoDataCandidates();
  const ensoJunk = dataDirs.flatMap((data) => [
    path.join(data, 'scratch'),
    path.join(data, 'logs'),
    path.join(data, 'cache'),
    path.join(data, 'Crashpad'),
  ]);
  const roots = [
    ...userMediaRoots(h),
    os.tmpdir(),
    path.join(h, 'AppData', 'Local', 'Temp'),
    path.join(h, 'Library', 'Caches'),
    path.join(h, 'Library', 'Logs'),
    path.join(h, '.cache'),
    process.env.XDG_CACHE_HOME,
    ...ensoJunk,
    ...windowsSystemRoots(),
    ...posixSystemRoots(),
    process.env.TEMP,
    process.env.TMP,
    process.env.TMPDIR,
  ];
  return uniquePaths(roots);
}

function buildJunkEntries() {
  const entries = [];
  for (const raw of junkRoots()) {
    const info = canonicalPath(raw);
    if (info.ok) entries.push({ raw, canonical: info.path });
  }
  return entries;
}

function createEvalContext() {
  return {
    junkEntries: buildJunkEntries(),
    nestedEntries: null,
  };
}

function nestedReservedEntries(ctx) {
  if (ctx?.nestedEntries) return ctx.nestedEntries;
  const dataDirs = ensoDataCandidates();
  const nested = uniquePaths([
    os.tmpdir(),
    path.join(home(), 'AppData', 'Local', 'Temp'),
    process.env.TEMP,
    process.env.TMP,
    process.env.TMPDIR,
    process.env.SystemRoot,
    process.env.windir,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.ProgramW6432,
    process.env.ProgramData,
    ...dataDirs.flatMap((data) => [path.join(data, 'logs'), path.join(data, 'cache'), path.join(data, 'Crashpad')]),
    ...(WIN ? [] : posixSystemRoots()),
  ]);
  const entries = [];
  for (const root of nested) {
    const info = canonicalPath(root);
    if (info.ok) entries.push(info.path);
  }
  if (ctx) ctx.nestedEntries = entries;
  return entries;
}

function isFilesystemRoot(target) {
  const resolved = resolvePath(target);
  return compareKey(resolved) === compareKey(path.parse(resolved).root);
}

function isTempDumpName(target) {
  return path.basename(resolvePath(target)).toLowerCase() === TMP_DIRNAME.toLowerCase();
}

export function isReservedRoot(target, ctx) {
  const resolved = resolvePath(target);
  if (isFilesystemRoot(resolved) || isTempDumpName(resolved)) return true;
  const infoTarget = canonicalPath(resolved);
  const canonicalTarget = infoTarget.ok ? infoTarget.path : resolved;
  const exact = uniquePaths([
    home(),
    ...ensoDataCandidates(),
    path.join(home(), '.pi'),
    path.join(home(), '.claude'),
    path.join(home(), '.agents'),
    path.join(home(), 'AppData'),
    path.join(home(), 'AppData', 'Local'),
    path.join(home(), 'AppData', 'Roaming'),
    path.join(home(), 'AppData', 'LocalLow'),
    process.env.LOCALAPPDATA,
    process.env.APPDATA,
  ]);
  if (
    exact.some((item) => {
      const info = canonicalPath(item);
      const cmp = info.ok ? info.path : item;
      return compareKey(cmp) === compareKey(canonicalTarget);
    })
  ) {
    return true;
  }
  const junkEntries = ctx?.junkEntries ?? buildJunkEntries();
  if (junkEntries.some((entry) => compareKey(entry.canonical) === compareKey(canonicalTarget))) {
    return true;
  }
  return nestedReservedEntries(ctx).some(
    (root) => compareKey(root) === compareKey(canonicalTarget) || isRelativeTo(canonicalTarget, root)
  );
}

function owningProjectFromTemp(target, ctx) {
  const junkEntries = ctx?.junkEntries ?? buildJunkEntries();
  let current = resolvePath(target);
  let found = null;
  while (true) {
    if (isTempDumpName(current)) {
      const parent = path.dirname(current);
      if (parent !== current && !isFilesystemRoot(parent)) {
        const curInfo = canonicalPath(current);
        const curCanonical = curInfo.ok ? curInfo.path : current;
        const junkHit = junkEntries.some(
          (entry) => compareKey(entry.canonical) === compareKey(curCanonical) || isRelativeTo(curCanonical, entry.canonical)
        );
        if (!junkHit && !isReservedRoot(parent, ctx)) found = parent;
      }
    }
    const next = path.dirname(current);
    if (next === current) break;
    current = next;
  }
  return found;
}

export function validateProjectRoot(input, ctx) {
  const expanded = expandUser(input);
  if (!isAbsolutePath(expanded)) {
    return { ok: false, error: 'project root must be an absolute path' };
  }
  const evalCtx = ctx ?? createEvalContext();
  const resolved = resolvePath(expanded);
  const owner = owningProjectFromTemp(resolved, evalCtx);
  const candidate = owner || resolved;
  const info = canonicalPath(candidate);
  if (!info.ok) {
    return { ok: false, error: 'project root cannot be safely canonicalized' };
  }
  if (isFilesystemRoot(info.path) || isReservedRoot(info.path, evalCtx)) {
    return { ok: false, error: 'project root is a reserved system or junk directory' };
  }
  return { ok: true, projectRoot: candidate };
}

/** 校验一个「额外放行」的根：必须绝对、可规范化、且真实路径不在垃圾目录里 */
export function safeAllowedRoot(input, ctx) {
  const expanded = expandUser(input);
  if (!isAbsolutePath(expanded)) return null;
  const resolved = resolvePath(expanded);
  const info = canonicalPath(resolved);
  if (!info.ok || isFilesystemRoot(info.path)) return null;
  const junkEntries = ctx?.junkEntries ?? buildJunkEntries();
  const blocked = junkEntries.some((entry) => isRelativeTo(info.path, entry.canonical));
  return blocked ? null : resolved;
}

function safeRelativeTo(target, root) {
  const info = canonicalPath(root);
  return info.ok && isRelativeTo(target, info.path);
}

/** 用户明确要求时才允许的 Agent 自身配置路径 */
function allowedExceptions() {
  return uniquePaths([
    path.join(home(), '.pi', 'agent'),
    path.join(home(), '.claude', 'skills'),
    path.join(home(), '.agents', 'skills'),
    ...ensoDataCandidates().map((data) => path.join(data, 'plugins')),
  ]);
}

export function resolveToolRoot({ explicit, workspace } = {}) {
  const candidate = explicit || workspace;
  if (candidate) return validateProjectRoot(candidate);
  return { ok: false, error: 'workspace unavailable; pass root or open a workspace' };
}

export function tmpLayout(projectRoot, { sessionId } = {}) {
  const tmp = projectSessionTempRoot(projectRoot, sessionId) || path.join(resolvePath(projectRoot), TMP_DIRNAME);
  return {
    tmp,
    tests: path.join(tmp, 'tests'),
    scripts: path.join(tmp, 'scripts'),
    cache: path.join(tmp, 'cache'),
    out: path.join(tmp, 'out'),
  };
}

export function envAssignments({ projectRoot, sessionId } = {}) {
  const layout = tmpLayout(projectRoot, { sessionId });
  const ephemeral = layout.tmp;
  const cache = layout.cache;
  return {
    TMP: ephemeral,
    TEMP: ephemeral,
    TMPDIR: ephemeral,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONPYCACHEPREFIX: path.join(ephemeral, 'pycache'),
    PIP_CACHE_DIR: path.join(cache, 'pip'),
    UV_CACHE_DIR: path.join(cache, 'uv'),
    npm_config_cache: path.join(cache, 'npm'),
    npm_config_tmp: ephemeral,
    GOCACHE: path.join(cache, 'go'),
    GOTMPDIR: ephemeral,
    XDG_CACHE_HOME: cache,
    CARGO_TARGET_DIR: path.join(layout.tmp, 'target'),
    HF_HOME: path.join(cache, 'huggingface'),
  };
}

export function defaultShell() {
  return WIN ? 'powershell' : 'bash';
}

function validateEnvKey(key) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new Error(`invalid environment variable name: ${key}`);
  }
}

function bashQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function powershellQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function formatEnv(mapping, shell) {
  const dialect = shell || defaultShell();
  const entries = Object.entries(mapping);
  for (const [key] of entries) validateEnvKey(key);
  if (dialect === 'json') return `${JSON.stringify(mapping, null, 2)}\n`;
  if (dialect === 'powershell') {
    return `${entries.map(([key, value]) => `$env:${key} = ${powershellQuote(value)}`).join('\n')}\n`;
  }
  if (dialect === 'cmd') {
    for (const [, value] of entries) {
      if (/["%!\0\r\n]/.test(String(value))) {
        throw new Error(
          'cmd env assignments cannot contain double quotes, percent signs, exclamation marks, or control characters'
        );
      }
    }
    return `${entries.map(([key, value]) => `set "${key}=${value}"`).join('\r\n')}\r\n`;
  }
  return `${entries.map(([key, value]) => `export ${key}=${bashQuote(value)}`).join('\n')}\n`;
}

/**
 * 分类一次写入。
 * projectRoot 为 null 时相对路径一律拒绝；绝对路径只放行用户本轮点名且不在垃圾目录里的。
 * options.remote 为 true（SSH 项目，本机没有项目根）时写入落在远端：相对路径放行，绝对路径只拦垃圾目录。
 */
export function classify(inputPath, projectRoot, options = {}) {
  const evalCtx = createEvalContext();
  const extras = (options.extraRoots || []).map((item) => safeAllowedRoot(item, evalCtx)).filter(Boolean);
  const allowSessionTemp = options.allowSessionTemp === true;
  const shell = options.shell;
  const remote = options.remote === true;
  const sessionId = typeof options.sessionId === 'string' && options.sessionId ? options.sessionId : null;
  const raw = String(inputPath ?? '');

  if (!projectRoot) {
    if (remote && !isAbsolutePath(expandUser(raw))) {
      return { path: raw, projectRoot: null, allowed: true, reasons: [REMOTE_RELATIVE] };
    }
    const target = resolvePath(raw, process.cwd(), shell);
    // 没有项目根时相对路径没有可核实的基准：插件进程 cwd 不是写入方的工作目录，
    // 按它落盘再放行，就是把 `proc\x`、`root\x` 这类路径算到插件启动目录去写。
    // 点名也不放行：相对路径的「点名」只是原话里出现了 test、src 这类目录名，落点仍然无从核实。
    if (!isAbsolutePath(expandUser(raw))) {
      return {
        path: target,
        projectRoot: null,
        allowed: false,
        reasons: [NO_PROJECT_ROOT_RELATIVE],
      };
    }
    const rawTarget = rawAbsoluteTarget(raw, process.cwd(), shell);
    const verdict = judgeAbsolute(
      rawTarget,
      null,
      extras,
      options.explicit,
      evalCtx,
      allowSessionTemp,
      remote,
      sessionId,
      target
    );
    if (remote && !verdict.allowed) verdict.reasons.unshift(REMOTE_BLOCKED);
    return verdict;
  }

  const rootPolicy = validateProjectRoot(projectRoot, evalCtx);
  if (!rootPolicy.ok) {
    const fallbackRoot = resolvePath(projectRoot);
    const target = resolvePath(raw, fallbackRoot, shell);
    return { path: target, projectRoot: fallbackRoot, allowed: false, reasons: [rootPolicy.error] };
  }

  const effectiveRoot = rootPolicy.projectRoot;
  const target = resolvePath(raw, effectiveRoot, shell);
  const rawTarget = rawAbsoluteTarget(raw, effectiveRoot, shell);
  return judgeAbsolute(
    rawTarget,
    effectiveRoot,
    extras,
    options.explicit,
    evalCtx,
    allowSessionTemp,
    false,
    sessionId,
    target
  );
}

function anotherSessionTempDenied(target, root, canonicalTarget, canonicalTempDir) {
  return {
    path: target,
    projectRoot: root,
    allowed: false,
    reasons: [
      `another session's temp dir (not this session's temp dir ${canonicalTempDir || 'unknown'})`,
      `outside this session's temp dir ${canonicalTempDir || 'unknown'}`,
      `target is ${canonicalTarget}`,
    ],
  };
}

function judgeAbsolute(
  target,
  root,
  extras,
  explicit,
  evalCtx,
  allowSessionTemp = false,
  remote = false,
  sessionId = null,
  lexicalTarget = target
) {
  const lexical = lexicalTarget;
  const targetInfo = canonicalPath(target);
  if (!targetInfo.ok) {
    return {
      path: lexical,
      projectRoot: root,
      allowed: false,
      reasons: ['path could not be safely canonicalized'],
    };
  }

  const canonicalTarget = targetInfo.path;
  let canonicalRoot = null;

  if (root) {
    const rootInfo = canonicalPath(root);
    if (!rootInfo.ok) {
      return {
        path: lexical,
        projectRoot: root,
        allowed: false,
        reasons: ['project root could not be canonicalized'],
      };
    }
    canonicalRoot = rootInfo.path;
  }

  if (sessionId) {
    const segments = sessionSegments(sessionId);
    // 项目里的会话临时目录命名空间：只允许本会话自己的那一支，其他会话（含同会话其他子会话）一律拒绝。
    if (canonicalRoot) {
      const namespaceInfo = canonicalPath(path.join(canonicalRoot, TMP_DIRNAME, PROJECT_SESSIONS_DIR));
      if (namespaceInfo.ok && isRelativeTo(canonicalTarget, namespaceInfo.path)) {
        // 绝不规范化会话段本身：`Temp/sessions/S1 -> Temp/sessions/S2` 这种软链不能把 S2 变成 S1 自己的目录。
        const ownProject = path.join(namespaceInfo.path, ...segments);
        if (!isRelativeTo(canonicalTarget, ownProject)) {
          // 这些拒绝是硬拒绝：explicit / extraAllowed / allowSessionTemp 都不能覆盖。
          return anotherSessionTempDenied(lexical, root, canonicalTarget, ownProject);
        }
      }
    }

    // 宿主会话临时目录命名空间：只看命名空间内的落点；本会话自己的目录仍走原来的 allowSessionTemp / 垃圾目录判定。
    const hostRootInfo = canonicalPath(sessionTempRoot());
    if (hostRootInfo.ok && isRelativeTo(canonicalTarget, hostRootInfo.path)) {
      const ownHost = path.join(hostRootInfo.path, ...segments);
      if (!isRelativeTo(canonicalTarget, ownHost)) {
        return anotherSessionTempDenied(lexical, root, canonicalTarget, ownHost);
      }
    }
  }

  if (root) {
    if (isRelativeTo(canonicalTarget, canonicalRoot)) {
      return {
        path: lexical,
        projectRoot: root,
        allowed: true,
        reasons: ['inside project root'],
      };
    }
  }

  if (allowSessionTemp) {
    const sessionTemp = canonicalPath(sessionTempRoot());
    if (sessionTemp.ok && isRelativeTo(canonicalTarget, sessionTemp.path)) {
      return {
        path: lexical,
        projectRoot: root,
        allowed: true,
        reasons: ['inside EnsoCode session temp dir'],
      };
    }
  }

  for (const extra of extras) {
    if (safeRelativeTo(canonicalTarget, extra)) {
      return {
        path: lexical,
        projectRoot: root,
        allowed: true,
        reasons: [`inside allowed root ${extra}`],
      };
    }
  }

  if (allowedExceptions().some((exception) => safeRelativeTo(canonicalTarget, exception))) {
    return {
      path: lexical,
      projectRoot: root,
      allowed: Boolean(explicit),
      reasons: explicit
        ? ['agent-home exception']
        : ['outside project root', 'home-config path needs an explicit user request'],
    };
  }

  const reasons = root ? ['outside project root'] : [];
  const targetDrive = driveOf(canonicalTarget);
  const rootDrive = canonicalRoot ? driveOf(canonicalRoot) : '';
  const osDrive = systemDrive();

  if (targetDrive && rootDrive && targetDrive !== rootDrive) {
    reasons.push(`different volume ${targetDrive} vs project ${rootDrive}`);
    if (osDrive && targetDrive === osDrive) {
      reasons.push('system volume is blocked for project junk');
    }
  }

  for (const entry of evalCtx.junkEntries) {
    if (isRelativeTo(canonicalTarget, entry.canonical)) {
      reasons.push(`system/user junk path ${entry.raw}`);
      break;
    }
  }

  const blockedByPolicy = reasons.some(
    (reason) =>
      reason.startsWith('system/user junk path') || reason.includes('system volume is blocked')
  );

  if (!root && !blockedByPolicy) {
    if (remote) {
      return { path: lexical, projectRoot: null, allowed: true, reasons: [REMOTE_ABSOLUTE, ...reasons] };
    }
    return {
      path: lexical,
      projectRoot: null,
      allowed: Boolean(explicit),
      reasons: explicit
        ? ['explicit destination named by the user; no project root', ...reasons]
        : [NO_PROJECT_ROOT, ...reasons],
    };
  }

  if (explicit && !blockedByPolicy) {
    return {
      path: lexical,
      projectRoot: root,
      allowed: true,
      reasons: ['explicit destination named by the user', ...reasons],
    };
  }

  return { path: lexical, projectRoot: root, allowed: false, reasons };
}
