// 在独立 Node 进程里跑一次 OpenCapture 引擎调用：stdin 读 JSON 参数，stdout 最后一行写 JSON 结果。
// main.mjs 跑在多个插件共享的宿主进程里，引擎里的同步 IO、CPU 合成、改 process.env、挂 SIGINT/SIGTERM
// 都不能进那个进程，所以侧栏的每个动作都经 `bin/run job <name>` 起一个子进程完成。
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const JOBS = {
  doctor: async () => (await import('./src/media/ffmpeg.mjs')).detectMediaToolchain(),
  sources: async ({ requestPermission }) =>
    (await import('./src/media/recorder.mjs')).listCaptureSources({
      requestPermission: Boolean(requestPermission),
    }),
  prefsGet: async () => (await import('./src/mcp/prefs.mjs')).getAutoCapture(),
  prefsSet: async ({ mode }) => (await import('./src/mcp/prefs.mjs')).setAutoCapture(mode ?? null),
  screenshot: async ({ screen, window, outputPath, cursor }) =>
    (await import('./src/media/recorder.mjs')).takeScreenshot({ screen, window, outputPath, cursor }),
  annotate: async ({ inputPath, annotations, outputPath }) =>
    (await import('./src/mcp/server.mjs')).runAnnotatePng(inputPath, annotations, outputPath),
  stitch: async ({ beforePath, afterPath, outputPath, beforeLabel, afterLabel }) =>
    (await import('./src/mcp/server.mjs')).runStitchComparison(beforePath, afterPath, outputPath, {
      beforeLabel,
      afterLabel,
    }),
  inspect: async ({ path }) => (await import('./src/media/ffmpeg.mjs')).inspectVideo(path),
  render: async ({ screenplay, outputPath, format }) =>
    (await import('./src/media/render.mjs')).renderScreenplay(screenplay, outputPath, { format }),
  record: async (args) => {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const { recordScreen } = await import('./src/media/recorder.mjs');
    return recordScreen({ ...args, signal: controller.signal });
  },
};

async function readStdin() {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  return text.trim() ? JSON.parse(text) : {};
}

function reply(payload, code) {
  process.stdout.write(`${JSON.stringify(payload)}\n`, () => process.exit(code));
}

export async function runJob(name) {
  const job = Object.hasOwn(JOBS, name) ? JOBS[name] : null;
  if (!job) return reply({ ok: false, error: { message: `未知任务 ${String(name)}` } }, 2);
  try {
    const result = await job(await readStdin());
    reply({ ok: true, result }, 0);
  } catch (err) {
    reply({ ok: false, error: { message: err?.message || String(err), code: err?.code } }, 1);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  // 引擎里零星的 console.log 改走 stderr，stdout 只留结果
  console.log = console.error;
  runJob(process.argv[2]);
}
