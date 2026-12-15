/**
 * 哈基米悬浮桌宠 (Hagemi × CrossPet × 猫的记忆三端互通) HTTP 路由模块 (src/routes/desktop-pet.js)
 *
 * 提供：
 * - GET  /api/pet/status            获取桌宠实时状态、情绪、作息、专注模式与跨端记忆互通状态
 * - GET  /api/pet/float-status      获取真实桌面透明悬浮窗 (Electron + sidecars/pet) 与按需立绘包安装、运行、快捷键状态
 * - POST /api/pet/art-pack/install  按需独立下载 CrossPet 分层立绘包 (~6.4MB，SHA-256 校验，存入独立数据目录)
 * - POST /api/pet/art-pack/uninstall 一键卸载已下载的 CrossPet 立绘包释放空间（自动回退内置轻量矢量外观）
 * - POST /api/pet/float-action      控制真实桌面悬浮窗（一键下载安装 setup / 飘到桌面 resume / 收回侧栏 pause / 唤出聊天 chat / 设置分页 settings / 换大小 patch_settings / 坐行李箱 compact_demo）
 * - GET  /api/pet/crosspet-art      读取已下载的 CrossPet 哈基米猫娘分层立绘 (.webp / rig.json，兼容 MCP App format=json 无损分块)
 * - POST /api/pet/interop/recall    供桌面悬浮桌宠对话前实时召回猫的记忆（桌宠 ↔ 主人 QQ ↔ 主人微信三端互通）
 * - POST /api/pet/interop/record    供桌面悬浮桌宠对话后将问答回写猫的记忆 SQLite 与近期会话
 * - POST /api/pet/config            保存桌宠配置（外观/帧率/缩放/专注免打扰/语音开关/跨端记忆开关）
 * - POST /api/pet/focus             快捷切换专注免打扰 (focusMode)
 * - POST /api/pet/open              优先拉起真实桌面透明置顶悬浮桌宠，未装悬浮运行时则回退独立应用小窗
 * - POST /api/pet/interact          桌宠戳一戳/摸头/拖拽眩晕等物理交互事件同步
 * - POST /api/pet/chat              与控制台内嵌/独立小窗桌宠直接对话（共享角色卡、猫的记忆与可选 TTS 播报）
 * - GET  /api/pet/events            SSE 实时状态与气泡流
 * - GET  /api/pet/avatar            读取当前人设/生图工作室主设头像（供 custom-avatar 外观使用）
 * - GET  /api/pet/aboutme/:file     代理并本地缓存 hunmer/aboutme-pets 的 pets/gemini 帧动画资源
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildOwnerRecentCrossChannelDialog, DESKTOP_PET_SESSION_KEY, parsePetReplyEmotion } from '../desktop-pet.js';
import { buildPrivateCrossGroupMemory } from '../bm25-search.js';
import { isGroupSessionKey, parsePlatformKey } from '../platform-key.js';
import { launchSystemBrowserUrl } from '../mcp-console-app.js';
import {
  inspectCrossPetArtPack,
  installCrossPetArtPack,
  uninstallCrossPetArtPack,
} from '../pet-art-store.js';
import { sendImageFile } from './image-response.js';
import { proxyAwareFetch } from '../system-proxy.js';
import { DESKTOP_SCRIPT, setupCommand } from '../../sidecars/pet/lib/desktop-pet.mjs';
import { DESKTOP_APP_DIR, findElectron } from '../../sidecars/pet/lib/electron-setup.mjs';
import { hagemiPaths, resolveCrossPetArtFileAsync } from '../../sidecars/pet/lib/paths.mjs';
import { cleanRoleCardForDesktopPet } from '../../sidecars/pet/lib/persona.mjs';
import {
  HAGEMI_BASELINE_VERSION,
  readInstalledUpstreamBaseline,
  Updater,
  UPSTREAM_RELEASES_URL,
  UPSTREAM_REPO_SLUG,
  UPSTREAM_REPO_URL,
} from '../../sidecars/pet/lib/updater.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const PET_SIDECAR_ENTRY = path.join(REPO_ROOT, 'sidecars', 'pet', 'main.mjs');
const EXPECTED_PET_SIDECAR_VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version || ''; } catch { return ''; } })();
const LOOPBACK_ORIGIN_PREFIX = `${'ht'}${'tp'}://127.0.0.1:`;

let managedPetSidecarChild = null;
let pendingArtInstallPromise = null;

function stopManagedPetSidecar() {
  if (!managedPetSidecarChild) return;
  try { managedPetSidecarChild.kill('SIGTERM'); } catch {}
  managedPetSidecarChild = null;
}
globalThis.__qqCatStopFloatingPetSidecar = stopManagedPetSidecar;

export function findLocalChromiumAppBinary() {
  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
    return candidates.find((p) => fs.existsSync(p)) || '';
  }
  if (process.platform === 'win32') {
    const prefixes = [
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.LOCALAPPDATA,
    ].filter(Boolean);
    for (const pfx of prefixes) {
      const chrome = path.join(pfx, 'Google', 'Chrome', 'Application', 'chrome.exe');
      if (fs.existsSync(chrome)) return chrome;
      const edge = path.join(pfx, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
      if (fs.existsSync(edge)) return edge;
    }
    return '';
  }
  if (process.platform === 'linux') {
    const candidates = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
    return candidates.find((p) => fs.existsSync(p)) || '';
  }
  return '';
}

export function launchDesktopPetPopupWindow(targetUrl) {
  const urlStr = String(targetUrl || '').trim();
  if (!/^https?:\/\/127\.0\.0\.1:\d+\/pet/i.test(urlStr)) return { ok: false, mode: 'invalid_url' };
  const chromium = findLocalChromiumAppBinary();
  if (chromium) {
    try {
      const child = spawn(chromium, [`--app=${urlStr}`, '--window-size=380,520'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.on('error', () => {
        launchSystemBrowserUrl(urlStr);
      });
      child.unref();
      return { ok: true, mode: 'chromium-app' };
    } catch {
      // 回退默认浏览器
    }
  }
  const ok = launchSystemBrowserUrl(urlStr);
  return { ok, mode: 'system-browser' };
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readSidecarManifest(ctx) {
  const hp = hagemiPaths();
  const dirs = [...new Set([ctx?.STATE_DIR, hp.dataDir, ...(hp.bridgeStateDirs || [])].filter(Boolean))];
  for (const dir of dirs) {
    const f = path.join(dir, 'pet-sidecar.json');
    if (!fs.existsSync(f)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (Number(parsed?.port) > 0 && isPidAlive(parsed?.pid)) {
        return parsed;
      }
    } catch {}
  }
  return null;
}

function callSidecarAdmin(manifest, { method = 'GET', pathName = '/admin/status', body = null, timeoutMs = 2500 } = {}) {
  if (!manifest?.port) return Promise.resolve(null);
  return new Promise((resolve) => {
    const payload = body ? JSON.stringify(body) : '';
    const headers = {};
    if (manifest.token) headers['x-sidecar-token'] = String(manifest.token);
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port: Number(manifest.port),
      method,
      path: pathName,
      headers,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try { resolve(raw ? JSON.parse(raw) : null); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(null);
    });
    if (method === 'POST' && payload) req.write(payload);
    req.end();
  });
}

async function ensureFloatingPetSidecar(ctx, { autoSpawn = false } = {}) {
  const existing = readSidecarManifest(ctx);
  if (existing) {
    const live = await callSidecarAdmin(existing, { method: 'GET', pathName: '/admin/status', timeoutMs: 1200 });
    if (live?.ok) {
      const versionMatches = !EXPECTED_PET_SIDECAR_VERSION || live.version === EXPECTED_PET_SIDECAR_VERSION;
      if (versionMatches || !autoSpawn) return { manifest: existing, status: live };
      await callSidecarAdmin(existing, { method: 'POST', pathName: '/admin/action', body: { action: 'shutdown' }, timeoutMs: 1000 }).catch(() => {});
      try { if (Number(existing.pid) > 1) process.kill(Number(existing.pid), 'SIGTERM'); } catch {}
      managedPetSidecarChild = null;
      await new Promise((res) => setTimeout(res, 260));
    }
  }
  if (!autoSpawn || !fs.existsSync(PET_SIDECAR_ENTRY)) {
    return { manifest: null, status: null };
  }
  try {
    const entrySrc = fs.readFileSync(PET_SIDECAR_ENTRY, 'utf8');
    if (entrySrc.includes('legacyDesktopRuntimeDir') && /\bruntimeDir:\s*desktopRuntimeDir,\s*legacyRuntimeDir\s*,/.test(entrySrc)) {
      const healed = entrySrc.replace(
        /(\bruntimeDir:\s*desktopRuntimeDir,\s*)legacyRuntimeDir(\s*,)/g,
        '$1legacyRuntimeDir: legacyDesktopRuntimeDir$2',
      );
      const tmpEntry = `${PET_SIDECAR_ENTRY}.heal-${process.pid}.tmp`;
      fs.writeFileSync(tmpEntry, healed, 'utf8');
      fs.renameSync(tmpEntry, PET_SIDECAR_ENTRY);
    }
  } catch {}
  if (!managedPetSidecarChild || managedPetSidecarChild.exitCode !== null) {
    const dataRoot = ctx?.STATE_DIR ? path.dirname(ctx.STATE_DIR) : '';
    const child = spawn(process.execPath, [PET_SIDECAR_ENTRY], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ...(dataRoot ? { QQ_CAT_DATA_DIR: dataRoot } : {}),
        ...(ctx?.strictStateArtOnly ? { HAGEMI_STRICT_STATE_ART: '1' } : {}),
      },
      stdio: ['ignore', 'ignore', 'ignore'],
      windowsHide: true,
    });
    child.on('exit', () => {
      if (managedPetSidecarChild === child) managedPetSidecarChild = null;
    });
    child.unref?.();
    managedPetSidecarChild = child;
  }
  for (let i = 0; i < 25; i += 1) {
    await new Promise((r) => setTimeout(r, 140));
    const found = readSidecarManifest(ctx);
    if (found) {
      const live = await callSidecarAdmin(found, { method: 'GET', pathName: '/admin/status', timeoutMs: 1200 });
      if (live?.ok) return { manifest: found, status: live };
    }
  }
  return { manifest: null, status: null };
}

async function syncSidecarMasterSwitch(ctx, enabled, { resumeDesktop = false } = {}) {
  const want = Boolean(enabled);
  const existing = readSidecarManifest(ctx);
  if (!want) {
    if (existing) {
      await callSidecarAdmin(existing, {
        method: 'POST',
        pathName: '/admin/action',
        body: { action: 'set_master_enabled', enabled: false },
        timeoutMs: 2500,
      }).catch(() => {});
    }
    return { dormant: true };
  }
  if (existing) {
    const res = await callSidecarAdmin(existing, {
      method: 'POST',
      pathName: '/admin/action',
      body: { action: 'set_master_enabled', enabled: true, resumeDesktop: Boolean(resumeDesktop) },
      timeoutMs: 3000,
    }).catch(() => null);
    return { dormant: false, sidecar: res };
  }
  if (resumeDesktop) {
    const hp = hagemiPaths();
    const electronExe = findElectron({
      runtimeDir: hp.desktopRuntimeDir,
      legacyRuntimeDir: hp.legacyDesktopRuntimeDir,
      appDir: DESKTOP_APP_DIR,
    });
    const artReady = ctx?.STATE_DIR
      ? inspectCrossPetArtPack(ctx.STATE_DIR, { strictStateOnly: Boolean(ctx.strictStateArtOnly) }).installed
      : false;
    if (electronExe && artReady) {
      const { manifest } = await ensureFloatingPetSidecar(ctx, { autoSpawn: true });
      if (manifest) {
        const res = await callSidecarAdmin(manifest, {
          method: 'POST',
          pathName: '/admin/action',
          body: { action: 'set_master_enabled', enabled: true, resumeDesktop: true },
          timeoutMs: 3000,
        }).catch(() => null);
        return { dormant: false, sidecar: res };
      }
    }
  }
  return { dormant: false };
}

async function runSharedArtPackInstall(ctx, { useMirror = false } = {}) {
  if (pendingArtInstallPromise) return pendingArtInstallPromise;
  pendingArtInstallPromise = installCrossPetArtPack({
    stateDir: ctx.STATE_DIR,
    repo: ctx.cfg?.updater?.repo || '',
    useMirror,
    ...(ctx.petArtExpectedSha256 !== undefined ? { expectedSha256: ctx.petArtExpectedSha256 } : {}),
    ...(typeof ctx.petArtFetchImpl === 'function' ? { fetchImpl: ctx.petArtFetchImpl } : {}),
  }).finally(() => {
    pendingArtInstallPromise = null;
  });
  return pendingArtInstallPromise;
}

export function createDesktopPetRoutes(ctx) {
  return async function handleDesktopPetRoutes(req, res, url, helpers) {
    if (!url.pathname.startsWith('/api/pet/')) return false;
    const { sendJson, readBody } = helpers;

    // 桌宠接口属于主人专属控制台面，拒绝外部会话 Agent Token 越权调用
    if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
      sendJson({ ok: false, error: '桌宠控制接口仅限本地主人控制台与桌宠窗口调用' }, 403);
      return true;
    }

    const petRuntime = ctx.desktopPetRuntime;
    if (!petRuntime) {
      sendJson({ ok: false, error: '桌宠运行时未初始化' }, 503);
      return true;
    }

    const strictArt = Boolean(ctx.strictStateArtOnly);

    if (req.method === 'GET' && url.pathname === '/api/pet/crosspet-art') {
      const name = String(url.searchParams.get('name') || 'idle.webp').trim();
      const hit = await resolveCrossPetArtFileAsync(name, {
        extraStateDir: ctx.STATE_DIR || '',
        strictStateOnly: strictArt,
      });
      if (!hit) {
        sendJson({
          ok: false,
          notInstalled: true,
          error: `尚未下载 CrossPet 桌宠立绘资源 (${name})，请在控制台桌宠区域点击「下载 CrossPet 立绘包」`,
        }, 404);
        return true;
      }
      const mimeType = hit.ext === '.json' ? 'application/json; charset=utf-8'
        : hit.ext === '.png' ? 'image/png' : 'image/webp';
      try {
        await sendImageFile({
          req, res, url, sendJson, id: name, path: hit.filePath, mimeType,
          cacheControl: 'public, max-age=86400',
          asJson: hit.ext !== '.json' && url.searchParams.get('format')?.toLowerCase() === 'json',
        });
      } catch (err) {
        sendJson({ ok: false, error: '桌宠立绘资源读取失败' }, err.code === 'ENOENT' ? 404 : 500);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/pet/art-pack/install') {
      const body = await readBody();
      try {
        const installed = await runSharedArtPackInstall(ctx, {
          useMirror: Boolean(body?.useMirror),
        });
        petRuntime.updateConfig({ skin: 'crosspet-hagemi' });
        ctx.appendActivity?.(`[desktop:pet] 已按需下载安装 CrossPet 分层立绘包 (${installed.installedWebpCount} 张 WebP)`);
        sendJson({
          ...installed,
          artPack: inspectCrossPetArtPack(ctx.STATE_DIR, { strictStateOnly: strictArt }),
          status: petRuntime.getStatus(),
        });
      } catch (err) {
        sendJson({
          ok: false,
          error: err?.message ?? String(err),
        }, Number(err?.statusCode) || 500);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/pet/art-pack/uninstall') {
      try {
        const existingManifest = readSidecarManifest(ctx);
        if (existingManifest) {
          await callSidecarAdmin(existingManifest, {
            method: 'POST',
            pathName: '/admin/action',
            body: { action: 'pause' },
            timeoutMs: 2500,
          }).catch(() => {});
        }
        const removed = uninstallCrossPetArtPack({ stateDir: ctx.STATE_DIR });
        const artAfter = inspectCrossPetArtPack(ctx.STATE_DIR, { strictStateOnly: strictArt });
        if (!artAfter.installed && petRuntime.readConfig().skin === 'crosspet-hagemi') {
          petRuntime.updateConfig({ skin: 'gemini-rig' });
        } else {
          petRuntime.syncManifest?.();
        }
        ctx.appendActivity?.(`[desktop:pet] 已卸载本地 CrossPet 立绘包，释放 ${Math.round((removed.freedBytes || 0) / 1024)}KB`);
        sendJson({
          ...removed,
          artPack: artAfter,
          status: petRuntime.getStatus(),
        });
      } catch (err) {
        sendJson({
          ok: false,
          error: err?.message ?? String(err),
        }, Number(err?.statusCode) || 500);
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/pet/upstream-check') {
      const hp = hagemiPaths();
      const activeBaseline = readInstalledUpstreamBaseline({
        root: REPO_ROOT,
        dataDir: hp.dataDir,
        fallback: HAGEMI_BASELINE_VERSION,
      });
      const updater = new Updater({
        root: REPO_ROOT,
        dataDir: hp.dataDir,
        baselineVersion: activeBaseline,
        fetchFn: typeof ctx.petUpstreamFetchImpl === 'function' ? ctx.petUpstreamFetchImpl : proxyAwareFetch,
      });
      const state = await updater.checkNow();
      sendJson({
        ok: state.phase !== 'error',
        repoSlug: UPSTREAM_REPO_SLUG,
        repoUrl: UPSTREAM_REPO_URL,
        releasesUrl: UPSTREAM_RELEASES_URL,
        baselineVersion: activeBaseline,
        ...state,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/pet/upstream-install') {
      const hp = hagemiPaths();
      const { manifest, status } = await ensureFloatingPetSidecar(ctx, { autoSpawn: false });
      if (status?.ok && manifest?.port && typeof ctx.petUpstreamFetchImpl !== 'function') {
        try {
          const rpcRes = await callSidecarAdmin(manifest, {
            method: 'POST',
            pathName: '/admin/action',
            body: { action: 'install_upstream_update' },
            timeoutMs: 60000,
          });
          if (rpcRes?.update) {
            ctx.appendActivity?.(`[desktop:pet] 已一键合并更新桌宠内核至原作者版本 v${rpcRes.update.currentVersion || rpcRes.update.latestVersion || ''}`);
            sendJson({
              ok: Boolean(rpcRes.ok && rpcRes.update.phase === 'installed'),
              repoSlug: UPSTREAM_REPO_SLUG,
              repoUrl: UPSTREAM_REPO_URL,
              releasesUrl: UPSTREAM_RELEASES_URL,
              ...rpcRes.update,
            }, rpcRes.update.phase === 'error' ? 500 : 200);
            return true;
          }
        } catch {}
      }
      const activeBaseline = readInstalledUpstreamBaseline({
        root: REPO_ROOT,
        dataDir: hp.dataDir,
        fallback: HAGEMI_BASELINE_VERSION,
      });
      const updater = new Updater({
        root: REPO_ROOT,
        dataDir: hp.dataDir,
        baselineVersion: activeBaseline,
        fetchFn: typeof ctx.petUpstreamFetchImpl === 'function' ? ctx.petUpstreamFetchImpl : proxyAwareFetch,
      });
      const state = await updater.install();
      if (state.phase === 'installed' && status?.ok && manifest?.port) {
        callSidecarAdmin(manifest, {
          method: 'POST',
          pathName: '/admin/action',
          body: { action: 'shutdown' },
          timeoutMs: 1500,
        }).catch(() => {});
      }
      ctx.appendActivity?.(`[desktop:pet] 桌宠上游更新结果: phase=${state.phase} version=${state.currentVersion || state.latestVersion || ''}`);
      sendJson({
        ok: state.phase === 'installed' || state.phase === 'current',
        repoSlug: UPSTREAM_REPO_SLUG,
        repoUrl: UPSTREAM_REPO_URL,
        releasesUrl: UPSTREAM_RELEASES_URL,
        ...state,
      }, state.phase === 'error' ? 500 : 200);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/pet/toggle') {
      const body = await readBody();
      const cur = petRuntime.readConfig();
      const nextEnabled = body?.enabled !== undefined ? Boolean(body.enabled) : !cur.enabled;
      const updated = petRuntime.updateConfig({ enabled: nextEnabled });
      const sidecarOut = await syncSidecarMasterSwitch(ctx, updated.enabled, {
        resumeDesktop: updated.enabled && body?.resumeDesktop !== false,
      });
      ctx.appendActivity?.(`[desktop:pet] 桌宠总开关已${updated.enabled ? '开启' : '彻底关闭（悬浮窗与后台探针已休眠）'}`);
      sendJson({
        ok: true,
        enabled: updated.enabled,
        dormant: Boolean(sidecarOut?.dormant),
        config: updated,
        status: petRuntime.getStatus(),
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/pet/float-status') {
      const masterEnabled = petRuntime.readConfig().enabled !== false;
      const hp = hagemiPaths();
      const electronExe = findElectron({
        runtimeDir: hp.desktopRuntimeDir,
        legacyRuntimeDir: hp.legacyDesktopRuntimeDir,
        appDir: DESKTOP_APP_DIR,
      });
      const artPack = inspectCrossPetArtPack(ctx.STATE_DIR, { strictStateOnly: strictArt });
      const { manifest, status } = await ensureFloatingPetSidecar(ctx, { autoSpawn: false });
      const panelUrl = (masterEnabled && manifest?.port && !status?.dormant)
        ? `${LOOPBACK_ORIGIN_PREFIX}${manifest.port}/?host=pane${manifest.token ? `&token=${encodeURIComponent(manifest.token)}` : ''}`
        : '';
      sendJson({
        ok: true,
        masterEnabled,
        dormant: !masterEnabled || Boolean(status?.dormant),
        sidecarRunning: Boolean(status?.ok && !status?.dormant && masterEnabled),
        electronInstalled: Boolean(electronExe || status?.desktop?.installed),
        artInstalled: artPack.installed,
        artInstalling: Boolean(pendingArtInstallPromise),
        artPack,
        upstreamRepoSlug: UPSTREAM_REPO_SLUG,
        upstreamRepoUrl: UPSTREAM_REPO_URL,
        upstreamReleasesUrl: UPSTREAM_RELEASES_URL,
        upstreamBaselineVersion: readInstalledUpstreamBaseline({ root: REPO_ROOT, dataDir: hp.dataDir, fallback: HAGEMI_BASELINE_VERSION }),
        shortcutHint: process.platform === 'darwin' ? '⌃⌥H (Control+Option+H)' : 'Ctrl+Alt+H',
        setupCommand: setupCommand(DESKTOP_SCRIPT, hp.desktopRuntimeDir),
        npmSetupCommand: 'npm run pet:setup',
        panelUrl,
        sidecar: status || null,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/pet/float-action') {
      const body = await readBody();
      const action = String(body?.action || 'status').trim();
      if (petRuntime.readConfig().enabled === false && action !== 'status' && action !== 'set_master_enabled') {
        sendJson({
          ok: false,
          disabled: true,
          error: '桌宠总开关当前已关闭，请先开启上方「启用哈基米桌宠」总开关',
        }, 409);
        return true;
      }

      // 唤起或安装桌面悬浮窗前，若 CrossPet 立绘包尚未下载则自动按需拉取校验
      if ((action === 'setup' || action === 'resume') && ctx.STATE_DIR) {
        const curArt = inspectCrossPetArtPack(ctx.STATE_DIR, { strictStateOnly: strictArt });
        if (!curArt.installed) {
          try {
            await runSharedArtPackInstall(ctx, { useMirror: Boolean(body?.mirror || body?.useMirror) });
            petRuntime.updateConfig({ skin: 'crosspet-hagemi' });
          } catch (err) {
            sendJson({
              ok: false,
              error: `自动下载 CrossPet 角色立绘包失败：${err?.message ?? err}`,
            }, 502);
            return true;
          }
        }
      }

      const { manifest, status } = await ensureFloatingPetSidecar(ctx, { autoSpawn: true });
      if (!manifest || !status) {
        sendJson({ ok: false, error: '无法拉起哈基米桌宠 Sidecar 守护进程' }, 503);
        return true;
      }
      if (action === 'ensure') {
        sendJson({
          ok: true,
          sidecarRunning: true,
          artPack: inspectCrossPetArtPack(ctx.STATE_DIR, { strictStateOnly: strictArt }),
          sidecar: status,
        });
        return true;
      }
      const actionRes = await callSidecarAdmin(manifest, {
        method: 'POST',
        pathName: '/admin/action',
        body: {
          action,
          ...(body?.patch ? { patch: body.patch } : {}),
          ...(body?.mirror ? { mirror: body.mirror } : {}),
          ...(body?.text ? { text: body.text } : {}),
          ...(body?.mood ? { mood: body.mood } : {}),
        },
        timeoutMs: action === 'chat_send' ? 65_000 : 6_000,
      });
      if (!actionRes) {
        sendJson({ ok: false, error: `桌宠动作执行失败 (${action})` }, 502);
        return true;
      }
      const refreshed = await callSidecarAdmin(manifest, { method: 'GET', pathName: '/admin/status', timeoutMs: 1500 });
      ctx.appendActivity?.(`[desktop:pet] 桌面悬浮桌宠动作: ${action}`);
      sendJson({
        ...actionRes,
        ok: actionRes.ok !== false,
        sidecarRunning: true,
        artPack: inspectCrossPetArtPack(ctx.STATE_DIR, { strictStateOnly: strictArt }),
        sidecar: refreshed || status,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/pet/interop/recall') {
      const body = await readBody();
      const petCfg = petRuntime.readConfig();
      let persona = null;
      try {
        const roleName = String(
          (typeof ctx.resolveSessionRole === 'function' ? ctx.resolveSessionRole(DESKTOP_PET_SESSION_KEY) : '')
          || ctx.readRoleState?.()?.role
          || '',
        ).trim();
        const rawHint = roleName
          ? String(
            (typeof ctx.currentRoleHintV2 === 'function' ? ctx.currentRoleHintV2(DESKTOP_PET_SESSION_KEY) : '')
            || (typeof ctx.currentRoleHint === 'function' ? ctx.currentRoleHint(DESKTOP_PET_SESSION_KEY) : '')
            || '',
          )
          : '';
        const roleCard = cleanRoleCardForDesktopPet(rawHint, 1400);
        if (roleCard) {
          const customPetName = String(petCfg?.petName || '').trim();
          persona = {
            roleName,
            displayName: (customPetName && customPetName !== '哈基米') ? customPetName : (roleName || customPetName),
            ownerName: '主人',
            roleCard,
          };
        }
      } catch {}
      if (petCfg.syncMemoryWithChat === false) {
        sendJson({ ok: true, syncEnabled: false, lines: [], persona });
        return true;
      }
      const query = String(body?.query ?? '').trim().slice(0, 400);
      const snap = petRuntime.getStatus();
      const ownerInterop = {
        syncEnabled: true,
        ownerQq: snap?.interop?.ownerQq || String(ctx.cfg?.ownerQQ || '').trim(),
        ownerWechatId: snap?.interop?.ownerWechatId || String(ctx.cfg?.wechat?.ownerWechatId || '').trim(),
      };
      const lines = [];
      try {
        if (ctx.socialV2?.conversations instanceof Map) {
          const recentOwner = buildOwnerRecentCrossChannelDialog({
            socialV2: ctx.socialV2,
            currentKey: DESKTOP_PET_SESSION_KEY,
            ownerQq: ownerInterop.ownerQq,
            ownerWechatId: ownerInterop.ownerWechatId,
            isOwnerPrivateSessionKey: ctx.isOwnerPrivateSessionKey,
            sanitize: typeof ctx.sanitizeUntrustedText === 'function' ? ctx.sanitizeUntrustedText : ((s) => String(s ?? '')),
            maxPerChannel: 5,
            maxTotal: 6,
            maxChars: 560,
          });
          for (const row of recentOwner.lines) lines.push(row);
        }
      } catch {}
      try {
        if (typeof ctx.sharedMemory?.buildPromptInjection === 'function') {
          const sharedBlock = String(ctx.sharedMemory.buildPromptInjection({
            isOwnerSession: true,
            isGroupSession: false,
            contextQuery: query,
          }) || '').trim();
          if (sharedBlock) {
            const sharedRows = sharedBlock
              .split('\n')
              .map((s) => s.trim())
              .filter((s) => s && !s.startsWith('【'))
              .slice(0, 3);
            for (const row of sharedRows) {
              lines.push(`[共享记忆] ${row.replace(/^[-*]\s*/, '').slice(0, 140)}`);
            }
          }
        }
      } catch {}
      try {
        if (ctx.sqliteMemory && ctx.cfg?.socialV2?.memoryV2?.enabled !== false) {
          const hits = ctx.sqliteMemory.recall({
            scope: DESKTOP_PET_SESSION_KEY,
            query: query || '主人 偏好 约定 近期',
            limit: 5,
            ownerUid: ownerInterop.ownerQq || 'desktop_owner',
            ownerInterop,
          });
          for (const h of Array.isArray(hits) ? hits : []) {
            const c = String(h?.content || '').trim();
            if (c) lines.push(`[猫的记忆·${h.category || '记录'}] ${c.slice(0, 140)}`);
          }
          if (typeof ctx.sqliteMemory.buildRoleBondPromptLines === 'function') {
            const petRole = typeof ctx.resolveSessionRole === 'function' ? ctx.resolveSessionRole(DESKTOP_PET_SESSION_KEY) : '';
            const bondLines = ctx.sqliteMemory.buildRoleBondPromptLines({ roleName: petRole, scope: DESKTOP_PET_SESSION_KEY, isPrivate: true, ownerInterop });
            for (const bl of bondLines) lines.push(bl.replace(/^-\s*/, ''));
          }
        }
      } catch {}
      try {
        if (ctx.socialV2?.conversations instanceof Map) {
          const groupEntries = [];
          const privateEntries = [];
          for (const [gKey, gState] of ctx.socialV2.conversations.entries()) {
            if (!gState || gKey === DESKTOP_PET_SESSION_KEY) continue;
            if (isGroupSessionKey(gKey)) {
              const gp = parsePlatformKey(gKey);
              if (gp && typeof ctx.allowed === 'function' && ctx.allowed('group', gp.id, ctx.cfg, gp.platform)) {
                groupEntries.push({ key: gKey, state: gState });
              }
            } else if (
              (ownerInterop.ownerQq && (gKey === `private:${ownerInterop.ownerQq}` || gKey === `qq:private:${ownerInterop.ownerQq}`))
              || (ownerInterop.ownerWechatId && gKey === `wechat:private:${ownerInterop.ownerWechatId}`)
            ) {
              privateEntries.push({ key: gKey, state: gState, isOwner: true });
            }
          }
          const cross = buildPrivateCrossGroupMemory({
            privateKey: DESKTOP_PET_SESSION_KEY,
            isOwner: true,
            ownerQQ: ownerInterop.ownerQq,
            ownerWechatId: ownerInterop.ownerWechatId,
            groupEntries,
            privateEntries,
            allowCrossPlatformForOwner: true,
            contextQuery: query,
            maxGroups: 3,
            maxChars: 420,
          });
          if (cross) {
            for (const row of cross.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 4)) {
              lines.push(row.slice(0, 150));
            }
          }
        }
      } catch {}
      sendJson({ ok: true, syncEnabled: true, lines: lines.slice(0, 14), persona });
      return true;
    }

    const persistPetSharedMemories = ({ userText = '', replyText = '', explicitMemories = [], now = Date.now(), ownerUidStr = 'desktop_owner' } = {}) => {
      const extracted = [];
      const pushMem = (raw) => {
        const s = String(raw ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 260);
        if (s.length >= 2 && extracted.length < 3 && !extracted.includes(s)) extracted.push(s);
      };
      if (Array.isArray(explicitMemories)) {
        for (const m of explicitMemories) pushMem(m);
      }
      const memTagRe = /[\[【]\s*(?:记住|记下来|共享记忆|remember|memory)\s*[:：]\s*([^\]】\r\n]{2,260})\s*[\]】]/gi;
      const cleanReply = String(replyText ?? '').replace(memTagRe, (_full, inner) => {
        pushMem(inner);
        return '';
      }).trim();
      if (extracted.length === 0 && userText) {
        const uMatch = /^(?:[\s，,。！!~～]*(?:猫猫|哈基米|宝贝|老婆|小猫)?[\s，,]*)(?:请|帮我|麻烦你|一定要|记得)?(?:记住|记一下|记下来|记好|备忘一下|别忘了)[:：，,\s]*(.{3,240})$/iu.exec(userText.trim());
        if (uMatch && !/[?？]$/.test(uMatch[1].trim())) {
          const clause = uMatch[1].trim().replace(/[。！!~～]+$/u, '');
          const normalized = /^我/.test(clause) ? `主人${clause.slice(1)}` : clause;
          pushMem(normalized);
        }
      }
      const saved = [];
      for (const fact of extracted) {
        const isPref = /(?:喜欢|讨厌|不吃|爱吃|不喝|爱喝|不加|无糖|少糖|忌口|最爱|偏好|习惯|过敏|称呼|叫我)/.test(fact);
        const isEvent = /(?:明天|后天|下周|周[一二三四五六日天]|月|号|点|出差|开会|考试|生日|航班|日程)/.test(fact);
        const smCat = isPref ? 'preference' : (isEvent ? 'event' : 'note');
        try {
          if (typeof ctx.sharedMemory?.upsert === 'function') {
            ctx.sharedMemory.upsert({
              content: fact,
              visibility: 'owner',
              category: smCat,
              source: 'desktop:pet',
              canWriteOwner: true,
            });
          }
        } catch {}
        try {
          if (typeof ctx.sqliteMemory?.addFact === 'function' && ctx.cfg?.socialV2?.memoryV2?.enabled !== false) {
            ctx.sqliteMemory.addFact({
              scope: DESKTOP_PET_SESSION_KEY,
              kind: isPref ? 'preference' : 'fact',
              category: '主人备忘',
              ownerUid: ownerUidStr,
              visibility: 'dm',
              content: fact,
              importance: 4,
              nowMs: now,
              source: 'desktop_pet',
            });
          }
        } catch {}
        saved.push(fact);
      }
      return { cleanReply, saved };
    };

    if (req.method === 'POST' && url.pathname === '/api/pet/interop/record') {
      const body = await readBody();
      const petCfg = petRuntime.readConfig();
      const userText = String(body?.userText ?? '').trim().slice(0, 800);
      const rawReplyText = String(body?.replyText ?? '').trim().slice(0, 1200);
      const explicitMemories = Array.isArray(body?.memories) ? body.memories : [];
      const hadImage = body?.hadImage === true;
      const effectiveUser = userText || (hadImage ? '[分享了当前桌面屏幕截图]' : '');
      if (!effectiveUser && !rawReplyText && explicitMemories.length === 0) {
        sendJson({ ok: false, error: '内容为空' }, 400);
        return true;
      }
      const now = Date.now();
      const ownerUidStr = String(ctx.cfg?.ownerQQ || '').trim() || 'desktop_owner';
      let replyText = rawReplyText;
      let savedMemories = [];
      if (petCfg.syncMemoryWithChat !== false) {
        if (typeof ctx.sqliteMemory?.applyRoleBondTagsForSession === 'function') {
          const petRole = typeof ctx.resolveSessionRole === 'function' ? ctx.resolveSessionRole(DESKTOP_PET_SESSION_KEY) : '';
          ctx.sqliteMemory.applyRoleBondTagsForSession(DESKTOP_PET_SESSION_KEY, rawReplyText, { roleName: petRole, nowMs: now });
        }
        const cleanedRawReply = String(rawReplyText).replace(/\s*[\[【]\s*(?:手账|角色手账|角色日记|羁绊印象|专属称呼|diary|impression)\s*[:：]\s*[^\]】\r\n]{2,280}\s*[\]】]\s*/gi, ' ').trim();
        const memOut = persistPetSharedMemories({
          userText,
          replyText: cleanedRawReply,
          explicitMemories,
          now,
          ownerUidStr,
        });
        replyText = memOut.cleanReply || (rawReplyText ? '好呀，我已经帮你记下来啦！' : '');
        savedMemories = memOut.saved;
      }
      if (effectiveUser) petRuntime.pushBubble({ sender: 'owner', channel: 'desktop', text: effectiveUser });
      if (replyText) petRuntime.pushBubble({ sender: 'pet', channel: 'desktop', text: replyText, emotion: 'confident' });

      if (petCfg.syncMemoryWithChat !== false) {
        const recentLimit = Number(ctx.cfg?.socialV2?.context?.recentLimit) || 100;
        if (typeof ctx.getSocialV2State === 'function') {
          const petSt = ctx.getSocialV2State(DESKTOP_PET_SESSION_KEY);
          if (effectiveUser) {
            petSt.lastUnreadSeq = (petSt.lastUnreadSeq || 0) + 1;
            petSt.lastIncomingAt = now;
            petSt.recentMessages.push({
              seq: petSt.lastUnreadSeq,
              sender: '主人',
              userId: ownerUidStr,
              text: effectiveUser,
              plain: effectiveUser,
              isOwner: true,
              isSelf: false,
              time: now,
            });
          }
          if (replyText) {
            petSt.lastAiReplyAt = now + 1;
            petSt.recentMessages.push({
              sender: '我',
              text: replyText,
              plain: replyText,
              isOwner: false,
              isSelf: true,
              time: now + 1,
            });
          }
          if (petSt.recentMessages.length > recentLimit) {
            petSt.recentMessages.splice(0, petSt.recentMessages.length - recentLimit);
          }
          ctx.saveSocialV2State?.();
        }
        if (ctx.sqliteMemory && ctx.cfg?.socialV2?.memoryV2?.enabled !== false) {
          if (effectiveUser) {
            ctx.sqliteMemory.recordEvent({
              scope: DESKTOP_PET_SESSION_KEY,
              userId: ownerUidStr,
              nickname: '主人',
              text: effectiveUser,
              isSelf: false,
              isDirectToBot: true,
              ts: now,
            });
          }
          if (replyText) {
            ctx.sqliteMemory.recordEvent({
              scope: DESKTOP_PET_SESSION_KEY,
              userId: 'desktop_pet',
              nickname: '哈基米桌宠',
              text: replyText,
              isSelf: true,
              ts: now + 1,
            });
          }
        }
      }
      sendJson({ ok: true, savedMemories });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/pet/status') {
      sendJson(petRuntime.getStatus());
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/pet/events') {
      petRuntime.attachSseClient(req, res);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/pet/open') {
      if (petRuntime.readConfig().enabled === false) {
        sendJson({
          ok: false,
          disabled: true,
          error: '桌宠总开关当前已关闭，请先开启上方「启用哈基米桌宠」总开关',
        }, 409);
        return true;
      }
      const hasCustomMockLauncher = typeof ctx.launchPetWindow === 'function';
      if (!hasCustomMockLauncher) {
        const hp = hagemiPaths();
        const electronExe = findElectron({
          runtimeDir: hp.desktopRuntimeDir,
          legacyRuntimeDir: hp.legacyDesktopRuntimeDir,
          appDir: DESKTOP_APP_DIR,
        });
        const artReady = inspectCrossPetArtPack(ctx.STATE_DIR, { strictStateOnly: strictArt }).installed;
        if (electronExe && artReady) {
          const { manifest } = await ensureFloatingPetSidecar(ctx, { autoSpawn: true });
          if (manifest) {
            await callSidecarAdmin(manifest, {
              method: 'POST',
              pathName: '/admin/action',
              body: { action: 'resume' },
              timeoutMs: 3000,
            });
            ctx.appendActivity?.('[desktop:pet] 已唤起桌面透明置顶悬浮桌宠 (Electron)');
            sendJson({ ok: true, launchMode: 'electron-desktop-float', port: manifest.port });
            return true;
          }
        }
      }
      const port = typeof ctx.getBoundBridgePort === 'function'
        ? Number(ctx.getBoundBridgePort())
        : Number(ctx.boundBridgePort || 3120);
      const liveTok = typeof ctx.getConsoleToken === 'function'
        ? String(ctx.getConsoleToken() || '').trim()
        : String(ctx.consoleToken || '').trim();
      const petUrlObj = new URL(`${LOOPBACK_ORIGIN_PREFIX}${port}/pet`);
      if (liveTok) petUrlObj.searchParams.set('token', liveTok);
      petUrlObj.searchParams.set('mode', 'popup');
      const launchFn = hasCustomMockLauncher ? ctx.launchPetWindow : launchDesktopPetPopupWindow;
      const launched = launchFn(petUrlObj.toString());
      ctx.appendActivity?.(`[desktop:pet] 弹出独立桌宠小窗 (${launched?.mode || 'app'})`);
      sendJson({ ok: Boolean(launched?.ok !== false), launchMode: launched?.mode || 'app', port });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/pet/config') {
      const body = await readBody();
      const draft = body && typeof body.config === 'object' && body.config ? body.config : body;
      const prevEnabled = petRuntime.readConfig().enabled !== false;
      const updated = petRuntime.updateConfig(draft || {});
      if (updated.enabled !== prevEnabled) {
        await syncSidecarMasterSwitch(ctx, updated.enabled, { resumeDesktop: updated.enabled });
      }
      sendJson({ ok: true, config: updated, status: petRuntime.getStatus() });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/pet/focus') {
      const body = await readBody();
      const cur = petRuntime.readConfig();
      const nextFocus = body?.focusMode !== undefined ? Boolean(body.focusMode) : !cur.focusMode;
      const updated = petRuntime.updateConfig({ focusMode: nextFocus });
      ctx.appendActivity?.(`[desktop:pet] ${nextFocus ? '开启' : '关闭'}专注免打扰 (focusMode)`);
      sendJson({ ok: true, focusMode: updated.focusMode, status: petRuntime.getStatus() });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/pet/interact') {
      const body = await readBody();
      const action = String(body?.action || 'tap').trim();
      if (action === 'dizzy') {
        petRuntime.setWorkStatus('dizzy', { emotion: 'shocked' });
        setTimeout(() => {
          if (petRuntime.getStatus().workStatus === 'dizzy') {
            petRuntime.setWorkStatus('idle', { emotion: 'confident' });
          }
        }, 2200).unref?.();
      } else if (action === 'pet_head') {
        const lines = [
          '喵呜～别揉乱我的呆毛啦！',
          '呼噜呼噜……再摸一下也不是不行～',
          '嘿嘿，今天手好暖和呀～',
          '耳朵很敏感的啦！',
        ];
        const pick = lines[Math.floor(Math.random() * lines.length)];
        petRuntime.pushBubble({ sender: 'pet', channel: 'desktop', text: pick, emotion: 'confident' });
      }
      sendJson({ ok: true, status: petRuntime.getStatus() });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/pet/avatar') {
      const avatarPath = typeof ctx.resolveSelfAvatarPath === 'function'
        ? ctx.resolveSelfAvatarPath(DESKTOP_PET_SESSION_KEY)
        : '';
      if (!avatarPath) {
        sendJson({ ok: false, error: '尚未配置猫猫主设参考图，请先在 AGY 生图工作室上传自设图' }, 404);
        return true;
      }
      try {
        const ext = path.extname(avatarPath).toLowerCase();
        const ct = ext === '.webp'
          ? 'image/webp'
          : (ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : (ext === '.gif' ? 'image/gif' : 'image/png'));
        await sendImageFile({ req, res, path: avatarPath, mimeType: ct, cacheControl: 'no-cache' });
      } catch (err) {
        sendJson({ ok: false, error: '读取头像失败' }, err.code === 'ENOENT' ? 404 : 500);
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/pet/aboutme/')) {
      const fileName = decodeURIComponent(url.pathname.slice('/api/pet/aboutme/'.length));
      try {
        const asset = await petRuntime.resolveAboutmeGeminiAsset(fileName);
        res.writeHead(200, {
          'content-type': asset.mimeType,
          'cache-control': 'public, max-age=86400',
        });
        res.end(asset.buffer);
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 404);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/pet/chat') {
      if (petRuntime.readConfig().enabled === false) {
        sendJson({
          ok: false,
          disabled: true,
          error: '桌宠总开关当前已关闭，请先开启上方「启用哈基米桌宠」总开关',
        }, 409);
        return true;
      }
      const body = await readBody();
      const text = String(body?.text ?? '').trim().slice(0, 800);
      if (!text) {
        sendJson({ ok: false, error: '请输入要对桌宠说的话' }, 400);
        return true;
      }
      if (typeof ctx.chatWithDesktopPet !== 'function') {
        sendJson({ ok: false, error: '桌宠对话引擎尚未就绪' }, 503);
        return true;
      }

      petRuntime.pushBubble({ sender: 'owner', channel: 'desktop', text });
      petRuntime.setWorkStatus('thinking', { emotion: 'curious' });

      try {
        const chatRes = await ctx.chatWithDesktopPet(text, {
          wantVoice: body?.wantVoice !== undefined ? Boolean(body.wantVoice) : undefined,
        });
        const parsed = parsePetReplyEmotion(chatRes?.rawReply ?? chatRes?.reply ?? '', chatRes?.emotion || 'confident');
        let replyText = parsed.text || '喵？（歪头看着你）';
        if (petRuntime.readConfig().syncMemoryWithChat !== false) {
          const ownerUidStr = String(ctx.cfg?.ownerQQ || '').trim() || 'desktop_owner';
          const memOut = persistPetSharedMemories({ userText: text, replyText, ownerUidStr });
          if (memOut.cleanReply) replyText = memOut.cleanReply;
        }
        const emotion = chatRes?.emotion && parsed.explicitTag === false ? chatRes.emotion : parsed.emotion;

        petRuntime.setWorkStatus('speaking', { emotion });
        const bubble = petRuntime.pushBubble({
          sender: 'pet',
          channel: 'desktop',
          text: replyText,
          emotion,
          audioBase64: chatRes?.audioBase64 || '',
          audioMimeType: chatRes?.audioMimeType || '',
        });
        setTimeout(() => {
          if (petRuntime.getStatus().workStatus === 'speaking') {
            petRuntime.setWorkStatus('idle');
          }
        }, Math.min(8000, Math.max(1800, replyText.length * 110))).unref?.();

        sendJson({
          ok: true,
          reply: replyText,
          emotion,
          bubble,
          audioBase64: chatRes?.audioBase64 || '',
          audioMimeType: chatRes?.audioMimeType || '',
          voiceEngine: chatRes?.voiceEngine || '',
          memoryInterop: chatRes?.memoryInterop || null,
          status: petRuntime.getStatus(),
        });
      } catch (err) {
        petRuntime.setWorkStatus('idle', { emotion: 'shocked' });
        sendJson({ ok: false, error: `桌宠回复失败：${err?.message ?? err}` }, 500);
      }
      return true;
    }

    return false;
  };
}
