import { randomUUID } from 'node:crypto';
import { list, matchesInterview } from './catalog.mjs';
import { INTERVIEW, mediaUrl, object, StudyError, token } from './fenbi.mjs';
import { plain } from './questions.mjs';

const MAX_PLAYLIST = 256 * 1024;
const MAX_RESOURCE = 8 * 1024 * 1024;
const CHUNK = 640 * 1024;
const VIRTUAL_ORIGIN = 'https://fenbi-media.invalid/';
const VOD_TAGS = new Set([
  '#EXTM3U', '#EXT-X-VERSION', '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-STREAM-INF', '#EXT-X-I-FRAME-STREAM-INF',
  '#EXT-X-MEDIA', '#EXT-X-TARGETDURATION', '#EXT-X-MEDIA-SEQUENCE', '#EXT-X-DISCONTINUITY-SEQUENCE',
  '#EXT-X-DISCONTINUITY', '#EXT-X-PLAYLIST-TYPE', '#EXT-X-ENDLIST', '#EXT-X-MAP', '#EXT-X-BYTERANGE',
  '#EXT-X-START', '#EXT-X-GAP', '#EXT-X-KEY', '#EXTINF',
]);

const positiveId = (value) => /^[1-9]\d{0,30}$/.test(token(value)) ? token(value) : '';
const paged = (value) => list(value, ['datas', 'data', 'list']) ?? [];

export async function interviewEpisodes(remote, interview) {
  const { subject, id } = interview;
  const response = await remote.mediaMetadata('episodes', { tiku_ids: id, tiku_prefix: subject, tiku_type: 5, ...INTERVIEW });
  const data = response?.data ?? response?.datas ?? response;
  const grouped = Object.hasOwn(object(data), id);
  const rows = paged(grouped ? data[id] : data);
  const episodes = new Map();
  for (const row of rows.slice(0, 24)) {
    if (!matchesInterview(row, interview, grouped)) continue;
    const episode = positiveId(row?.episodeId ?? row?.episode_id ?? row?.id);
    if (episode && !episodes.has(episode)) episodes.set(episode, plain(row.title).slice(0, 100) || '面试媒体 ' + (episodes.size + 1));
  }
  return episodes;
}

function rewritePlaylist(bytes, source, register) {
  const lines = bytes.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0]?.trim() !== '#EXTM3U' || lines.length > 12000) throw new StudyError('RESOURCE_FORMAT', '粉笔返回的播放列表无法识别。');
  const result = [];
  let childPlaylist = false;
  for (const raw of lines) {
    let line = raw.trim();
    if (!line) continue;
    if (!line.startsWith('#')) {
      result.push(register(mediaUrl(line, source), childPlaylist ? 'playlist' : 'segment'));
      childPlaylist = false;
      continue;
    }
    const tag = line.split(':', 1)[0];
    if (tag === '#EXT-X-STREAM-INF') childPlaylist = true;
    if (tag === '#EXT-X-SESSION-KEY' || (tag === '#EXT-X-KEY' && line !== '#EXT-X-KEY:METHOD=NONE')) {
      throw new StudyError('MEDIA_PROTECTED', '侧栏无法播放需要其他许可或密钥的面试媒体。');
    }
    if (!VOD_TAGS.has(tag)) continue;
    if (tag === '#EXTINF') line = line.split(',', 1)[0] + ',';
    const references = [];
    line = line.replace(/\bURI="([^"]+)"/g, (_whole, reference) => {
      if (!['#EXT-X-MEDIA', '#EXT-X-I-FRAME-STREAM-INF', '#EXT-X-MAP'].includes(tag)) {
        throw new StudyError('RESOURCE_FORMAT', '播放列表使用了无法核对的媒体引用。');
      }
      references.push(register(mediaUrl(reference, source), tag === '#EXT-X-MAP' ? 'segment' : 'playlist'));
      return 'URI=""';
    });
    if (/https?:|\/\/|\{\$|\bURI=(?!"")/i.test(line)) throw new StudyError('RESOURCE_FORMAT', '播放列表包含无法核对的媒体引用。');
    for (const reference of references) line = line.replace('URI=""', `URI="${reference}"`);
    result.push(line);
  }
  const text = result.join('\n') + '\n';
  if (Buffer.byteLength(text) > MAX_PLAYLIST * 2) throw new StudyError('RESOURCE_SIZE', '播放列表超出侧栏可读取的大小。');
  return text;
}

function directMime(bytes, mime) {
  if (mime === 'audio/mpeg' && (bytes.subarray(0, 3).toString('ascii') === 'ID3' ||
      (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0))) return mime;
  if (['video/mp4', 'audio/mp4'].includes(mime) && bytes.subarray(4, 8).toString('ascii') === 'ftyp') return mime;
  throw new StudyError('RESOURCE_FORMAT', '此媒体格式无法在侧栏播放。');
}

export async function openInterviewMedia(remote, episode) {
  const data = await remote.mediaMetadata('file', { content_id: 0, biz_type: 100, ...INTERVIEW }, episode);
  const values = data?.datas ?? data?.data ?? data;
  const rows = typeof values?.url === 'string' ? [values] : paged(values);
  const supported = [];
  for (const row of rows.slice(0, 24)) {
    const related = token(row?.episode_id ?? row?.episodeId);
    if (related && related !== episode) continue;
    try {
      const url = mediaUrl(row?.url);
      const playlist = Number(row.format) === 3 || /\.m3u8$/i.test(url.pathname);
      if (playlist || /\.(?:mp3|mp4|m4a)$/i.test(url.pathname)) supported.push({ url, playlist });
    } catch { /* unsupported provider or media format */ }
  }
  const selected = supported.find(({ playlist }) => playlist) ?? supported[0];
  if (!selected) throw new StudyError('RESOURCE_FORMAT', '粉笔未提供侧栏可播放的面试媒体。');
  const ticket = randomUUID();
  const resources = new Map();
  const references = new Map();
  const transfers = new Map();
  function register(url, format) {
    const key = format + ' ' + url.href;
    if (references.has(key)) return references.get(key);
    if (resources.size >= 4096) throw new StudyError('RESOURCE_SIZE', '面试媒体的分段数量过多。');
    const id = randomUUID();
    const reference = VIRTUAL_ORIGIN + id;
    resources.set(id, { address: url, format });
    references.set(key, reference);
    return reference;
  }
  const url = register(selected.url, selected.playlist ? 'playlist' : 'direct');

  async function load({ resource, format, start, end }) {
    const entry = resources.get(resource);
    if (!entry || entry.format !== format) throw new StudyError('INPUT', '无法识别当前播放资源。');
    const ranged = start !== undefined || end !== undefined;
    if (ranged && (format !== 'segment' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end <= start || end - start > MAX_RESOURCE)) throw new StudyError('INPUT', '请求的媒体分段范围无效。');
    const response = await remote.mediaResource(entry.address.href, format === 'playlist' ? MAX_PLAYLIST : MAX_RESOURCE,
      ranged ? { start, end } : undefined);
    const { bytes, mime } = response;
    if (format === 'playlist') return { text: rewritePlaylist(bytes, response.url, register) };
    const type = format === 'direct' ? directMime(bytes, mime) : null;
    if (format === 'segment' && /^(?:text\/|application\/(?:json|xml|javascript))/.test(mime ?? '')) {
      throw new StudyError('RESOURCE_FORMAT', '粉笔返回的内容不是媒体分段。');
    }
    if (transfers.size >= 4) transfers.delete(transfers.keys().next().value);
    const transfer = randomUUID();
    transfers.set(transfer, bytes);
    return { transfer, bytes: bytes.length, mime: type };
  }

  function chunk({ transfer, offset }) {
    const bytes = transfers.get(transfer);
    if (!bytes || !Number.isSafeInteger(offset) || offset < 0 || offset % CHUNK !== 0 || offset >= bytes.length) {
      throw new StudyError('INPUT', '媒体分段已关闭或读取位置无效。');
    }
    const end = Math.min(offset + CHUNK, bytes.length);
    const base64 = bytes.subarray(offset, end).toString('base64');
    if (end === bytes.length) transfers.delete(transfer);
    return { base64 };
  }

  return { ticket, playback: { ticket, url, playlist: selected.playlist, chunkSize: CHUNK }, load, chunk };
}
