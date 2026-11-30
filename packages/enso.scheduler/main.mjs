import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_TASKS = 50;
const MAX_PROMPT = 8000;
const MAX_HISTORY = 10;
const DAY_MS = 86_400_000;
const DEFAULT_EXPIRE_DAYS = 7;
const MAX_EXPIRE_DAYS = 365;
/** 宿主每 60 秒唤醒一次；超过这个时长才发现到点（应用关闭过），视为错过不补跑 */
const GRACE_MS = 10 * 60_000;
/** 一次唤醒内守候到点的窗口，须小于唤醒间隔，避免与下一次唤醒重叠被宿主跳过 */
const WATCH_MS = 55_000;
const MINUTE = 60_000;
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

  const arm = (task, now = Date.now()) => {
    if (!task.enabled) {
      task.nextRunAt = null;
      return;
    }
    if (task.expiresAt != null && now >= task.expiresAt) {
      task.enabled = false;
      task.nextRunAt = null;
      task.stopReason = 'expired';
      return;
    }
    if (task.maxRuns != null && (task.runCount ?? 0) >= task.maxRuns) {
      task.enabled = false;
      task.nextRunAt = null;
      task.stopReason = 'max_runs';
      return;
    }
    const cron = parseCron(task.schedule);
    const next = cron ? nextRun(cron, now) : null;
    if (next != null && task.expiresAt != null && next > task.expiresAt) {
      task.enabled = false;
      task.nextRunAt = null;
      task.stopReason = 'expired';
      return;
    }
    task.nextRunAt = next;
    task.stopReason = null;
  };

  const view = (tasks, ctx) => ({
    now: Date.now(),
    sessionId: ctx?.sessionId ?? null,
    // 任务按会话隔离：只返回当前会话创建的
    tasks: tasks.filter((t) => ctx?.sessionId && t.sessionId === ctx.sessionId).map((t) => {
      const cron = parseCron(t.schedule);
      return {
        ...t,
        description: cron ? describeCron(cron) : t.schedule,
        followingAt: cron && t.nextRunAt ? nextRun(cron, t.nextRunAt) : null,
      };
    }),
  });

  const explain = (error) => {
    const code = error?.code;
    if (code === 'PERMISSION_DENIED')
      return '宿主不让定时任务回投本会话：升级 EnsoCode 到支持「同会话回投」的版本后自动放行；当前版本请到 设置 → 插件 → Scheduler 打开“允许向任意运行中的会话发送消息”';
    if (code === 'INJECT_FAILED' || code === 'NO_SESSION') return `目标会话不可用（可能已关闭）：${error.message}`;
    if (code === 'RATE_LIMITED') return '发送过于频繁，已被宿主限流';
    return error?.message ?? String(error);
  };

  const execute = async (task) => {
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
  };

  const record = (task, status, error, at = Date.now()) => {
    task.lastRunAt = at;
    task.lastStatus = status;
    task.lastError = error ?? null;
    task.history = [{ at, status, ...(error ? { error } : {}) }, ...(task.history ?? [])].slice(0, MAX_HISTORY);
  };

  const runOne = async (task) => {
    try {
      await execute(task);
      task.runCount = (task.runCount ?? 0) + 1;
      record(task, 'ok');
      if (task.maxRuns != null && task.runCount >= task.maxRuns) {
        task.enabled = false;
        task.nextRunAt = null;
        task.stopReason = 'max_runs';
      }
    } catch (error) {
      record(task, 'error', explain(error));
    }
  };

  const runDue = () =>
    locked(async () => {
      const tasks = await load();
      const now = Date.now();
      let dirty = false;
      for (const task of tasks) {
        if (!task.enabled) continue;
        // arm 保证 nextRunAt 不晚于到期时间，所以排上的这一次即使到点时已过期也照常执行
        if (task.nextRunAt != null && task.nextRunAt <= now) {
          if (now - task.nextRunAt > GRACE_MS) record(task, 'missed', '应用未运行，已错过', task.nextRunAt);
          else await runOne(task);
        } else if (task.nextRunAt != null && !(task.expiresAt != null && now >= task.expiresAt)) continue;
        arm(task, now);
        dirty = true;
      }
      if (dirty) await save(tasks);
      return tasks;
    });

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

  /** 侧栏表单与 cron_create 共用：新建或按 id 更新当前会话的任务 */
  const upsert = (args, ctx) =>
    locked(async () => {
      const name = String(args?.name ?? '').trim().slice(0, 60);
      const prompt = String(args?.prompt ?? '').trim().slice(0, MAX_PROMPT);
      const action = args?.action === 'notify' ? 'notify' : 'prompt';
      const cron = parseCron(args?.schedule);
      const now = Date.now();
      if (!name) throw new Error('请填写任务名称');
      if (!prompt) throw new Error(action === 'prompt' ? '请填写提示词' : '请填写通知内容');
      if (!cron || nextRun(cron, now) == null) throw new Error('执行时间无效');
      if (!ctx?.sessionId) throw new Error('请先打开一个会话，任务会绑定到该会话');
      const tasks = await load();
      let task = tasks.find((t) => t.id === args?.id && t.sessionId === ctx.sessionId);
      const isNew = !task;
      const { expiresAt, given } = parseExpiry(args, task, now);
      const maxRuns = parseMaxRuns(args, task);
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
      // 到期或次数用满而自动停用的任务，按新参数重新判断；模型没有别的启用入口
      if (task.stopReason === 'expired' || task.stopReason === 'max_runs') task.enabled = true;
      Object.assign(task, {
        name,
        prompt,
        action,
        schedule: cron.source,
        notify: action === 'prompt' && args?.notify === true,
        expiresAt,
        maxRuns,
      });
      if (isNew && args?.fireImmediately === true) {
        await runOne(task);
      }
      arm(task, Date.now());
      await save(tasks);
      return { tasks, task };
    });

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
    mutate((task) => {
      task.enabled = !task.enabled;
      if (task.enabled) {
        const now = Date.now();
        if (task.maxRuns != null && (task.runCount ?? 0) >= task.maxRuns) task.runCount = 0;
        const cron = parseCron(task.schedule);
        const next = cron ? nextRun(cron, now) : null;
        // 到期挡住了下一次运行就顺延：至少 7 天，且盖住下一次运行
        if (task.expiresAt != null && (task.expiresAt <= now || (next != null && next > task.expiresAt)))
          task.expiresAt = Math.max(now + DEFAULT_EXPIRE_DAYS * DAY_MS, next ?? 0);
      }
      arm(task);
    })
  );
  enso.renderer.handle(
    'remove',
    mutate((task, tasks) => tasks.filter((t) => t !== task))
  );
  enso.renderer.handle('runNow', mutate(runOne));

  // ---- Agent 工具：模型自己建/看/删定时任务，等价于侧栏表单（任务同样绑当前会话） ----
  const mine = (tasks, ctx) => tasks.filter((t) => ctx?.sessionId && t.sessionId === ctx.sessionId);
  const brief = (t) => {
    const cron = parseCron(t.schedule);
    const prompt = String(t.prompt ?? '');
    return {
      id: t.id,
      name: t.name,
      schedule: t.schedule,
      description: cron ? describeCron(cron) : t.schedule,
      action: t.action === 'notify' ? 'notify' : 'prompt',
      prompt: prompt.length > 400 ? `${prompt.slice(0, 400)}…` : prompt,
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
    };
  };
  const requireSession = (ctx) => {
    if (!ctx?.sessionId) throw new Error('只能在会话里调用，任务会绑定到该会话');
    return ctx.sessionId;
  };

  enso.tools.register('cron_create', async (args, ctx) => {
    const { tasks, task } = await upsert(args, ctx);
    const cron = parseCron(task.schedule);
    return {
      ok: true,
      task: brief(task),
      followingAt: cron && task.nextRunAt ? nextRun(cron, task.nextRunAt) : null,
      total: mine(tasks, ctx).length,
      hint: '到点后宿主会向本会话注入提示词；应用没运行超过 10 分钟的任务算错过不补跑。',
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
