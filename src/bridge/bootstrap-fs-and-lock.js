import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  DEFAULT_ONEBOT_LAUNCHER_CONFIG,
  normalizeOneBotLauncherConfig,
} from '../onebot-launcher.js';
import {
  DEFAULT_WHALE_WEBHOOK_CONFIG,
  normalizeWhaleWebhookConfig,
} from '../whale-wechat-adapter.js';
import {
  AGY_ACCEPTED_EFFORT_OPTIONS,
  DEFAULT_AGY_MODEL,
  resolveAgyBinary,
  validateSafeAgyBinaryPath,
} from '../agy-client.js';
import { hardenDir, isHardened, manualDirCommand } from '../state-acl.mjs';
import { parseQqJsonCard, parseQqMusicSegment, parseQqXmlCard } from '../qq-card-parser.js';
import { forwardIdFromData } from '../forward.js';
import { truncateText } from '../md-to-plain.js';
import { makePlatformKey } from '../platform-key.js';

export const MODE_INPUT_ALIASES = Object.freeze({
  chat: 'chat',
  reserved: 'reserved',
  reserved2: 'reserved2',
  simulation: 'reserved2',
  'closed-agent': 'closed-agent',
});

export const VALID_MODES = Object.freeze([...new Set(Object.values(MODE_INPUT_ALIASES))]);

export function normalizeModeInput(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  return Object.prototype.hasOwnProperty.call(MODE_INPUT_ALIASES, key) ? MODE_INPUT_ALIASES[key] : null;
}

export function settingFromDshNamespace(ns, key) {
  if (!ns || typeof ns !== 'object') return undefined;
  for (const layer of [ns.user, ns.value]) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue;
    if (Object.prototype.hasOwnProperty.call(layer, key) && layer[key] !== undefined) return layer[key];
  }
  return undefined;
}

export function readJsonSafe(file, fallback, required = false) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch (error) {
    if (required) throw new Error(`配置文件读取/解析失败：${file}（${error?.message ?? error}）`);
    return fallback;
  }
}

export function readConfigObject(file) {
  const parsed = readJsonSafe(file, null, true);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const kind = parsed === null ? 'null' : Array.isArray(parsed) ? '数组' : typeof parsed;
    throw new Error(`config.json 顶层不是对象（实际是 ${kind}），已拒绝改写以免覆盖整份配置：${file}`);
  }
  return parsed;
}

export function renameWithRetry(from, to, attempts = 4) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1)); } catch {}
    }
  }
  throw lastError;
}

export function writeFileSyncWithRetry(file, content, attempts = 3) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 });
      return;
    } catch (error) {
      lastError = error;
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 35 * (i + 1)); } catch {}
    }
  }
  throw lastError;
}

export function atomicWriteText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const content = String(text ?? '');
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    try {
      renameWithRetry(tmp, file);
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error;
      writeFileSyncWithRetry(file, content);
    }
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

export function atomicWriteJson(file, obj) {
  atomicWriteText(file, JSON.stringify(obj, null, 2) + '\n');
}

export const SILENT_MARKER = '[SILENT]';
export function isSilentMarker(text) {
  return /^\s*\[SILENT\]\s*$/i.test(String(text ?? '').trim());
}

const SEND_TOOL_RE = /^mcp__(?:onebot|onebot-safe)__(?:qq_(?:send_group_message|send_private_message|reply|send_burst|send_message|send_sticker|send_self_image|send_generated_image|send_web_image|codex_generate_image|speak|send_voice|share_music)|wechat_(?:pat|send_file))$/;
export function isSendToolName(name) {
  return SEND_TOOL_RE.test(String(name ?? ''));
}

export const SPACE_SPLIT_HINT = '想分多条消息时用空格分隔；不想分条就不要加空格，用标点连接。注意：中英文/数字之间的空格也会被当作分条信号。';
export const DIRECTION_HINT = '注意：消息里的 [引用 某人：...] 表示这句话是在回应被引用的人；引用的是你的消息才是在找你，引用别人时别默认是在找你。';

export const REASONING_EFFORT_OPTIONS = ['low', 'high', 'max'];
export const REASONING_EFFORT_DEFAULT = 'max';
export const REASONING_EFFORT_NONE = 'none';
export const AGY_DEFAULT_MODEL = DEFAULT_AGY_MODEL;
export const AGY_DEFAULT_EFFORT = 'low';
const AGY_FALLBACK_EFFORT_OPTIONS = ['low', 'medium', 'high', 'xhigh', 'max'];

export function agyEffortOptions() {
  return (typeof AGY_ACCEPTED_EFFORT_OPTIONS !== 'undefined' && Array.isArray(AGY_ACCEPTED_EFFORT_OPTIONS) && AGY_ACCEPTED_EFFORT_OPTIONS.length > 0)
    ? AGY_ACCEPTED_EFFORT_OPTIONS
    : AGY_FALLBACK_EFFORT_OPTIONS;
}

export function normalizeReasoningEffort(value) {
  const v = String(value ?? '').trim();
  if (!v || /\p{Cc}/u.test(v)) {
    throw new Error(`思考强度不能为空或包含控制字符；${REASONING_EFFORT_NONE} 表示不指定`);
  }
  if (v.toLowerCase() === REASONING_EFFORT_NONE) return REASONING_EFFORT_NONE;
  return v;
}

export function escapeCqText(text) {
  return String(text ?? '').replace(/\[CQ:/gi, '[CQ：');
}

export function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

export function sanitizeRoleName(name) {
  return String(name ?? '').replace(/[^\w\u4e00-\u9fff-]/g, '');
}

export function normalizeOwnerQQ(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  return n;
}

export function normalizeIdList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const v of value) {
    const raw = String(v ?? '').trim();
    if (!raw) continue;
    if (/^\d+$/.test(raw)) {
      out.push(raw);
      continue;
    }
    const m = /^(qq|wechat):(?:(group|private):)?(\d+)$/i.exec(raw);
    if (m) {
      out.push(m[2] ? `${m[1].toLowerCase()}:${m[2].toLowerCase()}:${m[3]}` : `${m[1].toLowerCase()}:${m[3]}`);
    }
  }
  return out;
}

export function ignoredSender(id, cfg) {
  const sender = String(id ?? '');
  if (!sender || sender === String(cfg.ownerQQ ?? '')) return false;
  return Array.isArray(cfg.ignore?.sendQQ) && cfg.ignore.sendQQ.includes(sender);
}

export const DEFAULT_WECHAT_CONFIG = Object.freeze({
  enabled: false,
  autoStart: false,
  selfName: '微信哈基米',
  ownerWechatId: '',
  watch: '',
  reversePath: '/onebot/v11/wechat',
  launcher: DEFAULT_ONEBOT_LAUNCHER_CONFIG,
  whaleWebhook: DEFAULT_WHALE_WEBHOOK_CONFIG,
});

export function normalizeWechatConfig(raw = {}, existing = DEFAULT_WECHAT_CONFIG) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const prev = existing && typeof existing === 'object' ? existing : DEFAULT_WECHAT_CONFIG;
  const revRaw = String(src.reversePath !== undefined ? src.reversePath : (prev.reversePath || '/onebot/v11/wechat')).trim();
  const reversePath = (revRaw.startsWith('/') ? revRaw : `/${revRaw}`).replace(/\/+$/, '') || '/onebot/v11/wechat';
  const rawOwnerWx = String(src.ownerWechatId !== undefined ? src.ownerWechatId : (prev.ownerWechatId || '')).trim();
  const ownerWechatId = rawOwnerWx.replace(/^wechat:private:/i, '').trim().slice(0, 64);
  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : Boolean(prev.enabled),
    autoStart: src.autoStart !== undefined ? Boolean(src.autoStart) : Boolean(prev.autoStart),
    selfName: String(src.selfName !== undefined ? src.selfName : (prev.selfName || '微信哈基米')).trim().slice(0, 40) || '微信哈基米',
    ownerWechatId,
    watch: String(src.watch !== undefined ? src.watch : (prev.watch || '')).trim().slice(0, 500),
    reversePath,
    launcher: normalizeOneBotLauncherConfig(
      src.launcher !== undefined ? src.launcher : (prev.launcher ?? DEFAULT_ONEBOT_LAUNCHER_CONFIG),
      prev.launcher ?? DEFAULT_ONEBOT_LAUNCHER_CONFIG,
    ),
    whaleWebhook: normalizeWhaleWebhookConfig(
      src.whaleWebhook !== undefined ? src.whaleWebhook : (prev.whaleWebhook ?? DEFAULT_WHALE_WEBHOOK_CONFIG),
      prev.whaleWebhook ?? DEFAULT_WHALE_WEBHOOK_CONFIG,
    ),
  };
}

export function localClock(atMs = Date.now()) {
  const d = new Date(atMs);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function boundedTimerDelay(value, fallback = 0, min = 0, max = 86400000) {
  const n = Number(value);
  return Math.min(max, Math.max(min, Math.round(Number.isFinite(n) ? n : fallback)));
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, boundedTimerDelay(ms)));
export const convKey = (kind, id, platform = '') => (
  platform ? makePlatformKey(platform, kind, id) : `${kind}:${id}`
);

export function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function parseIncomingMessageSegments(segments, options = {}) {
  const {
    resolveAtName,
    resolveReply,
    includeReply = true,
    selfId = null,
  } = options ?? {};
  if (typeof segments === 'string') {
    const trimmed = segments.trim();
    return {
      textContent: trimmed,
      plainContent: trimmed,
      quoteTargetIsSelf: false,
      hasReplySegment: false,
      replyInfos: new Map(),
    };
  }
  const list = Array.isArray(segments) ? segments : [];
  const atMap = new Map();
  const replyMap = new Map();
  const tasks = [];
  let hasReplySegment = false;

  for (const seg of list) {
    const d = seg?.data ?? {};
    if (seg?.type === 'at' && d.qq != null && d.qq !== 'all') {
      const qqKey = String(d.qq);
      if (resolveAtName && !atMap.has(qqKey)) {
        atMap.set(qqKey, null);
        tasks.push(
          Promise.resolve()
            .then(() => resolveAtName(qqKey))
            .then((name) => { atMap.set(qqKey, name || null); })
            .catch(() => { atMap.set(qqKey, null); }),
        );
      }
    } else if (seg?.type === 'reply') {
      hasReplySegment = true;
      if (includeReply && resolveReply && d.id != null) {
        const replyId = String(d.id);
        if (!replyMap.has(replyId)) {
          replyMap.set(replyId, null);
          tasks.push(
            Promise.resolve()
              .then(() => resolveReply(replyId))
              .then((info) => { replyMap.set(replyId, info || null); })
              .catch(() => { replyMap.set(replyId, null); }),
          );
        }
      }
    }
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }

  const textOut = [];
  const plainOut = [];
  let quoteTargetIsSelf = false;
  const selfStr = selfId != null ? String(selfId) : '';

  for (const seg of list) {
    const d = seg?.data ?? {};
    switch (seg?.type) {
      case 'text': {
        const t = d.text ?? '';
        textOut.push(t);
        plainOut.push(t);
        break;
      }
      case 'at': {
        const piece = d.qq === 'all'
          ? '@全体成员'
          : (atMap.get(String(d.qq)) ? `@${atMap.get(String(d.qq))}` : `@${d.qq}`);
        textOut.push(piece);
        plainOut.push(piece);
        break;
      }
      case 'face': {
        const piece = `[表情${d.id ?? ''}]`;
        textOut.push(piece);
        plainOut.push(piece);
        break;
      }
      case 'mface': {
        const piece = `[表情${d.summary ? `:${d.summary}` : ''}]`;
        textOut.push(piece);
        plainOut.push(piece);
        break;
      }
      case 'image':
        textOut.push('[图片]');
        plainOut.push('[图片]');
        break;
      case 'record':
        textOut.push('[语音]');
        plainOut.push('[语音]');
        break;
      case 'video':
        textOut.push('[视频]');
        plainOut.push('[视频]');
        break;
      case 'file': {
        const piece = `[文件${d.name ?? ''}]`;
        textOut.push(piece);
        plainOut.push(piece);
        break;
      }
      case 'reply': {
        const info = d.id != null ? replyMap.get(String(d.id)) : null;
        if (selfStr && info?.userId != null && String(info.userId) === selfStr) {
          quoteTargetIsSelf = true;
        }
        if (!includeReply) break;
        let replyText = '';
        if (info?.sender || info?.text) {
          const parts = [];
          if (info.sender) parts.push(info.sender);
          if (info.text) parts.push(info.text);
          replyText = `[引用 ${parts.join('：')}]`;
        }
        textOut.push(replyText || '[引用消息]');
        break;
      }
      case 'json': {
        const piece = parseQqJsonCard(d).text;
        textOut.push(piece);
        plainOut.push(piece);
        break;
      }
      case 'xml': {
        const piece = parseQqXmlCard(d).text;
        textOut.push(piece);
        plainOut.push(piece);
        break;
      }
      case 'music': {
        const piece = parseQqMusicSegment(d).text;
        textOut.push(piece);
        plainOut.push(piece);
        break;
      }
      case 'markdown': {
        const piece = String(d.text ?? d.content ?? '[Markdown]');
        textOut.push(piece);
        plainOut.push(piece);
        break;
      }
      case 'forward': {
        const fid = forwardIdFromData(d);
        const piece = fid ? `[转发消息 id=${fid}]` : '[转发消息]';
        textOut.push(piece);
        plainOut.push(piece);
        break;
      }
      default: {
        const piece = `[${seg?.type ?? '未知'}]`;
        textOut.push(piece);
        plainOut.push(piece);
        break;
      }
    }
  }

  return {
    textContent: textOut.join('').trim(),
    plainContent: plainOut.join('').trim(),
    quoteTargetIsSelf,
    hasReplySegment,
    replyInfos: replyMap,
  };
}

export async function segmentsToText(segments, options = {}) {
  const parsed = await parseIncomingMessageSegments(segments, options);
  return parsed.textContent;
}

export function sanitizeMediaSummary(value, max = 60) {
  const s = String(value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
  return s ? truncateText(s, max) : '';
}

export function createBootstrapFsAndLockManager({
  ROOT,
  CODE_ROOT,
  PLUGIN_VERSION,
  STATE_DIR,
  STATE_FILE,
  ROLE_STATE_FILE,
  ACTIVITY_LOG,
  BRIDGE_LOG,
  getRolesDir,
  canonicalV2Key,
  redactSensitiveText,
  setStateDirHardened,
  getState,
  setState,
}) {
  let cachedConsoleAssetVer = null;
  let cachedConsoleAssetVerAt = 0;

  function getConsoleAssetVer() {
    const now = Date.now();
    if (cachedConsoleAssetVer && now - cachedConsoleAssetVerAt < 2000) {
      return cachedConsoleAssetVer;
    }
    try {
      const h = crypto.createHash('sha256');
      h.update(PLUGIN_VERSION);
      const statTag = (p) => {
        try {
          const st = fs.statSync(p);
          h.update(`${p}:${st.size}:${Math.trunc(st.mtimeMs)};`);
        } catch {}
      };
      statTag(path.join(CODE_ROOT, 'public', 'console.html'));
      for (const sub of ['styles', 'views']) {
        const dir = path.join(CODE_ROOT, 'public', sub);
        if (fs.existsSync(dir)) {
          for (const name of fs.readdirSync(dir).sort()) {
            if (/\.(css|js)$/i.test(name)) statTag(path.join(dir, name));
          }
        }
      }
      cachedConsoleAssetVer = `${PLUGIN_VERSION}-${h.digest('hex').slice(0, 8)}`;
    } catch {
      cachedConsoleAssetVer = PLUGIN_VERSION;
    }
    cachedConsoleAssetVerAt = now;
    return cachedConsoleAssetVer;
  }

  function createCappedLogger(file, maxLines) {
    let lines = -1;
    return function append(text) {
      try {
        fs.mkdirSync(STATE_DIR, { recursive: true });
        if (lines < 0) {
          try {
            lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
          } catch {
            lines = 0;
          }
        }
        fs.appendFileSync(file, text, 'utf8');
        lines += 1;
        if (lines > maxLines) {
          try {
            fs.renameSync(file, `${file}.1`);
          } catch {
            fs.writeFileSync(file, '', 'utf8');
          }
          lines = 0;
        }
      } catch {}
    };
  }

  const LOG_LINE_MAX = 1000;
  const appendBridgeLog = createCappedLogger(BRIDGE_LOG, 2000);
  const appendActivityLog = createCappedLogger(ACTIVITY_LOG, 500);

  function log(...args) {
    let line;
    try {
      const body = args
        .map((a) => redactSensitiveText(typeof a === 'string' ? a : JSON.stringify(a)))
        .join(' ')
        .replace(/[\r\n]+/g, ' ');
      line = `${localClock()} [bridge] ${body.length > LOG_LINE_MAX ? `${body.slice(0, LOG_LINE_MAX)}…[截断]` : body}`;
    } catch {
      line = `${localClock()} [bridge] (日志参数无法序列化)`;
    }
    try { console.log(line); } catch {}
    appendBridgeLog(`${line}\n`);
  }

  function appendActivity(line) {
    appendActivityLog(`[${localClock()}] ${redactSensitiveText(String(line).replace(/[\r\n]+/g, ' '))}\n`);
  }

  function readActivityTail(n) {
    try {
      const raw = fs.readFileSync(ACTIVITY_LOG, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      return lines.slice(-n).join('\n');
    } catch {
      return '';
    }
  }

  function loadOrCreateConsoleToken() {
    const tokenFile = path.join(STATE_DIR, 'console-token');
    try {
      const existing = fs.readFileSync(tokenFile, 'utf8').trim();
      if (existing) return existing;
    } catch {}
    const token = crypto.randomBytes(24).toString('hex');
    atomicWriteText(tokenFile, token);
    return token;
  }

  function loadOrCreateDesktopOwnerToken() {
    const tokenFile = path.join(STATE_DIR, 'desktop-owner-token');
    try {
      const existing = fs.readFileSync(tokenFile, 'utf8').trim();
      if (/^[A-Za-z0-9_-]{24,128}$/.test(existing)) return existing;
    } catch {}
    const token = crypto.randomBytes(24).toString('hex');
    atomicWriteText(tokenFile, token);
    return token;
  }

  function hardenStateDirAcl() {
    if (process.platform === 'win32' && isHardened(STATE_DIR)) {
      setStateDirHardened(true);
      return;
    }
    const result = hardenDir(STATE_DIR);
    if (result.ok) {
      setStateDirHardened(true);
      return;
    }
    setStateDirHardened(false);
    if (process.platform !== 'win32') {
      log(`⚠️ 收紧 state/ 权限失败（chmod 700）：${result.detail}`);
      return;
    }
    log('⚠️ 未能收紧 state/ 目录权限：本机任何已登录用户都可能读到控制台令牌与 QQ 聊天记录。');
    log(`   原因：${String(result.detail).slice(0, 300)}`);
    log('   改 ACL 需要管理员权限。请用**管理员身份**打开终端后执行下面这几条命令（或在控制台「访问与安全」页点按钮）：');
    log(`   ${manualDirCommand(STATE_DIR)}`);
  }

  function safeResolveAgyBinary(configuredPath) {
    const raw = String(configuredPath ?? '').trim();
    if (raw) {
      const chk = validateSafeAgyBinaryPath(raw);
      if (!chk.ok) {
        log(`[security] 已拒绝非官方 binaryPath 配置 (${raw})：${chk.error}`);
        return typeof resolveAgyBinary === 'function' ? resolveAgyBinary('') : '';
      }
    }
    if (typeof resolveAgyBinary === 'function') return resolveAgyBinary(raw);
    return raw;
  }

  let roleStateCache = null;
  let roleStateCacheSig = '';

  function readRoleState() {
    let sig = 'missing';
    try {
      const st = fs.statSync(ROLE_STATE_FILE);
      sig = `${Math.round(st.mtimeMs)}:${st.size}`;
    } catch {
      sig = 'missing';
    }
    if (roleStateCache && roleStateCacheSig === sig) {
      return { ...roleStateCache, overrides: { ...roleStateCache.overrides } };
    }
    const fallbackRole = fs.existsSync(path.join(getRolesDir(), '双子星猫.md')) ? '双子星猫' : null;
    const raw = readJsonSafe(ROLE_STATE_FILE, { role: fallbackRole, mode: 'active', overrides: {} });
    const overrides = {};
    if (raw?.overrides && typeof raw.overrides === 'object' && !Array.isArray(raw.overrides)) {
      for (const [k, v] of Object.entries(raw.overrides)) {
        const ck = canonicalV2Key(k);
        const rn = sanitizeRoleName(v);
        if (ck && rn) overrides[ck] = rn;
      }
    }
    const parsed = {
      role: raw?.role ? sanitizeRoleName(raw.role) || null : null,
      mode: raw?.mode === 'silent' ? 'silent' : 'active',
      overrides,
    };
    roleStateCache = parsed;
    roleStateCacheSig = sig;
    return { ...parsed, overrides: { ...parsed.overrides } };
  }

  function writeRoleState(role, mode, overrides = undefined) {
    const prev = overrides === undefined ? readRoleState().overrides : overrides;
    const cleanOverrides = {};
    if (prev && typeof prev === 'object' && !Array.isArray(prev)) {
      for (const [k, v] of Object.entries(prev)) {
        const ck = canonicalV2Key(k);
        const rn = sanitizeRoleName(v);
        if (ck && rn) cleanOverrides[ck] = rn;
      }
    }
    const payload = {
      role: role ?? null,
      mode: mode ?? 'active',
      overrides: cleanOverrides,
    };
    atomicWriteJson(ROLE_STATE_FILE, payload);
    roleStateCache = { ...payload, overrides: { ...cleanOverrides } };
    try {
      const st = fs.statSync(ROLE_STATE_FILE);
      roleStateCacheSig = `${Math.round(st.mtimeMs)}:${st.size}`;
    } catch {
      roleStateCacheSig = '';
    }
  }

  function resolveSessionRole(key) {
    const rs = readRoleState();
    const ck = key ? canonicalV2Key(key) : '';
    const ov = ck ? rs.overrides?.[ck] : '';
    if (ov) {
      const safeOv = sanitizeRoleName(ov);
      const rolesDir = getRolesDir();
      if (safeOv && !safeOv.includes('..') && fs.existsSync(path.join(rolesDir, safeOv + '.md'))) {
        return safeOv;
      }
    }
    return rs.role ?? null;
  }

  function setSessionRoleOverride(key, rawRoleName) {
    const ck = canonicalV2Key(key);
    if (!ck) throw new Error('无效会话 key');
    const rs = readRoleState();
    const nextOverrides = { ...(rs.overrides || {}) };
    const rawStr = String(rawRoleName ?? '').trim();
    if (!rawStr || rawStr === '__default__' || rawStr === 'default') {
      delete nextOverrides[ck];
      writeRoleState(rs.role, rs.mode, nextOverrides);
      return { key: ck, role: null, effectiveRole: rs.role ?? null, overrides: nextOverrides };
    }
    const cleanName = sanitizeRoleName(rawStr);
    const rolesDir = getRolesDir();
    if (!cleanName || !fs.existsSync(path.join(rolesDir, cleanName + '.md'))) {
      throw new Error(`角色卡「${rawStr}」不存在`);
    }
    nextOverrides[ck] = cleanName;
    writeRoleState(rs.role, rs.mode, nextOverrides);
    return { key: ck, role: cleanName, effectiveRole: cleanName, overrides: nextOverrides };
  }

  let stateWritable = true;
  function loadState() {
    let raw;
    try {
      raw = fs.readFileSync(STATE_FILE, 'utf8');
    } catch (error) {
      setState({ sessions: {}, sessionPolicies: {} });
      if (error?.code !== 'ENOENT') {
        stateWritable = false;
        log(`⚠️ sessions.json 读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
      }
      return;
    }
    let loaded = null;
    if (raw.trim() !== '') {
      try {
        const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
        loaded = JSON.parse(text);
      } catch (error) {
        setState({ sessions: {}, sessionPolicies: {} });
        stateWritable = false;
        log(`⚠️ sessions.json 内容损坏，已降级为「只读不写」（不会覆盖原文件，请先备份再修复）：${error?.message ?? error}`);
        return;
      }
    }
    const nextState = (loaded && loaded.sessions && typeof loaded.sessions === 'object') ? loaded : { sessions: {} };
    if (!nextState.sessionPolicies || typeof nextState.sessionPolicies !== 'object' || Array.isArray(nextState.sessionPolicies)) {
      nextState.sessionPolicies = {};
    }
    setState(nextState);
  }

  function saveState() {
    if (!stateWritable) return;
    atomicWriteJson(STATE_FILE, getState());
  }

  const LOCK_FILE = path.join(STATE_DIR, 'bridge.lock');

  function consolePortInUse() {
    try {
      const cfg = readJsonSafe(path.join(ROOT, 'config.json'), {});
      const port = Number(cfg?.consolePort) || 3120;
      if (process.platform === 'win32') {
        const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        return new RegExp(`[:.]${port}\\s+\\S+\\s+LISTENING`, 'i').test(out);
      }
      const out = execFileSync('sh', ['-c', 'ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null || true'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      return new RegExp(`[:.]${port}\\s`).test(out);
    } catch {
      return true;
    }
  }

  function acquireLock() {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tryCreate = () => {
      try {
        fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: 'wx', mode: 0o600 });
        return true;
      } catch (error) {
        if (error?.code === 'EEXIST') return false;
        throw error;
      }
    };
    if (tryCreate()) return;
    let stale = false;
    try {
      const content = fs.readFileSync(LOCK_FILE, 'utf8').trim();
      if (!content) {
        stale = true;
      } else {
        const pid = Number(content);
        if (!Number.isInteger(pid) || pid <= 0) {
          stale = true;
        } else {
          try {
            process.kill(pid, 0);
            let lockFresh = false;
            try {
              const st = fs.statSync(LOCK_FILE);
              lockFresh = (Date.now() - Number(st.mtimeMs || 0)) < 10_000;
            } catch {}
            if (!lockFresh && !consolePortInUse()) stale = true;
          } catch (error) {
            if (error.code === 'ESRCH') {
              stale = true;
            } else if (error.code === 'EPERM') {
              if (consolePortInUse()) {
                console.error(`[bridge] 控制台端口已被占用，判定已有实例在运行（锁文件 PID ${pid} 无权限探测）。`);
                process.exit(2);
              }
              console.error(`[bridge] 锁文件 PID ${pid} 无权限探测（EPERM）且控制台端口空闲，按过期锁处理。`);
              stale = true;
            } else {
              console.error(`[bridge] 已有实例在运行（PID ${pid}，锁文件 ${LOCK_FILE}）。若确认其已死，删除该文件后重试。`);
              process.exit(2);
            }
          }
        }
      }
    } catch (readError) {
      console.error(`[bridge] 无法读取锁文件 ${LOCK_FILE}：${readError?.message ?? readError}`);
      process.exit(1);
    }
    if (stale) {
      console.error('[bridge] 检测到过期锁文件（PID 不存在或为空），删除后重试…');
      try { fs.unlinkSync(LOCK_FILE); } catch {}
      if (tryCreate()) return;
    }
    console.error(`[bridge] 已有实例在运行（锁文件 ${LOCK_FILE}）。若确认其已死，删除该文件后重试。`);
    process.exit(2);
  }

  function releaseLock() {
    try {
      if (fs.existsSync(LOCK_FILE) && Number(fs.readFileSync(LOCK_FILE, 'utf8').trim()) === process.pid) {
        fs.unlinkSync(LOCK_FILE);
      }
    } catch {}
  }

  return {
    getConsoleAssetVer,
    createCappedLogger,
    log,
    appendActivity,
    readActivityTail,
    loadOrCreateConsoleToken,
    loadOrCreateDesktopOwnerToken,
    hardenStateDirAcl,
    safeResolveAgyBinary,
    readRoleState,
    writeRoleState,
    resolveSessionRole,
    setSessionRoleOverride,
    loadState,
    saveState,
    getStateWritable: () => stateWritable,
    LOCK_FILE,
    consolePortInUse,
    acquireLock,
    releaseLock,
  };
}
