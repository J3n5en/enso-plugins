import * as nodeCrypto from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const { createDecipheriv, createHash, pbkdf2Sync, scryptSync } = nodeCrypto;
const TDATA_MAGIC = Buffer.from('TDF$', 'ascii');
const DBI_MTP_AUTHORIZATION = 0x4b;
const KEY_DATA_MAGIC = 0x4b443200;
const KEY_DATA_FORMAT_VERSION = 2;
const MAX_PASSCODE_WRAPS = 2;
const PASCODE_ARGON2_MAX_MEMORY_KIB = 262144;
const PASCODE_ARGON2_MAX_TIME = 64;
const PASCODE_ARGON2_MAX_LANES = 16;
const SCRYPT_MAX_MEM = 192 * 1024 * 1024;
const MAX_KEY_FILE_BYTES = 1024 * 1024;
const MAX_ACCOUNT_FILE_BYTES = 8 * 1024 * 1024;
const MAX_ACCOUNTS = 10;
const DC_ADDRESSES = {
  1: '149.154.175.53',
  2: '149.154.167.51',
  3: '149.154.175.100',
  4: '149.154.167.91',
  5: '91.108.56.130',
};

const tdataError = (message, code) => Object.assign(new Error(message), code ? { code } : {});

function readU32(buffer, offset) {
  if (offset + 4 > buffer.length) throw tdataError('tdata 文件不完整');
  return buffer.readUInt32BE(offset);
}

function readI32(buffer, offset) {
  if (offset + 4 > buffer.length) throw tdataError('tdata 文件不完整');
  return buffer.readInt32BE(offset);
}

class QDataStream {
  constructor(buffer) {
    this.buffer = buffer;
    this.offset = 0;
  }

  remaining() {
    return this.buffer.length - this.offset;
  }

  u32() {
    const value = readU32(this.buffer, this.offset);
    this.offset += 4;
    return value;
  }

  i32() {
    const value = readI32(this.buffer, this.offset);
    this.offset += 4;
    return value;
  }

  i64() {
    if (this.offset + 8 > this.buffer.length) throw tdataError('tdata 文件不完整');
    const value = this.buffer.readBigInt64BE(this.offset);
    this.offset += 8;
    return value;
  }

  bytes(length) {
    if (length < 0 || this.offset + length > this.buffer.length) throw tdataError('tdata 文件不完整');
    const value = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  qbytearray() {
    const length = this.u32();
    if (length === 0xffffffff) return Buffer.alloc(0);
    if (length === 0xfffffffe) {
      if (this.offset + 8 > this.buffer.length) throw tdataError('tdata 文件不完整');
      const longLength = this.buffer.readBigUInt64BE(this.offset);
      this.offset += 8;
      if (longLength > BigInt(this.buffer.length)) throw tdataError('tdata 数据长度超出限制');
      return this.bytes(Number(longLength));
    }
    if (length > this.buffer.length) throw tdataError('tdata 数据长度超出限制');
    return this.bytes(length);
  }
}

function parseTdf(file) {
  if (!Buffer.isBuffer(file) || file.length < 24) throw tdataError('tdata 文件太短或已损坏');
  if (!file.subarray(0, 4).equals(TDATA_MAGIC)) throw tdataError('不是有效的 tdata 文件（缺少 TDF$ 文件头）');
  const version = file.readUInt32LE(4);
  const payload = file.subarray(8, file.length - 16);
  const expected = file.subarray(file.length - 16);
  const digest = createHash('md5');
  digest.update(payload);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(payload.length, 0);
  const ver = Buffer.alloc(4);
  ver.writeUInt32LE(version, 0);
  digest.update(size);
  digest.update(ver);
  digest.update(TDATA_MAGIC);
  if (!digest.digest().equals(expected)) throw tdataError('tdata 文件校验失败，可能已损坏或被其他程序修改');
  return { version, payload };
}

function sha1(...parts) {
  const hash = createHash('sha1');
  for (const part of parts) hash.update(part);
  return hash.digest();
}

function aesKeyAndIv(key, msgKey) {
  if (key.length < 136) throw tdataError('tdata 密钥长度不对');
  const a = sha1(msgKey, key.subarray(8, 40));
  const b = sha1(key.subarray(40, 56), msgKey, key.subarray(56, 72));
  const c = sha1(key.subarray(72, 104), msgKey);
  const d = sha1(msgKey, key.subarray(104, 136));
  const aesKey = Buffer.concat([a.subarray(0, 8), b.subarray(8, 20), c.subarray(4, 16)]);
  const iv = Buffer.concat([a.subarray(8, 20), b.subarray(0, 8), c.subarray(16, 20), d.subarray(0, 8)]);
  return { aesKey, iv };
}

// AES-256-IGE 解密，与 Telegram Desktop / GramJS 的 prepareAES_oldmtp 一致
function igeDecrypt(key, iv, data) {
  if (data.length === 0 || data.length % 16 !== 0) throw tdataError('tdata 加密数据长度不对');
  const decipher = createDecipheriv('aes-256-ecb', key, null);
  decipher.setAutoPadding(false);
  const out = Buffer.alloc(data.length);
  let prevCipher = iv.subarray(0, 16);
  let prevPlain = iv.subarray(16, 32);
  for (let offset = 0; offset < data.length; offset += 16) {
    const block = data.subarray(offset, offset + 16);
    const x = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) x[i] = block[i] ^ prevPlain[i];
    const decrypted = decipher.update(x);
    for (let i = 0; i < 16; i++) out[offset + i] = decrypted[i] ^ prevCipher[i];
    prevCipher = block;
    prevPlain = out.subarray(offset, offset + 16);
  }
  decipher.final();
  return out;
}

function decryptLocal(encrypted, key, passcodeMessage) {
  if (encrypted.length <= 16 || encrypted.length % 16 !== 0) throw tdataError(passcodeMessage);
  const msgKey = encrypted.subarray(0, 16);
  const payload = encrypted.subarray(16);
  const { aesKey, iv } = aesKeyAndIv(key, msgKey);
  let decrypted;
  try {
    decrypted = igeDecrypt(aesKey, iv, payload);
  } catch {
    throw tdataError(passcodeMessage);
  }
  if (!sha1(decrypted).subarray(0, 16).equals(msgKey)) throw tdataError(passcodeMessage);
  const length = decrypted.readUInt32LE(0);
  if (length < 4 || length > decrypted.length) throw tdataError('tdata 解密数据长度不对');
  return decrypted.subarray(4, length);
}

function createLocalKey(salt, passcode, version) {
  const passBuf = Buffer.from(passcode, 'utf8');
  if (version < 2001014) return pbkdf2Sync(passBuf, salt, passBuf.length ? 4000 : 4, 136, 'sha1');
  return createModernLocalKey(salt, passBuf);
}

function createModernLocalKey(salt, passBuf) {
  if (typeof passBuf === 'string') passBuf = Buffer.from(passBuf, 'utf8');
  const hash = createHash('sha512');
  hash.update(salt);
  hash.update(passBuf);
  hash.update(salt);
  return pbkdf2Sync(hash.digest(), salt, passBuf.length ? 100000 : 1, 256, 'sha512');
}

function derivePasscodeKey(passcode, wrap) {
  const passBuf = Buffer.from(passcode, 'utf8');
  if (wrap.kind === 0) return createModernLocalKey(wrap.salt, passBuf);
  if (wrap.kind === 2) {
    const { memory, time, parallel } = wrap;
    if (!time || !parallel || memory < 2 || memory > 0x7fffffff || (memory & (memory - 1)) !== 0) {
      throw tdataError('key_datas 的密码参数不受支持');
    }
    try {
      return scryptSync(passBuf, wrap.salt, 256, { N: memory, r: time, p: parallel, maxmem: SCRYPT_MAX_MEM });
    } catch {
      throw tdataError('key_datas 的密码参数不受支持');
    }
  }
  if (wrap.kind === 1) {
    const { memory, time, parallel } = wrap;
    if (
      !time ||
      !parallel ||
      parallel > PASCODE_ARGON2_MAX_LANES ||
      time > PASCODE_ARGON2_MAX_TIME ||
      memory < 8 * parallel ||
      memory > PASCODE_ARGON2_MAX_MEMORY_KIB
    ) {
      throw tdataError('key_datas 的密码参数不受支持');
    }
    if (typeof nodeCrypto.argon2Sync !== 'function') {
      throw tdataError('这个 tdata 使用 Argon2id 保护本地密码，当前运行环境不支持（需要 Node 24+）');
    }
    try {
      return nodeCrypto.argon2Sync('argon2id', {
        message: passBuf,
        nonce: wrap.salt,
        parallelism: parallel,
        tagLength: 256,
        memory,
        passes: time,
      });
    } catch {
      throw tdataError('key_datas 的密码参数不受支持');
    }
  }
  throw tdataError('key_datas 使用了不支持的密码算法');
}

function computeDataNameKey(dataName) {
  const digest = createHash('md5').update(dataName, 'utf8').digest();
  let out = '';
  for (let i = 0; i < 8; i++) {
    const byte = digest[i].toString(16).padStart(2, '0').toUpperCase();
    out += byte[1] + byte[0];
  }
  return out;
}

function accountDataName(index) {
  return index > 0 ? `data#${index + 1}` : 'data';
}

async function readTdataFile(baseReal, name, limit) {
  if (!name || name.includes('/') || name.includes('\\') || name.includes('\0')) throw tdataError('tdata 文件名不合法');
  const target = resolve(baseReal, name);
  const rel = relative(baseReal, target);
  if (!rel || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) throw tdataError('tdata 文件路径不合法');
  let link;
  try {
    link = await lstat(target);
  } catch {
    throw tdataError(`找不到 tdata 文件 ${name}`);
  }
  if (link.isSymbolicLink()) throw tdataError('tdata 目录里不允许符号链接');
  if (!link.isFile()) throw tdataError(`tdata 文件 ${name} 不是普通文件`);
  if (link.size > limit) throw tdataError('tdata 文件过大');
  let real;
  try {
    real = await realpath(target);
  } catch {
    throw tdataError(`找不到 tdata 文件 ${name}`);
  }
  const realRel = relative(baseReal, real);
  if (!realRel || realRel.startsWith(`..${sep}`) || realRel === '..' || isAbsolute(realRel)) throw tdataError('tdata 文件路径不合法');
  return readFile(real);
}

async function readFirstTdf(baseReal, names, limit) {
  let lastError = null;
  for (const name of names) {
    try {
      return parseTdf(await readTdataFile(baseReal, name, limit));
    } catch (error) {
      if (!/找不到 tdata 文件/.test(error?.message ?? '')) throw error;
      lastError = error;
    }
  }
  throw lastError ?? tdataError('找不到 tdata 文件');
}

function parseKeyInfo(keyFile, passcode) {
  const stream = new QDataStream(keyFile.payload);
  const salt = stream.qbytearray();
  const keyEncrypted = stream.qbytearray();
  const infoEncrypted = stream.qbytearray();
  if (!salt.length || !infoEncrypted.length) throw tdataError('key_datas 格式不受支持');
  const failure = passcode
    ? '本地密码不对，或 tdata 已损坏'
    : '解密失败：如果 tdata 设置了本地密码，请填写本地密码；否则文件可能已损坏或版本不受支持';
  let localKeyPlain;
  if (stream.remaining() > 0) {
    let trailer;
    try {
      trailer = stream.qbytearray();
    } catch {
      throw tdataError('key_datas 格式不受支持');
    }
    const data = new QDataStream(trailer);
    let magic;
    let formatVersion;
    let committed;
    let wrapCount;
    try {
      magic = data.u32();
      formatVersion = data.u32();
      committed = data.u32();
      wrapCount = data.u32();
    } catch {
      throw tdataError('key_datas 格式不受支持');
    }
    if (magic !== KEY_DATA_MAGIC) throw tdataError('key_datas 格式不受支持');
    if (formatVersion > KEY_DATA_FORMAT_VERSION) throw tdataError('key_datas 格式版本过新，请升级插件');
    if (wrapCount > MAX_PASSCODE_WRAPS) throw tdataError('key_datas 格式不受支持');
    const wraps = [];
    try {
      for (let i = 0; i < wrapCount; i++) {
        const kind = data.u32();
        const generation = data.u32();
        const memory = data.u32();
        const time = data.u32();
        const parallel = data.u32();
        const wrapSalt = data.qbytearray();
        const wrapKey = data.qbytearray();
        if (!wrapSalt.length || !wrapKey.length) throw tdataError('key_datas 格式不受支持');
        wraps.push({ kind, generation, memory, time, parallel, salt: wrapSalt, keyEncrypted: wrapKey });
      }
    } catch (e) {
      if (e?.code) throw e;
      throw tdataError('key_datas 格式不受支持');
    }
    const live = wraps.filter((w) => w.generation === committed);
    if (passcode) {
      if (live.length !== 1) throw tdataError(failure);
      const passcodeKey = derivePasscodeKey(passcode, live[0]);
      localKeyPlain = decryptLocal(live[0].keyEncrypted, passcodeKey, failure);
    } else {
      if (!keyEncrypted.length) {
        if (live.length) throw tdataError('这个 tdata 设置了本地密码，请填写本地密码');
        throw tdataError('key_datas 格式不受支持');
      }
      localKeyPlain = decryptLocal(keyEncrypted, createModernLocalKey(salt, ''), failure);
    }
  } else {
    if (!keyEncrypted.length) throw tdataError('key_datas 格式不受支持');
    const passcodeKey = createLocalKey(salt, passcode, keyFile.version);
    localKeyPlain = decryptLocal(keyEncrypted, passcodeKey, failure);
  }
  if (localKeyPlain.length < 256) throw tdataError('tdata 本地密钥长度不对');
  const localKey = localKeyPlain.subarray(0, 256);
  const infoPlain = decryptLocal(infoEncrypted, localKey, failure);
  const info = new QDataStream(infoPlain);
  const count = info.i32();
  if (count <= 0 || count > MAX_ACCOUNTS) throw tdataError('tdata 里的账号数量不受支持');
  const indices = [];
  for (let i = 0; i < count; i++) {
    const index = info.i32();
    if (index < 0 || index >= MAX_ACCOUNTS) throw tdataError('tdata 账号索引不合法');
    indices.push(index);
  }
  let mainIndex = indices[0];
  if (info.remaining() >= 4) {
    const candidate = info.i32();
    if (indices.includes(candidate)) mainIndex = candidate;
  }
  return { localKey, indices, mainIndex };
}

function parseMtpAuthorization(buffer) {
  const stream = new QDataStream(buffer);
  const first = stream.i32();
  const second = stream.i32();
  let userId;
  let mainDcId;
  if (first === -1 && second === -1) {
    userId = stream.i64().toString();
    mainDcId = stream.i32();
  } else {
    userId = String(first);
    mainDcId = second;
  }
  const keyCount = stream.i32();
  if (keyCount < 0 || keyCount > 20) throw tdataError('tdata 账号密钥数据不合法');
  const keys = new Map();
  for (let i = 0; i < keyCount; i++) {
    const dcId = stream.i32();
    const key = Buffer.from(stream.bytes(256));
    keys.set(dcId, key);
  }
  if (stream.remaining() >= 4) {
    const destroyCount = stream.i32();
    if (destroyCount >= 0 && destroyCount <= 20) {
      for (let i = 0; i < destroyCount; i++) {
        stream.i32();
        stream.bytes(256);
      }
    }
  }
  const authKey = keys.get(mainDcId) ?? null;
  if (!authKey) throw tdataError(`tdata 里没有找到主 DC（${mainDcId}）的登录密钥`);
  if (!DC_ADDRESSES[mainDcId]) throw tdataError(`不支持 DC ${mainDcId}`);
  return { userId, mainDcId, authKey };
}

function tryParseMtpBlock(decrypted, offset, length) {
  if (length <= 0 || offset + length > decrypted.length) return null;
  const block = decrypted.subarray(offset, offset + length);
  try {
    return parseMtpAuthorization(block);
  } catch {
    return null;
  }
}

function parseAccountData(decrypted) {
  const stream = new QDataStream(decrypted);
  let discovered = null;
  const fixed = new Set([0x05, 0x06, 0x07, 0x0a, 0x0c, 0x0d, 0x1d, 0x22, 0x57, 0x58]);
  while (stream.remaining() >= 4) {
    const start = stream.offset;
    const blockId = stream.i32();
    if (blockId === DBI_MTP_AUTHORIZATION) {
      const length = stream.i32();
      if (length <= 0 || length > stream.remaining()) break;
      const block = stream.bytes(length);
      const parsed = tryParseMtpBlock(block, 0, block.length);
      if (parsed) return parsed;
      break;
    }
    if (blockId === 0x00) {
      stream.bytes(4 + 256);
      continue;
    }
    if (blockId === 0x01) {
      stream.bytes(8);
      continue;
    }
    if (fixed.has(blockId)) {
      stream.bytes(4);
      continue;
    }
    const length = stream.i32();
    if (length <= 0 || length > stream.remaining()) break;
    stream.bytes(length);
  }
  // 某些版本的块顺序或定长块未覆盖时，按 4 字节对齐扫描 MtpAuthorization 块
  for (let offset = 0; offset + 8 <= decrypted.length; offset += 4) {
    if (decrypted.readInt32BE(offset) !== DBI_MTP_AUTHORIZATION) continue;
    const length = decrypted.readInt32BE(offset + 4);
    const parsed = tryParseMtpBlock(decrypted, offset + 8, length);
    if (parsed) return parsed;
  }
  throw tdataError('tdata 账号文件里没有找到登录密钥');
}

function sessionStringFor(dcId, authKey) {
  const address = Buffer.from(DC_ADDRESSES[dcId], 'ascii');
  const addressLength = Buffer.alloc(2);
  addressLength.writeUInt16BE(address.length, 0);
  const port = Buffer.alloc(2);
  port.writeUInt16BE(443, 0);
  const payload = Buffer.concat([Buffer.from([dcId]), addressLength, address, port, authKey]);
  return `1${payload.toString('base64')}`;
}

export async function readTdataAccounts(folder, { passcode = '' } = {}) {
  const input = String(folder ?? '').trim();
  if (!input || input.includes('\0')) throw tdataError('请填写 tdata 目录路径');
  let baseReal;
  try {
    baseReal = await realpath(resolve(input));
  } catch {
    throw tdataError('找不到 tdata 目录');
  }
  let info;
  try {
    info = await stat(baseReal);
  } catch {
    throw tdataError('找不到 tdata 目录');
  }
  if (!info.isDirectory()) throw tdataError('tdata 路径不是目录');
  const keyFile = await readFirstTdf(baseReal, ['key_datas', 'key_data'], MAX_KEY_FILE_BYTES).catch((error) => {
    if (/找不到 tdata 文件/.test(error?.message ?? '')) throw tdataError('找不到 key_datas，请选择 Telegram Desktop / AyuGram 的 tdata 目录');
    throw error;
  });
  const { localKey, indices, mainIndex } = parseKeyInfo(keyFile, String(passcode ?? ''));
  const accounts = [];
  for (const index of indices) {
    const dirName = computeDataNameKey(accountDataName(index));
    const accountFile = await readFirstTdf(baseReal, [`${dirName}s`, dirName], MAX_ACCOUNT_FILE_BYTES).catch((error) => {
      if (/找不到 tdata 文件/.test(error?.message ?? '')) throw tdataError('这个 tdata 版本不受支持：找不到账号数据文件');
      throw error;
    });
    const encrypted = new QDataStream(accountFile.payload).qbytearray();
    const decrypted = decryptLocal(encrypted, localKey, 'tdata 账号数据解密失败，可能已损坏');
    const auth = parseAccountData(decrypted);
    accounts.push({
      index,
      dcId: auth.mainDcId,
      userId: auth.userId,
      main: index === mainIndex,
      session: sessionStringFor(auth.mainDcId, auth.authKey),
    });
  }
  if (!accounts.length) throw tdataError('tdata 里没有找到已登录账号');
  accounts.sort((a, b) => Number(b.main) - Number(a.main) || a.index - b.index);
  return { version: keyFile.version, accounts };
}
