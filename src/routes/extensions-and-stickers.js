/**
 * 热插拔扩展与表情包批量运维 HTTP 路由模块 (src/routes/extensions-and-stickers.js)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  computeImageDHashAsync,
  findDuplicateStickers,
  importStickerBatchAsync,
  runStickerBatchAutoTag,
} from '../sticker-ops.js';
import {
  getStickerPack,
  isBuiltinStickerEntry,
  normalizeDisabledPacks,
  normalizeStickerEntry,
  nowIso,
  sanitizeStickerText,
} from '../sticker-lib.js';
import {
  installOfficialStickerPack,
  listOfficialStickerPacks,
  uninstallOfficialStickerPack,
} from '../sticker-pack-store.js';
import {
  buildOutfitExtractionPrompt,
  detectRefImageMime, MAX_REF_IMAGE_BYTES,
  generateImageViaComfyUi,
  generateImageViaOpenAiCompat,
  normalizeRefTags,
  probeLocalComfyUi,
  probeOpenAiCompatModels,
  sanitizeRefText,
  validateLocalComfyUiUrl,
} from '../ref-image-lib.js';
import { generateImageWithCodex } from '../codex-imagegen.js';

import { sendImageFile, sendChunkableImageJson, JSON_IMAGE_INLINE_MAX_BYTES } from './image-response.js';
export { sendChunkableImageJson, JSON_IMAGE_INLINE_MAX_BYTES, JSON_IMAGE_CHUNK_BYTES } from './image-response.js';

function readJsonBodyWithLimit(req, maxBytes = 20 * 1024 * 1024, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const timer = setTimeout(() => {
      finishErr(`读取请求超时 (${timeoutMs}ms)`);
      try { req.pause?.(); } catch {}
    }, timeoutMs);
    timer.unref?.();
    const cleanup = () => {
      clearTimeout(timer);
    };
    const finishErr = (msg) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(msg));
    };
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        try { req.pause?.(); } catch {}
        finishErr(`请求体过大（上限 ${Math.round(maxBytes / (1024 * 1024))}MB）`);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('JSON 请求体必须是纯对象'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new Error('JSON 请求体格式无效'));
      }
    });
    req.on('aborted', () => finishErr('请求已中止'));
    req.on('close', () => {
      if (!settled) finishErr('请求连接提前关闭');
    });
    req.on('error', (err) => finishErr(err?.message || '读取请求失败'));
  });
}

function isInsideDir(baseDir, targetPath) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function detectStickerMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return 'application/octet-stream';
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && buf.subarray(0, 6).toString('ascii') === 'GIF87a') return 'image/gif';
  if (buf.length >= 6 && buf.subarray(0, 6).toString('ascii') === 'GIF89a') return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return 'application/octet-stream';
}

function classifyStickerOrigin(entry) {
  if (isBuiltinStickerEntry(entry)) return 'builtin';
  if (entry?.source === 'qq' || !String(entry?.id || '').startsWith('local:')) return 'qq';
  return 'user';
}

function normalizeTagInput(tags) {
  const arr = Array.isArray(tags)
    ? tags
    : String(tags ?? '').split(/[,，\s]+/);
  return [...new Set(arr.map((t) => sanitizeStickerText(t, 24)).filter(Boolean))].slice(0, 20);
}

/**
 * 创建热插拔扩展与表情包运维路由处理器。
 * @param {object} ctx
 */
export function createExtensionsAndStickersRoutes(ctx) {
  const {
    extensionManager,
    extensionMarket,
    getStickerEntries,
    setStickerEntries,
    commitStickerEntries,
    syncStickerLibrary,
    scanLocalStickerEntries,
    saveStickerStoreSafe,
    readStickerImageBuffer,
    refImageStore,
    clearSelfRefShownSessions,
    USER_STICKERS_DIR,
    cfg,
    ROOT,
    readConfigObject,
    atomicWriteJson,
    extractImageImpl,
    log = () => {},
  } = ctx;

  function removeUserLocalFile(entry) {
    if (!USER_STICKERS_DIR || isBuiltinStickerEntry(entry)) return false;
    const id = String(entry?.id || '');
    if (!id.startsWith('local:')) return false;
    const rel = id.slice('local:'.length).replace(/^\/+/, '');
    const abs = path.resolve(USER_STICKERS_DIR, rel);
    if (isInsideDir(USER_STICKERS_DIR, abs) && fs.existsSync(abs)) {
      try {
        fs.unlinkSync(abs);
        return true;
      } catch {}
    }
    return false;
  }

  function persistDisabledPacks(nextList) {
    const clean = normalizeDisabledPacks(nextList);
    if (ROOT && typeof readConfigObject === 'function' && typeof atomicWriteJson === 'function') {
      const configFile = path.join(ROOT, 'config.json');
      const disk = readConfigObject(configFile);
      const nextDisk = {
        ...disk,
        socialV2: {
          ...(disk.socialV2 && typeof disk.socialV2 === 'object' ? disk.socialV2 : {}),
          sticker: {
            ...(disk.socialV2?.sticker && typeof disk.socialV2.sticker === 'object' ? disk.socialV2.sticker : {}),
            disabledPacks: clean,
          },
        },
      };
      atomicWriteJson(configFile, nextDisk);
    }
    if (cfg?.socialV2) {
      if (!cfg.socialV2.sticker || typeof cfg.socialV2.sticker !== 'object') cfg.socialV2.sticker = {};
      cfg.socialV2.sticker.disabledPacks = clean;
    }
    return clean;
  }

  function persistStickerEntriesStrict(nextEntries) {
    if (typeof commitStickerEntries === 'function') {
      commitStickerEntries(nextEntries);
      return;
    }
    if (ctx.stickerStoreWritable === false) {
      const err = new Error('表情库处于只读降级状态（启动时加载失败，未覆盖原文件），本次修改不会落盘');
      err.statusCode = 503;
      throw err;
    }
    setStickerEntries?.(nextEntries);
    saveStickerStoreSafe?.();
  }

  const installingOfficialPacks = new Set();

  return async function handleExtensionsAndStickersRoutes(req, res, url, { readBody, sendJson }) {
    const isExtRoute = url.pathname === '/api/extensions' || url.pathname.startsWith('/api/extensions/');
    const isStickerOpsRoute = url.pathname === '/api/stickers/batch-import'
      || url.pathname === '/api/stickers/dedup-scan'
      || url.pathname === '/api/stickers/auto-tag'
      || url.pathname === '/api/stickers/manage'
      || url.pathname === '/api/stickers/image'
      || url.pathname === '/api/stickers/update'
      || url.pathname === '/api/stickers/delete'
      || url.pathname === '/api/stickers/batch-action'
      || url.pathname === '/api/stickers/official-packs'
      || url.pathname === '/api/stickers/official-packs/install'
      || url.pathname === '/api/stickers/official-packs/uninstall';
    const isRefImageRoute = url.pathname === '/api/ref-images' || url.pathname.startsWith('/api/ref-images/');

    if (!isExtRoute && !isStickerOpsRoute && !isRefImageRoute) return false;

    if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
      sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
      return true;
    }

    if (isExtRoute) {
      if (!extensionManager) {
        sendJson({ ok: false, error: '扩展加载器未启用' }, 503);
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/extensions') {
        sendJson({
          ok: true,
          extensions: extensionManager.list(),
          stats: extensionManager.getStats(),
        });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/extensions/reload') {
        const list = await extensionManager.reload();
        log(`控制台：已热重载扩展目录 (${list.length} 个插件)`);
        sendJson({ ok: true, extensions: list, stats: extensionManager.getStats() });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/extensions/toggle') {
        const body = await readBody();
        const id = String(body?.id ?? '').trim();
        const enabled = body?.enabled === true;
        const res = extensionManager.setEnabled(id, enabled);
        if (!res.ok) {
          sendJson(res, 404);
          return true;
        }
        log(`控制台：扩展 ${id} 已${enabled ? '启用' : '停用'}`);
        sendJson({ ok: true, ...res, extensions: extensionManager.list(), stats: extensionManager.getStats() });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/extensions/config') {
        const body = await readBody();
        const id = String(body?.id ?? '').trim();
        if (!id) {
          sendJson({ ok: false, error: '扩展 id 不能为空' }, 400);
          return true;
        }
        const res = await extensionManager.updateConfig(id, body?.config ?? {}, {
          clearSecrets: Array.isArray(body?.clearSecrets) ? body.clearSecrets : [],
          replaceAll: body?.replaceAll === true,
        });
        if (!res.ok) {
          sendJson(res, res.status || 400);
          return true;
        }
        log(`控制台：已保存扩展 ${id} 配置`);
        sendJson({ ok: true, ...res, extensions: extensionManager.list(), stats: extensionManager.getStats() });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/extensions/action') {
        const body = await readBody();
        const id = String(body?.id ?? '').trim();
        const action = String(body?.action ?? '').trim();
        if (!id || !action) {
          sendJson({ ok: false, error: '扩展 id 与 action 不能为空' }, 400);
          return true;
        }
        const res = await extensionManager.runAction(id, action, body?.payload ?? {});
        sendJson({ ...res, extensions: extensionManager.list(), stats: extensionManager.getStats() }, res.ok ? 200 : (res.status || 400));
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/extensions/setup-guide') {
        const id = String(url.searchParams.get('id') || '').trim();
        if (!id) {
          sendJson({ ok: false, error: '扩展 id 不能为空' }, 400);
          return true;
        }
        const res = await extensionManager.getSetupGuide(id);
        sendJson(res, res.ok ? 200 : (res.status || 400));
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/extensions/test-command') {
        const body = await readBody();
        const id = String(body?.id ?? '').trim();
        const text = String(body?.text ?? '').trim();
        if (!id || !text) {
          sendJson({ ok: false, error: '扩展 id 与测试命令不能为空' }, 400);
          return true;
        }
        const res = await extensionManager.testCommand(id, text, {
          sessionKey: String(body?.sessionKey || 'console:test').trim() || 'console:test',
          userId: '0',
          senderName: '控制台测试',
        });
        sendJson({ ...res, extensions: extensionManager.list(), stats: extensionManager.getStats() }, res.ok ? 200 : (res.status || 400));
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/extensions/scaffold') {
        const body = await readBody();
        if (typeof extensionManager.createScaffold !== 'function') {
          sendJson({ ok: false, error: '当前加载器不支持脚手架创建' }, 501);
          return true;
        }
        const res = await extensionManager.createScaffold({
          id: body?.id,
          name: body?.name,
          description: body?.description,
          module: body?.module,
          author: body?.author,
        });
        if (res.ok) {
          log(`控制台：已新建扩展模板 ${res.id}（所属模块：${res.moduleLabel}）`);
        }
        sendJson(res, res.ok ? 200 : (res.status || 400));
        return true;
      }
      if (url.pathname.startsWith('/api/extensions/market/')) {
        if (!extensionMarket) {
          sendJson({ ok: false, error: '插件市场未启用' }, 503);
          return true;
        }
        if (req.method === 'GET' && url.pathname === '/api/extensions/market/list') {
          try {
            const force = url.searchParams.get('force') === '1';
            const moduleParam = String(url.searchParams.get('module') || '').trim();
            const data = await extensionMarket.list({ force, module: moduleParam });
            sendJson({
              ok: true,
              ...data,
              extensions: extensionManager.list(),
              stats: extensionManager.getStats(),
            });
          } catch (err) {
            sendJson({ ok: false, error: err?.message ?? String(err) }, 502);
          }
          return true;
        }
        if (req.method === 'GET' && url.pathname === '/api/extensions/market/progress') {
          sendJson({ ok: true, progress: extensionMarket.getProgress() });
          return true;
        }
        if (req.method === 'GET' && url.pathname === '/api/extensions/market/config') {
          sendJson({ ok: true, config: extensionMarket.getMarketConfig() });
          return true;
        }
        if (req.method === 'POST' && url.pathname === '/api/extensions/market/config') {
          const body = await readBody();
          const res = extensionMarket.updateMarketConfig({
            sourceMode: body?.sourceMode,
            registryUrl: body?.registryUrl,
          });
          sendJson(res, res.ok ? 200 : (res.status || 400));
          return true;
        }
        if (req.method === 'POST' && url.pathname === '/api/extensions/market/install') {
          const body = await readBody();
          const id = String(body?.id ?? '').trim();
          const confirmCapabilities = body?.confirmCapabilities === true;
          const res = await extensionMarket.install(id, { confirmCapabilities, approvalId: body?.approvalId });
          sendJson(
            { ...res, extensions: extensionManager.list(), stats: extensionManager.getStats() },
            res.ok || res.needConfirm ? 200 : (res.status || 400),
          );
          return true;
        }
        if (req.method === 'POST' && url.pathname === '/api/extensions/market/update-all') {
          const res = await extensionMarket.updateAll();
          sendJson(
            { ...res, extensions: extensionManager.list(), stats: extensionManager.getStats() },
            res.ok ? 200 : (res.status || 500),
          );
          return true;
        }
        if (req.method === 'POST' && url.pathname === '/api/extensions/market/remove') {
          const body = await readBody();
          const id = String(body?.id ?? '').trim();
          const purge = body?.purge === true;
          const allowLocal = body?.allowLocal === true;
          const res = await extensionMarket.remove(id, { purge, allowLocal });
          sendJson(
            { ...res, extensions: extensionManager.list(), stats: extensionManager.getStats() },
            res.ok ? 200 : (res.status || 400),
          );
          return true;
        }
        if (req.method === 'POST' && url.pathname === '/api/extensions/market/install-local') {
          try {
            const body = typeof req?.on === 'function'
              ? await readJsonBodyWithLimit(req, 30 * 1024 * 1024, 45_000)
              : await readBody();
            const res = await extensionMarket.installLocal(
              {
                zipBase64: body?.zipBase64,
                fileName: body?.fileName,
                files: body?.files,
                localPath: body?.localPath,
                remoteUrl: body?.remoteUrl,
                overrideId: body?.overrideId,
                overrideName: body?.overrideName,
                overrideModule: body?.overrideModule,
                author: body?.author,
              },
              {
                confirmCapabilities: body?.confirmCapabilities === true,
                approvalId: String(body?.approvalId || '').trim(),
                overwrite: body?.overwrite === true,
              },
            );
            sendJson(
              { ...res, extensions: extensionManager.list(), stats: extensionManager.getStats() },
              res.ok || res.needConfirm || res.needOverwrite ? 200 : (res.status || 400),
            );
          } catch (err) {
            sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
          }
          return true;
        }
        if (req.method === 'GET' && url.pathname === '/api/extensions/market/publish-config') {
          sendJson(extensionMarket.getPublishConfig());
          return true;
        }
        if (req.method === 'POST' && url.pathname === '/api/extensions/market/publish-config') {
          const body = await readBody();
          const res = extensionMarket.updatePublishConfig({
            repo: body?.repo,
            branch: body?.branch,
            githubToken: body?.githubToken,
            clearToken: body?.clearToken === true,
          });
          sendJson(res, res.ok ? 200 : (res.status || 400));
          return true;
        }
        if (req.method === 'POST' && url.pathname === '/api/extensions/market/publish-verify') {
          const body = await readBody();
          const res = await extensionMarket.verifyGithubAuth({
            githubToken: body?.githubToken,
            repo: body?.repo,
          });
          sendJson(res, res.ok ? 200 : (res.status || 400));
          return true;
        }
        if (req.method === 'POST' && url.pathname === '/api/extensions/market/publish-inspect') {
          try {
            const body = typeof req?.on === 'function'
              ? await readJsonBodyWithLimit(req, 30 * 1024 * 1024, 45_000)
              : await readBody();
            const id = String(body?.id || '').trim();
            const res = await extensionMarket.inspectForPublish(id, {
              patch: body?.patch || null,
              autoFix: body?.autoFix === true,
              persistChanges: body?.persistChanges === true,
              rawInput: body?.rawInput || null,
            });
            sendJson({
              ok: true,
              id: res.id,
              diskChanged: res.diskChanged,
              wasSingleFile: res.wasSingleFile,
              fileList: res.fileList,
              zipFileName: res.zipFileName,
              sha256: res.sha256,
              sizeBytes: res.sizeBytes,
              registryEntry: res.registryEntry,
              audit: res.audit,
              reviewMarkdown: res.reviewMarkdown,
              issueFallbackUrl: res.issueFallbackUrl,
              publishConfig: res.publishConfig,
              ...(res.diskChanged ? { extensions: extensionManager.list(), stats: extensionManager.getStats() } : {}),
            });
          } catch (err) {
            sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
          }
          return true;
        }
        if (req.method === 'POST' && url.pathname === '/api/extensions/market/export') {
          try {
            const body = typeof req?.on === 'function'
              ? await readJsonBodyWithLimit(req, 30 * 1024 * 1024, 45_000)
              : await readBody();
            const id = String(body?.id || '').trim();
            const res = await extensionMarket.exportZipPackage(id, {
              patch: body?.patch || null,
              autoFix: body?.autoFix !== false,
              persistChanges: body?.persistChanges === true,
              rawInput: body?.rawInput || null,
            });
            sendJson(res);
          } catch (err) {
            sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
          }
          return true;
        }
        if (req.method === 'POST' && url.pathname === '/api/extensions/market/publish-github') {
          try {
            const body = typeof req?.on === 'function'
              ? await readJsonBodyWithLimit(req, 30 * 1024 * 1024, 45_000)
              : await readBody();
            const id = String(body?.id || '').trim();
            const res = await extensionMarket.publishToGithub(id, {
              mode: body?.mode === 'direct' ? 'direct' : 'pr',
              patch: body?.patch || null,
              autoFix: body?.autoFix !== false,
              githubToken: body?.githubToken || '',
              rememberToken: body?.rememberToken === true,
              repo: body?.repo || '',
              branch: body?.branch || '',
              allowSameVersionOverwrite: body?.allowSameVersionOverwrite === true,
              rawInput: body?.rawInput || null,
              sourceOnlyPr: typeof body?.sourceOnlyPr === 'boolean' ? body.sourceOnlyPr : 'auto',
            });
            sendJson(
              { ...res, extensions: extensionManager.list(), stats: extensionManager.getStats() },
              res.ok ? 200 : (res.status || 400),
            );
          } catch (err) {
            sendJson({ ok: false, error: err?.message ?? String(err) }, err?.status || 500);
          }
          return true;
        }
      }
      sendJson({ ok: false, error: 'not found' }, 404);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/stickers/batch-import') {
      try {
        const body = await readJsonBodyWithLimit(req, 20 * 1024 * 1024);
        const files = Array.isArray(body?.files) ? body.files : [];
        const pack = String(body?.pack || 'custom').trim();
        const rawMaxDist = Number(body?.maxDistance);
        const maxDistance = Number.isFinite(rawMaxDist) ? rawMaxDist : 6;
        if (typeof syncStickerLibrary === 'function') {
          await syncStickerLibrary(false).catch(() => null);
        }
        const curEntries = typeof getStickerEntries === 'function' ? getStickerEntries() : [];
        const res = await importStickerBatchAsync({
          files,
          pack,
          userStickersDir: USER_STICKERS_DIR,
          existingEntries: curEntries,
          maxDistance,
        });
        if (res.imported.length > 0) {
          const nextEntries = [...curEntries];
          const seen = new Set(nextEntries.map((e) => e.id));
          for (const entry of res.imported) {
            if (!seen.has(entry.id)) {
              nextEntries.push(entry);
              seen.add(entry.id);
            }
          }
          persistStickerEntriesStrict(nextEntries);
          if (typeof syncStickerLibrary === 'function') {
            await syncStickerLibrary(true).catch(() => null);
          }
        }
        log(`控制台：批量导入表情包 pack=${res.pack}，成功 ${res.importedCount} 张，跳过 ${res.skippedCount} 张`);
        sendJson({ ok: true, ...res, total: typeof getStickerEntries === 'function' ? getStickerEntries().length : 0 });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/stickers/dedup-scan') {
      try {
        const body = await readBody();
        const dryRun = body?.dryRun !== false;
        const rawMaxDist = Number(body?.maxDistance);
        const maxDistance = Number.isFinite(rawMaxDist) ? rawMaxDist : 6;
        if (typeof syncStickerLibrary === 'function') {
          await syncStickerLibrary(false).catch(() => null);
        }
        const entries = typeof getStickerEntries === 'function' ? [...getStickerEntries()] : [];
        let hashedCount = 0;
        if (typeof readStickerImageBuffer === 'function') {
          for (const e of entries) {
            if (e.dhash && e.md5) continue;
            if (hashedCount >= 120) break;
            try {
              const media = await readStickerImageBuffer(e);
              if (media?.buffer && Buffer.isBuffer(media.buffer)) {
                if (!e.md5) e.md5 = crypto.createHash('md5').update(media.buffer).digest('hex').toUpperCase();
                if (!e.dhash) e.dhash = await computeImageDHashAsync(media.buffer);
                hashedCount += 1;
              }
            } catch {}
          }
        }
        const report = findDuplicateStickers(entries, { maxDistance });
        let removedCount = 0;
        let removedFiles = 0;
        if (!dryRun && report.totalDuplicates > 0) {
          if (ctx.stickerStoreWritable === false) {
            sendJson({ ok: false, error: '表情库处于只读降级状态（启动时加载失败，未覆盖原文件），禁止清理去重' }, 503);
            return true;
          }
          const dupIds = new Set();
          for (const g of report.groups) {
            for (const d of g.duplicates) dupIds.add(d.id);
          }
          // 耗时异步拉图后重新基于最新 getStickerEntries() 合并哈希与去重变更，避免覆盖期间新改动
          const hashById = new Map(entries.map((x) => [x.id, { md5: x.md5, dhash: x.dhash }]));
          const latest = typeof getStickerEntries === 'function' ? [...getStickerEntries()] : [...entries];
          const nextEntries = [];
          const filesToRemoveAfterCommit = [];
          for (const e of latest) {
            if (!e) continue;
            const h = hashById.get(e.id);
            const enriched = h ? { ...e, ...(h.md5 && !e.md5 ? { md5: h.md5 } : {}), ...(h.dhash && !e.dhash ? { dhash: h.dhash } : {}) } : e;
            if (dupIds.has(enriched.id)) {
              const origin = classifyStickerOrigin(enriched);
              if (origin === 'builtin' || origin === 'qq') {
                // 内置与 QQ 收藏表情无法物理删源，统一转为持久化禁用防止下次同步复活
                nextEntries.push(normalizeStickerEntry({ ...enriched, disabled: true, updatedAt: nowIso() }));
                removedCount += 1;
              } else {
                filesToRemoveAfterCommit.push(enriched);
                removedCount += 1;
              }
            } else {
              nextEntries.push(enriched);
            }
          }
          persistStickerEntriesStrict(nextEntries);
          for (const itemToRemove of filesToRemoveAfterCommit) {
            if (removeUserLocalFile(itemToRemove)) removedFiles += 1;
          }
        } else if (hashedCount > 0 && ctx.stickerStoreWritable !== false) {
          const hashById = new Map(entries.map((x) => [x.id, { md5: x.md5, dhash: x.dhash }]));
          const latest = typeof getStickerEntries === 'function' ? getStickerEntries().map((e) => {
            const h = e && hashById.get(e.id);
            return h ? { ...e, ...(h.md5 && !e.md5 ? { md5: h.md5 } : {}), ...(h.dhash && !e.dhash ? { dhash: h.dhash } : {}) } : e;
          }) : entries;
          persistStickerEntriesStrict(latest);
        }
        log(`控制台：表情包 dHash 去重扫描完成 (dryRun=${dryRun}, 重复=${report.totalDuplicates}, 清理=${removedCount})`);
        sendJson({ ok: true, dryRun, hashedCount, removedCount, removedFiles, ...report });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 500);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/stickers/auto-tag') {
      try {
        const body = await readBody();
        const limit = Math.min(100, Math.max(1, Number(body?.limit) || 30));
        if (typeof syncStickerLibrary === 'function') {
          await syncStickerLibrary(false).catch(() => null);
        }
        const entries = typeof getStickerEntries === 'function' ? getStickerEntries() : [];
        const result = await runStickerBatchAutoTag({
          entries,
          readImageBuffer: readStickerImageBuffer,
          limit,
        });
        if (result.updatedCount > 0) {
          persistStickerEntriesStrict(typeof getStickerEntries === 'function' ? getStickerEntries() : entries);
        }
        log(`控制台：表情包批量自动打标完成，补标 ${result.updatedCount}/${result.candidates} 条`);
      sendJson({ ok: true, ...result });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 500);
      }
      return true;
    }

    // ── 全量表情可视化管理接口 (Issue #9) ──────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/stickers/manage') {
      try {
        if (typeof syncStickerLibrary === 'function') {
          await syncStickerLibrary(false).catch(() => null);
        }
        const baseAll = (typeof getStickerEntries === 'function' ? getStickerEntries() : [])
          .map(normalizeStickerEntry)
          .filter(Boolean);
        // 即使全局关闭 includeBuiltinStickers，管理面板仍补全未入库的内置表情供可视化查看/微调
        const all = [...baseAll];
        const seenManageIds = new Set(all.map((x) => x.id));
        if (typeof scanLocalStickerEntries === 'function') {
          for (const b of scanLocalStickerEntries({ forceIncludeBuiltin: true }) || []) {
            const norm = normalizeStickerEntry(b);
            if (norm && !seenManageIds.has(norm.id)) {
              all.push(norm);
              seenManageIds.add(norm.id);
            }
          }
        }
        const includeBuiltin = cfg?.socialV2?.sticker?.includeBuiltinStickers !== false;
        const disabledPacks = normalizeDisabledPacks(cfg?.socialV2?.sticker?.disabledPacks);
        const disabledPackSet = new Set(disabledPacks);

        const stats = { total: all.length, enabled: 0, disabled: 0, builtin: 0, user: 0, qq: 0 };
        const packMap = new Map();
        for (const e of all) {
          const origin = classifyStickerOrigin(e);
          const packName = getStickerPack(e);
          const packOff = disabledPackSet.has(packName.toLowerCase());
          const globalOff = origin === 'builtin' && !includeBuiltin;
          const effectiveDisabled = e.disabled === true || packOff || globalOff;
          if (effectiveDisabled) stats.disabled += 1;
          else stats.enabled += 1;
          if (origin === 'builtin') stats.builtin += 1;
          else if (origin === 'user') stats.user += 1;
          else stats.qq += 1;

          const p = packMap.get(packName) || {
            name: packName,
            total: 0,
            enabled: 0,
            disabled: 0,
            builtin: 0,
            packDisabled: packOff,
          };
          p.total += 1;
          if (effectiveDisabled) p.disabled += 1;
          else p.enabled += 1;
          if (origin === 'builtin') p.builtin += 1;
          packMap.set(packName, p);
        }

        const sourceFilter = String(url.searchParams.get('source') || 'all').trim().toLowerCase();
        const packFilter = String(url.searchParams.get('pack') || 'all').trim().toLowerCase();
        const statusFilter = String(url.searchParams.get('status') || 'all').trim().toLowerCase();
        const query = String(url.searchParams.get('query') || '').trim().toLowerCase();

        const filtered = all.filter((e) => {
          const origin = classifyStickerOrigin(e);
          const packName = getStickerPack(e);
          const packOff = disabledPackSet.has(packName.toLowerCase());
          const effectiveDisabled = e.disabled === true || packOff || (origin === 'builtin' && !includeBuiltin);
          if (sourceFilter !== 'all' && origin !== sourceFilter) return false;
          if (packFilter !== 'all' && packName.toLowerCase() !== packFilter) return false;
          if (statusFilter === 'enabled' && effectiveDisabled) return false;
          if (statusFilter === 'disabled' && !effectiveDisabled) return false;
          if (query) {
            const hay = `${e.id} ${e.desc} ${e.localNote} ${e.usage} ${packName} ${(e.tags || []).join(' ')}`.toLowerCase();
            if (!hay.includes(query)) return false;
          }
          return true;
        });

        const pageSize = Math.min(120, Math.max(12, Number(url.searchParams.get('pageSize')) || 36));
        const total = filtered.length;
        const totalPages = Math.max(1, Math.ceil(total / pageSize));
        const page = Math.min(totalPages, Math.max(1, Number(url.searchParams.get('page')) || 1));
        const start = (page - 1) * pageSize;
        const items = filtered.slice(start, start + pageSize).map((e) => {
          const origin = classifyStickerOrigin(e);
          const packName = getStickerPack(e);
          const packDisabled = disabledPackSet.has(packName.toLowerCase());
          const globalDisabled = origin === 'builtin' && !includeBuiltin;
          return {
            ...e,
            origin,
            pack: packName,
            packDisabled,
            effectiveDisabled: e.disabled === true || packDisabled || globalDisabled,
          };
        });

        const packs = [...packMap.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, 'zh-Hans-CN'));
        sendJson({
          ok: true,
          items,
          total,
          page,
          pageSize,
          totalPages,
          stats,
          packs,
          disabledPacks,
          includeBuiltinStickers: cfg?.socialV2?.sticker?.includeBuiltinStickers !== false,
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 500);
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/stickers/image') {
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) {
        sendJson({ ok: false, error: '缺少 id 参数' }, 400);
        return true;
      }
      const all = typeof getStickerEntries === 'function' ? getStickerEntries() : [];
      let hit = all.find((e) => e && e.id === id);
      if (!hit && typeof scanLocalStickerEntries === 'function') {
        hit = (scanLocalStickerEntries({ forceIncludeBuiltin: true }) || []).find((e) => e && e.id === id);
      }
      if (!hit) {
        sendJson({ ok: false, error: `找不到表情 ${id}` }, 404);
        return true;
      }
      if (typeof readStickerImageBuffer !== 'function') {
        sendJson({ ok: false, error: '图片读取器未就绪' }, 503);
        return true;
      }
      try {
        const media = await readStickerImageBuffer(hit);
        const buf = media?.buffer;
        if (!Buffer.isBuffer(buf) || buf.length === 0) {
          sendJson({ ok: false, error: '图片内容为空' }, 404);
          return true;
        }
        const mime = detectStickerMime(buf);
        if (url.searchParams.get('format') === 'json') {
          sendChunkableImageJson({ url, sendJson, id, buffer: buf, mimeType: mime });
          return true;
        }
        res.writeHead(200, {
          'content-type': mime,
          'content-length': buf.length,
          'cache-control': 'private, max-age=300',
          'x-content-type-options': 'nosniff',
        });
        res.end(buf);
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 404);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/stickers/update') {
      try {
        const body = await readBody();
        const id = String(body?.id || '').trim();
        if (!id) {
          sendJson({ ok: false, error: 'id 不能为空' }, 400);
          return true;
        }
        const cur = typeof getStickerEntries === 'function' ? [...getStickerEntries()] : [];
        let idx = cur.findIndex((e) => e && e.id === id);
        if (idx < 0 && typeof scanLocalStickerEntries === 'function') {
          const fallbackBuiltin = (scanLocalStickerEntries({ forceIncludeBuiltin: true }) || []).find((e) => e && e.id === id);
          if (fallbackBuiltin) {
            cur.push(normalizeStickerEntry(fallbackBuiltin));
            idx = cur.length - 1;
          }
        }
        if (idx < 0) {
          sendJson({ ok: false, error: `找不到表情 ${id}` }, 404);
          return true;
        }
        const prev = cur[idx];
        let next;
        if (body?.resetBuiltin === true && isBuiltinStickerEntry(prev)) {
          const freshList = typeof scanLocalStickerEntries === 'function'
            ? scanLocalStickerEntries({ forceIncludeBuiltin: true })
            : [];
          const fresh = freshList.find((x) => x.id === id);
          next = normalizeStickerEntry({
            ...(fresh || prev),
            id,
            disabled: false,
            descCustomized: false,
            tagsCustomized: false,
            localNote: '',
            noteScope: 'global',
            usage: fresh?.usage || '',
            pack: fresh?.pack || getStickerPack({ id }),
            useCount: prev.useCount || 0,
            lastUsedAt: prev.lastUsedAt || 0,
            lastContext: prev.lastContext || '',
            createdAt: prev.createdAt || nowIso(),
            updatedAt: nowIso(),
          });
        } else {
          const hasDesc = body?.desc !== undefined;
          const hasTags = body?.tags !== undefined;
          const cleanDesc = hasDesc ? sanitizeStickerText(body.desc, 200) : prev.desc;
          const cleanTags = hasTags ? normalizeTagInput(body.tags) : (prev.tags || []);
          const descChanged = hasDesc && cleanDesc !== (prev.desc || '');
          const tagsChanged = hasTags && JSON.stringify(cleanTags) !== JSON.stringify(prev.tags || []);
          const explicitPublic = body?.makePublic === true || body?.visibility === 'global';
          next = normalizeStickerEntry({
            ...prev,
            ...(typeof body?.disabled === 'boolean' ? { disabled: body.disabled } : {}),
            ...(hasDesc ? { desc: cleanDesc, ...(descChanged || prev.descCustomized ? { descCustomized: true } : {}) } : {}),
            ...(body?.localNote !== undefined ? { localNote: sanitizeStickerText(body.localNote, 200) } : {}),
            ...(hasTags ? { tags: cleanTags, ...(tagsChanged || prev.tagsCustomized ? { tagsCustomized: true } : {}) } : {}),
            ...(body?.usage !== undefined ? { usage: sanitizeStickerText(body.usage, 200) } : {}),
            ...(body?.pack !== undefined ? { pack: sanitizeStickerText(body.pack, 40) || getStickerPack(prev) } : {}),
            ...(explicitPublic ? { noteScope: 'global', collectedScope: 'global' } : {}),
            updatedAt: nowIso(),
          });
        }
        if (!next) {
          sendJson({ ok: false, error: '表情条目参数无效' }, 400);
          return true;
        }
        cur[idx] = next;
        persistStickerEntriesStrict(cur);
        log(`控制台：更新表情 ${id} (disabled=${next.disabled}, pack=${next.pack})`);
        sendJson({ ok: true, sticker: next });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, err?.statusCode || 500);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/stickers/delete') {
      try {
        const body = await readBody();
        const id = String(body?.id || '').trim();
        if (!id) {
          sendJson({ ok: false, error: 'id 不能为空' }, 400);
          return true;
        }
        const cur = typeof getStickerEntries === 'function' ? [...getStickerEntries()] : [];
        const idx = cur.findIndex((e) => e && e.id === id);
        if (idx < 0) {
          sendJson({ ok: false, error: `找不到表情 ${id}` }, 404);
          return true;
        }
        const target = cur[idx];
        const origin = classifyStickerOrigin(target);
        if (origin === 'builtin' || origin === 'qq') {
          const hidden = normalizeStickerEntry({ ...target, disabled: true, updatedAt: nowIso() });
          cur[idx] = hidden;
          persistStickerEntriesStrict(cur);
          const msg = origin === 'builtin'
            ? '内置表情不可物理删源文件，已转为持久化禁用隐藏（热更新不丢失）'
            : 'QQ 收藏表情已转为持久化禁用隐藏（下次同步不会复活）';
          log(`控制台：已禁用隐藏${origin === 'builtin' ? '内置' : 'QQ 收藏'}表情 ${id}`);
          sendJson({
            ok: true,
            mode: origin === 'builtin' ? 'disabled_builtin' : 'disabled_qq',
            message: msg,
            sticker: hidden,
          });
          return true;
        }
        cur.splice(idx, 1);
        persistStickerEntriesStrict(cur);
        const removedFile = removeUserLocalFile(target);
        log(`控制台：删除表情 ${id}${removedFile ? '（已删除本地文件）' : ''}`);
        sendJson({ ok: true, mode: 'deleted', id, removedFile });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, err?.statusCode || 500);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/stickers/batch-action') {
      try {
        const body = await readBody();
        const action = String(body?.action || '').trim();
        if (action === 'togglePack') {
          const packName = sanitizeStickerText(body?.pack, 40).toLowerCase();
          if (!packName) {
            sendJson({ ok: false, error: 'pack 不能为空' }, 400);
            return true;
          }
          const curDisabled = normalizeDisabledPacks(cfg?.socialV2?.sticker?.disabledPacks);
          const nextSet = new Set(curDisabled);
          const wantEnabled = typeof body?.enabled === 'boolean' ? body.enabled : nextSet.has(packName);
          if (wantEnabled) nextSet.delete(packName);
          else nextSet.add(packName);
          const disabledPacks = persistDisabledPacks([...nextSet]);
          log(`控制台：分组 ${packName} 已${wantEnabled ? '启用' : '禁用'}`);
          sendJson({ ok: true, pack: packName, disabled: !wantEnabled, disabledPacks });
          return true;
        }

        if (ctx.stickerStoreWritable === false) {
          sendJson({ ok: false, error: '表情库处于只读降级状态（启动时加载失败，未覆盖原文件），禁止批量写表情库' }, 503);
          return true;
        }
        const ids = Array.isArray(body?.ids) ? [...new Set(body.ids.map((x) => String(x || '').trim()).filter(Boolean))] : [];
        if (ids.length === 0) {
          sendJson({ ok: false, error: '请先选择至少一条表情' }, 400);
          return true;
        }
        const idSet = new Set(ids);
        const cur = typeof getStickerEntries === 'function' ? [...getStickerEntries()] : [];
        let changedCount = 0;
        let deletedCount = 0;
        let disabledBuiltinCount = 0;
        const nextList = [];
        const filesToRemoveAfterBatchCommit = [];

        if (action === 'enable' || action === 'disable') {
          const disabledFlag = action === 'disable';
          for (const e of cur) {
            if (e && idSet.has(e.id)) {
              nextList.push(normalizeStickerEntry({ ...e, disabled: disabledFlag, updatedAt: nowIso() }));
              changedCount += 1;
            } else {
              nextList.push(e);
            }
          }
        } else if (action === 'setPack') {
          const nextPack = sanitizeStickerText(body?.pack, 40);
          if (!nextPack) {
            sendJson({ ok: false, error: '目标分组不能为空' }, 400);
            return true;
          }
          for (const e of cur) {
            if (e && idSet.has(e.id)) {
              nextList.push(normalizeStickerEntry({ ...e, pack: nextPack, updatedAt: nowIso() }));
              changedCount += 1;
            } else {
              nextList.push(e);
            }
          }
        } else if (action === 'delete') {
          for (const e of cur) {
            if (e && idSet.has(e.id)) {
              const origin = classifyStickerOrigin(e);
              if (origin === 'builtin' || origin === 'qq') {
                nextList.push(normalizeStickerEntry({ ...e, disabled: true, updatedAt: nowIso() }));
                disabledBuiltinCount += 1;
              } else {
                filesToRemoveAfterBatchCommit.push(e);
                deletedCount += 1;
              }
              changedCount += 1;
            } else {
              nextList.push(e);
            }
          }
        } else {
          sendJson({ ok: false, error: `未知批量操作: ${action}` }, 400);
          return true;
        }

        persistStickerEntriesStrict(nextList);
        for (const itemToRemove of filesToRemoveAfterBatchCommit) {
          removeUserLocalFile(itemToRemove);
        }
        log(`控制台：批量表情操作 action=${action}，处理 ${changedCount} 条（删除 ${deletedCount}，隐藏内置 ${disabledBuiltinCount}）`);
        sendJson({ ok: true, action, changedCount, deletedCount, disabledBuiltinCount });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, err?.statusCode || 500);
      }
      return true;
    }

    // ── 官方扩展表情包按需下载商店接口（独立 sticker-packs 分支 -> USER_STICKERS_DIR） ──
    if (req.method === 'GET' && url.pathname === '/api/stickers/official-packs') {
      try {
        const refreshRemote = url.searchParams.get('refresh') === '1';
        const disabledPacks = normalizeDisabledPacks(cfg?.socialV2?.sticker?.disabledPacks);
        const out = await listOfficialStickerPacks({
          userStickersDir: USER_STICKERS_DIR,
          disabledPacks,
          repo: cfg?.updater?.repo || '',
          refreshRemote,
          ...(typeof ctx.officialPackFetchImpl === 'function' ? { fetchImpl: ctx.officialPackFetchImpl } : {}),
        });
        sendJson({
          ...out,
          installing: [...installingOfficialPacks],
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, err?.statusCode || 500);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/stickers/official-packs/install') {
      const body = await readBody();
      const packId = String(body?.packId || body?.id || '').trim().toLowerCase();
      if (!packId) {
        sendJson({ ok: false, error: 'packId 不能为空' }, 400);
        return true;
      }
      if (ctx.stickerStoreWritable === false) {
        sendJson({ ok: false, error: '表情库处于只读降级状态，暂时无法安装扩展表情包' }, 503);
        return true;
      }
      if (installingOfficialPacks.has(packId)) {
        sendJson({ ok: false, error: `官方表情包「${packId}」正在下载安装中，请稍候…` }, 409);
        return true;
      }
      installingOfficialPacks.add(packId);
      try {
        const installed = await installOfficialStickerPack({
          packId,
          userStickersDir: USER_STICKERS_DIR,
          repo: cfg?.updater?.repo || '',
          ...(typeof ctx.officialPackFetchImpl === 'function' ? { fetchImpl: ctx.officialPackFetchImpl } : {}),
        });
        const curDisabled = normalizeDisabledPacks(cfg?.socialV2?.sticker?.disabledPacks);
        if (curDisabled.includes(installed.packId)) {
          persistDisabledPacks(curDisabled.filter((p) => p !== installed.packId));
        }
        if (typeof syncStickerLibrary === 'function') {
          await syncStickerLibrary(true).catch(() => null);
          saveStickerStoreSafe?.();
        } else if (typeof scanLocalStickerEntries === 'function') {
          const scanned = (scanLocalStickerEntries() || []).map(normalizeStickerEntry).filter(Boolean);
          const prev = (typeof getStickerEntries === 'function' ? getStickerEntries() : []).filter(
            (e) => e && !String(e.id || '').toLowerCase().startsWith(`local:${installed.packId}/`),
          );
          const seen = new Set(prev.map((e) => e.id));
          const merged = [...prev];
          for (const s of scanned) {
            if (!seen.has(s.id)) {
              merged.push(s);
              seen.add(s.id);
            }
          }
          persistStickerEntriesStrict(merged);
        }
        const latestCatalog = await listOfficialStickerPacks({
          userStickersDir: USER_STICKERS_DIR,
          disabledPacks: normalizeDisabledPacks(cfg?.socialV2?.sticker?.disabledPacks),
          repo: cfg?.updater?.repo || '',
          refreshRemote: false,
          ...(typeof ctx.officialPackFetchImpl === 'function' ? { fetchImpl: ctx.officialPackFetchImpl } : {}),
        });
        log(`控制台：已按需下载安装官方扩展表情包 ${installed.name} (${installed.packId}，共 ${installed.installedCount} 张)`);
        sendJson({
          ...installed,
          packs: latestCatalog.packs,
          totalStickers: typeof getStickerEntries === 'function' ? getStickerEntries().length : installed.installedCount,
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, err?.statusCode || 500);
      } finally {
        installingOfficialPacks.delete(packId);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/stickers/official-packs/uninstall') {
      try {
        const body = await readBody();
        const packId = String(body?.packId || body?.id || '').trim().toLowerCase();
        if (!packId) {
          sendJson({ ok: false, error: 'packId 不能为空' }, 400);
          return true;
        }
        if (installingOfficialPacks.has(packId)) {
          sendJson({ ok: false, error: `官方表情包「${packId}」正在安装中，请等待完成后再卸载` }, 409);
          return true;
        }
        if (ctx.stickerStoreWritable === false) {
          sendJson({ ok: false, error: '表情库处于只读降级状态，禁止卸载扩展表情包' }, 503);
          return true;
        }
        const cur = typeof getStickerEntries === 'function' ? [...getStickerEntries()] : [];
        const prefix = `local:${packId}/`;
        const nextList = cur.filter((e) => {
          if (!e) return false;
          if (isBuiltinStickerEntry(e)) return true;
          return !String(e.id || '').toLowerCase().startsWith(prefix);
        });
        // 先落盘表情索引，再物理清理扩展包目录，确保磁盘写失败时文件不丢失
        persistStickerEntriesStrict(nextList);
        const removed = uninstallOfficialStickerPack({
          packId,
          userStickersDir: USER_STICKERS_DIR,
        });
        const curDisabled = normalizeDisabledPacks(cfg?.socialV2?.sticker?.disabledPacks);
        if (curDisabled.includes(removed.packId)) {
          persistDisabledPacks(curDisabled.filter((p) => p !== removed.packId));
        }
        const latestCatalog = await listOfficialStickerPacks({
          userStickersDir: USER_STICKERS_DIR,
          disabledPacks: normalizeDisabledPacks(cfg?.socialV2?.sticker?.disabledPacks),
          repo: cfg?.updater?.repo || '',
          refreshRemote: false,
          ...(typeof ctx.officialPackFetchImpl === 'function' ? { fetchImpl: ctx.officialPackFetchImpl } : {}),
        });
        log(`控制台：已卸载官方扩展表情包 ${removed.packId}（清理 ${removed.removedCount} 张本地图片）`);
        sendJson({
          ...removed,
          entriesRemoved: cur.length - nextList.length,
          packs: latestCatalog.packs,
          totalStickers: nextList.length,
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, err?.statusCode || 500);
      }
      return true;
    }

    // ── 本地画图参考图库管理接口（仅控制台管理员） ──────────────────────
    if (isRefImageRoute) {
      if (!refImageStore) {
        sendJson({ ok: false, error: '参考图库尚未初始化' }, 503);
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/ref-images') {
        const items = refImageStore.list();
        const enabledCount = items.filter((i) => i.enabled !== false && !i.missing).length;
        sendJson({ ok: true, items, total: items.length, enabledCount });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/ref-images') {
        try {
          const body = await readJsonBodyWithLimit(req, 15 * 1024 * 1024, 30_000);
          const item = refImageStore.add({
            name: body?.name,
            category: body?.category,
            isSelf: body?.isSelf === true,
            tags: body?.tags,
            note: body?.note,
            dataBase64: body?.dataBase64,
            fileName: body?.fileName,
            priority: body?.priority,
            enabled: body?.enabled,
          });
          if (item.isSelf) clearSelfRefShownSessions?.();
          log(`控制台：新增画图参考图 [${item.name}] (${item.category}${item.isSelf ? '/主角' : ''})，标签=${item.tags.join(',') || '无'}`);
          sendJson({ ok: true, item });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/ref-images/update') {
        try {
          const body = await readBody();
          const item = refImageStore.update(body?.id, {
            name: body?.name,
            category: body?.category,
            isSelf: body?.isSelf,
            tags: body?.tags,
            note: body?.note,
            priority: body?.priority,
            enabled: body?.enabled,
          });
          if (body?.isSelf !== undefined) clearSelfRefShownSessions?.();
          log(`控制台：更新画图参考图 ${item.id} (${item.name})`);
          sendJson({ ok: true, item });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/ref-images/set-self') {
        try {
          const body = await readBody();
          const res = refImageStore.setSelf(body?.id ?? '');
          clearSelfRefShownSessions?.();
          log(res.selfId ? `控制台：已将参考图 ${res.selfId} 设为猫猫本人主设图` : '控制台：已恢复默认内置猫猫主设图');
          sendJson(res);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/ref-images/studio-config') {
        sendJson({ ok: true, config: refImageStore.getStudioConfig({ maskSecret: true }) });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/ref-images/studio-config') {
        try {
          const body = await readBody();
          const patch = body && typeof body === 'object' ? { ...body } : {};
          if (patch.provider === 'comfyui' || (patch.comfyuiBaseUrl !== undefined && String(patch.comfyuiBaseUrl).trim())) {
            patch.comfyuiBaseUrl = validateLocalComfyUiUrl(
              patch.comfyuiBaseUrl || refImageStore.getStudioConfig({ maskSecret: false }).comfyuiBaseUrl,
            );
          }
          if (patch.comfyuiWorkflowJson !== undefined && String(patch.comfyuiWorkflowJson || '').trim()) {
            let parsedWf;
            try {
              parsedWf = JSON.parse(String(patch.comfyuiWorkflowJson));
            } catch {
              throw new Error('自定义 ComfyUI 工作流 JSON 格式无效，请粘贴 ComfyUI Save (API Format) 导出的 JSON');
            }
            if (!parsedWf || typeof parsedWf !== 'object' || Array.isArray(parsedWf)) {
              throw new Error('自定义 ComfyUI 工作流 JSON 必须是节点对象');
            }
          }
          const next = refImageStore.updateStudioConfig(patch, { clearApiKey: body?.clearApiKey === true });
          clearSelfRefShownSessions?.();
          log(`控制台：已更新 AGY 生图工作室配置 (provider=${next.provider}, autoSelfRef=${next.autoSelfRefInImages}, strategy=${next.proactiveStrategy})`);
          sendJson({ ok: true, config: next });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/ref-images/comfyui-test') {
        try {
          const body = await readBody();
          const curCfg = refImageStore.getStudioConfig({ maskSecret: false });
          const targetUrl = String(body?.comfyuiBaseUrl || curCfg.comfyuiBaseUrl || '').trim();
          const probe = await probeLocalComfyUi({ baseUrl: targetUrl, timeoutMs: 5000 });
          sendJson(probe);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/ref-images/openai-models') {
        try {
          const body = await readBody();
          const curCfg = refImageStore.getStudioConfig({ maskSecret: false });
          const targetBase = String(body?.apiBaseUrl || curCfg.apiBaseUrl || '').trim();
          const targetKey = String(body?.apiKey || curCfg.apiKey || '').trim();
          const res = await probeOpenAiCompatModels({
            baseUrl: targetBase,
            apiKey: targetKey,
            timeoutMs: 12_000,
          });
          sendJson(res);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/ref-images/delete') {
        try {
          const body = await readBody();
          const r = refImageStore.remove(body?.id);
          clearSelfRefShownSessions?.();
          log(`控制台：删除画图参考图 ${r.id}`);
          sendJson(r);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 404, { safeError: true });
        }
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/ref-images/image') {
        const id = String(url.searchParams.get('id') || '').trim();
        if (!id) {
          sendJson({ ok: false, error: '缺少 id 参数' }, 400);
          return true;
        }
        try {
          if (refImageStore.resolveImageFile) {
            const file = await refImageStore.resolveImageFile(id);
            await sendImageFile({
              req, res, url, sendJson, id, path: file.path, mimeType: file.mimeType,
              maxBytes: MAX_REF_IMAGE_BYTES, detectMime: detectRefImageMime, cacheControl: 'private, max-age=300',
              asJson: url.searchParams.get('format')?.toLowerCase() === 'json',
            });
            return true;
          }
          const { buffer, mimeType } = refImageStore.readFileBuffer(id);
          if (String(url.searchParams.get('format') || '').toLowerCase() === 'json') {
            sendChunkableImageJson({ url, sendJson, id, buffer, mimeType });
            return true;
          }
          res.writeHead(200, {
            'content-type': mimeType,
            'content-length': buffer.length,
            'cache-control': 'private, max-age=300',
            'x-content-type-options': 'nosniff',
          });
          res.end(buffer);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 404, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/ref-images/test-match') {
        const body = await readBody();
        const text = String(body?.text ?? '');
        const hits = refImageStore.matchByText(text, { maxCount: 3 });
        sendJson({
          ok: true,
          items: hits.map((h) => ({
            id: h.id,
            name: h.name,
            tags: h.tags,
            matchedTags: h.matchedTags,
            note: h.note,
          })),
        });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/ref-images/extract-outfit') {
        let tempOutFile = '';
        try {
          const body = await readJsonBodyWithLimit(req, 15 * 1024 * 1024, 60_000);
          let sourceBuf = null;
          let sourceEntry = null;
          const sourceRefId = sanitizeRefText(body?.sourceRefId, 64);
          if (sourceRefId) {
            const loaded = refImageStore.readFileBuffer(sourceRefId);
            sourceBuf = loaded.buffer;
            sourceEntry = loaded.entry;
          } else {
            const rawB64 = String(body?.dataBase64 ?? '').trim();
            if (!rawB64) {
              throw new Error('请先选择参考图卡片或上传一张带人物穿搭的图片');
            }
            const stripped = rawB64.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
            const decoded = Buffer.from(stripped, 'base64');
            if (!Buffer.isBuffer(decoded) || decoded.length === 0) {
              throw new Error('仅支持有效的 PNG / JPG / WEBP 图片');
            }
            if (decoded.length > 10 * 1024 * 1024) {
              throw new Error('单张原图不能超过 10MB');
            }
            sourceBuf = decoded;
          }
          const mimeType = detectRefImageMime(sourceBuf);
          if (!mimeType) {
            throw new Error('仅支持有效的 PNG / JPG / WEBP 图片');
          }
          const referenceImages = [{ buffer: sourceBuf, mimeType }];

          const style = String(body?.style || 'flatlay').trim() || 'flatlay';
          const includeAccessories = body?.includeAccessories !== false;
          const extraHint = String(body?.extraHint || '').trim();
          const promptUsed = buildOutfitExtractionPrompt({ style, includeAccessories, extraHint });
          const studioCfg = refImageStore.getStudioConfig({ maskSecret: false });
          const outDir = ROOT
            ? path.join(ROOT, 'cat-workspace', 'outfit-extract')
            : path.join(os.tmpdir(), 'hakimi-outfit-extract');
          fs.mkdirSync(outDir, { recursive: true });

          const useComfyUi = studioCfg?.provider === 'comfyui' && Boolean(studioCfg.comfyuiBaseUrl);
          const useOpenAi = studioCfg?.provider === 'openai-compat' && Boolean(studioCfg.apiKey);
          let engineLabel = 'Codex';
          let genRes;
          if (typeof extractImageImpl === 'function') {
            engineLabel = 'Custom';
            genRes = await extractImageImpl({
              prompt: promptUsed,
              referenceImages,
              outputDir: outDir,
              shape: '3:4 portrait',
              style,
              includeAccessories,
              studioConfig: studioCfg,
            });
          } else if (useComfyUi) {
            engineLabel = '本地 ComfyUI';
            genRes = await generateImageViaComfyUi({
              baseUrl: studioCfg.comfyuiBaseUrl,
              checkpoint: studioCfg.comfyuiCheckpoint || '',
              negativePrompt: studioCfg.comfyuiNegativePrompt,
              steps: studioCfg.comfyuiSteps,
              cfg: studioCfg.comfyuiCfg,
              workflowJson: studioCfg.comfyuiWorkflowJson || '',
              prompt: promptUsed,
              referenceImages,
              shape: '3:4 portrait',
              outputDir: outDir,
              timeoutMs: 180_000,
            });
          } else if (useOpenAi) {
            engineLabel = 'OpenAI 兼容接口';
            genRes = await generateImageViaOpenAiCompat({
              baseUrl: studioCfg.apiBaseUrl,
              authToken: studioCfg.apiKey,
              model: studioCfg.model || 'gpt-image-2.6-flare',
              prompt: promptUsed,
              referenceImages,
              shape: '3:4 portrait',
              outputDir: outDir,
              timeoutMs: 160_000,
            });
          } else {
            try {
              genRes = await generateImageWithCodex({
                prompt: promptUsed,
                referenceImages,
                shape: '3:4 portrait',
                outputDir: outDir,
                timeoutMs: 135_000,
              });
            } catch (codexErr) {
              const msg = String(codexErr?.message ?? codexErr);
              if (/未检测到 OpenAI Codex CLI|codex/i.test(msg)) {
                throw new Error(`${msg}；控制台直接扒衣需使用本机 Codex CLI、OpenAI 兼容接口或本地 ComfyUI（可在上方工作室设置里切换）`);
              }
              throw codexErr;
            }
          }

          tempOutFile = String(genRes?.outputPath || '').trim();
          if (!tempOutFile || !fs.existsSync(tempOutFile)) {
            throw new Error('服饰提取未返回有效图片文件');
          }
          const outBuf = await fs.promises.readFile(tempOutFile);
          const outMime = detectRefImageMime(outBuf) || 'image/png';
          const previewDataUrl = `data:${outMime};base64,${outBuf.toString('base64')}`;

          const rawBaseName = sanitizeRefText(String(body?.fileName || '').replace(/\.[^.]+$/, ''), 36);
          const fallbackName = sourceEntry?.name
            ? `${sourceEntry.name}·套装`
            : (rawBaseName ? `${rawBaseName}·套装` : '提取服饰');
          const finalName = sanitizeRefText(body?.name, 60) || fallbackName;
          let finalTags = normalizeRefTags(body?.tags);
          if (finalTags.length === 0) {
            finalTags = normalizeRefTags([finalName, '套装', '穿搭']);
          }
          const finalNote = sanitizeRefText(body?.note, 240)
            || '仅参考这套纯白底服装的颜色、版型、纹样与配饰细节换装穿着，不参考原人物长相';
          const autoSave = body?.autoSave !== false;

          if (autoSave) {
            const savedItem = refImageStore.add({
              name: finalName,
              category: 'outfit',
              isSelf: false,
              tags: finalTags,
              note: finalNote,
              dataBase64: previewDataUrl,
              fileName: 'outfit-extracted.png',
            });
            log(`控制台：一键提取服饰入库 [${savedItem.name}] (${engineLabel})，标签=${savedItem.tags.join(',') || '无'}`);
            const omitInlinePreview = body?.omitLargeInlinePreview === true && outBuf.length > JSON_IMAGE_INLINE_MAX_BYTES;
            sendJson({
              ok: true,
              saved: true,
              item: savedItem,
              previewDataUrl: omitInlinePreview ? '' : previewDataUrl,
              previewChunkedRefId: omitInlinePreview ? savedItem.id : '',
              engineLabel,
              elapsedMs: Number(genRes?.elapsedMs) || 0,
              promptUsed,
            });
          } else {
            log(`控制台：一键提取服饰预览完成 [${finalName}] (${engineLabel})`);
            sendJson({
              ok: true,
              saved: false,
              previewDataUrl,
              suggestedName: finalName,
              suggestedTags: finalTags,
              suggestedNote: finalNote,
              engineLabel,
              elapsedMs: Number(genRes?.elapsedMs) || 0,
              promptUsed,
            });
          }
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        } finally {
          if (tempOutFile) {
            try { fs.unlinkSync(tempOutFile); } catch {}
          }
        }
        return true;
      }
      sendJson({ ok: false, error: '未知的参考图库接口' }, 404);
      return true;
    }

    return false;
  };
}
