/**
 * 高频短口癖 TTS 本地 LRU 音频缓存 (src/tts-short-phrase-cache.js)
 *
 * 针对猫猫高频短句口癖（如“喵~”、“在呢”、“晚安啦”、“好耶”等 <= 24 字短文本），
 * 按 (engine | voice | rate | pitch | roleName | instructions | cleanText) 计算 SHA-256 指纹，
 * 命中内存有界 LRU 音频 Buffer 时直接在 2ms 内落盘独立临时音频文件返回，免除云端 TTS 700ms+ 往返。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const DEFAULT_MAX_PHRASE_CHARS = 24;
const DEFAULT_MAX_ENTRIES = 96;
const DEFAULT_MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const DEFAULT_TTL_MS = 6 * 3600_000;

const cacheMap = new Map();
let totalCachedBytes = 0;
let cacheHits = 0;
let cacheMisses = 0;
let cacheStores = 0;

export function normalizeShortPhraseForCache(rawText = '') {
  return String(rawText ?? '').replace(/\s+/g, ' ').trim();
}

export function isEligibleShortPhraseForTtsCache(cleanText = '', maxChars = DEFAULT_MAX_PHRASE_CHARS) {
  const norm = normalizeShortPhraseForCache(cleanText);
  if (!norm) return false;
  const charCount = [...norm].length;
  return charCount >= 1 && charCount <= Math.max(1, Number(maxChars) || DEFAULT_MAX_PHRASE_CHARS);
}

export function buildShortPhraseTtsCacheKey({
  engine = '',
  voice = '',
  rate = '',
  pitch = '',
  roleName = '',
  instructions = '',
  model = '',
  refAudio = '',
  cleanText = '',
} = {}) {
  const normText = normalizeShortPhraseForCache(cleanText);
  const payload = JSON.stringify([
    String(engine || '').trim().toLowerCase(),
    String(voice || '').trim(),
    String(rate ?? ''),
    String(pitch ?? ''),
    String(roleName || '').trim(),
    String(instructions || '').trim(),
    String(model || '').trim(),
    String(refAudio || '').trim(),
    normText,
  ]);
  return createHash('sha256').update(payload).digest('hex');
}

function evictExpiredOrOverflow(nowMs = Date.now(), maxEntries = DEFAULT_MAX_ENTRIES, maxBytes = DEFAULT_MAX_TOTAL_BYTES) {
  for (const [k, entry] of cacheMap.entries()) {
    if (nowMs >= entry.expiresAt) {
      totalCachedBytes = Math.max(0, totalCachedBytes - entry.bytes);
      cacheMap.delete(k);
    }
  }
  while (cacheMap.size > maxEntries || totalCachedBytes > maxBytes) {
    const oldestKey = cacheMap.keys().next().value;
    if (!oldestKey) break;
    const old = cacheMap.get(oldestKey);
    totalCachedBytes = Math.max(0, totalCachedBytes - (old?.bytes || 0));
    cacheMap.delete(oldestKey);
  }
}

export function lookupShortPhraseTtsCache(cacheKey, {
  cacheDir = '',
  nowMs = Date.now(),
} = {}) {
  if (!cacheKey || typeof cacheKey !== 'string') {
    cacheMisses += 1;
    return null;
  }
  const hit = cacheMap.get(cacheKey);
  if (!hit) {
    cacheMisses += 1;
    return null;
  }
  if (nowMs >= hit.expiresAt || !Buffer.isBuffer(hit.buffer) || hit.buffer.length === 0) {
    totalCachedBytes = Math.max(0, totalCachedBytes - (hit.bytes || 0));
    cacheMap.delete(cacheKey);
    cacheMisses += 1;
    return null;
  }
  cacheMap.delete(cacheKey);
  cacheMap.set(cacheKey, hit);
  cacheHits += 1;

  if (!cacheDir) {
    return {
      buffer: Buffer.from(hit.buffer),
      ext: hit.ext,
      mimeType: hit.mimeType,
      engineUsed: hit.engineUsed,
      cached: true,
    };
  }
  fs.mkdirSync(cacheDir, { recursive: true });
  const ext = hit.ext || '.mp3';
  const fileName = `tts_${nowMs.toString(36)}_${randomBytes(4).toString('hex')}${ext}`;
  const filePath = path.join(cacheDir, fileName);
  fs.writeFileSync(filePath, hit.buffer);
  return {
    filePath,
    fileName,
    buffer: hit.buffer,
    bytes: hit.buffer.length,
    ext,
    mimeType: hit.mimeType,
    engineUsed: hit.engineUsed,
    cached: true,
  };
}

export function storeShortPhraseTtsCache(cacheKey, {
  buffer,
  ext = '.mp3',
  mimeType = 'audio/mpeg',
  engineUsed = '',
  ttlMs = DEFAULT_TTL_MS,
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxBytes = DEFAULT_MAX_TOTAL_BYTES,
  nowMs = Date.now(),
} = {}) {
  if (!cacheKey || !Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > 2 * 1024 * 1024) {
    return false;
  }
  if (cacheMap.has(cacheKey)) {
    const prev = cacheMap.get(cacheKey);
    totalCachedBytes = Math.max(0, totalCachedBytes - (prev?.bytes || 0));
    cacheMap.delete(cacheKey);
  }
  const copy = Buffer.from(buffer);
  cacheMap.set(cacheKey, {
    buffer: copy,
    bytes: copy.length,
    ext: ext || '.mp3',
    mimeType: mimeType || 'audio/mpeg',
    engineUsed: String(engineUsed || ''),
    createdAt: nowMs,
    expiresAt: nowMs + Math.max(1000, Number(ttlMs) || DEFAULT_TTL_MS),
  });
  totalCachedBytes += copy.length;
  cacheStores += 1;
  evictExpiredOrOverflow(nowMs, maxEntries, maxBytes);
  return true;
}

export function getTtsShortPhraseCacheStats() {
  return {
    entries: cacheMap.size,
    totalBytes: totalCachedBytes,
    hits: cacheHits,
    misses: cacheMisses,
    stores: cacheStores,
  };
}

export function clearTtsShortPhraseCache() {
  cacheMap.clear();
  totalCachedBytes = 0;
  cacheHits = 0;
  cacheMisses = 0;
  cacheStores = 0;
}
