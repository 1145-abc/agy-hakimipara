/**
 * 本地与 QQ 收藏表情包库扫描、合并、字节读取与同步运行时
 * (src/bridge/sticker-library-runtime.js)
 *
 * 从 src/bridge.js 渐进剥离：
 * - 本地用户/内置表情包目录递归扫描与 pack-meta.json 解析
 * - OneBot fetch_custom_face_detail / fetch_custom_face 双通道同步与合并
 * - 按会话隐私作用域过滤、多模态图片 Buffer 安全读取
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  normalizeStickerEntry,
  mergeStickerLibrary,
  filterStickerEntries,
  formatStickerList,
  findSticker,
  saveStickerStore,
} from '../sticker-lib.js';
import { safeFetchBuffer } from '../safe-fetch.js';

const LOCAL_STICKER_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;
const LOCAL_STICKERS_MAX = 800;

export function parseLocalStickerMeta(relPosix, packMeta = null) {
  const parts = relPosix.split('/');
  const fileName = parts[parts.length - 1] || relPosix;
  const packDir = parts.length > 1 ? parts[0] : '';
  const rich = packMeta?.items?.[fileName];
  if (rich && typeof rich === 'object') {
    const packLabel = String(packMeta?.name || packDir || '').trim();
    const rawDesc = String(rich.desc || '').trim();
    const desc = packLabel && rawDesc && !rawDesc.startsWith(packLabel)
      ? `${packLabel}：${rawDesc}`
      : (rawDesc || fileName);
    const tags = Array.isArray(rich.tags)
      ? rich.tags.map((t) => String(t || '').trim()).filter((t) => t && t.length <= 24).slice(0, 20)
      : [];
    const usage = String(rich.usage || '').trim().slice(0, 200);
    return { desc, tags, usage };
  }

  const baseName = fileName.replace(/\.[^.]+$/, '').replace(/^\d+[_-]+/, '');
  const tokens = baseName.split(/[_-]+/).map((s) => s.trim()).filter(Boolean);
  const desc = tokens.join(' ') || baseName || fileName;
  const tags = new Set();
  if (packDir) {
    tags.add(packDir);
    if (/^hakimi$/i.test(packDir)) {
      tags.add('哈基米');
      tags.add('猫猫');
    } else if (/^gemini-neko$/i.test(packDir)) {
      tags.add('Gemini猫娘');
      tags.add('猫娘');
    } else if (/^gemini-flash$/i.test(packDir)) {
      tags.add('GeminiFlash');
      tags.add('配字表情');
    }
  }
  for (const t of tokens) {
    if (t.length <= 24) tags.add(t);
  }
  return { desc, tags: [...tags].slice(0, 20), usage: '' };
}

export function createStickerLibraryRuntime({
  cfg,
  stickerFile,
  builtinStickersDir,
  userStickersDir,
  maxMediaBytes,
  mediaFetchAllowPorts,
  getStickerEntries,
  setStickerEntries,
  isStickerStoreWritable,
  getBot,
  log = () => {},
}) {
  let stickerSyncedAt = 0;
  let stickerSyncInFlight = null;

  function scanLocalStickerEntries({ forceIncludeBuiltin = false } = {}) {
    const includeBuiltin = forceIncludeBuiltin || cfg.socialV2?.sticker?.includeBuiltinStickers !== false;
    const rawDirs = includeBuiltin ? [userStickersDir, builtinStickersDir] : [userStickersDir];
    const userRoot = path.resolve(userStickersDir);
    const builtinRoot = path.resolve(builtinStickersDir);
    const roots = [...new Set(rawDirs.map((d) => path.resolve(d)))].filter((d) => fs.existsSync(d));
    if (roots.length === 0) return [];
    const results = [];
    const seenIds = new Set();
    for (const baseDir of roots) {
      const isBuiltinDir = baseDir === builtinRoot && baseDir !== userRoot;
      const packMetaCache = new Map();
      const getPackMeta = (packDir) => {
        if (!packDir) return null;
        if (packMetaCache.has(packDir)) return packMetaCache.get(packDir);
        let parsed = null;
        const metaPath = path.join(baseDir, packDir, 'pack-meta.json');
        try {
          if (fs.existsSync(metaPath)) {
            parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
          }
        } catch {}
        packMetaCache.set(packDir, parsed);
        return parsed;
      };

      const walk = (dir) => {
        if (results.length >= LOCAL_STICKERS_MAX) return;
        let dirents = [];
        try {
          dirents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
        } catch {
          return;
        }
        for (const d of dirents) {
          if (results.length >= LOCAL_STICKERS_MAX) break;
          const full = path.join(dir, d.name);
          if (d.isDirectory()) {
            walk(full);
            continue;
          }
          if (!d.isFile() || !LOCAL_STICKER_EXT_RE.test(d.name)) continue;
          const rel = path.relative(baseDir, full).split(path.sep).join('/');
          if (!rel || rel.startsWith('..')) continue;
          const id = `local:${rel}`;
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          const packDir = rel.includes('/') ? rel.split('/')[0] : '';
          const meta = parseLocalStickerMeta(rel, getPackMeta(packDir));
          const entry = normalizeStickerEntry({
            id,
            resId: id,
            url: `local://${rel}`,
            desc: meta.desc,
            tags: meta.tags,
            usage: meta.usage || '',
            source: 'manual',
            builtin: isBuiltinDir,
            noteScope: 'global',
          });
          if (entry) results.push(entry);
        }
      };
      walk(baseDir);
    }
    return results;
  }

  function mergeLocalStickersIntoLibrary(entries) {
    const localEntries = scanLocalStickerEntries();
    const localById = new Map(localEntries.map((e) => [e.id, e]));
    const existingList = Array.isArray(entries) ? entries : [];
    const out = [];
    const seen = new Set();
    for (const item of existingList) {
      if (!item) continue;
      if (String(item.id || '').startsWith('local:')) {
        const fresh = localById.get(item.id);
        if (!fresh) {
          if (cfg.socialV2?.sticker?.includeBuiltinStickers === false && item.builtin !== false) {
            out.push(item);
            seen.add(item.id);
          }
          continue;
        }
        const merged = normalizeStickerEntry({
          ...fresh,
          desc: item.descCustomized ? item.desc : fresh.desc,
          localNote: item.localNote || fresh.localNote || '',
          usage: item.usage || fresh.usage || '',
          pack: item.pack || fresh.pack,
          disabled: item.disabled === true,
          ...(item.descCustomized === true ? { descCustomized: true } : {}),
          ...(item.tagsCustomized === true ? { tagsCustomized: true } : {}),
          ...(item.collectedScope ? { collectedScope: item.collectedScope } : {}),
          tags: item.tagsCustomized
            ? (Array.isArray(item.tags) ? item.tags : [])
            : (item.tags?.length ? [...new Set([...fresh.tags, ...item.tags])].slice(0, 20) : fresh.tags),
          useCount: item.useCount || 0,
          lastUsedAt: item.lastUsedAt || 0,
          lastContext: item.lastContext || '',
          noteScope: item.noteScope || 'global',
          createdAt: item.createdAt || fresh.createdAt,
        });
        if (merged) {
          out.push(merged);
          seen.add(merged.id);
        }
      } else {
        out.push(item);
        seen.add(item.id);
      }
    }
    for (const fresh of localEntries) {
      if (!seen.has(fresh.id)) {
        out.push(fresh);
        seen.add(fresh.id);
      }
    }
    return out;
  }

  const MAX_LOCAL_STICKER_CACHE_ENTRIES = 24;
  const MAX_LOCAL_STICKER_CACHE_BYTES = 16 * 1024 * 1024;
  const MAX_LOCAL_STICKER_CACHE_ITEM_BYTES = 4 * 1024 * 1024;
  const localStickerBufferCache = new Map();
  let localStickerCacheBytes = 0;

  function evictLocalStickerCacheKey(cacheKey) {
    const prev = localStickerBufferCache.get(cacheKey);
    if (!prev) return;
    localStickerBufferCache.delete(cacheKey);
    localStickerCacheBytes = Math.max(0, localStickerCacheBytes - prev.buffer.length);
  }

  function putLocalStickerCache(cacheKey, record) {
    evictLocalStickerCacheKey(cacheKey);
    if (record.buffer.length <= 0 || record.buffer.length > MAX_LOCAL_STICKER_CACHE_ITEM_BYTES) {
      return;
    }
    while (
      localStickerBufferCache.size >= MAX_LOCAL_STICKER_CACHE_ENTRIES
      || (localStickerBufferCache.size > 0 && localStickerCacheBytes + record.buffer.length > MAX_LOCAL_STICKER_CACHE_BYTES)
    ) {
      const oldestKey = localStickerBufferCache.keys().next().value;
      if (!oldestKey) break;
      evictLocalStickerCacheKey(oldestKey);
    }
    localStickerBufferCache.set(cacheKey, record);
    localStickerCacheBytes += record.buffer.length;
  }

  async function readStickerImageBuffer(entry) {
    const url = String(entry?.url || '').trim();
    if (!url) throw new Error(`表情 ${entry?.id || ''} 没有可发送的图片地址`);
    if (url.startsWith('local://')) {
      const rel = url.slice('local://'.length).replace(/^\/+/, '');
      if (!rel || rel.includes('\0')) throw new Error('无效的本地表情路径');
      const cacheKey = `${path.resolve(userStickersDir)}|${path.resolve(builtinStickersDir)}|${rel}`;
      const cached = localStickerBufferCache.get(cacheKey);
      if (cached) {
        try {
          const st = fs.statSync(cached.resolved);
          if (st.isFile() && st.size === cached.size && st.mtimeMs === cached.mtimeMs) {
            localStickerBufferCache.delete(cacheKey);
            localStickerBufferCache.set(cacheKey, cached);
            return { buffer: cached.buffer, fromCache: true };
          }
        } catch {}
        evictLocalStickerCacheKey(cacheKey);
      }
      const candidateRoots = [...new Set([userStickersDir, builtinStickersDir].map((d) => path.resolve(d)))];
      let resolved = '';
      for (const rootDir of candidateRoots) {
        const cand = path.resolve(rootDir, rel);
        if (!cand.startsWith(rootDir + path.sep)) {
          throw new Error('拒绝访问本地表情目录之外的路径');
        }
        if (fs.existsSync(cand)) {
          resolved = cand;
          break;
        }
      }
      if (!resolved) {
        throw new Error(`本地表情文件不存在：${rel}`);
      }
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) throw new Error(`无效的本地表情文件：${rel}`);
      if (stat.size > maxMediaBytes) throw new Error(`本地表情过大（超过 ${Math.round(maxMediaBytes / 1024 / 1024)}MB）`);
      const buffer = fs.readFileSync(resolved);
      putLocalStickerCache(cacheKey, {
        resolved,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        buffer,
      });
      return { buffer };
    }
    return safeFetchBuffer(url, maxMediaBytes, { allowPorts: mediaFetchAllowPorts });
  }

  function stickerEnabled() {
    return cfg.socialV2?.sticker?.enabled !== false;
  }

  function saveStickerStoreSafe() {
    if (!isStickerStoreWritable()) return;
    try {
      saveStickerStore(stickerFile, getStickerEntries());
    } catch (error) {
      log('保存表情库失败:', error?.message ?? error);
    }
  }

  function commitStickerEntries(nextEntries) {
    if (!isStickerStoreWritable()) {
      const err = new Error('表情库处于只读降级状态（启动时加载失败，未覆盖原文件），本次修改不会落盘');
      err.statusCode = 503;
      throw err;
    }
    saveStickerStore(stickerFile, nextEntries);
    setStickerEntries(nextEntries);
  }

  async function syncStickerLibrary(force = false, { afterMutation = false } = {}) {
    if (cfg.socialV2?.sticker?.enabled === false) return null;
    const rawTtl = Number(cfg.socialV2?.sticker?.syncTtlMs);
    const ttl = Number.isFinite(rawTtl) ? Math.max(0, rawTtl) : 60000;
    const now = Date.now();
    if (!force && stickerSyncedAt && now - stickerSyncedAt < ttl) {
      return { entries: getStickerEntries(), syncedAt: stickerSyncedAt, fromCache: true };
    }
    // 收藏变更发生在旧查询发出之后时，等旧查询完成再刷新，避免把旧快照当成变更结果。
    if (afterMutation && stickerSyncInFlight) await stickerSyncInFlight.catch(() => null);
    if (!stickerSyncInFlight) {
      stickerSyncInFlight = refreshStickerLibrary().finally(() => { stickerSyncInFlight = null; });
    }
    return stickerSyncInFlight;
  }

  async function refreshStickerLibrary() {
    const mergedInit = mergeLocalStickersIntoLibrary(getStickerEntries());
    setStickerEntries(mergedInit);
    const bot = typeof getBot === 'function' ? getBot() : null;
    if (!bot?.isConnected && !cfg.onebot?.httpUrl) {
      stickerSyncedAt = Date.now();
      return { entries: getStickerEntries(), syncedAt: stickerSyncedAt, fromCache: true, via: 'local-only' };
    }
    try {
      const count = Math.min(500, Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100));
      let fetchedRaw = null;
      let via = 'onebot';
      try {
        const detailData = await bot.call('fetch_custom_face_detail', { count }, { timeoutMs: 10000 });
        if (Array.isArray(detailData)) fetchedRaw = detailData;
      } catch {
        try {
          const listData = await bot.call('fetch_custom_face', { count }, { timeoutMs: 10000 });
          if (Array.isArray(listData)) {
            fetchedRaw = listData.map((item, idx) => {
              if (typeof item === 'string') {
                const hash = crypto.createHash('sha1').update(item).digest('hex').slice(0, 12);
                return { id: `qqface-${hash}`, url: item };
              }
              return item || { id: `qqface-${idx}` };
            });
            via = 'fetch_custom_face';
          }
        } catch {}
      }
      if (Array.isArray(fetchedRaw)) {
        const nextEntries = mergeLocalStickersIntoLibrary(
          mergeStickerLibrary(getStickerEntries(), fetchedRaw, { complete: fetchedRaw.length < count }),
        );
        setStickerEntries(nextEntries);
        saveStickerStoreSafe();
        log(`[sticker] 已同步 QQ 收藏表情 ${fetchedRaw.length} 个（总表情库 ${nextEntries.length} 条，via ${via}）`);
      }
      stickerSyncedAt = Date.now();
      return { entries: getStickerEntries(), syncedAt: stickerSyncedAt, fromCache: false, via };
    } catch {
      const fallbackEntries = mergeLocalStickersIntoLibrary(getStickerEntries());
      setStickerEntries(fallbackEntries);
      return { entries: fallbackEntries, syncedAt: Date.now(), fromCache: true };
    }
  }

  function getVisibleStickerEntries(entries = getStickerEntries(), currentKey = '') {
    return filterStickerEntries(entries, {
      includeBuiltin: cfg.socialV2?.sticker?.includeBuiltinStickers !== false,
      includeDisabled: false,
      disabledPacks: cfg.socialV2?.sticker?.disabledPacks ?? [],
      currentKey,
    });
  }

  async function listStickersForV2(query = '', count = 48, force = false, currentKey = '') {
    const synced = await syncStickerLibrary(force);
    const entries = getVisibleStickerEntries(synced?.entries ?? getStickerEntries(), currentKey);
    return formatStickerList(entries, query, count, currentKey);
  }

  async function getStickerImageData(stickerId, currentKey = '') {
    const synced = await syncStickerLibrary(false);
    // 缓存只共享表情库，所有调用均按当前会话重新过滤，刚拉取过的库无需再次请求。
    const lookup = () => findSticker(getVisibleStickerEntries(getStickerEntries(), currentKey), stickerId);
    let entry = lookup();
    if (!entry && synced?.fromCache && !synced.via) {
      await syncStickerLibrary(true);
      entry = lookup();
    }
    if (!entry) throw new Error(`找不到表情 ${stickerId}，请先用 qq_list_stickers 获取有效 id`);
    return entry;
  }

  return {
    getStickerSyncedAt: () => stickerSyncedAt,
    setStickerSyncedAt: (v) => { stickerSyncedAt = Number(v) || 0; },
    scanLocalStickerEntries,
    mergeLocalStickersIntoLibrary,
    readStickerImageBuffer,
    stickerEnabled,
    saveStickerStoreSafe,
    commitStickerEntries,
    syncStickerLibrary,
    getVisibleStickerEntries,
    listStickersForV2,
    getStickerImageData,
  };
}
