import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseExternal } from '../scripts/external.mjs';
import { repoRoot } from '../scripts/lib.mjs';

test('外部插件声明必须固定完整 commit，path 不能越界', () => {
  const commit = 'a'.repeat(40);
  assert.deepEqual(parseExternal({ repo: 'o/r', commit, path: 'enso' }, 'dsh.bce'), { repo: 'o/r', commit, path: 'enso' });
  assert.ok(parseExternal({ repo: 'o/r', commit: 'main' }, 'dsh.bce').errors);
  assert.ok(parseExternal({ repo: 'https://x', commit }, 'dsh.bce').errors);
  assert.ok(parseExternal({ repo: 'o/r', commit, path: '../x' }, 'dsh.bce').errors);
  assert.ok(parseExternal({ repo: 'o/r', commit }, 'Bad').errors);
});

test('所有 registry/external 插件都在 .gitignore 里排除', () => {
  const ignored = new Set(
    readFileSync(join(repoRoot, '.gitignore'), 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim()),
  );
  const externalDir = join(repoRoot, 'registry', 'external');
  for (const file of readdirSync(externalDir).filter((f) => f.endsWith('.json')).sort()) {
    const id = file.slice(0, -5);
    assert.ok(ignored.has(`/packages/${id}/`), `.gitignore 缺少 /packages/${id}/`);
  }
});

test('yeluosheng.agenttrace 的市场图标与截图固定到声明的 commit', () => {
  const spec = JSON.parse(readFileSync(join(repoRoot, 'registry', 'external', 'yeluosheng.agenttrace.json'), 'utf8'));
  const meta = JSON.parse(readFileSync(join(repoRoot, 'registry', 'meta', 'yeluosheng.agenttrace.json'), 'utf8'));
  const expectedPrefix = `https://raw.githubusercontent.com/${spec.repo}/${spec.commit}/`;
  assert.ok(meta.icon.startsWith(expectedPrefix), `icon 未固定 commit：${meta.icon}`);
  for (const shot of meta.screenshots ?? []) {
    assert.ok(shot.url.startsWith(expectedPrefix), `screenshot 未固定 commit：${shot.url}`);
  }
});
