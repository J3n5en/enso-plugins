import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  classify,
  envAssignments,
  hostSessionTempDir,
  isRelativeTo,
  projectSessionTempRoot,
  resolvePath,
  resolveToolRoot,
  sessionSegments,
  sessionTempRoot,
  tmpLayout,
  validateProjectRoot,
} from '../packages/enso.fileguard/lib/guard.mjs';
import {
  activate,
  deactivate,
  fileToolTargets,
  mentionedByUser,
  onToolCall,
  rememberPrompt,
  rulesText,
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
      // ctx 带 sessionId 's1'：临时布局落在会话自己的临时目录下（无会话 id 的老调用仍是 <project>/Temp）。
      assert.equal(layoutRes.details.layout.tmp, path.join(project, 'Temp', 'sessions', 's1'));

      // 未传 workspace 时返回 ok=false
      assert.equal(resolveToolRoot({}).ok, false);
    } finally {
      deactivate();
    }
  });
});

function sha16(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

test('会话临时目录：同会话放行，env / tmp_layout / 规则都指向 <project>/Temp/sessions/<会话>', async () => {
  await withTempWorkspace(async (base) => {
    const project = path.join(base, 'proj');
    await fs.mkdir(project, { recursive: true });
    const sessionTmp = path.join(project, 'Temp', 'sessions', 's1');
    const allowed = path.join(sessionTmp, 'out', 'x.txt');

    // classify：同会话目录放行（绝对与相对路径）
    const absRes = classify(allowed, project, { sessionId: 's1' });
    assert.equal(absRes.allowed, true, absRes.reasons.join('; '));
    const relRes = classify('Temp/sessions/s1/out/x.txt', project, { sessionId: 's1' });
    assert.equal(relRes.allowed, true, relRes.reasons.join('; '));

    // 布局与环境变量指向会话目录
    assert.equal(tmpLayout(project, { sessionId: 's1' }).tmp, sessionTmp);
    const env = envAssignments({ projectRoot: project, sessionId: 's1' });
    assert.equal(env.TMP, sessionTmp);
    assert.equal(env.TEMP, sessionTmp);
    assert.equal(env.TMPDIR, sessionTmp);
    assert.equal(env.PIP_CACHE_DIR, path.join(sessionTmp, 'cache', 'pip'));
    assert.equal(env.CARGO_TARGET_DIR, path.join(sessionTmp, 'target'));

    // 规则文本：带上会话临时路径与「只写本会话临时目录」一句
    const rules = rulesText({ sessionId: 's1', projectRoot: project });
    assert.ok(rules.includes(sessionTmp), rules);
    assert.ok(rules.includes('只写本会话自己的临时目录，不要读写其他会话的临时目录'), rules);

    await mountFileguard(() => ({ enforce: true, guardShell: true }));
    try {
      const ctx = { sessionId: 's1', projectRoot: project };
      assert.equal(await onToolCall({ toolName: 'write', input: { path: allowed } }, ctx), undefined);
      assert.equal(
        await onToolCall({ toolName: 'write', input: { path: 'Temp/sessions/s1/out/rel.txt' } }, ctx),
        undefined
      );
      const layout = await toolTmpLayout({}, ctx);
      assert.equal(layout.details.layout.tmp, sessionTmp);
      const rootTool = await toolProjectRoot({}, ctx);
      assert.match(rootTool.content, /sessions[/\\]s1/);
      const envTool = await toolTempEnv({ shell: 'json' }, ctx);
      assert.equal(envTool.details.env.TMP, sessionTmp);
      const chk = await toolCheckPath({ path: allowed }, ctx);
      assert.equal(chk.details.allowed, true, chk.content);

      // 拒绝理由与改写建议都用会话临时目录
      const desktop = path.join(os.homedir(), 'Desktop', 'x.txt');
      const hit = await onToolCall({ toolName: 'write', input: { path: desktop } }, ctx);
      assert.equal(hit?.block, true);
      assert.ok(hit.reason.includes(sessionTmp), hit.reason);
      const chkBlocked = await toolCheckPath({ path: desktop }, ctx);
      assert.equal(chkBlocked.details.allowed, false);
      assert.ok(chkBlocked.content.includes(sessionTmp), chkBlocked.content);
    } finally {
      deactivate();
    }
  });
});

test('跨会话临时目录：s1 写 Temp/sessions/s2 一律拒绝，explicit / extraAllowed / shell 重定向都不放行', async () => {
  await withTempWorkspace(async (base) => {
    const project = path.join(base, 'proj');
    await fs.mkdir(project, { recursive: true });
    const otherFile = path.join(project, 'Temp', 'sessions', 's2', 'x.txt');

    for (const options of [
      { sessionId: 's1' },
      { sessionId: 's1', explicit: true },
      { sessionId: 's1', extraRoots: [project] },
      { sessionId: 's1', explicit: true, extraRoots: [project], allowSessionTemp: true },
    ]) {
      const res = classify(otherFile, project, options);
      assert.equal(res.allowed, false, JSON.stringify(options));
      assert.ok(
        res.reasons[0].startsWith("another session's temp dir"),
        `reasons=${JSON.stringify(res.reasons)} options=${JSON.stringify(options)}`
      );
    }

    await mountFileguard(() => ({ enforce: true, guardShell: true, allowSessionTemp: true, extraAllowed: project }));
    try {
      const ctx = { sessionId: 's1', projectRoot: project };
      // write 工具
      const writeHit = await onToolCall({ toolName: 'write', input: { path: otherFile } }, ctx);
      assert.equal(writeHit?.block, true);
      assert.match(writeHit.reason, /another session's temp dir/);
      // 即使用户原话点名了该路径（explicit）也拒绝
      rememberPrompt(ctx, `请把结果写到 ${otherFile}`);
      assert.equal(await onToolCall({ toolName: 'write', input: { path: otherFile } }, ctx).then((v) => v?.block), true);
      const chk = await toolCheckPath({ path: otherFile, explicit: true }, ctx);
      assert.equal(chk.details.allowed, false);
      assert.match(chk.details.reasons.join('; '), /another session's temp dir/);
      // 相对路径 shell 重定向
      const shellHit = await onToolCall(
        { toolName: 'bash', input: { command: 'echo hi > Temp/sessions/s2/x.txt' } },
        ctx
      );
      assert.equal(shellHit?.block, true);
      assert.match(shellHit.reason, /another session's temp dir/);
    } finally {
      deactivate();
    }
  });
});

test('宿主会话临时目录：allowSessionTemp 只放行本会话自己的目录，其他会话与显式点名都拒绝', async () => {
  await withTempWorkspace(async (base) => {
    const project = path.join(base, 'proj');
    await fs.mkdir(project, { recursive: true });
    const ownHost = path.join(hostSessionTempDir('s1'), 'tmp.txt');
    const otherHost = path.join(hostSessionTempDir('s2'), 'tmp.txt');

    // allowSessionTemp=true + sessionId=s1
    const own = classify(ownHost, project, { sessionId: 's1', allowSessionTemp: true });
    assert.equal(own.allowed, true, own.reasons.join('; '));
    for (const options of [
      { sessionId: 's1', allowSessionTemp: true },
      { sessionId: 's1', allowSessionTemp: true, explicit: true },
      { sessionId: 's1', allowSessionTemp: true, explicit: true, extraRoots: [sessionTempRoot()] },
    ]) {
      const res = classify(otherHost, project, options);
      assert.equal(res.allowed, false, JSON.stringify(options));
      assert.ok(
        res.reasons[0].startsWith("another session's temp dir"),
        `reasons=${JSON.stringify(res.reasons)}`
      );
    }
    // allowSessionTemp=false：自己的宿主目录仍按垃圾目录拒绝
    const ownDenied = classify(ownHost, project, { sessionId: 's1', allowSessionTemp: false });
    assert.equal(ownDenied.allowed, false, ownDenied.reasons.join('; '));
    assert.match(ownDenied.reasons.join('; '), /system\/user junk path/);

    await mountFileguard(() => ({ enforce: true, guardShell: true, allowSessionTemp: true }));
    try {
      const ctx = { sessionId: 's1', projectRoot: project };
      assert.equal(await onToolCall({ toolName: 'write', input: { path: ownHost } }, ctx), undefined);
      const blocked = await onToolCall({ toolName: 'write', input: { path: otherHost } }, ctx);
      assert.equal(blocked?.block, true);
      assert.match(blocked.reason, /another session's temp dir/);
      const chk = await toolCheckPath({ path: otherHost, explicit: true }, ctx);
      assert.equal(chk.details.allowed, false);
      assert.match(chk.details.reasons.join('; '), /another session's temp dir/);
    } finally {
      deactivate();
    }
  });
});

test('无会话 id 的老调用保持旧布局与旧判定', async () => {
  await withTempWorkspace(async (base) => {
    const project = path.join(base, 'proj');
    await fs.mkdir(project, { recursive: true });

    assert.deepEqual(sessionSegments(''), []);
    assert.deepEqual(sessionSegments(null), []);
    assert.equal(projectSessionTempRoot(project, ''), null);
    assert.equal(hostSessionTempDir(''), null);
    assert.equal(tmpLayout(project).tmp, path.join(project, 'Temp'));
    assert.equal(envAssignments({ projectRoot: project }).TMP, path.join(project, 'Temp'));

    const legacy = classify(path.join(project, 'Temp', 'out', 'x.txt'), project);
    assert.equal(legacy.allowed, true, legacy.reasons.join('; '));
    const host = path.join(sessionTempRoot(), 'sess-1', 'x.txt');
    assert.equal(classify(host, project, { allowSessionTemp: true }).allowed, true);
    assert.equal(classify(host, project).allowed, false);

    await mountFileguard(() => ({ enforce: true, guardShell: true }));
    try {
      const legacyCtx = { projectRoot: project };
      const layout = await toolTmpLayout({}, legacyCtx);
      assert.equal(layout.details.layout.tmp, path.join(project, 'Temp'));
      const envTool = await toolTempEnv({ shell: 'json' }, legacyCtx);
      assert.equal(envTool.details.env.TMP, path.join(project, 'Temp'));
    } finally {
      deactivate();
    }
  });
});

test('会话边界：.. 与软链绕圈、子会话、非法字符会话 id 都不越界', async () => {
  await withTempWorkspace(async (base) => {
    const project = path.join(base, 'proj');
    const sessions = path.join(project, 'Temp', 'sessions');
    await fs.mkdir(path.join(sessions, 's1'), { recursive: true });
    await fs.mkdir(path.join(sessions, 's2'), { recursive: true });

    // `..` 绕到别的会话
    const dotdot = classify('Temp/sessions/s1/../s2/x.txt', project, { sessionId: 's1' });
    assert.equal(dotdot.allowed, false, dotdot.reasons.join('; '));
    assert.match(dotdot.reasons.join('; '), /another session's temp dir/);

    // 软链从 s1 指向 s2：写穿过去必须被拒（win32 建软链需要额外权限，跳过）
    if (process.platform !== 'win32') {
      const link = path.join(sessions, 's1', 'link');
      await fs.symlink(path.join(sessions, 's2'), link);
      const throughLink = classify(path.join(link, 'x.txt'), project, { sessionId: 's1' });
      assert.equal(throughLink.allowed, false, throughLink.reasons.join('; '));
      assert.match(throughLink.reasons.join('; '), /another session's temp dir/);
    }

    // 子会话：s1::child -> Temp/sessions/s1/child，不能碰父会话自己的文件或兄弟目录
    assert.deepEqual(sessionSegments('s1::child'), ['s1', 'child']);
    assert.equal(projectSessionTempRoot(project, 's1::child'), path.join(sessions, 's1', 'child'));
    assert.equal(hostSessionTempDir('s1::child'), path.join(sessionTempRoot(), 's1', 'child'));
    const childOwn = classify(path.join(sessions, 's1', 'child', 'out', 'x.txt'), project, { sessionId: 's1::child' });
    assert.equal(childOwn.allowed, true, childOwn.reasons.join('; '));
    for (const forbidden of [
      path.join(sessions, 's1', 'other.txt'),
      path.join(sessions, 's1', 'sibling', 'x.txt'),
      path.join(sessions, 's2', 'x.txt'),
    ]) {
      const res = classify(forbidden, project, { sessionId: 's1::child' });
      assert.equal(res.allowed, false, forbidden);
      assert.match(res.reasons.join('; '), /another session's temp dir/);
    }

    // 多级子会话把剩余部分合成第二段，与宿主算法一致
    assert.deepEqual(sessionSegments('a::b::c'), ['a', sha16('b::c')]);
    assert.deepEqual(sessionSegments('a::b'), ['a', 'b']);

    // 非法字符会话 id 取 sha256 前 16 位，永远待在 Temp/sessions 里
    for (const bad of ['../x', 'a/b', 'a\\b', 'x'.repeat(65), 'a b', '..']) {
      const root = projectSessionTempRoot(project, bad);
      assert.ok(root, bad);
      assert.equal(isRelativeTo(root, sessions), true, `${bad} -> ${root}`);
      const seg = path.basename(root);
      assert.match(seg, /^[0-9a-f]{16}$/, `${bad} -> ${seg}`);
      // 该会话自己名下的文件放行，会话命名空间本身仍被拒
      assert.equal(classify(path.join(root, 'out', 'x.txt'), project, { sessionId: bad }).allowed, true);
      assert.equal(classify(sessions, project, { sessionId: bad }).allowed, false);
    }
    // 宿主侧同样不会越界
    const badHost = hostSessionTempDir('../x');
    assert.match(path.basename(badHost), /^[0-9a-f]{16}$/);
    assert.equal(isRelativeTo(badHost, sessionTempRoot()), true);
  });
});

test('大小写不敏感文件系统上，SESSIONS 与段名的大小写变体仍按同一命名空间判定', async (t) => {
  await withTempWorkspace(async (base) => {
    const project = path.join(base, 'proj');
    const sessions = path.join(project, 'Temp', 'sessions');
    await fs.mkdir(path.join(sessions, 's2'), { recursive: true });
    // 探测文件系统是否大小写不敏感：Linux 上通常不是，直接跳过
    let caseInsensitive = false;
    try {
      const probe = path.join(project, 'TEMP', 'SESSIONS', 'S2');
      const stat = await fs.stat(probe);
      caseInsensitive = stat.isDirectory();
    } catch {
      caseInsensitive = false;
    }
    if (!caseInsensitive) {
      t.skip('case-sensitive filesystem');
      return;
    }
    const variant = path.join(project, 'TEMP', 'SESSIONS', 'S2', 'x.txt');
    const res = classify(variant, project, { sessionId: 's1' });
    assert.equal(res.allowed, false, res.reasons.join('; '));
    assert.match(res.reasons.join('; '), /another session's temp dir/);
    // 本会话目录的大小写变体仍算本会话
    const own = path.join(project, 'Temp', 'SESSIONS', 'S1', 'out', 'x.txt');
    const ownRes = classify(own, project, { sessionId: 's1' });
    assert.equal(ownRes.allowed, true, ownRes.reasons.join('; '));
  });
});

test('isRelativeTo 的大小写折叠分支在早退前生效，且不误判前缀碰撞', () => {
  assert.equal(isRelativeTo('/tmp/proj/Sub', '/tmp/proj', { caseInsensitive: true }), true);
  assert.equal(isRelativeTo('/tmp/proj', '/tmp/proj', { caseInsensitive: false }), true);
  assert.equal(isRelativeTo('/tmp/proj/../projEvil/x', '/tmp/proj', { caseInsensitive: true }), false);
  // win32/darwin 上 path.relative 本身可能就不区分大小写；在真正区分大小写的 Linux 上再断言 false 分支。
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    assert.equal(isRelativeTo('/tmp/PROJ/Sub', '/tmp/proj', { caseInsensitive: false }), false);
    assert.equal(isRelativeTo('/tmp/PROJ/Sub', '/tmp/proj', { caseInsensitive: true }), true);
    assert.equal(isRelativeTo('/tmp/PROJEvil/Sub', '/tmp/proj', { caseInsensitive: true }), false);
  }
});

test(
  '软链后接 .. 不能绕进别的会话临时目录（classify / write / shell 都拦）',
  { skip: process.platform === 'win32' },
  async () => {
    await withTempWorkspace(async (base) => {
      const project = path.join(base, 'proj');
      const sessionA = path.join(project, 'Temp', 'sessions', 'A');
      const sessionB = path.join(project, 'Temp', 'sessions', 'B');
      await fs.mkdir(sessionA, { recursive: true });
      await fs.mkdir(path.join(sessionB, 'sub'), { recursive: true });
      await fs.writeFile(path.join(sessionB, 'pwn.txt'), 'original');
      await fs.symlink(path.join(sessionB, 'sub'), path.join(sessionA, 'lnk'));

      // 不用 path.join 拼：它会先按词法折叠 `..`，这里要保留软链后接 `..` 的原始字面路径。
      const raw = [sessionA, 'lnk', '..', 'pwn.txt'].join(path.sep);
      // 字面路径仍在 A 下，真实落点却是 B/pwn.txt
      assert.equal(
        await fs.realpath(`${path.join(sessionA, 'lnk')}${path.sep}..`),
        await fs.realpath(sessionB)
      );

      const res = classify(raw, project, { sessionId: 'A' });
      assert.equal(res.allowed, false, res.reasons.join('; '));
      assert.ok(res.reasons[0].startsWith("another session's temp dir"), JSON.stringify(res.reasons));
      // 返回的 path 仍是旧的词法 resolvePath 结果（A/pwn.txt），但判定按真实落点 B/pwn.txt 拒绝。
      assert.equal(res.path, path.join(sessionA, 'pwn.txt'), '返回的 path 仍是词法路径，保持旧行为');

      await mountFileguard(() => ({ enforce: true, guardShell: true }));
      try {
        const ctx = { sessionId: 'A', projectRoot: project };
        const writeHit = await onToolCall({ toolName: 'write', input: { path: raw } }, ctx);
        assert.equal(writeHit?.block, true);
        assert.match(writeHit.reason, /another session's temp dir/);
        const shellHit = await onToolCall(
          { toolName: 'bash', input: { command: `echo hi > ${raw}` } },
          ctx
        );
        assert.equal(shellHit?.block, true);
        assert.match(shellHit.reason, /another session's temp dir/);
        const relShellHit = await onToolCall(
          { toolName: 'bash', input: { command: 'echo hi > Temp/sessions/A/lnk/../pwn.txt' } },
          ctx
        );
        assert.equal(relShellHit?.block, true);
        assert.match(relShellHit.reason, /another session's temp dir/);
      } finally {
        deactivate();
      }
    });
  }
);

test(
  '会话目录本身是软链时不能劫持身份：S1 -> S2 既拿不到 S2 目录也写不进 S2 文件',
  { skip: process.platform === 'win32' },
  async () => {
    await withTempWorkspace(async (base) => {
      const project = path.join(base, 'proj');
      const sessions = path.join(project, 'Temp', 'sessions');
      await fs.mkdir(path.join(sessions, 'S2'), { recursive: true });
      await fs.writeFile(path.join(sessions, 'S2', 'secret.txt'), 's2');
      await fs.symlink(path.join(sessions, 'S2'), path.join(sessions, 'S1'));

      for (const target of [
        path.join(sessions, 'S1', 'secret.txt'),
        path.join(sessions, 'S2', 'secret.txt'),
      ]) {
        const res = classify(target, project, { sessionId: 'S1' });
        assert.equal(res.allowed, false, `${target}: ${res.reasons.join('; ')}`);
        assert.ok(res.reasons[0].startsWith("another session's temp dir"), JSON.stringify(res.reasons));
      }
      // 真正的 S2 会话仍然可以写自己的文件
      const ownS2 = classify(path.join(sessions, 'S2', 'secret.txt'), project, { sessionId: 'S2' });
      assert.equal(ownS2.allowed, true, ownS2.reasons.join('; '));
      // S1 名下（经软链）的字面路径同样被拒
      const viaLink = classify(path.join(sessions, 'S2', '..', 'S1', 'secret.txt'), project, { sessionId: 'S1' });
      assert.equal(viaLink.allowed, false);
    });
  }
);

test(
  '悬空软链指向别的会话目录：写入与删除判定都按真实落点拒绝',
  { skip: process.platform === 'win32' },
  async () => {
    await withTempWorkspace(async (base) => {
      const project = path.join(base, 'proj');
      const sessionA = path.join(project, 'Temp', 'sessions', 'A');
      const sessionB = path.join(project, 'Temp', 'sessions', 'B');
      await fs.mkdir(sessionA, { recursive: true });
      await fs.mkdir(sessionB, { recursive: true });
      // 目标文件尚不存在
      await fs.symlink(path.join(sessionB, 'newfile.txt'), path.join(sessionA, 'dangling'));

      for (const target of [
        path.join(sessionA, 'dangling'),
        path.join(sessionA, 'dangling', 'child', 'x.txt'),
      ]) {
        const res = classify(target, project, { sessionId: 'A' });
        assert.equal(res.allowed, false, `${target}: ${res.reasons.join('; ')}`);
        assert.ok(res.reasons[0].startsWith("another session's temp dir"), JSON.stringify(res.reasons));
      }
      // 悬空软链本身也按真实落点（B/newfile.txt）判定，不能当作 A 自己的文件写入。
      await mountFileguard(() => ({ enforce: true, guardShell: true }));
      try {
        const ctx = { sessionId: 'A', projectRoot: project };
        const hit = await onToolCall(
          { toolName: 'write', input: { path: path.join(sessionA, 'dangling', 'child.txt') } },
          ctx
        );
        assert.equal(hit?.block, true);
        assert.match(hit.reason, /another session's temp dir/);
      } finally {
        deactivate();
      }
    });
  }
);

test('会话模式下 shell 移动/复制/链接不能碰其他会话或搬走共享 Temp 容器', async () => {
  await withTempWorkspace(async (base) => {
    const project = path.join(base, 'proj');
    const sessionA = path.join(project, 'Temp', 'sessions', 'A');
    const sessionB = path.join(project, 'Temp', 'sessions', 'B');
    await fs.mkdir(sessionA, { recursive: true });
    await fs.mkdir(path.join(sessionB, 'sub'), { recursive: true });
    await fs.mkdir(path.join(project, 'TempReal', 'sessions', 'B'), { recursive: true });
    await fs.mkdir(path.join(project, 'src'), { recursive: true });
    await fs.writeFile(path.join(sessionA, 'file.txt'), 'a');
    await fs.writeFile(path.join(sessionB, 'secret.txt'), 'b');
    await fs.writeFile(path.join(project, 'src', 'a.txt'), 'src');
    const hasSymlink = process.platform !== 'win32';
    if (hasSymlink) {
      await fs.symlink(path.join(sessionB, 'sub'), path.join(sessionA, 'lnk'));
      await fs.writeFile(path.join(sessionB, 'pwn.txt'), 'orig');
    }

    await mountFileguard(() => ({ enforce: true, guardShell: true }));
    try {
      const ctxA = { projectRoot: project, sessionId: 'A' };
      const blockedCommands = [
        'mv Temp/sessions/B Temp/sessions/A/stolen',
        'mv Temp/sessions/B/secret.txt Temp/sessions/A/',
        'cp -r Temp/sessions/B x',
        'cp -r Temp/sessions/B Temp/sessions/A/copy',
        'mv Temp TempReal2',
        'mv Temp/sessions Temp/sessions/A/ns',
        'cp -r Temp TempCopy',
        'ln -s TempReal/sessions/B Temp',
        'mv TempReal/sessions/B Temp',
        'mv -t Temp/sessions/B src/a.txt',
        'rename-item Temp/sessions/B/secret.txt Temp/sessions/A/renamed.txt',
        `mv ${path.join(hostSessionTempDir('B'), 'secret.txt')} out.txt`,
        // 紧贴短选项值、GNU 缩写与 PowerShell 冒号参数形式
        'cp -tTemp/sessions/B src/a.txt',
        'cp -t=Temp/sessions/B src/a.txt',
        'mv -tTemp/sessions/B src/a.txt',
        'install -m 0644 -tTemp/sessions/B src/a.txt',
        'cp --target-dir=Temp/sessions/B src/a.txt',
        'cp --target-dir Temp/sessions/B src/a.txt',
        'cp --target=Temp/sessions/B src/a.txt',
        'cp --targ=Temp/sessions/B src/a.txt',
        'cp --t=Temp/sessions/B src/a.txt',
        'cp -rtTemp/sessions/B src/a.txt',
        'Move-Item src/a.txt -Destination:Temp/sessions/B/x',
        'Move-Item -Path:Temp/sessions/B/pwn.txt -Destination out.txt',
        'Move-Item src/a.txt -Dest:Temp/sessions/B/x',
        'Move-Item -Lit:Temp/sessions/B/pwn.txt -Destination out.txt',
      ];
      if (hasSymlink) {
        blockedCommands.push('mv Temp/sessions/A/lnk/../pwn.txt Temp/sessions/A/moved.txt');
      }
      for (const command of blockedCommands) {
        const hit = await onToolCall({ toolName: 'bash', input: { command } }, ctxA);
        assert.equal(hit?.block, true, `应拦截: ${command}`);
        assert.match(hit.reason, /another session's temp dir/, `${command} → ${hit.reason}`);
        assert.match(hit.reason, /Temp\/sessions/, `${command} → ${hit.reason}`);
      }

      const allowedCommands = [
        'mv Temp/sessions/A/file.txt Temp/sessions/A/renamed.txt',
        'mv src/a.txt Temp/sessions/A/b.txt',
        'mv Temp/sessions/A/file.txt src/moved.txt',
        'mv src/a.txt src/b.txt',
        'cp src/a.txt Temp/sessions/A/copy.txt',
        'cp -t Temp/sessions/A src/a.txt',
        'ln -s src/a.txt src/link.txt',
        'cp -tTemp/sessions/A src/a.txt',
        'mv -t=Temp/sessions/A src/a.txt',
        'cp --target-dir=Temp/sessions/A src/a.txt',
        'cp --target-dir Temp/sessions/A src/a.txt',
        'cp --target=Temp/sessions/A src/a.txt',
        'cp -rtTemp/sessions/A src/a.txt',
        'Move-Item src/a.txt -Destination:Temp/sessions/A/b',
        'Move-Item -Path:src/a.txt -Destination Temp/sessions/A/b',
        'Move-Item src/a.txt -Dest:Temp/sessions/A/b',
        'Move-Item src/a.txt -NewName:renamed.txt',
      ];
      for (const command of allowedCommands) {
        const hit = await onToolCall({ toolName: 'bash', input: { command } }, ctxA);
        assert.equal(hit, undefined, `不应拦截: ${command} → ${hit?.reason}`);
      }

      // 老的无会话调用保持原判定（只看目标；源目录不拦）
      const legacy = { projectRoot: project };
      for (const command of [
        'mv Temp/sessions/B Temp/sessions/A/stolen',
        'cp -r Temp/sessions/B src/x',
        'mv Temp TempRealLegacy',
        'mv Temp/sessions Temp/sessions/A/ns',
        'cp -tTemp/sessions/B src/a.txt',
      ]) {
        const hit = await onToolCall({ toolName: 'bash', input: { command } }, legacy);
        assert.equal(hit, undefined, `无会话调用不应被会话检查拦截: ${command} → ${hit?.reason}`);
      }
    } finally {
      deactivate();
    }
  });
});

test('shellTargets 识别 GNU 长选项缩写、组合短选项与 PowerShell 缩写目标', () => {
  // cp/mv/install 的目标选项缩写与紧贴短选项值：写入目标都要被提取出来。
  assert.deepEqual(shellTargets('cp --target=/tmp/x src/a.txt'), ['/tmp/x']);
  assert.deepEqual(shellTargets('cp --t=/tmp/x src/a.txt'), ['/tmp/x']);
  assert.deepEqual(shellTargets('cp --target-dir /tmp/x src/a.txt'), ['/tmp/x']);
  assert.deepEqual(shellTargets('cp --targ=/tmp/x src/a.txt'), ['/tmp/x']);
  assert.deepEqual(shellTargets('cp -t=/tmp/x src/a.txt'), ['/tmp/x']);
  assert.deepEqual(shellTargets('cp -t/tmp/x src/a.txt'), ['/tmp/x']);
  assert.deepEqual(shellTargets('cp -rt/tmp/x src/a.txt'), ['/tmp/x']);
  assert.deepEqual(shellTargets('install -m 0644 -t/tmp/x src/a.txt'), ['/tmp/x']);
  assert.deepEqual(shellTargets('mv --target=/tmp/x src/a.txt'), ['/tmp/x']);
  // PowerShell 冒号参数与可缩写目标参数。
  assert.deepEqual(shellTargets('Move-Item src/a.txt -Dest:/tmp/x'), ['/tmp/x']);
  assert.deepEqual(shellTargets('Move-Item -Path:src/a.txt -Dest:/tmp/x'), ['/tmp/x']);
  assert.deepEqual(shellTargets('Move-Item -Dest:/tmp/x -Path:src/a.txt'), ['/tmp/x']);
  assert.deepEqual(shellTargets('Move-Item -Dest /tmp/x -Path src/a.txt'), ['/tmp/x']);
  assert.deepEqual(shellTargets('Move-Item src/a.txt -Destination /tmp/x'), ['/tmp/x']);
  assert.deepEqual(shellTargets('Copy-Item -Path:src/a.txt -Destination:/tmp/x'), ['/tmp/x']);
});

test('shellTargets 缩写目标确实参与垃圾目录拦截', async () => {
  await withTempWorkspace(async (base) => {
    const project = path.join(base, 'proj');
    await fs.mkdir(path.join(project, 'src'), { recursive: true });
    await fs.writeFile(path.join(project, 'src', 'a.txt'), 'a');
    await mountFileguard(() => ({ enforce: true, guardShell: true }));
    try {
      const ctx = { projectRoot: project, sessionId: 'S1' };
      const junk = path.join(os.tmpdir(), 'fileguard-abbrev-target');
      const commands = [
        `cp --target=${junk} src/a.txt`,
        `cp --t=${junk} src/a.txt`,
        `cp -rt${junk} src/a.txt`,
        `Move-Item src/a.txt -Dest:${junk}`,
      ];
      for (const command of commands) {
        const hit = await onToolCall({ toolName: 'bash', input: { command } }, ctx);
        assert.equal(hit?.block, true, `应拦截: ${command}`);
        assert.match(hit.reason, /system\/user junk path/, `${command} → ${hit.reason}`);
      }
    } finally {
      deactivate();
    }
  });
});

test(
  '会话模式下 Rename-Item 不能把本会话临时目录改名成别的会话段名占位',
  { skip: process.platform === 'win32' },
  async () => {
    await withTempWorkspace(async (base) => {
      const project = path.join(base, 'proj');
      const sessionA = path.join(project, 'Temp', 'sessions', 'A');
      await fs.mkdir(path.join(sessionA, 'sub'), { recursive: true });
      await fs.writeFile(path.join(sessionA, 'file.txt'), 'a');
      await mountFileguard(() => ({ enforce: true, guardShell: true }));
      try {
        const ctxA = { projectRoot: project, sessionId: 'A' };
        // B 尚未存在：把 A 改名成 B 会让之后的会话 B 继承 A 的目录（身份占位）。
        for (const command of [
          'Rename-Item -Path Temp/sessions/A -NewName B',
          'Rename-Item -Path:Temp/sessions/A -NewName:B',
          'Rename-Item Temp/sessions/A B',
        ]) {
          const hit = await onToolCall({ toolName: 'bash', input: { command } }, ctxA);
          assert.equal(hit?.block, true, `应拦截: ${command} → ${hit?.reason}`);
          assert.match(hit.reason, /another session's temp dir/, `${command} → ${hit.reason}`);
        }
        // 本会话目录内部改名仍应放行。
        for (const command of [
          'Rename-Item -Path Temp/sessions/A/file.txt -NewName renamed.txt',
          'Rename-Item -Path Temp/sessions/A/sub -NewName sub2',
          'Rename-Item -Path:Temp/sessions/A/file.txt -NewName:renamed2.txt',
        ]) {
          const hit = await onToolCall({ toolName: 'bash', input: { command } }, ctxA);
          assert.equal(hit, undefined, `不应拦截: ${command} → ${hit?.reason}`);
        }
      } finally {
        deactivate();
      }
    });
  }
);
