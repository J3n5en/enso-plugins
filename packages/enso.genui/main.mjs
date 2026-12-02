import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LIMITS, buildDismissText, buildSubmitText, buttonLabel, ownerSummary, validateShow } from './forms.mjs';

const rootOf = (sessionId) => (typeof sessionId === 'string' && sessionId ? sessionId.split('::')[0] : '');

function closedMessage(status) {
  if (status === 'submitted') return '表单已提交';
  if (status === 'dismissed') return '表单已忽略';
  if (status === 'replaced') return '表单已被替换';
  return '表单不存在或不属于当前会话';
}

function viewOf(form) {
  return { id: form.id, title: form.title, createdAt: form.createdAt, messages: form.messages };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function trimRecords(forms) {
  while (forms.length > LIMITS.records) {
    const index = forms.findIndex((form) => form.status !== 'pending');
    forms.splice(index === -1 ? 0 : index, 1);
  }
}

function newId(forms) {
  const used = new Set(forms.map((form) => form.id));
  let id = '';
  do {
    id = `f_${randomBytes(6).toString('hex')}`;
  } while (used.has(id));
  return id;
}

export function activate(enso) {
  let chain = Promise.resolve();
  const locked = (fn) => {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  };

  const fileFor = (sessionId) => {
    const key = createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
    return join(enso.dataDir, 'forms', `${key}.json`);
  };
  const load = async (file) => {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      if (Array.isArray(parsed?.forms)) return parsed;
    } catch {
      // 缺文件或损坏时从空表开始
    }
    return { forms: [] };
  };
  const save = async (file, store) => {
    await mkdir(join(enso.dataDir, 'forms'), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(store));
    await rename(tmp, file);
  };

  const emit = async (sessionId, name, data) => {
    try {
      await enso.ui?.view?.emitToSession?.(sessionId, name, data);
    } catch {
      // 侧栏未打开时忽略
    }
  };

  const requireSession = (ctx) => {
    const sessionId = rootOf(ctx?.sessionId);
    if (!sessionId) throw new Error('表单不存在或不属于当前会话');
    return sessionId;
  };

  enso.tools.register('ui_show', async (args, ctx) => {
    const sessionId = rootOf(ctx?.sessionId);
    if (!sessionId) throw new Error('sessionId is required');
    const { title, messages, replaceFormId } = validateShow(args);
    const shown = await locked(async () => {
      const file = fileFor(sessionId);
      const store = await load(file);
      let replaces = '';
      if (replaceFormId) {
        const prev = store.forms.find((form) => form.id === replaceFormId);
        if (!prev || prev.status !== 'pending') {
          throw new Error(
            `replaceFormId ${JSON.stringify(replaceFormId)} is not a pending form in this session; pass a pending formId, or omit it and wait for the user`,
          );
        }
        prev.status = 'replaced';
        prev.closedAt = Date.now();
        replaces = prev.id;
      } else if (store.forms.filter((form) => form.status === 'pending').length >= LIMITS.pending) {
        throw new Error(
          'this session already has 20 pending forms; pass replaceFormId to replace one, or wait for the user to submit or dismiss a form',
        );
      }
      const form = {
        id: newId(store.forms),
        sessionId,
        title,
        surfaceId: messages[0].createSurface.surfaceId,
        messages,
        status: 'pending',
        createdAt: Date.now(),
      };
      store.forms.push(form);
      trimRecords(store.forms);
      await save(file, store);
      return { form, replaces };
    });

    try {
      await enso.ui.view.open({ viewId: 'form', sessionId });
    } catch {
      try {
        await enso.ui.notify('表单已准备好', `「${shown.form.title}」没能打开侧栏。请自己打开侧栏里的「表单」。`, {
          key: `genui:${shown.form.id}`,
        });
      } catch {
        // 通知失败不影响工具返回
      }
    }
    const payload = { form: clone(viewOf(shown.form)) };
    if (shown.replaces) payload.replaces = shown.replaces;
    await emit(sessionId, 'form.shown', payload);
    return { formId: shown.form.id, status: 'shown' };
  });

  enso.renderer.handle('forms', async (_args, ctx) => {
    const sessionId = rootOf(ctx?.sessionId);
    if (!sessionId) return { forms: [] };
    const store = await locked(() => load(fileFor(sessionId)));
    const forms = store.forms
      .filter((form) => form.status === 'pending')
      .sort((left, right) => left.createdAt - right.createdAt)
      .map((form) => clone(viewOf(form)));
    return { forms };
  });

  const submissionOf = (args) => {
    const action = args?.action;
    if (typeof action !== 'string' || action.length < 1 || action.length > LIMITS.action) {
      throw new Error(`action 必须是 1 到 ${LIMITS.action} 个字符的按钮事件名`);
    }
    const submission = {
      action,
      context: args?.context === undefined ? null : args.context,
      dataModel: args?.dataModel === undefined ? null : args.dataModel,
    };
    let encoded;
    try {
      encoded = JSON.stringify(submission);
    } catch {
      throw new Error('提交内容无法序列化成 JSON');
    }
    if (Buffer.byteLength(encoded, 'utf8') > LIMITS.submitBytes) throw new Error('提交内容超过 32KB');
    return submission;
  };

  const closeForm = async (ctx, formId, status, prepare, inject, reuse) => {
    const sessionId = requireSession(ctx);
    await locked(async () => {
      const file = fileFor(sessionId);
      const store = await load(file);
      const form = store.forms.find((item) => item.id === formId && item.sessionId === sessionId);
      if (!form) throw new Error('表单不存在或不属于当前会话');
      if (reuse?.(form)) return;
      if (form.status !== 'pending') throw new Error(closedMessage(form.status));
      form.status = status;
      form.closedAt = Date.now();
      prepare(form);
      await save(file, store);
      if (!inject) return;
      try {
        await inject(form);
      } catch (error) {
        form.status = 'pending';
        delete form.closedAt;
        delete form.submission;
        await save(file, store);
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`${status === 'submitted' ? '提交' : '忽略'}失败，表单仍可重试：${detail}`);
      }
    });
    await emit(sessionId, 'form.closed', { formId, status });
    return { ok: true };
  };

  enso.renderer.handle('prepare', async (args, ctx) => {
    const submission = submissionOf(args);
    const sessionId = requireSession(ctx);
    return locked(async () => {
      const store = await load(fileFor(sessionId));
      const form = store.forms.find((item) => item.id === args?.formId && item.sessionId === sessionId);
      if (!form) throw new Error('表单不存在或不属于当前会话');
      if (form.status !== 'pending') throw new Error(closedMessage(form.status));
      const button = buttonLabel(form.messages, args?.sourceComponentId, submission.action);
      const summary = ownerSummary(form.title, button);
      const payload = {
        formId: form.id,
        title: form.title,
        button,
        action: submission.action,
        context: submission.context,
        data: submission.dataModel,
      };
      let encoded;
      try {
        encoded = JSON.stringify(payload);
      } catch {
        throw new Error('提交内容无法序列化成 JSON');
      }
      if (encoded.length > LIMITS.payloadChars) throw new Error('提交内容超过 32KB');
      return { summary, payload };
    });
  });

  enso.renderer.handle('submit', async (args, ctx) => {
    const submission = submissionOf(args);
    return closeForm(
      ctx,
      args?.formId,
      'submitted',
      (form) => {
        form.submission = submission;
      },
      (form) =>
        enso.session.inject({
          sessionId: form.sessionId,
          text: buildSubmitText(form, submission),
          deliverAs: 'followUp',
          triggerTurn: true,
        }),
    );
  });

  enso.renderer.handle('markSubmitted', async (args, ctx) => {
    const submission = submissionOf(args);
    return closeForm(
      ctx,
      args?.formId,
      'submitted',
      (form) => {
        form.submission = { ...submission, via: 'owner' };
      },
      undefined,
      (form) => form.status === 'submitted' && form.submission?.via === 'owner',
    );
  });

  enso.renderer.handle('dismiss', async (args, ctx) =>
    closeForm(ctx, args?.formId, 'dismissed', () => {}, (form) =>
      enso.session.inject({
        sessionId: rootOf(ctx?.sessionId),
        text: buildDismissText(form),
        deliverAs: 'nextTurn',
        triggerTurn: false,
      }),
    ),
  );
}
