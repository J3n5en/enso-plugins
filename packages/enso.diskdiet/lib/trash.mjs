/**
 * 跨平台「移到回收站」：Windows 走 Shell 回收站，macOS 进废纸篓，
 * Linux 先试 `gio trash`，最后都退回插件自己的可恢复目录（绝不永久删除）。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensoDataRoot, exists, homeDir, humanSize, measure, resolvePath } from './paths.mjs';

const WIN = process.platform === 'win32';
const DARWIN = process.platform === 'darwin';
const POWERSHELL_TIMEOUT_MS = 60_000;
const MAX_NAME_TRIES = 1_000;

/** 用 TAB 拼输出，避免 PowerShell 的反引号转义与 JS 模板字符串打架 */
const PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName Microsoft.VisualBasic",
  '$sep = [char]9',
  '$items = $env:ENSO_TRASH_PATHS | ConvertFrom-Json',
  'foreach ($item in $items) {',
  '  try {',
  '    if ([System.IO.Directory]::Exists($item)) {',
  "      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($item, 'OnlyErrorDialogs', 'SendToRecycleBin')",
  '    } elseif ([System.IO.File]::Exists($item)) {',
  "      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($item, 'OnlyErrorDialogs', 'SendToRecycleBin')",
  '    } else {',
  '      Write-Output ("missing" + $sep + $item)',
  '      continue',
  '    }',
  '    Write-Output ("ok" + $sep + $item)',
  '  } catch {',
  '    Write-Output ("fail" + $sep + $item + $sep + $_.Exception.Message)',
  '  }',
  '}',
].join('\n');

function run(bin, args, { env, timeout = POWERSHELL_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, {
        env: env ? { ...process.env, ...env } : undefined,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ ok: false, code: null, stdout: '', stderr: String(error?.message ?? error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 已经退出 */
      }
    }, timeout);
    timer?.unref?.();
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, code: null, stdout, stderr: String(error?.message ?? error) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout, stderr });
    });
  });
}

/** 只有确定不存在（ENOENT）才算空位；看不了（如 macOS 不给读废纸篓）一律当占用，免得 rename 覆盖回收站里的旧文件 */
function vacant(target) {
  try {
    fs.lstatSync(target);
    return false;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

function uniqueName(dir, name) {
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let index = 0; index < MAX_NAME_TRIES; index += 1) {
    const candidate = path.join(dir, index === 0 ? name : `${stem} (${index})${ext}`);
    if (vacant(candidate)) return candidate;
  }
  return null;
}

/** 只做同盘 rename；跨盘（EXDEV）不复制：大目录会同步拷很久，还会把别的盘的东西搬进系统盘 */
function moveInto(target, dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const destination = uniqueName(dir, path.basename(target));
    if (!destination) return { ok: false, error: `no free name in ${dir}` };
    fs.renameSync(target, destination);
    return { ok: true, destination };
  } catch (error) {
    if (error?.code === 'EXDEV') {
      return { ok: false, error: '目标在另一块磁盘上，没有移动；请在访达 / 资源管理器里手动删除' };
    }
    return { ok: false, error: String(error?.message ?? error) };
  }
}

function stamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** 插件自己的可恢复目录：不依赖系统回收站，任何平台都能用 */
export function fallbackTrashRoot(rootOverride) {
  return resolvePath(rootOverride || path.join(ensoDataRoot(), 'trash'));
}

function writeTrashInfo(infoDir, name, target) {
  try {
    fs.mkdirSync(infoDir, { recursive: true });
    const body = [
      '[Trash Info]',
      `Path=${encodeURI(resolvePath(target)).replace(/#/g, '%23')}`,
      `DeletionDate=${new Date().toISOString().replace(/\.\d+Z$/, '')}`,
      '',
    ].join('\n');
    fs.writeFileSync(path.join(infoDir, `${name}.trashinfo`), body, 'utf8');
  } catch {
    /* .trashinfo 只是让桌面环境能「还原」，写不了不影响文件已在回收站 */
  }
}

async function windowsTrash(targets) {
  const script = PS_SCRIPT;
  const result = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { env: { ENSO_TRASH_PATHS: JSON.stringify(targets) } }
  );
  if (!result.ok && !result.stdout) {
    return targets.map((target) => ({ path: target, ok: false, error: result.stderr.trim() || 'powershell failed' }));
  }
  const lines = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return targets.map((target) => {
    const line = lines.find((item) => item.endsWith(target) || item.includes(target));
    if (!line) return { path: target, ok: false, error: result.stderr.trim() || 'no output' };
    if (line.startsWith('ok\t')) return { path: target, ok: true, method: 'recycle-bin' };
    if (line.startsWith('missing\t')) return { path: target, ok: true, method: 'missing' };
    const parts = line.split('\t');
    return { path: target, ok: false, error: parts[2] || 'recycle bin refused' };
  });
}

async function linuxTrash(targets) {
  const results = [];
  const dataHome = process.env.XDG_DATA_HOME || path.join(homeDir(), '.local', 'share');
  for (const target of targets) {
    const viaGio = await run('gio', ['trash', '--', target], { timeout: 20_000 });
    if (viaGio.ok) {
      results.push({ path: target, ok: true, method: 'gio-trash' });
      continue;
    }
    const filesDir = path.join(dataHome, 'Trash', 'files');
    const infoDir = path.join(dataHome, 'Trash', 'info');
    const moved = moveInto(target, filesDir);
    if (moved.ok) {
      writeTrashInfo(infoDir, path.basename(moved.destination), target);
      results.push({ path: target, ok: true, method: 'xdg-trash', destination: moved.destination });
      continue;
    }
    results.push({ path: target, ok: false, error: moved.error || viaGio.stderr.trim() });
  }
  return results;
}

async function macTrash(targets) {
  const trash = path.join(homeDir(), '.Trash');
  return targets.map((target) => {
    const moved = moveInto(target, trash);
    return moved.ok
      ? { path: target, ok: true, method: 'finder-trash', destination: moved.destination }
      : { path: target, ok: false, error: moved.error };
  });
}

function fallbackTrash(targets, root) {
  const dir = path.join(fallbackTrashRoot(root), stamp());
  return targets.map((target) => {
    const moved = moveInto(target, dir);
    return moved.ok
      ? { path: target, ok: true, method: 'plugin-trash', destination: moved.destination }
      : { path: target, ok: false, error: moved.error };
  });
}

/**
 * 把路径移进回收站。`platform` 与 `trashRoot` 可注入，便于测试。
 * 返回每项结果；任何平台最终都不会永久删除。
 */
export async function toTrash(targets, options = {}) {
  const platform = options.platform ?? process.platform;
  const list = (targets || []).map((item) => resolvePath(item)).filter(Boolean);
  if (list.length === 0) return [];
  if (options.dryRun) {
    const deadline = Date.now() + 3_000;
    const planned = [];
    for (const target of list) {
      planned.push({ path: target, ok: true, method: 'dry-run', size: (await measure(target, { deadline })).bytes });
    }
    return planned;
  }
  const live = list.filter((target) => exists(target));
  const missing = list
    .filter((target) => !exists(target))
    .map((target) => ({ path: target, ok: true, method: 'missing' }));
  if (live.length === 0) return missing;

  let handled;
  if (platform === 'win32') handled = await windowsTrash(live);
  else if (platform === 'darwin') handled = await macTrash(live);
  else if (platform === 'linux') handled = await linuxTrash(live);
  else handled = live.map((target) => ({ path: target, ok: false, error: 'unsupported platform' }));

  const retry = handled.filter((item) => !item.ok).map((item) => item.path);
  if (retry.length) {
    const salvaged = fallbackTrash(retry, options.trashRoot);
    const byPath = new Map(salvaged.map((item) => [item.path, item]));
    handled = handled.map((item) => byPath.get(item.path) ?? item);
  }
  return [...handled, ...missing];
}

/** 回收站占了多少空间（体检用） */
export async function trashUsage(rootOverride) {
  const root = fallbackTrashRoot(rootOverride);
  const measured = await measure(root, { deadline: Date.now() + 3_000 });
  return { root, bytes: measured.bytes, text: humanSize(measured.bytes) };
}

export const TRASH_PLATFORM = WIN ? 'win32' : DARWIN ? 'darwin' : os.platform();
