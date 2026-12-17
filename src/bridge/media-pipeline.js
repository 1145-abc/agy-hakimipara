/**
 * QQ 媒体（图片 / 表情 / 音视频）抓取、校验与模型归一化管线 (src/bridge/media-pipeline.js)
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { safeFetchBuffer, looksLikeImageBuffer } from '../safe-fetch.js';
import { normalizeImageForModel } from '../media-normalize.js';
import { resolveFfmpeg, syncLiveFfmpegPathFromDisk } from '../voice-core.js';

/**
 * Antigravity 客户端 MCP 工具内联返回总原始字节安全预算（120 KB raw ≈ 160 KB base64）：
 * 留足 JSON 包裹与 selfReferenceImage 余量，防止多图消息超过客户端 ~200 KB 内联阈值被转存至工作区外临时文件。
 */
export const DEFAULT_INLINE_MCP_TOTAL_BYTES = 120 * 1024;

export function computeAdaptiveInlineMediaLimits({
  visualCount = 1,
  remainingCount = 1,
  remainingTotalBytes = 0,
  baseLimits = {},
} = {}) {
  const count = Math.max(1, Math.round(Number(visualCount) || 1));
  const remCnt = Math.max(1, Math.round(Number(remainingCount) || 1));
  const totalBudget = Number(remainingTotalBytes) > 0 ? Math.round(Number(remainingTotalBytes)) : 0;
  if (!totalBudget) return {};
  const baseEdge = Number(baseLimits.maxLongEdge) > 0 ? Number(baseLimits.maxLongEdge) : 1280;
  const baseBytes = Number(baseLimits.maxModelBytes) > 0 ? Number(baseLimits.maxModelBytes) : 1024 * 1024;
  if (count <= 1) {
    return {
      maxModelBytes: Math.min(baseBytes, Math.max(24 * 1024, totalBudget)),
      maxLongEdge: Math.min(baseEdge, 1152),
    };
  }
  const perItemBytes = Math.max(18 * 1024, Math.floor(totalBudget / remCnt));
  const edgeCap = count === 2 ? 800 : (count === 3 ? 640 : 512);
  return {
    maxModelBytes: Math.min(baseBytes, perItemBytes),
    maxLongEdge: Math.min(baseEdge, edgeCap),
    gifTile: count >= 3 ? 140 : 176,
  };
}

export function mimeFromBuffer(buf) {
  if (!buf || buf.length < 12) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
  return 'image/jpeg';
}

export function mimeFromUrl(url, fallback = 'image/jpeg') {
  try {
    const pathname = new URL(String(url)).pathname.toLowerCase();
    if (pathname.endsWith('.png')) return 'image/png';
    if (pathname.endsWith('.webp')) return 'image/webp';
    if (pathname.endsWith('.gif')) return 'image/gif';
    if (pathname.endsWith('.jpg') || pathname.endsWith('.jpeg')) return 'image/jpeg';
  } catch {}
  return fallback;
}

export function getImageDimensions(buf) {
  if (!buf || buf.length < 24) return null;
  try {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      let offset = 2;
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) { offset += 1; continue; }
        const marker = buf[offset + 1];
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
        const len = buf.readUInt16BE(offset + 2);
        if (len < 2) return null;
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
        }
        offset += 2 + len;
      }
    }
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const fourcc = buf.toString('ascii', 12, 16);
      if (fourcc === 'VP8X' && buf.length >= 30) {
        const width = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
        const height = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
        return { width, height };
      }
      if (fourcc === 'VP8L' && buf.length >= 25) {
        const bits = [buf[21], buf[22], buf[23], buf[24]];
        const width = 1 + (((bits[1] & 0x3f) << 8) | bits[0]);
        const height = 1 + (((bits[3] & 0x0f) << 10) | (bits[2] << 2) | ((bits[1] & 0xc0) >> 6));
        return { width, height };
      }
      if (fourcc === 'VP8 ' && buf.length >= 30) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        return { width, height };
      }
    }
  } catch {}
  return null;
}

export function base64FromMaybe(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  if (s.startsWith('base64://')) return s.slice('base64://'.length).replace(/\s/g, '');
  if (s.startsWith('data:image/')) {
    const idx = s.indexOf(',');
    if (idx >= 0) return s.slice(idx + 1).replace(/\s/g, '');
  }
  if (/^[A-Za-z0-9+/=\s]+$/.test(s)) return s.replace(/\s/g, '');
  return null;
}

export function isProbablySafeImageFileRef(file) {
  const s = String(file ?? '').trim();
  if (!s || s.length > 512) return false;
  if (/[\u0000-\u001f\u007f]/.test(s)) return false;
  if (/[\\/]/.test(s)) return false;
  if (/^[a-zA-Z]:/.test(s)) return false;
  if (/^(file|https?|base64|data):/i.test(s)) return false;
  if (s.includes('..')) return false;
  return /^[\w.+=@-]+$/.test(s);
}

export function isSafeOneBotAvRpcRef(file) {
  const s = String(file ?? '').trim();
  if (!s || s.length > 512) return false;
  if (/[\u0000-\u001f\u007f]/.test(s)) return false;
  if (s.includes('\\') || s.includes('..')) return false;
  if (/^[a-zA-Z]:/.test(s)) return false;
  if (/^(file|https?|base64|data):/i.test(s)) return false;
  return /^\/?[\w.{}+=@-]+$/.test(s);
}

export function emojiCdnCandidates(emojiId) {
  const id = String(emojiId ?? '').trim();
  if (!/^[0-9a-f]{16,64}$/i.test(id)) return [];
  return [`https://gxh.vip.qq.com/club/item/parcel/item/${id.slice(0, 2)}/${id}/raw300.gif`];
}

export function emojiIdFromFileName(file) {
  const match = /(?:^|[^0-9a-f])([0-9a-f]{32})\.(?:gif|png|jpe?g|webp)$/i.exec(String(file ?? '').trim());
  return match ? match[1] : '';
}

export function isSafeLocalMediaPath(_filePath) {
  return false;
}

/**
 * 创建 QQ 媒体（图片/表情/音视频）抓取与归一化管线。
 * @param {object} ctx
 */
export function createMediaPipeline(ctx) {
  const {
    rootDir = '',
    getCfg,
    getCurrentMode,
    getBot,
    getBotForMedia = null,
    getSocialV2,
    getSocialV2State,
    getMessageMediaStore,
    extractMediaFromSegments,
    log = () => {},
  } = ctx;

  const cfgInit = getCfg();
  const MAX_MEDIA_BYTES = (() => {
    const n = Number(cfgInit.socialV2?.media?.maxBytes);
    return Number.isFinite(n) && n > 0 ? Math.min(20 * 1024 * 1024, Math.max(256 * 1024, Math.round(n))) : 8 * 1024 * 1024;
  })();
  const MAX_MEDIA_COUNT = (() => {
    const n = Number(cfgInit.socialV2?.media?.maxCount);
    return Number.isFinite(n) && n > 0 ? Math.min(8, Math.max(1, Math.round(n))) : 5;
  })();
  const MEDIA_FETCH_ALLOW_PORTS = [80, 443, 8080, 8443];
  const MAX_MEDIA_PIXELS = (() => {
    const n = Number(cfgInit.socialV2?.media?.maxPixels);
    return Number.isFinite(n) && n > 0 ? Math.min(64_000_000, Math.max(1_000_000, Math.round(n))) : 64_000_000;
  })();
  const MAX_MEDIA_STORE_PER_KEY = 500;
  const MAX_AV_FETCH_BYTES = 50 * 1024 * 1024;

  function getModelMediaLimits() {
    const liveCfg = (typeof getCfg === 'function' ? getCfg() : null) || cfgInit || {};
    const liveFfmpegPath = syncLiveFfmpegPathFromDisk(liveCfg, rootDir);
    const extraRoot = String(liveCfg.wechat?.whaleWebhook?.managedLauncher?.installDir || '').trim();
    const resolvedFfmpeg = resolveFfmpeg({
      ffmpegPath: process.env.FFMPEG_PATH || liveFfmpegPath || null,
      extraRoots: extraRoot ? [extraRoot] : [],
    });
    const m = liveCfg.socialV2?.media ?? {};
    return {
      enabled: m.normalize !== false,
      maxModelBytes: m.maxModelBytes,
      maxLongEdge: m.maxLongEdge,
      gifFrames: m.gifFrames,
      gifTile: m.gifTile,
      timeoutMs: m.normalizeTimeoutMs,
      ffmpegPath: resolvedFfmpeg || null,
    };
  }

  async function toModelMedia(buffer, mimeType, label = '图片', limitOverrides = null) {
    const baseLimits = getModelMediaLimits();
    const effLimits = limitOverrides && typeof limitOverrides === 'object'
      ? { ...baseLimits, ...limitOverrides, label }
      : { ...baseLimits, label };
    const out = await normalizeImageForModel(buffer, mimeType, effLimits);
    if (!out.ok) {
      log(`[media] ${label} 不提供：${out.error}`);
      return out;
    }
    if (out.note) log(`[media] ${label}: ${out.note}`);
    return out;
  }

  function acceptImageBuffer(buf, label = '图片') {
    if (!buf || !buf.length) return null;
    if (!looksLikeImageBuffer(buf)) {
      log(`${label}不是有效图片（PNG/JPEG/GIF/WebP），已跳过`);
      return null;
    }
    const dims = getImageDimensions(buf);
    if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
      log(`${label}像素超限，已跳过（${dims.width}x${dims.height}）`);
      return null;
    }
    return { buffer: buf, mimeType: mimeFromBuffer(buf) };
  }

  async function fetchOneBotImage(media, opts = {}) {
    const setFail = (reason) => {
      if (opts && opts.failureInfo && typeof opts.failureInfo === 'object') {
        const clean = String(reason || '').replace(/\?[^\s|]+/g, '').trim().slice(0, 140);
        if (clean) opts.failureInfo.reason = clean;
      }
    };
    const bot = typeof getBotForMedia === 'function' ? getBotForMedia(media, opts) : getBot();
    if (typeof getBotForMedia === 'function' && !bot) {
      setFail('对应平台 OneBot 通道未连接');
      return null;
    }
    const limitBytes = Math.min(25 * 1024 * 1024, Math.max(MAX_MEDIA_BYTES, Number(opts?.maxBytes) || MAX_MEDIA_BYTES));
    const emojiId = String(media.emojiId || emojiIdFromFileName(media.file) || '');
    const isSticker = media.kind === 'sticker' || !!emojiId || String(media.subType || '') === '1';
    const label = isSticker ? '表情' : '图片';
    const failures = [];
    const urls = [];
    const pushUrl = (raw) => {
      const s = String(raw ?? '').trim();
      if (!/^https?:\/\//i.test(s) || urls.includes(s)) return;
      urls.push(s);
    };
    pushUrl(media.url);
    for (const candidate of emojiCdnCandidates(emojiId)) pushUrl(candidate);

    const tryUrls = async () => {
      for (const url of urls) {
        try {
          const fetched = await safeFetchBuffer(url, limitBytes, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
          const accepted = acceptImageBuffer(fetched.buffer, `${label} URL `);
          if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(url) };
          failures.push(`${url} 不是有效图片`);
        } catch (error) {
          failures.push(`${url}: ${error?.message ?? error}`);
        }
      }
      return null;
    };

    const tryGetImage = async () => {
      if (!bot) return null;
      if (!(media.kind === 'image' || media.kind === 'sticker')) return null;
      if (!media.file || !isProbablySafeImageFileRef(media.file)) return null;
      try {
        const info = await bot.getImage({ file: String(media.file) });
        const obj = info && typeof info === 'object' ? info : {};
        const base64 = base64FromMaybe(obj.data) || base64FromMaybe(obj.base64) || base64FromMaybe(obj.file);
        if (base64) {
          if (base64.length * 3 / 4 <= limitBytes) {
            const accepted = acceptImageBuffer(Buffer.from(base64, 'base64'), 'get_image 返回的图片');
            if (accepted) return accepted;
          } else {
            log(`get_image 返回的图片 base64 超限，已跳过（${Math.round(base64.length * 3 / 4 / 1024)}KB）`);
          }
        }
        if (obj.url) {
          try {
            const fetched = await safeFetchBuffer(String(obj.url), limitBytes, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
            const accepted = acceptImageBuffer(fetched.buffer, 'get_image URL 图片');
            if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(obj.url) };
          } catch (error) {
            failures.push(`get_image url: ${error?.message ?? error}`);
          }
        }
        if (typeof obj.file === 'string' && !obj.file.startsWith('base64://') && fs.existsSync(obj.file) && isSafeLocalMediaPath(obj.file)) {
          const stat = fs.statSync(obj.file);
          if (stat.size > limitBytes) {
            log(`本地图片文件超限，已跳过（${Math.round(stat.size / 1024)}KB）`);
          } else {
            const accepted = acceptImageBuffer(fs.readFileSync(obj.file), '本地图片');
            if (accepted) return accepted;
          }
        }
      } catch (error) {
        failures.push(`get_image: ${error?.message ?? error}`);
      }
      return null;
    };

    const result = isSticker
      ? (await tryUrls()) ?? (await tryGetImage())
      : (await tryGetImage()) ?? (await tryUrls());
    if (result) return result;
    if (failures.length) {
      log(`[media] ${label}获取失败（${failures.length} 次尝试）：${failures.slice(0, 3).join(' | ')}`);
      setFail(failures[0]);
    } else if (!bot) {
      setFail('OneBot 未连接且无可用直链');
    } else {
      setFail('消息未携带有效图片 URL 或可拉取 file 标识');
    }
    return null;
  }

  async function fetchOneBotAvBuffer(media, { messageId = '', sessionKey = '' } = {}) {
    const bot = typeof getBotForMedia === 'function' ? getBotForMedia(media, { messageId, sessionKey }) : getBot();
    if (typeof getBotForMedia === 'function' && !bot) {
      return { error: '媒体所属通道与当前会话平台不匹配，已拒绝跨平台读取' };
    }
    const urls = [];
    const pushUrl = (raw) => {
      const s = String(raw ?? '').trim();
      if (/^https?:\/\//i.test(s) && !urls.includes(s)) urls.push(s);
    };
    pushUrl(media?.url);

    const tryReadLocal = (rawPath) => {
      const p = String(rawPath ?? '').trim();
      if (!p || p.startsWith('base64://') || /^https?:\/\//i.test(p)) return null;
      if (fs.existsSync(p) && isSafeLocalMediaPath(p)) {
        const st = fs.statSync(p);
        if (st.isFile() && st.size > 0 && st.size <= MAX_AV_FETCH_BYTES) {
          return { buffer: fs.readFileSync(p) };
        }
      }
      return null;
    };

    const tryFileOrBase64FromObj = async (obj) => {
      if (!obj || typeof obj !== 'object') return null;
      const b64 = base64FromMaybe(obj.base64) || base64FromMaybe(obj.data);
      if (b64 && b64.length * 3 / 4 <= MAX_AV_FETCH_BYTES) {
        return { buffer: Buffer.from(b64, 'base64') };
      }
      const localDirect = tryReadLocal(obj.file) || tryReadLocal(obj.path);
      if (localDirect) return localDirect;
      if (obj.url) pushUrl(obj.url);
      for (const u of urls) {
        try {
          const fetched = await safeFetchBuffer(u, MAX_AV_FETCH_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS, requireImage: false });
          if (fetched?.buffer?.length) return { buffer: fetched.buffer };
        } catch {}
      }
      return null;
    };

    const directLocal = tryReadLocal(media?.file) || tryReadLocal(media?.url);
    if (directLocal) return directLocal;

    for (const u of urls) {
      try {
        const fetched = await safeFetchBuffer(u, MAX_AV_FETCH_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS, requireImage: false });
        if (fetched?.buffer?.length) return { buffer: fetched.buffer };
      } catch {}
    }

    const rawFile = String(media?.file ?? '').trim();
    const rawFileId = String(media?.fileId ?? '').trim();
    const safeFile = isSafeOneBotAvRpcRef(rawFile) ? rawFile : '';
    const safeFileId = isSafeOneBotAvRpcRef(rawFileId) ? rawFileId : '';
    const rpcCandidates = [...new Set([safeFile, safeFileId].filter(Boolean))];
    if (bot && rpcCandidates.length) {
      if (media?.kind === 'audio') {
        try {
          const rec = await bot.call('get_record', { file: rpcCandidates[0], out_format: 'mp3' }, { timeoutMs: 12000 });
          const res = await tryFileOrBase64FromObj(rec);
          if (res) return res;
        } catch {}
      }
      for (const candidate of rpcCandidates) {
        try {
          const gf = await bot.call('get_file', {
            file: candidate,
            ...(safeFileId ? { file_id: safeFileId } : {}),
          }, { timeoutMs: 15000 });
          const res = await tryFileOrBase64FromObj(gf);
          if (res) return res;
        } catch {}
      }
    }

    const numMid = Number(messageId);
    if (bot && Number.isSafeInteger(numMid)) {
      try {
        const rawMsg = await bot.getMessage(numMid);
        const extracted = extractMediaFromSegments(rawMsg?.message ?? []).filter((m) => m.kind === media?.kind);
        for (const item of extracted) {
          const loc = tryReadLocal(item.file) || tryReadLocal(item.url);
          if (loc) return loc;
          if (item.url && /^https?:\/\//i.test(item.url)) {
            try {
              const fetched = await safeFetchBuffer(item.url, MAX_AV_FETCH_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS, requireImage: false });
              if (fetched?.buffer?.length) return { buffer: fetched.buffer };
            } catch {}
          }
        }
      } catch {}
    }

    return { error: 'OneBot 网关未提供可读取的音视频下载链接或本地文件' };
  }

  async function fetchFaceMedia(media, opts = {}) {
    const bot = typeof getBotForMedia === 'function' ? getBotForMedia(media, opts) : getBot();
    const faceId = Number(media.faceId);
    const fallbackText = media.summary ? `[表情:${media.summary}]` : `[表情#${media.faceId}]`;
    if (!bot || !Number.isInteger(faceId)) return { text: fallbackText };
    try {
      const face = await bot.fetchFaceEntity(faceId);
      if (face && typeof face === 'object') {
        const desc = face.q_des || (Array.isArray(face.emoji_name_alias) && face.emoji_name_alias[0]) || '';
        if (face.url) {
          try {
            const fetched = await safeFetchBuffer(String(face.url), MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
            const accepted = acceptImageBuffer(fetched.buffer, '表情图片');
            if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(face.url), text: desc ? `[表情:${desc}]` : '' };
          } catch (error) {
            log(`表情图片抓取失败: ${error?.message ?? error}`);
          }
        }
        return { text: desc ? `[表情:${desc}]` : fallbackText };
      }
    } catch (error) {
      log(`fetchFaceEntity 失败: ${error?.message ?? error}`);
    }
    return { text: fallbackText };
  }

  async function resolveMediaList(mediaList, opts = {}) {
    const parts = [];
    let index = 0;
    let totalBytes = 0;
    for (const media of Array.isArray(mediaList) ? mediaList : []) {
      index += 1;
      if (index > MAX_MEDIA_COUNT) {
        parts.push({ type: 'text', text: `[图片/表情 ${index}（超过单条上限 ${MAX_MEDIA_COUNT}，已跳过）]` });
        continue;
      }
      if (!media || typeof media !== 'object') continue;
      if (media.kind === 'video' || media.kind === 'audio') continue;
      if (media.kind === 'face') {
        const face = await fetchFaceMedia(media, opts);
        const prep = face.buffer ? await toModelMedia(face.buffer, face.mimeType, `表情#${media.faceId ?? index}`) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > MAX_MEDIA_BYTES) {
            parts.push({ type: 'text', text: `[表情${index}（图片总大小超限，已跳过）]` });
            continue;
          }
          totalBytes += prep.buffer.length;
          if (face.text) parts.push({ type: 'text', text: face.text });
          if (prep.note) parts.push({ type: 'text', text: `（${prep.note}）` });
          parts.push({ type: 'image', mediaType: prep.mimeType, data: prep.buffer.toString('base64'), name: `face-${media.faceId}.${(prep.mimeType || 'png').split('/')[1]}` });
        } else if (prep && !prep.ok) {
          parts.push({ type: 'text', text: `[表情${index}（${prep.error}）]` });
        } else {
          parts.push({ type: 'text', text: face.text || `[表情#${media.faceId}]` });
        }
      } else {
        const failInfo = {};
        const img = await fetchOneBotImage(media, { ...opts, failureInfo: failInfo });
        const sticker = media.kind === 'sticker';
        const summary = sticker && media.summary ? `:${String(media.summary).slice(0, 20)}` : '';
        const label = sticker ? (summary ? `[表情${summary}]` : `[表情${index}]`) : `[图片${index}]`;
        const prep = img?.buffer ? await toModelMedia(img.buffer, img.mimeType, `${label}`) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > MAX_MEDIA_BYTES) {
            parts.push({ type: 'text', text: `${label}（图片总大小超限，已跳过）` });
            continue;
          }
          totalBytes += prep.buffer.length;
          parts.push({ type: 'text', text: label });
          if (prep.note) parts.push({ type: 'text', text: `（${prep.note}）` });
          parts.push({ type: 'image', mediaType: prep.mimeType, data: prep.buffer.toString('base64'), name: `qq-${sticker ? 'sticker' : 'image'}-${index}.${(prep.mimeType || 'image/jpeg').split('/')[1]}` });
        } else if (prep && !prep.ok) {
          parts.push({ type: 'text', text: `${label}（${prep.error}）` });
        } else {
          parts.push({ type: 'text', text: `${label}（获取失败${failInfo.reason ? `：${failInfo.reason}` : ''}）` });
        }
      }
    }
    return parts;
  }

  async function fetchMediaData(mediaList, opts = {}) {
    const out = [];
    let index = 0;
    let totalBytes = 0;
    const list = Array.isArray(mediaList) ? mediaList : [];
    const inlineTotalCap = Number(opts?.maxTotalModelBytes) > 0
      ? Math.min(MAX_MEDIA_BYTES, Math.round(Number(opts.maxTotalModelBytes)))
      : 0;
    const effectiveTotalCap = inlineTotalCap > 0 ? inlineTotalCap : MAX_MEDIA_BYTES;
    const visualTotal = list
      .slice(0, MAX_MEDIA_COUNT)
      .filter((m) => m && typeof m === 'object' && m.kind !== 'video' && m.kind !== 'audio')
      .length;
    let visualProcessed = 0;
    // Overlap only downloads. Ordered conversion and admission preserve the
    // original byte budget, callback order and partial results on timeout.
    function download(media) {
      if (!media || typeof media !== 'object' || ['face', 'audio', 'video'].includes(media.kind)) return null;
      const failInfo = {};
      return fetchOneBotImage(media, { ...opts, failureInfo: failInfo })
        .then(img => ({ img, failInfo }), () => ({ img: null, failInfo }));
    }
    let pending = null;
    for (const media of list) {
      index += 1;
      const displayIndex = Number.isInteger(Number(media?._displayIndex)) && Number(media._displayIndex) > 0
        ? Number(media._displayIndex)
        : index;
      if (index > MAX_MEDIA_COUNT) {
        out.push({ index: displayIndex, kind: media?.kind === 'face' ? 'face' : (media?.kind === 'sticker' ? 'sticker' : 'image'), text: `（超过单条上限 ${MAX_MEDIA_COUNT}，已跳过）` });
        continue;
      }
      if (!media || typeof media !== 'object') continue;
      if (media.kind === 'video' || media.kind === 'audio') continue;
      const remainingCount = Math.max(1, visualTotal - visualProcessed);
      visualProcessed += 1;
      const adaptiveLimits = inlineTotalCap > 0
        ? computeAdaptiveInlineMediaLimits({
            visualCount: visualTotal,
            remainingCount,
            remainingTotalBytes: Math.max(18 * 1024, inlineTotalCap - totalBytes),
            baseLimits: getModelMediaLimits(),
          })
        : null;
      const current = pending || download(media);
      pending = current && index < MAX_MEDIA_COUNT ? download(list[index]) : null;
      const before = out.length;
      if (media.kind === 'face') {
        const face = await fetchFaceMedia(media, opts);
        const prep = face.buffer ? await toModelMedia(face.buffer, face.mimeType, `表情#${media.faceId ?? displayIndex}`, adaptiveLimits) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > effectiveTotalCap) {
            out.push({ index: displayIndex, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: `（图片总大小超限，已跳过；可传 imageIndex=${displayIndex} 单独查看）` });
            continue;
          }
          totalBytes += prep.buffer.length;
          out.push({
            index: displayIndex,
            kind: 'face',
            faceId: media.faceId ? String(media.faceId) : undefined,
            mimeType: prep.mimeType,
            data: prep.buffer.toString('base64'),
            sha8: createHash('sha256').update(prep.buffer).digest('hex').slice(0, 8),
            text: [face.text || '', prep.note ? `（${prep.note}）` : ''].filter(Boolean).join(' '),
          });
        } else if (prep && !prep.ok) {
          out.push({ index: displayIndex, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: `（获取失败：${prep.error}）` });
        } else {
          out.push({ index: displayIndex, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: face.text || `[表情#${media.faceId}]` });
        }
      } else {
        const { img, failInfo } = await current;
        const kind = media.kind === 'sticker' ? 'sticker' : 'image';
        const noun = kind === 'sticker' ? '表情' : '图片';
        const base = {
          index: displayIndex,
          kind,
          ...(media.file ? { file: String(media.file) } : {}),
          ...(media.url ? { url: String(media.url) } : {}),
          ...(media.emojiId ? { emojiId: String(media.emojiId) } : {}),
          ...(media.summary ? { summary: String(media.summary) } : {}),
          ...(media.subType ? { subType: String(media.subType) } : {}),
        };
        const prep = img?.buffer ? await toModelMedia(img.buffer, img.mimeType, `${noun}${displayIndex}`, adaptiveLimits) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > effectiveTotalCap) {
            out.push({ ...base, text: `（${noun}总大小超限，已跳过；可传 imageIndex=${displayIndex} 单独查看）` });
            continue;
          }
          totalBytes += prep.buffer.length;
          out.push({
            ...base,
            mimeType: prep.mimeType,
            data: prep.buffer.toString('base64'),
            text: prep.note ? `（${prep.note}）` : '',
          });
        } else if (prep && !prep.ok) {
          out.push({ ...base, text: `（${noun}获取失败：${prep.error}）` });
        } else {
          out.push({ ...base, text: `（${noun}获取失败${failInfo.reason ? `：${failInfo.reason}` : ''}）` });
        }
      }
      if (out.length > before && out.at(-1)?.data) await opts.onImage?.(out.at(-1));
    }
    return out;
  }

  function mediaHintFor(key, messageRef, mediaList) {
    if (!Array.isArray(mediaList) || mediaList.length === 0 || !messageRef) return '';
    if (getCurrentMode() === 'reserved2') {
      return `\n【图片/表情】本条消息包含 ${mediaList.length} 个图片/表情（消息ID=${messageRef}）。如需要查看/识别，请调用 qq_get_message_images，参数 key="${key}", messageId="${messageRef}"。`;
    }
    return `\n【图片/表情】本条消息包含 ${mediaList.length} 个图片/表情（消息ID=${messageRef}）。`;
  }

  function findMessageMedia(key, ref) {
    const refStr = String(ref ?? '').trim();
    if (!refStr) return [];
    if (getCurrentMode() === 'reserved2' || getSocialV2().conversations.has(key)) {
      try {
        const st = getSocialV2State(key);
        if (st) {
          for (const messages of [st.recentMessages, st.unread]) {
            const found = (Array.isArray(messages) ? messages : []).find((m) => m && (String(m.messageId || '') === refStr || String(m.seq || '') === refStr));
            if (found && Array.isArray(found.media) && found.media.length) return found.media;
          }
        }
      } catch {}
    }
    const store = getMessageMediaStore();
    const keyStr = String(key ?? '').trim();
    const candidates = [keyStr];
    if (keyStr.startsWith('qq:')) {
      candidates.push(keyStr.slice(3));
    } else if (keyStr && !keyStr.startsWith('wechat:')) {
      candidates.push(`qq:${keyStr}`);
    }
    for (const candKey of candidates) {
      const byRef = store.get(candKey);
      if (byRef) {
        const hit = byRef.get(refStr);
        if (Array.isArray(hit)) return hit;
        for (const [storedRef, media] of byRef) {
          if (String(storedRef) === refStr && Array.isArray(media)) return media;
        }
      }
    }
    return [];
  }

  return {
    MAX_MEDIA_COUNT,
    MAX_MEDIA_BYTES,
    MAX_MEDIA_PIXELS,
    MAX_MEDIA_STORE_PER_KEY,
    MEDIA_FETCH_ALLOW_PORTS,
    toModelMedia,
    base64FromMaybe,
    isSafeLocalMediaPath,
    isProbablySafeImageFileRef,
    acceptImageBuffer,
    fetchOneBotImage,
    fetchOneBotAvBuffer,
    fetchFaceMedia,
    resolveMediaList,
    fetchMediaData,
    mediaHintFor,
    findMessageMedia,
  };
}
