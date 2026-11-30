import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { activate } from '../packages/enso.scheduler/main.mjs';

async function setup(dataDir) {
  const tools = new Map();
  const handlers = new Map();
  const schedules = new Map();
  const injected = [];
  const enso = {
    dataDir: dataDir ?? (await mkdtemp(join(tmpdir(), 'scheduler-'))),
    tools: { register: (name, fn) => tools.set(name, fn) },
    renderer: { handle: (name, fn) => handlers.set(name, fn) },
    schedules: { register: (id, fn) => schedules.set(id, fn) },
    session: { inject: async (input) => injected.push(input) },
    ui: { notify: async () => {} },
  };
  await activate(enso);
  return { tools, handlers, schedules, injected, dataDir: enso.dataDir };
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
