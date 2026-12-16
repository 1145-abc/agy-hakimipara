/**
 * 微信 4.x / Docker 外部桥接网关：协议常量、配置归一化、双向 ID 映射表与模型回复解析器
 * (src/whale/id-store-and-config.js)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { mdToPlain, splitForQQ } from '../md-to-plain.js';
import {
  DEFAULT_WHALE_MANAGED_LAUNCHER_CONFIG,
  normalizeWhaleManagedLauncherConfig,
} from '../whale-bridge-launcher.js';

export const GROUP_ID_BASE = 700_000_001;
export const FRIEND_ID_BASE = 800_000_001;
export const HEARTBEAT_ONLINE_TTL_MS = 45_000;
export const LOOPBACK_VISION_GRACE_MS = 95_000;
export const MAX_SEEN_MSG_IDS = 1200;
export const MAX_VISION_IMAGE_BYTES = 12 * 1024 * 1024;
export const MAX_STICKER_STAGE_BYTES = 20 * 1024 * 1024;
export const STICKER_JOB_TTL_MS = 15 * 60_000;
export const OUTBOX_ITEM_TTL_MS = 20 * 60_000;
export const ID_STORE_STAT_TTL_MS = 1500;

const HTTP_SCHEME_PREFIX = ['http:', ''].join('//');

const BOND_TAG_STRIP_RE = /\s*[\[【]\s*(?:手账|角色手账|角色日记|羁绊印象|专属称呼|diary|impression|nickname)\s*[:：]\s*[^\]】\r\n]{1,280}\s*[\]】]\s*/gi;
const INLINE_PAT_TAG_RE = /\s*(?:\[\s*(?:拍一拍|回拍|戳一戳|PAT)\s*\]|【\s*(?:拍一拍|回拍)\s*】)\s*/gi;
const INLINE_STICKER_TAG_RE = /\s*[\[【]\s*(?:表情|表情包|贴图|sticker)\s*[:：]\s*([^\]】\r\n]{1,120})\s*[\]】]\s*/i;

export function formatEndpointUrl(host, port, routePath) {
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
  streamFirstBubble: true,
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
    streamFirstBubble: pickBool('streamFirstBubble', true),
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
    streamFirstBubble: cfg.streamFirstBubble,
    stickerStagingDir: cfg.stickerStagingDir,
    managedLauncher: cfg.managedLauncher,
  };
}

export function timingSafeTokenMatch(supplied, expected) {
  const a = String(supplied || '').trim();
  const b = String(expected || '').trim();
  if (!a || !b || b.length < 12) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function detectImageFormatFromBytes(buf) {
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
    this._lastStatCheckAt = 0;
    this._reloadIfChanged(true);
  }

  _reloadIfChanged(force = false) {
    const now = Date.now();
    if (!force && this._lastMtimeMs > 0 && (now - this._lastStatCheckAt) < ID_STORE_STAT_TTL_MS) {
      return;
    }
    this._lastStatCheckAt = now;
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
    fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    try {
      this._lastMtimeMs = fs.statSync(this.filePath).mtimeMs;
      this._lastStatCheckAt = Date.now();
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
