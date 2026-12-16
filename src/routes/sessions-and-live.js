/**
 * 会话映射、上下文护栏、模型/思考强度管理与实时围观 HTTP 路由模块 (src/routes/sessions-and-live.js)
 */
import fs from 'node:fs';
import path from 'node:path';
import { detectSystemProxy, proxyAwareFetch } from '../system-proxy.js';
import {
  AGY_EFFORT_OPTIONS,
  DEFAULT_AGY_MODEL,
  normalizeContextGuardConfig,
  pickBestAvailableAgyModel,
} from '../agy-client.js';
import {
  isExternalChatBackendMode,
  maskExternalApiConfig,
  normalizeExternalApiConfig,
} from '../external-chat-backend.js';
import {
  parsePlatformKey,
  validateRouteSessionTarget,
} from '../platform-key.js';

const REASONING_EFFORT_OPTIONS = ['low', 'high', 'max'];
const REASONING_EFFORT_DEFAULT = 'max';
const REASONING_EFFORT_NONE = 'none';
const AGY_DEFAULT_MODEL = DEFAULT_AGY_MODEL;
const AGY_DEFAULT_EFFORT = 'low';
const LIVE_TRANSLATE_CACHE_MAX = 200;

function stripCodeIdentifiersForLangDetect(text) {
  return String(text || '')
    .replace(/\bhttps?:\S+/gi, ' ')
    .replace(/\b(?:qq|wechat|bili|douyin|group|private|conv|session)[-_:]\S+/gi, ' ')
    .replace(/\b[A-Za-z0-9]*_[A-Za-z0-9_]+\b/g, ' ')
    .replace(/\b[a-z]+[A-Z][A-Za-z0-9]*\b/g, ' ');
}

export function shouldTranslateThinkingText(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  const prose = stripCodeIdentifiersForLangDetect(s);
  const proseLatinCount = (prose.match(/[A-Za-z]/g) || []).length;
  const cjkCount = (prose.match(/[\u4e00-\u9fff]/g) || []).length;
  if (proseLatinCount < 10) return false;
  const hasEnglishPhrase = /\b[A-Za-z]{2,}(?:'[A-Za-z]+)?\s+[A-Za-z]{1,}(?:'[A-Za-z]+)?\s+[A-Za-z]{2,}\b/.test(prose);
  const hasEnglishReasoningKw = /\b(?:the|and|for|with|that|this|from|user|let's|lets|should|need|will|check|reply|send|message|because|since|about|want|wants|asking|asked|thinking|response)\b/i.test(prose);
  if (hasEnglishPhrase || hasEnglishReasoningKw) return true;
  if (cjkCount >= 8 && cjkCount * 2 >= proseLatinCount) return false;
  return true;
}

function validateTranslatedOutput(inputChunk, outputChunk) {
  const out = String(outputChunk || '').trim();
  if (!out) throw new Error('empty_translation');
  if (/^MYMEMORY WARNING/i.test(out)) throw new Error('mymemory_quota_exceeded');
  const inTrim = String(inputChunk || '').trim();
  const outCjk = (out.match(/[\u4e00-\u9fff]/g) || []).length;
  if (out === inTrim && shouldTranslateThinkingText(inTrim)) {
    throw new Error('untranslated_echo');
  }
  if (outCjk === 0 && (inTrim.match(/[A-Za-z]/g) || []).length >= 12) {
    throw new Error('no_cjk_in_translation');
  }
  return out;
}

function splitTranslateChunks(text, maxLen = 1200) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const chunks = [];
  let buf = '';
  for (const para of clean.split(/\n+/)) {
    if ((buf ? buf.length + 1 : 0) + para.length <= maxLen) {
      buf = buf ? `${buf}\n${para}` : para;
      continue;
    }
    if (buf) {
      chunks.push(buf);
      buf = '';
    }
    if (para.length <= maxLen) {
      buf = para;
      continue;
    }
    for (let i = 0; i < para.length; i += maxLen) {
      chunks.push(para.slice(i, i + maxLen));
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

const HTTPS_SCHEME = ['https:', ''].join('/');
const BING_CN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function translateChunkViaClients5(chunk, fetchFn) {
  const host = ['clients5', 'google', 'com'].join('.');
  const url = `${HTTPS_SCHEME}/${host}/translate_a/t?client=dict-chrome-ex&sl=en&tl=zh-CN&q=${encodeURIComponent(chunk)}`;
  const res = await fetchFn(url, {
    headers: { 'user-agent': BING_CN_UA },
    signal: AbortSignal.timeout(4000),
  });
  if (!res?.ok) throw new Error(`clients5 HTTP ${res?.status || 'err'}`);
  const data = await res.json();
  let out = '';
  if (Array.isArray(data)) {
    if (typeof data[0] === 'string') out = data[0];
    else if (Array.isArray(data[0])) {
      out = data.map((seg) => (Array.isArray(seg) ? String(seg[0] || '') : String(seg || ''))).join('');
    }
  } else if (typeof data?.sentences?.[0]?.trans === 'string') {
    out = data.sentences.map((s) => String(s?.trans || '')).join('');
  }
  if (!out) throw new Error('clients5 invalid payload');
  return validateTranslatedOutput(chunk, out);
}

async function translateChunkViaGoogleApis(chunk, fetchFn) {
  const host = ['translate', 'googleapis', 'com'].join('.');
  const url = `${HTTPS_SCHEME}/${host}/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=${encodeURIComponent(chunk)}`;
  const res = await fetchFn(url, {
    headers: { 'user-agent': BING_CN_UA },
    signal: AbortSignal.timeout(4000),
  });
  if (!res?.ok) throw new Error(`googleapis HTTP ${res?.status || 'err'}`);
  const data = await res.json();
  if (Array.isArray(data?.[0])) {
    const joined = data[0].map((seg) => (Array.isArray(seg) ? String(seg[0] || '') : '')).join('');
    if (joined.trim()) return validateTranslatedOutput(chunk, joined);
  }
  throw new Error('googleapis invalid payload');
}

let bingCnSessionCache = null; // { ig, iid, key, token, cookie, expiresAt }

async function fetchBingCnTranslatorSession(fetchFn, { force = false } = {}) {
  const now = Date.now();
  if (!force && bingCnSessionCache && bingCnSessionCache.expiresAt > now) {
    return bingCnSessionCache;
  }
  const page = await fetchFn('https://cn.bing.com/translator', {
    headers: { 'user-agent': BING_CN_UA },
    signal: AbortSignal.timeout(4500),
  });
  if (!page?.ok) throw new Error(`bing-cn page HTTP ${page?.status || 'err'}`);
  const html = await page.text();
  const ig = html.match(/IG:"([^"]+)"/)?.[1] || '';
  const params = html.match(/params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)"/)
    || html.match(/params_RichTranslateHelper\s*=\s*\[(\d+),"([^"]+)"/);
  const iid = html.match(/data-iid="(translator\.\d+)"/)?.[1] || 'translator.5028';
  const rawSetCookie = typeof page.headers?.getSetCookie === 'function' ? page.headers.getSetCookie() : [];
  const cookie = Array.isArray(rawSetCookie) ? rawSetCookie.map((c) => String(c).split(';')[0]).filter(Boolean).join('; ') : '';
  if (!ig || !params) throw new Error('bing-cn missing token');
  bingCnSessionCache = {
    ig,
    iid,
    key: params[1],
    token: params[2],
    cookie,
    expiresAt: now + 5 * 60_000,
  };
  return bingCnSessionCache;
}

let edgeMsTokenCache = { token: '', expiresAt: 0 };

async function getEdgeMsTranslatorToken(httpFn, { force = false } = {}) {
  const now = Date.now();
  if (!force && edgeMsTokenCache.token && edgeMsTokenCache.expiresAt > now) {
    return edgeMsTokenCache.token;
  }
  const edgeAuthHost = ['edge', 'microsoft', 'com'].join('.');
  const res = await httpFn(`${HTTPS_SCHEME}/${edgeAuthHost}/translate/auth`, {
    method: 'GET',
    headers: { 'user-agent': BING_CN_UA },
    signal: AbortSignal.timeout(3500),
  });
  if (!res?.ok) throw new Error(`edge-auth HTTP ${res?.status || 'err'}`);
  const jwt = String(await res.text() || '').trim();
  if (!jwt || jwt.split('.').length < 2) throw new Error('edge-auth invalid jwt');
  edgeMsTokenCache = { token: jwt, expiresAt: now + 7 * 60_000 };
  return jwt;
}

async function translateChunkViaEdgeMs(chunk, fetchFn) {
  const candidates = fetchFn === proxyAwareFetch ? [fetch, proxyAwareFetch] : [fetchFn];
  const apiHost = ['api-edge', 'cognitive', 'microsofttranslator', 'com'].join('.');
  let lastErr = null;
  for (const httpFn of candidates) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const jwt = await getEdgeMsTranslatorToken(httpFn, { force: attempt > 0 });
        const url = `${HTTPS_SCHEME}/${apiHost}/translate?api-version=3.0&from=en&to=zh-Hans`;
        const res = await httpFn(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${jwt}`,
            'user-agent': BING_CN_UA,
          },
          body: JSON.stringify([{ Text: String(chunk || '') }]),
          signal: AbortSignal.timeout(4000),
        });
        if ((res?.status === 401 || res?.status === 403) && attempt === 0) {
          edgeMsTokenCache = { token: '', expiresAt: 0 };
          continue;
        }
        if (!res?.ok) throw new Error(`edge-ms HTTP ${res?.status || 'err'}`);
        const data = await res.json();
        const translated = String(data?.[0]?.translations?.[0]?.text || '').trim();
        return validateTranslatedOutput(chunk, translated);
      } catch (err) {
        lastErr = err;
      }
    }
  }
  throw lastErr || new Error('edge-ms failed');
}

async function translateChunkViaYoudaoCn(chunk, fetchFn) {
  const directFn = fetchFn === proxyAwareFetch ? fetch : fetchFn;
  const ydHost = ['fanyi', 'youdao', 'com'].join('.');
  const lines = String(chunk || '').split('\n');
  const outLines = [];
  let buf = [];
  let bufLen = 0;
  const flushBuf = async (arr) => {
    const joined = arr.join('\n').trim();
    if (!joined) return '';
    if (!shouldTranslateThinkingText(joined)) return arr.join('\n');
    const url = `${HTTPS_SCHEME}/${ydHost}/translate?doctype=json&type=EN2ZH_CN&i=${encodeURIComponent(joined)}`;
    const res = await directFn(url, {
      method: 'GET',
      headers: { 'user-agent': BING_CN_UA, referer: `${HTTPS_SCHEME}/${ydHost}/` },
      signal: AbortSignal.timeout(3500),
    });
    if (!res?.ok) throw new Error(`youdao HTTP ${res?.status || 'err'}`);
    const data = await res.json();
    if (Number(data?.errorCode) !== 0 || !Array.isArray(data?.translateResult)) {
      throw new Error(`youdao errorCode ${data?.errorCode ?? 'unknown'}`);
    }
    const text = data.translateResult
      .map((row) => (Array.isArray(row) ? row.map((item) => String(item?.tgt ?? '')).join('') : ''))
      .join('\n');
    return validateTranslatedOutput(joined, text);
  };
  for (const line of lines) {
    if (bufLen + line.length > 420 && buf.length > 0) {
      outLines.push(await flushBuf(buf));
      buf = [];
      bufLen = 0;
    }
    buf.push(line);
    bufLen += line.length + 1;
  }
  if (buf.length > 0) outLines.push(await flushBuf(buf));
  return validateTranslatedOutput(chunk, outLines.join('\n'));
}

async function translateChunkViaBingCn(chunk, fetchFn) {
  const directFn = fetchFn === proxyAwareFetch ? fetch : fetchFn;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const sess = await fetchBingCnTranslatorSession(directFn, { force: attempt > 0 });
    const url = `https://cn.bing.com/ttranslatev3?isVertical=1&IG=${encodeURIComponent(sess.ig)}&IID=${encodeURIComponent(sess.iid)}.1`;
    const headers = {
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': BING_CN_UA,
      referer: 'https://cn.bing.com/translator',
      origin: 'https://cn.bing.com',
      ...(sess.cookie ? { cookie: sess.cookie } : {}),
    };
    const res = await directFn(url, {
      method: 'POST',
      headers,
      body: new URLSearchParams({
        fromLang: 'en',
        text: String(chunk || ''),
        to: 'zh-Hans',
        token: sess.token,
        key: sess.key,
      }),
      signal: AbortSignal.timeout(4500),
    });
    if ((res?.status === 401 || res?.status === 403) && attempt === 0) {
      bingCnSessionCache = null;
      continue;
    }
    if (!res?.ok) throw new Error(`bing-cn HTTP ${res?.status || 'err'}`);
    const data = await res.json();
    const translated = String(data?.[0]?.translations?.[0]?.text || '').trim();
    if (!translated) throw new Error('bing-cn empty translation');
    return translated;
  }
  throw new Error('bing-cn auth retry failed');
}

async function translateChunkViaMyMemory(chunk, fetchFn) {
  const part = String(chunk || '').slice(0, 480);
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(part)}&langpair=en|zh-CN`;
  const res = await fetchFn(url, { signal: AbortSignal.timeout(4500) });
  if (!res?.ok) throw new Error(`mymemory HTTP ${res?.status || 'err'}`);
  const data = await res.json();
  const translated = String(data?.responseData?.translatedText || '').trim();
  if (!translated || Number(data?.responseStatus) >= 400) {
    throw new Error('mymemory invalid payload');
  }
  return translated;
}

async function runSingleProviderTranslate(provider, text, fetchFn) {
  const chunks = splitTranslateChunks(text, provider.maxChunk);
  const out = [];
  for (const ch of chunks) {
    if (!shouldTranslateThinkingText(ch)) {
      out.push(ch);
    } else {
      out.push(await provider.fn(ch, fetchFn));
    }
  }
  const merged = out.join('\n').trim();
  if (!merged) throw new Error(`${provider.name} empty merged`);
  return { ok: true, text: merged, provider: provider.name };
}

export async function translateThinkingMultiProvider(text, fetchFn = proxyAwareFetch) {
  const pClients5 = { name: 'clients5', maxChunk: 1200, fn: translateChunkViaClients5 };
  const pGoogleApis = { name: 'googleapis', maxChunk: 1200, fn: translateChunkViaGoogleApis };
  const pEdgeMs = { name: 'edge-ms', maxChunk: 2400, fn: translateChunkViaEdgeMs };
  const pYoudaoCn = { name: 'youdao-cn', maxChunk: 900, fn: translateChunkViaYoudaoCn };
  const pBingCn = { name: 'bing-cn', maxChunk: 900, fn: translateChunkViaBingCn };
  const pMyMemory = { name: 'mymemory', maxChunk: 480, fn: translateChunkViaMyMemory };

  if (fetchFn === proxyAwareFetch) {
    const hasSystemProxy = Boolean(detectSystemProxy()?.proxyUrl);
    const tier1 = hasSystemProxy
      ? [pClients5, pGoogleApis]
      : [pClients5, pGoogleApis, pBingCn];
    try {
      return await Promise.any(tier1.map((p) => runSingleProviderTranslate(p, text, fetchFn)));
    } catch {}
    const tier2 = hasSystemProxy ? [pBingCn, pMyMemory] : [pMyMemory];
    try {
      return await Promise.any(tier2.map((p) => runSingleProviderTranslate(p, text, fetchFn)));
    } catch {}
    return { ok: false, text, provider: '' };
  }

  const sequentialProviders = [pClients5, pGoogleApis, pEdgeMs, pBingCn, pYoudaoCn, pMyMemory];
  for (const p of sequentialProviders) {
    try {
      return await runSingleProviderTranslate(p, text, fetchFn);
    } catch {}
  }
  return { ok: false, text, provider: '' };
}

/**
 * 创建会话查看、上下文换新护栏、引擎模型管理、实时围观与重置路由处理器。
 * @param {object} ctx - 共享桥接上下文（可变状态一律通过属性读取，不在外层闭包缓存快照）
 */
export function createSessionsAndLiveRoutes(ctx) {
  let modelCatalogInFlight = null;
  const modelCatalogErrorLogged = new Set();
  const liveTranslateCache = new Map(); // origText -> { text, provider } (LRU max 200)

  function normalizeSessionOverrideKey(rawKey, defaultKind = '') {
    const raw = String(rawKey ?? '').trim();
    if (!raw || raw === '*') return { ok: false, error: 'key 不能为空或通配符' };
    let candidate = raw;
    if (/^\d+$/.test(raw) && (defaultKind === 'group' || defaultKind === 'private')) {
      candidate = `${defaultKind}:${raw}`;
    } else if (/^(qq|wechat):(\d+)$/i.test(raw) && (defaultKind === 'group' || defaultKind === 'private')) {
      const m = /^(qq|wechat):(\d+)$/i.exec(raw);
      candidate = `${m[1].toLowerCase()}:${defaultKind}:${m[2]}`;
    }
    const parsed = parsePlatformKey(candidate);
    if (!parsed) {
      return { ok: false, error: 'key 格式应为 qq:group:<id> / qq:private:<id> / wechat:group:<id> / wechat:private:<id>' };
    }
    let canonical = parsed.key;
    if (!parsed.explicit) {
      const validated = validateRouteSessionTarget(parsed.key, undefined, ctx);
      if (validated.ok && validated.key) {
        canonical = validated.key;
      } else {
        const ck = typeof ctx.canonicalV2Key === 'function' ? String(ctx.canonicalV2Key(parsed.key) || '').trim() : '';
        if (/^(?:qq|wechat):(?:group|private):\d+$/i.test(ck)) {
          canonical = ck;
        } else if (typeof ctx.resolveSessionPlatform !== 'function') {
          canonical = `qq:${parsed.bareKey}`;
        } else {
          const res = ctx.resolveSessionPlatform(parsed.key);
          if (res?.status === 'ambiguous') {
            return { ok: false, error: validated.error || '跨平台 ID 撞号，请指定 qq:/wechat: 前缀' };
          }
          canonical = `qq:${parsed.bareKey}`;
        }
      }
    }
    const finalParsed = parsePlatformKey(canonical) || parsed;
    return { ok: true, key: canonical, bareKey: finalParsed.bareKey, parsed: finalParsed };
  }

  function findSessionModelOverride(overridesMap, key) {
    if (!overridesMap || typeof overridesMap !== 'object') return null;
    const norm = normalizeSessionOverrideKey(key);
    const candidates = [];
    const pushCand = (v) => {
      const s = String(v || '').trim();
      if (s && !candidates.includes(s)) candidates.push(s);
    };
    pushCand(key);
    if (norm.ok) {
      pushCand(norm.key);
      if (norm.parsed?.platform === 'qq') pushCand(norm.bareKey);
    }
    for (const c of candidates) {
      const entry = overridesMap[c];
      if (entry && typeof entry === 'object' && typeof entry.model === 'string' && entry.model.trim()) {
        return {
          model: entry.model.trim(),
          effort: typeof entry.effort === 'string' ? entry.effort.trim().toLowerCase() : '',
        };
      }
    }
    return null;
  }

  function findLiveSessionIdForKey(key) {
    const sessions = ctx.state?.sessions;
    if (!sessions || typeof sessions !== 'object') return '';
    const norm = normalizeSessionOverrideKey(key);
    const candidates = [String(key || '').trim()];
    if (norm.ok) {
      candidates.push(norm.key);
      if (norm.parsed?.platform === 'qq') candidates.push(norm.bareKey);
    }
    for (const c of candidates) {
      if (c && typeof sessions[c] === 'string' && sessions[c]) return sessions[c];
    }
    return '';
  }

  function collectOverriddenSessionIds() {
    const out = new Set();
    const overrides = ctx.cfg?.agy?.sessionModelOverrides;
    const sessions = ctx.state?.sessions;
    if (!overrides || typeof overrides !== 'object' || !sessions || typeof sessions !== 'object') return out;
    for (const [sessKey, sid] of Object.entries(sessions)) {
      if (typeof sid !== 'string' || !sid) continue;
      if (findSessionModelOverride(overrides, sessKey)) out.add(sid);
    }
    return out;
  }

  async function collectConnectedChatTargets(globalModel, globalEffort) {
    const cfgNow = ctx.cfg;
    const stateNow = ctx.state;
    const overrides = cfgNow.agy?.sessionModelOverrides || {};
    let contacts = ctx.memContactsCache || { friendMap: new Map(), groupMap: new Map() };
    try {
      ctx.seedContactsCacheFromDisk?.();
      contacts = await Promise.race([
        ctx.getMemContactsCached(),
        new Promise((resolve) => setTimeout(() => resolve(ctx.memContactsCache || contacts), 600)),
      ]);
    } catch {}

    const targetsMap = new Map();
    const pushTarget = (raw, defaultKind = '') => {
      const norm = normalizeSessionOverrideKey(raw, defaultKind);
      if (!norm.ok) return;
      if (!targetsMap.has(norm.key)) {
        targetsMap.set(norm.key, norm);
      }
    };

    for (const g of (Array.isArray(cfgNow.allow?.groups) ? cfgNow.allow.groups : [])) {
      pushTarget(g, 'group');
    }
    for (const p of (Array.isArray(cfgNow.allow?.private) ? cfgNow.allow.private : [])) {
      pushTarget(p, 'private');
    }
    if (cfgNow.ownerQQ) {
      pushTarget(String(cfgNow.ownerQQ), 'private');
    }
    for (const sk of Object.keys(stateNow.sessions || {})) {
      pushTarget(sk);
    }
    if (ctx.socialV2?.conversations instanceof Map) {
      for (const ck of ctx.socialV2.conversations.keys()) {
        pushTarget(ck);
      }
    }
    for (const ok of Object.keys(overrides)) {
      pushTarget(ok);
    }

    try {
      const missingGids = [];
      for (const norm of targetsMap.values()) {
        if (norm.parsed?.kind === 'group' && (!norm.parsed.explicit || norm.parsed.platform === 'qq')) {
          missingGids.push(norm.parsed.id);
        }
      }
      if (missingGids.length > 0 && typeof ctx.ensureMissingGroupNames === 'function') {
        await Promise.race([
          ctx.ensureMissingGroupNames(missingGids),
          new Promise((resolve) => setTimeout(resolve, 600)),
        ]);
      }
    } catch {}

    const overviewCacheRef = { profiles: null };
    const ownerStr = String(cfgNow.ownerQQ ?? '').trim();
    const list = [];
    for (const norm of targetsMap.values()) {
      const { key, parsed } = norm;
      const meta = typeof ctx.resolveSessionDisplayMeta === 'function'
        ? (ctx.resolveSessionDisplayMeta(key, contacts, overviewCacheRef) || {})
        : {};
      const ov = findSessionModelOverride(overrides, key);
      const isOwner = parsed.kind === 'private' && Boolean(ownerStr) && parsed.id === ownerStr;
      list.push({
        key,
        kind: parsed.kind,
        platform: parsed.platform || 'qq',
        rawId: parsed.id,
        displayName: String(meta.displayName || '').trim(),
        owner: isOwner,
        override: ov,
        effectiveModel: ov?.model || globalModel,
        effectiveEffort: ov?.effort || globalEffort,
      });
    }

    list.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'group' ? -1 : 1;
      if (a.owner !== b.owner) return a.owner ? -1 : 1;
      const aOv = a.override ? 0 : 1;
      const bOv = b.override ? 0 : 1;
      if (aOv !== bOv) return aOv - bOv;
      const aName = a.displayName || a.rawId;
      const bName = b.displayName || b.rawId;
      return aName.localeCompare(bName, 'zh-CN');
    });
    return list;
  }

  return async function handleSessionsAndLiveRoutes(req, res, url, { readBody, sendJson }) {
    const cfg = ctx.cfg;
    const state = ctx.state;
    const currentMode = ctx.currentMode;
    const isAgyBackend = Boolean(ctx.isAgyBackend);
    const api = ctx.api;
    const ROOT = ctx.ROOT;
    const readConfigObject = ctx.readConfigObject;
    const atomicWriteJson = ctx.atomicWriteJson;
    const log = ctx.log;
    const appendActivity = ctx.appendActivity;
    const withTimeout = ctx.withTimeout;
    const unwrap = ctx.unwrap;
    const DSH_CONTROL_TIMEOUT_MS = ctx.DSH_CONTROL_TIMEOUT_MS;

    // ── 会话查看与 AstrBot 式上下文定量换新护栏 ─────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      let contacts = { friendMap: new Map(), groupMap: new Map() };
      try {
        contacts = await ctx.getMemContactsCached();
        const missingGids = Object.keys(state.sessions)
          .map((k) => parsePlatformKey(k))
          .filter((p) => p && p.kind === 'group' && (!p.explicit || p.platform === 'qq'))
          .map((p) => p.id);
        await ctx.ensureMissingGroupNames(missingGids);
      } catch {}
      const overviewCacheRef = { profiles: null };
      const list = [];
      const seenSessionIds = new Set();
      for (const [key, sessionId] of Object.entries(state.sessions)) {
        seenSessionIds.add(sessionId);
        const ctxStats = (isAgyBackend && typeof api.getSessionContextStats === 'function')
          ? api.getSessionContextStats(sessionId)
          : null;
        list.push({
          key,
          sessionId,
          owner: key === `private:${String(cfg.ownerQQ ?? '')}`,
          ...ctx.resolveSessionDisplayMeta(key, contacts, overviewCacheRef),
          ...(ctxStats ? { context: ctxStats } : {}),
        });
      }
      if (isAgyBackend && typeof api.getLiveStatus === 'function') {
        const liveSessions = api.getLiveStatus()?.sessions ?? [];
        for (const ls of liveSessions) {
          const sid = String(ls?.sessionId || '');
          if (!sid || seenSessionIds.has(sid) || !sid.startsWith('bili-')) continue;
          const ctxStats = typeof api.getSessionContextStats === 'function' ? api.getSessionContextStats(sid) : null;
          list.push({
            key: sid,
            sessionId: sid,
            owner: false,
            bili: true,
            ...(ctxStats ? { context: ctxStats } : {}),
          });
        }
      }
      sendJson({
        sessions: list,
        contextGuard: isAgyBackend && typeof api.getContextGuard === 'function'
          ? api.getContextGuard()
          : normalizeContextGuardConfig(cfg.agy?.contextGuard),
      });
      return true;
    }

    if (url.pathname === '/api/context-guard' && (req.method === 'GET' || req.method === 'POST')) {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      if (req.method === 'GET') {
        sendJson({
          ok: true,
          contextGuard: isAgyBackend && typeof api.getContextGuard === 'function'
            ? api.getContextGuard()
            : normalizeContextGuardConfig(cfg.agy?.contextGuard),
        });
        return true;
      }
      const body = await readBody();
      const incoming = (body && typeof body.contextGuard === 'object' && body.contextGuard) ? body.contextGuard : body;
      const nextGuard = normalizeContextGuardConfig({ ...(cfg.agy?.contextGuard ?? {}), ...incoming });
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      file.agy = { ...(file.agy ?? {}), contextGuard: nextGuard };
      atomicWriteJson(configFile, file);
      if (!cfg.agy || typeof cfg.agy !== 'object') cfg.agy = {};
      cfg.agy.contextGuard = nextGuard;
      if (isAgyBackend && typeof api.setContextGuard === 'function') {
        api.setContextGuard(nextGuard);
      }
      log(`控制台：已更新 AstrBot 上下文定量换新护栏 (enabled=${nextGuard.enabled}, maxTokens=${nextGuard.maxContextTokens}, maxTurns=${nextGuard.maxTurnsPerConv}, idleMin=${nextGuard.idleResetMinutes})`);
      sendJson({ ok: true, contextGuard: nextGuard });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/context-guard/compact') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      if (!isAgyBackend || typeof api.rotateSessionConversation !== 'function') {
        sendJson({ ok: false, error: '当前后端不支持上下文定量换新' }, 400);
        return true;
      }
      const body = await readBody();
      const targetKey = String(body?.key || '').trim();
      const compactAll = body?.all === true || !targetKey;
      const onlyOver = body?.onlyOverThreshold === true;
      const guardCfg = api.getContextGuard();
      const compacted = [];
      const skipped = [];

      const candidates = [];
      if (!compactAll && targetKey) {
        const sid = state.sessions[targetKey] || (targetKey.startsWith('bili-') ? targetKey : '');
        if (sid) candidates.push([targetKey, sid]);
      } else {
        for (const [k, sid] of Object.entries(state.sessions)) {
          candidates.push([k, sid]);
        }
        const liveSessions = api.getLiveStatus?.()?.sessions ?? [];
        for (const ls of liveSessions) {
          const sid = String(ls?.sessionId || '');
          if (sid.startsWith('bili-')) candidates.push([sid, sid]);
        }
      }

      for (const [k, sid] of candidates) {
        const stats = api.getSessionContextStats(sid);
        if (onlyOver && stats.lastPromptTokens < guardCfg.maxContextTokens && stats.convTurns < guardCfg.maxTurnsPerConv) {
          skipped.push({ key: k, reason: 'below_threshold' });
          continue;
        }
        const r = api.rotateSessionConversation(sid, '管理员手动无损瘦身');
        if (r.rotated) {
          ctx.pendingCarryoverReasons.set(k, r.reason);
          compacted.push({ key: k, prevTokens: r.prevTokens, prevTurns: r.prevTurns, rotationCount: r.rotationCount });
          log(`[context-guard] 🧹 管理员手动无损瘦身 ${k} (释放 ${(r.prevTokens / 1000).toFixed(1)}k 上下文，保留长期记忆与角色卡)`);
          appendActivity(`${k} 已无损瘦身换新（释放 ${(r.prevTokens / 1000).toFixed(1)}k 上下文）`);
        } else {
          skipped.push({ key: k, reason: r.reason });
        }
      }

      sendJson({ ok: true, compactedCount: compacted.length, compacted, skipped });
      return true;
    }

    // ── 挂起审批 / 提问 ───────────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/pending') {
      const list = [];
      for (const [key, p] of ctx.pending.entries()) {
        list.push({
          key,
          kind: p.kind,
          sessionId: p.sessionId,
          ...(p.kind === 'approval' ? { toolName: p.toolName, reason: p.reason, approvalId: p.approvalId } : {}),
          ...(p.kind === 'question' ? { questions: p.questions } : {}),
        });
      }
      sendJson({ pending: list });
      return true;
    }

    // ── 模型与思考强度管理 ────────────────────────────────────────────────
    if (req.method === 'GET' && (url.pathname === '/api/engine/model' || url.pathname === '/api/dsh/model')) {
      const forceRefresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
      if (isAgyBackend) {
        const activeBackendMode = String(api.backendMode || cfg.agy?.backendMode || 'auto');
        const extMasked = api.getExternalApiConfig?.({ maskSecret: true }) || maskExternalApiConfig(cfg.agy?.externalApi);
        const liveSnap = api.getLiveStatus?.() || {};
        if (isExternalChatBackendMode(activeBackendMode)) {
          const extFull = api.getExternalApiConfig?.({ maskSecret: false }) || normalizeExternalApiConfig(cfg.agy?.externalApi);
          const provider = activeBackendMode;
          const model = activeBackendMode === 'gemini-api' ? extFull.geminiModel : extFull.openaiModel;
          const reasoningEffort = REASONING_EFFORT_NONE;
          let models = [];
          let catalogSource = `${activeBackendMode}-curated`;
          try {
            const fetched = await api.fetchAvailableModels({ force: forceRefresh });
            if (Array.isArray(fetched?.models)) models = fetched.models;
            if (typeof fetched?.source === 'string' && fetched.source) catalogSource = fetched.source;
          } catch (error) {
            const reason = String(error?.message ?? error);
            if (!modelCatalogErrorLogged.has(reason)) {
              modelCatalogErrorLogged.add(reason);
              log(`读取外部 API 模型列表失败：${reason}`);
            }
          }
          const sessionTargets = await collectConnectedChatTargets(model, reasoningEffort);
          sendJson({
            backend: cfg.backend,
            backendMode: activeBackendMode,
            provider,
            model,
            agyModel: String(cfg.agy?.model || AGY_DEFAULT_MODEL),
            reasoningEffort,
            models,
            options: [REASONING_EFFORT_NONE],
            labels: {},
            default: REASONING_EFFORT_NONE,
            providerDefault: REASONING_EFFORT_NONE,
            catalogSource,
            externalApi: extMasked,
            quotaFallbackActive: false,
            quotaFallbackBackend: '',
            globalSideEffect: false,
            sessionModelOverrides: cfg.agy?.sessionModelOverrides || {},
            sessionTargets,
          });
          return true;
        }

        const provider = 'antigravity';
        let model = String(cfg.agy?.model || AGY_DEFAULT_MODEL);
        let reasoningEffort = String(cfg.agy?.effort || AGY_DEFAULT_EFFORT);
        let models = [];
        let catalogSource = 'fallback';
        let catalogProbed = false;
        try {
          const fetched = await api.fetchAvailableModels({ force: forceRefresh });
          if (Array.isArray(fetched?.models)) models = fetched.models;
          if (typeof fetched?.source === 'string' && fetched.source) catalogSource = fetched.source;
          catalogProbed = fetched?.probed === true || catalogSource === 'agy-cli';
        } catch (error) {
          const reason = String(error?.message ?? error);
          if (!modelCatalogErrorLogged.has(reason)) {
            modelCatalogErrorLogged.add(reason);
            log(`读取 AGY CLI 模型列表失败：${reason}`);
          }
        }
        models = models.filter((m) => !/^gpt(?:-|_|$)|\bgpt-oss\b/i.test(String(m?.id || m || '').trim()));
        const isRetiredLegacyModel = /^gemini-3\.8-flash/i.test(model) || /^gemini-4-argon-(?:low|medium|high)$/i.test(model) || /^gpt(?:-|_|$)|\bgpt-oss\b/i.test(model);
        if (models.length > 0 && (catalogProbed || isRetiredLegacyModel)) {
          const adaptedModel = pickBestAvailableAgyModel(model, models);
          if (adaptedModel && adaptedModel !== model) {
            const oldModel = model;
            model = adaptedModel;
            const effTail = adaptedModel.match(/-(low|medium|high|xhigh|max)$/i);
            if (effTail) reasoningEffort = effTail[1].toLowerCase();
            cfg.agy = { ...(cfg.agy ?? {}), model, effort: reasoningEffort };
            cfg.dsh = { ...(cfg.dsh ?? {}), model, reasoningEffort };
            api.setDefaultModel?.({ model, effort: reasoningEffort });
            try {
              const configFile = path.join(ROOT, 'config.json');
              if (fs.existsSync(configFile)) {
                const file = readConfigObject(configFile);
                file.agy = { ...(file.agy ?? {}), model, effort: reasoningEffort };
                file.dsh = { ...(file.dsh ?? {}), model, reasoningEffort };
                atomicWriteJson(configFile, file);
              }
            } catch {}
            log(`模型自适应：原配置模型 "${oldModel}" 不在当前账号可用列表中，已自动切换为 "${model}"`);
          }
        }
        const options = [...new Set([...ctx.agyEffortOptions(), REASONING_EFFORT_NONE])];
        const sessionTargets = await collectConnectedChatTargets(model, reasoningEffort);
        sendJson({
          backend: cfg.backend,
          backendMode: activeBackendMode,
          provider,
          model,
          reasoningEffort,
          models,
          options,
          labels: {
            low: { name: '低 (low)', description: '快速响应' },
            medium: { name: '中 (medium)', description: '均衡推理（默认）' },
            high: { name: '高 (high)', description: '深度思考' },
            xhigh: { name: '极高 (xhigh)', description: '超深推理' },
            max: { name: '最大 (max)', description: '最大思考预算' },
          },
          default: AGY_DEFAULT_EFFORT,
          providerDefault: AGY_DEFAULT_EFFORT,
          catalogSource,
          externalApi: extMasked,
          quotaFallbackActive: Boolean(liveSnap.quotaFallbackActive),
          quotaFallbackBackend: liveSnap.quotaFallbackBackend || '',
          globalSideEffect: false,
          sessionModelOverrides: cfg.agy?.sessionModelOverrides || {},
          sessionTargets,
        });
        return true;
      }

      const provider = String(cfg.dsh?.provider || 'deepseek-official');
      const model = String(cfg.dsh?.model || 'deepseek-flash');
      let options = REASONING_EFFORT_OPTIONS.slice();
      let labels = {};
      let providerDefault = null;
      let catalogSource = 'fallback';
      let models = [];
      try {
        if (!modelCatalogInFlight) {
          modelCatalogInFlight = withTimeout(ctx.fetchModelCatalog(), 3000, 'session/modelCatalog')
            .finally(() => { modelCatalogInFlight = null; });
        }
        const catalog = unwrap(await modelCatalogInFlight, 'session.modelCatalog');
        for (const g of (catalog?.groups ?? [])) {
          const groupLabel = String(g?.name || g?.id || 'DSH');
          for (const m of (g?.models ?? [])) {
            if (m?.id) models.push({ id: String(m.id), name: String(m.name || m.id), group: groupLabel });
          }
        }
        const group = (catalog?.groups ?? []).find((g) => g?.id === provider);
        const entry = (group?.models ?? []).find((m) => m?.id === model);
        const efforts = entry?.reasoning?.efforts;
        if (entry && (entry.reasoning === undefined || Array.isArray(efforts))) {
          const valid = (efforts ?? []).filter((e) => typeof e?.id === 'string' && e.id.length > 0);
          options = valid.map((e) => e.id);
          labels = Object.fromEntries(valid.map((e) => [e.id, { name: e.name ?? '', description: e.description ?? '' }]));
          providerDefault = entry.reasoning?.defaultEffort ?? null;
          catalogSource = 'dsh';
        }
      } catch (error) {
        const reason = String(error?.message ?? error);
        if (!modelCatalogErrorLogged.has(reason)) {
          modelCatalogErrorLogged.add(reason);
          log(`读取 DSH 模型能力失败，思考强度暂用内置清单：${reason}`);
        }
      }
      options = [...new Set([...options, REASONING_EFFORT_NONE])];
      const dshEffort = String(cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT);
      const sessionTargets = await collectConnectedChatTargets(model, dshEffort);
      sendJson({
        backend: cfg.backend,
        provider,
        model,
        reasoningEffort: dshEffort,
        models,
        options,
        labels,
        default: REASONING_EFFORT_DEFAULT,
        providerDefault,
        catalogSource,
        globalSideEffect: true,
        sessionModelOverrides: cfg.agy?.sessionModelOverrides || {},
        sessionTargets,
      });
      return true;
    }

    if (req.method === 'POST' && (url.pathname === '/api/engine/model' || url.pathname === '/api/dsh/model')) {
      const body = await readBody();
      const hasModel = body.model !== undefined;
      const rawEffort = body.reasoningEffort !== undefined ? body.reasoningEffort : body.effort;
      const hasEffort = rawEffort !== undefined;
      if (!hasModel && !hasEffort) {
        sendJson({ ok: false, error: '请至少提供 model 或 reasoningEffort 之一' }, 400);
        return true;
      }
      const activeBackendMode = isAgyBackend ? String(api.backendMode || cfg.agy?.backendMode || 'auto') : '';
      if (isAgyBackend && isExternalChatBackendMode(activeBackendMode)) {
        const prevExt = api.getExternalApiConfig?.({ maskSecret: false }) || normalizeExternalApiConfig(cfg.agy?.externalApi);
        let extModel = activeBackendMode === 'gemini-api' ? prevExt.geminiModel : prevExt.openaiModel;
        if (hasModel) {
          const m = String(body.model ?? '').trim();
          if (!m || m.length > 160 || /\p{Cc}/u.test(m)) {
            sendJson({ ok: false, error: 'model 不能为空、过长或包含控制字符' }, 400);
            return true;
          }
          extModel = activeBackendMode === 'gemini-api' ? m.replace(/^models\//i, '') : m;
        }
        const nextExt = normalizeExternalApiConfig(
          activeBackendMode === 'gemini-api' ? { geminiModel: extModel } : { openaiModel: extModel },
          prevExt,
        );
        const configFile = path.join(ROOT, 'config.json');
        const file = readConfigObject(configFile);
        file.agy = { ...(file.agy ?? {}), externalApi: nextExt };
        file.dsh = { ...(file.dsh ?? {}), provider: activeBackendMode, model: extModel };
        atomicWriteJson(configFile, file);
        cfg.agy = { ...(cfg.agy ?? {}), externalApi: nextExt };
        cfg.dsh = { ...(cfg.dsh ?? {}), provider: activeBackendMode, model: extModel };
        api.setExternalApiConfig?.(nextExt, { replace: true });
        ctx.modelSelectionEpoch += 1;
        log(`控制台：外部推理模型已更新（backendMode=${activeBackendMode}, model=${extModel}，对已有会话于下一轮生效）`);
        sendJson({
          ok: true,
          backend: cfg.backend,
          backendMode: activeBackendMode,
          provider: activeBackendMode,
          model: extModel,
          reasoningEffort: REASONING_EFFORT_NONE,
          rotatedSessions: 0,
          externalApi: maskExternalApiConfig(nextExt),
          sessionModelOverrides: cfg.agy?.sessionModelOverrides || {},
        });
        return true;
      }
      let nextModel = String((isAgyBackend ? cfg.agy?.model : cfg.dsh?.model) || cfg.dsh?.model || AGY_DEFAULT_MODEL);
      if (hasModel) {
        const m = String(body.model ?? '').trim();
        if (!m || m.length > 160 || /\p{Cc}/u.test(m)) {
          sendJson({ ok: false, error: 'model 不能为空、过长或包含控制字符' }, 400);
          return true;
        }
        nextModel = m;
      }
      let nextEffort = String((isAgyBackend ? cfg.agy?.effort : cfg.dsh?.reasoningEffort) || (isAgyBackend ? AGY_DEFAULT_EFFORT : REASONING_EFFORT_DEFAULT));
      if (hasEffort) {
        try { nextEffort = ctx.normalizeReasoningEffort(rawEffort); }
        catch (error) { sendJson({ ok: false, error: error?.message ?? '思考强度无效' }, 400); return true; }
        if (isAgyBackend) {
          const allowedEfforts = [...ctx.agyEffortOptions(), REASONING_EFFORT_NONE];
          if (!allowedEfforts.includes(nextEffort)) {
            sendJson({ ok: false, error: `AGY CLI 思考强度必须是 ${allowedEfforts.join(' / ')}` }, 400);
            return true;
          }
        }
      }
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      const nextProvider = isAgyBackend ? 'antigravity' : String(cfg.dsh?.provider || file.dsh?.provider || 'deepseek-official');
      file.dsh = { ...(file.dsh ?? {}), provider: nextProvider, model: nextModel, reasoningEffort: nextEffort };
      if (isAgyBackend) {
        file.agy = { ...(file.agy ?? {}), model: nextModel, effort: nextEffort };
      }
      atomicWriteJson(configFile, file);
      cfg.dsh = { ...(cfg.dsh ?? {}), provider: nextProvider, model: nextModel, reasoningEffort: nextEffort };
      let rotatedSessions = 0;
      const skipSessionIds = collectOverriddenSessionIds();
      if (isAgyBackend) {
        cfg.agy = { ...(cfg.agy ?? {}), model: nextModel, effort: nextEffort };
        if (typeof api.setDefaultModel === 'function') {
          const modelRes = api.setDefaultModel({ model: nextModel, effort: nextEffort, skipSessionIds });
          rotatedSessions = Number(modelRes?.rotatedCount) || 0;
        }
      }
      ctx.modelSelectionEpoch += 1;
      log(`控制台：模型配置已更新（backend=${cfg.backend}, model=${nextModel}, reasoningEffort=${nextEffort}${rotatedSessions > 0 ? `, 已自动解绑 ${rotatedSessions} 个旧模型会话将在下轮新建` : '，对已有会话于下一轮生效'}）`);
      sendJson({
        ok: true,
        backend: cfg.backend,
        provider: nextProvider,
        model: nextModel,
        reasoningEffort: nextEffort,
        rotatedSessions,
        sessionModelOverrides: cfg.agy?.sessionModelOverrides || {},
      });
      return true;
    }

    if (req.method === 'POST' && (url.pathname === '/api/engine/effort' || url.pathname === '/api/dsh/effort')) {
      const body = await readBody();
      let effort;
      try { effort = ctx.normalizeReasoningEffort(body.reasoningEffort); }
      catch (error) { sendJson({ ok: false, error: error?.message ?? '思考强度无效' }, 400); return true; }
      if (isAgyBackend) {
        const allowedEfforts = [...ctx.agyEffortOptions(), REASONING_EFFORT_NONE];
        if (!allowedEfforts.includes(effort)) {
          sendJson({ ok: false, error: `AGY CLI 思考强度必须是 ${allowedEfforts.join(' / ')}` }, 400);
          return true;
        }
      }
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      file.dsh = { ...(file.dsh ?? {}), reasoningEffort: effort };
      if (isAgyBackend) {
        file.agy = { ...(file.agy ?? {}), effort };
      }
      atomicWriteJson(configFile, file);
      cfg.dsh = { ...(cfg.dsh ?? {}), reasoningEffort: effort };
      const skipSessionIds = collectOverriddenSessionIds();
      if (isAgyBackend) {
        cfg.agy = { ...(cfg.agy ?? {}), effort };
        if (typeof api.setDefaultModel === 'function') {
          api.setDefaultModel({ effort, skipSessionIds });
        }
      }
      ctx.modelSelectionEpoch += 1;
      log(`控制台：${isAgyBackend ? 'AGY CLI' : 'DSH'} 思考强度已设为 ${effort}（对已有会话于下一条消息生效）`);
      sendJson({ ok: true, reasoningEffort: effort, sessionModelOverrides: cfg.agy?.sessionModelOverrides || {} });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/engine/session-model') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const norm = normalizeSessionOverrideKey(body?.key);
      if (!norm.ok) {
        sendJson({ ok: false, error: norm.error || '会话 key 无效' }, 400);
        return true;
      }
      const canonicalKey = norm.key;
      const bareKey = norm.bareKey;
      const inherit = body?.inherit === true || !String(body?.model ?? '').trim();
      const activeModeForSession = isAgyBackend ? String(api.backendMode || cfg.agy?.backendMode || 'auto') : '';
      const extActiveForSession = isAgyBackend && isExternalChatBackendMode(activeModeForSession);
      const extFullForSession = extActiveForSession
        ? (api.getExternalApiConfig?.({ maskSecret: false }) || normalizeExternalApiConfig(cfg.agy?.externalApi))
        : null;
      const globalModel = extActiveForSession
        ? (activeModeForSession === 'gemini-api' ? extFullForSession.geminiModel : extFullForSession.openaiModel)
        : String((isAgyBackend ? cfg.agy?.model : cfg.dsh?.model) || cfg.dsh?.model || AGY_DEFAULT_MODEL);
      const globalEffort = extActiveForSession
        ? REASONING_EFFORT_NONE
        : String((isAgyBackend ? cfg.agy?.effort : cfg.dsh?.reasoningEffort) || (isAgyBackend ? AGY_DEFAULT_EFFORT : REASONING_EFFORT_DEFAULT));
      const provider = extActiveForSession
        ? activeModeForSession
        : (isAgyBackend ? 'antigravity' : String(cfg.dsh?.provider || 'deepseek-official'));

      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      if (!file.agy || typeof file.agy !== 'object' || Array.isArray(file.agy)) file.agy = {};
      if (!file.agy.sessionModelOverrides || typeof file.agy.sessionModelOverrides !== 'object' || Array.isArray(file.agy.sessionModelOverrides)) {
        file.agy.sessionModelOverrides = {};
      }
      if (!cfg.agy || typeof cfg.agy !== 'object') cfg.agy = {};
      if (!cfg.agy.sessionModelOverrides || typeof cfg.agy.sessionModelOverrides !== 'object') {
        cfg.agy.sessionModelOverrides = {};
      }

      if (inherit) {
        delete file.agy.sessionModelOverrides[canonicalKey];
        delete cfg.agy.sessionModelOverrides[canonicalKey];
        if (bareKey && bareKey !== canonicalKey) {
          delete file.agy.sessionModelOverrides[bareKey];
          delete cfg.agy.sessionModelOverrides[bareKey];
        }
        atomicWriteJson(configFile, file);

        const sessionId = findLiveSessionIdForKey(canonicalKey);
        if (sessionId) {
          ctx.modelAppliedSessions?.delete?.(sessionId);
          if (typeof api?.sessions?.selectModel === 'function') {
            try {
              await api.sessions.selectModel({
                sessionId,
                provider,
                model: globalModel,
                ...(globalEffort && globalEffort !== REASONING_EFFORT_NONE ? { reasoningEffort: globalEffort } : { reasoningEffort: REASONING_EFFORT_NONE }),
              });
            } catch {}
          }
        }
        log(`控制台：会话 ${canonicalKey} 已恢复跟随全局模型 (${globalModel}, effort=${globalEffort})`);
        sendJson({
          ok: true,
          key: canonicalKey,
          inherit: true,
          model: globalModel,
          reasoningEffort: globalEffort,
          sessionModelOverrides: cfg.agy.sessionModelOverrides,
        });
        return true;
      }

      const nextModel = String(body.model ?? '').trim();
      if (!nextModel || nextModel.length > 160 || /\p{Cc}/u.test(nextModel)) {
        sendJson({ ok: false, error: 'model 不能为空、过长或包含控制字符' }, 400);
        return true;
      }
      const rawEffort = body.reasoningEffort !== undefined ? body.reasoningEffort : body.effort;
      const tailMatch = nextModel.match(/-(low|medium|high|xhigh|max)$/i);
      let nextEffort = tailMatch ? tailMatch[1].toLowerCase() : globalEffort;
      if (rawEffort !== undefined) {
        try { nextEffort = ctx.normalizeReasoningEffort(rawEffort); }
        catch (error) { sendJson({ ok: false, error: error?.message ?? '思考强度无效' }, 400); return true; }
        if (isAgyBackend) {
          const allowedEfforts = [...ctx.agyEffortOptions(), REASONING_EFFORT_NONE];
          if (!allowedEfforts.includes(nextEffort)) {
            sendJson({ ok: false, error: `AGY CLI 思考强度必须是 ${allowedEfforts.join(' / ')}` }, 400);
            return true;
          }
        }
      }

      const nextEntry = { model: nextModel, effort: nextEffort };
      if (bareKey && bareKey !== canonicalKey) {
        delete file.agy.sessionModelOverrides[bareKey];
        delete cfg.agy.sessionModelOverrides[bareKey];
      }
      file.agy.sessionModelOverrides[canonicalKey] = nextEntry;
      cfg.agy.sessionModelOverrides[canonicalKey] = { ...nextEntry };
      atomicWriteJson(configFile, file);

      const sessionId = findLiveSessionIdForKey(canonicalKey);
      if (sessionId) {
        ctx.modelAppliedSessions?.delete?.(sessionId);
        if (typeof api?.sessions?.selectModel === 'function') {
          try {
            await api.sessions.selectModel({
              sessionId,
              provider,
              model: nextModel,
              reasoningEffort: nextEffort,
            });
          } catch {}
        }
      }
      log(`控制台：会话 ${canonicalKey} 已独立设置模型（model=${nextModel}, reasoningEffort=${nextEffort}）`);
      sendJson({
        ok: true,
        key: canonicalKey,
        inherit: false,
        model: nextModel,
        reasoningEffort: nextEffort,
        sessionModelOverrides: cfg.agy.sessionModelOverrides,
      });
      return true;
    }

    // ── 网页实时围观 API ──────────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/live/status') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const rawLimit = Number(url.searchParams.get('limit'));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.round(rawLimit)) : 150;
      const rawStatus = isAgyBackend
        ? api.getLiveStatus()
        : { backend: 'dsh', activeTurns: ctx.collectors.size, sessions: [] };
      const history = isAgyBackend
        ? api.getLiveHistory({ key, limit })
        : [];
      let contacts = ctx.memContactsCache;
      try {
        ctx.seedContactsCacheFromDisk();
        contacts = await Promise.race([
          ctx.getMemContactsCached(),
          new Promise((resolve) => setTimeout(() => resolve(ctx.memContactsCache), 600)),
        ]);
        const missingGids = Object.keys(state.sessions)
          .map((k) => parsePlatformKey(k))
          .filter((p) => p && p.kind === 'group' && (!p.explicit || p.platform === 'qq'))
          .map((p) => p.id);
        await Promise.race([
          ctx.ensureMissingGroupNames(missingGids),
          new Promise((resolve) => setTimeout(resolve, 600)),
        ]);
      } catch {}
      const { status, sessionNames } = ctx.buildLiveSessionDisplayPayload(rawStatus, history, contacts);
      sendJson({ ok: true, backend: cfg.backend, status, history, sessionNames });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/live/stream') {
      if (url.searchParams.get('v') !== '2') {
        sendJson({ ok: false, error: 'legacy_stream_retired' }, 401);
        return true;
      }
      const key = String(url.searchParams.get('key') ?? '').trim();
      const rawLimit = Number(url.searchParams.get('limit'));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.round(rawLimit)) : 150;
      if (!globalThis.__catActiveLiveSseStreams) {
        globalThis.__catActiveLiveSseStreams = new Set();
      }
      const activeStreams = globalThis.__catActiveLiveSseStreams;
      while (activeStreams.size >= 2) {
        const oldest = activeStreams.values().next().value;
        if (!oldest) break;
        activeStreams.delete(oldest);
        try { oldest.evict(); } catch {}
      }
      req.socket?.setTimeout?.(0);
      res.setTimeout?.(0);
      let closed = false;
      let unsubscribe = null;
      let pingTimer = null;
      let streamRecord = null;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (streamRecord) activeStreams.delete(streamRecord);
        if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
        if (unsubscribe) {
          try { unsubscribe(); } catch {}
          unsubscribe = null;
        }
      };
      req.on('close', cleanup);
      req.on('aborted', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
      streamRecord = {
        openedAt: Date.now(),
        evict: () => {
          cleanup();
          try { res.end(); } catch {}
        },
      };
      activeStreams.add(streamRecord);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.flushHeaders?.();
      const rawInitStatus = isAgyBackend
        ? api.getLiveStatus()
        : { backend: 'dsh', activeTurns: ctx.collectors.size, sessions: [] };
      const initHistory = isAgyBackend ? api.getLiveHistory({ key, limit }) : [];
      let initContacts = ctx.memContactsCache;
      try {
        ctx.seedContactsCacheFromDisk();
        initContacts = await Promise.race([
          ctx.getMemContactsCached(),
          new Promise((resolve) => setTimeout(() => resolve(ctx.memContactsCache), 600)),
        ]);
      } catch {}
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return true;
      }
      const { status: enrichedInitStatus, sessionNames } = ctx.buildLiveSessionDisplayPayload(rawInitStatus, initHistory, initContacts);
      const initPayload = { status: enrichedInitStatus, history: initHistory, sessionNames };
      res.write(`event: init\ndata: ${JSON.stringify(initPayload)}\n\n`);
      if (isAgyBackend && typeof api.subscribeLive === 'function') {
        unsubscribe = api.subscribeLive((entry) => {
          if (closed || res.writableEnded || res.destroyed) { cleanup(); return; }
          if (key && entry?.key && entry.key !== key) return;
          try {
            res.write(`event: live\ndata: ${JSON.stringify(entry)}\n\n`);
          } catch {
            cleanup();
          }
        });
      }
      pingTimer = setInterval(() => {
        if (closed || res.writableEnded || res.destroyed) { cleanup(); return; }
        try { res.write(': ping\n\n'); } catch { cleanup(); }
      }, 15_000);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/live/translate') {
      const body = await readBody();
      const text = String(body?.text ?? '').trim().slice(0, 6000);
      if (!text || !shouldTranslateThinkingText(text)) {
        sendJson({ ok: true, translated: false, cached: false, text });
        return true;
      }
      if (liveTranslateCache.has(text)) {
        const hit = liveTranslateCache.get(text);
        // 刷新 LRU 位置
        liveTranslateCache.delete(text);
        liveTranslateCache.set(text, hit);
        sendJson({ ok: true, translated: true, cached: true, text: hit.text, provider: hit.provider });
        return true;
      }
      const fetchFn = typeof ctx.fetchImpl === 'function' ? ctx.fetchImpl : proxyAwareFetch;
      const result = await translateThinkingMultiProvider(text, fetchFn);
      if (result.ok && result.text) {
        liveTranslateCache.set(text, { text: result.text, provider: result.provider });
        while (liveTranslateCache.size > LIVE_TRANSLATE_CACHE_MAX) {
          const oldest = liveTranslateCache.keys().next().value;
          if (oldest === undefined) break;
          liveTranslateCache.delete(oldest);
        }
        sendJson({ ok: true, translated: true, cached: false, text: result.text, provider: result.provider });
        return true;
      }
      sendJson({ ok: true, translated: false, cached: false, text, fallback: true });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/live/inject') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const textInput = String(body.text ?? '').trim();
      if (!key || !textInput) {
        sendJson({ ok: false, error: 'key 和 text 不能为空' }, 400);
        return true;
      }
      if (textInput.length > 4000) {
        sendJson({ ok: false, error: '指令过长（上限 4000 字）' }, 400);
        return true;
      }
      const biliKeyMatch = /^(bili-dm|bili-inbox):(\d{1,20})$/.exec(key);
      if (biliKeyMatch) {
        if (!ctx.dshReady) {
          sendJson({ ok: false, error: '推理引擎当前不可用，请稍后再试' }, 503, { safeError: true });
          return true;
        }
        const promptText = `【管理员控制台指令】\n${textInput}\n\n（以上为管理员从网页控制台向当前 B 站会话 ${key} 下发的实时指令，请立即响应执行；如需发送 B 站私信请调用 bili_send_dm。）`;
        await ctx.dispatchBiliWakePrompt(key, promptText, { fromAdmin: true, promptPreview: `[管理员插话] ${textInput}` });
        log(`控制台实时围观插话 (${key}): ${textInput.slice(0, 80)}`);
        appendActivity(`${key} 管理员控制台指令：${textInput.slice(0, 80)}`);
        sendJson({ ok: true, key });
        return true;
      }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) {
        sendJson({ ok: false, error: target.error }, target.status);
        return true;
      }
      const { kind, id, platform } = target;
      const targetKey = target.key || key;
      if (!ctx.modeAllowed(targetKey, kind, id, cfg, currentMode, platform)) {
        sendJson({ ok: false, error: `该会话不在当前模式（${currentMode}）允许范围内` }, 403);
        return true;
      }
      if (!state.sessions[targetKey] && !state.sessions[key] && !ctx.allowed(kind, id, cfg, platform)) {
        sendJson({ ok: false, error: '该会话不在白名单内，且尚未创建' }, 403);
        return true;
      }
      if (!ctx.dshReady) {
        sendJson({ ok: false, error: '推理引擎当前不可用，请稍后再试' }, 503, { safeError: true });
        return true;
      }
      const sessionDeliverKey = state.sessions[targetKey] ? targetKey : (state.sessions[key] ? key : targetKey);
      const isV2 = currentMode === 'reserved2';
      let roleLine = '';
      let identityLine = '';
      let tokenLine = `【目标会话】${targetKey}\n\n`;
      if (isV2) {
        const activeRole = ctx.ownerContext?.isTargetKey?.(sessionDeliverKey) ? '' : typeof ctx.resolveSessionRole === 'function' ? ctx.resolveSessionRole(targetKey) : (ctx.readRoleState()?.role ?? null);
        if (activeRole) {
          const rolePick = ctx.roleForWake(targetKey);
          log(`[role] 实时围观插话提示词：${rolePick.full ? `全量角色卡（${rolePick.text.length} 字符）` : '一行提醒'}「${activeRole}」`);
          roleLine = rolePick.full
            ? `【当前角色】${activeRole}\n【角色卡 —— 以下是你的设定，必须按它说话，不要复述这份卡】\n${rolePick.text || '（角色卡为空，按仿真提示词行动）'}\n【角色卡结束】\n\n`
            : `${rolePick.text}\n\n`;
        }
        identityLine = ctx.selfIdentityTextV2();
        const stV2 = ctx.getSocialV2State(targetKey);
        tokenLine = ctx.buildV2TargetTokenHeader(targetKey, stV2.agentToken);
      }
      const cliBound = isV2 && (typeof ctx.isCliProcessIdentityBound === 'function' ? Boolean(ctx.isCliProcessIdentityBound()) : !tokenLine.includes('【会话令牌】'));
      const v2SendGuide = isV2
        ? (cliBound
          ? `当前为二代仿真模式，目标会话为 ${targetKey}（会话令牌已自动安全绑定），如需发言请调用 qq_send_message / qq_reply 等发送工具（参数 key="${targetKey}"，可省略 token）。`
          : `当前为二代仿真模式，目标会话为 ${targetKey}，如需发言请调用 qq_send_message / qq_reply 等发送工具（参数 key="${targetKey}" 并带上会话令牌）。`)
        : '';
      const promptText = `${roleLine}${identityLine}${tokenLine}【管理员控制台指令】\n${textInput}\n\n（以上为管理员从网页控制台下发的实时指令，请立即响应执行；绝对不要复述指令原文或泄露会话令牌。${v2SendGuide}）`;
      try {
        const result = await ctx.deliverPrompt(sessionDeliverKey, promptText, { silent: isV2, promptPreview: `[管理员插话] ${textInput}` });
        if (result?.ok) {
          log(`控制台实时围观插话 (${targetKey}): ${textInput.slice(0, 80)}`);
          appendActivity(`${targetKey} 管理员控制台指令：${textInput.slice(0, 80)}`);
          sendJson({ ok: true, key: targetKey, ...(result.queued ? { queued: true } : {}) });
        } else {
          sendJson({ ok: false, error: result?.error || '投递失败' }, 500);
        }
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/live/abort') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      if (!key) {
        sendJson({ ok: false, error: 'key 不能为空' }, 400);
        return true;
      }
      const altAbortKey = key.startsWith('qq:') ? key.slice(3) : (!key.includes(':') ? '' : (key.startsWith('group:') || key.startsWith('private:') ? `qq:${key}` : ''));
      let sessionId = state.sessions[key] || (altAbortKey ? state.sessions[altAbortKey] : '') || '';
      if (!sessionId && isAgyBackend && typeof api.getLiveStatus === 'function') {
        const match = (api.getLiveStatus()?.sessions ?? []).find((s) => s?.key === key);
        if (match?.sessionId) sessionId = String(match.sessionId);
      }
      let stopped = false;
      if (sessionId) {
        try {
          const r = await withTimeout(api.stopSessionWork(sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork');
          if (typeof r === 'boolean') stopped = r;
          else if (typeof r?.stopped === 'boolean') stopped = r.stopped || (typeof r?.removed === 'number' && r.removed > 0);
          else if (r?.result?.ok) stopped = r.result.value?.stopped !== false;
          else if (typeof r?.removed === 'number') stopped = r.removed > 0;
          else stopped = true;
        } catch (error) {
          log(`控制台：中止会话 ${key} (${sessionId}) 失败: ${error?.message ?? error}`);
          sendJson({ ok: false, error: error?.message ?? '中止失败' }, 500);
          return true;
        }
      }
      ctx.pendingWakeKeys?.delete?.(key);
      ctx.disarmPendingWakeLease?.(key);
      ctx.resetSendChain?.(key);
      log(`控制台：请求中止回合 (${key}，stopped=${stopped}，已同步释放唤醒锁与发送链)`);
      sendJson({ ok: true, key, stopped });
      return true;
    }

    // ── 后台控制端引导：向指定会话的 DSH agent 投递提醒 ──────────────────
    if (req.method === 'POST' && url.pathname === '/api/console/notify-ai') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const message = String(body.message ?? '').trim();
      if (!key || !message) {
        sendJson({ ok: false, error: 'key 和 message 不能为空' }, 400);
        return true;
      }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) {
        sendJson({ ok: false, error: target.error }, target.status);
        return true;
      }
      const { kind, id, platform } = target;
      const targetKey = target.key || key;
      if (!ctx.modeAllowed(targetKey, kind, id, cfg, currentMode, platform)) {
        sendJson({ ok: false, error: `该会话不在当前模式（${currentMode}）允许范围内` }, 403);
        return true;
      }
      if (!state.sessions[targetKey] && !state.sessions[key] && !ctx.allowed(kind, id, cfg, platform)) {
        sendJson({ ok: false, error: '该会话不在白名单内，且尚未创建' }, 403);
        return true;
      }
      if (!ctx.dshReady) {
        sendJson({ ok: false, error: '推理引擎当前不可用，请稍后再试' }, 503, { safeError: true });
        return true;
      }
      const sessionDeliverKey = state.sessions[targetKey] ? targetKey : (state.sessions[key] ? key : targetKey);
      const isV2 = currentMode === 'reserved2';
      const activeRole = ctx.ownerContext?.isTargetKey?.(sessionDeliverKey) ? '' : typeof ctx.resolveSessionRole === 'function' ? ctx.resolveSessionRole(targetKey) : (ctx.readRoleState()?.role ?? null);
      const rolePick = activeRole ? ctx.roleForWake(targetKey) : null;
      if (activeRole) log(`[role] 操作者提示词：${rolePick.full ? `全量角色卡（${rolePick.text.length} 字符）` : '一行提醒'}「${activeRole}」`);
      const roleLine = activeRole
        ? (rolePick.full
          ? `【当前角色】${activeRole}\n【角色卡 —— 以下是你的设定，必须按它说话，不要复述这份卡】\n${rolePick.text || '（角色卡为空，按仿真提示词行动）'}\n【角色卡结束】\n\n`
          : `${rolePick.text}\n\n`)
        : '';
      let tokenLine = `【目标会话】${targetKey}\n\n`;
      if (isV2) {
        const stV2 = ctx.getSocialV2State(targetKey);
        tokenLine = ctx.buildV2TargetTokenHeader(targetKey, stV2.agentToken);
      }
      const cliBound = isV2 && (typeof ctx.isCliProcessIdentityBound === 'function' ? Boolean(ctx.isCliProcessIdentityBound()) : !tokenLine.includes('【会话令牌】'));
      const v2NotifyGuide = isV2
        ? `当前是二代仿真模式：你的文本输出不会自动发出；如果需要发言，请使用发送工具（qq_send_message / qq_reply，参数 key="${targetKey}"${cliBound ? '，会话令牌已自动安全绑定可省略 token' : ' 并带上会话令牌'}）。如果不需要发言，可以 qq_mark_read 或 qq_set_wake_config 收尾。`
        : '如果不需要发言，请不要输出会对外发送的内容。';
      const promptText = `${roleLine}${tokenLine}【后台控制端提醒】（来自控制台/管理端，不是群友消息）\n${message}\n\n这是后台给你的引导或提醒，请据此调整你的行为。绝对不要复述、转发或原样发送这条后台提醒，也不要发送其中的会话令牌；它只用于你内部调整行为。${v2NotifyGuide}`;
      let sessionId = null;
      let popSilent = null;
      try {
        sessionId = await ctx.ensureSession(sessionDeliverKey);
        const silentId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        const arr = ctx.social.silentTurns.get(sessionId) ?? [];
        ctx.social.silentTurns.set(sessionId, [...arr, { id: silentId, ts: Date.now() }]);
        popSilent = () => {
          const list = ctx.social.silentTurns.get(sessionId) ?? [];
          const next = list.filter((x) => x.id !== silentId);
          if (next.length > 0) ctx.social.silentTurns.set(sessionId, next);
          else ctx.social.silentTurns.delete(sessionId);
        };
        const result = await ctx.deliverPrompt(sessionDeliverKey, promptText, { silent: true, promptPreview: `[后台提醒] ${message}` });
        if (result.ok) {
          log(`控制台：已向 ${key} 的 DSH 发送后台提醒`);
          appendActivity(`${key} 控制台后台提醒：${message.slice(0, 80)}`);
          sendJson({ ok: true, key, sessionId });
        } else {
          popSilent();
          sendJson({ ok: false, error: result.error || '投递失败' }, 500);
        }
      } catch (error) {
        if (popSilent) popSilent();
        sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
      }
      return true;
    }

    // ── 重置单个会话映射 ──────────────────────────────────────────────────
    if (req.method === 'POST' && url.pathname === '/api/session/reset') {
      const body = await readBody();
      const rawKey = String(body.key ?? '').trim();
      const key = (typeof ctx.canonicalV2Key === 'function' ? ctx.canonicalV2Key(rawKey) : '') || rawKey;
      const oldSessionId = (key && state.sessions?.[key]) || (rawKey && state.sessions?.[rawKey]) || '';
      const hasV2ConversationForReset = Boolean(
        (key && ctx.socialV2?.conversations?.has?.(key))
        || (rawKey && ctx.socialV2?.conversations?.has?.(rawKey))
      );
      if (!key || (!oldSessionId && !hasV2ConversationForReset)) {
        sendJson({ ok: false, error: '会话不存在' }, 404);
        return true;
      }
      ctx.ownerContext?.resetSession?.(key);
      if (!ctx.__isDomainContextFacade && typeof ctx.setSessionEpoch === 'function' && typeof ctx.getSessionEpoch === 'function') {
        ctx.setSessionEpoch((Number(ctx.getSessionEpoch()) || 0) + 1);
      } else {
        ctx.sessionEpoch = (Number(ctx.sessionEpoch) || 0) + 1;
      }
      for (const candidateKey of new Set([key, rawKey].filter(Boolean))) {
        delete state.sessions?.[candidateKey];
        if (state.sessionPolicies) delete state.sessionPolicies[candidateKey];
        const pe = ctx.pending?.get?.(candidateKey);
        if (pe) {
          clearTimeout(pe.timer);
          ctx.cancelPendingEntry?.(pe).catch(() => {});
        }
        ctx.pending?.delete?.(candidateKey);
        ctx.queued?.delete?.(candidateKey);
        ctx.queuedHintAt?.delete?.(candidateKey);
        ctx.sessionPromises?.delete?.(candidateKey);
        ctx.drainPromptQueue?.(candidateKey, '会话已重置');
        ctx.social?.recentMessages?.delete?.(candidateKey);
        ctx.messageMediaStore?.delete?.(candidateKey);
        ctx.social?.pendingSummaries?.delete?.(candidateKey);
        ctx.social?.states?.delete?.(candidateKey);
        ctx.social?.silentContext?.delete?.(candidateKey);
        ctx.slangWindows?.delete?.(candidateKey);
        ctx.slangExtractionCooldowns?.delete?.(candidateKey);
        ctx.slangSubmitTimes?.delete?.(candidateKey);
        ctx.selfRefShownSessions?.delete?.(candidateKey);
        ctx.activeTurnReadOnlyLeases?.delete?.(candidateKey);
        ctx.hostLookupUsedKeys?.delete?.(candidateKey);
        ctx.factCheckAutoCooldown?.delete?.(candidateKey);
        ctx.pendingFactCheckPrevCooldown?.delete?.(candidateKey);
        ctx.pendingFactCheckByKey?.delete?.(candidateKey);
        ctx.pendingCarryoverReasons?.delete?.(candidateKey);
        ctx.feedbackTimes?.delete?.(candidateKey);
        ctx.cancelSocialTimers?.(candidateKey);
        ctx.clearSocialV2Timers?.(candidateKey);
        ctx.pendingWakeKeys?.delete?.(candidateKey);
        ctx.disarmPendingWakeLease?.(candidateKey);
        ctx.resetSendChain?.(candidateKey);
        ctx.wakeConfigUpdatedKeys?.delete?.(candidateKey);
        ctx.markReadCalledKeys?.delete?.(candidateKey);
        ctx.wakeConfigMissCount?.delete?.(candidateKey);
        ctx.forgetAgentToken?.(candidateKey);
        ctx.socialV2?.conversations?.delete?.(candidateKey);
        ctx.seenForwardIds?.delete?.(candidateKey);
        ctx.sessionRegistry?.cleanupSession?.({
          key: candidateKey,
          sessionId: oldSessionId || undefined,
          preserveTransport: true,
        });
      }
      if (oldSessionId) {
        ctx.modelAppliedSessions?.delete?.(oldSessionId);
        ctx.reverse?.delete?.(oldSessionId);
        ctx.forgetDeliveryCursor?.(oldSessionId);
        ctx.collectors?.delete?.(oldSessionId);
        ctx.sendToolSucceededSessions?.delete?.(oldSessionId);
        ctx.pendingSendToolCalls?.delete?.(oldSessionId);
        ctx.v2TurnStartAt?.delete?.(oldSessionId);
        ctx.turnLeaseNoted?.delete?.(oldSessionId);
        ctx.toolCallNames?.delete?.(oldSessionId);
        ctx.social?.silentTurns?.delete?.(oldSessionId);
        ctx.social?.exitingSessions?.delete?.(oldSessionId);
      }
      ctx.sessionRegistry?.sweepBoundedStores?.();
      ctx.saveSocialV2State?.();
      ctx.saveState?.();
      if (oldSessionId) {
        try { await withTimeout(api.stopSessionWork(oldSessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
        catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；请在 DSH 检查旧任务`); }
        try { await withTimeout(api.workspace.archiveSession({ sessionId: oldSessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
      }
      log(`控制台：已清除会话上下文 ${key}（旧会话 ${oldSessionId || 'v2-only'} 已清理）`);
      sendJson({ ok: true, key, archived: oldSessionId || null });
      return true;
    }

    return false;
  };
}
