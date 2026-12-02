import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, before, describe, it } from 'node:test';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const viewDir = join(repo, 'packages/enso.genui');
const CATALOG = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json';
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";

const chromePath = findChrome();

describe('enso.genui view', { timeout: 180_000, skip: chromePath ? false : '没有可用的 Chrome（设置 CHROME_PATH，或安装 Google Chrome / chromium）' }, () => {
  /** @type {Cdp | null} */
  let cdp = null;

  before(async () => {
    cdp = await Cdp.launch(chromePath);
  });

  after(async () => {
    await cdp?.close();
  });

  it('危险文本不会执行，挂载后也不提交', async () => {
    const xss = '<script>window.__xss=1</script>';
    const img = '<img src=x onerror=window.__xss=1>';
    const link = '[x](javascript:window.__xss=1)';
    const mdImg = `**${img}**`;
    const bound = 'javascript:window.__xss=1';
    await cdp.open(page([form({
      id: 'f_xss',
      title: '危险文本',
      surfaceId: 's_xss',
      dataModel: { bound, field: xss, pick: [] },
      components: [
        { id: 'root', component: 'Column', children: ['t1', 't2', 't3', 'bound', 'field', 'pick', 'btn'] },
        { id: 't1', component: 'Text', text: link },
        { id: 't2', component: 'Text', text: mdImg },
        { id: 't3', component: 'Text', text: xss },
        { id: 'bound', component: 'Text', text: { '@path': '/bound' } },
        { id: 'field', component: 'TextField', label: img, value: { '@path': '/field' } },
        { id: 'pick', component: 'ChoicePicker', label: '选项', options: [{ label: img, value: 'x' }], value: { '@path': '/pick' } },
        { id: 'blabel', component: 'Text', text: xss },
        { id: 'btn', component: 'Button', child: 'blabel', action: { event: { name: 'should-not-fire', context: {} } } },
      ],
    })]));
    const report = await cdp.eval(`(async () => {
      await new Promise((r) => setTimeout(r, 400));
      return {
        xss: window.__xss ?? null,
        csp: window.__csp,
        bad: window.__bad(),
        text: window.__text(document.getElementById('forms')),
        submits: window.__calls.filter((call) => call.method === 'submit'),
        slider: customElements.get('a2ui-slider') ? 'defined' : 'absent',
      };
    })()`);
    assert.equal(report.xss, null, 'payload executed');
    assert.deepEqual(report.csp, [], `CSP violations: ${JSON.stringify(report.csp)}`);
    assert.deepEqual(report.bad, [], `injected nodes: ${JSON.stringify(report.bad)}`);
    assert.deepEqual(report.submits, []);
    assert.equal(report.slider, 'absent');
    for (const literal of [link, mdImg, xss, img, bound]) {
      assert.ok(report.text.includes(literal), `missing literal ${literal}`);
    }
  });

  it('填写并点击只产生一次 submit', async () => {
    await cdp.open(page([leaveForm('f_leave', 's_leave')]));
    const report = await cdp.eval(`(async () => {
      const field = window.__deep('a2ui-basic-textfield input')[0];
      const box = window.__deep('a2ui-checkbox input')[0];
      const tea = window.__deep('a2ui-choicepicker input[value="tea"]')[0];
      const button = window.__deep('a2ui-basic-button button')[0];
      if (!field || !box || !tea || !button) {
        return { missing: { field: !field, box: !box, tea: !tea, button: !button }, text: window.__text(document.body) };
      }
      field.focus();
      field.value = '明天下午';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      box.click();
      tea.click();
      await new Promise((r) => setTimeout(r, 50));
      button.click();
      const start = Date.now();
      while (window.__calls.filter((call) => call.method === 'submit').length < 1) {
        if (Date.now() - start > 3000) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 250));
      return {
        submits: window.__calls.filter((call) => call.method === 'submit'),
        csp: window.__csp,
      };
    })()`);
    assert.equal(report.missing, undefined, JSON.stringify(report));
    assert.equal(report.submits.length, 1, JSON.stringify(report.submits));
    assert.deepEqual(report.submits[0].args, {
      formId: 'f_leave',
      action: 'submit_leave',
      sourceComponentId: 'go',
      context: { from: 'leave' },
      dataModel: { note: '明天下午', ok: true, drink: ['tea'] },
    });
    assert.deepEqual(report.csp, []);
  });

  it('提交失败时显示错误并允许重试', async () => {
    await cdp.open(page([leaveForm('f_retry', 's_retry')]));
    const report = await cdp.eval(`(async () => {
      let fails = 1;
      window.__handle = {
        submit() {
          if (fails > 0) {
            fails -= 1;
            return Promise.reject(new Error('提交失败'));
          }
          return { ok: true };
        },
      };
      const clickSubmit = () => window.__deep('a2ui-basic-button button')[0].click();
      clickSubmit();
      const start = Date.now();
      while (!document.querySelector('.form-error')?.textContent?.includes('提交失败')) {
        if (Date.now() - start > 3000) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const error = document.querySelector('.form-error')?.textContent || '';
      clickSubmit();
      while (window.__calls.filter((call) => call.method === 'submit').length < 2) {
        if (Date.now() - start > 4000) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 100));
      return {
        error,
        submits: window.__calls.filter((call) => call.method === 'submit').length,
        busy: document.querySelector('.form')?.classList.contains('busy') ?? null,
      };
    })()`);
    assert.match(report.error, /提交失败/);
    assert.equal(report.submits, 2);
  });

  it('成功提交且没有 form.closed 时表单消失', async () => {
    await cdp.open(page([
      leaveForm('f_done', 's_done'),
      form({
        id: 'f_skip',
        title: '可忽略',
        surfaceId: 's_skip',
        components: [{ id: 'root', component: 'Text', text: '忽略我' }],
      }),
    ]));
    const report = await cdp.eval(`(async () => {
      const button = window.__deep('[data-id="f_done"] a2ui-basic-button button')[0];
      const dismiss = document.querySelector('[data-id="f_skip"] .form-head button');
      if (!button || !dismiss) {
        return { missing: { button: !button, dismiss: !dismiss } };
      }
      button.click();
      const start = Date.now();
      while (document.querySelector('[data-id="f_done"]')) {
        if (Date.now() - start > 3000) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      dismiss.click();
      while (document.querySelector('[data-id="f_skip"]')) {
        if (Date.now() - start > 4000) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      window.__emit('form.shown', {
        form: {
          id: 'f_done',
          title: '外出',
          createdAt: '2026-04-12T00:00:00.000Z',
          messages: [{
            version: '1.0',
            createSurface: {
              surfaceId: 's_done_again',
              catalogId: ${JSON.stringify(CATALOG)},
              components: [{ id: 'root', component: 'Text', text: '不该回来' }],
            },
          }],
        },
      });
      await new Promise((r) => setTimeout(r, 50));
      return {
        ids: [...document.querySelectorAll('.form')].map((el) => el.dataset.id),
        submits: window.__calls.filter((call) => call.method === 'submit').length,
        dismisses: window.__calls.filter((call) => call.method === 'dismiss').length,
      };
    })()`);
    assert.equal(report.missing, undefined, JSON.stringify(report));
    assert.deepEqual(report.ids, []);
    assert.equal(report.submits, 1);
    assert.equal(report.dismisses, 1);
  });

  it('Slider 不渲染，openUrl 不会打开任何地址', async () => {
    await cdp.open(page([
      form({
        id: 'f_slider',
        title: '音量',
        surfaceId: 's_slider',
        components: [
          { id: 'root', component: 'Column', children: ['label', 'slider'] },
          { id: 'label', component: 'Text', text: '音量' },
          { id: 'slider', component: 'Slider', label: '音量', max: 10, value: 1 },
        ],
      }),
      form({
        id: 'f_open',
        title: '外链',
        surfaceId: 's_open',
        components: [
          { id: 'root', component: 'Column', children: ['open'] },
          { id: 'olabel', component: 'Text', text: '打开' },
          {
            id: 'open',
            component: 'Button',
            child: 'olabel',
            action: { functionCall: { '@call': 'openUrl', args: { url: 'https://example.com/docs' } } },
          },
        ],
      }),
    ]));
    const report = await cdp.eval(`(async () => {
      const button = window.__deep('#forms [data-id="f_open"] a2ui-basic-button button')[0]
        || window.__deep('a2ui-basic-button button')[0];
      if (button) button.click();
      await new Promise((r) => setTimeout(r, 300));
      return {
        slider: window.__deep('a2ui-slider').length,
        range: window.__deep('input[type="range"]').length,
        defined: customElements.get('a2ui-slider') ? 'defined' : 'absent',
        opened: window.__opened,
        submits: window.__calls.filter((call) => call.method === 'submit'),
        csp: window.__csp,
      };
    })()`);
    assert.equal(report.slider, 0);
    assert.equal(report.range, 0);
    assert.equal(report.defined, 'absent');
    assert.deepEqual(report.opened, []);
    assert.deepEqual(report.submits, []);
    assert.deepEqual(report.csp, []);
  });

  it('多表单去重、替换、忽略，空列表有空态', async () => {
    await cdp.open(page([]));
    const report = await cdp.eval(`(async () => {
      const emptyAtStart = document.getElementById('empty')?.hidden === false
        && document.getElementById('empty').textContent.includes('没有待处理的表单');
      const sample = (id, title) => ({
        id,
        title,
        createdAt: '2026-04-12T00:00:00.000Z',
        messages: [{
          version: '1.0',
          createSurface: {
            surfaceId: 's_' + id,
            catalogId: ${JSON.stringify(CATALOG)},
            components: [{ id: 'root', component: 'Text', text: title }],
          },
        }],
      });
      window.__emit('form.shown', { form: sample('f_a', '甲') });
      window.__emit('form.shown', { form: sample('f_b', '乙') });
      window.__emit('form.shown', { form: sample('f_a', '甲') });
      const afterDedupe = [...document.querySelectorAll('.form')].map((el) => el.dataset.id);
      window.__emit('form.shown', { form: sample('f_c', '丙'), replaces: 'f_a' });
      const afterReplace = [...document.querySelectorAll('.form')].map((el) => el.dataset.id);
      document.querySelector('[data-id="f_b"] button').click();
      const dismissed = window.__calls.filter((call) => call.method === 'dismiss').map((call) => call.args);
      window.__emit('form.closed', { formId: 'f_b', status: 'dismissed' });
      const afterClose = [...document.querySelectorAll('.form')].map((el) => el.dataset.id);
      return { emptyAtStart, afterDedupe, afterReplace, dismissed, afterClose };
    })()`);
    assert.equal(report.emptyAtStart, true);
    assert.deepEqual(report.afterDedupe, ['f_a', 'f_b']);
    assert.deepEqual(report.afterReplace, ['f_b', 'f_c']);
    assert.deepEqual(report.dismissed, [{ formId: 'f_b' }]);
    assert.deepEqual(report.afterClose, ['f_c']);
  });

  it('秘书会话走确认条，取消和拒绝都不改走 submit', async () => {
    const host = {
      session: { sessionId: 'sec', projectId: 'proj', kind: 'secretary' },
      submitAsOwner: true,
    };
    await cdp.open(page([leaveForm('f_own', 's_own')], 'light', host));
    const sent = await cdp.eval(`(async () => {
      window.__handle = {
        prepare(args) {
          return {
            summary: '提交表单「外出」：点了「提交」',
            payload: {
              formId: args.formId,
              title: '外出',
              button: '提交',
              action: args.action,
              context: args.context,
              data: args.dataModel,
            },
          };
        },
      };
      const button = window.__deep('[data-id="f_own"] a2ui-basic-button button')[0];
      if (!button) return { missing: true };
      button.click();
      const start = Date.now();
      while (document.querySelector('[data-id="f_own"]')) {
        if (Date.now() - start > 3000) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      return {
        methods: window.__calls.map((call) => call.method).filter((method) => method !== 'forms'),
        prepare: window.__calls.find((call) => call.method === 'prepare')?.args,
        mark: window.__calls.find((call) => call.method === 'markSubmitted')?.args,
        owner: window.__owner,
        gone: !document.querySelector('[data-id="f_own"]'),
      };
    })()`);
    assert.equal(sent.missing, undefined, JSON.stringify(sent));
    assert.deepEqual(sent.methods, ['prepare', 'markSubmitted']);
    assert.equal(sent.prepare.sourceComponentId, 'go');
    assert.equal(sent.prepare.action, 'submit_leave');
    assert.deepEqual(sent.prepare.context, { from: 'leave' });
    assert.deepEqual(sent.prepare.dataModel, { note: '', ok: false, drink: [] });
    assert.deepEqual(sent.mark, sent.prepare);
    assert.deepEqual(sent.owner, [{
      formId: 'f_own',
      summary: '提交表单「外出」：点了「提交」',
      payload: {
        formId: 'f_own',
        title: '外出',
        button: '提交',
        action: 'submit_leave',
        context: { from: 'leave' },
        data: { note: '', ok: false, drink: [] },
      },
    }]);
    assert.equal(sent.gone, true);

    await cdp.open(page([leaveForm('f_cancel', 's_cancel')], 'light', host));
    const cancelled = await cdp.eval(`(async () => {
      window.__ownerResult = { sent: false };
      window.__handle = { prepare() { return { summary: '摘要', payload: { n: 1 } }; } };
      window.__deep('[data-id="f_cancel"] a2ui-basic-button button')[0].click();
      const start = Date.now();
      while (!document.querySelector('.form-note')?.textContent?.includes('已取消，表单仍未提交')) {
        if (Date.now() - start > 3000) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const note = document.querySelector('.form-note')?.textContent || '';
      const still = Boolean(document.querySelector('[data-id="f_cancel"]'));
      window.__ownerResult = { sent: true };
      window.__deep('[data-id="f_cancel"] a2ui-basic-button button')[0].click();
      while (document.querySelector('[data-id="f_cancel"]')) {
        if (Date.now() - start > 4000) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      return {
        note,
        still,
        methods: window.__calls.map((call) => call.method).filter((method) => method !== 'forms'),
        gone: !document.querySelector('[data-id="f_cancel"]'),
      };
    })()`);
    assert.match(cancelled.note, /已取消，表单仍未提交/);
    assert.equal(cancelled.still, true);
    assert.deepEqual(cancelled.methods, ['prepare', 'prepare', 'markSubmitted']);
    assert.equal(cancelled.gone, true);

    await cdp.open(page([leaveForm('f_reject', 's_reject')], 'light', host));
    const rejected = await cdp.eval(`(async () => {
      window.__ownerResult = { error: '秘书未勾选此插件' };
      window.__handle = { prepare() { return { summary: '摘要', payload: { n: 1 } }; } };
      window.__deep('[data-id="f_reject"] a2ui-basic-button button')[0].click();
      const start = Date.now();
      while (!document.querySelector('.form-error')?.textContent?.includes('秘书未勾选此插件')) {
        if (Date.now() - start > 3000) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      return {
        error: document.querySelector('.form-error')?.textContent || '',
        methods: window.__calls.map((call) => call.method).filter((method) => method !== 'forms'),
        owner: window.__owner.length,
        shown: Boolean(document.querySelector('[data-id="f_reject"]')),
        busy: document.querySelector('.form')?.classList.contains('busy') ?? null,
      };
    })()`);
    assert.match(rejected.error, /秘书未勾选此插件/);
    assert.deepEqual(rejected.methods, ['prepare']);
    assert.equal(rejected.owner, 1);
    assert.equal(rejected.shown, true);
    assert.equal(rejected.busy, false);

    await cdp.open(page([leaveForm('f_mark', 's_mark')], 'light', host));
    const markFailed = await cdp.eval(`(async () => {
      window.__handle = {
        prepare() { return { summary: '摘要', payload: { n: 1 } }; },
        markSubmitted() { return Promise.reject(new Error('磁盘失败')); },
      };
      window.__deep('[data-id="f_mark"] a2ui-basic-button button')[0].click();
      const start = Date.now();
      while (!document.querySelector('.form-error')?.textContent?.includes('已发送给秘书，但标记表单失败')) {
        if (Date.now() - start > 3000) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      return {
        error: document.querySelector('.form-error')?.textContent || '',
        methods: window.__calls.map((call) => call.method).filter((method) => method !== 'forms'),
        shown: Boolean(document.querySelector('[data-id="f_mark"]')),
      };
    })()`);
    assert.match(markFailed.error, /已发送给秘书，但标记表单失败：磁盘失败/);
    assert.deepEqual(markFailed.methods, ['prepare', 'markSubmitted']);
    assert.equal(markFailed.shown, true);
  });

  it('发送成功后标记失败只重试标记，不再打开确认条', async () => {
    const host = {
      session: { sessionId: 'sec', projectId: 'proj', kind: 'secretary' },
      submitAsOwner: true,
      storage: {},
    };
    await cdp.open(page([leaveForm('f_once', 's_once')], 'light', host));
    const report = await cdp.eval(`(async () => {
      window.__handle = {
        prepare() { return { summary: '摘要', payload: { n: 1 } }; },
        markSubmitted() {
          window.__markFails = (window.__markFails || 0) + 1;
          if (window.__markFails === 1) return Promise.reject(new Error('磁盘失败'));
          return { ok: true };
        },
      };
      const button = window.__deep('[data-id="f_once"] a2ui-basic-button button')[0];
      if (!button) return { missing: true };
      button.click();
      const start = Date.now();
      while (!document.querySelector('.form-error')?.textContent?.includes('已发送给秘书，但标记表单失败')) {
        if (Date.now() - start > 3000) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const retry = [...document.querySelectorAll('button')].find((el) => el.textContent === '重试标记');
      const dismiss = document.querySelector('[data-id="f_once"] .form-head button');
      const surface = document.querySelector('[data-id="f_once"] .surface');
      const afterFail = {
        error: document.querySelector('.form-error')?.textContent || '',
        retryShown: Boolean(retry && !retry.hidden),
        dismissLocked: !dismiss || dismiss.hidden || dismiss.disabled,
        surfaceBlocked: surface ? getComputedStyle(surface).pointerEvents === 'none' : false,
        stored: window.__storage['genui.sent.f_once'] || null,
        owner: window.__owner.length,
        marks: window.__calls.filter((call) => call.method === 'markSubmitted').length,
      };
      button.click();
      await new Promise((r) => setTimeout(r, 80));
      const afterClick = {
        owner: window.__owner.length,
        submit: window.__calls.filter((call) => call.method === 'submit').length,
        prepare: window.__calls.filter((call) => call.method === 'prepare').length,
        marks: window.__calls.filter((call) => call.method === 'markSubmitted').length,
      };
      if (!retry) return { afterFail, afterClick, missingRetry: true };
      retry.click();
      while (document.querySelector('[data-id="f_once"]')) {
        if (Date.now() - start > 4000) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      return {
        afterFail,
        afterClick,
        gone: !document.querySelector('[data-id="f_once"]'),
        storedAfter: window.__storage['genui.sent.f_once'] ?? null,
        marks: window.__calls.filter((call) => call.method === 'markSubmitted').map((call) => call.args),
        methods: window.__calls.map((call) => call.method).filter((method) => method !== 'forms'),
      };
    })()`);
    assert.equal(report.missing, undefined, JSON.stringify(report));
    assert.equal(report.missingRetry, undefined, JSON.stringify(report));
    assert.match(report.afterFail.error, /已发送给秘书，但标记表单失败：磁盘失败/);
    assert.equal(report.afterFail.retryShown, true);
    assert.equal(report.afterFail.dismissLocked, true);
    assert.equal(report.afterFail.surfaceBlocked, true);
    assert.equal(report.afterFail.owner, 1);
    assert.equal(report.afterFail.marks, 1);
    const stored = JSON.parse(report.afterFail.stored);
    assert.equal(stored.formId, 'f_once');
    assert.equal(stored.action, 'submit_leave');
    assert.deepEqual(report.marks[0], stored);
    assert.equal(report.afterClick.owner, 1);
    assert.equal(report.afterClick.submit, 0);
    assert.equal(report.afterClick.prepare, 1);
    assert.equal(report.afterClick.marks, 1);
    assert.equal(report.gone, true);
    assert.equal(report.storedAfter, null);
    assert.deepEqual(report.methods, ['prepare', 'markSubmitted', 'markSubmitted']);
  });

  it('重载后用已保存的发送参数补标记，不再打开确认条', async () => {
    const sent = {
      formId: 'f_boot',
      action: 'submit_leave',
      sourceComponentId: 'go',
      context: { from: 'leave' },
      dataModel: { note: '', ok: false, drink: [] },
    };
    await cdp.open(page([leaveForm('f_boot', 's_boot')], 'light', {
      session: { sessionId: 'sec', projectId: 'proj', kind: 'secretary' },
      submitAsOwner: true,
      storage: { 'genui.sent.f_boot': JSON.stringify(sent) },
    }));
    const report = await cdp.eval(`(async () => {
      const start = Date.now();
      while (document.querySelector('[data-id="f_boot"]') || window.__storage['genui.sent.f_boot']) {
        if (Date.now() - start > 3000) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      return {
        methods: window.__calls.map((call) => call.method).filter((method) => method !== 'forms'),
        mark: window.__calls.find((call) => call.method === 'markSubmitted')?.args,
        owner: window.__owner.length,
        gone: !document.querySelector('[data-id="f_boot"]'),
        stored: window.__storage['genui.sent.f_boot'] ?? null,
      };
    })()`);
    assert.deepEqual(report.methods, ['markSubmitted']);
    assert.deepEqual(report.mark, sent);
    assert.equal(report.owner, 0);
    assert.equal(report.gone, true);
    assert.equal(report.stored, null);

    await cdp.open(page([], 'light', {
      session: { sessionId: 'sec', projectId: 'proj', kind: 'secretary' },
      submitAsOwner: true,
      storage: {
        'genui.sent.f_old': JSON.stringify(sent),
        'genui.sent.f_bye': JSON.stringify({ ...sent, formId: 'f_bye' }),
      },
    }));
    const cleared = await cdp.eval(`(async () => {
      window.__emit('form.shown', {
        replaces: 'f_old',
        form: {
          id: 'f_new',
          title: '新的',
          createdAt: '2026-04-12T00:00:00.000Z',
          messages: [{
            version: '1.0',
            createSurface: {
              surfaceId: 's_new',
              catalogId: ${JSON.stringify(CATALOG)},
              components: [{ id: 'root', component: 'Text', text: '新的' }],
            },
          }],
        },
      });
      window.__emit('form.closed', { formId: 'f_bye', status: 'submitted' });
      await new Promise((r) => setTimeout(r, 30));
      return {
        old: window.__storage['genui.sent.f_old'] ?? null,
        bye: window.__storage['genui.sent.f_bye'] ?? null,
        methods: window.__calls.map((call) => call.method).filter((method) => method !== 'forms'),
        owner: window.__owner.length,
      };
    })()`);
    assert.equal(cleared.old, null);
    assert.equal(cleared.bye, null);
    assert.deepEqual(cleared.methods, []);
    assert.equal(cleared.owner, 0);
  });

  it('点击时才读取会话，非秘书路径只调用 submit', async () => {
    await cdp.open(page([leaveForm('f_late', 's_late')], 'light', {
      session: { sessionId: 'sec', projectId: 'proj', kind: 'normal' },
      submitAsOwner: true,
    }));
    const upgraded = await cdp.eval(`(async () => {
      window.enso.session = { sessionId: 'sec', projectId: 'proj', kind: 'secretary' };
      window.__handle = { prepare() { return { summary: '摘要', payload: { n: 1 } }; } };
      window.__deep('a2ui-basic-button button')[0].click();
      const start = Date.now();
      while (!window.__calls.some((call) => call.method === 'markSubmitted')) {
        if (Date.now() - start > 3000) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      return { methods: window.__calls.map((call) => call.method).filter((method) => method !== 'forms'), owner: window.__owner.length };
    })()`);
    assert.deepEqual(upgraded.methods, ['prepare', 'markSubmitted']);
    assert.equal(upgraded.owner, 1);

    const cases = [
      ['normal', 'f_normal', 's_normal', { session: { sessionId: 'sec', projectId: 'proj', kind: 'normal' }, submitAsOwner: true }],
      ['null', 'f_null', 's_null', { session: null, submitAsOwner: true }],
      ['nokind', 'f_nokind', 's_nokind', { session: { sessionId: 'sec', projectId: 'proj' }, submitAsOwner: true }],
      ['nofn', 'f_nofn', 's_nofn', { session: { sessionId: 'sec', projectId: 'proj', kind: 'secretary' }, submitAsOwner: false }],
    ];
    for (const [name, id, surfaceId, host] of cases) {
      await cdp.open(page([leaveForm(id, surfaceId)], 'light', host));
      const report = await cdp.eval(`(async () => {
        const button = window.__deep('[data-id="${id}"] a2ui-basic-button button')[0];
        if (!button) return { missing: true };
        button.click();
        const start = Date.now();
        while (document.querySelector('[data-id="${id}"]')) {
          if (Date.now() - start > 3000) break;
          await new Promise((r) => setTimeout(r, 20));
        }
        const submit = window.__calls.find((call) => call.method === 'submit');
        return {
          methods: window.__calls.map((call) => call.method).filter((method) => method !== 'forms'),
          sourceComponentId: submit?.args?.sourceComponentId,
          owner: window.__owner.length,
          gone: !document.querySelector('[data-id="${id}"]'),
        };
      })()`);
      assert.equal(report.missing, undefined, name);
      assert.deepEqual(report.methods, ['submit'], name);
      assert.equal(report.sourceComponentId, 'go', name);
      assert.equal(report.owner, 0, name);
      assert.equal(report.gone, true, name);
    }

    await cdp.open(page([leaveForm('f_drop', 's_drop')], 'light', {
      session: { sessionId: 'sec', projectId: 'proj', kind: 'secretary' },
      submitAsOwner: true,
    }));
    const dropped = await cdp.eval(`(async () => {
      delete window.enso.submitAsOwner;
      window.__deep('a2ui-basic-button button')[0].click();
      const start = Date.now();
      while (document.querySelector('[data-id="f_drop"]')) {
        if (Date.now() - start > 3000) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      return {
        methods: window.__calls.map((call) => call.method).filter((method) => method !== 'forms'),
        owner: window.__owner.length,
      };
    })()`);
    assert.deepEqual(dropped.methods, ['submit']);
    assert.equal(dropped.owner, 0);
  });

  it('明暗主题截图', {
    skip: process.env.GENUI_SCREENSHOT_DIR ? false : '未设置 GENUI_SCREENSHOT_DIR',
  }, async () => {
    const dir = process.env.GENUI_SCREENSHOT_DIR;
    mkdirSync(dir, { recursive: true });
    await cdp.open(page([shotForm()], 'light'));
    await cdp.eval(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    const light = await cdp.screenshot(join(dir, 'genui-view-light.png'));
    await cdp.eval(`(async () => {
      window.__setTheme('dark');
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return document.documentElement.dataset.theme;
    })()`);
    const dark = await cdp.screenshot(join(dir, 'genui-view-dark.png'));
    assert.ok(light.length > 8000, `light screenshot too small: ${light.length}`);
    assert.ok(dark.length > 8000, `dark screenshot too small: ${dark.length}`);
    assert.notEqual(Buffer.compare(light, dark), 0);
  });
});

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    const found = spawnSync('which', [name], { encoding: 'utf8' });
    const path = found.stdout?.trim();
    if (found.status === 0 && path) return path;
  }
  return null;
}

function form({ id, title, surfaceId, components, dataModel }) {
  return {
    id,
    title,
    createdAt: '2026-04-12T00:00:00.000Z',
    messages: [{
      version: '1.0',
      createSurface: {
        surfaceId,
        catalogId: CATALOG,
        ...(dataModel ? { dataModel } : {}),
        components,
      },
    }],
  };
}

function leaveForm(id, surfaceId) {
  return form({
    id,
    title: '外出',
    surfaceId,
    dataModel: { note: '', ok: false, drink: [] },
    components: [
      { id: 'root', component: 'Column', children: ['note', 'ok', 'drink', 'go'] },
      { id: 'note', component: 'TextField', label: '备注', value: { '@path': '/note' } },
      { id: 'ok', component: 'CheckBox', label: '确认', value: { '@path': '/ok' } },
      {
        id: 'drink',
        component: 'ChoicePicker',
        label: '饮品',
        variant: 'mutuallyExclusive',
        options: [
          { label: '茶', value: 'tea' },
          { label: '咖啡', value: 'coffee' },
        ],
        value: { '@path': '/drink' },
      },
      { id: 'glabel', component: 'Text', text: '提交' },
      {
        id: 'go',
        component: 'Button',
        child: 'glabel',
        variant: 'primary',
        action: { event: { name: 'submit_leave', context: { from: 'leave' } } },
      },
    ],
  });
}

function shotForm() {
  return form({
    id: 'f_shot',
    title: '请假申请',
    surfaceId: 's_shot',
    dataModel: { kind: ['annual'], reason: '家里有事，需要回一趟', ok: true },
    components: [
      { id: 'root', component: 'Card', child: 'body' },
      { id: 'body', component: 'Column', children: ['title', 'hint', 'kind', 'reason', 'ok', 'rule', 'go'] },
      { id: 'title', component: 'Text', text: '下周三至下周五' },
      { id: 'hint', component: 'Text', text: '共 3 天，回来后补交接。', variant: 'caption' },
      {
        id: 'kind',
        component: 'ChoicePicker',
        label: '类型',
        variant: 'mutuallyExclusive',
        options: [
          { label: '年假', value: 'annual' },
          { label: '事假', value: 'personal' },
        ],
        value: { '@path': '/kind' },
      },
      { id: 'reason', component: 'TextField', label: '事由', value: { '@path': '/reason' } },
      { id: 'ok', component: 'CheckBox', label: '已和主管确认', value: { '@path': '/ok' } },
      { id: 'rule', component: 'Divider' },
      { id: 'glabel', component: 'Text', text: '提交申请' },
      {
        id: 'go',
        component: 'Button',
        child: 'glabel',
        variant: 'primary',
        action: { event: { name: 'submit_leave', context: { kind: 'leave' } } },
      },
    ],
  });
}

function page(forms, theme = 'light', host = {}) {
  return renderPage(forms, theme, host);
}

function renderPage(forms, theme, host) {
  const session = host.session === undefined ? null : host.session;
  const storage = host.storage && typeof host.storage === 'object' ? host.storage : null;
  const ownerHook = host.submitAsOwner ? `
      submitAsOwner(input) {
        window.__owner.push(JSON.parse(JSON.stringify(input)));
        const result = window.__ownerResult;
        if (result && result.error) return Promise.reject(new Error(result.error));
        return Promise.resolve(result);
      },` : '';
  const storageHook = storage ? `
      storage: {
        get(key) {
          return Object.prototype.hasOwnProperty.call(window.__storage, key) ? window.__storage[key] : null;
        },
        set(key, value) {
          window.__storage[key] = String(value);
        },
        remove(key) {
          delete window.__storage[key];
        },
      },` : '';
  const view = readFileSync(join(viewDir, 'view.html'), 'utf8');
  let html = view.replace(/<link\s+rel="stylesheet"\s+href="([^"]+)"\s*\/?>/g, (_tag, href) => {
    const css = readFileSync(join(viewDir, href), 'utf8').replaceAll('</style', '<\\/style');
    return `<style>\n${css}\n</style>`;
  });
  html = html.replace(/<script\s+src="([^"]+)"\s*><\/script>/g, (_tag, src) => {
    const js = readFileSync(join(viewDir, src), 'utf8').replaceAll('</script', '<\\/script');
    return `<script>\n${js}\n</script>`;
  });
  if (/<script\s+src=/.test(html) || /<link\s/.test(html)) {
    throw new Error('view.html still has external script or stylesheet links');
  }
  const stub = `(() => {
    window.__calls = [];
    window.__owner = [];
    window.__ownerResult = { sent: true };
    window.__storage = ${JSON.stringify(storage || {})};
    window.__csp = [];
    window.__opened = [];
    window.__forms = ${JSON.stringify(forms)};
    document.addEventListener('securitypolicyviolation', (event) => {
      window.__csp.push(event.violatedDirective + ' ' + event.blockedURI + ' ' + (event.sample || ''));
    });
    window.open = (url) => {
      window.__opened.push(String(url));
      return null;
    };
    const listeners = {};
    const themeListeners = [];
    window.enso = {
      theme: ${JSON.stringify(theme)},
      session: ${JSON.stringify(session)},
      call(method, args) {
        window.__calls.push({ method, args });
        const handler = window.__handle && window.__handle[method];
        if (typeof handler === 'function') return Promise.resolve().then(() => handler(args));
        if (method === 'forms') return Promise.resolve({ forms: window.__forms });
        return Promise.resolve({ ok: true });
      },${ownerHook}
      ${storageHook}
      on(name, fn) {
        (listeners[name] || (listeners[name] = [])).push(fn);
      },
      onTheme(fn) {
        themeListeners.push(fn);
      },
    };
    window.__emit = (name, data) => {
      for (const fn of listeners[name] || []) fn(data);
    };
    window.__setTheme = (next) => {
      window.enso.theme = next;
      for (const fn of themeListeners) fn(next);
    };
    window.__deep = (selector) => {
      const out = [];
      const visit = (node) => {
        if (!node || !node.querySelectorAll) return;
        out.push(...node.querySelectorAll(selector));
        for (const el of node.querySelectorAll('*')) {
          if (el.shadowRoot) visit(el.shadowRoot);
        }
      };
      visit(document);
      return out;
    };
    window.__text = (node) => {
      let text = '';
      const visit = (current) => {
        if (!current) return;
        if (current.nodeType === 3) text += current.textContent;
        for (const child of current.childNodes || []) visit(child);
        if (current.shadowRoot) visit(current.shadowRoot);
      };
      visit(node);
      return text;
    };
    window.__bad = () => {
      const hits = [];
      const scan = (node) => {
        for (const el of node.querySelectorAll('img, script, a')) {
          if (el.tagName === 'A') {
            const href = el.getAttribute('href') || '';
            if (href.toLowerCase().startsWith('javascript:')) hits.push(href);
          } else {
            hits.push(el.tagName.toLowerCase());
          }
        }
      };
      const visit = (node) => {
        if (!node || !node.querySelectorAll) return;
        for (const el of node.querySelectorAll('*')) {
          if (!el.shadowRoot) continue;
          scan(el.shadowRoot);
          visit(el.shadowRoot);
        }
      };
      visit(document);
      const host = document.getElementById('forms');
      if (host) scan(host);
      return hits;
    };
  })();`.replaceAll('<', '\\u003c');
  const meta = `<meta http-equiv="Content-Security-Policy" content="${CSP}">`;
  html = html.replace('<head>', `<head>${meta}<script>\n${stub}\n</script>`);
  const embedded = JSON.stringify(html).replaceAll('<', '\\u003c');
  return `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#fff"><iframe id="view" sandbox="allow-scripts" style="width:380px;height:720px;border:0;display:block"></iframe><script>document.getElementById('view').srcdoc=${embedded};</script></body></html>`;
}

class Cdp {
  constructor(proc, userData, ws) {
    this.proc = proc;
    this.userData = userData;
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.contexts = new Map();
    this.sessionId = '';
    this.logs = [];
    this.iframeSessions = new Map();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
        return;
      }
      if (message.method === 'Runtime.executionContextCreated') {
        const context = message.params.context;
        context.sessionId = message.sessionId || '';
        context.seenAt = Date.now();
        this.contexts.set(context.id, context);
      } else if (message.method === 'Runtime.executionContextDestroyed') {
        this.contexts.delete(message.params.executionContextId);
      } else if (message.method === 'Runtime.consoleAPICalled') {
        const text = message.params.args?.map((arg) => arg.value ?? arg.description ?? '').join(' ');
        this.logs.push(text);
      } else if (message.method === 'Runtime.exceptionThrown') {
        this.logs.push(message.params.exceptionDetails?.text || 'exception');
      }
    });
  }

  static async launch(path) {
    const userData = await mkdtemp(join(tmpdir(), 'genui-chrome-'));
    const proc = spawn(path, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--remote-debugging-port=0',
      `--user-data-dir=${userData}`,
      '--window-size=380,720',
      'about:blank',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    proc.stdout.on('data', (chunk) => { buf += chunk; });
    proc.stderr.on('data', (chunk) => { buf += chunk; });
    const url = await waitFor(() => {
      const matched = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (matched) return matched[1];
      const portFile = join(userData, 'DevToolsActivePort');
      if (existsSync(portFile)) {
        const [port, endpoint] = readFileSync(portFile, 'utf8').split('\n');
        if (port && endpoint) return `ws://127.0.0.1:${port.trim()}${endpoint.trim()}`;
      }
      if (proc.exitCode != null) throw new Error(`Chrome 退出 ${proc.exitCode}: ${buf}`);
      return null;
    }, 20_000, () => `Chrome 没有打开调试端口: ${buf.slice(-500)}`);
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome 调试连接超时')), 5000);
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('Chrome 调试连接失败')), { once: true });
      ws.addEventListener('open', () => clearTimeout(timer), { once: true });
    });
    const cdp = new Cdp(proc, userData, ws);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    cdp.sessionId = attached.sessionId;
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 380,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false,
    });
    return cdp;
  }

  send(method, params = {}, sessionId = this.sessionId) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 超时 ${method}`));
      }, 20_000);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      const message = { id, method, params };
      if (sessionId && !method.startsWith('Target.')) message.sessionId = sessionId;
      this.ws.send(JSON.stringify(message));
    });
  }

  async open(html) {
    this.logs = [];
    this.iframeSessions.clear();
    const file = join(this.userData, 'harness.html');
    writeFileSync(file, html);
    await this.send('Page.navigate', { url: pathToFileURL(file).href });
    await this.eval(`(async () => {
      const start = Date.now();
      while (document.documentElement.dataset.genui !== 'ready') {
        if (Date.now() - start > 8000) throw new Error('view not ready');
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    })()`);
  }

  async eval(expression) {
    let last = '没有执行上下文';
    const start = Date.now();
    while (Date.now() - start < 8000) {
      const sessionId = await this.iframeSession();
      try {
        const result = await this.send('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        }, sessionId);
        if (result.exceptionDetails) {
          const detail = result.exceptionDetails;
          const text = detail.exception?.description || detail.text || 'evaluate failed';
          throw new Error(`${text}\nlogs: ${this.logs.slice(-12).join('\n')}`);
        }
        return result.result?.value;
      } catch (err) {
        last = err;
        const message = String(err?.message || err);
        if (!/context|destroyed|找不到 srcdoc|detached|target|Session|not found/i.test(message)) throw err;
        this.iframeSessions.clear();
        await delay(40);
      }
    }
    throw last;
  }

  async iframeSession() {
    const start = Date.now();
    while (Date.now() - start < 8000) {
      const listed = await this.send('Target.getTargets');
      const iframes = (listed.targetInfos || []).filter((item) => item.type === 'iframe' && item.url === 'about:srcdoc');
      const iframe = iframes.at(-1);
      if (iframe) {
        const cached = this.iframeSessions.get(iframe.targetId);
        if (cached) return cached;
        try {
          const attached = await this.send('Target.attachToTarget', { targetId: iframe.targetId, flatten: true });
          this.iframeSessions.set(iframe.targetId, attached.sessionId);
          await this.send('Runtime.enable', {}, attached.sessionId);
          return attached.sessionId;
        } catch (err) {
          this.iframeSessions.delete(iframe.targetId);
          if (!/not found|Session|detached|target/i.test(String(err?.message || err))) throw err;
        }
      }
      await delay(40);
    }
    throw new Error('找不到 srcdoc iframe');
  }

  async screenshot(path) {
    const shot = await this.send('Page.captureScreenshot', { format: 'png' });
    const bytes = Buffer.from(shot.data, 'base64');
    writeFileSync(path, bytes);
    return bytes;
  }

  async close() {
    this.ws.close();
    this.proc.kill('SIGKILL');
    this.proc.stdout?.destroy();
    this.proc.stderr?.destroy();
    await rm(this.userData, { recursive: true, force: true });
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(read, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = read();
    if (value) return value;
    await delay(40);
  }
  throw new Error(typeof label === 'function' ? label() : label);
}
