import { basename, join } from 'node:path';
import { clearUnstarred, load, record, remove, save, search, star } from './store.mjs';

const CHANGED = 'prompts.changed';
const INSERT_ERRORS = {
  DRAFT_BUSY: '输入框正在输入或被锁定，稍后再试',
  NO_SESSION: '当前没有可插入的输入框',
  NO_COMPOSER: '当前没有可插入的输入框',
  GESTURE_REQUIRED: '请直接点击插入按钮',
};

function expectedError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.expected = true;
  return error;
}

function translateInsert(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (INSERT_ERRORS[code]) throw expectedError(code, INSERT_ERRORS[code]);
  if (error?.expected === true) throw error;
  const message = typeof error?.message === 'string' && error.message ? error.message : '插入失败';
  throw expectedError(code || 'INSERT_FAILED', message);
}

function toItem(prompt) {
  return {
    id: prompt.id,
    text: prompt.text,
    project: prompt.project ? basename(prompt.project) : null,
    createdAt: prompt.createdAt,
    usedAt: prompt.usedAt,
    count: prompt.count,
    starred: prompt.starred,
  };
}

export function activate(enso) {
  const file = join(enso.dataDir, 'prompts.json');
  let state = null;
  let chain = Promise.resolve();

  function enqueue(task) {
    const run = chain.then(task);
    chain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async function ensure() {
    if (!state) state = await load(file);
    return state;
  }

  function emitChanged() {
    try {
      const result = enso.ui.view.emit(CHANGED, {});
      if (result && typeof result.then === 'function') result.catch(() => {});
    } catch {
      // 侧栏没打开时忽略
    }
  }

  async function commit(next) {
    if (next === state) return { ok: true };
    await save(file, next);
    state = next;
    emitChanged();
    return { ok: true };
  }

  enso.events.on('input', async (data, ctx) => {
    try {
      const cfg = await enso.config.get();
      if (cfg?.record === false || ctx?.agent || data?.source === 'extension') return { action: 'continue' };
      await enqueue(async () => {
        const current = await ensure();
        const next = record(current, {
          text: data?.text,
          project: ctx?.projectRoot ?? null,
          now: Date.now(),
        });
        if (next === current) return;
        await save(file, next);
        state = next;
        emitChanged();
      });
    } catch (error) {
      console.error(error);
    }
    return { action: 'continue' };
  });

  enso.renderer.handle('list', (args, ctx) =>
    enqueue(async () => {
      const current = await ensure();
      const cfg = await enso.config.get();
      const project = args?.scope === 'project' && ctx?.projectRoot ? ctx.projectRoot : null;
      const found = search(current, { query: args?.query ?? '', project });
      return {
        items: found.items.map(toItem),
        total: found.total,
        recording: cfg?.record !== false,
        hasProject: Boolean(ctx?.projectRoot),
      };
    }),
  );

  enso.renderer.handle('star', (args) =>
    enqueue(async () => {
      const current = await ensure();
      return commit(star(current, args?.id, args?.starred === true));
    }),
  );

  enso.renderer.handle('remove', (args) =>
    enqueue(async () => {
      const current = await ensure();
      return commit(remove(current, args?.id));
    }),
  );

  enso.renderer.handle('clear', () =>
    enqueue(async () => {
      const current = await ensure();
      return commit(clearUnstarred(current));
    }),
  );

  enso.renderer.handle('insert', (args) =>
    enqueue(async () => {
      const current = await ensure();
      const prompt = current.prompts.find((item) => item.id === args?.id);
      if (!prompt) throw expectedError('NOT_FOUND', '找不到这条提示词');
      try {
        await enso.composer.insertText({ text: prompt.text });
      } catch (error) {
        translateInsert(error);
      }
      return { ok: true };
    }),
  );
}
