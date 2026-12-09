// How the plugin lives inside the host:
//   - the roster's live state (working / waiting, ended sessions, models) is
//     kept by observe events, and the host drops those for a non-resident
//     plugin whose process is not running (docs/plugins.md, "事件"), so the
//     plugin must stay resident.
//   - the board backend loads on the pane's first call, and a failed load is
//     retried on the next call instead of failing until the process restarts.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(here, '..', 'enso-plugin.json'), 'utf8'));

test('the plugin stays resident, so the host delivers the events that keep the roster live', () => {
  const observed = manifest.contributes.events.map((e) => e.event);
  for (const event of ['tool_call', 'tool_result', 'agent_end', 'session_end']) {
    assert.ok(observed.includes(event), `subscribes to ${event}`);
  }
  assert.equal(manifest.resident, true);
});

test('a pane load that fails is retried on the next call', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'enso-swarm-lifecycle-'));
  const methods = new Map();
  const enso = {
    pluginId: 'enso.swarm',
    dataDir,
    tools: { register() {} },
    renderer: { handle: (name, fn) => methods.set(name, fn) },
    schedules: { register() {} },
    commands: { register() {} },
    session: { inject: async () => {} },
    ui: { view: { emit() {}, open: async () => {}, close() {} }, notify() {} },
    config: { get: () => undefined },
    events: { on() {} },
  };
  const { activate, deactivate } = await import('../main.mjs');
  await activate(enso);
  try {
    // A file where the state directory should be: the first load cannot set up.
    const brain = join(dataDir, 'state', 'brain');
    mkdirSync(dirname(brain), { recursive: true });
    writeFileSync(brain, 'not a directory');
    const api = () => methods.get('api')({ url: '/api/swarm' }, { sessionId: 'lead' });
    await assert.rejects(api());

    rmSync(brain);
    const res = await api();
    assert.equal(typeof res, 'object');
    assert.ok(res);
  } finally {
    deactivate();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
