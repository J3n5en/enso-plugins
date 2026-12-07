import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createPrStatus, badgeOf } from '../packages/enso.github/pr-status.mjs';
import { parseRemote } from '../packages/enso.github/main.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T = '2026-01-01T00:00:00Z';
const T2 = '2026-01-02T00:00:00Z';

const check = (name, status, conclusion, startedAt) => ({ __typename: 'CheckRun', name, status, conclusion, startedAt });

function prNode(over = {}) {
  const checks = over.checks ?? [check('ci', 'COMPLETED', 'SUCCESS', T2)];
  const rest = { ...over };
  delete rest.checks;
  return {
    number: 123,
    title: 'Fix login',
    url: 'https://github.com/acme/repo/pull/123',
    state: 'OPEN',
    isDraft: false,
    isCrossRepository: false,
    headRepositoryOwner: { login: 'acme' },
    baseRefName: 'main',
    headRefName: 'feature',
    reviewDecision: 'APPROVED',
    reviewRequests: { totalCount: 0 },
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] },
    ...rest,
  };
}

const repoOf = (nodes, def = 'main') => ({
  defaultBranchRef: def ? { name: def } : null,
  pullRequests: { nodes },
});

const origin = (extra = '') =>
  ['remote.origin.url https://github.com/acme/repo.git', 'branch.feature.remote origin', 'branch.feature.merge refs/heads/feature', extra]
    .filter(Boolean)
    .join('\n');

function harness(opt = {}) {
  const env = { now: 1_000_000, cred: true, fail: false, disk: opt.disk ?? null };
  const queries = [];
  const gitCalls = [];
  const badges = [];
  const repos = new Map(opt.repos ?? [['/repo', { branch: 'feature', config: origin() }]]);
  let payloadFor = opt.payloadFor ?? (() => repoOf([prNode()]));
  const status = createPrStatus({
    now: () => env.now,
    load: async () => env.disk,
    save: async (value) => {
      env.disk = value;
    },
    git: async (cwd, args) => {
      gitCalls.push([cwd, [...args]]);
      const repo = repos.get(cwd);
      if (!repo) throw new Error('missing');
      if (args[0] === 'symbolic-ref') {
        if (!repo.branch) throw new Error('detached');
        return `${repo.branch}\n`;
      }
      if (!repo.config) throw new Error('no config');
      return repo.config;
    },
    graphql: async (query) => {
      queries.push(query);
      if (env.fail) throw new Error('down');
      const built = await payloadFor(query);
      if (built && Object.prototype.hasOwnProperty.call(built, 'pullRequests')) {
        const count = query.match(/repository\(/g)?.length ?? 1;
        const data = {};
        for (let i = 0; i < count; i += 1) data[`k${i}`] = built;
        return data;
      }
      return built;
    },
    setBadges: async (updates) => {
      if (opt.badgeError) throw new Error('badge down');
      // 与宿主一致：整批校验，任一条给宿主已不存在的会话挂徽标就整批拒绝
      const hidden = opt.hostSessions && updates.find((u) => u.badge !== null && !opt.hostSessions.has(u.sessionId));
      if (hidden) throw Object.assign(new Error(`没有这个会话：${hidden.sessionId}`), { code: 'NOT_FOUND' });
      badges.push(updates);
    },
    credential: async () => env.cred,
    parseRemote,
    log() {},
  });
  return {
    status,
    env,
    queries,
    gitCalls,
    badges,
    repos,
    set payloadFor(fn) {
      payloadFor = fn;
    },
    badge(id = 's1') {
      return [...badges.flat()].reverse().find((item) => item.sessionId === id)?.badge ?? null;
    },
  };
}

const see = (h, id = 's1', root = '/repo') => h.status.onSession({ sessionId: id }, { projectRoot: root });

test('徽标只留编号和状态图标，完整状态词进提示', async () => {
  const cases = [
    {
      name: '冲突',
      node: prNode({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
      text: '#123 ✕',
      tone: 'danger',
      tip: /有冲突/,
    },
    {
      name: '检查失败',
      node: prNode({ checks: [check('ci', 'COMPLETED', 'FAILURE', T)] }),
      text: '#123 ✕',
      tone: 'danger',
      tip: /1 项检查失败/,
    },
    {
      name: '要求修改',
      node: prNode({ reviewDecision: 'CHANGES_REQUESTED' }),
      text: '#123 ✕',
      tone: 'danger',
      tip: /要求修改/,
    },
    {
      name: '落后',
      node: prNode({ mergeStateStatus: 'BEHIND' }),
      text: '#123 ✕',
      tone: 'danger',
      tip: /落后于 main/,
    },
    {
      name: '规则阻止',
      node: prNode({ mergeStateStatus: 'BLOCKED' }),
      text: '#123 ✕',
      tone: 'danger',
      tip: /被保护规则阻止/,
    },
    {
      name: '检查运行中',
      node: prNode({ checks: [check('ci', 'IN_PROGRESS', null, T), check('lint', 'REQUESTED', null, T)] }),
      text: '#123 …',
      tone: 'warning',
      tip: /2 项检查运行中/,
    },
    {
      name: '需要审查',
      node: prNode({ checks: [], reviewDecision: 'REVIEW_REQUIRED', reviewRequests: { totalCount: 1 } }),
      text: '#123 ⚑',
      tone: 'warning',
      tip: /需要审查/,
    },
    {
      name: '可合并',
      node: prNode(),
      text: '#123 ✓',
      tone: 'success',
      tip: /检查通过 1\/1[\s\S]*可合并/,
    },
    {
      name: '草稿',
      node: prNode({ isDraft: true }),
      text: '#123 ◐',
      tone: 'neutral',
      tip: /草稿/,
    },
    {
      name: '已合并',
      node: prNode({ state: 'MERGED', isDraft: false, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }),
      text: '#123 ⤵',
      tone: 'accent',
      tip: /已合并/,
      noTip: /合并状态计算中/,
    },
    {
      name: '已关闭',
      node: prNode({ state: 'CLOSED', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }),
      text: '#123 ⊘',
      tone: 'neutral',
      tip: /已关闭/,
      noTip: /合并状态计算中/,
    },
    {
      name: '无检查',
      node: prNode({ checks: [], reviewDecision: null }),
      text: '#123',
      tone: 'neutral',
      tip: /无检查/,
    },
  ];
  for (const item of cases) {
    const h = harness();
    h.payloadFor = () => repoOf([item.node]);
    await see(h);
    const badge = h.badge();
    assert.equal(badge.text, item.text, item.name);
    assert.doesNotMatch(badge.text, /[\u4e00-\u9fa5]/, item.name);
    assert.ok(badge.text.length <= '#123'.length + 2, item.name);
    assert.equal(badge.tone, item.tone, item.name);
    assert.match(badge.tooltip, item.tip, item.name);
    if (item.noTip) assert.doesNotMatch(badge.tooltip, item.noTip, item.name);
    assert.ok(badge.text.length <= 16, item.name);
    assert.ok(badge.tooltip.length <= 120, item.name);
    const view = await h.status.state({}, { sessionId: 's1', projectRoot: '/repo' });
    assert.equal(view.number, 123, item.name);
    assert.equal(view.labels.checks.text.length > 0, true, item.name);
    assert.equal(view.labels.merge.text.length > 0, true, item.name);
  }
});

test('同名检查只留最晚的一次', async () => {
  const h = harness();
  h.payloadFor = () =>
    repoOf([
      prNode({
        checks: [check('ci', 'COMPLETED', 'FAILURE', T), check('ci', 'COMPLETED', 'SUCCESS', T2), check('ci', 'COMPLETED', 'FAILURE', null)],
      }),
    ]);
  await see(h);
  const view = await h.status.state({}, { sessionId: 's1', projectRoot: '/repo' });
  assert.equal(view.checks.total, 1);
  assert.equal(view.checks.passed, 1);
  assert.equal(view.checks.failed, 0);
  assert.equal(h.badge().tone, 'success');
});

test('fork 只认跨仓库 PR，同仓库忽略默认分支上已合并的 PR，有打开的就优先', async () => {
  const fork = harness({
    repos: [[
      '/repo',
      {
        branch: 'feature',
        config: [
          'remote.origin.url git@github.com:me/repo.git',
          'remote.upstream.url https://github.com/acme/repo.git',
          'remote.upstream.gh-resolved base',
          'branch.feature.remote origin',
          'branch.feature.merge refs/heads/feature',
        ].join('\n'),
      },
    ]],
  });
  fork.payloadFor = (query) => {
    assert.match(query, /owner: "acme"/);
    assert.match(query, /name: "repo"/);
    assert.match(query, /headRefName: "feature"/);
    return repoOf([
      prNode({ number: 1, isCrossRepository: false, headRepositoryOwner: { login: 'acme' } }),
      prNode({ number: 2, isCrossRepository: true, headRepositoryOwner: { login: 'Me' }, url: 'https://github.com/acme/repo/pull/2' }),
    ]);
  };
  await see(fork);
  assert.equal(fork.badge().text.startsWith('#2'), true);

  const same = harness();
  same.payloadFor = () => repoOf([prNode({ number: 9, isCrossRepository: true, headRepositoryOwner: { login: 'me' } })]);
  await see(same);
  assert.equal(same.badge(), null);

  const mergedDefault = harness({
    repos: [[
      '/repo',
      {
        branch: 'main',
        config: ['remote.origin.url https://github.com/acme/repo.git', 'branch.main.remote origin', 'branch.main.merge refs/heads/main'].join('\n'),
      },
    ]],
  });
  mergedDefault.payloadFor = () => repoOf([prNode({ number: 4, state: 'MERGED', headRefName: 'main' })]);
  await see(mergedDefault);
  assert.equal(mergedDefault.badge(), null);

  const preferOpen = harness();
  preferOpen.payloadFor = () =>
    repoOf([
      prNode({ number: 9, state: 'MERGED', url: 'https://github.com/acme/repo/pull/9' }),
      prNode({ number: 8, state: 'OPEN', url: 'https://github.com/acme/repo/pull/8' }),
    ]);
  await see(preferOpen);
  assert.equal(preferOpen.badge().text.startsWith('#8'), true);
});

test('基线远程按 gh-resolved、upstream、github、origin 选择，上游分支名去掉 refs/heads', async () => {
  const cases = [
    {
      config: [
        'remote.origin.url https://github.com/me/repo.git',
        'remote.upstream.url https://github.com/up/repo.git',
        'remote.other.url https://github.com/base/repo.git',
        'remote.other.gh-resolved base',
        'branch.feature.remote origin',
        'branch.feature.merge refs/heads/upstream-name',
      ].join('\n'),
      owner: 'base',
      branch: 'upstream-name',
    },
    {
      config: [
        'remote.origin.url https://github.com/me/repo.git',
        'remote.upstream.url https://github.com/up/repo.git',
        'branch.feature.remote origin',
        'branch.feature.merge refs/heads/feature',
      ].join('\n'),
      owner: 'up',
      branch: 'feature',
    },
    {
      config: [
        'remote.origin.url https://github.com/me/repo.git',
        'remote.github.url https://github.com/gh/repo.git',
        'branch.feature.remote origin',
        'branch.feature.merge refs/heads/feature',
      ].join('\n'),
      owner: 'gh',
      branch: 'feature',
    },
    {
      config: ['remote.mine.url git@github.com:solo/repo.git', 'branch.feature.merge refs/heads/feature'].join('\n'),
      owner: 'solo',
      branch: 'feature',
    },
  ];
  for (const item of cases) {
    const h = harness({ repos: [['/repo', { branch: 'feature', config: item.config }]] });
    h.payloadFor = (query) => {
      assert.match(query, new RegExp(`owner: ${JSON.stringify(item.owner)}`));
      assert.match(query, new RegExp(`headRefName: ${JSON.stringify(item.branch)}`));
      return repoOf([prNode()]);
    };
    await see(h);
    assert.equal(h.queries.length, 1, item.owner);
  }
});

test('没有分支、没有 PR、分离 HEAD 都不显示徽标，也不为没凭据发请求', async () => {
  const detached = harness({ repos: [['/repo', { branch: '', config: origin() }]] });
  await see(detached);
  assert.equal(detached.queries.length, 0);
  assert.equal(detached.badge(), null);

  const none = harness();
  none.payloadFor = () => repoOf([]);
  await see(none);
  assert.equal(none.badge(), null);
  const again = none.badges.length;
  none.env.now += MIN;
  await none.status.tick();
  assert.equal(none.badges.length, again);

  const ssh = harness();
  await ssh.status.onSession({ sessionId: 's1' }, { projectRoot: null });
  assert.equal(ssh.gitCalls.length, 0);
  assert.equal(ssh.badge(), null);

  const anon = harness();
  anon.env.cred = false;
  await see(anon);
  assert.equal(anon.queries.length, 0);
});

test('换分支马上重查并换徽标，5 秒内不重复探测，徽标没变就不再 setBadges', async () => {
  const h = harness();
  h.payloadFor = (query) => {
    const featureB = query.includes(JSON.stringify('feature-b'));
    const number = featureB ? 7 : 123;
    return repoOf([prNode({ number, headRefName: featureB ? 'feature-b' : 'feature', url: `https://github.com/acme/repo/pull/${number}` })]);
  };
  await see(h);
  assert.equal(h.badge().text.startsWith('#123'), true);
  const probed = h.gitCalls.length;
  h.env.now += 1000;
  await see(h);
  assert.equal(h.gitCalls.length, probed);
  assert.equal(h.badges.length, 1);

  h.env.now += 5000;
  h.repos.get('/repo').branch = 'feature-b';
  h.repos.get('/repo').config = origin().replaceAll('feature', 'feature-b');
  await see(h);
  assert.equal(h.queries.length, 2);
  assert.equal(h.badge().text.startsWith('#7'), true);
  assert.deepEqual(h.gitCalls[0][1], ['symbolic-ref', '--short', '-q', 'HEAD']);
  assert.equal(h.gitCalls[1][1][0], 'config');
  assert.match(h.gitCalls[1][1].at(-1), /gh-resolved/);
});

test('运行中的 PR 下一分钟会再查，通过的要等 5 分钟，失败保留上一枚徽标', async () => {
  const pending = harness();
  pending.payloadFor = () => repoOf([prNode({ checks: [check('ci', 'PENDING', null, T)], reviewDecision: null })]);
  await see(pending);
  pending.env.now += MIN;
  await pending.status.tick();
  assert.equal(pending.queries.length, 2);

  const calm = harness();
  await see(calm);
  calm.env.now += MIN;
  await calm.status.tick();
  assert.equal(calm.queries.length, 1);
  calm.env.now += 4 * MIN;
  await calm.status.tick();
  assert.equal(calm.queries.length, 2);

  const unknown = harness();
  unknown.payloadFor = () => repoOf([prNode({ mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' })]);
  await see(unknown);
  unknown.env.now += MIN;
  await unknown.status.tick();
  assert.equal(unknown.queries.length, 2);

  const broken = harness();
  await see(broken);
  const text = broken.badge().text;
  broken.env.fail = true;
  broken.env.now += MIN;
  await broken.status.tick();
  assert.equal(broken.queries.length, 1);
  broken.env.now += 4 * MIN;
  await broken.status.tick();
  assert.equal(broken.queries.length, 2);
  assert.equal(broken.badge().text, text);

  const idle = harness();
  await see(idle);
  idle.env.now += DAY + 1;
  await idle.status.tick();
  assert.equal(idle.queries.length, 1);
  assert.equal(idle.gitCalls.length, 2);
});

test('同一分支只发一个 GraphQL 别名，超过 20 个键才拆单，徽标 50 个一批', async () => {
  const shared = harness();
  await Promise.all([see(shared, 'a'), see(shared, 'b')]);
  assert.equal(shared.queries.length, 1);
  assert.equal(shared.queries[0].match(/repository\(/g).length, 1);
  assert.deepEqual(
    shared.badges.flat().map((item) => item.sessionId).sort(),
    ['a', 'b'],
  );

  const many = harness();
  const ids = Array.from({ length: 21 }, (_, i) => `s${i}`);
  for (const id of ids) {
    many.repos.set(`/${id}`, {
      branch: id,
      config: [`remote.origin.url https://github.com/acme/${id}.git`, `branch.${id}.remote origin`, `branch.${id}.merge refs/heads/${id}`].join('\n'),
    });
  }
  many.payloadFor = (query) => {
    const data = {};
    const owners = [...query.matchAll(/owner: ("(?:\\.|[^"\\])*")/g)].map((m) => JSON.parse(m[1]));
    owners.forEach((owner, i) => {
      data[`k${i}`] = repoOf([prNode({ number: 10 + i, url: `https://github.com/${owner}/x/pull/${10 + i}` })]);
    });
    return data;
  };
  await Promise.all(ids.map((id) => see(many, id, `/${id}`)));
  assert.equal(many.queries.length, 2);
  assert.equal(many.queries[0].match(/repository\(/g).length, 20);
  assert.equal(many.queries[1].match(/repository\(/g).length, 1);

  const crowd = harness();
  const sessions = Array.from({ length: 51 }, (_, i) => `c${i}`);
  await Promise.all(sessions.map((id) => see(crowd, id)));
  assert.equal(crowd.queries.length, 1);
  assert.deepEqual(
    crowd.badges.map((batch) => batch.length),
    [50, 1],
  );
});

test('手动刷新只在数据超过 15 秒时重查，七天前的会话会被丢掉', async () => {
  const h = harness();
  await see(h);
  h.env.now += 15_000;
  await h.status.state({ refresh: true }, { sessionId: 's1', projectRoot: '/repo' });
  assert.equal(h.queries.length, 1);
  h.env.now += 1;
  await h.status.state({ refresh: true }, { sessionId: 's1', projectRoot: '/repo' });
  assert.equal(h.queries.length, 2);

  const stale = harness({
    disk: { sessions: { old: { root: '/repo', seenAt: 0, key: 'acme/repo||feature' } }, cache: {} },
  });
  stale.env.now = 7 * DAY + 1;
  await stale.status.tick();
  assert.equal(stale.gitCalls.length, 0);
  assert.equal(stale.env.disk?.sessions?.old, undefined);
});

test('徽标文案不超过 16 字，提示不超过 120 字', () => {
  const badge = badgeOf({
    number: 1234567890123,
    title: '标题'.repeat(80),
    url: 'https://github.com/acme/repo/pull/1',
    state: 'open',
    baseRefName: 'main',
    headRefName: 'feature',
    checks: { state: 'failing', total: 3, passed: 0, failed: 2, pending: 1 },
    review: { state: 'changes_requested' },
    mergeability: { state: 'conflicts', mergeStateStatus: 'DIRTY' },
    attention: 'conflicts',
  });
  assert.ok(badge.text.length <= 16);
  assert.ok(badge.text.startsWith('#'));
  assert.equal(badge.tone, 'danger');
  assert.ok(badge.tooltip.length <= 120);
  assert.match(badge.tooltip, /有冲突/);
  assert.match(badge.tooltip, /2 项检查失败/);
});

test('setBadges 失败不影响刷新', async () => {
  const h = harness({ badgeError: true });
  await see(h);
  const view = await h.status.state({}, { sessionId: 's1', projectRoot: '/repo' });
  assert.equal(view.number, 123);
});

test('删掉的会话不会让其余会话的徽标一直挂不上', async () => {
  const hostSessions = new Set(['gone', 'live']);
  const h = harness({ hostSessions });
  await see(h, 'gone');
  await see(h, 'live');
  assert.match(h.badge('live').text, /^#123/);
  const beforeDelete = structuredClone(h.env.disk);

  hostSessions.delete('gone');
  h.payloadFor = () => repoOf([prNode({ checks: [check('ci', 'COMPLETED', 'FAILURE', T2)] })]);
  h.env.now += 5 * MIN;
  await h.status.tick();
  assert.equal(h.badge('live').tone, 'danger');

  const restarted = harness({ disk: beforeDelete, hostSessions });
  assert.ok(beforeDelete.sessions.gone);
  restarted.env.now = h.env.now + 5 * MIN;
  await restarted.status.tick();
  assert.equal(restarted.badge('live')?.tone, 'success');
  const calls = restarted.badges.length;
  restarted.env.now += MIN;
  await restarted.status.tick();
  assert.equal(restarted.badges.length, calls);
  assert.equal(restarted.env.disk.sessions.gone, undefined);
});

test('侧栏有 PR 时画出卡片，没有就不画，首次和刷新会带 refresh', async () => {
  const html = await readFile(new URL('../packages/enso.github/view.html', import.meta.url), 'utf8');
  const script = html.match(/<script>\n([\s\S]*)\n {4}<\/script>\n {2}<\/body>/)[1];
  const pr = {
    number: 123,
    title: 'Fix <login>',
    url: 'https://github.com/acme/repo/pull/123',
    state: 'open',
    headRefName: 'feature',
    baseRefName: 'main',
    labels: {
      state: { text: '开放', tone: 'success' },
      checks: { text: '检查通过 1/1', tone: 'success' },
      review: { text: '已通过', tone: 'success' },
      merge: { text: '可合并', tone: 'success' },
    },
  };
  const boot = async (current) => {
    const calls = [];
    const timers = [];
    const app = {
      hidden: false,
      innerHTML: '',
      listeners: {},
      addEventListener(type, fn) {
        this.listeners[type] = fn;
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
    };
    const context = {
      document: {
        getElementById: (id) => (id === 'app' ? app : id === 'watch' ? { hidden: true } : null),
      },
      GithubWatch: { mount: () => ({ open() {} }) },
      ensoUI: { tooltip() {}, fill() {} },
      setTimeout(fn, ms) {
        timers.push({ fn, ms });
        return timers.length;
      },
      setInterval() {
        return 1;
      },
      clearTimeout() {},
      clearInterval() {},
    };
    context.window = context;
    context.enso = {
      call: async (method, args) => {
        calls.push([method, args]);
        if (method === 'list') return { repo: 'o/r', items: [] };
        if (method === 'state') {
          return { source: 'config', login: 'me', repo: 'o/r', watches: 0, pr: current };
        }
        return {};
      },
    };
    vm.runInNewContext(script, context);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    return { app, calls, timers };
  };

  const shown = await boot(pr);
  assert.equal(shown.calls[0][0], 'state');
  assert.equal(shown.calls[0][1].refresh, true);
  assert.match(shown.app.innerHTML, /data-pr="123"/);
  assert.match(shown.app.innerHTML, /data-open="https:\/\/github.com\/acme\/repo\/pull\/123"/);
  assert.match(shown.app.innerHTML, /Fix &lt;login&gt;/);
  assert.match(shown.app.innerHTML, /检查通过 1\/1/);
  assert.match(shown.app.innerHTML, /feature/);
  assert.ok(shown.app.innerHTML.indexOf('data-pr') < shown.app.innerHTML.indexOf('Issues'));

  const hidden = await boot(null);
  assert.equal(hidden.app.innerHTML.includes('data-pr'), false);
  assert.match(hidden.app.innerHTML, /Issues/);
});
