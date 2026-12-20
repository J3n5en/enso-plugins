/**
 * 路径工具：项目根校验、草稿夹、EnsoCode 数据目录、体积统计。
 * 纯本地只读（`ensureDraftDir` 是唯一会建目录的函数）。
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const WIN = process.platform === 'win32';
const DARWIN = process.platform === 'darwin';
const CASE_INSENSITIVE = WIN || DARWIN;
const MAX_SYMLINK_EXPANSIONS = 40;

export const DEFAULT_DRAFT_DIR = path.join('Temp', 'draft');
export const SESSION_TEMP_NAMESPACE = 'sessions';
export const MAX_SCAN_ENTRIES = 40_000;
const LSTAT_BATCH = 64;

function expandEnv(input) {
  let out = String(input ?? '');
  if (WIN) {
    out = out.replace(/%([^%]+)%/g, (all, name) => process.env[name] ?? all);
  }
  return out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (all, name) => process.env[name] ?? all);
}

export function expandUser(input) {
  const raw = expandEnv(String(input ?? '').trim());
  if (!raw) return raw;
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

export function resolvePath(input, base) {
  const expanded = expandUser(input);
  if (!expanded) return '';
  return base ? path.resolve(resolvePath(base), expanded) : path.resolve(expanded);
}

export function homeDir() {
  return resolvePath(os.homedir());
}

/** EnsoCode 的 userData：打包版 enso-code，开发版 enso-code-dev，ENSO_USER_DATA_DIR 可覆盖 */
export function ensoDataRoot() {
  const h = homeDir();
  const base = WIN
    ? process.env.APPDATA || path.join(h, 'AppData', 'Roaming')
    : DARWIN
      ? path.join(h, 'Library', 'Application Support')
      : process.env.XDG_CONFIG_HOME || path.join(h, '.config');
  const packaged = resolvePath(path.join(base, 'enso-code'));
  const candidates = [
    process.env.ENSO_USER_DATA_DIR ? resolvePath(process.env.ENSO_USER_DATA_DIR) : null,
    packaged,
    resolvePath(path.join(base, 'enso-code-dev')),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      /* 不存在就看下一个 */
    }
  }
  return packaged;
}

function foldKey(target, caseInsensitive = CASE_INSENSITIVE) {
  const normalized = path.normalize(String(target || ''));
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

function compareKey(target) {
  return foldKey(target, CASE_INSENSITIVE);
}

function insideRelation(rel) {
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

export function isInside(target, root, { caseInsensitive = CASE_INSENSITIVE } = {}) {
  if (!target || !root) return false;
  const t = resolvePath(target);
  const r = resolvePath(root);
  if (insideRelation(path.relative(r, t))) return true;
  if (!caseInsensitive) return false;
  return insideRelation(path.relative(foldKey(r, true), foldKey(t, true)));
}

/** 真实路径；不存在时返回 null */
export function realPath(target) {
  try {
    return fs.realpathSync(resolvePath(target));
  } catch {
    return null;
  }
}

/**
 * 真实位置：解析已存在部分里的符号链接，不存在的尾巴原样接上。
 * follow=false 时最后一段不跟随：rm / rename 对链接只动链接本身。
 * 物理遍历路径段，`..` 在符号链接解析之后再生效（与操作系统一致），
 * 不能被 path.resolve 先词法折叠掉。
 */
export function realLocation(target, { follow = true } = {}) {
  const raw = String(target ?? '');
  if (!raw) return '';
  const abs = path.isAbsolute(raw) ? raw : `${process.cwd()}${path.sep}${raw}`;
  const { root, parts } = splitLexical(abs);
  if (!root) return resolvePath(abs);
  const trailingSep = WIN ? /[\\/]$/.test(abs) : /\/$/.test(abs);
  if (!follow && !trailingSep && parts.length > 0) {
    const last = parts[parts.length - 1];
    if (last !== '.' && last !== '..') {
      const prefix = walkPhysical(root, parts.slice(0, -1), abs);
      if (prefix === null) return null;
      return path.join(prefix, last);
    }
  }
  return walkPhysical(root, parts, abs);
}

/** 只拆分，不折叠 `..`：保留路径段原样，交给物理遍历逐段处理 */
function splitLexical(abs) {
  const parsed = path.parse(abs);
  const root = parsed.root;
  if (!root) return { root: '', parts: [] };
  const remainder = abs.slice(root.length);
  const separator = WIN ? /[\\/]+/ : /\/+/;
  return { root, parts: remainder.split(separator).filter((part) => part !== '') };
}

function walkPhysical(root, parts, fallbackRaw) {
  let baseRoot = root;
  let current = root;
  let pending = parts.slice();
  let expansions = 0;
  while (pending.length) {
    const segment = pending.shift();
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (current !== baseRoot) current = path.dirname(current);
      continue;
    }
    const candidate = path.join(current, segment);
    let stat;
    try {
      stat = fs.lstatSync(candidate);
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        current = candidate;
        continue;
      }
      return resolvePath(fallbackRaw ?? candidate);
    }
    if (stat.isSymbolicLink()) {
      expansions += 1;
      if (expansions > MAX_SYMLINK_EXPANSIONS) return null;
      let linkTarget;
      try {
        linkTarget = fs.readlinkSync(candidate);
      } catch (error) {
        if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
          current = candidate;
          continue;
        }
        return resolvePath(fallbackRaw ?? candidate);
      }
      const targetRaw = path.isAbsolute(linkTarget)
        ? linkTarget
        : `${path.dirname(candidate)}${path.sep}${linkTarget}`;
      const rebuilt = pending.length ? `${targetRaw}${path.sep}${pending.join(path.sep)}` : targetRaw;
      const next = splitLexical(rebuilt);
      if (!next.root) return resolvePath(fallbackRaw ?? candidate);
      baseRoot = next.root;
      current = next.root;
      pending = next.parts;
      continue;
    }
    current = realPath(candidate) || candidate;
  }
  return current;
}

export function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

export function exists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

/** 只接受绝对、存在、不是文件系统根、不是 home / 数据目录本身的路径 */
export function validateProjectRoot(input) {
  const resolved = resolvePath(input);
  if (!resolved || !path.isAbsolute(resolved)) {
    return { ok: false, error: 'project root must be an absolute path' };
  }
  const real = realPath(resolved);
  if (!real) return { ok: false, error: 'project root does not exist' };
  if (!isDirectory(real)) return { ok: false, error: 'project root is not a directory' };
  if (compareKey(real) === compareKey(path.parse(real).root)) {
    return { ok: false, error: 'project root cannot be a filesystem root' };
  }
  for (const reserved of [homeDir(), ensoDataRoot()]) {
    if (compareKey(real) === compareKey(reserved)) {
      return { ok: false, error: 'project root cannot be the home or app data directory' };
    }
  }
  return { ok: true, projectRoot: real };
}

export function resolveProjectRoot({ explicit, workspace } = {}) {
  const candidate = explicit || workspace;
  if (!candidate) return { ok: false, error: 'workspace unavailable; pass root or open a project' };
  return validateProjectRoot(candidate);
}

/** 与宿主 src/agent/sessionTempDir.ts 一致的目录段算法 */
function sessionSegment(id) {
  const text = String(id ?? '');
  if (/^[A-Za-z0-9_-]{1,64}$/.test(text)) return text;
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function sessionSegments(sessionId) {
  const raw = String(sessionId ?? '');
  if (!raw) return [];
  const [conversation, ...rest] = raw.split('::');
  const segments = [sessionSegment(conversation)];
  if (rest.length) segments.push(sessionSegment(rest.join('::')));
  return segments;
}

/** 会话级 Temp 根：<project>/Temp/sessions/<seg...>；没有 sessionId 时返回 null */
export function projectSessionTempRoot(projectRoot, sessionId) {
  const segments = sessionSegments(sessionId);
  if (!segments.length || !String(projectRoot ?? '').trim()) return null;
  return path.join(resolvePath(projectRoot), 'Temp', SESSION_TEMP_NAMESPACE, ...segments);
}

/**
 * 期望的本会话 Temp 根（物理路径）：只跟随 Temp/sessions 命名空间以上部分，
 * 会话段本身不跟随符号链接，避免 Temp/sessions/S1 -> S2 把 S2 当成 S1。
 */
export function expectedProjectSessionTempRoot(projectRoot, sessionId) {
  const segments = sessionSegments(sessionId);
  if (!segments.length || !String(projectRoot ?? '').trim()) return null;
  const namespace = realLocation(
    path.join(resolvePath(projectRoot), 'Temp', SESSION_TEMP_NAMESPACE)
  );
  if (!namespace) return null;
  return path.join(namespace, ...segments);
}

/** 相对 root 的子路径，大小写不敏感平台也保留 target 的原始写法；不在里面返回 null */
function relativeInside(target, root, { caseInsensitive = CASE_INSENSITIVE } = {}) {
  const t = resolvePath(target);
  const r = resolvePath(root);
  const rel = path.relative(r, t);
  if (insideRelation(rel)) return rel;
  if (!caseInsensitive) return null;
  const relCi = path.relative(foldKey(r, true), foldKey(t, true));
  if (relCi === '') return '';
  if (!insideRelation(relCi)) return null;
  const wanted = relCi.split(path.sep).filter(Boolean);
  const parts = path.normalize(t).split(path.sep);
  return parts.slice(-wanted.length).join(path.sep);
}

/** 草稿夹名必须是项目内的相对子路径，不能是项目根本身 */
export function draftDir(projectRoot, name = DEFAULT_DRAFT_DIR, { sessionId } = {}) {
  const rel = String(name ?? '').trim() || DEFAULT_DRAFT_DIR;
  const normalized = path.normalize(rel);
  if (path.isAbsolute(normalized) || normalized === '..' || normalized.startsWith(`..${path.sep}`)) {
    return { ok: false, error: `draft dir must stay inside the project: ${rel}` };
  }
  const root = resolvePath(projectRoot);
  let target = path.join(root, normalized);
  if (!isInside(target, projectRoot) || isInside(projectRoot, target)) {
    return { ok: false, error: `draft dir escapes the project: ${rel}` };
  }
  let relative = normalized;
  const sessionRoot = projectSessionTempRoot(root, sessionId);
  if (sessionRoot) {
    const tempBase = path.join(root, 'Temp');
    if (isInside(target, tempBase)) {
      const sub = relativeInside(target, tempBase);
      if (sub !== null) {
        target = sub ? path.join(sessionRoot, sub) : sessionRoot;
        relative = path.relative(root, target);
      }
    }
  }
  return { ok: true, dir: target, relative };
}

export function ensureDir(target) {
  fs.mkdirSync(target, { recursive: true });
  return target;
}

export function humanSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0;
  let size = value;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  const digits = size >= 100 || index === 0 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(digits)} ${units[index]}`;
}

/**
 * 递归统计体积，带条目上限与截止时间，遇到超时就停（返回 partial: true）。
 * 不跟随符号链接。全程异步 IO：插件可能和别的插件共用一个进程，不能长时间占住事件循环。
 */
export async function measure(target, { maxEntries = MAX_SCAN_ENTRIES, deadline = Infinity } = {}) {
  const result = { bytes: 0, entries: 0, files: 0, dirs: 0, partial: false, missing: false };
  const stack = [resolvePath(target)];
  while (stack.length) {
    if (result.entries >= maxEntries || Date.now() > deadline) {
      result.partial = true;
      break;
    }
    const batch = stack.splice(-LSTAT_BATCH);
    const stats = await Promise.all(batch.map((item) => fs.promises.lstat(item).catch(() => null)));
    for (let index = 0; index < batch.length; index += 1) {
      const stat = stats[index];
      if (!stat) {
        result.missing = true;
        continue;
      }
      if (stat.isSymbolicLink()) {
        result.entries += 1;
        continue;
      }
      if (stat.isFile()) {
        result.bytes += stat.size;
        result.files += 1;
        result.entries += 1;
        continue;
      }
      if (!stat.isDirectory()) continue;
      result.dirs += 1;
      const names = await fs.promises.readdir(batch[index]).catch(() => []);
      for (const name of names) stack.push(path.join(batch[index], name));
    }
  }
  return result;
}

/** 目录的直接子项，按体积从大到小 */
export async function childSizes(dir, { deadline = Infinity, maxEntries = MAX_SCAN_ENTRIES } = {}) {
  let names;
  try {
    names = await fs.promises.readdir(resolvePath(dir));
  } catch {
    return [];
  }
  const items = [];
  for (const name of names) {
    const target = path.join(resolvePath(dir), name);
    let stat;
    try {
      stat = await fs.promises.lstat(target);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isFile()) {
      items.push({ name, path: target, bytes: stat.size, kind: 'file' });
      continue;
    }
    if (!stat.isDirectory()) continue;
    const measured = await measure(target, { deadline, maxEntries });
    items.push({ name, path: target, bytes: measured.bytes, kind: 'dir', partial: measured.partial });
  }
  return items.sort((a, b) => b.bytes - a.bytes);
}
