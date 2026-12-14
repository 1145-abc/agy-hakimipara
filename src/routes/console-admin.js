/**
 * 控制台管理、OneBot 接入、人格/预设/黑话管理、白名单、安全设置与工作区控制路由 (src/routes/console-admin.js)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, execFileSync, spawn as spawnDetached } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ONEBOT_PRESETS,
  ONEBOT_MODES,
  normalizeOneBotConfig,
  probeOneBotConnection,
  discoverLocalOneBotConfig,
  text,
} from '../onebot-client.js';
import {
  DEFAULT_ONEBOT_LAUNCHER_CONFIG,
  normalizeOneBotLauncherConfig,
} from '../onebot-launcher.js';
import {
  makePlatformKey,
  contactCompositeKey,
  validateRouteSessionTarget,
} from '../platform-key.js';
import {
  DEFAULT_WALLPAPER_PREFS,
  normalizeWallpaperPrefs,
} from '../wallpaper-engine.js';
import { createWallpaperRoutes } from './wallpaper-routes.js';
import {
  AGY_BACKEND_MODES,
  buildIsolatedAgyLoginCommand,
  buildWindowsDetachedLoginSpawnSpec,
  DEFAULT_AGY_MODEL,
  inspectBotAgyHomeCredentials,
  normalizeMaxConcurrentTurns,
  resolveDefaultBotAgyHome,
  resolveEffectiveBotAgyHome,
  syncBotAgyHomeCredentials,
  validateSafeAgyBinaryPath,
  validateSafeBotAgyHomePath,
} from '../agy-client.js';
import {
  isExternalChatBackendMode,
  maskExternalApiConfig,
  normalizeExternalApiConfig,
  probeExternalChatModels,
  testExternalChatConnectivity,
} from '../external-chat-backend.js';
import { resolveNodeRuntimeExecutable } from '../runtime-paths.js';
import { normalizeBiliConfig } from '../bili-client.js';
import { getBeijingParts } from '../agy-daily-schedule.js';
import { normalizeCompanionConfig } from '../companion-state.js';
import { STYLE_STATUS, normalizeGroupStyleConfig } from '../group-style.js';
import {
  listRoleSnapshots,
  readRoleSnapshot,
  roleCharStats,
  roleSectionReport,
  saveRoleSnapshot,
} from '../role-card.js';
import {
  convertCardToRoleMarkdown,
  createLorebookManager,
  inspectImportedCardWarnings,
  readSillyTavernCard,
} from '../lorebook.js';
import { manualDirCommand } from '../state-acl.mjs';
import { SENSITIVE_RE } from '../sensitive.js';
import { evaluateReplyGuard } from '../v2-hybrid-speedup.js';
import { createSlangEntry, normalizeSlangScope, SLANG_STATUS } from '../slang-learner.js';
import { filterRealFriends } from '../contacts-filter.js';
import { sendImageFile } from './image-response.js';

const AGY_DEFAULT_MODEL = DEFAULT_AGY_MODEL;
const AGY_DEFAULT_EFFORT = 'low';

const MAX_UI_CUSTOM_BG_BYTES = 8 * 1024 * 1024;
const UI_CUSTOM_BG_TYPES = Object.freeze([
  { ext: 'png', mime: 'image/png' },
  { ext: 'jpg', mime: 'image/jpeg' },
  { ext: 'webp', mime: 'image/webp' },
  { ext: 'gif', mime: 'image/gif' },
]);
const DEFAULT_UI_PREFS = Object.freeze({
  styleMode: 'liquid',
  theme: 'light',
  blur: 0,
  scrim: 28,
  cardOpacity: 62,
  frostedBlur: 20,
  simpleCardOpacity: 92,
  fit: 'cover',
  fileName: '',
});
const DEFAULT_UI_OPTICS = Object.freeze({
  refract: 1.20,
  disp: 0.32,
  rim: 0.82,
  svgScale: 22,
  curvature: 1.00,
  vibrancy: 1.35,
});

function clampRoundedNumber(raw, min, max, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampFloatNumber(raw, min, max, digits, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  const factor = Math.pow(10, digits);
  return Math.round(clamped * factor) / factor;
}

function normalizeUiOptics(input = {}, base = DEFAULT_UI_OPTICS) {
  const src = (input && typeof input === 'object' && !Array.isArray(input)) ? input : {};
  const fb = (base && typeof base === 'object' && !Array.isArray(base)) ? base : DEFAULT_UI_OPTICS;
  return {
    refract: clampFloatNumber(src.refract, 0, 2.2, 2, clampFloatNumber(fb.refract, 0, 2.2, 2, DEFAULT_UI_OPTICS.refract)),
    disp: clampFloatNumber(src.disp, 0, 1.0, 2, clampFloatNumber(fb.disp, 0, 1.0, 2, DEFAULT_UI_OPTICS.disp)),
    rim: clampFloatNumber(src.rim, 0.2, 1.5, 2, clampFloatNumber(fb.rim, 0.2, 1.5, 2, DEFAULT_UI_OPTICS.rim)),
    svgScale: clampRoundedNumber(src.svgScale, 0, 48, clampRoundedNumber(fb.svgScale, 0, 48, DEFAULT_UI_OPTICS.svgScale)),
    curvature: clampFloatNumber(src.curvature, 0.4, 1.8, 2, clampFloatNumber(fb.curvature, 0.4, 1.8, 2, DEFAULT_UI_OPTICS.curvature)),
    vibrancy: clampFloatNumber(src.vibrancy, 0.8, 2.2, 2, clampFloatNumber(fb.vibrancy, 0.8, 2.2, 2, DEFAULT_UI_OPTICS.vibrancy)),
  };
}

const VALID_UI_SIDEBAR_MODULES = Object.freeze(['daily', 'behavior', 'channels', 'ops']);
export const DEFAULT_UI_SIDEBAR = Object.freeze({
  mode: 'list',
  activeDrawerModule: 'daily',
  hiddenPluginsCollapsed: true,
  orderByModule: Object.freeze({}),
  expandedByModule: Object.freeze({}),
  hiddenPlugins: Object.freeze([]),
});

function sanitizeUiSidebarOrderMap(rawMap, fallbackMap) {
  const out = {};
  const seed = (fallbackMap && typeof fallbackMap === 'object' && !Array.isArray(fallbackMap)) ? fallbackMap : {};
  for (const mod of VALID_UI_SIDEBAR_MODULES) {
    if (!Array.isArray(seed[mod])) continue;
    const cleanSeed = [];
    const seenSeed = new Set();
    for (const item of seed[mod]) {
      const s = typeof item === 'string' ? item.trim() : '';
      if (!s || !/^[a-zA-Z0-9:_-]{1,64}$/.test(s) || seenSeed.has(s)) continue;
      seenSeed.add(s);
      cleanSeed.push(s);
      if (cleanSeed.length >= 48) break;
    }
    if (cleanSeed.length) out[mod] = cleanSeed;
  }
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out;
  for (const mod of VALID_UI_SIDEBAR_MODULES) {
    if (!Object.hasOwn(rawMap, mod)) continue;
    const arr = rawMap[mod];
    if (!Array.isArray(arr)) {
      delete out[mod];
      continue;
    }
    const clean = [];
    const seen = new Set();
    for (const item of arr) {
      const s = typeof item === 'string' ? item.trim() : '';
      if (!s || !/^[a-zA-Z0-9:_-]{1,64}$/.test(s) || seen.has(s)) continue;
      seen.add(s);
      clean.push(s);
      if (clean.length >= 48) break;
    }
    if (clean.length) out[mod] = clean;
    else delete out[mod];
  }
  return out;
}

function sanitizeUiSidebarExpandedMap(rawMap, fallbackMap) {
  const out = {};
  const seed = (fallbackMap && typeof fallbackMap === 'object' && !Array.isArray(fallbackMap)) ? fallbackMap : {};
  for (const mod of VALID_UI_SIDEBAR_MODULES) {
    if (typeof seed[mod] === 'boolean') out[mod] = seed[mod];
  }
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out;
  for (const mod of VALID_UI_SIDEBAR_MODULES) {
    if (!Object.hasOwn(rawMap, mod)) continue;
    if (typeof rawMap[mod] === 'boolean') out[mod] = rawMap[mod];
    else if (rawMap[mod] === null) delete out[mod];
  }
  return out;
}

function sanitizeUiHiddenPlugins(rawArr, fallbackArr) {
  const source = Array.isArray(rawArr) ? rawArr : (Array.isArray(fallbackArr) ? fallbackArr : []);
  const out = [];
  const seen = new Set();
  for (const item of source) {
    const s = typeof item === 'string' ? item.trim() : '';
    if (!s || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(s) || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 64) break;
  }
  return out;
}

export function normalizeUiSidebar(input = {}, base = DEFAULT_UI_SIDEBAR) {
  const src = (input && typeof input === 'object' && !Array.isArray(input)) ? input : {};
  const fb = (base && typeof base === 'object' && !Array.isArray(base)) ? base : DEFAULT_UI_SIDEBAR;
  const rawMode = typeof src.mode === 'string' ? src.mode.trim().toLowerCase() : '';
  const fbMode = fb.mode === 'drawer' ? 'drawer' : 'list';
  const mode = rawMode === 'drawer' ? 'drawer' : (rawMode === 'list' ? 'list' : fbMode);
  const rawMod = typeof src.activeDrawerModule === 'string' ? src.activeDrawerModule.trim().toLowerCase() : '';
  const fbMod = VALID_UI_SIDEBAR_MODULES.includes(fb.activeDrawerModule) ? fb.activeDrawerModule : 'daily';
  const activeDrawerModule = VALID_UI_SIDEBAR_MODULES.includes(rawMod) ? rawMod : fbMod;
  const hiddenPluginsCollapsed = typeof src.hiddenPluginsCollapsed === 'boolean'
    ? src.hiddenPluginsCollapsed
    : (typeof fb.hiddenPluginsCollapsed === 'boolean' ? fb.hiddenPluginsCollapsed : true);
  return {
    mode,
    activeDrawerModule,
    hiddenPluginsCollapsed,
    orderByModule: sanitizeUiSidebarOrderMap(src.orderByModule, fb.orderByModule),
    expandedByModule: sanitizeUiSidebarExpandedMap(src.expandedByModule, fb.expandedByModule),
    hiddenPlugins: sanitizeUiHiddenPlugins(src.hiddenPlugins, fb.hiddenPlugins),
  };
}

function normalizeUiPrefs(input = {}, base = DEFAULT_UI_PREFS) {
  const src = (input && typeof input === 'object' && !Array.isArray(input)) ? input : {};
  const fallback = (base && typeof base === 'object' && !Array.isArray(base)) ? base : DEFAULT_UI_PREFS;

  let styleMode = fallback.styleMode || 'liquid';
  const rawStyle = typeof src.styleMode === 'string' ? src.styleMode.trim().toLowerCase() : '';
  if (rawStyle === 'liquid' || rawStyle === 'frosted' || rawStyle === 'simple') {
    styleMode = rawStyle;
  } else if (typeof src.themeVariant === 'string') {
    const tv = src.themeVariant.trim().toLowerCase();
    if (tv === 'google-frosted-dark' || tv === 'google-frosted-light') styleMode = 'frosted';
    else if (tv === 'google-dark' || tv === 'google-light') styleMode = 'simple';
  }

  let theme = fallback.theme === 'dark' ? 'dark' : 'light';
  const rawTheme = typeof src.theme === 'string' ? src.theme.trim().toLowerCase() : '';
  if (rawTheme === 'light' || rawTheme === 'google-light' || rawTheme === 'google-frosted-light') {
    theme = 'light';
  } else if (rawTheme === 'dark' || rawTheme === 'google-dark' || rawTheme === 'google-frosted-dark') {
    theme = 'dark';
  }

  const fit = src.fit === 'contain'
    ? 'contain'
    : (src.fit === 'cover' ? 'cover' : (fallback.fit === 'contain' ? 'contain' : 'cover'));
  const fileName = typeof src.fileName === 'string'
    ? src.fileName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120)
    : (typeof fallback.fileName === 'string' ? fallback.fileName.slice(0, 120) : '');

  return {
    styleMode,
    theme,
    blur: clampRoundedNumber(src.blur, 0, 24, clampRoundedNumber(fallback.blur, 0, 24, DEFAULT_UI_PREFS.blur)),
    scrim: clampRoundedNumber(src.scrim, 0, 85, clampRoundedNumber(fallback.scrim, 0, 85, DEFAULT_UI_PREFS.scrim)),
    cardOpacity: clampRoundedNumber(src.cardOpacity, 36, 90, clampRoundedNumber(fallback.cardOpacity, 36, 90, DEFAULT_UI_PREFS.cardOpacity)),
    frostedBlur: clampRoundedNumber(src.frostedBlur, 0, 40, clampRoundedNumber(fallback.frostedBlur, 0, 40, DEFAULT_UI_PREFS.frostedBlur)),
    simpleCardOpacity: clampRoundedNumber(src.simpleCardOpacity, 20, 100, clampRoundedNumber(fallback.simpleCardOpacity, 20, 100, DEFAULT_UI_PREFS.simpleCardOpacity)),
    fit,
    fileName,
  };
}

function sniffUiBgMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (
    buf.length >= 8
    && buf[0] === 0x89
    && buf[1] === 0x50
    && buf[2] === 0x4e
    && buf[3] === 0x47
    && buf[4] === 0x0d
    && buf[5] === 0x0a
    && buf[6] === 0x1a
    && buf[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (buf.length >= 6) {
    const gifHdr = buf.subarray(0, 6).toString('ascii');
    if (gifHdr === 'GIF87a' || gifHdr === 'GIF89a') {
      return { ext: 'gif', mime: 'image/gif' };
    }
  }
  if (
    buf.length >= 12
    && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

function findPersistedUiBgFile(stateDir) {
  if (!stateDir) return null;
  for (const item of UI_CUSTOM_BG_TYPES) {
    const fp = path.join(stateDir, `ui-custom-bg.${item.ext}`);
    try {
      const st = fs.statSync(fp);
      if (st.isFile() && st.size > 0 && st.size <= MAX_UI_CUSTOM_BG_BYTES) {
        return {
          filePath: fp,
          ext: item.ext,
          mime: item.mime,
          bytes: st.size,
          mtimeMs: Math.round(st.mtimeMs),
        };
      }
    } catch {}
  }
  return null;
}

function atomicWriteBinaryFile(filePath, buf) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, buf, { mode: 0o600 });
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.rmSync(filePath, { force: true }); } catch {}
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (renameErr) {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
      throw renameErr || err;
    }
  }
}

/**
 * 创建控制台管理与 OneBot 配置路由处理器。
 * @param {object} ctx - 共享桥接上下文（可变状态实时读取 ctx 属性）
 */
function resolveWindowsDefaultBrowserExe() {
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

export function createConsoleAdminRoutes(ctx) {
  let wallpaperHandler = null;
  const getWallpaperHandler = () => {
    if (!wallpaperHandler) wallpaperHandler = createWallpaperRoutes(ctx);
    return wallpaperHandler;
  };
  return async function handleConsoleAdminRoutes(req, _res, url, { readBody, sendJson }) {
    const cfg = ctx.cfg;
    const ROOT = ctx.ROOT;
    const STATE_DIR = ctx.STATE_DIR;
    const api = ctx.api;
    const bot = ctx.bot;
    const isAgyBackend = Boolean(ctx.isAgyBackend);
    const readConfigObject = ctx.readConfigObject;
    const readJsonSafe = ctx.readJsonSafe;
    const atomicWriteJson = ctx.atomicWriteJson;
    const atomicWriteText = ctx.atomicWriteText;
    const unwrap = ctx.unwrap;
    const withTimeout = ctx.withTimeout;
    const DSH_CONTROL_TIMEOUT_MS = ctx.DSH_CONTROL_TIMEOUT_MS;
    const log = ctx.log;

    // ── OneBot v11 可视化接入配置、在线测试、联系人拉取与内部只读代理 ─────
    if (req.method === 'GET' && url.pathname === '/api/onebot/config') {
      const ob = normalizeOneBotConfig(cfg.onebot);
      sendJson({
        ok: true,
        onebot: {
          preset: ob.preset,
          mode: ob.mode,
          wsUrl: ob.wsUrl,
          httpUrl: ob.httpUrl,
          reversePath: ob.reversePath,
          hasToken: Boolean(ob.accessToken),
          hasHttpToken: Boolean(ob.httpAccessToken),
          tokenInQuery: ob.tokenInQuery,
          silenceWarnMs: ob.silenceWarnMs,
        },
        consolePort: ctx.boundBridgePort,
        reverseWsUrl: `ws://127.0.0.1:${ctx.boundBridgePort}${ob.reversePath}`,
        presets: ONEBOT_PRESETS,
        modes: ONEBOT_MODES,
        health: ctx.onebotHealthSnapshot(),
        self: bot?.selfInfo || (ctx.selfUserId ? { user_id: ctx.selfUserId, nickname: ctx.selfDisplayName } : null),
        implementation: bot?.peerImplementation || null,
        agy: await (async () => {
          const ls = await api.refreshClientLsStatus({ force: false });
          const live = api.getLiveStatus?.() || {};
          const iso = resolveEffectiveBotAgyHome(cfg.agy || {}, { dataDir: ROOT });
          const targetHome = iso.effectiveHome || iso.defaultHome;
          const targetCreds = inspectBotAgyHomeCredentials(targetHome);
          const desktopCreds = inspectBotAgyHomeCredentials(os.homedir());
          const loginCommand = buildIsolatedAgyLoginCommand({
            binaryPath: live.binaryPath || cfg.agy?.binaryPath || '',
            botAgyHome: targetHome,
          });
          return {
            backendMode: api.backendMode || cfg.agy?.backendMode || 'auto',
            activeBackend: live.backend || 'client-ls',
            clientLsConnected: Boolean(ls.connected),
            clientLsAddress: ls.address || '',
            binaryPath: cfg.agy?.binaryPath || '',
            resolvedBinaryPath: live.binaryPath || '',
            binaryExists: Boolean(live.binaryExists),
            model: live.defaultModel || cfg.agy?.model || AGY_DEFAULT_MODEL,
            agyModel: cfg.agy?.model || AGY_DEFAULT_MODEL,
            effort: cfg.agy?.effort || AGY_DEFAULT_EFFORT,
            externalApi: api.getExternalApiConfig?.({ maskSecret: true }) || maskExternalApiConfig(cfg.agy?.externalApi),
            quotaFallbackActive: Boolean(live.quotaFallbackActive),
            quotaFallbackBackend: live.quotaFallbackBackend || '',
            botAgyHomeEnabled: iso.enabled,
            botAgyHome: iso.effectiveHome,
            botAgyHomePath: iso.customPath,
            botAgyHomeDefault: iso.defaultHome,
            botAgyHomeStatus: {
              isolated: iso.enabled,
              effectiveHome: iso.effectiveHome,
              targetHome,
              exists: targetCreds.exists,
              hasCredentials: targetCreds.hasCredentials,
              credentialFilesCount: targetCreds.credentialFiles.length,
              credentialFiles: targetCreds.credentialFiles,
              hasThirdPartyPluginsOrHooks: targetCreds.hasThirdPartyPluginsOrHooks,
              lastSyncedAt: targetCreds.lastSyncedAt,
              desktopHasCredentials: desktopCreds.hasCredentials,
              desktopCredentialFilesCount: desktopCreds.credentialFiles.length,
              loginCommand,
            },
          };
        })(),
        dataDir: ROOT,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/onebot/config') {
      const body = await readBody();
      const prev = normalizeOneBotConfig(cfg.onebot);
      const hasExplicitAccessToken = typeof body.accessToken === 'string' && body.accessToken.trim() !== '';
      const hasExplicitHttpToken = typeof body.httpAccessToken === 'string' && body.httpAccessToken.trim() !== '';
      let nextToken = prev.accessToken;
      let nextHttpTok = prev.httpAccessToken;
      if (body.clearToken === true) {
        nextToken = '';
        nextHttpTok = '';
      } else {
        if (hasExplicitAccessToken) {
          nextToken = body.accessToken.trim();
          nextHttpTok = hasExplicitHttpToken ? body.httpAccessToken.trim() : '';
        } else if (hasExplicitHttpToken) {
          nextHttpTok = body.httpAccessToken.trim();
        }
      }
      let nextOb = normalizeOneBotConfig({
        preset: body.preset ?? prev.preset,
        mode: body.mode ?? prev.mode,
        wsUrl: body.wsUrl !== undefined ? body.wsUrl : prev.wsUrl,
        httpUrl: body.httpUrl !== undefined ? body.httpUrl : prev.httpUrl,
        reversePath: body.reversePath !== undefined ? body.reversePath : prev.reversePath,
        accessToken: nextToken,
        httpAccessToken: nextHttpTok,
        tokenInQuery: body.tokenInQuery !== undefined ? Boolean(body.tokenInQuery) : prev.tokenInQuery,
        silenceWarnMs: body.silenceWarnMs ?? prev.silenceWarnMs,
      });
      const runReconfigure = async (targetOb) => {
        let t = null;
        try {
          return await Promise.race([
            bot.reconfigure(targetOb),
            new Promise((resolve) => {
              t = setTimeout(() => resolve({
                ...bot.activeTransportSummary,
                lastError: bot.lastError || '连接切换耗时较长，后台继续重连中',
              }), 11_000);
            }),
          ]);
        } finally {
          if (t) clearTimeout(t);
        }
      };
      let summary = await runReconfigure(nextOb);
      let autoImportedFrom = null;

      if (
        !hasExplicitAccessToken
        && !body.clearToken
        && nextOb.mode !== 'ws-reverse'
        && !bot.isConnected
        && (!nextOb.accessToken || /401|403|鉴权/.test(String(summary?.lastError || '')))
      ) {
        try {
          const autoCfg = await discoverLocalOneBotConfig('', { preferredPreset: nextOb.preset });
          if (autoCfg?.ok && autoCfg.accessToken) {
            const foundTok = autoCfg.accessToken;
            const foundHTok = autoCfg.httpAccessToken || '';
            const candidateOb = normalizeOneBotConfig({
              ...nextOb,
              wsUrl: body.wsUrl || autoCfg.wsUrl || nextOb.wsUrl,
              httpUrl: body.httpUrl !== undefined ? (body.httpUrl || autoCfg.httpUrl) : (autoCfg.httpUrl || nextOb.httpUrl),
              accessToken: foundTok,
              httpAccessToken: foundHTok,
            });
            const retrySummary = await bot.reconfigure(candidateOb);
            if (bot.isConnected) {
              nextOb = candidateOb;
              summary = retrySummary;
              autoImportedFrom = `${autoCfg.framework} (${autoCfg.fileName})`;
              log(`控制台：已自动从本机 ${autoImportedFrom} 同步令牌并成功建立连接`);
            } else {
              await bot.reconfigure(nextOb);
            }
          }
        } catch {}
      }

      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      const existingLauncher = file.onebot && typeof file.onebot === 'object' ? file.onebot.launcher : undefined;
      file.onebot = existingLauncher !== undefined ? { ...nextOb, launcher: existingLauncher } : nextOb;
      atomicWriteJson(configFile, file);
      cfg.onebot = nextOb;
      if (ctx.wechatBot && prev.accessToken !== nextOb.accessToken) {
        try {
          const { accessToken } = nextOb;
          await ctx.wechatBot.reconfigure({
            mode: 'ws-reverse',
            reversePath: cfg.wechat?.reversePath || '/onebot/v11/wechat',
            strictReversePath: true,
            accessToken,
          });
        } catch {}
      }
      ctx.onebotHealth.connected = Boolean(bot.isConnected);
      if (bot.selfInfo?.nickname) {
        ctx.selfNickname = String(bot.selfInfo.nickname).toLowerCase();
        ctx.selfDisplayName = String(bot.selfInfo.nickname).trim();
      }
      if (bot.selfInfo?.user_id != null) {
        ctx.selfUserId = String(bot.selfInfo.user_id);
      }
      log(`控制台：已更新 OneBot 接入配置（preset=${nextOb.preset}, mode=${nextOb.mode}, connected=${Boolean(bot.isConnected)}）`);
      sendJson({
        ok: true,
        autoImportedFrom,
        onebot: {
          ...nextOb,
          accessToken: undefined,
          httpAccessToken: undefined,
          hasToken: Boolean(nextOb.accessToken),
          hasHttpToken: Boolean(nextOb.httpAccessToken),
        },
        reverseWsUrl: `ws://127.0.0.1:${ctx.boundBridgePort}${nextOb.reversePath}`,
        transport: summary,
        self: bot.selfInfo || (ctx.selfUserId ? { user_id: ctx.selfUserId, nickname: ctx.selfDisplayName } : null),
        implementation: bot.peerImplementation || null,
        health: ctx.onebotHealthSnapshot(),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/onebot/reset') {
      const prev = normalizeOneBotConfig(cfg.onebot);
      const { onebot: cleanOb, transport } = bot.resetConnection({ silenceWarnMs: prev.silenceWarnMs });

      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      const existingLauncher = file.onebot && typeof file.onebot === 'object' ? file.onebot.launcher : undefined;
      file.onebot = existingLauncher !== undefined ? { ...cleanOb, launcher: existingLauncher } : cleanOb;
      atomicWriteJson(configFile, file);
      cfg.onebot = cleanOb;

      ctx.onebotHealth.connected = false;
      ctx.onebotHealth.lastPacketAt = 0;
      ctx.onebotHealth.lastPacketKind = '';
      ctx.onebotHealth.accountOnline = null;
      ctx.onebotHealth.good = null;
      ctx.onebotHealth.goodSource = '';
      ctx.onebotHealth.goodError = '';
      ctx.onebotHealth.goodCheckedAt = 0;
      ctx.onebotHealth.degraded = false;
      ctx.onebotHealth.reason = '';
      ctx.selfUserId = '';
      ctx.selfNickname = '';
      ctx.selfDisplayName = '';

      log('控制台：已一键清理旧 OneBot 连接配置并断开现有连接');
      sendJson({
        ok: true,
        onebot: {
          ...cleanOb,
          accessToken: undefined,
          httpAccessToken: undefined,
          hasToken: false,
          hasHttpToken: false,
        },
        reverseWsUrl: `ws://127.0.0.1:${ctx.boundBridgePort}${cleanOb.reversePath}`,
        transport,
        self: null,
        implementation: null,
        health: ctx.onebotHealthSnapshot(),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/onebot/test') {
      const body = await readBody();
      const prev = normalizeOneBotConfig(cfg.onebot);
      const hasExplicitAccessToken = typeof body.accessToken === 'string' && body.accessToken.trim() !== '';
      const hasExplicitHttpToken = typeof body.httpAccessToken === 'string' && body.httpAccessToken.trim() !== '';
      let testToken = prev.accessToken;
      let testHttpTok = prev.httpAccessToken;
      if (body.clearToken === true) {
        testToken = '';
        testHttpTok = '';
      } else {
        if (hasExplicitAccessToken) {
          testToken = body.accessToken.trim();
          testHttpTok = hasExplicitHttpToken ? body.httpAccessToken.trim() : '';
        } else if (hasExplicitHttpToken) {
          testHttpTok = body.httpAccessToken.trim();
        }
      }
      const candidate = normalizeOneBotConfig({
        preset: body.preset ?? prev.preset,
        mode: body.mode ?? prev.mode,
        wsUrl: body.wsUrl !== undefined ? body.wsUrl : prev.wsUrl,
        httpUrl: body.httpUrl !== undefined ? body.httpUrl : prev.httpUrl,
        reversePath: body.reversePath !== undefined ? body.reversePath : prev.reversePath,
        accessToken: testToken,
        httpAccessToken: testHttpTok,
        tokenInQuery: body.tokenInQuery !== undefined ? Boolean(body.tokenInQuery) : prev.tokenInQuery,
      });
      const probeRes = await probeOneBotConnection(candidate, bot);
      sendJson(probeRes);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/onebot/import-local') {
      const body = await readBody();
      const detected = await discoverLocalOneBotConfig(body.path ?? '', { preferredPreset: body.preset ?? '' });
      sendJson(detected, detected.ok ? 200 : 404);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/onebot/contacts') {
      const qqAvailable = Boolean(bot.isConnected || cfg.onebot?.httpUrl);
      const wxAvailable = Boolean(ctx.wechatBot?.isConnected);
      if (!qqAvailable && !wxAvailable) {
        sendJson({ ok: false, connected: false, error: 'QQ 与微信均尚未连接，请先完成第 2 步连接或启动微信通道后再拉取列表' });
        return true;
      }
      let groups = [];
      let friends = [];
      const [gRes, fRes, wxGRes, wxFRes] = await Promise.allSettled([
        qqAvailable ? bot.getGroupList({ timeoutMs: 5000 }) : Promise.resolve(null),
        qqAvailable ? bot.getFriendList({ timeoutMs: 5000 }) : Promise.resolve(null),
        wxAvailable ? ctx.wechatBot.getGroupList({ timeoutMs: 5000 }) : Promise.resolve(null),
        wxAvailable ? ctx.wechatBot.getFriendList({ timeoutMs: 5000 }) : Promise.resolve(null),
      ]);
      const seenGroupKeys = new Set();
      if (gRes.status === 'fulfilled' && Array.isArray(gRes.value)) {
        for (const g of gRes.value) {
          const gid = String(g.group_id ?? '').trim();
          if (!gid) continue;
          ctx.qqEntityIds?.groups?.add(gid);
          const cKey = contactCompositeKey('qq', gid);
          if (!cKey || seenGroupKeys.has(cKey)) continue;
          seenGroupKeys.add(cKey);
          groups.push({
            group_id: gid,
            group_name: String(g.group_name ?? ''),
            member_count: Number(g.member_count) || 0,
            platform: 'qq',
            contactKey: cKey,
            sessionKey: makePlatformKey('qq', 'group', gid),
          });
        }
      }
      if (wxGRes.status === 'fulfilled' && Array.isArray(wxGRes.value)) {
        for (const g of wxGRes.value) {
          const gid = String(g.group_id ?? '').trim();
          if (!gid) continue;
          ctx.wechatEntityIds?.groups?.add(gid);
          const cKey = contactCompositeKey('wechat', gid);
          if (!cKey || seenGroupKeys.has(cKey)) continue;
          seenGroupKeys.add(cKey);
          groups.push({
            group_id: gid,
            group_name: `[微信] ${String(g.group_name ?? '')}`.trim(),
            member_count: Number(g.member_count) || 0,
            platform: 'wechat',
            contactKey: cKey,
            sessionKey: makePlatformKey('wechat', 'group', gid),
          });
        }
      }
      const seenFriendKeys = new Set();
      if (fRes.status === 'fulfilled' && Array.isArray(fRes.value)) {
        for (const f of filterRealFriends(
          fRes.value.map((item) => ({
            user_id: String(item.user_id ?? '').trim(),
            nickname: String(item.nickname ?? ''),
            remark: String(item.remark ?? ''),
            is_device: item.is_device,
            isDevice: item.isDevice,
            categoryId: item.categoryId,
            category_id: item.category_id,
          })).filter((item) => item.user_id),
        )) {
          ctx.qqEntityIds?.friends?.add(f.user_id);
          const cKey = contactCompositeKey('qq', f.user_id);
          if (!cKey || seenFriendKeys.has(cKey)) continue;
          seenFriendKeys.add(cKey);
          friends.push({
            ...f,
            platform: 'qq',
            contactKey: cKey,
            sessionKey: makePlatformKey('qq', 'private', f.user_id),
          });
        }
      }
      if (wxFRes.status === 'fulfilled' && Array.isArray(wxFRes.value)) {
        for (const f of wxFRes.value) {
          const uid = String(f.user_id ?? '').trim();
          if (!uid) continue;
          ctx.wechatEntityIds?.friends?.add(uid);
          const cKey = contactCompositeKey('wechat', uid);
          if (!cKey || seenFriendKeys.has(cKey)) continue;
          seenFriendKeys.add(cKey);
          friends.push({
            user_id: uid,
            nickname: `[微信] ${String(f.nickname ?? '')}`.trim(),
            remark: String(f.remark ?? ''),
            platform: 'wechat',
            contactKey: cKey,
            sessionKey: makePlatformKey('wechat', 'private', uid),
          });
        }
      }
      const anyFulfilled = [gRes, fRes, wxGRes, wxFRes].some((r) => r.status === 'fulfilled' && r.value !== null);
      if (!anyFulfilled) {
        sendJson({
          ok: false,
          connected: Boolean(bot.isConnected || ctx.wechatBot?.isConnected),
          error: 'OneBot 协议端响应超时或鉴权未通过，请检查 Access Token 与连接状态',
        });
        return true;
      }
      if (anyFulfilled) {
        ctx.applyContactsSnapshot({
          friends: (fRes.status === 'fulfilled' || wxFRes.status === 'fulfilled') ? friends : null,
          groups: ((gRes.status === 'fulfilled' || wxGRes.status === 'fulfilled') && groups.length > 0) ? groups : null,
          persist: true,
        });
        ctx.memContactsCache.at = Date.now();
      }
      sendJson({
        ok: true,
        connected: true,
        qqConnected: Boolean(bot.isConnected),
        wechatConnected: Boolean(ctx.wechatBot?.isConnected),
        self: bot.selfInfo || (ctx.selfUserId ? { user_id: ctx.selfUserId, nickname: ctx.selfDisplayName } : null),
        wechatSelf: ctx.wechatBot?.selfInfo || null,
        groups,
        friends,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/onebot/proxy') {
      const body = await readBody();
      const action = String(body.action ?? '').trim();
      const READONLY_PROXY_ACTIONS = new Set(['get_login_info', 'get_status', 'get_version_info', 'get_group_list', 'get_group_msg_history']);
      if (!READONLY_PROXY_ACTIONS.has(action)) {
        sendJson({ ok: false, error: `不允许通过内部代理执行动作: ${action}` }, 403);
        return true;
      }
      try {
        const data = await bot.call(action, body.params ?? {}, { timeoutMs: 12000 });
        sendJson({
          ok: true,
          mode: cfg.onebot?.mode || 'ws-reverse',
          implementation: bot.peerImplementation || null,
          data,
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 502, { safeError: true });
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/onebot/launcher/wechat-info') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const routeDir = path.dirname(fileURLToPath(import.meta.url));
      const bridgeScript = path.resolve(routeDir, '..', '..', 'sidecars', 'wechat-bridge', 'bridge.mjs');
      const bridgeDir = path.dirname(bridgeScript);
      const stateDir = ctx.STATE_DIR || path.join(ROOT, 'state');
      const configFile = path.join(ROOT, 'config.json');
      const port = Number(cfg.consolePort) || 3120;
      const revPathRaw = String(cfg.onebot?.reversePath || '/onebot/v11/ws').trim();
      const revPath = (revPathRaw.startsWith('/') ? revPathRaw : `/${revPathRaw}`).replace(/\/+$/, '') || '/onebot/v11/ws';
      const wsUrl = `ws://127.0.0.1:${port}${revPath}`;

      const nodeRuntime = resolveNodeRuntimeExecutable();
      const envInfo = await new Promise((resolve) => {
        execFile(nodeRuntime.command, [bridgeScript, '--check-env'], {
          timeout: 7000,
          windowsHide: true,
          env: { ...process.env, ...nodeRuntime.env },
        }, (err, stdout) => {
          if (err || !stdout) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(String(stdout).trim());
            resolve(parsed && typeof parsed === 'object' ? parsed : null);
          } catch {
            resolve(null);
          }
        });
      });

      const executablePath = nodeRuntime.command;
      const q = (s) => (/\s/.test(s) ? `"${s}"` : s);
      const args = [
        q(bridgeScript),
        '--mode', 'auto',
        '--ws-url', wsUrl,
        '--state-dir', q(stateDir),
        '--config-file', q(configFile),
      ].join(' ');

      const dualRevRaw = String(cfg.wechat?.reversePath || '/onebot/v11/wechat').trim();
      const dualRevPath = (dualRevRaw.startsWith('/') ? dualRevRaw : `/${dualRevRaw}`).replace(/\/+$/, '') || '/onebot/v11/wechat';
      const dualWsUrl = `ws://127.0.0.1:${port}${dualRevPath}`;

      sendJson({
        ok: true,
        platform: process.platform,
        zeroDep: true,
        bridgeScript,
        executablePath,
        args,
        cwd: bridgeDir,
        wsUrl,
        dualWsUrl,
        env: envInfo || {
          ok: true,
          platform: process.platform,
          nodeVersion: process.versions.node,
          nativeEngine: process.platform === 'win32' ? 'dotnet-uia' : (process.platform === 'darwin' ? 'macos-ax' : 'none'),
          nativeReady: process.platform === 'win32' || process.platform === 'darwin',
          wechatRunning: false,
          wechatProcess: '',
        },
      });
      return true;
    }

    // ── 微信独立双通道管理 API（可与 QQ 同时登录在线） ────────────────────
    if (req.method === 'GET' && url.pathname === '/api/wechat/status') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      let envInfo = null;
      if (url.searchParams.get('probeEnv') === '1') {
        const routeDir = path.dirname(fileURLToPath(import.meta.url));
        const bridgeScript = path.resolve(routeDir, '..', '..', 'sidecars', 'wechat-bridge', 'bridge.mjs');
        const nodeRuntime = resolveNodeRuntimeExecutable();
        envInfo = await new Promise((resolve) => {
          execFile(nodeRuntime.command, [bridgeScript, '--check-env'], {
            timeout: 7000,
            windowsHide: true,
            env: { ...process.env, ...nodeRuntime.env },
          }, (err, stdout) => {
            if (err || !stdout) { resolve(null); return; }
            try {
              const parsed = JSON.parse(String(stdout).trim());
              resolve(parsed && typeof parsed === 'object' ? parsed : null);
            } catch {
              resolve(null);
            }
          });
        });
      }
      const snap = ctx.wechatHealthSnapshot ? ctx.wechatHealthSnapshot() : { connected: false };
      sendJson({
        ok: true,
        config: ctx.normalizeWechatConfig ? ctx.normalizeWechatConfig(cfg.wechat ?? {}) : (cfg.wechat || {}),
        health: snap,
        status: ctx.wechatLauncher ? ctx.wechatLauncher.getStatus() : { running: false, pid: null, logCount: 0 },
        logs: ctx.wechatLauncher ? ctx.wechatLauncher.getLogs(120) : [],
        env: envInfo,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/wechat/config') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const incoming = (body && typeof body.config === 'object' && body.config) ? body.config : body;
      const next = ctx.normalizeWechatConfig
        ? ctx.normalizeWechatConfig(incoming, cfg.wechat ?? {})
        : { ...(cfg.wechat || {}), ...incoming };
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      file.wechat = next;
      atomicWriteJson(configFile, file);
      cfg.wechat = next;
      if (ctx.wechatBot) {
        try {
          await ctx.wechatBot.reconfigure({
            mode: 'ws-reverse',
            reversePath: next.reversePath || '/onebot/v11/wechat',
            strictReversePath: true,
            accessToken: cfg.onebot?.accessToken || '',
          });
        } catch {}
      }
      log(`控制台：已更新微信双端通道配置 (enabled=${next.enabled}, autoStart=${next.autoStart}, selfName=${next.selfName})`);
      sendJson({
        ok: true,
        config: next,
        health: ctx.wechatHealthSnapshot ? ctx.wechatHealthSnapshot() : { connected: false },
        status: ctx.wechatLauncher ? ctx.wechatLauncher.getStatus() : { running: false },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/wechat/action') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      if (!ctx.wechatLauncher) {
        sendJson({ ok: false, error: '微信并发通道托管器未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const action = String(body?.action || '').trim();
      try {
        if ((action === 'start' || action === 'restart') && !cfg.wechat?.enabled) {
          const next = ctx.normalizeWechatConfig
            ? ctx.normalizeWechatConfig({ ...(cfg.wechat || {}), enabled: true }, cfg.wechat ?? {})
            : { ...(cfg.wechat || {}), enabled: true };
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          file.wechat = next;
          atomicWriteJson(configFile, file);
          cfg.wechat = next;
        }
        let res;
        if (action === 'start') res = await ctx.wechatLauncher.start({ manual: true });
        else if (action === 'stop') res = await ctx.wechatLauncher.stop();
        else if (action === 'restart') res = await ctx.wechatLauncher.restart();
        else if (action === 'clear_logs') res = ctx.wechatLauncher.clearLogs();
        else {
          sendJson({ ok: false, error: `未知微信通道动作: ${action}` }, 400);
          return true;
        }
        sendJson({
          ok: true,
          action,
          ...(res && typeof res === 'object' ? res : {}),
          health: ctx.wechatHealthSnapshot ? ctx.wechatHealthSnapshot() : { connected: false },
          status: ctx.wechatLauncher.getStatus(),
          logs: ctx.wechatLauncher.getLogs(120),
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/onebot/launcher') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const launcherCfg = normalizeOneBotLauncherConfig(cfg.onebotLauncher ?? DEFAULT_ONEBOT_LAUNCHER_CONFIG);
      sendJson({
        ok: true,
        config: launcherCfg,
        status: ctx.onebotLauncher ? ctx.onebotLauncher.getStatus() : { running: false, pid: null, logCount: 0 },
        logs: ctx.onebotLauncher ? ctx.onebotLauncher.getLogs(120) : [],
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/onebot/launcher/config') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const incoming = (body && typeof body.config === 'object' && body.config) ? body.config : body;
      const next = normalizeOneBotLauncherConfig(incoming, cfg.onebotLauncher ?? DEFAULT_ONEBOT_LAUNCHER_CONFIG);
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      file.onebot = { ...(file.onebot && typeof file.onebot === 'object' ? file.onebot : {}), launcher: next };
      ctx.atomicWriteJson(configFile, file);
      cfg.onebotLauncher = next;
      log(`控制台：已保存协议端后台托管配置 (enabled=${next.enabled}, path=${next.executablePath ? path.basename(next.executablePath) : '未配置'})`);
      sendJson({
        ok: true,
        config: next,
        status: ctx.onebotLauncher ? ctx.onebotLauncher.getStatus() : { running: false },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/onebot/launcher/action') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      if (!ctx.onebotLauncher) {
        sendJson({ ok: false, error: '协议端托管模块未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const action = String(body?.action || '').trim();
      try {
        let res;
        if (action === 'start') res = await ctx.onebotLauncher.start({ manual: true });
        else if (action === 'stop') res = await ctx.onebotLauncher.stop();
        else if (action === 'restart') res = await ctx.onebotLauncher.restart();
        else if (action === 'clear_logs') res = ctx.onebotLauncher.clearLogs();
        else {
          sendJson({ ok: false, error: `未知托管动作: ${action}` }, 400);
          return true;
        }
        sendJson({
          ok: true,
          action,
          ...(res && typeof res === 'object' ? res : {}),
          status: ctx.onebotLauncher.getStatus(),
          logs: ctx.onebotLauncher.getLogs(120),
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/agy/config') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const rawBin = body.binaryPath !== undefined ? String(body.binaryPath ?? '').trim() : String(cfg.agy?.binaryPath ?? '').trim();
      const binCheck = validateSafeAgyBinaryPath(rawBin, { checkExists: Boolean(rawBin && /[\\/]/.test(rawBin)) });
      if (!binCheck.ok) {
        sendJson({ ok: false, error: binCheck.error }, 400);
        return true;
      }
      const prevIso = resolveEffectiveBotAgyHome(cfg.agy || {}, { dataDir: ROOT });
      const defaultIsoHome = resolveDefaultBotAgyHome(ROOT);
      let nextIsoEnabled = prevIso.enabled;
      if (body.botAgyHomeEnabled !== undefined) {
        nextIsoEnabled = Boolean(body.botAgyHomeEnabled);
      } else if (body.botAgyHome !== undefined && body.botAgyHomePath === undefined) {
        nextIsoEnabled = Boolean(String(body.botAgyHome ?? '').trim());
      }
      let rawCustomHome = prevIso.customPath;
      if (body.botAgyHomePath !== undefined) {
        rawCustomHome = String(body.botAgyHomePath ?? '').trim();
      } else if (body.botAgyHome !== undefined) {
        rawCustomHome = String(body.botAgyHome ?? '').trim();
      }
      const homeCheck = validateSafeBotAgyHomePath(rawCustomHome, {
        dataDir: ROOT,
        workspaceDir: cfg.agy?.workspaceDir || path.join(ROOT, 'cat-workspace'),
      });
      if (!homeCheck.ok) {
        sendJson({ ok: false, error: homeCheck.error }, 400);
        return true;
      }
      const normalizedCustomPath = (homeCheck.value && homeCheck.value !== defaultIsoHome) ? rawCustomHome : '';
      const effectiveBotHome = nextIsoEnabled ? (homeCheck.value || defaultIsoHome) : '';

      const validModes = AGY_BACKEND_MODES;
      const prevBackendMode = api.backendMode || cfg.agy?.backendMode || 'auto';
      const nextBackendMode = validModes.includes(String(body.backendMode || '').trim())
        ? String(body.backendMode).trim()
        : prevBackendMode;
      const prevExtCfg = api.getExternalApiConfig?.({ maskSecret: false })
        || normalizeExternalApiConfig(cfg.agy?.externalApi);
      const nextExtCfg = (body.externalApi && typeof body.externalApi === 'object' && !Array.isArray(body.externalApi))
        ? normalizeExternalApiConfig(body.externalApi, prevExtCfg)
        : prevExtCfg;
      if (nextExtCfg.openaiApiKey) ctx.rememberProtectedCredential?.(nextExtCfg.openaiApiKey);
      if (nextExtCfg.geminiApiKey) ctx.rememberProtectedCredential?.(nextExtCfg.geminiApiKey);
      const resolvedBin = ctx.safeResolveAgyBinary(rawBin);
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      const nextAgy = {
        ...(file.agy ?? {}),
        backendMode: nextBackendMode,
        binaryPath: rawBin,
        botAgyHomeEnabled: nextIsoEnabled,
        botAgyHomePath: normalizedCustomPath,
        botAgyHome: effectiveBotHome,
        externalApi: nextExtCfg,
      };
      if (body.maxConcurrentTurns !== undefined) {
        const nextMax = normalizeMaxConcurrentTurns(body.maxConcurrentTurns, 2);
        nextAgy.maxConcurrentTurns = nextMax;
        if (!cfg.agy || typeof cfg.agy !== 'object') cfg.agy = {};
        cfg.agy.maxConcurrentTurns = nextMax;
        api.setMaxConcurrentTurns?.(nextMax);
      }
      const extModeActive = isExternalChatBackendMode(nextBackendMode);
      const activeDshProvider = extModeActive ? nextBackendMode : 'antigravity';
      const activeDshModel = nextBackendMode === 'openai-compat'
        ? nextExtCfg.openaiModel
        : (nextBackendMode === 'gemini-api' ? nextExtCfg.geminiModel : (cfg.agy?.model || DEFAULT_AGY_MODEL));
      file.agy = nextAgy;
      file.dsh = { ...(file.dsh ?? {}), provider: activeDshProvider, model: activeDshModel };
      atomicWriteJson(configFile, file);
      if (!cfg.agy || typeof cfg.agy !== 'object') cfg.agy = {};
      cfg.agy.backendMode = nextBackendMode;
      cfg.agy.binaryPath = resolvedBin;
      cfg.agy.botAgyHomeEnabled = nextIsoEnabled;
      cfg.agy.botAgyHomePath = normalizedCustomPath;
      cfg.agy.botAgyHome = effectiveBotHome;
      cfg.agy.externalApi = nextExtCfg;
      cfg.dsh = { ...(cfg.dsh ?? {}), provider: activeDshProvider, model: activeDshModel };
      api.setExternalApiConfig?.(nextExtCfg, { replace: true });
      api.setBackendMode(nextBackendMode);
      api.binaryPath = resolvedBin;
      api.setBotAgyHome?.(effectiveBotHome);
      if (
        prevBackendMode !== nextBackendMode
        || prevExtCfg.openaiModel !== nextExtCfg.openaiModel
        || prevExtCfg.geminiModel !== nextExtCfg.geminiModel
      ) {
        ctx.modelSelectionEpoch = (Number(ctx.modelSelectionEpoch) || 0) + 1;
      }

      let credentialSync = null;
      if (nextIsoEnabled && effectiveBotHome && body.autoSyncCredentials !== false) {
        const existingCreds = inspectBotAgyHomeCredentials(effectiveBotHome);
        if (!existingCreds.hasCredentials || body.syncCredentials === true) {
          const syncRes = syncBotAgyHomeCredentials({
            targetHomeDir: effectiveBotHome,
            dataDir: ROOT,
            workspaceDir: cfg.agy?.workspaceDir || path.join(ROOT, 'cat-workspace'),
          });
          if (syncRes.ok) {
            credentialSync = {
              syncedCount: syncRes.syncedCount,
              hasCredentials: syncRes.hasCredentials,
              desktopHasCredentials: syncRes.desktopHasCredentials,
              syncedAt: syncRes.syncedAt,
            };
            log(`控制台：已为独立隔离目录同步桌面端登录凭据 (synced=${syncRes.syncedCount}, hasCreds=${syncRes.hasCredentials})`);
          }
        }
      }

      const ls = await api.refreshClientLsStatus({ force: true });
      await ctx.checkDsh();
      const live = api.getLiveStatus?.() || {};
      const targetHomeForStatus = effectiveBotHome || defaultIsoHome;
      const targetCreds = inspectBotAgyHomeCredentials(targetHomeForStatus);
      const desktopCreds = inspectBotAgyHomeCredentials(os.homedir());
      const loginCommand = buildIsolatedAgyLoginCommand({
        binaryPath: resolvedBin || rawBin || '',
        botAgyHome: targetHomeForStatus,
      });
      log(`控制台：已更新 AI 推理引擎 -> mode=${nextBackendMode}, active=${live.backend}, isolatedHome=${nextIsoEnabled ? 'on' : 'off'}, clientLs=${ls.connected ? ls.address : 'offline'}, cli=${live.binaryExists ? 'ready' : 'missing'}`);
      sendJson({
        ok: true,
        backendMode: nextBackendMode,
        activeBackend: live.backend,
        clientLsConnected: Boolean(ls.connected),
        clientLsAddress: ls.address || '',
        binaryPath: resolvedBin,
        resolvedBinaryPath: live.binaryPath || resolvedBin,
        configuredPath: rawBin,
        binaryExists: Boolean(live.binaryExists),
        maxConcurrentTurns: cfg.agy.maxConcurrentTurns ?? 2,
        externalApi: maskExternalApiConfig(nextExtCfg),
        quotaFallbackActive: Boolean(live.quotaFallbackActive),
        quotaFallbackBackend: live.quotaFallbackBackend || '',
        botAgyHomeEnabled: nextIsoEnabled,
        botAgyHome: effectiveBotHome,
        botAgyHomePath: normalizedCustomPath,
        botAgyHomeDefault: defaultIsoHome,
        credentialSync,
        botAgyHomeStatus: {
          isolated: nextIsoEnabled,
          effectiveHome: effectiveBotHome,
          targetHome: targetHomeForStatus,
          exists: targetCreds.exists,
          hasCredentials: targetCreds.hasCredentials,
          credentialFilesCount: targetCreds.credentialFiles.length,
          credentialFiles: targetCreds.credentialFiles,
          hasThirdPartyPluginsOrHooks: targetCreds.hasThirdPartyPluginsOrHooks,
          lastSyncedAt: targetCreds.lastSyncedAt,
          desktopHasCredentials: desktopCreds.hasCredentials,
          desktopCredentialFilesCount: desktopCreds.credentialFiles.length,
          loginCommand,
        },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/agy/external-test') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const prevExt = api.getExternalApiConfig?.({ maskSecret: false })
        || normalizeExternalApiConfig(cfg.agy?.externalApi);
      const draftSrc = (body?.externalApi && typeof body.externalApi === 'object' && !Array.isArray(body.externalApi))
        ? body.externalApi
        : (body || {});
      const mergedExt = normalizeExternalApiConfig(draftSrc, prevExt);
      const rawProv = String(body?.provider || draftSrc?.provider || (api.backendMode === 'gemini-api' ? 'gemini-api' : 'openai-compat')).trim();
      const provider = rawProv === 'gemini-api' ? 'gemini-api' : 'openai-compat';
      const fetchFn = ctx.proxyAwareFetch || ctx.fetchImpl || fetch;
      const testRes = await testExternalChatConnectivity(mergedExt, provider, {
        fetchImpl: fetchFn,
        timeoutMs: 15_000,
      });
      let models = undefined;
      if (testRes.ok && body?.probeModels === true) {
        const probed = await probeExternalChatModels(mergedExt, provider, {
          fetchImpl: fetchFn,
          timeoutMs: 6000,
        });
        models = probed.models;
      }
      sendJson({
        ...testRes,
        ...(models ? { models } : {}),
        externalApi: maskExternalApiConfig(mergedExt),
      }, 200);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/agy/bot-home/sync') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const iso = resolveEffectiveBotAgyHome(cfg.agy || {}, { dataDir: ROOT });
      const rawTarget = body?.botAgyHomePath !== undefined
        ? String(body.botAgyHomePath ?? '').trim()
        : (iso.effectiveHome || iso.customPath || '');
      const targetCandidate = rawTarget || iso.defaultHome;
      const syncRes = syncBotAgyHomeCredentials({
        targetHomeDir: targetCandidate,
        dataDir: ROOT,
        workspaceDir: cfg.agy?.workspaceDir || path.join(ROOT, 'cat-workspace'),
      });
      if (!syncRes.ok) {
        sendJson({ ok: false, error: syncRes.error || '凭据同步失败' }, 400);
        return true;
      }
      if (api.botAgyHome && path.resolve(api.botAgyHome) === path.resolve(syncRes.targetHomeDir)) {
        api._modelsCache = null;
        api._modelsFetchedAt = 0;
        for (const [sid, entry] of [...(api._warmPool?.entries?.() || [])]) {
          if (!entry?.busy) api._closeWarmProcess?.(sid);
        }
      }
      const targetCreds = inspectBotAgyHomeCredentials(syncRes.targetHomeDir);
      const desktopCreds = inspectBotAgyHomeCredentials(os.homedir());
      const live = api.getLiveStatus?.() || {};
      const loginCommand = buildIsolatedAgyLoginCommand({
        binaryPath: live.binaryPath || cfg.agy?.binaryPath || '',
        botAgyHome: syncRes.targetHomeDir,
      });
      log(`控制台：手动同步桌面端登录凭据至 botAgyHome (files=${syncRes.syncedCount}, hasCredentials=${syncRes.hasCredentials})`);
      sendJson({
        ok: true,
        syncedCount: syncRes.syncedCount,
        syncedFiles: syncRes.syncedFiles,
        syncedAt: syncRes.syncedAt,
        hasCredentials: syncRes.hasCredentials,
        desktopHasCredentials: syncRes.desktopHasCredentials,
        botAgyHomeStatus: {
          isolated: iso.enabled,
          effectiveHome: iso.effectiveHome,
          targetHome: syncRes.targetHomeDir,
          exists: targetCreds.exists,
          hasCredentials: targetCreds.hasCredentials,
          credentialFilesCount: targetCreds.credentialFiles.length,
          credentialFiles: targetCreds.credentialFiles,
          hasThirdPartyPluginsOrHooks: targetCreds.hasThirdPartyPluginsOrHooks,
          lastSyncedAt: targetCreds.lastSyncedAt,
          desktopHasCredentials: desktopCreds.hasCredentials,
          desktopCredentialFilesCount: desktopCreds.credentialFiles.length,
          loginCommand,
        },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/agy/bot-home/login') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const iso = resolveEffectiveBotAgyHome(cfg.agy || {}, { dataDir: ROOT });
      const rawTarget = body?.botAgyHomePath !== undefined
        ? String(body.botAgyHomePath ?? '').trim()
        : (iso.effectiveHome || iso.customPath || '');
      const check = validateSafeBotAgyHomePath(rawTarget || iso.defaultHome, {
        dataDir: ROOT,
        workspaceDir: cfg.agy?.workspaceDir || path.join(ROOT, 'cat-workspace'),
      });
      if (!check.ok || !check.value) {
        sendJson({ ok: false, error: check.error || '隔离目录路径无效' }, 400);
        return true;
      }
      const targetHome = check.value;
      fs.mkdirSync(path.join(targetHome, '.gemini'), { recursive: true, mode: 0o700 });
      const live = api.getLiveStatus?.() || {};
      const binPath = live.binaryPath || cfg.agy?.binaryPath || '';
      const loginCommand = buildIsolatedAgyLoginCommand({
        binaryPath: binPath,
        botAgyHome: targetHome,
      });
      if (!live.binaryExists || !binPath) {
        sendJson({
          ok: false,
          error: '未检测到本机 agy CLI 可执行文件，请先安装 agy CLI 或在上方填写路径',
          loginCommand,
        }, 400);
        return true;
      }
      let launched = false;
      try {
        if (process.platform === 'win32') {
          const winSpec = buildWindowsDetachedLoginSpawnSpec(loginCommand);
          spawnDetached(winSpec.command, winSpec.args, winSpec.options).unref();
          launched = true;
        } else if (process.platform === 'darwin') {
          const osaScript = `tell application "Terminal"\nactivate\ndo script ${JSON.stringify(loginCommand)}\nend tell`;
          spawnDetached('osascript', ['-e', osaScript], {
            detached: true,
            stdio: 'ignore',
          }).unref();
          launched = true;
        }
      } catch {
        launched = false;
      }
      log(`控制台：请求在隔离目录拉起终端引导 agy login (launched=${launched})`);
      sendJson({
        ok: true,
        launched,
        fallbackCopy: !launched,
        targetHome,
        loginCommand,
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/presets') {
      let presets = [];
      try {
        const { presets: list } = unwrap(await api.agentPresets.list({}), 'agentPreset.list');
        presets = list.map((p) => ({ id: p.id, trust: p.trust ?? 'system' }));
      } catch {}
      sendJson({ presets });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/mode') {
      const body = await readBody();
      const requestedMode = ctx.normalizeModeInput(body.mode);
      if (!requestedMode) {
        sendJson({ ok: false, error: `mode 必须是 ${ctx.VALID_MODES.join(' / ')}（simulation 为 reserved2 的规范名）` }, 400);
        return true;
      }
      const existing = readJsonSafe(path.join(STATE_DIR, 'mode.json'), {});
      const next = {
        mode: requestedMode,
        ...(body.closedAgentPreset !== undefined
          ? { closedAgentPreset: String(body.closedAgentPreset ?? '') }
          : { closedAgentPreset: String(existing.closedAgentPreset ?? '') }),
      };
      atomicWriteJson(path.join(STATE_DIR, 'mode.json'), next);
      ctx.closedAgentPreset = next.closedAgentPreset;
      let dshSynced = false;
      try {
        unwrap(await api.settings.update({ ns: 'qq-mode', patch: { mode: requestedMode } }), 'settings.update');
        dshSynced = true;
      } catch (error) {
        log(`控制台：模式写穿 DSH 设置失败（${error?.message ?? error}）；本次仅写本地，下次 DSH 轮询会覆盖回滚`);
      }
      if (ctx.currentMode === 'reserved' && requestedMode !== 'reserved') {
        ctx.cleanupSocialForModeChange();
        log('控制台：模式离开一代仿真模式，清理社交状态');
      }
      if (ctx.currentMode === 'reserved2' && requestedMode !== 'reserved2') {
        ctx.clearAllSocialV2Timers();
        ctx.drainAllPromptQueues('模式切换，已取消排队中的投递');
        log('控制台：模式离开二代仿真模式，清理 reserved2 定时器与排队投递');
      }
      ctx.currentMode = requestedMode;
      ctx.lastMode = requestedMode;
      ctx.reconcileSessionPolicies();
      if (requestedMode === 'reserved2') {
        for (const key of ctx.socialV2.conversations.keys()) {
          ctx.setupSleepTimerV2(key);
        }
        ctx.syncProactiveTimersV2?.();
        log('控制台：模式进入二代仿真模式，重建有限睡眠定时器');
      }
      log(`控制台：模式已设置为 ${requestedMode}${next.closedAgentPreset ? `（closed-agent preset: ${next.closedAgentPreset}）` : ''}${dshSynced ? '' : ' [仅本地，DSH 未同步]'}`);
      sendJson({ ok: true, mode: requestedMode, closedAgentPreset: next.closedAgentPreset, dshSynced });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/role') {
      const body = await readBody();
      const rs = ctx.readRoleState();
      if (body.role && typeof body.role === 'string') {
        const name = ctx.sanitizeRoleName(body.role);
        if (!fs.existsSync(ctx.roleFilePath(name))) {
          sendJson({ ok: false, error: `角色「${name}」不存在（roles/${name}.md）` }, 400);
          return true;
        }
        ctx.writeRoleState(name, rs.mode);
        log(`控制台：角色已设置为 ${name}`);
        sendJson({ ok: true, role: name });
      } else {
        ctx.writeRoleState(null, rs.mode);
        log('控制台：角色已清除');
        sendJson({ ok: true, role: null });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/role-mode') {
      const body = await readBody();
      const rs = ctx.readRoleState();
      const mode = body.mode === 'silent' ? 'silent' : 'active';
      ctx.writeRoleState(rs.role, mode);
      log(`控制台：静默模式 ${mode === 'silent' ? '开启' : '关闭'}`);
      sendJson({ ok: true, roleMode: mode });
      return true;
    }

    // ── 人格管理 ──────────────────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/roles') {
      const rs = ctx.readRoleState();
      const summaries = ctx.roleSummaries();
      sendJson({
        roles: summaries.map((role) => role.name),
        summaries,
        current: rs.role ?? null,
        overrides: rs.overrides || {},
        limits: { nameMax: ctx.ROLE_NAME_MAX, contentMaxBytes: ctx.ROLE_CONTENT_MAX_BYTES, injectMaxChars: ctx.roleInjectMaxChars },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roles/session') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const key = String(body?.key || '').trim();
      if (!key) {
        sendJson({ ok: false, error: 'key 不能为空' }, 400);
        return true;
      }
      try {
        const res = ctx.setSessionRoleOverride(key, body?.role);
        log(`控制台：会话 ${res.key} 专属角色卡${res.role ? `设为「${res.role}」` : '已恢复跟随全局默认'}`);
        sendJson({ ok: true, ...res });
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/roles/content') {
      let name;
      try { name = ctx.validateRoleName(url.searchParams.get('name')); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      if (!fs.existsSync(ctx.roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return true; }
      const content = ctx.readRoleContent(name);
      sendJson({
        ok: true,
        name,
        content,
        chars: content.length,
        bytes: Buffer.byteLength(content, 'utf8'),
        warnings: ctx.roleWarnings(content),
        limits: { injectMaxChars: ctx.roleInjectMaxChars },
        stats: roleCharStats(content),
        sections: { v1: roleSectionReport(content, 'v1'), v2: roleSectionReport(content, 'v2') },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roles/limit') {
      const body = await readBody();
      const next = ctx.applyRoleInjectLimit(body.maxInjectChars);
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      file.role = { ...(file.role ?? {}), maxInjectChars: next };
      atomicWriteJson(configFile, file);
      cfg.role = { ...(cfg.role ?? {}), maxInjectChars: next };
      ctx.roleInjectMaxChars = next;
      log(`控制台：人格注入上限已设为 ${next} 字符（下一条消息生效）`);
      sendJson({ ok: true, maxInjectChars: next, limits: { injectMaxChars: next } });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roles/create') {
      const body = await readBody();
      let name; let content;
      try { name = ctx.validateRoleName(body.name); content = ctx.validateRoleContent(body.content); }
      catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      if (fs.existsSync(ctx.roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」已存在` }, 400); return true; }
      ctx.writeRoleContent(name, content);
      log(`控制台：创建人格「${name}」（${content.length} 字符）`);
      sendJson({ ok: true, role: name, warnings: ctx.roleWarnings(content) });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roles/update') {
      const body = await readBody();
      let name; let content;
      try { name = ctx.validateRoleName(body.name); content = ctx.validateRoleContent(body.content); }
      catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      if (!fs.existsSync(ctx.roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return true; }
      try {
        const prevContent = ctx.readRoleContent(name);
        if (prevContent !== content) {
          saveRoleSnapshot(ctx.ROLE_SNAPSHOTS_DIR, name, prevContent, { reason: 'before_update' });
        }
      } catch {}
      ctx.writeRoleContent(name, content);
      log(`控制台：更新人格「${name}」（${content.length} 字符）`);
      sendJson({ ok: true, role: name, chars: content.length, warnings: ctx.roleWarnings(content) });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roles/rename') {
      const body = await readBody();
      let from; let to;
      try { from = ctx.validateRoleName(body.from); to = ctx.validateRoleName(body.to); }
      catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      if (from === to) { sendJson({ ok: true, role: to, renamed: false }); return true; }
      if (!fs.existsSync(ctx.roleFilePath(from))) { sendJson({ ok: false, error: `人格「${from}」不存在` }, 404); return true; }
      if (fs.existsSync(ctx.roleFilePath(to))) { sendJson({ ok: false, error: `人格「${to}」已存在` }, 400); return true; }
      fs.renameSync(ctx.roleFilePath(from), ctx.roleFilePath(to));
      const rs = ctx.readRoleState();
      const switched = rs.role === from;
      const nextOverrides = { ...(rs.overrides || {}) };
      let ovChanged = false;
      for (const [sk, rn] of Object.entries(nextOverrides)) {
        if (rn === from) {
          nextOverrides[sk] = to;
          ovChanged = true;
        }
      }
      if (switched || ovChanged) ctx.writeRoleState(switched ? to : rs.role, rs.mode, nextOverrides);
      log(`控制台：人格重命名「${from}」→「${to}」${switched ? '（当前启用中，已跟随切换）' : ''}`);
      sendJson({ ok: true, role: to, renamed: true, currentFollowed: switched });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roles/delete') {
      const body = await readBody();
      let name;
      try { name = ctx.validateRoleName(body.name); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      if (!fs.existsSync(ctx.roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return true; }
      try {
        saveRoleSnapshot(ctx.ROLE_SNAPSHOTS_DIR, name, ctx.readRoleContent(name), { reason: 'before_delete' });
      } catch {}
      fs.rmSync(ctx.roleFilePath(name));
      const rs = ctx.readRoleState();
      const cleared = rs.role === name;
      const nextOverrides = { ...(rs.overrides || {}) };
      let ovChanged = false;
      for (const [sk, rn] of Object.entries(nextOverrides)) {
        if (rn === name) {
          delete nextOverrides[sk];
          ovChanged = true;
        }
      }
      if (cleared || ovChanged) ctx.writeRoleState(cleared ? null : rs.role, rs.mode, nextOverrides);
      log(`控制台：删除人格「${name}」${cleared ? '（该人格正在启用，已同时清除当前人格）' : ''}`);
      sendJson({ ok: true, deleted: name, clearedCurrent: cleared });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/roles/snapshots') {
      let name;
      try { name = ctx.validateRoleName(url.searchParams.get('name')); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      sendJson({ ok: true, name, snapshots: listRoleSnapshots(ctx.ROLE_SNAPSHOTS_DIR, name) });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roles/rollback') {
      const body = await readBody();
      let name;
      try { name = ctx.validateRoleName(body.name); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      const snapshotId = String(body.snapshotId ?? '').trim();
      const snap = readRoleSnapshot(ctx.ROLE_SNAPSHOTS_DIR, name, snapshotId);
      if (!snap) { sendJson({ ok: false, error: '找不到指定的人设历史快照' }, 404); return true; }
      if (fs.existsSync(ctx.roleFilePath(name))) {
        try {
          const curr = ctx.readRoleContent(name);
          if (curr !== snap.content) {
            saveRoleSnapshot(ctx.ROLE_SNAPSHOTS_DIR, name, curr, { reason: 'before_rollback' });
          }
        } catch {}
      }
      ctx.writeRoleContent(name, snap.content);
      log(`控制台：人设「${name}」已回滚至快照 ${snapshotId}`);
      sendJson({
        ok: true,
        name,
        content: snap.content,
        chars: snap.content.length,
        warnings: ctx.roleWarnings(snap.content),
        snapshots: listRoleSnapshots(ctx.ROLE_SNAPSHOTS_DIR, name),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roles/import-card') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody({ maxBytes: 14_000_000 });
      const parsed = readSillyTavernCard(body?.data ?? body?.card ?? body);
      if (!parsed || (!parsed.card && (!Array.isArray(parsed.loreEntries) || !parsed.loreEntries.length))) {
        sendJson({ ok: false, error: '无法解析为有效的 SillyTavern 角色卡 (PNG/JSON) 或世界书' }, 400);
        return true;
      }
      let roleName;
      try {
        roleName = ctx.validateRoleName(body?.name || parsed.card?.name || '导入角色');
      } catch (error) {
        sendJson({ ok: false, error: error.message }, 400);
        return true;
      }
      let content = '';
      if (parsed.card) {
        try {
          const md = convertCardToRoleMarkdown(parsed.card, {
            userLabel: String(body?.userLabel || '你').trim() || '你',
          });
          content = ctx.validateRoleContent(md);
        } catch (error) {
          sendJson({ ok: false, error: error.message }, 400);
          return true;
        }
        const exists = fs.existsSync(ctx.roleFilePath(roleName));
        if (exists && body?.overwrite !== true) {
          sendJson({ ok: false, exists: true, error: `人格「${roleName}」已存在，如需覆盖请传 overwrite=true` }, 409);
          return true;
        }
        if (exists) {
          try {
            saveRoleSnapshot(ctx.ROLE_SNAPSHOTS_DIR, roleName, ctx.readRoleContent(roleName), { reason: 'before_import_card' });
          } catch {}
        }
        ctx.writeRoleContent(roleName, content);
      }
      const loreMgr = createLorebookManager({ stateDir: STATE_DIR || path.dirname(ctx.ROLE_SNAPSHOTS_DIR) });
      let loreSave = { count: 0, added: 0 };
      if (Array.isArray(parsed.loreEntries) && parsed.loreEntries.length > 0) {
        loreSave = loreMgr.saveEntriesForRole(roleName, parsed.loreEntries, { merge: body?.mergeLore !== false });
      }
      const warnings = [
        ...inspectImportedCardWarnings(parsed.card),
        ...(content ? ctx.roleWarnings(content) : []),
      ];
      log(`控制台：导入 SillyTavern 角色卡「${roleName}」（spec=${parsed.card?.spec || 'lore_only'}, 世界书新增 ${loreSave.added || 0} 条）`);
      sendJson({
        ok: true,
        role: roleName,
        hasCard: Boolean(parsed.card),
        spec: parsed.card?.spec || 'lore_only',
        chars: content.length,
        loreImportedCount: loreSave.added || 0,
        loreTotalCount: loreSave.count || 0,
        warnings,
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/roles/lorebook') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const rawRole = String(url.searchParams.get('role') || 'global').trim() || 'global';
      let roleName = 'global';
      if (rawRole !== 'global') {
        try { roleName = ctx.validateRoleName(rawRole); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      }
      const loreMgr = createLorebookManager({ stateDir: STATE_DIR || path.dirname(ctx.ROLE_SNAPSHOTS_DIR) });
      const entries = loreMgr.loadEntriesForRole(roleName);
      sendJson({ ok: true, role: roleName, count: entries.length, entries });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roles/lorebook') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody({ maxBytes: 4_000_000 });
      const rawRole = String(body?.role || 'global').trim() || 'global';
      let roleName = 'global';
      if (rawRole !== 'global') {
        try { roleName = ctx.validateRoleName(rawRole); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      }
      const loreMgr = createLorebookManager({ stateDir: STATE_DIR || path.dirname(ctx.ROLE_SNAPSHOTS_DIR) });
      const rawEntries = Array.isArray(body?.entries) ? body.entries : (body?.data ?? body);
      const saved = loreMgr.saveEntriesForRole(roleName, rawEntries, { merge: body?.merge === true });
      log(`控制台：保存角色「${roleName}」世界书（共 ${saved.count} 条，新增 ${saved.added} 条）`);
      sendJson({ ok: true, role: roleName, count: saved.count, added: saved.added });
      return true;
    }

    // ── 仿真提示词 ────────────────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/preset/sim-prompt') {
      const preset = ctx.knownPresetName(url.searchParams.get('preset'));
      if (!preset) { sendJson({ ok: false, error: `未知预设（只支持 ${Object.values(ctx.PRESET_NAMES).join(' / ')}）` }, 400); return true; }
      try {
        const { prefix } = ctx.readPresetPromptText(preset);
        sendJson({
          ok: true,
          content: prefix,
          chars: prefix.length,
          bytes: Buffer.byteLength(prefix, 'utf8'),
          warnings: ctx.presetPromptWarnings(prefix),
          status: ctx.presetStatus(preset),
          presets: Object.values(ctx.PRESET_NAMES).map((n) => ctx.presetStatus(n)),
        });
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? '读取预设失败', status: ctx.presetStatus(preset) }, 500);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/preset/sim-prompt') {
      const body = await readBody();
      const preset = ctx.knownPresetName(body.preset);
      if (!preset) { sendJson({ ok: false, error: `未知预设（只支持 ${Object.values(ctx.PRESET_NAMES).join(' / ')}）` }, 400); return true; }
      const normalized = String(body.content ?? '').replace(/\r\n/g, '\n').trim();
      if (!normalized || normalized.length < 50) {
        sendJson({ ok: false, error: '沙箱仿真提示词不能为空或过短' }, 400);
        return true;
      }
      try {
        const { prefix } = ctx.readPresetPromptText(preset);
        if (normalized === prefix.trim()) {
          sendJson({ ok: true, unchanged: true, chars: prefix.length, warnings: [], synced: true, requiresRestart: false, status: ctx.presetStatus(preset) });
          return true;
        }
        ctx.backupPresetFile(preset);
        atomicWriteText(ctx.catAgentsMdPath(), `${normalized}\n`);
        log(`控制台：已更新猫猫沙箱仿真提示词 cat-workspace/AGENTS.md（${normalized.length} 字符，下一轮生效）`);
        sendJson({ ok: true, chars: normalized.length, warnings: [], synced: true, requiresRestart: false, status: ctx.presetStatus(preset) });
      } catch (error) {
        sendJson({ ok: false, error: `保存失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/preset/sim-prompt/backups') {
      const preset = ctx.knownPresetName(url.searchParams.get('preset'));
      if (!preset) { sendJson({ ok: false, error: '未知预设' }, 400); return true; }
      sendJson({ ok: true, backups: ctx.listPresetBackups(preset) });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/preset/sim-prompt/restore') {
      const body = await readBody();
      const preset = ctx.knownPresetName(body.preset);
      if (!preset) { sendJson({ ok: false, error: '未知预设' }, 400); return true; }
      try {
        const requested = String(body.file ?? '').trim();
        const candidates = ctx.listPresetBackups(preset).map((x) => x.file);
        const target = requested || candidates[0];
        if (!target || !candidates.includes(target)) { sendJson({ ok: false, error: '没有可用的备份' }, 400); return true; }
        const restored = fs.readFileSync(path.join(ctx.PRESET_BACKUP_DIR, target), 'utf8');
        ctx.backupPresetFile(preset);
        atomicWriteText(ctx.catAgentsMdPath(), restored);
        log(`控制台：猫猫沙箱仿真提示词已还原自备份 ${target}`);
        sendJson({ ok: true, restoredFrom: target, requiresRestart: false });
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? '还原失败' }, 500);
      }
      return true;
    }

    // ── 黑话库管理 ────────────────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/slang') {
      const status = url.searchParams.get('status') || '';
      const list = status ? ctx.slangEntries.filter((e) => e.status === status) : ctx.slangEntries;
      sendJson({ entries: list, config: cfg.slang, writable: ctx.slangStoreWritable });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang') {
      const body = await readBody();
      const content = String(body.content ?? '').trim();
      if (!content) { sendJson({ ok: false, error: '黑话内容不能为空' }, 400); return true; }
      if (ctx.slangEntries.some((e) => e.content === content && normalizeSlangScope(e.scope) === 'global')) {
        sendJson({ ok: false, error: `黑话「${content}」已存在` }, 400);
        return true;
      }
      const entry = createSlangEntry({
        content,
        meaning: String(body.meaning ?? '').trim(),
        usage: String(body.usage ?? '').trim(),
        example: String(body.example ?? '').trim(),
        risk: String(body.risk ?? '').trim(),
        sources: Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean) : [],
        status: body.status === SLANG_STATUS.CANDIDATE ? SLANG_STATUS.CANDIDATE : SLANG_STATUS.CONFIRMED,
        source: 'manual',
        evidence: Array.isArray(body.evidence) ? body.evidence : [],
      });
      ctx.slangEntries.push(entry);
      ctx.saveSlangStore();
      log(`控制台：新增黑话「${content}」`);
      sendJson({ ok: true, entry });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/clear') {
      const body = await readBody();
      const status = String(body.status ?? '').trim();
      if (status && ![SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(status)) {
        sendJson({ ok: false, error: `无效的 status：${status}，仅支持 candidate/confirmed/rejected 或留空全部删除` }, 400);
        return true;
      }
      let removedCount = 0;
      if (status) {
        removedCount = ctx.slangEntries.filter((e) => e.status === status).length;
        ctx.slangEntries = ctx.slangEntries.filter((e) => e.status !== status);
      } else {
        removedCount = ctx.slangEntries.length;
        ctx.slangEntries = [];
        ctx.slangWindows.clear();
        ctx.slangExtractionCooldowns.clear();
        ctx.slangSubmitTimes.clear();
        ctx.slangResearchingIds.clear();
      }
      ctx.saveSlangStore();
      log(`控制台：清空黑话 ${removedCount} 条${status ? `（${status}）` : ''}`);
      sendJson({ ok: true, removedCount });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/batch-delete') {
      const body = await readBody();
      const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
      const status = String(body.status ?? '').trim();
      if (ids.length) {
        const idSet = new Set(ids);
        const before = ctx.slangEntries.length;
        ctx.slangEntries = ctx.slangEntries.filter((e) => !idSet.has(e.id));
        const removedCount = before - ctx.slangEntries.length;
        if (!removedCount) { sendJson({ ok: false, error: '没有匹配到要删除的黑话' }, 404); return true; }
        ctx.saveSlangStore();
        log(`控制台：批量删除黑话 ${removedCount} 条`);
        sendJson({ ok: true, removedCount });
        return true;
      }
      if (status && ![SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(status)) {
        sendJson({ ok: false, error: `无效的 status：${status}` }, 400);
        return true;
      }
      if (!status) { sendJson({ ok: false, error: '请提供 ids 或 status' }, 400); return true; }
      const removedCount = ctx.slangEntries.filter((e) => e.status === status).length;
      ctx.slangEntries = ctx.slangEntries.filter((e) => e.status !== status);
      ctx.saveSlangStore();
      log(`控制台：批量删除黑话 ${removedCount} 条（${status}）`);
      sendJson({ ok: true, removedCount });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/batch-confirm') {
      const body = await readBody();
      const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
      if (!ids.length) { sendJson({ ok: false, error: '请选择要确认的黑话' }, 400); return true; }
      let confirmedCount = 0;
      let skippedCount = 0;
      const skipped = [];
      for (const id of ids) {
        const idx = ctx.slangEntries.findIndex((e) => e.id === id);
        if (idx < 0) { skippedCount++; skipped.push({ id, reason: '不存在' }); continue; }
        const entry = ctx.slangEntries[idx];
        if (entry.status !== SLANG_STATUS.CANDIDATE) { skippedCount++; skipped.push({ id, content: entry.content, reason: '不是候选' }); continue; }
        if (!entry.meaning || !String(entry.meaning).trim()) { skippedCount++; skipped.push({ id, content: entry.content, reason: '缺少含义' }); continue; }
        entry.status = SLANG_STATUS.CONFIRMED;
        entry.updatedAt = new Date().toISOString();
        confirmedCount++;
      }
      if (confirmedCount) ctx.saveSlangStore();
      log(`控制台：批量确认黑话 ${confirmedCount} 条，跳过 ${skippedCount} 条`);
      sendJson({ ok: true, confirmedCount, skippedCount, skipped: skipped.slice(0, 20) });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/batch-reject') {
      const body = await readBody();
      const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
      if (!ids.length) { sendJson({ ok: false, error: '请选择要拒绝的黑话' }, 400); return true; }
      let rejectedCount = 0;
      for (const id of ids) {
        const idx = ctx.slangEntries.findIndex((e) => e.id === id);
        if (idx < 0) continue;
        const entry = ctx.slangEntries[idx];
        if (entry.status === SLANG_STATUS.REJECTED) continue;
        entry.status = SLANG_STATUS.REJECTED;
        entry.updatedAt = new Date().toISOString();
        rejectedCount++;
      }
      if (rejectedCount) ctx.saveSlangStore();
      log(`控制台：批量拒绝黑话 ${rejectedCount} 条`);
      sendJson({ ok: true, rejectedCount });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/extract') {
      if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 400); return true; }
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      if (key && ctx.slangWindows.has(key)) {
        ctx.queueSlangTask(() => ctx.runSlangExtraction(key));
        sendJson({ ok: true, key });
      } else {
        const firstKey = ctx.slangWindows.keys().next().value;
        if (!firstKey) { sendJson({ ok: false, error: '当前没有可学习消息窗口' }, 400); return true; }
        ctx.queueSlangTask(() => ctx.runSlangExtraction(firstKey));
        sendJson({ ok: true, key: firstKey });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/research') {
      if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 400); return true; }
      const body = await readBody();
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      const candidates = ids.length
        ? ctx.slangEntries.filter((e) => ids.includes(e.id) && e.status === SLANG_STATUS.CANDIDATE)
        : ctx.slangEntries.filter((e) => e.status === SLANG_STATUS.CANDIDATE);
      if (!candidates.length) { sendJson({ ok: false, error: '没有可研究的候选黑话' }, 400); return true; }
      ctx.queueSlangTask(() => ctx.runSlangResearch(candidates));
      sendJson({ ok: true, count: candidates.length });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/config') {
      const body = await readBody();
      const oldPreset = cfg.slang?.learnerPreset;
      const oldWorkspaceTitle = cfg.slang?.workspaceTitle;
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      const merged = { ...(file.slang ?? {}), ...body };
      if (typeof merged.enabled === 'boolean') merged.enabled = merged.enabled;
      else if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
      if (merged.autoExtract !== undefined) merged.autoExtract = merged.autoExtract === true;
      if (merged.extractMinMessages !== undefined) merged.extractMinMessages = Math.max(1, Math.round(Number(merged.extractMinMessages) || 1));
      if (merged.extractCooldownMs !== undefined) merged.extractCooldownMs = Math.max(0, Math.round(Number(merged.extractCooldownMs) || 0));
      if (merged.injectMax !== undefined) merged.injectMax = Math.min(30, Math.max(1, Math.round(Number(merged.injectMax) || 1)));
      if (merged.autoResearch !== undefined) merged.autoResearch = merged.autoResearch === true;
      if (merged.autoConfirm !== undefined) merged.autoConfirm = merged.autoConfirm === true;
      if (merged.learnerPreset !== undefined) merged.learnerPreset = String(merged.learnerPreset ?? '').trim();
      if (merged.workspaceTitle !== undefined) merged.workspaceTitle = String(merged.workspaceTitle ?? '').trim() || 'QQ 黑话学习';
      if (body.inferenceThresholds !== undefined) {
        const raw = Array.isArray(body.inferenceThresholds)
          ? body.inferenceThresholds
          : String(body.inferenceThresholds).split(/[,，\s]+/);
        merged.inferenceThresholds = [...new Set(raw.map((n) => Math.max(1, Math.round(Number(n) || 1))))].sort((a, b) => a - b);
        if (!merged.inferenceThresholds.length) merged.inferenceThresholds = [2, 4, 8];
      }
      file.slang = merged;
      atomicWriteJson(configFile, file);
      cfg.slang = { ...cfg.slang, ...merged };
      if (body.learnerPreset !== undefined && String(body.learnerPreset ?? '').trim() !== String(oldPreset ?? '')) {
        ctx.invalidateSlangLearnerSession();
        log('黑话学习 preset 已变更，已重置学习会话');
      } else if (body.workspaceTitle !== undefined && String(body.workspaceTitle ?? '').trim() !== String(oldWorkspaceTitle ?? '')) {
        ctx.invalidateSlangLearnerSession();
        log('黑话学习工作区名已变更，已重置学习会话');
      }
      log('控制台：黑话系统配置已更新');
      sendJson({ ok: true, config: cfg.slang });
      return true;
    }

    const slangMatch = url.pathname.match(/^\/api\/slang\/([^/]+)(?:\/(confirm|reject))?$/);
    if (req.method === 'PATCH' && slangMatch && !slangMatch[2]) {
      const id = slangMatch[1];
      const idx = ctx.slangEntries.findIndex((e) => e.id === id);
      if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return true; }
      const body = await readBody();
      const entry = { ...ctx.slangEntries[idx] };
      if (body.content !== undefined) entry.content = String(body.content ?? '').trim();
      if (body.content !== undefined && ctx.slangEntries.some((e) => e.id !== id && e.content === entry.content
          && normalizeSlangScope(e.scope) === normalizeSlangScope(entry.scope))) {
        sendJson({ ok: false, error: `黑话「${entry.content}」已存在` }, 400);
        return true;
      }
      if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
      if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
      if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
      if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
      if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
      if (body.status !== undefined && [SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(body.status)) entry.status = body.status;
      if (!entry.content) { sendJson({ ok: false, error: '黑话内容不能为空' }, 400); return true; }
      entry.updatedAt = new Date().toISOString();
      ctx.slangEntries[idx] = entry;
      ctx.saveSlangStore();
      log(`控制台：更新黑话「${entry.content}」`);
      sendJson({ ok: true, entry });
      return true;
    }
    if (req.method === 'POST' && slangMatch && slangMatch[2] === 'confirm') {
      const id = slangMatch[1];
      const idx = ctx.slangEntries.findIndex((e) => e.id === id);
      if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return true; }
      const body = await readBody();
      const entry = ctx.slangEntries[idx];
      if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
      if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
      if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
      if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
      if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
      if (!entry.meaning) {
        sendJson({ ok: false, error: '请先填写含义再确认，否则不会注入 AI 上下文' }, 400);
        return true;
      }
      entry.status = SLANG_STATUS.CONFIRMED;
      entry.updatedAt = new Date().toISOString();
      ctx.saveSlangStore();
      log(`控制台：确认黑话「${entry.content}」`);
      sendJson({ ok: true, entry });
      return true;
    }
    if (req.method === 'POST' && slangMatch && slangMatch[2] === 'reject') {
      const id = slangMatch[1];
      const idx = ctx.slangEntries.findIndex((e) => e.id === id);
      if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return true; }
      const entry = ctx.slangEntries[idx];
      entry.status = SLANG_STATUS.REJECTED;
      entry.updatedAt = new Date().toISOString();
      ctx.saveSlangStore();
      log(`控制台：拒绝黑话「${entry.content}」`);
      sendJson({ ok: true, entry });
      return true;
    }
    if (req.method === 'DELETE' && slangMatch && !slangMatch[2]) {
      const id = slangMatch[1];
      const idx = ctx.slangEntries.findIndex((e) => e.id === id);
      if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return true; }
      const [removed] = ctx.slangEntries.splice(idx, 1);
      ctx.saveSlangStore();
      log(`控制台：删除黑话「${removed.content}」`);
      sendJson({ ok: true, removed });
      return true;
    }

    // ── 白名单可视化编辑 ──────────────────────────────────────────────────
    if (url.pathname === '/api/whitelist/proactive-groups' && req.method === 'GET') {
      ctx.seedContactsCacheFromDisk();
      const rawGroups = Array.isArray(cfg.allow?.groups) ? cfg.allow.groups.map(String) : [];
      const curSelected = Array.isArray(cfg.proactiveGroupIds) ? cfg.proactiveGroupIds.map(String) : [];
      const groups = [...new Set(rawGroups)].map((id) => {
        const lookupKey = /^(?:qq|wechat):group:/i.test(id) ? id : `qq:group:${id}`;
        const meta = ctx.resolveSessionDisplayMeta(lookupKey) || ctx.resolveSessionDisplayMeta(`group:${id}`);
        const enabled = curSelected.includes(id)
          || (/^\d+$/.test(id) && curSelected.includes(`qq:group:${id}`))
          || (/^qq:group:(\d+)$/i.test(id) && curSelected.includes(id.slice(9)));
        return {
          id,
          name: meta?.groupName || '',
          enabled,
        };
      });
      sendJson({ ok: true, masterEnabled: cfg.socialV2?.proactive?.enabled === true, groups });
      return true;
    }
    if (url.pathname === '/api/whitelist/proactive-groups' && req.method === 'POST') {
      const body = await readBody();
      const id = String(body?.groupId ?? '').trim();
      const allowGroups = Array.isArray(cfg.allow?.groups) ? cfg.allow.groups.map(String) : [];
      if (!id || !allowGroups.includes(id) || typeof body?.enabled !== 'boolean') {
        sendJson({ ok: false, error: '请选择当前白名单中的群并指定开关状态' }, 400);
        return true;
      }
      const selected = new Set(Array.isArray(cfg.proactiveGroupIds) ? cfg.proactiveGroupIds.map(String) : []);
      if (body.enabled) selected.add(id);
      else {
        selected.delete(id);
        if (/^\d+$/.test(id)) selected.delete(`qq:group:${id}`);
        if (/^qq:group:(\d+)$/i.test(id)) selected.delete(id.slice(9));
      }
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      file.proactiveGroupIds = [...selected];
      atomicWriteJson(configFile, file);
      cfg.proactiveGroupIds = file.proactiveGroupIds;
      const targetKeys = /^(?:qq|wechat):group:/i.test(id)
        ? [id, ...(id.toLowerCase().startsWith('qq:group:') ? [`group:${id.slice(9)}`] : [])]
        : [`qq:group:${id}`, `group:${id}`];
      if (!body.enabled) {
        for (const k of targetKeys) ctx.cancelProactiveCheckV2(k);
      } else {
        ctx.scheduleProactiveCheckV2(targetKeys[0]);
      }
      sendJson({ ok: true, enabled: body.enabled });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/whitelist') {
      sendJson({ allow: cfg.allow ?? { private: [], groups: [] }, deny: cfg.deny ?? { private: [], groups: [] }, ownerQQ: cfg.ownerQQ ?? null });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/whitelist') {
      const body = await readBody();
      const normalizeWlList = (arr, expectedKind) => {
        if (!Array.isArray(arr)) return undefined;
        const out = [];
        const seen = new Set();
        for (const x of arr) {
          const s = String(x ?? '').trim();
          if (!s) continue;
          if (/^\d+$/.test(s)) {
            const n = Number(s);
            if (!Number.isSafeInteger(n) || n <= 0) continue;
            const key = String(n);
            if (!seen.has(key)) {
              seen.add(key);
              out.push(n);
            }
            continue;
          }
          const m = /^(qq|wechat):(?:(group|private):)?(\d+)$/i.exec(s);
          if (m) {
            const plat = m[1].toLowerCase();
            const kind = m[2] ? m[2].toLowerCase() : '';
            const n = Number(m[3]);
            if (!Number.isSafeInteger(n) || n <= 0) continue;
            if (kind && expectedKind && kind !== expectedKind) continue;
            const val = kind ? `${plat}:${kind}:${n}` : `${plat}:${n}`;
            if (!seen.has(val)) {
              seen.add(val);
              out.push(val);
            }
          }
        }
        return out;
      };
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      const allow = {
        private: normalizeWlList(body.allow?.private, 'private') ?? (file.allow?.private ?? []),
        groups: normalizeWlList(body.allow?.groups, 'group') ?? (file.allow?.groups ?? []),
      };
      const deny = {
        private: normalizeWlList(body.deny?.private, 'private') ?? (file.deny?.private ?? []),
        groups: normalizeWlList(body.deny?.groups, 'group') ?? (file.deny?.groups ?? []),
      };
      let ownerQQ = cfg.ownerQQ ?? null;
      if (body.ownerQQ !== undefined) {
        try {
          ownerQQ = ctx.normalizeOwnerQQ(body.ownerQQ);
        } catch (error) {
          sendJson({ ok: false, error: error?.message ?? 'ownerQQ 无效' }, 400);
          return true;
        }
      }
      file.allow = allow;
      file.deny = deny;
      file.ownerQQ = ownerQQ;
      const allowedGroups = new Set(allow.groups.map(String));
      const isProactiveGroupAllowed = (id) => {
        if (allowedGroups.has(id)) return true;
        if (/^\d+$/.test(id)) return allowedGroups.has(`qq:group:${id}`) || allowedGroups.has(`qq:${id}`);
        const mq = /^qq:(?:group:)?(\d+)$/i.exec(id);
        if (mq) return allowedGroups.has(mq[1]) || allowedGroups.has(`qq:group:${mq[1]}`) || allowedGroups.has(`qq:${mq[1]}`);
        const mw = /^wechat:(?:group:)?(\d+)$/i.exec(id);
        if (mw) return allowedGroups.has(`wechat:group:${mw[1]}`) || allowedGroups.has(`wechat:${mw[1]}`);
        return false;
      };
      const curProactive = Array.isArray(cfg.proactiveGroupIds) ? cfg.proactiveGroupIds.map(String) : [];
      const removed = curProactive.filter((id) => !isProactiveGroupAllowed(id));
      if (removed.length) {
        file.proactiveGroupIds = curProactive.filter((id) => isProactiveGroupAllowed(id));
      }
      atomicWriteJson(configFile, file);
      if (removed.length) {
        cfg.proactiveGroupIds = file.proactiveGroupIds;
        for (const id of removed) {
          if (/^(?:qq|wechat):group:/i.test(id)) {
            ctx.cancelProactiveCheckV2(id);
            if (id.toLowerCase().startsWith('qq:group:')) ctx.cancelProactiveCheckV2(`group:${id.slice(9)}`);
          } else {
            ctx.cancelProactiveCheckV2(`qq:group:${id}`);
            ctx.cancelProactiveCheckV2(`group:${id}`);
          }
        }
      }
      cfg.allow = { private: allow.private, groups: allow.groups };
      cfg.deny = { private: deny.private, groups: deny.groups };
      cfg.ownerQQ = ownerQQ;
      ctx.reconcileSessionPolicies();
      try { ctx.sqliteMemory?.mergeOwnerAffectionNow?.(); } catch {}
      log(`控制台：白名单已更新（群: ${allow.groups.join(',') || '无'}，私聊: ${allow.private.join(',') || '无'}，管理员: ${ownerQQ ?? '未设置'}）`);
      sendJson({ ok: true, allow, deny, ownerQQ });
      return true;
    }

    // ── 安全与客户端钩子策略设置 ────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/security') {
      const sec = cfg.security ?? {};
      sendJson({
        security: {
          interceptNotify: sec.interceptNotify !== false,
          interceptNotifyOwner: sec.interceptNotifyOwner !== false,
          normalSessionPolicy: sec.normalSessionPolicy === 'conservative' ? 'conservative' : 'permissive',
        },
        stateDir: {
          hardened: ctx.stateDirHardened,
          path: STATE_DIR,
          manualCommand: process.platform === 'win32'
            ? manualDirCommand(STATE_DIR)
            : `chmod 700 "${STATE_DIR}"`,
        },
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/security') {
      const body = await readBody();
      if (body.rehardenStateDir === true) {
        ctx.stateDirHardened = null;
        ctx.hardenStateDirAcl();
        sendJson({ ok: ctx.stateDirHardened === true, hardened: ctx.stateDirHardened, path: STATE_DIR });
        return true;
      }
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      const next = { ...(file.security ?? {}) };
      if (body.interceptNotify !== undefined) {
        next.interceptNotify = Boolean(body.interceptNotify);
      } else if (next.interceptNotify === undefined) {
        next.interceptNotify = true;
      }
      if (body.interceptNotifyOwner !== undefined) {
        next.interceptNotifyOwner = Boolean(body.interceptNotifyOwner);
      } else if (next.interceptNotifyOwner === undefined) {
        next.interceptNotifyOwner = true;
      }
      if (body.normalSessionPolicy !== undefined) {
        next.normalSessionPolicy = body.normalSessionPolicy === 'conservative' ? 'conservative' : 'permissive';
      } else {
        next.normalSessionPolicy = next.normalSessionPolicy === 'conservative' ? 'conservative' : 'permissive';
      }
      file.security = next;
      atomicWriteJson(configFile, file);
      cfg.security = { ...(cfg.security ?? {}), ...next };
      log(`控制台：安全与权限策略已更新（interceptNotify=${cfg.security.interceptNotify}, interceptNotifyOwner=${cfg.security.interceptNotifyOwner}, normalSessionPolicy=${cfg.security.normalSessionPolicy}）`);
      sendJson({ ok: true, security: cfg.security });
      return true;
    }

    // ── 控制台访问令牌 ────────────────────────────────────────────────────
    if (req.method === 'POST' && url.pathname === '/api/console/token') {
      const body = await readBody();
      let newToken = String(body.token ?? '').trim();
      const generated = !newToken;
      if (generated) {
        newToken = crypto.randomBytes(24).toString('hex');
      }
      if (newToken.length < 16) {
        sendJson({ ok: false, error: '控制台访问令牌至少需要 16 位；留空可生成随机令牌' }, 400);
        return true;
      }
      if (newToken.length > 128) {
        sendJson({ ok: false, error: '控制台访问令牌不能超过 128 位' }, 400);
        return true;
      }
      if (!/^[A-Za-z0-9_-]+$/.test(newToken)) {
        sendJson({ ok: false, error: '控制台访问令牌只能包含字母、数字、下划线或短横线' }, 400);
        return true;
      }
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      file.consoleToken = generated ? '' : newToken;
      atomicWriteJson(configFile, file);
      cfg.consoleToken = generated ? '' : newToken;
      atomicWriteText(path.join(STATE_DIR, 'console-token'), newToken);
      ctx.consoleToken = newToken;
      log(`控制台：访问令牌已${generated ? '重新生成' : '手动修改'}（不记录完整值）`);
      sendJson({ ok: true, token: newToken, generated });
      return true;
    }

    // ── 测试发送消息（强制走白名单校验） ──────────────────────────────────
    if (req.method === 'POST' && url.pathname === '/api/test-send') {
      const body = await readBody();
      const rawKind = body.kind === 'private' ? 'private' : 'group';
      const rawId = String(body.id ?? '').trim();
      const rawKey = String(body.key ?? '').trim() || (rawId ? `${rawKind}:${rawId}` : '');
      const message = String(body.message ?? '').trim();
      if (!message) { sendJson({ ok: false, error: '消息不能为空' }, 400); return true; }
      const target = validateRouteSessionTarget(rawKey, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, key, platform } = target;
      const testGuard = evaluateReplyGuard(message, {
        shouldAudit: ctx.shouldAuditKey ? ctx.shouldAuditKey(key) : true,
        hasKnownTokenFragment: ctx.hasKnownTokenFragment,
      });
      if (!testGuard.allowed || SENSITIVE_RE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息或内部协议泄露，已阻止发送' }, 403); return true; }
      if (!ctx.allowed(kind, id, cfg, platform)) { sendJson({ ok: false, error: `目标不在白名单内（${key}），请先加入白名单` }, 403); return true; }
      if (!ctx.modeAllowed(key, kind, id, cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: `当前模式（${ctx.currentMode}）不允许向 ${key} 发送测试消息` }, 403);
        return true;
      }
      try {
        const safeMessage = ctx.escapeCqText(ctx.redactKnownTokensOnly(message));
        const targetBot = ctx.getBotForKey ? ctx.getBotForKey(key) : bot;
        const result = kind === 'private'
          ? await targetBot.sendPrivateMessage(id, text(safeMessage))
          : await targetBot.sendGroupMessage(id, text(safeMessage));
        log(`控制台：测试发送 ${key} 成功`);
        sendJson({ ok: true, key, platform, kind, id, message_id: result?.message_id ?? result });
      } catch (error) {
        sendJson({ ok: false, error: `发送失败: ${error?.message ?? error}` }, 500);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/social/state') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      const phase = body.phase;
      if (phase === 'active') {
        ctx.enterActive(key);
        log(`控制台：手动将 ${key} 设为活跃`);
        sendJson({ ok: true, key, phase: 'active' });
      } else if (phase === 'idle') {
        ctx.leaveActive(key);
        log(`控制台：手动将 ${key} 设为观望`);
        sendJson({ ok: true, key, phase: 'idle' });
      } else {
        sendJson({ ok: false, error: 'phase 必须是 active 或 idle' }, 400);
      }
      return true;
    }

    // ── 一代仿真群友配置 ──────────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/social') {
      const stats = {};
      for (const [k, e] of ctx.social.pendingSummaries.entries()) stats[k] = e.items.length;
      const states = {};
      const keys = new Set([...ctx.social.states.keys(), ...ctx.social.recentMessages.keys()]);
      for (const k of keys) {
        const st = ctx.social.states.get(k);
        states[k] = { phase: st?.phase ?? 'idle' };
      }
      sendJson({ config: cfg.social, pendingSummaries: stats, states });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/social') {
      const body = await readBody();
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      const prevSocial = (file.social && typeof file.social === 'object' && !Array.isArray(file.social)) ? file.social : {};
      const numKeys = ['activeCheckMinMs', 'activeCheckMaxMs', 'activeReplyDelayMinMs', 'activeReplyDelayMaxMs', 'activeDurationMinMs', 'activeDurationMaxMs', 'idleWindowMs', 'idleRetryWaitMs', 'proactiveIdleThresholdMs', 'proactiveCheckMinMs', 'proactiveCheckMaxMs', 'maxReplyChars', 'burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapMinMs', 'longGapMaxMs'];
      const probKeys = ['triggerProbability', 'idleRetryProbability', 'proactiveProbability', 'skipProbability', 'surrenderProbability', 'longGapProbability'];
      const boolKeys = ['enabled', 'activeDurationEnabled', 'proactiveEnabled', 'burstEnabled'];
      const allowedKeys = new Set([...numKeys, ...probKeys, ...boolKeys, 'contextWindow', 'mustReplyKeywords']);
      const merged = {};
      for (const [k, v] of Object.entries(prevSocial)) {
        if (allowedKeys.has(k)) merged[k] = v;
      }
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        for (const k of numKeys) {
          if (body[k] !== undefined) {
            const n = Number(body[k]);
            if (Number.isFinite(n) && n >= 0) merged[k] = n;
          } else if (merged[k] !== undefined) {
            const n = Number(merged[k]);
            if (Number.isFinite(n) && n >= 0) merged[k] = n;
            else delete merged[k];
          }
        }
        for (const k of probKeys) {
          const srcVal = body[k] !== undefined ? body[k] : merged[k];
          if (srcVal !== undefined) {
            const n = Number(srcVal);
            if (Number.isFinite(n)) merged[k] = Math.min(1, Math.max(0, n));
            else if (prevSocial[k] !== undefined && Number.isFinite(Number(prevSocial[k]))) {
              merged[k] = Math.min(1, Math.max(0, Number(prevSocial[k])));
            } else {
              delete merged[k];
            }
          }
        }
        const rawWin = body.contextWindow !== undefined ? body.contextWindow : merged.contextWindow;
        if (rawWin !== undefined) {
          const n = Number(rawWin);
          if (Number.isFinite(n)) {
            merged.contextWindow = Math.min(100, Math.max(1, Math.round(n)));
          } else if (prevSocial.contextWindow !== undefined && Number.isFinite(Number(prevSocial.contextWindow))) {
            merged.contextWindow = Math.min(100, Math.max(1, Math.round(Number(prevSocial.contextWindow))));
          } else {
            delete merged.contextWindow;
          }
        }
        for (const k of boolKeys) {
          if (body[k] !== undefined) merged[k] = Boolean(body[k]);
          else if (merged[k] !== undefined) merged[k] = Boolean(merged[k]);
        }
        if (Array.isArray(body.mustReplyKeywords)) {
          merged.mustReplyKeywords = body.mustReplyKeywords.map(String);
        }
      }
      for (const [minK, maxK] of [['activeCheckMinMs', 'activeCheckMaxMs'], ['activeReplyDelayMinMs', 'activeReplyDelayMaxMs'], ['activeDurationMinMs', 'activeDurationMaxMs'], ['proactiveCheckMinMs', 'proactiveCheckMaxMs'], ['burstIntervalMinMs', 'burstIntervalMaxMs'], ['longGapMinMs', 'longGapMaxMs']]) {
        if (merged[minK] !== undefined && merged[maxK] !== undefined && Number(merged[minK]) > Number(merged[maxK])) {
          [merged[minK], merged[maxK]] = [merged[maxK], merged[minK]];
        }
      }
      file.social = merged;
      atomicWriteJson(configFile, file);
      cfg.social = { ...cfg.social, ...merged };
      log('控制台：社交配置已更新');
      sendJson({ ok: true, config: cfg.social });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/social/flush') {
      const body = await readBody();
      await ctx.flushSummaries(body.key || null);
      sendJson({ ok: true });
      return true;
    }

    // ── 工作区全局重置 / 打开浏览器 / 重启热重载 ─────────────────────────
    if (req.method === 'POST' && url.pathname === '/api/workspace/reset') {
      ctx.sessionEpoch += 1;
      let archivedCount = 0;
      let stoppedCount = 0;
      try {
        const list = unwrap(await withTimeout(api.sessions.list({}), DSH_CONTROL_TIMEOUT_MS, 'sessions.list'), 'session.list');
        const stateDir = path.resolve(STATE_DIR);
        const statePrefix = path.normalize(stateDir + path.sep);
        const normPath = (p) => path.normalize(String(p ?? '').replace(/\//g, path.sep));
        const isUnderState = (cwd) => process.platform === 'win32'
          ? cwd.toLowerCase().startsWith(statePrefix.toLowerCase())
          : cwd.startsWith(statePrefix);
        for (const item of list.items ?? []) {
          if (item.origin === 'subagent' || item.parentSessionId) continue;
          const cwd = normPath(item.cwd);
          if (isUnderState(cwd)) {
            try { await withTimeout(api.stopSessionWork(item.sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); stoppedCount += 1; }
            catch (error) { log(`⚠️ 停止旧会话失败 ${item.sessionId}：${error?.message ?? error}；请在 DSH 检查旧任务`); }
            try { await withTimeout(api.workspace.archiveSession({ sessionId: item.sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); archivedCount += 1; } catch {}
          }
        }
      } catch {}
      for (const entry of ctx.pending.values()) {
        clearTimeout(entry.timer);
        ctx.cancelPendingEntry(entry).catch(() => {});
      }
      ctx.pending.clear();
      ctx.queued.clear();
      ctx.queuedHintAt.clear();
      ctx.sessionPromises.clear();
      ctx.drainAllPromptQueues('工作区已清空');
      ctx.social.states.clear();
      ctx.social.recentMessages.clear();
      ctx.messageMediaStore.clear();
      ctx.seenForwardIds.clear();
      ctx.social.pendingSummaries.clear();
      ctx.social.silentContext.clear();
      ctx.social.silentTurns.clear();
      ctx.social.exitingSessions.clear();
      ctx.slangWindows.clear();
      ctx.slangExtractionCooldowns.clear();
      ctx.slangSubmitTimes.clear();
      ctx.cancelAllSocialTimers();
      ctx.clearAllSocialV2Timers();
      ctx.socialV2.conversations.clear();
      ctx.CONVERSATION_TOKENS.clear();
      ctx.KNOWN_AGENT_TOKENS.clear();
      ctx.saveSocialV2State();
      ctx.state.sessions = {};
      ctx.state.sessionPolicies = {};
      ctx.reverse.clear();
      ctx.collectors.clear();
      ctx.sendToolSucceededSessions.clear();
      ctx.pendingSendToolCalls.clear();
      ctx.v2TurnStartAt.clear();
      ctx.toolCallNames.clear();
      ctx.saveState();
      try { fs.writeFileSync(ctx.ACTIVITY_LOG, ''); } catch {}
      log(`控制台：已清空 QQ 聊天工作区（停止 ${stoppedCount} 个、归档 ${archivedCount} 个会话，映射与活动日志已清空）`);
      sendJson({ ok: true, archivedCount, stoppedCount });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/open-browser') {
      const targetUrl = ctx.consoleToken
        ? `http://127.0.0.1:${ctx.boundBridgePort}/?token=${encodeURIComponent(ctx.consoleToken)}`
        : `http://127.0.0.1:${ctx.boundBridgePort}/`;
      if (process.platform === 'win32') {
        const launchPsFallback = () => {
          try {
            spawnDetached('powershell.exe', [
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
              env: { ...process.env, HAKIMI_OPEN_URL: targetUrl },
            }).unref();
          } catch {}
        };
        const browserExe = resolveWindowsDefaultBrowserExe();
        if (browserExe) {
          try {
            const bChild = spawnDetached(browserExe, [targetUrl], {
              detached: true,
              stdio: 'ignore',
            });
            bChild.on('error', launchPsFallback);
            bChild.unref();
          } catch {
            launchPsFallback();
          }
        } else {
          launchPsFallback();
        }
      } else if (process.platform === 'darwin') {
        spawnDetached('open', [targetUrl], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawnDetached('xdg-open', [targetUrl], { detached: true, stdio: 'ignore' }).unref();
      }
      log(`[open-browser] 已尝试在系统默认浏览器打开控制台 (127.0.0.1:${ctx.boundBridgePort})`);
      sendJson({ ok: true, port: ctx.boundBridgePort, url: targetUrl });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/restart') {
      if (process.env.QQ_CAT_SIDECAR_MODE && url.searchParams.get('recycle') !== '1') {
        try { ctx.saveState(); } catch {}
        try { ctx.saveSocialV2State({ immediate: true }); } catch {}
        try {
          const fresh = readConfigObject(path.join(ROOT, 'config.json'));
          if (fresh.onebot) {
            cfg.onebot = normalizeOneBotConfig(fresh.onebot);
            await bot.reconfigure(cfg.onebot);
            ctx.onebotHealth.connected = Boolean(bot.isConnected);
          }
          if (fresh.onebot?.launcher !== undefined || fresh.onebotLauncher !== undefined) {
            cfg.onebotLauncher = normalizeOneBotLauncherConfig(fresh.onebot?.launcher ?? fresh.onebotLauncher ?? cfg.onebotLauncher);
          }
          if (fresh.bilibili) {
            cfg.bilibili = normalizeBiliConfig(fresh.bilibili);
            ctx.scheduleBiliWatch();
          }
          await ctx.checkDsh();
        } catch (err) {
          log('控制台热重载提示:', err?.message ?? err);
        }
        sendJson({ ok: true, message: '已在当前面板进程内完成热重载与重连！' });
        return true;
      }
      sendJson({ ok: true, message: '正在重启桥接（若由守护窗口启动，5 秒后自动恢复）…' });
      setTimeout(async () => {
        log('控制台：重启桥接');
        try { await ctx.onebotLauncher?.stop?.(); } catch {}
        try { await ctx.wechatLauncher?.stop?.(); } catch {}
        try { ctx.wechatBot?.close?.(); } catch {}
        try { ctx.saveState(); } catch (error) { log('重启前保存会话映射失败:', error?.message ?? error); }
        try { ctx.saveSocialV2State({ immediate: true }); } catch (error) { log('重启前保存二代会话状态失败:', error?.message ?? error); }
        ctx.releaseLock();
        process.exit(0);
      }, 500);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/companion/status') {
      const cs = ctx.companionState;
      if (!cs) {
        sendJson({ ok: false, error: '心情与日程引擎尚未初始化' }, 503);
        return true;
      }
      sendJson({ ok: true, ...cs.getSnapshot() });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/companion/config') {
      const body = await readBody();
      const incoming = (body && typeof body.config === 'object' && body.config) ? body.config : body;
      const nextComp = normalizeCompanionConfig({ ...cfg.companion, ...incoming });
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      file.companion = nextComp;
      atomicWriteJson(configFile, file);
      cfg.companion = nextComp;
      log?.(`控制台：已保存心情与日程配置 (mood=${nextComp.moodEnabled}, schedule=${nextComp.scheduleEnabled}, inject=${nextComp.injectPrompt}, halfLife=${nextComp.moodHalfLifeHours}h)`);
      const snap = ctx.companionState?.getSnapshot?.() || { config: nextComp };
      sendJson({ ok: true, ...snap });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/companion/mood') {
      const cs = ctx.companionState;
      if (!cs) {
        sendJson({ ok: false, error: '心情与日程引擎尚未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const preset = String(body?.preset || '').trim().toLowerCase();
      let snap;
      if (preset === 'happy') {
        snap = cs.setMood({ valence: 62, arousal: 72, reason: '管理员调节：兴高采烈' });
      } else if (preset === 'calm') {
        snap = cs.setMood({ valence: 12, arousal: 48, reason: '管理员调节：平静自然' });
      } else if (preset === 'sleepy') {
        snap = cs.setMood({ valence: 8, arousal: 20, reason: '管理员调节：犯困打盹' });
      } else if (preset === 'annoyed') {
        snap = cs.setMood({ valence: -35, arousal: 66, reason: '管理员调节：有点烦躁' });
      } else {
        snap = cs.setMood({
          valence: body?.valence,
          arousal: body?.arousal,
          reason: String(body?.reason || '管理员手动调节').slice(0, 80),
        });
      }
      sendJson({ ok: true, ...snap });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/companion/schedule/regenerate') {
      const cs = ctx.companionState;
      if (!cs) {
        sendJson({ ok: false, error: '心情与日程引擎尚未初始化' }, 503);
        return true;
      }
      const snap = cs.regenerateSchedule();
      log?.(`控制台：已重新生成今日生活日程 (${snap.schedule?.dateStr || ''})`);
      sendJson({ ok: true, ...snap });
      return true;
    }

    // ── AGY 每日日程管理接口（仅控制台管理员） ──────────────────────────────
    if (url.pathname.startsWith('/api/agy-schedule/')) {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const sch = ctx.agyDailySchedule;
      if (!sch) {
        sendJson({ ok: false, error: 'AGY 每日日程引擎尚未初始化' }, 503);
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/agy-schedule/status') {
        const nowSlot = sch.getCurrentSlot();
        const tmrDate = getBeijingParts(Date.now(), 1).dateStr;
        const tomorrow = sch.getDay(tmrDate);
        const cfgObj = sch.getConfig();
        sendJson({
          ok: true,
          config: cfgObj,
          today: nowSlot.day,
          tomorrow,
          currentSlot: nowSlot.current,
          timeStr: nowSlot.timeStr,
          recentDays: sch.listRecentDays(7).map((d) => ({ date: d.date, weekday: d.weekday, dayTypeName: d.dayTypeName })),
        });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/agy-schedule/config') {
        const body = await readBody();
        const incoming = (body && typeof body.config === 'object' && body.config) ? body.config : body;
        const next = sch.updateConfig(incoming || {});
        log?.(`控制台：已更新 AGY 每日日程配置 (enabled=${next.enabled}, linkImageStudio=${next.linkImageStudio}, generateHour=${next.generateHour})`);
        sendJson({ ok: true, config: next });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/agy-schedule/generate') {
        try {
          const body = await readBody();
          const dayArg = String(body?.day || 'today').trim().toLowerCase();
          const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(dayArg)
            ? dayArg
            : getBeijingParts(Date.now(), dayArg === 'tomorrow' ? 1 : 0).dateStr;
          const generated = await sch.generateDay({
            dateStr,
            specialRequest: String(body?.specialRequest || '').trim(),
            dayTypeId: String(body?.dayTypeId || '').trim(),
            force: true,
          });
          sendJson({ ok: true, date: dateStr, day: generated });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/agy-schedule/save-day') {
        try {
          const body = await readBody();
          const saved = sch.saveDay(body?.date, body || {});
          log?.(`控制台：已保存 ${saved.date} 手动编辑日程`);
          sendJson({ ok: true, day: saved });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      sendJson({ ok: false, error: '未知的日程管理接口' }, 404);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/group-styles') {
      const gm = ctx.groupStyleManager;
      if (!gm) {
        sendJson({ ok: false, error: '群风格学习引擎尚未初始化' }, 503);
        return true;
      }
      const scope = String(url.searchParams.get('scope') ?? '').trim();
      const status = String(url.searchParams.get('status') ?? '').trim();
      const candidates = typeof ctx.getBiliShareCandidates === 'function'
        ? ctx.getBiliShareCandidates().filter((c) => c.kind === 'group')
        : (Array.isArray(cfg.allow?.groups) ? cfg.allow.groups : []).map((g) => ({
            key: `group:${g}`,
            kind: 'group',
            id: String(g),
            displayName: String(g),
            label: `QQ群 · group:${g}`,
          }));
      sendJson({
        ok: true,
        config: normalizeGroupStyleConfig(cfg.groupStyle),
        stats: gm.getStats(),
        items: gm.list({ scope, status }),
        groups: candidates,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/group-styles/config') {
      const body = await readBody();
      const incoming = (body && typeof body.config === 'object' && body.config) ? body.config : body;
      const nextGs = normalizeGroupStyleConfig({ ...cfg.groupStyle, ...incoming });
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      file.groupStyle = nextGs;
      atomicWriteJson(configFile, file);
      cfg.groupStyle = nextGs;
      log?.(`控制台：已保存按群风格学习配置 (enabled=${nextGs.enabled})`);
      sendJson({ ok: true, config: nextGs, stats: ctx.groupStyleManager?.getStats?.() });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/group-styles/learn') {
      const gm = ctx.groupStyleManager;
      if (!gm) {
        sendJson({ ok: false, error: '群风格学习引擎尚未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const scope = String(body?.scope || '').trim();
      const messages = typeof ctx.getGroupRecentMessagesForStyle === 'function'
        ? ctx.getGroupRecentMessagesForStyle(scope)
        : [];
      const roleName = typeof ctx.getRoleName === 'function' ? ctx.getRoleName(scope) : '哈基米';
      const res = await gm.learnFromMessages({
        scope,
        messages,
        chatJsonFn: ctx.learnStyleChatJsonFn,
        roleName,
      });
      sendJson({
        ...res,
        stats: gm.getStats(),
        items: gm.list({ scope }),
      }, res.ok ? 200 : 400);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/group-styles/add') {
      const gm = ctx.groupStyleManager;
      if (!gm) {
        sendJson({ ok: false, error: '群风格学习引擎尚未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const res = gm.addManual({
        scope: body?.scope,
        situation: body?.situation,
        expression: body?.expression,
        sample: body?.sample,
        autoApprove: body?.autoApprove === true,
      });
      sendJson({ ...res, stats: gm.getStats() }, res.ok ? 200 : 400);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/group-styles/review') {
      const gm = ctx.groupStyleManager;
      if (!gm) {
        sendJson({ ok: false, error: '群风格学习引擎尚未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const id = String(body?.id || '').trim();
      const action = String(body?.action || '').trim().toLowerCase();
      let res;
      if (action === 'approve') res = gm.setStatus(id, STYLE_STATUS.APPROVED);
      else if (action === 'reject') res = gm.setStatus(id, STYLE_STATUS.REJECTED);
      else if (action === 'pending') res = gm.setStatus(id, STYLE_STATUS.PENDING);
      else if (action === 'delete') res = gm.remove(id);
      else res = { ok: false, error: `未知审核动作: ${action}` };
      sendJson({ ...res, stats: gm.getStats() }, res.ok ? 200 : 400);
      return true;
    }

    // ── 控制台外观偏好与自定义背景图后端持久化（仅控制台管理员） ────────────
    if (url.pathname === '/api/ui-prefs' || url.pathname.startsWith('/api/ui-prefs/')) {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      if (url.pathname.startsWith('/api/ui-prefs/wallpaper')) {
        return await getWallpaperHandler()(req, _res, url, { readBody, sendJson });
      }
      const uiPrefsPath = path.join(STATE_DIR, 'ui-prefs.json');

      if (req.method === 'GET' && url.pathname === '/api/ui-prefs') {
        const fileExists = fs.existsSync(uiPrefsPath);
        const raw = fileExists ? readJsonSafe(uiPrefsPath, null) : null;
        const persisted = Boolean(fileExists && raw && typeof raw === 'object' && !Array.isArray(raw));
        const prefs = normalizeUiPrefs(persisted ? raw : {}, DEFAULT_UI_PREFS);
        const optics = normalizeUiOptics(persisted ? raw?.optics : {}, DEFAULT_UI_OPTICS);
        const wallpaper = normalizeWallpaperPrefs(persisted ? raw?.wallpaper : {}, DEFAULT_WALLPAPER_PREFS);
        const sidebar = normalizeUiSidebar(persisted ? raw?.sidebar : {}, DEFAULT_UI_SIDEBAR);
        const bgInfo = findPersistedUiBgFile(STATE_DIR);
        sendJson({
          ok: true,
          persisted,
          updatedAt: persisted ? (Number(raw.updatedAt) || 0) : 0,
          hasCustomBg: Boolean(bgInfo),
          bgExt: bgInfo?.ext || '',
          bgMime: bgInfo?.mime || '',
          bgBytes: bgInfo?.bytes || 0,
          bgUpdatedAt: bgInfo?.mtimeMs || 0,
          prefs,
          optics,
          wallpaper,
          sidebar,
        });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/ui-prefs') {
        const body = await readBody();
        const hasPrefsObj = Boolean(body && typeof body.prefs === 'object' && !Array.isArray(body.prefs));
        const bodyKeys = (body && typeof body === 'object' && !Array.isArray(body)) ? Object.keys(body) : [];
        const hasSubPrefsOnly = Boolean(
          !hasPrefsObj
          && bodyKeys.length > 0
          && bodyKeys.every((k) => k === 'optics' || k === 'wallpaper' || k === 'sidebar')
        );
        const incomingPrefs = hasPrefsObj ? body.prefs : (hasSubPrefsOnly ? {} : (body || {}));
        const incomingOptics = (body && typeof body.optics === 'object' && !Array.isArray(body.optics))
          ? body.optics
          : (hasPrefsObj && typeof body.prefs.optics === 'object' && !Array.isArray(body.prefs.optics) ? body.prefs.optics : {});
        const prevRaw = fs.existsSync(uiPrefsPath) ? readJsonSafe(uiPrefsPath, null) : null;
        const prevPrefs = normalizeUiPrefs(prevRaw || {}, DEFAULT_UI_PREFS);
        const prevOptics = normalizeUiOptics(prevRaw?.optics || {}, DEFAULT_UI_OPTICS);
        const prevWallpaper = normalizeWallpaperPrefs(prevRaw?.wallpaper || {}, DEFAULT_WALLPAPER_PREFS);
        const prevSidebar = normalizeUiSidebar(prevRaw?.sidebar || {}, DEFAULT_UI_SIDEBAR);
        const nextPrefs = normalizeUiPrefs(incomingPrefs, prevPrefs);
        const nextOptics = normalizeUiOptics(incomingOptics, prevOptics);
        const nextWallpaper = (body && typeof body.wallpaper === 'object' && !Array.isArray(body.wallpaper))
          ? normalizeWallpaperPrefs(body.wallpaper, prevWallpaper)
          : prevWallpaper;
        const nextSidebar = (body && typeof body.sidebar === 'object' && !Array.isArray(body.sidebar))
          ? normalizeUiSidebar(body.sidebar, prevSidebar)
          : prevSidebar;
        const updatedAt = Date.now();
        atomicWriteJson(uiPrefsPath, {
          ...nextPrefs,
          optics: nextOptics,
          wallpaper: nextWallpaper,
          sidebar: nextSidebar,
          updatedAt,
        });
        const bgInfo = findPersistedUiBgFile(STATE_DIR);
        sendJson({
          ok: true,
          persisted: true,
          updatedAt,
          hasCustomBg: Boolean(bgInfo),
          prefs: nextPrefs,
          optics: nextOptics,
          wallpaper: nextWallpaper,
          sidebar: nextSidebar,
        });
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/ui-prefs/bg') {
        const bgInfo = findPersistedUiBgFile(STATE_DIR);
        const rawPrefs = fs.existsSync(uiPrefsPath) ? readJsonSafe(uiPrefsPath, null) : null;
        const prefs = normalizeUiPrefs(rawPrefs || {}, DEFAULT_UI_PREFS);
        const wantRaw = url.searchParams.get('raw') === '1';
        if (!bgInfo) {
          if (wantRaw && typeof _res?.writeHead === 'function') {
            _res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            _res.end(JSON.stringify({ ok: false, hasBg: false, error: '尚未设置自定义背景' }));
            return true;
          }
          sendJson({ ok: true, hasBg: false, mimeType: '', ext: '', bytes: 0, fileName: '', dataUrl: '' });
          return true;
        }
        const extraMeta = { hasBg: true, updatedAt: bgInfo.mtimeMs };
        try {
          await sendImageFile({
            req, res: _res, path: bgInfo.filePath, url, sendJson, extraMeta,
            cacheControl: 'no-store', maxBytes: MAX_UI_CUSTOM_BG_BYTES,
            asJson: !(wantRaw && typeof _res?.writeHead === 'function'),
            inline: url.searchParams.get('chunked') !== '1' && !url.searchParams.has('chunk'),
            detectMime: header => {
              const sniff = sniffUiBgMagic(header);
              if (!sniff) return '';
              extraMeta.ext = sniff.ext;
              extraMeta.fileName = prefs.fileName || 'ui-custom-bg.' + sniff.ext;
              return sniff.mime;
            },
          });
        } catch {
          sendJson({ ok: true, hasBg: false, mimeType: '', ext: '', bytes: 0, fileName: '', dataUrl: '' });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/ui-prefs/bg') {
        const body = await readBody({ maxBytes: 14_000_000 });
        const rawDataUrl = typeof body?.dataUrl === 'string' ? body.dataUrl.trim() : '';
        if (!rawDataUrl) {
          sendJson({ ok: false, error: 'dataUrl 不能为空' }, 400);
          return true;
        }
        const match = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\r\n\s]+)$/i.exec(rawDataUrl);
        if (!match) {
          sendJson({ ok: false, error: '仅支持 PNG / JPG / WebP / GIF 格式的 Base64 DataURL 图片' }, 400);
          return true;
        }
        const declaredMime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
        const cleanB64 = match[2].replace(/\s+/g, '');
        if (!cleanB64 || cleanB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)) {
          sendJson({ ok: false, error: '图片 Base64 编码格式无效' }, 400);
          return true;
        }
        const approxBytes = Math.floor((cleanB64.length * 3) / 4) - (cleanB64.endsWith('==') ? 2 : (cleanB64.endsWith('=') ? 1 : 0));
        if (approxBytes > MAX_UI_CUSTOM_BG_BYTES) {
          sendJson({ ok: false, error: '自定义背景图片不能超过 8MB' }, 413);
          return true;
        }
        const buf = Buffer.from(cleanB64, 'base64');
        if (!buf.length) {
          sendJson({ ok: false, error: '图片内容不能为空' }, 400);
          return true;
        }
        if (buf.length > MAX_UI_CUSTOM_BG_BYTES) {
          sendJson({ ok: false, error: '自定义背景图片不能超过 8MB' }, 413);
          return true;
        }
        const sniff = sniffUiBgMagic(buf);
        if (!sniff) {
          sendJson({ ok: false, error: '图片文件头魔数校验未通过，仅支持真实 PNG / JPG / WebP / GIF 图片' }, 400);
          return true;
        }
        if (sniff.mime !== declaredMime) {
          sendJson({ ok: false, error: `图片声明类型 (${declaredMime}) 与文件头实际格式 (${sniff.mime}) 不一致` }, 400);
          return true;
        }
        const targetBgPath = path.join(STATE_DIR, `ui-custom-bg.${sniff.ext}`);
        atomicWriteBinaryFile(targetBgPath, buf);
        for (const item of UI_CUSTOM_BG_TYPES) {
          if (item.ext === sniff.ext) continue;
          try { fs.rmSync(path.join(STATE_DIR, `ui-custom-bg.${item.ext}`), { force: true }); } catch {}
        }
        const prevRaw = fs.existsSync(uiPrefsPath) ? readJsonSafe(uiPrefsPath, null) : null;
        const prevPrefs = normalizeUiPrefs(prevRaw || {}, DEFAULT_UI_PREFS);
        const prevOptics = normalizeUiOptics(prevRaw?.optics || {}, DEFAULT_UI_OPTICS);
        const prevWallpaper = normalizeWallpaperPrefs(prevRaw?.wallpaper || {}, DEFAULT_WALLPAPER_PREFS);
        const prevSidebar = normalizeUiSidebar(prevRaw?.sidebar || {}, DEFAULT_UI_SIDEBAR);
        const incomingPrefs = (body && typeof body.prefs === 'object' && !Array.isArray(body.prefs)) ? body.prefs : {};
        const incomingOptics = (body && typeof body.optics === 'object' && !Array.isArray(body.optics))
          ? body.optics
          : (typeof incomingPrefs.optics === 'object' && !Array.isArray(incomingPrefs.optics) ? incomingPrefs.optics : {});
        const nextSidebar = (body && typeof body.sidebar === 'object' && !Array.isArray(body.sidebar))
          ? normalizeUiSidebar(body.sidebar, prevSidebar)
          : prevSidebar;
        const nextFileName = typeof body?.fileName === 'string'
          ? body.fileName
          : (typeof incomingPrefs.fileName === 'string' ? incomingPrefs.fileName : (prevPrefs.fileName || `ui-custom-bg.${sniff.ext}`));
        const nextPrefs = normalizeUiPrefs({ ...incomingPrefs, fileName: nextFileName }, prevPrefs);
        const nextOptics = normalizeUiOptics(incomingOptics, prevOptics);
        const nextWallpaper = normalizeWallpaperPrefs({ ...prevWallpaper, mode: 'upload', itemId: '' }, prevWallpaper);
        const updatedAt = Date.now();
        atomicWriteJson(uiPrefsPath, {
          ...nextPrefs,
          optics: nextOptics,
          wallpaper: nextWallpaper,
          sidebar: nextSidebar,
          updatedAt,
        });
        log?.(`控制台：已保存自定义背景图片 (${sniff.ext}, ${Math.round(buf.length / 1024)} KB)`);
        sendJson({
          ok: true,
          hasBg: true,
          hasCustomBg: true,
          ext: sniff.ext,
          mimeType: sniff.mime,
          bytes: buf.length,
          fileName: nextPrefs.fileName,
          updatedAt,
          prefs: nextPrefs,
          optics: nextOptics,
          wallpaper: nextWallpaper,
          sidebar: nextSidebar,
        });
        return true;
      }

      if (
        (req.method === 'POST' && url.pathname === '/api/ui-prefs/bg/clear')
        || (req.method === 'DELETE' && url.pathname === '/api/ui-prefs/bg')
      ) {
        let removedCount = 0;
        for (const item of UI_CUSTOM_BG_TYPES) {
          const fp = path.join(STATE_DIR, `ui-custom-bg.${item.ext}`);
          try {
            if (fs.existsSync(fp)) {
              fs.rmSync(fp, { force: true });
              removedCount += 1;
            }
          } catch {}
        }
        let nextWallpaper = normalizeWallpaperPrefs({ mode: 'none', itemId: '' }, DEFAULT_WALLPAPER_PREFS);
        if (fs.existsSync(uiPrefsPath)) {
          const prevRaw = readJsonSafe(uiPrefsPath, null);
          const nextPrefs = normalizeUiPrefs({ ...(prevRaw || {}), fileName: '' }, DEFAULT_UI_PREFS);
          const prevOptics = normalizeUiOptics(prevRaw?.optics || {}, DEFAULT_UI_OPTICS);
          const prevWallpaper = normalizeWallpaperPrefs(prevRaw?.wallpaper || {}, DEFAULT_WALLPAPER_PREFS);
          const prevSidebar = normalizeUiSidebar(prevRaw?.sidebar || {}, DEFAULT_UI_SIDEBAR);
          nextWallpaper = normalizeWallpaperPrefs({ ...prevWallpaper, mode: 'none', itemId: '' }, prevWallpaper);
          atomicWriteJson(uiPrefsPath, {
            ...nextPrefs,
            optics: prevOptics,
            wallpaper: nextWallpaper,
            sidebar: prevSidebar,
            updatedAt: Date.now(),
          });
        }
        if (removedCount > 0) {
          log?.('控制台：已清除自定义背景图片并恢复默认背景');
        }
        sendJson({ ok: true, cleared: removedCount > 0, hasCustomBg: false, wallpaper: nextWallpaper });
        return true;
      }

      sendJson({ ok: false, error: '未知的外观偏好接口' }, 404);
      return true;
    }

    return false;
  };
}
