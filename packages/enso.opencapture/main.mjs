import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('.', import.meta.url));

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SUPPORTED_DRAFT_EXTS = new Set(['.png', '.webm', '.mp4', '.gif']);
const INLINE_PNG_MAX_BYTES = 24 * 1024;
const MAX_PREVIEW_DATA_URL_CHARS = 48 * 1024;
const MAX_TOTAL_PREVIEW_CHARS = 320 * 1024;
const THUMB_CACHE_MAX = 64;
const MAX_DRAFTS = 50;
// 插件不常驻：宿主在最后一次调用后空闲 5 分钟回收进程并结束它拉起的子进程，
// 侧栏录屏单次上限留 20 秒余量，保证侧栏关着也能录完、落盘、写元数据
export const MAX_PANEL_RECORDING_MS = 280_000;
const MAX_JOB_OUTPUT_CHARS = 1024 * 1024;
const thumbnailCache = new Map();

export const PRESETS = Object.freeze([
  {
    id: 'pr_cinema',
    name: 'PR 精修大片',
    badge: '推荐',
    description: '1280px 30fps VP9 WebM，自动选定封面帧与高质感配色，适合直接贴进 GitHub / GitLab PR',
    format: 'webm',
    speed: 1.0,
    accent: '#4a8fff',
  },
  {
    id: 'fast_forward',
    name: '极速倍速版',
    badge: '2x 速',
    description: '2x 倍速压缩时长并导出 H.264 MP4，几秒看完全流程，适合飞书 / Slack / 微信快速分享',
    format: 'mp4',
    speed: 2.0,
    accent: '#58c98a',
  },
  {
    id: 'privacy_shield',
    name: '隐私打码版',
    badge: '隐私保护',
    description: '双通道不透明打码自动遮挡顶部地址栏与标签栏，防止泄露 Token、URL 或隐私信息',
    format: 'webm',
    speed: 1.0,
    accent: '#ef6b73',
  },
]);

const EXTRA_TOOL_DIRS = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/local/sbin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
];

/**
 * 给子进程用的环境：PATH 末尾补上 GUI 启动时常缺的 Homebrew / 系统目录。
 * 返回新对象，不改 process.env：main.mjs 跑在多个插件共享的宿主进程里。
 */
export function toolEnv(env = process.env, platform = process.platform) {
  if (platform === 'win32') return { ...env };
  const dirs = (env.PATH || '').split(':').filter(Boolean);
  const seen = new Set(dirs);
  for (const dir of EXTRA_TOOL_DIRS) if (!seen.has(dir)) dirs.push(dir);
  return { ...env, PATH: dirs.join(':') };
}

function defaultJobCommand(platform = process.platform) {
  // bin/run 负责找 Node >= 22，和 MCP 服务用同一个解释器；Windows 没有 sh，直接找 node
  return platform === 'win32'
    ? { command: process.env.ENSO_NODE || 'node', args: [join(ROOT, 'job.mjs')] }
    : { command: join(ROOT, 'bin', 'run'), args: ['job'] };
}

let jobCommand = defaultJobCommand();

/**
 * 起一个引擎子进程跑 `name`。返回 `{ child, promise }`；宿主会在插件停用时收掉这个子进程。
 */
function startJob(name, args = {}, { timeoutMs } = {}) {
  const child = spawn(jobCommand.command, [...jobCommand.args, name], {
    env: toolEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (stdout.length < MAX_JOB_OUTPUT_CHARS) stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-16 * 1024);
  });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(args));

  let timedOut = false;
  const timer = timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs)
    : null;

  const promise = new Promise((resolvePromise, reject) => {
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      let payload = null;
      try {
        payload = JSON.parse(stdout.trim().split('\n').at(-1));
      } catch {
        // 没有结果行：用 stderr 说明原因
      }
      if (payload?.ok) return resolvePromise(payload.result);
      const message = timedOut
        ? `OpenCapture 处理超时（${Math.round(timeoutMs / 1000)} 秒）`
        : payload?.error?.message ||
          stderr.trim().split('\n').slice(-3).join('\n') ||
          `OpenCapture 子进程异常退出（${signal || code}）`;
      const err = new Error(message);
      err.code = code === 127 ? 'NODE_MISSING' : payload?.error?.code;
      reject(err);
    });
  });
  return { child, promise };
}

function runJob(name, args, options) {
  return startJob(name, args, options).promise;
}

export function installCommandsFor(platform = process.platform) {
  if (platform === 'darwin') {
    return {
      ffmpeg: 'brew install ffmpeg',
      xcodeClt: 'xcode-select --install',
      node: 'brew install node',
    };
  }
  if (platform === 'win32') {
    return {
      ffmpeg: 'winget install Gyan.FFmpeg',
      xcodeClt: null,
      node: 'winget install OpenJS.NodeJS.LTS',
    };
  }
  return {
    ffmpeg: 'sudo apt update && sudo apt install -y ffmpeg',
    xcodeClt: null,
    node: 'curl -fsSL https://fnm.vercel.app/install | bash && fnm install 22',
  };
}

/**
 * Convert raw open-capture detectMediaToolchain() output into a beginner-friendly Chinese report.
 */
export function formatDoctorReport(raw, platform = process.platform) {
  const cmds = installCommandsFor(platform);
  // node_version 来自 bin/run 选中的 Node（MCP 服务同用），不是宿主进程自己的版本
  const nodeVersion = raw?.node_version || null;
  const nodeMajor = Number(String(nodeVersion || '').replace(/^v/, '').split('.')[0]) || 0;
  const nodeOk = nodeMajor >= 22;
  const remediations = [];

  if (!nodeOk) {
    remediations.push({
      id: 'node',
      severity: 'error',
      title: nodeVersion ? `Node.js 版本过低（当前 ${nodeVersion}）` : '没找到可用的 Node.js 22+',
      detail: nodeVersion
        ? 'OpenCapture 的侧栏和 MCP 服务都需要 Node.js 22 或更高版本。请升级后重启会话。'
        : `OpenCapture 的侧栏和 MCP 服务都需要 Node.js 22 或更高版本。${
            Array.isArray(raw?.issues) && raw.issues[0] ? `（${raw.issues[0]}）` : ''
          }`,
      command: cmds.node,
    });
  }

  if (!raw?.ffmpeg?.available) {
    remediations.push({
      id: 'ffmpeg',
      severity: 'error',
      title: '未检测到 FFmpeg',
      detail: '录屏、精修渲染与视频拼接依赖 FFmpeg。复制下方命令在终端执行安装，完成后点击「重新检测」。',
      command: cmds.ffmpeg,
    });
  }

  if (!raw?.ffprobe?.available) {
    remediations.push({
      id: 'ffprobe',
      severity: 'error',
      title: '未检测到 ffprobe',
      detail: 'ffprobe 通常随 FFmpeg 一同安装，用于读取视频分辨率、帧率与时长。',
      command: cmds.ffmpeg,
    });
  }

  if (raw?.ffmpeg?.available && !raw?.encoders?.['libvpx-vp9']) {
    remediations.push({
      id: 'vp9',
      severity: 'error',
      title: 'FFmpeg 缺少 libvpx-vp9 编码器',
      detail: '导出高质量 WebM 演示视频需要 libvpx-vp9 支持，请安装完整版 FFmpeg。',
      command: cmds.ffmpeg,
    });
  }

  if (raw?.ffmpeg?.available && !raw?.encoders?.libopus) {
    remediations.push({
      id: 'opus',
      severity: 'warning',
      title: 'FFmpeg 缺少 libopus 编码器',
      detail: '录制带系统声音的 WebM 需要 libopus 编码器；静音录屏仍可正常工作。',
      command: cmds.ffmpeg,
    });
  }

  if (platform === 'darwin' && raw?.native_capture && !raw.native_capture.swiftc_available) {
    remediations.push({
      id: 'xcode_clt',
      severity: 'warning',
      title: '未安装 Xcode Command Line Tools',
      detail: '安装后可列出所有应用窗口并支持单窗口精准录屏/截屏（未安装时仅支持全屏捕获）。',
      command: cmds.xcodeClt,
    });
  }

  const ready = Boolean(raw?.ok && nodeOk);
  return {
    ok: ready,
    ready,
    platform: raw?.platform || platform,
    arch: raw?.arch || process.arch,
    nodeVersion,
    nodeOk,
    ffmpeg: raw?.ffmpeg || { available: false, path: 'ffmpeg', version: null },
    ffprobe: raw?.ffprobe || { available: false, path: 'ffprobe', version: null },
    encoders: raw?.encoders || {},
    filters: raw?.filters || {},
    devices: raw?.devices || {},
    nativeCapture: raw?.native_capture || { backend: platform },
    issues: Array.isArray(raw?.issues) ? raw.issues : [],
    remediations,
    installCommands: cmds,
    checkedAt: new Date().toISOString(),
  };
}

export function formatSourcesReport(raw) {
  const permissionGranted = Boolean(raw?.permission_granted);
  const status = raw?.status || (permissionGranted ? 'ready' : 'permission_required');
  let remediationZh = null;
  if (status === 'permission_required') {
    remediationZh =
      '请在「系统设置 → 隐私与安全性 → 录屏与系统录音」中勾选 EnsoCode（或终端），然后重启应用或重新点击「请求录屏权限」。';
  } else if (status === 'helper_unavailable') {
    remediationZh =
      'macOS 窗口枚举辅助工具未就绪，请先安装 Xcode Command Line Tools（xcode-select --install）。';
  } else if (status === 'display_unavailable') {
    remediationZh = '未检测到图形显示环境（DISPLAY 未设置），无法进行桌面捕获。';
  }

  return {
    backend: raw?.backend || process.platform,
    status,
    permissionGranted,
    remediation: remediationZh || raw?.remediation || null,
    screens: Array.isArray(raw?.screens) ? raw.screens : [],
    windows: Array.isArray(raw?.windows) ? raw.windows : [],
    checkedAt: new Date().toISOString(),
  };
}

export async function ensureExecutable(file = join(ROOT, 'bin', 'run')) {
  if (process.platform === 'win32') return;
  const info = await stat(file);
  if ((info.mode & 0o111) !== 0o111) {
    await chmod(file, info.mode | 0o755);
  }
}

function timestampSlug(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(
    date.getHours()
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function sanitizeStem(raw, fallback = 'capture') {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

function draftIdFor(filePath) {
  return createHash('sha1').update(filePath).digest('hex').slice(0, 12);
}

async function readPngHeaderDims(filePath) {
  let fh;
  try {
    fh = await open(filePath, 'r');
    const buf = Buffer.alloc(24);
    const { bytesRead } = await fh.read(buf, 0, 24, 0);
    if (bytesRead < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC) || buf.toString('ascii', 12, 16) !== 'IHDR') {
      return null;
    }
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

async function readAdjacentSidecar(filePath) {
  const ext = extname(filePath);
  const sidecarPath = ext ? `${filePath.slice(0, -ext.length)}.json` : `${filePath}.json`;
  try {
    const raw = await readFile(sidecarPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.recording && parsed.capture) {
      return { path: sidecarPath, data: parsed };
    }
    return null;
  } catch {
    return null;
  }
}

function cacheThumbnail(key, value) {
  if (thumbnailCache.size >= THUMB_CACHE_MAX) {
    const oldest = thumbnailCache.keys().next().value;
    if (oldest !== undefined) thumbnailCache.delete(oldest);
  }
  thumbnailCache.set(key, value);
}

async function generateThumbnailDataUrl(filePath, st) {
  if (!st || st.size <= 0) return null;
  const cacheKey = `${filePath}|${st.mtimeMs}|${st.size}`;
  if (thumbnailCache.has(cacheKey)) return thumbnailCache.get(cacheKey);

  let dataUrl = null;
  if (st.size <= INLINE_PNG_MAX_BYTES) {
    try {
      const buf = await readFile(filePath);
      if (buf.subarray(0, 8).equals(PNG_MAGIC)) {
        const candidate = `data:image/png;base64,${buf.toString('base64')}`;
        if (candidate.length <= MAX_PREVIEW_DATA_URL_CHARS) dataUrl = candidate;
      }
    } catch {
      // non-fatal
    }
    cacheThumbnail(cacheKey, dataUrl);
    return dataUrl;
  }

  try {
    const jpegBuf = await new Promise((resolveThumb) => {
      execFile(
        process.env.FFMPEG_PATH || 'ffmpeg',
        [
          '-v',
          'error',
          '-i',
          filePath,
          '-frames:v',
          '1',
          '-vf',
          "scale='min(480,iw)':-2",
          '-q:v',
          '6',
          '-f',
          'image2pipe',
          '-vcodec',
          'mjpeg',
          'pipe:1',
        ],
        { encoding: 'buffer', maxBuffer: 256 * 1024, timeout: 5000, env: toolEnv(), windowsHide: true },
        (err, stdout) => {
          if (err || !Buffer.isBuffer(stdout) || stdout.length < 32) return resolveThumb(null);
          resolveThumb(stdout);
        },
      );
    });
    if (jpegBuf) {
      const candidate = `data:image/jpeg;base64,${jpegBuf.toString('base64')}`;
      if (candidate.length <= MAX_PREVIEW_DATA_URL_CHARS) dataUrl = candidate;
    }
  } catch {
    // non-fatal: return null thumbnail instead of exceeding RPC size limits
  }

  cacheThumbnail(cacheKey, dataUrl);
  return dataUrl;
}

export async function inspectDraftFile(filePath, source = 'plugin', { includePreview = true } = {}) {
  const resolved = resolve(filePath);
  const st = await lstat(resolved).catch(() => null);
  if (!st || !st.isFile() || st.isSymbolicLink()) return null;

  const ext = extname(resolved).toLowerCase();
  if (!SUPPORTED_DRAFT_EXTS.has(ext)) return null;

  const type = ext === '.png' ? 'image' : ext === '.gif' ? 'gif' : 'video';
  let width = null;
  let height = null;
  let durationMs = null;
  let previewDataUrl = null;
  let hasSidecar = false;

  if (type === 'image') {
    const dims = await readPngHeaderDims(resolved);
    if (dims) {
      width = dims.width;
      height = dims.height;
    }
    if (includePreview) {
      previewDataUrl = await generateThumbnailDataUrl(resolved, st);
    }
  } else {
    const sidecar = await readAdjacentSidecar(resolved);
    if (sidecar) {
      hasSidecar = true;
      width = sidecar.data?.recording?.dimensions?.width ?? null;
      height = sidecar.data?.recording?.dimensions?.height ?? null;
      durationMs = sidecar.data?.capture?.duration_ms ?? null;
    }
  }

  return {
    id: draftIdFor(resolved),
    name: basename(resolved),
    path: resolved,
    source,
    type,
    ext,
    size: st.size,
    mtimeMs: st.mtimeMs,
    updatedAt: new Date(st.mtimeMs).toISOString(),
    width,
    height,
    durationMs,
    previewDataUrl,
    hasSidecar,
  };
}

export function getDraftDirs(dataDir, projectRoot) {
  const dirs = [];
  if (dataDir) {
    dirs.push({ dir: join(dataDir, 'drafts'), source: 'plugin' });
  }
  if (projectRoot && typeof projectRoot === 'string') {
    dirs.push({ dir: join(projectRoot, '.open-capture'), source: 'workspace' });
  }
  return dirs;
}

// 只认真实目录：仓库里的 .open-capture 若是软链，指向哪就会把哪里的文件当草稿列出、删除
async function existingDraftDirs(dataDir, projectRoot) {
  const dirs = [];
  for (const entry of getDraftDirs(dataDir, projectRoot)) {
    const st = await lstat(entry.dir).catch(() => null);
    if (st?.isDirectory()) dirs.push(entry);
  }
  return dirs;
}

export async function listDrafts(dataDir, projectRoot, { previews = true } = {}) {
  const entries = [];
  const seen = new Set();

  for (const { dir, source } of await existingDraftDirs(dataDir, projectRoot)) {
    let names;
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const ext = extname(name).toLowerCase();
      if (!SUPPORTED_DRAFT_EXTS.has(ext)) continue;
      const fullPath = resolve(dir, name);
      if (seen.has(fullPath)) continue;
      seen.add(fullPath);
      const draft = await inspectDraftFile(fullPath, source, { includePreview: false });
      if (draft) entries.push(draft);
    }
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const limited = entries.slice(0, MAX_DRAFTS);
  if (!previews) return limited;

  let remainingBudget = MAX_TOTAL_PREVIEW_CHARS;
  for (const draft of limited) {
    if (draft.type !== 'image' || remainingBudget <= 0) continue;
    const st = { mtimeMs: draft.mtimeMs, size: draft.size };
    const preview = await generateThumbnailDataUrl(draft.path, st);
    if (preview && preview.length <= remainingBudget) {
      draft.previewDataUrl = preview;
      remainingBudget -= preview.length;
    }
  }

  return limited;
}

async function isInsideDir(targetPath, baseDir) {
  try {
    const realBase = await realpath(baseDir);
    const realTarget = await realpath(targetPath);
    const rel = relative(realBase, realTarget);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  } catch {
    return false;
  }
}

export async function assertAllowedDraftPath(targetPath, dataDir, projectRoot) {
  if (!targetPath || typeof targetPath !== 'string') {
    throw new Error('缺少文件路径');
  }
  const resolved = resolve(targetPath);
  if (SUPPORTED_DRAFT_EXTS.has(extname(resolved).toLowerCase())) {
    for (const { dir } of await existingDraftDirs(dataDir, projectRoot)) {
      if (await isInsideDir(resolved, dir)) {
        return resolved;
      }
    }
  }
  throw new Error('出于安全限制，仅允许操作 OpenCapture 草稿目录或工作区 .open-capture 内的截图与视频');
}

function runCommand(cmd, args) {
  return new Promise((resolvePromise, reject) => {
    execFile(cmd, args, { timeout: 10000, windowsHide: true }, (err) => {
      if (err) reject(err);
      else resolvePromise();
    });
  });
}

async function revealPath(filePath) {
  if (process.platform === 'darwin') {
    await runCommand('open', ['-R', filePath]);
    return;
  }
  if (process.platform === 'win32') {
    await runCommand('explorer', [`/select,${filePath}`]);
    return;
  }
  await runCommand('xdg-open', [dirname(filePath)]);
}

/**
 * Build a Screenplay v1 object for a named one-click polish preset.
 */
export function buildPresetScreenplay({ inputPath, videoMeta, presetId, options = {}, sidecar = null }) {
  const preset = PRESETS.find((p) => p.id === presetId);
  if (!preset) {
    throw new Error(`未知预设 "${String(presetId)}"。可选：${PRESETS.map((p) => p.id).join(', ')}`);
  }

  const durationMs = Math.max(100, Math.floor(Number(videoMeta?.duration_ms) || 1000));
  const srcW = Math.max(2, Math.floor(Number(videoMeta?.width) || 1280));
  const srcH = Math.max(2, Math.floor(Number(videoMeta?.height) || 720));

  const speed =
    typeof options.speed === 'number' && Number.isFinite(options.speed) && options.speed >= 0.1 && options.speed <= 10
      ? options.speed
      : preset.speed;
  const format = ['webm', 'mp4', 'gif'].includes(options.format) ? options.format : preset.format;
  const accent =
    typeof options.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(options.accent)
      ? options.accent
      : preset.accent;

  const storyDurationMs = Math.max(100, Math.round(durationMs / speed));
  const coverAtMs = Math.min(Math.floor(storyDurationMs * 0.2), Math.max(0, storyDurationMs - 1));

  // Target even width <= 1280 (do not upscale smaller sources)
  const targetWidth = Math.max(2, Math.floor(Math.min(1280, srcW) / 2) * 2);
  const fps = format === 'gif' ? 15 : 30;

  const captions = [];
  if (typeof options.caption === 'string' && options.caption.trim().length > 0) {
    captions.push({
      start_ms: 0,
      end_ms: storyDurationMs,
      text: options.caption.trim(),
    });
  }

  let redactions = [];
  if (Array.isArray(options.redactions) && options.redactions.length > 0) {
    redactions = options.redactions.map((rect) => ({
      start_ms: 0,
      end_ms: storyDurationMs,
      rect: {
        x: Math.max(0, Number(rect.x) || 0),
        y: Math.max(0, Number(rect.y) || 0),
        width: Math.max(1, Number(rect.width) || 1),
        height: Math.max(1, Number(rect.height) || 1),
      },
    }));
  } else if (preset.id === 'privacy_shield') {
    const maskH = Math.min(srcH, Math.max(48, Math.round(srcH * 0.08)));
    redactions = [
      {
        start_ms: 0,
        end_ms: storyDurationMs,
        rect: { x: 0, y: 0, width: srcW, height: maskH },
      },
    ];
  }

  const platformLabel =
    sidecar?.recording?.platform ||
    (process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux');

  const edit = {
    clips: [{ start_ms: 0, end_ms: durationMs, speed }],
    cover: { at_ms: coverAtMs },
    captions,
    redactions,
    style: {
      accent,
      camera_response_ms: 520,
      cursor_size: 1.0,
      reduced_motion: false,
    },
  };

  if (speed === 1.0 && format !== 'gif' && Number(videoMeta?.audio_streams) > 0) {
    edit.audio = { source_track: 0 };
  }

  return {
    format,
    preset,
    screenplay: {
      version: 1,
      recording: {
        path: resolve(inputPath),
        platform: platformLabel,
        dimensions: { width: srcW, height: srcH },
        events: Array.isArray(sidecar?.recording?.events) ? sidecar.recording.events : [],
      },
      edit,
      render: {
        width: targetWidth,
        fps,
        format,
      },
    },
  };
}

async function writeComposerPrompt(enso, text, replace = false) {
  if (!enso?.composer) return { inserted: false, reason: 'composer_unavailable' };
  const draft = await enso.composer.readDraft();
  const trimmed = String(draft?.text ?? '').trim();
  if ((replace || !trimmed) && !draft?.hasReferences && typeof enso.composer.replaceDraft === 'function') {
    await enso.composer.replaceDraft({
      expect: { generation: draft.generation, rev: draft.rev },
      text,
    });
    return { inserted: true, mode: 'replace' };
  }
  await enso.composer.insertText({
    expect: draft ? { generation: draft.generation, rev: draft.rev } : undefined,
    text: trimmed ? `\n\n${text}` : text,
  });
  return { inserted: true, mode: 'insert' };
}

let activeRecordingRef = null;

function stripPreviews(snapshot) {
  return { ...snapshot, drafts: snapshot.drafts.map(({ previewDataUrl, ...draft }) => draft) };
}

/**
 * @param {import('enso-plugin').EnsoMain} enso
 * @param {{ jobCommand?: { command: string, args: string[] } }} [options] 仅测试用：替换引擎子进程命令
 */
export async function activate(enso, options = {}) {
  jobCommand = options.jobCommand ?? defaultJobCommand();
  await ensureExecutable().catch((err) => console.error('bin/run chmod failed:', err.message));

  const dataDir = enso.dataDir || join(homedir(), '.config', 'open-capture', 'enso-data');
  const defaultDraftsDir = join(dataDir, 'drafts');
  await mkdir(defaultDraftsDir, { recursive: true }).catch(() => {});

  let cachedDoctor = null;
  let cachedSources = null;
  let lastError = null;

  const serializeRecording = (rec) => {
    if (!rec) {
      return {
        active: false,
        id: null,
        status: 'idle',
        startedAt: null,
        mode: null,
        targetId: null,
        targetLabel: null,
        outputPath: null,
        fps: null,
        cursor: null,
        systemAudio: false,
        maxDurationMs: MAX_PANEL_RECORDING_MS,
      };
    }
    return {
      active: true,
      id: rec.id,
      status: rec.status,
      startedAt: rec.startedAt,
      mode: rec.mode,
      targetId: rec.targetId,
      targetLabel: rec.targetLabel,
      outputPath: rec.outputPath,
      fps: rec.fps,
      cursor: rec.cursor,
      systemAudio: rec.systemAudio,
      maxDurationMs: MAX_PANEL_RECORDING_MS,
    };
  };

  const runDoctor = async () => {
    try {
      cachedDoctor = formatDoctorReport(await runJob('doctor', {}, { timeoutMs: 13000 }));
    } catch (err) {
      cachedDoctor = formatDoctorReport({ ok: false, issues: [err.message] });
    }
    return cachedDoctor;
  };

  const runSources = async (requestPermission = false) => {
    try {
      cachedSources = formatSourcesReport(
        await runJob('sources', { requestPermission }, { timeoutMs: requestPermission ? 18000 : 13000 })
      );
    } catch (err) {
      cachedSources = {
        backend: process.platform,
        status: 'unavailable',
        permissionGranted: false,
        remediation: err.message,
        screens: [],
        windows: [],
        checkedAt: new Date().toISOString(),
      };
    }
    return cachedSources;
  };

  const readAutoCapture = () =>
    runJob('prefsGet', {}, { timeoutMs: 8000 }).catch(() => ({ auto_capture: null }));

  const buildState = async (ctx, { refresh = false, previews = true } = {}) => {
    const projectRoot = ctx?.projectRoot || null;
    const [, , autoCapture, drafts] = await Promise.all([
      !cachedDoctor || refresh ? runDoctor() : null,
      !cachedSources || refresh ? runSources(false) : null,
      readAutoCapture(),
      listDrafts(dataDir, projectRoot, { previews }),
    ]);
    return {
      doctor: cachedDoctor,
      sources: cachedSources,
      recording: serializeRecording(activeRecordingRef),
      autoCapture,
      drafts,
      draftsDir: defaultDraftsDir,
      projectRoot,
      presets: PRESETS,
      lastError,
    };
  };

  // 推送给其他已打开的侧栏：宿主限 256KB，不带缩略图（页面沿用手里已有的预览）
  const emitState = async (ctx) => {
    const emit = enso.ui?.view?.emit;
    if (typeof emit !== 'function') return;
    try {
      await emit('state', stripPreviews(await buildState(ctx, { previews: false })));
    } catch (err) {
      console.error('OpenCapture 侧栏推送失败：', err?.message || err);
    }
  };

  enso.renderer.handle('state', async (args, ctx) => {
    return buildState(ctx, { refresh: Boolean(args?.refresh) });
  });

  enso.renderer.handle('doctor', async (_args, ctx) => {
    const doctor = await runDoctor();
    const state = await buildState(ctx, { refresh: false });
    return { ok: doctor.ok, doctor, state };
  });

  enso.renderer.handle('sources', async (args, ctx) => {
    const sources = await runSources(Boolean(args?.requestPermission));
    const state = await buildState(ctx, { refresh: false });
    return { ok: true, sources, state };
  });

  enso.renderer.handle('requestPermission', async (_args, ctx) => {
    const sources = await runSources(true);
    const state = await buildState(ctx, { refresh: false });
    return {
      ok: sources.permissionGranted,
      permissionGranted: sources.permissionGranted,
      sources,
      state,
    };
  });

  enso.renderer.handle('screenshot', async (args, ctx) => {
    await mkdir(defaultDraftsDir, { recursive: true });

    const stem = sanitizeStem(args?.name, `shot-${timestampSlug()}`);
    const outputPath = join(defaultDraftsDir, `${stem}.png`);
    const cursor = args?.cursor === 'visible' ? 'visible' : 'hidden';

    const result = await runJob(
      'screenshot',
      { screen: args?.screen, window: args?.window, outputPath, cursor },
      { timeoutMs: 25000 }
    );

    let annotatedResult = null;
    if (args?.annotations && typeof args.annotations === 'object' && !Array.isArray(args.annotations)) {
      annotatedResult = await runJob(
        'annotate',
        { inputPath: outputPath, annotations: args.annotations, outputPath },
        { timeoutMs: 25000 }
      );
    }

    lastError = null;
    const draft = await inspectDraftFile(outputPath, 'plugin');
    const state = await buildState(ctx, { refresh: false });
    emitState(ctx);
    return {
      ok: true,
      result: annotatedResult || result,
      draft,
      state,
    };
  });

  enso.renderer.handle('recordStart', async (args, ctx) => {
    if (activeRecordingRef) {
      throw new Error('当前已有正在进行的录屏，请先停止后再开始新的录屏。');
    }
    const stem = sanitizeStem(args?.name, `rec-${timestampSlug()}`);
    const outputPath = join(defaultDraftsDir, `${stem}.webm`);
    const fps = Math.max(1, Math.min(60, Math.round(Number(args?.fps) || 30)));
    const cursor = args?.cursor === 'hidden' ? 'hidden' : 'visible';
    const systemAudio = Boolean(args?.systemAudio);
    const durationMs =
      typeof args?.durationMs === 'number' && Number.isFinite(args.durationMs) && args.durationMs >= 100
        ? Math.min(MAX_PANEL_RECORDING_MS, Math.round(args.durationMs))
        : MAX_PANEL_RECORDING_MS;

    const mode = args?.window !== undefined && args?.window !== null ? 'window' : 'screen';
    const targetId = mode === 'window' ? args.window : args?.screen ?? null;
    const targetLabel = String(args?.targetLabel || (mode === 'window' ? `窗口 #${targetId}` : targetId ? `显示器 #${targetId}` : '主显示器'));

    // 先占位再做任何 await，两次并发的 recordStart 只有一个能拉起录屏进程
    const rec = {
      id: `rec_${Date.now().toString(36)}`,
      status: 'starting',
      startedAt: new Date().toISOString(),
      mode,
      targetId,
      targetLabel,
      outputPath,
      fps,
      cursor,
      systemAudio,
      child: null,
      promise: null,
    };
    activeRecordingRef = rec;

    let job;
    try {
      await mkdir(defaultDraftsDir, { recursive: true });
      job = startJob('record', {
        screen: mode === 'screen' ? args?.screen : undefined,
        window: mode === 'window' ? args?.window : undefined,
        outputPath,
        fps,
        cursor,
        systemAudio,
        durationMs,
      });
    } catch (err) {
      if (activeRecordingRef === rec) activeRecordingRef = null;
      throw err;
    }
    rec.child = job.child;
    rec.status = 'recording';
    rec.promise = job.promise.then(
      (result) => ({ ok: true, result }),
      (error) => ({ ok: false, error })
    );

    // 等一小会儿，接住权限缺失、目标无效这类立即失败
    const startupProbe = await Promise.race([
      rec.promise.then((outcome) => ({ settled: true, outcome })),
      new Promise((r) => setTimeout(() => r({ settled: false }), 1000)),
    ]);

    if (startupProbe.settled) {
      if (activeRecordingRef === rec) activeRecordingRef = null;
      if (!startupProbe.outcome.ok) {
        const msg = startupProbe.outcome.error?.message || '录屏启动失败';
        lastError = msg;
        throw new Error(msg);
      }
      lastError = null;
      const draft = await inspectDraftFile(outputPath, 'plugin');
      const state = await buildState(ctx, { refresh: false });
      emitState(ctx);
      return {
        ok: true,
        recording: serializeRecording(null),
        result: startupProbe.outcome.result,
        draft,
        state,
      };
    }

    // 录满上限或录屏进程自己退出时，推送给侧栏，界面不会停在「录制中」
    rec.promise.then(async (outcome) => {
      if (activeRecordingRef !== rec) return;
      activeRecordingRef = null;
      lastError = outcome.ok ? null : outcome.error?.message || String(outcome.error);
      await emitState(ctx);
    });

    lastError = null;
    const state = await buildState(ctx, { refresh: false });
    return {
      ok: true,
      recording: serializeRecording(rec),
      state,
    };
  });

  enso.renderer.handle('recordStop', async (_args, ctx) => {
    const rec = activeRecordingRef;
    if (!rec || !rec.child) {
      const state = await buildState(ctx, { refresh: false });
      return { ok: false, error: '当前没有正在进行的录屏', state };
    }

    rec.status = 'stopping';
    rec.child.kill('SIGINT');

    const outcome = await rec.promise;
    if (activeRecordingRef === rec) {
      activeRecordingRef = null;
    }

    if (!outcome.ok) {
      const msg = outcome.error?.message || '停止录屏失败';
      lastError = msg;
      emitState(ctx);
      throw new Error(msg);
    }

    lastError = null;
    const draft = await inspectDraftFile(rec.outputPath, 'plugin');
    const state = await buildState(ctx, { refresh: false });
    emitState(ctx);
    return {
      ok: true,
      result: outcome.result,
      draft,
      state,
    };
  });

  enso.renderer.handle('annotate', async (args, ctx) => {
    const inputPath = await assertAllowedDraftPath(args?.inputPath, dataDir, ctx?.projectRoot);
    if (!args?.annotations || typeof args.annotations !== 'object' || Array.isArray(args.annotations)) {
      throw new Error('缺少 annotations 标注对象');
    }
    await mkdir(defaultDraftsDir, { recursive: true });

    const stem = sanitizeStem(basename(inputPath, extname(inputPath)), 'shot');
    const outputPath = args?.overwrite
      ? inputPath
      : join(defaultDraftsDir, `${stem}-annotated-${timestampSlug()}.png`);

    const result = await runJob(
      'annotate',
      { inputPath, annotations: args.annotations, outputPath },
      { timeoutMs: 25000 }
    );
    const draft = await inspectDraftFile(outputPath, 'plugin');
    const state = await buildState(ctx, { refresh: false });
    emitState(ctx);
    return { ok: true, result, draft, state };
  });

  enso.renderer.handle('stitch', async (args, ctx) => {
    const beforePath = await assertAllowedDraftPath(args?.beforePath, dataDir, ctx?.projectRoot);
    const afterPath = await assertAllowedDraftPath(args?.afterPath, dataDir, ctx?.projectRoot);
    await mkdir(defaultDraftsDir, { recursive: true });

    const isPng = extname(beforePath).toLowerCase() === '.png' && extname(afterPath).toLowerCase() === '.png';
    const ext = isPng ? '.png' : '.webm';
    const outputPath = join(defaultDraftsDir, `compare-${timestampSlug()}${ext}`);

    const result = await runJob(
      'stitch',
      {
        beforePath,
        afterPath,
        outputPath,
        beforeLabel: typeof args?.beforeLabel === 'string' && args.beforeLabel.trim() ? args.beforeLabel.trim() : 'Before',
        afterLabel: typeof args?.afterLabel === 'string' && args.afterLabel.trim() ? args.afterLabel.trim() : 'After',
      },
      { timeoutMs: 110000 }
    );

    const draft = await inspectDraftFile(result.output || outputPath, 'plugin');
    const state = await buildState(ctx, { refresh: false });
    emitState(ctx);
    return { ok: true, result, draft, state };
  });

  enso.renderer.handle('renderPreset', async (args, ctx) => {
    const inputPath = await assertAllowedDraftPath(args?.inputPath, dataDir, ctx?.projectRoot);
    const presetId = String(args?.presetId || 'pr_cinema');
    await mkdir(defaultDraftsDir, { recursive: true });

    const videoMeta = await runJob('inspect', { path: inputPath }, { timeoutMs: 20000 });
    const sidecar = (await readAdjacentSidecar(inputPath))?.data ?? null;
    const { screenplay, format, preset } = buildPresetScreenplay({
      inputPath,
      videoMeta,
      presetId,
      options: {
        format: args?.format,
        caption: args?.caption,
        speed: args?.speed,
        redactions: args?.redactions,
        accent: args?.accent,
      },
      sidecar,
    });

    const stem = sanitizeStem(basename(inputPath, extname(inputPath)), 'demo');
    const outputPath = join(defaultDraftsDir, `${stem}-${preset.id}-${timestampSlug()}.${format}`);
    const result = await runJob('render', { screenplay, outputPath, format }, { timeoutMs: 95000 });

    const draft = await inspectDraftFile(result.output || outputPath, 'plugin');
    const state = await buildState(ctx, { refresh: false });
    emitState(ctx);
    return { ok: true, preset, result, draft, state };
  });

  enso.renderer.handle('setAutoCapture', async (args, ctx) => {
    const autoCapture = await runJob('prefsSet', { mode: args?.mode ?? null }, { timeoutMs: 8000 });
    const state = await buildState(ctx, { refresh: false });
    emitState(ctx);
    return { ok: true, autoCapture, state };
  });

  enso.renderer.handle('deleteDraft', async (args, ctx) => {
    const targetPath = await assertAllowedDraftPath(args?.path, dataDir, ctx?.projectRoot);
    await rm(targetPath, { force: true });
    const sidecar = await readAdjacentSidecar(targetPath);
    if (sidecar?.path) {
      await rm(sidecar.path, { force: true }).catch(() => {});
    }
    const state = await buildState(ctx, { refresh: false });
    emitState(ctx);
    return { ok: true, deleted: targetPath, state };
  });

  enso.renderer.handle('openDraft', async (args, ctx) => {
    const targetPath = await assertAllowedDraftPath(args?.path, dataDir, ctx?.projectRoot);
    await revealPath(targetPath);
    return { ok: true, path: targetPath, mode: 'reveal' };
  });

  enso.renderer.handle('copyText', async (args) => {
    const text = String(args?.text ?? '');
    if (!text) throw new Error('缺少要复制的内容');
    await enso.ui.clipboard.writeText(text);
    return { ok: true };
  });

  enso.renderer.handle('sendPrompt', async (args) => {
    const text = String(args?.text ?? '').trim();
    if (!text) throw new Error('缺少提示词内容');
    try {
      const res = await writeComposerPrompt(enso, text, Boolean(args?.replace));
      if (res.inserted) {
        return { ok: true, inserted: true, copied: false, mode: res.mode, text };
      }
    } catch {
      // fall back to clipboard copy below
    }
    let copied = false;
    try {
      await enso.ui.clipboard.writeText(text);
      copied = true;
    } catch {
      // ignore clipboard errors
    }
    return { ok: true, inserted: false, copied, text };
  });
}

// 宿主停用、升级或空闲回收前调用（最多等 3 秒）：先让录屏进程正常收尾落盘，宿主随后会收掉残留子进程
export async function deactivate() {
  const rec = activeRecordingRef;
  activeRecordingRef = null;
  if (!rec?.child) return;
  try {
    rec.child.kill('SIGINT');
  } catch {
    // ignore shutdown errors
  }
  await Promise.race([rec.promise, new Promise((r) => setTimeout(r, 2500))]);
}
