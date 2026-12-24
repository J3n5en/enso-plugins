const TRANSLATE_URL = 'https://index-translate.bilibili.com/v1/chat/completions';
const GOOGLE_URL = 'https://translation.googleapis.com/language/translate/v2';
const AZURE_URL = 'https://api.cognitive.microsofttranslator.com/translate';
const MODELS = ['Index-Translate-35B-A3B', 'Index-Translate-9B', 'Index-Translate-2B'];
const BODY_MODES = ['关闭', '手动', '自动'];
const LANGUAGES = ['中文', '英文', '日文', '韩文', '法文', '德文', '西班牙文', '俄文'];
const PROVIDER_OPTIONS = [
  'B 站 Index-Translate（默认）',
  'Google Cloud Translation v2',
  'Azure AI Translator v3',
];
const PROVIDER_LABELS = {
  bilibili: PROVIDER_OPTIONS[0],
  google: PROVIDER_OPTIONS[1],
  azure: PROVIDER_OPTIONS[2],
};
const PROVIDER_IDS = Object.keys(PROVIDER_LABELS);
const DEFAULT_PROVIDER = 'bilibili';
const LANGUAGE_CODES = {
  google: {
    中文: 'zh-CN',
    英文: 'en',
    日文: 'ja',
    韩文: 'ko',
    法文: 'fr',
    德文: 'de',
    西班牙文: 'es',
    俄文: 'ru',
  },
  azure: {
    中文: 'zh-Hans',
    英文: 'en',
    日文: 'ja',
    韩文: 'ko',
    法文: 'fr',
    德文: 'de',
    西班牙文: 'es',
    俄文: 'ru',
  },
};
const BATCH_LIMITS = {
  google: { maxItems: 128, maxChars: 5_000 },
  azure: { maxItems: 100, maxChars: 50_000 },
};
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
// net.fetch 不接受 signal / timeout，单次请求自己限时；总预算留在方法超时（120 秒）以内
const TIMING = { timeoutMs: 60_000, delays: [1_000, 2_000], deadlineMs: 110_000 };
const MAX_RETRY_AFTER_MS = 10_000;

function normalizeProvider(value) {
  if (typeof value === 'string') {
    if (PROVIDER_IDS.includes(value)) return value;
    for (const id of PROVIDER_IDS) if (PROVIDER_LABELS[id] === value) return id;
  }
  return DEFAULT_PROVIDER;
}

export function normalizeSettings(config) {
  const source = config && typeof config === 'object' ? config : {};
  return {
    thinking: typeof source.thinking === 'boolean' ? source.thinking : true,
    bodyMode: BODY_MODES.includes(source.bodyMode) ? source.bodyMode : '手动',
    targetLanguage: LANGUAGES.includes(source.targetLanguage) ? source.targetLanguage : '中文',
    model: MODELS.includes(source.model) ? source.model : MODELS[0],
    provider: normalizeProvider(source.provider),
  };
}

function readCredentials(config) {
  const source = config && typeof config === 'object' ? config : {};
  const text = (value) => (typeof value === 'string' ? value.trim() : '');
  return {
    googleApiKey: text(source.googleApiKey),
    azureApiKey: text(source.azureApiKey),
    azureRegion: text(source.azureRegion),
  };
}

function promptFor(language) {
  const target = LANGUAGES.includes(language) ? language : '中文';
  return `请将以下文本翻译为${target}，直接输出翻译结果，不要进行任何解释。\n\n`;
}

function requestBody(text, model, language) {
  return {
    model,
    messages: [{ role: 'user', content: `${promptFor(language)}${text}` }],
    temperature: 0,
    max_tokens: 2048,
    stream: false,
    chat_template_kwargs: { enable_thinking: false },
  };
}

function stripThink(content) {
  const marker = '</think>';
  const at = content.indexOf(marker);
  return (at === -1 ? content : content.slice(at + marker.length)).trim();
}

const aborted = () => Object.assign(new Error('翻译已取消'), { code: 'ABORTED' });

function guard(promise, ms, signal, onTimeout) {
  let timer;
  let onAbort;
  const stop = new Promise((resolve, reject) => {
    timer = setTimeout(() => (onTimeout ? reject(onTimeout()) : resolve()), ms);
    onAbort = () => reject(aborted());
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, stop]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  });
}

const sleep = (ms, signal) => guard(new Promise(() => {}), ms, signal);

function retryAfterMs(headers) {
  const key = Object.keys(headers ?? {}).find((k) => k.toLowerCase() === 'retry-after');
  const value = key ? String(headers[key]).trim() : '';
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

function createLimiter(limit) {
  let active = 0;
  const pending = [];
  const drain = () => {
    while (active < limit && pending.length > 0) {
      const item = pending.shift();
      if (item.cancelled) continue;
      active += 1;
      Promise.resolve()
        .then(item.job)
        .then(
          (value) => item.finish(null, value),
          (error) => item.finish(error),
        )
        .finally(() => {
          active -= 1;
          drain();
        });
    }
  };
  return (job, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(aborted());
        return;
      }
      const item = {
        job,
        cancelled: false,
        done: false,
        finish(error, value) {
          if (item.done) return;
          item.done = true;
          signal?.removeEventListener('abort', onAbort);
          if (error) reject(error);
          else resolve(value);
        },
      };
      const onAbort = () => {
        if (item.done) return;
        item.done = true;
        item.cancelled = true;
        reject(aborted());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      pending.push(item);
      drain();
    });
}

const LIMITERS = {
  bilibili: createLimiter(3),
  google: createLimiter(2),
  azure: createLimiter(2),
};

function bilibiliStatusError(status) {
  if (status === 401 || status === 403)
    return new Error(`翻译服务拒绝访问（HTTP ${status}），免费接口可能有调整，请稍后再试或更新插件`);
  if (status >= 400 && status < 500) return new Error(`翻译请求被拒绝（HTTP ${status}），可能是文本过长或格式不受支持`);
  if (status >= 500) return new Error(`翻译服务出错（HTTP ${status}），请稍后再试`);
  return new Error(`翻译失败（HTTP ${status}），服务返回了意外的响应`);
}

function bilibiliGiveUp(res, attempt) {
  const retried = attempt > 0 ? `已重试 ${attempt} 次，` : '';
  if (!res) return new Error(`网络连接失败，${retried}请检查网络后再试`);
  if (res.status === 429) return new Error('请求过于频繁，请稍后再试');
  return new Error(`翻译服务暂时不可用（HTTP ${res.status}），${retried}请稍后再试`);
}

function errorDetail(body) {
  if (typeof body !== 'string') return '';
  try {
    const data = JSON.parse(body);
    return JSON.stringify(data?.error ?? data ?? '');
  } catch {
    return body;
  }
}

function googleStatusError(status, body) {
  const detail = errorDetail(body);
  if (status === 400) {
    if (/API_KEY_INVALID|API key not valid|API key is invalid|keyInvalid/i.test(detail))
      return new Error('Google 翻译 API Key 无效，请检查插件设置');
    return new Error('Google 翻译请求被拒绝（HTTP 400），可能是文本过长或格式不受支持');
  }
  if (status === 401) return new Error('Google 翻译 API Key 无效或已过期，请检查插件设置');
  if (status === 403) {
    if (/Daily Limit Exceeded/i.test(detail))
      return new Error('Google 翻译每日配额已用完，请稍后再试或检查配额上限');
    if (/User Rate Limit Exceeded|rateLimitExceeded|RATE_LIMIT_EXCEEDED/i.test(detail))
      return new Error('Google 翻译请求过于频繁，请稍后再试');
    return new Error('Google 翻译拒绝访问（HTTP 403），请检查 API Key 权限或是否已启用 Cloud Translation API');
  }
  if (status >= 400 && status < 500)
    return new Error(`Google 翻译请求被拒绝（HTTP ${status}），请检查请求内容或插件设置`);
  if (status >= 500) return new Error(`Google 翻译服务出错（HTTP ${status}），请稍后再试`);
  return new Error(`Google 翻译失败（HTTP ${status}），服务返回了意外的响应`);
}

function googleGiveUp(res, attempt) {
  const retried = attempt > 0 ? `已重试 ${attempt} 次，` : '';
  if (!res) return new Error(`Google 翻译网络连接失败，${retried}请检查网络后再试`);
  if (res.status === 429)
    return new Error('Google 翻译请求过于频繁或已超出配额上限，请稍后再试或检查每日配额');
  return new Error(`Google 翻译服务暂时不可用（HTTP ${res.status}），${retried}请稍后再试`);
}

function azureStatusError(status) {
  if (status === 400) return new Error('Azure 翻译请求被拒绝（HTTP 400），可能是文本过长或格式不受支持');
  if (status === 401) return new Error('Azure 翻译 API Key 无效或已过期，请检查插件设置');
  if (status === 403) return new Error('Azure 翻译拒绝访问（HTTP 403），请检查 API Key 与区域（Region）是否正确');
  if (status >= 400 && status < 500)
    return new Error(`Azure 翻译请求被拒绝（HTTP ${status}），请检查请求内容或插件设置`);
  if (status >= 500) return new Error(`Azure 翻译服务出错（HTTP ${status}），请稍后再试`);
  return new Error(`Azure 翻译失败（HTTP ${status}），服务返回了意外的响应`);
}

function azureGiveUp(res, attempt) {
  const retried = attempt > 0 ? `已重试 ${attempt} 次，` : '';
  if (!res) return new Error(`Azure 翻译网络连接失败，${retried}请检查网络后再试`);
  if (res.status === 429) return new Error('Azure 翻译请求过于频繁或已超出配额上限，请稍后再试');
  return new Error(`Azure 翻译服务暂时不可用（HTTP ${res.status}），${retried}请稍后再试`);
}

function parseTranslationList(list, field) {
  if (!Array.isArray(list)) throw new Error('翻译响应缺少内容');
  return list.map((item) => {
    const value = item?.[field];
    if (typeof value !== 'string') throw new Error('翻译响应缺少内容');
    const translated = value.trim();
    if (!translated) throw new Error('翻译结果为空');
    return translated;
  });
}

const PROVIDERS = {
  bilibili: {
    id: 'bilibili',
    name: 'B 站翻译',
    timeoutMessage: '翻译服务响应超时，请稍后再试',
    missing() {
      return null;
    },
    build(text, language, context) {
      return {
        url: TRANSLATE_URL,
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(requestBody(text, context.settings.model, language)),
        },
      };
    },
    parse(res) {
      let data;
      try {
        data = JSON.parse(res.body);
      } catch {
        throw new Error('翻译响应无法解析');
      }
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new Error('翻译响应缺少内容');
      const translated = stripThink(content);
      if (!translated) throw new Error('翻译结果为空');
      return [translated];
    },
    statusError(status) {
      return bilibiliStatusError(status);
    },
    giveUp(res, attempt) {
      return bilibiliGiveUp(res, attempt);
    },
  },
  google: {
    id: 'google',
    name: 'Google 翻译',
    timeoutMessage: 'Google 翻译响应超时，请稍后再试',
    batch: BATCH_LIMITS.google,
    missing(credentials) {
      return credentials.googleApiKey ? null : '未配置 Google 翻译 API Key，请在插件设置里填写';
    },
    build(texts, language, context) {
      const target = LANGUAGE_CODES.google[language] ?? LANGUAGE_CODES.google['中文'];
      return {
        url: GOOGLE_URL,
        init: {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': context.credentials.googleApiKey,
          },
          body: JSON.stringify({ q: texts, target, format: 'text' }),
        },
      };
    },
    parse(res) {
      let data;
      try {
        data = JSON.parse(res.body);
      } catch {
        throw new Error('翻译响应无法解析');
      }
      return parseTranslationList(data?.data?.translations, 'translatedText');
    },
    statusError(status, body) {
      return googleStatusError(status, body);
    },
    giveUp(res, attempt) {
      return googleGiveUp(res, attempt);
    },
  },
  azure: {
    id: 'azure',
    name: 'Azure 翻译',
    timeoutMessage: 'Azure 翻译响应超时，请稍后再试',
    batch: BATCH_LIMITS.azure,
    missing(credentials) {
      if (!credentials.azureApiKey) return '未配置 Azure 翻译 API Key，请在插件设置里填写';
      if (!credentials.azureRegion) return '未配置 Azure 翻译区域（Region），请在插件设置里填写';
      return null;
    },
    build(texts, language, context) {
      const target = LANGUAGE_CODES.azure[language] ?? LANGUAGE_CODES.azure['中文'];
      return {
        url: `${AZURE_URL}?api-version=3.0&to=${encodeURIComponent(target)}`,
        init: {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'Ocp-Apim-Subscription-Key': context.credentials.azureApiKey,
            'Ocp-Apim-Subscription-Region': context.credentials.azureRegion,
          },
          body: JSON.stringify(texts.map((text) => ({ Text: text }))),
        },
      };
    },
    parse(res) {
      let data;
      try {
        data = JSON.parse(res.body);
      } catch {
        throw new Error('翻译响应无法解析');
      }
      if (!Array.isArray(data)) throw new Error('翻译响应缺少内容');
      return parseTranslationList(
        data.map((item) => item?.translations?.[0]),
        'text',
      );
    },
    statusError(status) {
      return azureStatusError(status);
    },
    giveUp(res, attempt) {
      return azureGiveUp(res, attempt);
    },
  },
};

function batchTexts(texts, { maxItems, maxChars }) {
  const batches = [];
  let current = [];
  let chars = 0;
  for (const text of texts) {
    const size = text.length;
    if (current.length > 0 && (current.length >= maxItems || chars + size > maxChars)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(text);
    chars += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

async function request(enso, provider, requestInit, { timeoutMs, delays, deadlineMs }, signal) {
  const start = Date.now();
  const minAttemptMs = Math.min(5_000, timeoutMs);
  const limiter = LIMITERS[provider.id];
  for (let attempt = 0; ; attempt += 1) {
    if (signal?.aborted) throw aborted();
    let res = null;
    try {
      res = await limiter(
        () => {
          // 排队等并发名额也花总预算；拿到名额后再算剩余时间，用完就超时且不发请求
          const remaining = deadlineMs - (Date.now() - start);
          if (remaining <= 0) throw new Error(provider.timeoutMessage);
          return guard(
            enso.net.fetch(requestInit.url, requestInit.init),
            Math.min(timeoutMs, remaining),
            signal,
            () => new Error(provider.timeoutMessage),
          );
        },
        signal,
      );
    } catch (error) {
      // 宿主把传输层失败报成 HOST_ERROR；权限、取消、本地超时都不重试
      if (error?.code !== 'HOST_ERROR' || signal?.aborted) throw error;
    }
    if (res?.status === 200) return res;
    if (res && !RETRYABLE.has(res.status)) throw provider.statusError(res.status, res.body);
    if (attempt >= delays.length) throw provider.giveUp(res, attempt);
    const hinted = res?.status === 429 ? retryAfterMs(res.headers) : null;
    if (hinted !== null && hinted > MAX_RETRY_AFTER_MS) throw provider.giveUp(res, attempt);
    const wait = hinted ?? Math.round(delays[attempt] * (1 + Math.random() * 0.25));
    if (Date.now() - start + wait > deadlineMs - minAttemptMs) throw provider.giveUp(res, attempt);
    await sleep(wait, signal);
  }
}

async function translateTexts(enso, providerId, texts, language, context, timing, signal) {
  const provider = PROVIDERS[providerId];
  const missing = provider.missing(context.credentials);
  if (missing) throw new Error(missing);
  const start = Date.now();
  const groups = provider.batch ? batchTexts(texts, provider.batch) : texts.map((text) => [text]);
  const results = [];
  for (const group of groups) {
    if (signal?.aborted) throw aborted();
    const remaining = timing.deadlineMs - (Date.now() - start);
    if (remaining <= 0) throw new Error(provider.timeoutMessage);
    const groupTiming = {
      timeoutMs: Math.max(1, Math.min(timing.timeoutMs, remaining)),
      delays: timing.delays,
      deadlineMs: remaining,
    };
    const input = provider.batch ? group : group[0];
    const res = await request(enso, provider, provider.build(input, language, context), groupTiming, signal);
    const translated = provider.parse(res);
    if (translated.length !== group.length) throw new Error('翻译响应缺少内容');
    results.push(...translated);
  }
  return results;
}

async function translateTextsWithFallback(enso, texts, target, timing, signal) {
  const raw = (await enso.config.get()) ?? {};
  const settings = normalizeSettings(raw);
  const credentials = readCredentials(raw);
  const language = LANGUAGES.includes(target) ? target : settings.targetLanguage;
  const providerId = settings.provider;
  const context = { settings, credentials };
  if (providerId === DEFAULT_PROVIDER) {
    return { texts: await translateTexts(enso, providerId, texts, language, context, timing, signal) };
  }
  const provider = PROVIDERS[providerId];
  const start = Date.now();
  const primaryBudget = Math.max(1, Math.floor(timing.deadlineMs / 2));
  const primaryTiming = {
    timeoutMs: Math.max(1, Math.min(timing.timeoutMs, primaryBudget)),
    delays: timing.delays,
    deadlineMs: primaryBudget,
  };
  let primaryError;
  try {
    const translated = await translateTexts(enso, providerId, texts, language, context, primaryTiming, signal);
    return { texts: translated };
  } catch (error) {
    if (error?.code === 'ABORTED' || signal?.aborted) throw error;
    primaryError = error;
  }
  const warning = `${provider.name}失败：${primaryError.message}；已回退默认 B 站翻译`;
  const remaining = timing.deadlineMs - (Date.now() - start);
  if (remaining <= 0) {
    throw new Error(`${provider.name}失败：${primaryError.message}；已无时间回退默认 B 站翻译`);
  }
  const fallbackTiming = {
    timeoutMs: Math.max(1, Math.min(timing.timeoutMs, remaining)),
    delays: timing.delays,
    deadlineMs: remaining,
  };
  try {
    const translated = await translateTexts(enso, DEFAULT_PROVIDER, texts, language, context, fallbackTiming, signal);
    return { texts: translated, warning };
  } catch (fallbackError) {
    if (fallbackError?.code === 'ABORTED' || signal?.aborted) throw fallbackError;
    throw new Error(`${provider.name}失败：${primaryError.message}；回退默认 B 站翻译也失败：${fallbackError.message}`);
  }
}

export async function translate(enso, text, target, timing = TIMING, signal) {
  if (typeof text !== 'string' || text.trim() === '') throw new Error('没有可翻译的文本');
  const result = await translateTextsWithFallback(enso, [text], target, timing, signal);
  return result.warning ? { text: result.texts[0], warning: result.warning } : { text: result.texts[0] };
}

export async function translateBatch(enso, texts, target, timing = TIMING, signal) {
  if (!Array.isArray(texts) || texts.length === 0) throw new Error('没有可翻译的文本');
  for (const text of texts) {
    if (typeof text !== 'string' || text.trim() === '') throw new Error('没有可翻译的文本');
  }
  const result = await translateTextsWithFallback(enso, texts, target, timing, signal);
  return result.warning
    ? { texts: result.texts, warning: result.warning }
    : { texts: result.texts };
}

export async function settings(enso) {
  return normalizeSettings(await enso.config.get());
}

export function activate(enso) {
  enso.renderer.handle('translate', (args, ctx) => translate(enso, args?.text, args?.target, TIMING, ctx?.signal));
  enso.renderer.handle('settings', () => settings(enso));
}
