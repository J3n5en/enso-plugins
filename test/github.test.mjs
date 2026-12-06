import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { activate, parseRemote, trimLog } from '../packages/enso.github/main.mjs';
import { mountMain } from './enso-testing.mjs';

test('parseRemote 识别 github 远程地址', () => {
  assert.equal(parseRemote('git@github.com:J3n5en/enso-plugins.git'), 'J3n5en/enso-plugins');
  assert.equal(parseRemote('https://github.com/a/b.c\n'), 'a/b.c');
  assert.equal(parseRemote('ssh://git@github.com/a/b'), 'a/b');
  assert.equal(parseRemote('https://gitlab.com/a/b.git'), null);
});

async function setup(routes, extra = {}) {
  const calls = [];
  const tools = {};
  const handlers = {};
  const config = { token: 'pat' };
  const host = {
    'config.get': async () => config,
    'net.fetch': async (url, init) => {
      calls.push({ url, method: init.method, auth: init.headers.authorization, body: init.body && JSON.parse(init.body) });
      const key = `${init.method} ${url.replace('https://api.github.com', '')}`;
      const hit = Object.entries(routes).find(([k]) => key.startsWith(k));
      return hit ? { status: 200, body: JSON.stringify(hit[1]) } : { status: 404, body: '{"message":"Not Found"}' };
    },
  };
  if (extra.threads?.bindPr) host['threads.bindPr'] = extra.threads.bindPr;
  await mountMain((enso) => {
    const registerTool = enso.tools.register.bind(enso.tools);
    enso.tools.register = (n, fn) => {
      tools[n] = fn;
      return registerTool(n, fn);
    };
    const registerHandler = enso.renderer.handle.bind(enso.renderer);
    enso.renderer.handle = (n, fn) => {
      handlers[n] = fn;
      return registerHandler(n, fn);
    };
    if (extra.noBindPr) delete enso.threads.bindPr;
    return activate(enso);
  }, {
    dir: new URL('../packages/enso.github/', import.meta.url),
    dataDir: await mkdtemp(join(tmpdir(), 'gh-test-')),
    config,
    host,
  });
  return { calls, tools, handlers };
}

test('list 过滤掉 issues 接口里的 PR，并带上 PAT', async () => {
  const { calls, tools } = await setup({
    'GET /repos/o/r/issues?': [
      { number: 1, title: 'bug', state: 'open', user: { login: 'u' }, labels: [{ name: 'x' }] },
      { number: 2, title: 'pr', state: 'open', pull_request: {} },
    ],
  });
  const r = await tools.github_list({ repo: 'o/r' });
  assert.deepEqual(r.items.map((i) => i.number), [1]);
  assert.equal(r.items[0].labels[0], 'x');
  assert.equal(calls[0].auth, 'Bearer pat');
});

test('关闭 PR 走 pulls 接口，先发评论', async () => {
  const { calls, tools } = await setup({
    'POST /repos/o/r/issues/5/comments': { html_url: 'u' },
    'GET /repos/o/r/issues/5': { number: 5, pull_request: {} },
    'PATCH /repos/o/r/pulls/5': {},
  });
  const r = await tools.github_set_state({ repo: 'o/r', number: 5, state: 'closed', comment: 'bye' });
  assert.equal(r.pr, true);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.slice(22)}`), [
    'POST /repos/o/r/issues/5/comments',
    'GET /repos/o/r/issues/5',
    'PATCH /repos/o/r/pulls/5',
  ]);
  assert.deepEqual(calls[2].body, { state: 'closed' });
});

test('关闭 issue 带 state_reason；非法 repo 报错', async () => {
  const { calls, tools } = await setup({ 'GET /repos/o/r/issues/3': { number: 3 }, 'PATCH /repos/o/r/issues/3': {} });
  await tools.github_set_state({ repo: 'o/r', number: 3, state: 'closed', reason: 'not_planned' });
  assert.deepEqual(calls.at(-1).body, { state: 'closed', state_reason: 'not_planned' });
  await assert.rejects(tools.github_list({ repo: 'bad' }), /owner\/name/);
});

test('github_runs 透传 branch 与 status，sha 只留 7 位', async () => {
  const run = {
    id: 9,
    name: 'CI',
    display_title: 'fix',
    run_number: 3,
    run_attempt: 2,
    event: 'push',
    head_branch: 'feat/x',
    head_sha: 'abcdef1234567890',
    status: 'completed',
    conclusion: 'success',
    actor: { login: 'me' },
    updated_at: '2024-01-01T00:00:00Z',
    html_url: 'https://github.com/o/r/actions/runs/9',
  };
  const { calls, tools } = await setup({ 'GET /repos/o/r/actions/runs?': { workflow_runs: [run] } });
  const r = await tools.github_runs({ repo: 'o/r', branch: 'feat/x', status: 'success' });
  assert.equal(calls[0].url, 'https://api.github.com/repos/o/r/actions/runs?per_page=30&branch=feat%2Fx&status=success');
  assert.deepEqual(r.items[0], {
    id: 9,
    name: 'CI',
    title: 'fix',
    number: 3,
    attempt: 2,
    event: 'push',
    branch: 'feat/x',
    sha: 'abcdef1',
    status: 'completed',
    conclusion: 'success',
    actor: 'me',
    updatedAt: '2024-01-01T00:00:00Z',
    url: run.html_url,
  });
});

test('github_run 只给失败 job 拉 annotations，并丢掉 notice', async () => {
  const raw = {
    id: 9,
    name: 'CI',
    display_title: 't',
    run_number: 1,
    run_attempt: 1,
    event: 'push',
    head_branch: 'main',
    head_sha: 'abc1234ffff',
    status: 'completed',
    conclusion: 'failure',
    actor: { login: 'me' },
    updated_at: 't',
    html_url: 'u',
  };
  const jobs = {
    jobs: [
      { id: 1, name: 'ok', status: 'completed', conclusion: 'success', steps: [{ number: 1, name: 's', status: 'completed', conclusion: 'success' }] },
      { id: 2, name: 'bad', status: 'completed', conclusion: 'failure', started_at: 'a', completed_at: 'b', html_url: 'ju', steps: [] },
      { id: 3, name: 'note', status: 'completed', conclusion: 'failure', steps: [] },
    ],
  };
  const { calls, tools } = await setup({
    'GET /repos/o/r/actions/runs/9/jobs': jobs,
    'GET /repos/o/r/actions/runs/9': raw,
    'GET /repos/o/r/check-runs/2/annotations': [
      { annotation_level: 'failure', message: 'boom', path: 'a.js', start_line: 4 },
      { annotation_level: 'notice', message: 'n', path: 'a.js', start_line: 1 },
      { annotation_level: 'warning', message: 'w', path: 'b.js', start_line: 2 },
    ],
    'GET /repos/o/r/check-runs/3/annotations': [{ annotation_level: 'notice', message: 'only', path: 'c.js', start_line: 1 }],
  });
  const r = await tools.github_run({ repo: 'o/r', id: 9 });
  assert.equal('annotations' in r.jobs[0], false);
  assert.deepEqual(r.jobs[0].steps, [{ number: 1, name: 's', status: 'completed', conclusion: 'success' }]);
  assert.deepEqual(r.jobs[1].annotations, [
    { level: 'failure', message: 'boom', path: 'a.js', line: 4 },
    { level: 'warning', message: 'w', path: 'b.js', line: 2 },
  ]);
  assert.equal('annotations' in r.jobs[2], false);
  assert.equal(calls.some((c) => c.url.includes('/check-runs/1/')), false);
  assert.equal(calls.filter((c) => c.url.includes('/check-runs/')).length, 2);
});

test('github_run_action 把 rerun_failed 打到 rerun-failed-jobs，非法 action 不发请求', async () => {
  const { calls, tools } = await setup({ 'POST /repos/o/r/actions/runs/9/rerun-failed-jobs': {} });
  const r = await tools.github_run_action({ repo: 'o/r', id: 9, action: 'rerun_failed' });
  assert.deepEqual(r, { repo: 'o/r', id: 9, action: 'rerun_failed' });
  assert.equal(calls[0].url, 'https://api.github.com/repos/o/r/actions/runs/9/rerun-failed-jobs');
  assert.equal(calls[0].method, 'POST');
  const n = calls.length;
  await assert.rejects(tools.github_run_action({ repo: 'o/r', id: 9, action: 'nope' }), /action/);
  assert.equal(calls.length, n);
});

test('trimLog 去掉时间戳，合并 error 上下文，否则取尾部', () => {
  const stamp = (s) => `2024-01-02T03:04:05.1234567Z ${s}`;
  const overlapped = Array.from({ length: 100 }, (_, i) => stamp(`L${i}`));
  overlapped[50] = stamp('##[error] a');
  overlapped[60] = stamp('##[error] b');
  const merged = trimLog(overlapped.join('\n') + '\n');
  assert.equal(merged.log.includes('2024-'), false);
  assert.equal(merged.log.split('\n')[0], 'L10');
  assert.equal(merged.log.split('\n').at(-1), '##[error] b');
  assert.equal(merged.log.includes('…'), false);
  assert.equal(merged.truncated, true);

  const apart = Array.from({ length: 100 }, (_, i) => `L${i}`);
  apart[10] = '##[error] a';
  apart[80] = '##[error] b';
  const parts = trimLog(apart.join('\n')).log.split('\n…\n');
  assert.equal(parts.length, 2);
  assert.equal(parts[0], [...Array.from({ length: 10 }, (_, i) => `L${i}`), '##[error] a'].join('\n'));
  assert.equal(parts[1], [...Array.from({ length: 40 }, (_, i) => `L${i + 40}`), '##[error] b'].join('\n'));

  const tail = trimLog(Array.from({ length: 20 }, (_, i) => `L${i}`).join('\n'), 5);
  assert.equal(tail.log, 'L15\nL16\nL17\nL18\nL19');
  assert.equal(tail.truncated, true);
  assert.equal(trimLog('only', 10).truncated, false);
});

test('github_link_pr 旧宿主返回未绑定', async () => {
  const { tools } = await setup({}, { noBindPr: true });
  const r = await tools.github_link_pr({ repo: 'o/r', number: 4 }, { sessionId: 's1' });
  assert.deepEqual(r, { bound: false, reason: '宿主不支持需求线程' });
});

test('github_link_pr 绑上需求线程，没有线程时说明原因', async () => {
  const seen = [];
  const pr = { number: 4, html_url: 'https://github.com/o/r/pull/4', title: 'feat', head: { sha: 'a'.repeat(80) } };
  const bound = await setup({ 'GET /repos/o/r/pulls/4': pr }, {
    threads: { bindPr: async (target, body) => (seen.push({ target, body }), { id: 'th1', status: 'pr_opened' }) },
  });
  assert.deepEqual(await bound.tools.github_link_pr({ repo: 'o/r', number: 4 }, { sessionId: 's9' }), { bound: true, threadId: 'th1', status: 'pr_opened' });
  assert.deepEqual(seen[0].target, { sessionId: 's9' });
  assert.equal(seen[0].body.repo, 'o/r');
  assert.equal(seen[0].body.number, 4);
  assert.equal(seen[0].body.headSha.length, 64);
  assert.equal(bound.calls[0].url.endsWith('/repos/o/r/pulls/4'), true);

  const none = await setup({ 'GET /repos/o/r/pulls/4': pr }, { threads: { bindPr: async () => null } });
  assert.deepEqual(await none.tools.github_link_pr({ repo: 'o/r', number: 4 }, { sessionId: 's9' }), { bound: false, reason: '会话没有需求线程' });
});
test('trimLog 剥掉 ANSI 控制序列和 BOM', () => {
  const raw = [
    '\uFEFF2024-01-02T03:04:05.1Z \x1b[36;1mRun npm test\x1b[0m',
    '2024-01-02T03:04:05.2Z \x1b]8;;https://x\x07link\x1b]8;;\x07 \x1b[2K\x1b(Bok',
    '2024-01-02T03:04:05.3Z ##[error]\x1b[31mboom\x1b[0m',
  ].join('\n');
  const { log } = trimLog(raw);
  assert.equal(log, 'Run npm test\nlink ok\n##[error]boom');
  assert.equal(/\x1b|\uFEFF/.test(log), false);
});

/** 假 gh：新版拒绝带转义序列的输出，除非传 --allow-escape-sequences；旧版不认这个参数 */
async function fakeGh(supportsFlag) {
  const dir = await mkdtemp(join(tmpdir(), 'gh-bin-'));
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
const flag = ${supportsFlag};
if (args[0] === '--version') { console.log('gh version x'); process.exit(0); }
if (args[0] === 'api' && args.includes('--help')) { console.log(flag ? '  --allow-escape-sequences   Allow printing terminal escape sequences' : '  --cache duration'); process.exit(0); }
if (args.includes('--allow-escape-sequences')) {
  if (!flag) { console.error('unknown flag: --allow-escape-sequences'); process.exit(1); }
} else if (flag) { console.error('the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway'); process.exit(1); }
process.stdout.write('2024-01-02T03:04:05.1Z \\x1b[32mok\\x1b[0m ' + (process.env.GH_TOKEN || '') + '\\n');
`;
  await writeFile(join(dir, 'gh'), script);
  await chmod(join(dir, 'gh'), 0o755);
  return dir;
}

for (const supportsFlag of [true, false]) {
  test(`github_job_log 读到带颜色的日志并剥掉转义（gh ${supportsFlag ? '新版' : '旧版'}）`, async () => {
    const saved = process.env.PATH;
    process.env.PATH = `${await fakeGh(supportsFlag)}${delimiter}${saved}`;
    try {
      const { tools } = await setup({});
      const r = await tools.github_job_log({ repo: 'o/r', job: 7 });
      assert.deepEqual(r, { repo: 'o/r', job: 7, truncated: false, log: 'ok pat' });
    } finally {
      process.env.PATH = saved;
    }
  });
}

test('state 在没有可识别的仓库时返回 pr: null', async () => {
  const { handlers } = await setup({});
  const result = await handlers.state({}, { sessionId: 's1', projectRoot: '/no/such/pr-status-workspace' });
  assert.equal(result.pr, null);
});
