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

function runWin32Sim() {
  const child = spawnSync(process.execPath, ['--import', registerEntry, selfPath, '--sim'], { encoding: 'utf8' });
  assert.equal(child.status, 0, `win32 模拟子进程失败：${child.stderr || child.stdout}`);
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
