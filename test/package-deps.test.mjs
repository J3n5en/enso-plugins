import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRepo } from '../scripts/lib.mjs';

// npm 10.9.9 对「只有 devDependencies、ci --omit=dev 不下载包」写出的隐藏锁。npm 11 不创建 node_modules。
const NPM10_HIDDEN_LOCK =
  '{\n' +
  '  "name": "enso.example.deps",\n' +
  '  "version": "1.0.0",\n' +
  '  "lockfileVersion": 3,\n' +
  '  "requires": true,\n' +
  '  "packages": {}\n' +
  '}\n';

const LOCK = `{
  "name": "enso.example.deps",
  "version": "1.0.0",
  "lockfileVersion": 3,
  "requires": true,
  "packages": {
    "": {
      "name": "enso.example.deps",
      "version": "1.0.0",
      "devDependencies": {
        "once": "1.4.0"
      }
    },
    "node_modules/once": {
      "version": "1.4.0",
      "resolved": "https://registry.npmjs.org/once/-/once-1.4.0.tgz",
      "integrity": "sha512-lNaJgI+2Q5URQBkccEKHTQOPaXdUxnZZElQTZY0MFUAuaEqe1E+Nyvgdz/aIyNi6Z9MzO5dv1H8n58/GELp3+w==",
      "dev": true
    }
  }
}
`;

test('打包依赖写出与 npm 10.9.9 相同的 node_modules/.package-lock.json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'enso-pkg-deps-'));
  const id = 'enso.example.deps';
  const dir = join(root, 'packages', id);
  try {
    await mkdir(join(root, 'registry/meta'), { recursive: true });
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'enso-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id,
        name: 'Deps',
        version: '1.0.0',
        description: 'demo',
        permissions: ['ui.view'],
      }),
    );
    await writeFile(join(dir, 'main.mjs'), 'export function activate() {}\n');
    await writeFile(join(root, 'registry/meta', `${id}.json`), JSON.stringify({ tier: 'official', tags: ['ui'] }));
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({
        name: id,
        version: '1.0.0',
        private: true,
        devDependencies: { once: '1.4.0' },
      }),
    );
    await writeFile(join(dir, 'package-lock.json'), LOCK);
    await buildRepo(root, { ...process.env, ENSO_INDEX_TIME: '2026-11-02T00:00:00.000Z' });
    const zip = join(root, 'out/v1/packages', id, '1.0.0.zip');
    const hidden = spawnSync('unzip', ['-p', zip, 'node_modules/.package-lock.json']);
    assert.equal(hidden.status, 0, hidden.stderr?.toString() || 'zip 缺少 node_modules/.package-lock.json');
    assert.equal(hidden.stdout.toString(), NPM10_HIDDEN_LOCK);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
