/**
 * 微信 4.x / Docker 外部桥接协议兼容网关 + Phase 2 全功能出站与托管启动器集成
 * (src/whale-wechat-adapter.js)
 *
 * 净室（Clean-Room）独立实现，零第三方依赖、零外部代码复制：
 * - 配置与 ID 映射层：`./whale/id-store-and-config.js`
 * - Phase 2 出站队列与隔离群成员虚拟 OneBot 传输层：`./whale/outbox-and-transport.js`
 * - 入站同步/流式首泡推理、并发/直通多模态视觉、0-Token 海豹 TRPG + 短局桌游路由与专属隔离端口：本文件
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
import { truncateText } from './md-to-plain.js';
import {
  expandRoleMacros,
  extractRoleMetadata,
  selectRoleText,
  synthesizeFallbackRoleAnchor,
} from './role-card.js';
import { SENSITIVE_RE } from './sensitive.js';
import { handleTrpgCommand } from './trpg-dice.js';
import { executeHostLookupAsync, parseV2FastEnvelope } from './v2-hybrid-speedup.js';
import { isExternalChatBackendMode } from './external-chat-backend.js';
import { lookupMemeOnline } from './web-search.js';
import { createWhaleBridgeLauncher } from './whale-bridge-launcher.js';
import {
  DEFAULT_WHALE_WEBHOOK_CONFIG,
  HEARTBEAT_ONLINE_TTL_MS,
  LOOPBACK_VISION_GRACE_MS,
  MAX_SEEN_MSG_IDS,
  MAX_VISION_IMAGE_BYTES,
  WHALE_PROTOCOL_EXACT_PATHS,
  WhaleWeChatIdStore,
  detectImageFormatFromBytes,
  formatEndpointUrl,
  generateWhaleInboundToken,
  isAllowedDockerBridgeHostHeader,
  isWhaleProtocolPath,
  maskWhaleWebhookConfig,
  normalizeWhaleWebhookConfig,
  parseWhaleModelReply,
  timingSafeTokenMatch,
} from './whale/id-store-and-config.js';
import { createWhaleOutboxAndTransport } from './whale/outbox-and-transport.js';

export {
  WHALE_PROTOCOL_EXACT_PATHS,
  isWhaleProtocolPath,
  isAllowedDockerBridgeHostHeader,
  DEFAULT_WHALE_WEBHOOK_CONFIG,
  generateWhaleInboundToken,
  normalizeWhaleWebhookConfig,
  maskWhaleWebhookConfig,
  WhaleWeChatIdStore,
  parseWhaleModelReply,
};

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
  semanticAux = null,
  reminderStore = null,
  trpgStore = null,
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
  canDirectInlineImagesFn = null,
  stageInboundImageFn = null,
  resolveStickerBufferFn = null,
  getPromptStickersSummaryFn = null,
  querySlangFn = null,
  webLookupFn = null,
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

  const {
    stickerJobs,
    textOutboxQueue,
    careOutboxQueue,
    bridgeActionQueue,
    noteObservedGroupMember,
    unlinkQuietly,
    toPublicStickerJob,
    enqueueStickerOrImageBuffer,
    enqueueAsyncTextMessage,
    enqueueProactiveCare,
    enqueuePatAction,
    enqueueFileSend,
    findOutboxMatchedRecord,
    handleOutboxHttpRoutes,
    virtualOneBotTransport,
  } = createWhaleOutboxAndTransport({
    idStore,
    launcher,
    runtimeState,
    getCfg,
    readWhaleConfig,
    getDshReady,
    getSocialV2State,
    reminderStore,
    isOnline,
    verifyAuth,
    recordConversationHistory,
    log,
  });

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

  function isCandidateAllowedByWhitelist(kind, candidates, cfg) {
    for (const raw of candidates) {
      const cand = String(raw || '').trim();
      if (!cand) continue;
      if (allowed(kind, cand, cfg, 'wechat')) return true;
    }
    return false;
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

    // Bug 2 修复：/reset（含 /new）真实中止在途推理、旋转底层 AI 会话并清空近期对话缓存
    if (/^\/(?:reset|new)\s*$/i.test(trimmed)) {
      const turnSessionId = `whale-wx:${sessionKey}`;
      const api = getApi();
      try { Promise.resolve(api?.stopSessionWork?.(turnSessionId)).catch(() => {}); } catch {}
      let rotated = false;
      try { rotated = Boolean(api?.rotateSessionConversation?.(turnSessionId, 'manual_reset')); } catch {}
      genericWakeCounter.delete(turnSessionId);
      learnerCollectors.delete(turnSessionId);
      const st = typeof getSocialV2State === 'function' ? getSocialV2State(sessionKey) : null;
      if (st) {
        if (Array.isArray(st.recentMessages)) st.recentMessages.length = 0;
        if (Array.isArray(st.unread)) st.unread.length = 0;
        try { saveSocialV2State({ key: sessionKey }); } catch {}
      }
      const reply = `已重置当前微信会话的 AI 上下文与近期对话记忆${rotated ? '（底层会话已换新）' : ''}。`;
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
            const rawPrefix = fullText.slice(0, delimIdx);
            const firstRaw = rawPrefix.trim();
            if (!firstRaw) return;
            const acceptedBubble = onFirstBubble(firstRaw);
            if (acceptedBubble) {
              earlyResolved = true;
              resolveEarly?.({ text: acceptedBubble, rawPrefix });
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
          earlyPromise.then((first) => ({ kind: 'early', first })),
        ]);
        if (winner.kind === 'early') {
          needStop = false;
          return {
            ok: true,
            earlyFirstBubble: winner.first.text,
            earlyRawPrefix: winner.first.rawPrefix,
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

    if (isGroup) {
      noteObservedGroupMember(groupNumId, senderNumId, senderName);
    }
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
      || isCandidateAllowedByWhitelist(
        isGroup ? 'group' : 'private',
        [
          String(targetNumId),
          activeChatRecord?.wxid,
          activeChatRecord?.key,
          activeChatRecord?.wechatId,
          rawChatId,
        ],
        cfg,
      );
    if (!isWhitelisted) {
      return { status: 200, payload: { ok: true, action: 'ignore', reply: '', bubbles: [], reason: 'not_in_whitelist' } };
    }

    // ── 微信 4.x 0-Token 海豹（SealDice）跑团指令与短局桌游双端同权路由 ─────────
    const explicitAtSelf = Boolean(body.at_me === true || body.atMe === true);
    if (trpgStore?.logs?.getActiveLog?.(sessionKey) && !/^[.。]\s*log\b/i.test(effectiveText)) {
      try {
        trpgStore.logs.appendLine(sessionKey, {
          senderName: isOwnerPrivate ? '主人' : senderName,
          userId: String(senderNumId),
          text: effectiveText,
          isSelf: false,
        });
      } catch {}
    }

    if (trpgStore && (effectiveText.startsWith('.') || effectiveText.startsWith('。') || (explicitAtSelf && /[.。]/.test(effectiveText)))) {
      const trpgRes = handleTrpgCommand({
        text: effectiveText,
        sessionKey,
        userId: String(senderNumId),
        senderName,
        store: trpgStore,
        config: cfg.socialV2?.trpg,
        explicitAtSelf,
        isOwner: isOwnerSpeaker,
      });
      if (trpgRes?.handled) {
        recordConversationHistory({
          sessionKey,
          isGroup,
          groupNumId,
          senderNumId,
          senderName: isOwnerPrivate ? '主人' : senderName,
          text: effectiveText,
          isOwner: isOwnerSpeaker,
          isDirectToBot: true,
          isSelf: false,
        });
        if (trpgRes.privateReply && isGroup) {
          try { enqueueAsyncTextMessage({ target: senderUpsert.record, text: trpgRes.privateReply }); } catch {}
        }
        const pubText = String(trpgRes.publicReply || '').trim();
        if (pubText) {
          recordConversationHistory({
            sessionKey,
            isGroup,
            groupNumId,
            senderNumId: 'self',
            senderName: cfg.wechat?.selfName || '我',
            text: pubText,
            isOwner: false,
            isDirectToBot: false,
            isSelf: true,
          });
          if (trpgStore?.logs?.getActiveLog?.(sessionKey) && !/^[.。]\s*log\b/i.test(effectiveText)) {
            try {
              trpgStore.logs.appendLine(sessionKey, {
                senderName: cfg.wechat?.selfName || '骰娘',
                userId: 'self',
                text: pubText,
                isSelf: true,
              });
            } catch {}
          }
          runtimeState.totalReplied += 1;
        }
        if (msgId) rememberMsgId(msgId);
        return {
          status: 200,
          payload: {
            ok: true,
            action: pubText ? 'reply' : 'ignore',
            reply: pubText,
            bubbles: pubText ? [pubText] : [],
            commandType: 'trpg',
          },
        };
      }
    }

    let tabletopAiDirective = '';
    if (trpgStore?.tabletop) {
      const ttRes = trpgStore.tabletop.handleIncomingMessage({
        text: effectiveText,
        sessionKey,
        kind: isGroup ? 'group' : 'private',
        userId: String(senderNumId),
        senderName,
        isOwner: isOwnerSpeaker,
        config: cfg.socialV2?.tabletop,
        aiHostAvailable: Boolean(getDshReady() && cfg.socialV2?.tabletop?.aiHost !== false),
      });
      if (ttRes?.handled) {
        if (Array.isArray(ttRes.privateReplies) && ttRes.privateReplies.length > 0) {
          for (const pr of ttRes.privateReplies) {
            if (!pr?.userId || !pr?.text) continue;
            if (!isGroup && String(pr.userId) === String(senderNumId) && ttRes.targetSessionKey && ttRes.targetSessionKey !== sessionKey) {
              continue;
            }
            try {
              enqueueAsyncTextMessage({
                target: `wechat:private:${pr.userId}`,
                text: pr.text,
              });
            } catch {}
          }
        }
        if (ttRes.targetSessionKey && ttRes.targetSessionKey !== sessionKey && ttRes.publicReply) {
          try {
            enqueueAsyncTextMessage({
              target: ttRes.targetSessionKey,
              text: ttRes.publicReply,
            });
          } catch {}
          const dmAck = Array.isArray(ttRes.privateReplies)
            ? ttRes.privateReplies.find((p) => String(p?.userId) === String(senderNumId))?.text || ''
            : '';
          if (msgId) rememberMsgId(msgId);
          if (dmAck) runtimeState.totalReplied += 1;
          return {
            status: 200,
            payload: {
              ok: true,
              action: dmAck ? 'reply' : 'ignore',
              reply: dmAck,
              bubbles: dmAck ? [dmAck] : [],
              commandType: 'tabletop',
            },
          };
        }
        if (ttRes.aiHostDirective) {
          tabletopAiDirective = String(ttRes.aiHostDirective);
        } else {
          recordConversationHistory({
            sessionKey,
            isGroup,
            groupNumId,
            senderNumId,
            senderName: isOwnerPrivate ? '主人' : senderName,
            text: effectiveText,
            isOwner: isOwnerSpeaker,
            isDirectToBot: true,
            isSelf: false,
          });
          const pubText = String(ttRes.publicReply || '').trim();
          if (pubText) {
            recordConversationHistory({
              sessionKey,
              isGroup,
              groupNumId,
              senderNumId: 'self',
              senderName: cfg.wechat?.selfName || '我',
              text: pubText,
              isOwner: false,
              isDirectToBot: false,
              isSelf: true,
            });
            runtimeState.totalReplied += 1;
          }
          if (msgId) rememberMsgId(msgId);
          return {
            status: 200,
            payload: {
              ok: true,
              action: pubText ? 'reply' : 'ignore',
              reply: pubText,
              bubbles: pubText ? [pubText] : [],
              commandType: 'tabletop',
            },
          };
        }
      }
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
      || Boolean(tabletopAiDirective)
      || explicitAtSelf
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
      if (!ignoreReason && silenceJudge) {
        const liveCfg = typeof getCfg === 'function' ? getCfg() : {};
        const sjDriver = liveCfg?.socialV2?.silenceJudge?.judgeDriver || 'hybrid';
        const useLlmSj = Boolean(
          sjDriver !== 'rule-only'
          && liveCfg?.semanticAux?.enabled
          && (liveCfg?.semanticAux?.llmSilenceJudgeEnabled || sjDriver === 'llm-all')
          && typeof semanticAux?.judgeSilenceWithLlm === 'function'
        );
        const sj = typeof silenceJudge.evaluateAsync === 'function'
          ? await silenceJudge.evaluateAsync({
              backgroundShadow: true,
              key: sessionKey,
              reason: 'wechat_free_chat',
              text: effectiveText,
              isDirect: false,
              llmJudge: useLlmSj ? (args) => semanticAux.judgeSilenceWithLlm(args) : null,
            })
          : silenceJudge.evaluate?.({ key: sessionKey, reason: 'wechat_free_chat', text: effectiveText, isDirect: false });
        if (sj?.blocked || sj?.shouldSilence) {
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

    // Speedup 2：外部多模态 API 后端支持单回合直通内联图片（零额外 describeImageFn 回合），其余通道采用 Promise.all 真并发识图
    let promptUserText = effectiveText;
    if (inboundImages.length > 0) {
      const useDirectMultimodal = typeof canDirectInlineImagesFn === 'function'
        && typeof stageInboundImageFn === 'function'
        && Boolean(canDirectInlineImagesFn());
      if (useDirectMultimodal) {
        const stagedNames = (await Promise.all(
          inboundImages.map(async (img) => {
            try {
              const sha = createHash('sha256').update(img.buf).digest('hex');
              const fp = await stageInboundImageFn({ buf: img.buf, mimeType: img.fmt.mime, sha256: sha });
              return fp ? path.basename(fp) : '';
            } catch {
              return '';
            }
          }),
        )).filter(Boolean);
        if (stagedNames.length > 0) {
          const inlineTag = `[已内联微信图片画面: ${stagedNames.join(', ')}]`;
          promptUserText = (!rawText || /^\[(?:图片|动画表情|表情)\]$/.test(rawText))
            ? inlineTag
            : `${rawText} ${inlineTag}`;
          effectiveText = (!rawText || /^\[(?:图片|动画表情|表情)\]$/.test(rawText))
            ? '[图片]'
            : `${rawText} [图片]`;
        }
      } else if (typeof describeImageFn === 'function') {
        const visionPrompt = rawText && !/^\[(?:图片|动画表情|表情)\]$/.test(rawText)
          ? `用户附带文字「${rawText.slice(0, 120)}」，请客观描述这张微信图片或表情包的主体、情绪与文字细节。`
          : '简短描述这张微信图片或表情包的主体、情绪和文字，看不清请直说。';
        const descs = (await Promise.all(
          inboundImages.map(async (img) => {
            try {
              const desc = await describeImageFn({
                base64: img.buf.toString('base64'),
                mimeType: img.fmt.mime,
                prompt: visionPrompt,
                sha256: createHash('sha256').update(img.buf).digest('hex'),
              });
              return String(desc || '').trim().slice(0, 600);
            } catch {
              return '';
            }
          }),
        )).filter(Boolean);
        if (descs.length > 0) {
          const visionBlock = descs.map((d, idx) => (descs.length > 1 ? `[图片${idx + 1}: ${d}]` : `[图片: ${d}]`)).join(' ');
          effectiveText = (!rawText || /^\[(?:图片|动画表情|表情)\]$/.test(rawText))
            ? visionBlock
            : `${rawText} ${visionBlock}`;
          promptUserText = effectiveText;
        }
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

    const maybeSettleTabletopSoup = (replyStr) => {
      if (tabletopAiDirective && trpgStore?.tabletop && String(replyStr || '').includes('【汤底揭晓】')) {
        try {
          const settled = trpgStore.tabletop.settleSolvedSoup?.(sessionKey);
          if (settled?.closingNotice) {
            enqueueAsyncTextMessage({ target: activeChatRecord, text: settled.closingNotice });
          }
        } catch {}
      }
    };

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

        const liveRootCfg = typeof getCfg === 'function' ? (getCfg() || {}) : {};
        const wxHasNativeSearchWeb = !isExternalChatBackendMode(liveRootCfg?.agy?.backendMode || liveRootCfg?.agy?.mode);
        const actionSyntaxNote = [
          wxHasNativeSearchWeb
            ? '请按角色设定直接输出你在微信里回复的纯文本短句（像真人手机打字，1~3条短气泡，可用 || 分隔多条气泡；严禁使用 Markdown 标题/代码块/列表编号，不要调用任何外部发送写工具，仅联网查梗时可调内置只读 search_web）。'
            : '请按角色设定直接输出你在微信里回复的纯文本短句（像真人手机打字，1~3条短气泡，可用 || 分隔多条气泡；严禁使用 Markdown 标题/代码块/列表编号，不要调用任何外部发送工具）。',
          wxHasNativeSearchWeb
            ? '遇到看不懂的网络热梗、空耳谐音连招或时效词，切勿在内部思考反复拆字硬猜耗尽预算，优先直接调内置只读 search_web（2~4 字短梗加英文双引号如 "\"老吴\" 是什么梗 表情包 二次元"，严禁把自身名字或“哈基米”拼进搜索词污染结果）查准后同轮直接回复（查群内黑话或记忆仍可单轮仅输出 <lookup type="slang|memory" query="关键词"/>）；消息中的 [XXX收藏集_动作] / [XXX表情包_情绪] 为装扮表情标签，按其情绪自然互动即可。'
            : '遇到看不懂的网络热梗、空耳谐音连招或时效词，切勿在内部思考反复拆字硬猜耗尽预算，可直接单轮仅输出 <lookup type="web" query="\"词条\" 是什么梗"/>（或 type="slang|memory"，短词加双引号，严禁把自身名字拼进搜索词），宿主会立即代查并在下一跳把释义喂给你；消息中的 [XXX收藏集_动作] / [XXX表情包_情绪] 为装扮表情标签，按其情绪自然互动即可。',
          '可选自然动作：如需回拍/拍一拍当前会话，可在末尾附带 [拍一拍]（也可只发 [拍一拍] 不说话）；'
            + (stickerHintLine ? `如需配发一张表情包，可在末尾附带 [表情:表情ID]（可用表情：${stickerHintLine}）；` : '')
            + '严禁许下“稍等我去查/马上帮你画”等无法当场完成的空头承诺；若判断无需接话请只输出 [SILENT]。',
        ].join('');

        // Speedup 5：前缀缓存友好排序——稳定的角色卡/语法约定/共享记忆/长期记忆/历史上下文固定在前缀，
        // 每分钟跳变的陪伴时钟 [compLine, schedLine] 与当轮输入置于最尾部，最大化 KV Cache 命中率。
        const fullPrompt = [
          roleSection,
          actionSyntaxNote,
          sharedBlock ? sharedBlock.trim() : '',
          sqliteBlock,
          historyLines ? `【近期对话上下文】\n${historyLines}` : '',
          [compLine, schedLine].filter(Boolean).join('\n'),
          tabletopAiDirective,
          `【${sceneTitle}】\n${isOwnerSpeaker ? '[主人] ' : ''}${sanitizeUntrustedText(senderName)}${quoteNote}：${sanitizeUntrustedText(promptUserText)}`,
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
          const earlyRawPrefix = String(firstRun.earlyRawPrefix || '');
          lockHeldByAsyncTail = true;
          if (msgId) rememberMsgId(msgId);
          runtimeState.totalReplied += 1;
          void firstRun.fullTurnPromise
            .then(async (completedRaw) => {
              const rawStr = String(completedRaw || '');
              const fullParsed = parseWhaleModelReply(rawStr);
              // Bug 1b 修复：优先按首泡流式消费的原始前缀与 `||` 分隔符精确截取未消费尾部，
              // 彻底杜绝因末尾手账/表情/拍一拍标签剥离或 splitForQQ 断句导致首泡被重复入队发送。
              let tailBubbles = [];
              let slicedByDelimiter = false;
              if (earlyRawPrefix && rawStr.startsWith(earlyRawPrefix)) {
                const afterPrefix = rawStr.slice(earlyRawPrefix.length);
                const delimMatch = /^\s*\|\|([\s\S]*)$/.exec(afterPrefix);
                if (delimMatch) {
                  slicedByDelimiter = true;
                  const tailParsed = parseWhaleModelReply(delimMatch[1]);
                  tailBubbles = tailParsed.bubbles
                    .map((b) => redactKnownTokensOnly(b).trim())
                    .filter((b) => Boolean(b && !isTextSensitive(b)));
                }
              }
              if (!slicedByDelimiter) {
                const allSafe = fullParsed.bubbles.map((b) => redactKnownTokensOnly(b).trim()).filter(Boolean);
                let skippedFirst = false;
                for (let i = 0; i < allSafe.length; i += 1) {
                  const cur = allSafe[i];
                  if (!skippedFirst && (cur === earlyBubble || cur.startsWith(earlyBubble) || earlyBubble.startsWith(cur))) {
                    skippedFirst = true;
                    const rem = cur.length > earlyBubble.length && cur.startsWith(earlyBubble)
                      ? cur.slice(earlyBubble.length).trim()
                      : '';
                    if (rem && !isTextSensitive(rem)) tailBubbles.push(rem);
                    continue;
                  }
                  if (!isTextSensitive(cur)) tailBubbles.push(cur);
                }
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
                  sqliteMemory.applyRoleBondTagsForSession?.(sessionKey, rawStr, { roleName: activeRoleName, userId: String(senderNumId), peerName: userLabel, ownerInterop });
                } catch {}
              }
              const joinedAllText = [earlyBubble, ...tailBubbles].join('\n');
              maybeSettleTabletopSoup(joinedAllText);
              const summaryParts = [joinedAllText, tailSticker ? `[表情包:${fullParsed.stickerRef}]` : '', fullParsed.pat ? '[拍一拍]' : ''].filter(Boolean).join(' ');
              recordConversationHistory({ sessionKey, isGroup, groupNumId, senderNumId: 'self', senderName: cfg.wechat?.selfName || '我', text: summaryParts, isOwner: false, isDirectToBot: false, isSelf: true });
              if (trpgStore?.logs?.getActiveLog?.(sessionKey)) {
                try {
                  trpgStore.logs.appendLine(sessionKey, {
                    senderName: cfg.wechat?.selfName || '我',
                    userId: 'self',
                    text: summaryParts,
                    isSelf: true,
                  });
                } catch {}
              }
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

        const wxLookupEnv = parseV2FastEnvelope(rawReply);
        if (wxLookupEnv?.kind === 'lookup') {
          const effWebLookupFn = typeof webLookupFn === 'function'
            ? webLookupFn
            : (q, opts) => lookupMemeOnline(q, { ...opts, root: path.resolve(stateDir, '..'), selfNames: [wCfg.selfName, liveRootCfg?.wechat?.selfName, liveRootCfg?.workspaceTitle].filter(Boolean) });
          const lkp = await executeHostLookupAsync({
            lookupEnv: wxLookupEnv,
            key: sessionKey,
            sqliteMemory,
            querySlangFn,
            webLookupFn: effWebLookupFn,
            onlineSlangFallback: cfg.slang?.onlineLookup !== false,
            sanitize: sanitizeUntrustedText,
          });
          log(`[whale-wechat] 🔍 微信 4.x 原位代查 <lookup type="${lkp.lookupType}" query="${lkp.query}"/> (${sessionKey}, 来源=${lkp.source || 'local'}, 命中 ${lkp.hitCount} 条)`);
          const wxLookupPrompt = [
            `<lookup-result type="${lkp.lookupType}" query="${String(lkp.query || '').replace(/"/g, "'")}" hits="${lkp.hitCount}" source="${lkp.source || 'local'}">`,
            lkp.bodyText,
            '</lookup-result>',
            '以上为宿主为你实时检索到的梗/记忆参考（严禁再次输出 <lookup/> 或任何 XML 标签，不要贴网址）。请立即按角色设定直接输出你在微信里回复的纯文本短句（可用 || 分隔多条短气泡，无需接话只输出 [SILENT]）：',
          ].join('\n');
          const hop2Run = await runSingleLearnerPrompt(
            api,
            turnSessionId,
            wxLookupPrompt,
            Math.min(45_000, wCfg.replyTimeoutMs || 60_000),
            `[微信4.x·查梗续写] ${lkp.query || senderName}`,
          ).catch(() => null);
          if (hop2Run?.ok && hop2Run.rawReply.trim()) {
            rawReply = hop2Run.rawReply;
          }
        }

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
        const joinedSafeText = hasTextBubbles ? safeBubbles.join('\n') : '';
        if (joinedSafeText) maybeSettleTabletopSoup(joinedSafeText);
        const historySummary = [
          joinedSafeText,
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
          if (trpgStore?.logs?.getActiveLog?.(sessionKey)) {
            try {
              trpgStore.logs.appendLine(sessionKey, {
                senderName: cfg.wechat?.selfName || '我',
                userId: 'self',
                text: historySummary,
                isSelf: true,
              });
            } catch {}
          }
          if (isOwnerPrivate && typeof onOwnerCrossChannelBubble === 'function') {
            try { onOwnerCrossChannelBubble(sessionKey, 'out', historySummary); } catch {}
          }
        }
        if (msgId) rememberMsgId(msgId);
        runtimeState.totalReplied += 1;
        if (wantPat) runtimeState.totalPatsSent += 1;
        appendActivity(`[微信4.x] ${chatTitle} · ${senderName} -> ${historySummary.slice(0, 50)}`);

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

        const finalReply = hasTextBubbles ? joinedSafeText : '[表情]';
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

  async function handleHttpRequest(req, _res, urlObj, { readBody, sendJson, isLoopback = false }) {
    const pathname = String(urlObj?.pathname || '').replace(/\/+$/, '') || '/';
    if (!isWhaleProtocolPath(pathname)) return false;

    const wCfg = readWhaleConfig();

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

    // Bug 3b 修复：/api/wechat/send-permission 同时核验映射数字 ID 与原始 wxid/微信号白名单条目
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
        rec = findOutboxMatchedRecord(needleSet);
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
        allowSend = isCandidateAllowedByWhitelist(
          effectiveIsGroup ? 'group' : 'private',
          [
            rec.id != null ? String(rec.id) : '',
            rec.wxid,
            rec.key,
            rec.wechatId,
            rawId,
          ],
          cfg,
        );
        reason = allowSend ? 'whitelisted' : 'not_in_whitelist';
      } else {
        allowSend = isCandidateAllowedByWhitelist(
          effectiveIsGroup ? 'group' : 'private',
          [rawId, rawName],
          cfg,
        );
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

    return handleOutboxHttpRoutes(req, urlObj, pathname, wCfg, { readBody, sendJson, isLoopback });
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
