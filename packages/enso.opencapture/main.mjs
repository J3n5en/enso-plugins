import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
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

/**
 * Augment PATH so GUI-launched EnsoCode always resolves node, ffmpeg, and ffprobe.
 */
export function ensureAugmentedPath(env = process.env, platform = process.platform) {
  if (platform === 'win32') return env.PATH || env.Path || '';
  const home = env.HOME || homedir();
  const extraDirs = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    join(home, '.local', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.fnm', 'current', 'bin'),
    join(home, '.asdf', 'shims'),
    join(home, '.local', 'share', 'mise', 'shims'),
    join(home, '.nodenv', 'shims'),
  ];

  // Include newest nvm node bin if present
  try {
    const nvmRoot = join(home, '.nvm', 'versions', 'node');
    if (fs.existsSync(nvmRoot)) {
      const dirs = fs.readdirSync(nvmRoot).sort().reverse();
      if (dirs[0]) extraDirs.push(join(nvmRoot, dirs[0], 'bin'));
    }
  } catch {
    // ignore nvm lookup errors
  }

  const current = (env.PATH || '').split(':').filter(Boolean);
  const seen = new Set(current);
  for (const dir of extraDirs) {
    if (dir && !seen.has(dir)) {
      current.push(dir);
      seen.add(dir);
    }
  }
  const nextPath = current.join(':');
  env.PATH = nextPath;

  // Populate FFMPEG_PATH / FFPROBE_PATH when unset so open-capture finds them reliably
  for (const [bin, envKey] of [
    ['ffmpeg', 'FFMPEG_PATH'],
    ['ffprobe', 'FFPROBE_PATH'],
  ]) {
    if (env[envKey] && fs.existsSync(env[envKey])) continue;
    for (const dir of current) {
      const candidate = join(dir, bin);
      if (fs.existsSync(candidate)) {
        env[envKey] = candidate;
        break;
      }
    }
  }

  return nextPath;
}

ensureAugmentedPath();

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
  const nodeMajor = Number(String(raw?.node_version || process.version).replace(/^v/, '').split('.')[0]) || 0;
  const nodeOk = nodeMajor >= 22;
  const remediations = [];

  if (!nodeOk) {
    remediations.push({
      id: 'node',
      severity: 'error',
      title: `Node.js 版本过低（当前 ${raw?.node_version || process.version}）`,
      detail: 'OpenCapture MCP 服务需要 Node.js 22 或更高版本。请升级后重启会话。',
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
    nodeVersion: raw?.node_version || process.version,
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
    ensureAugmentedPath();
    const { getFfmpegPath } = await import('./src/media/ffmpeg.mjs');
    const ffmpegPath = getFfmpegPath();
    const jpegBuf = await new Promise((resolveThumb) => {
      execFile(
        ffmpegPath,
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
        { encoding: 'buffer', maxBuffer: 256 * 1024, timeout: 5000 },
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

export async function listDrafts(dataDir, projectRoot) {
  const entries = [];
  const seen = new Set();

  for (const { dir, source } of getDraftDirs(dataDir, projectRoot)) {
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
  for (const { dir } of getDraftDirs(dataDir, projectRoot)) {
    if (await isInsideDir(resolved, dir)) {
      return resolved;
    }
  }
  throw new Error('出于安全限制，仅允许操作 OpenCapture 草稿目录或工作区 .open-capture 内的文件');
}

function runShellCommand(cmd, args) {
  return new Promise((resolvePromise, reject) => {
    execFile(cmd, args, { timeout: 10000 }, (err) => {
      if (err) reject(err);
      else resolvePromise();
    });
  });
}

async function openOrRevealPath(filePath, mode = 'reveal') {
  if (process.platform === 'darwin') {
    await runShellCommand('open', mode === 'open' ? [filePath] : ['-R', filePath]);
    return;
  }
  if (process.platform === 'win32') {
    if (mode === 'open') {
      await runShellCommand('cmd', ['/c', 'start', '', filePath]);
    } else {
      await runShellCommand('explorer', [`/select,${filePath}`]);
    }
    return;
  }
  await runShellCommand('xdg-open', [mode === 'open' ? filePath : dirname(filePath)]);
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

/** @param {import('enso-plugin').EnsoMain} enso */
export async function activate(enso) {
  ensureAugmentedPath();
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
    };
  };

  const runDoctor = async () => {
    ensureAugmentedPath();
    const { detectMediaToolchain } = await import('./src/media/ffmpeg.mjs');
    const raw = await detectMediaToolchain();
    cachedDoctor = formatDoctorReport(raw);
    return cachedDoctor;
  };

  const runSources = async (requestPermission = false) => {
    ensureAugmentedPath();
    const { listCaptureSources } = await import('./src/media/recorder.mjs');
    const raw = await listCaptureSources({ requestPermission });
    cachedSources = formatSourcesReport(raw);
    return cachedSources;
  };

  const readAutoCapture = async () => {
    const { getAutoCapture } = await import('./src/mcp/prefs.mjs');
    return getAutoCapture();
  };

  const buildState = async (ctx, { refresh = false } = {}) => {
    const projectRoot = ctx?.projectRoot || null;
    if (!cachedDoctor || refresh) {
      await runDoctor().catch((err) => {
        cachedDoctor = formatDoctorReport({ ok: false, issues: [err.message] });
      });
    }
    if (!cachedSources || refresh) {
      await runSources(false).catch((err) => {
        cachedSources = {
          backend: process.platform,
          status: 'unavailable',
          permissionGranted: false,
          remediation: err.message,
          screens: [],
          windows: [],
          checkedAt: new Date().toISOString(),
        };
      });
    }
    const [autoCapture, drafts] = await Promise.all([
      readAutoCapture(),
      listDrafts(dataDir, projectRoot),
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

  const emitState = async (ctx) => {
    const emit = enso.ui?.view?.emit;
    if (typeof emit !== 'function') return;
    try {
      const snapshot = await buildState(ctx, { refresh: false });
      await emit('state', snapshot);
    } catch {
      // ignore emit failures on older hosts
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
    ensureAugmentedPath();
    const { takeScreenshot } = await import('./src/media/recorder.mjs');
    await mkdir(defaultDraftsDir, { recursive: true });

    const stem = sanitizeStem(args?.name, `shot-${timestampSlug()}`);
    const outputPath = join(defaultDraftsDir, `${stem}.png`);
    const cursor = args?.cursor === 'visible' ? 'visible' : 'hidden';

    const result = await takeScreenshot({
      screen: args?.screen,
      window: args?.window,
      outputPath,
      cursor,
    });

    let annotatedResult = null;
    if (args?.annotations && typeof args.annotations === 'object' && !Array.isArray(args.annotations)) {
      const { runAnnotatePng } = await import('./src/mcp/server.mjs');
      annotatedResult = await runAnnotatePng(outputPath, args.annotations, outputPath);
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
    ensureAugmentedPath();
    const { recordScreen } = await import('./src/media/recorder.mjs');
    await mkdir(defaultDraftsDir, { recursive: true });

    const stem = sanitizeStem(args?.name, `rec-${timestampSlug()}`);
    const outputPath = join(defaultDraftsDir, `${stem}.webm`);
    const fps = Math.max(1, Math.min(60, Math.round(Number(args?.fps) || 30)));
    const cursor = args?.cursor === 'hidden' ? 'hidden' : 'visible';
    const systemAudio = Boolean(args?.systemAudio);
    const durationMs =
      typeof args?.durationMs === 'number' && Number.isFinite(args.durationMs) && args.durationMs >= 100
        ? Math.min(300_000, Math.round(args.durationMs))
        : undefined;

    const mode = args?.window !== undefined && args?.window !== null ? 'window' : 'screen';
    const targetId = mode === 'window' ? args.window : args?.screen ?? null;
    const targetLabel = String(args?.targetLabel || (mode === 'window' ? `窗口 #${targetId}` : targetId ? `显示器 #${targetId}` : '主显示器'));

    const controller = new AbortController();
    const recId = `rec_${Date.now().toString(36)}`;
    let earlyError = null;

    const recordPromise = recordScreen({
      screen: mode === 'screen' ? args?.screen : undefined,
      window: mode === 'window' ? args?.window : undefined,
      outputPath,
      fps,
      cursor,
      systemAudio,
      durationMs,
      signal: controller.signal,
    }).then(
      (res) => ({ ok: true, result: res }),
      (err) => {
        earlyError = err;
        return { ok: false, error: err };
      }
    );

    const rec = {
      id: recId,
      status: 'recording',
      startedAt: new Date().toISOString(),
      mode,
      targetId,
      targetLabel,
      outputPath,
      fps,
      cursor,
      systemAudio,
      controller,
      promise: recordPromise,
    };
    activeRecordingRef = rec;

    // Wait briefly to catch immediate launch failures (e.g. missing permission or invalid target)
    const startupProbe = await Promise.race([
      recordPromise.then((outcome) => ({ settled: true, outcome })),
      new Promise((r) => setTimeout(() => r({ settled: false }), 450)),
    ]);

    if (startupProbe.settled) {
      if (activeRecordingRef?.id === recId) activeRecordingRef = null;
      if (!startupProbe.outcome.ok) {
        const msg = startupProbe.outcome.error?.message || '录屏启动失败';
        lastError = msg;
        throw new Error(msg);
      }
      // Finished very quickly (e.g. tiny durationMs)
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

    // Auto-cleanup when background recording finishes on its own (e.g. durationMs reached)
    recordPromise.finally(async () => {
      if (activeRecordingRef?.id === recId) {
        activeRecordingRef = null;
        if (earlyError) lastError = earlyError.message || String(earlyError);
        await emitState(ctx);
      }
    });

    lastError = null;
    const state = await buildState(ctx, { refresh: false });
    emitState(ctx);
    return {
      ok: true,
      recording: serializeRecording(rec),
      state,
    };
  });

  enso.renderer.handle('recordStop', async (_args, ctx) => {
    const rec = activeRecordingRef;
    if (!rec) {
      const state = await buildState(ctx, { refresh: false });
      return { ok: false, error: '当前没有正在进行的录屏', state };
    }

    rec.status = 'stopping';
    rec.controller.abort();

    const outcome = await rec.promise;
    if (activeRecordingRef?.id === rec.id) {
      activeRecordingRef = null;
    }

    if (!outcome.ok) {
      const msg = outcome.error?.message || '停止录屏失败';
      lastError = msg;
      const state = await buildState(ctx, { refresh: false });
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
    ensureAugmentedPath();
    const inputPath = await assertAllowedDraftPath(args?.inputPath, dataDir, ctx?.projectRoot);
    if (!args?.annotations || typeof args.annotations !== 'object' || Array.isArray(args.annotations)) {
      throw new Error('缺少 annotations 标注对象');
    }
    const { runAnnotatePng } = await import('./src/mcp/server.mjs');
    await mkdir(defaultDraftsDir, { recursive: true });

    const stem = sanitizeStem(basename(inputPath, extname(inputPath)), 'shot');
    const outputPath = args?.overwrite
      ? inputPath
      : join(defaultDraftsDir, `${stem}-annotated-${timestampSlug()}.png`);

    const result = await runAnnotatePng(inputPath, args.annotations, outputPath);
    const draft = await inspectDraftFile(outputPath, 'plugin');
    const state = await buildState(ctx, { refresh: false });
    emitState(ctx);
    return { ok: true, result, draft, state };
  });

  enso.renderer.handle('stitch', async (args, ctx) => {
    ensureAugmentedPath();
    const beforePath = await assertAllowedDraftPath(args?.beforePath, dataDir, ctx?.projectRoot);
    const afterPath = await assertAllowedDraftPath(args?.afterPath, dataDir, ctx?.projectRoot);
    const { runStitchComparison } = await import('./src/mcp/server.mjs');
    await mkdir(defaultDraftsDir, { recursive: true });

    const isPng = extname(beforePath).toLowerCase() === '.png' && extname(afterPath).toLowerCase() === '.png';
    const ext = isPng ? '.png' : '.webm';
    const outputPath = join(defaultDraftsDir, `compare-${timestampSlug()}${ext}`);

    const result = await runStitchComparison(beforePath, afterPath, outputPath, {
      beforeLabel: typeof args?.beforeLabel === 'string' && args.beforeLabel.trim() ? args.beforeLabel.trim() : 'Before',
      afterLabel: typeof args?.afterLabel === 'string' && args.afterLabel.trim() ? args.afterLabel.trim() : 'After',
    });

    const draft = await inspectDraftFile(result.output || outputPath, 'plugin');
    const state = await buildState(ctx, { refresh: false });
    emitState(ctx);
    return { ok: true, result, draft, state };
  });

  enso.renderer.handle('renderPreset', async (args, ctx) => {
    ensureAugmentedPath();
    const inputPath = await assertAllowedDraftPath(args?.inputPath, dataDir, ctx?.projectRoot);
    const presetId = String(args?.presetId || 'pr_cinema');

    const { inspectVideo } = await import('./src/media/ffmpeg.mjs');
    const { renderScreenplay } = await import('./src/media/render.mjs');
    await mkdir(defaultDraftsDir, { recursive: true });

    const videoMeta = await inspectVideo(inputPath);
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
    const result = await renderScreenplay(screenplay, outputPath, { format });

    const draft = await inspectDraftFile(result.output || outputPath, 'plugin');
    const state = await buildState(ctx, { refresh: false });
    emitState(ctx);
    return { ok: true, preset, result, draft, state };
  });

  enso.renderer.handle('setAutoCapture', async (args, ctx) => {
    const mode = args?.mode ?? null;
    const { setAutoCapture } = await import('./src/mcp/prefs.mjs');
    const autoCapture = setAutoCapture(mode);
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
    const mode = args?.mode === 'open' ? 'open' : 'reveal';
    await openOrRevealPath(targetPath, mode);
    return { ok: true, path: targetPath, mode };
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

export function deactivate() {
  if (activeRecordingRef) {
    try {
      activeRecordingRef.controller.abort();
    } catch {
      // ignore shutdown errors
    }
    activeRecordingRef = null;
  }
}
