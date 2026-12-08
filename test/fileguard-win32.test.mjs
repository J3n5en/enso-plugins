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

if (process.argv.includes('--sim')) {
  // win32 的 path.resolve 用「当前盘 + 剩余段」解释 /j/...，当前盘来自进程 cwd，
  // 而插件进程 cwd 在 C 盘。这两条就是线上触发条件。
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.cwd = () => 'C:\\';

  const { classify, driveOf, isRelativeTo, resolvePath } = await import(
    '../packages/enso.fileguard/lib/guard.mjs'
  );
  const { fileToolTargets, shellTargets } = await import('../packages/enso.fileguard/main.mjs');

  const targets = shellTargets(COMMAND);
  const result = classify(targets[0], PROJECT_ROOT);
  const [writeTarget] = fileToolTargets('write', { path: '/j/code/xx/Temp/scripts/tool.txt' });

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
