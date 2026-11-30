import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { activate } from '../packages/enso.scheduler/main.mjs';

const DAY = 86_400_000;

async function setup(dataDir, overrides = {}) {
  const tools = new Map();
  const handlers = new Map();
  const schedules = new Map();
  const injected = [];
  const notified = [];
  const enso = {
    dataDir: dataDir ?? (await mkdtemp(join(tmpdir(), 'scheduler-'))),
    tools: { register: (name, fn) => tools.set(name, fn) },
    renderer: { handle: (name, fn) => handlers.set(name, fn) },
    schedules: { register: (id, fn) => schedules.set(id, fn) },
    session: { inject: overrides.inject ?? (async (input) => injected.push(input)) },
    ui: { notify: async (title, body) => notified.push({ title, body }) },
  };
  await activate(enso);
  return { tools, handlers, schedules, injected, notified, dataDir: enso.dataDir };
}

/** 直接改存储里的任务，模拟时间流逝或旧版本留下的数据 */
async function tamper(dataDir, id, patch) {
  const file = join(dataDir, 'tasks.json');
  const tasks = JSON.parse(await readFile(file, 'utf8'));
  const task = tasks.find((t) => t.id === id);
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete task[k];
    else task[k] = v;
  }
  await writeFile(file, JSON.stringify(tasks));
}

/** 当前本地时间往后 hours 小时对应的每日 cron */
function dailyAt(hours) {
  const d = new Date(Date.now() + hours * 3_600_000);
  return `${d.getMinutes()} ${d.getHours()} * * *`;
}

test('工具清单与 manifest 声明一致', async () => {
  const { tools, dataDir } = await setup();
  try {
    const manifest = JSON.parse(
      await readFile(new URL('../packages/enso.scheduler/enso-plugin.json', import.meta.url), 'utf8')
    );
    assert.deepEqual(
      [...tools.keys()].sort(),
      manifest.contributes.agentTools.map((t) => t.name).sort()
    );
    assert.ok(manifest.permissions.includes('agent.tool'));
    assert.ok(manifest.permissions.includes('agent.inject'));
    assert.ok(manifest.permissions.includes('agent.injectTrusted'));
    assert.deepEqual(manifest.contributes.skills, ['skills/loop']);
    assert.equal(manifest.engines?.enso, '>=0.3.14');
    const skillText = await readFile(
      new URL('../packages/enso.scheduler/skills/loop/SKILL.md', import.meta.url),
      'utf8'
    );
    assert.match(skillText, /remind_me/);
    assert.match(skillText, /cron_create/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('cron_create 校验参数并把任务绑到当前会话', async () => {
  const { tools, dataDir } = await setup();
  const ctx = { sessionId: 's1' };
  try {
    const create = tools.get('cron_create');
    await assert.rejects(create({ schedule: '* * * * *', prompt: 'x' }, ctx), /任务名称/);
    await assert.rejects(create({ name: 'n', schedule: '* * * * *', prompt: '  ' }, ctx), /提示词/);
    await assert.rejects(create({ name: 'n', schedule: '99 * * * *', prompt: 'x' }, ctx), /执行时间无效/);
    await assert.rejects(create({ name: 'n', schedule: '* * * * *', prompt: 'x' }, {}), /请先打开一个会话/);

    const created = await create({ name: '看 PR', schedule: '*/10 * * * *', prompt: '查下 CI' }, ctx);
    assert.equal(created.ok, true);
    assert.equal(created.task.name, '看 PR');
    assert.equal(created.task.schedule, '*/10 * * * *');
    assert.equal(created.task.enabled, true);
    assert.match(created.task.description, /每 ?10 分钟/);
    assert.ok(created.task.nextRunAt > Date.now());
    assert.equal(created.total, 1);

    // 另一个会话看不到，也删不掉
    assert.deepEqual((await tools.get('cron_list')({}, { sessionId: 's2' })).tasks, []);
    await assert.rejects(tools.get('cron_delete')({ id: created.task.id }, { sessionId: 's2' }), /任务不存在/);

    // 带 id 是更新而不是新建
    const updated = await create({ id: created.task.id, name: '看 PR', schedule: '0 9 * * 1-5', prompt: '查下 CI' }, ctx);
    assert.equal(updated.task.id, created.task.id);
    assert.equal(updated.total, 1);
    assert.match(updated.task.description, /工作日/);

    const listed = await tools.get('cron_list')({}, ctx);
    assert.equal(listed.tasks.length, 1);
    assert.equal(listed.tasks[0].id, created.task.id);

    const deleted = await tools.get('cron_delete')({ id: created.task.id }, ctx);
    assert.equal(deleted.ok, true);
    assert.equal(deleted.remaining, 0);
    assert.deepEqual((await tools.get('cron_list')({}, ctx)).tasks, []);
    await assert.rejects(tools.get('cron_delete')({}, ctx), /任务 id/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('到点把提示词注入到绑定的会话，通知任务只弹通知', async () => {
  const { tools, handlers, injected, dataDir } = await setup();
  try {
    const promptTask = await tools.get('cron_create')(
      { name: 'p', schedule: '* * * * *', prompt: '继续盯' },
      { sessionId: 's1' }
    );
    await handlers.get('runNow')({ id: promptTask.task.id }, { sessionId: 's1' });
    assert.deepEqual(injected, [
      { sessionId: 's1', text: '继续盯', deliverAs: 'followUp', triggerTurn: true, trusted: true },
    ]);

    await tools.get('cron_create')(
      { name: 'n', schedule: '* * * * *', prompt: '喝口水', action: 'notify' },
      { sessionId: 's1' }
    );
    const { tasks } = await tools.get('cron_list')({}, { sessionId: 's1' });
    const notifyTask = tasks.find((t) => t.name === 'n');
    await handlers.get('runNow')({ id: notifyTask.id }, { sessionId: 's1' });
    assert.equal(injected.length, 1);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('cron_create 支持默认 7 天过期、expiresInDays=0、maxRuns 与 fireImmediately', async () => {
  const { tools, handlers, injected, dataDir } = await setup();
  const ctx = { sessionId: 's1' };
  try {
    // 默认 7 天到期
    const def = await tools.get('cron_create')(
      { name: '默认到期', schedule: '0 9 * * *', prompt: '日报' },
      ctx
    );
    assert.ok(def.task.expiresAt > Date.now() + 6 * 86_400_000);
    assert.equal(def.task.maxRuns, null);

    // expiresInDays=0 永不过期
    const forever = await tools.get('cron_create')(
      { name: '长期', schedule: '0 9 * * *', prompt: '长期任务', expiresInDays: 0 },
      ctx
    );
    assert.equal(forever.task.expiresAt, null);

    // fireImmediately + maxRuns=2：创建时立刻执行第 1 次，再手动跑第 2 次后自动停用
    const limited = await tools.get('cron_create')(
      {
        name: '限次',
        schedule: '*/10 * * * *',
        prompt: '检查',
        maxRuns: 2,
        fireImmediately: true,
      },
      ctx
    );
    assert.equal(injected.length, 1);
    assert.equal(limited.task.runCount, 1);
    assert.equal(limited.task.enabled, true);

    const afterSecond = await handlers.get('runNow')({ id: limited.task.id }, ctx);
    const updated = afterSecond.tasks.find((t) => t.id === limited.task.id);
    assert.equal(updated.runCount, 2);
    assert.equal(updated.enabled, false);
    assert.equal(updated.stopReason, 'max_runs');

    // 重新启用时重置次数并恢复调度
    const resumed = await handlers.get('toggle')({ id: limited.task.id }, ctx);
    const reopened = resumed.tasks.find((t) => t.id === limited.task.id);
    assert.equal(reopened.enabled, true);
    assert.equal(reopened.runCount, 0);
    assert.equal(reopened.stopReason, null);

    // 非法参数拦截
    await assert.rejects(
      tools.get('cron_create')({ name: 'bad', schedule: '0 9 * * *', prompt: 'x', expiresInDays: -1 }, ctx),
      /expiresInDays/
    );
    await assert.rejects(
      tools.get('cron_create')({ name: 'bad', schedule: '0 9 * * *', prompt: 'x', maxRuns: 1.5 }, ctx),
      /maxRuns/
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('宿主拒绝回投（PERMISSION_DENIED）时退回系统通知，并说明升级与授权两条出路', async () => {
  const denied = Object.assign(new Error('未允许向其他会话发送消息'), { code: 'PERMISSION_DENIED' });
  const { tools, handlers, notified, dataDir } = await setup(undefined, {
    inject: async () => {
      throw denied;
    },
  });
  const ctx = { sessionId: 's1' };
  try {
    const { task } = await tools.get('cron_create')({ name: '日报', schedule: '0 9 * * *', prompt: '写日报' }, ctx);
    const res = await handlers.get('runNow')({ id: task.id }, ctx);
    const after = res.tasks.find((t) => t.id === task.id);
    assert.equal(after.lastStatus, 'error');
    assert.match(after.lastError, /升级 EnsoCode/);
    assert.match(after.lastError, /允许向任意运行中的会话发送消息/);
    // 回投不了也不能悄无声息：用系统通知把任务内容带给用户
    assert.equal(notified.length, 1);
    assert.match(notified[0].title, /日报/);
    assert.match(notified[0].body, /写日报/);
    // 失败不计入运行次数
    assert.equal(after.runCount, 0);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('/loop 技能在宿主没有 remind_me every 时给出退路，不叫模型调不存在的参数', async () => {
  const skill = await readFile(new URL('../packages/enso.scheduler/skills/loop/SKILL.md', import.meta.url), 'utf8');
  // 先按工具 schema 判断宿主能力
  assert.match(skill, /没有 `every` 参数/);
  // 旧宿主：每轮手动续约 remind_me(in)，并说明连续续约上限
  assert.match(skill, /24/);
  // 旧宿主上 cron 回投要用户授权，技能要提醒，而不是默认能投
  assert.match(skill, /允许向任意运行中的会话发送消息/);
});

test('新建任务的首次运行晚于到期时间时直接报错，而不是建出一个已停用的任务', async () => {
  const { tools, dataDir } = await setup();
  const ctx = { sessionId: 's1' };
  try {
    // 每年 1 月 1 日：默认 7 天到期，只有 12 月 25 日之后才赶得上
    const yearly = { name: '年报', schedule: '0 9 1 1 *', prompt: '写年报' };
    const firstRun = new Date(new Date().getFullYear() + 1, 0, 1, 9).getTime();
    if (firstRun > Date.now() + 7 * DAY) {
      await assert.rejects(tools.get('cron_create')(yearly, ctx), /expiresInDays/);
    }
    const forever = await tools.get('cron_create')({ ...yearly, expiresInDays: 0 }, ctx);
    assert.equal(forever.task.enabled, true);
    assert.ok(forever.task.nextRunAt);
    const longer = await tools.get('cron_create')({ ...yearly, expiresInDays: 365 }, ctx);
    assert.equal(longer.task.enabled, true);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('到期时间恰好落在一次运行上时，这一次照常执行', async () => {
  const { tools, schedules, injected, dataDir } = await setup();
  const ctx = { sessionId: 's1' };
  try {
    const { task } = await tools.get('cron_create')(
      { name: '最后一次', schedule: '0 9 * * *', prompt: '收尾', expiresInDays: 0 },
      ctx
    );
    // 模拟：已到下一次运行，而 expiresAt 正好等于这次运行的时刻
    const at = Date.now() - 1000;
    await tamper(dataDir, task.id, { nextRunAt: at, expiresAt: at });
    await schedules.get('tick')();
    assert.equal(injected.length, 1);
    const [after] = (await tools.get('cron_list')({}, ctx)).tasks;
    assert.equal(after.runCount, 1);
    assert.equal(after.enabled, false);
    assert.equal(after.stopReason, 'expired');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('重新启用：到期未过但下次运行已越过到期时间，也要真的启用', async () => {
  const { tools, handlers, dataDir } = await setup();
  const ctx = { sessionId: 's1' };
  try {
    const { task } = await tools.get('cron_create')(
      { name: '晚点跑', schedule: dailyAt(3), prompt: 'x', expiresInDays: 0 },
      ctx
    );
    await tamper(dataDir, task.id, {
      enabled: false,
      nextRunAt: null,
      stopReason: 'expired',
      expiresAt: Date.now() + 3_600_000,
    });
    const res = await handlers.get('toggle')({ id: task.id }, ctx);
    const after = res.tasks.find((t) => t.id === task.id);
    assert.equal(after.enabled, true);
    assert.ok(after.nextRunAt);
    assert.ok(after.expiresAt >= after.nextRunAt);
    assert.equal(after.stopReason, null);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('重新启用：次数已用满的任务即使是手动暂停的，也重置计数', async () => {
  const { tools, handlers, dataDir } = await setup();
  const ctx = { sessionId: 's1' };
  try {
    const { task } = await tools.get('cron_create')(
      { name: '限次', schedule: '*/10 * * * *', prompt: 'x', maxRuns: 2 },
      ctx
    );
    await tamper(dataDir, task.id, { enabled: false, nextRunAt: null, stopReason: null, runCount: 2 });
    const res = await handlers.get('toggle')({ id: task.id }, ctx);
    const after = res.tasks.find((t) => t.id === task.id);
    assert.equal(after.enabled, true);
    assert.equal(after.runCount, 0);
    assert.ok(after.nextRunAt);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('cron_create 改参数能救回自动停用的任务（模型没有别的启用入口）', async () => {
  const { tools, dataDir } = await setup();
  const ctx = { sessionId: 's1' };
  try {
    const { task } = await tools.get('cron_create')({ name: '日报', schedule: '0 9 * * *', prompt: 'x' }, ctx);
    await tamper(dataDir, task.id, {
      enabled: false,
      nextRunAt: null,
      stopReason: 'expired',
      expiresAt: Date.now() - 1000,
    });
    const renewed = await tools.get('cron_create')(
      { id: task.id, name: '日报', schedule: '0 9 * * *', prompt: 'x', expiresInDays: 30 },
      ctx
    );
    assert.equal(renewed.task.enabled, true);
    assert.ok(renewed.task.nextRunAt);
    assert.equal(renewed.task.stopReason, null);

    // 只改名、不动到期：仍按旧的到期时间停着
    await tamper(dataDir, task.id, { enabled: false, nextRunAt: null, stopReason: 'expired', expiresAt: Date.now() - 1000 });
    const renamed = await tools.get('cron_create')({ id: task.id, name: '日报2', schedule: '0 9 * * *', prompt: 'x' }, ctx);
    assert.equal(renamed.task.enabled, false);
    assert.equal(renamed.task.stopReason, 'expired');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('maxRuns 与 expiresInDays 的边界值', async () => {
  const { tools, dataDir } = await setup();
  const ctx = { sessionId: 's1' };
  const base = { name: 'n', schedule: '*/10 * * * *', prompt: 'x' };
  try {
    assert.equal((await tools.get('cron_create')({ ...base, maxRuns: '0' }, ctx)).task.maxRuns, null);
    assert.equal((await tools.get('cron_create')({ ...base, maxRuns: '3' }, ctx)).task.maxRuns, 3);
    const max = await tools.get('cron_create')({ ...base, expiresInDays: 365 }, ctx);
    assert.ok(max.task.expiresAt > Date.now() + 364 * DAY);
    await assert.rejects(tools.get('cron_create')({ ...base, expiresInDays: 366 }, ctx), /expiresInDays/);
    await assert.rejects(tools.get('cron_create')({ ...base, expiresInDays: true }, ctx), /expiresInDays/);
    await assert.rejects(tools.get('cron_create')({ ...base, maxRuns: -1 }, ctx), /maxRuns/);
    await assert.rejects(
      tools.get('cron_create')({ ...base, expiresInDays: 3, expiresAt: new Date(Date.now() + DAY).toISOString() }, ctx),
      /只能传一个/
    );
    await assert.rejects(tools.get('cron_create')({ ...base, expiresAt: 'tomorrow' }, ctx), /expiresAt/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('expiresAt 不带时区时按本地时间理解（只给日期也一样）', async () => {
  const tz = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  const { tools, dataDir } = await setup();
  const ctx = { sessionId: 's1' };
  try {
    const d = new Date(Date.now() + 3 * DAY);
    const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const dateOnly = await tools.get('cron_create')(
      { name: 'n', schedule: '*/10 * * * *', prompt: 'x', expiresAt: ymd },
      ctx
    );
    assert.equal(dateOnly.task.expiresAt, new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime());
    const local = await tools.get('cron_create')(
      { name: 'n', schedule: '*/10 * * * *', prompt: 'x', expiresAt: `${ymd}T18:30` },
      ctx
    );
    assert.equal(local.task.expiresAt, new Date(d.getFullYear(), d.getMonth(), d.getDate(), 18, 30).getTime());
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('旧版本留下的任务（没有到期/次数字段）照常运行，不会被套上 7 天到期', async () => {
  const { tools, schedules, injected, dataDir } = await setup();
  const ctx = { sessionId: 's1' };
  try {
    const { task } = await tools.get('cron_create')({ name: '老任务', schedule: '0 9 * * *', prompt: 'x' }, ctx);
    await tamper(dataDir, task.id, {
      expiresAt: undefined,
      maxRuns: undefined,
      runCount: undefined,
      stopReason: undefined,
      nextRunAt: Date.now() - 1000,
      createdAt: Date.now() - 30 * DAY,
    });
    await schedules.get('tick')();
    assert.equal(injected.length, 1);
    let [after] = (await tools.get('cron_list')({}, ctx)).tasks;
    assert.equal(after.enabled, true);
    assert.equal(after.expiresAt, null);
    assert.equal(after.runCount, 1);
    // 模型按 id 改它而不传到期参数：仍然永不过期
    await tools.get('cron_create')({ id: task.id, name: '老任务', schedule: '0 10 * * *', prompt: 'x' }, ctx);
    [after] = (await tools.get('cron_list')({}, ctx)).tasks;
    assert.equal(after.expiresAt, null);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

// ---- 侧栏：在假 DOM 里跑 scheduler.html 的脚本，看它往宿主发了什么 ----
async function bootView() {
  const html = await readFile(new URL('../packages/enso.scheduler/scheduler.html', import.meta.url), 'utf8');
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
  const fakeNode = () => {
    const node = { classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, style: {}, dataset: {} };
    return new Proxy(node, {
      get: (t, k) => (k in t || typeof k === 'symbol' ? t[k] : () => fakeNode()),
      set: (t, k, v) => ((t[k] = v), true),
    });
  };
  const noop = new Proxy({}, { get: () => () => {} });
  const calls = [];
  const document = fakeNode();
  Object.assign(document, {
    querySelector: (sel) => (/^#[\w-]+$/.test(sel) ? fakeNode() : null),
    createElement: () => fakeNode(),
    createElementNS: () => fakeNode(),
    body: fakeNode(),
  });
  const ctx = { document, ensoUI: noop, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, console };
  ctx.window = ctx;
  ctx.window.enso = {
    call: async (method, args) => {
      calls.push({ method, args });
      return { tasks: [], now: Date.now(), sessionId: 's1' };
    },
  };
  createContext(ctx);
  runInContext(script, ctx);
  return { ctx, calls };
}

test('侧栏编辑已有任务时不改它的到期时间；新建默认 7 天', async () => {
  const { ctx, calls } = await bootView();
  const saved = () => calls.filter((c) => c.method === 'save').at(-1).args;

  ctx.openEditor(null);
  await ctx.submit();
  assert.equal(saved().expiresInDays, 7);

  const base = { id: 't1', name: 'x', prompt: 'y', action: 'prompt', schedule: '0 9 * * *', maxRuns: null, runCount: 0 };
  ctx.openEditor({ ...base, expiresAt: Date.now() + 3.3 * DAY });
  await ctx.submit();
  assert.equal(saved().id, 't1');
  assert.equal(saved().expiresInDays, undefined);

  ctx.openEditor({ ...base, expiresAt: null });
  await ctx.submit();
  assert.equal(saved().expiresInDays, undefined);
});
