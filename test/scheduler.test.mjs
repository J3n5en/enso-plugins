import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { activate } from '../packages/enso.scheduler/main.mjs';
import { mountMain } from './enso-testing.mjs';

const DAY = 86_400_000;

async function setup(dataDir, overrides = {}) {
  const tools = new Map();
  const handlers = new Map();
  const schedules = new Map();
  const injected = [];
  const notified = [];
  const dir = dataDir ?? (await mkdtemp(join(tmpdir(), 'scheduler-')));
  await mountMain((enso) => {
    const registerTool = enso.tools.register.bind(enso.tools);
    enso.tools.register = (name, fn) => {
      tools.set(name, fn);
      return registerTool(name, fn);
    };
    const registerHandler = enso.renderer.handle.bind(enso.renderer);
    enso.renderer.handle = (name, fn) => {
      handlers.set(name, fn);
      return registerHandler(name, fn);
    };
    const registerSchedule = enso.schedules.register.bind(enso.schedules);
    enso.schedules.register = (id, fn) => {
      schedules.set(id, fn);
      return registerSchedule(id, fn);
    };
    return activate(enso);
  }, {
    dir: new URL('../packages/enso.scheduler/', import.meta.url),
    dataDir: dir,
    host: {
      'session.inject': overrides.inject ?? (async (input) => injected.push(input)),
      'ui.notify': async (title, body) => notified.push({ title, body }),
      ...(overrides.config ? { 'config.get': async () => ({ ...overrides.config }) } : {}),
    },
  });
  return { tools, handlers, schedules, injected, notified, dataDir: dir };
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
    // 宿主对工具描述的硬上限
    for (const t of manifest.contributes.agentTools) assert.ok(t.description.length <= 1024, t.name);
    // 脚本模式的总开关缺省关闭；手动运行脚本要比默认 2 秒长的方法超时
    const allow = manifest.contributes.configuration.find((c) => c.key === 'allowScripts');
    assert.equal(allow.type, 'boolean');
    assert.equal(allow.default, false);
    assert.ok(allow.description.length <= 500);
    const methods = Object.fromEntries(manifest.contributes.methods.map((m) => [m.name, m.timeoutMs]));
    assert.ok(methods.runNow >= 115_000 && methods.runNow <= 120_000);
    assert.ok(methods.save >= 115_000 && methods.save <= 120_000);
    // 一次唤醒：守候 55 秒 + 脚本最长 110 秒，得在宿主的单次超时之内
    assert.ok(manifest.contributes.schedules[0].timeoutMs >= 55_000 + 110_000 + 10_000);
    assert.deepEqual(manifest.contributes.agentTools.find((t) => t.name === 'cron_create').parameters.required, ['name', 'prompt']);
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

// ---- 一次性任务 ----

/** 本地时间 ISO（不带时区），minutes 分钟后，精确到分钟 */
function localIso(minutes) {
  const d = new Date(Date.now() + minutes * 60_000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

test('一次性任务：到点只跑一次，跑完自动停用', async () => {
  const { tools, schedules, injected, dataDir } = await setup();
  const ctx = { sessionId: 's1' };
  try {
    const runAt = localIso(90);
    const created = await tools.get('cron_create')({ name: '发版提醒', runAt, prompt: '检查发版' }, ctx);
    const expected = new Date(runAt).getTime();
    assert.equal(created.task.schedule, null);
    assert.equal(created.task.runAt, expected);
    assert.equal(created.task.nextRunAt, expected);
    assert.match(created.task.description, /一次/);
    // 一次性任务不套 7 天到期
    assert.equal(created.task.expiresAt, null);
    assert.equal(created.followingAt, null);

    // 模拟到点
    await tamper(dataDir, created.task.id, { runAt: Date.now() - 1000, nextRunAt: Date.now() - 1000 });
    await schedules.get('tick')();
    assert.equal(injected.length, 1);
    assert.equal(injected[0].text, '检查发版');
    let [after] = (await tools.get('cron_list')({}, ctx)).tasks;
    assert.equal(after.enabled, false);
    assert.equal(after.stopReason, 'done');
    assert.equal(after.nextRunAt, null);
    assert.equal(after.lastStatus, 'ok');

    // 再唤醒不会重跑
    await schedules.get('tick')();
    assert.equal(injected.length, 1);

    // 时间已过的一次性任务不能直接重新启用，改时间就能救回
    const { handlers } = await setup(dataDir);
    await assert.rejects(handlers.get('toggle')({ id: after.id }, ctx), /执行时间已过/);
    const renewed = await tools.get('cron_create')({ id: after.id, name: '发版提醒', runAt: localIso(30), prompt: '检查发版' }, ctx);
    assert.equal(renewed.task.enabled, true);
    assert.equal(renewed.task.stopReason, null);
    [after] = (await tools.get('cron_list')({}, ctx)).tasks;
    assert.ok(after.nextRunAt > Date.now());
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('一次性任务：参数校验与错过不补跑', async () => {
  const { tools, schedules, injected, dataDir } = await setup();
  const ctx = { sessionId: 's1' };
  try {
    const create = tools.get('cron_create');
    await assert.rejects(create({ name: 'n', runAt: localIso(-5), prompt: 'x' }, ctx), /未来/);
    await assert.rejects(create({ name: 'n', runAt: localIso(60).slice(0, 10), prompt: 'x' }, ctx), /具体时刻/);
    await assert.rejects(create({ name: 'n', runAt: 'later', prompt: 'x' }, ctx), /runAt/);
    await assert.rejects(create({ name: 'n', schedule: '0 9 * * *', runAt: localIso(60), prompt: 'x' }, ctx), /只能二选一/);
    await assert.rejects(create({ name: 'n', prompt: 'x' }, ctx), /执行时间/);
    await assert.rejects(create({ name: 'n', runAt: localIso(60), prompt: 'x', fireImmediately: true }, ctx), /fireImmediately/);

    const { task } = await create({ name: '错过', runAt: localIso(60), prompt: 'x' }, ctx);
    const late = Date.now() - 30 * 60_000;
    await tamper(dataDir, task.id, { runAt: late, nextRunAt: late });
    await schedules.get('tick')();
    assert.equal(injected.length, 0);
    const [after] = (await tools.get('cron_list')({}, ctx)).tasks;
    assert.equal(after.enabled, false);
    assert.equal(after.stopReason, 'missed');
    assert.equal(after.lastStatus, 'missed');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

// ---- 运行历史 ----

test('运行历史落盘：重启插件后还能看到时间、结果、耗时与错误', async () => {
  let fail = false;
  const inject = async () => {
    if (fail) throw Object.assign(new Error('会话已关闭'), { code: 'NO_SESSION' });
  };
  const first = await setup(undefined, { inject });
  const ctx = { sessionId: 's1' };
  const dataDir = first.dataDir;
  try {
    const { task } = await first.tools.get('cron_create')({ name: '巡检', schedule: '*/10 * * * *', prompt: 'x' }, ctx);
    await first.handlers.get('runNow')({ id: task.id }, ctx);
    fail = true;
    await first.handlers.get('runNow')({ id: task.id }, ctx);

    // 模拟重启：同一个数据目录重新激活
    const second = await setup(dataDir);
    const { entries } = await second.handlers.get('history')({ id: task.id }, ctx);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].status, 'error');
    assert.match(entries[0].error, /会话不可用/);
    assert.equal(entries[1].status, 'ok');
    for (const e of entries) {
      assert.ok(Number.isFinite(e.at));
      assert.ok(Number.isFinite(e.durationMs));
      assert.equal(e.trigger, 'manual');
    }
    // 只能看自己会话的任务
    await assert.rejects(second.handlers.get('history')({ id: task.id }, { sessionId: 's2' }), /任务不存在/);

    // 最多保留 20 条
    for (let i = 0; i < 25; i++) await second.handlers.get('runNow')({ id: task.id }, ctx);
    const { entries: capped } = await second.handlers.get('history')({ id: task.id }, ctx);
    assert.equal(capped.length, 20);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

// ---- 脚本模式 ----

const scriptTask = (dir, extra = {}) => ({
  name: '脚本',
  action: 'script',
  command: 'echo hello',
  cwd: dir,
  timeoutSec: 10,
  schedule: '*/10 * * * *',
  confirmScript: true,
  ...extra,
});

test('脚本模式默认关闭：设置里没开时不能建，也不能经 Agent 工具建或改', async () => {
  const config = { allowScripts: false };
  const { tools, handlers, dataDir } = await setup(undefined, { config });
  const ctx = { sessionId: 's1' };
  try {
    await assert.rejects(handlers.get('save')(scriptTask(dataDir), ctx), /允许脚本任务/);
    const listed = await handlers.get('list')({}, ctx);
    assert.equal(listed.allowScripts, false);

    config.allowScripts = true;
    // 每次建或改命令都要用户明确确认
    await assert.rejects(handlers.get('save')(scriptTask(dataDir, { confirmScript: false }), ctx), /确认/);
    await assert.rejects(handlers.get('save')(scriptTask(dataDir, { cwd: 'relative/dir' }), ctx), /绝对路径/);
    await assert.rejects(handlers.get('save')(scriptTask(dataDir, { timeoutSec: 0 }), ctx), /超时/);
    await assert.rejects(handlers.get('save')(scriptTask(dataDir, { command: '  ' }), ctx), /命令/);
    const view = await handlers.get('save')(scriptTask(dataDir), ctx);
    const task = view.tasks[0];
    assert.equal(task.action, 'script');
    assert.equal(task.command, 'echo hello');

    // Agent 工具不能建脚本任务，也不能改已有脚本任务
    await assert.rejects(
      tools.get('cron_create')({ name: 'x', schedule: '* * * * *', prompt: 'rm -rf ~', action: 'script' }, ctx),
      /侧栏/
    );
    await assert.rejects(
      tools.get('cron_create')({ id: task.id, name: 'x', schedule: '* * * * *', prompt: 'y' }, ctx),
      /侧栏/
    );
    // 只改名字和时间、不改命令时不用再确认
    const renamed = await handlers.get('save')({ ...scriptTask(dataDir), id: task.id, name: '改名', confirmScript: false }, ctx);
    assert.equal(renamed.tasks[0].name, '改名');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('脚本模式：运行结果、退出码与截断后的输出写进历史，重启后可读', async () => {
  const config = { allowScripts: true };
  const { handlers, dataDir } = await setup(undefined, { config });
  const ctx = { sessionId: 's1' };
  try {
    const ok = (await handlers.get('save')(scriptTask(dataDir, { command: 'echo hello; echo warn >&2' }), ctx)).tasks[0];
    const bad = (
      await handlers.get('save')(
        scriptTask(dataDir, { name: '失败', command: `node -e "process.stdout.write('x'.repeat(20000)); process.stderr.write('boom\\n'); process.exit(3)"` }),
        ctx
      )
    ).tasks[0];
    await handlers.get('runNow')({ id: ok.id }, ctx);
    const res = await handlers.get('runNow')({ id: bad.id }, ctx);
    // 列表里不带大段输出，避免超过界面调用的体积上限
    assert.ok(res.tasks.every((t) => (t.history ?? []).every((h) => h.output === undefined)));

    const again = await setup(dataDir, { config });
    const okRuns = (await again.handlers.get('history')({ id: ok.id }, ctx)).entries;
    assert.equal(okRuns[0].status, 'ok');
    assert.equal(okRuns[0].exitCode, 0);
    assert.match(okRuns[0].output, /hello/);
    assert.match(okRuns[0].output, /warn/);

    const badRuns = (await again.handlers.get('history')({ id: bad.id }, ctx)).entries;
    assert.equal(badRuns[0].status, 'error');
    assert.equal(badRuns[0].exitCode, 3);
    assert.match(badRuns[0].error, /退出码 3/);
    assert.match(badRuns[0].error, /boom/);
    assert.equal(badRuns[0].truncated, true);
    assert.ok(badRuns[0].output.length <= 4000);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('脚本模式：超时会结束整个进程组并记为失败', async () => {
  const config = { allowScripts: true };
  const { handlers, dataDir } = await setup(undefined, { config });
  const ctx = { sessionId: 's1' };
  const marker = join(dataDir, 'child-survived');
  try {
    // 子进程（后台 sleep）也要被一起结束，否则超时后还会写出 marker
    const command = `(sleep 3; touch "${marker}") & echo started; sleep 30`;
    const task = (await handlers.get('save')(scriptTask(dataDir, { command, timeoutSec: 1 }), ctx)).tasks[0];
    const started = Date.now();
    await handlers.get('runNow')({ id: task.id }, ctx);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5000, `超时后应及时返回，实际 ${elapsed}ms`);
    const [run] = (await handlers.get('history')({ id: task.id }, ctx)).entries;
    assert.equal(run.status, 'error');
    assert.match(run.error, /超时/);
    assert.equal(run.exitCode, null);
    assert.match(run.output, /started/);
    await new Promise((r) => setTimeout(r, 3500));
    await assert.rejects(access(marker), 'sleep 的子进程应随超时一起结束');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('脚本模式：之后在设置里关掉开关，到点也不再执行', async () => {
  const config = { allowScripts: true };
  const { handlers, schedules, dataDir } = await setup(undefined, { config });
  const ctx = { sessionId: 's1' };
  const marker = join(dataDir, 'ran');
  try {
    const task = (await handlers.get('save')(scriptTask(dataDir, { command: `touch "${marker}"` }), ctx)).tasks[0];
    config.allowScripts = false;
    await tamper(dataDir, task.id, { nextRunAt: Date.now() - 1000 });
    await schedules.get('tick')();
    await assert.rejects(access(marker));
    const [run] = (await handlers.get('history')({ id: task.id }, ctx)).entries;
    assert.equal(run.status, 'error');
    assert.match(run.error, /允许脚本任务/);
    assert.equal(run.trigger, 'schedule');
    // 关着开关也不能重新启用或手动运行
    await handlers.get('toggle')({ id: task.id }, ctx);
    await assert.rejects(handlers.get('toggle')({ id: task.id }, ctx), /允许脚本任务/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('侧栏：一次性任务提交 runAt，脚本任务提交命令与确认', async () => {
  const { ctx, calls } = await bootView();
  const saved = () => calls.filter((c) => c.method === 'save').at(-1).args;
  const runAt = Date.now() + 3 * 3_600_000;
  ctx.openEditor({ id: 'o1', name: 'once', prompt: 'p', action: 'prompt', schedule: null, runAt, expiresAt: null });
  await ctx.submit();
  assert.equal(saved().runAt, Math.floor(runAt / 60_000) * 60_000);
  assert.equal(saved().schedule, undefined);

  ctx.openEditor({ id: 's1', name: 'sh', prompt: '', action: 'script', command: 'echo hi', cwd: '/tmp', timeoutSec: 20, schedule: '0 9 * * *', expiresAt: null });
  await ctx.submit();
  assert.equal(saved().action, 'script');
  assert.equal(saved().command, 'echo hi');
  assert.equal(saved().cwd, '/tmp');
  assert.equal(saved().timeoutSec, 20);
  assert.equal(saved().schedule, '0 9 * * *');
});

test('同一个任务不会同时跑两份：上一次没跑完时手动运行被拒绝', async () => {
  const config = { allowScripts: true };
  const { handlers, dataDir } = await setup(undefined, { config });
  const ctx = { sessionId: 's1' };
  try {
    const task = (await handlers.get('save')(scriptTask(dataDir, { command: 'sleep 1' }), ctx)).tasks[0];
    const first = handlers.get('runNow')({ id: task.id }, ctx);
    await new Promise((r) => setTimeout(r, 100));
    await assert.rejects(handlers.get('runNow')({ id: task.id }, ctx), /正在运行/);
    await first;
    const { entries } = await handlers.get('history')({ id: task.id }, ctx);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].status, 'ok');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('脚本自己退出后，留在后台占着输出的子进程不会让这次运行变成超时', async () => {
  const config = { allowScripts: true };
  const { handlers, dataDir } = await setup(undefined, { config });
  const ctx = { sessionId: 's1' };
  try {
    const task = (await handlers.get('save')(scriptTask(dataDir, { command: 'sleep 30 & echo done', timeoutSec: 5 }), ctx)).tasks[0];
    const started = Date.now();
    await handlers.get('runNow')({ id: task.id }, ctx);
    assert.ok(Date.now() - started < 3000);
    const [run] = (await handlers.get('history')({ id: task.id }, ctx)).entries;
    assert.equal(run.status, 'ok');
    assert.equal(run.exitCode, 0);
    assert.match(run.output, /done/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('跑到一半插件进程没了：下次唤醒在历史里记一条中断，一次性任务不会悄悄显示成功', async () => {
  const { tools, schedules, injected, dataDir } = await setup();
  const ctx = { sessionId: 's1' };
  try {
    const { task } = await tools.get('cron_create')({ name: '一次', runAt: localIso(60), prompt: 'x' }, ctx);
    const at = Date.now() - 5000;
    // 模拟：上一个进程认领了这次运行（已停用、记了开始时间），还没写回结果就退出了
    await tamper(dataDir, task.id, { enabled: false, nextRunAt: null, stopReason: 'done', runningSince: at });
    const fresh = await setup(dataDir);
    await fresh.schedules.get('tick')();
    assert.equal(injected.length, 0);
    const [after] = (await fresh.tools.get('cron_list')({}, ctx)).tasks;
    assert.equal(after.lastStatus, 'error');
    assert.match(after.lastError, /中断/);
    const { entries } = await fresh.handlers.get('history')({ id: task.id }, ctx);
    assert.equal(entries[0].at, at);
    // 只记一次
    await schedules.get('tick')();
    assert.equal((await fresh.handlers.get('history')({ id: task.id }, ctx)).entries.length, 1);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('一次性任务改成周期任务时，和新建一样默认 7 天到期', async () => {
  const { tools, dataDir } = await setup();
  const ctx = { sessionId: 's1' };
  try {
    const { task } = await tools.get('cron_create')({ name: '一次', runAt: localIso(60), prompt: 'x' }, ctx);
    const changed = await tools.get('cron_create')({ id: task.id, name: '一次', schedule: '0 9 * * *', prompt: 'x' }, ctx);
    assert.equal(changed.task.runAt, null);
    assert.ok(changed.task.expiresAt > Date.now() + 6 * DAY);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
