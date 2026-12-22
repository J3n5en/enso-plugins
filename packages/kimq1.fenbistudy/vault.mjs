import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from 'node:crypto';
import { link, open, mkdir, rename, rm } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { promisify } from 'node:util';
import { StudyError } from './fenbi.mjs';

const deriveKey = promisify(scrypt);
const label = 'local.fenbistudy/account-v1';
const limit = 1024 * 1024;
const fingerprint = (bytes) => bytes ? createHash('sha256').update(bytes).digest('hex') : null;

function decode(value, length) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error();
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== length || bytes.toString('base64') !== value) throw new Error();
  return bytes;
}

function dpapi(operation, data) {
  const root = process.env.SystemRoot ?? process.env.WINDIR ?? '';
  if (!win32.isAbsolute(root)) throw new Error();
  const exe = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$data=[Convert]::FromBase64String([Console]::In.ReadToEnd())
$label=[Text.Encoding]::UTF8.GetBytes('${label}')
$result=[Security.Cryptography.ProtectedData]::${operation}($data,$label,[Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($result))`;
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const timeout = setTimeout(() => child.kill(), 12000);
    let output = '';
    child.stdin.on('error', reject);
    child.on('error', (error) => { clearTimeout(timeout); reject(error); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.length > 8192) child.kill();
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      if (code !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(output)) reject(new Error());
      else resolve(Buffer.from(output, 'base64'));
    });
    child.stdin.end(data.toString('base64'));
  });
}

async function passwordKey(passphrase, salt) {
  if (typeof passphrase !== 'string' || passphrase.length < 10 || passphrase.length > 256) {
    throw new StudyError('VAULT_PASSPHRASE', '本地解锁口令需为 10–256 个字符。');
  }
  return deriveKey(passphrase, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 });
}

async function privateRead(path) {
  try {
    const file = await open(path, 'r');
    try {
      if ((await file.stat()).size > limit) throw new Error();
      const bytes = await file.readFile();
      if (bytes.length > limit) throw new Error();
      return bytes;
    } finally { await file.close(); }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function atomic(path, bytes, first = false) {
  const temp = path + '.' + randomBytes(12).toString('hex') + '.tmp';
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally { await file.close(); }
    if (first) await link(temp, path);
    else await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

const unlockError = () => new StudyError('VAULT_UNLOCK', '无法解锁本机记录。请核对本地口令或 Windows 用户。');
const storageError = () => new StudyError('VAULT_STORAGE', '无法更新本机加密记录。当前作答仍保留在会话中。');
const conflict = () => new StudyError('VAULT_CONFLICT', '本机加密记录已被其他实例更新。请重新加载插件。');

export function createVault(dataDir, platform = process.platform) {
  const file = join(dataDir, 'login-v1.enc');
  const keyFile = join(dataDir, 'login-v1.dpapi');
  const preferred = platform === 'win32' ? 'windows' : 'passphrase';
  let key;
  let meta = null;
  let revision = null;
  let damaged = false;

  const status = () => ({ preferred, mode: meta?.mode ?? preferred,
    stored: Boolean(meta) || damaged, locked: Boolean(meta && !key), damaged });

  async function read(passphrase) {
    let document;
    try {
      const bytes = await privateRead(file);
      revision = fingerprint(bytes);
      if (!bytes) return null;
      document = JSON.parse(bytes.toString('utf8'));
      if (document.version !== 1 || !['windows', 'passphrase'].includes(document.mode)) throw new Error();
      meta = { mode: document.mode };
      if (meta.mode === 'passphrase') meta.salt = document.salt;
      damaged = false;
    } catch {
      damaged = true;
      throw new StudyError('VAULT_DAMAGED', '本机加密记录无法读取。可以使用临时登录或明确清除记录。');
    }
    if (meta.mode === 'passphrase' && passphrase === undefined) return null;
    let candidate;
    try {
      if (meta.mode === 'windows') {
        if (platform !== 'win32') throw new Error();
        const protectedKey = await privateRead(keyFile);
        if (!protectedKey || protectedKey.length > 8192) throw new Error();
        candidate = await dpapi('Unprotect', protectedKey);
      } else candidate = await passwordKey(passphrase, decode(meta.salt, 16));
      if (candidate.length !== 32 || typeof document.ciphertext !== 'string') throw new Error();
      const aead = createDecipheriv('aes-256-gcm', candidate, decode(document.nonce, 12))
        .setAAD(Buffer.from(label + '/' + meta.mode)).setAuthTag(decode(document.tag, 16));
      const snapshot = JSON.parse(Buffer.concat([aead.update(document.ciphertext, 'base64'), aead.final()]).toString('utf8'));
      key?.fill(0);
      key = candidate;
      return snapshot;
    } catch (error) {
      candidate?.fill(0);
      throw error instanceof StudyError ? error : unlockError();
    }
  }

  async function save(snapshot) {
    if (!key) return;
    const nonce = randomBytes(12);
    const aead = createCipheriv('aes-256-gcm', key, nonce).setAAD(Buffer.from(label + '/' + meta.mode));
    const data = Buffer.concat([aead.update(JSON.stringify(snapshot), 'utf8'), aead.final()]);
    const bytes = Buffer.from(JSON.stringify({ version: 1, ...meta, nonce: nonce.toString('base64'),
      tag: aead.getAuthTag().toString('base64'), ciphertext: data.toString('base64') }));
    if (bytes.length > limit) throw new StudyError('VAULT_STORAGE', '本机加密记录已达容量上限。当前作答仍在会话中。');
    try {
      if (fingerprint(await privateRead(file)) !== revision) throw conflict();
      await atomic(file, bytes, revision === null);
      revision = fingerprint(bytes);
    } catch (error) {
      if (error instanceof StudyError) throw error;
      throw error.code === 'EEXIST' ? conflict() : storageError();
    }
  }

  async function create(snapshot, passphrase) {
    if (damaged || (meta && !key)) throw new StudyError('VAULT_LOCKED', '请先解锁或明确清除现有记录。');
    if (key) return save(snapshot);
    try {
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      if (await privateRead(file)) throw conflict();
      if (preferred === 'windows') {
        const previous = await privateRead(keyFile);
        key = previous ? await dpapi('Unprotect', previous) : randomBytes(32);
        if (key.length !== 32) throw new Error();
        if (!previous) await atomic(keyFile, await dpapi('Protect', key), true);
        meta = { mode: 'windows' };
      } else {
        const salt = randomBytes(16);
        key = await passwordKey(passphrase, salt);
        meta = { mode: 'passphrase', salt: salt.toString('base64') };
      }
      await save(snapshot);
    } catch (error) {
      key?.fill(0);
      key = undefined;
      meta = null;
      if (error instanceof StudyError) throw error;
      throw error.code === 'EEXIST' ? conflict() : storageError();
    }
  }

  async function clear() {
    try {
      if (!damaged && fingerprint(await privateRead(file)) !== revision) throw conflict();
      await rm(file, { force: true });
      revision = null;
      await rm(keyFile, { force: true });
    } catch (error) {
      if (error instanceof StudyError) throw error;
      throw storageError();
    }
    key?.fill(0);
    key = undefined;
    meta = null;
    damaged = false;
  }

  return { status, read, save, create, clear, get open() { return Boolean(key); } };
}

export function createTargetStore(dataDir) {
  const path = join(dataDir, 'exam-targets-v1.json');
  const key = (salt, owner) => createHash('sha256').update(salt).update(':').update(owner).digest('hex');

  async function read() {
    const bytes = await privateRead(path);
    if (!bytes) return { salt: randomBytes(16).toString('hex'), targets: {} };
    const data = JSON.parse(bytes.toString('utf8'));
    if (!/^[a-f0-9]{32}$/.test(data.salt) || !data.targets || typeof data.targets !== 'object' || Array.isArray(data.targets)) {
      throw new Error('invalid target preferences');
    }
    return data;
  }

  return {
    async get(owner) {
      try {
        const { salt, targets } = await read();
        return targets[key(salt, owner)];
      } catch { throw new StudyError('TARGET_STORAGE', '本机题库选择无法读取。'); }
    },
    async set(owner, target) {
      try {
        const data = await read();
        const id = key(data.salt, owner);
        delete data.targets[id];
        data.targets[id] = target;
        data.targets = Object.fromEntries(Object.entries(data.targets).slice(-64));
        await mkdir(dataDir, { recursive: true, mode: 0o700 });
        await atomic(path, Buffer.from(JSON.stringify(data)));
      } catch { throw new StudyError('TARGET_STORAGE', '本机题库选择无法保存，仍保留上次选择。'); }
    },
    clear: () => rm(path, { force: true }),
  };
}
