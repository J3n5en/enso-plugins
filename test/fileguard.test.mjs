import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  classify,
  resolvePath,
  resolveToolRoot,
  sessionTempRoot,
  validateProjectRoot,
} from '../packages/enso.fileguard/lib/guard.mjs';
import {
  activate,
  deactivate,
  fileToolTargets,
  mentionedByUser,
  onToolCall,
  rememberPrompt,
  shellTargets,
  toolCheckPath,
  toolProjectRoot,
  toolTempEnv,
  toolTmpLayout,
} from '../packages/enso.fileguard/main.mjs';
import { mountMain } from './enso-testing.mjs';

const fileguardDir = new URL('../packages/enso.fileguard/', import.meta.url);

async function mountFileguard(getConfig, adapt) {
  await mountMain((enso) => {
    if (adapt) adapt(enso);
    return activate(enso);
  }, {
    dir: fileguardDir,
    host: { 'config.get': async () => getConfig() },
  });
}

async function withTempWorkspace(fn) {
  const base = await fs.mkdtemp(path.join(os.homedir(), '.enso-fileguard-test-'));
  try {
    return await fn(base);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
}

test('activate 只订阅清单声明的事件，并在注册失败时正确回滚', async () => {
  const manifest = JSON.parse(
    await fs.readFile(new URL('../packages/enso.fileguard/enso-plugin.json', import.meta.url), 'utf8')
  );
  const declaredEvents = manifest.contributes.events.map((e) => e.event).sort();

  const subscribed = [];
  const registered = [];
  const disposed = [];
  await mountFileguard(() => ({ enforce: true, guardShell: true }), (enso) => {
    const register = enso.tools.register.bind(enso.tools);
    enso.tools.register = async (name, ...rest) => {
      registered.push(name);
      const dispose = await register(name, ...rest);
      return () => {
        disposed.push(`tool:${name}`);
        dispose?.();
      };
    };
    const on = enso.events.on.bind(enso.events);
    enso.events.on = (name, fn) => {
      subscribed.push(name);
      const dispose = on(name, fn);
      return () => {
        disposed.push(`event:${name}`);
        dispose?.();
      };
    };
  });
  assert.deepEqual([...subscribed].sort(), declaredEvents);
  assert.deepEqual(registered.sort(), ['check_path', 'project_root', 'temp_env', 'tmp_layout']);
  deactivate();
  assert.equal(disposed.length, 6);

  // 中途失败应回滚之前已注册的工具
  const rolledBack = [];
  let count = 0;
  await assert.rejects(
    () =>
      mountFileguard(() => ({}), (enso) => {
        const register = enso.tools.register.bind(enso.tools);
        enso.tools.register = async (name, ...rest) => {
          count++;
          if (count === 3) throw new Error('boom');
          const dispose = await register(name, ...rest);
          return () => {
            rolledBack.push(name);
            dispose?.();
          };
        };
      }),
    /boom/,
  );
  assert.deepEqual(rolledBack, ['check_path', 'project_root']);
  deactivate();
});

test('符号链接场景：合法软链项目与 sessionTemp 放行，指向垃圾目录的软链拦截', async () => {
  await withTempWorkspace(async (base) => {
    const realProject = path.join(base, 'real-project');
    const linkProject = path.join(base, 'link-project');
    await fs.mkdir(path.join(realProject, 'src'), { recursive: true });
    await fs.symlink(realProject, linkProject);

    // 经由 symlink 打开的项目根应合法，写入项目内文件应放行
    const rootRes = validateProjectRoot(linkProject);
    assert.equal(rootRes.ok, true, rootRes.error);
    const inProj = classify(path.join(linkProject, 'src', 'index.js'), linkProject);
    assert.equal(inProj.allowed, true, inProj.reasons.join('; '));

    // 项目内软链指向桌面（垃圾目录）仍必须拦截
    const desktop = path.join(os.homedir(), 'Desktop');
    const evilLink = path.join(realProject, 'escape-link');
    await fs.symlink(desktop, evilLink);
    const escaped = classify(path.join(realProject, 'escape-link', 'junk.txt'), realProject);
    assert.equal(escaped.allowed, false);

    // 宿主 sessionTemp 默认拒绝，开启 allowSessionTemp 后放行（含 macOS /var -> /private/var 软链）
    const sessionFile = path.join(sessionTempRoot(), 'sess-1', 'out.txt');
    const sessDenied = classify(sessionFile, realProject);
    assert.equal(sessDenied.allowed, false);
    const sessAllowed = classify(sessionFile, realProject, { allowSessionTemp: true });
    assert.equal(sessAllowed.allowed, true, sessAllowed.reasons.join('; '));
  });
});

test('classify 传入 <project>/Temp 作为根时自动回退到所属项目根', async () => {
  await withTempWorkspace(async (base) => {
    const project = path.join(base, 'demo-app');
    const tempSub = path.join(project, 'Temp', 'scripts');
    await fs.mkdir(tempSub, { recursive: true });

    const res = classify(path.join(project, 'src', 'main.js'), tempSub);
    assert.equal(res.allowed, true, res.reasons.join('; '));
    assert.equal(res.projectRoot, project);
  });
});

test(
  '非 Windows 平台不做盘符方言映射，/j 与 /usr 这类 posix 路径保持原样',
  { skip: process.platform === 'win32' },
  async () => {
    await withTempWorkspace(async (base) => {
      const project = path.join(base, 'j', 'code', 'xx');
      const scripts = path.join(project, 'Temp', 'scripts');
      await fs.mkdir(scripts, { recursive: true });

      for (const posix of ['/usr/bin/env', '/tmp/x', '/etc/hosts', '/j', '/j/code/xx/Temp/scripts', '/mnt/j/x']) {
        assert.equal(resolvePath(posix), posix);
      }

      const res = classify(path.join(scripts, 'a.txt'), project);
      assert.equal(res.allowed, true, res.reasons.join('; '));
    });
  }
);

test('未打开项目时：没有可核实的落点就不放行，桌面与系统临时目录一样拦截', async () => {
  await withTempWorkspace(async (base) => {
    const normalAbs = path.join(base, 'notes.txt');
    const normalRes = classify(normalAbs, null);
    // 没有项目根就没有「项目盘」可比，进程 cwd 也不是写入方的工作目录：默认拒绝。
    assert.equal(normalRes.allowed, false, normalRes.reasons.join('; '));
    assert.match(normalRes.reasons.join('; '), /no project root/);

    const relRes = classify('foo/bar.txt', null);
    assert.equal(relRes.allowed, false);
    assert.match(relRes.reasons.join('; '), /relative path without a known project root/);

    // 用户本轮点名的绝对路径仍然放行，这是文档里的例外；相对路径点名也无从核实落点。
    const namedRel = classify('foo/bar.txt', null, { explicit: true });
    assert.equal(namedRel.allowed, false, namedRel.reasons.join('; '));
    const namedAbs = classify(normalAbs, null, { explicit: true });
    assert.equal(namedAbs.allowed, true, namedAbs.reasons.join('; '));

    const desktopRes = classify(path.join(os.homedir(), 'Desktop', 'junk.txt'), null);
    assert.equal(desktopRes.allowed, false);
    const desktopNamed = classify(path.join(os.homedir(), 'Desktop', 'junk.txt'), null, { explicit: true });
    assert.equal(desktopNamed.allowed, false, '桌面即使用户点名也禁止');

    const tmpRes = classify(path.join(os.tmpdir(), 'junk.txt'), null);
    assert.equal(tmpRes.allowed, false);
  });
});

test('未打开项目时：用户原话里出现 test、src 这类常见词，不能让同名相对路径被放行', async () => {
  await withTempWorkspace(async (base) => {
    await mountFileguard(() => ({ enforce: true, guardShell: true }));
    try {
      const ctx = { sessionId: 's-noroot-word', projectRoot: null, projectRemote: false };
      const named = path.join(base, 'out', 'report.md');
      rememberPrompt(ctx, `帮我写个 test 脚本，再看看 src 里的代码，报告放到 ${named}`);

      // 相对路径没有可核实的基准，原话里碰巧出现目录名不等于用户点名了这个落点。
      const attempts = [
        { toolName: 'write', input: { path: 'test/run.py' } },
        { toolName: 'edit', input: { path: 'src/a.ts' } },
        { toolName: 'bash', input: { command: 'echo hi > test/a.log' } },
        { toolName: 'powershell', input: { command: 'Set-Content -Path src\\b.txt -Value hi' } },
      ];
      const leaked = [];
      for (const call of attempts) {
        const verdict = await onToolCall(call, ctx);
        if (verdict?.block !== true) leaked.push(`${call.toolName} ${JSON.stringify(call.input)}`);
      }
      assert.deepEqual(leaked, []);

      // 用户点名的绝对路径仍然可以写。
      const allowed = await onToolCall({ toolName: 'write', input: { path: named } }, ctx);
      assert.equal(allowed, undefined);
    } finally {
      deactivate();
    }
  });
});

test('未打开项目根时按宿主的 projectRemote 分流：SSH 与旧宿主不套用无根拒绝，本地会话照样拒绝', async () => {
  await withTempWorkspace(async (base) => {
    await mountFileguard(() => ({ enforce: true, guardShell: true }));
    try {
      const remotePath = path.join(base, 'srv', 'app', 'x.txt');
      const calls = {
        relWrite: { toolName: 'write', input: { path: 'src/a.ts' } },
        relShell: { toolName: 'bash', input: { command: 'echo hi > out/a.log' } },
        absWrite: { toolName: 'write', input: { path: remotePath } },
        junkWrite: { toolName: 'write', input: { path: path.join(os.tmpdir(), 'junk.txt') } },
      };
      const verdicts = async (ctx) => {
        const out = {};
        for (const [label, call] of Object.entries(calls)) {
          out[label] = (await onToolCall(call, ctx))?.block === true ? 'blocked' : 'allowed';
        }
        return out;
      };
      const remoteWant = { relWrite: 'allowed', relShell: 'allowed', absWrite: 'allowed', junkWrite: 'blocked' };

      // SSH 项目：宿主不给本机项目根，写入落在远端机器，回到 1.1.1 的判定，垃圾目录照旧拦。
      assert.deepEqual(await verdicts({ sessionId: 's-ssh', projectRoot: null, projectRemote: true }), remoteWant);
      // 旧宿主没有 projectRemote 字段：那时没有项目根只会是 SSH 会话，按 SSH 处理。
      assert.deepEqual(await verdicts({ sessionId: 's-old-host', projectRoot: null }), remoteWant);
      assert.deepEqual(await verdicts({ sessionId: 's-old-host-2' }), remoteWant);
      // 本地会话却没有项目根：落点无从核实，全部拒绝。
      assert.deepEqual(await verdicts({ sessionId: 's-local', projectRoot: null, projectRemote: false }), {
        relWrite: 'blocked',
        relShell: 'blocked',
        absWrite: 'blocked',
        junkWrite: 'blocked',
      });
    } finally {
      deactivate();
    }
  });
});

test('SSH 与旧宿主无项目根时拦到垃圾目录：说明是桌面/下载/临时目录保护，不叫用户打开项目', async () => {
  await mountFileguard(() => ({ enforce: true, guardShell: true }));
  try {
    const junk = path.join(os.tmpdir(), 'junk.txt');
    for (const ctx of [
      { sessionId: 's-ssh-msg', projectRoot: null, projectRemote: true },
      { sessionId: 's-old-host-msg' },
    ]) {
      const hit = await onToolCall({ toolName: 'write', input: { path: junk } }, ctx);
      assert.equal(hit?.block, true);
      assert.doesNotMatch(hit.reason, /打开项目|open a project/i, JSON.stringify(ctx));
      assert.match(hit.reason, /SSH/);
      assert.match(hit.reason, /桌面.*下载.*临时目录/);
      assert.match(hit.reason, /remote \(SSH\) project/);
    }

    // 本地会话没有项目根时，打开项目仍是正确的下一步。
    const local = await onToolCall(
      { toolName: 'write', input: { path: junk } },
      { sessionId: 's-local-msg', projectRoot: null, projectRemote: false }
    );
    assert.match(local.reason, /先打开项目/);
    assert.doesNotMatch(local.reason, /SSH/);
  } finally {
    deactivate();
  }
});

test('有项目根时 projectRemote 不影响判定：项目内放行，项目外与垃圾目录拒绝', async () => {
  await withTempWorkspace(async (base) => {
    const project = path.join(base, 'proj');
    await fs.mkdir(project, { recursive: true });
    await mountFileguard(() => ({ enforce: true, guardShell: true }));
    try {
      for (const projectRemote of [true, false, undefined]) {
        const ctx = { sessionId: `s-root-${projectRemote}`, projectRoot: project, projectRemote };
        const inside = await onToolCall({ toolName: 'write', input: { path: 'src/a.ts' } }, ctx);
        assert.equal(inside, undefined, `projectRemote=${projectRemote} 项目内相对路径应放行`);
        const outside = await onToolCall({ toolName: 'write', input: { path: path.join(base, 'other.txt') } }, ctx);
        assert.equal(outside?.block, true, `projectRemote=${projectRemote} 项目外应拒绝`);
        const junk = await onToolCall({ toolName: 'bash', input: { command: `echo hi > ${path.join(os.tmpdir(), 'j.log')}` } }, ctx);
        assert.equal(junk?.block, true, `projectRemote=${projectRemote} 系统临时目录应拒绝`);
      }
    } finally {
      deactivate();
    }
  });
});

test('shellTargets 准确提取写入目标且不误杀只读/包管理命令，支持环境变量展开', () => {
  const prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = '/tmp';
  try {
    // 应该提取
    assert.deepEqual(shellTargets('echo hi > /tmp/a.txt'), ['/tmp/a.txt']);
    assert.deepEqual(shellTargets('echo hi >> $TMPDIR/a.txt'), ['$TMPDIR/a.txt']);
    assert.deepEqual(shellTargets('cat a | tee -a /tmp/out.log'), ['/tmp/out.log']);
    assert.deepEqual(shellTargets('curl -sL https://example.com -o /tmp/a.bin'), ['/tmp/a.bin']);
    assert.deepEqual(shellTargets('curl -sL https://example.com --output=/tmp/b.bin'), ['/tmp/b.bin']);
    assert.deepEqual(shellTargets('wget -O /tmp/c.bin https://example.com'), ['/tmp/c.bin']);
    assert.deepEqual(shellTargets('cp a.txt ~/Desktop/a.txt'), ['~/Desktop/a.txt']);
    assert.deepEqual(shellTargets('cp -t ~/Desktop a.txt b.txt'), ['~/Desktop']);
    assert.deepEqual(shellTargets('FOO=1 sudo install -m 755 bin/a /usr/local/bin/a'), ['/usr/local/bin/a']);
    assert.deepEqual(shellTargets('Out-File -Encoding utf8 -FilePath /tmp/ps.txt'), ['/tmp/ps.txt']);

    // 不应误杀
    assert.deepEqual(shellTargets('echo "a > /tmp/b"'), []);
    assert.deepEqual(shellTargets("echo 'a > /tmp/b'"), []);
    assert.deepEqual(shellTargets('grep -rn "copy" /tmp/test.log'), []);
    assert.deepEqual(shellTargets('rg "install" ~/Downloads/a.txt'), []);
    assert.deepEqual(shellTargets('git commit -m "move /tmp/foo"'), []);
    assert.deepEqual(shellTargets('pip install /tmp/pkg.whl'), []);
    assert.deepEqual(shellTargets('pip install -r /tmp/requirements.txt'), []);
    assert.deepEqual(shellTargets('npm install ../other-pkg'), []);
    assert.deepEqual(shellTargets('curl -sL -O https://example.com/a.zip'), []);
    assert.deepEqual(shellTargets('ls /tmp 2>&1 >/dev/null'), []);
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
  }
});

test('mentionedByUser 防止前缀碰撞与根路径绕过，并支持 ~ 双向匹配', () => {
  const ctx = { sessionId: 'sess-mention' };
  rememberPrompt(ctx, '把报告写到 ~/custom-out/report.md，不要动 /data/app-v2 和 D:\\proj');

  // ~ 展开后双向匹配
  assert.equal(mentionedByUser(ctx, path.join(os.homedir(), 'custom-out', 'report.md')), true);
  assert.equal(mentionedByUser(ctx, path.join(os.homedir(), 'custom-out', 'other.md')), true);

  // 不允许主目录本身被当成已点名父目录
  assert.equal(mentionedByUser(ctx, path.join(os.homedir(), 'unrelated.txt')), false);

  // 防止前缀碰撞（/data/app-v2 不得匹配 /data/app/x.txt）
  assert.equal(mentionedByUser(ctx, '/data/app/x.txt'), false);
  assert.equal(mentionedByUser(ctx, '/data/app-v2/x.txt'), true);

  // 防止 Windows 盘符根绕过（提到 D:\proj 不得放行 D:\evil.txt）
  assert.equal(mentionedByUser(ctx, 'D:\\evil.txt'), false);
});

test('fileToolTargets 与 onToolCall 端到端拦截、配置开关及四个工具', async () => {
  await withTempWorkspace(async (base) => {
    const project = path.join(base, 'proj');
    const extraDir = path.join(base, 'allowed-out');
    await fs.mkdir(project, { recursive: true });
    await fs.mkdir(extraDir, { recursive: true });

    let cfg = { enforce: true, guardShell: true, extraAllowed: extraDir };
    const handlers = {};
    const boot = () =>
      mountFileguard(() => cfg, (enso) => {
        const on = enso.events.on.bind(enso.events);
        enso.events.on = (name, fn) => {
          handlers[name] = fn;
          return on(name, fn);
        };
      });
    await boot();
    try {
      const ctx = { sessionId: 's1', projectRoot: project };

      // apply_patch 目标抽取
      const patch = '*** Begin Patch\n*** Add File: /tmp/evil.txt\n+hi\n*** End Patch';
      assert.deepEqual(fileToolTargets('apply_patch', { input: patch }), ['/tmp/evil.txt']);

      // 拦截桌面写入
      const blocked = await onToolCall(
        { toolName: 'write', input: { path: path.join(os.homedir(), 'Desktop', 'x.txt') } },
        ctx
      );
      assert.equal(blocked?.block, true);

      // 放行项目 Temp 写入
      const allowedTmp = await onToolCall(
        { toolName: 'write', input: { path: path.join(project, 'Temp', 'out', 'x.txt') } },
        ctx
      );
      assert.equal(allowedTmp, undefined);

      // 宿主 sessionTemp 默认拦截
      const sessionFile = path.join(sessionTempRoot(), 's1', 'tmp.txt');
      const blockedSess = await onToolCall({ toolName: 'write', input: { path: sessionFile } }, ctx);
      assert.equal(blockedSess?.block, true);
      const startDenied = await handlers.before_agent_start({ prompt: 'hi' }, ctx);
      assert.match(startDenied.append, /也禁止/);

      // 开启 allowSessionTemp 后放行且提示词同步更新
      deactivate();
      cfg = { enforce: true, guardShell: true, allowSessionTemp: true, extraAllowed: extraDir };
      await boot();
      const allowedSess = await onToolCall({ toolName: 'write', input: { path: sessionFile } }, ctx);
      assert.equal(allowedSess, undefined);
      const chkSess = await toolCheckPath({ path: sessionFile }, ctx);
      assert.equal(chkSess.details.allowed, true);
      const startAllowed = await handlers.before_agent_start({ prompt: 'hi' }, ctx);
      assert.match(startAllowed.append, /已开启设置/);

      // 放行 extraAllowed 目录
      const allowedExtra = await onToolCall(
        { toolName: 'write', input: { path: path.join(extraDir, 'ok.txt') } },
        ctx
      );
      assert.equal(allowedExtra, undefined);

      // shell 重定向拦截
      const blockedShell = await onToolCall(
        { toolName: 'bash', input: { command: `echo hi > ${path.join(os.homedir(), 'Desktop', 'a.txt')}` } },
        ctx
      );
      assert.equal(blockedShell?.block, true);

      // 四个只读工具
      const pr = await toolProjectRoot({}, ctx);
      assert.equal(pr.details.ok, true);
      assert.equal(pr.details.projectRoot, project);

      const chk = await toolCheckPath({ path: path.join(os.homedir(), 'Desktop', 'x.txt') }, ctx);
      assert.equal(chk.details.ok, true);
      assert.equal(chk.details.allowed, false);

      const envRes = await toolTempEnv({ shell: 'bash' }, ctx);
      assert.equal(envRes.details.ok, true);
      assert.match(envRes.details.script, /export TMP=/);

      const layoutRes = await toolTmpLayout({}, ctx);
      assert.equal(layoutRes.details.ok, true);
      assert.equal(layoutRes.details.layout.tmp, path.join(project, 'Temp'));

      // 未传 workspace 时返回 ok=false
      assert.equal(resolveToolRoot({}).ok, false);
    } finally {
      deactivate();
    }
  });
});
