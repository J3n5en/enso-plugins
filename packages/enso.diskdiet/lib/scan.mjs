/**
 * 三件只读扫描：收尾清理候选（sweep）、隐藏目录体检（health）、工具包重复安装（deps）。
 * 全部只读，不删任何东西；清理由调用方交给 trash.mjs。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  childSizes,
  draftDir,
  ensoDataRoot,
  exists,
  expectedProjectSessionTempRoot,
  homeDir,
  humanSize,
  isDirectory,
  isInside,
  measure,
  projectSessionTempRoot,
  realLocation,
  resolvePath,
} from './paths.mjs';
import { trashUsage } from './trash.mjs';

const WIN = process.platform === 'win32';
const DARWIN = process.platform === 'darwin';

/** 公认可重建的缓存目录名（相对项目根，任意深度匹配） */
const PROJECT_CACHE_DIRS = [
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.turbo',
  '.nyc_output',
  '.parcel-cache',
  '.eslintcache',
  '.stylelintcache',
  '.gradle',
  '.tox',
  '.nox',
  'coverage',
  'htmlcov',
  'target/debug',
  'target/release',
  '.next/cache',
  'node_modules/.cache',
  'node_modules/.vite',
  '.venv/.cache',
];

const PROJECT_JUNK_FILE = /\.(?:log|tmp|temp|bak|orig|rej|dmp|stackdump|heapsnapshot|etl)$/i;
const MAX_SWEEP_DEPTH = 4;
const MAX_SWEEP_ITEMS = 400;

function deadlineFrom(ms) {
  return Date.now() + ms;
}

function withinDeadline(deadline) {
  return Date.now() < deadline;
}

async function walkDirs(root, { depth = MAX_SWEEP_DEPTH, deadline, visit, skipPaths = [] } = {}) {
  const skip = new Set(['.git', 'node_modules', '.hg', '.svn']);
  const stack = [{ dir: resolvePath(root), level: 0 }];
  while (stack.length && withinDeadline(deadline ?? Infinity)) {
    const { dir, level } = stack.pop();
    let names;
    try {
      names = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of names) {
      const target = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (skipPaths.some((skipPath) => isInside(target, skipPath))) continue;
      if (entry.isDirectory()) {
        await visit?.({ path: target, name: entry.name, level, kind: 'dir' });
        if (level + 1 < depth && !skip.has(entry.name)) stack.push({ dir: target, level: level + 1 });
        continue;
      }
      if (entry.isFile()) await visit?.({ path: target, name: entry.name, level, kind: 'file' });
    }
  }
}

/**
 * 收尾清理候选：草稿夹内容 + 白名单缓存目录 + 散落的日志/临时文件。
 * 返回 `{ items, totalBytes }`；`safe: false` 的项需要用户确认后再动。
 * 真实位置不在项目里的候选（经符号链接指到项目外）一律不列。
 */
export async function scanSweep(projectRoot, options = {}) {
  const include = new Set(options.include ?? ['draft', 'caches', 'logs']);
  const deadline = deadlineFrom(options.budgetMs ?? 4_000);
  const root = resolvePath(projectRoot);
  const realRoot = realLocation(root);
  const inProject = (target) => isInside(realLocation(target, { follow: false }), realRoot);
  const sessionRoot = projectSessionTempRoot(root, options.sessionId);
  const expectedOwn = expectedProjectSessionTempRoot(root, options.sessionId);
  const sessionRootMatches = (() => {
    if (!sessionRoot || !expectedOwn || !exists(sessionRoot)) return false;
    const physical = realLocation(sessionRoot);
    if (!physical) return false;
    return (
      isInside(physical, expectedOwn) &&
      isInside(expectedOwn, physical) &&
      isInside(expectedOwn, realRoot)
    );
  })();
  const draft = draftDir(root, options.draftName, { sessionId: options.sessionId });
  const tempBase = path.join(root, 'Temp');
  const items = [];

  if (include.has('draft')) {
    if (sessionRoot) {
      if (sessionRootMatches) {
        const measured = await measure(sessionRoot, { deadline });
        items.push({
          path: sessionRoot,
          label: '本会话临时目录（草稿夹所在，整个目录可清空）',
          kind: 'draft',
          safe: true,
          bytes: measured.bytes,
          files: measured.files,
        });
      }
      if (draft.ok && !isInside(draft.dir, tempBase) && exists(draft.dir) && inProject(draft.dir)) {
        const measured = await measure(draft.dir, { deadline });
        items.push({
          path: draft.dir,
          label: '草稿夹（整个目录可清空）',
          kind: 'draft',
          safe: true,
          bytes: measured.bytes,
          files: measured.files,
        });
      }
    } else if (draft.ok && exists(draft.dir) && inProject(draft.dir)) {
      const measured = await measure(draft.dir, { deadline });
      items.push({
        path: draft.dir,
        label: '草稿夹（整个目录可清空）',
        kind: 'draft',
        safe: true,
        bytes: measured.bytes,
        files: measured.files,
      });
    }
  }

  // 会话模式下其它会话和旧版共享 Temp 里的东西一律不列、不清
  const skipPaths = sessionRoot ? [tempBase] : [];

  if (include.has('caches')) {
    for (const rel of PROJECT_CACHE_DIRS) {
      const target = path.join(root, ...rel.split('/'));
      if (!exists(target) || !inProject(target)) continue;
      const measured = await measure(target, { deadline });
      if (measured.bytes <= 0) continue;
      items.push({
        path: target,
        label: `缓存 ${rel}`,
        kind: 'cache',
        safe: true,
        bytes: measured.bytes,
        files: measured.files,
      });
    }
    await walkDirs(root, {
      depth: MAX_SWEEP_DEPTH,
      deadline,
      skipPaths,
      visit: async ({ path: target, name, kind }) => {
        if (items.length >= MAX_SWEEP_ITEMS) return;
        if (kind !== 'dir') return;
        if (!['__pycache__', '.cache', '.sass-cache'].includes(name)) return;
        if (items.some((item) => isInside(target, item.path))) return;
        const measured = await measure(target, { deadline });
        if (measured.bytes <= 0) return;
        items.push({
          path: target,
          label: `缓存 ${name}`,
          kind: 'cache',
          safe: true,
          bytes: measured.bytes,
          files: measured.files,
        });
      },
    });
  }

  if (include.has('logs')) {
    await walkDirs(root, {
      depth: MAX_SWEEP_DEPTH,
      deadline,
      skipPaths,
      visit: async ({ path: target, name, kind }) => {
        if (items.length >= MAX_SWEEP_ITEMS) return;
        if (kind !== 'file' || !PROJECT_JUNK_FILE.test(name)) return;
        if (items.some((item) => isInside(target, item.path))) return;
        let stat;
        try {
          stat = await fs.promises.stat(target);
        } catch {
          return;
        }
        items.push({
          path: target,
          label: '散落的日志 / 临时文件',
          kind: 'log',
          safe: false,
          bytes: stat.size,
          files: 1,
        });
      },
    });
  }

  items.sort((a, b) => b.bytes - a.bytes);
  const totalBytes = items.reduce((sum, item) => sum + item.bytes, 0);
  return { items, totalBytes, draftDir: draft.ok ? draft.dir : null, truncated: items.length >= MAX_SWEEP_ITEMS };
}

/** 已知会疯狂长大的隐藏目录：home / EnsoCode 数据目录 / 系统临时目录 */
function homeTargets() {
  const h = homeDir();
  const list = [
    ['.npm', 'npm 缓存'],
    ['.cache', '通用缓存（pip / uv / huggingface / playwright…）'],
    ['.cargo/registry', 'Cargo 依赖源'],
    ['.rustup', 'Rust 工具链'],
    ['.gradle', 'Gradle 缓存'],
    ['.m2', 'Maven 本地仓库'],
    ['.conda', 'Conda 包缓存'],
    ['.ollama', '本地模型'],
    ['.pnpm-store', 'pnpm 全局 store'],
    ['.yarn/cache', 'Yarn 缓存'],
    ['.nuget', 'NuGet 缓存'],
    ['.vscode/extensions', 'VS Code 扩展'],
    ['.local/share/Trash', '用户回收站'],
    ['.local/share/pnpm/store', 'pnpm store'],
    ['.docker', 'Docker 数据'],
    ['.lmstudio', 'LM Studio 模型'],
  ];
  if (WIN) {
    const local = process.env.LOCALAPPDATA;
    if (local) {
      list.push(
        ['AppData/Local/pip/Cache', 'pip 缓存'],
        ['AppData/Local/npm-cache', 'npm 缓存'],
        ['AppData/Local/pnpm-cache', 'pnpm 缓存'],
        ['AppData/Local/uv', 'uv 缓存'],
        ['AppData/Local/Yarn', 'Yarn 缓存'],
        ['AppData/Local/Docker', 'Docker 数据'],
        ['AppData/Local/Google/Chrome/User Data', 'Chrome 用户数据'],
        ['AppData/Local/Microsoft/Edge/User Data', 'Edge 用户数据'],
        ['AppData/Local/Temp', '系统临时目录']
      );
    }
  } else if (DARWIN) {
    list.push(
      ['Library/Caches', 'macOS 应用缓存'],
      ['Library/Logs', 'macOS 日志'],
      ['Library/Containers/com.docker.docker', 'Docker 数据'],
      ['Library/Application Support/Code', 'VS Code 数据']
    );
  }
  return list.map(([rel, label]) => ({ path: path.join(h, ...rel.split('/')), label }));
}

function ensoTargets() {
  const data = ensoDataRoot();
  return [
    { path: path.join(data, 'logs'), label: 'EnsoCode 日志' },
    { path: path.join(data, 'cache'), label: 'EnsoCode 缓存' },
    { path: path.join(data, 'Crashpad'), label: 'EnsoCode 崩溃转储' },
    { path: path.join(data, 'scratch'), label: 'EnsoCode 临时会话工作区' },
    { path: path.join(homeDir(), '.pi'), label: 'Agent 运行时数据（会话 / 图片）' },
  ];
}

/**
 * 体检：列出占用大的隐藏目录，交人工确认。永不删除。
 * `scope`: project | home | enso | all
 */
export async function scanHealth(options = {}) {
  const deadline = deadlineFrom(options.budgetMs ?? 6_000);
  const minBytes = Math.max(0, Number(options.minSizeMB ?? 100)) * 1024 * 1024;
  const top = Math.max(1, Math.min(50, Number(options.top ?? 15)));
  const scope = options.scope ?? 'all';
  const entries = [];

  const push = async (target, label, note) => {
    if (!withinDeadline(deadline)) return;
    if (!isDirectory(target)) return;
    const measured = await measure(target, { deadline });
    if (measured.bytes < minBytes) return;
    entries.push({
      path: target,
      label,
      note,
      bytes: measured.bytes,
      text: humanSize(measured.bytes),
      files: measured.files,
      partial: measured.partial,
    });
  };

  if ((scope === 'project' || scope === 'all') && options.projectRoot) {
    const root = resolvePath(options.projectRoot);
    for (const item of (await childSizes(root, { deadline })).slice(0, 20)) {
      if (item.bytes < minBytes) continue;
      entries.push({
        path: item.path,
        label: `项目内 ${item.name}`,
        note: item.name === 'node_modules' || item.name === '.venv' || item.name === 'venv'
          ? '依赖目录：可在多个项目间共享一份（见 deps）'
          : '项目内大目录，确认后再清',
        bytes: item.bytes,
        text: humanSize(item.bytes),
        partial: Boolean(item.partial),
      });
    }
  }

  if (scope === 'home' || scope === 'all') {
    for (const item of homeTargets()) {
      await push(item.path, item.label, '隐藏缓存：先确认没有正在跑的任务再清');
    }
  }

  if (scope === 'enso' || scope === 'all') {
    for (const item of ensoTargets()) {
      await push(item.path, item.label, '应用自己的数据：删之前确认没有要保留的会话');
    }
  }

  const trash = await trashUsage();
  entries.sort((a, b) => b.bytes - a.bytes);
  const picked = entries.slice(0, top);
  return {
    entries: picked,
    totalBytes: picked.reduce((sum, item) => sum + item.bytes, 0),
    scanned: entries.length,
    truncated: entries.length > picked.length,
    trash,
    minSizeMB: Number(options.minSizeMB ?? 100),
  };
}

/** 共享缓存/依赖的位置，判断「工具包是否只装了一份」 */
function sharedLocations() {
  const env = process.env;
  const h = homeDir();
  return [
    { key: 'npm 缓存', path: env.npm_config_cache || path.join(WIN ? env.LOCALAPPDATA || h : h, WIN ? 'npm-cache' : '.npm') },
    { key: 'pnpm store', path: env.PNPM_STORE_DIR || path.join(h, WIN ? 'AppData/Local/pnpm' : '.local/share/pnpm/store') },
    { key: 'pip 缓存', path: env.PIP_CACHE_DIR || path.join(WIN ? env.LOCALAPPDATA || h : h, WIN ? 'pip/Cache' : '.cache/pip') },
    { key: 'uv 缓存', path: env.UV_CACHE_DIR || path.join(WIN ? env.LOCALAPPDATA || h : h, WIN ? 'uv' : '.cache/uv') },
    { key: 'HuggingFace', path: env.HF_HOME || path.join(h, WIN ? '.cache/huggingface' : '.cache/huggingface') },
    { key: 'Cargo', path: env.CARGO_HOME || path.join(h, '.cargo') },
    { key: 'Go', path: env.GOCACHE || path.join(h, WIN ? 'AppData/Local/go-build' : '.cache/go-build') },
    { key: 'Gradle', path: env.GRADLE_USER_HOME || path.join(h, '.gradle') },
  ];
}

/**
 * 工具包只装一份：找出重复安装的依赖目录，并给出共享方案。
 */
export async function scanDeps(options = {}) {
  const deadline = deadlineFrom(options.budgetMs ?? 5_000);
  const root = options.projectRoot ? resolvePath(options.projectRoot) : null;
  const locations = [];
  for (const item of sharedLocations()) {
    const target = resolvePath(item.path);
    const measured = isDirectory(target)
      ? await measure(target, { deadline, maxEntries: 20_000 })
      : { bytes: 0, files: 0 };
    locations.push({
      key: item.key,
      path: target,
      bytes: measured.bytes,
      text: humanSize(measured.bytes),
      exists: measured.bytes > 0,
    });
  }

  const duplicates = [];
  if (root) {
    await walkDirs(root, {
      depth: 4,
      deadline,
      visit: async ({ path: target, name, kind }) => {
        if (kind !== 'dir') return;
        if (!['node_modules', '.venv', 'venv', 'env', '.conda'].includes(name)) return;
        const measured = await measure(target, { deadline, maxEntries: 20_000 });
        if (measured.bytes <= 0) return;
        duplicates.push({
          path: target,
          name,
          relative: path.relative(root, target) || name,
          bytes: measured.bytes,
          text: humanSize(measured.bytes),
        });
      },
    });
  }
  duplicates.sort((a, b) => b.bytes - a.bytes);
  const nodeModules = duplicates.filter((item) => item.name === 'node_modules');
  const venvs = duplicates.filter((item) => item.name !== 'node_modules');
  const suggestions = [];
  if (nodeModules.length > 1) {
    suggestions.push(
      `项目里有 ${nodeModules.length} 份 node_modules（合计 ${humanSize(
        nodeModules.reduce((sum, item) => sum + item.bytes, 0)
      )}）：改成 workspace + pnpm，store 共用一份，其余目录只留软链接。`
    );
  }
  if (venvs.length > 1) {
    suggestions.push(
      `项目里有 ${venvs.length} 个虚拟环境：只保留一个，其余删除；包缓存统一走 PIP_CACHE_DIR / UV_CACHE_DIR。`
    );
  }
  const scattered = locations.filter((item) => item.exists && item.bytes > 0);
  if (scattered.length >= 3) {
    suggestions.push(
      `共享缓存分散在 ${scattered.length} 处：把 npm / pnpm / pip / uv / HF 都指到同一个非系统盘目录（temp_env 能给现成脚本）。`
    );
  }
  return {
    locations,
    duplicates: duplicates.slice(0, 20),
    nodeModules,
    venvs,
    suggestions,
    totalDuplicateBytes: duplicates.reduce((sum, item) => sum + item.bytes, 0),
  };
}

export const SWEEP_KINDS = ['draft', 'caches', 'logs'];
export const HEALTH_SCOPES = ['project', 'home', 'enso', 'all'];
export { os };
