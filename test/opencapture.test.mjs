import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { deflateSync } from 'node:zlib';

import { activate, buildPresetScreenplay, deactivate, PRESETS } from '../packages/enso.opencapture/main.mjs';

const PKG = 'packages/enso.opencapture';

const EXPECTED_MCP_TOOLS = [
  'capture_doctor',
  'capture_schema',
  'capture_list_sources',
  'capture_screenshot',
  'capture_annotate',
  'capture_record',
  'capture_encode_cdp',
  'capture_inspect_video',
  'capture_validate_screenplay',
  'capture_render_demo',
  'capture_render_frame',
  'capture_stitch_comparison',
  'capture_assess_pr',
  'capture_get_auto_capture',
  'capture_set_auto_capture',
];

const EXPECTED_SKILLS = [
  'skills/capture-plan',
  'skills/capture-video',
  'skills/capture-edit',
  'skills/capture-screenshot',
  'skills/capture-share',
  'skills/capture-pr-offer',
];

// Minimal valid RGBA PNG generator (no external deps)
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function makeSolidPng(width, height, [r, g, b, a = 255]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = a;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function withTemp(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'enso-opencapture-test-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 宿主 ui.view.emit 的真实约束：事件名正则 + data 序列化后不超过 256KB（docs/plugins.md）
const VIEW_EVENT_NAME = /^[a-z][a-z0-9._-]{0,63}$/;
const VIEW_EMIT_MAX_BYTES = 256 * 1024;

function hostLikeEnso(dataDir, { emitted = [], emitRejected = [], copied = [] } = {}) {
  const handlers = {};
  return {
    handlers,
    emitted,
    emitRejected,
    copied,
    enso: {
      dataDir,
      renderer: { handle: (name, fn) => { handlers[name] = fn; } },
      ui: {
        view: {
          emit: async (name, data) => {
            const bytes = Buffer.byteLength(JSON.stringify(data ?? null), 'utf8');
            if (!VIEW_EVENT_NAME.test(name) || bytes > VIEW_EMIT_MAX_BYTES) {
              emitRejected.push({ name, bytes });
              throw Object.assign(new Error('INVALID_ARGS'), { code: 'INVALID_ARGS' });
            }
            emitted.push({ name, data, bytes });
          },
        },
        clipboard: { writeText: async (text) => copied.push(text) },
      },
    },
  };
}

// 跑一段独立的 node 子进程（带超时，结束必收），返回 stdout 最后一行 JSON
function runNodeScript(code, { env = process.env, timeoutMs = 30000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`子进程超时：${stderr}`));
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`子进程退出码 ${code}：${stderr}`));
      const last = stdout.trim().split('\n').at(-1);
      try {
        resolvePromise(JSON.parse(last));
      } catch {
        reject(new Error(`子进程输出不是 JSON：${stdout}\n${stderr}`));
      }
    });
  });
}

// 小而不可压缩的 PNG（< 24KB 会被内联成预览）
function makeNoisyPng(width, height, seed) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  let s = seed >>> 0;
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width * 4; x++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      raw[y * stride + 1 + x] = s >>> 24;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// 在模拟不可配置 window.enso + 极简 DOM 的 vm 沙箱中真实运行 view.html 内联脚本
class FakeNode {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.textContent = '';
    this.className = '';
    this.attrs = {};
    this.listeners = {};
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this._innerHTML = '';
  }
  set innerHTML(val) {
    this._innerHTML = String(val);
    this.content = { firstChild: new FakeNode('svg') };
  }
  get innerHTML() {
    return this._innerHTML;
  }
  append(...kids) {
    this.children.push(...kids);
  }
  replaceChildren(...kids) {
    this.children = kids;
  }
  addEventListener(name, fn) {
    this.listeners[name] = fn;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  querySelector() {
    return null;
  }
}

const collectText = (node) =>
  typeof node === 'string' ? node : [node.textContent, ...(node.children ?? []).map(collectText)].join('');
const findButtons = (node, acc = []) => {
  if (!node || typeof node === 'string') return acc;
  if (node.tagName === 'button') acc.push(node);
  for (const c of node.children ?? []) findButtons(c, acc);
  return acc;
};
const settle = () => new Promise((r) => setImmediate(r));

async function bootView(script, { state, call }) {
  const app = new FakeNode('div');
  const toastRoot = new FakeNode('div');
  const calls = [];
  const listeners = {};
  const context = createContext({
    Node: FakeNode,
    document: {
      getElementById: (id) => (id === 'app' ? app : id === 'toast-root' ? toastRoot : null),
      createElement: (tag) => new FakeNode(tag),
      createTextNode: (text) => {
        const n = new FakeNode('#text');
        n.textContent = String(text);
        return n;
      },
      addEventListener() {},
    },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    requestAnimationFrame: (fn) => fn(),
  });
  context.__call = async (method, args) => {
    calls.push({ method, args });
    if (call) {
      const res = await call(method, args);
      if (res !== undefined) return res;
    }
    if (method === 'state') return state;
    return { ok: true, state };
  };
  context.__on = (name, fn) => {
    listeners[name] = fn;
  };
  runInContext(
    "Object.defineProperty(globalThis, 'enso', { configurable: false, writable: false, value: { call: __call, on: __on } }); globalThis.window = globalThis;",
    context,
  );
  runInContext(script, context);
  await settle();
  return { app, toastRoot, calls, listeners };
}

async function viewScript() {
  const html = await readFile(`${PKG}/view.html`, 'utf8');
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .filter((code) => code.trim().length > 0);
  return scripts[0];
}

const READY_DOCTOR = {
  ok: true,
  ready: true,
  nodeOk: true,
  nodeVersion: 'v22.12.0',
  ffmpeg: { available: true },
  ffprobe: { available: true },
  remediations: [],
  installCommands: { ffmpeg: 'brew install ffmpeg' },
};

function viewState(overrides = {}) {
  return {
    doctor: READY_DOCTOR,
    sources: {
      status: 'ready',
      permissionGranted: true,
      screens: [{ id: '1', name: '主屏幕', width: 1440, height: 900 }],
      windows: [],
    },
    recording: { active: false, status: 'idle', startedAt: null },
    autoCapture: { auto_capture: 'ask' },
    drafts: [
      {
        id: 'shot1',
        name: 'shot-demo.png',
        path: '/tmp/drafts/shot-demo.png',
        type: 'image',
        size: 12345,
        mtimeMs: Date.now() - 30_000,
        width: 1000,
        height: 600,
        previewDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      },
    ],
    presets: PRESETS,
    ...overrides,
  };
}

test('清单、市场元数据、6 套技能、图标与共享 UI 副本全部有效且一致', async () => {
  const manifest = JSON.parse(await readFile(`${PKG}/enso-plugin.json`, 'utf8'));
  const meta = JSON.parse(await readFile('registry/meta/enso.opencapture.json', 'utf8'));

  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.id, 'enso.opencapture');
  assert.equal(manifest.name, 'OpenCapture');
  // 常驻名额宿主同时只有 5 个，按插件 id 排序启动，多占一个会把排在后面的常驻插件（swarm、telegram…）挤掉
  assert.notEqual(manifest.resident, true, '录屏不该靠常驻保活');
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ['composer.draft', 'mcp.server', 'ui.clipboard', 'ui.view'],
    '权限只留实际用到的',
  );
  assert.equal(manifest.icon, 'icon.svg');
  assert.deepEqual(
    manifest.contributes.mcpServers,
    [{ name: 'open-capture', command: '${ENSO_PLUGIN_ROOT}/bin/run', args: [] }],
  );
  assert.deepEqual(manifest.contributes.skills, EXPECTED_SKILLS);
  for (const method of manifest.contributes.methods) {
    assert.ok(
      Number.isInteger(method.timeoutMs) && method.timeoutMs >= 1000 && method.timeoutMs <= 120000,
      `方法 ${method.name} 的 timeoutMs 必须为 1000–120000 的整数，实际为 ${method.timeoutMs}`,
    );
  }

  for (const rel of EXPECTED_SKILLS) {
    assert.ok(existsSync(`${PKG}/${rel}/SKILL.md`), `缺少 ${rel}/SKILL.md`);
  }

  assert.equal(meta.tier, 'official');
  assert.equal(meta.category, 'productivity');
  assert.equal(meta.icon, 'registry/icons/enso.opencapture.svg');
  assert.ok(existsSync(`${PKG}/icon.svg`), '缺少包内 icon.svg');
  assert.ok(existsSync('registry/icons/enso.opencapture.svg'), '缺少市场 icon');
  assert.equal(
    await readFile(`${PKG}/icon.svg`, 'utf8'),
    await readFile('registry/icons/enso.opencapture.svg', 'utf8'),
    '包内与市场 icon.svg 应一致',
  );

  // 共享 UI 副本必须与 shared/ 字节完全一致
  for (const name of ['enso-ui.css', 'enso-ui.js']) {
    assert.equal(
      await readFile(`${PKG}/${name}`, 'utf8'),
      await readFile(`shared/${name}`, 'utf8'),
      `${name} 与 shared/${name} 不一致`,
    );
  }

  if (process.platform !== 'win32') {
    assert.ok((await stat(`${PKG}/bin/run`)).mode & 0o100, 'bin/run 必须可执行');
  }
});

test('真实 MCP 服务器（bin/run mcp）：initialize、tools/list 全部 15 个工具与核心 tools/call', { skip: process.platform === 'win32' }, async () => {
  await withTemp(async (tmp) => {
    const child = spawn(`${PKG}/bin/run`, ['mcp'], {
      env: {
        ...process.env,
        OPEN_CAPTURE_CONFIG_DIR: join(tmp, 'config'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const rl = createInterface({ input: child.stdout });
    const pending = new Map();
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      } catch {
        // ignore non-json lines
      }
    });

    let seq = 1;
    const call = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = seq++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP timeout for ${method}`));
        }, 15000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    try {
      const init = await call('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'enso-verifier', version: '0.1.0' },
      });
      assert.equal(init.error, undefined);
      assert.equal(init.result.serverInfo.name, 'open-capture');

      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);

      const listed = await call('tools/list', {});
      assert.equal(listed.error, undefined);
      const names = listed.result.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [...EXPECTED_MCP_TOOLS].sort());

      // capture_doctor
      const docRes = await call('tools/call', { name: 'capture_doctor', arguments: {} });
      assert.equal(docRes.error, undefined);
      assert.notEqual(docRes.result.isError, true);
      const docPayload = JSON.parse(docRes.result.content[0].text);
      assert.equal(typeof docPayload.node_version, 'string');
      assert.equal(typeof docPayload.platform, 'string');

      // capture_schema (screenplay + annotations)
      const spSchemaRes = await call('tools/call', { name: 'capture_schema', arguments: { target: 'screenplay' } });
      assert.equal(spSchemaRes.error, undefined);
      const spSchema = JSON.parse(spSchemaRes.result.content[0].text);
      assert.equal(spSchema.title, 'Screenplay');

      const annSchemaRes = await call('tools/call', { name: 'capture_schema', arguments: { target: 'annotations' } });
      assert.equal(annSchemaRes.error, undefined);
      const annSchema = JSON.parse(annSchemaRes.result.content[0].text);
      assert.equal(annSchema.title, 'ScreenshotAnnotations');

      // capture_validate_screenplay (rejects invalid screenplay cleanly)
      const valRes = await call('tools/call', {
        name: 'capture_validate_screenplay',
        arguments: { screenplay: { version: 999 } },
      });
      assert.equal(valRes.error, undefined);
      const valPayload = JSON.parse(valRes.result.content[0].text);
      assert.equal(valPayload.valid, false);
      assert.equal(valPayload.stage, 'schema');
      assert.ok(valPayload.errors.length > 0);

      // capture_assess_pr
      const prRes = await call('tools/call', {
        name: 'capture_assess_pr',
        arguments: {
          title: 'feat(ui): polish sidebar theme toggle',
          changed_files: ['packages/demo/view.html', 'packages/demo/styles.css'],
        },
      });
      assert.equal(prRes.error, undefined);
      const prPayload = JSON.parse(prRes.result.content[0].text);
      assert.equal(prPayload.eligibility, 'visual');
      assert.equal(prPayload.suggested_format, 'video');
    } finally {
      rl.close();
      child.kill('SIGTERM');
    }
  });
});

test('main.mjs activate() 与真实 RPC：state、doctor、setAutoCapture、annotate、stitch、deleteDraft、copyText、sendPrompt', async () => {
  await withTemp(async (tmp) => {
    const prevConfigDir = process.env.OPEN_CAPTURE_CONFIG_DIR;
    process.env.OPEN_CAPTURE_CONFIG_DIR = join(tmp, 'prefs');

    const dataDir = join(tmp, 'plugin-data');
    const draftsDir = join(dataDir, 'drafts');
    const projectRoot = join(tmp, 'workspace');
    await mkdir(draftsDir, { recursive: true });
    await mkdir(projectRoot, { recursive: true });

    const handlers = {};
    const emitted = [];
    const copied = [];
    let composerDraft = { text: '', hasReferences: false, generation: 'g1', rev: 'r1' };

    try {
      await activate({
        dataDir,
        renderer: { handle: (name, fn) => { handlers[name] = fn; } },
        composer: {
          readDraft: async () => ({ ...composerDraft }),
          replaceDraft: async ({ text }) => {
            composerDraft = { ...composerDraft, text, rev: 'r2' };
            return { rev: 'r2' };
          },
          insertText: async ({ text }) => {
            composerDraft = { ...composerDraft, text: `${composerDraft.text}${text}`, rev: 'r3' };
            return { rev: 'r3' };
          },
        },
        ui: {
          view: { emit: async (name, data) => emitted.push({ name, data }) },
          clipboard: { writeText: async (text) => copied.push(text) },
        },
      });

      const manifest = JSON.parse(await readFile(`${PKG}/enso-plugin.json`, 'utf8'));
      const declaredMethods = manifest.contributes.methods.map((m) => m.name).sort();
      assert.deepEqual(Object.keys(handlers).sort(), declaredMethods, 'main.mjs 注册的 RPC 必须与清单一致');

      const ctx = { projectRoot };

      // 1. state & doctor
      const initial = await handlers.state({ refresh: false }, ctx);
      assert.equal(initial.draftsDir, draftsDir);
      assert.equal(initial.recording.active, false);
      assert.equal(initial.presets.length, PRESETS.length);
      assert.equal(typeof initial.doctor.nodeOk, 'boolean');

      const doc = await handlers.doctor({}, ctx);
      assert.equal(typeof doc.ok, 'boolean');
      assert.ok(Array.isArray(doc.doctor.remediations));

      // 2. setAutoCapture
      const prefRes = await handlers.setAutoCapture({ mode: 'always' }, ctx);
      assert.equal(prefRes.ok, true);
      assert.equal(prefRes.autoCapture.auto_capture, 'always');
      assert.equal(prefRes.state.autoCapture.auto_capture, 'always');

      const prefReset = await handlers.setAutoCapture({ mode: 'ask' }, ctx);
      assert.equal(prefReset.autoCapture.auto_capture, 'ask');

      // 3. Seed two real PNGs in draftsDir and test annotate + stitch + deleteDraft
      const beforePng = join(draftsDir, 'before.png');
      const afterPng = join(draftsDir, 'after.png');
      await writeFile(beforePng, makeSolidPng(320, 200, [40, 80, 140, 255]));
      await writeFile(afterPng, makeSolidPng(320, 200, [40, 160, 90, 255]));

      const ann = await handlers.annotate(
        {
          inputPath: beforePng,
          annotations: {
            caption: 'Fixed login screen',
            accent: '#38BDF8',
            redactions: [{ x: 0, y: 0, width: 320, height: 24 }],
          },
        },
        ctx,
      );
      assert.equal(ann.ok, true);
      assert.ok(ann.draft && ann.draft.type === 'image');
      assert.ok(ann.draft.previewDataUrl.startsWith('data:image/png;base64,'));
      assert.ok(existsSync(ann.draft.path));

      const stitched = await handlers.stitch(
        {
          beforePath: beforePng,
          afterPath: afterPng,
          beforeLabel: 'Before',
          afterLabel: 'After',
        },
        ctx,
      );
      assert.equal(stitched.ok, true);
      assert.ok(stitched.draft && stitched.draft.type === 'image');
      assert.ok(stitched.draft.width > 320, '左右拼接图宽度应大于单图宽度');
      assert.ok(existsSync(stitched.draft.path));

      // 4. deleteDraft + path traversal protection
      await assert.rejects(
        handlers.deleteDraft({ path: join(tmp, 'outside.png') }, ctx),
        /仅允许操作/,
      );
      const delRes = await handlers.deleteDraft({ path: ann.draft.path }, ctx);
      assert.equal(delRes.ok, true);
      assert.equal(existsSync(ann.draft.path), false);
      assert.ok(!delRes.state.drafts.some((d) => d.path === ann.draft.path));

      // 5. copyText & sendPrompt
      await handlers.copyText({ text: 'brew install ffmpeg' }, ctx);
      assert.equal(copied.at(-1), 'brew install ffmpeg');

      const promptRes = await handlers.sendPrompt({ text: '帮我精修这个演示视频' }, ctx);
      assert.equal(promptRes.ok, true);
      assert.equal(promptRes.inserted, true);
      assert.equal(composerDraft.text, '帮我精修这个演示视频');

      // 6. buildPresetScreenplay pure check
      const { screenplay } = buildPresetScreenplay({
        inputPath: join(draftsDir, 'demo.webm'),
        videoMeta: { duration_ms: 4000, width: 1440, height: 900, audio_streams: 0 },
        presetId: 'privacy_shield',
        options: { caption: '隐私测试' },
      });
      assert.equal(screenplay.version, 1);
      assert.equal(screenplay.edit.redactions.length, 1);
      assert.equal(screenplay.edit.captions[0].text, '隐私测试');
      assert.ok(emitted.some((e) => e.name === 'state'));

      // 7. Oversized (>1MB) PNG must never blow past the 1MB EnsoCode RPC payload limit
      const bigWidth = 640;
      const bigHeight = 480;
      const bigRaw = Buffer.alloc((bigWidth * 4 + 1) * bigHeight);
      let seed = 0x12345678;
      for (let y = 0; y < bigHeight; y++) {
        const row = y * (bigWidth * 4 + 1);
        bigRaw[row] = 0;
        for (let x = 0; x < bigWidth * 4; x++) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          bigRaw[row + 1 + x] = seed >>> 24;
        }
      }
      const bigIhdr = Buffer.alloc(13);
      bigIhdr.writeUInt32BE(bigWidth, 0);
      bigIhdr.writeUInt32BE(bigHeight, 4);
      bigIhdr[8] = 8;
      bigIhdr[9] = 6;
      const bigPng = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', bigIhdr),
        pngChunk('IDAT', deflateSync(bigRaw)),
        pngChunk('IEND', Buffer.alloc(0)),
      ]);
      assert.ok(bigPng.length > 1024 * 1024, `测试 PNG 应大于 1MB，实际 ${bigPng.length}`);
      const bigPath = join(draftsDir, 'retina-big.png');
      await writeFile(bigPath, bigPng);
      const bigState = await handlers.state({ refresh: false }, ctx);
      const payloadBytes = Buffer.byteLength(JSON.stringify(bigState), 'utf8');
      assert.ok(payloadBytes < 512 * 1024, `state 返回值应远小于 1MB，实际 ${payloadBytes} bytes`);
      const bigDraft = bigState.drafts.find((d) => d.path === bigPath);
      assert.ok(bigDraft);
      if (bigDraft.previewDataUrl) {
        assert.ok(bigDraft.previewDataUrl.startsWith('data:image/jpeg;base64,'));
        assert.ok(bigDraft.previewDataUrl.length <= 48 * 1024);
      }
    } finally {
      deactivate();
      if (prevConfigDir === undefined) delete process.env.OPEN_CAPTURE_CONFIG_DIR;
      else process.env.OPEN_CAPTURE_CONFIG_DIR = prevConfigDir;
    }
  });
});

test('view.html 静态与运行时校验：无 enso 遮蔽、全部 RPC 与清单对齐、核心交互状态正常渲染', async () => {
  const html = await readFile(`${PKG}/view.html`, 'utf8');
  const manifest = JSON.parse(await readFile(`${PKG}/enso-plugin.json`, 'utf8'));
  const declared = new Set(manifest.contributes.methods.map((m) => m.name));

  // 提取内联脚本（排除 external src="enso-ui.js"）
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .filter((code) => code.trim().length > 0);
  assert.equal(scripts.length, 1, '应有且仅有 1 段内联脚本');
  const script = scripts[0];

  // 禁止 const/let/var enso 遮蔽宿主不可配置的 window.enso
  assert.doesNotMatch(script, /\b(?:const|let|var)\s+enso\b/);
  assert.match(script, /const\s+host\s*=\s*window\.enso\b/);

  // 语法解析无误
  assert.doesNotThrow(() => new Function(script));

  // 所有 rpc('xxx', ...) 与 host.call('xxx', ...) 方法名都必须在清单中声明
  const calledMethods = new Set();
  for (const m of script.matchAll(/\brpc\(\s*['"]([A-Za-z0-9_]+)['"]/g)) {
    calledMethods.add(m[1]);
  }
  for (const m of script.matchAll(/\bhost\.call\(\s*['"]([A-Za-z0-9_]+)['"]/g)) {
    calledMethods.add(m[1]);
  }
  assert.ok(calledMethods.size >= 14, `UI 应接入核心 RPC 方法，实际仅发现 ${calledMethods.size} 个`);
  for (const name of calledMethods) {
    assert.ok(declared.has(name), `view.html 调用了未在清单声明的方法: ${name}`);
  }

  // 在模拟不可配置 window.enso + 极简 DOM 的 vm 沙箱中真实运行并验证状态渲染
  const baseState = viewState();
  const { app, calls, listeners } = await bootView(script, {
    state: baseState,
    call: (method) =>
      method === 'annotate' ? { ok: true, draft: baseState.drafts[0], state: baseState } : undefined,
  });
  const onStateHandler = listeners.state;

  assert.equal(calls[0].method, 'state');
  const rendered = collectText(app);
  assert.match(rendered, /一切就绪，点下面就能拍/);
  assert.match(rendered, /录一段演示/);
  assert.match(rendered, /拍一张截图/);
  assert.match(rendered, /拼前后对比/);
  assert.match(rendered, /shot-demo\.png/);

  // 推送正在录制状态（ISO startedAt），验证计时器不出现 NaN:NaN
  assert.equal(typeof onStateHandler, 'function');
  onStateHandler({
    ...baseState,
    recording: {
      active: true,
      status: 'recording',
      startedAt: new Date(Date.now() - 5000).toISOString(),
      targetLabel: '主屏幕',
    },
  });
  const liveText = collectText(app);
  assert.match(liveText, /正在录制中/);
  assert.match(liveText, /结束录制/);
  assert.doesNotMatch(liveText, /NaN/, '录制计时器不应出现 NaN');

  // 切回空闲并测试标注抽屉打码参数是否符合像素 { x, y, width, height } 规范
  onStateHandler(baseState);
  const annotateBtn = findButtons(app).find((b) => collectText(b).includes('标注/打码'));
  assert.ok(annotateBtn, '作品卡片应有 标注/打码 按钮');
  annotateBtn.listeners.click();
  const topBarChip = findButtons(app).find((b) => collectText(b).includes('遮住顶部地址栏'));
  assert.ok(topBarChip, '标注抽屉应有 遮住顶部地址栏 选项');
  topBarChip.listeners.click();
  const saveBtn = findButtons(app).find((b) => collectText(b).includes('保存标注版'));
  assert.ok(saveBtn, '标注抽屉应有 保存标注版 按钮');
  await saveBtn.listeners.click();

  const annotateCall = calls.find((c) => c.method === 'annotate');
  assert.ok(annotateCall, '点击保存标注版应调用 annotate RPC');
  const rect = annotateCall.args.annotations.redactions[0];
  assert.equal(typeof rect.width, 'number', 'redactions rect 必须使用 width 而非 w');
  assert.equal(typeof rect.height, 'number', 'redactions rect 必须使用 height 而非 h');
  assert.ok(rect.width >= 100 && rect.height >= 10, 'redactions rect 必须按图片像素尺寸换算');
  assert.equal(rect.w, undefined);
  assert.equal(rect.h, undefined);
});

test('共享插件宿主：加载、激活并调用 main.mjs 不改宿主进程的 PATH / FFMPEG_PATH / FFPROBE_PATH，也不挂信号监听', { skip: process.platform === 'win32' }, async () => {
  await withTemp(async (tmp) => {
    const mainUrl = pathToFileURL(resolve(PKG, 'main.mjs')).href;
    const code = `
      const keys = ['PATH', 'FFMPEG_PATH', 'FFPROBE_PATH'];
      const snap = () => Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null]));
      const sig = () => ['SIGINT', 'SIGTERM'].map((s) => process.listenerCount(s));
      const before = snap();
      const sigBefore = sig();
      const m = await import(${JSON.stringify(mainUrl)});
      const handlers = {};
      await m.activate({
        dataDir: ${JSON.stringify(join(tmp, 'data'))},
        renderer: { handle: (n, f) => { handlers[n] = f; } },
        ui: { view: { emit: async () => {} }, clipboard: { writeText: async () => {} } },
      });
      await handlers.state({ refresh: true }, { projectRoot: null });
      await m.deactivate();
      console.log(JSON.stringify({ before, after: snap(), sigBefore, sigAfter: sig() }));
    `;
    const env = {
      ...process.env,
      HOME: join(tmp, 'home'),
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      OPEN_CAPTURE_CONFIG_DIR: join(tmp, 'prefs'),
    };
    delete env.FFMPEG_PATH;
    delete env.FFPROBE_PATH;
    const out = await runNodeScript(code, { env, timeoutMs: 90000 });
    assert.deepEqual(out.after, out.before, '插件共享宿主进程，环境变量一改其他插件全跟着变');
    assert.deepEqual(out.sigAfter, out.sigBefore);
  });
});

test('侧栏推送遵守宿主 256KB 上限：草稿预览再多，ui.view.emit 也不会被宿主拒收', async () => {
  await withTemp(async (tmp) => {
    const prevConfigDir = process.env.OPEN_CAPTURE_CONFIG_DIR;
    process.env.OPEN_CAPTURE_CONFIG_DIR = join(tmp, 'prefs');
    const dataDir = join(tmp, 'plugin-data');
    const draftsDir = join(dataDir, 'drafts');
    await mkdir(draftsDir, { recursive: true });
    for (let i = 0; i < 12; i++) {
      const png = makeNoisyPng(80, 70, 1000 + i);
      assert.ok(png.length < 24 * 1024);
      await writeFile(join(draftsDir, `shot-${i}.png`), png);
    }
    const host = hostLikeEnso(dataDir);
    try {
      await activate(host.enso);
      const ctx = { projectRoot: null };
      const state = await host.handlers.state({ refresh: false }, ctx);
      assert.ok(state.drafts.filter((d) => d.previewDataUrl).length >= 6, 'state 仍带缩略图预览');
      await host.handlers.setAutoCapture({ mode: 'never' }, ctx);
      await host.handlers.annotate(
        { inputPath: join(draftsDir, 'shot-0.png'), annotations: { caption: 'x' } },
        ctx,
      );
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(host.emitRejected, [], '推送被宿主拒收，侧栏就收不到更新');
      assert.ok(host.emitted.some((e) => e.name === 'state'), '其他已打开的侧栏仍能收到更新');
    } finally {
      await deactivate();
      if (prevConfigDir === undefined) delete process.env.OPEN_CAPTURE_CONFIG_DIR;
      else process.env.OPEN_CAPTURE_CONFIG_DIR = prevConfigDir;
    }
  });
});

test('删除只认草稿媒体文件：草稿目录里的非媒体文件、经软链指到别处的 .open-capture 都拒绝', { skip: process.platform === 'win32' }, async () => {
  await withTemp(async (tmp) => {
    const prevConfigDir = process.env.OPEN_CAPTURE_CONFIG_DIR;
    process.env.OPEN_CAPTURE_CONFIG_DIR = join(tmp, 'prefs');
    const dataDir = join(tmp, 'plugin-data');
    const draftsDir = join(dataDir, 'drafts');
    const projectRoot = join(tmp, 'workspace');
    const outside = join(tmp, 'outside');
    await mkdir(draftsDir, { recursive: true });
    await mkdir(projectRoot, { recursive: true });
    await mkdir(outside, { recursive: true });
    const notes = join(draftsDir, 'notes.txt');
    await writeFile(notes, 'keep me');
    const victim = join(outside, 'victim.png');
    await writeFile(victim, makeSolidPng(8, 8, [1, 2, 3, 255]));
    await symlink(outside, join(projectRoot, '.open-capture'));

    const host = hostLikeEnso(dataDir);
    try {
      await activate(host.enso);
      const ctx = { projectRoot };
      await assert.rejects(host.handlers.deleteDraft({ path: notes }, ctx));
      assert.ok(existsSync(notes), '非媒体文件不该被删');

      const state = await host.handlers.state({ refresh: false }, ctx);
      assert.ok(!state.drafts.some((d) => d.name === 'victim.png'), '软链出去的目录不该列成草稿');
      await assert.rejects(
        host.handlers.deleteDraft({ path: join(projectRoot, '.open-capture', 'victim.png') }, ctx),
      );
      assert.ok(existsSync(victim), '软链指向的外部文件不该被删');
    } finally {
      await deactivate();
      if (prevConfigDir === undefined) delete process.env.OPEN_CAPTURE_CONFIG_DIR;
      else process.env.OPEN_CAPTURE_CONFIG_DIR = prevConfigDir;
    }
  });
});

test('侧栏：复制 Markdown 时带空格的本地路径仍是合法链接', async () => {
  const draftPath = '/Users/x/Library/Application Support/enso-code/drafts/shot demo.png';
  const state = viewState({
    drafts: [{ ...viewState().drafts[0], name: 'shot demo.png', path: draftPath }],
  });
  const { app, calls } = await bootView(await viewScript(), { state });
  const btn = findButtons(app).find((b) => collectText(b).includes('复制 MD'));
  assert.ok(btn);
  await btn.listeners.click();
  const copy = calls.find((c) => c.method === 'copyText');
  assert.equal(copy.args.text, `![shot demo.png](<${draftPath}>)`);
});

test('侧栏：复制安装命令失败时不再提示「已复制」', async () => {
  const state = viewState({
    doctor: { ...READY_DOCTOR, ok: false, ready: false, ffmpeg: { available: false } },
  });
  const { app, toastRoot } = await bootView(await viewScript(), {
    state,
    call: (method) => {
      if (method === 'copyText') throw new Error('剪贴板不可用');
      return undefined;
    },
  });
  const pill = findButtons(app).find((b) => collectText(b).includes('还差 FFmpeg'));
  assert.ok(pill);
  await pill.listeners.click();
  await settle();
  const toast = collectText(toastRoot);
  assert.doesNotMatch(toast, /已复制/);
  assert.match(toast, /剪贴板不可用/);
});

test('侧栏：删除草稿要再点一次确认，单击不会直接删', async () => {
  const state = viewState();
  const { app, calls } = await bootView(await viewScript(), { state });
  const trash = findButtons(app).find((b) => b.attrs['data-tip'] === '删除');
  assert.ok(trash);
  await trash.listeners.click();
  await settle();
  assert.ok(!calls.some((c) => c.method === 'deleteDraft'), '单击不该直接删除');
  const confirm = findButtons(app).find((b) => b.attrs['data-tip'] === '再点一次确认删除');
  assert.ok(confirm, '应出现确认删除按钮');
  await confirm.listeners.click();
  await settle();
  const del = calls.find((c) => c.method === 'deleteDraft');
  assert.equal(del?.args.path, state.drafts[0].path);
});

// 假引擎子进程：不碰屏幕，按 job 协议回结果；record 等到 SIGINT/SIGTERM 或时长到了才落盘返回
async function writeFakeJob(dir) {
  const pidFile = join(dir, 'record.pid');
  const file = join(dir, 'fake-job.mjs');
  await writeFile(
    file,
    `import { writeFileSync } from 'node:fs';
const name = process.argv[2];
let input = '';
for await (const c of process.stdin) input += c;
const args = input ? JSON.parse(input) : {};
const out = (result) => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n', () => process.exit(0));
if (name === 'doctor') out({ ok: true, node_version: 'v22.0.0', ffmpeg: { available: true }, ffprobe: { available: true }, encoders: { 'libvpx-vp9': true, libopus: true } });
else if (name === 'sources') out({ status: 'ready', permission_granted: true, screens: [], windows: [] });
else if (name === 'prefsGet') out({ auto_capture: null });
else if (name === 'record') {
  writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  const finish = () => { writeFileSync(args.outputPath, 'webm'); out({ output: args.outputPath, args }); };
  process.once('SIGINT', finish);
  process.once('SIGTERM', finish);
  if (args.durationMs < 5000) setTimeout(finish, args.durationMs);
  else setInterval(() => {}, 1000);
} else process.stdout.write(JSON.stringify({ ok: false, error: { message: 'fake: ' + name } }) + '\\n', () => process.exit(1));
`,
  );
  return { jobCommand: { command: process.execPath, args: [file] }, pidFile };
}

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('侧栏录屏：单次封顶、并发只起一个、停止落盘、宿主进程不挂信号监听', async () => {
  await withTemp(async (tmp) => {
    const { jobCommand } = await writeFakeJob(tmp);
    const host = hostLikeEnso(join(tmp, 'data'));
    const sigBefore = ['SIGINT', 'SIGTERM'].map((s) => process.listenerCount(s));
    try {
      await activate(host.enso, { jobCommand });
      const ctx = { projectRoot: null };
      const starts = await Promise.allSettled([
        host.handlers.recordStart({}, ctx),
        host.handlers.recordStart({}, ctx),
      ]);
      assert.deepEqual(starts.map((s) => s.status).sort(), ['fulfilled', 'rejected']);
      const started = starts.find((s) => s.status === 'fulfilled').value;
      assert.equal(started.recording.active, true);
      assert.deepEqual(['SIGINT', 'SIGTERM'].map((s) => process.listenerCount(s)), sigBefore);

      const stopped = await host.handlers.recordStop({}, ctx);
      assert.equal(stopped.ok, true);
      assert.equal(stopped.result.args.durationMs, 280_000, '没给时长也要封顶，录完前进程不会被空闲回收');
      assert.ok(existsSync(stopped.draft.path));
      assert.equal(stopped.state.recording.active, false);
    } finally {
      await deactivate();
    }
  });
});

test('侧栏录屏：录满自己结束时推送给侧栏，界面不会卡在录制中', async () => {
  await withTemp(async (tmp) => {
    const { jobCommand } = await writeFakeJob(tmp);
    const host = hostLikeEnso(join(tmp, 'data'));
    try {
      await activate(host.enso, { jobCommand });
      const started = await host.handlers.recordStart({ durationMs: 1500 }, { projectRoot: null });
      assert.equal(started.recording.active, true);
      const deadline = Date.now() + 8000;
      while (!host.emitted.some((e) => e.name === 'state' && e.data.recording.active === false)) {
        assert.ok(Date.now() < deadline, '录屏结束后应推送空闲状态');
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.deepEqual(host.emitRejected, []);
    } finally {
      await deactivate();
    }
  });
});

test('侧栏录屏：插件停用时录屏子进程收尾退出，不留孤儿', async () => {
  await withTemp(async (tmp) => {
    const { jobCommand, pidFile } = await writeFakeJob(tmp);
    const host = hostLikeEnso(join(tmp, 'data'));
    let pid = 0;
    try {
      await activate(host.enso, { jobCommand });
      await host.handlers.recordStart({}, { projectRoot: null });
      pid = Number(await readFile(pidFile, 'utf8'));
      assert.ok(isAlive(pid));
    } finally {
      await deactivate();
    }
    const deadline = Date.now() + 3000;
    while (isAlive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    assert.equal(isAlive(pid), false, '停用后录屏子进程应已退出');
  });
});

test('侧栏：找不到 Node 22+ 时状态栏先提示装 Node，而不是误报缺录屏权限', async () => {
  const state = viewState({
    doctor: {
      ...READY_DOCTOR,
      ok: false,
      ready: false,
      nodeOk: false,
      nodeVersion: null,
      remediations: [{ id: 'node', severity: 'error', title: '没找到可用的 Node.js 22+', command: 'brew install node' }],
    },
    sources: { status: 'unavailable', permissionGranted: false, screens: [], windows: [] },
  });
  const { app, calls } = await bootView(await viewScript(), { state });
  const pill = findButtons(app).find((b) => collectText(b).includes('Node.js 22+'));
  assert.ok(pill, '状态栏应提示 Node');
  assert.doesNotMatch(collectText(pill), /录屏权限/);
  await pill.listeners.click();
  assert.equal(calls.find((c) => c.method === 'copyText')?.args.text, 'brew install node');
});
