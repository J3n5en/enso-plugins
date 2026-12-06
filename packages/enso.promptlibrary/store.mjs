import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const MAX_RECENT = 500;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_TEXT = 32 * 1024;
const MAX_STARRED = 200;
const SEARCH_LIMIT = 200;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  error.expected = true;
  throw error;
}

function textBytes(text) {
  return Buffer.byteLength(text, 'utf8');
}

export function emptyState() {
  return { version: 1, prompts: [] };
}

function normalize(item) {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.id !== 'string' || item.id === '') return null;
  if (typeof item.text !== 'string') return null;
  return {
    id: item.id,
    text: item.text,
    project: typeof item.project === 'string' && item.project ? item.project : null,
    createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : 0,
    usedAt: typeof item.usedAt === 'number' && Number.isFinite(item.usedAt) ? item.usedAt : 0,
    count: typeof item.count === 'number' && Number.isFinite(item.count) && item.count >= 1 ? Math.floor(item.count) : 1,
    starred: item.starred === true,
  };
}

export async function load(file) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyState();
    throw error;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.prompts)) return emptyState();
    return { version: 1, prompts: parsed.prompts.map(normalize).filter(Boolean) };
  } catch {
    return emptyState();
  }
}

export async function save(file, state) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(state));
  await rename(tmp, file);
}

function prune(prompts) {
  const starred = [];
  const recent = [];
  for (const prompt of prompts) (prompt.starred ? starred : recent).push(prompt);
  let kept = recent;
  if (recent.length > MAX_RECENT) {
    kept = recent
      .map((prompt, index) => ({ prompt, index }))
      .sort((a, b) => b.prompt.usedAt - a.prompt.usedAt || a.index - b.index)
      .slice(0, MAX_RECENT)
      .sort((a, b) => a.index - b.index)
      .map((item) => item.prompt);
  }
  const all = [...starred, ...kept];
  let size = 0;
  for (const prompt of all) size += textBytes(prompt.text);
  while (size > MAX_BYTES) {
    let oldest = -1;
    for (let i = 0; i < all.length; i++) {
      if (all[i].starred) continue;
      if (
        oldest < 0 ||
        all[i].usedAt < all[oldest].usedAt ||
        (all[i].usedAt === all[oldest].usedAt && i > oldest)
      ) {
        oldest = i;
      }
    }
    if (oldest < 0) break;
    size -= textBytes(all[oldest].text);
    all.splice(oldest, 1);
  }
  return all;
}

export function record(state, { text, project, now }) {
  if (typeof text !== 'string' || text.trim() === '' || textBytes(text) > MAX_TEXT) return state;
  const projectValue = typeof project === 'string' && project ? project : null;
  const index = state.prompts.findIndex((prompt) => prompt.text === text);
  let prompts;
  if (index >= 0) {
    const prev = state.prompts[index];
    const updated = { ...prev, count: prev.count + 1, usedAt: now, project: projectValue };
    prompts = [updated, ...state.prompts.slice(0, index), ...state.prompts.slice(index + 1)];
  } else {
    prompts = [
      {
        id: randomUUID(),
        text,
        project: projectValue,
        createdAt: now,
        usedAt: now,
        count: 1,
        starred: false,
      },
      ...state.prompts,
    ];
  }
  return { version: 1, prompts: prune(prompts) };
}

export function star(state, id, on) {
  const index = state.prompts.findIndex((prompt) => prompt.id === id);
  if (index < 0) fail('NOT_FOUND', '找不到这条提示词');
  const current = state.prompts[index];
  if (on && !current.starred && state.prompts.filter((prompt) => prompt.starred).length >= MAX_STARRED) {
    fail('QUOTA', '收藏已满 200 条，先取消一些再收藏');
  }
  if (current.starred === on) return state;
  const prompts = state.prompts.slice();
  prompts[index] = { ...current, starred: on };
  return { version: 1, prompts };
}

export function remove(state, id) {
  const prompts = state.prompts.filter((prompt) => prompt.id !== id);
  if (prompts.length === state.prompts.length) return state;
  return { version: 1, prompts };
}

export function clearUnstarred(state) {
  const prompts = state.prompts.filter((prompt) => prompt.starred);
  if (prompts.length === state.prompts.length) return state;
  return { version: 1, prompts };
}

export function search(state, { query, project } = {}) {
  const terms = String(query ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  let rows = state.prompts;
  if (project != null) rows = rows.filter((prompt) => prompt.project === project);
  if (terms.length) {
    rows = rows.filter((prompt) => {
      const hay = prompt.text.toLowerCase();
      return terms.every((term) => hay.includes(term));
    });
  }
  const sorted = rows.slice().sort((a, b) => {
    if (a.starred !== b.starred) return a.starred ? -1 : 1;
    return b.usedAt - a.usedAt;
  });
  return { items: sorted.slice(0, SEARCH_LIMIT), total: sorted.length };
}
