#!/usr/bin/env node
import { readConsoleHtmlCached } from './console-template-assembler.js';
import { compactCssPreservingStrings, compactHtmlPreservingBlocks, compactJsPreservingTemplates } from './mcp-console-compactor.js';
import { assembleConsoleTemplate } from './console-template-assembler.js';
/**
 * Antigravity QQ 猫猫官方 MCP App 控制台服务 (src/mcp-console-app.js)
 *
 * 为所有安装本插件的用户提供「100% 永远打得开」的客户端一等公民 UI 入口：
 * 1. Global 全屏入口 (`type: "global"`)：直接常驻在客户端最左侧主导航栏，点击即全屏打开控制台，
 *    完全绕过聊天会话的 WebContentsView 历史恢复池，跨重启、超长旧会话均 100% 秒开；
 * 2. Aux Pane 入口 (`type: "aux_pane"`)：出现在所有会话右侧面板的 "+" 菜单中，也支持在对话里调用
 *    `open_qq_cat_console` 直接唤起；
 * 3. 纯 JSON-RPC 代理 (`qq_cat_api_proxy`, `visibility: ["app"]`)：前端所有 API 请求通过 MCP postMessage
 *    直达本服务再转发本地桥接，零动态端口漂移、零 CORS/CSP 阻碍；若桥接尚未运行会自动在后台拉起守护进程；
 * 4. 零群聊越权风险：本服务 (`agy-hakimipara_console`) 不在猫猫沙箱 `guard-hook.mjs` 白名单中，
 *    QQ 群聊会话被物理阻断，绝无越权访问管理接口的可能。
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { CODE_ROOT, ensureRuntimeInitialized, resolveDataDir, resolveNodeRuntimeExecutable } from './runtime-paths.js';
import {
  claimBridgeOwner,
  computeBridgeCodeFingerprint,
  evaluateMcpBootBridgeAction,
  isVerifiedBridgeLockPid,
  probeBridgeVersionInfo,
  readLiveSidecarGuardian,
  recycleRunningBridge,
} from './bridge-lifecycle.js';

const require = createRequire(import.meta.url);
export const MAX_MCP_PROXY_FRAME_BYTES = 3 * 1024 * 1024;

export function guardMcpProxyToolPayload(res, maxBytes = MAX_MCP_PROXY_FRAME_BYTES) {
  const serialized = JSON.stringify(res);
  const byteLen = Buffer.byteLength(serialized, 'utf8');
  if (byteLen > maxBytes) {
    const tooLargeRes = {
      ok: false,
      status: 413,
      json: {
        ok: false,
        tooLargeForMcp: true,
        bytes: byteLen,
        maxBytes,
        error: `返回体 (${(byteLen / (1024 * 1024)).toFixed(1)} MB) 超过客户端内嵌 MCP 通道安全上限，已拦截防断连；请改用分块传输或在系统浏览器打开控制台`,
      },
    };
    const safeText = JSON.stringify(tooLargeRes);
    return {
      content: [{ type: 'text', text: safeText }],
      structuredContent: tooLargeRes,
    };
  }
  return {
    content: [{
      type: 'text',
      text: serialized.length > 65536
        ? JSON.stringify({ ok: Boolean(res?.ok), status: res?.status ?? 200, _via: 'structuredContent' })
        : serialized,
    }],
    structuredContent: res,
  };
}
const SELF_MODULE_PATH = fileURLToPath(import.meta.url);
const IS_HOT_IMPORT = import.meta.url.includes('?');
const IS_MAIN_CONSOLE_MCP = Boolean(
  process.argv[1]
  && !IS_HOT_IMPORT
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href,
);
export const CONSOLE_APP_URI = 'ui://qq-cat/console.html';
export const STABLE_HAKIMI_APP_URI = 'ui://hakimipara/console.html';
if (!IS_HOT_IMPORT) {
  ensureRuntimeInitialized(resolveDataDir());
}

let cachedExtAppsIife = null;
let spawnInFlight = null;
let initialMcpBootReconciled = false;
let hasClaimedCurrentBridge = false;
let activeRpcCount = 0;
let lastRpcActivityAt = Date.now();

function withTrackedRpc(fn) {
  return async (...args) => {
    activeRpcCount += 1;
    lastRpcActivityAt = Date.now();
    try {
      return await fn(...args);
    } finally {
      activeRpcCount = Math.max(0, activeRpcCount - 1);
      lastRpcActivityAt = Date.now();
    }
  };
}

let fpCacheKey = '';
let fpCacheVal = { version: '', selfSha: '' };

export function readConsoleDiskFingerprint(codeRoot = CODE_ROOT) {
  const pkgPath = path.join(codeRoot, 'package.json');
  const selfPath = path.join(codeRoot, 'src', 'mcp-console-app.js');
  if (codeRoot === CODE_ROOT) {
    try {
      const ps = fs.statSync(pkgPath);
      const ss = fs.statSync(selfPath);
      const statKey = `${ps.mtimeMs}:${ps.size}|${ss.mtimeMs}:${ss.size}`;
      if (statKey === fpCacheKey && fpCacheVal.version && fpCacheVal.selfSha) {
        return fpCacheVal;
      }
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const version = String(pkg?.version || '').trim();
      const selfSha = crypto.createHash('sha256').update(fs.readFileSync(selfPath)).digest('hex').slice(0, 12);
      if (version && selfSha) {
        fpCacheKey = statKey;
        fpCacheVal = { version, selfSha };
      }
      return { version, selfSha };
    } catch {}
  }
  let version = '';
  let selfSha = '';
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    version = String(pkg?.version || '').trim();
  } catch {}
  try {
    selfSha = crypto.createHash('sha256').update(fs.readFileSync(selfPath)).digest('hex').slice(0, 12);
  } catch {}
  return { version, selfSha };
}

const BOOT_DISK_FINGERPRINT = readConsoleDiskFingerprint(CODE_ROOT);
let hotDelegatedSha = '';
let hotDelegatedPromise = null;

async function loadHotDiskSelfModule() {
  if (IS_HOT_IMPORT) return null;
  const cur = readConsoleDiskFingerprint(CODE_ROOT);
  if (!cur.version || !cur.selfSha || cur.selfSha === BOOT_DISK_FINGERPRINT.selfSha) {
    return null;
  }
  if (hotDelegatedPromise && hotDelegatedSha === cur.selfSha) {
    return hotDelegatedPromise;
  }
  hotDelegatedSha = cur.selfSha;
  const hotUrl = `${pathToFileURL(SELF_MODULE_PATH).href}?hot=${cur.selfSha}`;
  hotDelegatedPromise = import(hotUrl).catch((err) => {
    if (hotDelegatedSha === cur.selfSha) {
      hotDelegatedSha = '';
      hotDelegatedPromise = null;
    }
    throw err;
  });
  return hotDelegatedPromise;
}

export async function buildLatestMcpConsoleHtml() {
  try {
    const hotMod = await loadHotDiskSelfModule();
    if (hotMod && typeof hotMod.buildMcpConsoleHtml === 'function') {
      return hotMod.buildMcpConsoleHtml();
    }
  } catch {}
  return buildMcpConsoleHtml();
}

export function createConsoleDriftWatchdog({
  bootFingerprint = BOOT_DISK_FINGERPRINT,
  readFingerprint = () => readConsoleDiskFingerprint(CODE_ROOT),
  getActiveCount = () => activeRpcCount,
  getLastActivityAt = () => lastRpcActivityAt,
  nowFn = () => Date.now(),
  idleGraceMs = 12_000,
  minSettleTicks = 2,
  onRecycle = async () => {},
} = {}) {
  let stableKey = '';
  let stableTicks = 0;
  let recycled = false;
  return {
    async check() {
      if (recycled) return { action: 'already_recycled', driftKey: stableKey };
      const cur = readFingerprint() || {};
      if (!cur.version || !cur.selfSha) {
        return { action: 'incomplete_disk' };
      }
      const verChanged = Boolean(bootFingerprint?.version) && cur.version !== bootFingerprint.version;
      const shaChanged = Boolean(bootFingerprint?.selfSha) && cur.selfSha !== bootFingerprint.selfSha;
      if (!verChanged && !shaChanged) {
        stableKey = '';
        stableTicks = 0;
        return { action: 'none' };
      }
      const key = `${cur.version}:${cur.selfSha}`;
      if (key === stableKey) {
        stableTicks += 1;
      } else {
        stableKey = key;
        stableTicks = 1;
      }
      if (stableTicks < minSettleTicks) {
        return { action: 'settling', driftKey: key, ticks: stableTicks };
      }
      const busy = Number(getActiveCount()) > 0;
      const idleMs = Math.max(0, Number(nowFn()) - Number(getLastActivityAt()));
      if (busy || idleMs < idleGraceMs) {
        return { action: 'deferred_active', driftKey: key, busy, idleMs };
      }
      recycled = true;
      await onRecycle({ boot: bootFingerprint, current: cur, idleMs });
      return { action: 'recycled', driftKey: key, idleMs };
    },
  };
}

function getPluginVersion() {
  const fp = readConsoleDiskFingerprint(CODE_ROOT);
  if (fp?.version) return fp.version;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(CODE_ROOT, 'package.json'), 'utf8'));
    const ver = String(pkg?.version || '').trim();
    return ver || '3.0.7';
  } catch {
    return '3.0.7';
  }
}

function loadRuntimeConfig() {
  try {
    const raw = fs.readFileSync(path.join(resolveDataDir(), 'config.json'), 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function getBridgePort(cfg = loadRuntimeConfig()) {
  const p = Number(cfg?.consolePort);
  return Number.isInteger(p) && p > 0 ? p : 3120;
}

function readConsoleToken(cfg = loadRuntimeConfig()) {
  const explicit = String(cfg?.consoleToken || '').trim();
  if (/^[A-Za-z0-9_-]{16,128}$/.test(explicit)) return explicit;
  try {
    return fs.readFileSync(path.join(resolveDataDir(), 'state', 'console-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

function isPortOpen(port, host = '127.0.0.1', timeoutMs = 350) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => done(true));
    sock.on('timeout', () => done(false));
    sock.on('error', () => done(false));
  });
}

function isConsoleDiskDrifted() {
  const cur = readConsoleDiskFingerprint(CODE_ROOT) || {};
  if (!cur.version || !cur.selfSha) return false;
  const verChanged = Boolean(BOOT_DISK_FINGERPRINT?.version) && cur.version !== BOOT_DISK_FINGERPRINT.version;
  const shaChanged = Boolean(BOOT_DISK_FINGERPRINT?.selfSha) && cur.selfSha !== BOOT_DISK_FINGERPRINT.selfSha;
  return verChanged || shaChanged;
}

/**
 * 确保本地桥接主进程 (src/bridge.js) 已在后台运行，并在插件/MCP 服务重载时协同完成单次桥接热重启。
 */
export async function ensureBridgeRunning({ reloadOnOwnerChange = false } = {}) {
  const port = getBridgePort();
  const shouldReconcileOwner = Boolean(reloadOnOwnerChange || (IS_MAIN_CONSOLE_MCP && !initialMcpBootReconciled));

  if (!shouldReconcileOwner && initialMcpBootReconciled && (await isPortOpen(port))) {
    if (IS_MAIN_CONSOLE_MCP && !hasClaimedCurrentBridge && !isConsoleDiskDrifted()) {
      hasClaimedCurrentBridge = true;
      void claimBridgeOwner({
        port,
        consoleToken: readConsoleToken(),
        kind: 'mcp-console',
        pid: process.pid,
        ppid: process.ppid,
        codeRoot: CODE_ROOT,
      }).catch(() => { hasClaimedCurrentBridge = false; });
    }
    return port;
  }

  if (!IS_MAIN_CONSOLE_MCP && !reloadOnOwnerChange && (await isPortOpen(port))) {
    const tok = readConsoleToken();
    const diskFp = computeBridgeCodeFingerprint(CODE_ROOT);
    const verInfo = await probeBridgeVersionInfo({ port, consoleToken: tok, timeoutMs: 900 });
    if (!verInfo?.ok || !verInfo?.codeFingerprint || !diskFp || verInfo.codeFingerprint === diskFp) {
      return port;
    }
  }

  if (spawnInFlight) return spawnInFlight;

  spawnInFlight = (async () => {
    try {
      const curDir = resolveDataDir();
      const stateDir = path.join(curDir, 'state');
      let guardian = readLiveSidecarGuardian(stateDir);
      if (guardian.alive && (!(await isPortOpen(port)) || (Date.now() - Number(guardian.startedAt || 0)) < 5500)) {
        for (let i = 0; i < 18; i += 1) {
          if (await isPortOpen(port)) {
            const v = await probeBridgeVersionInfo({ port, consoleToken: readConsoleToken(), timeoutMs: 900 });
            if (v?.ok && v?.ownerState?.ownerKind === 'sidecar' && Number(v?.ownerState?.ownerPid) === guardian.pid) {
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 160));
          guardian = readLiveSidecarGuardian(stateDir);
          if (!guardian.alive) break;
        }
      }

      if (await isPortOpen(port)) {
        const tok = readConsoleToken();
        const diskFp = computeBridgeCodeFingerprint(CODE_ROOT);
        const verInfo = await probeBridgeVersionInfo({ port, consoleToken: tok, timeoutMs: 1400 });
        guardian = readLiveSidecarGuardian(stateDir);
        if (shouldReconcileOwner) {
          if (!verInfo || verInfo.ok !== true) {
            if (isVerifiedBridgeLockPid(curDir).verified) {
              await recycleRunningBridge({ port, dataDir: curDir, consoleToken: tok, isPortOpenFn: (p) => isPortOpen(p) });
              hasClaimedCurrentBridge = false;
            }
          } else {
            const decision = evaluateMcpBootBridgeAction({
              diskCodeFingerprint: diskFp,
              bridgeVersionInfo: verInfo,
              mcpPid: process.pid,
              mcpParentPid: process.ppid,
              liveSidecarGuardian: guardian,
            });
            if (decision.action === 'wait_restarting') {
              for (let i = 0; i < 18; i += 1) {
                await new Promise((r) => setTimeout(r, 140));
                if (!(await isPortOpen(port))) break;
              }
            } else if (decision.action === 'recycle') {
              await recycleRunningBridge({ port, dataDir: curDir, consoleToken: tok, isPortOpenFn: (p) => isPortOpen(p) });
              hasClaimedCurrentBridge = false;
            }
          }
        } else if (verInfo?.ok && verInfo.codeFingerprint && diskFp && verInfo.codeFingerprint !== diskFp) {
          await recycleRunningBridge({ port, dataDir: curDir, consoleToken: tok, isPortOpenFn: (p) => isPortOpen(p) });
          hasClaimedCurrentBridge = false;
        }

        if (IS_MAIN_CONSOLE_MCP) initialMcpBootReconciled = true;
        if (await isPortOpen(port)) {
          if (IS_MAIN_CONSOLE_MCP && !isConsoleDiskDrifted()) {
            const claimed = await claimBridgeOwner({
              port,
              consoleToken: readConsoleToken(),
              kind: 'mcp-console',
              pid: process.pid,
              ppid: process.ppid,
              codeRoot: CODE_ROOT,
            });
            hasClaimedCurrentBridge = Boolean(claimed?.ok);
          }
          return port;
        }
      }

      if (IS_MAIN_CONSOLE_MCP) initialMcpBootReconciled = true;
      guardian = readLiveSidecarGuardian(stateDir);
      if (guardian.alive) {
        for (let i = 0; i < 20; i += 1) {
          await new Promise((r) => setTimeout(r, 160));
          if (await isPortOpen(port)) {
            if (IS_MAIN_CONSOLE_MCP && !isConsoleDiskDrifted()) {
              const claimed = await claimBridgeOwner({
                port,
                consoleToken: readConsoleToken(),
                kind: 'mcp-console',
                pid: process.pid,
                ppid: process.ppid,
                codeRoot: CODE_ROOT,
              });
              hasClaimedCurrentBridge = Boolean(claimed?.ok);
            }
            return port;
          }
        }
      }

      const bridgeScript = path.join(CODE_ROOT, 'src', 'bridge.js');
      const nodeRuntime = resolveNodeRuntimeExecutable();
      const claimAsMcpOwner = Boolean((IS_MAIN_CONSOLE_MCP || reloadOnOwnerChange) && !isConsoleDiskDrifted());
      const child = spawn(nodeRuntime.command, [bridgeScript], {
        cwd: curDir,
        env: {
          ...process.env,
          ...nodeRuntime.env,
          QQ_CAT_DATA_DIR: curDir,
          ...(claimAsMcpOwner
            ? {
                QQ_CAT_OWNER_KIND: 'mcp-console',
                QQ_CAT_OWNER_PID: String(process.pid),
                QQ_CAT_OWNER_PPID: String(process.ppid || 0),
                QQ_CAT_MCP_CONSOLE_PID: String(process.pid),
                QQ_CAT_MCP_CONSOLE_PPID: String(process.ppid || 0),
              }
            : {}),
        },
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      hasClaimedCurrentBridge = claimAsMcpOwner;

      for (let i = 0; i < 25; i += 1) {
        await new Promise((r) => setTimeout(r, 160));
        if (await isPortOpen(port)) return port;
      }
      return port;
    } finally {
      spawnInFlight = null;
    }
  })();

  return spawnInFlight;
}

/**
 * 将 @modelcontextprotocol/ext-apps 官方自包含 bundle 转换为同步经典 <script> IIFE，
 * 避免模块异步加载时序竞争，并完美兼容默认 `default-src 'none'` 内联脚本 CSP。
 */
export function getExtAppsInlineIife() {
  if (cachedExtAppsIife) return cachedExtAppsIife;
  const bundlePath = require.resolve('@modelcontextprotocol/ext-apps/app-with-deps');
  const rawCode = fs.readFileSync(bundlePath, 'utf8');
  const exportMatch = rawCode.match(/export\s*\{([^}]+)\}\s*;?\s*$/);
  if (!exportMatch) {
    throw new Error('Unexpected @modelcontextprotocol/ext-apps/app-with-deps export footer');
  }
  const mappings = exportMatch[1].split(',').map((item) => {
    const parts = item.trim().split(/\s+as\s+/);
    return parts.length === 2
      ? `${JSON.stringify(parts[1].trim())}:${parts[0].trim()}`
      : `${JSON.stringify(parts[0].trim())}:${parts[0].trim()}`;
  });
  const body = rawCode.slice(0, exportMatch.index).replace(/<\/script/gi, '<\\/script');
  cachedExtAppsIife = `(function(){${body}\nglobalThis.__MCP_EXT_APPS__={${mappings.join(',')}};})();`;
  return cachedExtAppsIife;
}

let cachedMcpHtmlKey = '';
let cachedMcpHtmlBody = '';

/**
 * 构建自包含的 MCP App 单文件 HTML（动态读取最新 public/console.html 并注入 JSON-RPC 桥接层；按 UI 哈希 + 端口缓存）。
 */
export function buildMcpConsoleHtml() {
  const port = getBridgePort();
  const pluginVer = getPluginVersion();
  const uiHash = getConsoleUiHash();
  const cacheKey = `${uiHash}:${pluginVer}:${port}`;
  if (cachedMcpHtmlBody && cachedMcpHtmlKey === cacheKey) {
    return cachedMcpHtmlBody;
  }
  const rawHtml = readConsoleHtmlCached(CODE_ROOT);
  const extAppsIife = getExtAppsInlineIife();

  const adapterScript = `
<script>if (!window.__MCP_EXT_APPS__) { ${extAppsIife} }</script>
<script>
(function () {
  window.__CAT_MCP_APP__ = true;
  window.__BOOT_UI_HASH__ = ${JSON.stringify(uiHash)};
  window.__BOOT_PLUGIN_VERSION__ = ${JSON.stringify(pluginVer)};
  window.__CAT_SIDECAR__ = { embedded: true, mcpApp: true, consoleToken: 'mcp-app-managed', bridgePort: ${port} };

  if (!window.__catMcpLifecycleHooked) {
    window.__catMcpLifecycleHooked = true;
    var rawSetInterval = window.setInterval.bind(window);
    var rawClearInterval = window.clearInterval.bind(window);
    var rawAddWinListener = window.addEventListener.bind(window);
    var rawRemoveWinListener = window.removeEventListener.bind(window);
    var trackedIntervals = new Set();
    var trackedWinListeners = [];
    window.__catMcpRawAddWinListener = rawAddWinListener;
    window.__catMcpRawRemoveWinListener = rawRemoveWinListener;
    window.setInterval = function (fn, delay) {
      var args = Array.prototype.slice.call(arguments);
      var id = rawSetInterval.apply(window, args);
      trackedIntervals.add(id);
      return id;
    };
    window.clearInterval = function (id) {
      trackedIntervals.delete(id);
      return rawClearInterval(id);
    };
    window.addEventListener = function (type, listener, options) {
      var mcpMsgFn = window.__catMcpAppInstance && window.__catMcpAppInstance.transport && window.__catMcpAppInstance.transport.messageListener;
      if (typeof listener === 'function' && listener !== mcpMsgFn) {
        trackedWinListeners.push({ type: type, listener: listener, options: options });
      }
      return rawAddWinListener(type, listener, options);
    };
    window.removeEventListener = function (type, listener, options) {
      for (var i = trackedWinListeners.length - 1; i >= 0; i -= 1) {
        var it = trackedWinListeners[i];
        if (it.type === type && it.listener === listener) {
          trackedWinListeners.splice(i, 1);
        }
      }
      return rawRemoveWinListener(type, listener, options);
    };
    window.__catMcpCleanupBeforeReload = function () {
      trackedIntervals.forEach(function (id) {
        try { rawClearInterval(id); } catch (_) {}
      });
      trackedIntervals.clear();
      while (trackedWinListeners.length > 0) {
        var entry = trackedWinListeners.pop();
        try { rawRemoveWinListener(entry.type, entry.listener, entry.options); } catch (_) {}
      }
      window.__allViewsBootstrapped = false;
      window.__initialRolePreloaded = false;
      window.__msCatalogLoaded = false;
      window.__msInitialStaggered = false;
      window.__rolesInitialStaggered = false;
      window.__ncmFormLoaded = false;
    };
  }

  var ext = window.__MCP_EXT_APPS__ || {};
  var AppClass = ext.App;
  if (!AppClass) return;

  function syncTheme(_ctx) {
    // 默认保持控制台浅色模式，不被深色宿主自动覆盖；用户可通过顶栏按钮随时手动切换深浅色
    if (!window.__catUserPickedTheme && !document.documentElement.dataset.theme) {
      document.documentElement.dataset.theme = 'light';
      document.documentElement.style.colorScheme = 'light';
    }
  }

  var BRIDGE_PORT = ${port};
  var CONNECT_TIMEOUT_MS = 4000;
  var OPEN_BROWSER_TIMEOUT_MS = 3000;

  function withMcpTimeout(promise, ms, errMsg) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        var err = new Error(errMsg);
        err.code = 'MCP_TIMEOUT';
        err.isMcpChannelError = true;
        reject(err);
      }, ms);
      Promise.resolve(promise).then(function (val) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      }, function (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  function detachAppTransportListener(targetApp) {
    var msgFn = targetApp && targetApp.transport && targetApp.transport.messageListener;
    if (typeof msgFn === 'function' && typeof window.__catMcpRawRemoveWinListener === 'function') {
      try { window.__catMcpRawRemoveWinListener('message', msgFn); } catch (_) {}
    }
  }

  function bindAppHandlers(targetApp) {
    targetApp.ontoolinput = function (params) {
      var page = params && params.arguments && params.arguments.page;
      if (page && typeof window.setConsolePage === 'function') {
        window.setConsolePage(page, { updateHash: false });
      }
    };
    targetApp.ontoolresult = function (res) {
      var sc = res && res.structuredContent;
      if (sc && sc.page && typeof window.setConsolePage === 'function') {
        window.setConsolePage(sc.page, { updateHash: false });
      }
    };
    targetApp.onhostcontextchanged = function (ctx) { syncTheme(ctx); };
  }

  var app = window.__catMcpAppInstance;
  var readyPromise = window.__catMcpReadyPromise;
  var reusingConnectedApp = Boolean(app && app.transport && readyPromise && window.__catMcpConnected !== false);
  if (reusingConnectedApp) {
    app._appInfo = { name: 'AGY哈基米控制台', version: ${JSON.stringify(pluginVer)} };
    if (typeof app.transport.messageListener === 'function' && typeof window.__catMcpRawAddWinListener === 'function') {
      try { window.__catMcpRawRemoveWinListener('message', app.transport.messageListener); } catch (_) {}
      window.__catMcpRawAddWinListener('message', app.transport.messageListener);
    }
    bindAppHandlers(app);
    syncTheme(typeof app.getHostContext === 'function' ? app.getHostContext() : null);
  }

  function ensureMcpConnected() {
    if (window.__catMcpReadyPromise && window.__catMcpAppInstance) {
      return window.__catMcpReadyPromise;
    }
    var lastFailAt = Number(window.__catMcpConnectFailedAt) || 0;
    if (lastFailAt > 0 && (Date.now() - lastFailAt) < 2500 && window.__catMcpConnectError) {
      return Promise.reject(window.__catMcpConnectError);
    }
    var nextApp = new AppClass({ name: 'AGY哈基米控制台', version: ${JSON.stringify(pluginVer)} }, {}, { autoResize: false });
    bindAppHandlers(nextApp);
    app = nextApp;
    window.__catMcpAppInstance = nextApp;
    window.__catMcpConnected = false;
    var p;
    p = withMcpTimeout(
      nextApp.connect(),
      CONNECT_TIMEOUT_MS,
      '客户端内嵌通道未响应（握手超时 4s），请点击右上角 🌐 在浏览器打开'
    ).then(function () {
      window.__catMcpConnected = true;
      window.__catMcpConnectFailedAt = 0;
      window.__catMcpConnectError = null;
      syncTheme(typeof nextApp.getHostContext === 'function' ? nextApp.getHostContext() : null);
      return nextApp;
    }).catch(function (err) {
      if (err && typeof err === 'object') err.isMcpChannelError = true;
      detachAppTransportListener(nextApp);
      if (window.__catMcpAppInstance === nextApp) {
        window.__catMcpAppInstance = null;
      }
      if (window.__catMcpReadyPromise === p) {
        window.__catMcpReadyPromise = null;
      }
      if (app === nextApp) {
        app = null;
      }
      readyPromise = null;
      window.__catMcpConnected = false;
      window.__catMcpConnectFailedAt = Date.now();
      window.__catMcpConnectError = err;
      console.error('[qq-cat-mcp-app] connect failed:', err);
      throw err;
    });
    readyPromise = p;
    window.__catMcpReadyPromise = p;
    return p;
  }

  if (!reusingConnectedApp) {
    // 立即发起首轮连接并静默挂载空 catch 防止未捕获拒绝告警（实际错误由各调用方 await 接收）
    ensureMcpConnected().catch(function () {});
  }

  function getClientToolTimeoutMs(task) {
    if (!task) return 20000;
    var reqPath = String((task.args && task.args.path) || '');
    while (reqPath.charAt(0) === '/') reqPath = reqPath.slice(1);
    if (reqPath.indexOf('api/system/update-apply') === 0) return 305000;
    if (reqPath.indexOf('api/system/update-check') === 0 || reqPath.indexOf('codex-generate-image') !== -1) return 125000;
    if (reqPath === 'api/status') return 8000;
    return 32000;
  }

  function extractStructuredResult(res) {
    var sc = res && res.structuredContent;
    if (!sc && res && Array.isArray(res.content) && res.content[0] && res.content[0].text) {
      try { sc = JSON.parse(res.content[0].text); } catch (_) {}
    }
    return sc;
  }

  // 严格遵守 Antigravity MCP App 单视图最多 4 个在途 serverTool 调用的限制（常规请求限流并发数为 2，为 api/status 预留 2 个高优探活槽位且不复用超时在途旧 Promise）
  var MAX_CONCURRENT = 2;
  var MAX_STATUS_CONCURRENT = 2;
  var MAX_TOTAL_INFLIGHT = 4;
  var inFlight = 0;
  var statusInFlight = 0;
  var queue = [];

  function isStatusProbeTask(task) {
    var m = String((task && task.args && task.args.method) || 'GET').toUpperCase();
    if (m !== 'GET') return false;
    var p = String((task && task.args && task.args.path) || '');
    while (p.charAt(0) === '/') p = p.slice(1);
    return p === 'api/status';
  }

  function isLowPriorityMediaTask(task) {
    var m = String((task && task.args && task.args.method) || 'GET').toUpperCase();
    if (m !== 'GET') return false;
    var p = String((task && task.args && task.args.path) || '');
    while (p.charAt(0) === '/') p = p.slice(1);
    return p.indexOf('api/memory-v2/avatar') === 0
      || p.indexOf('api/stickers/image') === 0
      || (p.indexOf('api/ui-prefs/wallpaper/media') === 0 && p.indexOf('slot=preview') !== -1);
  }

  function pumpQueue() {
    while (queue.length > 0 && (inFlight + statusInFlight) < MAX_TOTAL_INFLIGHT) {
      var dispatched = false;
      var i;
      var cand;
      // 1) 优先派发 api/status 探活快车道
      if (statusInFlight < MAX_STATUS_CONCURRENT) {
        for (i = 0; i < queue.length; i += 1) {
          cand = queue[i];
          if (isStatusProbeTask(cand)) {
            queue.splice(i, 1);
            statusInFlight += 1;
            runTask(cand, true);
            dispatched = true;
            break;
          }
        }
        if (dispatched) continue;
      }
      // 2) 优先派发前台交互数据请求（如 starmap / overview / 配置保存），绝不被批量头像或贴纸缩略图队头阻塞
      if (inFlight < MAX_CONCURRENT) {
        for (i = 0; i < queue.length; i += 1) {
          cand = queue[i];
          if (!isStatusProbeTask(cand) && !isLowPriorityMediaTask(cand)) {
            queue.splice(i, 1);
            inFlight += 1;
            runTask(cand, false);
            dispatched = true;
            break;
          }
        }
        if (dispatched) continue;
      }
      // 3) 后台缩略图/头像请求仅在前台完全空闲（inFlight === 0）时单槽涓流拉取，始终预留 1 个交互槽位秒响应点击
      if (inFlight === 0) {
        for (i = 0; i < queue.length; i += 1) {
          cand = queue[i];
          if (isLowPriorityMediaTask(cand)) {
            queue.splice(i, 1);
            inFlight += 1;
            runTask(cand, false);
            dispatched = true;
            break;
          }
        }
      }
      if (!dispatched) break;
    }
  }

  function runTask(task, isStatusLane) {
    ensureMcpConnected().then(function (liveApp) {
      return withMcpTimeout(
        liveApp.callServerTool({
          name: task.toolName,
          arguments: task.args,
        }),
        getClientToolTimeoutMs(task),
        '客户端内嵌 MCP 工具调用超时，请点击右上角 🌐 在浏览器打开'
      );
    }).then(function (res) {
      var sc = extractStructuredResult(res);
      task.resolve(sc || { ok: false, status: 500, error: 'Empty MCP tool response' });
    }).catch(function (err) {
      // 一旦 ui/initialize 已握手成功 (__catMcpConnected === true)，单次接口轮询超时（如桥接热重启窗口期）
      // 绝不能销毁已连接的 app transport 并重复发起宿主不再响应的二次 ui/initialize 握手！
      task.reject(err);
    }).finally(function () {
      if (isStatusLane) statusInFlight = Math.max(0, statusInFlight - 1);
      else inFlight = Math.max(0, inFlight - 1);
      pumpQueue();
    });
  }

  window.__catMcpApiCall = function (reqPath, method, bodyObj) {
    var upperMethod = String(method || 'GET').toUpperCase();
    var cleanProbe = String(reqPath || '');
    while (cleanProbe.charAt(0) === '/') cleanProbe = cleanProbe.slice(1);
    var isStatusGet = upperMethod === 'GET' && cleanProbe === 'api/status';
    return new Promise(function (resolve, reject) {
      var item = {
        toolName: 'qq_cat_api_proxy',
        args: {
          path: String(reqPath || ''),
          method: upperMethod,
          body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
        },
        resolve: resolve,
        reject: reject,
      };
      if (isStatusGet) queue.unshift(item);
      else queue.push(item);
      pumpQueue();
    });
  };

  function buildFallbackBridgeUrl() {
    var base = 'http://127.0.0.1:' + BRIDGE_PORT + '/';
    try {
      var savedTok = (window.localStorage && (window.localStorage.getItem('consoleToken') || window.localStorage.getItem('qq_bridge_console_token'))) || '';
      savedTok = String(savedTok).trim();
      if (savedTok && savedTok !== 'mcp-app-managed') {
        return base + '?token=' + encodeURIComponent(savedTok);
      }
    } catch (_) {}
    return base;
  }

  function tryCopyTextToClipboard(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        return Promise.resolve(navigator.clipboard.writeText(text)).then(function () { return true; }, function () { return false; });
      }
    } catch (_) {}
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'readonly');
      ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      var ok = Boolean(document.execCommand && document.execCommand('copy'));
      ta.remove();
      return Promise.resolve(ok);
    } catch (_) {
      return Promise.resolve(false);
    }
  }

  function fallbackOpenLocalBridge(reasonMsg) {
    var fallbackUrl = buildFallbackBridgeUrl();
    var winOpened = false;
    try {
      if (typeof window.open === 'function') {
        var pop = window.open(fallbackUrl, '_blank');
        if (pop) {
          winOpened = true;
          try { pop.opener = null; } catch (_) {}
        }
      }
    } catch (_) {}

    var hostLinkTry = (!winOpened && app && typeof app.openLink === 'function')
      ? withMcpTimeout(app.openLink({ url: fallbackUrl }), 600, 'host openLink timeout')
        .then(function (lr) { return Boolean(lr && !lr.isError); }, function () { return false; })
      : Promise.resolve(false);

    return Promise.all([hostLinkTry, tryCopyTextToClipboard(fallbackUrl)]).then(function (pair) {
      var hostOpened = pair[0];
      var copied = pair[1];
      if (winOpened || hostOpened) {
        return {
          ok: true,
          url: fallbackUrl,
          fallbackUrl: fallbackUrl,
          fallbackOpened: true,
          copied: copied,
        };
      }
      var prefix = reasonMsg || '客户端内嵌通道未响应';
      return {
        ok: false,
        url: fallbackUrl,
        fallbackUrl: fallbackUrl,
        copied: copied,
        error: copied
          ? (prefix + '，已复制本地控制台地址 ' + fallbackUrl + '，请粘贴到浏览器打开')
          : (prefix + '，请在系统浏览器打开 ' + fallbackUrl),
      };
    });
  }

  // 独立快车道：不与普通 API 共用 MAX_CONCURRENT = 3 队列，且自带 3000ms 硬超时与本地地址直开/复制兜底
  window.__catMcpOpenBrowser = function () {
    if (!window.__catMcpReadyPromise && window.__catMcpConnectError) {
      return fallbackOpenLocalBridge('客户端内嵌通道未响应');
    }
    var connPromise = window.__catMcpReadyPromise || ensureMcpConnected();
    return withMcpTimeout(
      connPromise.then(function (liveApp) {
        return liveApp.callServerTool({
          name: 'qq_cat_open_browser',
          arguments: { clientHandlesOpen: false },
        });
      }),
      OPEN_BROWSER_TIMEOUT_MS,
      '内嵌通道响应超时（3s）'
    ).then(function (rawRes) {
      var res = extractStructuredResult(rawRes);
      if (!res || res.ok === false) {
        return fallbackOpenLocalBridge((res && res.error) || '打开浏览器未成功');
      }
      if (res.url && !res.openedByServer && app && typeof app.openLink === 'function') {
        return withMcpTimeout(app.openLink({ url: res.url }), 1500, '宿主打开外部浏览器超时')
          .then(function (linkRes) {
            if (linkRes && linkRes.isError) {
              return fallbackOpenLocalBridge('宿主拦截了外部浏览器打开请求');
            }
            return res;
          })
          .catch(function () {
            return fallbackOpenLocalBridge('宿主打开外部浏览器未响应');
          });
      }
      return res;
    }).catch(function (err) {
      return fallbackOpenLocalBridge((err && err.message) || '客户端内嵌通道未响应');
    });
  };

  window.__catMcpReloadInPlace = function () {
    return new Promise(function (resolve, reject) {
      queue.push({
        toolName: 'qq_cat_get_console_html',
        args: {},
        resolve: function (res) {
          if (!res || res.ok === false || typeof res.html !== 'string' || !/<!doctype\\s+html>/i.test(res.html)) {
            reject(new Error((res && res.error) || '未获取到新版控制台 HTML'));
            return;
          }
          var html = res.html;
          try {
            var prevPage = (typeof window.__catMcpGetCurrentPage === 'function' ? window.__catMcpGetCurrentPage() : '')
              || (window.location && window.location.hash ? window.location.hash.slice(1) : '');
            if (prevPage) window.__catMcpRestorePage = prevPage;
            if (typeof window.__catMcpCleanupBeforeReload === 'function') {
              window.__catMcpCleanupBeforeReload();
            }
            document.open('text/html', 'replace');
            document.write(html);
            document.close();
            resolve({ ok: true, version: res.version || '', uiHash: res.uiHash || '' });
          } catch (writeErr) {
            reject(writeErr);
          }
        },
        reject: reject,
      });
      pumpQueue();
    });
  };

  window.__catMcpOpenExternalUrl = function (rawUrl) {
    var targetUrl = String(rawUrl || '').trim();
    if (!targetUrl) {
      return Promise.reject(new Error('仅支持打开 https:// 外部链接'));
    }
    for (var i = 0; i < targetUrl.length; i += 1) {
      var code = targetUrl.charCodeAt(i);
      if (code <= 31 || code === 127) {
        return Promise.reject(new Error('外部链接包含非法控制字符'));
      }
    }
    var parsedExternal;
    try {
      parsedExternal = new URL(targetUrl);
    } catch (_) {
      return Promise.reject(new Error('仅支持打开 https:// 外部链接'));
    }
    if (parsedExternal.protocol !== 'https:') {
      return Promise.reject(new Error('仅支持打开 https:// 外部链接'));
    }
    var safeUrl = parsedExternal.href;

    function fallbackToServer() {
      return new Promise(function (resolve, reject) {
        queue.push({
          toolName: 'qq_cat_open_external_url',
          args: { url: safeUrl },
          resolve: function (res) {
            if (!res || res.ok === false) {
              reject(new Error((res && res.error) || '服务端打开外部链接失败'));
              return;
            }
            resolve(res);
          },
          reject: reject,
        });
        pumpQueue();
      });
    }

    if (app && typeof app.openLink === 'function') {
      return readyPromise
        .then(function () {
          return app.openLink({ url: safeUrl });
        })
        .then(function (linkRes) {
          if (linkRes && linkRes.isError) {
            return fallbackToServer();
          }
          return { ok: true, url: safeUrl, openedByHost: true };
        })
        .catch(function () {
          return fallbackToServer();
        });
    }
    return fallbackToServer();
  };

  document.addEventListener('click', function (e) {
    if (!e || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var targetEl = e.target;
    var anchor = targetEl && typeof targetEl.closest === 'function' ? targetEl.closest('a[href]') : null;
    if (!anchor) return;
    var rawHref = String(anchor.getAttribute('href') || '').trim();
    if (rawHref.slice(0, 8).toLowerCase() !== 'https://') return;
    var isBlank = String(anchor.getAttribute('target') || '').toLowerCase() === '_blank';
    var isExternalHost = !!(anchor.hostname && anchor.hostname !== window.location.hostname);
    if (!isBlank && !isExternalHost) return;
    e.preventDefault();
    window.__catMcpOpenExternalUrl(anchor.href).catch(function (err) {
      var toastFn = typeof window.showConsoleToast === 'function' ? window.showConsoleToast : (typeof showConsoleToast === 'function' ? showConsoleToast : null);
      if (toastFn) {
        toastFn('❌ 打开外部链接失败：' + (err && err.message ? err.message : err));
      }
    });
  });
})();
</script>`;

  const compactedAdapter = adapterScript.replace(/<script>([\s\S]*?)<\/script>/i, (_m, js) => '<script>\n' + compactJsPreservingTemplates(js) + '\n</script>');
  let outHtml = compactHtmlPreservingBlocks(rawHtml).replace(/<style>([\s\S]*?)<\/style>/gi, (_m, body) => '<style>\n' + compactCssPreservingStrings(body) + '\n</style>').replace('<head>', () => '<head>\n' + compactedAdapter);
  // 单文件内联打包兼容：将拆分后的 <link rel="stylesheet" href="/styles/*.css"> 与 <script src="/views/*.js"> 全部内联进单文件 HTML，保证 MCP App 零外链自包含。
  outHtml = outHtml.replace(/<link\s+rel="stylesheet"\s+href="\/styles\/([a-z0-9-]+\.css)(?:\?[^"]*)?"\s*\/?>/gi, (_m, fileName) => {
    try {
      const cssSrc = compactCssPreservingStrings(fs.readFileSync(path.join(CODE_ROOT, 'public', 'styles', fileName), 'utf8')).replace(/<\/style/gi, '<\\/style');
      return `<style>\n${cssSrc}\n</style>`;
    } catch {
      return '';
    }
  });
  // 将连续的 /views/*.js 合并包裹进单个经典 IIFE 作用域，避免 document.open/write 原地热重载时复用的 Window 全局词法环境报顶层 let/const 重复声明 SyntaxError。
  outHtml = outHtml.replace(/(?:<script\s+src="\/views\/[a-z0-9-]+\.js(?:\?[^"]*)?"(?:\s+defer)?\s*><\/script>\s*)+/gi, (block) => {
    const chunks = [];
    const tagRe = /<script\s+src="\/views\/([a-z0-9-]+\.js)(?:\?[^"]*)?"(?:\s+defer)?\s*><\/script>/gi;
    let m;
    while ((m = tagRe.exec(block)) !== null) {
      const fileName = m[1];
      try {
        const viewSrc = compactJsPreservingTemplates(fs.readFileSync(path.join(CODE_ROOT, 'public', 'views', fileName), 'utf8')).replace(/<\/script/gi, '<\\/script');
        chunks.push(`// === view: ${fileName} ===\n${viewSrc}`);
      } catch {}
    }
    if (!chunks.length) return '';
    const postBoot = [
      'if (typeof showConsoleToast === "function") window.showConsoleToast = showConsoleToast;',
      'window.__catMcpGetCurrentPage = function () { return typeof currentConsolePage === "string" ? currentConsolePage : ""; };',
      'if (window.__catMcpRestorePage && typeof setConsolePage === "function") { var __rp = window.__catMcpRestorePage; window.__catMcpRestorePage = ""; if (typeof obAutoRedirectDone !== "undefined") obAutoRedirectDone = true; setConsolePage(__rp, { updateHash: false }); }',
    ].join('\n');
    return `<script>\n(function () {\n${chunks.join('\n;\n')}\n;\n${postBoot}\n})();\n</script>\n`;
  });
  try {
    const avatarBuf = fs.readFileSync(path.join(CODE_ROOT, 'assets', 'author-avatar.jpg'));
    const dataUri = `data:image/jpeg;base64,${avatarBuf.toString('base64')}`;
    outHtml = outHtml.replace(/\/author-avatar\.jpg(?:\?[^"'\s)]*)?/g, dataUri);
  } catch {}
  try {
    const qrLightBuf = fs.readFileSync(path.join(CODE_ROOT, 'assets', 'feedback-qq-group-qr-light.jpg'));
    const qrLightUri = `data:image/jpeg;base64,${qrLightBuf.toString('base64')}`;
    outHtml = outHtml.replace(/\/feedback-qq-qr-light\.jpg(?:\?[^"'\s)]*)?/g, qrLightUri);
  } catch {}
  try {
    const qrBuf = fs.readFileSync(path.join(CODE_ROOT, 'assets', 'feedback-qq-group-qr.jpg'));
    const qrUri = `data:image/jpeg;base64,${qrBuf.toString('base64')}`;
    outHtml = outHtml.replace(/\/feedback-qq-qr\.jpg(?:\?[^"'\s)]*)?/g, qrUri);
  } catch {}
  cachedMcpHtmlKey = cacheKey;
  cachedMcpHtmlBody = outHtml;
  return outHtml;
}

function getBridgeProxyTimeoutMs(cleanPath) {
  if (cleanPath.startsWith('api/system/update-apply')) return 300_000;
  if (cleanPath.startsWith('api/system/update-check') || cleanPath.includes('codex-generate-image')) return 120_000;
  return 30_000;
}

export function normalizeBridgeProxyPath(reqPath) {
  const raw = String(reqPath || '');
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) {
    return { ok: false, status: 403, error: 'Forbidden path' };
  }
  const trimmedRaw = raw.trim();
  if (trimmedRaw.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(trimmedRaw)) {
    return { ok: false, status: 403, error: 'Forbidden path' };
  }
  const stripped = trimmedRaw.replace(/^\/+/, '');
  let parsed;
  try {
    parsed = new URL(`/${stripped}`, 'http://127.0.0.1');
  } catch {
    return { ok: false, status: 403, error: 'Forbidden path' };
  }
  if (parsed.origin !== 'http://127.0.0.1') {
    return { ok: false, status: 403, error: 'Forbidden path' };
  }
  const normPath = parsed.pathname.toLowerCase();
  if (normPath === '/onebot' || normPath.startsWith('/onebot/')) {
    return { ok: false, status: 403, error: 'Forbidden path' };
  }
  return { ok: true, cleanPath: parsed.pathname.replace(/^\/+/, '') + parsed.search };
}

export async function forwardToLocalBridgeLatest(opts) {
  try {
    const hotMod = await loadHotDiskSelfModule();
    if (hotMod && typeof hotMod.forwardToLocalBridge === 'function') {
      return await hotMod.forwardToLocalBridge(opts);
    }
  } catch {}
  return forwardToLocalBridge(opts);
}

export async function forwardToLocalBridge({ reqPath, method = 'GET', rawBody }) {
  const port = await ensureBridgeRunning();
  const token = readConsoleToken();
  const norm = normalizeBridgeProxyPath(reqPath);
  if (!norm.ok) {
    return { ok: false, status: norm.status || 403, json: { ok: false, error: norm.error || 'Forbidden path' } };
  }
  const { cleanPath } = norm;
  const url = `http://127.0.0.1:${port}/${cleanPath}`;
  const upperMethod = String(method || 'GET').toUpperCase();
  const headers = {};
  if (token) headers['x-console-token'] = token;
  if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
    headers['content-type'] = 'application/json';
  }

  try {
    const res = await fetch(url, {
      method: upperMethod,
      headers,
      body: (upperMethod !== 'GET' && upperMethod !== 'HEAD' && rawBody !== undefined) ? rawBody : undefined,
      signal: AbortSignal.timeout(getBridgeProxyTimeoutMs(cleanPath)),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { ok: res.ok, raw: text };
    }
    if (cleanPath.startsWith('api/restart') || cleanPath.startsWith('api/system/update-apply')) {
      hasClaimedCurrentBridge = false;
    }
    return {
      ok: res.ok,
      status: res.status,
      json,
    };
  } catch (err) {
    hasClaimedCurrentBridge = false;
    return {
      ok: false,
      status: 502,
      json: { ok: false, error: `连接本地哈基米桥接服务 (127.0.0.1:${port}) 失败: ${err?.message || err}` },
    };
  }
}

export function validateExternalHttpUrl(rawUrl) {
  const raw = String(rawUrl ?? '').trim();
  if (!raw) {
    return { ok: false, error: '外部链接不能为空' };
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    return { ok: false, error: '外部链接包含非法控制字符' };
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: '外部链接格式无效' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: '仅允许打开 https:// 外部链接' };
  }
  const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host
    || host === 'localhost'
    || host.endsWith('.localhost')
    || host === '0.0.0.0'
    || host === '::'
    || host === '::1'
    || /^127\./.test(host)
  ) {
    return { ok: false, error: '禁止通过外链工具访问本地或回环地址' };
  }
  return { ok: true, url: parsed.href };
}

export function resolveWindowsDefaultBrowserExe() {
  if (process.platform !== 'win32') return '';
  const expandWinEnv = (s) => String(s || '').replace(/%([^%]+)%/g, (_m, k) => process.env[k] || '');
  const regKeys = [
    'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoiceLatest\\ProgId',
    'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoiceLatest\\ProgId',
    'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice',
    'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice',
  ];
  for (const regKey of regKeys) {
    try {
      const q1 = execFileSync(
        'reg.exe',
        ['query', regKey, '/v', 'ProgId'],
        { encoding: 'utf8', windowsHide: true, timeout: 1500 },
      );
      const m1 = /\bProgId\s+REG_(?:SZ|EXPAND_SZ)\s+([^\r\n]+)/i.exec(q1);
      const progId = String(m1?.[1] || '').trim();
      if (progId && !/[\s\\/]/.test(progId)) {
        const q2 = execFileSync(
          'reg.exe',
          ['query', `HKCR\\${progId}\\shell\\open\\command`, '/ve'],
          { encoding: 'utf8', windowsHide: true, timeout: 1500 },
        );
        const m2 = /REG_(?:SZ|EXPAND_SZ)\s+([^\r\n]+)/i.exec(q2);
        const cmdRaw = String(m2?.[1] || '').trim();
        const exeMatch = /"([^"]+?\.exe)"/i.exec(cmdRaw) || /^([^\s"]+?\.exe)\b/i.exec(cmdRaw);
        const exePath = expandWinEnv(exeMatch?.[1] || '').trim();
        if (exePath && fs.existsSync(exePath)) return exePath;
      }
    } catch {}
  }
  const fallbacks = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
  ].filter(Boolean);
  for (const p of fallbacks) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return '';
}

export function launchSystemBrowserUrl(url) {
  const target = String(url || '').trim();
  if (!/^https?:\/\//i.test(target) || /[\u0000-\u001f\u007f]/.test(target)) return false;
  if (process.platform === 'win32') {
    // 严禁使用 rundll32（截断 ?token= 参数）或 explorer.exe（Windows 11 会误开文件管理器）；
    // 直接从注册表读取系统默认浏览器 .exe 拉起，失败回退 PowerShell Start-Process。
    const launchPsFallback = () => {
      try {
        spawn('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-Command',
          'Start-Process -FilePath $env:HAKIMI_OPEN_URL',
        ], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: { ...process.env, HAKIMI_OPEN_URL: target },
        }).unref();
      } catch {}
    };
    const browserExe = resolveWindowsDefaultBrowserExe();
    if (browserExe) {
      try {
        const bChild = spawn(browserExe, [target], { detached: true, stdio: 'ignore' });
        bChild.on('error', launchPsFallback);
        bChild.unref();
      } catch {
        launchPsFallback();
      }
    } else {
      launchPsFallback();
    }
  } else if (process.platform === 'darwin') {
    spawn('open', [target], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
  }
  return true;
}

async function openExternalBrowserConsole({ clientHandlesOpen = false } = {}) {
  const port = await ensureBridgeRunning();
  // 优先直接委托正在运行的桥接进程以它内存中的真实 consoleToken 打开浏览器，100% 杜绝多目录令牌不一致！
  if (!clientHandlesOpen) {
    const bridgeOpen = await forwardToLocalBridge({ reqPath: 'api/open-browser', method: 'POST', rawBody: '{}' });
    if (bridgeOpen && bridgeOpen.ok && bridgeOpen.json?.ok) {
      return { ...bridgeOpen.json, openedByServer: true };
    }
  }
  const token = readConsoleToken();
  const url = token
    ? `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`
    : `http://127.0.0.1:${port}/`;

  if (!clientHandlesOpen) {
    launchSystemBrowserUrl(url);
    return { ok: true, port, url, openedByServer: true };
  }
  return { ok: true, port, url, openedByServer: false };
}

let uiHashStatSig = '';
let uiHashCachedVal = '';

export function getConsoleUiHash() {
  try {
    const trackedFiles = [path.join(CODE_ROOT, 'public', 'console.html')];
    const mcpAppPath = path.join(CODE_ROOT, 'src', 'mcp-console-app.js');
    if (fs.existsSync(mcpAppPath)) trackedFiles.push(mcpAppPath);
    const partialsDir = path.join(CODE_ROOT, 'public', 'partials');
    if (fs.existsSync(partialsDir)) {
      for (const name of fs.readdirSync(partialsDir).filter((f) => f.endsWith('.html')).sort()) {
        trackedFiles.push(path.join(partialsDir, name));
      }
    }
    const stylesDir = path.join(CODE_ROOT, 'public', 'styles');
    if (fs.existsSync(stylesDir)) {
      for (const name of fs.readdirSync(stylesDir).filter((f) => f.endsWith('.css')).sort()) {
        trackedFiles.push(path.join(stylesDir, name));
      }
    }
    const viewsDir = path.join(CODE_ROOT, 'public', 'views');
    if (fs.existsSync(viewsDir)) {
      for (const name of fs.readdirSync(viewsDir).filter((f) => f.endsWith('.js')).sort()) {
        trackedFiles.push(path.join(viewsDir, name));
      }
    }
    const sigParts = [];
    for (const fp of trackedFiles) {
      const st = fs.statSync(fp);
      sigParts.push(`${fp}:${st.mtimeMs}:${st.size}`);
    }
    const nextSig = sigParts.join('|');
    if (uiHashCachedVal && nextSig === uiHashStatSig) {
      return uiHashCachedVal;
    }
    const h = crypto.createHash('sha256');
    for (const fp of trackedFiles) {
      h.update(fs.readFileSync(fp));
    }
    const digest = h.digest('hex').slice(0, 8);
    uiHashStatSig = nextSig;
    uiHashCachedVal = digest;
    return digest;
  } catch {
    return 'v1';
  }
}

export function createConsoleMcpServer() {
  let avatarIcons = undefined;
  try {
    const jpgBuf = fs.readFileSync(path.join(CODE_ROOT, 'assets', 'author-avatar.jpg'));
    avatarIcons = [
      { src: `data:image/jpeg;base64,${jpgBuf.toString('base64')}`, mimeType: 'image/jpeg', sizes: ['128x128'] },
    ];
  } catch {}

  const uiHash = getConsoleUiHash();
  const versionedAppUri = `ui://hakimipara/console-${uiHash}.html`;
  const uiResourceMeta = {
    ui: {
      prefersBorder: false,
    },
    'com.google.antigravity/ui': {
      appOrigin: 'agy-mcp-app',
    },
  };

  const server = new McpServer({
    name: 'agy-hakimipara-console',
    version: getPluginVersion(),
    ...(avatarIcons ? { icons: avatarIcons } : {}),
  });

  // 1. 注册恒定不变的主入口 URI 与兼容固定 URI（确保热更新 RefreshMcpServers 后客户端缓存的 URI 永远有效）
  for (const [resName, resUri] of [
    ['qq-cat-console-ui', CONSOLE_APP_URI],
    ['hakimipara-console-ui', STABLE_HAKIMI_APP_URI],
    [`hakimipara-console-ui-${uiHash}`, versionedAppUri],
  ]) {
    server.registerResource(
      resName,
      resUri,
      {
        title: 'AGY哈基米控制台',
        description: 'AGY哈基米控制台（作者：Bilibili 陆嘉静）—— 可视化管理面板，支持 OneBot 机器人接入、B站扫码接入、白名单、角色卡与实时思考围观。',
        mimeType: 'text/html;profile=mcp-app',
        _meta: uiResourceMeta,
      },
      withTrackedRpc(async () => ({
        contents: [
          {
            uri: resUri,
            mimeType: 'text/html;profile=mcp-app',
            text: await buildLatestMcpConsoleHtml(),
            _meta: uiResourceMeta,
          },
        ],
      })),
    );
  }

  // 2. 通配兼容任意历史版本缓存的 ui://hakimipara/console-<oldHash>.html，免重启客户端原地无缝恢复！
  server.registerResource(
    'hakimipara-console-ui-wildcard',
    new ResourceTemplate('ui://hakimipara/{entry}', { list: undefined }),
    {
      title: 'AGY哈基米控制台 (兼容路由)',
      description: '兼容热更新前客户端已缓存的历史版本化控制台 URI。',
      mimeType: 'text/html;profile=mcp-app',
      _meta: uiResourceMeta,
    },
    withTrackedRpc(async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'text/html;profile=mcp-app',
          text: await buildLatestMcpConsoleHtml(),
          _meta: uiResourceMeta,
        },
      ],
    })),
  );

  const PAGE_ALIASES = {
    roles: 'persona',
    role: 'persona',
    v2: 'social-v2',
    v1: 'social-v1',
    bili: 'bilibili',
    b站: 'bilibili',
    dy: 'douyin',
    douyin: 'douyin',
    抖音: 'douyin',
  };

  server.registerTool(
    'open_qq_cat_console',
    {
      title: 'AGY哈基米控制台',
      description: '在客户端打开 AGY哈基米控制台（配置 OneBot 机器人、B 站扫码接入、勾选白名单、编辑角色卡与实时围观思考流）。',
      inputSchema: z.object({
        page: z.string().optional().describe('可选初始页面，如 overview / onboarding / bilibili / douyin / live / persona'),
      }),
      _meta: {
        ui: {
          resourceUri: STABLE_HAKIMI_APP_URI,
          visibility: ['model', 'app'],
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: 'AGY哈基米控制台' },
            { type: 'aux_pane', title: 'AGY哈基米控制台' },
          ],
        },
      },
    },
    withTrackedRpc(async ({ page } = {}) => {
      const rawPage = String(page || '').trim().toLowerCase();
      const resolvedPage = PAGE_ALIASES[rawPage] || rawPage || 'overview';
      const statusRes = await forwardToLocalBridgeLatest({ reqPath: 'api/status', method: 'GET' });
      const st = statusRes.json || {};
      const summary = {
        opened: true,
        page: resolvedPage,
        onebotConnected: Boolean(st.onebot?.connected),
        bilibiliLoggedIn: Boolean(st.bilibili?.loggedIn),
        mode: st.mode || 'reserved2',
        role: st.role || '默认人格',
        engine: st.agy?.backend || 'client-ls',
      };
      return {
        content: [
          {
            type: 'text',
            text: `已打开 AGY哈基米控制台（OneBot: ${summary.onebotConnected ? '已连接' : '待连接'}，B站: ${summary.bilibiliLoggedIn ? '已连接' : '待接入'}，引擎: ${summary.engine}，模式: ${summary.mode}）。你也可以随时从客户端左侧主栏直接点击「AGY哈基米控制台」全屏打开。`,
          },
        ],
        structuredContent: summary,
      };
    }),
  );

  server.registerTool(
    'qq_cat_api_proxy',
    {
      title: 'QQ Cat Console Internal API Proxy',
      description: 'Internal app-only RPC bridge for the QQ Cat Console UI.',
      inputSchema: z.object({
        path: z.string(),
        method: z.string().optional(),
        body: z.string().optional(),
      }),
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    withTrackedRpc(async ({ path: reqPath, method, body }) => {
      const res = await forwardToLocalBridgeLatest({ reqPath, method, rawBody: body });
      return guardMcpProxyToolPayload(res);
    }),
  );

  server.registerTool(
    'qq_cat_get_console_html',
    {
      title: 'Get Latest Embedded Console HTML',
      description: 'Internal app-only helper to fetch the latest compiled console HTML for in-place UI hot reload.',
      inputSchema: z.object({}),
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    withTrackedRpc(async () => {
      const html = await buildLatestMcpConsoleHtml();
      const res = {
        ok: true,
        uiHash: getConsoleUiHash(),
        version: getPluginVersion(),
        html,
      };
      const serialized = JSON.stringify(res);
      return {
        content: [{
          type: 'text',
          text: serialized.length > 65536
            ? JSON.stringify({ ok: true, uiHash: res.uiHash, version: res.version, _via: 'structuredContent' })
            : serialized,
        }],
        structuredContent: res,
      };
    }),
  );

  server.registerTool(
    'qq_cat_open_browser',
    {
      title: 'Open Console in System Browser',
      description: 'Internal app-only helper to open the passwordless full-screen console in the system browser.',
      inputSchema: z.object({
        clientHandlesOpen: z.boolean().optional(),
      }),
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    withTrackedRpc(async ({ clientHandlesOpen = false } = {}) => {
      const res = await openExternalBrowserConsole({ clientHandlesOpen });
      return {
        content: [{ type: 'text', text: JSON.stringify(res) }],
        structuredContent: res,
      };
    }),
  );

  server.registerTool(
    'qq_cat_open_external_url',
    {
      title: 'Open External HTTPS URL',
      description: 'Internal app-only helper to open an external HTTPS link in the system browser.',
      inputSchema: z.object({
        url: z.string(),
      }),
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    withTrackedRpc(async ({ url }) => {
      const check = validateExternalHttpUrl(url);
      if (!check.ok) {
        const errRes = { ok: false, error: check.error };
        return {
          content: [{ type: 'text', text: JSON.stringify(errRes) }],
          structuredContent: errRes,
        };
      }
      const launched = launchSystemBrowserUrl(check.url);
      const res = launched
        ? { ok: true, url: check.url, openedByServer: true }
        : { ok: false, error: '无法在系统浏览器中打开该链接' };
      return {
        content: [{ type: 'text', text: JSON.stringify(res) }],
        structuredContent: res,
      };
    }),
  );

  if (avatarIcons) {
    server.setToolRequestHandlers();
    const origListTools = server.server._requestHandlers.get('tools/list');
    if (typeof origListTools === 'function') {
      server.server._requestHandlers.set('tools/list', async (req, extra) => {
        const out = await origListTools(req, extra);
        if (out && Array.isArray(out.tools)) {
          for (const t of out.tools) {
            if (t && t.name === 'open_qq_cat_console') {
              t.icons = avatarIcons;
            }
          }
        }
        return out;
      });
    }
  }

  return server;
}

if (IS_MAIN_CONSOLE_MCP) {
  const server = createConsoleMcpServer();
  await server.connect(new StdioServerTransport());
  const exitOnStdioClose = () => process.exit(0);
  process.stdin?.on?.('end', exitOnStdioClose);
  process.stdin?.on?.('close', exitOnStdioClose);

  // 客户端启动/重载插件时协同自检桥接：若由 Sidecar 刚完成重启则直接挂载，若为无 Sidecar / 仅 MCP 重载则自动热重启旧 bridge.js
  setTimeout(() => {
    void ensureBridgeRunning({ reloadOnOwnerChange: true }).catch(() => {});
  }, 800).unref?.();

  // 版本漂移空闲自愈：在线热更新后，活跃面板先通过 buildLatestMcpConsoleHtml 热加载磁盘最新桥接代码，
  // 待面板关闭/切走或宿主旧管道静默 >= 12s 后主动触发宿主刷新并干净退出，杜绝老 PID 跨版本长期滞留。
  const driftWatchdog = createConsoleDriftWatchdog({
    onRecycle: async () => {
      try {
        const { discoverClientLanguageServer, callClientLsRpc } = await import('./client-ls-runner.js');
        const ep = await discoverClientLanguageServer({ force: true });
        if (ep) {
          await callClientLsRpc(
            ep,
            'exa.language_server_pb.LanguageServerService/RefreshMcpServers',
            { serverName: 'agy-hakimipara_console' },
            1500,
          );
        }
      } catch {}
      setTimeout(() => process.exit(0), 200).unref?.();
    },
  });
  setInterval(() => {
    void driftWatchdog.check().catch(() => {});
  }, 4000).unref?.();
}
