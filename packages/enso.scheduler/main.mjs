import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

const MAX_TASKS = 50;
const MAX_PROMPT = 8000;
const MAX_HISTORY = 20;
const DAY_MS = 86_400_000;
const DEFAULT_EXPIRE_DAYS = 7;
const MAX_EXPIRE_DAYS = 365;
/** 宿主每 60 秒唤醒一次；超过这个时长才发现到点（应用关闭过），视为错过不补跑 */
const GRACE_MS = 10 * 60_000;
/** 一次唤醒内守候到点的窗口，须小于唤醒间隔，避免与下一次唤醒重叠被宿主跳过 */
const WATCH_MS = 55_000;
const MINUTE = 60_000;
/** 脚本超时上限：手动运行走 runNow，清单给它声明了 120 秒，留出收尾的余量 */
const SCRIPT_TIMEOUT_DEFAULT_SEC = 60;
const SCRIPT_TIMEOUT_MAX_SEC = 110;
const SCRIPT_KILL_GRACE_MS = 1000;
/** 运行时最多收这么多字节，历史里只存前 MAX_OUTPUT 个字符 */
const SCRIPT_CAPTURE_BYTES = 64 * 1024;
const MAX_OUTPUT = 4000;
const SCRIPT_OFF = '脚本模式未开启：在 设置 → 插件 → Scheduler 打开「允许脚本任务」后才能新建和运行脚本任务';
const SCRIPT_TOOL_DENIED = '脚本任务只能由你在侧栏「定时任务」里新建和修改，Agent 工具不能建或改';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

// ---- cron：5 段（分 时 日 月 周），本地时区 ----
const BOUNDS = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function parseField(field, min, max) {
  const out = new Set();
  for (const item of field.split(',')) {
    const [range, stepText, extra] = item.split('/');
    if (extra !== undefined) return null;
    const num = (t) => (/^\d+$/.test(t ?? '') && +t >= min && +t <= max ? +t : null);
    const step = stepText === undefined ? 1 : /^\d+$/.test(stepText) && +stepText > 0 ? +stepText : null;
    if (step === null) return null;
    let lo;
    let hi;
    if (range === '*') [lo, hi] = [min, max];
    else {
      const [a, b, more] = range.split('-');
      if (more !== undefined) return null;
      lo = num(a);
      hi = b === undefined ? (stepText === undefined ? lo : max) : num(b);
    }
    if (lo === null || hi === null || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr) {
  const fields = String(expr ?? '').trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const sets = fields.map((f, i) => parseField(f, ...BOUNDS[i]));
  if (sets.some((s) => !s)) return null;
  const [minute, hour, dom, month, dow] = sets;
  return {
    source: fields.join(' '),
    minute,
    hour,
    dom,
    month,
    dow: new Set([...dow].map((d) => d % 7)),
    domStar: fields[2].startsWith('*'),
    dowStar: fields[4].startsWith('*'),
  };
}

export function nextRun(cron, after) {
  let t = Math.floor(after / MINUTE) * MINUTE + MINUTE;
  for (let i = 0; i < 50_000; i++) {
    const d = new Date(t);
    const dayOk = (() => {
      const a = cron.dom.has(d.getDate());
      const b = cron.dow.has(d.getDay());
      return cron.domStar || cron.dowStar ? a && b : a || b;
    })();
    let next;
    if (!cron.month.has(d.getMonth() + 1)) next = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
    else if (!dayOk) next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    else if (!cron.hour.has(d.getHours())) next = t - d.getMinutes() * MINUTE + 60 * MINUTE;
    else if (!cron.minute.has(d.getMinutes())) next = t + MINUTE;
    else return t;
    t = Math.max(next, t + MINUTE);
  }
  return null;
}

const pad = (n) => String(n).padStart(2, '0');
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

export function describeCron(cron) {
  const [min, hour, dom, month, dow] = cron.source.split(' ');
  if (month !== '*') return cron.source;
  const every = /^\*\/(\d+)$/.exec(min);
  if (hour === '*' && dom === '*' && dow === '*') {
    if (min === '*') return '每分钟';
    if (every) return `每 ${every[1]} 分钟`;
    if (/^\d+$/.test(min)) return `每小时第 ${pad(+min)} 分`;
    return cron.source;
  }
  if (!/^\d+$/.test(min) || !/^\d+$/.test(hour)) return cron.source;
  const time = `${pad(+hour)}:${pad(+min)}`;
  if (dom === '*' && dow === '*') return `每天 ${time}`;
  if (dom === '*' && dow === '1-5') return `工作日 ${time}`;
  if (dom === '*' && /^\d+(,\d+)*$/.test(dow))
    return `每周${[...cron.dow].sort().map((d) => WEEK[d]).join('、')} ${time}`;
  if (dow === '*' && /^\d+$/.test(dom)) return `每月 ${dom} 日 ${time}`;
  return cron.source;
}

const isOnce = (task) => typeof task.runAt === 'number';

export function describeTask(task) {
  if (isOnce(task)) {
    const d = new Date(task.runAt);
    return `一次 · ${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  const cron = parseCron(task.schedule);
  return cron ? describeCron(cron) : String(task.schedule ?? '');
}

/** 一次性任务的运行时刻：数字是毫秒时间戳；字符串按 ISO 8601，不带时区按本地时间，必须带具体时刻 */
export function parseRunAt(value, now = Date.now()) {
  let ts;
  if (typeof value === 'number') ts = value;
  else {
    const text = String(value ?? '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new Error('一次性任务要给具体时刻，例如 2026-12-08T09:00（本地时间）');
    ts = Date.parse(text);
  }
  if (!Number.isFinite(ts)) throw new Error('runAt 必须是 ISO 8601 时间，例如 2026-12-08T09:00（不带时区按本地时间）');
  if (ts <= now) throw new Error('runAt 必须是未来的时间');
  if (ts - now > MAX_EXPIRE_DAYS * DAY_MS) throw new Error(`一次性任务最多提前 ${MAX_EXPIRE_DAYS} 天`);
  return ts;
}

// ---- 脚本：sh -c 跑一条命令，带超时；超时结束整个进程组 ----
/** 正在跑的脚本子进程；插件停用或退出时连同它们的进程组一起结束 */
const activeScripts = new Set();
/** 脚本退出后再等这么久让输出读完；还有后台进程占着管道就不等了 */
const SCRIPT_DRAIN_MS = 500;

function killTree(child, signal) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32')
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
    else process.kill(-child.pid, signal);
  } catch {}
}

export function deactivate() {
  for (const child of activeScripts) killTree(child, 'SIGKILL');
  activeScripts.clear();
}

/** 脚本继承插件进程的环境，但去掉宿主内部的变量：ELECTRON_RUN_AS_NODE 之类会让脚本里的 Electron 应用、node 行为异常 */
function scriptEnv(extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env))
    if (!/^(ELECTRON_|ENSO_)|^NODE_(OPTIONS|CHANNEL_FD|CHANNEL_SERIALIZATION_MODE)$/i.test(key)) env[key] = value;
  return { ...env, ...extra };
}

function firstLine(text) {
  const line = String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return null;
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/**
 * 返回 { exitCode, signal, timedOut, output, stderr, truncated, durationMs, spawnError }。
 * output 是 stdout 与 stderr 按到达顺序合在一起、去掉终端控制符后的前 MAX_OUTPUT 个字符。
 */
export function runScript({ command, cwd, timeoutMs, env }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const posix = process.platform !== 'win32';
    const chunks = [];
    const errChunks = [];
    let bytes = 0;
    let overflow = false;
    let timedOut = false;
    let settled = false;
    let spawnError = null;
    let forceKill;
    let giveUp;
    let drain;
    const child = spawn(command, {
      shell: true,
      cwd,
      env,
      detached: posix,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeScripts.add(child);
    const signalGroup = (signal) => killTree(child, signal);
    const capture = (target) => (chunk) => {
      const left = SCRIPT_CAPTURE_BYTES - bytes;
      if (left <= 0) {
        overflow = true;
        return;
      }
      const piece = chunk.length > left ? chunk.subarray(0, left) : chunk;
      if (chunk.length > left) overflow = true;
      bytes += piece.length;
      chunks.push(piece);
      if (target) target.push(piece);
    };
    child.stdout.on('data', capture(null));
    child.stderr.on('data', capture(errChunks));
    const finish = (exitCode, signal) => {
      if (settled) return;
      settled = true;
      activeScripts.delete(child);
      clearTimeout(timer);
      clearTimeout(forceKill);
      clearTimeout(giveUp);
      clearTimeout(drain);
      // 脚本自己退出后，留在后台的子进程也一并结束，不让定时任务越积越多
      signalGroup('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
      let output = stripVTControlCharacters(Buffer.concat(chunks).toString('utf8'));
      let truncated = overflow;
      if (output.length > MAX_OUTPUT) {
        output = output.slice(0, MAX_OUTPUT);
        truncated = true;
      }
      resolve({
        exitCode: timedOut || spawnError ? null : exitCode,
        signal: signal ?? null,
        timedOut,
        output,
        stderr: stripVTControlCharacters(Buffer.concat(errChunks).toString('utf8')),
        truncated,
        durationMs: Date.now() - started,
        spawnError,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup('SIGTERM');
      forceKill = setTimeout(() => signalGroup('SIGKILL'), SCRIPT_KILL_GRACE_MS);
      // 有进程脱离进程组还占着输出管道时，不无限等下去
      giveUp = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(null, 'SIGKILL');
      }, SCRIPT_KILL_GRACE_MS + 2000);
    }, timeoutMs);
    child.once('error', (error) => {
      spawnError = error.message;
      finish(null, null);
    });
    // close 要等所有拿着输出管道的进程退出；脚本自己退出了就按它的退出码算，不被后台进程拖成超时
    child.once('exit', (code, signal) => {
      if (!timedOut) drain = setTimeout(() => finish(code, signal), SCRIPT_DRAIN_MS);
    });
    child.once('close', (code, signal) => finish(code, signal));
  });
}

// ---- 存储 ----
export function activate(enso) {
  const file = join(enso.dataDir, 'tasks.json');
  let chain = Promise.resolve();
  const locked = (fn) => {
    const p = chain.then(fn);
    chain = p.catch(() => {});
    return p;
  };

  const load = async () => {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  const save = async (tasks) => {
    await mkdir(enso.dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(tasks, null, 2));
    await rename(tmp, file);
  };

  /** 脚本模式的总开关在宿主设置页里（清单 configuration.allowScripts），缺省关；读不到一律当关 */
  const scriptsAllowed = async () => {
    try {
      return (await enso.config?.get?.())?.allowScripts === true;
    } catch {
      return false;
    }
  };

  const stop = (task, reason) => {
    task.enabled = false;
    task.nextRunAt = null;
    task.stopReason = reason;
  };

  const nextFor = (task, after) => {
    if (isOnce(task)) return task.runAt > after ? task.runAt : null;
    const cron = parseCron(task.schedule);
    return cron ? nextRun(cron, after) : null;
  };

  const arm = (task, now = Date.now()) => {
    if (!task.enabled) {
      task.nextRunAt = null;
      return;
    }
    if (task.expiresAt != null && now >= task.expiresAt) return stop(task, 'expired');
    if (task.maxRuns != null && (task.runCount ?? 0) >= task.maxRuns) return stop(task, 'max_runs');
    const next = nextFor(task, now);
    if (next == null && isOnce(task)) return stop(task, 'done');
    if (next != null && task.expiresAt != null && next > task.expiresAt) return stop(task, 'expired');
    task.nextRunAt = next;
    task.stopReason = null;
  };

  const view = async (tasks, ctx) => ({
    now: Date.now(),
    sessionId: ctx?.sessionId ?? null,
    allowScripts: await scriptsAllowed(),
    // 任务按会话隔离：只返回当前会话创建的；脚本输出不随列表下发，按需用 history 取
    tasks: tasks
      .filter((t) => ctx?.sessionId && t.sessionId === ctx.sessionId)
      .map((t) => ({
        ...t,
        history: (t.history ?? []).map(({ output, ...rest }) => (output ? { ...rest, hasOutput: true } : rest)),
        description: describeTask(t),
        followingAt: !isOnce(t) && t.nextRunAt ? nextFor(t, t.nextRunAt) : null,
      })),
  });

  const explain = (error) => {
    const code = error?.code;
    if (code === 'PERMISSION_DENIED')
      return '宿主不让定时任务回投本会话：升级 EnsoCode 到支持「同会话回投」的版本后自动放行；当前版本请到 设置 → 插件 → Scheduler 打开“允许向任意运行中的会话发送消息”';
    if (code === 'INJECT_FAILED' || code === 'NO_SESSION') return `目标会话不可用（可能已关闭）：${error.message}`;
    if (code === 'RATE_LIMITED') return '发送过于频繁，已被宿主限流';
    return error?.message ?? String(error);
  };

  const scriptFailure = (message, details) => Object.assign(new Error(message), { details });

  const executeScript = async (task) => {
    if (!(await scriptsAllowed())) throw new Error(SCRIPT_OFF);
    const cwd = task.cwd || homedir();
    const dir = await stat(cwd).catch(() => null);
    if (!dir?.isDirectory()) throw new Error(`工作目录不存在：${cwd}`);
    const timeoutSec = task.timeoutSec ?? SCRIPT_TIMEOUT_DEFAULT_SEC;
    const r = await runScript({
      command: task.command,
      cwd,
      timeoutMs: timeoutSec * 1000,
      env: scriptEnv({ ENSO_SCHEDULER_TASK_ID: task.id, ENSO_SCHEDULER_TASK_NAME: task.name }),
    });
    const details = { exitCode: r.exitCode, output: r.output, ...(r.truncated ? { truncated: true } : {}) };
    if (r.spawnError) throw scriptFailure(`无法启动命令：${r.spawnError}`, details);
    if (r.timedOut) throw scriptFailure(`超时：${timeoutSec} 秒内没有结束，已结束整个进程组`, details);
    if (r.exitCode !== 0) {
      const detail = firstLine(r.stderr);
      const why = r.exitCode == null ? `被信号 ${r.signal} 结束` : `退出码 ${r.exitCode}`;
      throw scriptFailure(`${why}${detail ? `：${detail}` : ''}`, details);
    }
    return details;
  };

  /** 执行一次；返回写进运行历史的附加字段（脚本的退出码和输出） */
  const execute = async (task) => {
    if (task.action === 'script') return executeScript(task);
    if (task.action === 'prompt') {
      if (!task.sessionId) throw new Error('任务没有绑定会话');
      try {
        await enso.session.inject({
          sessionId: task.sessionId,
          text: task.prompt,
          deliverAs: 'followUp',
          triggerTurn: true,
          trusted: true,
        });
      } catch (error) {
        // 旧版宿主不放行脱离调用的回投：至少用系统通知把任务带给用户，别悄无声息
        if (error?.code === 'PERMISSION_DENIED')
          await enso.ui.notify(`⏰ ${task.name}`, `未能发到会话：${task.prompt.slice(0, 200)}`).catch(() => {});
        throw error;
      }
    }
    if (task.action === 'notify' || task.notify)
      await enso.ui.notify(`⏰ ${task.name}`, task.action === 'notify' ? task.prompt : '已发送到会话');
    return {};
  };

  /** 把一次运行记进任务：上次结果、最近 MAX_HISTORY 条历史、成功次数与次数上限 */
  const applyRun = (task, entry) => {
    task.lastRunAt = entry.at;
    task.lastStatus = entry.status;
    task.lastError = entry.error ?? null;
    task.history = [entry, ...(task.history ?? [])].slice(0, MAX_HISTORY);
    if (entry.status !== 'ok') return;
    task.runCount = (task.runCount ?? 0) + 1;
    if (task.maxRuns != null && task.runCount >= task.maxRuns) stop(task, 'max_runs');
  };

  /** 正在执行的任务 id：同一个任务不并发跑两份（到点和手动撞上、连点立即运行） */
  const running = new Set();
  const begin = (id) => {
    if (running.has(id)) throw new Error('这个任务正在运行，等这次跑完再试');
    running.add(id);
  };

  /**
   * 在锁外执行（脚本可能跑上百秒，不能挡住侧栏的读写），跑完再加锁按 id 把结果写回最新的存储。
   * 调用方先 begin(id)；返回写回后的全部任务。
   */
  const runTask = async (snapshot, trigger, at = Date.now()) => {
    let entry;
    try {
      const details = await execute(snapshot);
      entry = { at, status: 'ok', ...details };
    } catch (error) {
      entry = { at, status: 'error', error: explain(error), ...(error?.details ?? {}) };
    }
    entry.durationMs = Date.now() - at;
    entry.trigger = trigger;
    if (snapshot.action === 'script' && snapshot.notify)
      await enso.ui
        .notify(`⏰ ${snapshot.name}`, entry.status === 'ok' ? '脚本已运行完成' : `脚本失败：${entry.error}`)
        .catch(() => {});
    try {
      return await locked(async () => {
        const tasks = await load();
        const task = tasks.find((t) => t.id === snapshot.id);
        if (task) {
          applyRun(task, entry);
          delete task.runningSince;
          await save(tasks);
        }
        return tasks;
      });
    } finally {
      running.delete(snapshot.id);
    }
  };

  /**
   * 加锁认领到点的任务：先排好下一次（一次性任务直接停用）并记下 runningSince，再在锁外执行。
   * 进程在写回结果前没了（应用退出、插件停用），下次认领时看到残留的 runningSince 记一条中断。
   */
  const runDue = async () => {
    const due = await locked(async () => {
      const tasks = await load();
      const now = Date.now();
      const claimed = [];
      let dirty = false;
      for (const task of tasks) {
        if (running.has(task.id)) continue;
        if (task.runningSince != null) {
          applyRun(task, {
            at: task.runningSince,
            status: 'error',
            error: '运行中断：插件进程在这次运行结束前退出（应用退出或插件停用），结果未知',
            trigger: 'schedule',
          });
          delete task.runningSince;
          dirty = true;
        }
        if (!task.enabled) continue;
        // arm 保证 nextRunAt 不晚于到期时间，所以排上的这一次即使到点时已过期也照常执行
        if (task.nextRunAt != null && task.nextRunAt <= now) {
          if (now - task.nextRunAt > GRACE_MS) {
            applyRun(task, { at: task.nextRunAt, status: 'missed', error: '应用未运行，已错过', trigger: 'schedule' });
            if (isOnce(task)) stop(task, 'missed');
          } else {
            task.runningSince = now;
            running.add(task.id);
            claimed.push(structuredClone(task));
            if (isOnce(task)) stop(task, 'done');
          }
        } else if (task.nextRunAt != null && !(task.expiresAt != null && now >= task.expiresAt)) continue;
        arm(task, now);
        dirty = true;
      }
      if (dirty) await save(tasks);
      return claimed;
    });
    // 发到会话的按顺序投递，保持先后、少撞限流；脚本互不相干，并行跑
    const scripts = due.filter((t) => t.action === 'script');
    const others = due.filter((t) => t.action !== 'script');
    await Promise.all([
      (async () => {
        for (const task of others) await runTask(task, 'schedule');
      })(),
      ...scripts.map((task) => runTask(task, 'schedule')),
    ]);
    return locked(load);
  };

  // 宿主每分钟唤醒一次；唤醒期间守候窗口内到点的任务，让触发准点到秒
  enso.schedules.register('tick', async () => {
    const deadline = Date.now() + WATCH_MS;
    let tasks = await runDue();
    for (;;) {
      const now = Date.now();
      const next = Math.min(
        ...tasks.filter((t) => t.enabled && t.nextRunAt > now).map((t) => t.nextRunAt)
      );
      if (!Number.isFinite(next) || next > deadline) return;
      await sleep(next - now);
      tasks = await runDue();
    }
  });

  enso.renderer.handle('list', (_args, ctx) => locked(async () => view(await load(), ctx)));

  enso.renderer.handle('preview', (args) => {
    if (args?.runAt != null && args.runAt !== '') {
      try {
        const runAt = parseRunAt(args.runAt);
        return { valid: true, description: describeTask({ runAt }), runs: [runAt] };
      } catch (error) {
        return { valid: false, error: error.message };
      }
    }
    const cron = parseCron(args?.schedule);
    if (!cron) return { valid: false };
    const runs = [];
    let t = Date.now();
    for (let i = 0; i < 3; i++) {
      t = nextRun(cron, t);
      if (t == null) break;
      runs.push(t);
    }
    return { valid: runs.length > 0, description: describeCron(cron), runs };
  });

  const numeric = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN);

  /** 返回 { expiresAt, given }：given 表示这次调用明确设了到期；没设时新任务默认 7 天，已有任务保持原值 */
  const parseExpiry = (args, existing, now) => {
    const days = args?.expiresInDays;
    const at = args?.expiresAt;
    const hasDays = days !== undefined && days !== null && days !== '';
    const hasAt = typeof at === 'string' && at.trim() !== '';
    if (hasDays && hasAt) throw new Error('expiresInDays 与 expiresAt 只能传一个');
    if (hasDays) {
      const n = numeric(days);
      if (!Number.isFinite(n) || n < 0 || n > MAX_EXPIRE_DAYS)
        throw new Error(`expiresInDays 必须是 0 到 ${MAX_EXPIRE_DAYS} 之间的数字（0 表示永不过期）`);
      return { expiresAt: n === 0 ? null : now + Math.round(n * DAY_MS), given: true };
    }
    if (hasAt) {
      // 只给日期时 Date.parse 按 UTC 理解；和 cron 一样统一按本地时间
      const text = at.trim();
      const ts = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00` : text);
      if (!Number.isFinite(ts) || ts <= now) throw new Error('expiresAt 必须是未来的 ISO 8601 时间（不带时区按本地时间）');
      if (ts - now > MAX_EXPIRE_DAYS * DAY_MS) throw new Error(`到期时间不能超过 ${MAX_EXPIRE_DAYS} 天`);
      return { expiresAt: ts, given: true };
    }
    if (at === null) return { expiresAt: null, given: true };
    return {
      expiresAt: existing ? (existing.expiresAt ?? null) : now + DEFAULT_EXPIRE_DAYS * DAY_MS,
      given: !existing,
    };
  };

  const parseMaxRuns = (args, existing) => {
    const v = args?.maxRuns;
    if (v === undefined) return existing ? (existing.maxRuns ?? null) : null;
    const n = v === null || v === '' ? 0 : numeric(v);
    if (n === 0) return null;
    if (!Number.isInteger(n) || n < 1 || n > 10_000) throw new Error('maxRuns 必须是 1 到 10000 之间的整数（0 表示不限）');
    return n;
  };

  /** 脚本任务的字段；existing 是改之前的任务，命令或目录有变就要求重新确认 */
  const parseScript = (args, existing) => {
    const command = String(args?.command ?? '').trim();
    if (!command) throw new Error('请填写要运行的命令');
    if (command.length > MAX_PROMPT) throw new Error(`命令不超过 ${MAX_PROMPT} 字`);
    const cwdText = String(args?.cwd ?? '').trim();
    if (cwdText && !isAbsolute(cwdText)) throw new Error('工作目录必须是绝对路径，留空表示用户主目录');
    const rawTimeout = args?.timeoutSec;
    const timeoutSec =
      rawTimeout === undefined || rawTimeout === null || rawTimeout === '' ? SCRIPT_TIMEOUT_DEFAULT_SEC : numeric(rawTimeout);
    if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > SCRIPT_TIMEOUT_MAX_SEC)
      throw new Error(`超时必须是 1 到 ${SCRIPT_TIMEOUT_MAX_SEC} 之间的整数秒`);
    const cwd = cwdText || null;
    const changed = existing?.action !== 'script' || existing.command !== command || (existing.cwd ?? null) !== cwd;
    if (changed && args?.confirmScript !== true)
      throw new Error('请勾选确认：这条命令会按时在本机以你的身份直接运行，不经过会话审批');
    return { command, cwd, timeoutSec };
  };

  /** 侧栏表单与 cron_create 共用：新建或按 id 更新当前会话的任务 */
  const upsert = async (args, ctx, { fromTool = false } = {}) => {
    const saved = await locked(async () => {
      const name = String(args?.name ?? '').trim().slice(0, 60);
      const action = ['notify', 'script'].includes(args?.action) ? args.action : 'prompt';
      if (fromTool && action === 'script') throw new Error(SCRIPT_TOOL_DENIED);
      const prompt = action === 'script' ? '' : String(args?.prompt ?? '').trim().slice(0, MAX_PROMPT);
      const now = Date.now();
      if (!name) throw new Error('请填写任务名称');
      if (action !== 'script' && !prompt) throw new Error(action === 'prompt' ? '请填写提示词' : '请填写通知内容');
      const hasSchedule = typeof args?.schedule === 'string' && args.schedule.trim() !== '';
      const hasRunAt = args?.runAt !== undefined && args?.runAt !== null && args?.runAt !== '';
      if (hasSchedule && hasRunAt) throw new Error('schedule（周期）与 runAt（一次性）只能二选一');
      if (!hasSchedule && !hasRunAt) throw new Error('执行时间无效：请给 schedule（5 段 cron）或 runAt（一次性时刻）');
      const runAt = hasRunAt ? parseRunAt(args.runAt, now) : null;
      const cron = hasSchedule ? parseCron(args.schedule) : null;
      if (hasSchedule && (!cron || nextRun(cron, now) == null)) throw new Error('执行时间无效');
      if (hasRunAt && args?.fireImmediately === true) throw new Error('一次性任务不支持 fireImmediately');
      if (!ctx?.sessionId) throw new Error('请先打开一个会话，任务会绑定到该会话');
      const tasks = await load();
      let task = tasks.find((t) => t.id === args?.id && t.sessionId === ctx.sessionId);
      if (fromTool && task?.action === 'script') throw new Error(SCRIPT_TOOL_DENIED);
      const script = action === 'script' ? parseScript(args, task) : null;
      if (script && !(await scriptsAllowed())) throw new Error(SCRIPT_OFF);
      const isNew = !task;
      // 一次性任务跑完就停，不需要到期和次数上限
      // 一次性改成周期时按新建处理到期（默认 7 天）
      const { expiresAt, given } = hasRunAt
        ? { expiresAt: null, given: false }
        : parseExpiry(args, task && !isOnce(task) ? task : null, now);
      const maxRuns = hasRunAt ? null : parseMaxRuns(args, task);
      if (given && expiresAt != null && nextRun(cron, now) > expiresAt)
        throw new Error('首次运行在到期之后：请延长自动过期（expiresInDays）或设为永不过期（expiresInDays: 0）');
      if (!task) {
        if (tasks.length >= MAX_TASKS) throw new Error(`最多 ${MAX_TASKS} 个任务`);
        task = {
          id: randomUUID(),
          createdAt: now,
          enabled: true,
          runCount: 0,
          stopReason: null,
          history: [],
          sessionId: ctx.sessionId,
        };
        tasks.unshift(task);
      }
      // 自动停用（到期、次数用满、一次性已跑完或错过）的任务，按新参数重新判断；模型没有别的启用入口
      if (['expired', 'max_runs', 'done', 'missed'].includes(task.stopReason)) task.enabled = true;
      Object.assign(task, {
        name,
        prompt,
        action,
        schedule: cron ? cron.source : null,
        notify: action !== 'notify' && args?.notify === true,
        expiresAt,
        maxRuns,
      });
      if (hasRunAt) task.runAt = runAt;
      else delete task.runAt;
      if (script) Object.assign(task, script);
      else {
        delete task.command;
        delete task.cwd;
        delete task.timeoutSec;
      }
      arm(task, Date.now());
      await save(tasks);
      return { tasks, task, fire: isNew && args?.fireImmediately === true };
    });
    if (!saved.fire) return saved;
    begin(saved.task.id);
    const tasks = await runTask(structuredClone(saved.task), 'manual');
    return { tasks, task: tasks.find((t) => t.id === saved.task.id) ?? saved.task };
  };

  enso.renderer.handle('save', async (args, ctx) => view((await upsert(args, ctx)).tasks, ctx));

  const mutate = (fn) => (args, ctx) =>
    locked(async () => {
      const tasks = await load();
      const task = tasks.find((t) => t.id === args?.id && t.sessionId === ctx?.sessionId);
      if (!task) throw new Error('任务不存在');
      const next = (await fn(task, tasks)) ?? tasks;
      await save(next);
      return view(next, ctx);
    });

  enso.renderer.handle(
    'toggle',
    mutate(async (task) => {
      task.enabled = !task.enabled;
      if (task.enabled) {
        const now = Date.now();
        if (task.action === 'script' && !(await scriptsAllowed())) throw new Error(SCRIPT_OFF);
        if (isOnce(task)) {
          if (task.runAt <= now) throw new Error('执行时间已过：请编辑任务设一个新的时间');
        } else {
          if (task.maxRuns != null && (task.runCount ?? 0) >= task.maxRuns) task.runCount = 0;
          const next = nextFor(task, now);
          // 到期挡住了下一次运行就顺延：至少 7 天，且盖住下一次运行
          if (task.expiresAt != null && (task.expiresAt <= now || (next != null && next > task.expiresAt)))
            task.expiresAt = Math.max(now + DEFAULT_EXPIRE_DAYS * DAY_MS, next ?? 0);
        }
      }
      arm(task);
    })
  );
  enso.renderer.handle(
    'remove',
    mutate((task, tasks) => tasks.filter((t) => t !== task))
  );

  const findMine = (args, ctx) =>
    locked(async () => {
      const task = (await load()).find((t) => t.id === args?.id && ctx?.sessionId && t.sessionId === ctx.sessionId);
      if (!task) throw new Error('任务不存在');
      return task;
    });

  enso.renderer.handle('runNow', async (args, ctx) => {
    const task = await findMine(args, ctx);
    begin(task.id);
    return view(await runTask(task, 'manual'), ctx);
  });

  /** 一个任务的完整运行历史（含脚本输出），新的在前 */
  enso.renderer.handle('history', async (args, ctx) => {
    const task = await findMine(args, ctx);
    return { id: task.id, entries: task.history ?? [] };
  });

  // ---- Agent 工具：模型自己建/看/删定时任务，等价于侧栏表单（任务同样绑当前会话） ----
  const mine = (tasks, ctx) => tasks.filter((t) => ctx?.sessionId && t.sessionId === ctx.sessionId);
  const clip = (text) => (text.length > 400 ? `${text.slice(0, 400)}…` : text);
  const brief = (t) => ({
    id: t.id,
    name: t.name,
    schedule: t.schedule ?? null,
    runAt: isOnce(t) ? t.runAt : null,
    description: describeTask(t),
    action: ['notify', 'script'].includes(t.action) ? t.action : 'prompt',
    prompt: clip(String(t.prompt ?? '')),
    ...(t.action === 'script' ? { command: clip(String(t.command ?? '')) } : {}),
    enabled: t.enabled !== false,
    notify: !!t.notify,
    expiresAt: t.expiresAt ?? null,
    maxRuns: t.maxRuns ?? null,
    runCount: t.runCount ?? 0,
    stopReason: t.stopReason ?? null,
    nextRunAt: t.nextRunAt ?? null,
    lastRunAt: t.lastRunAt ?? null,
    lastStatus: t.lastStatus ?? null,
    lastError: t.lastError ?? null,
  });
  const requireSession = (ctx) => {
    if (!ctx?.sessionId) throw new Error('只能在会话里调用，任务会绑定到该会话');
    return ctx.sessionId;
  };

  enso.tools.register('cron_create', async (args, ctx) => {
    const { tasks, task } = await upsert(args, ctx, { fromTool: true });
    return {
      ok: true,
      task: brief(task),
      followingAt: !isOnce(task) && task.nextRunAt ? nextFor(task, task.nextRunAt) : null,
      total: mine(tasks, ctx).length,
      hint: isOnce(task)
        ? '到点后宿主会向本会话注入一次提示词，跑完自动停用；应用没运行超过 10 分钟算错过，不补跑。'
        : '到点后宿主会向本会话注入提示词；应用没运行超过 10 分钟的任务算错过不补跑。',
    };
  });

  enso.tools.register('cron_list', async (_args, ctx) => {
    requireSession(ctx);
    const tasks = mine(await load(), ctx);
    return { now: Date.now(), tasks: tasks.map(brief) };
  });

  enso.tools.register('cron_delete', async (args, ctx) => {
    const sessionId = requireSession(ctx);
    const id = String(args?.id ?? '').trim();
    if (!id) throw new Error('请提供要删除的任务 id（cron_list 可查）');
    const { tasks, task } = await locked(async () => {
      const all = await load();
      const hit = all.find((t) => t.id === id && t.sessionId === sessionId);
      if (!hit) throw new Error('任务不存在');
      const kept = all.filter((t) => t !== hit);
      await save(kept);
      return { tasks: kept, task: hit };
    });
    return { ok: true, deleted: { id: task.id, name: task.name }, remaining: mine(tasks, ctx).length };
  });
}
