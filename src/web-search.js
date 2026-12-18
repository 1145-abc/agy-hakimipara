// 联网搜索（MCP `web_search` 的实现）。
//
// 设计目标：**优先复用 DSH 原本的联网搜索能力**，而不是自己抓 Bing 的搜索结果页。
//
// DSH 的 `web_search` 工具背后是 `@deepseek-ai/dsh-web-search-deepseek`：
// 向 DeepSeek 的 Anthropic 兼容 Messages 端点发一次带 `web_search_20250305`
// 服务端工具的请求，从 `web_search_tool_result` 里取结构化结果。本模块照同一
// 端点/模型/工具参数实现一份最小客户端，于是 QQ 里的 AI 和 DSH 里的 AI 拿到的是
// **同一路搜索结果**；搜索词只发给 DeepSeek（也就是本来就在处理这段对话的同一家），
// 不再把群聊里提炼出来的词发给 Bing。
//
// 凭据解析顺序与 DSH 一致：
//   1. config.json 的 `webSearch.apiKey`（不推荐，明文）
//   2. 环境变量 `DEEPSEEK_API_KEY`（可用 `webSearch.apiKeyEnv` 改）
//   3. DSH 的 `$DSH_HOME/.credentials.yaml` → `refs.<ref>`（DSH 的 Models 页写入的 key）
// 都没有时：回退 Bing（`cn.bing.com` 的 RSS，失败再退回 HTML），保证"永远有一个能用的搜索"。
//
// 安全边界：
// - API key 只发往**校验过**的 HTTPS 端点：必须是 https、必须解析到公网地址
//   （防止把 key 发到 localhost/内网），且禁止跟随重定向（`redirect: error`）。
// - key 永远不写日志、不进错误信息、不进返回结果。
// - 响应体有大小上限；请求有总超时；查询词在 MCP 层已清洗。
// - Bing 走 safe-fetch（SSRF 防护 + 多地址故障切换）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { URL } from 'node:url';
import YAML from 'js-yaml';
import { resolveSafeAddresses, safeFetch } from './safe-fetch.js';

const DEFAULT_BASE_URL = 'https://api.deepseek.com/anthropic/v1';
const DEFAULT_MODEL = 'deepseek-v4-flash';
const DEFAULT_API_VERSION = '2023-06-01';
const DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY';
const DEFAULT_TIMEOUT_MS = 35000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 64;
// Anthropic 兼容响应里文本块/结果块都可能有；这里只要结构化结果。
const SEARCH_TOOL_TYPE = 'web_search_20250305';

const defaultConfig = Object.freeze({
  provider: 'auto',
  apiKey: '',
  apiKeyEnv: DEFAULT_API_KEY_ENV,
  baseURL: '',
  model: DEFAULT_MODEL,
  maxUses: 5,
  maxTokens: 4096,
  maxResults: 8,
  timeoutMs: DEFAULT_TIMEOUT_MS
});

function num(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 读取 config.json 里的 webSearch 段（不存在就用默认值）。 */
export function loadSearchConfig(root) {
  let file = {};
  try {
    const text = fs.readFileSync(path.join(root, 'config.json'), 'utf8');
    file = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {}
  const raw = file?.webSearch && typeof file.webSearch === 'object' && !Array.isArray(file.webSearch) ? file.webSearch : {};
  const provider = raw.provider === 'deepseek' || raw.provider === 'bing' ? raw.provider : 'auto';
  return {
    ...defaultConfig,
    provider,
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
    apiKeyEnv: typeof raw.apiKeyEnv === 'string' && raw.apiKeyEnv.trim() ? raw.apiKeyEnv.trim() : DEFAULT_API_KEY_ENV,
    baseURL: typeof raw.baseURL === 'string' ? raw.baseURL.trim().replace(/\/+$/, '') : '',
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : DEFAULT_MODEL,
    maxUses: num(raw.maxUses, defaultConfig.maxUses, 1, 5),
    maxTokens: num(raw.maxTokens, defaultConfig.maxTokens, 256, 8192),
    maxResults: num(raw.maxResults, defaultConfig.maxResults, 1, 20),
    timeoutMs: num(raw.timeoutMs, defaultConfig.timeoutMs, 5000, 120000)
  };
}

/** DSH home：与 dsh-client 的判定保持一致（`DSH_HOME` 优先）。 */
export function resolveDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

/**
 * 从 DSH 的凭据文件里取 key。
 * 结构：`refs: { <名称>: <明文值> }`（实测；不是记录 id）。只看指定 ref，绝不遍历其它凭据。
 */
export function readDshCredential(ref) {
  const name = String(ref ?? '').trim();
  if (!name) return '';
  try {
    const doc = YAML.load(fs.readFileSync(path.join(resolveDshHome(), '.credentials.yaml'), 'utf8'));
    const value = doc?.refs?.[name];
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
}

/** 解析搜索用的 DeepSeek key；返回 { key, source } —— key 只在这里出现，不落日志。 */
export function resolveSearchApiKey(config) {
  const literal = String(config?.apiKey ?? '').trim();
  if (literal) return { key: literal, source: 'config' };
  const envName = String(config?.apiKeyEnv || DEFAULT_API_KEY_ENV);
  const fromEnv = String(process.env[envName] ?? '').trim();
  if (fromEnv) return { key: fromEnv, source: 'env' };
  const fromDsh = readDshCredential(envName);
  if (fromDsh) return { key: fromDsh, source: 'dsh-credentials' };
  return { key: '', source: 'none' };
}

function normalizeSearchUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!/^https?:\/\//i.test(s)) return '';
  // DeepSeek 的结果 URL 会带 `#1` 这类"第几条"的锚点（不是页面真实片段），去掉更干净；
  // 但真实的 `#section` 也可能有意义，所以只去纯数字锚点。
  const cleaned = s.replace(/#\d+$/, '');
  try {
    const url = new URL(cleaned);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    if (url.username || url.password) return '';
    return url.toString();
  } catch {
    return '';
  }
}

/** 把 Anthropic Messages 响应映射成统一结果（参照 dsh-web-search-deepseek 的实现）。 */
export function mapDeepSeekResponse(response, maxResults = 8, apiKey = '') {
  // 只清理会进入结果的数据字段，不能修改 type 等协议字段；短 key 也可能出现在工具类型里。
  const redact = (value) => {
    const text = String(value ?? '');
    return apiKey ? text.replaceAll(apiKey, '[REDACTED]') : text;
  };
  const blocks = Array.isArray(response?.content) ? response.content : [];
  const resultBlocks = blocks.filter((block) => block?.type === 'web_search_tool_result');
  if (!resultBlocks.length) {
    throw Object.assign(new Error('DeepSeek 没有返回 web_search_tool_result（可能未触发联网搜索）'), { code: 'NO_RESULT_BLOCK' });
  }
  const snippets = new Map();
  for (const block of blocks) {
    if (block?.type !== 'text') continue;
    for (const cite of block.citations ?? []) {
      const url = normalizeSearchUrl(cite?.url);
      if (!url || snippets.has(url)) continue;
      const text = redact(cite?.cited_text).trim();
      if (text) snippets.set(url, text);
    }
  }
  const seen = new Set();
  const results = [];
  for (const block of resultBlocks) {
    for (const item of block?.content ?? []) {
      if (item?.type !== 'web_search_result') continue;
      const url = normalizeSearchUrl(item.url);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const title = redact(item.title).trim().slice(0, 200);
      const snippet = String(snippets.get(url) ?? '').trim().slice(0, 500);
      results.push({
        title,
        url: redact(url),
        ...(snippet ? { snippet } : {}),
        ...(item.page_age ? { publishedAt: redact(item.page_age).slice(0, 40) } : {})
      });
      if (results.length >= maxResults) return results;
    }
  }
  return results;
}

/** 校验搜索端点：https + 公网地址。返回 { url, addresses }。 */
async function validateSearchEndpoint(baseURL) {
  let url;
  try {
    url = new URL(String(baseURL ?? '').trim());
  } catch {
    throw new Error('webSearch.baseURL 无效');
  }
  if (url.protocol !== 'https:') throw new Error('webSearch.baseURL 必须是 https（API key 只能发给加密端点）');
  if (url.username || url.password) throw new Error('webSearch.baseURL 不能包含凭据');
  const addresses = await resolveSafeAddresses(url.hostname);
  return { url, addresses };
}

/**
 * 向搜索端点 POST JSON（单个已校验地址）。
 * 不复用 safeFetch（它只做 GET）：这里需要 POST、禁止重定向，并把 key 只交给校验过的地址。
 * 网络层失败（连接/超时/中断）由 postJson() 换地址重试；HTTP 状态是结果，不在这里重试。
 */
function postJsonOnce(url, address, { headers, body, timeoutMs, maxBytes = MAX_RESPONSE_BYTES }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let response;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      const error = new Error(`联网搜索请求超时（${Math.round(timeoutMs / 1000)}s）`);
      finish(error);
      req?.destroy(error);
      response?.destroy();
    }, timeoutMs);
    try {
      req = https.request({
        hostname: address,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          ...headers,
          host: url.host,
          'content-length': Buffer.byteLength(body)
        },
        // 证书校验用真实域名（SNI/Host 与站点一致），连接目标才是固定 IP。
        servername: url.hostname,
        rejectUnauthorized: true,
        timeout: timeoutMs
      }, (res) => {
        response = res;
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          finish(new Error(`联网搜索端点返回重定向（HTTP ${status}），已拒绝跟随`));
          res.destroy();
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          if (size > maxBytes) {
            finish(new Error('联网搜索响应体过大，已中止'));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (error) => finish(error));
        res.on('aborted', () => finish(new Error('联网搜索响应中断')));
        res.on('close', () => { if (!res.complete) finish(new Error('联网搜索响应中断')); });
        res.on('end', () => {
          if (settled) return;
          const text = Buffer.concat(chunks).toString('utf8');
          finish(null, { status, text });
        });
      });
      req.on('timeout', () => {
        const error = new Error(`联网搜索请求超时（${Math.round(timeoutMs / 1000)}s）`);
        finish(error);
        req.destroy(error);
        response?.destroy();
      });
      req.on('error', (error) => finish(error));
      req.end(body);
    } catch (error) {
      finish(error);
      req?.destroy();
    }
  });
}

/** 依次尝试前两个已校验地址（同一失败形态：DNS 先给 IPv6、本机没有 IPv6 出口）。 */
async function postJson(url, addresses, options) {
  const list = (Array.isArray(addresses) ? addresses : [addresses]).filter(Boolean);
  if (!list.length) throw new Error('没有任何可用地址');
  const deadline = Date.now() + options.timeoutMs;
  const attempts = Math.min(list.length, 2);
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 500) break;
    const budget = attempts === 1 ? options.timeoutMs : Math.min(remaining, Math.ceil(options.timeoutMs / 2));
    try {
      return await postJsonOnce(url, list[i], { ...options, timeoutMs: budget });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error('联网搜索请求失败');
}

/** DeepSeek 原生联网搜索。失败时抛出带稳定 code 的错误，由调用方决定是否回退。 */
export async function deepseekSearch(query, config = defaultConfig) {
  const { key } = resolveSearchApiKey(config);
  if (!key) {
    throw Object.assign(new Error('没有可用的 DeepSeek API key'), { code: 'NO_KEY' });
  }
  const baseURL = config.baseURL || process.env.DEEPSEEK_SEARCH_BASE_URL || DEFAULT_BASE_URL;
  const { url, addresses } = await validateSearchEndpoint(baseURL);
  const endpoint = new URL(`${url.toString().replace(/\/+$/, '')}/messages`);
  const body = JSON.stringify({
    model: config.model || DEFAULT_MODEL,
    max_tokens: config.maxTokens || defaultConfig.maxTokens,
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: `Perform a web search for the query: ${query}` }]
    }],
    tools: [{
      type: SEARCH_TOOL_TYPE,
      name: 'web_search',
      max_uses: config.maxUses || defaultConfig.maxUses
    }]
  });
  const response = await postJson(endpoint, addresses, {
    headers: {
      'x-api-key': key,
      authorization: `Bearer ${key}`,
      'anthropic-version': DEFAULT_API_VERSION,
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': 'agy-hakimi-web-search/4.1.10'
    },
    body,
    timeoutMs: config.timeoutMs || DEFAULT_TIMEOUT_MS
  });
  if (response.status < 200 || response.status >= 300) {
    // 上游/代理的鉴权错误可能回显请求凭据。错误会进入模型上下文及兜底 note，
    // 因此只返回可定位的 HTTP 状态，不能传播未经信任的响应主体。
    throw Object.assign(
      new Error(`DeepSeek 搜索接口 HTTP ${response.status}`),
      { code: 'HTTP_ERROR', status: response.status }
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(response.text);
  } catch {
    throw Object.assign(new Error('DeepSeek 搜索接口返回了无法解析的响应'), { code: 'BAD_BODY' });
  }
  return mapDeepSeekResponse(parsed, config.maxResults || defaultConfig.maxResults, key);
}

function decodeEntities(text) {
  return String(text ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickTag(block, tag) {
  const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
  return match ? decodeEntities(match[1]) : '';
}

/** Bing 的 RSS 结果（比 HTML 页面稳定：没有 JS、结构固定）。 */
export function parseBingRss(xml, maxResults = 8) {
  const results = [];
  const seen = new Set();
  for (const match of String(xml ?? '').matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const block = match[1];
    const url = normalizeSearchUrl(pickTag(block, 'link'));
    if (!url || seen.has(url)) continue;
    const title = pickTag(block, 'title').slice(0, 200);
    const snippet = pickTag(block, 'description').slice(0, 500);
    seen.add(url);
    results.push({ title: title || url, url, ...(snippet ? { snippet } : {}) });
    if (results.length >= maxResults) break;
  }
  return results;
}

/** Bing 的 HTML 结果页（RSS 不可用时的兜底，保持旧实现的解析口径）。 */
export function parseBingHtml(html, maxResults = 8) {
  const results = [];
  const seen = new Set();
  const blocks = String(html ?? '').split('<li class="b_algo"').slice(1);
  for (const block of blocks) {
    const hrefMatch = block.match(/<a[^>]+href="(https?:\/\/[^"]+)"/i);
    if (!hrefMatch) continue;
    const url = normalizeSearchUrl(decodeEntities(hrefMatch[1]));
    if (!url || seen.has(url)) continue;
    const titleMatch = block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const title = titleMatch ? decodeEntities(titleMatch[1]).slice(0, 200) : '';
    const snippetMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = snippetMatch ? decodeEntities(snippetMatch[1]).slice(0, 500) : '';
    seen.add(url);
    results.push({ title: title || url, url, ...(snippet ? { snippet } : {}) });
    if (results.length >= maxResults) break;
  }
  return results;
}

/** Bing 搜索（RSS 优先，HTML 兜底）。 */
export async function bingSearch(query, config = defaultConfig) {
  const maxResults = config.maxResults || defaultConfig.maxResults;
  const rss = new URL('https://cn.bing.com/search');
  rss.searchParams.set('q', query);
  rss.searchParams.set('format', 'rss');
  rss.searchParams.set('count', String(Math.min(20, maxResults)));
  rss.searchParams.set('setlang', 'zh-hans');
  rss.searchParams.set('cc', 'CN');
  try {
    const res = await safeFetch(rss.toString(), 512000);
    if (res.statusCode >= 200 && res.statusCode < 300) {
      const results = parseBingRss(res.body, maxResults);
      if (results.length) return results;
    }
  } catch {}
  const html = new URL('https://cn.bing.com/search');
  html.searchParams.set('q', query);
  html.searchParams.set('count', String(Math.min(20, maxResults)));
  html.searchParams.set('setlang', 'zh-hans');
  html.searchParams.set('cc', 'CN');
  const res = await safeFetch(html.toString(), 512000);
  if (res.statusCode < 200 || res.statusCode >= 300) throw new Error(`Bing 搜索 HTTP ${res.statusCode}`);
  return parseBingHtml(res.body, maxResults);
}

async function bingHtmlDirectSearch(query, { maxResults = 8, fetchImpl = safeFetch } = {}) {
  const base = ['https:', '', ['cn', 'bing', 'com'].join('.'), 'search'].join('/');
  const html = new URL(base);
  html.searchParams.set('q', query);
  html.searchParams.set('count', String(Math.min(20, Math.max(6, maxResults))));
  html.searchParams.set('setlang', 'zh-hans');
  html.searchParams.set('cc', 'CN');
  const res = await fetchImpl(html.toString(), 512000);
  if (!res || res.statusCode < 200 || res.statusCode >= 300) return [];
  return parseBingHtml(res.body, maxResults);
}

const cache = new Map(); // `${provider}|${query}` -> { at, value }

export function clearSearchCache() {
  cache.clear();
}

/**
 * 统一入口：按配置选择 provider；`auto` 先试 DeepSeek（与 DSH 同源），失败回退 Bing。
 * @returns {{query:string, provider:'deepseek'|'bing', results:object[], fallbackFrom?:string, note?:string}}
 */
export async function webSearch(query, options = {}) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('查询词为空');
  const config = { ...loadSearchConfig(options.root ?? process.cwd()), ...(options.config ?? {}) };
  const wanted = options.provider ?? config.provider;
  const cacheKey = `${wanted}|${q}|${config.maxResults}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

  const attemptDeepSeek = async () => {
    const results = await deepseekSearch(q, config);
    return { query: q, provider: 'deepseek', results };
  };
  const attemptBing = async () => {
    const results = await bingSearch(q, config);
    return { query: q, provider: 'bing', results };
  };

  let value;
  if (wanted === 'deepseek') {
    value = await attemptDeepSeek();
  } else if (wanted === 'bing') {
    value = await attemptBing();
  } else {
    try {
      value = await attemptDeepSeek();
    } catch (error) {
      const reason = error?.code === 'NO_KEY' ? '未配置 DeepSeek 搜索凭据' : `DeepSeek 搜索不可用：${error?.message ?? error}`;
      try {
        value = await attemptBing();
      } catch (bingError) {
        // 两个后端都失败时把**两边**的原因都带出来，否则调用方只会看到 Bing 的错，
        // 完全不知道 DeepSeek 这一路为什么不行（排查时最需要的信息）。
        throw new Error(`${reason}；Bing 兜底也失败：${bingError?.message ?? bingError}`);
      }
      value = { ...value, fallbackFrom: 'deepseek', note: `${reason}，已回退 Bing` };
    }
  }
  // 空结果必须显式说明：以前直接返回 `results: []`，模型分不清「真没搜到」和
  // 「搜索接口静默失效」，会一直换关键词重试（issue #17）。现在给出可操作的下一步。
  // ⚠️ 这段必须在 `cache.set` **之前**：note 走的是「新建对象」而不是原地改，
  // 而缓存里存的是**引用**。反过来写（先缓存、后加 note）时，5 分钟内的重复查询会命中
  // 那个没有 note 的旧对象 —— 恰好是模型最容易开始重试的场景（同一句 query 连着问）。
  if (Array.isArray(value.results) && value.results.length === 0) {
    value = { ...value, note: [value.note, '没有搜到结果（可换个说法/加限定词；仍为空就不要再重复搜索）'].filter(Boolean).join('；') };
  }
  cache.set(cacheKey, { at: Date.now(), value });
  if (cache.size > CACHE_MAX_ENTRIES) {
    for (const key of [...cache.keys()].slice(0, cache.size - CACHE_MAX_ENTRIES)) cache.delete(key);
  }
  return value;
}

const imageSearchCache = new Map(); // `${q}|${limit}` -> { at, value }

export function clearImageSearchCache() {
  imageSearchCache.clear();
}

function decodeHtmlAttrs(str) {
  return String(str ?? '')
    .replace(/&quot;/gi, '"')
    .replace(/&#34;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

/**
 * 解析 Bing Images 异步接口 HTML 片段中的图片元数据列表。
 */
export function parseBingImagesHtml(html, maxResults = 6) {
  const raw = String(html ?? '');
  const limit = Math.max(1, Math.min(20, Math.round(Number(maxResults) || 6)));
  const seenUrls = new Set();
  const out = [];
  const matches = raw.matchAll(/m="([^"]+)"/g);
  for (const m of matches) {
    if (out.length >= limit) break;
    const jsonStr = decodeHtmlAttrs(m[1]);
    if (!jsonStr.includes('"murl"')) continue;
    let obj;
    try {
      obj = JSON.parse(jsonStr);
    } catch {
      continue;
    }
    const imageUrl = typeof obj?.murl === 'string' ? obj.murl.trim() : '';
    if (!/^https?:\/\//i.test(imageUrl) || seenUrls.has(imageUrl)) continue;
    seenUrls.add(imageUrl);
    const thumbUrl = typeof obj?.turl === 'string' && /^https?:\/\//i.test(obj.turl.trim()) ? obj.turl.trim() : '';
    const sourceUrl = typeof obj?.purl === 'string' && /^https?:\/\//i.test(obj.purl.trim()) ? obj.purl.trim() : '';
    const title = decodeHtmlAttrs(typeof obj?.t === 'string' ? obj.t : '').replace(/\s+/g, ' ').trim().slice(0, 120);
    out.push({
      title,
      imageUrl,
      ...(thumbUrl ? { thumbUrl } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(Number(obj?.mw) > 0 && Number(obj?.mh) > 0 ? { width: Number(obj.mw), height: Number(obj.mh) } : {}),
    });
  }
  return out;
}

/**
 * 免 Key 联网搜图（优先 cn.bing.com/images/async，失败回退 www.bing.com/images/async），
 * 走 SSRF 安全抓取并返回可供 `qq_send_web_image` 使用的公网图片链接。
 */
export async function webImageSearch(query, { maxResults = 6, fetchImpl = safeFetch } = {}) {
  const q = String(query ?? '').replace(/\[CQ:[^\]]*\]/gi, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!q) throw new Error('查询词为空');
  const limit = Math.max(1, Math.min(10, Math.round(Number(maxResults) || 6)));
  const cacheKey = `${q}|${limit}`;
  const cached = imageSearchCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

  const hosts = ['https://cn.bing.com/images/async', 'https://www.bing.com/images/async'];
  let images = [];
  const errors = [];
  for (const base of hosts) {
    const u = new URL(base);
    u.searchParams.set('q', q);
    u.searchParams.set('first', '1');
    u.searchParams.set('count', String(Math.min(16, Math.max(8, limit * 2))));
    u.searchParams.set('mmasync', '1');
    try {
      const res = await fetchImpl(u.toString(), 260000, { allowPorts: [80, 443] });
      if (res?.statusCode >= 200 && res?.statusCode < 300) {
        const parsed = parseBingImagesHtml(res.body, limit);
        if (parsed.length > 0) {
          images = parsed;
          break;
        }
        errors.push(`${u.hostname}: 未解析出有效图片链接`);
      } else {
        errors.push(`${u.hostname}: HTTP ${res?.statusCode ?? '?'}`);
      }
    } catch (err) {
      errors.push(`${u.hostname}: ${err?.message ?? err}`);
    }
  }

  if (images.length === 0 && errors.length >= hosts.length && errors.every((e) => !e.includes('未解析出'))) {
    throw new Error(`搜图失败：${errors.join('；')}`);
  }

  const value = {
    ok: true,
    provider: 'bing-images',
    query: q,
    count: images.length,
    images,
    note: images.length > 0
      ? '请从 images 里选一张最贴切的图片，把 imageUrl 与 fallbackUrl(填入 thumbUrl) 传给 qq_send_web_image 发送到 QQ（若原图防盗链，桥接会自动用 thumbUrl 兜底）。'
      : '没有搜到合适的图片，建议换更具体/简短的关键词，或改用生成图片工具。',
  };
  imageSearchCache.set(cacheKey, { at: Date.now(), value });
  if (imageSearchCache.size > CACHE_MAX_ENTRIES) {
    for (const k of [...imageSearchCache.keys()].slice(0, imageSearchCache.size - CACHE_MAX_ENTRIES)) imageSearchCache.delete(k);
  }
  return value;
}

const memeLookupCache = new Map();

export function clearMemeLookupCache() {
  memeLookupCache.clear();
}

/**
 * 清洗待联网查梗/快查的查询词：剔除 CQ 码、B站/QQ 装扮表情标签（如 `[夏川玥玥收藏集_晕了]`、`[妮莉安表情包_哭哭]`）与控制字符。
 */
export function sanitizeMemeLookupTerm(rawQuery) {
  let q = String(rawQuery ?? '')
    .replace(/\[CQ:[^\]]*\]/gi, ' ')
    .replace(/\[[^\[\]\n]{1,24}(?:收藏集|表情包|装扮|动态表情)_[^\[\]\n]{1,16}\]/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (q.length > 80) q = q.slice(0, 80).trim();
  return q;
}

async function fetchZhWikiSearchSnippets(term, { limit = 2, fetchImpl = safeFetch } = {}) {
  const clean = String(term ?? '').trim();
  if (!clean) return [];
  try {
    const u = new URL('https://zh.wikipedia.org/w/api.php');
    u.searchParams.set('action', 'query');
    u.searchParams.set('list', 'search');
    u.searchParams.set('srsearch', clean);
    u.searchParams.set('utf8', '1');
    u.searchParams.set('format', 'json');
    u.searchParams.set('srlimit', String(Math.max(1, Math.min(4, limit))));
    const res = await fetchImpl(u.toString(), 196000, { allowPorts: [80, 443] });
    if (!res || res.statusCode < 200 || res.statusCode >= 300) return [];
    const parsed = JSON.parse(String(res.body || '{}'));
    const hits = Array.isArray(parsed?.query?.search) ? parsed.query.search : [];
    const out = [];
    for (const item of hits) {
      const title = decodeEntities(item?.title || '').slice(0, 120);
      const snippet = decodeEntities(item?.snippet || '').slice(0, 320);
      if (!title && !snippet) continue;
      out.push({
        title: title ? `维基百科：${title}` : '维基百科词条',
        url: `https://zh.wikipedia.org/wiki/${encodeURIComponent(String(item?.title || clean).replace(/\s+/g, '_'))}`,
        ...(snippet ? { snippet } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

const MEME_QUERY_INTENT_RE = /(?:什么梗|啥梗|啥意思|什么意思|出自|出处|来源|黑话|空耳|谐音|百科|表情包)/i;
const MEME_SUFFIX_TOKEN_RE = /^(?:是什么梗|啥梗|什么梗|是什么意思|啥意思|什么意思|意思|出自哪里|出自哪|出自|出处|来源|百科|黑话|是什么|啥)$/i;
const DEFAULT_PERSONA_FILLERS = new Set(['哈基米', '基米', '猫猫', '小猫', '本猫', '本喵']);
const DICT_NOISE_HOST_TEST_RE = /(?:^|\.)(?:zdic|5156edu|guoxuedashi|cidianwang|hydcd|dict|xingzuo|qiming)\./i;
const BAIDU_HANYU_HOST_RE = /^hanyu\.baidu\./i;
const SINGLE_CHAR_OR_SURNAME_NOISE_RE = /(?:[“"「『]?[\u4e00-\u9fa5][”"」』]?字的(?:解释|意思|读音|拼音|笔画|部首|五笔|释义)|新华字典|康熙字典|说文解字|汉典|汉字释义|组词造句|基本字义|百家姓|[\u4e00-\u9fa5]姓(?:起源|来源|氏族|历史|宗祠|起名|的名人))/i;
const MEME_SIGNAL_RE = /(?:梗|表情包|嗷呜|二次元|空耳|谐音|黑话|弹幕|鬼畜|名场面|出自|出处|什么意思|网络用语|流行语|B站|哔哩哔哩|贴吧|萌娘|小鸡词典|小红书|抖音|知乎)/i;
const HIGH_SIGNAL_MEME_HOST_RE = /(?:^|\.)(?:bilibili|moegirl|jikipedia|zhihu|xiaohongshu|douyin|acfun|nga|weibo)\.|^tieba\.baidu\./i;

/**
 * 构造防拆词、去自称污染的查梗检索词：
 * - 例如模型误输出 `"老吴 哈基米 是什么梗"` 时，自动剥离独立空格混入的机器人自称 `"哈基米"`，提取核心词 `"老吴"` 加双引号防单字拆分；
 * - 若用户本来就搜 `"哈基米"` 或 `"哈基米叮咚鸡南北绿豆"`（无其他独立候选词），完整保留不误剥离。
 */
export function buildMemeSearchQuery(rawCleanTerm, { mode = 'slang', selfNames = [] } = {}) {
  const cleanTerm = sanitizeMemeLookupTerm(rawCleanTerm);
  if (!cleanTerm) return { searchQuery: '', coreTerm: '', isMemeQuery: false };
  const normMode = mode === 'web' ? 'web' : 'slang';
  const isMemeQuery = normMode === 'slang' || MEME_QUERY_INTENT_RE.test(cleanTerm);
  if (!isMemeQuery) {
    return { searchQuery: cleanTerm, coreTerm: cleanTerm, isMemeQuery: false };
  }

  const fillerSet = new Set(DEFAULT_PERSONA_FILLERS);
  for (const name of (Array.isArray(selfNames) ? selfNames : [])) {
    const n = String(name || '').trim().toLowerCase();
    if (n.length >= 2) fillerSet.add(n);
  }

  const rawTokens = cleanTerm
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const contentTokens = rawTokens.filter((t) => !MEME_SUFFIX_TOKEN_RE.test(t.replace(/[?？!！。，,~～]+$/g, '')));
  const strippedTrailing = contentTokens.map((t) => (
    t.length > 3 ? t.replace(/(?:是什么梗|啥梗|是什么意思|啥意思|什么意思)[?？!！]*$/i, '').trim() : t
  )).filter(Boolean);

  const nonFiller = strippedTrailing.filter((t) => !fillerSet.has(t.replace(/^["'“”「」]+|["'“”「」]+$/g, '').toLowerCase()));
  const chosenTokens = nonFiller.length > 0 ? nonFiller : (strippedTrailing.length > 0 ? strippedTrailing : rawTokens);
  const rawCore = chosenTokens.join(' ').replace(/^["'“”「」]+|["'“”「」]+$/g, '').trim() || cleanTerm;

  const shouldQuoteCore = !rawCore.includes(' ') && !rawCore.includes('"') && rawCore.length >= 2 && rawCore.length <= 5;
  const formattedCore = shouldQuoteCore ? `"${rawCore}"` : rawCore;
  const searchQuery = shouldQuoteCore
    ? `${formattedCore} 是什么梗 表情包 意思`
    : (MEME_QUERY_INTENT_RE.test(rawCore) ? rawCore : `${formattedCore} 是什么梗 意思`);

  return {
    searchQuery,
    coreTerm: rawCore,
    isMemeQuery: true,
  };
}

/**
 * 过滤单字字典释义、百家姓起名网等与网络热梗无关的 SEO 噪音，并按核心词完整命中与社区信源重排。
 */
export function filterAndRankMemeSearchResults(items, { coreTerm = '', isMemeQuery = true } = {}) {
  const list = Array.isArray(items) ? items : [];
  const bareCore = String(coreTerm || '').replace(/^["'“”「」]+|["'“”「」]+$/g, '').trim();
  if (!isMemeQuery || !bareCore) return list;
  const lowerCore = bareCore.toLowerCase();

  const scored = [];
  for (let idx = 0; idx < list.length; idx += 1) {
    const item = list[idx];
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title ?? '').trim();
    const snippet = String(item.snippet ?? item.description ?? '').trim();
    const combined = `${title} ${snippet}`;
    if (!combined.trim()) continue;

    let hostname = '';
    if (item.url) {
      try { hostname = new URL(String(item.url)).hostname.toLowerCase(); } catch {}
    }
    const isDictHost = Boolean(hostname && (DICT_NOISE_HOST_TEST_RE.test(hostname) || BAIDU_HANYU_HOST_RE.test(hostname)));
    const isCharOrSurnameDef = SINGLE_CHAR_OR_SURNAME_NOISE_RE.test(combined);
    const hasMemeSignal = MEME_SIGNAL_RE.test(combined);
    const hasFullCore = bareCore.length >= 2 ? combined.toLowerCase().includes(lowerCore) : true;

    if (isDictHost && !hasMemeSignal) continue;
    if (isCharOrSurnameDef && (!hasFullCore || !hasMemeSignal)) continue;

    let score = 0;
    if (hasFullCore) score += 4;
    else score -= 3;
    if (hasMemeSignal) score += 3;
    if (hostname && HIGH_SIGNAL_MEME_HOST_RE.test(hostname)) score += 2;
    scored.push({ item, score, idx });
  }

  scored.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
  return scored.map((x) => x.item);
}

/**
 * 面向宿主 `<lookup type="web|slang" .../>` 与控制台「联网查梗直入库」的极速联网检索（默认 5.5s 超时保护 + 5 分钟 LRU 缓存）。
 */
export async function lookupMemeOnline(query, {
  mode = 'slang',
  maxResults = 4,
  root = process.cwd(),
  selfNames = [],
  searchFn = null,
  fetchImpl = safeFetch,
  timeoutMs = 5500,
} = {}) {
  const cleanTerm = sanitizeMemeLookupTerm(query);
  if (!cleanTerm) {
    return { ok: false, query: '', searchQuery: '', provider: 'none', results: [], error: '查询词为空' };
  }
  const normMode = mode === 'web' ? 'web' : 'slang';
  const limit = Math.max(1, Math.min(8, Math.round(Number(maxResults) || 4)));
  const { searchQuery, coreTerm, isMemeQuery } = buildMemeSearchQuery(cleanTerm, { mode: normMode, selfNames });
  const cacheHash = crypto.createHash('sha1').update(`${normMode}|${searchQuery}|${limit}`).digest('hex').slice(0, 20);
  if (!searchFn) {
    const cached = memeLookupCache.get(cacheHash);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
  }

  const fetchCount = isMemeQuery ? Math.min(12, Math.max(limit + 4, limit * 2)) : limit;
  const effTimeout = Math.max(800, Math.min(15000, Math.round(Number(timeoutMs) || 5500)));
  const runSearch = typeof searchFn === 'function'
    ? () => Promise.resolve(searchFn(searchQuery, { root, maxResults: limit, mode: normMode, rawTerm: cleanTerm, coreTerm }))
    : () => webSearch(searchQuery, {
        root,
        config: {
          maxResults: fetchCount,
          timeoutMs: Math.max(5000, effTimeout),
        },
      });

  const runWithDeadline = (promise, fallbackVal) => Promise.race([
    promise,
    new Promise((resolve) => {
      const t = setTimeout(() => resolve(fallbackVal), effTimeout);
      t.unref?.();
    }),
  ]);

  let primaryError = '';
  const [webOut, wikiHits] = await Promise.all([
    runWithDeadline(
      runSearch().catch((err) => {
        primaryError = String(err?.message ?? err ?? '联网检索失败').slice(0, 180);
        return null;
      }),
      null,
    ),
    (!searchFn && isMemeQuery)
      ? runWithDeadline(fetchZhWikiSearchSnippets(coreTerm || cleanTerm, { limit: 2, fetchImpl }), [])
      : Promise.resolve([]),
  ]);

  const rawWebList = Array.isArray(webOut)
    ? webOut
    : (Array.isArray(webOut?.results) ? webOut.results : []);
  let rankedCandidates = filterAndRankMemeSearchResults(
    [...rawWebList, ...(Array.isArray(wikiHits) ? wikiHits : [])],
    { coreTerm, isMemeQuery },
  );

  // 若 Bing RSS 仅返回单字字典/姓氏垃圾并被全部滤除，自动回退一次完整网页 HTML 索引补搜二次元/表情包语境
  if (!searchFn && isMemeQuery && rankedCandidates.length === 0 && coreTerm) {
    const htmlRescueHits = await runWithDeadline(
      bingHtmlDirectSearch(`"${coreTerm}" 是什么梗 表情包 二次元`, { maxResults: fetchCount, fetchImpl }).catch(() => []),
      [],
    );
    if (Array.isArray(htmlRescueHits) && htmlRescueHits.length > 0) {
      rankedCandidates = filterAndRankMemeSearchResults(htmlRescueHits, { coreTerm, isMemeQuery });
    }
  }

  const seen = new Set();
  const mergedResults = [];
  for (const item of rankedCandidates) {
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
    const snippet = String(item.snippet ?? item.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 360);
    const url = normalizeSearchUrl(item.url) || '';
    const dedupeKey = url || `${title}|${snippet.slice(0, 60)}`;
    if (!dedupeKey || seen.has(dedupeKey) || (!title && !snippet)) continue;
    seen.add(dedupeKey);
    mergedResults.push({
      title: title || cleanTerm,
      ...(url ? { url } : {}),
      ...(snippet ? { snippet } : {}),
    });
    if (mergedResults.length >= limit) break;
  }

  const value = {
    ok: mergedResults.length > 0,
    query: cleanTerm,
    searchQuery,
    provider: webOut?.provider || (wikiHits?.length ? 'zh-wikipedia' : 'web'),
    results: mergedResults,
    ...(!mergedResults.length && primaryError ? { error: primaryError } : {}),
  };

  if (!searchFn && mergedResults.length > 0) {
    memeLookupCache.set(cacheHash, { at: Date.now(), value });
    if (memeLookupCache.size > CACHE_MAX_ENTRIES) {
      for (const k of [...memeLookupCache.keys()].slice(0, memeLookupCache.size - CACHE_MAX_ENTRIES)) {
        memeLookupCache.delete(k);
      }
    }
  }
  return value;
}
