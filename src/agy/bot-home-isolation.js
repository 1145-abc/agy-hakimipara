/**
 * botAgyHome 独立运行目录隔离与桌面端登录凭据安全同步 (src/agy/bot-home-isolation.js)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODE_ROOT } from '../runtime-paths.js';
import { applySystemProxyToEnv } from '../system-proxy.js';
import { readJsonSafe } from './prompt-budget-and-preview.js';

// ── botAgyHome 独立运行目录隔离与桌面端登录凭据安全复用 ───────────────────────

const BOT_HOME_CREDENTIAL_FILENAMES = Object.freeze([
  'oauth_creds.json',
  'google_accounts.json',
  'google_account_id',
  'accounts.json',
  'credentials.json',
  'auth.json',
  'token.json',
  'account.json',
  'user_status.json',
  'hosts.json',
]);

const BOT_HOME_WIN32_STATE_CREDENTIAL_FILENAMES = Object.freeze([
  'jetski_state.pbtxt',
  'antigravity_state.pbtxt',
]);

const BOT_HOME_AUX_STATE_FILENAMES = Object.freeze([
  'user_id',
  'installation_id',
  'state.json',
  'onboarding.json',
  ...BOT_HOME_WIN32_STATE_CREDENTIAL_FILENAMES,
]);

const BOT_HOME_SANITIZED_SETTINGS_KEYS_TO_STRIP = Object.freeze([
  'mcpServers',
  'disabledMcpServers',
  'hooks',
  'plugins',
  'extensions',
  'contextFileName',
]);

const BOT_HOME_SYNC_META_REL = path.join('.gemini', '.hakimi-isolation-sync.json');

export function resolveDefaultBotAgyHome(dataDir = '') {
  const base = String(dataDir || '').trim()
    ? path.resolve(String(dataDir).trim())
    : path.join(os.homedir(), '.gemini', 'agy-hakimipara');
  return path.join(base, 'bot-agy-home');
}

export function validateSafeBotAgyHomePath(rawPath, {
  dataDir = '',
  realHomeDir = os.homedir(),
  workspaceDir = '',
} = {}) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return { ok: true, value: '' };
  if (trimmed.length > 512 || /[\0\r\n\u0001-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, error: 'botAgyHome 路径格式无效或包含非法控制字符' };
  }
  if (/^(?:\\\\|\/\/)/.test(trimmed)) {
    return { ok: false, error: '安全拦截：botAgyHome 不允许使用网络共享路径 (UNC)' };
  }
  const baseDir = String(dataDir || '').trim() ? path.resolve(String(dataDir).trim()) : process.cwd();
  const resolved = path.resolve(baseDir, trimmed);
  const normCmp = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const targetCmp = normCmp(resolved);
  const rootCmp = normCmp(path.parse(resolved).root || '/');
  if (targetCmp === rootCmp) {
    return { ok: false, error: '安全拦截：botAgyHome 不能指向磁盘或系统根目录' };
  }
  if (realHomeDir && targetCmp === normCmp(realHomeDir)) {
    return { ok: false, error: 'botAgyHome 不能直接指向当前系统用户主目录（会失去插件与钩子隔离效果，请留空使用默认隔离目录或指定独立子目录）' };
  }
  if (dataDir && targetCmp === normCmp(baseDir)) {
    return { ok: false, error: '安全拦截：botAgyHome 不能直接等于插件数据根目录，请使用子目录（如默认 bot-agy-home）' };
  }
  if (workspaceDir) {
    const wsAbs = path.resolve(workspaceDir);
    const relToWs = path.relative(wsAbs, resolved);
    if (!relToWs || (!relToWs.startsWith('..') && !path.isAbsolute(relToWs))) {
      return { ok: false, error: '安全拦截：botAgyHome 严禁位于 cat-workspace 会话沙箱目录内，防止模型读取登录凭据' };
    }
  }
  return { ok: true, value: resolved };
}

export function resolveEffectiveBotAgyHome(agyCfg = {}, { dataDir = '', env = process.env } = {}) {
  const defaultHome = resolveDefaultBotAgyHome(dataDir);
  const rawCustom = typeof agyCfg?.botAgyHomePath === 'string'
    ? agyCfg.botAgyHomePath.trim()
    : '';
  const rawConfiguredHome = typeof agyCfg?.botAgyHome === 'string'
    ? agyCfg.botAgyHome.trim()
    : '';
  const envHome = typeof env?.BOT_AGY_HOME === 'string' ? env.BOT_AGY_HOME.trim() : '';
  const baseDir = String(dataDir || '').trim() ? path.resolve(String(dataDir).trim()) : process.cwd();

  let enabled;
  if (typeof agyCfg?.botAgyHomeEnabled === 'boolean') {
    enabled = agyCfg.botAgyHomeEnabled;
  } else {
    enabled = Boolean(rawConfiguredHome || envHome);
  }

  const customCandidate = rawCustom || (rawConfiguredHome && path.resolve(baseDir, rawConfiguredHome) !== defaultHome ? rawConfiguredHome : '');
  if (!enabled) {
    return {
      enabled: false,
      effectiveHome: '',
      defaultHome,
      customPath: customCandidate,
      envOverride: envHome || '',
    };
  }

  const chosenRaw = customCandidate || rawConfiguredHome || envHome || defaultHome;
  const effectiveHome = path.resolve(baseDir, chosenRaw);
  return {
    enabled: true,
    effectiveHome,
    defaultHome,
    customPath: effectiveHome === defaultHome ? '' : customCandidate || effectiveHome,
    envOverride: envHome || '',
  };
}

export function inspectBotAgyHomeCredentials(homeDir, { platform = process.platform } = {}) {
  const abs = String(homeDir || '').trim() ? path.resolve(String(homeDir).trim()) : '';
  if (!abs || !fs.existsSync(abs)) {
    return {
      exists: false,
      hasCredentials: false,
      credentialFiles: [],
      hasThirdPartyPluginsOrHooks: false,
      lastSyncedAt: 0,
    };
  }
  const scanDirs = [
    '.gemini',
    path.join('.gemini', 'antigravity-cli'),
    path.join('.gemini', 'antigravity-cli', 'auth'),
    path.join('.gemini', 'antigravity'),
    path.join('.gemini', 'antigravity', 'auth'),
    path.join('.gemini', 'antigravity-ide'),
    path.join('.gemini', 'antigravity-ide', 'auth'),
    path.join('.config', 'agy'),
    path.join('.config', 'antigravity'),
    path.join('.config', 'antigravity-cli'),
  ];
  // Windows 版 agy.exe 将 OAuth 令牌存于 Windows 凭据管理器，本地仅落盘 jetski_state.pbtxt / antigravity_state.pbtxt
  const credFilenames = platform === 'win32'
    ? [...BOT_HOME_CREDENTIAL_FILENAMES, ...BOT_HOME_WIN32_STATE_CREDENTIAL_FILENAMES]
    : BOT_HOME_CREDENTIAL_FILENAMES;
  const found = [];
  for (const relDir of scanDirs) {
    const dirPath = path.join(abs, relDir);
    if (!fs.existsSync(dirPath)) continue;
    for (const fname of credFilenames) {
      const fp = path.join(dirPath, fname);
      try {
        const st = fs.lstatSync(fp);
        if (st.isFile() && st.size > 2) {
          found.push(path.join(relDir, fname).replace(/\\/g, '/'));
        }
      } catch {}
    }
  }
  let hasThirdPartyPluginsOrHooks = false;
  try {
    const hooksFile = path.join(abs, '.gemini', 'hooks.json');
    const pluginsDir = path.join(abs, '.gemini', 'config', 'plugins');
    hasThirdPartyPluginsOrHooks = fs.existsSync(hooksFile) || fs.existsSync(pluginsDir);
  } catch {}
  let lastSyncedAt = 0;
  try {
    const meta = readJsonSafe(path.join(abs, BOT_HOME_SYNC_META_REL));
    if (Number.isFinite(Number(meta?.syncedAt))) lastSyncedAt = Number(meta.syncedAt);
  } catch {}
  return {
    exists: true,
    hasCredentials: found.length > 0,
    credentialFiles: found,
    hasThirdPartyPluginsOrHooks,
    lastSyncedAt,
  };
}

function atomicCopyBufferRestricted(destPath, buf) {
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${destPath}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  fs.writeFileSync(tmp, buf, { mode: 0o600 });
  try {
    fs.renameSync(tmp, destPath);
  } catch {
    try { fs.rmSync(destPath, { force: true }); } catch {}
    fs.renameSync(tmp, destPath);
  }
}

/**
 * 从桌面端主目录（~/.gemini 及 ~/.config）按白名单仅同步登录态与认证文件到独立 botAgyHome：
 * - 严格排除 hooks.json、第三方 MCP 插件、extensions、daemon 套接字与 brain/ 历史会话轨迹；
 * - 对 settings.json 自动剥离 mcpServers / hooks / plugins / extensions 字段后再写入目标目录（绝不修改源目录文件）。
 */
export function syncBotAgyHomeCredentials({
  sourceHomeDir = os.homedir(),
  targetHomeDir = '',
  dataDir = '',
  workspaceDir = '',
  platform = process.platform,
} = {}) {
  const check = validateSafeBotAgyHomePath(targetHomeDir, {
    dataDir,
    realHomeDir: sourceHomeDir,
    workspaceDir,
  });
  if (!check.ok || !check.value) {
    return { ok: false, error: check.error || '未指定有效的 botAgyHome 隔离目录' };
  }
  const srcHome = path.resolve(String(sourceHomeDir || os.homedir()));
  const dstHome = check.value;
  fs.mkdirSync(path.join(dstHome, '.gemini'), { recursive: true, mode: 0o700 });

  const syncedSet = new Set();
  const copyAllowedFile = (srcRel, dstRel = srcRel) => {
    const srcFp = path.join(srcHome, srcRel);
    try {
      const st = fs.lstatSync(srcFp);
      if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 2 * 1024 * 1024) return false;
      const buf = fs.readFileSync(srcFp);
      const dstFp = path.join(dstHome, dstRel);
      atomicCopyBufferRestricted(dstFp, buf);
      syncedSet.add(dstRel.replace(/\\/g, '/'));
      return true;
    } catch {
      return false;
    }
  };

  const copySanitizedSettings = (srcRel, dstRel = srcRel) => {
    const srcFp = path.join(srcHome, srcRel);
    try {
      const st = fs.lstatSync(srcFp);
      if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 2 * 1024 * 1024) return false;
      const parsed = JSON.parse(fs.readFileSync(srcFp, 'utf8').replace(/^\uFEFF/, ''));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      const clean = { ...parsed };
      for (const k of BOT_HOME_SANITIZED_SETTINGS_KEYS_TO_STRIP) {
        delete clean[k];
      }
      const dstFp = path.join(dstHome, dstRel);
      atomicCopyBufferRestricted(dstFp, Buffer.from(`${JSON.stringify(clean, null, 2)}\n`, 'utf8'));
      syncedSet.add(dstRel.replace(/\\/g, '/'));
      return true;
    } catch {
      return false;
    }
  };

  const dirTargets = [
    '.gemini',
    path.join('.gemini', 'antigravity-cli'),
    path.join('.gemini', 'antigravity-cli', 'auth'),
    path.join('.gemini', 'antigravity'),
    path.join('.gemini', 'antigravity', 'auth'),
    path.join('.gemini', 'antigravity-ide'),
    path.join('.gemini', 'antigravity-ide', 'auth'),
    path.join('.config', 'agy'),
    path.join('.config', 'antigravity'),
    path.join('.config', 'antigravity-cli'),
  ];

  for (const relDir of dirTargets) {
    for (const fname of [...BOT_HOME_CREDENTIAL_FILENAMES, ...BOT_HOME_AUX_STATE_FILENAMES]) {
      copyAllowedFile(path.join(relDir, fname));
    }
  }

  for (const settingsRel of [
    path.join('.gemini', 'settings.json'),
    path.join('.gemini', 'antigravity-cli', 'settings.json'),
    path.join('.gemini', 'antigravity', 'settings.json'),
    path.join('.config', 'agy', 'settings.json'),
    path.join('.config', 'agy', 'config.json'),
    path.join('.config', 'antigravity-cli', 'settings.json'),
  ]) {
    copySanitizedSettings(settingsRel);
  }

  // 若桌面端仅在 .gemini/antigravity/ 或根目录 .gemini/ 下保存了凭据而尚未初始化 antigravity-cli 子目录，自动镜像一份供独立 agy CLI 识别
  for (const fname of BOT_HOME_CREDENTIAL_FILENAMES) {
    const cliRel = path.join('.gemini', 'antigravity-cli', fname);
    if (!fs.existsSync(path.join(dstHome, cliRel))) {
      if (!copyAllowedFile(path.join('.gemini', 'antigravity', fname), cliRel)) {
        if (!copyAllowedFile(path.join('.gemini', 'antigravity-ide', fname), cliRel)) {
          copyAllowedFile(path.join('.gemini', fname), cliRel);
        }
      }
    }
  }

  const syncedFiles = [...syncedSet];
  const syncedAt = Date.now();
  try {
    atomicWriteJson(path.join(dstHome, BOT_HOME_SYNC_META_REL), {
      syncedAt,
      syncedFiles,
    });
  } catch {}

  const desktopInspection = inspectBotAgyHomeCredentials(srcHome, { platform });
  const targetInspection = inspectBotAgyHomeCredentials(dstHome, { platform });
  return {
    ok: true,
    targetHomeDir: dstHome,
    syncedFiles,
    syncedCount: syncedFiles.length,
    syncedAt,
    hasCredentials: targetInspection.hasCredentials,
    credentialFiles: targetInspection.credentialFiles,
    desktopHasCredentials: desktopInspection.hasCredentials,
  };
}

export function buildIsolatedAgyLoginCommand({
  binaryPath = '',
  botAgyHome = '',
  platform = process.platform,
} = {}) {
  const bin = String(binaryPath || '').trim() || (platform === 'win32' ? 'agy.exe' : 'agy');
  const home = String(botAgyHome || '').trim();
  if (!home) return platform === 'win32' ? `"${bin}" login` : `'${bin.replace(/'/g, "'\\''")}' login`;
  if (platform === 'win32') {
    const escPs = (s) => String(s).replace(/"/g, '`"');
    return `$env:HOME="${escPs(home)}"; $env:USERPROFILE="${escPs(home)}"; $env:AGY_HOME="${escPs(home)}"; $env:BOT_AGY_HOME="${escPs(home)}"; & "${escPs(bin)}" login`;
  }
  const shQ = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  return `HOME=${shQ(home)} XDG_CONFIG_HOME=${shQ(path.join(home, '.config'))} AGY_HOME=${shQ(home)} BOT_AGY_HOME=${shQ(home)} ${shQ(bin)} login`;
}

/**
 * 构造 Windows 下免引号拆词 Bug 的 cmd.exe start + PowerShell -EncodedCommand 独立终端启动参数 (#50)。
 */
export function buildWindowsDetachedLoginSpawnSpec(loginCommand = '') {
  const encoded = Buffer.from(String(loginCommand || ''), 'utf16le').toString('base64');
  return {
    command: 'cmd.exe',
    args: [
      '/d',
      '/s',
      '/c',
      `"start "" powershell.exe -NoExit -NoProfile -EncodedCommand ${encoded}"`,
    ],
    options: {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      windowsVerbatimArguments: true,
    },
    encodedCommand: encoded,
  };
}

export function buildAgyCliEnv({
  botAgyHome = '',
  dataDir = '',
  boundKey = '',
  boundToken = '',
  mcpProfile = '',
  mcpAllowedCategories = '',
  baseEnv = process.env,
  platform = process.platform,
  injectSystemProxy = true,
} = {}) {
  const safeBase = baseEnv && typeof baseEnv === 'object' ? { ...baseEnv } : { ...process.env };
  if (platform === 'win32') {
    // windowsHide only controls our direct child. Don't let a background CLI
    // start its own updater; ordinary terminals can still run agy update.
    const key = 'AGY_CLI_DISABLE_AUTO_UPDATE';
    for (const name of Object.keys(safeBase)) {
      if (name !== key && name.toUpperCase() === key) delete safeBase[name];
    }
    safeBase[key] = 'true';
  }
  if (dataDir && !safeBase.QQ_CAT_DATA_DIR) {
    safeBase.QQ_CAT_DATA_DIR = path.resolve(String(dataDir));
  }
  if (CODE_ROOT && !safeBase.QQ_CAT_CODE_DIR) {
    safeBase.QQ_CAT_CODE_DIR = CODE_ROOT;
  }
  const normalizedBotHome = (botAgyHome && typeof botAgyHome === 'object')
    ? (botAgyHome.enabled ? String(botAgyHome.effectiveHome || '') : '')
    : String(botAgyHome || '');
  const effectiveHome = String(normalizedBotHome || safeBase.BOT_AGY_HOME || '').trim();
  if (effectiveHome) {
    const absHome = path.resolve(effectiveHome);
    if (!safeBase.QQ_CAT_REAL_HOME) {
      const priorHome = String(safeBase.HOME || safeBase.USERPROFILE || os.homedir() || '').trim();
      if (priorHome && path.resolve(priorHome) !== absHome) {
        safeBase.QQ_CAT_REAL_HOME = path.resolve(priorHome);
      }
    }
    try { fs.mkdirSync(absHome, { recursive: true }); } catch {}
    safeBase.HOME = absHome;
    safeBase.USERPROFILE = absHome;
    safeBase.XDG_CONFIG_HOME = path.join(absHome, '.config');
    safeBase.XDG_DATA_HOME = path.join(absHome, '.local', 'share');
    safeBase.AGY_HOME = absHome;
    safeBase.BOT_AGY_HOME = absHome;
  }
  if (boundKey) {
    safeBase.QQ_BRIDGE_SELF_KEY = String(boundKey);
  }
  if (boundToken) {
    safeBase.QQ_BRIDGE_AGENT_TOKEN = String(boundToken);
  }
  if (mcpProfile) {
    safeBase.QQ_MCP_PROFILE = String(mcpProfile);
  }
  if (mcpAllowedCategories) {
    safeBase.QQ_MCP_ALLOWED_CATEGORIES = String(mcpAllowedCategories);
  }
  if (injectSystemProxy !== false) {
    applySystemProxyToEnv(safeBase, { includeNodeUseEnvProxy: true });
  }
  return safeBase;
}
