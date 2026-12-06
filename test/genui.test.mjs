import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { activate } from '../packages/enso.genui/main.mjs';
import { mountMain } from './enso-testing.mjs';

const CATALOG_ID = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json';
const PERMISSIONS = ['ui.view', 'agent.tool', 'agent.inject', 'ui.notify'];

function surface(components, { surfaceId = 'main', catalogId = CATALOG_ID, version = '1.0' } = {}) {
  const createSurface = { surfaceId, components };
  if (catalogId != null) createSurface.catalogId = catalogId;
  const message = { createSurface };
  if (version != null) message.version = version;
  return [message];
}

function columnForm(extra = []) {
  return surface([
    { id: 'root', component: 'Column', children: ['q', 'ok'] },
    { id: 'q', component: 'Text', text: '继续？' },
    {
      id: 'ok',
      component: 'Button',
      child: 'q',
      action: { event: { name: 'submit', context: { ticket: 't1' } } },
    },
    ...extra,
  ]);
}

async function setup(hooks = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'genui-'));
  const tools = new Map();
  const handlers = new Map();
  const injected = [];
  const opened = [];
  const emitted = [];
  const notified = [];
  await mountMain((enso) => {
    const register = enso.tools.register.bind(enso.tools);
    const handle = enso.renderer.handle.bind(enso.renderer);
    enso.tools.register = (name, fn, meta) => {
      tools.set(name, fn);
      return register(name, fn, meta);
    };
    enso.renderer.handle = (name, fn) => {
      handlers.set(name, fn);
      return handle(name, fn);
    };
    return activate(enso);
  }, {
    dir: new URL('../packages/enso.genui/', import.meta.url),
    dataDir,
    host: {
      'session.inject': async (input) => {
        if (hooks.inject) return hooks.inject(input, injected);
        injected.push(input);
      },
      'ui.view.open': async (input) => {
        opened.push(input);
        if (hooks.open) return hooks.open(input);
      },
      'ui.view.emitToSession': async (sessionId, name, data) => {
        // 与宿主 gate.ts 的 VIEW_EVENT_NAME 一致：不合法的事件名被宿主拒绝，侧栏收不到
        if (!/^[a-z][a-z0-9._-]{0,63}$/.test(name)) throw Object.assign(new Error('name 不合法'), { code: 'INVALID_ARGS' });
        emitted.push({ sessionId, name, data });
        if (hooks.emit) return hooks.emit(sessionId, name, data);
      },
      'ui.notify': async (title, body, opts) => {
        notified.push({ title, body, opts });
      },
    },
  });
  return { tools, handlers, injected, opened, emitted, notified, dataDir };
}

async function cleanup(dataDir) {
  await rm(dataDir, { recursive: true, force: true });
}

async function storedForms(dataDir) {
  const names = await readdir(join(dataDir, 'forms'));
  const forms = [];
  for (const name of names) {
    forms.push(...JSON.parse(await readFile(join(dataDir, 'forms', name), 'utf8')).forms);
  }
  return forms;
}

function textButtonForm(label, action = 'submit') {
  return surface([
    { id: 'root', component: 'Column', children: ['go'] },
    { id: 'label', component: 'Text', text: label },
    { id: 'go', component: 'Button', child: 'label', action: { event: { name: action } } },
  ]);
}

function show(tools, args, sessionId) {
  return tools.get('ui_show')(args, { sessionId });
}

function exampleFromDescription(description) {
  const marker = 'Example: ';
  const at = description.indexOf(marker);
  assert.notEqual(at, -1, 'ui_show description has no Example');
  const start = description.indexOf('{', at);
  assert.notEqual(start, -1, 'Example is not JSON');
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < description.length; i += 1) {
    const ch = description[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return JSON.parse(description.slice(start, i + 1));
    }
  }
  throw new Error('Example JSON did not close');
}

test('清单里的工具、权限、视图和方法与注册一致', async () => {
  const { tools, handlers, dataDir } = await setup();
  try {
    const manifest = JSON.parse(
      await readFile(new URL('../packages/enso.genui/enso-plugin.json', import.meta.url), 'utf8'),
    );
    assert.equal(manifest.id, 'enso.genui');
    assert.equal(manifest.name, 'GenUI 表单');
    assert.equal(manifest.version, '0.1.0');
    assert.equal(manifest.engines.enso, '>=0.3.14');
    assert.equal(manifest.main, 'main.mjs');
    assert.deepEqual(manifest.permissions, PERMISSIONS);
    assert.equal(manifest.permissions.includes('process.background'), false);
    assert.deepEqual(manifest.contributes.views, [{ id: 'form', title: '表单', entry: 'view.html' }]);
    assert.deepEqual(manifest.contributes.methods, [
      { name: 'prepare', timeoutMs: 30000 },
      { name: 'submit', timeoutMs: 30000 },
      { name: 'markSubmitted', timeoutMs: 30000 },
      { name: 'dismiss', timeoutMs: 30000 },
    ]);
    assert.deepEqual(
      manifest.contributes.agentTools.map((tool) => tool.name),
      [...tools.keys()],
    );
    const tool = manifest.contributes.agentTools[0];
    assert.equal(tool.name, 'ui_show');
    assert.equal(tool.readOnly, true);
    // 宿主清单校验要求工具 description 不超过 1024 字符（enso-code manifest.ts 的 isNonEmptyString(t.description, 1024)）
    assert.ok(tool.description.length <= 1024, `ui_show description 有 ${tool.description.length} 字符，超过 1024`);
    assert.equal(tool.parameters.required.includes('title'), true);
    assert.equal(tool.parameters.required.includes('messages'), true);
    assert.match(tool.description, /\[GenUI\]/);
    assert.match(tool.description, /naming the formId/);
    assert.match(tool.description, /host confirmation message in secretary sessions/);
    assert.match(tool.description, /catalogId/);
    assert.match(tool.description, /root/);
    assert.match(tool.description, /Card/);
    assert.match(tool.description, /Button/);
    assert.match(tool.description, /"event"/);
    assert.deepEqual([...handlers.keys()].sort(), ['dismiss', 'forms', 'markSubmitted', 'prepare', 'submit']);
    for (const method of manifest.contributes.methods) assert.equal(handlers.has(method.name), true);
  } finally {
    await cleanup(dataDir);
  }
});

test('清单里的 ui_show 示例能通过校验并显示', async () => {
  const { tools, dataDir } = await setup();
  try {
    const manifest = JSON.parse(
      await readFile(new URL('../packages/enso.genui/enso-plugin.json', import.meta.url), 'utf8'),
    );
    const tool = manifest.contributes.agentTools.find((item) => item.name === 'ui_show');
    const example = exampleFromDescription(tool.description);
    const shown = await show(tools, example, 's-example');
    assert.equal(shown.status, 'shown');
    assert.match(shown.formId, /^f_[0-9a-f]{12}$/);

    const create = example.messages[0].createSurface;
    const byId = new Map(create.components.map((item) => [item.id, item]));
    const root = byId.get('root');
    assert.equal(root.component, 'Column');
    const kids = root.children.map((id) => byId.get(id));
    const prompt = kids.find((item) => item?.component === 'Text');
    const field = kids.find((item) => item?.component === 'TextField');
    const button = kids.find((item) => item?.component === 'Button');
    assert.ok(prompt, 'Column is missing a Text prompt');
    assert.ok(field, 'Column is missing a TextField');
    assert.deepEqual(field.value, { '@path': '/name' });
    assert.ok(button, 'Column is missing a Button');
    assert.deepEqual(button.action, { event: { name: 'submit' } });
    const label = byId.get(button.child);
    assert.equal(label?.component, 'Text');
    assert.notEqual(button.child, prompt.id);
    assert.notEqual(label.text, prompt.text);
    assert.equal(Object.prototype.hasOwnProperty.call(create.dataModel, 'name'), true);
  } finally {
    await cleanup(dataDir);
  }
});

test('空 messages、非数组和第二次 createSurface 被拒绝', async () => {
  const { tools, dataDir } = await setup();
  try {
    const ctx = 's1';
    await assert.rejects(() => show(tools, { title: '确认', messages: [] }, ctx), /messages/);
    await assert.rejects(() => show(tools, { title: '确认', messages: 'nope' }, ctx), /messages/);
    await assert.rejects(
      () => show(tools, { title: '确认', messages: [columnForm()[0], columnForm()[0]] }, ctx),
      /createSurface/,
    );
  } finally {
    await cleanup(dataDir);
  }
});

test('未知组件、缺 root、openUrl 和客户端函数按钮被拒绝', async () => {
  const { tools, dataDir } = await setup();
  try {
    const ctx = 's1';
    await assert.rejects(
      () =>
        show(
          tools,
          {
            title: '确认',
            messages: surface([
              { id: 'root', component: 'Column', children: ['bad'] },
              { id: 'bad', component: 'Slider', max: 10, value: 1 },
            ]),
          },
          ctx,
        ),
      /messages\[0\]\.createSurface\.components\[1\]\.component "Slider" is not allowed/,
    );
    await assert.rejects(
      () => show(tools, { title: '确认', messages: surface([{ id: 'label', component: 'Text', text: 'hi' }]) }, ctx),
      /root/,
    );
    await assert.rejects(
      () =>
        show(
          tools,
          {
            title: '确认',
            messages: surface([
              { id: 'root', component: 'Text', text: { '@call': 'openUrl', args: { url: 'https://example.com' } } },
            ]),
          },
          ctx,
        ),
      /openUrl/,
    );
    await assert.rejects(
      () =>
        show(
          tools,
          {
            title: '确认',
            messages: surface([
              { id: 'root', component: 'Column', children: ['ok'] },
              {
                id: 'ok',
                component: 'Button',
                child: 'root',
                action: { functionCall: { '@call': 'formatString', args: { value: 'go' } } },
              },
            ]),
          },
          ctx,
        ),
      /functionCall/,
    );
  } finally {
    await cleanup(dataDir);
  }
});

test('超大 messages 和过长标题被拒绝', async () => {
  const { tools, dataDir } = await setup();
  try {
    await assert.rejects(
      () => show(tools, { title: '确认', messages: surface([{ id: 'root', component: 'Text', text: '测'.repeat(12000) }]) }, 's1'),
      /32/,
    );
    await assert.rejects(() => show(tools, { title: '题'.repeat(121), messages: columnForm() }, 's1'), /title/);
  } finally {
    await cleanup(dataDir);
  }
});

test('ui_show 立刻返回，侧栏打不开时仍返回并通知', async () => {
  const { tools, handlers, opened, emitted, notified, dataDir } = await setup({
    open: async () => {
      throw new Error('sidebar down');
    },
  });
  try {
    const pendingUser = new Promise(() => {});
    const result = await Promise.race([
      show(tools, { title: '确认', messages: columnForm() }, 'root::child'),
      pendingUser.then(() => {
        throw new Error('ui_show waited for the user');
      }),
    ]);
    assert.equal(result.status, 'shown');
    assert.match(result.formId, /^f_[0-9a-f]{12}$/);
    assert.deepEqual(Object.keys(result).sort(), ['formId', 'status']);
    assert.equal(notified.length, 1);
    assert.match(`${notified[0].title}\n${notified[0].body}`, /确认/);
    assert.deepEqual(opened[0], { viewId: 'form', sessionId: 'root' });
    assert.equal(emitted[0].name, 'form.shown');
    assert.equal(emitted[0].sessionId, 'root');
    assert.equal(emitted[0].data.form.id, result.formId);
    assert.equal(emitted[0].data.form.title, '确认');
    assert.equal('replaces' in emitted[0].data, false);
    const listed = await handlers.get('forms')({}, { sessionId: 'root' });
    assert.equal(listed.forms.length, 1);
    assert.equal(listed.forms[0].status, undefined);
    assert.deepEqual(Object.keys(listed.forms[0]).sort(), ['createdAt', 'id', 'messages', 'title']);
  } finally {
    await cleanup(dataDir);
  }
});

test('省略 catalogId 和 version 时按基础目录补齐，且只列出本会话未完成表单', async () => {
  const { tools, handlers, dataDir } = await setup();
  try {
    const bare = surface([{ id: 'root', component: 'Text', text: '甲' }], { catalogId: null, version: null });
    const first = await show(tools, { title: '甲', messages: bare }, 'alpha');
    await show(tools, { title: '乙', messages: columnForm() }, 'beta');
    const second = await show(tools, { title: '甲二', messages: columnForm() }, 'alpha::child');
    const own = await handlers.get('forms')({}, { sessionId: 'alpha::child' });
    const other = await handlers.get('forms')({}, { sessionId: 'beta' });
    assert.deepEqual(
      own.forms.map((form) => form.title),
      ['甲', '甲二'],
    );
    assert.deepEqual(
      own.forms.map((form) => form.id),
      [first.formId, second.formId],
    );
    assert.deepEqual(
      other.forms.map((form) => form.title),
      ['乙'],
    );
    assert.equal(own.forms[0].messages[0].version, '1.0');
    assert.equal(own.forms[0].messages[0].createSurface.catalogId, CATALOG_ID);
  } finally {
    await cleanup(dataDir);
  }
});

test('replaceFormId 替换本会话未完成表单，拒绝别的会话和已关闭表单', async () => {
  const { tools, handlers, emitted, dataDir } = await setup();
  try {
    const kept = await show(tools, { title: '留着', messages: columnForm() }, 'alpha');
    const foreign = await show(tools, { title: '别人的', messages: columnForm() }, 'beta');
    await assert.rejects(
      () => show(tools, { title: '越权', messages: columnForm(), replaceFormId: foreign.formId }, 'alpha'),
      /replaceFormId/,
    );
    const closed = await show(tools, { title: '已关闭', messages: columnForm() }, 'alpha');
    await handlers.get('dismiss')({ formId: closed.formId }, { sessionId: 'alpha' });
    await assert.rejects(
      () => show(tools, { title: '再换', messages: columnForm(), replaceFormId: closed.formId }, 'alpha'),
      /replaceFormId|pending|已忽略/,
    );
    const replaced = await show(
      tools,
      { title: '新的', messages: columnForm(), replaceFormId: kept.formId },
      'alpha::child',
    );
    const listed = await handlers.get('forms')({}, { sessionId: 'alpha' });
    assert.deepEqual(
      listed.forms.map((form) => form.id),
      [replaced.formId],
    );
    const shown = emitted.filter((event) => event.name === 'form.shown');
    assert.equal(shown.at(-1).data.replaces, kept.formId);
    assert.equal(shown.at(-1).sessionId, 'alpha');
    await assert.rejects(
      () => handlers.get('submit')({ formId: kept.formId, action: 'submit', dataModel: {} }, { sessionId: 'alpha' }),
      /表单已被替换/,
    );
  } finally {
    await cleanup(dataDir);
  }
});

test('同一会话第 21 个未完成表单被拒绝，替换不占新名额', async () => {
  const { tools, handlers, dataDir } = await setup();
  try {
    const ids = [];
    for (let i = 0; i < 20; i += 1) {
      const shown = await show(tools, { title: `表单${i}`, messages: columnForm() }, 'root');
      ids.push(shown.formId);
    }
    await assert.rejects(() => show(tools, { title: '太多', messages: columnForm() }, 'root::child'), /replaceFormId/);
    const extra = await show(
      tools,
      { title: '换成最新', messages: columnForm(), replaceFormId: ids[0] },
      'root',
    );
    const listed = await handlers.get('forms')({}, { sessionId: 'root' });
    assert.equal(listed.forms.length, 20);
    assert.equal(listed.forms.some((form) => form.id === ids[0]), false);
    assert.equal(listed.forms.at(-1).id, extra.formId);
  } finally {
    await cleanup(dataDir);
  }
});

test('提交注入可信消息，错误表单和超大载荷被拒绝', async () => {
  const { tools, handlers, injected, emitted, dataDir } = await setup();
  try {
    const shown = await show(tools, { title: '确认', messages: columnForm() }, 'root::child');
    const other = await show(tools, { title: '别人', messages: columnForm() }, 'beta');
    await assert.rejects(
      () => handlers.get('submit')({ formId: 'f_missing', action: 'submit', dataModel: {} }, { sessionId: 'root' }),
      /表单不存在或不属于当前会话/,
    );
    await assert.rejects(
      () => handlers.get('submit')({ formId: other.formId, action: 'go', dataModel: { n: 1 } }, { sessionId: 'root::child' }),
      /表单不存在或不属于当前会话/,
    );
    await assert.rejects(
      () =>
        handlers.get('submit')(
          { formId: shown.formId, action: 'submit', context: {}, dataModel: { blob: 'x'.repeat(33 * 1024) } },
          { sessionId: 'root' },
        ),
      /提交内容超过 32KB/,
    );
    assert.equal(injected.length, 0);
    const result = await handlers.get('submit')(
      { formId: shown.formId, action: 'submit', context: { ticket: 't1' }, dataModel: { name: 'Ada' } },
      { sessionId: 'root::child' },
    );
    assert.deepEqual(result, { ok: true });
    assert.equal(injected.length, 1);
    assert.equal(Object.hasOwn(injected[0], 'trusted'), false);
    assert.equal(injected[0].deliverAs, 'followUp');
    assert.equal(injected[0].triggerTurn, true);
    assert.equal(injected[0].sessionId, 'root');
    assert.equal(
      injected[0].text,
      `[GenUI] 用户提交了表单「确认」\nformId: ${shown.formId}\n按钮: submit\n按钮上下文: {"ticket":"t1"}\n表单数据:\n{\n  "name": "Ada"\n}`,
    );
    assert.equal(emitted.at(-1).name, 'form.closed');
    assert.deepEqual(emitted.at(-1).data, { formId: shown.formId, status: 'submitted' });
    assert.equal(emitted.at(-1).sessionId, 'root');
    const listed = await handlers.get('forms')({}, { sessionId: 'root' });
    assert.equal(listed.forms.some((form) => form.id === shown.formId), false);
  } finally {
    await cleanup(dataDir);
  }
});

test('连续两次提交只有一次注入', async () => {
  const { tools, handlers, injected, dataDir } = await setup();
  try {
    const shown = await show(tools, { title: '确认', messages: columnForm() }, 's1');
    const args = { formId: shown.formId, action: 'submit', context: { a: 1 }, dataModel: { n: 1 } };
    assert.deepEqual(await handlers.get('submit')(args, { sessionId: 's1' }), { ok: true });
    await assert.rejects(() => handlers.get('submit')(args, { sessionId: 's1' }), /表单已提交/);
    assert.equal(injected.length, 1);
  } finally {
    await cleanup(dataDir);
  }
});

test('并发提交只有一次注入', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let injectCalls = 0;
  const { tools, handlers, injected, dataDir } = await setup({
    inject: async (input, log) => {
      injectCalls += 1;
      await gate;
      log.push(input);
    },
  });
  try {
    const shown = await show(tools, { title: '确认', messages: columnForm() }, 's1');
    const args = { formId: shown.formId, action: 'submit', context: { a: 1 }, dataModel: { n: 1 } };
    const ctx = { sessionId: 's1::child' };
    const first = handlers.get('submit')(args, ctx);
    const second = handlers.get('submit')(args, ctx);
    const start = Date.now();
    while (injectCalls < 1) {
      if (Date.now() - start > 2000) throw new Error('inject did not start');
      await new Promise((resolve) => setImmediate(resolve));
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(injectCalls, 1);
    release();
    const settled = await Promise.allSettled([first, second]);
    assert.equal(settled.filter((item) => item.status === 'fulfilled').length, 1);
    const rejected = settled.find((item) => item.status === 'rejected');
    assert.match(rejected.reason.message, /表单已提交/);
    assert.equal(injected.length, 1);
    assert.equal(injected[0].sessionId, 's1');
    assert.equal(Object.hasOwn(injected[0], 'trusted'), false);
  } finally {
    release();
    await cleanup(dataDir);
  }
});

test('注入失败后退回未完成，重试可以成功', async () => {
  let calls = 0;
  const { tools, handlers, injected, dataDir } = await setup({
    inject: async (input, log) => {
      calls += 1;
      if (calls === 1) throw new Error('network down');
      log.push(input);
    },
  });
  try {
    const shown = await show(tools, { title: '确认', messages: columnForm() }, 's1');
    const args = { formId: shown.formId, action: 'submit', dataModel: { name: 'Ada' } };
    await assert.rejects(() => handlers.get('submit')(args, { sessionId: 's1' }), /重试|network down/);
    const pending = await handlers.get('forms')({}, { sessionId: 's1' });
    assert.deepEqual(
      pending.forms.map((form) => form.id),
      [shown.formId],
    );
    assert.deepEqual(await handlers.get('submit')(args, { sessionId: 's1' }), { ok: true });
    assert.equal(injected.length, 1);
    assert.match(injected[0].text, /Ada/);
    assert.match(injected[0].text, /无/);
  } finally {
    await cleanup(dataDir);
  }
});

test('忽略之后不能再提交', async () => {
  const { tools, handlers, injected, emitted, dataDir } = await setup();
  try {
    const shown = await show(tools, { title: '确认', messages: columnForm() }, 'root::child');
    assert.deepEqual(await handlers.get('dismiss')({ formId: shown.formId }, { sessionId: 'root' }), { ok: true });
    assert.equal(injected.length, 1);
    assert.equal(Object.hasOwn(injected[0], 'trusted'), false);
    assert.equal(injected[0].deliverAs, 'nextTurn');
    assert.notEqual(injected[0].triggerTurn, true);
    assert.equal(injected[0].sessionId, 'root');
    assert.equal(injected[0].text, `[GenUI] 用户忽略了表单「确认」（formId: ${shown.formId}），没有提交数据。`);
    assert.deepEqual(emitted.at(-1), {
      sessionId: 'root',
      name: 'form.closed',
      data: { formId: shown.formId, status: 'dismissed' },
    });
    await assert.rejects(
      () => handlers.get('submit')({ formId: shown.formId, action: 'submit', dataModel: {} }, { sessionId: 'root::child' }),
      /表单已忽略/,
    );
    assert.equal(injected.length, 1);
    const listed = await handlers.get('forms')({}, { sessionId: 'root' });
    assert.equal(listed.forms.length, 0);
  } finally {
    await cleanup(dataDir);
  }
});

test('prepare 用按钮文案生成摘要和载荷，且不改变表单', async () => {
  const { tools, handlers, injected, emitted, dataDir } = await setup();
  try {
    const messages = textButtonForm('旧按钮', 'submit_leave');
    messages.push({
      version: '1.0',
      updateComponents: {
        surfaceId: 'main',
        components: [{ id: 'label', component: 'Text', text: '提交申请' }],
      },
    });
    const shown = await show(tools, { title: '请假申请', messages }, 'root::child');
    const before = await storedForms(dataDir);
    const args = {
      formId: shown.formId,
      action: 'submit_leave',
      sourceComponentId: 'go',
      context: { kind: 'leave' },
      dataModel: { reason: '家里有事' },
    };
    const prep = await handlers.get('prepare')(args, { sessionId: 'root' });
    assert.equal(prep.summary, '提交表单「请假申请」：点了「提交申请」');
    assert.deepEqual(prep.payload, {
      formId: shown.formId,
      title: '请假申请',
      button: '提交申请',
      action: 'submit_leave',
      context: { kind: 'leave' },
      data: { reason: '家里有事' },
    });
    assert.deepEqual(await storedForms(dataDir), before);
    assert.equal(injected.length, 0);
    assert.equal(emitted.some((event) => event.name === 'form.closed'), false);
    const listed = await handlers.get('forms')({}, { sessionId: 'root' });
    assert.deepEqual(listed.forms.map((form) => form.id), [shown.formId]);
  } finally {
    await cleanup(dataDir);
  }
});

test('prepare 没有按钮文案时用动作名，过长摘要先缩短标题', async () => {
  const { tools, handlers, dataDir } = await setup();
  try {
    const bound = await show(
      tools,
      {
        title: '绑定',
        messages: surface([
          { id: 'root', component: 'Column', children: ['go'] },
          { id: 'label', component: 'Text', text: { '@path': '/name' } },
          { id: 'go', component: 'Button', child: 'label', action: { event: { name: 'send_form' } } },
        ]),
      },
      'root',
    );
    const boundArgs = { formId: bound.formId, action: 'send_form', dataModel: {} };
    for (const sourceComponentId of [undefined, 'missing', 'label', 'go']) {
      const args = sourceComponentId ? { ...boundArgs, sourceComponentId } : boundArgs;
      const prep = await handlers.get('prepare')(args, { sessionId: 'root' });
      assert.equal(prep.summary, '提交表单「绑定」：点了「send_form」', String(sourceComponentId));
      assert.equal(prep.payload.button, 'send_form');
    }

    const title = '甲'.repeat(120);
    const label = '按'.repeat(80);
    const long = await show(tools, { title, messages: textButtonForm(label) }, 'root');
    const shortened = await handlers.get('prepare')(
      { formId: long.formId, action: 'submit', sourceComponentId: 'go', dataModel: { n: 1 } },
      { sessionId: 'root' },
    );
    const expected = `提交表单「${'甲'.repeat(109)}」：点了「${label}」`;
    assert.equal(shortened.summary, expected);
    assert.equal(shortened.summary.length, 200);

    const hugeLabel = '按'.repeat(250);
    const wider = await show(tools, { title, messages: textButtonForm(hugeLabel) }, 'root');
    const cutButton = await handlers.get('prepare')(
      { formId: wider.formId, action: 'submit', sourceComponentId: 'go', dataModel: {} },
      { sessionId: 'root' },
    );
    assert.equal(cutButton.summary, `提交表单「」：点了「${'按'.repeat(189)}」`);
    assert.equal(cutButton.summary.length, 200);
    const pending = await handlers.get('forms')({}, { sessionId: 'root' });
    assert.equal(pending.forms.length, 3);
  } finally {
    await cleanup(dataDir);
  }
});

test('prepare 拒绝错误表单、已关闭表单和超过 32KB 的载荷', async () => {
  const { tools, handlers, injected, dataDir } = await setup();
  try {
    const shown = await show(tools, { title: '确认', messages: columnForm() }, 'root::child');
    const other = await show(tools, { title: '别人', messages: columnForm() }, 'beta');
    const before = await storedForms(dataDir);
    await assert.rejects(
      () => handlers.get('prepare')({ formId: 'f_missing', action: 'submit', dataModel: {} }, { sessionId: 'root' }),
      /表单不存在或不属于当前会话/,
    );
    await assert.rejects(
      () => handlers.get('prepare')({ formId: other.formId, action: 'submit', dataModel: {} }, { sessionId: 'root' }),
      /表单不存在或不属于当前会话/,
    );
    await assert.rejects(
      () => handlers.get('prepare')({ formId: shown.formId, action: '', dataModel: {} }, { sessionId: 'root' }),
      /action/,
    );
    const data = 'x'.repeat(32719);
    const payload = {
      formId: shown.formId,
      title: '确认',
      button: '继续？',
      action: 'submit',
      context: null,
      data,
    };
    assert.ok(JSON.stringify(payload).length > 32 * 1024);
    assert.ok(
      Buffer.byteLength(JSON.stringify({ action: 'submit', context: null, dataModel: data }), 'utf8') <= 32 * 1024,
    );
    await assert.rejects(
      () =>
        handlers.get('prepare')(
          { formId: shown.formId, action: 'submit', sourceComponentId: 'ok', context: null, dataModel: data },
          { sessionId: 'root' },
        ),
      /提交内容超过 32KB/,
    );
    assert.deepEqual(await storedForms(dataDir), before);
    assert.equal(injected.length, 0);
    assert.deepEqual(
      await handlers.get('dismiss')({ formId: shown.formId }, { sessionId: 'root' }),
      { ok: true },
    );
    await assert.rejects(
      () => handlers.get('prepare')({ formId: shown.formId, action: 'submit', dataModel: {} }, { sessionId: 'root::child' }),
      /表单已忽略/,
    );
  } finally {
    await cleanup(dataDir);
  }
});

test('markSubmitted 关闭表单、写入 via owner，且不注入', async () => {
  const { tools, handlers, injected, emitted, dataDir } = await setup();
  try {
    const shown = await show(tools, { title: '请假申请', messages: textButtonForm('提交申请', 'submit_leave') }, 'root::child');
    const other = await show(tools, { title: '别人', messages: columnForm() }, 'beta');
    const args = {
      formId: shown.formId,
      action: 'submit_leave',
      sourceComponentId: 'go',
      context: { kind: 'leave' },
      dataModel: { reason: '家里有事' },
    };
    assert.deepEqual(await handlers.get('markSubmitted')(args, { sessionId: 'root' }), { ok: true });
    assert.equal(injected.length, 0);
    assert.deepEqual(emitted.at(-1), {
      sessionId: 'root',
      name: 'form.closed',
      data: { formId: shown.formId, status: 'submitted' },
    });
    const stored = (await storedForms(dataDir)).find((form) => form.id === shown.formId);
    assert.equal(stored.status, 'submitted');
    assert.deepEqual(stored.submission, {
      action: 'submit_leave',
      context: { kind: 'leave' },
      dataModel: { reason: '家里有事' },
      via: 'owner',
    });
    const listed = await handlers.get('forms')({}, { sessionId: 'root' });
    assert.equal(listed.forms.some((form) => form.id === shown.formId), false);
    const beforeRetry = (await storedForms(dataDir)).find((form) => form.id === shown.formId);
    assert.deepEqual(await handlers.get('markSubmitted')(args, { sessionId: 'root::child' }), { ok: true });
    const afterRetry = (await storedForms(dataDir)).find((form) => form.id === shown.formId);
    assert.deepEqual(afterRetry, beforeRetry);
    assert.equal(injected.length, 0);
    assert.deepEqual(
      emitted.filter((event) => event.name === 'form.closed' && event.data.formId === shown.formId).length,
      2,
    );
    await assert.rejects(
      () => handlers.get('markSubmitted')({ formId: other.formId, action: 'submit', dataModel: {} }, { sessionId: 'root' }),
      /表单不存在或不属于当前会话/,
    );
    const fallback = await show(tools, { title: '普通提交', messages: columnForm() }, 'root');
    const fallbackArgs = { formId: fallback.formId, action: 'submit', context: { ticket: 't1' }, dataModel: { name: 'Ada' } };
    assert.deepEqual(await handlers.get('submit')(fallbackArgs, { sessionId: 'root' }), { ok: true });
    await assert.rejects(() => handlers.get('markSubmitted')(fallbackArgs, { sessionId: 'root::child' }), /表单已提交/);
    const fallbackStored = (await storedForms(dataDir)).find((form) => form.id === fallback.formId);
    assert.equal(fallbackStored.submission.via, undefined);
    const dismissed = await show(tools, { title: '已忽略', messages: columnForm() }, 'root');
    assert.deepEqual(await handlers.get('dismiss')({ formId: dismissed.formId }, { sessionId: 'root' }), { ok: true });
    await assert.rejects(
      () => handlers.get('markSubmitted')({ formId: dismissed.formId, action: 'submit', dataModel: {} }, { sessionId: 'root' }),
      /表单已忽略/,
    );
    const replaced = await show(tools, { title: '将被替换', messages: columnForm() }, 'root');
    await show(tools, { title: '换上的', messages: columnForm(), replaceFormId: replaced.formId }, 'root::child');
    await assert.rejects(
      () => handlers.get('markSubmitted')({ formId: replaced.formId, action: 'submit', dataModel: {} }, { sessionId: 'root' }),
      /表单已被替换/,
    );
    assert.equal(injected.length, 2);
    const foreign = (await storedForms(dataDir)).find((form) => form.id === other.formId);
    assert.equal(foreign.status, 'pending');
  } finally {
    await cleanup(dataDir);
  }
});
