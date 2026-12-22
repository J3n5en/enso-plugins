import assert from 'node:assert/strict';
import test from 'node:test';
import { mountStudy } from '../packages/kimq1.fenbistudy/main.mjs';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function createEnv() {
  const handlers = {};
  const requests = [];
  const state = { submitted: false, conflict: false };
  const question = {
    globalId: '9001', id: '9001', content: '题干', type: 1,
    accessories: [{ options: ['A', 'B'] }], correctAnswer: { choice: '0' }, solution: '解析',
  };
  const fetcher = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method ?? 'GET';
    requests.push({ method, path: u.pathname, url: u.href, headers: init.headers ?? {}, body: init.body });
    if (u.hostname === 'login.fenbi.com' && u.pathname === '/api/users/info') return json({ data: { userId: '12345' } });
    if (u.hostname === 'tiku.fenbi.com' && u.pathname === '/activity/userexamcategory/getCurrent') {
      return json({ data: { examCategoryId: '100', name: '国考', path: ['公务员', '国考'], courses: [{ prefix: 'xingce', name: '行测' }], currentCourse: { prefix: 'xingce' } } });
    }
    if (u.hostname === 'tiku.fenbi.com' && u.pathname === '/api/xingce/category-exercises') {
      return json({ code: 0, data: [{ key: 'K1', id: 'R1', status: state.submitted ? 1 : 0, examCategoryId: '100', questionCount: 1, sheet: { name: '未完成卷' } }] });
    }
    if (u.hostname === 'tiku.fenbi.com' && u.pathname === '/combine/exercise/getExercise') {
      return json({ code: 0, data: {
        ancientExerciseId: { id: '555', tikuPrefix: 'xingce' },
        staticUrl: { urls: ['https://static.fbstatic.cn/doc.json'] },
        updateUserAnswerUrl: 'https://tiku.fenbi.com/combine/exercise/incrUpdate?key=K1&routecs=xingce&examcatid=100',
        submitUrl: 'https://tiku.fenbi.com/combine/exercise/submit?key=K1&routecs=xingce&examcatid=100',
      } });
    }
    if (u.hostname === 'static.fbstatic.cn' && u.pathname === '/doc.json') return json({ questions: [question] });
    if (u.hostname === 'tiku.fenbi.com' && u.pathname === '/activity/report/studyTime') return json({ code: 0 });
    if (u.hostname === 'tiku.fenbi.com' && u.pathname === '/combine/exercise/incrUpdate') {
      if (method === 'POST' && state.conflict) return json({ code: 0 }, 409);
      return json({ code: 0 });
    }
    if (u.hostname === 'tiku.fenbi.com' && u.pathname === '/combine/exercise/getSolution') {
      return json({ code: 0, data: { staticUrl: { urls: ['https://static.fbstatic.cn/solutions.json'] } } });
    }
    if (u.hostname === 'static.fbstatic.cn' && u.pathname === '/solutions.json') {
      return json({ solutions: [question] });
    }
    if (u.hostname === 'tiku.fenbi.com' && u.pathname === '/combine/exercise/getReport') return json({ data: { subReports: [] } });
    if (u.hostname === 'tiku.fenbi.com' && u.pathname === '/api/xingce/question/meta') return json({ data: {} });
    throw new Error('unhandled ' + method + ' ' + u.href);
  };
  mountStudy({ renderer: { handle(name, fn) { handlers[name] = fn; } } }, fetcher, null);
  const raw = (name, args = {}) => handlers[name](args);
  const call = async (name, args = {}) => {
    const result = await raw(name, args);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data;
  };
  return { call, raw, requests, state };
}

async function startUnfinishedHistory(env) {
  await env.call('saveAccount', { cookie: 'sid=abc', remember: false });
  await env.call('subjects', { diagnostics: true });
  const list = await env.call('browse', { subject: 'xingce', kind: 'history', page: 1 });
  return env.call('start', { subject: 'xingce', kind: 'history', id: list.items[0].id, page: 1 });
}

async function waitFor(predicate, timeout = 500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

test('历史记录续做未交卷原卷仍上报新增学习时长', async () => {
  const env = createEnv();
  const draft = await startUnfinishedHistory(env);
  assert.equal(draft.state, 'draft');
  const result = await env.raw('saveDraft', {
    attemptId: draft.id, answers: [null], index: 0, leaving: true,
    practice: { layout: 'single', elapsedMs: 5000, paused: true, excluded: [[]], perQuestionMs: [5000] },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(await waitFor(() => env.requests.some((entry) => entry.path === '/activity/report/studyTime')), true);
  const sent = env.requests.filter((entry) => entry.path === '/activity/report/studyTime');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'POST');
  assert.equal(sent[0].headers.Cookie, 'sid=abc');
  const body = JSON.parse(sent[0].body);
  assert.equal(body.length, 1);
  assert.equal(body[0].exerciseId, 555);
  assert.equal(body[0].questionIds[0], 9001);
  assert.equal(body[0].studyTime, 5000);
});

test('保存遇到 409 后另一端已交卷，读取解析不再要求本机未上传的作答', async () => {
  const env = createEnv();
  const draft = await startUnfinishedHistory(env);
  env.state.submitted = true;
  env.state.conflict = true;
  const submitted = await env.raw('submit', {
    attemptId: draft.id, answers: [[1]], index: 0,
    practice: { layout: 'single', elapsedMs: 1000, paused: false, excluded: [[]], perQuestionMs: [1000] },
  });
  assert.equal(submitted.ok, false);
  assert.equal(submitted.code, 'SUBMISSION_UNKNOWN');
  const analysis = await env.raw('analysis', { attemptId: draft.id });
  assert.equal(analysis.ok, true, JSON.stringify(analysis));
  assert.equal(analysis.data.questions[0].chosen, null);
  assert.deepEqual(analysis.data.questions[0].answer, [0]);
});
