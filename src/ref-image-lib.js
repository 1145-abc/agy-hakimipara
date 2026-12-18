/**
 * AGY 生图工作室 —— 四分类参考图库、主角自设图秒认与双引擎生图库 (src/ref-image-lib.js)
 *
 * 1. 托管四分类参考图库（character 人物 / outfit 服饰 / scene 场景 / prop 道具），支持别名标签自动匹配；
 * 2. 支持指定 1 张「猫猫本人主设图」（默认沿用插件内置 cat-avatar.png），并预压 <= 256px 缩略图常驻内存；
 * 3. 提供纯本地零 Token 看图门控（按会话只随图附带一次、宽屏/长图截图自动跳过）；
 * 4. 支持 OpenAI 兼容 /v1/images 接口生图与多参考图编辑（与本机 Codex CLI 生图并存）。
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeFetchBuffer, validateFetchUrl } from './safe-fetch.js';
import { clearProxyTunnelPool, proxyAwareFetch, resetSystemProxyCache } from './system-proxy.js';

async function readResponseBytesLimited(res, maxBytes, label = '响应体') {
  const limit = Math.max(1024, Number(maxBytes) || (15 * 1024 * 1024));
  const lenHdr = Number(res?.headers?.get?.('content-length') || 0);
  if (Number.isFinite(lenHdr) && lenHdr > limit) {
    try { await res?.body?.cancel?.(); } catch {}
    throw new Error(`${label}超出 ${Math.round(limit / (1024 * 1024))}MB 限制`);
  }
  const reader = res?.body?.getReader?.();
  if (!reader) {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > limit) {
      throw new Error(`${label}超出 ${Math.round(limit / (1024 * 1024))}MB 限制`);
    }
    return Buffer.from(ab);
  }
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      total += buf.length;
      if (total > limit) {
        try { await reader.cancel(); } catch {}
        throw new Error(`${label}超出 ${Math.round(limit / (1024 * 1024))}MB 限制`);
      }
      chunks.push(buf);
    }
  } finally {
    try { reader.releaseLock?.(); } catch {}
  }
  return Buffer.concat(chunks, total);
}

export const MAX_REF_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_REF_IMAGE_COUNT = 100;
export const DEFAULT_MAX_REF_MATCH = 3;

export const REF_IMAGE_CATEGORIES = Object.freeze(['character', 'outfit', 'scene', 'prop']);
export const REF_CATEGORY_LABELS = Object.freeze({
  character: '人物',
  outfit: '服饰',
  scene: '场景',
  prop: '道具',
});

export const DEFAULT_STUDIO_CONFIG = Object.freeze({
  provider: 'agy-native',
  apiBaseUrl: '',
  apiKey: '',
  model: 'gpt-image-2.6-flare',
  comfyuiBaseUrl: 'http://127.0.0.1:8188',
  comfyuiCheckpoint: '',
  comfyuiNegativePrompt: 'lowres, bad anatomy, bad hands, text, error, blurry, watermark, extra fingers',
  comfyuiSteps: 20,
  comfyuiCfg: 7,
  comfyuiWorkflowJson: '',
  autoSelfRefInImages: true,
  proactiveStrategy: 'on_request',
  situations: ['日常自拍', '摸鱼', '出门逛街', '深夜犯困'],
});

const MIME_TO_EXT = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
});

/**
 * 清理参考图名称、说明或标签文本，剥离控制字符并限制长度。
 */
export function sanitizeRefText(raw, maxLen = 120) {
  const s = String(raw ?? '')
    .replace(/[\0\r\n\u0001-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  return s.slice(0, Math.max(1, Number(maxLen) || 120));
}

/**
 * 规范化参考图分类，仅允许 character / outfit / scene / prop，默认 character。
 */
export function normalizeRefCategory(raw, fallback = 'character') {
  const c = String(raw ?? '').trim().toLowerCase();
  if (REF_IMAGE_CATEGORIES.includes(c)) return c;
  return REF_IMAGE_CATEGORIES.includes(fallback) ? fallback : 'character';
}

/**
 * 规范化触发标签列表：按逗号/中文逗号/顿号/空格拆分、去重、单标签最长 24 字、最多 20 个。
 */
export function normalizeRefTags(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : String(raw ?? '').split(/[,，、;\s]+/);
  const seenLower = new Set();
  const out = [];
  for (const item of arr) {
    const clean = sanitizeRefText(item, 24);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * 判断目标路径是否严格位于基准目录内部，防止路径穿越。
 */
export function isInsideDir(baseDir, targetPath) {
  const absBase = path.resolve(baseDir);
  const absTarget = path.resolve(targetPath);
  const rel = path.relative(absBase, absTarget);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 基于文件头魔数检测参考图 MIME 类型，仅允许 PNG / JPEG / WEBP。
 */
export function detectRefImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return '';
}

function clampPriority(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-100, Math.min(100, Math.round(n)));
}

function normalizeStoredEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = sanitizeRefText(raw.id, 64);
  const file = path.basename(String(raw.file ?? '').trim());
  if (!id || !file) return null;
  const mimeType = Object.hasOwn(MIME_TO_EXT, raw.mimeType) ? raw.mimeType : '';
  const category = normalizeRefCategory(raw.category, 'character');
  const isSelf = category === 'character' && raw.isSelf === true;
  return {
    id,
    file,
    name: sanitizeRefText(raw.name, 60) || id,
    category,
    isSelf,
    tags: normalizeRefTags(raw.tags),
    note: sanitizeRefText(raw.note, 240),
    priority: clampPriority(raw.priority),
    enabled: raw.enabled !== false,
    mimeType,
    bytes: Math.max(0, Number(raw.bytes) || 0),
    createdAt: sanitizeRefText(raw.createdAt, 40) || new Date().toISOString(),
    updatedAt: sanitizeRefText(raw.updatedAt, 40) || new Date().toISOString(),
  };
}

function defaultAtomicWriteJson(filePath, data, { mode } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), mode ? { encoding: 'utf8', mode } : 'utf8');
    fs.renameSync(tmp, filePath);
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {}
  }
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isStandaloneTokenMatch(textLower, tokenLower) {
  const boundary = '(?:^|[\\s,，、.。!！?？:：;；/\\\\()（）【】\\[\\]「」"\'`~\\-])';
  const boundaryEnd = '(?:$|[\\s,，、.。!！?？:：;；/\\\\()（）【】\\[\\]「」"\'`~\\-])';
  const re = new RegExp(`${boundary}${escapeRegExp(tokenLower)}${boundaryEnd}`, 'i');
  return re.test(textLower);
}

/**
 * 规范化 AGY 生图工作室配置。
 */
export function normalizeStudioConfig(raw = {}, prev = DEFAULT_STUDIO_CONFIG) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const base = prev && typeof prev === 'object' ? prev : DEFAULT_STUDIO_CONFIG;
  const rawProv = String(src.provider !== undefined ? src.provider : (base.provider || 'agy-native')).trim();
  const provider = ['agy-native', 'codex', 'openai-compat', 'comfyui'].includes(rawProv) ? rawProv : 'agy-native';
  const apiBaseUrl = sanitizeRefText(src.apiBaseUrl !== undefined ? src.apiBaseUrl : base.apiBaseUrl, 300).replace(/\/+$/, '');
  const model = sanitizeRefText(
    src.model !== undefined ? src.model : (base.model || DEFAULT_STUDIO_CONFIG.model),
    120,
  ) || DEFAULT_STUDIO_CONFIG.model;
  const comfyuiBaseUrl = sanitizeRefText(
    src.comfyuiBaseUrl !== undefined ? src.comfyuiBaseUrl : (base.comfyuiBaseUrl || DEFAULT_STUDIO_CONFIG.comfyuiBaseUrl),
    300,
  ).replace(/\/+$/, '') || DEFAULT_STUDIO_CONFIG.comfyuiBaseUrl;
  const comfyuiCheckpoint = sanitizeRefText(
    src.comfyuiCheckpoint !== undefined ? src.comfyuiCheckpoint : (base.comfyuiCheckpoint || ''),
    240,
  );
  const comfyuiNegativePrompt = sanitizeRefText(
    src.comfyuiNegativePrompt !== undefined
      ? src.comfyuiNegativePrompt
      : (base.comfyuiNegativePrompt ?? DEFAULT_STUDIO_CONFIG.comfyuiNegativePrompt),
    1000,
  );
  const stepsRaw = Number(src.comfyuiSteps !== undefined ? src.comfyuiSteps : (base.comfyuiSteps ?? DEFAULT_STUDIO_CONFIG.comfyuiSteps));
  const comfyuiSteps = Number.isFinite(stepsRaw) ? Math.min(80, Math.max(1, Math.round(stepsRaw))) : DEFAULT_STUDIO_CONFIG.comfyuiSteps;
  const cfgRaw = Number(src.comfyuiCfg !== undefined ? src.comfyuiCfg : (base.comfyuiCfg ?? DEFAULT_STUDIO_CONFIG.comfyuiCfg));
  const comfyuiCfg = Number.isFinite(cfgRaw) ? Math.round(Math.min(20, Math.max(1, cfgRaw)) * 10) / 10 : DEFAULT_STUDIO_CONFIG.comfyuiCfg;
  let comfyuiWorkflowJson = String(
    src.comfyuiWorkflowJson !== undefined ? src.comfyuiWorkflowJson : (base.comfyuiWorkflowJson || ''),
  ).replace(/\0/g, '').trim().slice(0, 120_000);
  if (comfyuiWorkflowJson) {
    try {
      const parsedWf = JSON.parse(comfyuiWorkflowJson);
      if (!parsedWf || typeof parsedWf !== 'object' || Array.isArray(parsedWf)) {
        comfyuiWorkflowJson = String(base.comfyuiWorkflowJson || '');
      }
    } catch {
      comfyuiWorkflowJson = String(base.comfyuiWorkflowJson || '');
    }
  }
  const strategyRaw = String(src.proactiveStrategy !== undefined ? src.proactiveStrategy : (base.proactiveStrategy || 'on_request')).trim();
  const proactiveStrategy = ['off', 'on_request', 'contextual'].includes(strategyRaw) ? strategyRaw : 'on_request';
  const autoSelfRefInImages = src.autoSelfRefInImages !== undefined
    ? src.autoSelfRefInImages !== false
    : (base.autoSelfRefInImages !== false);
  const situations = src.situations !== undefined
    ? normalizeRefTags(src.situations)
    : (Array.isArray(base.situations) ? [...base.situations] : [...DEFAULT_STUDIO_CONFIG.situations]);
  const apiKey = src.apiKey !== undefined ? String(src.apiKey || '').trim().slice(0, 500) : String(base.apiKey || '');
  return {
    provider,
    apiBaseUrl,
    apiKey,
    model,
    comfyuiBaseUrl,
    comfyuiCheckpoint,
    comfyuiNegativePrompt,
    comfyuiSteps,
    comfyuiCfg,
    comfyuiWorkflowJson,
    autoSelfRefInImages,
    proactiveStrategy,
    situations,
  };
}

/**
 * 纯本地零 Token 门控：决定调用 qq_get_message_images 时是否顺手附带猫猫 256px 自设图对照。
 */
export function shouldAttachSelfRefForMessage({
  images = [],
  contextText = '',
  roleNames = [],
  alreadySentInSession = false,
} = {}) {
  if (alreadySentInSession) return false;
  const validImgs = (Array.isArray(images) ? images : []).filter((img) => img && img.data && img.mimeType);
  if (validImgs.length === 0) return false;

  const text = String(contextText || '').trim();
  const cleanRoleNames = (Array.isArray(roleNames) ? roleNames : [])
    .map((n) => String(n || '').trim())
    .filter((n) => n.length >= 2);
  if (cleanRoleNames.some((n) => text.toLowerCase().includes(n.toLowerCase()))) {
    return true;
  }
  if (/你长什么样|自拍|头像|是不是你|画的你|长得像你|像你吗|认出|本人|猫猫|哈基米/.test(text)) {
    return true;
  }

  // 若全部图片都是明显的高清宽屏桌面截图或手机超长滚动截屏，直接跳过以节省 Token
  const allUnrelatedScreenshots = validImgs.every((img) => {
    const w = Number(img.width) || 0;
    const h = Number(img.height) || 0;
    if (w <= 0 || h <= 0) return false;
    const isWideScreenshot = w >= 900 && (w / h) >= 1.7;
    const isTallScrollScreenshot = h >= 900 && (h / w) >= 2.2;
    return isWideScreenshot || isTallScrollScreenshot;
  });
  if (allUnrelatedScreenshots) return false;

  return true;
}

export const DEFAULT_OPENAI_COMPAT_IMAGE_BASE_URL = 'https://api.openai.com/v1';

function resolveOpenAiCompatEndpoint(baseUrl) {
  const rawInput = String(baseUrl ?? '').trim() || DEFAULT_OPENAI_COMPAT_IMAGE_BASE_URL;
  let parsedBase;
  try {
    parsedBase = new URL(rawInput);
  } catch {
    throw new Error('OpenAI 兼容接口 Base URL 无效');
  }
  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    throw new Error('接口 Base URL 仅支持 http/https');
  }
  if (parsedBase.username || parsedBase.password) {
    throw new Error('接口 Base URL 不能包含用户名或密码');
  }
  const normalizedBase = parsedBase.href.replace(/\/+$/, '');
  return /\/v1$/i.test(normalizedBase) ? normalizedBase : `${normalizedBase}/v1`;
}

function isTransientImageFetchError(err) {
  if (!err) return false;
  const name = String(err?.name || '');
  if (name === 'TimeoutError' || name === 'AbortError') return false;
  if (err?.isProxyConnectError === true) return true;
  const code = String(err?.code || err?.cause?.code || '');
  if (/^(?:ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)$/i.test(code)) {
    return true;
  }
  const msg = String(err?.message || '') + ' ' + String(err?.cause?.message || '');
  return /fetch failed|socket hang up|ECONNRESET|unexpected end of file|connect proxy|连接代理超时|代理 CONNECT/i.test(msg);
}

const IMAGE_MODEL_HINT_RE = /image|flux|dall-e|sdxl|sd3|kolors|cogview|wanx|imagen|recraft|ideogram|midjourney|seedream|jimeng|grok-2-image|nano-banana|gemini-.*image/i;

/**
 * 读取 OpenAI 兼容接口 `/v1/models` 可用模型列表（生图相关模型优先排在前面）。
 */
export async function probeOpenAiCompatModels({
  baseUrl,
  apiKey,
  authToken,
  fetchImpl = proxyAwareFetch,
  timeoutMs = 12_000,
} = {}) {
  const cleanKey = String(apiKey || authToken || '').trim();
  if (!cleanKey) throw new Error('请先填写或保存 OpenAI 兼容接口 API Key');
  const endpointRoot = resolveOpenAiCompatEndpoint(baseUrl);
  const modelsUrl = `${endpointRoot}/models`;

  const res = await fetchImpl(modelsUrl, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${cleanKey}`,
      accept: 'application/json',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const rawBuf = await readResponseBytesLimited(res, 4 * 1024 * 1024, '模型列表响应');
  const rawText = rawBuf.toString('utf8');
  let json = null;
  try {
    json = rawText ? JSON.parse(rawText) : {};
  } catch {
    throw new Error(`模型列表接口返回非 JSON (HTTP ${res.status})`);
  }
  if (!res.ok) {
    throw new Error(`拉取模型列表失败 (HTTP ${res.status}): ${json?.error?.message || rawText.slice(0, 160)}`);
  }

  const rawList = Array.isArray(json?.data)
    ? json.data
    : (Array.isArray(json?.models) ? json.models : []);
  const seen = new Set();
  const imgModels = [];
  const otherModels = [];
  for (const item of rawList) {
    const rawId = typeof item === 'string' ? item : (item?.id || item?.name || '');
    const id = String(rawId || '').trim().replace(/^models\//i, '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const isImage = IMAGE_MODEL_HINT_RE.test(id);
    const entry = { id, isImage };
    if (isImage) imgModels.push(entry);
    else otherModels.push(entry);
  }
  imgModels.sort((a, b) => a.id.localeCompare(b.id));
  otherModels.sort((a, b) => a.id.localeCompare(b.id));
  const models = [...imgModels, ...otherModels].slice(0, 200);
  return {
    ok: true,
    endpoint: modelsUrl,
    total: seen.size,
    imageCount: imgModels.length,
    models,
  };
}

/**
 * 通过 OpenAI 兼容 /v1/images 接口生成或基于多参考图编辑图片，校验魔数后保存至 outputDir。
 */
export async function generateImageViaOpenAiCompat({
  baseUrl,
  apiKey,
  authToken,
  model = DEFAULT_STUDIO_CONFIG.model,
  prompt,
  referenceImages = [],
  shape = '1:1 square',
  outputDir,
  fetchImpl = proxyAwareFetch,
  timeoutMs = 160_000,
} = {}) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) throw new Error('prompt 不能为空');
  const cleanKey = String(apiKey || authToken || '').trim();
  if (!cleanKey) throw new Error('AGY 生图工作室尚未配置 OpenAI 兼容接口密钥');
  const endpointRoot = resolveOpenAiCompatEndpoint(baseUrl);
  const cleanModel = String(model || DEFAULT_STUDIO_CONFIG.model).trim() || DEFAULT_STUDIO_CONFIG.model;
  // gpt-image-* 系列默认返回 b64_json，传入 response_format 会触发上游 400 Unknown parameter
  const omitResponseFormat = /^gpt-image/i.test(cleanModel);
  const size = shape.includes('16:9')
    ? '1536x1024'
    : (shape.includes('9:16') ? '1024x1536' : '1024x1024');

  const refs = Array.isArray(referenceImages) ? referenceImages.filter((r) => Buffer.isBuffer(r?.buffer)).slice(0, 3) : [];
  const startedAt = Date.now();
  const totalBudgetMs = Math.max(5000, Number(timeoutMs) || 160_000);

  const sendOnce = async (_attemptIdx, {
    forceGenerationsOnly = false,
    imageFieldName = '',
    maxRefs = refs.length,
  } = {}) => {
    const elapsed = Date.now() - startedAt;
    const remMs = Math.max(4000, totalBudgetMs - elapsed);
    const activeRefs = refs.slice(0, Math.max(0, maxRefs));
    if (activeRefs.length > 0 && !forceGenerationsOnly) {
      const fd = new FormData();
      fd.append('model', cleanModel);
      fd.append('prompt', cleanPrompt.slice(0, 3000));
      fd.append('size', size);
      fd.append('n', '1');
      // OpenAI /v1/images/edits 在传入 2 张及以上参考图时要求字段名为 image[]（重复传 image 会报 HTTP 400 Duplicate parameter: 'image'）；单图保持 image。
      const fieldKey = imageFieldName || (activeRefs.length > 1 ? 'image[]' : 'image');
      for (let i = 0; i < activeRefs.length; i += 1) {
        const mime = activeRefs[i].mimeType || 'image/png';
        const ext = MIME_TO_EXT[mime] || '.png';
        fd.append(fieldKey, new Blob([activeRefs[i].buffer], { type: mime }), `ref_${i + 1}${ext}`);
      }
      return fetchImpl(`${endpointRoot}/images/edits`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cleanKey}` },
        body: fd,
        signal: AbortSignal.timeout(remMs),
      });
    }
    return fetchImpl(`${endpointRoot}/images/generations`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cleanKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: cleanModel,
        prompt: cleanPrompt.slice(0, 3000),
        size,
        n: 1,
        ...(omitResponseFormat ? {} : { response_format: 'b64_json' }),
      }),
      signal: AbortSignal.timeout(remMs),
    });
  };

  let usedEditEndpoint = refs.length > 0;
  let usedReferenceCount = refs.length;
  let res;
  try {
    res = await sendOnce(0);
  } catch (firstErr) {
    const canRetry = isTransientImageFetchError(firstErr) && (Date.now() - startedAt + 4500) < totalBudgetMs;
    if (!canRetry) throw firstErr;
    if (fetchImpl === proxyAwareFetch) {
      resetSystemProxyCache();
      clearProxyTunnelPool();
    }
    await new Promise((r) => setTimeout(r, 350));
    res = await sendOnce(1);
  }

  // 部分第三方 OpenAI 兼容生图网关（如 gpt-image-2.6-flare 中转）仅实现 /v1/images/generations，
  // 当自动附带本人主设参考图走到 /v1/images/edits 返回 404/405/501 时，自动无感降级为纯文生图重试一次。
  if (
    refs.length > 0
    && (res.status === 404 || res.status === 405 || res.status === 501)
    && (Date.now() - startedAt + 4500) < totalBudgetMs
  ) {
    try { await res.body?.cancel?.(); } catch {}
    usedEditEndpoint = false;
    usedReferenceCount = 0;
    res = await sendOnce(1, { forceGenerationsOnly: true });
  }

  let rawBuf = await readResponseBytesLimited(res, 32 * 1024 * 1024, '生图接口响应');
  let rawText = rawBuf.toString('utf8');

  // 兼容极少数仅支持单张 image 字段的旧版第三方 /images/edits 中转：若多图发送 image[] 被报缺 image 或未知 image[]，自动降级主参考图单图重试一次
  if (
    refs.length > 1
    && (res.status === 400 || res.status === 422)
    && /(?:image\[\]|missing.*['"`]?image['"`]?|field.*['"`]?image['"`]?.*required)/i.test(rawText)
    && (Date.now() - startedAt + 4500) < totalBudgetMs
  ) {
    usedReferenceCount = 1;
    res = await sendOnce(1, { imageFieldName: 'image', maxRefs: 1 });
    rawBuf = await readResponseBytesLimited(res, 32 * 1024 * 1024, '生图接口响应');
    rawText = rawBuf.toString('utf8');
  }

  let json = null;
  try {
    json = rawText ? JSON.parse(rawText) : {};
  } catch {
    throw new Error(`生图接口返回非 JSON (HTTP ${res.status})`);
  }
  if (!res.ok) {
    throw new Error(`生图接口报错 (HTTP ${res.status}): ${json?.error?.message || rawText.slice(0, 160)}`);
  }

  const item = Array.isArray(json?.data) ? json.data[0] : null;
  let outBuf = null;
  if (item?.b64_json) {
    outBuf = Buffer.from(String(item.b64_json).trim(), 'base64');
  } else if (item?.url) {
    let imgUrl;
    try { imgUrl = new URL(String(item.url)); } catch { throw new Error('生图接口返回无效图片 URL'); }
    if (imgUrl.protocol !== 'http:' && imgUrl.protocol !== 'https:') {
      throw new Error('生图接口返回了不支持的 URL 协议');
    }
    if (fetchImpl === fetch || fetchImpl === proxyAwareFetch) {
      const fetched = await safeFetchBuffer(imgUrl.href, 15 * 1024 * 1024, { timeoutMs: 30_000 });
      outBuf = fetched.buffer;
    } else {
      await validateFetchUrl(imgUrl.href);
      const imgRes = await fetchImpl(imgUrl.href, {
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      });
      if (!imgRes.ok) {
        try { await imgRes.body?.cancel?.(); } catch {}
        throw new Error(`拉取生成图片失败 (HTTP ${imgRes.status})`);
      }
      outBuf = await readResponseBytesLimited(imgRes, 15 * 1024 * 1024, '生成图片');
    }
  }
  if (!Buffer.isBuffer(outBuf) || outBuf.length === 0) {
    throw new Error('生图接口未返回有效图片数据');
  }
  const outMime = detectRefImageMime(outBuf);
  if (!outMime) {
    throw new Error('生图接口返回内容不是合法的 PNG/JPEG/WEBP 图片');
  }

  const destDir = path.resolve(outputDir);
  fs.mkdirSync(destDir, { recursive: true });
  const outName = `agy_studio_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${MIME_TO_EXT[outMime]}`;
  const outPath = path.join(destDir, outName);
  fs.writeFileSync(outPath, outBuf);
  return {
    outputPath: outPath,
    bytes: outBuf.length,
    mimeType: outMime,
    usedEditEndpoint,
    usedReferenceCount,
    elapsedMs: Date.now() - startedAt,
  };
}

/**
 * 严格校验本地 ComfyUI 服务地址：仅允许本机回环（127.0.0.x / localhost / ::1）及 http/https，防止 SSRF。
 */
export function validateLocalComfyUiUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) throw new Error('本地 ComfyUI 地址不能为空');
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error('本地 ComfyUI 地址格式无效（示例：http://127.0.0.1:8188）');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('本地 ComfyUI 地址仅支持 http/https 协议');
  }
  if (parsed.username || parsed.password) {
    throw new Error('本地 ComfyUI 地址不能包含用户名或密码');
  }
  const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  const isLoopback = host === 'localhost'
    || host === '::1'
    || (net.isIP(host) === 4 && host.startsWith('127.'));
  if (!isLoopback) {
    throw new Error('安全限制：本地 ComfyUI 仅允许本机回环地址（127.0.0.x / localhost / [::1]）');
  }
  return `${parsed.protocol}//${parsed.host}`;
}

function resolveComfyUiSize(shape = '1:1 square') {
  const s = String(shape || '').toLowerCase();
  // 横竖屏接近 1 MP，同时保持精确比例与 16 像素对齐。
  if (s.includes('16:9')) return { width: 1280, height: 720 };
  if (s.includes('9:16')) return { width: 720, height: 1280 };
  return { width: 1024, height: 1024 };
}

/**
 * 构建提交给 ComfyUI `/prompt` 的工作流 JSON（支持内置标准 7 节点文生图或用户自定义 API Format 模板）。
 */
export function buildComfyUiWorkflow({
  prompt,
  negativePrompt = DEFAULT_STUDIO_CONFIG.comfyuiNegativePrompt,
  checkpoint = '',
  steps = 20,
  cfg = 7,
  shape = '1:1 square',
  seed = null,
  workflowJson = '',
  refImageName = '',
} = {}) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) throw new Error('prompt 不能为空');
  const cleanNeg = String(negativePrompt ?? DEFAULT_STUDIO_CONFIG.comfyuiNegativePrompt).trim();
  const cleanCkpt = String(checkpoint || '').trim();
  const { width, height } = resolveComfyUiSize(shape);
  const stepsNum = Math.min(80, Math.max(1, Math.round(Number(steps) || 20)));
  const cfgNum = Math.round(Math.min(20, Math.max(1, Number(cfg) || 7)) * 10) / 10;
  const requestedSeed = typeof seed === 'number' || (typeof seed === 'string' && seed.trim())
    ? Number(seed)
    : NaN;
  const seedNum = Number.isInteger(requestedSeed) && requestedSeed >= 0
    ? requestedSeed
    : crypto.randomInt(1, 2_147_483_647);

  const rawWf = String(workflowJson || '').trim();
  if (rawWf) {
    let parsed;
    try {
      parsed = JSON.parse(rawWf);
    } catch {
      throw new Error('自定义 ComfyUI 工作流 JSON 解析失败，请确认使用 Save (API Format) 导出');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('自定义 ComfyUI 工作流 JSON 必须是节点对象');
    }
    let hasPromptMarker = false;
    let hasSeedMarker = false;
    let hasRefMarker = false;
    const replaceNodeVal = (val) => {
      if (typeof val === 'string') {
        if (val === '{{SEED}}') { hasSeedMarker = true; return seedNum; }
        if (val === '{{WIDTH}}') return width;
        if (val === '{{HEIGHT}}') return height;
        if (val === '{{STEPS}}') return stepsNum;
        if (val === '{{CFG}}') return cfgNum;
        if (val.includes('{{PROMPT}}')) hasPromptMarker = true;
        if (val.includes('{{SEED}}')) hasSeedMarker = true;
        if (val.includes('{{REF_IMAGE}}')) hasRefMarker = true;
        return val
          .replaceAll('{{PROMPT}}', cleanPrompt)
          .replaceAll('{{NEGATIVE_PROMPT}}', cleanNeg)
          .replaceAll('{{CHECKPOINT}}', cleanCkpt)
          .replaceAll('{{REF_IMAGE}}', String(refImageName || ''))
          .replaceAll('{{SEED}}', String(seedNum))
          .replaceAll('{{WIDTH}}', String(width))
          .replaceAll('{{HEIGHT}}', String(height))
          .replaceAll('{{STEPS}}', String(stepsNum))
          .replaceAll('{{CFG}}', String(cfgNum));
      }
      if (Array.isArray(val)) return val.map(replaceNodeVal);
      if (val && typeof val === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(val)) out[k] = replaceNodeVal(v);
        return out;
      }
      return val;
    };
    const workflow = replaceNodeVal(parsed);
    const nodes = Object.values(workflow).filter((n) => n && typeof n === 'object');
    if (!hasPromptMarker) {
      const textNode = nodes.find((n) => n.class_type === 'CLIPTextEncode' && n.inputs && typeof n.inputs === 'object');
      if (textNode) textNode.inputs.text = cleanPrompt;
    }
    if (!hasSeedMarker) {
      const samplerNode = nodes.find((n) => (n.class_type === 'KSampler' || n.class_type === 'KSamplerAdvanced') && n.inputs && typeof n.inputs === 'object');
      if (samplerNode) {
        if (samplerNode.inputs.seed !== undefined) samplerNode.inputs.seed = seedNum;
        else if (samplerNode.inputs.noise_seed !== undefined) samplerNode.inputs.noise_seed = seedNum;
      }
    }
    if (!hasRefMarker && refImageName) {
      const loadImgNode = nodes.find((n) => n.class_type === 'LoadImage' && n.inputs && typeof n.inputs === 'object');
      if (loadImgNode) loadImgNode.inputs.image = refImageName;
    }
    if (cleanCkpt) {
      for (const n of nodes) {
        if (n.class_type === 'CheckpointLoaderSimple' && n.inputs && n.inputs.ckpt_name === '') {
          n.inputs.ckpt_name = cleanCkpt;
        }
      }
    }
    return workflow;
  }

  if (!cleanCkpt) {
    throw new Error('未指定 ComfyUI Checkpoint 模型名');
  }
  return {
    '3': {
      class_type: 'KSampler',
      inputs: {
        seed: seedNum,
        steps: stepsNum,
        cfg: cfgNum,
        sampler_name: 'euler',
        scheduler: 'normal',
        denoise: 1,
        model: ['4', 0],
        positive: ['6', 0],
        negative: ['7', 0],
        latent_image: ['5', 0],
      },
    },
    '4': {
      class_type: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: cleanCkpt },
    },
    '5': {
      class_type: 'EmptyLatentImage',
      inputs: { width, height, batch_size: 1 },
    },
    '6': {
      class_type: 'CLIPTextEncode',
      inputs: { text: cleanPrompt, clip: ['4', 1] },
    },
    '7': {
      class_type: 'CLIPTextEncode',
      inputs: { text: cleanNeg, clip: ['4', 1] },
    },
    '8': {
      class_type: 'VAEDecode',
      inputs: { samples: ['3', 0], vae: ['4', 2] },
    },
    '9': {
      class_type: 'SaveImage',
      inputs: { filename_prefix: 'agy_studio', images: ['8', 0] },
    },
  };
}

/**
 * 探测本机 ComfyUI 服务运行状态并读取已安装的 Checkpoint 模型列表。
 */
export async function probeLocalComfyUi({ baseUrl = DEFAULT_STUDIO_CONFIG.comfyuiBaseUrl, fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  const cleanBase = validateLocalComfyUiUrl(baseUrl);
  const statsRes = await fetchImpl(`${cleanBase}/system_stats`, {
    method: 'GET',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!statsRes.ok) {
    throw new Error(`连接 ComfyUI 失败 (HTTP ${statsRes.status})`);
  }
  const stats = await statsRes.json().catch(() => ({}));

  let checkpoints = [];
  try {
    const infoRes = await fetchImpl(`${cleanBase}/object_info/CheckpointLoaderSimple`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (infoRes.ok) {
      const info = await infoRes.json().catch(() => ({}));
      const rawList = info?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0];
      if (Array.isArray(rawList)) {
        checkpoints = rawList.map(String).filter(Boolean).slice(0, 40);
      }
    }
  } catch {}

  return {
    ok: true,
    baseUrl: cleanBase,
    version: String(stats?.system?.comfyui_version || ''),
    devices: Array.isArray(stats?.devices) ? stats.devices.map((d) => String(d?.name || '')).filter(Boolean) : [],
    checkpoints,
  };
}

/**
 * 通过本机 ComfyUI HTTP API 生成图片（自动支持标准文生图、自定义 API 工作流与本地参考图上传）。
 */
export async function generateImageViaComfyUi({
  baseUrl = DEFAULT_STUDIO_CONFIG.comfyuiBaseUrl,
  checkpoint = '',
  negativePrompt = DEFAULT_STUDIO_CONFIG.comfyuiNegativePrompt,
  steps = 20,
  cfg = 7,
  workflowJson = '',
  prompt,
  referenceImages = [],
  shape = '1:1 square',
  outputDir,
  fetchImpl = fetch,
  timeoutMs = 180_000,
  pollIntervalMs = 1000,
} = {}) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) throw new Error('prompt 不能为空');
  const cleanBase = validateLocalComfyUiUrl(baseUrl);
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(10_000, Number(timeoutMs) || 180_000);

  let effectiveCkpt = String(checkpoint || '').trim();
  const rawWf = String(workflowJson || '').trim();
  if (!rawWf && !effectiveCkpt) {
    const probe = await probeLocalComfyUi({ baseUrl: cleanBase, fetchImpl, timeoutMs: 5000 });
    effectiveCkpt = probe.checkpoints[0] || '';
    if (!effectiveCkpt) {
      throw new Error('本机 ComfyUI 未检测到可用的 Checkpoint 模型，请先放入模型或在生图工作室填入模型名');
    }
  }

  let refImageName = '';
  const refs = Array.isArray(referenceImages) ? referenceImages.filter((r) => Buffer.isBuffer(r?.buffer)) : [];
  if (refs.length > 0 && rawWf && (rawWf.includes('{{REF_IMAGE}}') || rawWf.includes('"LoadImage"'))) {
    const fd = new FormData();
    const mime = refs[0].mimeType || 'image/png';
    const ext = MIME_TO_EXT[mime] || '.png';
    fd.append('image', new Blob([refs[0].buffer], { type: mime }), `agy_ref_${Date.now()}${ext}`);
    fd.append('overwrite', 'true');
    const upRes = await fetchImpl(`${cleanBase}/upload/image`, {
      method: 'POST',
      body: fd,
      signal: AbortSignal.timeout(15_000),
    });
    if (upRes.ok) {
      const upJson = await upRes.json().catch(() => ({}));
      const fname = String(upJson?.name || '').trim();
      const sub = String(upJson?.subfolder || '').trim().replace(/^\/+|\/+$/g, '');
      refImageName = sub ? `${sub}/${fname}` : fname;
    }
  }

  const workflow = buildComfyUiWorkflow({
    prompt: cleanPrompt,
    negativePrompt,
    checkpoint: effectiveCkpt,
    steps,
    cfg,
    shape,
    workflowJson: rawWf,
    refImageName,
  });

  const clientId = `agy-studio-${crypto.randomBytes(6).toString('hex')}`;
  const submitRes = await fetchImpl(`${cleanBase}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: workflow, client_id: clientId }),
    signal: AbortSignal.timeout(15_000),
  });
  const submitRaw = await submitRes.text();
  let submitJson = {};
  try { submitJson = submitRaw ? JSON.parse(submitRaw) : {}; } catch {}
  if (!submitRes.ok || !submitJson?.prompt_id) {
    const errDetail = submitJson?.error?.message || JSON.stringify(submitJson?.node_errors || '') || submitRaw.slice(0, 200);
    throw new Error(`提交 ComfyUI 队列失败 (HTTP ${submitRes.status}): ${errDetail}`);
  }
  const promptId = String(submitJson.prompt_id);

  let imageMeta = null;
  while (Date.now() < deadline) {
    const histRes = await fetchImpl(`${cleanBase}/history/${encodeURIComponent(promptId)}`, {
      method: 'GET',
      signal: AbortSignal.timeout(8000),
    });
    if (histRes.ok) {
      const histAll = await histRes.json().catch(() => ({}));
      const item = histAll?.[promptId];
      if (item && typeof item === 'object') {
        if (item.status?.status_str === 'error') {
          const msgArr = Array.isArray(item.status?.messages) ? item.status.messages : [];
          throw new Error(`ComfyUI 执行失败: ${JSON.stringify(msgArr).slice(0, 220)}`);
        }
        const outputs = item.outputs && typeof item.outputs === 'object' ? Object.values(item.outputs) : [];
        for (const nodeOut of outputs) {
          if (Array.isArray(nodeOut?.images) && nodeOut.images.length > 0) {
            const first = nodeOut.images[0];
            if (first?.filename) {
              imageMeta = first;
              break;
            }
          }
        }
        if (imageMeta) break;
      }
    }
    await new Promise((r) => setTimeout(r, Math.max(50, Number(pollIntervalMs) || 1000)));
  }

  if (!imageMeta) {
    throw new Error(`等待 ComfyUI 出图超时 (prompt_id=${promptId})`);
  }

  const q = new URLSearchParams({
    filename: String(imageMeta.filename),
    subfolder: String(imageMeta.subfolder || ''),
    type: String(imageMeta.type || 'output'),
  });
  const viewRes = await fetchImpl(`${cleanBase}/view?${q.toString()}`, {
    method: 'GET',
    signal: AbortSignal.timeout(20_000),
  });
  if (!viewRes.ok) {
    try { await viewRes.body?.cancel?.(); } catch {}
    throw new Error(`下载 ComfyUI 生成图片失败 (HTTP ${viewRes.status})`);
  }
  const outBuf = await readResponseBytesLimited(viewRes, 32 * 1024 * 1024, 'ComfyUI 图片');
  const outMime = detectRefImageMime(outBuf);
  if (!outMime) {
    throw new Error('ComfyUI 返回内容不是合法的 PNG/JPEG/WEBP 图片');
  }

  const destDir = path.resolve(outputDir);
  fs.mkdirSync(destDir, { recursive: true });
  const outName = `agy_comfy_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${MIME_TO_EXT[outMime]}`;
  const outPath = path.join(destDir, outName);
  fs.writeFileSync(outPath, outBuf);
  return {
    outputPath: outPath,
    bytes: outBuf.length,
    mimeType: outMime,
    elapsedMs: Date.now() - startedAt,
    provider: 'comfyui',
    promptId,
  };
}

export const OUTFIT_EXTRACT_STYLES = Object.freeze({
  flatlay: {
    label: '平铺拆解图',
    desc: 'overhead studio flat-lay garment photography on pure seamless white (#FFFFFF) background, neatly arranged clothing items with crisp folds and clear silhouette',
  },
  sheet: {
    label: '服装设定图',
    desc: 'clean anime/illustration fashion design reference sheet on pure seamless white (#FFFFFF) background, front garment presentation isolating all clothing layers clearly',
  },
  mannequin: {
    label: '无头人台展示',
    desc: 'invisible ghost mannequin product studio shot on pure seamless white (#FFFFFF) background, three-dimensional tailored garment silhouette with zero human body parts',
  },
});

/**
 * 构建“一键扒衣 / 提取服饰”提示词：剥离原图人物与背景，生成纯白底无人物服装参考图。
 */
export function buildOutfitExtractionPrompt({
  style = 'flatlay',
  includeAccessories = true,
  extraHint = '',
} = {}) {
  const styleKey = Object.hasOwn(OUTFIT_EXTRACT_STYLES, style) ? style : 'flatlay';
  const spec = OUTFIT_EXTRACT_STYLES[styleKey];
  const accLine = includeAccessories
    ? 'Include all visible clothing layers, shoes, socks, headwear, ribbons, belts, bags, and outfit accessories neatly laid out together.'
    : 'Focus strictly on the main garments (top, bottom, dress, outerwear) and omit unrelated props or accessories.';
  const cleanExtra = sanitizeRefText(extraHint, 180);
  return [
    'Extract ONLY the outfit and clothing worn by the character in the reference image.',
    'Completely remove the person, face, head, hair, skin, body, hands, pose, and original background.',
    `Render as a ${spec.desc}.`,
    accLine,
    'Faithfully preserve exact colors, patterns, fabric textures, seams, trim, emblems, and proportions from the reference outfit.',
    'Pure white background, no text labels, no watermarks, no borders, no human anatomy.',
    cleanExtra ? `Additional requirement: ${cleanExtra}.` : '',
  ].filter(Boolean).join(' ');
}

/**
 * 构建用于注入主模型上下文的本地画图参考图提示块。
 * 无命中时返回空字符串，零额外 Token 开销。
 */
export function buildRefImagePromptHint(matchedItems, { provider = 'agy-native' } = {}) {
  if (!Array.isArray(matchedItems) || matchedItems.length === 0) return '';
  const validItems = matchedItems.filter(Boolean);
  if (validItems.length === 0) return '';
  const isAgyNative = provider === 'agy-native';
  const refPaths = validItems.map((item) => String(item.filePath || '').trim()).filter(Boolean);
  const hasSelfRef = validItems.some((item) => item.isSelf === true);
  const lines = [
    isAgyNative
      ? '【AGY 生图工作室·本地参考图（标签已自动命中）】当前对话关键词命中了以下参考图；调用 `generate_image` 时**必须**在参数 `ImagePaths` 数组中原样传入下方本地路径（若调用 AGY 原生 `image-generator` 子代理，也必须把对应本地路径与参考说明明确传给它并要求其传 `ImagePaths`，必要时可先用 `view_file`/`read_file` 查看参考图确认细节），成图后必须立即调用 `qq_send_generated_image` 把图片发出去（绝对不能只口头回复画好了）：'
      : '【AGY 生图工作室·本地参考图（标签已自动命中）】当前对话关键词命中了以下参考图；请**优先直接调用 `qq_codex_generate_image`**（宿主会自动附带下方生图工作室参考图并按所选生图引擎一步生成发出；若改用 `generate_image` 或 AGY 原生 `image-generator` 子代理，必须显式传入 `ImagePaths` 本地路径并在成图后立即调用 `qq_send_generated_image` 发出）：',
  ];
  for (let i = 0; i < validItems.length; i += 1) {
    const item = validItems[i];
    const catLabel = REF_CATEGORY_LABELS[item.category] || '人物';
    const selfTag = item.isSelf ? '·⭐本人' : '';
    const tagPart = Array.isArray(item.matchedTags) && item.matchedTags.length > 0
      ? ` [命中: ${item.matchedTags.join(', ')}]`
      : '';
    const notePart = item.note ? ` — 参考说明：${item.note}` : '';
    const pathPart = item.filePath ? `（本地路径: ${item.filePath}）` : '';
    lines.push(`${i + 1}. [${catLabel}${selfTag}] ${item.name}${tagPart}${pathPart}${notePart}`);
  }
  if (isAgyNative && refPaths.length > 0) {
    lines.push(`→ 必填参考图参数：ImagePaths: ${JSON.stringify(refPaths)}`);
  }
  if (hasSelfRef) {
    lines.push('⚠️【本人外貌最高优先级】上方含「⭐本人」主设参考图：画你自己/自拍/日常形象时，人物外貌特征（发色、发型、耳朵、瞳色、五官与体型特征）**必须严格以「⭐本人」参考图画面为准**；若顶部【角色卡】文字中的外貌描写与参考图不一致，一律以参考图为准，严禁在生图 Prompt 中照抄与参考图冲突的旧外貌设定文字！');
  }
  return lines.join('\n');
}

/**
 * 创建受控 AGY 生图工作室参考图库实例（数据保存在 `<rootDir>/state/ref-images/`）。
 */
export function createRefImageStore({ rootDir, atomicWriteJson, log = () => {} } = {}) {
  if (!rootDir) {
    throw new Error('createRefImageStore 缺少 rootDir 参数');
  }
  const refDir = path.resolve(rootDir, 'state', 'ref-images');
  const indexFile = path.join(refDir, 'index.json');
  const studioCfgFile = path.join(refDir, 'studio-config.json');
  const writeJson = typeof atomicWriteJson === 'function' ? atomicWriteJson : defaultAtomicWriteJson;

  let thumbCacheSig = '';
  let thumbCachePayload = null;

  function resolveEntryFile(file) {
    const base = path.basename(String(file || '').trim());
    if (!base) return '';
    const abs = path.resolve(refDir, base);
    if (!isInsideDir(refDir, abs)) return '';
    return abs;
  }

  function normalizeIndex(parsed) {
    const rawList = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []);
    const out = [];
    const seen = new Set();
    let seenSelf = false;
    for (const item of rawList) {
      const norm = normalizeStoredEntry(item);
      if (!norm || seen.has(norm.id)) continue;
      if (norm.isSelf) {
        if (seenSelf) norm.isSelf = false;
        else seenSelf = true;
      }
      seen.add(norm.id);
      out.push(norm);
    }
    return out;
  }

  async function resolveImageFile(id) {
    const targetId = sanitizeRefText(id, 64);
    if (!targetId) throw new Error('缺少参考图 id');
    const entries = normalizeIndex(JSON.parse(await fs.promises.readFile(indexFile, 'utf8')));
    const entry = entries.find(item => item.id === targetId);
    if (!entry) throw new Error('找不到参考图 ' + targetId);
    const file = resolveEntryFile(entry.file);
    if (!file || !isInsideDir(refDir, file)) throw new Error('无效的参考图路径');
    return { path: file, mimeType: entry.mimeType || 'image/png' };
  }

  function loadRawEntries() {
    if (!fs.existsSync(indexFile)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      return normalizeIndex(parsed);
    } catch (err) {
      log(`[ref-images] 读取索引失败，已安全回退为空列表: ${err?.message ?? err}`);
      return [];
    }
  }

  function persistEntries(entries) {
    fs.mkdirSync(refDir, { recursive: true });
    writeJson(indexFile, {
      version: 2,
      updatedAt: new Date().toISOString(),
      items: entries,
    });
  }

  function list() {
    return loadRawEntries().map((entry) => {
      const filePath = resolveEntryFile(entry.file);
      let missing = true;
      try {
        missing = !(filePath && fs.existsSync(filePath) && fs.statSync(filePath).isFile());
      } catch {
        missing = true;
      }
      return {
        ...entry,
        missing,
      };
    });
  }

  function getSelfEntry() {
    const entries = loadRawEntries();
    const hit = entries.find((e) => e.enabled !== false && e.isSelf === true);
    if (!hit) return null;
    const abs = resolveEntryFile(hit.file);
    if (!abs || !fs.existsSync(abs)) return null;
    return { ...hit, filePath: abs };
  }

  function setSelf(id = '') {
    const targetId = sanitizeRefText(id, 64);
    const entries = loadRawEntries();
    let matched = null;
    if (targetId) {
      matched = entries.find((e) => e.id === targetId);
      if (!matched) throw new Error(`找不到参考图 ${targetId}`);
    }
    const now = new Date().toISOString();
    for (const e of entries) {
      if (matched && e.id === matched.id) {
        e.category = 'character';
        e.isSelf = true;
        e.enabled = true;
        e.updatedAt = now;
      } else if (e.isSelf) {
        e.isSelf = false;
        e.updatedAt = now;
      }
    }
    persistEntries(entries);
    thumbCacheSig = '';
    thumbCachePayload = null;
    return {
      ok: true,
      selfId: matched ? matched.id : '',
      entry: matched ? { ...matched, missing: false } : null,
    };
  }

  function getStudioConfig({ maskSecret = false } = {}) {
    let raw = {};
    try {
      if (fs.existsSync(studioCfgFile)) {
        raw = JSON.parse(fs.readFileSync(studioCfgFile, 'utf8'));
      }
    } catch {}
    const norm = normalizeStudioConfig(raw, DEFAULT_STUDIO_CONFIG);
    if (!maskSecret) return norm;
    return {
      ...norm,
      apiKey: '',
      hasApiKey: Boolean(norm.apiKey),
    };
  }

  function updateStudioConfig(patch = {}, { clearApiKey = false } = {}) {
    const prev = getStudioConfig({ maskSecret: false });
    const src = patch && typeof patch === 'object' && !Array.isArray(patch) ? { ...patch } : {};
    if (clearApiKey) {
      src.apiKey = '';
    } else if (src.apiKey !== undefined && String(src.apiKey || '').trim() === '') {
      delete src.apiKey;
    }
    const next = normalizeStudioConfig(src, prev);
    fs.mkdirSync(refDir, { recursive: true });
    defaultAtomicWriteJson(studioCfgFile, next, { mode: 0o600 });
    return {
      ...next,
      apiKey: '',
      hasApiKey: Boolean(next.apiKey),
    };
  }

  async function getSelfThumbCache({ fallbackFilePath = '', compressFn = null } = {}) {
    const selfEntry = getSelfEntry();
    const targetPath = selfEntry?.filePath || (fallbackFilePath ? path.resolve(fallbackFilePath) : '');
    if (!targetPath || !fs.existsSync(targetPath)) return null;

    let stat;
    try {
      stat = fs.statSync(targetPath);
    } catch {
      return null;
    }
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_REF_IMAGE_BYTES) return null;
    const sig = `${targetPath}:${Math.round(stat.mtimeMs)}:${stat.size}`;
    if (thumbCacheSig === sig && thumbCachePayload) {
      return thumbCachePayload;
    }

    const rawBuf = fs.readFileSync(targetPath);
    let outBuf = rawBuf;
    let outMime = detectRefImageMime(rawBuf) || 'image/png';

    if (typeof compressFn === 'function') {
      try {
        const comp = await compressFn(rawBuf, {
          maxBytes: 48 * 1024,
          maxEdge: 256,
          gifMaxEdge: 256,
          force: true,
        });
        if (comp?.ok && Buffer.isBuffer(comp.buffer) && comp.buffer.length > 0) {
          outBuf = comp.buffer;
          outMime = comp.mimeType || detectRefImageMime(comp.buffer) || outMime;
        }
      } catch {}
    }

    // 缺失压缩工具时若原图也超过 512KB 则不再硬塞进对话省 Token 预算
    if (outBuf.length > 512 * 1024) {
      return null;
    }

    thumbCacheSig = sig;
    thumbCachePayload = {
      mimeType: outMime,
      data: outBuf.toString('base64'),
      bytes: outBuf.length,
      name: selfEntry?.name || '默认猫猫形象',
    };
    return thumbCachePayload;
  }

  function add({
    name,
    category = 'character',
    isSelf = false,
    tags,
    note,
    dataBase64,
    fileName = '',
    priority = 0,
    enabled = true,
  } = {}) {
    const rawB64 = String(dataBase64 ?? '').trim();
    if (!rawB64) {
      throw new Error('缺少图片数据 dataBase64');
    }
    const stripped = rawB64.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
    const buf = Buffer.from(stripped, 'base64');
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      throw new Error('图片解码失败，请上传有效的图片文件');
    }
    if (buf.length > MAX_REF_IMAGE_BYTES) {
      throw new Error(`单张参考图不能超过 ${Math.round(MAX_REF_IMAGE_BYTES / (1024 * 1024))}MB`);
    }
    const mimeType = detectRefImageMime(buf);
    if (!mimeType || !Object.hasOwn(MIME_TO_EXT, mimeType)) {
      throw new Error('仅支持 PNG、JPEG、WEBP 格式图片');
    }

    const entries = loadRawEntries();
    if (entries.length >= MAX_REF_IMAGE_COUNT) {
      throw new Error(`参考图数量已达上限 (${MAX_REF_IMAGE_COUNT} 张)，请先清理不用的图片`);
    }

    const cleanTags = normalizeRefTags(tags);
    const fallbackName = sanitizeRefText(path.basename(String(fileName || ''), path.extname(String(fileName || ''))), 60);
    const cleanName = sanitizeRefText(name, 60) || fallbackName || cleanTags[0] || '参考图';
    const cleanNote = sanitizeRefText(note, 240);
    const normCategory = isSelf === true ? 'character' : normalizeRefCategory(category, 'character');
    const id = `ref_${crypto.randomBytes(6).toString('hex')}`;
    const storedFile = `${id}${MIME_TO_EXT[mimeType]}`;
    const absFile = resolveEntryFile(storedFile);
    if (!absFile) {
      throw new Error('生成参考图文件路径失败');
    }

    fs.mkdirSync(refDir, { recursive: true });
    fs.writeFileSync(absFile, buf);

    const now = new Date().toISOString();
    const markSelf = isSelf === true && normCategory === 'character';
    if (markSelf) {
      for (const e of entries) {
        if (e.isSelf) {
          e.isSelf = false;
          e.updatedAt = now;
        }
      }
    }

    const entry = {
      id,
      file: storedFile,
      name: cleanName,
      category: normCategory,
      isSelf: markSelf,
      tags: cleanTags,
      note: cleanNote,
      priority: clampPriority(priority),
      enabled: markSelf ? true : (enabled !== false),
      mimeType,
      bytes: buf.length,
      createdAt: now,
      updatedAt: now,
    };

    try {
      entries.unshift(entry);
      persistEntries(entries);
    } catch (err) {
      try {
        if (fs.existsSync(absFile)) fs.unlinkSync(absFile);
      } catch {}
      throw err;
    }

    if (markSelf) {
      thumbCacheSig = '';
      thumbCachePayload = null;
    }
    return { ...entry, missing: false };
  }

  function update(id, patch = {}) {
    const targetId = sanitizeRefText(id, 64);
    if (!targetId) throw new Error('缺少参考图 id');
    const entries = loadRawEntries();
    const idx = entries.findIndex((e) => e.id === targetId);
    if (idx < 0) throw new Error(`找不到参考图 ${targetId}`);

    const cur = entries[idx];
    const now = new Date().toISOString();
    const nextName = patch.name !== undefined ? (sanitizeRefText(patch.name, 60) || cur.name) : cur.name;
    let nextCategory = patch.category !== undefined ? normalizeRefCategory(patch.category, cur.category) : cur.category;
    let nextSelf = cur.isSelf;
    if (patch.isSelf === true) {
      nextCategory = 'character';
      nextSelf = true;
      for (let i = 0; i < entries.length; i += 1) {
        if (i !== idx && entries[i].isSelf) {
          entries[i] = { ...entries[i], isSelf: false, updatedAt: now };
        }
      }
    } else if (patch.isSelf === false || nextCategory !== 'character') {
      nextSelf = false;
    }

    const nextTags = patch.tags !== undefined ? normalizeRefTags(patch.tags) : cur.tags;
    const nextNote = patch.note !== undefined ? sanitizeRefText(patch.note, 240) : cur.note;
    const nextPriority = patch.priority !== undefined ? clampPriority(patch.priority) : cur.priority;
    const nextEnabled = nextSelf ? true : (patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled);

    const updated = {
      ...cur,
      name: nextName,
      category: nextCategory,
      isSelf: nextSelf,
      tags: nextTags,
      note: nextNote,
      priority: nextPriority,
      enabled: nextEnabled,
      updatedAt: now,
    };
    entries[idx] = updated;
    persistEntries(entries);
    if (cur.isSelf || nextSelf) {
      thumbCacheSig = '';
      thumbCachePayload = null;
    }
    const abs = resolveEntryFile(updated.file);
    const missing = !(abs && fs.existsSync(abs));
    return { ...updated, missing };
  }

  function remove(id) {
    const targetId = sanitizeRefText(id, 64);
    if (!targetId) throw new Error('缺少参考图 id');
    const entries = loadRawEntries();
    const idx = entries.findIndex((e) => e.id === targetId);
    if (idx < 0) throw new Error(`找不到参考图 ${targetId}`);

    const [removed] = entries.splice(idx, 1);
    persistEntries(entries);
    if (removed.isSelf) {
      thumbCacheSig = '';
      thumbCachePayload = null;
    }

    let removedFile = false;
    const abs = resolveEntryFile(removed.file);
    if (abs && isInsideDir(refDir, abs)) {
      try {
        if (fs.existsSync(abs)) {
          fs.unlinkSync(abs);
          removedFile = true;
        }
      } catch {}
    }
    return { ok: true, id: targetId, removedFile };
  }

  function readFileBuffer(id) {
    const targetId = sanitizeRefText(id, 64);
    if (!targetId) throw new Error('缺少参考图 id');
    const entry = loadRawEntries().find((e) => e.id === targetId);
    if (!entry) throw new Error(`找不到参考图 ${targetId}`);

    const abs = resolveEntryFile(entry.file);
    if (!abs || !isInsideDir(refDir, abs) || !fs.existsSync(abs)) {
      throw new Error(`参考图文件不存在 (${targetId})`);
    }
    const buffer = fs.readFileSync(abs);
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error(`参考图文件为空 (${targetId})`);
    }
    if (buffer.length > MAX_REF_IMAGE_BYTES) {
      throw new Error(`参考图体积超出限制 (${targetId})`);
    }
    const mimeType = detectRefImageMime(buffer) || entry.mimeType || 'image/png';
    return { buffer, mimeType, filePath: abs, entry };
  }

  function matchByText(text, { maxCount = DEFAULT_MAX_REF_MATCH, explicitIds = [] } = {}) {
    const limit = Math.max(0, Math.min(10, Number(maxCount) || 0));
    if (limit <= 0) return [];

    const all = loadRawEntries();
    const byId = new Map(all.map((e) => [e.id, e]));
    const selected = [];
    const selectedIds = new Set();

    const tryPush = (entry, matchedTags = []) => {
      if (!entry || entry.enabled === false || selectedIds.has(entry.id)) return false;
      const abs = resolveEntryFile(entry.file);
      if (!abs || !fs.existsSync(abs)) return false;
      selectedIds.add(entry.id);
      selected.push({
        ...entry,
        filePath: abs,
        matchedTags,
      });
      return true;
    };

    if (Array.isArray(explicitIds)) {
      for (const rawId of explicitIds) {
        if (selected.length >= limit) break;
        const cid = sanitizeRefText(rawId, 64);
        if (!cid) continue;
        const entry = byId.get(cid);
        if (entry) tryPush(entry, ['手动指定']);
      }
    }
    if (selected.length >= limit) return selected;

    const cleanText = String(text ?? '').trim();
    if (!cleanText) return selected;
    const textLower = cleanText.toLowerCase();

    const candidates = [];
    for (const entry of all) {
      if (entry.enabled === false || selectedIds.has(entry.id)) continue;
      const abs = resolveEntryFile(entry.file);
      if (!abs || !fs.existsSync(abs)) continue;

      const multiHits = [];
      const singleCandidateHits = [];
      const tokens = [...(Array.isArray(entry.tags) ? entry.tags : [])];
      if (entry.name && !tokens.some((t) => t.toLowerCase() === entry.name.toLowerCase())) {
        tokens.push(entry.name);
      }

      for (const tok of tokens) {
        const t = String(tok || '').trim();
        if (!t) continue;
        const tLower = t.toLowerCase();
        const codeUnits = Array.from(t).length;
        if (codeUnits <= 1) {
          if (textLower.includes(tLower)) {
            singleCandidateHits.push({ tag: t, standalone: isStandaloneTokenMatch(textLower, tLower) });
          }
        } else if (textLower.includes(tLower)) {
          multiHits.push(t);
        }
      }

      const matchedTags = [...multiHits];
      const hasAnyMulti = multiHits.length > 0;
      const standaloneSingles = singleCandidateHits.filter((h) => h.standalone).map((h) => h.tag);
      const totalPotential = multiHits.length + singleCandidateHits.length;
      if (standaloneSingles.length > 0) {
        matchedTags.push(...standaloneSingles);
      } else if (singleCandidateHits.length > 0 && (hasAnyMulti || totalPotential >= 2)) {
        matchedTags.push(...singleCandidateHits.map((h) => h.tag));
      }

      if (matchedTags.length === 0) continue;
      const maxLen = matchedTags.reduce((m, s) => Math.max(m, Array.from(s).length), 0);
      const score = matchedTags.length * 10 + maxLen + clampPriority(entry.priority) * 0.1;
      candidates.push({ entry, abs, matchedTags, score });
    }

    candidates.sort((a, b) => b.score - a.score || (b.entry.priority - a.entry.priority));
    for (const c of candidates) {
      if (selected.length >= limit) break;
      tryPush(c.entry, c.matchedTags);
    }

    return selected;
  }

  return {
    refDir,
    indexFile,
    studioCfgFile,
    list,
    getSelfEntry,
    setSelf,
    getStudioConfig,
    updateStudioConfig,
    getSelfThumbCache,
    add,
    update,
    remove,
    readFileBuffer,
    resolveImageFile,
    matchByText,
  };
}
