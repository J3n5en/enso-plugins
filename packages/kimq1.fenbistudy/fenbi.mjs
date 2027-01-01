import manifest from './enso-plugin.json' with { type: 'json' };

export const TIKU = 'https://tiku.fenbi.com';
const LOGIN = 'https://login.fenbi.com';
const DISCUSSION = 'https://hera-webapp.fenbi.com/api/comment/list';
const NETWORK_DOMAINS = array(manifest?.permissions).includes('net.fetch')
  ? array(manifest?.net?.domains).filter((entry) => typeof entry === 'string') : [];

const version = [3, 0, 0, 0].join('.');
export const OLD = { app: 'web', kav: 100, av: 121, hav: 100, version };
export const NOW = { app: 'web', kav: 125, av: 127, hav: 125, version };
export const COMBINE = { kav: 121, av: 121, hav: 121, app: 'web' };
export const INTERVIEW = { kav: 100, av: 100, hav: 100, app: 'web' };
const MAX_BODY = 5 * 1024 * 1024;
const MAX_IMAGE = 640 * 1024;
const CONNECT_FAILURES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT']);

// An aggregate's top-level code may be copied from only the first attempt.
// Replay is safe only if every connection attempt clearly failed to connect.
function connectionNotEstablished(cause, depth = 0) {
  if (!cause || depth > 8) return false;
  if (cause.code != null && !CONNECT_FAILURES.has(cause.code)) return false;
  if (cause.errors === undefined && !(cause instanceof AggregateError)) return CONNECT_FAILURES.has(cause.code);
  if (!Array.isArray(cause.errors) || !cause.errors.length) return false;
  for (const part of cause.errors) if (!connectionNotEstablished(part, depth + 1)) return false;
  return true;
}
const IMAGE_TYPES = new Map([
  ['image/png', (b) => b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))],
  ['image/jpeg', (b) => b[0] === 255 && b[1] === 216 && b[2] === 255],
  ['image/gif', (b) => /^GIF8[79]a$/.test(b.toString('ascii', 0, 6))],
  ['image/webp', (b) => b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP'],
]);

export class StudyError extends Error {
  constructor(code, message, request) {
    super(message);
    this.code = code;
    this.request = request;
  }
}

export function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function array(value) {
  return Array.isArray(value) ? value : [];
}

export function token(value) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return '';
  const text = String(value).trim();
  return text.length <= 512 && !/[\x00-\x1f\x7f]/.test(text) ? text : '';
}

export function integer(value, fallback = null) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value.trim()))) {
    return fallback;
  }
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : fallback;
}

export function addQuery(url, query) {
  for (const [key, value] of Object.entries(query)) {
    if (value !== null && value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }
  return url;
}

export function accountCookie(input) {
  if (typeof input !== 'string' || input.length > 8192 || /[^\x20-\x7e]/.test(input)) {
    throw new StudyError('INVALID_COOKIE', '请粘贴单行 Cookie 值，长度不超过 8192 个字符。');
  }
  const cookie = input.trim();
  const pairs = cookie.replace(/;$/, '').split(';').map((part) => part.trim());
  if (!cookie || pairs.some((part) => !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+=[ -~]*$/.test(part))) {
    throw new StudyError('INVALID_COOKIE', '请填写粉笔请求的 Cookie 值，省略 Cookie: 前缀。');
  }
  return cookie;
}

export function contentUrl(value) {
  let url;
  try {
    if (typeof value !== 'string' || value.length > 8192 || /[\x00-\x20\x7f\\]/.test(value)) throw new Error();
    url = new URL(value, TIKU);
  } catch {
    throw new StudyError('UNSAFE_URL', '粉笔返回了无效的题目内容地址。');
  }
  const allowedHost = /^(?:[a-z0-9-]+\.)+(?:fenbi\.com|fbstatic\.cn)$/.test(url.hostname);
  if (!value || !allowedHost || url.username || url.password || url.port || url.hash ||
      !['https:', 'http:'].includes(url.protocol)) {
    throw new StudyError('UNSAFE_URL', '题目内容地址超出了粉笔的来源范围。');
  }
  url.protocol = 'https:';
  return url;
}

const MEDIA_HOSTS = new Set(['live.fenbi.com', 'hlsfiletxv5.fbstatic.cn', 'vod.fbstatic.cn']);
const MEDIA_API = 'https://ke.fenbi.com';

export function mediaUrl(raw, base) {
  if (typeof raw === 'string' && raw.length <= 8192 && !/[\x00-\x20\x7f\\]/.test(raw) && !/^(?:https:)?\/\/[^/]+:\d+/i.test(raw)) {
    try {
      const url = new URL(raw, base);
      if (url.protocol === 'https:' && MEDIA_HOSTS.has(url.hostname) && !url.username && !url.password && !url.port && !url.hash) return url;
    } catch { /* invalid URL */ }
  }
  throw new StudyError('UNSAFE_URL', '面试媒体地址不在支持的粉笔来源中。');
}

const TIKU_REQUESTS = new Map([
  ['/activity/userexamcategory/getCurrent', '当前考试'],
  ['/activity/userexamcategory/getUserSelectedList', '已选考试'],
  ['/activity/userexamcategory/listByParent', '考试目录'],
  ['/activity/userquiz/getCourseSetFavoriteQuiz', '账号默认科目'],
  ['/activity/userquiz/getUserQuestionInfo', '专项出题设置'],
  ['/activity/userquiz/updateUserTemplateInfo', '智能组卷设置'],
  ['/combine/exercise/getExercise', '读取原卷'],
  ['/combine/exercise/getPaperSolution', '真题解析'],
  ['/combine/exercise/getSolution', '练习解析'],
  ['/combine/exercise/getReport', '详细报告'],
  ['/combine/exercise/incrUpdate', '保存作答'],
  ['/combine/exercise/submit', '交卷'],
  ['/combine/collect/getCollect', '题目收藏状态'],
  ['/combine/collect/collect', '收藏题目'],
  ['/combine/collect/uncollect', '取消收藏'],
]);
const COURSE_REQUESTS = new Map([
  ['categories', '专项目录'], ['etRuleQuestion/categories', '专项目录'], ['pdpg/categories', '专项目录'],
  ['categories/home', '专项分类'], ['etRuleQuestion/question-list', '专项题单列表'],
  ['category-exercises-unfinished', '续卷查询'], ['exercises', '创建练习'], ['category-exercises', '历史记录'],
  ['subLabels', '真题标签'], ['subLabels/v2', '真题标签'],
  ['papers/', '真题目录'], ['papers/v2', '真题目录'], ['papers/recommend', '真题目录'],
  ['errors/keypoint-tree', '错题目录'], ['collects/keypoint-tree', '收藏目录'],
  ['questionIds', '错题列表'], ['universal/auth/solutions', '授权题目'], ['giants', '面试题列表'],
]);

function requestLabel(url, content) {
  if (content) {
    const host = url.origin === TIKU ? 'tiku.fenbi.com' : url.hostname.endsWith('.fbstatic.cn') ? '*.fbstatic.cn' : '*.fenbi.com';
    return { name: content === 'solutions' ? '静态解析' : '静态试题', host };
  }
  if (url.origin === LOGIN && url.pathname === '/api/users/info') return { name: '账号核验', host: 'login.fenbi.com' };
  if (url.origin === MEDIA_API) {
    const name = url.pathname.endsWith('/mediafile/meta') ? '面试媒体信息' : '面试媒体列表';
    return { name, host: 'ke.fenbi.com' };
  }
  if (url.origin !== TIKU) return null;
  const coursePath = /^\/api\/[a-z0-9_]+\/(.+)$/.exec(url.pathname)?.[1];
  const name = TIKU_REQUESTS.get(url.pathname) ?? COURSE_REQUESTS.get(coursePath);
  return name ? { name, host: 'tiku.fenbi.com' } : null;
}

function requestError(error, label, status) {
  const failure = error instanceof StudyError ? error : new StudyError('NETWORK', '无法连接粉笔服务，请检查网络后重试。');
  if (label) failure.request = { ...label, ...(Number.isInteger(status) && status >= 100 && status <= 599 && { http: status }),
    ...(failure.business && { business: failure.business }) };
  return failure;
}

function businessError(code, message, business) {
  const error = new StudyError(code, message);
  error.business = business;
  return error;
}

async function responseText(response, limit = MAX_BODY) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new StudyError('BAD_RESPONSE', '粉笔返回的内容过大。');
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function responseBytes(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) throw new StudyError('RESOURCE_FORMAT', '粉笔未返回媒体数据。');
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) throw new StudyError('RESOURCE_SIZE', '该内容超出侧栏可读取的大小。');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function checkStatus(status) {
  if (status >= 200 && status < 300) return;
  if (status === 400) throw new StudyError('BAD_REQUEST', '粉笔拒绝了请求（HTTP 400）。');
  if (status === 409) throw new StudyError('CONFLICT', '粉笔报告练习状态已变化（HTTP 409）。');
  if (status === 401) throw new StudyError('AUTH_REQUIRED', '粉笔登录已失效，请替换 Cookie。');
  if (status === 403) throw new StudyError('FORBIDDEN', '粉笔拒绝访问。请在官网核对登录、题库和会员权限。');
  if (status === 429) throw new StudyError('RATE_LIMIT', '粉笔限制了请求频率，请稍后手动重试。');
  if (status >= 300 && status < 400) throw new StudyError('REDIRECT', '粉笔返回了重定向，插件已停止请求。请在官网核对登录状态。');
  throw new StudyError(status >= 500 ? 'SERVER' : 'HTTP_ERROR', `粉笔请求失败（HTTP ${status}）。`);
}

function decodeResponse(text, activity = false, exerciseWrite = false) {
  if (!activity && !text.trim()) return null;
  let value;
  try {
    value = JSON.parse(text, (_key, field, context) => {
      if (typeof field === 'number' && Number.isInteger(field) && !Number.isSafeInteger(field) &&
          /^-?\d+$/.test(context.source)) return context.source;
      return field;
    });
  } catch {
    throw new StudyError('BAD_RESPONSE', '粉笔未返回有效的题库数据，请检查登录状态后重试。');
  }
  const { code, msg, message } = object(value);
  if (activity) {
    const status = typeof code === 'string' && /^-?\d+$/.test(code.trim()) ? Number(code) : code;
    if (msg === 'needPayment' || message === 'needPayment' || [400, 401, 403, 429, -400, -401, -403, -429].includes(status)) {
      throw new StudyError('ACTIVITY_REJECTED', '粉笔未接受学习时长。');
    }
    if (![0, 1, 200].includes(status)) throw new StudyError('BAD_RESPONSE', '粉笔未确认学习时长。');
    return value;
  }
  const number = Number(code);
  if (msg === 'needPayment' || message === 'needPayment') {
    throw businessError('FORBIDDEN', '此内容需要粉笔会员权限。', 'needPayment');
  }
  if (number === 401 || number === -401 || (number < 0 && /未登录|登录过期|loginRequired/i.test(`${msg ?? ''} ${message ?? ''}`))) {
    const business = number === 401 || number === -401 ? String(number) : '未登录';
    throw businessError('AUTH_REQUIRED', '粉笔登录已失效，请替换 Cookie。', business);
  }
  if (number === 403 || number === -403) throw businessError('FORBIDDEN', '粉笔拒绝访问此内容。', String(number));
  if (number === 429 || number === -429) throw businessError('RATE_LIMIT', '粉笔限制了请求频率，请稍后手动重试。', String(number));
  if (number < 0) throw businessError('REJECTED', '粉笔服务拒绝了此请求。请在官网核对账号和题库权限。', '业务拒绝');
  if (exerciseWrite) {
    // These writes can also succeed with an empty 2xx response. Only explicit
    // failures should stop the normal flow, without assuming a success code.
    const status = integer(code);
    if (status === 409) throw businessError('CONFLICT', '粉笔报告练习状态已变化（业务码 409）。', '409');
    const failed = status >= 400 && status <= 599;
    if (failed || value?.success === false) {
      throw businessError('BAD_RESPONSE', '粉笔未确认本次写入，请核对原卷。', failed ? String(status) : '业务拒绝');
    }
  }
  return value;
}

function exerciseWriteUrl(action, hint, query) {
  const path = `/combine/exercise/${action}`;
  if (hint === undefined) return addQuery(new URL(path, TIKU), query);
  let url;
  try {
    if (typeof hint !== 'string' || !hint || hint.length > 8192 || /[\x00-\x20\x7f\\]/.test(hint)) throw new Error();
    url = new URL(hint, TIKU);
    if (url.origin !== TIKU || url.pathname !== path || url.username || url.password || url.hash) throw new Error();
    for (const name of ['key', 'routecs', ...(query.examcatid ? ['examcatid'] : [])]) {
      const values = url.searchParams.getAll(name);
      if (values.length > 1 || (values.length && values[0] !== query[name])) throw new Error();
    }
    if (!url.searchParams.has('key')) throw new Error();
  } catch {
    throw new StudyError('WRITE_TARGET', '粉笔返回了无法确认的练习保存或交卷地址。当前作答已保留。');
  }
  const missing = new URLSearchParams(Object.entries(query).filter(([name]) => !url.searchParams.has(name)));
  if (missing.size) url.search += (url.search ? '\u0026' : '?') + missing;
  return url;
}

export function client(cookie, fetcher = globalThis.fetch) {
  // Apply the loaded manifest in addition to the narrower URL and credential rules on every hop.
  function send(url, init) {
    const allowed = NETWORK_DOMAINS.some((domain) => domain.startsWith('*.')
      ? url.hostname.endsWith(domain.slice(1)) : url.hostname === domain);
    if (!allowed) throw new StudyError('UNSAFE_URL', '插件清单未授权请求此域名。');
    return fetcher(url, init);
  }

  async function request(url, { method = 'GET', form, json, anonymous = false, content, budget, exerciseWrite } = {}) {
    const headers = { Accept: 'application/json' };
    const activity = method === 'POST' && url.origin === TIKU && url.pathname === '/activity/report/studyTime';
    const discussion = method === 'GET' && url.origin + url.pathname === DISCUSSION;
    if (!anonymous && (url.origin === TIKU || url.origin === MEDIA_API || discussion ||
      (url.origin === LOGIN && url.pathname === '/api/users/info'))) headers.Cookie = cookie;
    headers['Content-Type'] = form === undefined
      ? 'application/json;charset=UTF-8'
      : 'application/x-www-form-urlencoded;charset=UTF-8';
    const timeout = AbortSignal.timeout(12000);
    const init = {
      method,
      headers,
      redirect: 'manual',
      signal: budget ? AbortSignal.any([timeout, budget]) : timeout,
      body: form ?? (json === undefined ? undefined : JSON.stringify(json)),
    };
    let status;
    try {
      const response = await send(url, init);
      status = response.status;
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        checkStatus(status);
      }
      return decodeResponse(await responseText(response, discussion ? 1024 * 1024 : MAX_BODY), activity, exerciseWrite);
    } catch (error) {
      const failure = requestError(error, requestLabel(url, content), status);
      if (activity && !init.signal.aborted) {
        // A generic network error, aborted write, or failed response read may
        // have occurred after the server credited the interval.
        failure.activityRejected = [400, 401, 403, 429].includes(status) ||
          (status == null && (connectionNotEstablished(error?.cause) || failure.code === 'UNSAFE_URL')) ||
          (status >= 200 && status < 300 && failure.code === 'ACTIVITY_REJECTED');
      }
      throw failure;
    }
  }

  const api = (path, query = {}, options = {}) => {
    if (!/^\/(?:api|activity|combine)\/[A-Za-z0-9_/.-]+$/.test(path) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) {
      throw new StudyError('UNSAFE_URL', '无效的题库请求路径。');
    }
    return request(addQuery(new URL(path, TIKU), query), options);
  };

  async function document(envelope, field, query) {
    const source = object(object(envelope.data).staticUrl);
    let last = new StudyError('BAD_RESPONSE', '粉笔未提供可访问的题目内容。请核对题库权限。');
    // Share the former three-request time budget across distinct alternatives.
    const budget = AbortSignal.timeout(36000);
    const attempted = new Set();
    for (const address of array(source.urls)) {
      if (budget.aborted) break;
      try {
        const url = addQuery(contentUrl(address), query);
        if (attempted.has(url.href)) continue;
        attempted.add(url.href);
        const anonymous = url.origin !== TIKU || !['questions', 'solutions'].includes(field);
        const value = await request(url, { anonymous, content: field, budget });
        if (array(object(value)[field]).length) return value;
        last = new StudyError('BAD_RESPONSE', '粉笔返回的内容缺少题目。');
      } catch (error) {
        if (['AUTH_REQUIRED', 'FORBIDDEN', 'RATE_LIMIT', 'REDIRECT'].includes(error.code)) throw error;
        last = error;
      }
    }
    throw last;
  }

  async function image(address) {
    const url = contentUrl(address);
    try {
      const response = await send(url, { method: 'GET', headers: { Accept: 'image/png, image/jpeg, image/gif, image/webp' },
        redirect: 'manual', signal: AbortSignal.timeout(12000) });
      const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      const valid = IMAGE_TYPES.get(mime);
      if (!response.ok || !valid) {
        await response.body?.cancel().catch(() => {});
        checkStatus(response.status);
        throw new StudyError('RESOURCE_FORMAT', '该题图格式不受侧栏支持。');
      }
      const bytes = await responseBytes(response, MAX_IMAGE);
      if (!valid(bytes)) throw new StudyError('RESOURCE_FORMAT', '粉笔返回的题图数据无法识别。');
      return { mime, base64: bytes.toString('base64') };
    } catch (error) {
      if (error instanceof StudyError) {
        if (error.code === 'AUTH_REQUIRED') throw new StudyError('FORBIDDEN', '该题图需要粉笔提供可访问的图片地址。');
        throw error;
      }
      throw new StudyError('NETWORK', '无法读取粉笔题图，请稍后重试。');
    }
  }

  function mediaMetadata(action, query, episode) {
    const path = action === 'episodes' ? 'tiku_episodes_with_multi_type'
      : action === 'file' && /^[1-9]\d{0,30}$/.test(episode) ? `${episode}/mediafile/meta` : '';
    if (!path) throw new StudyError('INPUT', '无法识别面试媒体编号。');
    return request(addQuery(new URL('/api/gwy/v3/episodes/' + path, MEDIA_API), query));
  }

  async function mediaResource(address, limit, range) {
    let url = mediaUrl(address);
    try {
      const signal = AbortSignal.timeout(12000);
      for (let hop = 0; hop < 4; hop++) {
        const headers = {};
        if (url.hostname === 'live.fenbi.com') headers.Cookie = cookie;
        if (range) headers.Range = `bytes=${range.start}-${range.end - 1}`;
        const response = await send(url, { method: 'GET', headers, redirect: 'manual', signal });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          await response.body?.cancel().catch(() => {});
          const next = response.headers.get('location');
          if (!next || hop === 3) throw new StudyError('REDIRECT', '粉笔媒体地址重定向过多或缺失。');
          url = mediaUrl(next, url);
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          if (response.status === 401) throw new StudyError('FORBIDDEN', '粉笔未授权此面试媒体。');
          checkStatus(response.status);
        }
        if (range) {
          const actual = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/.exec(response.headers.get('content-range') ?? '');
          if (response.status !== 206 || !actual || Number(actual[1]) !== range.start || Number(actual[2]) !== range.end - 1) {
            await response.body?.cancel().catch(() => {});
            throw new StudyError('RESOURCE_FORMAT', '粉笔媒体分段的字节范围无法核对。');
          }
        }
        const bytes = await responseBytes(response, limit);
        if (!bytes.length || (range && bytes.length !== range.end - range.start)) {
          throw new StudyError('RESOURCE_FORMAT', '粉笔未返回完整的媒体分段。');
        }
        const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
        return { bytes, mime, url };
      }
    } catch (error) {
      if (error instanceof StudyError) throw error;
      throw new StudyError('NETWORK', '无法读取粉笔面试媒体，请稍后重试。');
    }
  }

  function exerciseWrites(data, query) {
    const save = exerciseWriteUrl('incrUpdate', data.updateUserAnswerUrl, query);
    const submit = exerciseWriteUrl('submit', data.submitUrl, query);
    return {
      save: (update) => request(save, { method: 'POST', json: [update], exerciseWrite: true }),
      submit: () => request(submit, { method: 'POST', json: {}, exerciseWrite: true }),
    };
  }

  async function profile() {
    const response = object(await request(addQuery(new URL('/api/users/info', LOGIN), OLD)));
    const data = object(response.data ?? response);
    const id = token(data.userId ?? data.id);
    if (!id || !/^[1-9]\d{0,30}$/.test(id)) {
      throw new StudyError('BAD_RESPONSE', '粉笔未返回可核对的账号身份。已保留现有登录记录。');
    }
    return id;
  }

  function discussion(targetId, targetType, score, budget) {
    const url = addQuery(new URL(DISCUSSION), { targetId, targetType, score, commentNum: 20, ...NOW });
    return request(url, { budget });
  }

  return { api, document, exerciseWrites, profile, image, mediaMetadata, mediaResource, discussion };
}
