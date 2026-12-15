/**
 * 人格集市（Soul Market · 兼容 SparkBubble/agy-soul-cards）与角色卡头像/本人参考图同步引擎 (src/soul-market.js)
 *
 * 核心特性：
 * - 零第三方 npm 依赖（Node.js >= 22.5 原生模块），网络请求默认复用 proxyAwareFetch 自动穿透系统代理
 * - 三级静态 CDN 自动回退（GitHub Pages -> jsDelivr -> GitHub Raw）+ ETag / 本地磁盘缓存兜底
 * - 严格 HTTPS 域名白名单、私网/回环 IP 阻断、路径穿越拦截、体积上限与 SHA-256 摘要校验
 * - 支持多语言版本筛选（zh-CN / en / ja / 全部语言回退）与任意 GitHub 单文件 (.md) 或角色目录链接直接预览领养
 * - 领养冲突保护（检测本地手工改动，支持「另存副本」或「自动存快照后覆盖」）
 * - 一键将角色卡头像（PNG / JPEG / WebP）持久化到 state/role-avatars/ 并同步至生图工作室「⭐本人」参考图
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { detectRefImageMime } from './ref-image-lib.js';
import {
  extractRoleMetadata,
  parseRoleFrontmatter,
  ROLE_FRONTMATTER_FIELD_ORDER,
  sanitizeAvatarFileName,
  saveRoleSnapshot,
  serializeRoleFrontmatter,
} from './role-card.js';
import { proxyAwareFetch } from './system-proxy.js';

export const DEFAULT_SOUL_CATALOG_ID = 'sparkbubble/agy-soul-cards';
export const DEFAULT_SOUL_MARKET_REPO = 'SparkBubble/agy-soul-cards';
export const DEFAULT_PAGES_BASE_URL = 'https://sparkbubble.github.io/agy-soul-cards';
export const DEFAULT_CDN_BASE_URL = 'https://cdn.jsdelivr.net/gh/SparkBubble/agy-soul-cards@main';
export const DEFAULT_RAW_BASE_URL = 'https://raw.githubusercontent.com/SparkBubble/agy-soul-cards/main';
export const SOUL_SUBMIT_GUIDE_URL = `https://github.com/${DEFAULT_SOUL_MARKET_REPO}/blob/main/CONTRIBUTING.md`;

export const DEFAULT_SOUL_CHANNELS = Object.freeze([
  Object.freeze({
    id: 'pages',
    name: 'GitHub Pages',
    baseUrl: DEFAULT_PAGES_BASE_URL,
    indexUrl: `${DEFAULT_PAGES_BASE_URL}/index.json`,
  }),
  Object.freeze({
    id: 'jsdelivr',
    name: 'jsDelivr CDN',
    baseUrl: DEFAULT_CDN_BASE_URL,
    indexUrl: `${DEFAULT_CDN_BASE_URL}/index.json`,
  }),
  Object.freeze({
    id: 'raw',
    name: 'GitHub Raw',
    baseUrl: DEFAULT_RAW_BASE_URL,
    indexUrl: `${DEFAULT_RAW_BASE_URL}/index.json`,
  }),
]);

export const LANGUAGE_FALLBACK_ORDER = Object.freeze(['zh-CN', 'en', 'ja']);
export const SOUL_MARKET_CATEGORIES = Object.freeze([
  'all',
  'featured',
  'companion',
  'coding',
  'creative',
  'immersive',
  'assistant',
]);

const MARKET_KEY_RE = /^(?:characters\/)?([a-z0-9][a-z0-9_-]{0,63})$/i;
const SAFE_LANG_RE = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const GITHUB_IO_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.github\.io$/;
const EXACT_ALLOWLIST_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'cdn.jsdelivr.net',
  'api.github.com',
]);

const CATALOG_TTL_MS = 5 * 60_000;
const CATALOG_TIMEOUT_MS = 8_000;
const ASSET_TIMEOUT_MS = 10_000;
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const MAX_CARD_MARKDOWN_BYTES = 64 * 1024;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const MIME_TO_AVATAR_EXT = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
});

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

function makeMarketError(code, message, statusCode = 400, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  Object.assign(err, extra);
  return err;
}

function isInsideDir(baseDir, targetPath) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function defaultAtomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonSafeLocal(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function normalizeVariantLanguage(lang) {
  if (typeof lang !== 'string') return '';
  const trimmed = lang.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (lower === 'all' || lower === '*') return 'all';
  if (lower === 'zh' || lower.startsWith('zh-') || lower.startsWith('zh_')) return 'zh-CN';
  if (lower === 'ja' || lower === 'jp' || lower.startsWith('ja-') || lower.startsWith('ja_')) return 'ja';
  if (lower === 'en' || lower.startsWith('en-') || lower.startsWith('en_')) return 'en';
  const hyphenated = trimmed.replace(/_/g, '-');
  return SAFE_LANG_RE.test(hyphenated) ? hyphenated : '';
}

export function computeCardBodyHash(body) {
  const normalized = String(body ?? '').replace(/\r\n?/g, '\n').trimEnd();
  return sha256Hex(Buffer.from(normalized, 'utf8'));
}

export function estimateCardTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  const cjkMatches = s.match(/[\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  return Math.ceil(cjkCount * 0.65 + (s.length - cjkCount) / 3.8);
}

export function isPrivateOrIpHostname(hostname) {
  const raw = String(hostname || '').trim().toLowerCase();
  if (!raw) return true;
  const bare = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (!bare || net.isIP(bare) !== 0) return true;
  if (
    bare === 'localhost'
    || bare.endsWith('.localhost')
    || bare.endsWith('.local')
    || bare.endsWith('.internal')
    || bare.endsWith('.lan')
    || bare.endsWith('.home')
    || !bare.includes('.')
  ) {
    return true;
  }
  return false;
}

export function isAllowlistedSoulMarketHost(hostname, extraAllowedHosts = null) {
  const host = String(hostname || '').trim().toLowerCase();
  if (!host || isPrivateOrIpHostname(host)) return false;
  if (EXACT_ALLOWLIST_HOSTS.has(host)) return true;
  if (GITHUB_IO_HOST_RE.test(host)) return true;
  if (extraAllowedHosts) {
    for (const h of extraAllowedHosts) {
      if (String(h || '').trim().toLowerCase() === host) return true;
    }
  }
  return false;
}

export function validateSoulMarketUrl(rawUrl, { allowedHosts = null } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw makeMarketError('ERR_INVALID_URL', 'URL 不能为空', 400);
  }
  const input = rawUrl.trim();
  if (input.includes('\0') || input.includes('\\')) {
    throw makeMarketError('ERR_UNSAFE_URL', 'URL 包含非法字符', 400);
  }
  const schemeIdx = input.indexOf('://');
  if (schemeIdx !== -1) {
    const afterScheme = input.slice(schemeIdx + 3);
    const slashIdx = afterScheme.indexOf('/');
    if (slashIdx !== -1) {
      const rawPathOnly = afterScheme.slice(slashIdx).split(/[?#]/)[0];
      for (const seg of rawPathOnly.split('/')) {
        if (seg === '..') throw makeMarketError('ERR_UNSAFE_URL', '拒绝包含路径穿越 (..) 的 URL', 400);
        let dec = '';
        try {
          dec = decodeURIComponent(seg);
        } catch {
          throw makeMarketError('ERR_UNSAFE_URL', 'URL 百分号编码格式错误', 400);
        }
        if (dec === '..' || dec.includes('..') || dec.includes('/') || dec.includes('\\') || dec.includes('\0')) {
          throw makeMarketError('ERR_UNSAFE_URL', '拒绝包含编码路径穿越的 URL', 400);
        }
      }
    }
  }
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw makeMarketError('ERR_INVALID_URL', '无效的 URL 格式', 400);
  }
  if (parsed.protocol !== 'https:') {
    throw makeMarketError('ERR_UNSAFE_URL', '仅允许 HTTPS 安全链接', 400);
  }
  if (parsed.username || parsed.password) {
    throw makeMarketError('ERR_UNSAFE_URL', 'URL 不允许携带账号凭据', 400);
  }
  if (!isAllowlistedSoulMarketHost(parsed.hostname, allowedHosts)) {
    throw makeMarketError('ERR_HOST_NOT_ALLOWED', `域名不在人格集市安全白名单内: ${parsed.hostname}`, 400);
  }
  return parsed.toString();
}

export function assertSafeRelativeAssetPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw makeMarketError('ERR_INVALID_ASSET_PATH', '缺少资源相对路径', 400);
  }
  const raw = relPath.trim();
  if (
    raw.startsWith('/')
    || raw.startsWith('\\')
    || raw.includes('\\')
    || raw.includes('\0')
    || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)
  ) {
    throw makeMarketError('ERR_INVALID_ASSET_PATH', `不安全的资源路径: ${raw}`, 400);
  }
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.' || seg === '..') {
      throw makeMarketError('ERR_INVALID_ASSET_PATH', `拒绝路径穿越资源路径: ${raw}`, 400);
    }
    let decoded = '';
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      throw makeMarketError('ERR_INVALID_ASSET_PATH', `资源路径编码错误: ${raw}`, 400);
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
      throw makeMarketError('ERR_INVALID_ASSET_PATH', `资源路径段不安全: ${raw}`, 400);
    }
  }
  return raw;
}

/**
 * 检测并校验角色卡头像字节（支持 PNG / JPEG / WebP 以及严格无脚本的受限 SVG）。
 */
export function detectAndValidateRoleAvatar(buf, hintFileName = '') {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw makeMarketError('ERR_INVALID_AVATAR', '头像数据为空', 400);
  }
  if (buf.length > MAX_AVATAR_BYTES) {
    throw makeMarketError('ERR_AVATAR_TOO_LARGE', `头像体积超出上限 (${(buf.length / 1024).toFixed(0)} KB > 2048 KB)`, 400);
  }
  const rasterMime = detectRefImageMime(buf);
  if (rasterMime) {
    return { mimeType: rasterMime, ext: MIME_TO_AVATAR_EXT[rasterMime], isRaster: true };
  }
  const headText = buf.subarray(0, Math.min(buf.length, 4096)).toString('utf8').trimStart();
  const looksSvg = (hintFileName && /\.svg$/i.test(hintFileName)) || /^<(?:!DOCTYPE\s+svg|\?xml[\s\S]*?<svg|svg\b)/i.test(headText);
  if (looksSvg) {
    const fullSvg = buf.toString('utf8');
    if (!/<svg[\s>]/i.test(fullSvg) || !/<\/svg\s*>/i.test(fullSvg)) {
      throw makeMarketError('ERR_INVALID_SVG', '无效的 SVG 头像结构', 400);
    }
    if (
      /<script\b/i.test(fullSvg)
      || /<foreignObject\b/i.test(fullSvg)
      || /<iframe\b/i.test(fullSvg)
      || /\bon[a-z]+\s*=/i.test(fullSvg)
      || /javascript\s*:/i.test(fullSvg)
      || /(?:href|xlink:href)\s*=\s*["']\s*https?:/i.test(fullSvg)
    ) {
      throw makeMarketError('ERR_UNSAFE_SVG', 'SVG 头像包含不安全脚本或外链引用，已拒绝', 400);
    }
    return { mimeType: 'image/svg+xml', ext: '.svg', isRaster: false };
  }
  throw makeMarketError('ERR_UNSUPPORTED_AVATAR', '仅支持 PNG、JPEG、WebP 或安全无脚本的 SVG 头像', 400);
}

/**
 * 解析用户粘贴的 GitHub 卡片链接：
 * - 单文件：`https://github.com/<owner>/<repo>/blob/<ref>/<path>.md` 或 `https://raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>.md`
 * - 角色目录：`https://github.com/<owner>/<repo>/tree/<ref>/<dirPath>`（含 `meta.json` + `card.<lang>.md`）
 */
export function parseGitHubCardUrl(rawInput) {
  const cleaned = validateSoulMarketUrl(rawInput);
  const u = new URL(cleaned);
  const host = u.hostname.toLowerCase();
  const segs = u.pathname.split('/').filter(Boolean);

  if (host === 'raw.githubusercontent.com') {
    if (segs.length < 4) {
      throw makeMarketError('ERR_INVALID_GITHUB_URL', 'GitHub Raw 链接路径不完整', 400);
    }
    const [owner, repo, ref, ...rest] = segs;
    const filePath = assertSafeRelativeAssetPath(rest.join('/'));
    if (!/\.md$/i.test(filePath)) {
      throw makeMarketError('ERR_INVALID_GITHUB_URL', '单文件链接必须指向 .md Markdown 角色卡', 400);
    }
    const dirParts = rest.slice(0, -1);
    const rawDirBase = `https://raw.githubusercontent.com/${owner}/${repo}/${ref}${dirParts.length ? `/${dirParts.join('/')}` : ''}`;
    return {
      kind: 'markdown',
      owner,
      repo,
      ref,
      filePath,
      rawFileUrl: cleaned,
      rawDirBase,
      sourceLabel: `github:${owner}/${repo}@${ref}/${filePath}`,
    };
  }

  if (host === 'github.com') {
    if (segs.length >= 5 && segs[2] === 'blob') {
      const [owner, repo, , ref, ...rest] = segs;
      const filePath = assertSafeRelativeAssetPath(rest.join('/'));
      if (!/\.md$/i.test(filePath)) {
        throw makeMarketError('ERR_INVALID_GITHUB_URL', 'GitHub blob 链接必须指向 .md 角色卡文件', 400);
      }
      const dirParts = rest.slice(0, -1);
      const rawDirBase = `https://raw.githubusercontent.com/${owner}/${repo}/${ref}${dirParts.length ? `/${dirParts.join('/')}` : ''}`;
      return {
        kind: 'markdown',
        owner,
        repo,
        ref,
        filePath,
        rawFileUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`,
        rawDirBase,
        sourceLabel: `github:${owner}/${repo}@${ref}/${filePath}`,
      };
    }
    if (segs.length >= 5 && segs[2] === 'tree') {
      const [owner, repo, , ref, ...rest] = segs;
      const dirPath = assertSafeRelativeAssetPath(rest.join('/'));
      const slug = rest[rest.length - 1];
      return {
        kind: 'directory',
        owner,
        repo,
        ref,
        dirPath,
        slug,
        rawDirBase: `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${dirPath}`,
        sourceLabel: `github:${owner}/${repo}@${ref}/${dirPath}`,
      };
    }
  }

  if (/\.md$/i.test(u.pathname)) {
    const baseHref = cleaned.slice(0, cleaned.lastIndexOf('/'));
    return {
      kind: 'markdown',
      owner: '',
      repo: '',
      ref: '',
      filePath: segs.join('/'),
      rawFileUrl: cleaned,
      rawDirBase: baseHref,
      sourceLabel: cleaned,
    };
  }

  throw makeMarketError(
    'ERR_UNSUPPORTED_CARD_URL',
    '请粘贴 GitHub 上的角色卡 .md 文件链接（blob / raw）或含 meta.json 的角色目录链接（tree）',
    400,
  );
}

export function chooseVariantLanguage(availableLangs = [], preferredLang = 'zh-CN', cardDefaultLang = '') {
  const list = Array.isArray(availableLangs) ? availableLangs.filter(Boolean) : [];
  if (!list.length) return '';
  const normPref = normalizeVariantLanguage(preferredLang);
  if (normPref && normPref !== 'all') {
    const exact = list.find((l) => l.toLowerCase() === normPref.toLowerCase());
    if (exact) return exact;
  }
  for (const fb of LANGUAGE_FALLBACK_ORDER) {
    const hit = list.find((l) => l.toLowerCase() === fb.toLowerCase());
    if (hit) return hit;
  }
  if (cardDefaultLang) {
    const defHit = list.find((l) => l.toLowerCase() === String(cardDefaultLang).toLowerCase());
    if (defHit) return defHit;
  }
  return list[0];
}

export function createSoulMarketManager({
  stateDir,
  rolesDir,
  snapshotsDir,
  refImageStore = null,
  validateRoleName,
  validateRoleContent,
  readRoleContent,
  writeRoleContent,
  listRoles,
  atomicWriteJson = defaultAtomicWriteJson,
  fetchImpl = proxyAwareFetch,
  log = () => {},
} = {}) {
  if (!stateDir) throw new Error('createSoulMarketManager 缺少 stateDir');
  const cacheDir = path.join(stateDir, 'soul-market-cache');
  const avatarsDir = path.join(stateDir, 'role-avatars');
  const receiptsFile = path.join(stateDir, 'soul-market-receipts.json');
  const indexCacheFile = path.join(cacheDir, 'index.json');
  const indexMetaFile = path.join(cacheDir, 'index.meta.json');

  let memoryCatalog = null; // { catalog, channelId, fetchedAt, fromCache }

  function loadReceipts() {
    const raw = readJsonSafeLocal(receiptsFile, {});
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  function saveReceipts(map) {
    atomicWriteJson(receiptsFile, map);
  }

  async function fetchBoundedBytes(rawUrl, {
    maxBytes = MAX_CARD_MARKDOWN_BYTES,
    timeoutMs = ASSET_TIMEOUT_MS,
    headers = {},
    allowedHosts = null,
  } = {}) {
    let currentUrl = validateSoulMarketUrl(rawUrl, { allowedHosts });
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error(`请求超时 (${timeoutMs}ms)`)), timeoutMs);
      timer.unref?.();
      let resp;
      try {
        resp = await fetchImpl(currentUrl, {
          method: 'GET',
          headers: {
            'user-agent': 'agy-hakimipara-soul-market/4.0.6',
            ...headers,
          },
          redirect: 'manual',
          signal: ac.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (resp && REDIRECT_STATUSES.has(resp.status)) {
        const loc = resp.headers?.get?.('location') || '';
        try { await resp.body?.cancel?.(); } catch {}
        if (!loc) throw makeMarketError('ERR_BAD_REDIRECT', `HTTP ${resp.status} 重定向缺少 Location`, 502);
        if (hop === MAX_REDIRECT_HOPS) throw makeMarketError('ERR_TOO_MANY_REDIRECTS', '重定向次数超出上限', 502);
        const resolvedNext = new URL(loc, currentUrl).toString();
        currentUrl = validateSoulMarketUrl(resolvedNext, { allowedHosts });
        continue;
      }

      if (resp.status === 304) {
        return { status: 304, buffer: Buffer.alloc(0), headers: resp.headers, finalUrl: currentUrl };
      }
      if (!resp.ok) {
        throw makeMarketError('ERR_HTTP_STATUS', `远程返回 HTTP ${resp.status}`, resp.status === 404 ? 404 : 502);
      }

      const cl = Number(resp.headers?.get?.('content-length'));
      if (Number.isFinite(cl) && cl > maxBytes) {
        try { await resp.body?.cancel?.(); } catch {}
        throw makeMarketError('ERR_PAYLOAD_TOO_LARGE', `远程文件超出上限 (${cl} > ${maxBytes} B)`, 413);
      }

      const chunks = [];
      let total = 0;
      if (resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const b = Buffer.from(value);
          total += b.length;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch {}
            throw makeMarketError('ERR_PAYLOAD_TOO_LARGE', `传输字节超出安全上限 (${total} > ${maxBytes} B)`, 413);
          }
          chunks.push(b);
        }
      } else {
        const ab = await resp.arrayBuffer();
        const b = Buffer.from(ab);
        if (b.length > maxBytes) {
          throw makeMarketError('ERR_PAYLOAD_TOO_LARGE', `文件超出安全上限 (${b.length} > ${maxBytes} B)`, 413);
        }
        chunks.push(b);
      }

      return {
        status: resp.status,
        buffer: Buffer.concat(chunks),
        headers: resp.headers,
        finalUrl: currentUrl,
      };
    }
    throw makeMarketError('ERR_TOO_MANY_REDIRECTS', '重定向次数超出上限', 502);
  }

  function resolveRoleAvatarFilePath(avatarFileName) {
    const safe = sanitizeAvatarFileName(avatarFileName);
    if (!safe) return '';
    const abs = path.resolve(avatarsDir, safe);
    return isInsideDir(avatarsDir, abs) ? abs : '';
  }

  function readRoleAvatar(roleName) {
    const cleanRole = validateRoleName(roleName);
    const roleFile = path.join(rolesDir, `${cleanRole}.md`);
    if (!fs.existsSync(roleFile)) return null;
    const raw = readRoleContent(cleanRole);
    const meta = extractRoleMetadata(raw, cleanRole);
    if (!meta.avatar) return null;
    const avatarPath = resolveRoleAvatarFilePath(meta.avatar);
    if (!avatarPath || !fs.existsSync(avatarPath)) return null;
    const buffer = fs.readFileSync(avatarPath);
    const info = detectAndValidateRoleAvatar(buffer, meta.avatar);
    return {
      role: cleanRole,
      fileName: meta.avatar,
      filePath: avatarPath,
      buffer,
      mimeType: info.mimeType,
      isRaster: info.isRaster,
      meta,
    };
  }

  function storeAvatarBytes(buf, hintFileName = '') {
    const info = detectAndValidateRoleAvatar(buf, hintFileName);
    const digest = sha256Hex(buf);
    const fileName = `role_av_${digest.slice(0, 16)}${info.ext}`;
    fs.mkdirSync(avatarsDir, { recursive: true });
    const absPath = path.join(avatarsDir, fileName);
    if (!fs.existsSync(absPath)) {
      const tmp = `${absPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, absPath);
    }
    return { fileName, filePath: absPath, sha256: digest, mimeType: info.mimeType, isRaster: info.isRaster, bytes: buf.length };
  }

  /**
   * 将指定角色卡的头像（或传入的二进制图片）一键同步到生图工作室的「⭐本人」主设参考图。
   */
  function syncRoleAvatarToSelfRef({
    roleName,
    avatarBuffer = null,
    avatarFileName = '',
    roleMeta = null,
  } = {}) {
    if (!refImageStore || typeof refImageStore.add !== 'function') {
      throw makeMarketError('ERR_STUDIO_UNAVAILABLE', '生图工作室参考图库尚未初始化', 503);
    }
    const cleanRole = validateRoleName(roleName);
    let buf = avatarBuffer;
    let fileName = avatarFileName;
    let meta = roleMeta;

    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      const loaded = readRoleAvatar(cleanRole);
      if (!loaded) {
        throw makeMarketError('ERR_NO_ROLE_AVATAR', `角色「${cleanRole}」尚未绑定头像文件`, 404);
      }
      buf = loaded.buffer;
      fileName = loaded.fileName;
      meta = loaded.meta;
    }

    const rasterMime = detectRefImageMime(buf);
    if (!rasterMime) {
      throw makeMarketError(
        'ERR_AVATAR_NOT_RASTER',
        '生图工作室「⭐本人」参考图仅支持 PNG / JPEG / WebP 位图头像（暂不支持纯矢量 SVG）',
        400,
      );
    }

    const displayName = meta?.name && meta.name !== cleanRole
      ? `${cleanRole}（${meta.name}）`
      : cleanRole;
    const roleTagMarker = `role-self:${cleanRole}`;
    const desiredTags = [
      '本人',
      cleanRole,
      ...(meta?.name && meta.name !== cleanRole ? [meta.name] : []),
      roleTagMarker,
    ];
    const creditParts = [
      `由角色卡「${cleanRole}」同步的 ⭐本人 外貌主设参考图`,
      meta?.avatarCredit ? `署名: ${meta.avatarCredit}` : '',
    ].filter(Boolean);
    const noteText = creditParts.join(' · ').slice(0, 220);

    // 若参考图库已有同一角色且字节 SHA-256 完全一致的参考图，直接复用并置为 ⭐本人，避免重复堆文件
    const targetHash = sha256Hex(buf);
    const existingList = typeof refImageStore.list === 'function' ? refImageStore.list() : [];
    for (const item of existingList) {
      if (!item || item.missing) continue;
      try {
        const rb = refImageStore.readFileBuffer?.(item.id);
        if (rb?.buffer && sha256Hex(rb.buffer) === targetHash) {
          const mergedTags = [...new Set([...(Array.isArray(item.tags) ? item.tags : []), ...desiredTags])];
          const updated = refImageStore.update(item.id, {
            name: `${displayName} · 本人主设`,
            category: 'character',
            isSelf: true,
            enabled: true,
            priority: Math.max(80, Number(item.priority) || 80),
            tags: mergedTags,
            note: noteText,
          });
          return { reused: true, entry: updated };
        }
      } catch {}
    }

    const created = refImageStore.add({
      name: `${displayName} · 本人主设`,
      category: 'character',
      isSelf: true,
      enabled: true,
      priority: 90,
      tags: desiredTags,
      note: noteText,
      dataBase64: buf.toString('base64'),
      fileName: fileName || `${cleanRole}.webp`,
    });
    return { reused: false, entry: created };
  }

  function inspectLocalAdoptionState(cardId, remoteVersion = '') {
    const receipts = loadReceipts();
    const existingRoles = new Set(typeof listRoles === 'function' ? listRoles() : []);
    for (const [rName, rec] of Object.entries(receipts)) {
      if (!rec || rec.cardId !== cardId) continue;
      if (!existingRoles.has(rName)) continue;
      let locallyModified = false;
      try {
        const raw = readRoleContent(rName);
        const parsed = parseRoleFrontmatter(raw);
        const curBodyHash = computeCardBodyHash(parsed.body);
        if (rec.bodySha256 && curBodyHash !== rec.bodySha256) {
          locallyModified = true;
        }
      } catch {}
      const hasUpdate = Boolean(remoteVersion && rec.version && remoteVersion !== rec.version);
      return {
        adopted: true,
        adoptedRoleName: rName,
        installedLang: rec.lang || '',
        installedVersion: rec.version || '',
        hasUpdate,
        locallyModified,
      };
    }
    return {
      adopted: false,
      adoptedRoleName: '',
      installedLang: '',
      installedVersion: '',
      hasUpdate: false,
      locallyModified: false,
    };
  }

  async function fetchCatalogRaw({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && memoryCatalog && (now - memoryCatalog.fetchedAt) < CATALOG_TTL_MS) {
      return memoryCatalog;
    }

    const cachedMeta = readJsonSafeLocal(indexMetaFile, {}) || {};
    const cachedIndex = readJsonSafeLocal(indexCacheFile, null);
    if (!forceRefresh && cachedIndex && cachedMeta.fetchedAt && (now - Number(cachedMeta.fetchedAt)) < CATALOG_TTL_MS) {
      memoryCatalog = {
        catalog: cachedIndex,
        channelId: cachedMeta.channelId || 'cache',
        baseUrl: cachedMeta.baseUrl || DEFAULT_CDN_BASE_URL,
        fetchedAt: Number(cachedMeta.fetchedAt),
        fromCache: true,
      };
      return memoryCatalog;
    }

    const errors = [];
    for (const ch of DEFAULT_SOUL_CHANNELS) {
      try {
        const condHeaders = {};
        if (cachedIndex && cachedMeta.channelId === ch.id && cachedMeta.etag) {
          condHeaders['if-none-match'] = String(cachedMeta.etag);
        }
        const res = await fetchBoundedBytes(ch.indexUrl, {
          maxBytes: MAX_CATALOG_BYTES,
          timeoutMs: CATALOG_TIMEOUT_MS,
          headers: condHeaders,
        });
        if (res.status === 304 && cachedIndex) {
          const nextMeta = { ...cachedMeta, fetchedAt: now };
          atomicWriteJson(indexMetaFile, nextMeta);
          memoryCatalog = {
            catalog: cachedIndex,
            channelId: ch.id,
            baseUrl: ch.baseUrl,
            fetchedAt: now,
            fromCache: true,
          };
          return memoryCatalog;
        }
        const parsed = JSON.parse(res.buffer.toString('utf8').replace(/^\uFEFF/, ''));
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cards)) {
          throw new Error('集市 index.json 格式无效（缺少 cards 数组）');
        }
        fs.mkdirSync(cacheDir, { recursive: true });
        atomicWriteJson(indexCacheFile, parsed);
        atomicWriteJson(indexMetaFile, {
          channelId: ch.id,
          baseUrl: ch.baseUrl,
          etag: res.headers?.get?.('etag') || '',
          fetchedAt: now,
        });
        memoryCatalog = {
          catalog: parsed,
          channelId: ch.id,
          baseUrl: ch.baseUrl,
          fetchedAt: now,
          fromCache: false,
        };
        return memoryCatalog;
      } catch (err) {
        errors.push(`${ch.name}: ${err?.message || err}`);
      }
    }

    if (cachedIndex && Array.isArray(cachedIndex.cards)) {
      memoryCatalog = {
        catalog: cachedIndex,
        channelId: cachedMeta.channelId || 'stale-cache',
        baseUrl: cachedMeta.baseUrl || DEFAULT_CDN_BASE_URL,
        fetchedAt: Number(cachedMeta.fetchedAt) || now,
        fromCache: true,
        stale: true,
        warning: `远程集市暂时不可达，已展示本地缓存（${errors.join('；')}）`,
      };
      return memoryCatalog;
    }

    throw makeMarketError('ERR_CATALOG_UNREACHABLE', `无法连接人格集市（${errors.join('；')}）`, 502);
  }

  async function listCatalog({
    lang = 'zh-CN',
    category = 'all',
    query = '',
    sort = 'recommended',
    forceRefresh = false,
  } = {}) {
    const loaded = await fetchCatalogRaw({ forceRefresh });
    const rawCards = Array.isArray(loaded.catalog?.cards) ? loaded.catalog.cards : [];
    const normLang = normalizeVariantLanguage(lang) || 'zh-CN';
    const showAllLangs = normLang === 'all';
    const cleanCat = String(category || 'all').trim().toLowerCase();
    const qLower = String(query || '').trim().toLowerCase();

    const items = [];
    for (const card of rawCards) {
      if (!card || typeof card !== 'object') continue;
      if (card.kind && card.kind !== 'character') continue;
      const variants = card.variants && typeof card.variants === 'object' ? card.variants : {};
      const availLangs = Object.keys(variants);
      if (!availLangs.length) continue;

      if (!showAllLangs && !availLangs.some((l) => l.toLowerCase() === normLang.toLowerCase())) {
        continue;
      }
      if (cleanCat === 'featured' && !card.featured) continue;
      if (cleanCat !== 'all' && cleanCat !== 'featured' && String(card.category || '').toLowerCase() !== cleanCat) {
        continue;
      }

      const displayLang = chooseVariantLanguage(
        availLangs,
        showAllLangs ? 'zh-CN' : normLang,
        card.defaultLanguage,
      );
      const v = variants[displayLang] || {};
      const tags = Array.isArray(card.tags) ? card.tags.map((t) => String(t)) : [];
      const authorName = typeof card.author === 'object' ? String(card.author?.name || card.author?.github || '') : String(card.author || '');

      if (qLower) {
        const hay = [
          card.id,
          v.name,
          v.tagline,
          v.summary,
          authorName,
          ...tags,
        ].filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(qLower)) continue;
      }

      const adoption = inspectLocalAdoptionState(String(card.id || ''), String(card.version || ''));
      items.push({
        key: String(card.key || `characters/${card.id}`),
        id: String(card.id || ''),
        tier: card.tier === 'official' ? 'official' : 'community',
        featured: Boolean(card.featured),
        version: String(card.version || '1.0.0'),
        category: String(card.category || 'companion'),
        defaultMode: String(card.defaultMode || 'companion'),
        languages: availLangs,
        displayLang,
        name: String(v.name || card.id || ''),
        tagline: String(v.tagline || ''),
        summary: String(v.summary || v.tagline || ''),
        chars: Number(v.chars) || 0,
        estimatedTokens: Number(v.estimatedTokens) || 0,
        author: {
          name: authorName,
          github: typeof card.author === 'object' ? String(card.author?.github || '') : '',
          url: typeof card.author === 'object' ? String(card.author?.url || '') : '',
        },
        license: String(card.license || ''),
        tags,
        hasAvatar: Boolean(card.avatar?.path),
        avatarPreviewUrl: (() => {
          if (!card.avatar?.path) return '';
          try {
            const rel = assertSafeRelativeAssetPath(card.avatar.path);
            return `${String(loaded.baseUrl || DEFAULT_CDN_BASE_URL).replace(/\/+$/, '')}/${rel}`;
          } catch {
            return '';
          }
        })(),
        avatarCredit: String(card.avatar?.credit || ''),
        avatarCreditNote: String(card.avatar?.creditNote || ''),
        stats: {
          likes: Number(card.stats?.likes) || 0,
          comments: Number(card.stats?.comments) || 0,
          discussionUrl: String(card.stats?.discussionUrl || ''),
        },
        updatedAt: String(card.updatedAt || card.createdAt || ''),
        adoption,
      });
    }

    if (sort === 'likes') {
      items.sort((a, b) => (b.stats.likes - a.stats.likes) || Number(b.featured) - Number(a.featured) || a.name.localeCompare(b.name, 'zh-CN'));
    } else if (sort === 'newest') {
      items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || a.name.localeCompare(b.name, 'zh-CN'));
    } else if (sort === 'lightweight') {
      items.sort((a, b) => (a.estimatedTokens || a.chars) - (b.estimatedTokens || b.chars));
    } else {
      items.sort((a, b) => (
        Number(b.featured) - Number(a.featured)
        || Number(b.tier === 'official') - Number(a.tier === 'official')
        || (b.stats.likes - a.stats.likes)
        || a.name.localeCompare(b.name, 'zh-CN')
      ));
    }

    return {
      ok: true,
      catalogId: loaded.catalog?.catalogId || DEFAULT_SOUL_CATALOG_ID,
      repository: loaded.catalog?.repository || `https://github.com/${DEFAULT_SOUL_MARKET_REPO}`,
      submitGuideUrl: SOUL_SUBMIT_GUIDE_URL,
      channelId: loaded.channelId,
      fromCache: Boolean(loaded.fromCache),
      stale: Boolean(loaded.stale),
      warning: loaded.warning || '',
      updatedAt: loaded.catalog?.updatedAt || '',
      totalCount: rawCards.length,
      filteredCount: items.length,
      cards: items,
    };
  }

  async function fetchAssetFromChannels(relAssetPath, { maxBytes, expectedSha256 = '', preferredBaseUrl = '' } = {}) {
    const cleanRel = assertSafeRelativeAssetPath(relAssetPath);
    const bases = [];
    if (preferredBaseUrl) bases.push(preferredBaseUrl.replace(/\/+$/, ''));
    for (const ch of DEFAULT_SOUL_CHANNELS) {
      if (!bases.includes(ch.baseUrl)) bases.push(ch.baseUrl);
    }
    const errs = [];
    for (const base of bases) {
      try {
        const res = await fetchBoundedBytes(`${base}/${cleanRel}`, { maxBytes });
        if (expectedSha256 && SHA256_HEX_RE.test(expectedSha256)) {
          const actual = sha256Hex(res.buffer);
          if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
            throw makeMarketError('ERR_DIGEST_MISMATCH', `资源 SHA-256 校验不匹配 (${cleanRel})`, 502);
          }
        }
        return res.buffer;
      } catch (err) {
        errs.push(err?.message || String(err));
      }
    }
    const code = errs.some((m) => m.includes('SHA-256')) ? 'ERR_DIGEST_MISMATCH' : 'ERR_ASSET_FETCH_FAILED';
    throw makeMarketError(code, `拉取集市资源失败 (${cleanRel}): ${errs.join('；')}`, 502);
  }

  async function previewCatalogCard({ idOrKey, lang = 'zh-CN' } = {}) {
    const m = MARKET_KEY_RE.exec(String(idOrKey || '').trim());
    if (!m) throw makeMarketError('ERR_INVALID_CARD_ID', '无效的角色卡 ID', 400);
    const cardId = m[1].toLowerCase();
    const loaded = await fetchCatalogRaw({ forceRefresh: false });
    const card = (loaded.catalog?.cards || []).find((c) => String(c?.id || '').toLowerCase() === cardId);
    if (!card) throw makeMarketError('ERR_CARD_NOT_FOUND', `集市中找不到角色卡: ${cardId}`, 404);

    const variants = card.variants && typeof card.variants === 'object' ? card.variants : {};
    const availLangs = Object.keys(variants);
    const chosenLang = chooseVariantLanguage(availLangs, lang, card.defaultLanguage);
    const variant = variants[chosenLang];
    if (!variant?.path) throw makeMarketError('ERR_VARIANT_NOT_FOUND', `角色卡 ${cardId} 缺少语言版本`, 404);

    const mdBuf = await fetchAssetFromChannels(variant.path, {
      maxBytes: MAX_CARD_MARKDOWN_BYTES,
      expectedSha256: variant.sha256 || '',
      preferredBaseUrl: loaded.baseUrl,
    });
    const rawMarkdown = mdBuf.toString('utf8').replace(/^\uFEFF/, '');
    const parsedMeta = extractRoleMetadata(rawMarkdown, variant.name || card.id);
    const authorName = typeof card.author === 'object' ? String(card.author?.name || card.author?.github || '') : String(card.author || '');

    let avatarDataUrl = '';
    let avatarMime = '';
    let avatarIsRaster = false;
    if (card.avatar?.path) {
      try {
        const avBuf = await fetchAssetFromChannels(card.avatar.path, {
          maxBytes: MAX_AVATAR_BYTES,
          expectedSha256: card.avatar.sha256 || '',
          preferredBaseUrl: loaded.baseUrl,
        });
        const avInfo = detectAndValidateRoleAvatar(avBuf, card.avatar.path);
        avatarMime = avInfo.mimeType;
        avatarIsRaster = avInfo.isRaster;
        avatarDataUrl = `data:${avInfo.mimeType};base64,${avBuf.toString('base64')}`;
      } catch (err) {
        log(`人格集市：拉取 ${cardId} 预览头像失败（已降级无头像预览）：${err?.message || err}`);
      }
    }

    return {
      ok: true,
      sourceType: 'catalog',
      sourceKey: `${DEFAULT_SOUL_CATALOG_ID}:${card.key || `characters/${card.id}`}@${chosenLang}`,
      id: String(card.id),
      key: String(card.key || `characters/${card.id}`),
      tier: card.tier === 'official' ? 'official' : 'community',
      version: String(card.version || '1.0.0'),
      languages: availLangs,
      lang: chosenLang,
      name: parsedMeta.name || String(variant.name || card.id),
      suggestedRoleName: sanitizeSuggestedRoleName(parsedMeta.name || variant.name || card.id),
      tagline: parsedMeta.tagline || String(variant.tagline || ''),
      summary: String(variant.summary || parsedMeta.tagline || ''),
      anchor: parsedMeta.anchor || '',
      defaultMode: parsedMeta.defaultMode || String(card.defaultMode || 'companion'),
      tags: parsedMeta.tags.length ? parsedMeta.tags : (Array.isArray(card.tags) ? card.tags : []),
      author: authorName,
      license: String(card.license || parsedMeta.license || ''),
      avatarCredit: String(card.avatar?.credit || parsedMeta.avatarCredit || ''),
      avatarCreditNote: String(card.avatar?.creditNote || parsedMeta.avatarCreditNote || ''),
      avatarDataUrl,
      avatarMime,
      avatarIsRaster,
      body: parsedMeta.body,
      rawMarkdown,
      chars: parsedMeta.body.length,
      estimatedTokens: Number(variant.estimatedTokens) || estimateCardTokens(parsedMeta.body),
      stats: {
        likes: Number(card.stats?.likes) || 0,
        comments: Number(card.stats?.comments) || 0,
        discussionUrl: String(card.stats?.discussionUrl || ''),
      },
      adoption: inspectLocalAdoptionState(String(card.id), String(card.version || '')),
    };
  }

  function sanitizeSuggestedRoleName(raw) {
    const cleaned = String(raw ?? '')
      .trim()
      .replace(/[^\p{L}\p{N}_-]+/gu, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40);
    return cleaned || '新领养角色';
  }

  async function previewGitHubUrl({ url: rawUrl, lang = 'zh-CN' } = {}) {
    const parsed = parseGitHubCardUrl(rawUrl);
    if (parsed.kind === 'markdown') {
      const mdRes = await fetchBoundedBytes(parsed.rawFileUrl, { maxBytes: MAX_CARD_MARKDOWN_BYTES });
      const rawMarkdown = mdRes.buffer.toString('utf8').replace(/^\uFEFF/, '');
      const fallbackId = path.basename(parsed.filePath, path.extname(parsed.filePath)).replace(/^card\.[A-Za-z0-9-]+$/i, '') || 'imported-card';
      const meta = extractRoleMetadata(rawMarkdown, fallbackId);
      if (!meta.body.trim()) {
        throw makeMarketError('ERR_EMPTY_CARD', '该 Markdown 链接内容为空', 400);
      }

      let avatarDataUrl = '';
      let avatarMime = '';
      let avatarIsRaster = false;
      const rawFmAvatar = String(meta.rawMeta?.avatar || '').trim();
      if (rawFmAvatar && !rawFmAvatar.includes('://')) {
        try {
          const relAv = assertSafeRelativeAssetPath(rawFmAvatar);
          const avRes = await fetchBoundedBytes(`${parsed.rawDirBase}/${relAv}`, { maxBytes: MAX_AVATAR_BYTES });
          const avInfo = detectAndValidateRoleAvatar(avRes.buffer, relAv);
          avatarMime = avInfo.mimeType;
          avatarIsRaster = avInfo.isRaster;
          avatarDataUrl = `data:${avInfo.mimeType};base64,${avRes.buffer.toString('base64')}`;
        } catch {}
      }

      return {
        ok: true,
        sourceType: 'url',
        sourceKey: parsed.sourceLabel,
        id: meta.id || fallbackId,
        version: meta.version || '1.0.0',
        languages: [normalizeVariantLanguage(lang) || 'zh-CN'],
        lang: normalizeVariantLanguage(lang) || 'zh-CN',
        name: meta.name || fallbackId,
        suggestedRoleName: sanitizeSuggestedRoleName(meta.name || fallbackId),
        tagline: meta.tagline || '',
        summary: meta.tagline || '',
        anchor: meta.anchor || '',
        defaultMode: meta.defaultMode || 'companion',
        tags: meta.tags,
        author: meta.author || parsed.owner || '',
        license: meta.license || '',
        avatarCredit: meta.avatarCredit || '',
        avatarCreditNote: meta.avatarCreditNote || '',
        avatarDataUrl,
        avatarMime,
        avatarIsRaster,
        body: meta.body,
        rawMarkdown,
        chars: meta.body.length,
        estimatedTokens: estimateCardTokens(meta.body),
      };
    }

    // parsed.kind === 'directory' (contains meta.json + card.<lang>.md)
    const metaRes = await fetchBoundedBytes(`${parsed.rawDirBase}/meta.json`, { maxBytes: 128 * 1024 });
    let dirMeta;
    try {
      dirMeta = JSON.parse(metaRes.buffer.toString('utf8').replace(/^\uFEFF/, ''));
    } catch {
      throw makeMarketError('ERR_INVALID_DIR_META', '角色目录中的 meta.json 不是合法的 JSON', 400);
    }
    const langs = Array.isArray(dirMeta?.languages) && dirMeta.languages.length
      ? dirMeta.languages.map((l) => String(l))
      : ['zh-CN', 'en', 'ja'];
    const chosenLang = chooseVariantLanguage(langs, lang, dirMeta?.defaultLanguage);
    const mdFile = `card.${chosenLang}.md`;
    const mdRes = await fetchBoundedBytes(`${parsed.rawDirBase}/${assertSafeRelativeAssetPath(mdFile)}`, {
      maxBytes: MAX_CARD_MARKDOWN_BYTES,
    });
    const rawMarkdown = mdRes.buffer.toString('utf8').replace(/^\uFEFF/, '');
    const cardMeta = extractRoleMetadata(rawMarkdown, dirMeta?.id || parsed.slug);

    let avatarDataUrl = '';
    let avatarMime = '';
    let avatarIsRaster = false;
    const avRelRaw = String(dirMeta?.avatar?.file || cardMeta.rawMeta?.avatar || '').trim();
    if (avRelRaw && !avRelRaw.includes('://')) {
      try {
        const relAv = assertSafeRelativeAssetPath(avRelRaw);
        const avRes = await fetchBoundedBytes(`${parsed.rawDirBase}/${relAv}`, { maxBytes: MAX_AVATAR_BYTES });
        const avInfo = detectAndValidateRoleAvatar(avRes.buffer, relAv);
        avatarMime = avInfo.mimeType;
        avatarIsRaster = avInfo.isRaster;
        avatarDataUrl = `data:${avInfo.mimeType};base64,${avRes.buffer.toString('base64')}`;
      } catch {}
    }

    const authorName = typeof dirMeta?.author === 'object'
      ? String(dirMeta.author?.name || dirMeta.author?.github || '')
      : String(dirMeta?.author || cardMeta.author || parsed.owner || '');
    const summaryObj = dirMeta?.summary && typeof dirMeta.summary === 'object' ? dirMeta.summary : {};

    return {
      ok: true,
      sourceType: 'url-dir',
      sourceKey: `${parsed.sourceLabel}@${chosenLang}`,
      id: String(dirMeta?.id || cardMeta.id || parsed.slug),
      version: String(dirMeta?.version || cardMeta.version || '1.0.0'),
      languages: Array.isArray(dirMeta?.languages) ? dirMeta.languages : [chosenLang],
      lang: chosenLang,
      name: cardMeta.name || String(dirMeta?.id || parsed.slug),
      suggestedRoleName: sanitizeSuggestedRoleName(cardMeta.name || dirMeta?.id || parsed.slug),
      tagline: cardMeta.tagline || String(summaryObj[chosenLang] || ''),
      summary: String(summaryObj[chosenLang] || cardMeta.tagline || ''),
      anchor: cardMeta.anchor || '',
      defaultMode: cardMeta.defaultMode || String(dirMeta?.defaultMode || 'companion'),
      tags: cardMeta.tags.length ? cardMeta.tags : (Array.isArray(dirMeta?.tags) ? dirMeta.tags : []),
      author: authorName,
      license: String(dirMeta?.license || cardMeta.license || ''),
      avatarCredit: String(dirMeta?.avatar?.credit || cardMeta.avatarCredit || ''),
      avatarCreditNote: String(dirMeta?.avatar?.creditNote || cardMeta.avatarCreditNote || ''),
      avatarDataUrl,
      avatarMime,
      avatarIsRaster,
      body: cardMeta.body,
      rawMarkdown,
      chars: cardMeta.body.length,
      estimatedTokens: estimateCardTokens(cardMeta.body),
    };
  }

  function suggestUniqueCopyName(baseName) {
    const existing = new Set(typeof listRoles === 'function' ? listRoles() : []);
    for (let i = 2; i <= 50; i += 1) {
      const candidate = `${baseName.slice(0, 34)}-${i}`;
      if (!existing.has(candidate)) return candidate;
    }
    return `${baseName.slice(0, 30)}-${Date.now().toString(36).slice(-4)}`;
  }

  /**
   * 领养角色卡到本地 `roles/<roleName>.md`：
   * - 支持从集市 (`idOrKey` + `lang`) 或外部 GitHub URL (`url` + `lang`) 领养；
   * - 自动写入标准化 YAML Frontmatter + 本地头像 `state/role-avatars/`；
   * - 若同名角色已存在且未显式指定 `strategy` (`backup_overwrite` / `save_copy`)，返回 `conflict: true` 防止误覆盖手写卡；
   * - 可选 `syncSelfRef: true` 一键把角色头像同步进生图工作室「⭐本人」参考图。
   */
  async function adoptCard({
    idOrKey = '',
    url = '',
    lang = 'zh-CN',
    roleName: requestedRoleName = '',
    strategy = '', // '' | 'backup_overwrite' | 'save_copy'
    syncSelfRef = false,
  } = {}) {
    const preview = url
      ? await previewGitHubUrl({ url, lang })
      : await previewCatalogCard({ idOrKey, lang });

    let targetName = validateRoleName(requestedRoleName || preview.suggestedRoleName || preview.name || preview.id);
    const targetFile = path.join(rolesDir, `${targetName}.md`);
    const alreadyExists = fs.existsSync(targetFile);

    if (alreadyExists) {
      if (strategy === 'save_copy') {
        targetName = validateRoleName(suggestUniqueCopyName(targetName));
      } else if (strategy !== 'backup_overwrite') {
        const receipts = loadReceipts();
        const prevRec = receipts[targetName];
        let isCleanSameCard = false;
        if (prevRec && prevRec.cardId === preview.id) {
          try {
            const curRaw = readRoleContent(targetName);
            const curParsed = parseRoleFrontmatter(curRaw);
            isCleanSameCard = Boolean(prevRec.bodySha256 && computeCardBodyHash(curParsed.body) === prevRec.bodySha256);
          } catch {}
        }
        if (!isCleanSameCard) {
          return {
            ok: false,
            conflict: true,
            code: 'ERR_ROLE_CONFLICT',
            existingRole: targetName,
            suggestedCopyName: suggestUniqueCopyName(targetName),
            error: `本地已存在同名角色「${targetName}」（可能包含你的自定义修改）。请选择「备份旧版并覆盖」或「另存为新角色副本」。`,
          };
        }
      }
    }

    let storedAvatar = null;
    if (preview.avatarDataUrl) {
      const b64 = preview.avatarDataUrl.replace(/^data:[^;]+;base64,/i, '');
      const avBuf = Buffer.from(b64, 'base64');
      storedAvatar = storeAvatarBytes(avBuf, preview.avatarMime === 'image/svg+xml' ? 'avatar.svg' : '');
    }

    const nowIso = new Date().toISOString();
    const fmMeta = {
      schemaVersion: 1,
      id: preview.id,
      kind: 'character',
      name: preview.name,
      ...(preview.tagline ? { tagline: preview.tagline } : {}),
      ...(storedAvatar ? { avatar: storedAvatar.fileName } : {}),
      ...(preview.avatarCredit ? { avatarCredit: preview.avatarCredit } : {}),
      ...(preview.avatarCreditNote ? { avatarCreditNote: preview.avatarCreditNote } : {}),
      ...(preview.author ? { author: preview.author } : {}),
      ...(preview.license ? { license: preview.license } : {}),
      defaultMode: preview.defaultMode || 'companion',
      ...(preview.anchor ? { anchor: preview.anchor } : {}),
      ...(Array.isArray(preview.tags) && preview.tags.length ? { tags: preview.tags } : {}),
      source: preview.sourceKey,
      version: preview.version || '1.0.0',
      updatedAt: nowIso,
    };

    const fullDoc = validateRoleContent(
      serializeRoleFrontmatter(fmMeta, preview.body, ROLE_FRONTMATTER_FIELD_ORDER),
    );

    const finalFile = path.join(rolesDir, `${targetName}.md`);
    let snapshotSaved = null;
    if (fs.existsSync(finalFile)) {
      try {
        const prevRaw = readRoleContent(targetName);
        if (prevRaw !== fullDoc) {
          snapshotSaved = saveRoleSnapshot(snapshotsDir, targetName, prevRaw, { reason: 'before_market_adopt' });
        }
      } catch {}
    }

    writeRoleContent(targetName, fullDoc);

    const receipts = loadReceipts();
    receipts[targetName] = {
      cardId: preview.id,
      sourceType: preview.sourceType,
      sourceKey: preview.sourceKey,
      lang: preview.lang,
      version: preview.version || '1.0.0',
      adoptedAt: nowIso,
      bodySha256: computeCardBodyHash(preview.body),
      avatarFile: storedAvatar?.fileName || '',
      avatarSha256: storedAvatar?.sha256 || '',
      author: preview.author || '',
      license: preview.license || '',
      avatarCredit: preview.avatarCredit || '',
    };
    saveReceipts(receipts);

    let selfRefSync = null;
    if (syncSelfRef && storedAvatar) {
      if (storedAvatar.isRaster) {
        try {
          const avBuf = fs.readFileSync(storedAvatar.filePath);
          const syncRes = syncRoleAvatarToSelfRef({
            roleName: targetName,
            avatarBuffer: avBuf,
            avatarFileName: storedAvatar.fileName,
            roleMeta: extractRoleMetadata(fullDoc, targetName),
          });
          selfRefSync = {
            synced: true,
            reused: syncRes.reused,
            refId: syncRes.entry?.id || '',
            refName: syncRes.entry?.name || '',
          };
        } catch (err) {
          selfRefSync = { synced: false, error: err?.message || String(err) };
        }
      } else {
        selfRefSync = { synced: false, skippedReason: 'SVG 矢量头像不作为生图位图参考图' };
      }
    }

    return {
      ok: true,
      role: targetName,
      cardId: preview.id,
      name: preview.name,
      lang: preview.lang,
      version: preview.version || '1.0.0',
      chars: preview.body.length,
      hasAvatar: Boolean(storedAvatar),
      avatarFile: storedAvatar?.fileName || '',
      snapshotSaved,
      selfRefSync,
    };
  }

  /**
   * 为已有本地角色上传或更新专属头像（自动写入该角色卡 YAML Frontmatter，并可选同步为生图 ⭐本人参考图）。
   */
  function uploadRoleAvatar({
    roleName,
    dataBase64,
    fileName = '',
    avatarCredit = undefined,
    syncSelfRef = false,
  } = {}) {
    const cleanRole = validateRoleName(roleName);
    const roleFile = path.join(rolesDir, `${cleanRole}.md`);
    if (!fs.existsSync(roleFile)) {
      throw makeMarketError('ERR_ROLE_NOT_FOUND', `角色「${cleanRole}」不存在`, 404);
    }
    const stripped = String(dataBase64 ?? '').trim().replace(/^data:[^;]+;base64,/i, '');
    if (!stripped) throw makeMarketError('ERR_MISSING_IMAGE', '缺少头像 Base64 数据', 400);
    const buf = Buffer.from(stripped, 'base64');
    const stored = storeAvatarBytes(buf, fileName);

    const prevRaw = readRoleContent(cleanRole);
    const parsed = parseRoleFrontmatter(prevRaw);
    const curMeta = extractRoleMetadata(prevRaw, cleanRole);
    const nextFm = {
      ...(parsed.hasFrontmatter ? parsed.meta : { schemaVersion: 1, kind: 'character', name: cleanRole }),
      avatar: stored.fileName,
      ...(avatarCredit !== undefined ? (avatarCredit ? { avatarCredit: String(avatarCredit).slice(0, 160) } : {}) : (curMeta.avatarCredit ? { avatarCredit: curMeta.avatarCredit } : {})),
      updatedAt: new Date().toISOString(),
    };
    const nextDoc = validateRoleContent(
      serializeRoleFrontmatter(nextFm, parsed.body, ROLE_FRONTMATTER_FIELD_ORDER),
    );
    writeRoleContent(cleanRole, nextDoc);

    let selfRefSync = null;
    if (syncSelfRef && stored.isRaster) {
      const res = syncRoleAvatarToSelfRef({
        roleName: cleanRole,
        avatarBuffer: buf,
        avatarFileName: stored.fileName,
        roleMeta: extractRoleMetadata(nextDoc, cleanRole),
      });
      selfRefSync = { synced: true, reused: res.reused, refId: res.entry?.id || '', refName: res.entry?.name || '' };
    }

    return {
      ok: true,
      role: cleanRole,
      avatarFile: stored.fileName,
      mimeType: stored.mimeType,
      bytes: stored.bytes,
      selfRefSync,
    };
  }

  return {
    avatarsDir,
    cacheDir,
    receiptsFile,
    loadReceipts,
    resolveRoleAvatarFilePath,
    readRoleAvatar,
    storeAvatarBytes,
    uploadRoleAvatar,
    syncRoleAvatarToSelfRef,
    listCatalog,
    previewCatalogCard,
    previewGitHubUrl,
    adoptCard,
  };
}
