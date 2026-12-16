/**
 * 微信 4.x / Docker 外部桥接协议兼容网关 + Phase 2 全功能出站与托管启动器集成
 * (src/whale-wechat-adapter.js)
 *
 * 净室（Clean-Room）独立实现，零第三方依赖、零外部代码复制：
 * 1. 按公开 HTTP/JSON 报文契约完整兼容外部微信 4.x 桥接进程（whale_girl / Webrige / Linux Docker 桥）：
 *    - GET  /healthz                             启动探活握手
 *    - GET  /webhook/wechat                      桥接鉴权探针
 *    - POST /webhook/wechat                      入站消息同步推理、多气泡回复、同步表情包与回拍（pat）
 *    - POST /api/bridge/heartbeat                20s 心跳监控（45s 超时判定）与联系人刷新下发
 *    - POST /api/wechat/contacts/sync            微信群/好友列表同步至哈基米白名单与 ID 映射表
 *    - POST /api/vision                          图片/表情包多模态识图描述
 *    - GET/POST /api/stickers/{gate,pending,claim,ack,cancel}  表情包与生成图片出站投递状态机
 *    - GET/POST /api/reminders/{due,ack}         持久化提醒与零焦点异步文字出站队列
 *    - GET/POST /api/care{/due,/sent,}           主动关怀轮询队列
 *    - POST /api/pat/ack                         微信拍一拍执行回执
 *    - GET/POST /api/wechat/whale/bridge-actions/{due,ack} 托管桥扩展动作队列（send_file / 异步 pat）
 * 2. 提供 `asOneBotTransport()` 虚拟传输层：
 *    当微信 3.9 反向 WS 未连接且 4.x 网关启用时，哈基米所有二代工具（qq_send_message / qq_send_sticker /
 *    qq_send_generated_image / qq_send_web_image / qq_send_poke / wechat_pat / wechat_send_file / 定时提醒 /
 *    主人主动关怀）均可无缝路由至微信 4.x 会话。
 */

import crypto, { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildEmptyPromiseNudgePrompt,
  detectEmptyToolPromise,
} from './empty-promise-guard.js';
import { mdToPlain, splitForQQ, truncateText } from './md-to-plain.js';
import { normalizeMessage } from './onebot-client.js';
import {
  expandRoleMacros,
  extractRoleMetadata,
  selectRoleText,
  synthesizeFallbackRoleAnchor,
} from './role-card.js';
import { SENSITIVE_RE } from './sensitive.js';
import {
  createWhaleBridgeLauncher,
  DEFAULT_WHALE_MANAGED_LAUNCHER_CONFIG,
  normalizeWhaleManagedLauncherConfig,
} from './whale-bridge-launcher.js';

const GROUP_ID_BASE = 700_000_001;
const FRIEND_ID_BASE = 800_000_001;
const HEARTBEAT_ONLINE_TTL_MS = 45_000;
const LOOPBACK_VISION_GRACE_MS = 95_000;
const MAX_SEEN_MSG_IDS = 1200;
const MAX_VISION_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_STICKER_STAGE_BYTES = 20 * 1024 * 1024;
const STICKER_JOB_TTL_MS = 15 * 60_000;
const OUTBOX_ITEM_TTL_MS = 20 * 60_000;
const HTTP_SCHEME_PREFIX = ['http:', ''].join('//');

const BOND_TAG_STRIP_RE = /\s*[\[【]\s*(?:手账|角色手账|角色日记|羁绊印象|专属称呼|diary|impression|nickname)\s*[:：]\s*[^\]】\r\n]{1,280}\s*[\]】]\s*/gi;
const INLINE_PAT_TAG_RE = /\s*(?:\[\s*(?:拍一拍|回拍|戳一戳|PAT)\s*\]|【\s*(?:拍一拍|回拍)\s*】)\s*/gi;
const INLINE_STICKER_TAG_RE = /\s*[\[【]\s*(?:表情|表情包|贴图|sticker)\s*[:：]\s*([^\]】\r\n]{1,120})\s*[\]】]\s*/i;

function formatEndpointUrl(host, port, routePath) {
  const cleanPath = String(routePath || '').startsWith('/') ? String(routePath) : `/${routePath}`;
  return `${HTTP_SCHEME_PREFIX}${host}:${port}${cleanPath}`;
}

export const WHALE_PROTOCOL_EXACT_PATHS = new Set([
  '/healthz',
  '/webhook/wechat',
  '/api/bridge/heartbeat',
  '/api/wechat/contacts/sync',
  '/api/wechat/send-permission',
  '/api/vision',
  '/api/stickers/gate',
  '/api/stickers/pending',
  '/api/stickers/claim',
  '/api/stickers/ack',
  '/api/stickers/cancel',
  '/api/reminders/due',
  '/api/reminders/ack',
  '/api/care',
  '/api/care/due',
  '/api/care/sent',
  '/api/pat/ack',
  '/api/wechat/whale/bridge-actions/due',
  '/api/wechat/whale/bridge-actions/ack',
]);

export function isWhaleProtocolPath(pathname = '') {
  const clean = String(pathname || '').replace(/\/+$/, '') || '/';
  return WHALE_PROTOCOL_EXACT_PATHS.has(clean);
}

export function isAllowedDockerBridgeHostHeader(hostHeader = '', expectedPort = 0) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return false;
  const dockerHosts = [
    ['host', 'docker', 'internal'].join('.'),
    ['gateway', 'docker', 'internal'].join('.'),
    ['docker', 'for', 'win', 'localhost'].join('.'),
    ['docker', 'for', 'mac', 'localhost'].join('.'),
  ];
  for (const h of dockerHosts) {
    if (raw === h) return true;
    if (expectedPort > 0 && raw === `${h}:${expectedPort}`) return true;
    if (/^\d+$/.test(raw.slice(h.length + 1)) && raw.startsWith(`${h}:`)) return true;
  }
  return false;
}

export const DEFAULT_WHALE_WEBHOOK_CONFIG = Object.freeze({
  enabled: false,
  inboundToken: '',
  groupRequireAt: true,
  freeChatChance: 0,
  bypassWhitelist: false,
  allowDockerHost: true,
  dedicatedPort: 0,
  dockerBindAll: false,
  replyTimeoutMs: 120_000,
  streamFirstBubble: false,
  stickerStagingDir: '',
  managedLauncher: DEFAULT_WHALE_MANAGED_LAUNCHER_CONFIG,
});

export function generateWhaleInboundToken() {
  return crypto.randomBytes(20).toString('hex');
}

export function normalizeWhaleWebhookConfig(raw = {}, existing = DEFAULT_WHALE_WEBHOOK_CONFIG) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const prev = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? existing
    : DEFAULT_WHALE_WEBHOOK_CONFIG;

  const pickBool = (k, def) => (src[k] !== undefined ? Boolean(src[k]) : (prev[k] !== undefined ? Boolean(prev[k]) : def));
  const rawToken = src.inboundToken !== undefined ? String(src.inboundToken ?? '').trim() : String(prev.inboundToken ?? '').trim();
  const cleanToken = rawToken.replace(/[\r\n\t\0]/g, '').slice(0, 128);

  const chanceNum = Number(src.freeChatChance !== undefined ? src.freeChatChance : prev.freeChatChance);
  const freeChatChance = Number.isFinite(chanceNum)
    ? Math.min(0.3, Math.max(0, Number(chanceNum.toFixed(3))))
    : 0;

  const portNum = Number(src.dedicatedPort !== undefined ? src.dedicatedPort : prev.dedicatedPort);
  const dedicatedPort = Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535 ? portNum : 0;

  const timeoutNum = Number(src.replyTimeoutMs !== undefined ? src.replyTimeoutMs : prev.replyTimeoutMs);
  const replyTimeoutMs = Number.isFinite(timeoutNum)
    ? Math.min(300_000, Math.max(10_000, Math.round(timeoutNum)))
    : DEFAULT_WHALE_WEBHOOK_CONFIG.replyTimeoutMs;

  const stickerStagingDir = String(
    src.stickerStagingDir !== undefined ? src.stickerStagingDir : (prev.stickerStagingDir ?? ''),
  ).replace(/[\r\n\0]/g, '').trim().slice(0, 520);

  return {
    enabled: pickBool('enabled', false),
    inboundToken: cleanToken,
    groupRequireAt: pickBool('groupRequireAt', true),
    freeChatChance,
    bypassWhitelist: pickBool('bypassWhitelist', false),
    allowDockerHost: pickBool('allowDockerHost', true),
    dedicatedPort,
    dockerBindAll: pickBool('dockerBindAll', false),
    replyTimeoutMs,
    streamFirstBubble: pickBool('streamFirstBubble', false),
    stickerStagingDir,
    managedLauncher: normalizeWhaleManagedLauncherConfig(
      src.managedLauncher !== undefined ? src.managedLauncher : prev.managedLauncher,
      prev.managedLauncher ?? DEFAULT_WHALE_MANAGED_LAUNCHER_CONFIG,
    ),
  };
}

export function maskWhaleWebhookConfig(raw = {}) {
  const cfg = normalizeWhaleWebhookConfig(raw);
  const tok = cfg.inboundToken;
  const tokenPreview = tok
    ? (tok.length <= 8 ? '****' : `${tok.slice(0, 4)}••••${tok.slice(-4)}`)
    : '';
  return {
    enabled: cfg.enabled,
    hasInboundToken: Boolean(tok && tok.length >= 12),
    inboundTokenPreview: tokenPreview,
    groupRequireAt: cfg.groupRequireAt,
    freeChatChance: cfg.freeChatChance,
    bypassWhitelist: cfg.bypassWhitelist,
    allowDockerHost: cfg.allowDockerHost,
    dedicatedPort: cfg.dedicatedPort,
    dockerBindAll: cfg.dockerBindAll,
    replyTimeoutMs: cfg.replyTimeoutMs,
    stickerStagingDir: cfg.stickerStagingDir,
    managedLauncher: cfg.managedLauncher,
  };
}

function timingSafeTokenMatch(supplied, expected) {
  const a = String(supplied || '').trim();
  const b = String(expected || '').trim();
  if (!a || !b || b.length < 12) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function detectImageFormatFromBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', ext: '.png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return { mime: 'image/gif', ext: '.gif' };
  }
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: '.webp' };
  }
  return null;
}

export class WhaleWeChatIdStore {
  constructor(filePath) {
    this.filePath = path.resolve(filePath);
    this.nextGroupId = GROUP_ID_BASE;
    this.nextFriendId = FRIEND_ID_BASE;
    this.byScopedKey = new Map();
    this.byNumericId = new Map();
    this._lastMtimeMs = 0;
    this._reloadIfChanged(true);
  }

  _reloadIfChanged(force = false) {
    let st = null;
    try {
      st = fs.statSync(this.filePath);
    } catch {
      return;
    }
    if (!force && st.mtimeMs === this._lastMtimeMs) return;
    try {
      const rawText = fs.readFileSync(this.filePath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object') return;
      this.byScopedKey.clear();
      this.byNumericId.clear();
      this.nextGroupId = Math.max(GROUP_ID_BASE, Number(parsed.nextGroupId) || GROUP_ID_BASE);
      this.nextFriendId = Math.max(FRIEND_ID_BASE, Number(parsed.nextFriendId) || FRIEND_ID_BASE);
      const entries = parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
      for (const [scopedKey, item] of Object.entries(entries)) {
        if (!item || typeof item !== 'object') continue;
        const numId = Number(item.id);
        if (!Number.isSafeInteger(numId) || numId <= 0) continue;
        const isGroup = Boolean(item.is_group) || String(scopedKey).startsWith('g:');
        const rawKey = String(item.key || item.wxid || scopedKey.replace(/^[gp]:/, '')).trim();
        const rec = {
          id: numId,
          platform: 'wechat',
          sessionKey: isGroup ? `wechat:group:${numId}` : `wechat:private:${numId}`,
          key: rawKey,
          wxid: String(item.wxid || rawKey),
          wechatId: String(item.wechatId || ''),
          scopedKey: String(scopedKey),
          name: String(item.name || rawKey),
          remark: String(item.remark || ''),
          is_group: isGroup,
          accountId: String(item.accountId || ''),
          windowId: String(item.windowId || ''),
        };
        this.byScopedKey.set(String(scopedKey), rec);
        this.byNumericId.set(numId, rec);
        if (isGroup && numId >= this.nextGroupId) this.nextGroupId = numId + 1;
        if (!isGroup && numId >= this.nextFriendId) this.nextFriendId = numId + 1;
      }
      this._lastMtimeMs = st.mtimeMs;
    } catch {}
  }

  _save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const entries = {};
    for (const [k, v] of this.byScopedKey.entries()) {
      entries[k] = v;
    }
    const payload = {
      nextGroupId: this.nextGroupId,
      nextFriendId: this.nextFriendId,
      entries,
    };
    const tmp = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    try {
      this._lastMtimeMs = fs.statSync(this.filePath).mtimeMs;
    } catch {}
  }

  upsert({
    wxKey,
    displayName = '',
    remark = '',
    wechatId = '',
    accountId = '',
    isGroup = false,
    deferSave = false,
  } = {}) {
    this._reloadIfChanged(false);
    const cleanKey = String(wxKey || '').trim();
    if (!cleanKey) throw new Error('微信会话标识不能为空');
    const prefix = isGroup ? 'g:' : 'p:';
    const scopedKey = (cleanKey.startsWith('g:') || cleanKey.startsWith('p:'))
      ? cleanKey
      : `${prefix}${cleanKey}`;
    const bareWxid = cleanKey.replace(/^[gp]:/, '');
    const cleanName = String(displayName || '').trim();
    const cleanRemark = String(remark || '').trim();
    const cleanCustomWxId = String(wechatId || '').trim();
    const cleanAcc = String(accountId || '').trim();

    const existing = this.byScopedKey.get(scopedKey);
    if (existing) {
      let dirty = false;
      const expectedSessionKey = isGroup ? `wechat:group:${existing.id}` : `wechat:private:${existing.id}`;
      if (existing.sessionKey !== expectedSessionKey) { existing.sessionKey = expectedSessionKey; dirty = true; }
      if (!existing.wxid && bareWxid) { existing.wxid = bareWxid; dirty = true; }
      if (cleanName && cleanName !== bareWxid && existing.name !== cleanName) { existing.name = cleanName; dirty = true; }
      if (cleanRemark && existing.remark !== cleanRemark) { existing.remark = cleanRemark; dirty = true; }
      if (cleanCustomWxId && existing.wechatId !== cleanCustomWxId) { existing.wechatId = cleanCustomWxId; dirty = true; }
      if (cleanAcc && existing.accountId !== cleanAcc) { existing.accountId = cleanAcc; dirty = true; }
      if (dirty && !deferSave) this._save();
      return { record: existing, dirty, created: false };
    }

    const numId = isGroup ? this.nextGroupId++ : this.nextFriendId++;
    const rec = {
      id: numId,
      platform: 'wechat',
      sessionKey: isGroup ? `wechat:group:${numId}` : `wechat:private:${numId}`,
      key: bareWxid,
      wxid: bareWxid,
      wechatId: cleanCustomWxId,
      scopedKey,
      name: cleanName || cleanRemark || bareWxid,
      remark: cleanRemark,
      is_group: Boolean(isGroup),
      accountId: cleanAcc,
      windowId: '',
    };
    this.byScopedKey.set(scopedKey, rec);
    this.byNumericId.set(numId, rec);
    if (!deferSave) this._save();
    return { record: rec, dirty: true, created: true };
  }

  getByNumericId(numId) {
    this._reloadIfChanged(false);
    return this.byNumericId.get(Number(numId)) || null;
  }

  getBySessionKey(sessionKey = '') {
    this._reloadIfChanged(false);
    const m = /^wechat:(group|private):(\d+)$/i.exec(String(sessionKey || '').trim());
    if (!m) return null;
    const rec = this.byNumericId.get(Number(m[2])) || null;
    if (!rec) return null;
    if ((m[1].toLowerCase() === 'group') !== Boolean(rec.is_group)) return null;
    return rec;
  }

  findByWxid(wxid = '') {
    this._reloadIfChanged(false);
    const clean = String(wxid || '').trim().replace(/^[gp]:/, '');
    if (!clean) return null;
    return this.byScopedKey.get(`p:${clean}`) || this.byScopedKey.get(`g:${clean}`) || null;
  }

  flush() {
    this._save();
  }

  listGroups() {
    this._reloadIfChanged(false);
    const out = [];
    for (const rec of this.byScopedKey.values()) {
      if (!rec.is_group) continue;
      out.push({
        group_id: String(rec.id),
        group_name: rec.name || rec.key,
        wxid: rec.wxid || rec.key,
        platform: 'wechat',
        session_key: rec.sessionKey,
        member_count: 0,
      });
    }
    return out;
  }

  listFriends() {
    this._reloadIfChanged(false);
    const out = [];
    for (const rec of this.byScopedKey.values()) {
      if (rec.is_group) continue;
      const nick = rec.name || rec.remark || rec.key;
      out.push({
        user_id: String(rec.id),
        nickname: nick,
        remark: rec.remark || nick,
        wxid: rec.wxid || rec.key,
        rawId: rec.wechatId || rec.wxid || rec.key,
        platform: 'wechat',
        session_key: rec.sessionKey,
      });
    }
    return out;
  }

  counts() {
    this._reloadIfChanged(false);
    let groups = 0;
    let friends = 0;
    for (const rec of this.byScopedKey.values()) {
      if (rec.is_group) groups += 1;
      else friends += 1;
    }
    return { groups, friends, total: groups + friends };
  }
}

export function parseWhaleModelReply(rawText = '') {
  let text = String(rawText ?? '').trim();
  if (!text) return { silent: true, bubbles: [], reply: '', pat: false, stickerRef: '' };

  let pat = false;
  let stickerRef = '';

  const catTagAttrs = [...text.matchAll(/<(?:cat-reply|cat-silent)\b([^>]*)>/gi)];
  for (const m of catTagAttrs) {
    const attrStr = String(m[1] || '');
    if (/\b(?:pat|poke)\s*=\s*["']?(?:1|true|yes|auto|back)/i.test(attrStr)) {
      pat = true;
    }
    const stkAttr = /\bsticker(?:Id)?\s*=\s*["']([^"']+)["']/i.exec(attrStr);
    if (stkAttr?.[1]?.trim()) {
      stickerRef = stkAttr[1].trim();
    }
  }

  if (INLINE_PAT_TAG_RE.test(text)) {
    pat = true;
    text = text.replace(INLINE_PAT_TAG_RE, ' ').trim();
  }
  INLINE_PAT_TAG_RE.lastIndex = 0;

  const inlineStk = INLINE_STICKER_TAG_RE.exec(text);
  if (inlineStk?.[1]?.trim()) {
    if (!stickerRef) stickerRef = inlineStk[1].trim();
    text = text.replace(INLINE_STICKER_TAG_RE, ' ').trim();
  }

  text = text.replace(BOND_TAG_STRIP_RE, ' ').trim();
  if (!text) {
    return { silent: !pat && !stickerRef, bubbles: [], reply: '', pat, stickerRef };
  }

  if ((/<cat-silent\b[^>]*\/?>/i.test(text) && !/<cat-reply\b/i.test(text)) || /^\s*\[(?:SILENT|SKIP|NO_REPLY)\]\s*$/i.test(text)) {
    return { silent: !pat && !stickerRef, bubbles: [], reply: '', pat, stickerRef };
  }

  const replyMatches = [...text.matchAll(/<cat-reply\b[^>]*>([\s\S]*?)<\/cat-reply>/gi)];
  if (replyMatches.length > 0) {
    text = replyMatches.map((m) => String(m[1] || '').trim()).filter(Boolean).join('||');
  }

  text = text
    .replace(/<\/?cat-reply\b[^>]*>/gi, '')
    .replace(/<cat-silent\b[^>]*\/?>/gi, '')
    .replace(/<lookup\b[^>]*\/?>/gi, '')
    .replace(/\[(confident|curious|shocked|sleepy|SLEEP)\]/gi, '')
    .replace(INLINE_PAT_TAG_RE, ' ')
    .replace(INLINE_STICKER_TAG_RE, ' ')
    .replace(BOND_TAG_STRIP_RE, ' ')
    .trim();

  if (!text || /^\s*\[(?:SILENT|SKIP|NO_REPLY)\]\s*$/i.test(text) || /^[。\.…·\s]+$/.test(text)) {
    return { silent: !pat && !stickerRef, bubbles: [], reply: '', pat, stickerRef };
  }

  const rawParts = text.includes('||')
    ? text.split('||').map((s) => s.trim()).filter(Boolean)
    : [text];

  const bubbles = [];
  for (const part of rawParts) {
    const plain = mdToPlain(part).trim();
    if (!plain || /^\s*\[SILENT\]\s*$/i.test(plain)) continue;
    const pieces = splitForQQ(plain);
    for (const p of pieces) {
      const clean = String(p || '').trim();
      if (clean) bubbles.push(clean);
    }
  }

  const capped = bubbles.slice(0, 4);
  if (!capped.length) {
    return { silent: !pat && !stickerRef, bubbles: [], reply: '', pat, stickerRef };
  }
  return {
    silent: false,
    bubbles: capped,
    reply: capped.join('\n'),
    pat,
    stickerRef,
  };
}

export function createWhaleWeChatAdapter({
  stateDir,
  getCfg = () => ({}),
  getCurrentMode = () => 'reserved2',
  getDshReady = () => false,
  getIsAgyBackend = () => true,
  getApi = () => null,
  getSocialV2 = () => ({ conversations: new Map(), paused: false }),
  getSocialV2State = () => null,
  saveSocialV2State = () => {},
  sqliteMemory = null,
  sharedMemory = null,
  companionState = null,
  agyDailySchedule = null,
  silenceJudge = null,
  reminderStore = null,
  wechatHealth = null,
  wechatEntityIds = null,
  sessionTransportMap = null,
  memContactsCache = null,
  applyContactsSnapshot = null,
  allowed = () => false,
  isOwnerUser = () => false,
  getOwnerInteropContext = () => null,
  onOwnerCrossChannelBubble = null,
  resolveSessionRole = () => null,
  readRoleState = () => ({ role: null, mode: 'active' }),
  writeRoleState = null,
  readRoleContent = () => '',
  roleFilePath = null,
  sanitizeRoleName = (s) => String(s || ''),
  getRoleInjectMaxChars = () => 8000,
  genericChannelLocks = new Map(),
  genericWakeCounter = new Map(),
  learnerSessions = new Set(),
  learnerCollectors = new Map(),
  waitLearnerTurn = null,
  ensureChatModel = async () => 'applied',
  describeImageFn = null,
  resolveStickerBufferFn = null,
  getPromptStickersSummaryFn = null,
  sanitizeDisplayName = (s) => String(s || '').trim(),
  sanitizeUntrustedText = (s) => String(s || ''),
  hasKnownTokenFragment = () => false,
  redactKnownTokensOnly = (s) => String(s || ''),
  rememberProtectedCredential = () => {},
  launcherSearchDirs = [],
  launcherSystemScan = true,
  launcherSpawnImpl = undefined,
  appendActivity = () => {},
  log = () => {},
} = {}) {
  const idMapFile = path.join(stateDir, 'wechat-id-map.json');
  const idStore = new WhaleWeChatIdStore(idMapFile);

  const seenMsgIds = new Map();
  const inflightMsgIds = new Map();
  const visionRateTimestamps = [];

  // Phase 2 出站与状态机存储
  let stickerGeneration = 1;
  let syntheticMsgSeq = 900_000_000;
  const stickerJobs = new Map(); // id -> job
  const textOutboxQueue = new Map(); // id -> item (via /api/reminders/due)
  const careOutboxQueue = new Map(); // id -> item (via /api/care/due + /api/care)
  const bridgeActionQueue = new Map(); // id -> item (via /api/wechat/whale/bridge-actions/due)
  const recentPatAcks = [];

  const runtimeState = {
    lastHeartbeatAt: 0,
    lastMessageAt: 0,
    lastContactsSyncAt: 0,
    wechatPid: 0,
    windowMode: '',
    bridgeKind: '',
    account: '',
    accountOk: null,
    accountWhy: '',
    local: null,
    totalInbound: 0,
    totalReplied: 0,
    totalStickersSent: 0,
    totalPatsSent: 0,
    totalFilesSent: 0,
    pendingContactsRefresh: null,
    dedicatedServerListening: false,
    dedicatedServerPort: 0,
    dedicatedServerHost: '',
    dedicatedServerError: '',
  };

  let dedicatedServer = null;

  function readWhaleConfig() {
    const cfg = getCfg() || {};
    const norm = normalizeWhaleWebhookConfig(cfg.wechat?.whaleWebhook);
    if (norm.inboundToken && norm.inboundToken.length >= 12) {
      rememberProtectedCredential(norm.inboundToken);
    }
    return norm;
  }

  function resolveKnownOwnerWxids() {
    const cfg = getCfg() || {};
    const raw = String(cfg.wechat?.ownerWechatId || '').trim();
    if (!raw) return [];
    const out = new Set();
    if (/^\d+$/.test(raw)) {
      const rec = idStore.getByNumericId(Number(raw));
      if (rec?.wxid) out.add(rec.wxid);
    } else {
      out.add(raw);
      for (const f of idStore.listFriends()) {
        if (f.rawId === raw || f.nickname === raw || f.remark === raw) {
          if (f.wxid) out.add(f.wxid);
        }
      }
    }
    return [...out];
  }

  function resolveActivePort(consolePort = 3120) {
    const wCfg = readWhaleConfig();
    if (wCfg.dedicatedPort >= 1024 && runtimeState.dedicatedServerListening) {
      return wCfg.dedicatedPort;
    }
    return Number(consolePort) || Number(getCfg()?.consolePort) || 3120;
  }

  function resolveActiveLocalWebhookUrl(consolePort = 3120) {
    const loopbackHost = ['127', '0', '0', '1'].join('.');
    return formatEndpointUrl(loopbackHost, resolveActivePort(consolePort), '/webhook/wechat');
  }

  const launcher = createWhaleBridgeLauncher({
    stateDir,
    getWhaleConfig: readWhaleConfig,
    getWechatConfig: () => getCfg()?.wechat || {},
    getOwnerWxids: resolveKnownOwnerWxids,
    getBotEndpointUrl: ({ consolePort } = {}) => resolveActiveLocalWebhookUrl(consolePort),
    redactText: redactKnownTokensOnly,
    extraSearchDirs: launcherSearchDirs,
    includeSystemScan: launcherSystemScan,
    ...(launcherSpawnImpl ? { spawnImpl: launcherSpawnImpl } : {}),
    log,
  });

  function resolveEffectiveStickerOutboxDir() {
    const wCfg = readWhaleConfig();
    if (wCfg.stickerStagingDir) {
      const custom = path.resolve(wCfg.stickerStagingDir);
      fs.mkdirSync(custom, { recursive: true, mode: 0o700 });
      return custom;
    }
    fs.mkdirSync(launcher.stickerOutboxDir, { recursive: true, mode: 0o700 });
    return launcher.stickerOutboxDir;
  }

  function resolveEffectiveFileOutboxDir() {
    fs.mkdirSync(launcher.fileOutboxDir, { recursive: true, mode: 0o700 });
    return launcher.fileOutboxDir;
  }

  function unlinkQuietly(filePath) {
    if (!filePath) return;
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {}
  }

  function pruneExpiredOutboxItems(nowMs = Date.now()) {
    for (const [id, job] of stickerJobs.entries()) {
      if (nowMs - job.createdAt > STICKER_JOB_TTL_MS) {
        if (job.cleanupOnFinish) unlinkQuietly(job.stagedFilePath);
        job.waiters?.forEach((w) => w({ ok: false, status: 'expired' }));
        stickerJobs.delete(id);
      }
    }
    for (const [id, item] of textOutboxQueue.entries()) {
      if (nowMs - item.createdAt > OUTBOX_ITEM_TTL_MS) {
        textOutboxQueue.delete(id);
      }
    }
    for (const [id, item] of careOutboxQueue.entries()) {
      if (nowMs - item.createdAt > OUTBOX_ITEM_TTL_MS) {
        careOutboxQueue.delete(id);
      }
    }
    for (const [id, item] of bridgeActionQueue.entries()) {
      if (nowMs - item.createdAt > OUTBOX_ITEM_TTL_MS) {
        if (item.cleanupOnFinish) unlinkQuietly(item.stagedFilePath);
        item.waiters?.forEach((w) => w({ ok: false, error: 'expired' }));
        bridgeActionQueue.delete(id);
      }
    }
  }

  function toPublicStickerJob(job) {
    return {
      id: job.id,
      generation: job.generation,
      status: job.status,
      path: job.path,
      chat: job.chat,
      chatUsername: job.chatUsername,
    };
  }

  function stageImageBufferForStickerTransport(buf, hintId = 'img') {
    if (!Buffer.isBuffer(buf) || !buf.length) {
      throw new Error('待发送微信图片字节为空');
    }
    if (buf.length > MAX_STICKER_STAGE_BYTES) {
      throw new Error('待发送微信图片超过 20MB 安全上限');
    }
    const fmt = detectImageFormatFromBytes(buf);
    if (!fmt) {
      throw new Error('微信 4.x 图片发送仅支持 PNG/JPEG/GIF/WebP 魔数格式');
    }
    const outDir = resolveEffectiveStickerOutboxDir();
    const safeTag = String(hintId || 'img').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'img';
    const fileName = `hk_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}_${safeTag}${fmt.ext}`;
    const fullPath = path.join(outDir, fileName);
    fs.writeFileSync(fullPath, buf, { mode: 0o600 });
    return { fullPath, mime: fmt.mime, ext: fmt.ext };
  }

  function resolveChatRecordOrThrow(sessionOrTarget) {
    if (typeof sessionOrTarget === 'object' && sessionOrTarget?.wxid) return sessionOrTarget;
    const raw = String(sessionOrTarget || '').trim();
    const byKey = idStore.getBySessionKey(raw);
    if (byKey) return byKey;
    if (/^\d+$/.test(raw)) {
      const byNum = idStore.getByNumericId(Number(raw));
      if (byNum) return byNum;
    }
    const byWx = idStore.findByWxid(raw);
    if (byWx) return byWx;
    const err = new Error(`未找到微信 4.x 会话映射记录: ${raw}（请先收到一条消息或同步联系人）`);
    err.statusCode = 404;
    throw err;
  }

  function enqueueStickerOrImageBuffer({
    target,
    buffer,
    hintId = 'img',
    initialStatus = 'pending',
  }) {
    pruneExpiredOutboxItems();
    const rec = resolveChatRecordOrThrow(target);
    const staged = stageImageBufferForStickerTransport(buffer, hintId);
    const id = `stk_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const job = {
      id,
      generation: stickerGeneration,
      status: initialStatus,
      path: staged.fullPath,
      stagedFilePath: staged.fullPath,
      cleanupOnFinish: true,
      chat: rec.name || rec.wxid,
      chatUsername: rec.wxid || rec.key,
      sessionKey: rec.sessionKey,
      createdAt: Date.now(),
      claimedAt: 0,
      waiters: [],
    };
    stickerJobs.set(id, job);
    return job;
  }

  function enqueueAsyncTextMessage(arg1, arg2, arg3 = {}) {
    const isPositional = typeof arg1 === 'string' || typeof arg1 === 'number' || Boolean(arg1?.wxid && arg2 !== undefined);
    const target = isPositional ? arg1 : arg1?.target;
    const text = isPositional ? arg2 : arg1?.text;
    const atName = isPositional ? (arg3?.atName ?? '') : (arg1?.atName ?? '');
    pruneExpiredOutboxItems();
    const rec = resolveChatRecordOrThrow(target);
    const cleanText = String(text ?? '').trim();
    if (!cleanText) throw new Error('发送文本不能为空');
    const id = `wxout_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const item = {
      id,
      wxid: rec.wxid || rec.key,
      name: rec.name || rec.wxid,
      text: cleanText,
      chatType: rec.is_group ? 'group' : 'private',
      atName: rec.is_group ? String(atName || '').trim() : '',
      sessionKey: rec.sessionKey,
      createdAt: Date.now(),
      claimedAt: 0,
    };
    textOutboxQueue.set(id, item);
    return item;
  }

  function enqueueProactiveCare(arg1, arg2) {
    const isPositional = typeof arg1 === 'string' || typeof arg1 === 'number' || Boolean(arg1?.wxid && arg2 !== undefined);
    const target = isPositional ? arg1 : arg1?.target;
    const text = isPositional ? arg2 : arg1?.text;
    pruneExpiredOutboxItems();
    const rec = resolveChatRecordOrThrow(target);
    const cleanText = String(text ?? '').trim();
    if (!cleanText) throw new Error('主动关怀文本不能为空');
    const id = `wxcare_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const item = {
      id,
      wxid: rec.wxid || rec.key,
      name: rec.name || rec.wxid,
      isGroup: Boolean(rec.is_group),
      text: cleanText,
      sessionKey: rec.sessionKey,
      createdAt: Date.now(),
    };
    careOutboxQueue.set(id, item);
    return item;
  }

  function enqueuePatAction(arg1, arg2 = {}) {
    const isPositional = typeof arg1 === 'string' || typeof arg1 === 'number' || Boolean(arg1?.wxid && !('target' in arg1));
    const target = isPositional ? arg1 : arg1?.target;
    const opts = isPositional ? (arg2 || {}) : (arg1 || {});
    const waitMs = Number(opts.waitMs) || 0;
    pruneExpiredOutboxItems();
    const rec = resolveChatRecordOrThrow(target);
    const id = `wxact_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const patId = `pat_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const item = {
      id,
      kind: 'pat',
      patId,
      targetUid: String(opts.targetUid || '').trim(),
      targetName: String(opts.targetName || '').trim(),
      chat: rec.name || rec.wxid,
      chatUsername: rec.wxid || rec.key,
      sessionKey: rec.sessionKey,
      createdAt: Date.now(),
      claimedAt: 0,
      cleanupOnFinish: false,
      stagedFilePath: '',
      waiters: [],
    };
    bridgeActionQueue.set(id, item);
    const baseRes = { ok: true, queued: true, id, actionId: id, patId };
    if (waitMs > 0) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(baseRes), waitMs);
        timer.unref?.();
        item.waiters.push((outcome) => {
          clearTimeout(timer);
          resolve({ ...baseRes, ...outcome });
        });
      });
    }
    return baseRes;
  }

  async function enqueueFileSend(arg1, arg2, arg3 = {}) {
    const isPositional = typeof arg1 === 'string' || typeof arg1 === 'number' || Boolean(arg1?.wxid && arg2 !== undefined);
    const target = isPositional ? arg1 : arg1?.target;
    const sourceFilePath = isPositional ? arg2 : (arg1?.sourceFilePath ?? arg1?.filePath);
    const opts = isPositional ? (arg3 || {}) : (arg1 || {});
    const sendAsFile = Boolean(opts.sendAsFile);
    const waitMs = Number(opts.waitMs) || 0;
    const customFileName = String(opts.fileName || '').trim();
    pruneExpiredOutboxItems();
    const rec = resolveChatRecordOrThrow(target);
    const resolvedSrc = path.resolve(String(sourceFilePath || '').trim());
    const st = fs.statSync(resolvedSrc);
    if (!st.isFile() || st.size <= 0) {
      throw new Error('待发送文件不存在或为空文件');
    }
    if (st.size > 50 * 1024 * 1024) {
      throw new Error('待发送微信文件超过 50MB 安全上限');
    }
    const srcExt = path.extname(resolvedSrc);
    const baseName = (customFileName && !path.extname(customFileName) && srcExt)
      ? `${customFileName}${srcExt}`
      : (customFileName || path.basename(resolvedSrc));
    if (
      !sendAsFile
      && st.size <= MAX_STICKER_STAGE_BYTES
      && (/\.(?:png|jpe?g|gif|webp)$/i.test(baseName) || !path.extname(baseName))
    ) {
      const buf = fs.readFileSync(resolvedSrc);
      const detectedFmt = detectImageFormatFromBytes(buf);
      if (detectedFmt) {
        const ext = detectedFmt.ext || '.png';
        const imgFileName = path.extname(baseName) ? baseName : `${baseName}${ext}`;
        const job = enqueueStickerOrImageBuffer({
          target: rec,
          buffer: buf,
          hintId: imgFileName,
          initialStatus: 'pending',
        });
        const baseImgRes = {
          ok: true,
          queued: true,
          transport: 'sticker_outbox',
          jobId: job.id,
          actionId: job.id,
          fileName: imgFileName,
          bytes: st.size,
        };
        if (waitMs > 0) {
          return new Promise((resolve) => {
            const timer = setTimeout(() => resolve(baseImgRes), waitMs);
            timer.unref?.();
            job.waiters.push((outcome) => {
              clearTimeout(timer);
              resolve({ ...baseImgRes, ok: outcome.ok !== false, status: outcome.status });
            });
          });
        }
        return baseImgRes;
      }
    }

    const outDir = resolveEffectiveFileOutboxDir();
    const safeName = baseName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 120) || 'file.bin';
    const subDir = path.join(outDir, `${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`);
    fs.mkdirSync(subDir, { recursive: true, mode: 0o700 });
    const stagedPath = path.join(subDir, safeName);
    fs.copyFileSync(resolvedSrc, stagedPath);

    const id = `wxact_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const item = {
      id,
      kind: 'send_file',
      path: stagedPath,
      fileName: safeName,
      bytes: st.size,
      chat: rec.name || rec.wxid,
      chatUsername: rec.wxid || rec.key,
      sessionKey: rec.sessionKey,
      createdAt: Date.now(),
      claimedAt: 0,
      cleanupOnFinish: true,
      stagedFilePath: stagedPath,
      stagedSubDir: subDir,
      waiters: [],
    };
    bridgeActionQueue.set(id, item);

    const baseFileRes = {
      ok: true,
      queued: true,
      transport: 'bridge_send_file',
      actionId: id,
      fileName: safeName,
      bytes: st.size,
    };
    if (waitMs > 0) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(baseFileRes), waitMs);
        timer.unref?.();
        item.waiters.push((outcome) => {
          clearTimeout(timer);
          resolve({ ...baseFileRes, ok: outcome.ok !== false, ...(outcome.error ? { error: outcome.error } : {}) });
        });
      });
    }
    return baseFileRes;
  }

  function decodeOneBotImageFileRef(fileRef = '') {
    const raw = String(fileRef || '').trim();
    if (!raw) throw new Error('图片引用为空');
    if (raw.startsWith('base64://')) {
      return Buffer.from(raw.slice('base64://'.length).replace(/\s+/g, ''), 'base64');
    }
    if (raw.startsWith('data:image/')) {
      const idx = raw.indexOf(',');
      if (idx > 0) return Buffer.from(raw.slice(idx + 1).replace(/\s+/g, ''), 'base64');
    }
    if (/^file:\/\//i.test(raw)) {
      const localPath = fileURLToPath(raw);
      return fs.readFileSync(localPath);
    }
    throw new Error('不支持的图片引用格式');
  }

  /**
   * 暴露虚拟 OneBot v11 传输接口，使哈基米全部二代工具与主动关怀/提醒无缝投递到微信 4.x 桥。
   */
  const virtualOneBotTransport = {
    peerId: 'whale-wechat-4x',
    isLoopbackPeer: true,
    _connectionEpoch: 1,
    _httpEpoch: 1,
    get isConnected() {
      return isOnline() || Boolean(readWhaleConfig().enabled && idStore.counts().total > 0);
    },
    async setInputStatus() {
      return null;
    },
    async call(action, params = {}) {
      const cleanAct = String(action || '').replace(/^\/+/, '').trim();
      if (cleanAct === 'get_login_info') {
        return {
          user_id: runtimeState.account || 'whale_4x',
          nickname: getCfg()?.wechat?.selfName || '微信 4.x',
        };
      }
      if (cleanAct === 'get_status') {
        return { online: isOnline(), good: isOnline() };
      }
      if (cleanAct === 'get_version_info') {
        return { app_name: 'hakimi-whale-4x-gateway', app_version: '2.0.0', protocol_version: 'v11' };
      }
      if (cleanAct === 'get_friend_list') {
        return idStore.listFriends();
      }
      if (cleanAct === 'get_group_list') {
        return idStore.listGroups();
      }
      if (cleanAct === 'get_group_member_list') {
        const gid = Number(params?.group_id);
        const membersMap = new Map();
        const st = typeof getSocialV2State === 'function' ? getSocialV2State(`wechat:group:${gid}`) : null;
        for (const m of (Array.isArray(st?.recentMessages) ? st.recentMessages : [])) {
          if (!m || m.isSelf || !m.userId) continue;
          const uidStr = String(m.userId);
          if (!membersMap.has(uidStr)) {
            membersMap.set(uidStr, {
              group_id: gid,
              user_id: Number(uidStr) || uidStr,
              nickname: String(m.sender || uidStr),
              card: String(m.sender || uidStr),
              role: 'member',
            });
          }
        }
        for (const f of idStore.listFriends()) {
          if (!membersMap.has(f.user_id)) {
            membersMap.set(f.user_id, {
              group_id: gid,
              user_id: Number(f.user_id) || f.user_id,
              nickname: f.nickname,
              card: f.remark || f.nickname,
              role: 'member',
            });
          }
        }
        return [...membersMap.values()];
      }
      if (cleanAct === 'get_group_member_info') {
        const gid = Number(params?.group_id);
        const uid = Number(params?.user_id);
        const rec = idStore.getByNumericId(uid);
        if (!rec) return null;
        return {
          group_id: gid,
          user_id: uid,
          nickname: rec.name || rec.wxid,
          card: rec.remark || rec.name || rec.wxid,
          role: 'member',
        };
      }
      if (cleanAct === 'group_poke' || cleanAct === 'send_poke' || cleanAct === 'friend_poke') {
        const gid = Number(params?.group_id);
        const uid = Number(params?.user_id);
        const targetRec = Number.isSafeInteger(gid) && gid > 0
          ? idStore.getByNumericId(gid)
          : idStore.getByNumericId(uid);
        if (!targetRec) {
          throw new Error('未找到对应的微信 4.x 会话映射，无法发送拍一拍');
        }
        await enqueuePatAction({ target: targetRec, waitMs: 0 });
        return { ok: true };
      }
      if (cleanAct === 'send_private_msg' || cleanAct === 'send_group_msg') {
        const isGroup = cleanAct === 'send_group_msg';
        const numId = Number(isGroup ? params?.group_id : params?.user_id);
        const rec = idStore.getByNumericId(numId);
        if (!rec) {
          throw new Error(`未找到微信 4.x ${isGroup ? '群' : '好友'}映射 ID=${numId}`);
        }
        const segs = normalizeMessage(params?.message);
        const segList = typeof segs === 'string' ? [{ type: 'text', data: { text: segs } }] : (Array.isArray(segs) ? segs : []);
        const textChunks = [];
        let atName = '';
        for (const seg of segList) {
          if (!seg || typeof seg !== 'object') continue;
          if (seg.type === 'text') {
            const t = String(seg.data?.text ?? '');
            if (t) textChunks.push(t);
          } else if (seg.type === 'at' && isGroup) {
            const atUid = String(seg.data?.qq ?? '').trim();
            if (atUid && atUid !== 'all') {
              const memberRec = /^\d+$/.test(atUid) ? idStore.getByNumericId(Number(atUid)) : null;
              atName = memberRec?.name || atUid;
            }
          } else if (seg.type === 'image') {
            const imgBuf = decodeOneBotImageFileRef(seg.data?.file);
            enqueueStickerOrImageBuffer({
              target: rec,
              buffer: imgBuf,
              hintId: seg.data?.sub_type === 1 ? 'sticker' : 'image',
              initialStatus: 'pending',
            });
          } else if (seg.type === 'poke') {
            await enqueuePatAction({ target: rec, waitMs: 0 });
          }
        }
        const joinedText = textChunks.join('').trim();
        if (joinedText) {
          enqueueAsyncTextMessage({
            target: rec,
            text: joinedText,
            atName,
          });
        }
        syntheticMsgSeq += 1;
        return { message_id: syntheticMsgSeq };
      }
      throw new Error(`微信 4.x Webhook 兼容通道暂不支持 OneBot 动作: ${cleanAct}`);
    },
    raw(action, params = {}, options = {}) {
      return this.call(action, params, options);
    },
    async request(action, params = {}, options = {}) {
      const data = await this.call(action, params, options);
      return { status: 'ok', retcode: 0, data, wording: '' };
    },
    async requestViaHttp(action, params = {}, options = {}) {
      return this.request(action, params, options);
    },
    sendPrivateMessage(userId, message, options = {}) {
      return this.call('send_private_msg', { user_id: Number(userId) || userId, message }, options);
    },
    sendGroupMessage(groupId, message, options = {}) {
      return this.call('send_group_msg', { group_id: Number(groupId) || groupId, message }, options);
    },
    getFriendList(options) {
      return this.call('get_friend_list', {}, options);
    },
    getGroupList(options) {
      return this.call('get_group_list', {}, options);
    },
    getGroupMemberList(groupId, options) {
      return this.call('get_group_member_list', { group_id: groupId }, options);
    },
    getGroupMemberInfo(groupId, userId, options) {
      return this.call('get_group_member_info', { group_id: groupId, user_id: userId }, options);
    },
    getLoginInfo(options) {
      return this.call('get_login_info', {}, options);
    },
    getStatus(options) {
      return this.call('get_status', {}, options);
    },
  };

  function isOnline(nowMs = Date.now()) {
    return runtimeState.lastHeartbeatAt > 0 && (nowMs - runtimeState.lastHeartbeatAt) < HEARTBEAT_ONLINE_TTL_MS;
  }

  function extractSuppliedToken(req, urlObj) {
    const botTok = String(req?.headers?.['x-bot-token'] ?? '').trim();
    if (botTok) return botTok;
    const auth = String(req?.headers?.authorization ?? '').trim();
    if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
    return String(urlObj?.searchParams?.get('token') ?? '').trim();
  }

  function verifyAuth(req, urlObj, { allowRecentLoopbackSession = false, isLoopback = false } = {}) {
    const wCfg = readWhaleConfig();
    if (!wCfg.enabled) {
      return { ok: false, disabled: true, status: 503, error: 'Whale 微信 4.x 兼容网关尚未开启', config: wCfg };
    }
    if (!wCfg.inboundToken || wCfg.inboundToken.length < 12) {
      return { ok: false, status: 503, error: 'Whale 微信 4.x 兼容网关尚未配置有效的 inboundToken（至少 12 位）', config: wCfg };
    }
    const supplied = extractSuppliedToken(req, urlObj);
    if (supplied) {
      if (!timingSafeTokenMatch(supplied, wCfg.inboundToken)) {
        return { ok: false, status: 401, error: '未授权：桥接令牌（x-bot-token）不匹配', config: wCfg };
      }
      return { ok: true, config: wCfg };
    }
    if (
      allowRecentLoopbackSession
      && isLoopback
      && runtimeState.lastHeartbeatAt > 0
      && (Date.now() - runtimeState.lastHeartbeatAt) < LOOPBACK_VISION_GRACE_MS
    ) {
      return { ok: true, config: wCfg, viaLoopbackSession: true };
    }
    return { ok: false, status: 401, error: '未授权：缺少 x-bot-token 请求头', config: wCfg };
  }

  function mergeSyncedWechatContactsIntoHost() {
    const wxGroups = idStore.listGroups();
    const wxFriends = idStore.listFriends();
    if (wechatEntityIds) {
      for (const g of wxGroups) wechatEntityIds.groups?.add?.(String(g.group_id));
      for (const f of wxFriends) wechatEntityIds.friends?.add?.(String(f.user_id));
    }
    if (typeof applyContactsSnapshot === 'function') {
      const existingFriends = Array.isArray(memContactsCache?.friends)
        ? memContactsCache.friends.filter((f) => f && f.platform !== 'wechat')
        : [];
      const existingGroups = Array.isArray(memContactsCache?.groups)
        ? memContactsCache.groups.filter((g) => g && g.platform !== 'wechat')
        : [];
      const formattedWxGroups = wxGroups.map((g) => ({
        group_id: String(g.group_id),
        group_name: String(g.group_name || '').startsWith('[微信]')
          ? String(g.group_name)
          : `[微信] ${String(g.group_name || g.group_id)}`.trim(),
        platform: 'wechat',
      }));
      const formattedWxFriends = wxFriends.map((f) => ({
        user_id: String(f.user_id),
        nickname: String(f.nickname || '').startsWith('[微信]')
          ? String(f.nickname)
          : `[微信] ${String(f.nickname || f.user_id)}`.trim(),
        remark: String(f.remark || ''),
        wxid: f.wxid || '',
        rawId: f.rawId || '',
        platform: 'wechat',
      }));
      applyContactsSnapshot({
        friends: [...existingFriends, ...formattedWxFriends],
        groups: [...existingGroups, ...formattedWxGroups],
        persist: true,
      });
    }
  }

  function rememberMsgId(msgId) {
    if (!msgId) return;
    seenMsgIds.set(msgId, Date.now());
    if (seenMsgIds.size > MAX_SEEN_MSG_IDS) {
      const oldest = seenMsgIds.keys().next().value;
      if (oldest !== undefined) seenMsgIds.delete(oldest);
    }
  }

  function recordConversationHistory({
    sessionKey,
    isGroup,
    groupNumId,
    senderNumId,
    senderName,
    text,
    isOwner,
    isDirectToBot,
    isSelf = false,
  }) {
    const cfg = getCfg() || {};
    const now = Date.now();
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const st = typeof getSocialV2State === 'function' ? getSocialV2State(sessionKey) : null;
    if (st) {
      if (!isSelf) {
        st.lastUnreadSeq = (Number(st.lastUnreadSeq) || 0) + 1;
        st.lastIncomingAt = now;
      } else {
        st.lastAiReplyAt = now;
      }
      if (!Array.isArray(st.recentMessages)) st.recentMessages = [];
      st.recentMessages.push({
        seq: st.lastUnreadSeq || 1,
        sender: isSelf ? (cfg.wechat?.selfName || '我') : senderName,
        userId: String(senderNumId || ''),
        text: truncateText(text, 240),
        plain: truncateText(text, 240),
        isOwner: Boolean(isOwner && !isSelf),
        isSelf: Boolean(isSelf),
        time: now,
      });
      if (st.recentMessages.length > recentLimit) {
        st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
      }
      try { saveSocialV2State({ key: sessionKey }); } catch {}
    }
    if (sqliteMemory && cfg.socialV2?.memoryV2?.enabled !== false) {
      try {
        sqliteMemory.recordEvent({
          scope: sessionKey,
          groupId: isGroup ? String(groupNumId) : '',
          userId: String(senderNumId || ''),
          nickname: isSelf ? (cfg.wechat?.selfName || '我') : senderName,
          text,
          isSelf: Boolean(isSelf),
          isDirectToBot: Boolean(isDirectToBot),
          ts: now,
        });
      } catch {}
    }
  }

  function tryHandleOwnerAdminCommand(text, { sessionKey, isOwnerSpeaker }) {
    if (!isOwnerSpeaker) return null;
    const trimmed = String(text || '').trim();
    if (!trimmed.startsWith('/')) return null;

    if (/^\/status\s*$/i.test(trimmed)) {
      const rs = readRoleState() || {};
      const counts = idStore.counts();
      const modeNow = getCurrentMode();
      const onlineTag = isOnline() ? '在线' : '待心跳';
      const reply = `AGY哈基米微信 4.x 网关运行正常 | 模式=${modeNow} | 角色=${rs.role || '默认'} (${rs.mode || 'active'}) | 桥状态=${onlineTag} | 已映射 ${counts.groups} 群 / ${counts.friends} 好友`;
      return { ok: true, action: 'reply', commandType: 'admin', reply, bubbles: [reply] };
    }

    if (/^\/reset\s*$/i.test(trimmed)) {
      const turnSessionId = `whale-wx:${sessionKey}`;
      genericWakeCounter.delete(turnSessionId);
      const reply = '已重置当前微信会话的上下文轮次计数。';
      return { ok: true, action: 'reply', commandType: 'admin', reply, bubbles: [reply] };
    }

    if (/^\/silent\s*$/i.test(trimmed) && typeof writeRoleState === 'function') {
      const rs = readRoleState() || {};
      writeRoleState(rs.role, 'silent');
      const reply = '已开启静默模式（普通群消息暂停回复）。';
      return { ok: true, action: 'reply', commandType: 'admin', reply, bubbles: [reply] };
    }

    if (/^\/active\s*$/i.test(trimmed) && typeof writeRoleState === 'function') {
      const rs = readRoleState() || {};
      writeRoleState(rs.role, 'active');
      const reply = '已恢复活跃对话模式。';
      return { ok: true, action: 'reply', commandType: 'admin', reply, bubbles: [reply] };
    }

    const roleMatch = /^\/role(?:\s+(.+))?$/i.exec(trimmed);
    if (roleMatch && typeof writeRoleState === 'function') {
      const arg = String(roleMatch[1] || '').trim();
      const rs = readRoleState() || {};
      if (!arg) {
        const cur = resolveSessionRole(sessionKey) || rs.role || '默认小猫';
        const reply = `当前生效角色卡：${cur}`;
        return { ok: true, action: 'reply', commandType: 'admin', reply, bubbles: [reply] };
      }
      if (arg.toLowerCase() === 'off') {
        writeRoleState(null, rs.mode);
        genericWakeCounter.delete(`whale-wx:${sessionKey}`);
        const reply = '已关闭全局角色卡，恢复默认猫猫设定。';
        return { ok: true, action: 'reply', commandType: 'admin', reply, bubbles: [reply] };
      }
      const cleanRole = sanitizeRoleName(arg);
      if (!cleanRole || (typeof roleFilePath === 'function' && !fs.existsSync(roleFilePath(cleanRole)))) {
        const reply = `未找到角色卡「${arg}」，请先在哈基米控制台检查角色名称。`;
        return { ok: true, action: 'reply', commandType: 'admin', reply, bubbles: [reply] };
      }
      writeRoleState(cleanRole, rs.mode);
      genericWakeCounter.delete(`whale-wx:${sessionKey}`);
      const reply = `已切换角色卡为「${cleanRole}」。`;
      return { ok: true, action: 'reply', commandType: 'admin', reply, bubbles: [reply] };
    }

    return null;
  }

  async function runSingleLearnerPrompt(api, turnSessionId, promptText, timeoutMs, previewText = '', opts = {}) {
    learnerCollectors.delete(turnSessionId);
    const onFirstBubble = typeof opts?.onFirstBubble === 'function' ? opts.onFirstBubble : null;
    let earlyResolved = false;
    let resolveEarly = null;
    const earlyPromise = onFirstBubble
      ? new Promise((resolve) => { resolveEarly = resolve; })
      : null;
    const waitOpts = onFirstBubble
      ? {
          onDelta: ({ fullText }) => {
            if (earlyResolved || !fullText) return;
            const delimIdx = fullText.indexOf('||');
            if (delimIdx <= 0) return;
            const firstRaw = fullText.slice(0, delimIdx).trim();
            if (!firstRaw) return;
            const acceptedBubble = onFirstBubble(firstRaw);
            if (acceptedBubble) {
              earlyResolved = true;
              resolveEarly?.(acceptedBubble);
            }
          },
        }
      : undefined;
    const waitP = waitOpts
      ? waitLearnerTurn(turnSessionId, timeoutMs, waitOpts)
      : waitLearnerTurn(turnSessionId, timeoutMs);
    let needStop = true;
    try {
      const accepted = await api.sessions.prompt({
        sessionId: turnSessionId,
        mode: 'queue',
        content: [{ type: 'text', text: promptText }],
        ...(previewText ? { promptPreview: previewText } : {}),
      });
      if (!accepted?.result?.ok) {
        waitP.cancel?.('whale webhook prompt rejected');
        waitP.catch(() => {});
        needStop = false;
        return { ok: false, error: accepted?.result?.error?.message || '推理请求被拒绝' };
      }
      if (earlyPromise) {
        const winner = await Promise.race([
          waitP.then((raw) => ({ kind: 'full', raw })),
          earlyPromise.then((firstBubble) => ({ kind: 'early', firstBubble })),
        ]);
        if (winner.kind === 'early') {
          needStop = false;
          return {
            ok: true,
            earlyFirstBubble: winner.firstBubble,
            fullTurnPromise: waitP.then((r) => String(r || '')),
          };
        }
        needStop = false;
        return { ok: true, rawReply: String(winner.raw || '') };
      }
      const rawReply = await waitP;
      needStop = false;
      return { ok: true, rawReply: String(rawReply || '') };
    } catch (err) {
      waitP.cancel?.('whale webhook turn failed');
      waitP.catch(() => {});
      if (needStop) {
        try { await api.stopSessionWork?.(turnSessionId); } catch {}
      }
      throw err;
    }
  }

  function extractVisionImageCandidate(item, { isLoopback = false } = {}) {
    if (!item) return { ok: false, code: 'invalid_image', error: '缺少 image 数据' };
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) return { ok: false, code: 'invalid_image', error: '缺少 image base64 数据' };
      const stripped = trimmed
        .replace(/^base64:\/\//i, '')
        .replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '')
        .replace(/\s+/g, '');
      const buf = Buffer.from(stripped, 'base64');
      if (!buf.length || buf.length > MAX_VISION_IMAGE_BYTES) {
        return { ok: false, status: 413, code: 'image_too_large', error: '图片体积超出 12MB 限制' };
      }
      const fmt = detectImageFormatFromBytes(buf);
      if (!fmt) {
        return { ok: false, status: 400, code: 'unsupported_format', error: '仅支持 PNG/JPEG/GIF/WebP 图片' };
      }
      return { ok: true, buf, fmt };
    }
    if (typeof item !== 'object') {
      return { ok: false, status: 400, code: 'invalid_image', error: '无效的 image 字段类型' };
    }
    const rawB64 = String(
      item.image ?? item.image_base64 ?? item.imageBase64 ?? item.base64 ?? item.data ?? '',
    ).trim();
    if (rawB64) {
      return extractVisionImageCandidate(rawB64, { isLoopback });
    }
    const rawLocalPath = isLoopback
      ? String(item.image_path ?? item.imagePath ?? item.file_path ?? item.filePath ?? item.path ?? '').trim()
      : '';
    if (rawLocalPath && !rawLocalPath.includes('\0') && /\.(?:png|jpe?g|gif|webp)$/i.test(rawLocalPath)) {
      try {
        const resolved = /^file:\/\//i.test(rawLocalPath) ? fileURLToPath(rawLocalPath) : path.resolve(rawLocalPath);
        const lst = fs.lstatSync(resolved);
        if (!lst.isFile() || lst.isSymbolicLink()) {
          return { ok: false, status: 400, code: 'invalid_image_path', error: '本地图片文件不存在或非普通文件' };
        }
        if (lst.size <= 0 || lst.size > MAX_VISION_IMAGE_BYTES) {
          return { ok: false, status: 413, code: 'image_too_large', error: '图片体积超出 12MB 限制' };
        }
        const buf = fs.readFileSync(resolved);
        const fmt = detectImageFormatFromBytes(buf);
        if (!fmt) {
          return { ok: false, status: 400, code: 'unsupported_format', error: '仅支持 PNG/JPEG/GIF/WebP 图片' };
        }
        return { ok: true, buf, fmt };
      } catch {
        return { ok: false, status: 400, code: 'invalid_image_path', error: '读取本地微信临时图片失败' };
      }
    }
    return { ok: false, status: 400, code: 'invalid_image', error: '缺少 image base64 数据' };
  }

  function extractInboundWebhookImages(body, { isLoopback = false, maxCount = 3 } = {}) {
    if (!body || typeof body !== 'object') return [];
    const candidates = [];
    const directB64 = body.image ?? body.image_base64 ?? body.imageBase64;
    const directPath = body.image_path ?? body.imagePath;
    if (directB64 || directPath) {
      candidates.push({ image: directB64, image_path: directPath });
    }
    for (const listField of [body.images, body.media]) {
      if (!Array.isArray(listField)) continue;
      for (const entry of listField) {
        if (candidates.length >= maxCount) break;
        if (typeof entry === 'string') {
          if (/\.(?:png|jpe?g|gif|webp)$/i.test(entry) && (entry.includes('/') || entry.includes('\\'))) {
            candidates.push({ image_path: entry });
          } else {
            candidates.push(entry);
          }
        } else if (entry && typeof entry === 'object') {
          candidates.push(entry);
        }
      }
    }
    const out = [];
    for (const cand of candidates) {
      if (out.length >= maxCount) break;
      const parsed = extractVisionImageCandidate(cand, { isLoopback });
      if (parsed.ok) out.push(parsed);
    }
    return out;
  }

  async function processInboundMessage(body, wCfg, { isLoopback = false } = {}) {
    const cfg = getCfg() || {};
    const socialV2 = getSocialV2();
    const rawChatId = String(body.chat_id ?? body.chatId ?? '').trim();
    if (!rawChatId) {
      return { status: 400, payload: { ok: false, error: 'chat_id 不能为空' } };
    }

    const rawChatType = String(body.chat_type ?? body.chatType ?? '').trim().toLowerCase();
    const isGroup = rawChatType === 'group' || /@chatroom$/i.test(rawChatId);
    const rawSenderId = String(
      body.sender_id ?? body.senderId ?? body.user_id ?? (isGroup ? 'wx_member' : rawChatId),
    ).trim() || (isGroup ? 'wx_member' : rawChatId);

    const senderName = sanitizeDisplayName(
      body.senderName ?? body.nickname ?? rawSenderId,
      48,
    ) || '微信用户';
    const chatTitle = isGroup
      ? (sanitizeDisplayName(body.chat_title ?? body.chatTitle ?? rawChatId, 60) || rawChatId)
      : senderName;

    const rawText = String(body.text ?? '')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .trim();
    const isPat = body.pat === true;
    const inboundImages = extractInboundWebhookImages(body, { isLoopback, maxCount: 3 });
    let effectiveText = rawText || (inboundImages.length > 0 ? '[图片]' : (isPat ? '[拍了拍你]' : ''));
    if (!effectiveText) {
      return { status: 200, payload: { ok: true, action: 'ignore', reply: '', bubbles: [], reason: 'empty_text' } };
    }

    const msgId = String(body.msg_id ?? body.msgId ?? '').trim().slice(0, 180);
    if (msgId) {
      if (seenMsgIds.has(msgId)) {
        return { status: 200, payload: { ok: true, action: 'ignore', reply: '', bubbles: [], reason: 'duplicate_msg_id' } };
      }
      if (inflightMsgIds.has(msgId)) {
        return { status: 200, payload: { ok: true, action: 'ignore', reply: '', bubbles: [], reason: 'duplicate_inflight' } };
      }
    }

    const groupUpsert = isGroup
      ? idStore.upsert({ wxKey: rawChatId, displayName: chatTitle, accountId: runtimeState.account, isGroup: true, deferSave: true })
      : null;
    const senderUpsert = idStore.upsert({
      wxKey: isGroup ? rawSenderId : rawChatId,
      displayName: senderName,
      accountId: runtimeState.account,
      isGroup: false,
      deferSave: true,
    });
    if (groupUpsert?.dirty || senderUpsert.dirty) {
      idStore.flush();
      mergeSyncedWechatContactsIntoHost();
    }

    const activeChatRecord = isGroup ? groupUpsert.record : senderUpsert.record;
    const groupNumId = isGroup ? groupUpsert.record.id : 0;
    const senderNumId = senderUpsert.record.id;
    const targetNumId = isGroup ? groupNumId : senderNumId;
    const sessionKey = isGroup ? `wechat:group:${groupNumId}` : `wechat:private:${senderNumId}`;

    if (sessionTransportMap) {
      sessionTransportMap.set(sessionKey, 'wechat');
    }
    if (wechatEntityIds) {
      if (isGroup) wechatEntityIds.groups?.add?.(String(groupNumId));
      wechatEntityIds.friends?.add?.(String(senderNumId));
    }

    runtimeState.lastMessageAt = Date.now();
    runtimeState.totalInbound += 1;

    const rawOwnerCfg = String(cfg.wechat?.ownerWechatId || '').trim().toLowerCase();
    const isOwnerSpeaker = Boolean(
      isOwnerUser(String(senderNumId), 'wechat')
      || isOwnerUser(rawSenderId, 'wechat')
      || (!isGroup && isOwnerUser(rawChatId, 'wechat'))
      || (rawOwnerCfg && (
        rawOwnerCfg === String(senderNumId)
        || rawOwnerCfg === rawSenderId.toLowerCase()
        || (!isGroup && rawOwnerCfg === rawChatId.toLowerCase())
        || rawOwnerCfg === senderName.toLowerCase()
      )),
    );
    const isOwnerPrivate = !isGroup && isOwnerSpeaker;

    const cmdRes = tryHandleOwnerAdminCommand(effectiveText, { sessionKey, isOwnerSpeaker });
    if (cmdRes) {
      if (msgId) rememberMsgId(msgId);
      return { status: 200, payload: cmdRes };
    }

    const rs = readRoleState() || {};
    if (socialV2?.paused || rs.mode === 'silent') {
      return { status: 200, payload: { ok: true, action: 'ignore', reply: '', bubbles: [], reason: 'paused_or_silent' } };
    }

    const modeNow = getCurrentMode();
    if (modeNow === 'closed-agent' && !isOwnerPrivate) {
      return { status: 200, payload: { ok: true, action: 'ignore', reply: '', bubbles: [], reason: 'closed_agent_mode' } };
    }

    const isWhitelisted = isOwnerPrivate
      || wCfg.bypassWhitelist === true
      || Boolean(allowed(isGroup ? 'group' : 'private', String(targetNumId), cfg, 'wechat'));
    if (!isWhitelisted) {
      return { status: 200, payload: { ok: true, action: 'ignore', reply: '', bubbles: [], reason: 'not_in_whitelist' } };
    }

    const activeRoleName = resolveSessionRole(sessionKey) || rs.role || '';
    const selfNames = new Set(
      [
        cfg.wechat?.selfName,
        activeRoleName,
        ...(Array.isArray(body.self_names) ? body.self_names : []),
      ]
        .map((x) => String(x || '').trim().toLowerCase())
        .filter((x) => x.length >= 2),
    );
    const lowerText = effectiveText.toLowerCase();
    const nameCalled = [...selfNames].some((n) => lowerText.includes(n));
    const isAddressed = !isGroup
      || body.at_me === true
      || body.atMe === true
      || body.reply_to_bot === true
      || body.replyToBot === true
      || isPat
      || nameCalled;

    if (isGroup && !isAddressed) {
      let ignoreReason = '';
      if (wCfg.groupRequireAt !== false) {
        if (!(wCfg.freeChatChance > 0 && Math.random() < wCfg.freeChatChance)) {
          ignoreReason = 'group_require_at';
        }
      }
      if (!ignoreReason && silenceJudge && typeof silenceJudge.evaluate === 'function') {
        const sj = silenceJudge.evaluate({
          text: effectiveText,
          isPrivate: false,
          isDirectAt: false,
          isNameMention: false,
        });
        if (sj?.shouldSilence) {
          ignoreReason = 'silence_judge';
        }
      }
      if (ignoreReason) {
        recordConversationHistory({
          sessionKey,
          isGroup,
          groupNumId,
          senderNumId,
          senderName: isOwnerPrivate ? '主人' : senderName,
          text: effectiveText,
          isOwner: isOwnerSpeaker,
          isDirectToBot: false,
          isSelf: false,
        });
        if (msgId) rememberMsgId(msgId);
        return { status: 200, payload: { ok: true, action: 'ignore', reply: '', bubbles: [], reason: ignoreReason } };
      }
    }

    if (inboundImages.length > 0 && typeof describeImageFn === 'function') {
      const descs = [];
      for (const img of inboundImages) {
        try {
          const desc = await describeImageFn({
            base64: img.buf.toString('base64'),
            mimeType: img.fmt.mime,
            prompt: rawText && !/^\[(?:图片|动画表情|表情)\]$/.test(rawText)
              ? `用户附带文字「${rawText.slice(0, 120)}」，请客观描述这张微信图片或表情包的主体、情绪与文字细节。`
              : '简短描述这张微信图片或表情包的主体、情绪和文字，看不清请直说。',
            sha256: createHash('sha256').update(img.buf).digest('hex'),
          });
          const cleanDesc = String(desc || '').trim().slice(0, 600);
          if (cleanDesc) descs.push(cleanDesc);
        } catch {}
      }
      if (descs.length > 0) {
        const visionBlock = descs.map((d, idx) => (descs.length > 1 ? `[图片${idx + 1}: ${d}]` : `[图片: ${d}]`)).join(' ');
        effectiveText = (!rawText || /^\[(?:图片|动画表情|表情)\]$/.test(rawText))
          ? visionBlock
          : `${rawText} ${visionBlock}`;
      }
    }
    recordConversationHistory({
      sessionKey,
      isGroup,
      groupNumId,
      senderNumId,
      senderName: isOwnerPrivate ? '主人' : senderName,
      text: effectiveText,
      isOwner: isOwnerSpeaker,
      isDirectToBot: isAddressed,
      isSelf: false,
    });

    if (isOwnerPrivate && typeof onOwnerCrossChannelBubble === 'function') {
      try { onOwnerCrossChannelBubble(sessionKey, 'in', effectiveText); } catch {}
    }

    if (!getDshReady() || typeof waitLearnerTurn !== 'function') {
      return { status: 503, payload: { ok: false, error: 'AI 推理引擎尚未就绪，请先打开 Antigravity 客户端或检查外部 API 配置' } };
    }

    const executeTurn = async () => {
      const api = getApi();
      const turnSessionId = `whale-wx:${sessionKey}`;
      try {
        api?.prewarmSessionForUpcomingTurn?.(turnSessionId, { reason: 'whale_webhook_inbound' });
      } catch {}
      const prevChain = genericChannelLocks.get(turnSessionId) || Promise.resolve();
      let releaseLock;
      const nextChain = new Promise((r) => { releaseLock = r; });
      const chainEntry = prevChain.then(() => nextChain);
      genericChannelLocks.set(turnSessionId, chainEntry);
      let lockHeldByAsyncTail = false;
      await prevChain;

      try {
        learnerSessions.add(turnSessionId);
        await api.sessions.create({ sessionId: turnSessionId, agentPreset: cfg.slang?.learnerPreset || 'qq-chat' });
        api.events.follow?.(turnSessionId);
        await ensureChatModel(turnSessionId, sessionKey);

        const rot = (getIsAgyBackend() && typeof api.checkAndRotateIfNeeded === 'function')
          ? api.checkAndRotateIfNeeded(turnSessionId)
          : { rotated: false };
        const ctxStats = (getIsAgyBackend() && typeof api.getSessionContextStats === 'function')
          ? api.getSessionContextStats(turnSessionId)
          : null;
        const isFreshConv = Boolean(ctxStats && !ctxStats.conversationId);
        const turnNum = (genericWakeCounter.get(turnSessionId) || 0) + 1;
        genericWakeCounter.set(turnSessionId, turnNum);

        const injectEvery = Math.max(1, Number(cfg.role?.injectEveryNWakes ?? 12) || 12);
        const needFullRole = isFreshConv || rot.rotated || turnNum === 1 || (turnNum - 1) % injectEvery === 0;
        const userLabel = isOwnerSpeaker ? '主人' : senderName;

        let roleSection = '';
        if (activeRoleName) {
          try {
            const rawRoleDoc = readRoleContent(activeRoleName);
            if (rawRoleDoc) {
              const macroVars = { charName: activeRoleName, userName: userLabel };
              const maxRoleChars = Math.max(500, Number(getRoleInjectMaxChars()) || 8000);
              const expandedText = selectRoleText(rawRoleDoc, 'v2', macroVars).slice(0, maxRoleChars);
              if (needFullRole) {
                roleSection = `【当前角色】${activeRoleName}\n【角色卡 —— 以下是你的设定，必须按它说话，不要复述这份卡】\n${expandedText}\n【角色卡结束】`;
              } else {
                const meta = extractRoleMetadata(rawRoleDoc, activeRoleName);
                const rawAnchor = meta.anchor || synthesizeFallbackRoleAnchor(rawRoleDoc, activeRoleName);
                const anchor = expandRoleMacros(rawAnchor, macroVars);
                roleSection = anchor ? `【当前角色】${activeRoleName}（灵魂锚点：${anchor}）` : `【当前角色】${activeRoleName}`;
              }
            }
          } catch {}
        }

        const ownerInterop = isOwnerPrivate ? getOwnerInteropContext() : null;
        const sqliteBlock = (sqliteMemory && cfg.socialV2?.memoryV2?.enabled !== false)
          ? sqliteMemory.buildPromptInjection({
              scope: sessionKey,
              query: effectiveText,
              speakerId: String(senderNumId),
              ownerInterop,
              maxChars: 480,
              recordTrace: true,
            })
          : '';
        const sharedBlock = sharedMemory
          ? sharedMemory.buildPromptInjection({
              isOwnerSession: isOwnerPrivate,
              isGroupSession: isGroup,
              contextQuery: effectiveText,
            })
          : '';
        const compLine = companionState?.buildPromptLine?.(undefined, { compact: isGroup }) || '';
        const schedLine = agyDailySchedule?.buildPromptInjection?.(sessionKey, undefined, { compact: isGroup }) || '';
        const stickerHintLine = typeof getPromptStickersSummaryFn === 'function'
          ? String(getPromptStickersSummaryFn(sessionKey) || '').trim()
          : '';

        const st = getSocialV2State(sessionKey);
        const recentSlice = Array.isArray(st?.recentMessages) ? st.recentMessages.slice(-10, -1) : [];
        const historyLines = recentSlice.map((m) => {
          const who = m.isSelf ? '【你】' : (m.isOwner ? '[主人]' : sanitizeUntrustedText(m.sender || '群友'));
          return `- ${who}：${truncateText(sanitizeUntrustedText(String(m.plain || m.text || '')), 140)}`;
        }).join('\n');

        const quoteNote = body.reply_to_name
          ? `（引用了 ${sanitizeUntrustedText(String(body.reply_to_name))} 的消息）`
          : '';
        const sceneTitle = isGroup
          ? `微信群聊「${sanitizeUntrustedText(chatTitle)}」${isAddressed ? '（对方正在直接找你说话）' : '（群友日常聊天，可自然插一句或输出 [SILENT] 潜水）'}`
          : (isOwnerPrivate ? '微信私聊（对方是你的主人，与 QQ 和桌面桌宠共享同一份猫的记忆）' : `微信私聊（好友：${sanitizeUntrustedText(senderName)}）`);

        const actionSyntaxNote = [
          '请按角色设定直接输出你在微信里回复的纯文本短句（像真人手机打字，1~3条短气泡，可用 || 分隔多条气泡；严禁使用 Markdown 标题/代码块/列表编号，不要调用任何外部发送工具）。',
          '可选自然动作：如需回拍/拍一拍当前会话，可在末尾附带 [拍一拍]（也可只发 [拍一拍] 不说话）；'
            + (stickerHintLine ? `如需配发一张表情包，可在末尾附带 [表情:表情ID]（可用表情：${stickerHintLine}）；` : '')
            + '严禁许下“稍等我去查/马上帮你画”等无法当场完成的空头承诺；若判断无需接话请只输出 [SILENT]。',
        ].join('');

        // 前缀缓存友好排序：稳定角色卡/语法约定/长期共享记忆固定在头部，每分钟跳变的陪伴时钟/最近上下文放尾部
        const fullPrompt = [
          roleSection,
          actionSyntaxNote,
          sharedBlock ? sharedBlock.trim() : '',
          [compLine, schedLine].filter(Boolean).join('\n'),
          sqliteBlock,
          historyLines ? `【近期对话上下文】\n${historyLines}` : '',
          `【${sceneTitle}】\n${isOwnerSpeaker ? '[主人] ' : ''}${sanitizeUntrustedText(senderName)}${quoteNote}：${sanitizeUntrustedText(effectiveText)}`,
        ].filter(Boolean).join('\n\n');

        const enableStreamFirstBubble = Boolean(wCfg.streamFirstBubble === true || body.stream_async === true);
        const isTextSensitive = (txt) => {
          if (!txt) return false;
          const tokPrefixLeak = Boolean(
            wCfg.inboundToken && wCfg.inboundToken.length >= 12 && txt.includes(wCfg.inboundToken.slice(0, 12)),
          );
          return SENSITIVE_RE.test(txt) || hasKnownTokenFragment(txt) || tokPrefixLeak;
        };

        const firstRun = await runSingleLearnerPrompt(
          api,
          turnSessionId,
          fullPrompt,
          wCfg.replyTimeoutMs || 120_000,
          `[微信4.x] ${senderName}：${effectiveText.slice(0, 60)}`,
          enableStreamFirstBubble
            ? {
                onFirstBubble: (candidateRaw) => {
                  if (detectEmptyToolPromise(candidateRaw, { nonSendToolCount: 0, alreadyRetried: false }).matched) {
                    return '';
                  }
                  const candParsed = parseWhaleModelReply(candidateRaw);
                  if (candParsed.silent || candParsed.bubbles.length === 0) return '';
                  const firstText = redactKnownTokensOnly(candParsed.bubbles[0] || '').trim();
                  if (!firstText || isTextSensitive(firstText)) return '';
                  return firstText;
                },
              }
            : undefined,
        );
        if (!firstRun.ok) {
          return { status: 500, payload: { ok: false, error: firstRun.error } };
        }
        if (firstRun.earlyFirstBubble && firstRun.fullTurnPromise) {
          const earlyBubble = firstRun.earlyFirstBubble;
          lockHeldByAsyncTail = true;
          if (msgId) rememberMsgId(msgId);
          runtimeState.totalReplied += 1;
          void firstRun.fullTurnPromise
            .then(async (completedRaw) => {
              const fullParsed = parseWhaleModelReply(String(completedRaw || ''));
              const allSafe = fullParsed.bubbles.map((b) => redactKnownTokensOnly(b).trim()).filter(Boolean);
              const tailBubbles = [];
              for (let i = 0; i < allSafe.length; i += 1) {
                if (i === 0 && allSafe[i] === earlyBubble) continue;
                if (!isTextSensitive(allSafe[i])) tailBubbles.push(allSafe[i]);
              }
              for (const tb of tailBubbles) {
                try { enqueueAsyncTextMessage({ target: activeChatRecord, text: tb }); } catch {}
              }
              let tailSticker = false;
              if (fullParsed.stickerRef && typeof resolveStickerBufferFn === 'function') {
                try {
                  const stkData = await resolveStickerBufferFn(fullParsed.stickerRef, sessionKey);
                  if (stkData?.buffer) {
                    enqueueStickerOrImageBuffer({
                      target: activeChatRecord,
                      buffer: stkData.buffer,
                      hintId: stkData.id || fullParsed.stickerRef,
                      initialStatus: 'pending',
                    });
                    tailSticker = true;
                  }
                } catch {}
              }
              if (fullParsed.pat) {
                try {
                  enqueuePatAction(activeChatRecord);
                  runtimeState.totalPatsSent += 1;
                } catch {}
              }
              if (sqliteMemory && cfg.socialV2?.memoryV2?.enabled !== false) {
                try {
                  sqliteMemory.noteRoleBondTurn?.({ roleName: activeRoleName, scope: sessionKey, userId: String(senderNumId), ownerInterop, peerName: userLabel });
                  sqliteMemory.applyRoleBondTagsForSession?.(sessionKey, String(completedRaw || ''), { roleName: activeRoleName, userId: String(senderNumId), peerName: userLabel, ownerInterop });
                } catch {}
              }
              const summaryParts = [[earlyBubble, ...tailBubbles].join('\n'), tailSticker ? `[表情包:${fullParsed.stickerRef}]` : '', fullParsed.pat ? '[拍一拍]' : ''].filter(Boolean).join(' ');
              recordConversationHistory({ sessionKey, isGroup, groupNumId, senderNumId: 'self', senderName: cfg.wechat?.selfName || '我', text: summaryParts, isOwner: false, isDirectToBot: false, isSelf: true });
              if (isOwnerPrivate && typeof onOwnerCrossChannelBubble === 'function') {
                try { onOwnerCrossChannelBubble(sessionKey, 'out', summaryParts); } catch {}
              }
              appendActivity(`[微信4.x·流式首泡] ${chatTitle} · ${senderName} -> ${summaryParts.slice(0, 50)}`);
            })
            .catch(() => {})
            .finally(() => {
              releaseLock?.();
              if (genericChannelLocks.get(turnSessionId) === chainEntry) genericChannelLocks.delete(turnSessionId);
            });
          return {
            status: 200,
            payload: {
              ok: true,
              action: 'reply',
              reply: earlyBubble,
              bubbles: [earlyBubble],
              streamedFirstBubble: true,
              sessionKey,
              role: activeRoleName,
            },
          };
        }
        let rawReply = firstRun.rawReply;

        // 防空头承诺净室拦截：若模型只说“稍等我去查/马上给你画”却无后续动作，同会话单次修正
        const emptyCheck = detectEmptyToolPromise(rawReply, { nonSendToolCount: 0, alreadyRetried: false });
        if (emptyCheck.matched) {
          log(`[whale-wechat] 拦截疑似空头承诺 (${sessionKey}: "${emptyCheck.matchedPhrase}")，发起单次当场修正`);
          const nudgePrompt = buildEmptyPromiseNudgePrompt({
            matchedPhrase: emptyCheck.matchedPhrase,
            mode: 'whale-sync',
          });
          const retryRun = await runSingleLearnerPrompt(
            api,
            turnSessionId,
            nudgePrompt,
            Math.min(35_000, wCfg.replyTimeoutMs || 60_000),
            `[微信4.x·防空头承诺修正] ${senderName}`,
          ).catch(() => null);
          if (retryRun?.ok && retryRun.rawReply.trim()) {
            rawReply = retryRun.rawReply;
          }
        }

        if (sqliteMemory && cfg.socialV2?.memoryV2?.enabled !== false) {
          try {
            sqliteMemory.noteRoleBondTurn?.({
              roleName: activeRoleName,
              scope: sessionKey,
              userId: String(senderNumId),
              ownerInterop,
              peerName: userLabel,
            });
            sqliteMemory.applyRoleBondTagsForSession?.(sessionKey, String(rawReply || ''), {
              roleName: activeRoleName,
              userId: String(senderNumId),
              peerName: userLabel,
              ownerInterop,
            });
          } catch {}
        }

        const parsed = parseWhaleModelReply(String(rawReply || ''));
        let stagedStickerJob = null;
        if (parsed.stickerRef && typeof resolveStickerBufferFn === 'function') {
          try {
            const stkData = await resolveStickerBufferFn(parsed.stickerRef, sessionKey);
            if (stkData?.buffer) {
              stagedStickerJob = enqueueStickerOrImageBuffer({
                target: activeChatRecord,
                buffer: stkData.buffer,
                hintId: stkData.id || parsed.stickerRef,
                initialStatus: 'pending',
              });
            }
          } catch (stkErr) {
            log(`[whale-wechat] 解析同步表情包 "${parsed.stickerRef}" 失败: ${stkErr?.message ?? stkErr}`);
          }
        }

        const wantPat = Boolean(parsed.pat);
        const patId = wantPat ? `pat_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}` : '';

        if (parsed.silent && !wantPat && !stagedStickerJob) {
          if (msgId) rememberMsgId(msgId);
          return {
            status: 200,
            payload: { ok: true, action: 'ignore', reply: '', bubbles: [], reason: 'model_silent' },
          };
        }

        const joined = parsed.bubbles.join('\n');
        const tokPrefixLeak = Boolean(wCfg.inboundToken && wCfg.inboundToken.length >= 12 && joined.includes(wCfg.inboundToken.slice(0, 12)));
        if (joined && (SENSITIVE_RE.test(joined) || hasKnownTokenFragment(joined) || tokPrefixLeak)) {
          log(`[whale-wechat] 拦截疑似含敏感信息的出站回复 (${sessionKey})`);
          if (stagedStickerJob?.cleanupOnFinish) {
            unlinkQuietly(stagedStickerJob.stagedFilePath);
            stickerJobs.delete(stagedStickerJob.id);
          }
          return {
            status: 200,
            payload: { ok: true, action: 'ignore', reply: '', bubbles: [], reason: 'sensitive_guard_blocked' },
          };
        }

        const safeBubbles = parsed.bubbles.map((b) => redactKnownTokensOnly(b).trim()).filter(Boolean);
        const hasTextBubbles = safeBubbles.length > 0;
        const stickerOnly = !hasTextBubbles && Boolean(stagedStickerJob);
        const historySummary = [
          hasTextBubbles ? safeBubbles.join('\n') : '',
          stagedStickerJob ? `[表情包:${parsed.stickerRef}]` : '',
          wantPat ? '[拍一拍]' : '',
        ].filter(Boolean).join(' ');

        if (historySummary) {
          recordConversationHistory({
            sessionKey,
            isGroup,
            groupNumId,
            senderNumId: 'self',
            senderName: cfg.wechat?.selfName || '我',
            text: historySummary,
            isOwner: false,
            isDirectToBot: false,
            isSelf: true,
          });
          if (isOwnerPrivate && typeof onOwnerCrossChannelBubble === 'function') {
            try { onOwnerCrossChannelBubble(sessionKey, 'out', historySummary); } catch {}
          }
        }
        if (msgId) rememberMsgId(msgId);
        runtimeState.totalReplied += 1;
        if (wantPat) runtimeState.totalPatsSent += 1;
        appendActivity(`[微信4.x] ${chatTitle} · ${senderName} -> ${historySummary.slice(0, 50)}`);

        // 仅拍一拍且无文字无表情：receiver_mixin 在检查 action!='reply' 前就会先执行 pat
        if (!hasTextBubbles && !stagedStickerJob && wantPat) {
          return {
            status: 200,
            payload: {
              ok: true,
              action: 'ignore',
              reply: '',
              bubbles: [],
              pat: true,
              patId,
              reason: 'pat_only',
            },
          };
        }

        // 注意：receiver_mixin.py 先判 `if data.get('action') != 'reply' or not data.get('reply'): return`，
        // 再判 `if data.get('stickerOnly') is True:`，故 stickerOnly 模式下 reply 也必须给非空占位符 '[表情]'！
        const finalReply = hasTextBubbles ? safeBubbles.join('\n') : '[表情]';
        return {
          status: 200,
          payload: {
            ok: true,
            action: 'reply',
            reply: finalReply,
            bubbles: safeBubbles,
            mention: '',
            ...(wantPat ? { pat: true, patId } : {}),
            ...(stickerOnly ? { stickerOnly: true } : {}),
            ...(stagedStickerJob ? { sticker: toPublicStickerJob(stagedStickerJob) } : {}),
          },
        };
      } finally {
        if (!lockHeldByAsyncTail) {
          releaseLock();
          if (genericChannelLocks.get(turnSessionId) === chainEntry) {
            genericChannelLocks.delete(turnSessionId);
          }
        }
      }
    };

    const runPromise = executeTurn();
    if (msgId) inflightMsgIds.set(msgId, runPromise);
    try {
      return await runPromise;
    } finally {
      if (msgId) inflightMsgIds.delete(msgId);
    }
  }

  async function handleVisionRequest(body, { isLoopback = false } = {}) {
    const now = Date.now();
    while (visionRateTimestamps.length > 0 && now - visionRateTimestamps[0] > 60_000) {
      visionRateTimestamps.shift();
    }
    if (visionRateTimestamps.length >= 45) {
      return { status: 429, payload: { ok: false, code: 'rate_limited', error: '识图请求过于频繁' } };
    }
    const parsedImg = extractVisionImageCandidate(body, { isLoopback });
    if (!parsedImg.ok) {
      return {
        status: parsedImg.status || 400,
        payload: { ok: false, code: parsedImg.code || 'invalid_image', error: parsedImg.error || '无效图片数据' },
      };
    }
    const { buf, fmt } = parsedImg;
    visionRateTimestamps.push(now);

    if (typeof describeImageFn !== 'function') {
      return { status: 200, payload: { ok: false, code: 'vision_unavailable', error: '当前未配置辅助视觉模型' } };
    }
    try {
      const prompt = String(body?.prompt || '简短描述这张微信图片或表情包的主体、情绪和文字，看不清请直说。').slice(0, 400);
      const desc = await describeImageFn({
        base64: buf.toString('base64'),
        mimeType: fmt.mime,
        prompt,
        sha256: createHash('sha256').update(buf).digest('hex'),
      });
      const text = String(desc || '').trim().slice(0, 1200);
      if (!text) {
        return { status: 200, payload: { ok: false, code: 'vision_empty_content', error: '视觉模型未返回描述' } };
      }
      return {
        status: 200,
        payload: {
          ok: true,
          text,
          description: text,
          caption: text,
          result: text,
        },
      };
    } catch (err) {
      return { status: 200, payload: { ok: false, code: 'vision_error', error: String(err?.message ?? err).slice(0, 160) } };
    }
  }

  function collectDueRemindersAndAsyncTexts() {
    pruneExpiredOutboxItems();
    const now = Date.now();
    const items = [];

    for (const item of textOutboxQueue.values()) {
      if (item.claimedAt > 0 && now - item.claimedAt < 45_000) continue;
      item.claimedAt = now;
      items.push({
        id: item.id,
        wxid: item.wxid,
        name: item.name,
        text: item.text,
        chatType: item.chatType,
        ...(item.atName ? { atName: item.atName } : {}),
      });
      if (items.length >= 6) break;
    }

    // 若 AI 推理引擎当前未在线，则由外部桥直接兜底投递到点的微信持久化提醒，防止漏报
    let nextDueAt = 0;
    if (reminderStore && typeof reminderStore.list === 'function') {
      try {
        const wxReminders = reminderStore.list('').filter(
          (r) => r && r.enabled && String(r.key || '').startsWith('wechat:'),
        );
        for (const r of wxReminders) {
          const dueTs = Number(r.nextDueAt) || 0;
          if (dueTs > 0 && (nextDueAt === 0 || dueTs < nextDueAt)) {
            nextDueAt = dueTs;
          }
        }
        if (!getDshReady() && items.length < 6 && typeof reminderStore.claimDue === 'function') {
          const claimed = reminderStore.claimDue(now);
          for (const rem of claimed) {
            if (!String(rem?.key || '').startsWith('wechat:')) {
              reminderStore.releaseDue?.(rem._claim);
              continue;
            }
            const rec = idStore.getBySessionKey(rem.key);
            if (!rec) {
              reminderStore.releaseDue?.(rem._claim);
              continue;
            }
            const wrapId = `wxrem_${rem.id}`;
            textOutboxQueue.set(wrapId, {
              id: wrapId,
              wxid: rec.wxid || rec.key,
              name: rec.name || rec.wxid,
              text: `定时提醒：${rem.message}`,
              chatType: rec.is_group ? 'group' : 'private',
              atName: '',
              sessionKey: rec.sessionKey,
              createdAt: now,
              claimedAt: now,
              reminderClaim: rem._claim,
            });
            items.push({
              id: wrapId,
              wxid: rec.wxid || rec.key,
              name: rec.name || rec.wxid,
              text: `定时提醒：${rem.message}`,
              chatType: rec.is_group ? 'group' : 'private',
            });
          }
        }
      } catch {}
    }

    return { items, nextDueAt };
  }

  async function handleHttpRequest(req, _res, urlObj, { readBody, sendJson, isLoopback = false }) {
    const pathname = String(urlObj?.pathname || '').replace(/\/+$/, '') || '/';
    if (!isWhaleProtocolPath(pathname)) return false;

    const wCfg = readWhaleConfig();

    // 1. 启动健康探针 GET /healthz（外部桥 wait_for_server 首步无 token 调用）
    if (req.method === 'GET' && pathname === '/healthz') {
      if (!wCfg.enabled) {
        sendJson({ ok: false, up: false, service: 'agy-hakimipara', error: 'Whale 微信 4.x 兼容网关未开启' }, 503);
        return true;
      }
      sendJson({
        ok: true,
        up: true,
        service: 'whale-girl',
        compatHost: 'agy-hakimipara',
        pid: process.pid,
      }, 200);
      return true;
    }

    // 2. GET /webhook/wechat 鉴权探针
    if (req.method === 'GET' && pathname === '/webhook/wechat') {
      if (!wCfg.enabled) {
        sendJson({ ok: true, skipped: 'adapter_disabled' }, 200);
        return true;
      }
      const auth = verifyAuth(req, urlObj, { isLoopback });
      if (!auth.ok) {
        sendJson({ ok: false, error: auth.error }, auth.status || 401);
        return true;
      }
      sendJson({ ok: true, ready: true, service: 'agy-hakimipara' }, 200);
      return true;
    }

    // 3. POST /api/bridge/heartbeat（20s 心跳 + contactsRefresh 指令下发）
    if (req.method === 'POST' && pathname === '/api/bridge/heartbeat') {
      const auth = verifyAuth(req, urlObj, { isLoopback });
      if (!auth.ok) {
        sendJson({ ok: false, error: auth.error }, auth.status || 401);
        return true;
      }
      const body = await readBody();
      const now = Date.now();
      runtimeState.lastHeartbeatAt = now;
      runtimeState.wechatPid = Number(body?.wechat_pid ?? body?.wechatPid) || 0;
      runtimeState.windowMode = String(body?.window ?? body?.windowMode ?? '').trim().slice(0, 64);
      runtimeState.account = String(body?.account ?? '').trim().slice(0, 80);
      runtimeState.accountOk = body?.account_ok !== undefined ? Boolean(body.account_ok) : true;
      runtimeState.accountWhy = String(body?.account_why ?? '').trim().slice(0, 120);
      runtimeState.local = body?.local !== undefined ? Boolean(body.local) : null;
      runtimeState.bridgeKind = (
        runtimeState.windowMode.includes('atspi')
        || runtimeState.windowMode.includes('x11')
        || body?.platform === 'linux'
      ) ? 'linux-docker' : 'windows-4x';

      if (wechatHealth) {
        wechatHealth.lastPacketAt = now;
        wechatHealth.accountOnline = runtimeState.accountOk !== false;
        if (!wechatHealth.nickname) {
          wechatHealth.nickname = String(body?.self_nick || getCfg()?.wechat?.selfName || '微信 4.x').trim();
        }
      }

      const refreshCmd = runtimeState.pendingContactsRefresh;
      runtimeState.pendingContactsRefresh = null;
      sendJson({
        ok: true,
        contactsRefresh: refreshCmd || null,
        serverTime: now,
      }, 200);
      return true;
    }

    // 4. POST /api/wechat/contacts/sync（同步微信 4.x 群与好友进入哈基米白名单候选列表）
    if (req.method === 'POST' && pathname === '/api/wechat/contacts/sync') {
      const auth = verifyAuth(req, urlObj, { isLoopback });
      if (!auth.ok) {
        sendJson({ ok: false, error: auth.error }, auth.status || 401);
        return true;
      }
      const body = await readBody({ maxBytes: 4_000_000 });
      const account = String(body?.account || runtimeState.account || '').trim().slice(0, 80);
      const items = Array.isArray(body?.items) ? body.items.slice(0, 5000) : [];
      let syncedGroups = 0;
      let syncedFriends = 0;
      let anyDirty = false;
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const wxid = String(item.wxid ?? item.username ?? item.id ?? '').trim();
        if (!wxid || wxid === 'filehelper' || wxid.startsWith('gh_')) continue;
        const isGroup = item.isGroup === true || /@chatroom$/i.test(wxid);
        const name = sanitizeDisplayName(item.name ?? item.nickname ?? '', isGroup ? 60 : 48);
        const remark = sanitizeDisplayName(item.remark ?? '', 48);
        const wechatId = String(item.wechatId ?? item.alias ?? '').trim().slice(0, 64);
        const resUp = idStore.upsert({
          wxKey: wxid,
          displayName: name || remark || wxid,
          remark,
          wechatId,
          accountId: account,
          isGroup,
          deferSave: true,
        });
        if (resUp.dirty) anyDirty = true;
        if (isGroup) syncedGroups += 1;
        else syncedFriends += 1;
      }
      if (anyDirty) {
        idStore.flush();
      }
      mergeSyncedWechatContactsIntoHost();
      runtimeState.lastContactsSyncAt = Date.now();
      const counts = idStore.counts();
      log(`[whale-wechat] 已同步微信 4.x 联系人：本次 ${syncedGroups} 个群 / ${syncedFriends} 位好友（累计映射 ${counts.groups} 群 / ${counts.friends} 好友）`);
      sendJson({
        ok: true,
        syncedGroups,
        syncedFriends,
        totalMapped: counts.total,
      }, 200);
      return true;
    }

    // 5. POST /webhook/wechat（核心入站消息处理与气泡/表情/回拍回复）
    if (req.method === 'POST' && pathname === '/webhook/wechat') {
      if (!wCfg.enabled) {
        sendJson({ ok: true, skipped: 'adapter_disabled' }, 200);
        return true;
      }
      const auth = verifyAuth(req, urlObj, { isLoopback });
      if (!auth.ok) {
        sendJson({ ok: false, error: auth.error }, auth.status || 401);
        return true;
      }
      const body = await readBody({ maxBytes: 18_000_000 });
      const outcome = await processInboundMessage(body, wCfg, { isLoopback });
      sendJson(outcome.payload, outcome.status || 200, { safeError: true });
      return true;
    }

    // 6. POST /api/vision（外部桥本机图片/表情包看图接口）
    if (req.method === 'POST' && pathname === '/api/vision') {
      const auth = verifyAuth(req, urlObj, { allowRecentLoopbackSession: true, isLoopback });
      if (!auth.ok) {
        sendJson({ ok: false, error: auth.error }, auth.status || 401);
        return true;
      }
      const body = await readBody({ maxBytes: 18_000_000 });
      const outcome = await handleVisionRequest(body, { isLoopback });
      sendJson(outcome.payload, outcome.status || 200, { safeError: true });
      return true;
    }

    // 6b. POST/GET /api/wechat/send-permission（新版 whale_girl sender_mixin 发送前向内核二次确认发言范围）
    if ((req.method === 'POST' || req.method === 'GET') && pathname === '/api/wechat/send-permission') {
      const auth = verifyAuth(req, urlObj, { allowRecentLoopbackSession: true, isLoopback });
      if (!auth.ok) {
        sendJson({ ok: false, allowed: false, allow: false, permitted: false, canSend: false, error: auth.error }, auth.status || 401);
        return true;
      }
      const body = req.method === 'POST' ? await readBody().catch(() => ({})) : {};
      const pickFirst = (...vals) => {
        for (const v of vals) {
          if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
        }
        return '';
      };
      const sp = urlObj?.searchParams;
      const rawId = pickFirst(
        body?.chat_id, body?.chatId, body?.wxid, body?.chatUsername, body?.chat_username,
        body?.username, body?.target_id, body?.targetId, body?.target, body?.to, body?.peer,
        sp?.get?.('chat_id'), sp?.get?.('chatId'), sp?.get?.('wxid'), sp?.get?.('chatUsername'), sp?.get?.('target'),
      );
      const rawName = pickFirst(
        body?.chat, body?.chat_title, body?.chatTitle, body?.name, body?.title,
        body?.who, body?.remark, body?.nickname,
        sp?.get?.('chat'), sp?.get?.('chat_title'), sp?.get?.('name'), sp?.get?.('who'),
      );
      const rawType = pickFirst(body?.chat_type, body?.chatType, body?.type, sp?.get?.('chat_type'), sp?.get?.('chatType')).toLowerCase();
      let hintIsGroup = null;
      if (body?.is_group === true || body?.isGroup === true || rawType === 'group') {
        hintIsGroup = true;
      } else if (body?.is_group === false || body?.isGroup === false || ['private', 'dm', 'friend', 'single'].includes(rawType)) {
        hintIsGroup = false;
      } else if (/@chatroom$/i.test(rawId)) {
        hintIsGroup = true;
      }

      const stripGroupCountSuffix = (s) => String(s || '').trim().replace(/\s*[\(（]\d+[\)）]\s*$/, '').trim();
      idStore._reloadIfChanged(false);
      let rec = null;
      if (rawId) {
        const bare = rawId.replace(/^[gp]:/, '');
        if (hintIsGroup === true) rec = idStore.byScopedKey.get(`g:${bare}`) || null;
        else if (hintIsGroup === false) rec = idStore.byScopedKey.get(`p:${bare}`) || null;
        if (!rec) rec = idStore.findByWxid(rawId) || idStore.getBySessionKey(rawId);
        if (!rec && /^\d+$/.test(rawId)) rec = idStore.getByNumericId(Number(rawId));
      }
      if (!rec && (rawId || rawName)) {
        const needles = new Set(
          [rawId, rawName, stripGroupCountSuffix(rawId), stripGroupCountSuffix(rawName)]
            .map((s) => String(s || '').trim().toLowerCase())
            .filter(Boolean),
        );
        let fallbackRec = null;
        for (const cand of idStore.byScopedKey.values()) {
          const hay = [
            cand.wxid, cand.key, cand.wechatId, cand.name, cand.remark,
            stripGroupCountSuffix(cand.name), stripGroupCountSuffix(cand.remark),
          ]
            .map((s) => String(s || '').trim().toLowerCase())
            .filter(Boolean);
          if (hay.some((h) => needles.has(h))) {
            if (hintIsGroup === null || Boolean(cand.is_group) === hintIsGroup) {
              rec = cand;
              break;
            }
            if (!fallbackRec) fallbackRec = cand;
          }
        }
        if (!rec && fallbackRec) rec = fallbackRec;
      }
      if (!rec && (rawId || rawName)) {
        const needleSet = new Set([rawId, rawName].map((s) => String(s || '').trim().toLowerCase()).filter(Boolean));
        const matchOutboxSession = (iter, getFields) => {
          for (const item of iter) {
            const fields = getFields(item).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean);
            if (fields.some((f) => needleSet.has(f)) && item?.sessionKey) {
              return idStore.getBySessionKey(item.sessionKey);
            }
          }
          return null;
        };
        rec = matchOutboxSession(textOutboxQueue.values(), (it) => [it.wxid, it.name])
          || matchOutboxSession(stickerJobs.values(), (it) => [it.chatUsername, it.chat])
          || matchOutboxSession(careOutboxQueue.values(), (it) => [it.wxid, it.name])
          || matchOutboxSession(bridgeActionQueue.values(), (it) => [it.chatUsername, it.chat]);
      }

      const cfg = getCfg() || {};
      const socialV2 = getSocialV2();
      const rs = readRoleState() || {};
      const modeNow = getCurrentMode();
      const effectiveIsGroup = rec ? Boolean(rec.is_group) : Boolean(hintIsGroup);
      const rawOwnerCfg = String(cfg.wechat?.ownerWechatId || '').trim().toLowerCase();
      const ownerMatchCandidates = [
        rec?.id != null ? String(rec.id) : '',
        rawId,
        rawName,
        rec?.wxid,
        rec?.key,
        rec?.wechatId,
        rec?.name,
        rec?.remark,
      ]
        .map((s) => String(s || '').trim())
        .filter(Boolean);
      const isOwnerTarget = !effectiveIsGroup && Boolean(
        ownerMatchCandidates.some((c) => isOwnerUser(c, 'wechat'))
        || (rawOwnerCfg && ownerMatchCandidates.some((c) => c.toLowerCase() === rawOwnerCfg)),
      );

      let allowSend = false;
      let reason = 'not_in_whitelist';
      let scope = wCfg.bypassWhitelist === true ? 'all' : 'whitelist';

      if (!wCfg.enabled) {
        allowSend = false;
        reason = 'adapter_disabled';
      } else if (socialV2?.paused) {
        allowSend = false;
        reason = 'paused';
      } else if (rs.mode === 'silent' && !isOwnerTarget) {
        allowSend = false;
        reason = 'silent_mode';
      } else if (modeNow === 'closed-agent' && !isOwnerTarget) {
        allowSend = false;
        reason = 'closed_agent_mode';
      } else if (!rawId && !rawName) {
        allowSend = true;
        reason = wCfg.bypassWhitelist === true ? 'bypass_whitelist' : 'global_ready';
      } else if (isOwnerTarget) {
        allowSend = true;
        reason = 'owner_private';
        scope = 'owner';
      } else if (wCfg.bypassWhitelist === true) {
        allowSend = true;
        reason = 'bypass_whitelist';
        scope = 'all';
      } else if (rec) {
        allowSend = Boolean(allowed(effectiveIsGroup ? 'group' : 'private', String(rec.id), cfg, 'wechat'));
        reason = allowSend ? 'whitelisted' : 'not_in_whitelist';
      } else {
        allowSend = Boolean(allowed(effectiveIsGroup ? 'group' : 'private', rawId || rawName, cfg, 'wechat'));
        reason = allowSend ? 'allow_all_when_empty' : 'not_in_whitelist';
      }

      sendJson({
        ok: true,
        allowed: allowSend,
        allow: allowSend,
        permitted: allowSend,
        canSend: allowSend,
        can_send: allowSend,
        confirmed: allowSend,
        decision: allowSend ? 'allow' : 'deny',
        action: allowSend ? 'allow' : 'block',
        status: allowSend ? 'allowed' : 'blocked',
        scope,
        reason,
        isOwner: isOwnerTarget,
        isGroup: effectiveIsGroup,
        chatId: rec?.wxid || rawId || '',
        chat: rec?.name || rawName || rawId || '',
        sessionKey: rec?.sessionKey || '',
      }, 200);
      return true;
    }

    // 7. Phase 2 出站轮询与确认协议（stickers / reminders / care / pat / bridge-actions）
    const isReadOnlyPoll = req.method === 'GET' && (
      pathname === '/api/care/due'
      || pathname === '/api/care'
      || pathname === '/api/stickers/gate'
      || pathname === '/api/stickers/pending'
      || pathname === '/api/reminders/due'
      || pathname === '/api/wechat/whale/bridge-actions/due'
    );
    const auxAuth = verifyAuth(req, urlObj, {
      allowRecentLoopbackSession: isReadOnlyPoll,
      isLoopback,
    });
    if (!auxAuth.ok) {
      sendJson({ ok: false, error: auxAuth.error }, auxAuth.status || 401);
      return true;
    }

    // 7a. 表情包与生成图片出站状态机
    if (req.method === 'GET' && pathname === '/api/stickers/pending') {
      pruneExpiredOutboxItems();
      const pendingList = [];
      for (const job of stickerJobs.values()) {
        if (job.status === 'pending') pendingList.push(toPublicStickerJob(job));
      }
      sendJson({
        ok: true,
        generation: stickerGeneration,
        items: pendingList,
      }, 200);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/stickers/claim') {
      pruneExpiredOutboxItems();
      const body = await readBody().catch(() => ({}));
      const id = String(body?.id ?? '').trim();
      const job = id ? stickerJobs.get(id) : null;
      if (!job || (job.status !== 'pending' && job.status !== 'sending')) {
        sendJson({ ok: false, error: 'sticker_job_not_found' }, 404);
        return true;
      }
      job.status = 'sending';
      job.claimedAt = Date.now();
      sendJson({
        ok: true,
        item: toPublicStickerJob(job),
      }, 200);
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/stickers/gate') {
      pruneExpiredOutboxItems();
      const wantId = String(urlObj?.searchParams?.get('id') ?? '').trim();
      const jobs = [];
      if (wantId) {
        const job = stickerJobs.get(wantId);
        if (job) {
          jobs.push({ id: job.id, status: job.status, generation: job.generation });
        }
      } else {
        for (const job of stickerJobs.values()) {
          if (job.status === 'pending' || job.status === 'sending') {
            jobs.push({ id: job.id, status: job.status, generation: job.generation });
          }
        }
      }
      sendJson({
        ok: true,
        enabled: wCfg.enabled !== false,
        generation: stickerGeneration,
        jobs,
      }, 200);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/stickers/ack') {
      const body = await readBody().catch(() => ({}));
      const id = String(body?.id ?? '').trim();
      const statusStr = String(body?.status || 'confirmed').trim();
      const errorStr = String(body?.error || '').trim().slice(0, 180);
      const job = id ? stickerJobs.get(id) : null;
      if (job) {
        job.status = statusStr;
        job.error = errorStr;
        const succeeded = statusStr === 'confirmed' || statusStr === 'unconfirmed';
        if (succeeded) runtimeState.totalStickersSent += 1;
        job.waiters?.forEach((w) => w({ ok: succeeded, status: statusStr, error: errorStr }));
        job.waiters = [];
        if (job.cleanupOnFinish && statusStr !== 'unconfirmed') {
          unlinkQuietly(job.stagedFilePath);
        } else if (job.cleanupOnFinish) {
          const p = job.stagedFilePath;
          setTimeout(() => unlinkQuietly(p), 30_000).unref?.();
        }
        stickerJobs.delete(id);
      }
      sendJson({ ok: true, id, status: statusStr }, 200);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/stickers/cancel') {
      const body = await readBody().catch(() => ({}));
      const id = String(body?.id ?? '').trim();
      const chatUsername = String(body?.chatUsername ?? '').trim();
      const job = id ? stickerJobs.get(id) : null;
      if (job) {
        job.status = 'cancelled';
        job.waiters?.forEach((w) => w({ ok: false, status: 'cancelled' }));
        job.waiters = [];
        if (job.cleanupOnFinish) unlinkQuietly(job.stagedFilePath);
        stickerJobs.delete(id);
      }
      sendJson({
        ok: true,
        item: {
          id,
          generation: job?.generation || stickerGeneration,
          chatUsername: job?.chatUsername || chatUsername,
          status: 'cancelled',
        },
      }, 200);
      return true;
    }

    // 7b. 提醒与异步零焦点文字出站队列
    if (req.method === 'GET' && pathname === '/api/reminders/due') {
      const due = collectDueRemindersAndAsyncTexts();
      sendJson({
        ok: true,
        items: due.items,
        nextDueAt: due.nextDueAt,
      }, 200);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/reminders/ack') {
      const body = await readBody().catch(() => ({}));
      const id = String(body?.id ?? '').trim();
      const ok = body?.ok !== false;
      const item = id ? textOutboxQueue.get(id) : null;
      if (item) {
        if (ok) {
          if (item.reminderClaim && reminderStore?.ackDue) {
            try { reminderStore.ackDue(item.reminderClaim, Date.now()); } catch {}
          }
          textOutboxQueue.delete(id);
        } else {
          if (item.reminderClaim && reminderStore?.releaseDue) {
            try { reminderStore.releaseDue(item.reminderClaim); } catch {}
            textOutboxQueue.delete(id);
          } else if ((item.retryCount || 0) < 1) {
            item.retryCount = (item.retryCount || 0) + 1;
            item.claimedAt = 0;
          } else {
            log(`[whale-wechat] 异步文字出站发送失败 (${item.sessionKey}): ${String(body?.error || 'unknown').slice(0, 120)}`);
            textOutboxQueue.delete(id);
          }
        }
      }
      sendJson({ ok: true }, 200);
      return true;
    }

    // 7c. 主动关怀轮询队列
    if (req.method === 'GET' && pathname === '/api/care/due') {
      pruneExpiredOutboxItems();
      const first = careOutboxQueue.values().next().value || null;
      if (!first) {
        sendJson({ ok: true, due: false, reason: 'no_pending_care' }, 200);
        return true;
      }
      sendJson({
        ok: true,
        due: true,
        target: {
          wxid: first.wxid,
          name: first.name,
          isGroup: first.isGroup,
        },
      }, 200);
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/care') {
      pruneExpiredOutboxItems();
      const chatWxid = String(urlObj?.searchParams?.get('chat') ?? '').trim();
      let matched = null;
      for (const item of careOutboxQueue.values()) {
        if (!chatWxid || item.wxid === chatWxid || item.name === chatWxid) {
          matched = item;
          break;
        }
      }
      sendJson({
        ok: true,
        id: matched?.id || '',
        text: matched?.text || '',
      }, 200);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/care/sent') {
      const body = await readBody().catch(() => ({}));
      const id = String(body?.id ?? '').trim();
      const chat = String(body?.chat ?? '').trim();
      const text = String(body?.text ?? '').trim();
      if (id && careOutboxQueue.has(id)) {
        careOutboxQueue.delete(id);
      } else if (chat) {
        for (const [k, item] of careOutboxQueue.entries()) {
          if (item.wxid === chat || item.name === chat) {
            careOutboxQueue.delete(k);
            break;
          }
        }
      }
      if (chat && text) {
        const rec = idStore.findByWxid(chat);
        if (rec) {
          recordConversationHistory({
            sessionKey: rec.sessionKey,
            isGroup: rec.is_group,
            groupNumId: rec.is_group ? rec.id : 0,
            senderNumId: 'self',
            senderName: getCfg()?.wechat?.selfName || '我',
            text,
            isOwner: false,
            isDirectToBot: false,
            isSelf: true,
          });
        }
      }
      sendJson({ ok: true }, 200);
      return true;
    }

    // 7d. 拍一拍执行回执
    if (req.method === 'POST' && pathname === '/api/pat/ack') {
      const body = await readBody().catch(() => ({}));
      recentPatAcks.push({
        ts: Date.now(),
        chatId: String(body?.chatId || '').slice(0, 80),
        patId: String(body?.patId || '').slice(0, 64),
        ok: body?.ok !== false,
        reason: String(body?.reason || '').slice(0, 120),
      });
      if (recentPatAcks.length > 50) recentPatAcks.splice(0, recentPatAcks.length - 50);
      sendJson({ ok: true }, 200);
      return true;
    }

    // 7e. 哈基米托管桥扩展动作队列（wechat_send_file / 异步 wechat_pat）
    if (req.method === 'GET' && pathname === '/api/wechat/whale/bridge-actions/due') {
      pruneExpiredOutboxItems();
      const now = Date.now();
      const items = [];
      for (const act of bridgeActionQueue.values()) {
        if (act.claimedAt > 0 && now - act.claimedAt < 45_000) continue;
        act.claimedAt = now;
        items.push({
          id: act.id,
          kind: act.kind,
          ...(act.path ? { path: act.path, fileName: act.fileName } : {}),
          ...(act.patId ? { patId: act.patId } : {}),
          chat: act.chat,
          chatUsername: act.chatUsername,
        });
        if (items.length >= 4) break;
      }
      sendJson({ ok: true, items }, 200);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/wechat/whale/bridge-actions/ack') {
      const body = await readBody().catch(() => ({}));
      const id = String(body?.id ?? '').trim();
      const ok = body?.ok !== false;
      const errStr = String(body?.error || '').trim().slice(0, 180);
      const act = id ? bridgeActionQueue.get(id) : null;
      if (act) {
        if (ok) {
          if (act.kind === 'send_file') runtimeState.totalFilesSent += 1;
          if (act.kind === 'pat') runtimeState.totalPatsSent += 1;
        }
        act.waiters?.forEach((w) => w({ ok, error: errStr }));
        act.waiters = [];
        if (act.cleanupOnFinish) {
          unlinkQuietly(act.stagedFilePath);
          if (act.stagedSubDir) {
            try { fs.rmdirSync(act.stagedSubDir); } catch {}
          }
        }
        bridgeActionQueue.delete(id);
      }
      sendJson({ ok: true }, 200);
      return true;
    }

    return false;
  }

  function requestContactsRefresh() {
    const reqId = `refresh_${Date.now().toString(36)}`;
    runtimeState.pendingContactsRefresh = { id: reqId, requestedAt: Date.now() };
    return runtimeState.pendingContactsRefresh;
  }

  function getStatus({ consolePort = 3120, probeInstalls = false } = {}) {
    const wCfg = readWhaleConfig();
    const counts = idStore.counts();
    const activePort = resolveActivePort(consolePort);
    const loopbackHost = ['127', '0', '0', '1'].join('.');
    const dockerInternalHost = ['host', 'docker', 'internal'].join('.');
    const linuxBridgeHost = ['172', '17', '0', '1'].join('.');
    const localWebhookUrl = formatEndpointUrl(loopbackHost, activePort, '/webhook/wechat');
    const dockerDesktopWebhookUrl = formatEndpointUrl(dockerInternalHost, activePort, '/webhook/wechat');
    const linuxDockerBridgeUrl = wCfg.dedicatedPort >= 1024 && wCfg.dockerBindAll
      ? formatEndpointUrl(linuxBridgeHost, wCfg.dedicatedPort, '/webhook/wechat')
      : dockerDesktopWebhookUrl;

    return {
      config: maskWhaleWebhookConfig(wCfg),
      online: isOnline(),
      lastHeartbeatAt: runtimeState.lastHeartbeatAt,
      lastMessageAt: runtimeState.lastMessageAt,
      lastContactsSyncAt: runtimeState.lastContactsSyncAt,
      wechatPid: runtimeState.wechatPid,
      windowMode: runtimeState.windowMode,
      bridgeKind: runtimeState.bridgeKind,
      account: runtimeState.account,
      accountOk: runtimeState.accountOk,
      accountWhy: runtimeState.accountWhy,
      totalInbound: runtimeState.totalInbound,
      totalReplied: runtimeState.totalReplied,
      totalStickersSent: runtimeState.totalStickersSent,
      totalPatsSent: runtimeState.totalPatsSent,
      totalFilesSent: runtimeState.totalFilesSent,
      pendingOutbox: {
        texts: textOutboxQueue.size,
        stickers: stickerJobs.size,
        care: careOutboxQueue.size,
        actions: bridgeActionQueue.size,
      },
      outbox: {
        pendingStickers: stickerJobs.size,
        pendingAsyncTexts: textOutboxQueue.size,
        pendingCare: careOutboxQueue.size,
        pendingBridgeActions: bridgeActionQueue.size,
      },
      pendingContactsRefresh: Boolean(runtimeState.pendingContactsRefresh),
      mappedGroups: counts.groups,
      mappedFriends: counts.friends,
      launcher: launcher.getStatus({ includeLogs: true, probeInstalls }),
      dedicatedServer: {
        listening: runtimeState.dedicatedServerListening,
        port: runtimeState.dedicatedServerPort,
        host: runtimeState.dedicatedServerHost,
        error: runtimeState.dedicatedServerError,
      },
      endpoints: {
        localWebhookUrl,
        dockerDesktopWebhookUrl,
        linuxDockerBridgeUrl,
        heartbeatUrl: formatEndpointUrl(loopbackHost, activePort, '/api/bridge/heartbeat'),
        healthzUrl: formatEndpointUrl(loopbackHost, activePort, '/healthz'),
      },
    };
  }

  async function stopDedicatedServer() {
    const srv = dedicatedServer;
    dedicatedServer = null;
    runtimeState.dedicatedServerListening = false;
    runtimeState.dedicatedServerPort = 0;
    runtimeState.dedicatedServerHost = '';
    if (!srv) return;
    await new Promise((resolve) => {
      try {
        srv.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  async function stopAll() {
    await Promise.allSettled([
      launcher.stop(),
      stopDedicatedServer(),
    ]);
  }

  async function handleDedicatedHttpRequest(req, res, targetPort = 3121) {
    const secHeaders = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    };
    const sendJson = (obj, status = 200) => {
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...secHeaders });
      res.end(JSON.stringify(obj));
    };
    let urlObj;
    try {
      urlObj = new URL(req.url ?? '/', formatEndpointUrl('localhost', targetPort, '/'));
    } catch {
      sendJson({ ok: false, error: '无效请求地址' }, 400);
      return;
    }
    if (!isWhaleProtocolPath(urlObj.pathname)) {
      sendJson({ ok: false, error: '该专属端口仅开放微信桥接 Webhook 协议端点' }, 404);
      return;
    }
    if (req.headers?.origin) {
      sendJson({ ok: false, error: '拒绝浏览器跨域请求访问桥接网关' }, 403);
      return;
    }
    const remoteAddr = String(req.socket?.remoteAddress || '').trim().toLowerCase();
    const loopbackIp = ['127', '0', '0', '1'].join('.');
    const isLoopback = remoteAddr === loopbackIp || remoteAddr === '::1' || remoteAddr === `::ffff:${loopbackIp}`;
    const readBody = (opts = undefined) => new Promise((resolve, reject) => {
      const maxBytes = Number(opts?.maxBytes) > 0 ? Number(opts.maxBytes) : 1_500_000;
      const chunks = [];
      let total = 0;
      let done = false;
      const fail = (code, msg) => {
        if (done) return;
        done = true;
        const e = new Error(msg);
        e.statusCode = code;
        reject(e);
      };
      req.on('data', (c) => {
        if (done) return;
        const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
        total += b.length;
        if (total > maxBytes) {
          try { req.destroy?.(); } catch {}
          fail(413, '请求体过大');
          return;
        }
        chunks.push(b);
      });
      req.on('end', () => {
        if (done) return;
        done = true;
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) { resolve({}); return; }
        try {
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            const e = new Error('请求体必须是 JSON 对象');
            e.statusCode = 400;
            reject(e);
            return;
          }
          resolve(parsed);
        } catch {
          const e = new Error('非法 JSON');
          e.statusCode = 400;
          reject(e);
        }
      });
      req.on('error', () => fail(400, '读取请求体失败'));
    });

    try {
      const handled = await handleHttpRequest(req, res, urlObj, { readBody, sendJson, isLoopback });
      if (!handled) sendJson({ ok: false, error: 'not found' }, 404);
    } catch (err) {
      sendJson({ ok: false, error: err?.message ?? '内部处理异常' }, Number(err?.statusCode) || 500);
    }
  }

  async function syncDedicatedServer() {
    const wCfg = readWhaleConfig();
    const targetPort = wCfg.enabled ? wCfg.dedicatedPort : 0;
    const targetHost = wCfg.dockerBindAll ? ['0', '0', '0', '0'].join('.') : ['127', '0', '0', '1'].join('.');

    if (!targetPort) {
      runtimeState.dedicatedServerError = '';
      await stopDedicatedServer();
      return { listening: false, port: 0 };
    }
    if (
      dedicatedServer
      && runtimeState.dedicatedServerListening
      && runtimeState.dedicatedServerPort === targetPort
      && runtimeState.dedicatedServerHost === targetHost
    ) {
      return { listening: true, port: targetPort, host: targetHost };
    }

    await stopDedicatedServer();
    runtimeState.dedicatedServerError = '';

    const srv = http.createServer((req, res) => {
      void handleDedicatedHttpRequest(req, res, targetPort);
    });

    return new Promise((resolve) => {
      srv.once('error', (err) => {
        runtimeState.dedicatedServerError = err?.message ?? String(err);
        runtimeState.dedicatedServerListening = false;
        log(`[whale-wechat] 专属监听端口 ${targetHost}:${targetPort} 启动失败: ${runtimeState.dedicatedServerError}`);
        resolve({ listening: false, port: targetPort, error: runtimeState.dedicatedServerError });
      });
      srv.listen(targetPort, targetHost, () => {
        dedicatedServer = srv;
        const actualPort = srv.address()?.port ?? targetPort;
        runtimeState.dedicatedServerListening = true;
        runtimeState.dedicatedServerPort = actualPort;
        runtimeState.dedicatedServerHost = targetHost;
        runtimeState.dedicatedServerError = '';
        log(`[whale-wechat] 已启动微信 4.x / Docker 专属隔离监听端口 ${formatEndpointUrl(targetHost, actualPort, '/webhook/wechat')}`);
        resolve({ listening: true, port: actualPort, host: targetHost });
      });
    });
  }

  return {
    idStore,
    launcher,
    isWhaleProtocolPath,
    readConfig: readWhaleConfig,
    isOnline,
    isTransportReady: () => Boolean(readWhaleConfig().enabled && (isOnline() || idStore.counts().total > 0)),
    asOneBotTransport: () => virtualOneBotTransport,
    hasMappedContacts: () => idStore.counts().total > 0,
    listGroups: () => idStore.listGroups(),
    listFriends: () => idStore.listFriends(),
    enqueueStickerOrImageBuffer,
    enqueueAsyncTextMessage,
    enqueueProactiveCare,
    enqueuePatAction,
    enqueueFileSend,
    getStatus,
    requestContactsRefresh,
    handleHttpRequest,
    handleDedicatedHttpRequest,
    syncDedicatedServer,
    stopDedicatedServer,
    stopAll,
  };
}
