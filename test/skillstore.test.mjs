import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { activate } from '../packages/enso.skillstore/main.mjs';
import { createStore, parseDirectory } from '../packages/enso.skillstore/logic.mjs';

function blobSha(text) {
  const bytes = Buffer.from(text);
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function rsc({ source, skillId, name, installs }) {
  return `\\"source\\":\\"${source}\\",\\"skillId\\":\\"${skillId}\\",\\"name\\":\\"${name}\\",\\"installs\\":${installs}`;
}

function skillDoc(name, description, body = '正文') {
  return `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
}

function treeFrom(files, { sha = 'a'.repeat(40), truncated = false, extra = [] } = {}) {
  return {
    sha,
    truncated,
    tree: [
      ...Object.entries(files).map(([path, text]) => ({
        path,
        mode: '100644',
        type: 'blob',
        sha: blobSha(text),
        size: Buffer.byteLength(text),
      })),
      ...extra,
    ],
  };
}

function githubFetch({ files, tree, directory = '', search, fail }) {
  const calls = [];
  return {
    calls,
    async fetch(url, init) {
      calls.push({ url, init });
      if (fail) throw new Error('boom');
      if (url.includes('/api/search')) {
        if (search?.status) return { status: search.status, headers: {}, body: search.body || '' };
        return { status: 200, headers: {}, body: JSON.stringify(search) };
      }
      if (url.startsWith('https://www.skills.sh/')) return { status: 200, headers: {}, body: directory };
      if (url.includes('/git/trees/')) {
        if (tree?.status) return { status: tree.status, headers: tree.headers || {}, body: tree.body || '' };
        return { status: 200, headers: {}, body: JSON.stringify(tree) };
      }
      if (url.includes('raw.githubusercontent.com')) {
        const path = decodeURIComponent(new URL(url).pathname.split('/HEAD/')[1] || '');
        const text = files?.[path];
        if (text == null) return { status: 404, headers: {}, body: 'missing' };
        if (init?.responseType === 'base64') {
          return { status: 200, headers: {}, body: Buffer.from(text).toString('base64') };
        }
        return { status: 200, headers: {}, body: text };
      }
      return { status: 500, headers: {}, body: 'unexpected' };
    },
  };
}

async function temps() {
  const home = await mkdtemp(join(tmpdir(), 'skillstore-home-'));
  const data = await mkdtemp(join(tmpdir(), 'skillstore-data-'));
  const project = await mkdtemp(join(tmpdir(), 'skillstore-proj-'));
  return { home, data, project };
}

async function cleanup(dirs) {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
}

function skillsDir(home) {
  return join(home, '.agents', 'skills');
}

async function namesOf(home) {
  return readdir(skillsDir(home)).catch((error) => (error.code === 'ENOENT' ? [] : Promise.reject(error)));
}

test('目录 HTML 去重并丢掉非 GitHub 来源', () => {
  const html = [
    rsc({ source: 'acme/widgets', skillId: 'demo-skill', name: 'Demo', installs: 5 }),
    rsc({ source: 'acme/widgets', skillId: 'demo-skill', name: 'Later', installs: 9 }),
    rsc({ source: 'gitlab.com/acme', skillId: 'other', name: 'Other', installs: 4 }),
    '"source":"plain/repo","skillId":"nope","name":"No","installs":1',
  ].join('\n');
  const entries = parseDirectory(html);
  assert.deepEqual(entries, [
    { id: 'acme/widgets/demo-skill', source: 'acme/widgets', skillId: 'demo-skill', name: 'Demo', installs: 5 },
  ]);
  assert.deepEqual(parseDirectory(html), entries);
});

test('搜索走 api/search，失败时退回目录过滤', async () => {
  const html = [
    rsc({ source: 'acme/widgets', skillId: 'alpha-skill', name: 'Alpha', installs: 3 }),
    rsc({ source: 'acme/widgets', skillId: 'beta-skill', name: 'Beta', installs: 8 }),
  ].join('\n');
  const hit = githubFetch({
    directory: html,
    search: {
      skills: [{ source: 'acme/widgets', skillId: 'alpha-skill', name: 'Alpha', installs: 3, id: 'ignored' }],
      count: 1,
    },
  });
  const dirs = await Promise.all([0, 1, 2, 3].map(() => mkdtemp(join(tmpdir(), 'skillstore-dir-'))));
  const [home, data, dataB, dataC] = dirs;
  try {
    const store = createStore({ fetch: hit.fetch, homeDir: home, dataDir: data });
    const found = await store.list({ query: 'al' });
    assert.equal(found.origin, 'search');
    assert.equal(found.skills.length, 1);
    assert.equal(found.skills[0].id, 'acme/widgets/alpha-skill');
    assert.ok(hit.calls.some((call) => call.url.startsWith('https://www.skills.sh/api/search?q=al&limit=100')));
    assert.equal(hit.calls.some((call) => call.url === 'https://www.skills.sh/'), false);

    const fallbackFetch = githubFetch({ directory: html, search: { status: 500, body: 'nope' } });
    const fallback = createStore({ fetch: fallbackFetch.fetch, homeDir: home, dataDir: dataB });
    const local = await fallback.list({ query: 'beta' });
    assert.equal(local.origin, 'fallback');
    assert.deepEqual(local.skills.map((item) => item.skillId), ['beta-skill']);

    const short = githubFetch({ directory: html });
    const listed = createStore({ fetch: short.fetch, homeDir: home, dataDir: dataC });
    const page = await listed.list({ query: 'a' });
    assert.equal(page.origin, 'directory');
    assert.equal(short.calls.some((call) => call.url.includes('/api/search')), false);
    assert.ok(short.calls.some((call) => call.url === 'https://www.skills.sh/trending'));
  } finally {
    await cleanup(dirs);
  }
});

test('目录按安装量排序并分页', async () => {
  let html = '';
  for (let i = 1; i <= 31; i += 1) {
    html += rsc({
      source: 'acme/widgets',
      skillId: `skill-${String(i).padStart(2, '0')}`,
      name: `Skill ${i}`,
      installs: i,
    });
  }
  const net = githubFetch({ directory: html });
  const { home, data } = await temps();
  try {
    const store = createStore({ fetch: net.fetch, homeDir: home, dataDir: data });
    const first = await store.list({});
    assert.equal(first.skills.length, 30);
    assert.equal(first.hasMore, true);
    assert.equal(first.skills[0].installs, 31);
    const second = await store.list({ offset: 30 });
    assert.equal(second.skills.length, 1);
    assert.equal(second.hasMore, false);
    assert.equal(second.skills[0].skillId, 'skill-01');
  } finally {
    await cleanup([home, data]);
  }
});

test('目录名和 skillId 不同时按 frontmatter 定位，并返回 Plan', async () => {
  const name = 'vercel-react-best-practices';
  const doc = skillDoc(name, 'React 实践说明', '不要执行 <script>alert(1)</script>');
  const note = '参考';
  const files = {
    'skills/react-best-practices/SKILL.md': doc,
    'skills/react-best-practices/refs/a.md': note,
    'skills/other/SKILL.md': skillDoc('other-skill', '别的技能'),
  };
  const net = githubFetch({ files, tree: treeFrom(files, { sha: 'b'.repeat(40) }) });
  const { home, data, project } = await temps();
  const shadowA = join(project, '.agents', 'skills', name);
  const shadowB = join(project, '.pi', 'skills', name);
  await mkdir(shadowA, { recursive: true });
  await mkdir(shadowB, { recursive: true });
  try {
    const store = createStore({ fetch: net.fetch, homeDir: home, dataDir: data, projectRoot: project });
    const plan = await store.detail({ source: 'vercel-labs/agent-skills', skillId: name });
    assert.equal(plan.repoDir, 'skills/react-best-practices');
    assert.equal(plan.name, name);
    assert.equal(plan.id, `vercel-labs/agent-skills/${name}`);
    assert.equal(plan.description, 'React 实践说明');
    assert.equal(plan.skillMd, doc);
    assert.equal(plan.treeSha, 'b'.repeat(40));
    assert.equal(plan.state, 'absent');
    assert.equal(plan.target, join(skillsDir(home), name));
    assert.equal(plan.sourceUrl, `https://github.com/vercel-labs/agent-skills/tree/HEAD/skills/react-best-practices`);
    assert.deepEqual(
      plan.files.map((file) => file.path),
      ['SKILL.md', 'refs/a.md'],
    );
    assert.equal(plan.totalSize, Buffer.byteLength(doc) + Buffer.byteLength(note));
    assert.deepEqual(plan.shadows.sort(), [shadowA, shadowB].sort());
    const again = await store.detail({ source: 'vercel-labs/agent-skills', skillId: name });
    assert.equal(again.treeSha, plan.treeSha);
    assert.equal(net.calls.filter((call) => call.url.includes('/git/trees/')).length, 1);
  } finally {
    await cleanup([home, data, project]);
  }
});

test('父目录名等于 skillId 时不用别的同名 frontmatter', async () => {
  const files = {
    'nested/demo-skill/SKILL.md': skillDoc('demo-skill', '父目录这份'),
    'skills/decoy/SKILL.md': skillDoc('demo-skill', '诱饵'),
  };
  const net = githubFetch({ files, tree: treeFrom(files) });
  const { home, data } = await temps();
  try {
    const store = createStore({ fetch: net.fetch, homeDir: home, dataDir: data });
    const plan = await store.detail({ source: 'acme/widgets', skillId: 'demo-skill' });
    assert.equal(plan.repoDir, 'nested/demo-skill');
    assert.equal(plan.description, '父目录这份');
  } finally {
    await cleanup([home, data]);
  }
});

test('安装写入相同字节和来源记录，失败时不留目录', async () => {
  const skillId = 'demo-skill';
  const doc = skillDoc(skillId, '一个演示技能');
  const note = '附注';
  const files = {
    'skills/demo-skill/SKILL.md': doc,
    'skills/demo-skill/refs/a.md': note,
  };
  const tree = treeFrom(files, { sha: 'c'.repeat(40) });
  const { home, data } = await temps();
  try {
    const net = githubFetch({ files, tree });
    const store = createStore({ fetch: net.fetch, homeDir: home, dataDir: data, now: () => Date.parse('2024-01-02T03:04:05.000Z') });
    const plan = await store.detail({ source: 'acme/widgets', skillId });
    const expect = { treeSha: plan.treeSha, files: plan.files.map((file) => ({ path: file.path, sha: file.sha })) };
    const installed = await store.install({ source: 'acme/widgets', skillId, expect });
    assert.equal(installed.target, join(skillsDir(home), skillId));
    assert.equal(await readFile(join(installed.target, 'SKILL.md'), 'utf8'), doc);
    assert.equal(await readFile(join(installed.target, 'refs', 'a.md'), 'utf8'), note);
    const record = JSON.parse(await readFile(join(installed.target, '.skillstore.json'), 'utf8'));
    assert.equal(record.id, 'acme/widgets/demo-skill');
    assert.equal(record.repoDir, 'skills/demo-skill');
    assert.equal(record.treeSha, 'c'.repeat(40));
    assert.equal(record.installedAt, '2024-01-02T03:04:05.000Z');
    assert.deepEqual(record.files.map((file) => file.path), ['SKILL.md', 'refs/a.md']);
    const listed = await store.installed();
    assert.deepEqual(listed.skills.map((item) => item.id), ['acme/widgets/demo-skill']);
    assert.deepEqual(await namesOf(home), [skillId]);

    await assert.rejects(
      () => store.install({ source: 'acme/widgets', skillId, expect }),
      /确认覆盖/,
    );
    assert.equal(await readFile(join(installed.target, 'refs', 'a.md'), 'utf8'), note);
  } finally {
    await cleanup([home, data]);
  }
});

test('仓库里可执行的脚本装好后仍可执行，普通文件不带执行位', { skip: process.platform === 'win32' }, async () => {
  const skillId = 'run-skill';
  const files = {
    'skills/run-skill/SKILL.md': skillDoc(skillId, '带脚本的技能'),
    'skills/run-skill/scripts/run.sh': '#!/bin/sh\necho ok\n',
  };
  const tree = treeFrom(files);
  tree.tree.find((entry) => entry.path.endsWith('run.sh')).mode = '100755';
  const { home, data } = await temps();
  try {
    const store = createStore({ fetch: githubFetch({ files, tree }).fetch, homeDir: home, dataDir: data });
    const plan = await store.detail({ source: 'acme/widgets', skillId });
    const expect = { treeSha: plan.treeSha, files: plan.files.map((file) => ({ path: file.path, sha: file.sha })) };
    const { target } = await store.install({ source: 'acme/widgets', skillId, expect });
    assert.equal((await lstat(join(target, 'scripts', 'run.sh'))).mode & 0o111, 0o111);
    assert.equal((await lstat(join(target, 'SKILL.md'))).mode & 0o111, 0);
  } finally {
    await cleanup([home, data]);
  }
});

test('blob sha 或确认清单不一致时不留下目录', async () => {
  const skillId = 'demo-skill';
  const doc = skillDoc(skillId, '一个演示技能');
  const files = { 'skills/demo-skill/SKILL.md': doc };
  const tree = treeFrom(files, { sha: 'd'.repeat(40) });
  const { home, data } = await temps();
  try {
    const bad = githubFetch({ files: { 'skills/demo-skill/SKILL.md': `${doc}\nchanged\n` }, tree });
    const store = createStore({ fetch: bad.fetch, homeDir: home, dataDir: data });
    await assert.rejects(() => store.detail({ source: 'acme/widgets', skillId }), /文件校验失败/);
    const expect = { treeSha: tree.sha, files: [{ path: 'SKILL.md', sha: tree.tree[0].sha }] };
    await assert.rejects(() => store.install({ source: 'acme/widgets', skillId, expect }), /文件校验失败/);
    assert.deepEqual(await namesOf(home), []);

    const good = githubFetch({ files, tree });
    const flip = {
      fetch: (url, init) => (init?.responseType === 'base64' ? bad.fetch(url, init) : good.fetch(url, init)),
    };
    const flipped = createStore({ fetch: flip.fetch, homeDir: home, dataDir: data });
    const plan = await flipped.detail({ source: 'acme/widgets', skillId });
    assert.equal(plan.skillMd, doc);
    await assert.rejects(() => flipped.install({ source: 'acme/widgets', skillId, expect }), /文件校验失败/);
    assert.deepEqual(await namesOf(home), []);

    const ok = githubFetch({ files, tree });
    const other = createStore({ fetch: ok.fetch, homeDir: home, dataDir: data });
    await assert.rejects(
      () => other.install({
        source: 'acme/widgets',
        skillId,
        expect: { treeSha: 'e'.repeat(40), files: expect.files },
      }),
      /上游已更新，请重新查看后确认/,
    );
    assert.deepEqual(await namesOf(home), []);
  } finally {
    await cleanup([home, data]);
  }
});

test('不安全路径、符号链接和超限会被拒绝', async () => {
  const skillId = 'demo-skill';
  const doc = skillDoc(skillId, '一个演示技能');
  const base = treeFrom({ 'skills/demo-skill/SKILL.md': doc }).tree;
  const cases = [
    {
      extra: [{ path: 'skills/demo-skill/../../etc/passwd', mode: '100644', type: 'blob', sha: 'a'.repeat(40), size: 4 }],
      message: /路径不安全/,
    },
    {
      extra: [{ path: 'skills/demo-skill/link', mode: '120000', type: 'blob', sha: 'b'.repeat(40), size: 4 }],
      message: /符号链接/,
    },
    {
      extra: [{ path: 'skills/demo-skill/big.bin', mode: '100644', type: 'blob', sha: 'c'.repeat(40), size: 2 * 1024 * 1024 + 1 }],
      message: /超过 2MB/,
    },
  ];
  const { home, data } = await temps();
  try {
    for (const item of cases) {
      const dataDir = await mkdtemp(join(tmpdir(), 'skillstore-data-'));
      const net = githubFetch({
        files: { 'skills/demo-skill/SKILL.md': doc },
        tree: { sha: 'f'.repeat(40), truncated: false, tree: [...base, ...item.extra] },
      });
      const store = createStore({ fetch: net.fetch, homeDir: home, dataDir });
      await assert.rejects(() => store.detail({ source: 'acme/widgets', skillId }), item.message);
      assert.deepEqual(await namesOf(home), []);
      await rm(dataDir, { recursive: true, force: true });
    }
    const many = base.slice();
    for (let i = 0; i < 200; i += 1) {
      many.push({ path: `skills/demo-skill/f${i}.txt`, mode: '100644', type: 'blob', sha: '1'.repeat(40), size: 1 });
    }
    const crowded = githubFetch({
      files: { 'skills/demo-skill/SKILL.md': doc },
      tree: { sha: 'f'.repeat(40), truncated: false, tree: many },
    });
    const crowdedData = await mkdtemp(join(tmpdir(), 'skillstore-data-'));
    const crowdedStore = createStore({ fetch: crowded.fetch, homeDir: home, dataDir: crowdedData });
    await assert.rejects(() => crowdedStore.detail({ source: 'acme/widgets', skillId }), /超过 200/);
    await rm(crowdedData, { recursive: true, force: true });

    const heavy = [
      ...base,
      { path: 'skills/demo-skill/a.bin', mode: '100644', type: 'blob', sha: '2'.repeat(40), size: 2000000 },
      { path: 'skills/demo-skill/b.bin', mode: '100644', type: 'blob', sha: '3'.repeat(40), size: 2000000 },
      { path: 'skills/demo-skill/c.bin', mode: '100644', type: 'blob', sha: '4'.repeat(40), size: 2000000 },
    ];
    const heavyNet = githubFetch({
      files: { 'skills/demo-skill/SKILL.md': doc },
      tree: { sha: 'f'.repeat(40), truncated: false, tree: heavy },
    });
    const heavyData = await mkdtemp(join(tmpdir(), 'skillstore-data-'));
    const heavyStore = createStore({ fetch: heavyNet.fetch, homeDir: home, dataDir: heavyData });
    await assert.rejects(() => heavyStore.detail({ source: 'acme/widgets', skillId }), /超过 5MB/);
    await rm(heavyData, { recursive: true, force: true });
  } finally {
    await cleanup([home, data]);
  }
});

test('五种安装状态里，本机技能和其他来源不会被覆盖', async () => {
  const skillId = 'demo-skill';
  const doc = skillDoc(skillId, '一个演示技能');
  const files = { 'skills/demo-skill/SKILL.md': doc };
  const tree = treeFrom(files, { sha: 'a'.repeat(40) });
  const { home, data } = await temps();
  const root = skillsDir(home);
  await mkdir(root, { recursive: true });
  try {
    const net = githubFetch({ files, tree });
    const store = createStore({ fetch: net.fetch, homeDir: home, dataDir: data });
    const plan = await store.detail({ source: 'acme/widgets', skillId });
    const expect = { treeSha: plan.treeSha, files: plan.files.map((file) => ({ path: file.path, sha: file.sha })) };
    const target = join(root, skillId);

    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'keep.txt'), 'local');
    await assert.rejects(() => store.install({ source: 'acme/widgets', skillId, expect, overwrite: true }), /本机技能/);
    assert.equal(await readFile(join(target, 'keep.txt'), 'utf8'), 'local');

    await writeFile(join(target, '.skillstore.json'), JSON.stringify({ id: 'other/repo/demo-skill' }));
    await assert.rejects(() => store.install({ source: 'acme/widgets', skillId, expect, overwrite: true }), /另一个来源/);
    assert.equal(await readFile(join(target, 'keep.txt'), 'utf8'), 'local');

    await rm(target, { recursive: true });
    await writeFile(target, 'not-a-dir');
    await assert.rejects(() => store.install({ source: 'acme/widgets', skillId, expect }), /不是普通目录/);
    assert.equal(await readFile(target, 'utf8'), 'not-a-dir');
    await rm(target);

    const linkTo = join(home, 'elsewhere');
    await mkdir(linkTo, { recursive: true });
    await writeFile(join(linkTo, 'safe.txt'), 'safe');
    await symlink(linkTo, target);
    await assert.rejects(() => store.install({ source: 'acme/widgets', skillId, expect }), /不是普通目录/);
    assert.equal(await readFile(join(linkTo, 'safe.txt'), 'utf8'), 'safe');
    assert.equal((await lstat(target)).isSymbolicLink(), true);
    await rm(target);

    await store.install({ source: 'acme/widgets', skillId, expect });
    await writeFile(join(target, 'old.txt'), 'old');
    await assert.rejects(() => store.install({ source: 'acme/widgets', skillId, expect, overwrite: true }), /改过/);
    assert.equal(await readFile(join(target, 'old.txt'), 'utf8'), 'old');
    await rm(join(target, 'old.txt'));
    await store.install({ source: 'acme/widgets', skillId, expect, overwrite: true });
    assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), doc);
    assert.deepEqual(await namesOf(home), [skillId]);
  } finally {
    await cleanup([home, data]);
  }
});

test('大小写或 Unicode 规范化后同名、Windows 会吞掉的尾点尾空格，都算路径冲突', async () => {
  const skillId = 'demo-skill';
  const doc = skillDoc(skillId, '一个演示技能');
  const base = treeFrom({ 'skills/demo-skill/SKILL.md': doc }).tree;
  const blob = (path) => ({ path, mode: '100644', type: 'blob', sha: '5'.repeat(40), size: 4 });
  const cases = [
    [blob('skills/demo-skill/skill.md')],
    [blob('skills/demo-skill/refs/caf\u00e9.md'), blob('skills/demo-skill/refs/cafe\u0301.md')],
    [blob('skills/demo-skill/SKILL.md.')],
    [blob('skills/demo-skill/SKILL.md ')],
  ];
  const { home, data } = await temps();
  try {
    for (const extra of cases) {
      const dataDir = await mkdtemp(join(tmpdir(), 'skillstore-data-'));
      const net = githubFetch({
        files: { 'skills/demo-skill/SKILL.md': doc },
        tree: { sha: 'f'.repeat(40), truncated: false, tree: [...base, ...extra] },
      });
      const store = createStore({ fetch: net.fetch, homeDir: home, dataDir });
      await assert.rejects(() => store.detail({ source: 'acme/widgets', skillId }), /路径/, extra[extra.length - 1].path);
      assert.deepEqual(await namesOf(home), []);
      await rm(dataDir, { recursive: true, force: true });
    }
  } finally {
    await cleanup([home, data]);
  }
});

test('改过或后加了文件的技能，卸载和覆盖都不会动它', async () => {
  const skillId = 'demo-skill';
  const doc = skillDoc(skillId, '一个演示技能');
  const files = { 'skills/demo-skill/SKILL.md': doc, 'skills/demo-skill/refs/a.md': '附注' };
  const { home, data } = await temps();
  const root = skillsDir(home);
  try {
    const store = createStore({ fetch: githubFetch({ files, tree: treeFrom(files) }).fetch, homeDir: home, dataDir: data });
    const plan = await store.detail({ source: 'acme/widgets', skillId });
    const expect = { treeSha: plan.treeSha, files: plan.files.map((file) => ({ path: file.path, sha: file.sha })) };
    const { target } = await store.install({ source: 'acme/widgets', skillId, expect });

    await mkdir(join(target, 'notes'), { recursive: true });
    await writeFile(join(target, 'notes', 'mine.txt'), '我的笔记');
    await assert.rejects(() => store.uninstall({ name: skillId }), /改过.*notes\/mine\.txt/);
    await assert.rejects(() => store.install({ source: 'acme/widgets', skillId, expect, overwrite: true }), /改过/);
    const again = await store.detail({ source: 'acme/widgets', skillId });
    assert.notEqual(again.state, 'store-same');
    assert.deepEqual(again.changed, ['notes/mine.txt']);
    assert.equal(await readFile(join(target, 'notes', 'mine.txt'), 'utf8'), '我的笔记');
    await rm(join(target, 'notes'), { recursive: true });

    await writeFile(join(target, 'SKILL.md'), `${doc}\n我加的一行\n`);
    await assert.rejects(() => store.uninstall({ name: skillId }), /改过.*SKILL\.md/);
    assert.match(await readFile(join(target, 'SKILL.md'), 'utf8'), /我加的一行/);
    await writeFile(join(target, 'SKILL.md'), doc);

    await store.uninstall({ name: skillId });
    await assert.rejects(() => lstat(target), { code: 'ENOENT' });

    const fake = join(root, 'fake-skill');
    await mkdir(fake, { recursive: true });
    await writeFile(join(fake, 'SKILL.md'), 'mine');
    await writeFile(join(fake, '.skillstore.json'), JSON.stringify({ id: 'acme/widgets/fake-skill' }));
    await assert.rejects(() => store.uninstall({ name: 'fake-skill' }), /改过/);
    assert.equal(await readFile(join(fake, 'SKILL.md'), 'utf8'), 'mine');
  } finally {
    await cleanup([home, data]);
  }
});

test('卸载只删除商店安装的目录', async () => {
  const skillId = 'demo-skill';
  const doc = skillDoc(skillId, '一个演示技能');
  const files = { 'skills/demo-skill/SKILL.md': doc };
  const { home, data } = await temps();
  const root = skillsDir(home);
  await mkdir(root, { recursive: true });
  try {
    const net = githubFetch({ files, tree: treeFrom(files) });
    const store = createStore({ fetch: net.fetch, homeDir: home, dataDir: data });
    const plan = await store.detail({ source: 'acme/widgets', skillId });
    await store.install({
      source: 'acme/widgets',
      skillId,
      expect: { treeSha: plan.treeSha, files: plan.files.map((file) => ({ path: file.path, sha: file.sha })) },
    });
    await mkdir(join(root, 'my-skill'), { recursive: true });
    await writeFile(join(root, 'my-skill', 'SKILL.md'), 'mine');
    await assert.rejects(() => store.uninstall({ name: 'my-skill' }), /只会卸载技能商店/);
    assert.equal(await readFile(join(root, 'my-skill', 'SKILL.md'), 'utf8'), 'mine');
    await assert.rejects(() => store.uninstall({ name: '../my-skill' }), /技能名不合法/);
    await assert.rejects(() => store.uninstall({ name: 'a--b' }), /技能名不合法/);
    const removed = await store.uninstall({ name: skillId });
    assert.equal(removed.name, skillId);
    await assert.rejects(() => lstat(join(root, skillId)));
    assert.equal((await lstat(join(root, 'my-skill'))).isDirectory(), true);
  } finally {
    await cleanup([home, data]);
  }
});

test('网络失败和 GitHub 限流给出可读原因', async () => {
  const { home, data } = await temps();
  try {
    const down = githubFetch({ fail: true });
    const broken = createStore({ fetch: down.fetch, homeDir: home, dataDir: data });
    await assert.rejects(() => broken.list({}), /网络请求失败：www\.skills\.sh/);

    const http = githubFetch({ directory: '', search: { status: 500, body: '' } });
    http.fetch = async (url) => {
      if (url.startsWith('https://www.skills.sh/')) return { status: 500, headers: {}, body: '' };
      return { status: 500, headers: {}, body: '' };
    };
    const httpStore = createStore({ fetch: http.fetch, homeDir: home, dataDir: data });
    await assert.rejects(() => httpStore.list({}), /请求失败（HTTP 500）：www\.skills\.sh/);

    const limited = githubFetch({
      files: {},
      tree: {
        status: 403,
        headers: { 'x-ratelimit-reset': String(1_700_000_000 + 90) },
        body: '',
      },
    });
    const clock = createStore({
      fetch: limited.fetch,
      homeDir: home,
      dataDir: data,
      now: () => 1_700_000_000_000,
    });
    await assert.rejects(
      () => clock.detail({ source: 'acme/widgets', skillId: 'demo-skill' }),
      /GitHub 接口限流，约 2 分钟后再试/,
    );
  } finally {
    await cleanup([home, data]);
  }
});

test('截断的文件树找不到技能时说明原因', async () => {
  const files = { 'skills/other/SKILL.md': skillDoc('other-skill', '别的') };
  const net = githubFetch({ files, tree: treeFrom(files, { truncated: true }) });
  const { home, data } = await temps();
  try {
    const store = createStore({ fetch: net.fetch, homeDir: home, dataDir: data });
    await assert.rejects(
      () => store.detail({ source: 'acme/widgets', skillId: 'demo-skill' }),
      /文件树被截断/,
    );
  } finally {
    await cleanup([home, data]);
  }
});

test('清单权限、域名和方法超时与约定一致', async () => {
  const manifest = JSON.parse(await readFile(new URL('../packages/enso.skillstore/enso-plugin.json', import.meta.url), 'utf8'));
  const readme = await readFile(new URL('../packages/enso.skillstore/README.md', import.meta.url), 'utf8');
  assert.deepEqual(manifest.permissions, ['ui.view', 'net.fetch']);
  assert.deepEqual(manifest.net.domains, ['www.skills.sh', 'api.github.com', 'raw.githubusercontent.com']);
  assert.equal(manifest.version, '0.1.0');
  assert.equal(manifest.engines.enso, '>=0.2.14');
  assert.match(readme, /0\.1\.0/);
  assert.doesNotMatch(readme, /benchmark|跑分|评测/i);
  const names = manifest.contributes.methods.map((item) => item.name);
  assert.deepEqual(names, ['list', 'detail', 'install', 'uninstall', 'installed']);
  for (const item of manifest.contributes.methods) {
    assert.equal(Number.isInteger(item.timeoutMs), true);
    assert.ok(item.timeoutMs >= 1000 && item.timeoutMs <= 120000);
  }
  const seen = [];
  activate({
    dataDir: tmpdir(),
    project: {},
    net: { fetch() {} },
    renderer: { handle(name) { seen.push(name); } },
  });
  assert.deepEqual(seen, names);
});
