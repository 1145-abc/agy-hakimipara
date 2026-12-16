/**
 * 控制台主题 Wallpaper Engine (431960) 与 agy-wallpaper-prism 联动 HTTP 路由 (src/routes/wallpaper-routes.js)
 *
 * 仅控制台管理员可访问（阻断一切 x-agent-token / x-agent-call 智能体调用），支持：
 * - 状态与 Prism 自动发现：GET /api/ui-prefs/wallpaper/status
 * - 壁纸库浏览与检索：GET /api/ui-prefs/wallpaper/library
 * - 应用/切换壁纸与播放参数：POST /api/ui-prefs/wallpaper/apply
 * - 自定义本地目录增删：POST /api/ui-prefs/wallpaper/folders
 * - 媒体流（HTTP 206 Range 零缓冲视频流 + MCP 内嵌按块直读）：GET /api/ui-prefs/wallpaper/media
 * - Web 交互壁纸沙盒自包含打包：GET /api/ui-prefs/wallpaper/web-bundle
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_WALLPAPER_PREFS,
  createWallpaperCatalogManager,
  bundleWebWallpaperHtml,
  normalizeWallpaperPrefs,
  validateCustomWallpaperFolder,
} from '../wallpaper-engine.js';

const MCP_CHUNK_RAW_BYTES = 512 * 1024; // 每块 512KB 二进制（约 683KB Base64）
const MAX_MCP_CHUNKED_VIDEO_BYTES = 36 * 1024 * 1024; // 内嵌 MCP IPC 直传上限 36MB
const MCP_WEB_BUNDLE_CHUNK_BYTES = 384 * 1024; // Web 壁纸分块 384KB UTF-8（约 512KB Base64，远离 MCP JSON-RPC 行长上限）
const MAX_MCP_WEB_BUNDLE_BYTES = 24 * 1024 * 1024; // 内嵌 MCP Web 壁纸分块上限 24MB
const WEB_BUNDLE_CACHE_MAX = 4;
const WEB_BUNDLE_CACHE_TTL_MS = 2 * 60 * 1000;

export function createWallpaperRoutes(ctx) {
  const {
    STATE_DIR,
    readJsonSafe,
    atomicWriteJson,
    log,
    explicitSteamRoots = null,
    explicitPrismDataDir = '',
    homeDir,
  } = ctx;

  const uiPrefsPath = path.join(STATE_DIR, 'ui-prefs.json');
  const catalog = createWallpaperCatalogManager({
    stateDir: STATE_DIR,
    explicitSteamRoots,
    explicitPrismDataDir,
    ...(homeDir ? { homeDir } : {}),
  });
  const webBundleCache = new Map();

  function getCachedWebBundleBuffer(item) {
    let sig = String(item.id || '');
    try {
      const st = fs.statSync(item._fs?.primaryAbs || '');
      sig += `:${st.mtimeMs}:${st.size}`;
    } catch {}
    const now = Date.now();
    const hit = webBundleCache.get(sig);
    if (hit && now - hit.at < WEB_BUNDLE_CACHE_TTL_MS) {
      webBundleCache.delete(sig);
      webBundleCache.set(sig, hit);
      return hit;
    }
    const html = bundleWebWallpaperHtml(item);
    const buf = Buffer.from(html, 'utf8');
    const entry = { at: now, html, buf };
    webBundleCache.set(sig, entry);
    while (webBundleCache.size > WEB_BUNDLE_CACHE_MAX) {
      const oldestKey = webBundleCache.keys().next().value;
      if (oldestKey === undefined) break;
      webBundleCache.delete(oldestKey);
    }
    return entry;
  }

  function readPersistedRoot() {
    if (!fs.existsSync(uiPrefsPath)) return {};
    const raw = readJsonSafe(uiPrefsPath, null);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  function readWallpaperState() {
    const root = readPersistedRoot();
    return normalizeWallpaperPrefs(root.wallpaper, DEFAULT_WALLPAPER_PREFS);
  }

  function writeWallpaperState(nextWp) {
    const root = readPersistedRoot();
    const normalized = normalizeWallpaperPrefs(nextWp, DEFAULT_WALLPAPER_PREFS);
    const updatedAt = Date.now();
    atomicWriteJson(uiPrefsPath, {
      ...root,
      wallpaper: normalized,
      updatedAt,
    });
    return { wallpaper: normalized, updatedAt };
  }

  function resolveEffectiveActiveItem(wp, prismInfo) {
    if (wp.mode === 'prism_sync') {
      return catalog.resolvePrismActiveItem(prismInfo);
    }
    if (wp.mode === 'item' && wp.itemId) {
      return catalog.getItemById(wp.itemId, { customFolders: wp.customFolders });
    }
    return null;
  }

  function inferResolvedMediaKind(item) {
    if (!item) return 'none';
    if (item.kind === 'web') return 'web';
    if (item.kind === 'slideshow') return 'slideshow';
    if (item.kind === 'video') return 'video';
    if (item.kind === 'image') return 'image';
    if (item.kind === 'scene') {
      const target = catalog.resolveMediaTarget(item, { slot: 'primary' });
      return target?.mediaKind === 'video' ? 'video' : 'image';
    }
    return 'image';
  }

  function buildStatusPayload(wp, { forceScan = false } = {}) {
    const { items, steam, prism } = catalog.scan({
      customFolders: wp.customFolders,
      force: forceScan,
    });
    const prismActiveRaw = catalog.resolvePrismActiveItem(prism);
    const activeRaw = resolveEffectiveActiveItem(wp, prism);
    const resolvedMediaKind = activeRaw ? inferResolvedMediaKind(activeRaw) : 'none';
    return {
      ok: true,
      wallpaper: wp,
      activeItem: catalog.serializePublicItem(activeRaw, prism.activeWallpaperId),
      resolvedMediaKind,
      totalItems: items.length,
      steam: {
        detected: steam.detected,
        workshopCount: steam.workshopDirs.length,
        projectDirCount: steam.projectDirs.length,
      },
      prism: {
        installed: prism.installed,
        running: prism.running,
        skinEnabled: prism.skinEnabled,
        activeWallpaperId: prism.activeWallpaperId,
        kind: prism.kind,
        fit: prism.fit,
        muted: prism.muted,
        volume: prism.volume,
        slideIntervalSec: prism.slideIntervalSec,
        activeItem: catalog.serializePublicItem(prismActiveRaw, prism.activeWallpaperId),
      },
    };
  }

  return async function handleWallpaperRoutes(req, res, url, { readBody, sendJson }) {
    if (!url.pathname.startsWith('/api/ui-prefs/wallpaper')) return false;

    if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
      sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/ui-prefs/wallpaper/status') {
      const wp = readWallpaperState();
      const forceScan = url.searchParams.get('refresh') === '1';
      sendJson(buildStatusPayload(wp, { forceScan }));
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/ui-prefs/wallpaper/library') {
      const wp = readWallpaperState();
      const forceScan = url.searchParams.get('refresh') === '1';
      const kindFilter = String(url.searchParams.get('kind') || 'all').trim().toLowerCase();
      const query = String(url.searchParams.get('q') || '').trim().toLowerCase();
      const limit = Math.max(10, Math.min(600, Number(url.searchParams.get('limit')) || 240));

      const { items, steam, prism } = catalog.scan({
        customFolders: wp.customFolders,
        force: forceScan,
      });

      const counts = { all: items.length, image: 0, video: 0, scene: 0, slideshow: 0, web: 0, prism: 0 };
      for (const it of items) {
        if (counts[it.kind] !== undefined) counts[it.kind] += 1;
        if (it.source === 'prism') counts.prism += 1;
      }

      const filtered = [];
      for (const it of items) {
        if (kindFilter && kindFilter !== 'all') {
          if (kindFilter === 'prism') {
            if (it.source !== 'prism') continue;
          } else if (it.kind !== kindFilter) {
            continue;
          }
        }
        if (query) {
          const hay = `${it.title} ${it.workshopId || ''} ${(it.tags || []).join(' ')}`.toLowerCase();
          if (!hay.includes(query)) continue;
        }
        filtered.push(catalog.serializePublicItem(it, prism.activeWallpaperId));
        if (filtered.length >= limit) break;
      }

      sendJson({
        ok: true,
        items: filtered,
        totalMatched: filtered.length,
        counts,
        customFolders: wp.customFolders,
        steam: {
          detected: steam.detected,
          workshopCount: steam.workshopDirs.length,
        },
        prism: {
          installed: prism.installed,
          running: prism.running,
          skinEnabled: prism.skinEnabled,
          activeWallpaperId: prism.activeWallpaperId,
        },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/ui-prefs/wallpaper/apply') {
      const body = await readBody();
      const prev = readWallpaperState();
      const merged = normalizeWallpaperPrefs({
        ...prev,
        ...(body && typeof body === 'object' ? body : {}),
        customFolders: prev.customFolders,
      }, prev);

      if (merged.mode === 'item') {
        if (!merged.itemId) {
          sendJson({ ok: false, error: '请选择要应用的壁纸条目' }, 400);
          return true;
        }
        const hit = catalog.getItemById(merged.itemId, { customFolders: merged.customFolders });
        if (!hit) {
          sendJson({ ok: false, error: '未找到对应的壁纸条目，请重新扫描壁纸库' }, 404);
          return true;
        }
      }

      const { wallpaper } = writeWallpaperState(merged);
      const statusOut = buildStatusPayload(wallpaper, { forceScan: false });
      log?.(`控制台：已更新动态壁纸设置 (mode=${wallpaper.mode}${wallpaper.itemId ? `, id=${wallpaper.itemId}` : ''})`);
      sendJson(statusOut);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/ui-prefs/wallpaper/folders') {
      const body = await readBody();
      const action = String(body?.action || 'add').trim().toLowerCase();
      const rawFolder = String(body?.folderPath || '').trim();
      const prev = readWallpaperState();

      if (action === 'add') {
        const check = validateCustomWallpaperFolder(rawFolder, { disallowDirs: [STATE_DIR] });
        if (!check.ok) {
          sendJson({ ok: false, error: check.error }, 400);
          return true;
        }
        const nextFolders = [...prev.customFolders];
        const normKey = process.platform === 'win32' ? check.path.toLowerCase() : check.path;
        if (!nextFolders.some((f) => (process.platform === 'win32' ? f.toLowerCase() : f) === normKey)) {
          if (nextFolders.length >= 16) {
            sendJson({ ok: false, error: '最多支持添加 16 个自定义壁纸目录' }, 400);
            return true;
          }
          nextFolders.push(check.path);
        }
        const { wallpaper } = writeWallpaperState({ ...prev, customFolders: nextFolders });
        const { items } = catalog.scan({ customFolders: wallpaper.customFolders, force: true });
        log?.(`控制台：已添加自定义壁纸目录 (${check.path})`);
        sendJson({
          ok: true,
          addedPath: check.path,
          customFolders: wallpaper.customFolders,
          totalItems: items.length,
        });
        return true;
      }

      if (action === 'remove') {
        if (!rawFolder) {
          sendJson({ ok: false, error: '请提供要移除的目录路径' }, 400);
          return true;
        }
        let targetNorm = rawFolder;
        try {
          if (fs.existsSync(rawFolder)) targetNorm = fs.realpathSync(rawFolder);
        } catch {}
        const cmp = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
        const nextFolders = prev.customFolders.filter((f) => cmp(f) !== cmp(rawFolder) && cmp(f) !== cmp(targetNorm));
        const { wallpaper } = writeWallpaperState({ ...prev, customFolders: nextFolders });
        const { items } = catalog.scan({ customFolders: wallpaper.customFolders, force: true });
        sendJson({
          ok: true,
          customFolders: wallpaper.customFolders,
          totalItems: items.length,
        });
        return true;
      }

      sendJson({ ok: false, error: `未知的目录操作: ${action}` }, 400);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/ui-prefs/wallpaper/web-bundle') {
      const wp = readWallpaperState();
      const { prism } = catalog.scan({ customFolders: wp.customFolders });
      const reqId = String(url.searchParams.get('id') || '').trim();
      const item = reqId
        ? catalog.getItemById(reqId, { customFolders: wp.customFolders })
        : resolveEffectiveActiveItem(wp, prism);
      if (!item) {
        sendJson({ ok: false, error: '未找到对应的 Web 壁纸' }, 404);
        return true;
      }
      if (item.kind !== 'web') {
        sendJson({ ok: false, error: '所选壁纸不是 Web 网页类型' }, 400);
        return true;
      }
      try {
        const wantChunked = url.searchParams.get('chunked') === '1';
        const chunkParam = url.searchParams.get('chunk');
        const bundled = getCachedWebBundleBuffer(item);
        if (wantChunked || chunkParam !== null) {
          const totalBytes = bundled.buf.length;
          if (totalBytes > MAX_MCP_WEB_BUNDLE_BYTES) {
            sendJson({
              ok: false,
              tooLargeForMcp: true,
              bytes: totalBytes,
              hasPreview: Boolean(item._fs?.previewAbs),
              error: '大体积 Web 交互壁纸 (>24MB) 在内嵌面板已自动降级为封面预览，在系统浏览器打开可完整渲染',
            });
            return true;
          }
          const totalChunks = Math.max(1, Math.ceil(totalBytes / MCP_WEB_BUNDLE_CHUNK_BYTES));
          if (chunkParam !== null) {
            const idx = Number(chunkParam);
            if (!Number.isInteger(idx) || idx < 0 || idx >= totalChunks) {
              sendJson({ ok: false, error: '无效的 Web 壁纸分块索引' }, 400);
              return true;
            }
            const offset = idx * MCP_WEB_BUNDLE_CHUNK_BYTES;
            const end = Math.min(totalBytes, offset + MCP_WEB_BUNDLE_CHUNK_BYTES);
            sendJson({
              ok: true,
              chunk: idx,
              totalChunks,
              data: bundled.buf.subarray(offset, end).toString('base64'),
            });
            return true;
          }
          sendJson({
            ok: true,
            chunked: true,
            id: item.id,
            title: item.title,
            totalChunks,
            bytes: totalBytes,
          });
          return true;
        }
        sendJson({
          ok: true,
          id: item.id,
          title: item.title,
          html: bundled.html,
        });
      } catch (err) {
        sendJson({ ok: false, error: `Web 壁纸打包失败：${err?.message || err}` }, 500, { safeError: true });
      }
      return true;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/api/ui-prefs/wallpaper/media') {
      const wp = readWallpaperState();
      const { prism } = catalog.scan({ customFolders: wp.customFolders });
      const reqId = String(url.searchParams.get('id') || '').trim();
      const slot = String(url.searchParams.get('slot') || 'primary').trim().toLowerCase();
      const slideIndex = Number(url.searchParams.get('index')) || 0;
      const item = reqId
        ? catalog.getItemById(reqId, { customFolders: wp.customFolders })
        : resolveEffectiveActiveItem(wp, prism);
      if (!item) {
        sendJson({ ok: false, error: '未找到请求的壁纸条目' }, 404);
        return true;
      }
      const target = catalog.resolveMediaTarget(item, { slot, slideIndex });
      if (!target || !target.filePath || !fs.existsSync(target.filePath)) {
        sendJson({ ok: false, error: '该壁纸没有可用的媒体文件或预览图' }, 404);
        return true;
      }
      let st;
      try { st = fs.statSync(target.filePath); } catch { st = null; }
      if (!st || !st.isFile() || st.size <= 0) {
        sendJson({ ok: false, error: '壁纸媒体文件不可读' }, 404);
        return true;
      }

      // 1. MCP 内嵌控制台按块直读传输 (?chunked=1 & ?chunk=N)
      const wantChunked = url.searchParams.get('chunked') === '1';
      const chunkParam = url.searchParams.get('chunk');
      if (wantChunked || chunkParam !== null) {
        if (st.size > MAX_MCP_CHUNKED_VIDEO_BYTES) {
          sendJson({
            ok: false,
            tooLargeForMcp: true,
            bytes: st.size,
            hasPreview: Boolean(item._fs?.previewAbs),
            error: target.mediaKind === 'video'
              ? '大体积视频壁纸 (>36MB) 在内嵌面板已自动降级为封面/透出模式，在系统浏览器打开可享 4K 零缓冲流式播放'
              : '大体积壁纸素材 (>36MB) 在内嵌面板已自动降级为封面预览，在系统浏览器打开可完整加载',
          });
          return true;
        }
        const totalChunks = Math.max(1, Math.ceil(st.size / MCP_CHUNK_RAW_BYTES));
        if (chunkParam !== null) {
          const idx = Number(chunkParam);
          if (!Number.isInteger(idx) || idx < 0 || idx >= totalChunks) {
            sendJson({ ok: false, error: '无效的分块索引' }, 400);
            return true;
          }
          const offset = idx * MCP_CHUNK_RAW_BYTES;
          const len = Math.min(MCP_CHUNK_RAW_BYTES, st.size - offset);
          const sliceBuf = Buffer.allocUnsafe(len);
          const fd = fs.openSync(target.filePath, 'r');
          try {
            fs.readSync(fd, sliceBuf, 0, len, offset);
          } finally {
            try { fs.closeSync(fd); } catch {}
          }
          sendJson({
            ok: true,
            chunk: idx,
            totalChunks,
            mimeType: target.mime,
            mediaKind: target.mediaKind,
            data: sliceBuf.toString('base64'),
          });
          return true;
        }
        sendJson({
          ok: true,
          chunked: true,
          totalChunks,
          bytes: st.size,
          mimeType: target.mime,
          mediaKind: target.mediaKind,
          title: item.title,
          ...(totalChunks === 1 && target.mediaKind === 'image'
            ? { inlineData: fs.readFileSync(target.filePath).toString('base64') }
            : {}),
        });
        return true;
      }

      // 2. 标准 HTTP / Sidecar 二进制流式传输（支持 HTTP 206 Partial Content 视频拖动与循环）
      const etag = `"wp-${st.size}-${Math.round(st.mtimeMs)}"`;
      if (req.headers['if-none-match'] === etag && !req.headers.range) {
        res.writeHead(304, { ETag: etag });
        res.end();
        return true;
      }

      const baseHeaders = {
        'Content-Type': target.mime,
        'Accept-Ranges': 'bytes',
        ETag: etag,
        'Cache-Control': slot === 'preview' ? 'private, max-age=300' : 'private, no-cache',
        'X-Content-Type-Options': 'nosniff',
      };

      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
      if (rangeHeader && /^bytes=/i.test(rangeHeader)) {
        const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
        if (!m || (!m[1] && !m[2])) {
          res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${st.size}` });
          res.end();
          return true;
        }
        let start = m[1] ? Number(m[1]) : 0;
        let end = m[2] ? Number(m[2]) : (st.size - 1);
        if (!m[1] && m[2]) {
          const suffixLen = Number(m[2]);
          start = Math.max(0, st.size - suffixLen);
          end = st.size - 1;
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= st.size || end < start) {
          res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${st.size}` });
          res.end();
          return true;
        }
        end = Math.min(end, st.size - 1);
        const chunkLen = end - start + 1;
        res.writeHead(206, {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${st.size}`,
          'Content-Length': String(chunkLen),
        });
        if (req.method === 'HEAD') {
          res.end();
          return true;
        }
        if (typeof res.on !== 'function') {
          const buf = Buffer.allocUnsafe(chunkLen);
          const fd = fs.openSync(target.filePath, 'r');
          try { fs.readSync(fd, buf, 0, chunkLen, start); } finally { try { fs.closeSync(fd); } catch {} }
          res.end(buf);
          return true;
        }
        const stream = fs.createReadStream(target.filePath, { start, end });
        stream.on('error', () => { try { res.destroy(); } catch {} });
        res.on('close', () => { try { stream.destroy(); } catch {} });
        stream.pipe(res);
        return true;
      }

      res.writeHead(200, {
        ...baseHeaders,
        'Content-Length': String(st.size),
      });
      if (req.method === 'HEAD') {
        res.end();
        return true;
      }
      if (typeof res.on !== 'function') {
        res.end(fs.readFileSync(target.filePath));
        return true;
      }
      const stream = fs.createReadStream(target.filePath);
      stream.on('error', () => { try { res.destroy(); } catch {} });
      res.on('close', () => { try { stream.destroy(); } catch {} });
      stream.pipe(res);
      return true;
    }

    sendJson({ ok: false, error: '未知的动态壁纸接口' }, 404);
    return true;
  };
}
