import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  activate,
  classifyDelete,
  deactivate,
  deleteReason,
  directDeleteRoots,
  rulesText,
} from '../packages/enso.diskdiet/main.mjs';
import { findDeletes } from '../packages/enso.diskdiet/lib/delete.mjs';
import {
  draftDir,
  expectedProjectSessionTempRoot,
  isInside,
  projectSessionTempRoot,
  sessionSegments,
} from '../packages/enso.diskdiet/lib/paths.mjs';
import { toTrash } from '../packages/enso.diskdiet/lib/trash.mjs';
import { mountMain } from './enso-testing.mjs';

const pluginDir = new URL('../packages/enso.diskdiet/', import.meta.url);
const POSIX = process.platform !== 'win32';

/** 每个用例一套假 HOME / userData / XDG，删除只会落在临时目录里 */
function sandbox(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'diskdiet-test-')));
  const home = path.join(base, 'home');
  const data = path.join(base, 'enso-data');
  const project = path.join(home, 'work', 'proj');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  const saved = {};
  const env = {
    HOME: home,
    USERPROFILE: home,
    ENSO_USER_DATA_DIR: data,
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
  };
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  t.after(() => {
    deactivate();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  current = data;
  return { base, home, data, project };
}

let current = null;

function write(file, body = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

async function mount(config = {}) {
  return mountMain(activate, {
    dir: pluginDir,
    dataDir: path.join(current, 'plugin-data'),
    host: { 'config.get': async () => config },
  });
}

/** 在事件循环下一拍到来之前就已经跑完 = 整段同步执行，期间宿主的其他消息（拦截、别的插件）都得等 */
async function blocksEventLoop(start) {
  let done = false;
  const pending = start().finally(() => {
    done = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const blocked = done;
  await pending;
  return blocked;
}

function bigTree(root) {
  for (let d = 0; d < 30; d += 1) {
    for (let f = 0; f < 50; f += 1) write(path.join(root, `d${d}`, `f${f}.txt`), 'payload');
  }
}

test('注册清单里的 5 个工具和 2 个拦截事件', async (t) => {
  sandbox(t);
  const manifest = JSON.parse(fs.readFileSync(new URL('enso-plugin.json', pluginDir), 'utf8'));
  const mounted = await mount();
  for (const tool of manifest.contributes.agentTools) {
    assert.ok(tool.description.length <= 1024, `${tool.name} description 过长`);
  }
  const appended = await mounted.fire('before_agent_start', { prompt: 'hi', kind: 'user' }, { projectRoot: null });
  assert.match(appended.append, /C盘瘦身/);
});

/** 用户实际被误拦的那条只读命令，整条照抄，当回归锚点 */
const READ_ONLY_GREP =
  'grep -nE "cleanup|delete|remove|unlink|completed|postprocess|upload|free|paid|grid|segment|source|recording" app/pipeline.py app/media.py';

test('findDeletes：引号里的删除字样是搜索词，不是命令', () => {
  for (const command of [
    READ_ONLY_GREP,
    'grep -nE "unlink" a.py',
    "rg 'rm -rf' src/",
    'echo "delete"',
    'echo "a|rm -rf b"',
    'grep -nE "grid|ri|model" a.py',
    'git commit -m "add|rm helper"',
    'ps aux | grep unlink',
  ]) {
    assert.deepEqual(findDeletes(command), [], `不该判成删除：${command}`);
  }
});

test('findDeletes：真的直接删除照样认出来', () => {
  for (const [command, kind] of [
    ['rm -rf x', 'rm'],
    ['find . -delete', 'find-delete'],
    ['git clean -fd', 'git-clean'],
    ['del /s /q build', 'del'],
    ['Remove-Item -Recurse -Force build', 'remove-item'],
    ['unlink /tmp/x', 'unlink'],
    ['echo ok && rm -rf build', 'rm'],
    ['echo ok; rm -rf build', 'rm'],
  ]) {
    const found = findDeletes(command);
    assert.equal(found.length, 1, `该判成删除：${command}`);
    assert.equal(found[0].kind, kind, command);
  }
});

/**
 * 引号认错的代价不对称：把引号外的分隔符当成在引号里，真删除就整段被吞。
 * bash 和 PowerShell 认引号的规则不一样（转义字符、命令替换、注释、heredoc / here-string、弯引号），
 * 这些写法里静态猜不准哪里是引号，就必须照旧按分隔符切开去查，宁可多拦。
 */
test('findDeletes：认不准引号时照旧按分隔符切开，不让真删除被引号吞掉', () => {
  const missed = [];
  for (const [command, kind] of [
    ['echo "x; rm -rf /', 'rm'],
    ["echo 'x; rm -rf /", 'rm'],
    ['echo "x\nrm -rf b', 'rm'],
    ["echo it\\'s; rm -rf b", 'rm'],
    ['echo \\"; rm -rf b; echo \\"', 'rm'],
    ["echo \\'; rm -rf b; echo \\'", 'rm'],
    ['echo "a\\" ; rm -rf b ; echo \\"', 'rm'],
    ['cd "C:\\Users\\me\\"; Remove-Item -Recurse -Force build', 'remove-item'],
    ['Get-ChildItem "C:\\tmp\\" | Remove-Item -Recurse', 'remove-item'],
    ['echo `"; Remove-Item -Recurse b; echo `"', 'remove-item'],
    ['echo "a`"b"; Remove-Item -Recurse c', 'remove-item'],
    ['echo \u2018"\u2018; Remove-Item -Recurse b; echo \u2018"\u2018', 'remove-item'],
    ['echo @"\n"\n"@\nRemove-Item -Recurse b', 'remove-item'],
    ['echo "$(echo "a"); rm -rf b"', 'rm'],
    ['echo "${x:-"}"; rm -rf b; echo "', 'rm'],
    ["cat <<'EOF'\n\"\nEOF\nrm -rf b", 'rm'],
    ["cat <<EOF\nit's\nEOF\nrm -rf b", 'rm'],
    ["# it's\nrm -rf b", 'rm'],
    ["echo hi # don't\nrm -rf b", 'rm'],
  ]) {
    if (!findDeletes(command).some((found) => found.kind === kind)) missed.push(command);
  }
  assert.deepEqual(missed, [], '这些真删除被放行了');
});

/**
 * 已知边界：解释器内联的删除调用当前放行。
 * 这个守卫拦的是「手写 shell 删除、引导走回收站」，不是沙箱；把 python -c / node -e
 * 的字符串也静态解析会误报爆炸（代码和日志里到处是 os.unlink）。要堵得递归解析引号
 * 内容，属独立改动，这里只钉住现行为。
 */
test('findDeletes：解释器内联的删除调用当前放行（已知边界）', () => {
  for (const command of ['python -c "os.unlink(\'x\')"', 'node -e "fs.unlinkSync(\'x\')"', 'sh -c "rm -rf build"']) {
    assert.deepEqual(findDeletes(command), [], `目前放行：${command}`);
  }
});

test('拦截文案：说清是删除被拦，搜索请改用引号，改设置得请用户来', async (t) => {
  const { project, home } = sandbox(t);
  const mounted = await mount();
  const blocked = await mounted.fire('tool_call', { toolName: 'bash', input: { command: `rm -rf ${home}/Documents` } }, {
    projectRoot: project,
  });
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /单引号/);
  assert.match(blocked.reason, /拆成多次 grep/);
  assert.match(blocked.reason, /请让用户/);
});

test('拦截：项目外的 rm -rf 被拦，草稿夹里的放行', async (t) => {
  const { project, home } = sandbox(t);
  const mounted = await mount();
  const ctx = { projectRoot: project };
  const outside = await mounted.fire('tool_call', { toolName: 'bash', input: { command: `rm -rf ${home}/Documents` } }, ctx);
  assert.equal(outside.block, true);
  assert.match(outside.reason, /trash/);
  const inside = await mounted.fire('tool_call', { toolName: 'bash', input: { command: 'rm -rf Temp/draft/shot.png' } }, ctx);
  assert.notEqual(inside.block, true);
  const escape = await mounted.fire('tool_call', { toolName: 'bash', input: { command: 'rm -rf Temp/draft/../../src' } }, ctx);
  assert.equal(escape.block, true);
  const wildcard = await mounted.fire('tool_call', { toolName: 'bash', input: { command: 'rm -rf $DIR/*' } }, ctx);
  assert.equal(wildcard.block, true);
});

test('trash 把文件移进回收站而不是删掉', async (t) => {
  const { project, home } = sandbox(t);
  const mounted = await mount();
  write(path.join(project, 'old.txt'), 'keep me');
  const result = await mounted.tool('trash', { path: 'old.txt' }, { projectRoot: project });
  assert.equal(result.details.ok, true);
  assert.equal(fs.existsSync(path.join(project, 'old.txt')), false);
  const landed = result.details.results[0].destination;
  assert.ok(landed && !landed.startsWith(project), `应该离开项目：${landed}`);
  assert.equal(fs.readFileSync(landed, 'utf8'), 'keep me');
  assert.ok(landed.startsWith(home) || landed.includes('enso-data'));
});

test('trash 移走指向家目录的符号链接时只动链接本身', { skip: !POSIX }, async (t) => {
  const { project, home } = sandbox(t);
  write(path.join(home, 'Documents', 'thesis.docx'), 'precious');
  fs.symlinkSync(home, path.join(project, 'home-link'));
  const mounted = await mount();
  const result = await mounted.tool('trash', { path: 'home-link' }, { projectRoot: project });
  assert.equal(result.details.ok, true);
  assert.equal(fs.readFileSync(path.join(home, 'Documents', 'thesis.docx'), 'utf8'), 'precious');
  assert.equal(fs.existsSync(path.join(project, 'home-link')), false);
});

test('trash 拒绝项目根、项目根的上级和家目录的上级', async (t) => {
  const { project, home, base } = sandbox(t);
  write(path.join(project, 'src', 'main.js'), 'code');
  const mounted = await mount();
  const ctx = { projectRoot: project };
  for (const target of ['.', path.dirname(project), path.join(project, 'src', '..'), path.dirname(home), base]) {
    const result = await mounted.tool('trash', { path: target }, ctx);
    assert.equal(result.details.ok, false, `${target} 不该被移走`);
    assert.equal(result.details.refused.length, 1, `${target} 应该在 refused 里`);
  }
  assert.equal(fs.readFileSync(path.join(project, 'src', 'main.js'), 'utf8'), 'code');
});

test('trash 按真实目录识别家目录：大小写和 Unicode 变体也拒绝', async (t) => {
  const { base } = sandbox(t);
  const nfcHome = path.join(base, 'h\u00e9');
  fs.mkdirSync(path.join(nfcHome, 'work', 'p'), { recursive: true });
  process.env.HOME = nfcHome;
  process.env.USERPROFILE = nfcHome;
  write(path.join(nfcHome, 'notes.txt'), 'mine');
  const mounted = await mount();
  const variants = [path.join(base, 'he\u0301'), path.join(base, 'H\u00c9')];
  for (const variant of variants) {
    const result = await mounted.tool('trash', { path: variant }, { projectRoot: path.join(nfcHome, 'work', 'p') });
    assert.equal(result.details.ok, false, `${JSON.stringify(variant)} 不该被移走`);
  }
  assert.equal(fs.readFileSync(path.join(nfcHome, 'notes.txt'), 'utf8'), 'mine');
});

test('trash 拒绝文件系统根下的一级目录（干跑也不放行）', { skip: !POSIX || !fs.existsSync('/usr') }, async (t) => {
  const { project } = sandbox(t);
  const mounted = await mount();
  const result = await mounted.tool('trash', { path: '/usr', dryRun: true }, { projectRoot: project });
  assert.equal(result.details.ok, false);
  assert.deepEqual(result.details.refused.map((item) => item.path), ['/usr']);
});

test('sweep 默认只列清单，什么都不动', async (t) => {
  const { project } = sandbox(t);
  write(path.join(project, 'Temp', 'draft', 'shot.png'), 'png');
  write(path.join(project, '.pytest_cache', 'v', 'x'), 'cache');
  write(path.join(project, 'build.log'), 'log');
  const mounted = await mount();
  const result = await mounted.tool('sweep', {}, { projectRoot: project });
  assert.equal(result.details.applied, false);
  const kinds = result.details.items.map((item) => item.kind).sort();
  assert.deepEqual(kinds, ['cache', 'draft', 'log']);
  assert.ok(fs.existsSync(path.join(project, 'Temp', 'draft', 'shot.png')));
});

test('sweep apply 只动调用方点名、且仍在新清单里的路径', async (t) => {
  const { project } = sandbox(t);
  write(path.join(project, 'Temp', 'draft', 'shot.png'), 'png');
  write(path.join(project, '.pytest_cache', 'v', 'x'), 'cache');
  write(path.join(project, 'src', 'main.js'), 'code');
  const mounted = await mount();
  const ctx = { projectRoot: project };

  const blind = await mounted.tool('sweep', { apply: true }, ctx);
  assert.equal(blind.details.ok, false, '不点名路径就 apply 应该被拒');
  assert.ok(fs.existsSync(path.join(project, 'Temp', 'draft', 'shot.png')));
  assert.ok(fs.existsSync(path.join(project, '.pytest_cache')));

  const picked = await mounted.tool(
    'sweep',
    { apply: true, paths: [path.join(project, '.pytest_cache'), path.join(project, 'src')] },
    ctx
  );
  assert.equal(fs.existsSync(path.join(project, '.pytest_cache')), false);
  assert.ok(fs.existsSync(path.join(project, 'Temp', 'draft', 'shot.png')), '没点名的草稿夹不该动');
  assert.equal(fs.readFileSync(path.join(project, 'src', 'main.js'), 'utf8'), 'code', '不在清单里的路径不该动');
  assert.equal(picked.details.trashed.length, 1);
});

test('草稿夹配置成项目根时拒绝，sweep 不把整个项目当草稿夹', async (t) => {
  const { project } = sandbox(t);
  write(path.join(project, 'src', 'main.js'), 'code');
  for (const draftDir of ['.', 'src/..', './']) {
    const mounted = await mount({ draftDir });
    const ctx = { projectRoot: project };
    const draft = await mounted.tool('draft_dir', {}, ctx);
    assert.equal(draft.details.ok, false, `draftDir=${draftDir} 不该被接受`);
    const listed = await mounted.tool('sweep', {}, ctx);
    assert.ok(!listed.details.items.some((item) => item.path === project), `draftDir=${draftDir} 把项目根列进清单`);
    const blocked = await mounted.fire('tool_call', { toolName: 'bash', input: { command: 'rm -rf src' } }, ctx);
    assert.equal(blocked.block, true, `draftDir=${draftDir} 让项目内的 rm 全部放行`);
    deactivate();
  }
});

test('sweep 不跟着项目里的符号链接跑到项目外', { skip: !POSIX }, async (t) => {
  const { project, base } = sandbox(t);
  const outside = path.join(base, 'outside');
  write(path.join(outside, 'draft', 'thesis.docx'), 'precious');
  write(path.join(outside, 'debug', 'keep.bin'), 'precious');
  fs.symlinkSync(outside, path.join(project, 'Temp'));
  fs.symlinkSync(outside, path.join(project, 'target'));
  const mounted = await mount();
  const ctx = { projectRoot: project };
  const listed = await mounted.tool('sweep', {}, ctx);
  assert.deepEqual(listed.details.items.map((item) => item.path), []);
  await mounted.tool(
    'sweep',
    { apply: true, includeUnsafe: true, paths: [path.join(project, 'Temp', 'draft'), path.join(project, 'target', 'debug')] },
    ctx
  );
  assert.equal(fs.readFileSync(path.join(outside, 'draft', 'thesis.docx'), 'utf8'), 'precious');
  assert.equal(fs.readFileSync(path.join(outside, 'debug', 'keep.bin'), 'utf8'), 'precious');
});

test('rm 放行草稿夹时按真实位置判断，符号链接指到项目外的照样拦', { skip: !POSIX }, async (t) => {
  const { project, base } = sandbox(t);
  const outside = path.join(base, 'outside');
  write(path.join(outside, 'draft', 'thesis.docx'), 'precious');
  const ctx = { projectRoot: project };
  const command = (cmd) => ({ toolName: 'bash', input: { command: cmd } });

  fs.symlinkSync(outside, path.join(project, 'Temp'));
  let mounted = await mount();
  const viaTemp = await mounted.fire('tool_call', command('rm -rf Temp/draft'), ctx);
  assert.equal(viaTemp.block, true, 'Temp 是指到项目外的链接');
  deactivate();

  fs.unlinkSync(path.join(project, 'Temp'));
  fs.mkdirSync(path.join(project, 'Temp', 'draft'), { recursive: true });
  fs.symlinkSync(outside, path.join(project, 'Temp', 'draft', 'link'));
  mounted = await mount();
  const viaLink = await mounted.fire('tool_call', command('rm -rf Temp/draft/link/draft'), ctx);
  assert.equal(viaLink.block, true, '草稿夹里的链接指到项目外');
  const plain = await mounted.fire('tool_call', command('rm -rf Temp/draft/link'), ctx);
  assert.notEqual(plain.block, true, 'rm 链接本身只删链接，应放行');
});

test('跨磁盘移动失败时不复制、不删除原文件', async (t) => {
  const { project } = sandbox(t);
  const target = path.join(project, 'big');
  write(path.join(target, 'blob.bin'), 'data');
  t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
  });
  const results = await toTrash([target], { platform: 'darwin' });
  assert.equal(results[0].ok, false);
  assert.equal(fs.readFileSync(path.join(target, 'blob.bin'), 'utf8'), 'data');
  const trash = path.join(process.env.HOME, '.Trash');
  assert.deepEqual(fs.existsSync(trash) ? fs.readdirSync(trash) : [], []);
});

test('回收站里看不清有没有同名文件时，不覆盖已经在回收站里的东西', async (t) => {
  const { project, home } = sandbox(t);
  const trash = path.join(home, '.Trash');
  write(path.join(trash, 'a.log'), 'trashed yesterday');
  write(path.join(project, 'a.log'), 'today');
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (target, ...rest) => {
    if (String(target).startsWith(`${trash}${path.sep}`)) {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    }
    return lstat(target, ...rest);
  });
  const results = await toTrash([path.join(project, 'a.log')], { platform: 'darwin' });
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(path.join(trash, 'a.log'), 'utf8'), 'trashed yesterday');
  assert.equal(results[0].ok, true);
  assert.equal(fs.readFileSync(results[0].destination, 'utf8'), 'today');
});

test('大目录扫描不整段占住插件进程（共享宿主里别的插件和拦截还要响应）', async (t) => {
  const { project } = sandbox(t);
  bigTree(path.join(project, 'node_modules'));
  bigTree(path.join(project, 'Temp', 'draft'));
  const mounted = await mount();
  const ctx = { projectRoot: project };
  const runs = {
    health: () => mounted.tool('health', { scope: 'project', minSizeMB: 0 }, ctx),
    deps: () => mounted.tool('deps', {}, ctx),
    sweep: () => mounted.tool('sweep', {}, ctx),
    draft_dir: () => mounted.tool('draft_dir', {}, ctx),
    trashDryRun: () => mounted.tool('trash', { path: 'node_modules', dryRun: true }, ctx),
  };
  for (const [name, run] of Object.entries(runs)) {
    assert.equal(await blocksEventLoop(run), false, `${name} 整段同步执行`);
  }
});

test('会话隔离：draft_dir / sweep 只看本会话临时目录，清理也只清本会话', async (t) => {
  const { project } = sandbox(t);
  const sessionA = path.join(project, 'Temp', 'sessions', 'A');
  const sessionB = path.join(project, 'Temp', 'sessions', 'B');
  write(path.join(sessionA, 'draft', 'shot.png'), 'png');
  write(path.join(sessionA, 'out.txt'), 'a');
  write(path.join(sessionB, 'keep.txt'), 'b');
  const mounted = await mount();
  const ctxA = { projectRoot: project, sessionId: 'A' };

  const draft = await mounted.tool('draft_dir', {}, ctxA);
  assert.equal(draft.details.ok, true);
  assert.equal(draft.details.draft, path.join(sessionA, 'draft'));

  const allowed = await mounted.fire('tool_call', { toolName: 'bash', input: { command: 'rm -rf Temp/sessions/A/x' } }, ctxA);
  assert.notEqual(allowed.block, true, '本会话临时目录内应放行');

  const listed = await mounted.tool('sweep', {}, ctxA);
  assert.equal(listed.details.draftDir, path.join(sessionA, 'draft'));
  assert.deepEqual(listed.details.items.map((item) => item.path), [sessionA]);
  assert.equal(listed.details.items[0].kind, 'draft');
  assert.equal(listed.details.items[0].label, '本会话临时目录（草稿夹所在，整个目录可清空）');
  assert.equal(listed.details.items[0].safe, true);

  const applied = await mounted.tool('sweep', { apply: true, paths: [sessionA] }, ctxA);
  assert.equal(applied.details.trashed.length, 1);
  assert.equal(fs.existsSync(sessionA), false, '本会话临时目录应被清掉');
  assert.equal(fs.readFileSync(path.join(sessionB, 'keep.txt'), 'utf8'), 'b', '别的会话文件必须还在');
});

test('会话隔离：A 不能直接删除或 sweep B 的临时目录、共享 Temp、旧草稿夹', async (t) => {
  const { project } = sandbox(t);
  const sessionA = path.join(project, 'Temp', 'sessions', 'A');
  const sessionB = path.join(project, 'Temp', 'sessions', 'B');
  write(path.join(sessionA, 'draft', 'a.txt'), 'a');
  write(path.join(sessionB, 'x', 'secret.txt'), 'b');
  write(path.join(project, 'Temp', 'draft', 'shot.png'), 'legacy');
  write(path.join(project, 'Temp', 'shared.tmp'), 'shared');
  const mounted = await mount();
  const ctxA = { projectRoot: project, sessionId: 'A' };
  const run = (command) => mounted.fire('tool_call', { toolName: 'bash', input: { command } }, ctxA);

  for (const command of ['rm -rf Temp/sessions/B/x', 'rm -rf Temp/sessions/B', 'rm -rf Temp', 'rm -rf Temp/draft']) {
    const blocked = await run(command);
    assert.equal(blocked.block, true, `应拦下：${command}`);
  }
  assert.equal(fs.readFileSync(path.join(sessionB, 'x', 'secret.txt'), 'utf8'), 'b');
  assert.equal(fs.readFileSync(path.join(project, 'Temp', 'draft', 'shot.png'), 'utf8'), 'legacy');

  const listed = await mounted.tool('sweep', {}, ctxA);
  assert.ok(!listed.details.items.some((item) => item.path === sessionB), 'B 不该出现在 A 的清单里');
  const applied = await mounted.tool('sweep', { apply: true, includeUnsafe: true, paths: [sessionB] }, ctxA);
  assert.ok(applied.details.notListed.includes(sessionB), '点名 B 应被当作不在清单里');
  assert.equal(fs.readFileSync(path.join(sessionB, 'x', 'secret.txt'), 'utf8'), 'b', 'B 的文件不能被动');
  assert.equal(fs.existsSync(path.join(project, 'Temp', 'shared.tmp')), true);
});

test('旧版无 sessionId：路径与行为保持原样', async (t) => {
  const { project } = sandbox(t);
  write(path.join(project, 'Temp', 'draft', 'shot.png'), 'png');
  write(path.join(project, 'Temp', 'loose.log'), 'log');
  const mounted = await mount();
  const ctx = { projectRoot: project };

  const draft = await mounted.tool('draft_dir', {}, ctx);
  assert.equal(draft.details.draft, path.join(project, 'Temp', 'draft'));

  const allowed = await mounted.fire('tool_call', { toolName: 'bash', input: { command: 'rm -rf Temp/draft/shot.png' } }, ctx);
  assert.notEqual(allowed.block, true);
  const allowedTemp = await mounted.fire('tool_call', { toolName: 'bash', input: { command: 'rm -rf Temp' } }, ctx);
  assert.notEqual(allowedTemp.block, true);

  const listed = await mounted.tool('sweep', {}, ctx);
  const draftItem = listed.details.items.find((item) => item.kind === 'draft');
  assert.equal(draftItem?.path, path.join(project, 'Temp', 'draft'), '旧版 sweep 应列旧草稿夹');
  assert.ok(
    listed.details.items.some((item) => item.kind === 'log' && item.path === path.join(project, 'Temp', 'loose.log')),
    '旧版 sweep 仍会扫 Temp 里的日志'
  );
});

test('会话边界：.. 与符号链接不能逃出本会话临时目录', { skip: !POSIX }, async (t) => {
  const { project } = sandbox(t);
  write(path.join(project, 'Temp', 'sessions', 'A', 'draft', 'a.txt'), 'a');
  write(path.join(project, 'Temp', 'sessions', 'B', 'keep.txt'), 'b');
  fs.symlinkSync(
    path.join(project, 'Temp', 'sessions', 'B'),
    path.join(project, 'Temp', 'sessions', 'A', 'link')
  );
  const mounted = await mount();
  const ctxA = { projectRoot: project, sessionId: 'A' };
  const run = (command) => mounted.fire('tool_call', { toolName: 'bash', input: { command } }, ctxA);

  const dotdot = await run('rm -rf Temp/sessions/A/../B/x');
  assert.equal(dotdot.block, true, '.. 跳到 B 应被拦');
  const viaLink = await run('rm -rf Temp/sessions/A/link/keep.txt');
  assert.equal(viaLink.block, true, '经 A 里指向 B 的符号链接应被拦');
  assert.equal(fs.readFileSync(path.join(project, 'Temp', 'sessions', 'B', 'keep.txt'), 'utf8'), 'b');
  const plainLink = await run('rm -rf Temp/sessions/A/link');
  assert.notEqual(plainLink.block, true, 'rm 链接本身只删链接，应放行');
});

test('draftDir 仍拒绝绝对路径和 ..，配置在 Temp 内时映射进本会话目录', () => {
  const root = path.join(os.tmpdir(), 'diskdiet-draft-check');
  const sessionId = 'A';
  assert.equal(draftDir(root, '../outside', { sessionId }).ok, false);
  assert.equal(draftDir(root, path.join(root, 'abs'), { sessionId }).ok, false);
  assert.equal(draftDir(root, '.', { sessionId }).ok, false);
  assert.equal(
    draftDir(root, 'Temp/draft', { sessionId }).dir,
    path.join(root, 'Temp', 'sessions', 'A', 'draft')
  );
  assert.equal(
    draftDir(root, 'Temp/custom/sub', { sessionId }).dir,
    path.join(root, 'Temp', 'sessions', 'A', 'custom', 'sub')
  );
  assert.equal(draftDir(root, 'drafts', { sessionId }).dir, path.join(root, 'drafts'));
  assert.equal(draftDir(root, 'Temp/draft').dir, path.join(root, 'Temp', 'draft'));
});

test('会话目录段算法与宿主一致，非法字符哈希后不会逃出 Temp/sessions', () => {
  assert.deepEqual(sessionSegments('A::child'), ['A', 'child']);
  assert.deepEqual(sessionSegments(''), []);
  const weird = '../x y/很长的会话 id'.repeat(10);
  const hashed = crypto.createHash('sha256').update(weird).digest('hex').slice(0, 16);
  assert.deepEqual(sessionSegments(weird), [hashed]);
  assert.equal(projectSessionTempRoot('/tmp/proj', ''), null);

  const root = path.join(os.tmpdir(), 'diskdiet-seg-check');
  const tempRoot = projectSessionTempRoot(root, 'a/b::../c');
  assert.equal(path.dirname(path.dirname(path.dirname(tempRoot))), path.join(root, 'Temp'));
  assert.equal(path.dirname(path.dirname(tempRoot)), path.join(root, 'Temp', 'sessions'));
});

test('会话模式配置在 Temp 之外的草稿夹：仍列出、仍可直删，但其它会话照样拦', async (t) => {
  const { project } = sandbox(t);
  const sessionA = path.join(project, 'Temp', 'sessions', 'A');
  const sessionB = path.join(project, 'Temp', 'sessions', 'B');
  write(path.join(project, 'drafts', 'shot.png'), 'draft');
  write(path.join(sessionA, 'a.txt'), 'a');
  write(path.join(sessionB, 'b.txt'), 'b');
  const mounted = await mount({ draftDir: 'drafts' });
  const ctxA = { projectRoot: project, sessionId: 'A' };

  const draft = await mounted.tool('draft_dir', {}, ctxA);
  assert.equal(draft.details.draft, path.join(project, 'drafts'));
  const listed = await mounted.tool('sweep', {}, ctxA);
  assert.deepEqual(
    listed.details.items.map((item) => item.path).sort(),
    [path.join(project, 'drafts'), sessionA].sort()
  );
  assert.equal(listed.details.draftDir, path.join(project, 'drafts'));

  const allowed = await mounted.fire('tool_call', { toolName: 'bash', input: { command: 'rm -rf drafts/shot.png' } }, ctxA);
  assert.notEqual(allowed.block, true, '显式配置在 Temp 之外的草稿夹仍可直删');
  const blocked = await mounted.fire('tool_call', { toolName: 'bash', input: { command: 'rm -rf Temp/sessions/B' } }, ctxA);
  assert.equal(blocked.block, true);
});

test('会话 id 大小写变体按平台规则处理（大小写不敏感平台）', {
  skip: !(process.platform === 'win32' || process.platform === 'darwin'),
}, async (t) => {
  const { project } = sandbox(t);
  const sessionA = path.join(project, 'Temp', 'sessions', 'A');
  const sessionB = path.join(project, 'Temp', 'sessions', 'B');
  write(path.join(sessionA, 'x.txt'), 'a');
  write(path.join(sessionB, 'y.txt'), 'b');
  const mounted = await mount();
  const ctxA = { projectRoot: project, sessionId: 'A' };
  const run = (command) => mounted.fire('tool_call', { toolName: 'bash', input: { command } }, ctxA);
  const upperA = await run('rm -rf temp/SESSIONS/A/x.txt');
  assert.notEqual(upperA.block, true, '大小写变体的本会话路径应放行');
  const upperB = await run('rm -rf TEMP/sessions/b/y.txt');
  assert.equal(upperB.block, true, '大小写变体的其它会话路径应拦下');
  const draft = await mounted.tool('draft_dir', {}, ctxA);
  assert.equal(draft.details.draft, path.join(sessionA, 'draft'));
});

test('子会话 A::child 用嵌套目录，只能动自己的嵌套目录', async (t) => {
  const { project } = sandbox(t);
  const parent = path.join(project, 'Temp', 'sessions', 'A');
  const child = path.join(parent, 'child');
  const sibling = path.join(parent, 'sibling');
  write(path.join(child, 'draft', 'c.txt'), 'c');
  write(path.join(sibling, 'keep.txt'), 's');
  write(path.join(parent, 'out.txt'), 'parent');
  const mounted = await mount();
  const ctxChild = { projectRoot: project, sessionId: 'A::child' };

  const draft = await mounted.tool('draft_dir', {}, ctxChild);
  assert.equal(draft.details.draft, path.join(child, 'draft'));

  const listed = await mounted.tool('sweep', {}, ctxChild);
  assert.deepEqual(listed.details.items.map((item) => item.path), [child]);

  const run = (command) => mounted.fire('tool_call', { toolName: 'bash', input: { command } }, ctxChild);
  const own = await run('rm -rf Temp/sessions/A/child/x');
  assert.notEqual(own.block, true);
  const backToSibling = await run('rm -rf Temp/sessions/A/child/../sibling');
  assert.equal(backToSibling.block, true);
  const siblingDirect = await run('rm -rf Temp/sessions/A/sibling');
  assert.equal(siblingDirect.block, true);
  const parentFile = await run('rm -rf Temp/sessions/A/out.txt');
  assert.equal(parentFile.block, true, '子会话不能删父会话自己的文件');
  assert.equal(fs.readFileSync(path.join(sibling, 'keep.txt'), 'utf8'), 's');
  assert.equal(fs.readFileSync(path.join(parent, 'out.txt'), 'utf8'), 'parent');
});

test('会话边界：符号链接 + .. 不能绕过本会话限制（按物理路径解析）', { skip: !POSIX }, async (t) => {
  const { project } = sandbox(t);
  const sessionA = path.join(project, 'Temp', 'sessions', 'A');
  const sessionB = path.join(project, 'Temp', 'sessions', 'B');
  write(path.join(sessionB, 'sub', 'keep.txt'), 'b');
  write(path.join(sessionB, 'pwn.txt'), 'precious');
  fs.mkdirSync(sessionA, { recursive: true });
  fs.symlinkSync(path.join(sessionB, 'sub'), path.join(sessionA, 'lnk'));
  const mounted = await mount();
  const ctxA = { projectRoot: project, sessionId: 'A' };
  const command = 'rm -rf Temp/sessions/A/lnk/../pwn.txt';
  const deletion = findDeletes(command)[0];
  assert.ok(deletion, 'findDeletes 应识别这条 rm');
  assert.ok(classifyDelete(project, deletion, 'A'), 'classifyDelete 应拒绝符号链接 + ..');
  const blocked = await mounted.fire('tool_call', { toolName: 'bash', input: { command } }, ctxA);
  assert.equal(blocked.block, true, 'onToolCall 应拦下符号链接 + ..');
  assert.equal(fs.readFileSync(path.join(sessionB, 'pwn.txt'), 'utf8'), 'precious');
});

test('会话边界：本会话目录是符号链接指向别的会话时不能吞并对方', { skip: !POSIX }, async (t) => {
  const { project } = sandbox(t);
  const sessions = path.join(project, 'Temp', 'sessions');
  const session1 = path.join(sessions, 'S1');
  const session2 = path.join(sessions, 'S2');
  write(path.join(session2, 'secret.txt'), 's2');
  fs.mkdirSync(sessions, { recursive: true });
  fs.symlinkSync(session2, session1);
  const mounted = await mount();
  const ctx1 = { projectRoot: project, sessionId: 'S1' };

  const roots = directDeleteRoots(project, 'S1');
  assert.ok(!roots.includes(session2), 'directDeleteRoots 不能解析成 S2');
  assert.ok(roots.includes(session1), '允许根应保留期望的 S1 路径');

  const run = (command) => mounted.fire('tool_call', { toolName: 'bash', input: { command } }, ctx1);
  for (const command of ['rm -rf Temp/sessions/S1/secret.txt', 'rm -rf Temp/sessions/S2/secret.txt']) {
    const blocked = await run(command);
    assert.equal(blocked.block, true, `应拦下：${command}`);
  }

  const listed = await mounted.tool('sweep', {}, ctx1);
  assert.ok(!listed.details.items.some((item) => item.path === session2), 'S2 不该出现在 S1 的清单');
  assert.ok(!listed.details.items.some((item) => item.path === session1), '符号链接会话根不该被列为可清空目录');
  const applied = await mounted.tool(
    'sweep',
    { apply: true, includeUnsafe: true, paths: [session1, session2] },
    ctx1
  );
  assert.equal(applied.details.trashed.length, 0);
  assert.equal(fs.readFileSync(path.join(session2, 'secret.txt'), 'utf8'), 's2');
  assert.ok(fs.lstatSync(session1).isSymbolicLink(), 'S1 链接本身也不该被动');
});

test('会话边界：悬空符号链接指向别的会话，经它删除仍被拦', { skip: !POSIX }, async (t) => {
  const { project } = sandbox(t);
  const sessions = path.join(project, 'Temp', 'sessions');
  const sessionA = path.join(sessions, 'A');
  const sessionB = path.join(sessions, 'B');
  fs.mkdirSync(sessionA, { recursive: true });
  fs.mkdirSync(sessionB, { recursive: true });
  fs.symlinkSync(path.join(sessionB, 'newfile'), path.join(sessionA, 'dangling'));
  const mounted = await mount();
  const ctxA = { projectRoot: project, sessionId: 'A' };
  const run = (command) => mounted.fire('tool_call', { toolName: 'bash', input: { command } }, ctxA);
  for (const command of [
    'rm -rf Temp/sessions/A/dangling/../pwn.txt',
    'rm -rf Temp/sessions/A/dangling/x',
  ]) {
    const blocked = await run(command);
    assert.equal(blocked.block, true, `应拦下：${command}`);
  }
  const linkSelf = await run('rm -rf Temp/sessions/A/dangling');
  assert.notEqual(linkSelf.block, true, '删链接本身只动链接，应放行');
});

test('isInside 折叠分支：大小写变体两端都尝试', () => {
  assert.equal(isInside('/tmp/Proj/TEMP/draft', '/tmp/Proj/Temp', { caseInsensitive: true }), true);
  assert.equal(isInside('/tmp/Proj/TEMP/draft', '/tmp/Proj/Temp', { caseInsensitive: false }), false);
  assert.equal(
    isInside('/tmp/Proj/Temp/SESSIONS/A/x', '/tmp/Proj/Temp/sessions/A', { caseInsensitive: true }),
    true
  );
  assert.equal(
    isInside('/tmp/Proj/Temp/SESSIONS/B/x', '/tmp/Proj/Temp/sessions/A', { caseInsensitive: true }),
    false
  );
  assert.equal(isInside('/tmp/Other/Temp/x', '/tmp/Proj/Temp', { caseInsensitive: true }), false);
});

test('无项目根时会话辅助函数与占位文案', () => {
  assert.equal(projectSessionTempRoot(null, 'A'), null);
  assert.equal(expectedProjectSessionTempRoot(null, 'A'), null);
  const rules = rulesText({ projectRoot: null, sessionId: 'A' });
  assert.match(rules, /<project>\/Temp\/sessions\/<会话>/);
  assert.match(rules, /只覆盖本会话自己的临时目录/);
  const reason = deleteReason(
    null,
    { kind: 'rm', recursive: true, targets: ['x'] },
    { outside: ['/x'], unresolved: [] },
    'A'
  );
  assert.match(reason, /本会话临时目录 <project>\/Temp\/sessions\/<会话>/);
  assert.match(reason, /<project>\/Temp\/sessions\/<会话>\/draft/);
  assert.doesNotMatch(rulesText({ projectRoot: null }), /只覆盖本会话自己的临时目录/);
});
