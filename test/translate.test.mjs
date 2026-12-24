import assert from 'node:assert/strict';
import test from 'node:test';
import { activate, normalizeSettings, translate, translateBatch } from '../packages/enso.translate/main.mjs';
import { mountMain } from './enso-testing.mjs';
import {
  createMessageVisibility,
  createQueue,
  failureText,
  isUnchanged,
  leafPlan,
  prepareSource,
  hasTranslatable,
  protect,
  restore,
  segment,
  translationKey,
} from '../packages/enso.translate/ui.js';

const PROMPT = '请将以下文本翻译为中文，直接输出翻译结果，不要进行任何解释。\n\n';
const prompt = (language) => `请将以下文本翻译为${language}，直接输出翻译结果，不要进行任何解释。\n\n`;

test('空行分段；围栏含空行仍是一段且不参与前后分段', () => {
  const text = ['This is English.', '', '```js', 'const a = 1;', '', 'const b = 2;', '```', '', 'tail'].join('\n');
  assert.deepEqual(segment(text, false), [
    { source: 'This is English.', kind: 'prose', final: true },
    { source: '```js\nconst a = 1;\n\nconst b = 2;\n```', kind: 'code', final: true },
    { source: 'tail', kind: 'prose', final: true },
  ]);
});

test('汉字占比过半的段跳过，未闭合围栏整段视为代码', () => {
  assert.deepEqual(segment('这是中文段落，不要翻译它。\n\nOK, sounds 好', false), [
    { source: '这是中文段落，不要翻译它。', kind: 'skip', final: true },
    { source: 'OK, sounds 好', kind: 'prose', final: true },
  ]);
  assert.deepEqual(segment('done\n\n```py\nprint(1)', false), [
    { source: 'done', kind: 'prose', final: true },
    { source: '```py\nprint(1)', kind: 'code', final: true },
  ]);
  assert.deepEqual(segment('  ```\n  中文\n  ```', false), [
    { source: '  ```\n  中文\n  ```', kind: 'code', final: true },
  ]);
});

test('流式时只有最后一段不是 final，结束后才 final', () => {
  const text = 'first\n\nsecond';
  assert.deepEqual(segment(text, true), [
    { source: 'first', kind: 'prose', final: true },
    { source: 'second', kind: 'prose', final: false },
  ]);
  assert.equal(segment(text, false).at(-1).final, true);
  assert.deepEqual(segment('', true), []);
  assert.deepEqual(segment('\n\n', false), []);
  assert.deepEqual(segment('a\r\n\r\nb', true), [
    { source: 'a', kind: 'prose', final: true },
    { source: 'b', kind: 'prose', final: false },
  ]);
});

test('思考分段按目标语言跳过', () => {
  assert.equal(segment('OK 好', false, '英文')[0].kind, 'skip');
  assert.equal(segment('这是テスト', false, '中文')[0].kind, 'prose');
  assert.equal(segment('これはテスト', false, '日文')[0].kind, 'skip');
});

test('译文与原文只差空白时视为未变化', () => {
  assert.equal(isUnchanged('run ⟦0⟧  now\n', 'run ⟦0⟧ now'), true);
  assert.equal(isUnchanged('run ⟦0⟧ now', '运行 ⟦0⟧'), false);
});

test('中文句里夹英文词、命令、代码和路径时不翻译', () => {
  const zh = [
    '需要执行 ls 命令。',
    '先跑 git status 再看 npm install 输出',
    '用 TypeScript 重写 React 组件',
    '我来看看 packages/enso.translate/ui.js 的 isTargetLanguage 逻辑',
    '运行 `pnpm --filter @enso/web build:prod` 看结果',
  ];
  for (const text of zh) {
    assert.equal(prepareSource(text, '中文'), null, text);
    assert.equal(segment(text, false)[0].kind, 'skip', text);
  }
  assert.equal(segment('The user wants 中文 output.', false)[0].kind, 'prose');
  assert.equal(prepareSource('Let me check the ls output.', '中文')?.text, 'Let me check the ls output.');
});

async function fakeEnso(fetchImpl) {
  const handlers = {};
  const host = { 'net.fetch': fetchImpl };
  const mounted = await mountMain((enso) => {
    const handle = enso.renderer.handle.bind(enso.renderer);
    enso.renderer.handle = (name, fn) => {
      handlers[name] = fn;
      return handle(name, fn);
    };
    return activate(enso);
  }, {
    dir: new URL('../packages/enso.translate/', import.meta.url),
    host,
  });
  return { enso: mounted.enso, handlers, host };
}

const okBody = (content) => ({
  status: 200,
  headers: {},
  body: JSON.stringify({ choices: [{ message: { content } }] }),
});

test('translate 提交指定请求体，并去掉 think 标记', async () => {
  const calls = [];
  const { enso, handlers, host } = await fakeEnso(async (url, init) => {
    calls.push({ url, init });
    return okBody('<think>\n内部\n</think>\n\n译文结果');
  });
  host['config.get'] = async () => ({ model: 'Index-Translate-9B' });
  const result = await handlers.translate({ text: 'Hello `code`' });
  assert.deepEqual(result, { text: '译文结果' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://index-translate.bilibili.com/v1/chat/completions');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    model: 'Index-Translate-9B',
    messages: [{ role: 'user', content: `${PROMPT}Hello \`code\`` }],
    temperature: 0,
    max_tokens: 2048,
    stream: false,
    chat_template_kwargs: { enable_thinking: false },
  });

  const plain = await translate(enso, 'Hi');
  assert.equal(plain.text, '译文结果');
  assert.equal(JSON.parse(calls[1].init.body).model, 'Index-Translate-9B');
});

test('translate 请求体包含目标语言提示词', async () => {
  const calls = [];
  const { handlers, host } = await fakeEnso(async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return okBody('ok');
  });
  await handlers.translate({ text: '你好', target: '英文' });
  await handlers.translate({ text: 'hello', target: '日文' });
  host['config.get'] = async () => ({ targetLanguage: '韩文', model: 'Index-Translate-2B' });
  await handlers.translate({ text: 'hello' });
  assert.equal(calls[0].messages[0].content, `${prompt('英文')}你好`);
  assert.equal(calls[1].messages[0].content, `${prompt('日文')}hello`);
  assert.equal(calls[2].model, 'Index-Translate-2B');
  assert.equal(calls[2].messages[0].content, `${prompt('韩文')}hello`);
  assert.equal(calls[0].chat_template_kwargs.enable_thinking, false);
});

test('未配置或未知模型时用 35B，没有 think 标记则原样 trim', async () => {
  const calls = [];
  const { handlers, host } = await fakeEnso(async (_url, init) => {
    calls.push(JSON.parse(init.body).model);
    return okBody('  直接译文  ');
  });
  assert.equal((await handlers.translate({ text: 'A' })).text, '直接译文');
  host['config.get'] = async () => ({ model: 'not-a-model' });
  assert.equal((await handlers.translate({ text: 'B' })).text, '直接译文');
  assert.deepEqual(calls, ['Index-Translate-35B-A3B', 'Index-Translate-35B-A3B']);
});

const FAST = { timeoutMs: 50, delays: [1, 2], deadlineMs: 1000 };

async function sequence(...responses) {
  const calls = [];
  const { enso, host } = await fakeEnso(async (url, init) => {
    calls.push({ url, init });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    return typeof next === 'function' ? next() : next;
  });
  let configReads = 0;
  host['config.get'] = async () => {
    configReads += 1;
    return {};
  };
  return { enso, calls, configReads: () => configReads };
}

const status = (code, headers = {}) => ({ status: code, headers, body: 'nope' });

test('504 自动重试，第 2 次成功则整体成功，且不重复读配置', async () => {
  const { enso, calls, configReads } = await sequence(status(504), okBody('译文'));
  assert.deepEqual(await translate(enso, 'Hello', undefined, FAST), { text: '译文' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.body, calls[0].init.body);
  assert.equal(configReads(), 1);
});

test('500 / 502 / 503 / 504 重试两次仍失败，提示已重试并保留状态码', async () => {
  for (const code of [500, 502, 503, 504]) {
    const { enso, calls } = await sequence(status(code));
    await assert.rejects(translate(enso, 'Hello', undefined, FAST), {
      message: `翻译服务暂时不可用（HTTP ${code}），已重试 2 次，请稍后再试`,
    });
    assert.equal(calls.length, 3, String(code));
  }
});

test('400 不重试，立即失败并保留状态码', async () => {
  const { enso, calls } = await sequence(status(400), okBody('不该到这'));
  await assert.rejects(translate(enso, 'Hello', undefined, FAST), /HTTP 400/);
  assert.equal(calls.length, 1);
});

test('401 / 403 不重试；插件没有 API Key 设置，不能让用户去查', async () => {
  for (const code of [401, 403]) {
    const { enso, calls } = await sequence(status(code));
    await assert.rejects(translate(enso, 'Hello', undefined, FAST), (error) => {
      assert.match(error.message, new RegExp(`翻译服务拒绝访问（HTTP ${code}）`));
      assert.doesNotMatch(error.message, /API Key|插件设置/);
      return true;
    });
    assert.equal(calls.length, 1);
  }
});

test('429 按 Retry-After 重试，仍失败提示请求过于频繁', async () => {
  const ok = await sequence(status(429, { 'retry-after': '0' }), okBody('好'));
  assert.deepEqual(await translate(ok.enso, 'Hello', undefined, FAST), { text: '好' });
  assert.equal(ok.calls.length, 2);

  const busy = await sequence(status(429));
  await assert.rejects(translate(busy.enso, 'Hello', undefined, FAST), { message: '请求过于频繁，请稍后再试' });
  assert.equal(busy.calls.length, 3);

  const long = await sequence(status(429, { 'retry-after': '3600' }));
  await assert.rejects(translate(long.enso, 'Hello', undefined, FAST), { message: '请求过于频繁，请稍后再试' });
  assert.equal(long.calls.length, 1);
});

test('其他非 200 不重试，保留状态码并附说明', async () => {
  const { enso, calls } = await sequence(status(501));
  await assert.rejects(translate(enso, 'Hello', undefined, FAST), /^Error: 翻译服务出错（HTTP 501）.+/);
  assert.equal(calls.length, 1);
});

const hostError = (code, message = 'fetch failed') => () => Promise.reject(Object.assign(new Error(message), { code }));

test('网络错误（宿主 HOST_ERROR）自动重试，仍失败提示检查网络', async () => {
  const ok = await sequence(hostError('HOST_ERROR'), okBody('好'));
  assert.deepEqual(await translate(ok.enso, 'Hello', undefined, FAST), { text: '好' });
  assert.equal(ok.calls.length, 2);

  const down = await sequence(hostError('HOST_ERROR', 'net::ERR_CONNECTION_RESET'));
  await assert.rejects(translate(down.enso, 'Hello', undefined, FAST), {
    message: '网络连接失败，已重试 2 次，请检查网络后再试',
  });
  assert.equal(down.calls.length, 3);
});

test('宿主拒绝（权限、取消）不重试，原样抛出', async () => {
  for (const code of ['PERMISSION_DENIED', 'ABORTED']) {
    const { enso, calls } = await sequence(hostError(code, code));
    await assert.rejects(translate(enso, 'Hello', undefined, FAST), { code });
    assert.equal(calls.length, 1, code);
  }
});

test('取消后中止：退避期间取消不再发下一次请求', async () => {
  const controller = new AbortController();
  const { enso, calls } = await sequence(() => {
    setTimeout(() => controller.abort(), 5);
    return status(504);
  });
  const started = Date.now();
  await assert.rejects(
    translate(enso, 'Hello', undefined, { timeoutMs: 1000, delays: [2000, 2000], deadlineMs: 10_000 }, controller.signal),
    { code: 'ABORTED' },
  );
  assert.ok(Date.now() - started < 1000);
  assert.equal(calls.length, 1);
});

test('取消后中止：请求挂住时立刻返回，已取消的不再发请求', async () => {
  const controller = new AbortController();
  const { enso, calls } = await sequence(() => new Promise(() => {}));
  const pending = translate(enso, 'Hello', undefined, { timeoutMs: 5000, delays: [1], deadlineMs: 10_000 }, controller.signal);
  setTimeout(() => controller.abort(), 5);
  const started = Date.now();
  await assert.rejects(pending, { code: 'ABORTED' });
  assert.ok(Date.now() - started < 1000);
  assert.equal(calls.length, 1);

  const again = await sequence(okBody('不该到这'));
  await assert.rejects(translate(again.enso, 'Hello', undefined, FAST, controller.signal), { code: 'ABORTED' });
  assert.equal(again.calls.length, 0);
});

test('translate 方法把宿主调用的 signal 传下去', async () => {
  const controller = new AbortController();
  controller.abort();
  let fetched = 0;
  const { handlers } = await fakeEnso(async () => {
    fetched += 1;
    return okBody('x');
  });
  await assert.rejects(handlers.translate({ text: 'Hello' }, { signal: controller.signal }), { code: 'ABORTED' });
  assert.equal(fetched, 0);
});

test('请求挂住时按超时上限抛明确错误，不无限等待', async () => {
  const { enso, calls } = await sequence(() => new Promise(() => {}));
  await assert.rejects(translate(enso, 'Hello', undefined, FAST), /翻译服务响应超时/);
  assert.equal(calls.length, 1);
});

test('总时长预算不够时不再重试', async () => {
  const { enso, calls } = await sequence(status(504));
  await assert.rejects(
    translate(enso, 'Hello', undefined, { timeoutMs: 50, delays: [200, 400], deadlineMs: 100 }),
    { message: '翻译服务暂时不可用（HTTP 504），请稍后再试' },
  );
  assert.equal(calls.length, 1);
});

test('响应无法解析或结果为空属于逻辑失败，不重试', async () => {
  const bad = await sequence({ status: 200, headers: {}, body: 'not json' });
  await assert.rejects(translate(bad.enso, 'Hello', undefined, FAST), /翻译响应无法解析/);
  assert.equal(bad.calls.length, 1);
  const empty = await sequence(okBody('<think>x</think>  '));
  await assert.rejects(translate(empty.enso, 'Hello', undefined, FAST), /翻译结果为空/);
  assert.equal(empty.calls.length, 1);
});

const DEFAULTS = {
  thinking: true,
  bodyMode: '手动',
  targetLanguage: '中文',
  model: 'Index-Translate-35B-A3B',
  provider: 'bilibili',
};

test('设置规范化：非法值回到默认', () => {
  assert.deepEqual(normalizeSettings(undefined), DEFAULTS);
  assert.deepEqual(normalizeSettings(null), DEFAULTS);
  assert.deepEqual(
    normalizeSettings({
      thinking: false,
      bodyMode: '自动',
      targetLanguage: '俄文',
      model: 'Index-Translate-9B',
    }),
    { thinking: false, bodyMode: '自动', targetLanguage: '俄文', model: 'Index-Translate-9B', provider: 'bilibili' },
  );
  assert.deepEqual(
    normalizeSettings({ thinking: 'yes', bodyMode: '开', targetLanguage: '意大利文', model: 'gpt' }),
    DEFAULTS,
  );
  assert.equal(normalizeSettings({ thinking: false }).thinking, false);
  assert.equal(normalizeSettings({ bodyMode: '关闭' }).bodyMode, '关闭');
});

test('settings 返回规范化配置', async () => {
  const { handlers, host } = await fakeEnso(async () => okBody('x'));
  assert.deepEqual(await handlers.settings(), DEFAULTS);
  host['config.get'] = async () => ({
    thinking: false,
    bodyMode: 'nope',
    targetLanguage: '韩文',
    model: 'Index-Translate-9B',
  });
  assert.deepEqual(await handlers.settings(), {
    thinking: false,
    bodyMode: '手动',
    targetLanguage: '韩文',
    model: 'Index-Translate-9B',
    provider: 'bilibili',
  });
});

test('失败时显示插件给出的原因，宿主超时换成人话', () => {
  assert.equal(failureText(new Error('网络连接失败，已重试 2 次，请检查网络后再试')), '网络连接失败，已重试 2 次，请检查网络后再试');
  assert.equal(failureText(new Error('插件调用超时（120000ms）')), '翻译超时，请稍后再试');
  assert.equal(failureText(new Error('')), '翻译失败');
  assert.equal(failureText(undefined), '翻译失败');
});

test('队列并发不超过上限', async () => {
  let started = 0;
  let release;
  const hold = new Promise((resolve) => {
    release = resolve;
  });
  const queue = createQueue(3);
  const job = async () => {
    started += 1;
    await hold;
    return '好';
  };
  const pending = [1, 2, 3, 4].map(() => queue(job));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started, 3);
  release();
  const results = await Promise.all(pending);
  assert.equal(started, 4);
  assert.deepEqual(results, ['好', '好', '好', '好']);
});

test('占位符保护行内代码、链接、图片、URL、路径、公式和 HTML，并能还原', () => {
  const source = [
    'use `const a = 1` and ``keep `tick` `` now',
    'see [docs](https://example.com/a?q=1) and ![pic](./a.png)',
    'go <https://example.com/auto> or https://example.com/bare.',
    'edit src/main.ts, ./README, ~/bin and /etc/hosts plus C:\\foo\\bar.ts',
    'energy $E = mc^2$ and <span class="x">word</span>',
    'plain README.md stays',
  ].join(' ');
  const { text, slots } = protect(source);
  assert.equal(text.includes('`'), false);
  assert.equal(text.includes('https://'), false);
  assert.equal(text.includes('src/main.ts'), false);
  assert.equal(text.includes('$E'), false);
  assert.equal(text.includes('<span'), false);
  assert.equal(text.includes('README.md'), true);
  assert.deepEqual(slots, [
    '`const a = 1`',
    '``keep `tick` ``',
    '[docs](https://example.com/a?q=1)',
    '![pic](./a.png)',
    '<https://example.com/auto>',
    'https://example.com/bare',
    'src/main.ts',
    './README',
    '~/bin',
    '/etc/hosts',
    'C:\\foo\\bar.ts',
    '$E = mc^2$',
    '<span class="x">',
    '</span>',
  ]);
  for (let i = 0; i < slots.length; i += 1) assert.equal(text.split(`⟦${i}⟧`).length - 1, 1);
  const translated = text.replace('use', '用').replace('see', '看').replace('word', '词').replace('plain', '普通');
  assert.equal(
    restore(translated, slots),
    source.replace('use', '用').replace('see', '看').replace('word', '词').replace('plain', '普通'),
  );
});

test('无扩展名的斜杠词不保护，已有占位符本身被保护', () => {
  const { text, slots } = protect('see not/a/path and ⟦0⟧ end');
  assert.equal(text.includes('not/a/path'), true);
  assert.deepEqual(slots, ['⟦0⟧']);
  assert.equal(restore('看 ⟦0⟧ 结束', slots), '看 ⟦0⟧ 结束');
});

test('占位符缺失、重复或多余时不还原', () => {
  const { slots } = protect('A `x` and `y`');
  assert.equal(slots.length, 2);
  assert.equal(restore('甲 ⟦0⟧ 乙', slots), null);
  assert.equal(restore('⟦0⟧ ⟦0⟧', slots), null);
  assert.equal(restore('⟦0⟧ ⟦1⟧ ⟦2⟧', slots), null);
  assert.equal(restore('⟦0⟧ ⟦1⟧ ⟦', slots), null);
  assert.equal(restore('甲 ⟦1⟧ 乙 ⟦0⟧', slots), '甲 `y` 乙 `x`');
});

test('只剩占位符和标点，或已经是目标语言时跳过', () => {
  assert.equal(prepareSource('`only code`.', '中文'), null);
  assert.equal(prepareSource('你好，世界', '中文'), null);
  assert.equal(prepareSource('Hello `code`', '英文'), null);
  assert.equal(prepareSource('これはテスト', '日文'), null);
  assert.equal(prepareSource('안녕하세요', '韩文'), null);
  assert.equal(prepareSource('Привет мир', '俄文'), null);
  assert.equal(prepareSource('Bonjour le monde', '法文'), null);
  assert.equal(prepareSource('Guten Tag', '德文'), null);
  assert.equal(prepareSource('Hola mundo', '西班牙文'), null);
  assert.equal(prepareSource('', '中文'), null);
  assert.equal(prepareSource('   ', '中文'), null);

  assert.equal(prepareSource('Say hello to the 世界', '中文')?.text, 'Say hello to the 世界');
  assert.equal(prepareSource('这是テスト', '中文')?.text, '这是テスト');
  assert.equal(prepareSource('ab cd 你好', '中文'), null);
  assert.equal(prepareSource('ab cd 你好', '英文'), null);
  assert.equal(prepareSource('東京都', '日文')?.text, '東京都');
  assert.equal(prepareSource('see `code` please', '中文')?.text, 'see ⟦0⟧ please');
});

test('未完成、关闭或未显示时叶子不翻译', () => {
  assert.equal(leafPlan({ final: false, bodyMode: '自动', shown: true, source: 'Hello', targetLanguage: '中文' }), null);
  assert.equal(leafPlan({ final: true, bodyMode: '关闭', shown: true, source: 'Hello', targetLanguage: '中文' }), null);
  assert.equal(leafPlan({ final: true, bodyMode: '手动', shown: false, source: 'Hello', targetLanguage: '中文' }), null);
  assert.equal(
    leafPlan({ final: true, bodyMode: '自动', shown: true, source: 'Hello', targetLanguage: '中文' })?.text,
    'Hello',
  );
});

test('整段无需翻译时不显示按钮，判断与思考分段相同', () => {
  const zh = [
    '「已工作 1m40s · ...」这一行在本轮还没结束时会呼吸，结束后恢复静止。',
    '',
    '尾段折进过程组、这一轮仍在跑时，标题和后面的摘要一起用 animate-pulse 呼吸，效果与 Orca 进行中的工具摘要一致。',
    '',
    '回合结束，或后面已经出现正文、这段过程算完成时，不再呼吸。',
  ].join('\n');
  assert.equal(hasTranslatable(zh, '中文'), false);
  assert.equal(hasTranslatable('这是中文。\n\n```js\nconst a = 1;\n```', '中文'), false);
  assert.equal(hasTranslatable('这是中文。\n\nHello, this still needs translation.', '中文'), true);
  assert.equal(hasTranslatable('Hello', '中文'), true);
  assert.equal(hasTranslatable('Hello', '英文'), false);
  assert.equal(hasTranslatable('这是中文', '英文'), true);
  assert.equal(hasTranslatable('', '中文'), false);
  assert.equal(hasTranslatable(undefined, '中文'), true);
});

test('message.action 切换后 message.leaf 的订阅者收到更新', () => {
  const vis = createMessageVisibility();
  const events = [];
  const unsub = vis.subscribe('sess', 2, (value) => events.push(value));
  assert.equal(vis.key('sess', 2), 'sess:2');
  assert.equal(vis.key(null, 0), 'null:0');
  assert.equal(vis.shown('sess', 2, '手动'), false);
  assert.equal(vis.label('sess', 2, '手动'), '翻译');
  assert.equal(vis.shown('sess', 2, '自动'), true);
  assert.equal(vis.label('sess', 2, '自动'), '显示原文');
  assert.equal(vis.shown('sess', 2, '关闭'), false);
  assert.equal(vis.label('sess', 2, '关闭'), '翻译');
  vis.toggle('sess', 2, '手动');
  assert.deepEqual(events, [true]);
  assert.equal(vis.shown('sess', 2, '手动'), true);
  assert.equal(vis.shown('sess', 2, '自动'), true);
  assert.equal(vis.label('sess', 2, '手动'), '显示原文');
  assert.equal(vis.toggle('sess', 2, '关闭'), false);
  assert.deepEqual(events, [true]);
  assert.equal(vis.shown('sess', 3, '手动'), false);
  unsub();
  vis.toggle('sess', 2, '手动');
  assert.deepEqual(events, [true]);
  assert.equal(vis.shown('sess', 2, '手动'), false);

  const auto = createMessageVisibility();
  const hidden = [];
  auto.subscribe('a', 0, (value) => hidden.push(value));
  assert.equal(auto.shown('a', 0, '自动'), true);
  auto.toggle('a', 0, '自动');
  assert.deepEqual(hidden, [false]);
  assert.equal(auto.label('a', 0, '自动'), '翻译');
});

test('翻译缓存键包含翻译服务、模型、目标语言和文本', () => {
  assert.equal(
    translationKey('bilibili', 'Index-Translate-9B', '英文', 'Hello'),
    'bilibili\0Index-Translate-9B\0英文\0Hello',
  );
  assert.notEqual(
    translationKey('google', 'Index-Translate-9B', '英文', 'Hello'),
    translationKey('bilibili', 'Index-Translate-9B', '英文', 'Hello'),
  );
  assert.notEqual(
    translationKey('bilibili', 'Index-Translate-9B', '英文', 'Hello'),
    translationKey('bilibili', 'Index-Translate-2B', '英文', 'Hello'),
  );
  assert.notEqual(
    translationKey('bilibili', 'Index-Translate-9B', '英文', 'Hello'),
    translationKey('bilibili', 'Index-Translate-9B', '日文', 'Hello'),
  );
});

const googleOk = (texts) => ({
  status: 200,
  headers: {},
  body: JSON.stringify({ data: { translations: texts.map((text) => ({ translatedText: text })) } }),
});

const azureOk = (texts) => ({
  status: 200,
  headers: {},
  body: JSON.stringify(texts.map((text) => ({ translations: [{ text, to: 'zh-Hans' }] }))),
});

test('翻译服务设置：默认 B 站，支持标签与 id，未知值回到默认', () => {
  assert.equal(normalizeSettings({}).provider, 'bilibili');
  assert.equal(normalizeSettings({ provider: 'B 站 Index-Translate（默认）' }).provider, 'bilibili');
  assert.equal(normalizeSettings({ provider: 'Google Cloud Translation v2' }).provider, 'google');
  assert.equal(normalizeSettings({ provider: 'Azure AI Translator v3' }).provider, 'azure');
  assert.equal(normalizeSettings({ provider: 'google' }).provider, 'google');
  assert.equal(normalizeSettings({ provider: 'unknown' }).provider, 'bilibili');
});

test('settings 不返回密钥，Google/Azure key 只留在主进程', async () => {
  const { handlers, host } = await fakeEnso(async () => okBody('x'));
  host['config.get'] = async () => ({
    provider: 'Google Cloud Translation v2',
    googleApiKey: 'secret-google-key',
    azureApiKey: 'secret-azure-key',
    azureRegion: 'eastasia',
  });
  const value = await handlers.settings();
  assert.deepEqual(value, {
    thinking: true,
    bodyMode: '手动',
    targetLanguage: '中文',
    model: 'Index-Translate-35B-A3B',
    provider: 'google',
  });
  assert.equal(JSON.stringify(value).includes('secret-'), false);
});

test('Google v2 请求构造、目标语言代码与响应解析', async () => {
  const calls = [];
  const { handlers, host } = await fakeEnso(async (url, init) => {
    calls.push({ url, init });
    const body = JSON.parse(init.body);
    return googleOk(body.q.map((text) => `译:${text}`));
  });
  host['config.get'] = async () => ({ provider: 'Google Cloud Translation v2', googleApiKey: 'g-key-123' });
  const result = await handlers.translate({ text: 'Hello', target: '英文' });
  assert.deepEqual(result, { text: '译:Hello' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://translation.googleapis.com/language/translate/v2');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.equal(calls[0].init.headers['x-goog-api-key'], 'g-key-123');
  assert.equal(calls[0].url.includes('g-key-123'), false);
  assert.deepEqual(JSON.parse(calls[0].init.body), { q: ['Hello'], target: 'en', format: 'text' });

  const zh = await handlers.translate({ text: 'Hi', target: '中文' });
  assert.equal(zh.text, '译:Hi');
  assert.equal(JSON.parse(calls[1].init.body).target, 'zh-CN');
});

test('Azure v3 请求构造、头、目标语言代码与响应解析', async () => {
  const calls = [];
  const { handlers, host } = await fakeEnso(async (url, init) => {
    calls.push({ url, init });
    const body = JSON.parse(init.body);
    return azureOk(body.map((item) => `译:${item.Text}`));
  });
  host['config.get'] = async () => ({
    provider: 'Azure AI Translator v3',
    azureApiKey: 'az-key',
    azureRegion: 'eastasia',
  });
  const result = await handlers.translate({ text: 'Hello', target: '中文' });
  assert.deepEqual(result, { text: '译:Hello' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=zh-Hans');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.equal(calls[0].init.headers['Ocp-Apim-Subscription-Key'], 'az-key');
  assert.equal(calls[0].init.headers['Ocp-Apim-Subscription-Region'], 'eastasia');
  assert.deepEqual(JSON.parse(calls[0].init.body), [{ Text: 'Hello' }]);

  await handlers.translate({ text: 'Hi', target: '日文' });
  assert.equal(calls[1].url, 'https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=ja');
});

test('Google 缺少 API Key 时回退默认并提示', async () => {
  const calls = [];
  const { handlers, host } = await fakeEnso(async (url) => {
    calls.push(url);
    return okBody('默认译文');
  });
  host['config.get'] = async () => ({ provider: 'Google Cloud Translation v2' });
  const result = await handlers.translate({ text: 'Hello' });
  assert.equal(result.text, '默认译文');
  assert.match(result.warning, /未配置 Google 翻译 API Key，请在插件设置里填写/);
  assert.match(result.warning, /已回退默认 B 站翻译/);
  assert.deepEqual(calls, ['https://index-translate.bilibili.com/v1/chat/completions']);
});

test('Azure 缺少 Key 或区域时回退默认并提示', async () => {
  const cases = [
    [{ provider: 'Azure AI Translator v3' }, /未配置 Azure 翻译 API Key/],
    [{ provider: 'Azure AI Translator v3', azureApiKey: 'az-key' }, /未配置 Azure 翻译区域（Region）/],
  ];
  for (const [config, pattern] of cases) {
    const calls = [];
    const { handlers, host } = await fakeEnso(async (url) => {
      calls.push(url);
      return okBody('默认译文');
    });
    host['config.get'] = async () => config;
    const result = await handlers.translate({ text: 'Hello' });
    assert.equal(result.text, '默认译文');
    assert.match(result.warning, pattern);
    assert.match(result.warning, /已回退默认 B 站翻译/);
    assert.deepEqual(calls, ['https://index-translate.bilibili.com/v1/chat/completions']);
  }
});

test('Google 401 / 403 不重试，给出中文原因并回退，不泄露密钥', async () => {
  for (const [status, body, pattern] of [
    [401, '{"error":{"message":"unauthorized"}}', /Google 翻译 API Key 无效或已过期/],
    [403, '{"error":{"errors":[{"reason":"forbidden"}]}}', /Google 翻译拒绝访问（HTTP 403）/],
  ]) {
    const calls = [];
    const { handlers, host } = await fakeEnso(async (url) => {
      calls.push(url);
      if (url.startsWith('https://translation.googleapis.com/')) return { status, headers: {}, body };
      return okBody('回退译文');
    });
    host['config.get'] = async () => ({ provider: 'google', googleApiKey: 'super-secret-google-key' });
    const result = await handlers.translate({ text: 'Hello' });
    assert.equal(result.text, '回退译文');
    assert.match(result.warning, pattern);
    assert.match(result.warning, /已回退默认 B 站翻译/);
    assert.equal(result.warning.includes('super-secret-google-key'), false);
    assert.deepEqual(calls, [
      'https://translation.googleapis.com/language/translate/v2',
      'https://index-translate.bilibili.com/v1/chat/completions',
    ]);
  }
});

test('Google 403 每日配额与频率提示', async () => {
  const cases = [
    ['{"error":{"errors":[{"reason":"dailyLimitExceeded"}],"message":"Daily Limit Exceeded"}}', /每日配额已用完/],
    ['{"error":{"errors":[{"reason":"userRateLimitExceeded"}],"message":"User Rate Limit Exceeded"}}', /请求过于频繁/],
  ];
  for (const [body, pattern] of cases) {
    const { handlers, host } = await fakeEnso(async (url) => {
      if (url.startsWith('https://translation.googleapis.com/')) return { status: 403, headers: {}, body };
      return okBody('回退');
    });
    host['config.get'] = async () => ({ provider: 'google', googleApiKey: 'k' });
    const result = await handlers.translate({ text: 'Hello' });
    assert.match(result.warning, pattern);
  }
});

test('Google 429 / 5xx 自动重试，成功时不回退', async () => {
  const calls = [];
  const { enso, host } = await fakeEnso(async (url) => {
    calls.push(url);
    if (calls.length === 1) return { status: 429, headers: { 'retry-after': '0' }, body: '' };
    if (calls.length === 2) return { status: 503, headers: {}, body: '' };
    return googleOk(['译文']);
  });
  host['config.get'] = async () => ({ provider: 'google', googleApiKey: 'k' });
  const result = await translate(enso, 'Hello', undefined, FAST);
  assert.deepEqual(result, { text: '译文' });
  assert.equal(calls.length, 3);
  assert.equal(calls.every((url) => url.startsWith('https://translation.googleapis.com/')), true);
});

test('Google 持续 429 重试后回退并提示配额', async () => {
  const calls = [];
  const { enso, host } = await fakeEnso(async (url) => {
    calls.push(url);
    if (url.startsWith('https://translation.googleapis.com/')) return { status: 429, headers: {}, body: '' };
    return okBody('回退译文');
  });
  host['config.get'] = async () => ({ provider: 'google', googleApiKey: 'k' });
  const result = await translate(enso, 'Hello', undefined, FAST);
  assert.equal(result.text, '回退译文');
  assert.match(result.warning, /Google 翻译请求过于频繁或已超出配额上限/);
  assert.equal(calls.filter((url) => url.startsWith('https://translation.googleapis.com/')).length, 3);
  assert.equal(calls.at(-1), 'https://index-translate.bilibili.com/v1/chat/completions');
});

test('Google 网络错误自动重试，仍失败回退并提示检查网络', async () => {
  let googleCalls = 0;
  const { enso, host } = await fakeEnso(async (url) => {
    if (url.startsWith('https://translation.googleapis.com/')) {
      googleCalls += 1;
      if (googleCalls === 1) throw Object.assign(new Error('fetch failed'), { code: 'HOST_ERROR' });
      return googleOk(['译文']);
    }
    return okBody('回退');
  });
  host['config.get'] = async () => ({ provider: 'google', googleApiKey: 'k' });
  const ok = await translate(enso, 'Hello', undefined, FAST);
  assert.deepEqual(ok, { text: '译文' });
  assert.equal(googleCalls, 2);

  let downCalls = 0;
  const down = await fakeEnso(async (url) => {
    if (url.startsWith('https://translation.googleapis.com/')) {
      downCalls += 1;
      throw Object.assign(new Error('net::ERR_CONNECTION_RESET'), { code: 'HOST_ERROR' });
    }
    return okBody('回退译文');
  });
  down.host['config.get'] = async () => ({ provider: 'google', googleApiKey: 'k' });
  const result = await translate(down.enso, 'Hello', undefined, FAST);
  assert.equal(result.text, '回退译文');
  assert.match(result.warning, /Google 翻译网络连接失败，已重试 2 次，请检查网络后再试/);
  assert.equal(downCalls, 3);
});

test('Google 超时不重试，回退默认并提示', async () => {
  const calls = [];
  const { enso, host } = await fakeEnso(async (url) => {
    calls.push(url);
    if (url.startsWith('https://translation.googleapis.com/')) return new Promise(() => {});
    return okBody('回退译文');
  });
  host['config.get'] = async () => ({ provider: 'google', googleApiKey: 'k' });
  const result = await translate(enso, 'Hello', undefined, FAST);
  assert.equal(result.text, '回退译文');
  assert.match(result.warning, /Google 翻译响应超时，请稍后再试/);
  assert.deepEqual(calls, [
    'https://translation.googleapis.com/language/translate/v2',
    'https://index-translate.bilibili.com/v1/chat/completions',
  ]);
});

test('Google 并发排队的时间计入总量预算，排到后超时仍能回退默认接口', async () => {
  const calls = [];
  const { enso, host } = await fakeEnso(async (url) => {
    calls.push(url);
    if (url.startsWith('https://translation.googleapis.com/')) return new Promise(() => {});
    return okBody('回退译文');
  });
  host['config.get'] = async () => ({ provider: 'google', googleApiKey: 'k' });
  const timing = { timeoutMs: 1000, delays: [1], deadlineMs: 300 };
  const results = await Promise.all(
    ['a', 'b', 'c'].map((text) => translate(enso, text, undefined, timing)),
  );
  assert.equal(calls.filter((url) => url.startsWith('https://translation.googleapis.com/')).length, 2);
  for (const result of results) {
    assert.equal(result.text, '回退译文');
    assert.match(result.warning, /Google 翻译响应超时，请稍后再试/);
    assert.match(result.warning, /已回退默认 B 站翻译/);
  }
});

test('回退默认也失败时抛出包含两边原因的错误', async () => {
  const { enso, host } = await fakeEnso(async (url) => {
    if (url.startsWith('https://translation.googleapis.com/')) return { status: 401, headers: {}, body: '' };
    return { status: 503, headers: {}, body: '' };
  });
  host['config.get'] = async () => ({ provider: 'google', googleApiKey: 'k' });
  await assert.rejects(translate(enso, 'Hello', undefined, FAST), (error) => {
    assert.match(error.message, /^Google 翻译失败：Google 翻译 API Key 无效或已过期/);
    assert.match(error.message, /回退默认 B 站翻译也失败：翻译服务暂时不可用（HTTP 503）/);
    return true;
  });
});

test('Google 响应解析失败时回退默认并提示', async () => {
  const cases = [
    ['not json', /翻译响应无法解析/],
    [JSON.stringify({ data: {} }), /翻译响应缺少内容/],
    [JSON.stringify({ data: { translations: [{ translatedText: '   ' }] } }), /翻译结果为空/],
  ];
  for (const [body, pattern] of cases) {
    const { enso, host } = await fakeEnso(async (url) => {
      if (url.startsWith('https://translation.googleapis.com/')) return { status: 200, headers: {}, body };
      return okBody('回退译文');
    });
    host['config.get'] = async () => ({ provider: 'google', googleApiKey: 'k' });
    const result = await translate(enso, 'Hello', undefined, FAST);
    assert.equal(result.text, '回退译文');
    assert.match(result.warning, pattern);
    assert.match(result.warning, /已回退默认 B 站翻译/);
  }
});

test('Google 批量翻译按段数和字符数分批并保持顺序', async () => {
  const calls = [];
  const { enso, host } = await fakeEnso(async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.q);
    return googleOk(body.q.map((text) => `译:${text}`));
  });
  host['config.get'] = async () => ({ provider: 'google', googleApiKey: 'k' });
  const texts = Array.from({ length: 129 }, (_, i) => `t${i}`);
  const result = await translateBatch(enso, texts, '中文');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].length, 128);
  assert.equal(calls[1].length, 1);
  assert.equal(result.texts.length, 129);
  assert.equal(result.texts[0], '译:t0');
  assert.equal(result.texts[128], '译:t128');

  calls.length = 0;
  const long = await translateBatch(enso, ['a'.repeat(3000), 'b'.repeat(3000), 'c'.repeat(3000)], '中文');
  assert.equal(calls.length, 3);
  assert.equal(long.texts.length, 3);
});

test('Azure 批量翻译按顺序返回，并使用 to 语言代码', async () => {
  const calls = [];
  const { enso, host } = await fakeEnso(async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    return azureOk(body.map((item) => `译:${item.Text}`));
  });
  host['config.get'] = async () => ({ provider: 'azure', azureApiKey: 'k', azureRegion: 'eastasia' });
  const result = await translateBatch(enso, ['one', 'two'], '英文');
  assert.deepEqual(result.texts, ['译:one', '译:two']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=en');
  assert.deepEqual(calls[0].body, [{ Text: 'one' }, { Text: 'two' }]);
});

test('批量翻译失败时整体回退默认接口并提示', async () => {
  const calls = [];
  const { enso, host } = await fakeEnso(async (url) => {
    calls.push(url);
    if (url.startsWith('https://translation.googleapis.com/')) return { status: 401, headers: {}, body: '' };
    return okBody('回退');
  });
  host['config.get'] = async () => ({ provider: 'google', googleApiKey: 'k' });
  const result = await translateBatch(enso, ['a', 'b'], '中文', FAST);
  assert.deepEqual(result.texts, ['回退', '回退']);
  assert.match(result.warning, /已回退默认 B 站翻译/);
  assert.equal(calls.filter((url) => url.startsWith('https://translation.googleapis.com/')).length, 1);
  assert.equal(calls.filter((url) => url.startsWith('https://index-translate.bilibili.com/')).length, 2);
});

test('默认 B 站行为不变，配置了 Key 也不走 Google', async () => {
  const calls = [];
  const { handlers, host } = await fakeEnso(async (url, init) => {
    calls.push({ url, init });
    return okBody('默认译文');
  });
  host['config.get'] = async () => ({
    provider: 'B 站 Index-Translate（默认）',
    googleApiKey: 'k',
    azureApiKey: 'a',
    azureRegion: 'eastasia',
  });
  const result = await handlers.translate({ text: 'Hello' });
  assert.deepEqual(result, { text: '默认译文' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://index-translate.bilibili.com/v1/chat/completions');
});

test('Google 400 API Key 无效提示', async () => {
  const { handlers, host } = await fakeEnso(async (url) => {
    if (url.startsWith('https://translation.googleapis.com/'))
      return {
        status: 400,
        headers: {},
        body: JSON.stringify({ error: { errors: [{ reason: 'apiKeyInvalid' }], message: 'API key not valid' } }),
      };
    return okBody('回退');
  });
  host['config.get'] = async () => ({ provider: 'google', googleApiKey: 'bad-key' });
  const result = await handlers.translate({ text: 'Hello' });
  assert.match(result.warning, /Google 翻译 API Key 无效，请检查插件设置/);
  assert.equal(result.text, '回退');
});

test('Azure 401 / 403 给出中文原因并回退', async () => {
  for (const [status, pattern] of [
    [401, /Azure 翻译 API Key 无效或已过期/],
    [403, /Azure 翻译拒绝访问（HTTP 403），请检查 API Key 与区域（Region）是否正确/],
  ]) {
    const calls = [];
    const { handlers, host } = await fakeEnso(async (url) => {
      calls.push(url);
      if (url.startsWith('https://api.cognitive.microsofttranslator.com/')) return { status, headers: {}, body: '' };
      return okBody('回退');
    });
    host['config.get'] = async () => ({ provider: 'azure', azureApiKey: 'az-key', azureRegion: 'eastasia' });
    const result = await handlers.translate({ text: 'Hello' });
    assert.equal(result.text, '回退');
    assert.match(result.warning, pattern);
    assert.equal(calls.length, 2);
  }
});

test('Azure 5xx / 429 自动重试，成功时不回退；持续失败时回退并提示', async () => {
  let calls = 0;
  const retry = await fakeEnso(async (url) => {
    calls += 1;
    if (url.startsWith('https://api.cognitive.microsofttranslator.com/')) {
      if (calls === 1) return { status: 503, headers: {}, body: '' };
      if (calls === 2) return { status: 429, headers: { 'retry-after': '0' }, body: '' };
      return azureOk(['译文']);
    }
    return okBody('回退');
  });
  retry.host['config.get'] = async () => ({ provider: 'azure', azureApiKey: 'az-key', azureRegion: 'eastasia' });
  assert.deepEqual(await translate(retry.enso, 'Hello', undefined, FAST), { text: '译文' });
  assert.equal(calls, 3);

  const fallbackCalls = [];
  const down = await fakeEnso(async (url) => {
    fallbackCalls.push(url);
    if (url.startsWith('https://api.cognitive.microsofttranslator.com/')) return { status: 502, headers: {}, body: '' };
    return okBody('回退译文');
  });
  down.host['config.get'] = async () => ({ provider: 'azure', azureApiKey: 'az-key', azureRegion: 'eastasia' });
  const result = await translate(down.enso, 'Hello', undefined, FAST);
  assert.equal(result.text, '回退译文');
  assert.match(result.warning, /Azure 翻译服务暂时不可用（HTTP 502）/);
  assert.match(result.warning, /已回退默认 B 站翻译/);
  assert.equal(fallbackCalls.filter((url) => url.startsWith('https://api.cognitive.microsofttranslator.com/')).length, 3);
});

test('Azure 批量翻译按 100 段与 50000 字符分批并保持顺序', async () => {
  const calls = [];
  const { enso, host } = await fakeEnso(async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.map((item) => item.Text));
    return azureOk(body.map((item) => `译:${item.Text}`));
  });
  host['config.get'] = async () => ({ provider: 'azure', azureApiKey: 'az-key', azureRegion: 'eastasia' });
  const texts = Array.from({ length: 101 }, (_, i) => `t${i}`);
  const result = await translateBatch(enso, texts, '中文');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].length, 100);
  assert.equal(calls[1].length, 1);
  assert.equal(result.texts.length, 101);
  assert.equal(result.texts[0], '译:t0');
  assert.equal(result.texts[100], '译:t100');

  calls.length = 0;
  const long = await translateBatch(enso, ['a'.repeat(30000), 'b'.repeat(30000)], '中文');
  assert.equal(calls.length, 2);
  assert.equal(long.texts.length, 2);
});

test('单段超长文本单独发送，不拆段也不丢原文', async () => {
  const calls = [];
  const { enso, host } = await fakeEnso(async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.q);
    return googleOk(body.q.map((text) => `译:${text.length}`));
  });
  host['config.get'] = async () => ({ provider: 'google', googleApiKey: 'k' });
  const result = await translateBatch(enso, ['x'.repeat(6000)], '中文');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['x'.repeat(6000)]);
  assert.deepEqual(result.texts, ['译:6000']);
});

test('translateBatch 拒绝空数组、空白段和非字符串，不发请求', async () => {
  const calls = [];
  const { enso, host } = await fakeEnso(async () => {
    calls.push(1);
    return okBody('不该到这');
  });
  host['config.get'] = async () => ({ provider: 'google', googleApiKey: 'k' });
  for (const texts of [[], ['a', ''], ['a', '   '], ['a', 1], 'not-array']) {
    await assert.rejects(translateBatch(enso, texts, '中文'), { message: '没有可翻译的文本' });
  }
  assert.equal(calls.length, 0);
});
