import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { activate } from '../packages/enso.promptlibrary/main.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const EVENT_NAME = /^[a-z][a-z0-9._-]{0,63}$/;

function createHost(dir, options = {}) {
  const handlers = {};
  const events = {};
  const emits = [];
  const inserts = [];
  activate({
    dataDir: dir,
    events: {
      on(name, fn) {
        events[name] = fn;
      },
    },
    renderer: {
      handle(name, fn) {
        handlers[name] = fn;
      },
    },
    config: {
      async get() {
        if (options.configGate) await options.configGate;
        if (options.configError) throw options.configError;
        return options.config ?? {};
      },
    },
    ui: {
      view: {
        emit(name, payload) {
          emits.push({ name, payload });
        },
      },
    },
    composer: {
      async insertText(args) {
        if (options.insertGate) await options.insertGate;
        if (options.insertError) throw options.insertError;
        inserts.push(args);
      },
    },
  });
  return {
    emits,
    inserts,
    input: (data, ctx) => events.input(data, ctx),
    call: (name, args, ctx) => handlers[name](args, ctx),
  };
}

async function withHost(options, fn) {
  if (typeof options === 'function') {
    fn = options;
    options = {};
  }
  const dir = await mkdtemp(join(tmpdir(), 'promptlib-'));
  try {
    await fn(createHost(dir, options), dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function settlesWithin(promise, ms) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve('late'), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

test('input 记下提示词并原样放行，list 能读回', async () => {
  await withHost(async (api) => {
    const data = { text: '你好世界', source: 'interactive' };
    const ctx = { projectRoot: '/work/demo' };
    const result = await api.input(data, ctx);
    assert.deepEqual(result, { action: 'continue' });
    assert.deepEqual(data, { text: '你好世界', source: 'interactive' });
    const listed = await api.call('list', { query: '', scope: 'all' }, ctx);
    assert.equal(listed.total, 1);
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0].text, '你好世界');
    assert.equal(listed.items[0].project, 'demo');
    assert.equal(listed.items[0].count, 1);
    assert.equal(listed.items[0].starred, false);
    assert.equal(listed.recording, true);
    assert.equal(listed.hasProject, true);
    assert.equal(api.emits.at(-1).name, 'prompts.changed');
  });
});

test('相同正文只留一条，次数加一并排到最前', async () => {
  await withHost(async (api) => {
    await api.input({ text: 'same' }, { projectRoot: '/work/a' });
    await api.input({ text: 'other' }, { projectRoot: '/work/b' });
    const again = await api.input({ text: 'same' }, { projectRoot: '/work/c' });
    assert.deepEqual(again, { action: 'continue' });
    const listed = await api.call('list', { query: '', scope: 'all' }, {});
    assert.equal(listed.total, 2);
    assert.equal(listed.items[0].text, 'same');
    assert.equal(listed.items[0].count, 2);
    assert.equal(listed.items[0].project, 'c');
    assert.equal(listed.items[1].text, 'other');
    assert.equal(listed.items[1].count, 1);
  });
});

test('空白和超过 32KB 的提示词不记录，仍然放行', async () => {
  await withHost(async (api) => {
    const fit = `${'x'.repeat(32 * 1024 - 3)}测`;
    const over = `${'y'.repeat(32 * 1024 - 2)}测`;
    assert.equal(Buffer.byteLength(fit), 32 * 1024);
    assert.equal(Buffer.byteLength(over), 32 * 1024 + 1);
    for (const text of ['', '   ', '\n\t', over]) {
      const result = await api.input({ text }, { projectRoot: '/work/demo' });
      assert.deepEqual(result, { action: 'continue' });
    }
    assert.equal(api.emits.length, 0);
    const skipped = await api.call('list', {}, {});
    assert.equal(skipped.total, 0);
    await api.input({ text: fit }, {});
    const listed = await api.call('list', {}, {});
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0].text, fit);
  });
});

test('关闭记录、子代理和插件注入都不记', async () => {
  await withHost({ config: { record: false } }, async (api) => {
    const result = await api.input({ text: '不要记' }, { projectRoot: '/work/demo' });
    assert.deepEqual(result, { action: 'continue' });
    assert.equal(api.emits.length, 0);
    const listed = await api.call('list', {}, { projectRoot: '/work/demo' });
    assert.equal(listed.total, 0);
    assert.equal(listed.recording, false);
  });
  await withHost(async (api) => {
    await api.input({ text: 'from-agent' }, { agent: { kind: 'subagent', name: 'worker' } });
    await api.input({ text: 'from-plugin', source: 'extension' }, {});
    const listed = await api.call('list', {}, {});
    assert.equal(listed.total, 0);
    assert.equal(api.emits.length, 0);
  });
});

test('搜索是多词且、不区分大小写的子串，本项目按项目根过滤', async () => {
  await withHost(async (api) => {
    await api.input({ text: 'Hello 世界 Foo' }, { projectRoot: '/work/a' });
    await api.input({ text: 'hello bar' }, { projectRoot: '/work/b' });
    await api.input({ text: '其他内容' }, { projectRoot: '/work/a' });
    const and = await api.call('list', { query: 'hello foo', scope: 'all' }, { projectRoot: '/work/a' });
    assert.equal(and.total, 1);
    assert.equal(and.items[0].text, 'Hello 世界 Foo');
    const chinese = await api.call('list', { query: '世界', scope: 'all' }, {});
    assert.equal(chinese.total, 1);
    assert.equal(chinese.items[0].text, 'Hello 世界 Foo');
    const miss = await api.call('list', { query: 'hello world', scope: 'all' }, {});
    assert.equal(miss.total, 0);
    const scoped = await api.call('list', { query: '', scope: 'project' }, { projectRoot: '/work/a' });
    assert.equal(scoped.hasProject, true);
    assert.equal(scoped.total, 2);
    assert.deepEqual(
      scoped.items.map((item) => item.text).sort(),
      ['Hello 世界 Foo', '其他内容'],
    );
    const noProject = await api.call('list', { scope: 'project' }, {});
    assert.equal(noProject.hasProject, false);
    assert.equal(noProject.total, 3);
  });
});

test('收藏排在更新的未收藏前面，取消、删除和清空只动未收藏', async () => {
  await withHost(async (api) => {
    await api.input({ text: 'starred-old' }, {});
    await api.input({ text: 'fresh' }, {});
    const oldId = (await api.call('list', { query: 'starred-old' }, {})).items[0].id;
    await api.call('star', { id: oldId, starred: true });
    const starred = await api.call('list', {}, {});
    assert.equal(starred.items[0].text, 'starred-old');
    assert.equal(starred.items[0].starred, true);
    assert.equal(starred.items[1].text, 'fresh');
    await api.call('star', { id: oldId, starred: false });
    const unstarred = await api.call('list', {}, {});
    assert.equal(unstarred.items[0].text, 'fresh');
    assert.equal(unstarred.items[1].text, 'starred-old');
    assert.equal(unstarred.items[1].starred, false);
    const freshId = unstarred.items[0].id;
    await api.call('remove', { id: freshId });
    await api.input({ text: 'gone' }, {});
    await api.call('star', { id: oldId, starred: true });
    await api.call('clear', {});
    const left = await api.call('list', {}, {});
    assert.equal(left.total, 1);
    assert.equal(left.items[0].text, 'starred-old');
    assert.equal(left.items[0].starred, true);
  });
});

test('未收藏超过 500 条时保留最新的 500 条和旧收藏', async () => {
  await withHost(async (api) => {
    await api.input({ text: 'starred-old' }, {});
    const starId = (await api.call('list', { query: 'starred-old' }, {})).items[0].id;
    await api.call('star', { id: starId, starred: true });
    for (let i = 0; i <= 500; i++) {
      await api.input({ text: `u-${String(i).padStart(4, '0')}` }, {});
    }
    const listed = await api.call('list', { query: '', scope: 'all' }, {});
    assert.equal(listed.total, 501);
    assert.equal(listed.items.length, 200);
    assert.equal(listed.items[0].text, 'starred-old');
    assert.equal(listed.items[0].starred, true);
    assert.equal((await api.call('list', { query: 'u-0000' }, {})).total, 0);
    assert.equal((await api.call('list', { query: 'u-0500' }, {})).total, 1);
  });
});

test('正文合计超过 4MB 时丢掉最久的未收藏，收藏留着', async () => {
  await withHost(async (api) => {
    await api.input({ text: 'keep-star' }, {});
    const starId = (await api.call('list', { query: 'keep-star' }, {})).items[0].id;
    await api.call('star', { id: starId, starred: true });
    const block = (i) => {
      const head = `ID${String(i).padStart(4, '0')}:`;
      return head + 'z'.repeat(32 * 1024 - head.length);
    };
    for (let i = 0; i <= 128; i++) await api.input({ text: block(i) }, {});
    assert.equal((await api.call('list', { query: 'ID0000:' }, {})).total, 0);
    assert.equal((await api.call('list', { query: 'ID0128:' }, {})).total, 1);
    const starred = await api.call('list', { query: 'keep-star' }, {});
    assert.equal(starred.total, 1);
    assert.equal(starred.items[0].starred, true);
  });
});

test('收藏超过 200 条时拒绝并说明已满', async () => {
  await withHost(async (api) => {
    const ids = [];
    for (let i = 0; i < 201; i++) {
      const text = `n${String(i).padStart(4, '0')}`;
      await api.input({ text }, {});
      const found = await api.call('list', { query: text }, {});
      assert.equal(found.total, 1);
      ids.push(found.items[0].id);
    }
    for (let i = 0; i < 200; i++) await api.call('star', { id: ids[i], starred: true });
    await assert.rejects(
      () => api.call('star', { id: ids[200], starred: true }),
      (error) => {
        assert.equal(error.code, 'QUOTA');
        assert.equal(error.expected, true);
        assert.match(error.message, /200/);
        return true;
      },
    );
    const listed = await api.call('list', {}, {});
    assert.equal(listed.total, 201);
    assert.equal(listed.items.length, 200);
    assert.equal(listed.items.every((item) => item.starred), true);
  });
});

test('重启进程后仍能读到记录，损坏的文件当成空库且不删文件', async () => {
  await withHost(async (api, dir) => {
    await api.input({ text: 'persist me' }, { projectRoot: '/p/alpha' });
    await api.call('list', {}, {});
    const again = createHost(dir);
    const listed = await again.call('list', {}, {});
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0].text, 'persist me');
    assert.equal(listed.items[0].project, 'alpha');
    const file = join(dir, 'prompts.json');
    await writeFile(file, '{not json', 'utf8');
    const broken = createHost(dir);
    const empty = await broken.call('list', {}, {});
    assert.equal(empty.total, 0);
    assert.equal(await readFile(file, 'utf8'), '{not json');
  });
});

test('插入把存下的原文交给输入框，DRAFT_BUSY 变成中文预期错误', async () => {
  await withHost(async (api, dir) => {
    const text = '  exact text  ';
    await api.input({ text }, {});
    const listed = await api.call('list', {}, {});
    const id = listed.items[0].id;
    assert.equal(listed.items[0].count, 1);
    await api.call('insert', { id });
    assert.deepEqual(api.inserts, [{ text }]);
    const after = await api.call('list', {}, {});
    assert.equal(after.items[0].count, 1);
    const busy = new Error('busy');
    busy.code = 'DRAFT_BUSY';
    const blocked = createHost(dir, { insertError: busy });
    await assert.rejects(
      () => blocked.call('insert', { id }),
      (error) => {
        assert.equal(error.expected, true);
        assert.equal(error.code, 'DRAFT_BUSY');
        assert.equal(error.message, '输入框正在输入或被锁定，稍后再试');
        return true;
      },
    );
  });
});

test('读取配置失败时 input 仍然放行且不记', async () => {
  await withHost({ configError: new Error('config down') }, async (api, dir) => {
    const result = await api.input({ text: 'nope' }, { projectRoot: '/work/demo' });
    assert.deepEqual(result, { action: 'continue' });
    await api.call('remove', { id: 'missing' });
    const again = createHost(dir);
    const listed = await again.call('list', {}, {});
    assert.equal(listed.total, 0);
  });
});

test('读配置卡住时 input 先放行，记录在配置返回后补上', async () => {
  const gate = deferred();
  await withHost({ configGate: gate.promise }, async (api) => {
    const result = await settlesWithin(api.input({ text: '慢配置' }, {}), 1000);
    gate.resolve();
    assert.deepEqual(result, { action: 'continue' });
    const listed = await api.call('list', {}, {});
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0].text, '慢配置');
  });
});

test('侧栏插入还没返回时发消息，input 不排在它后面', async () => {
  const gate = deferred();
  await withHost({ insertGate: gate.promise }, async (api) => {
    await api.input({ text: 'seed' }, {});
    const id = (await api.call('list', {}, {})).items[0].id;
    const inserting = api.call('insert', { id });
    const result = await settlesWithin(api.input({ text: '插入期间发出' }, {}), 1000);
    gate.resolve();
    await inserting;
    assert.deepEqual(result, { action: 'continue' });
    const listed = await api.call('list', { query: '插入期间发出' }, {});
    assert.equal(listed.total, 1);
  });
});

test('发给视图的事件名符合宿主限制', async () => {
  await withHost(async (api) => {
    await api.input({ text: 'event' }, {});
    const id = (await api.call('list', {}, {})).items[0].id;
    await api.call('star', { id, starred: true });
    await api.call('star', { id, starred: false });
    await api.call('remove', { id });
    await api.input({ text: 'event' }, {});
    await api.call('clear', {});
    assert.ok(api.emits.length >= 1);
    for (const event of api.emits) {
      assert.match(event.name, EVENT_NAME);
      assert.equal(event.name, 'prompts.changed');
    }
  });
});

test('清单里每个方法都有超时，版本和目录行一致', async () => {
  const manifest = JSON.parse(await readFile(join(root, 'packages/enso.promptlibrary/enso-plugin.json'), 'utf8'));
  assert.ok(Array.isArray(manifest.contributes.methods));
  assert.ok(manifest.contributes.methods.length >= 1);
  for (const method of manifest.contributes.methods) {
    assert.equal(Number.isInteger(method.timeoutMs), true);
    assert.ok(method.timeoutMs >= 1000 && method.timeoutMs <= 120000);
  }
  const readme = await readFile(join(root, 'README.md'), 'utf8');
  const row = readme.split('\n').find((line) => line.includes('`enso.promptlibrary`'));
  assert.ok(row, 'README 缺少 enso.promptlibrary 目录行');
  assert.ok(row.includes(`| ${manifest.version} |`));
});
