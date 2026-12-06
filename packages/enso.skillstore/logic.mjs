import { createHash, randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const PAGE_SIZE = 30;
const DIR_TTL = 10 * 60 * 1000;
const TREE_TTL = 30 * 60 * 1000;
const LIMIT_FILES = 200;
const LIMIT_FILE = 2 * 1024 * 1024;
const LIMIT_TOTAL = 5 * 1024 * 1024;
const SKILL_NAME_RE = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const RECORD_FILE = '.skillstore.json';

const INSTALL_BLOCK = {
  absent: null,
  'store-same': 'overwrite',
  'store-changed': '你改过这个技能目录里的文件，商店不会覆盖。请先备份或移走改动后再试',
  'store-other': '这个目录装的是另一个来源的技能，请先卸载',
  local: '这个目录是本机技能，商店不会覆盖。请改名，或在设置里移除后再安装',
  invalid: '安装目标不是普通目录，已拒绝',
};

export function parseDirectory(html) {
  const byId = new Map();
  const pattern =
    /\\"source\\":\\"([^"\\]+)\\",\\"skillId\\":\\"([^"\\]+)\\",\\"name\\":\\"([^"\\]+)\\",\\"installs\\":(\d+)/gu;
  for (const match of String(html ?? '').matchAll(pattern)) {
    const entry = asEntry({
      source: match[1],
      skillId: match[2],
      name: match[3],
      installs: Number(match[4]),
    });
    if (!entry || byId.has(entry.id)) continue;
    byId.set(entry.id, entry);
  }
  return [...byId.values()];
}

export function filterEntries(entries, query) {
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return entries.slice();
  return entries.filter((entry) =>
    entry.name.toLowerCase().includes(needle) ||
    entry.skillId.toLowerCase().includes(needle) ||
    entry.source.toLowerCase().includes(needle),
  );
}

export function createStore(deps) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const fetchImpl = deps.fetch;
  const homeDir = deps.homeDir;
  const dataDir = deps.dataDir;

  const skillsRoot = () => {
    if (!homeDir) throw new Error('无法确定用户目录');
    return join(homeDir, '.agents', 'skills');
  };

  const projectOf = (ctx) => {
    if (ctx && typeof ctx.projectRoot === 'string' && ctx.projectRoot) return ctx.projectRoot;
    const configured = deps.projectRoot;
    if (typeof configured === 'function') {
      try {
        const value = configured(ctx);
        return typeof value === 'string' && value ? value : null;
      } catch {
        return null;
      }
    }
    return typeof configured === 'string' && configured ? configured : null;
  };

  async function request(url, binary) {
    const host = hostOf(url);
    let res;
    try {
      const init = { headers: headersFor(host, binary) };
      if (binary) init.responseType = 'base64';
      res = await fetchImpl(url, init);
    } catch {
      throw new Error(`网络请求失败：${host}`);
    }
    const status = Number(res?.status) || 0;
    const headers = headerMap(res?.headers);
    if ((status === 403 || status === 429) && (host === 'api.github.com' || host === 'raw.githubusercontent.com')) {
      throw rateLimitError(headers, now);
    }
    if (status < 200 || status >= 300) {
      const error = new Error(`请求失败（HTTP ${status || '错误'}）：${host}`);
      error.status = status;
      throw error;
    }
    return res?.body ?? '';
  }

  const fetchText = (url) => request(url, false).then((body) => {
    if (typeof body !== 'string') throw new Error(`响应无法读取：${hostOf(url)}`);
    return body;
  });

  const fetchBytes = (url) => request(url, true).then((body) => {
    if (typeof body !== 'string') throw new Error(`响应无法读取：${hostOf(url)}`);
    return Buffer.from(body, 'base64');
  });

  async function readCache(file, ttl) {
    if (!dataDir) return null;
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      if (!parsed || typeof parsed.at !== 'number' || now() - parsed.at > ttl) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async function writeCache(file, value) {
    if (!dataDir) return;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(tmp, JSON.stringify(value));
      await rename(tmp, file);
    } catch {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }

  async function loadDirectory() {
    const file = join(dataDir || '.', 'directory.json');
    const cached = dataDir ? await readCache(file, DIR_TTL) : null;
    if (Array.isArray(cached?.entries)) return cached.entries;
    const urls = ['https://www.skills.sh/', 'https://www.skills.sh/trending'];
    const parts = [];
    let lastError = null;
    for (const url of urls) {
      try {
        parts.push(await fetchText(url));
      } catch (error) {
        lastError = error;
      }
    }
    if (!parts.length) throw lastError ?? new Error('网络请求失败：www.skills.sh');
    const entries = sortByInstalls(parseDirectory(parts.join('\n')));
    if (dataDir) await writeCache(file, { at: now(), entries });
    return entries;
  }

  async function searchOnline(query) {
    const url = `https://www.skills.sh/api/search?q=${encodeURIComponent(query)}&limit=100`;
    const text = await fetchText(url);
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('搜索结果无法解析');
    }
    if (!data || !Array.isArray(data.skills)) throw new Error('搜索结果无法解析');
    const byId = new Map();
    for (const raw of data.skills) {
      const entry = asEntry(raw);
      if (!entry || byId.has(entry.id)) continue;
      byId.set(entry.id, entry);
    }
    return [...byId.values()];
  }

  async function loadTree(source) {
    const file = join(dataDir || '.', 'trees', `${source.replace(/[^A-Za-z0-9._-]+/g, '_')}.json`);
    const cached = dataDir ? await readCache(file, TREE_TTL) : null;
    if (cached?.tree?.sha && Array.isArray(cached.tree.tree)) return cached.tree;
    const text = await fetchText(treeUrl(source));
    const tree = parseTree(text);
    if (dataDir) await writeCache(file, { at: now(), tree });
    return tree;
  }

  async function locateSkill(tree, source, skillId) {
    const skillMds = tree.tree.filter(
      (entry) => entry.type === 'blob' && (entry.path === 'SKILL.md' || entry.path.endsWith('/SKILL.md')),
    );
    const parents = skillMds
      .filter((entry) => baseName(dirName(entry.path)) === skillId)
      .sort((a, b) => parentRank(a.path, skillId) - parentRank(b.path, skillId) || a.path.localeCompare(b.path));
    if (parents[0]) {
      return { path: parents[0].path, text: await fetchText(rawUrl(source, parents[0].path)) };
    }
    const ranked = skillMds
      .slice()
      .sort((a, b) => candidateRank(a.path) - candidateRank(b.path) || a.path.localeCompare(b.path));
    const picked = ranked.slice(0, 40);
    const loaded = await Promise.all(
      picked.map(async (entry) => {
        try {
          return { entry, text: await fetchText(rawUrl(source, entry.path)) };
        } catch (error) {
          if (error.status === 404) return { entry, text: null };
          throw error;
        }
      }),
    );
    for (const item of loaded) {
      if (!item.text) continue;
      const fm = parseFrontmatter(item.text);
      if (fm && fm.name.trim() === skillId) return { path: item.entry.path, text: item.text };
    }
    if (tree.truncated) throw new Error('GitHub 文件树被截断，找不到该技能的 SKILL.md');
    if (ranked.length > 40) throw new Error('在前 40 个 SKILL.md 里找不到该技能');
    throw new Error('在仓库里找不到该技能的 SKILL.md');
  }

  async function shadowPaths(projectRoot, name) {
    if (!projectRoot) return [];
    const found = [];
    for (const parts of [
      ['.agents', 'skills', name],
      ['.pi', 'skills', name],
    ]) {
      const full = join(projectRoot, ...parts);
      const st = await lstat(full).catch(() => null);
      if (st) found.push(full);
    }
    return found;
  }

  async function inspectTarget(name) {
    const target = join(skillsRoot(), name);
    let st;
    try {
      st = await lstat(target);
    } catch (error) {
      if (error?.code === 'ENOENT') return { kind: 'missing', record: null, target };
      throw error;
    }
    if (st.isSymbolicLink()) return { kind: 'symlink', record: null, target };
    if (!st.isDirectory()) return { kind: 'file', record: null, target };
    const record = await readRecord(target);
    return { kind: 'dir', record, target, changed: record ? await localChanges(target, record) : [] };
  }

  async function buildPlan(source, skillId, ctx) {
    assertSource(source);
    assertSkillId(skillId);
    const tree = await loadTree(source);
    const located = await locateSkill(tree, source, skillId);
    const blob = tree.tree.find((entry) => entry.path === located.path);
    if (!blob || gitBlobSha(Buffer.from(located.text)) !== blob.sha) throw new Error('文件校验失败：SKILL.md');
    const fm = assertFrontmatter(parseFrontmatter(located.text), skillId);
    const repoDir = dirName(located.path);
    const files = collectFiles(tree, repoDir);
    const name = fm.name;
    const id = `${source}/${skillId}`;
    const inspected = await inspectTarget(name);
    return {
      id,
      source,
      skillId,
      name,
      description: fm.description,
      repoDir,
      treeSha: tree.sha,
      files: files.map(({ path, sha, size, executable }) => ({ path, sha, size, executable })),
      totalSize: files.reduce((sum, file) => sum + file.size, 0),
      skillMd: located.text,
      sourceUrl: githubSourceUrl(source, repoDir),
      target: inspected.target,
      state: classifyTarget({ ...inspected, id }),
      changed: inspected.changed ?? [],
      shadows: await shadowPaths(projectOf(ctx), name),
    };
  }

  async function list(args = {}) {
    const query = String(args?.query ?? '').trim().slice(0, 200);
    const offset = Math.max(0, Math.floor(Number(args?.offset) || 0));
    let entries;
    let origin;
    if (query.length >= 2) {
      try {
        entries = await searchOnline(query);
        origin = 'search';
      } catch {
        entries = filterEntries(await loadDirectory(), query);
        origin = 'fallback';
      }
    } else {
      entries = filterEntries(await loadDirectory(), query);
      origin = 'directory';
    }
    return {
      skills: entries.slice(offset, offset + PAGE_SIZE),
      count: entries.length,
      offset,
      limit: PAGE_SIZE,
      hasMore: offset + PAGE_SIZE < entries.length,
      origin,
    };
  }

  const detail = (args = {}, ctx) => buildPlan(args?.source, args?.skillId, ctx);

  async function install(args = {}, ctx) {
    const source = args?.source;
    const skillId = args?.skillId;
    const expect = readExpect(args?.expect);
    const overwrite = args?.overwrite === true;
    const plan = await buildPlan(source, skillId, ctx);
    const blocked = installBlock(plan.state, overwrite);
    if (blocked) throw new Error(blocked);
    if (!sameExpect(plan, expect)) throw new Error('上游已更新，请重新查看后确认');
    const blobs = [];
    let total = 0;
    for (const file of plan.files) {
      const bytes = await fetchBytes(rawUrl(source, joinPosix(plan.repoDir, file.path)));
      if (bytes.length > LIMIT_FILE) throw new Error(`技能文件超过 2MB：${file.path}`);
      total += bytes.length;
      if (total > LIMIT_TOTAL) throw new Error('技能文件合计超过 5MB');
      if (gitBlobSha(bytes) !== file.sha) throw new Error(`文件校验失败：${file.path}`);
      blobs.push({ path: file.path, bytes, executable: file.executable === true });
    }
    const skill = blobs.find((item) => item.path === 'SKILL.md');
    if (!skill) throw new Error('技能目录缺少 SKILL.md');
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(skill.bytes);
    } catch {
      throw new Error('SKILL.md 不是 UTF-8');
    }
    assertFrontmatter(parseFrontmatter(text), skillId);
    const record = {
      id: plan.id,
      source: plan.source,
      skillId: plan.skillId,
      repoDir: plan.repoDir,
      treeSha: plan.treeSha,
      files: plan.files.map((file) => ({ path: file.path, sha: file.sha })),
      installedAt: new Date(now()).toISOString(),
    };
    await writeInstall({ skillsRoot, inspectTarget, name: plan.name, blobs, record, overwrite });
    return { name: plan.name, id: plan.id, target: plan.target };
  }

  async function uninstall(args = {}) {
    const name = String(args?.name ?? '').trim();
    if (!SKILL_NAME_RE.test(name)) throw new Error('技能名不合法');
    const inspected = await inspectTarget(name);
    const blocked = uninstallBlock(name, inspected);
    if (blocked) throw new Error(blocked);
    const target = resolveInside(skillsRoot(), name);
    await rm(target, { recursive: true });
    return { name, target };
  }

  async function installed() {
    let names = [];
    try {
      names = await readdir(skillsRoot());
    } catch (error) {
      if (error?.code === 'ENOENT') return { skills: [] };
      throw error;
    }
    const skills = [];
    for (const name of names) {
      if (!SKILL_NAME_RE.test(name)) continue;
      const inspected = await inspectTarget(name);
      if (inspected.kind !== 'dir' || typeof inspected.record?.id !== 'string') continue;
      skills.push({
        name,
        id: inspected.record.id,
        source: inspected.record.source,
        skillId: inspected.record.skillId,
        installedAt: inspected.record.installedAt,
        target: inspected.target,
      });
    }
    skills.sort((a, b) => a.name.localeCompare(b.name));
    return { skills };
  }

  return { list, detail, install, uninstall, installed };
}

function asEntry(raw) {
  const source = typeof raw?.source === 'string' ? raw.source : '';
  const skillId = typeof raw?.skillId === 'string' ? raw.skillId : '';
  const name = typeof raw?.name === 'string' ? raw.name : '';
  const installs = Number(raw?.installs);
  if (!source || !skillId || !name || !Number.isFinite(installs)) return null;
  if (source.includes('.') || source.split('/').length !== 2) return null;
  return { id: `${source}/${skillId}`, source, skillId, name, installs };
}

function sortByInstalls(entries) {
  return entries.slice().sort((a, b) => b.installs - a.installs || a.id.localeCompare(b.id));
}

function assertSource(source) {
  if (typeof source !== 'string' || !/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(source) || source.includes('..')) {
    throw new Error('仓库来源不合法');
  }
  if (source.includes('.')) throw new Error('只支持 GitHub 仓库（owner/repo）');
}

function assertSkillId(skillId) {
  if (typeof skillId !== 'string' || !SKILL_NAME_RE.test(skillId)) throw new Error('技能 id 不合法');
}

function parseFrontmatter(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  if (!src.startsWith('---')) return null;
  const nl = src.indexOf('\n');
  if (nl < 0) return null;
  const rest = src.slice(nl + 1);
  const end = rest.search(/^---\s*(?:\n|$)/m);
  if (end < 0) return null;
  const data = {};
  const lines = rest.slice(0, end).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    let value = match[2].trim();
    if (value === '|' || value === '>' || value === '|-' || value === '>-') {
      const fold = value.startsWith('>');
      const acc = [];
      while (i + 1 < lines.length && /^( {2,}|\t)/.test(lines[i + 1])) {
        i += 1;
        acc.push(lines[i].replace(/^( {2}|\t)/, ''));
      }
      value = acc.join(fold ? ' ' : '\n').trim();
    } else if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    data[match[1]] = value;
  }
  return {
    name: typeof data.name === 'string' ? data.name : '',
    description: typeof data.description === 'string' ? data.description : '',
  };
}

function assertFrontmatter(fm, skillId) {
  if (!fm) throw new Error('SKILL.md 缺少 frontmatter');
  const name = fm.name.trim();
  const description = fm.description.trim();
  if (!SKILL_NAME_RE.test(name) || name !== skillId) {
    throw new Error('SKILL.md 的 name 必须等于技能 id，且只能使用小写字母、数字和单个连字符');
  }
  if (!description || description.length > 1024) throw new Error('SKILL.md 的 description 必须是 1 到 1024 个字符');
  return { name, description };
}

function collectFiles(tree, repoDir) {
  if (repoDir && !safeRel(repoDir)) throw new Error(`技能文件路径不安全：${repoDir}`);
  const prefix = repoDir ? `${repoDir}/` : '';
  const files = [];
  const seen = new Set();
  for (const entry of tree.tree) {
    if (repoDir ? !entry.path.startsWith(prefix) : false) continue;
    if (entry.type === 'tree') continue;
    if (entry.type === 'commit' || entry.mode === '160000') throw new Error(`技能目录包含子模块：${entry.path}`);
    if (entry.mode === '120000') throw new Error(`技能目录包含符号链接：${entry.path}`);
    if (entry.type !== 'blob') throw new Error(`技能目录包含不支持的条目：${entry.path}`);
    const rel = repoDir ? entry.path.slice(prefix.length) : entry.path;
    if (!safeRel(rel)) throw new Error(`技能文件路径不安全：${entry.path}`);
    const key = rel.normalize('NFC').toLowerCase();
    if (seen.has(key)) throw new Error(`技能文件路径只差大小写或字符写法，装到本机会互相覆盖：${rel}`);
    seen.add(key);
    if (!/^[0-9a-f]{40}$/.test(entry.sha)) throw new Error(`技能文件缺少校验值：${rel}`);
    if (entry.size > LIMIT_FILE) throw new Error(`技能文件超过 2MB：${rel}`);
    files.push({ path: rel, sha: entry.sha, size: entry.size, executable: entry.mode === '100755' });
  }
  if (files.length > LIMIT_FILES) throw new Error('技能文件超过 200 个');
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > LIMIT_TOTAL) throw new Error('技能文件合计超过 5MB');
  if (!files.some((file) => file.path === 'SKILL.md')) throw new Error('技能目录缺少 SKILL.md');
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

function safeRel(rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 512) return false;
  if (rel.includes('\\') || rel.includes('\0')) return false;
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false;
  return rel
    .split('/')
    .every((part) => part !== '' && part !== '.' && part !== '..' && !part.includes(':') && !/[. ]$/.test(part));
}

function classifyTarget({ kind, record, changed, id }) {
  if (kind === 'missing') return 'absent';
  if (kind !== 'dir') return 'invalid';
  if (!record || typeof record.id !== 'string') return 'local';
  if (record.id !== id) return 'store-other';
  return changed?.length ? 'store-changed' : 'store-same';
}

function installBlock(state, overwrite) {
  if (!Object.prototype.hasOwnProperty.call(INSTALL_BLOCK, state)) return '无法判断安装目标的状态';
  const rule = INSTALL_BLOCK[state];
  if (rule == null) return null;
  if (rule === 'overwrite') return overwrite ? null : '该技能已安装。要更新请确认覆盖';
  return rule;
}

function uninstallBlock(name, { kind, record, changed }) {
  if (!SKILL_NAME_RE.test(name)) return '技能名不合法';
  if (kind === 'missing') return '没有找到该技能';
  if (kind !== 'dir') return '目标不是技能目录';
  if (!record || typeof record.id !== 'string') return '只会卸载技能商店安装的技能';
  if (changed?.length) return `这些文件改过或是后加的，商店不会删除：${changed.join('、')}`;
  return null;
}

function sameExpect(plan, expect) {
  if (expect.treeSha !== plan.treeSha) return false;
  const left = plan.files.map((file) => `${file.path}\0${file.sha}`).sort();
  const right = expect.files.map((file) => `${file.path}\0${file.sha}`).sort();
  if (left.length !== right.length) return false;
  return left.every((item, index) => item === right[index]);
}

function readExpect(expect) {
  if (!expect || typeof expect !== 'object' || typeof expect.treeSha !== 'string' || !Array.isArray(expect.files)) {
    throw new Error('缺少安装确认信息');
  }
  return {
    treeSha: expect.treeSha,
    files: expect.files.map((file) => ({
      path: typeof file?.path === 'string' ? file.path : '',
      sha: typeof file?.sha === 'string' ? file.sha.toLowerCase() : '',
    })),
  };
}

function parseTree(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('GitHub 文件树无法解析');
  }
  if (!data || typeof data.sha !== 'string' || !Array.isArray(data.tree)) throw new Error('GitHub 文件树无法解析');
  return {
    sha: data.sha,
    truncated: data.truncated === true,
    tree: data.tree.map((entry) => ({
      path: String(entry?.path ?? ''),
      mode: String(entry?.mode ?? ''),
      type: String(entry?.type ?? ''),
      sha: String(entry?.sha ?? '').toLowerCase(),
      size: Number(entry?.size ?? 0) || 0,
    })),
  };
}

function gitBlobSha(bytes) {
  const hash = createHash('sha1');
  hash.update(`blob ${bytes.length}\0`);
  hash.update(bytes);
  return hash.digest('hex');
}

async function readRecord(dir) {
  try {
    const data = JSON.parse(await readFile(join(dir, RECORD_FILE), 'utf8'));
    if (!data || typeof data.id !== 'string') return null;
    return data;
  } catch {
    return null;
  }
}

async function localChanges(dir, record) {
  const expected = new Map();
  for (const file of Array.isArray(record.files) ? record.files : []) {
    if (typeof file?.path === 'string' && typeof file?.sha === 'string') expected.set(file.path, file.sha);
  }
  const changed = [];
  let visited = 0;
  const walk = async (rel) => {
    for (const entry of await readdir(rel ? join(dir, rel) : dir, { withFileTypes: true })) {
      if (changed.length >= 5) return;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (path === RECORD_FILE) continue;
      visited += 1;
      if (visited > LIMIT_FILES * 5) {
        changed.push(path);
        return;
      }
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      const sha = expected.get(path);
      const full = join(dir, path);
      if (!entry.isFile() || !sha || (await lstat(full)).size > LIMIT_FILE || gitBlobSha(await readFile(full)) !== sha) {
        changed.push(path);
      }
    }
  };
  await walk('');
  return changed;
}

async function writeInstall({ skillsRoot, inspectTarget, name, blobs, record, overwrite }) {
  if (!SKILL_NAME_RE.test(name)) throw new Error('技能名不合法');
  const root = skillsRoot();
  await mkdir(root, { recursive: true });
  const target = resolveInside(root, name);
  const tmp = join(root, `.skillstore-tmp-${randomBytes(8).toString('hex')}`);
  await mkdir(tmp);
  try {
    for (const blob of blobs) {
      const dest = resolveInside(tmp, blob.path);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, blob.bytes, { mode: blob.executable ? 0o755 : 0o644 });
      if (blob.executable) await chmod(dest, 0o755);
    }
    await writeFile(join(tmp, RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`);
    const inspected = await inspectTarget(name);
    const state = classifyTarget({ ...inspected, id: record.id });
    const blocked = installBlock(state, overwrite);
    if (blocked) throw new Error(blocked);
    if (overwrite) await swapOverwrite(tmp, target, root);
    else await rename(tmp, target);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function swapOverwrite(tmp, target, root) {
  const backup = join(root, `.skillstore-old-${randomBytes(8).toString('hex')}`);
  await rename(target, backup);
  try {
    await rename(tmp, target);
  } catch (error) {
    await rename(backup, target).catch(() => {});
    throw error;
  }
  await rm(backup, { recursive: true, force: true });
}

function resolveInside(root, rel) {
  const dest = resolve(root, rel);
  const relCheck = relative(root, dest);
  if (!relCheck || relCheck.startsWith('..') || isAbsolute(relCheck)) throw new Error(`技能文件路径不安全：${rel}`);
  return dest;
}

function headersFor(host, binary) {
  const headers = { 'user-agent': 'enso-skillstore' };
  if (host === 'api.github.com') headers.accept = 'application/vnd.github+json';
  else if (binary) headers.accept = 'application/octet-stream';
  else headers.accept = '*/*';
  return headers;
}

function headerMap(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === 'function') {
    headers.forEach((value, key) => {
      out[String(key).toLowerCase()] = String(value);
    });
    return out;
  }
  for (const [key, value] of Object.entries(headers)) out[key.toLowerCase()] = Array.isArray(value) ? String(value[0]) : String(value);
  return out;
}

function rateLimitError(headers, now) {
  const reset = Number(headers['x-ratelimit-reset']);
  if (Number.isFinite(reset) && reset > 0) {
    const waitSec = reset - Math.floor(now() / 1000);
    const minutes = Math.max(1, Math.ceil(waitSec / 60));
    return new Error(`GitHub 接口限流，约 ${minutes} 分钟后再试`);
  }
  return new Error('GitHub 接口限流，请稍后再试');
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '未知主机';
  }
}

function treeUrl(source) {
  const [owner, repo] = source.split('/');
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/HEAD?recursive=1`;
}

function rawUrl(source, filePath) {
  const [owner, repo] = source.split('/');
  const path = filePath.split('/').map((part) => encodeURIComponent(part)).join('/');
  return `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/HEAD/${path}`;
}

function githubSourceUrl(source, repoDir) {
  const [owner, repo] = source.split('/');
  const base = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tree/HEAD`;
  if (!repoDir) return base;
  return `${base}/${repoDir.split('/').map((part) => encodeURIComponent(part)).join('/')}`;
}

function joinPosix(dir, rel) {
  return dir ? `${dir}/${rel}` : rel;
}

function dirName(filePath) {
  const index = filePath.lastIndexOf('/');
  return index === -1 ? '' : filePath.slice(0, index);
}

function baseName(filePath) {
  if (!filePath) return '';
  const index = filePath.lastIndexOf('/');
  return index === -1 ? filePath : filePath.slice(index + 1);
}

function parentRank(filePath, skillId) {
  const prefs = [
    `skills/${skillId}/SKILL.md`,
    `.agents/skills/${skillId}/SKILL.md`,
    `.claude/skills/${skillId}/SKILL.md`,
    `.github/skills/${skillId}/SKILL.md`,
    `${skillId}/SKILL.md`,
  ];
  const index = prefs.indexOf(filePath);
  return index === -1 ? 1000 + filePath.length : index;
}

function candidateRank(filePath) {
  let score = 50;
  if (filePath.startsWith('skills/')) score = 10;
  else if (filePath.startsWith('.agents/skills/')) score = 11;
  else if (filePath.startsWith('.claude/skills/')) score = 12;
  else if (filePath.startsWith('.github/skills/')) score = 13;
  return score * 1000 + filePath.length;
}
