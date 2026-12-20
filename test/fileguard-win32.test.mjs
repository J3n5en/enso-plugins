/**
 * 回归网：Git Bash 的 /j/... 曾被 win32 的 path.resolve 算成 C:\j\... 而拒写。
 * 模拟方式：子进程把 `node:path` 换成 win32 实现（见 fileguard-win32-hooks.mjs），
 * 把 process.platform 标成 win32、把进程 cwd 固定在 `C:\`。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const selfPath = fileURLToPath(import.meta.url);
const hooksUrl = new URL('./fileguard-win32-hooks.mjs', import.meta.url).href;
const registerEntry =
  'data:text/javascript,' + encodeURIComponent(`import{register}from'node:module';register(${JSON.stringify(hooksUrl)});`);

const PROJECT_ROOT = 'J:\\code\\xx';
const EXPECTED = 'J:\\code\\xx\\Temp\\scripts\\smoke.txt';
const COMMAND = 'echo hi > /j/code/xx/Temp/scripts/smoke.txt';

const CASES = [
  ['dialect', '/j/code/xx/Temp/scripts/smoke.txt', undefined, EXPECTED],
  ['dialect', '/mnt/j/code/xx/Temp/scripts/smoke.txt', undefined, EXPECTED],
  ['dialect', '/cygdrive/j/code/xx/Temp/scripts/smoke.txt', undefined, EXPECTED],
  ['dialect', '/J/code/xx', undefined, 'J:\\code\\xx'],
  ['dialect', '/mnt/d/data/x.txt', undefined, 'D:\\data\\x.txt'],
  ['dialect', '/cygdrive/c/Users/me/AppData/Local/Temp/x.log', undefined, 'C:\\Users\\me\\AppData\\Local\\Temp\\x.log'],
  ['posix', '/usr/bin/env', undefined, 'C:\\usr\\bin\\env'],
  ['posix', '/tmp/x', undefined, 'C:\\tmp\\x'],
  ['posix', '/etc/hosts', undefined, 'C:\\etc\\hosts'],
  ['posix', '/opt/tool/bin/x', undefined, 'C:\\opt\\tool\\bin\\x'],
  ['posix', '/j', undefined, 'C:\\j'],
  ['posix', '/mnt/j', undefined, 'C:\\mnt\\j'],
  ['posix', '/cygdrive/j', undefined, 'C:\\cygdrive\\j'],
  ['posix', '/json/x', undefined, 'C:\\json\\x'],
  ['posix', 'Temp/scripts/a.txt', PROJECT_ROOT, 'J:\\code\\xx\\Temp\\scripts\\a.txt'],
  ['posix', './out.txt', PROJECT_ROOT, 'J:\\code\\xx\\out.txt'],
  ['posix', 'J:\\code\\xx\\Temp\\a.txt', undefined, 'J:\\code\\xx\\Temp\\a.txt'],
  ['posix', '\\\\server\\share\\a.txt', undefined, '\\\\server\\share\\a.txt'],
];

/**
 * 经真实入口 onToolCall 判定的写入。各入口的路径语义不同：
 * - write / edit 走 pi 的 normalizeWindowsShellPath：/j、/mnt/j、/cygdrive/j 都是 J:，`..` 在映射后按 win32 收拢；
 * - bash 是 Git Bash：只有 /j 是盘符，/mnt/j、/cygdrive/j 是 MSYS 根下的普通目录，`/j/..` 是 MSYS 根；
 * - powershell 不认任何盘符方言，/j/... 是「当前盘根\j\...」。
 * want 为字符串时是判定目标的精确值；为 'outside' 时真实落点在 MSYS 根或别的目录，只要求不被算进项目根。
 */
const ENTRY_CASES = [
  ['bash', 'echo hi > /j/code/xx/Temp/a.txt', 'J:\\code\\xx\\Temp\\a.txt'],
  ['bash', 'echo hi > /J/code//xx/./Temp/a.txt', 'J:\\code\\xx\\Temp\\a.txt'],
  ['bash', 'echo hi > /j/code/xx/../../../c/Windows/x.txt', 'C:\\Windows\\x.txt'],
  ['bash', 'echo hi > /j/code/xx/../../../c/Windows', 'C:\\Windows'],
  ['bash', 'echo hi > /j/../code/xx/Temp/a.txt', 'outside'],
  ['bash', 'mkdir -p /mnt/j/code/xx/Temp/out', 'outside'],
  ['bash', 'mkdir -p /cygdrive/j/code/xx/Temp/out', 'outside'],
  ['powershell', 'Set-Content /j/code/xx/Temp/a.txt hi', 'outside'],
  ['write', '/j/code/xx/Temp/a.txt', 'J:\\code\\xx\\Temp\\a.txt'],
  ['write', '/mnt/j/code/xx/Temp/a.txt', 'J:\\code\\xx\\Temp\\a.txt'],
  ['write', '/cygdrive/j/code/xx/Temp/a.txt', 'J:\\code\\xx\\Temp\\a.txt'],
  ['write', '/j/../code/xx/a.txt', 'J:\\code\\xx\\a.txt'],
];

/**
 * 用户报的三个落点。它们只有在「没有解析出项目根」时才会算成这三个绝对路径：
 * 单前导反斜杠取进程 cwd 所在盘，两段相对路径取进程 cwd 的根。
 */
const NO_ROOT_CASES = [
  ['\\j\\code\\xxxx\\Temp\\out', 'J:\\j\\code\\xxxx\\Temp\\out'],
  ['proc\\definitely-not-writable', 'J:\\proc\\definitely-not-writable'],
  ['root\\ghreadme', 'J:\\root\\ghreadme'],
];

if (process.argv.includes('--sim')) {
  // win32 的 path.resolve 用「当前盘 + 剩余段」解释 /j/...，当前盘来自进程 cwd，
  // 而插件进程 cwd 在 C 盘。这两条就是线上触发条件。
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.cwd = () => 'C:\\';

  const { classify, driveOf, isRelativeTo, resolvePath } = await import(
    '../packages/enso.fileguard/lib/guard.mjs'
  );
  const { fileToolTargets, onToolCall, shellTargets } = await import('../packages/enso.fileguard/main.mjs');

  const targets = shellTargets(COMMAND);
  const result = classify(targets[0], PROJECT_ROOT);
  const [writeTarget] = fileToolTargets('write', { path: '/j/code/xx/Temp/scripts/tool.txt' });

  // 模拟里没有真实的 J: 盘，规范化失败会让每次写入都被拒；拒绝原因里带着守卫判定的目标路径。
  const entries = [];
  for (const [tool, input, want] of ENTRY_CASES) {
    const toolInput = tool === 'write' ? { path: input, content: 'x' } : { command: input };
    const hit = await onToolCall({ toolName: tool, input: toolInput }, { projectRoot: PROJECT_ROOT, sessionId: 's' });
    const judged = /（([^）]+)）。原因/.exec(hit?.reason ?? '')?.[1] ?? null;
    entries.push({ tool, input, want, judged, insideRoot: judged ? isRelativeTo(judged, PROJECT_ROOT) : null });
  }

  process.stdout.write(
    JSON.stringify({
      platform: process.platform,
      cwd: process.cwd(),
      command: COMMAND,
      targets,
      computed: result.path,
      expected: EXPECTED,
      drive: driveOf(result.path),
      insideRoot: isRelativeTo(result.path, PROJECT_ROOT),
      allowed: result.allowed,
      reasons: result.reasons,
      writePath: resolvePath(writeTarget),
      cases: CASES.map(([kind, input, base, want]) => ({ kind, input, base, want, got: resolvePath(input, base) })),
      entries,
    })
  );
  process.exit(0);
}

if (process.argv.includes('--sim-noroot')) {
  // 用户报的三个落点：没有已打开的项目根，插件进程 cwd 在被写入的那块盘上。
  // 假 fs（FG_WIN32_FS=1）让 canonicalize 在模拟里也能成功，allowed 才是真的判定。
  const winEnv = {
    SystemDrive: 'C:',
    SystemRoot: 'C:\\Windows',
    windir: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\tester',
    HOME: 'C:\\Users\\tester',
    APPDATA: 'C:\\Users\\tester\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
    TEMP: 'C:\\Users\\tester\\AppData\\Local\\Temp',
    TMP: 'C:\\Users\\tester\\AppData\\Local\\Temp',
    TMPDIR: 'C:\\Users\\tester\\AppData\\Local\\Temp',
    ProgramFiles: 'C:\\Program Files',
    ProgramData: 'C:\\ProgramData',
    PUBLIC: 'C:\\Users\\Public',
  };
  for (const [key, value] of Object.entries(winEnv)) process.env[key] = value;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.cwd = () => process.env.FG_CWD;

  const { classify } = await import('../packages/enso.fileguard/lib/guard.mjs');
  const { onToolCall } = await import('../packages/enso.fileguard/main.mjs');

  const entries = [];
  for (const [input, want] of NO_ROOT_CASES) {
    const verdict = classify(input, null, { shell: 'bash' });
    const call = { toolName: 'write', input: { path: input, content: 'x' } };
    const hit = await onToolCall(call, { sessionId: 's', projectRemote: false });
    const remoteHit = await onToolCall(call, { sessionId: 's', projectRemote: true });
    const oldHostHit = await onToolCall(call, { sessionId: 's' });
    entries.push({
      input,
      want,
      path: verdict.path,
      allowed: verdict.allowed,
      reasons: verdict.reasons,
      blocked: Boolean(hit?.block),
      reason: hit?.reason ?? null,
      remoteBlocked: Boolean(remoteHit?.block),
      oldHostBlocked: Boolean(oldHostHit?.block),
    });
  }

  const ROOT = 'J:\\code\\xx';
  const negatives = [];
  const check = (label, input, root, options = {}) => {
    const verdict = classify(input, root, { shell: 'bash', ...options });
    negatives.push({ label, input, root, allowed: verdict.allowed, path: verdict.path, reasons: verdict.reasons });
  };
  // 项目根在 J 盘时，相对路径照旧算进项目里
  check('insideRel', 'proc\\definitely-not-writable', ROOT);
  check('insideSrc', 'src\\a.ts', ROOT);
  // 项目自己的 Temp 照旧放行
  check('projectTemp', 'J:\\code\\xx\\Temp\\out\\x.txt', ROOT);
  // UNC 目标保持原判定：项目外、默认拒绝，用户点名才放行
  check('uncOutside', '\\\\server\\share\\x.txt', ROOT);
  check('uncExplicit', '\\\\server\\share\\x.txt', ROOT, { explicit: true });
  // 没有项目根时，垃圾目录仍然硬拒（点名也不行）
  check('junkNoRoot', 'C:\\Windows\\System32\\x.dll', null);
  check('junkNoRootExplicit', 'C:\\Windows\\System32\\x.dll', null, { explicit: true });
  // 没有项目根时，用户点名的绝对路径仍然可以写
  check('namedNoRoot', 'D:\\data\\x.txt', null, { explicit: true });
  check('namedNoRootSystem', 'C:\\j\\code\\xxxx\\Temp\\out', null, { explicit: true });
  // 项目本身在系统盘时，项目内路径照旧放行
  check('projectOnC', 'src\\a.ts', 'C:\\code\\xx');

  process.stdout.write(JSON.stringify({ cwd: process.cwd(), entries, negatives }));
  process.exit(0);
}

if (process.argv.includes('--sim-session')) {
  // 会话临时目录的大小写变体：CASE_INSENSITIVE 分支必须真正生效，自己的目录放行、别的会话拒绝。
  const winEnv = {
    SystemDrive: 'C:',
    SystemRoot: 'C:\\Windows',
    windir: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\tester',
    HOME: 'C:\\Users\\tester',
    APPDATA: 'C:\\Users\\tester\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
    TEMP: 'C:\\Users\\tester\\AppData\\Local\\Temp',
    TMP: 'C:\\Users\\tester\\AppData\\Local\\Temp',
    TMPDIR: 'C:\\Users\\tester\\AppData\\Local\\Temp',
    ProgramFiles: 'C:\\Program Files',
    ProgramData: 'C:\\ProgramData',
    PUBLIC: 'C:\\Users\\Public',
  };
  for (const [key, value] of Object.entries(winEnv)) process.env[key] = value;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.cwd = () => 'J:\\';

  const { classify, isRelativeTo } = await import('../packages/enso.fileguard/lib/guard.mjs');
  const ROOT = 'J:\\code\\xx';
  const cases = [
    ['ownCaseVariant', 'J:\\code\\xx\\TEMP\\SESSIONS\\s1\\out\\x.txt', 'S1'],
    ['otherSessionCaseVariant', 'J:\\code\\xx\\Temp\\SESSIONS\\S2\\x.txt', 'S1'],
    ['otherSessionMixedCase', 'J:\\code\\xx\\TEMP\\sessions\\s2\\x.txt', 'S1'],
  ];
  const out = cases.map(([label, input, sessionId]) => {
    const verdict = classify(input, ROOT, { sessionId });
    return { label, input, allowed: verdict.allowed, reasons: verdict.reasons, path: verdict.path };
  });
  const rel = {
    ciTrue: isRelativeTo('J:\\code\\xx\\TEMP\\sessions', 'J:\\code\\xx\\Temp\\sessions', {
      caseInsensitive: true,
    }),
  };
  process.stdout.write(JSON.stringify({ out, rel }));
  process.exit(0);
}

function runWin32Sim() {
  const child = spawnSync(process.execPath, ['--import', registerEntry, selfPath, '--sim'], { encoding: 'utf8' });
  assert.equal(child.status, 0, `win32 模拟子进程失败：${child.stderr || child.stdout}`);
  return JSON.parse(child.stdout);
}

function runNoRootSim(cwd) {
  const child = spawnSync(process.execPath, ['--import', registerEntry, selfPath, '--sim-noroot'], {
    encoding: 'utf8',
    env: { ...process.env, FG_WIN32_FS: '1', FG_CWD: cwd },
  });
  assert.equal(child.status, 0, `no-root win32 模拟子进程失败：${child.stderr || child.stdout}`);
  return JSON.parse(child.stdout);
}

function runSessionSim() {
  const child = spawnSync(process.execPath, ['--import', registerEntry, selfPath, '--sim-session'], {
    encoding: 'utf8',
    env: { ...process.env, FG_WIN32_FS: '1' },
  });
  assert.equal(child.status, 0, `session win32 模拟子进程失败：${child.stderr || child.stdout}`);
  return JSON.parse(child.stdout);
}

const sim = runWin32Sim();

test('win32 语义下 shell 重定向目标按 Git Bash 方言落盘到 J 盘', () => {
  assert.deepEqual(sim.targets, ['/j/code/xx/Temp/scripts/smoke.txt'], '目标抽取本身不该变');
  assert.equal(sim.platform, 'win32');
  assert.equal(
    sim.computed,
    sim.expected,
    `命令 \`${sim.command}\` 的目标被算成 ${sim.computed}，应为 ${sim.expected}（cwd ${sim.cwd}）`
  );
  assert.equal(sim.drive, 'j:', `目标盘符被算成 ${sim.drive}，应为项目所在的 j:`);
  assert.equal(sim.insideRoot, true, `${sim.computed} 未被判定在项目根 ${PROJECT_ROOT} 内`);
});

test('win32 语义下 write 工具的 /j/... 目标同样落盘到 J 盘', () => {
  assert.equal(sim.writePath, 'J:\\code\\xx\\Temp\\scripts\\tool.txt');
});

test('/j、/mnt/j、/cygdrive/j 三种盘符方言都映射到 J 盘', () => {
  const dialect = sim.cases.filter((item) => item.kind === 'dialect');
  assert.equal(dialect.length, 6);
  for (const { input, got, want } of dialect) {
    assert.equal(got, want, `${input} 解析成 ${got}，应为 ${want}`);
  }
});

test('非盘符方言的 posix 路径与相对路径不被误映射', () => {
  const posix = sim.cases.filter((item) => item.kind === 'posix');
  assert.equal(posix.length, 12);
  for (const { input, base, got, want } of posix) {
    const label = base ? `${input}（base ${base}）` : input;
    assert.equal(got, want, `${label} 解析成 ${got}，应为 ${want}`);
  }
});

test('各写入入口按自己的路径语义判定盘符方言与 ..，不把项目外的落点算进项目根', () => {
  assert.equal(sim.entries.length, ENTRY_CASES.length);
  const wrong = sim.entries
    .filter(({ want, judged, insideRoot }) => !judged || (want === 'outside' ? insideRoot !== false : judged !== want))
    .map(({ tool, input, want, judged }) =>
      want === 'outside'
        ? `${tool}: ${input} → ${judged}（被算进项目根 ${PROJECT_ROOT}，真实落点不在项目里）`
        : `${tool}: ${input} → ${judged}，应为 ${want}`
    );
  assert.deepEqual(wrong, []);
});

test('没有项目根时，\\j\\…、相对路径与 root\\… 都不再按插件进程 cwd 放行', () => {
  const noRoot = runNoRootSim('J:\\');
  assert.equal(noRoot.entries.length, NO_ROOT_CASES.length);
  const wrong = noRoot.entries
    .filter(({ want, path, allowed, blocked }) => path !== want || allowed || !blocked)
    .map(
      ({ input, want, path, allowed, blocked, reasons }) =>
        `${input} → ${path}（应为 ${want}），allowed=${allowed}，blocked=${blocked}（${reasons.join('; ')}）`
    );
  assert.deepEqual(wrong, []);
});

test('拒绝理由说明没有项目根，并给出可执行的下一步', () => {
  const noRoot = runNoRootSim('J:\\');
  const missing = noRoot.entries.filter(({ reason }) => !/没有已打开的项目/.test(reason ?? ''));
  assert.deepEqual(
    missing.map(({ input, reason }) => `${input} → ${reason}`),
    []
  );
});

test('SSH 会话（projectRemote=true）与旧宿主（无该字段）下，同样三个落点不被拦', () => {
  for (const cwd of ['J:\\', 'C:\\']) {
    const noRoot = runNoRootSim(cwd);
    assert.deepEqual(
      noRoot.entries.filter(({ remoteBlocked, oldHostBlocked }) => remoteBlocked || oldHostBlocked).map(({ input }) => input),
      [],
      `cwd ${cwd}`
    );
  }
});

test('插件进程 cwd 在 C 盘时，同样的落点被算成 C 盘并拒绝', () => {
  const noRoot = runNoRootSim('C:\\');
  assert.deepEqual(
    noRoot.entries.map(({ path }) => path),
    ['C:\\j\\code\\xxxx\\Temp\\out', 'C:\\proc\\definitely-not-writable', 'C:\\root\\ghreadme']
  );
  assert.deepEqual(
    noRoot.entries.filter(({ allowed, blocked }) => allowed || !blocked).map(({ input }) => input),
    []
  );
});

test('收紧判定不影响合法路径：项目内相对路径、项目 Temp、UNC 与用户点名保持原判定', () => {
  const { negatives } = runNoRootSim('J:\\');
  const got = Object.fromEntries(negatives.map((item) => [item.label, item]));
  assert.equal(got.insideRel.allowed, true, got.insideRel.reasons.join('; '));
  assert.equal(got.insideRel.path, 'J:\\code\\xx\\proc\\definitely-not-writable');
  assert.equal(got.insideSrc.allowed, true, got.insideSrc.reasons.join('; '));
  assert.equal(got.projectTemp.allowed, true, got.projectTemp.reasons.join('; '));
  assert.equal(got.uncOutside.allowed, false);
  assert.equal(got.uncExplicit.allowed, true, got.uncExplicit.reasons.join('; '));
  assert.equal(got.junkNoRoot.allowed, false);
  assert.equal(got.junkNoRootExplicit.allowed, false);
  assert.equal(got.namedNoRoot.allowed, true, got.namedNoRoot.reasons.join('; '));
  assert.equal(got.namedNoRootSystem.allowed, true, got.namedNoRootSystem.reasons.join('; '));
  assert.equal(got.projectOnC.allowed, true, got.projectOnC.reasons.join('; '));
});

const sessionSim = runSessionSim();

test('win32 模拟：会话临时目录的大小写变体仍按同一会话命名空间判定', () => {
  const got = Object.fromEntries(sessionSim.out.map((item) => [item.label, item]));
  assert.equal(got.ownCaseVariant.allowed, true, got.ownCaseVariant.reasons.join('; '));
  assert.equal(
    got.otherSessionCaseVariant.allowed,
    false,
    `reasons=${JSON.stringify(got.otherSessionCaseVariant.reasons)}`
  );
  assert.ok(got.otherSessionCaseVariant.reasons[0].startsWith("another session's temp dir"));
  assert.equal(
    got.otherSessionMixedCase.allowed,
    false,
    `reasons=${JSON.stringify(got.otherSessionMixedCase.reasons)}`
  );
  assert.ok(got.otherSessionMixedCase.reasons[0].startsWith("another session's temp dir"));
  assert.equal(sessionSim.rel.ciTrue, true, 'isRelativeTo 的大小写折叠分支应把大小写变体当作同一路径');
});
