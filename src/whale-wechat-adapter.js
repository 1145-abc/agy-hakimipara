/**
 * 微信 4.x / Docker 外部桥接协议兼容网关 (src/whale-wechat-adapter.js)
 *
 * 净室（Clean-Room）独立实现，零第三方依赖、零外部代码复制：
 * 1. 按公开 HTTP/JSON 报文契约兼容外部微信 4.x 桥接进程（Windows 本地桥与 Linux/Docker Xvfb 容器桥）：
 *    - GET  /healthz                 启动探活握手
 *    - GET  /webhook/wechat          桥接鉴权探针
 *    - POST /webhook/wechat          入站消息同步推理与气泡回复
 *    - POST /api/bridge/heartbeat    20s 心跳监控（45s 超时判定）与联系人刷新下发
 *    - POST /api/wechat/contacts/sync 微信群/好友列表同步至哈基米白名单与 ID 映射表
 *    - POST /api/vision              可选图片/表情包多模态识图描述
 *    - GET/POST 辅助轮询空转兼容端点（stickers / reminders / care / pat），消除外部桥 404 重试日志
 * 2. 完整接入 AGY 哈基米核心能力：
 *    - 会话统一映射为 wechat:group:<700000001+> / wechat:private:<800000001+>，复用 state/wechat-id-map.json
 *    - 完整共享角色卡（YAML Frontmatter + {{char}}/{{user}} 宏 + anchor 灵魂锚点）、猫的记忆 SQLite、
 *      (角色 × 伙伴) 隔离羁绊印象与手账、主人 QQ ↔ 微信 4.x ↔ 桌宠三端记忆互通与安全审计护栏
 * 3. 严格安全边界：
 *    - 独立 inboundToken（x-bot-token / Bearer / ?token= 常量时间比对），与控制台 consoleToken 物理隔离
 *    - 主控制台端口始终绑定 127.0.0.1（仅对上述协议路径可选放行 Docker Desktop 的容器网关 Host 头）
 *    - 可选独立 dedicatedPort 专属监听端口（仅挂载外部微信桥协议路径，物理隔离全部控制台管理 API）
 */

import crypto, { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { mdToPlain, splitForQQ, truncateText } from './md-to-plain.js';
import {
  expandRoleMacros,
  extractRoleMetadata,
  selectRoleText,
  synthesizeFallbackRoleAnchor,
} from './role-card.js';
import { SENSITIVE_RE } from './sensitive.js';

const GROUP_ID_BASE = 700_000_001;
const FRIEND_ID_BASE = 800_000_001;
const HEARTBEAT_ONLINE_TTL_MS = 45_000;
const LOOPBACK_VISION_GRACE_MS = 95_000;
const MAX_SEEN_MSG_IDS = 1200;
const MAX_VISION_IMAGE_BYTES = 6 * 1024 * 1024;
const HTTP_SCHEME_PREFIX = ['http:', ''].join('//');

const BOND_TAG_STRIP_RE = /\s*[\[【]\s*(?:手账|角色手账|角色日记|羁绊印象|专属称呼|diary|impression|nickname)\s*[:：]\s*[^\]】\r\n]{1,280}\s*[\]】]\s*/gi;

function formatEndpointUrl(host, port, routePath) {
  const cleanPath = String(routePath || '').startsWith('/') ? String(routePath) : `/${routePath}`;
  return `${HTTP_SCHEME_PREFIX}${host}:${port}${cleanPath}`;
}

export const WHALE_PROTOCOL_EXACT_PATHS = new Set([
  '/healthz',
  '/webhook/wechat',
  '/api/bridge/heartbeat',
  '/api/wechat/contacts/sync',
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

function detectImageMimeFromBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return '';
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
  if (!text) return { silent: true, bubbles: [], reply: '' };

  text = text.replace(BOND_TAG_STRIP_RE, ' ').trim();
  if (!text) return { silent: true, bubbles: [], reply: '' };

  if ((/<cat-silent\b[^>]*\/?>/i.test(text) && !/<cat-reply\b/i.test(text)) || /^\s*\[(?:SILENT|SKIP|NO_REPLY)\]\s*$/i.test(text)) {
    return { silent: true, bubbles: [], reply: '' };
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
    .replace(BOND_TAG_STRIP_RE, ' ')
    .trim();

  if (!text || /^\s*\[(?:SILENT|SKIP|NO_REPLY)\]\s*$/i.test(text) || /^[。\.…·\s]+$/.test(text)) {
    return { silent: true, bubbles: [], reply: '' };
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
    return { silent: true, bubbles: [], reply: '' };
  }
  return {
    silent: false,
    bubbles: capped,
    reply: capped.join('\n'),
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
  sanitizeDisplayName = (s) => String(s || '').trim(),
  sanitizeUntrustedText = (s) => String(s || ''),
  hasKnownTokenFragment = () => false,
  redactKnownTokensOnly = (s) => String(s || ''),
  rememberProtectedCredential = () => {},
  appendActivity = () => {},
  log = () => {},
} = {}) {
  const idMapFile = path.join(stateDir, 'wechat-id-map.json');
  const idStore = new WhaleWeChatIdStore(idMapFile);

  const seenMsgIds = new Map(); // msgId -> ts
  const inflightMsgIds = new Map(); // msgId -> Promise
  const visionRateTimestamps = [];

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

  async function processInboundMessage(body, wCfg) {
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
    const effectiveText = rawText || (isPat ? '[拍了拍你]' : '');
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

    if (isGroup && !isAddressed) {
      if (wCfg.groupRequireAt !== false) {
        if (!(wCfg.freeChatChance > 0 && Math.random() < wCfg.freeChatChance)) {
          if (msgId) rememberMsgId(msgId);
          return { status: 200, payload: { ok: true, action: 'ignore', reply: '', bubbles: [], reason: 'group_require_at' } };
        }
      }
      if (silenceJudge && typeof silenceJudge.evaluate === 'function') {
        const sj = silenceJudge.evaluate({
          text: effectiveText,
          isPrivate: false,
          isDirectAt: false,
          isNameMention: false,
        });
        if (sj?.shouldSilence) {
          if (msgId) rememberMsgId(msgId);
          return { status: 200, payload: { ok: true, action: 'ignore', reply: '', bubbles: [], reason: 'silence_judge' } };
        }
      }
    }

    if (!getDshReady() || typeof waitLearnerTurn !== 'function') {
      return { status: 503, payload: { ok: false, error: 'AI 推理引擎尚未就绪，请先打开 Antigravity 客户端或检查外部 API 配置' } };
    }

    const executeTurn = async () => {
      const api = getApi();
      const turnSessionId = `whale-wx:${sessionKey}`;
      const prevChain = genericChannelLocks.get(turnSessionId) || Promise.resolve();
      let releaseLock;
      const nextChain = new Promise((r) => { releaseLock = r; });
      const chainEntry = prevChain.then(() => nextChain);
      genericChannelLocks.set(turnSessionId, chainEntry);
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

        const fullPrompt = [
          roleSection,
          [compLine, schedLine].filter(Boolean).join('\n'),
          sqliteBlock,
          sharedBlock ? sharedBlock.trim() : '',
          historyLines ? `【近期对话上下文】\n${historyLines}` : '',
          `【${sceneTitle}】\n${isOwnerSpeaker ? '[主人] ' : ''}${sanitizeUntrustedText(senderName)}${quoteNote}：${sanitizeUntrustedText(effectiveText)}`,
          '请按角色设定直接输出你在微信里回复的纯文本短句（像真人手机打字，1~3条短气泡，可用 || 分隔多条气泡；严禁使用 Markdown 标题/代码块/列表编号，不要调用任何外部发送工具；若判断无需接话请只输出 [SILENT]）。',
        ].filter(Boolean).join('\n\n');

        learnerCollectors.delete(turnSessionId);
        const waitP = waitLearnerTurn(turnSessionId, wCfg.replyTimeoutMs || 120_000);
        let needStop = true;
        try {
          const accepted = await api.sessions.prompt({
            sessionId: turnSessionId,
            mode: 'queue',
            content: [{ type: 'text', text: fullPrompt }],
            promptPreview: `[微信4.x] ${senderName}：${effectiveText.slice(0, 60)}`,
          });
          if (!accepted?.result?.ok) {
            waitP.cancel?.('whale webhook prompt rejected');
            waitP.catch(() => {});
            needStop = false;
            return { status: 500, payload: { ok: false, error: accepted?.result?.error?.message || '推理请求被拒绝' } };
          }
          const rawReply = await waitP;
          needStop = false;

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
          if (parsed.silent || !parsed.bubbles.length) {
            if (msgId) rememberMsgId(msgId);
            return {
              status: 200,
              payload: { ok: true, action: 'ignore', reply: '', bubbles: [], reason: 'model_silent' },
            };
          }

          const joined = parsed.bubbles.join('\n');
          const tokPrefixLeak = Boolean(wCfg.inboundToken && wCfg.inboundToken.length >= 12 && joined.includes(wCfg.inboundToken.slice(0, 12)));
          if (SENSITIVE_RE.test(joined) || hasKnownTokenFragment(joined) || tokPrefixLeak) {
            log(`[whale-wechat] ⚠️ 拦截疑似含敏感信息的出站回复 (${sessionKey})`);
            return {
              status: 200,
              payload: { ok: true, action: 'ignore', reply: '', bubbles: [], reason: 'sensitive_guard_blocked' },
            };
          }

          const safeBubbles = parsed.bubbles.map((b) => redactKnownTokensOnly(b).trim()).filter(Boolean);
          const finalReply = safeBubbles.join('\n');
          recordConversationHistory({
            sessionKey,
            isGroup,
            groupNumId,
            senderNumId: 'self',
            senderName: cfg.wechat?.selfName || '我',
            text: finalReply,
            isOwner: false,
            isDirectToBot: false,
            isSelf: true,
          });
          if (isOwnerPrivate && typeof onOwnerCrossChannelBubble === 'function') {
            try { onOwnerCrossChannelBubble(sessionKey, 'out', finalReply); } catch {}
          }
          if (msgId) rememberMsgId(msgId);
          runtimeState.totalReplied += 1;
          appendActivity(`[微信4.x] ${chatTitle} · ${senderName} → ${finalReply.slice(0, 50)}`);
          return {
            status: 200,
            payload: {
              ok: true,
              action: 'reply',
              reply: finalReply,
              bubbles: safeBubbles,
              mention: '',
            },
          };
        } catch (err) {
          waitP.cancel?.('whale webhook turn failed');
          waitP.catch(() => {});
          if (needStop) {
            try { await api.stopSessionWork?.(turnSessionId); } catch {}
          }
          throw err;
        }
      } finally {
        releaseLock();
        if (genericChannelLocks.get(turnSessionId) === chainEntry) {
          genericChannelLocks.delete(turnSessionId);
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

  async function handleVisionRequest(body) {
    const now = Date.now();
    while (visionRateTimestamps.length > 0 && now - visionRateTimestamps[0] > 60_000) {
      visionRateTimestamps.shift();
    }
    if (visionRateTimestamps.length >= 20) {
      return { status: 429, payload: { ok: false, code: 'rate_limited', error: '识图请求过于频繁' } };
    }
    const rawB64 = String(body?.image ?? '').replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').trim();
    if (!rawB64) {
      return { status: 400, payload: { ok: false, code: 'invalid_image', error: '缺少 image base64 数据' } };
    }
    let buf;
    try {
      buf = Buffer.from(rawB64, 'base64');
    } catch {
      return { status: 400, payload: { ok: false, code: 'invalid_base64', error: '无效的 base64 编码' } };
    }
    if (!buf.length || buf.length > MAX_VISION_IMAGE_BYTES) {
      return { status: 413, payload: { ok: false, code: 'image_too_large', error: '图片体积超出 6MB 限制' } };
    }
    const detectedMime = detectImageMimeFromBytes(buf);
    if (!detectedMime) {
      return { status: 400, payload: { ok: false, code: 'unsupported_format', error: '仅支持 PNG/JPEG/GIF/WebP 图片' } };
    }
    visionRateTimestamps.push(now);

    if (typeof describeImageFn !== 'function') {
      return { status: 200, payload: { ok: false, code: 'vision_unavailable', error: '当前未配置辅助视觉模型' } };
    }
    try {
      const prompt = String(body?.prompt || '简短描述这张微信图片或表情包的主体、情绪和文字，看不清请直说。').slice(0, 400);
      const desc = await describeImageFn({
        base64: buf.toString('base64'),
        mimeType: detectedMime,
        prompt,
        sha256: createHash('sha256').update(buf).digest('hex'),
      });
      const text = String(desc || '').trim().slice(0, 1200);
      if (!text) {
        return { status: 200, payload: { ok: false, code: 'vision_empty_content', error: '视觉模型未返回描述' } };
      }
      return { status: 200, payload: { ok: true, text } };
    } catch (err) {
      return { status: 200, payload: { ok: false, code: 'vision_error', error: String(err?.message ?? err).slice(0, 160) } };
    }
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

    // 5. POST /webhook/wechat（核心入站消息处理与气泡回复）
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
      const body = await readBody();
      const outcome = await processInboundMessage(body, wCfg);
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
      const body = await readBody({ maxBytes: 9_000_000 });
      const outcome = await handleVisionRequest(body);
      sendJson(outcome.payload, outcome.status || 200, { safeError: true });
      return true;
    }

    // 7. 外部桥后台轮询辅助兼容端点（stickers / reminders / care / pat 零报错静默响应）
    const isReadOnlyPoll = req.method === 'GET' && (
      pathname === '/api/care/due'
      || pathname === '/api/care'
      || pathname === '/api/stickers/gate'
      || pathname === '/api/stickers/pending'
      || pathname === '/api/reminders/due'
    );
    const auxAuth = verifyAuth(req, urlObj, {
      allowRecentLoopbackSession: isReadOnlyPoll,
      isLoopback,
    });
    if (!auxAuth.ok) {
      sendJson({ ok: false, error: auxAuth.error }, auxAuth.status || 401);
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/care/due') {
      sendJson({ ok: true, due: false, reason: 'disabled' }, 200);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/care') {
      sendJson({ ok: true, text: '' }, 200);
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/care/sent') {
      await readBody().catch(() => ({}));
      sendJson({ ok: true }, 200);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/stickers/gate') {
      sendJson({ ok: true, enabled: false, generation: 1, jobs: [] }, 200);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/stickers/pending') {
      sendJson({ ok: true, generation: 1, items: [] }, 200);
      return true;
    }
    if (req.method === 'POST' && (pathname === '/api/stickers/claim' || pathname === '/api/stickers/ack' || pathname === '/api/stickers/cancel')) {
      await readBody().catch(() => ({}));
      sendJson({ ok: true, status: 'cancelled' }, 200);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/reminders/due') {
      sendJson({ ok: true, items: [], nextDueAt: 0 }, 200);
      return true;
    }
    if (req.method === 'POST' && (pathname === '/api/reminders/ack' || pathname === '/api/pat/ack')) {
      await readBody().catch(() => ({}));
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

  function getStatus({ consolePort = 3120 } = {}) {
    const wCfg = readWhaleConfig();
    const counts = idStore.counts();
    const activePort = (wCfg.dedicatedPort >= 1024 && runtimeState.dedicatedServerListening)
      ? wCfg.dedicatedPort
      : (Number(consolePort) || 3120);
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
      pendingContactsRefresh: Boolean(runtimeState.pendingContactsRefresh),
      mappedGroups: counts.groups,
      mappedFriends: counts.friends,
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
        log(`[whale-wechat] ⚠️ 专属监听端口 ${targetHost}:${targetPort} 启动失败: ${runtimeState.dedicatedServerError}`);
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
    isWhaleProtocolPath,
    readConfig: readWhaleConfig,
    isOnline,
    hasMappedContacts: () => idStore.counts().total > 0,
    listGroups: () => idStore.listGroups(),
    listFriends: () => idStore.listFriends(),
    getStatus,
    requestContactsRefresh,
    handleHttpRequest,
    handleDedicatedHttpRequest,
    syncDedicatedServer,
    stopDedicatedServer,
  };
}
