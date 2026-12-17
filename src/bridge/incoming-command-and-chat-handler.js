import { noteSimpleQuestion } from './simple-question-budget.js';
import { loadMonitor } from '../load-monitor.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { applyVoiceTranscripts, observeSmartChimeIncoming } from '../group-enhancements.js';
import { isPrivateSessionKey } from '../platform-key.js';
import { handleTrpgCommand } from '../trpg-dice.js';
import {
  buildFactCheckDirective,
  detectFactCheckTrigger,
  isDebunkVerdict,
} from '../fact-check.js';
import { extractForwardIds } from '../forward.js';
import {
  parseIncomingMessageSegments,
  segmentsToText as defaultSegmentsToText,
} from './bootstrap-fs-and-lock.js';

// 同一条入站消息共用起点；批量 @、整群回退及引用内的 @ 不追加等待窗口。
// 即使底层 WS 切换 HTTP 或第三方适配器忽略 timeoutMs，入站队列也能按时恢复。
const NAME_BUDGET_MS = 120;
const QUOTE_BUDGET_MS = 280;

async function readBefore(stage, deadline, current, commits, read) {
  const started = performance.now();
  const remaining = deadline - Date.now();
  if (remaining <= 0 || !current()) return null;
  let timer;
  let closed = false;
  const expired = new Promise(resolve => { timer = setTimeout(() => resolve(null), remaining); });
  const active = () => !closed && Date.now() < deadline && current();
  const effects = [];
  try {
    const value = await Promise.race([read({ active, deadline, expired, effects }), expired]);
    if (!active()) return null;
    commits.push(...effects);
    return value;
  } finally {
    closed = true;
    clearTimeout(timer);
    loadMonitor.sample(stage, performance.now() - started);
  }
}

export function createIncomingCommandAndChatHandler({
  sessionRegistry = null,
  ROOT,
  MAX_MEDIA_COUNT,
  MAX_MEDIA_STORE_PER_KEY,
  DSH_CONTROL_TIMEOUT_MS,
  SILENT_MARKER,
  DIRECTION_HINT,
  SPACE_SPLIT_HINT,
  getCfg,
  getState,
  getApi,
  getBot,
  getWechatBot,
  getDshReady,
  getCurrentMode,
  getSelfUserId,
  getSelfDisplayName,
  wechatHealth,
  sessionTransportMap,
  qqEntityIds,
  wechatEntityIds,
  messageMediaStore,
  seenForwardIds,
  modelAppliedSessions,
  reverse,
  collectors,
  sendToolSucceededSessions,
  pendingSendToolCalls,
  v2TurnStartAt,
  turnLeaseNoted,
  toolCallNames,
  pending,
  queued,
  queuedHintAt,
  sessionPromises,
  selfRefShownSessions,
  pendingWakeKeys,
  wakeConfigUpdatedKeys,
  markReadCalledKeys,
  wakeConfigMissCount,
  slangWindows,
  slangExtractionCooldowns,
  slangSubmitTimes,
  getSocial,
  getSocialV2,
  bumpSessionEpoch,
  agyDailySchedule,
  ncmTogether,
  extensionManager,
  remoteTaskRunner,
  joinRequestManager,
  trpgStore,
  repeatChain,
  factCheckStore,
  factCheckAutoCooldown,
  pendingFactCheckPrevCooldown,
  pendingFactCheckByKey,
  silenceJudge,
  semanticAux,
  convKey,
  matchesPlatformScopedList,
  modeAllowed,
  allowed,
  ignoredSender,
  isOwnerUser = null,
  handleAdminModelCommand = null,
  isSessionAllowedInCurrentMode,
  resolveGroupMemberName,
  resolveReplyInfo,
  segmentsToText,
  extractMediaFromSegments,
  isQuoteTargetSelf,
  transcribeIncomingVoiceSegments,
  fetchOneBotAvBuffer,
  detectAudioFormat,
  readRoleState,
  writeRoleState,
  resolveSessionRole,
  sanitizeRoleName,
  currentRoleHint,
  handlePendingAnswer,
  cancelPendingEntry,
  forgetDeliveryCursor,
  drainPromptQueue,
  cancelSocialTimers,
  clearSocialV2Timers,
  disarmPendingWakeLease,
  forgetAgentToken,
  saveSocialV2State,
  saveState,
  withTimeout,
  sendToQQ,
  lastSendSucceeded,
  recordSentMessagesV2,
  appendSocialV2Message,
  resolveSessionWakeOverrideV2,
  readThroughSeqV2,
  acknowledgeMessagesV2,
  evaluateWakeTriggerV2,
  isDirectedWakeReason,
  extendPendingMessageMergeV2,
  feedSlangWindow,
  sanitizeDisplayName,
  sanitizeUntrustedText,
  mediaHintFor,
  isGroupMutedNow,
  hasAtAllWithoutExplicitSelf,
  isSocialEnabled,
  appendRecentMessage,
  socialState,
  appendSummary,
  triggerActiveDurationExit,
  scheduleSocialReply,
  isDirectAddress,
  enterActive,
  buildContextBlock,
  deliverPrompt,
  sendQueueHintOnce,
  appendSocialV2Poke,
  getSocialV2State,
  scheduleWakeV2,
  warmIncomingMediaForWake = null,
  isPokeBlockedByOverride,
  ownerContext = null,
  appendActivity,
  log,
}) {
  // Reserve after authorization, before the first asynchronous lookup. A skipped
  // middle event must not release a successor ahead of its predecessor.
  const intake = new Map();
  trpgStore?.tabletop?.setTimeoutNotifier?.(async ({ sessionKey, publicReply, reason }) => {
    if (!sessionKey || !publicReply) return;
    try {
      await sendToQQ(sessionKey, publicReply, { ai: false });
      if (getCurrentMode() === 'reserved2') {
        recordSentMessagesV2(sessionKey, [publicReply], { skipTrpgLog: true });
      }
      appendActivity(`${sessionKey} [tabletop] ${reason === 'idle_timeout' ? '15分钟无操作自动散桌' : '桌游通知'}：${publicReply.slice(0, 60)}`);
    } catch {}
  });
  function reserve(ticket, key, event) {
    let lane = intake.get(key);
    if (!lane) {
      lane = { tail: null, pending: new Set(), waiting: 0 };
      intake.set(key, lane);
    }
    ticket.id = String(event.message_id ?? event.msg_id ?? '');
    ticket.previous = lane.tail;
    ticket.lane = lane;
    lane.pending.add(ticket);
    loadMonitor.change('intake', 1);
    let resolve;
    const done = new Promise(r => { resolve = r; });
    lane.tail = ticket.previous ? Promise.all([ticket.previous, done]).then(() => {}) : done;
    ticket.release = () => {
      if (!lane.pending.has(ticket)) return;
      resolve();
      lane.pending.delete(ticket);
      if (ticket.waiting) lane.waiting--;
      const next = lane.pending.values().next().value;
      if (lane.waiting && next && !next.waiting && !next.dispatching) {
        next.textWaiting = true;
        next.pressure?.abort();
      }
      loadMonitor.change('intake', -1);
      if (!lane.pending.size) intake.delete(key);
    };
  }

  function recallIncoming(event) {
    const group = event.group_id ?? event.groupId;
    const key = convKey(group != null ? 'group' : 'private', String(group ?? event.user_id),
      event._channel === 'wechat' ? 'wechat' : 'qq');
    for (const ticket of intake.get(key)?.pending ?? []) {
      const recalled = String(event.message_id);
      if (ticket.quotes?.has(recalled) && !ticket.dispatching) {
        ticket.quotes.delete(recalled);
        // 引用正文已拼入待提交消息时，宁可放弃该条也不能提交撤回的媒体和转发权限。
        if (ticket.resolvedQuotes.has(recalled)) ticket.staleQuote = true;
      }
      if (!ticket.id || ticket.id !== recalled) continue;
      ticket.recalled = true;
      if (!ticket.dispatching) ticket.release();
    }
  }

  async function preprocessIncomingMessage(kind, id, event, cfg, ticket = null) {
    const incomingChannel = event?._channel === 'wechat' ? 'wechat' : 'qq';
    const key = convKey(kind, id, incomingChannel);
    sessionTransportMap.set(key, incomingChannel);
    if (incomingChannel === 'wechat') {
      if (kind === 'group') wechatEntityIds.groups.add(String(id));
      else wechatEntityIds.friends.add(String(id));
    } else {
      if (kind === 'group') qqEntityIds.groups.add(String(id));
      else qqEntityIds.friends.add(String(id));
    }
    const checkOwner = (uid, chan) => (typeof isOwnerUser === 'function'
      ? Boolean(isOwnerUser(uid, chan))
      : (chan === 'qq' && cfg.ownerQQ != null && String(cfg.ownerQQ).trim() !== '' && String(uid ?? '') === String(cfg.ownerQQ).trim()));
    const isOwnerPre = checkOwner(event?.user_id, incomingChannel);
    if (kind === 'private' && !isOwnerPre) {
      const subType = String(event?.sub_type ?? '').trim().toLowerCase();
      const explicitAllowPriv = (cfg.allow?.private ?? cfg.allow?.privates ?? []).map(String);
      if (['group', 'group_self', 'stranger', 'other'].includes(subType) && !matchesPlatformScopedList(explicitAllowPriv, 'private', String(id), incomingChannel)) {
        log(`[guard] 忽略非好友临时会话私聊 ${key} (sub_type=${subType})`);
        return { handled: true };
      }
    }
    const currentMode = getCurrentMode();
    if (!modeAllowed(key, kind, id, cfg, currentMode, incomingChannel)) {
      log(`忽略未授权会话 ${key}（当前模式 ${currentMode}，来自 ${event.user_id}）`);
      return { handled: true };
    }
    if (ignoredSender(event.user_id, cfg)) {
      log(`忽略名单中的发送者消息 ${key}`);
      return { handled: true };
    }
    if (ticket && currentMode === 'reserved2') reserve(ticket, key, event);
    const bounded = ticket?.lane && incomingChannel === 'qq' && cfg.socialV2?.fastPath?.enabled !== false
      && Array.isArray(event.message) && event.message.some(seg => seg?.type === 'at' || seg?.type === 'reply');
    if (bounded && event.message.some(seg => seg?.type === 'reply')) {
      ticket.quotes = new Set(event.message.filter(seg => seg?.type === 'reply').map(seg => String(seg.data?.id)));
      ticket.resolvedQuotes = new Set();
    }
    const start = Date.now();
    const sourceBot = bounded ? getBot?.() : null;
    const epoch = sourceBot?._connectionEpoch;
    const httpEpoch = sourceBot?._httpEpoch;
    const current = () => !ticket?.recalled && !ticket?.staleQuote
      && (!sourceBot || (getBot() === sourceBot && sourceBot._connectionEpoch === epoch && sourceBot._httpEpoch === httpEpoch))
      && isSessionAllowedInCurrentMode(key);
    const commits = [];
    const atPromiseByQq = new Map();
    const resolveAtName = (qq) => {
      if (kind !== 'group') return Promise.resolve(null);
      const qqKey = String(qq ?? '');
      if (atPromiseByQq.has(qqKey)) return atPromiseByQq.get(qqKey);
      const p = (async () => {
        const activeNick = incomingChannel === 'wechat'
          ? (wechatHealth.nickname || cfg.wechat?.selfName || '')
          : getSelfDisplayName();
        const activeSelfId = incomingChannel === 'wechat'
          ? (wechatHealth.selfId || '')
          : getSelfUserId();
        if (activeNick && qqKey === String(event.self_id ?? activeSelfId ?? '')) {
          return activeNick;
        }
        if (!bounded) return resolveGroupMemberName(event.group_id, qq, incomingChannel);
        return readBefore('intakeNameMs', start + NAME_BUDGET_MS, current, commits,
          scope => resolveGroupMemberName(event.group_id, qq, incomingChannel, scope));
      })();
      atPromiseByQq.set(qqKey, p);
      return p;
    };
    const quotedForwardIds = [];
    const quotedMediaList = [];
    const quotedMetaList = [];
    const replyPromiseById = new Map();
    let resolvedReplyInfoCount = 0;
    const lookupLocalRecentReplyInfo = (msgKey) => {
      if (!msgKey || currentMode !== 'reserved2' || typeof getSocialV2State !== 'function') return null;
      const stLocal = getSocialV2State(key);
      const pools = [stLocal?.recentMessages, stLocal?.unread];
      for (const pool of pools) {
        if (!Array.isArray(pool)) continue;
        const hit = pool.findLast((m) => m && !m.recalled && String(m.messageId ?? '') === msgKey);
        if (!hit) continue;
        const cleanText = String(hit.plain || hit.text || '')
          .replace(/\s*\[画面:[^\]]*\]/g, '')
          .trim()
          .slice(0, 200);
        const fallbackUid = hit.userId != null
          ? String(hit.userId)
          : (hit.isSelf && (event.self_id ?? getSelfUserId?.()) != null ? String(event.self_id ?? getSelfUserId()) : null);
        return {
          sender: String(hit.sender || ''),
          text: cleanText,
          userId: fallbackUid,
          forwardIds: Array.isArray(hit.forwardIds) ? [...hit.forwardIds] : [],
          media: Array.isArray(hit.media) ? [...hit.media] : [],
          seq: hit.seq ?? null,
        };
      }
      return null;
    };
    const resolveReply = (messageId) => {
      const msgKey = String(messageId ?? '');
      if (replyPromiseById.has(msgKey)) return replyPromiseById.get(msgKey);
      const p = (async () => {
        let info = current() ? lookupLocalRecentReplyInfo(msgKey) : null;
        const hasCompleteLocalHit = Boolean(info && info.text && info.userId != null);
        if (!hasCompleteLocalHit) {
          const remoteInfo = bounded
            ? await readBefore('intakeQuoteMs', start + QUOTE_BUDGET_MS, () => ticket.quotes.has(msgKey) && current(), commits,
              scope => resolveReplyInfo(kind, id, messageId, event.self_id, incomingChannel, { ...scope, resolveAtName }))
            : await resolveReplyInfo(kind, id, messageId, event.self_id, incomingChannel);
          if (bounded && !ticket.quotes.has(msgKey)) return null;
          if (remoteInfo) info = remoteInfo;
          else if (!info && current()) info = lookupLocalRecentReplyInfo(msgKey);
        } else if (bounded && !ticket.quotes.has(msgKey)) {
          return null;
        }
        if (info && typeof info === 'object') {
          if (bounded) ticket.resolvedQuotes.add(msgKey);
          resolvedReplyInfoCount += 1;
          quotedMetaList.push({
            messageId: msgKey,
            seq: info.seq ?? null,
            sender: String(info.sender || ''),
            text: String(info.text || ''),
            userId: info.userId ?? null,
            forwardIds: Array.isArray(info.forwardIds) ? [...info.forwardIds] : [],
            media: Array.isArray(info.media) ? [...info.media] : [],
          });
        }
        if (info?.forwardIds?.length) {
          for (const fid of info.forwardIds) {
            if (!quotedForwardIds.includes(fid)) quotedForwardIds.push(fid);
          }
        }
        if (info?.media?.length) {
          for (const m of info.media) {
            if (quotedMediaList.length < MAX_MEDIA_COUNT) quotedMediaList.push(m);
          }
        }
        return info;
      })();
      replyPromiseById.set(msgKey, p);
      return p;
    };
    const rawSegments = event.message ?? [];
    const messageRef = String(event.message_id ?? event.msg_id ?? event.message_seq ?? '');
    const directMedia = extractMediaFromSegments(rawSegments).slice(0, MAX_MEDIA_COUNT);
    const autoAsr = cfg.socialV2?.smartChime?.autoAsrEnabled !== false;
    async function transcribe(mediaList, plainContent, textContent) {
      try {
        const started = performance.now();
        const bot = incomingChannel === 'wechat' ? getWechatBot() : getBot();
        const epoch = bot?._connectionEpoch;
        const pressure = ticket?.lane && incomingChannel === 'qq'
          && cfg.socialV2?.fastPath?.enabled !== false
          && cfg.socialV2?.fastPath?.voiceQueueOverlap !== false
          && Array.isArray(rawSegments) && !rawSegments.some(seg => seg?.type === 'reply') ? new AbortController() : null;
        if (pressure) {
          ticket.pressure = pressure;
          if (ticket.textWaiting) pressure.abort();
        }
        try {
          return await transcribeIncomingVoiceSegments({
            segments: event.message ?? [],
            mediaList,
            plainContent,
            textContent,
            messageId: event.message_id ?? event.msg_id ?? null,
            sessionKey: key,
            channel: incomingChannel,
            bot,
            queuePressure: pressure?.signal,
            stillQueued: () => ticket?.lane?.waiting > 0,
            canReadVoice: () => !ticket?.recalled && isSessionAllowedInCurrentMode(key)
              && (incomingChannel !== 'qq' || (bot === getBot() && bot?._connectionEpoch === epoch)),
            config: cfg.socialV2?.smartChime,
            resolveAudioPayload: async (media, idx) => {
              const av = await fetchOneBotAvBuffer(media, { messageId: messageRef, sessionKey: key });
              if (!av?.buffer?.length) return null;
              const ext = detectAudioFormat(av.buffer) || '.mp3';
              const mimeType = ext === '.wav' ? 'audio/wav' : (ext === '.ogg' ? 'audio/ogg' : (ext === '.m4a' ? 'audio/mp4' : 'audio/mpeg'));
              return { buffer: av.buffer, fileName: `qq_voice_${idx}${ext}`, mimeType };
            },
            log,
          });
        } finally {
          if (ticket) ticket.pressure = null;
          loadMonitor.sample('voiceMs', performance.now() - started);
        }
      } catch (asrErr) {
        log(`[asr] ${key} 语音自动转文字处理异常: ${asrErr?.message ?? asrErr}`);
        return null;
      }
    }
    // Replies can contribute audio of their own. Resolve those first so the
    // media cap, transcript ordering and recognition count stay unchanged.
    const earlyVoice = autoAsr && directMedia.some(m => m?.kind === 'audio')
      && Array.isArray(rawSegments) && rawSegments.some(s => s?.type === 'at')
      && !rawSegments.some(s => s?.type === 'reply') && isSessionAllowedInCurrentMode(key)
      ? transcribe(directMedia, '', '') : null;
    let textContent = '';
    let plainContent = '';
    let quoteTargetIsSelf = false;
    if (!segmentsToText || segmentsToText === defaultSegmentsToText) {
      const parsedSegs = await parseIncomingMessageSegments(rawSegments, {
        resolveAtName,
        resolveReply,
        selfId: event.self_id,
      });
      textContent = parsedSegs.textContent;
      plainContent = parsedSegs.plainContent;
      if (parsedSegs.hasReplySegment) {
        // 未核实的引用只能显示占位，不能以二次 get_msg 重新开启等待或补授权限。
        quoteTargetIsSelf = bounded || resolvedReplyInfoCount > 0
          ? parsedSegs.quoteTargetIsSelf
          : (typeof isQuoteTargetSelf === 'function'
            ? await isQuoteTargetSelf(rawSegments, kind, id, event.self_id, incomingChannel)
            : false);
      }
    } else {
      [textContent, plainContent] = await Promise.all([
        segmentsToText(rawSegments, { resolveAtName, resolveReply }),
        segmentsToText(rawSegments, { resolveAtName, includeReply: false }),
      ]);
      const hasReplySeg = Array.isArray(rawSegments) && rawSegments.some((s) => s?.type === 'reply' && s?.data?.id != null);
      if (hasReplySeg) {
        if (resolvedReplyInfoCount > 0 && event.self_id != null) {
          const infos = await Promise.all([...replyPromiseById.values()]);
          quoteTargetIsSelf = infos.some((info) => info?.userId != null && String(info.userId) === String(event.self_id));
        } else if (!bounded && typeof isQuoteTargetSelf === 'function') {
          quoteTargetIsSelf = await isQuoteTargetSelf(rawSegments, kind, id, event.self_id, incomingChannel);
        }
      }
    }
    const mediaList = [...directMedia, ...quotedMediaList].slice(0, MAX_MEDIA_COUNT);
    if (!current()) return { handled: true };
    if (!plainContent && !quoteTargetIsSelf) return { handled: true };
    const isOwner = checkOwner(event.user_id, incomingChannel);
    if (autoAsr && mediaList.some(m => m?.kind === 'audio')) {
      const result = await (earlyVoice || transcribe(mediaList, plainContent, textContent));
      if (result?.transcribed) {
        if (earlyVoice) {
          plainContent = applyVoiceTranscripts(plainContent, result.transcripts);
          textContent = applyVoiceTranscripts(textContent, result.transcripts);
        } else {
          plainContent = result.plainContent;
          textContent = result.textContent;
        }
      }
    }
    if (ticket?.previous) {
      // Only the oldest pending message can unblock this lane.
      if (!ticket.recalled && !mediaList.length && plainContent && ticket.lane) {
        const first = ticket.lane.pending.values().next().value;
        if (first && first !== ticket && !first.dispatching) {
          ticket.waiting = true;
          ticket.lane.waiting++;
          first.textWaiting = true;
          first.pressure?.abort();
        }
      }
      const waitAt = performance.now();
      await ticket.previous;
      loadMonitor.sample('intakeQueueMs', performance.now() - waitAt);
    }
    if (!current()) return { handled: true };
    // 解析期间只准备缓存变更；通过撤回、权限、连接代际检查并轮到本消息时才提交。
    for (const commit of commits) commit();
    if (ticket) ticket.dispatching = true;
    const seqRef = event.message_seq != null ? String(event.message_seq) : '';
    const refsToStore = [...new Set([messageRef, seqRef].filter(Boolean))];
    if (refsToStore.length > 0 && mediaList.length > 0) {
      let mediaByRef = messageMediaStore.get(key);
      if (!mediaByRef) {
        mediaByRef = new Map();
        messageMediaStore.set(key, mediaByRef);
      }
      for (const ref of refsToStore) mediaByRef.set(ref, mediaList);
      while (mediaByRef.size > MAX_MEDIA_STORE_PER_KEY) {
        const oldestKey = mediaByRef.keys().next().value;
        if (oldestKey === undefined) break;
        mediaByRef.delete(oldestKey);
      }
    }
    if (kind === 'private' && isOwner && cfg.ncm?.enabled !== false && cfg.ncm?.autoReactOnLink !== false && plainContent && /(?:listen-together|一起听|roomId=|163cn\.tv\/)/i.test(plainContent)) {
      void (async () => {
        try {
          const info = await ncmTogether.resolveLinkFromText(plainContent);
          if (info?.type === 'room' && info.roomId) {
            const jr = await ncmTogether.createOrJoinRoom({ input: plainContent });
            if (jr?.ok) log(`[ncm] 已自动识别主人私聊一起听链接并加入房间 ${jr.roomId || info.roomId}`);
          }
        } catch {}
      })();
    }
    const roleState = readRoleState();

    const p = pending.get(key);
    if (p && isOwner) {
      await handlePendingAnswer(p, plainContent, key, isOwner);
      return { handled: true };
    }

    if (roleState.mode === 'silent' && !isOwner) {
      appendActivity(`${key}（静默模式）群友 ${event.user_id}：${textContent.slice(0, 80)}`);
      log(`静默模式，忽略群友消息 ${key}`);
      return { handled: true };
    }

    if (!isOwner && /进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/.test(plainContent)) {
      await sendToQQ(key, '角色切换仅管理员可在管理端操作，群内不支持。');
      return { handled: true };
    }

    return {
      handled: false,
      incomingChannel,
      key,
      textContent,
      plainContent,
      mediaList,
      messageRef,
      quotedForwardIds,
      quotedMetaList,
      quoteTargetIsSelf,
      isOwner,
      roleState,
    };
  }

  function isBuiltinAdminSlashCommand(text) {
    const cmd = String(text || '');
    return cmd === '/reset'
      || cmd === '/new'
      || cmd === '/status'
      || cmd === '/role'
      || cmd.startsWith('/role ')
      || cmd === '/silent'
      || cmd === '/quiet'
      || cmd === '/active'
      || cmd === '/speak'
      || cmd === '/life'
      || cmd === '/life on'
      || cmd === '/life off'
      || /^\/model(?:\s|$)/i.test(cmd);
  }

  async function handleAdminSlashCommand({ key, kind, id, incomingChannel, plainContent, isOwner, roleState, cfg }) {
    if (!plainContent.startsWith('/')) return false;
    if (!isOwner) {
      if (isBuiltinAdminSlashCommand(plainContent)) {
        log(`忽略非管理员斜杠命令 ${key}`);
        return true;
      }
      return false;
    }
    const state = getState();
    const api = getApi();
    const social = getSocial();
    const socialV2 = getSocialV2();
    if (plainContent === '/reset' || plainContent === '/new') {
      const old = state.sessions[key];
      if (old) {
        bumpSessionEpoch();
        delete state.sessions[key];
        modelAppliedSessions.delete(old);
        delete state.sessionPolicies[key];
        reverse.delete(old);
        forgetDeliveryCursor(old);
        collectors.delete(old);
        sendToolSucceededSessions.delete(old);
        pendingSendToolCalls.delete(old);
        v2TurnStartAt.delete(old);
        turnLeaseNoted.delete(old);
        toolCallNames.delete(old);
        social.silentTurns.delete(old);
        social.exitingSessions.delete(old);
        const pe = pending.get(key);
        if (pe) {
          clearTimeout(pe.timer);
          cancelPendingEntry(pe).catch(() => {});
        }
        pending.delete(key);
        queued.delete(key);
        queuedHintAt.delete(key);
        sessionPromises.delete(key);
        drainPromptQueue(key, '会话已重置');
        social.recentMessages.delete(key);
        messageMediaStore.delete(key);
        social.pendingSummaries.delete(key);
        social.states.delete(key);
        social.silentContext.delete(key);
        slangWindows.delete(key);
        slangExtractionCooldowns.delete(key);
        slangSubmitTimes.delete(key);
        cancelSocialTimers(key);
        clearSocialV2Timers(key);
        disarmPendingWakeLease(key);
        selfRefShownSessions.delete(key);
        pendingWakeKeys.delete(key);
        wakeConfigUpdatedKeys.delete(key);
        markReadCalledKeys.delete(key);
        wakeConfigMissCount.delete(key);
        forgetAgentToken(key);
        ownerContext?.resetSession?.(key);
        socialV2.conversations.delete(key);
        seenForwardIds.delete(key);
        sessionRegistry?.cleanupSession?.({ key, sessionId: old, preserveTransport: true });
        sessionRegistry?.sweepBoundedStores?.();
        saveSocialV2State();
        saveState();
        try { await withTimeout(api.stopSessionWork(old), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
        catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；请在推理引擎检查旧任务`); }
        try { await withTimeout(api.workspace.archiveSession({ sessionId: old }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
        await sendToQQ(key, '已重置会话，下次消息将开新上下文');
      }
      return true;
    }
    if (plainContent === '/status') {
      const rs = readRoleState();
      const effRole = resolveSessionRole(key);
      await sendToQQ(key, `会话 ${state.sessions[key] ?? '未创建'}；白名单 ${allowed(kind, id, cfg, incomingChannel) ? '通过' : '拦截'}；角色 ${effRole ?? '无'}；模式 ${rs.mode}`);
      return true;
    }
    if (plainContent === '/role' || plainContent.startsWith('/role ')) {
      const name = sanitizeRoleName(plainContent.slice(5).trim());
      if (!name || name === 'off' || name === 'clear') {
        writeRoleState(null, roleState.mode);
        await sendToQQ(key, '已清除角色，恢复正常人格。');
      } else {
        const roleFile = path.join(ROOT, 'roles', name + '.md');
        if (!fs.existsSync(roleFile)) {
          await sendToQQ(key, `角色「${name}」不存在。请将角色文件放入数据目录 roles/ 下。`);
        } else {
          writeRoleState(name, roleState.mode);
          await sendToQQ(key, `已切换角色：${name}。`);
        }
      }
      return true;
    }
    if (plainContent === '/silent' || plainContent === '/quiet') {
      writeRoleState(roleState.role, 'silent');
      await sendToQQ(key, '已进入静默模式：群友消息不再回复，仅管理员可对话。');
      return true;
    }
    if (plainContent === '/active' || plainContent === '/speak') {
      writeRoleState(roleState.role, 'active');
      await sendToQQ(key, '已退出静默模式，恢复正常回复。');
      return true;
    }
    if (plainContent === '/life' || plainContent === '/life on' || plainContent === '/life off') {
      if (plainContent === '/life on') {
        agyDailySchedule.setSessionEnabled(key, true);
        await sendToQQ(key, '✅ 已在本会话开启「AGY 每日日程」生活注入');
      } else if (plainContent === '/life off') {
        agyDailySchedule.setSessionEnabled(key, false);
        await sendToQQ(key, '⏸ 已在本会话关闭「AGY 每日日程」注入（其他会话不受影响）');
      } else {
        const on = agyDailySchedule.isSessionEnabled(key);
        const snap = agyDailySchedule.getCurrentSlot();
        const curTxt = snap.current ? `${snap.current.start}-${snap.current.end} ${snap.current.activity}` : '暂无';
        await sendToQQ(key, `📅 本会话 AGY 每日日程：${on ? '已开启' : '已关闭'}\n当前安排：${curTxt}\n可用 /life on 或 /life off 切换`);
      }
      return true;
    }
    if (/^\/model(?:\s|$)/i.test(plainContent) && typeof handleAdminModelCommand === 'function') {
      try {
        const reply = await handleAdminModelCommand(plainContent);
        if (reply) await sendToQQ(key, reply);
      } catch (error) {
        await sendToQQ(key, `模型指令执行失败：${error?.message ?? error}`);
      }
      return true;
    }
    return false;
  }

  async function routeNonV2IncomingMessage({
    key,
    kind,
    event,
    cfg,
    textContent,
    plainContent,
    mediaList,
    messageRef,
    quoteTargetIsSelf,
    isOwner,
  }) {
    const currentMode = getCurrentMode();
    if (kind === 'group') {
      feedSlangWindow(key, sanitizeDisplayName(event.sender?.card || event.sender?.nickname) || String(event.user_id), plainContent);
    }

    const useProvider = Boolean(ownerContext?.isTargetKey?.(key));
    const roleHint = useProvider ? '' : currentRoleHint(key);
    const providerDeliverMeta = useProvider
      ? {
          eventId: messageRef || '',
          userText: plainContent || textContent || '',
          selfUserId: event?.self_id != null ? String(event.self_id) : '',
        }
      : {};
    const modelContent = currentMode === 'closed-agent' && isOwner ? textContent : sanitizeUntrustedText(textContent);
    const senderDisplay = sanitizeDisplayName(event.sender?.card || event.sender?.nickname) || String(event.user_id);
    const promptText = (roleHint ? roleHint + '\n\n' : '')
      + (isOwner ? '【管理员】' : '')
      + (kind === 'group'
        ? `${sanitizeUntrustedText(senderDisplay)}：${modelContent}`
        : modelContent)
      + mediaHintFor(key, messageRef, mediaList);

    appendActivity(`${key} ${isOwner ? '管理员' : '群友'} ${sanitizeDisplayName(event.sender?.nickname) || event.user_id}：${textContent.slice(0, 80)}`);

    if (kind === 'group' && isGroupMutedNow(key)) {
      log(`[mute-guard] ${key} 处于禁言退避期，跳过非二代模式投递`);
      return;
    }
    if (kind === 'group' && hasAtAllWithoutExplicitSelf(event?.message, event?.self_id ?? getSelfUserId())) {
      log(`[guard] ${key} 忽略 @全体成员 群公告`);
      return;
    }

    if (isSocialEnabled()) {
      const sender = kind === 'group' ? senderDisplay : '私聊';
      appendRecentMessage(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, mediaList, messageRef);
      const st = socialState(key);

      if (st.phase === 'exiting') {
        appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
        log(`社交模式：${key} 退场中，新消息转入摘要`);
        return;
      }

      if (st.phase === 'active' && triggerActiveDurationExit(key, st, Date.now())) {
        appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
        log(`社交模式：${key} 活跃超时退场中，新消息转入摘要`);
        return;
      }

      if (st.phase === 'active' || st.phase === 'probing') {
        st.phase = 'active';
        st.lastActiveMessageAt = Date.now();
        st.probeDeadline = 0;
        if (kind === 'private') {
          const privPrompt = `${roleHint ? roleHint + '\n\n' : ''}${isOwner ? '【管理员】' : ''}${textContent}${mediaHintFor(key, messageRef, mediaList)}`;
          scheduleSocialReply(
            key,
            privPrompt,
            Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
            Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
            '私聊即时回应',
            false,
            mediaList,
            providerDeliverMeta,
          );
          log(`社交模式：${key} 私聊活跃中收到消息，即时投递`);
          return;
        }
        log(`社交模式：${key} 活跃中收到消息，等待批量检测`);
        return;
      }

      const direct = isDirectAddress(plainContent, event, kind, key) || quoteTargetIsSelf;
      const randomTrigger = Math.random() < Number(cfg.social?.triggerProbability ?? 0.15);
      if (!direct && !randomTrigger) {
        appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
        log(`社交模式：观望中未触发 ${key}（${sender}：${plainContent.slice(0, 40)}）`);
        return;
      }

      enterActive(key);
      const currentLine = (isOwner && kind === 'private')
        ? `【管理员】${sanitizeUntrustedText(sender)}：${sanitizeUntrustedText(textContent)}`
        : `${sanitizeUntrustedText(sender)}：${sanitizeUntrustedText(textContent)}`;
      const directionHint = textContent.includes('[引用') ? DIRECTION_HINT + '\n' : '';
      const replyInstruction = direct
        ? `请回复消息。\n${directionHint}${SPACE_SPLIT_HINT}`
        : `请根据情况决定是否回复。如果不需要回应、想潜水/不接话，请只输出 ${SILENT_MARKER}；否则正常回复。\n${directionHint}${SPACE_SPLIT_HINT}`;
      const activePrompt = `${roleHint ? roleHint + '\n\n' : ''}【群聊上下文】\n${buildContextBlock(key)}\n【当前消息】${currentLine}${mediaHintFor(key, messageRef, mediaList)}\n\n${replyInstruction}`;
      if (isOwner && kind === 'private') {
        log(`社交模式：管理员私聊触发，立即投递 ${key}`);
        await deliverPrompt(key, activePrompt, { media: mediaList, ...providerDeliverMeta });
      } else {
        scheduleSocialReply(
          key,
          activePrompt,
          Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
          Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
          '触发进入活跃',
          false,
          mediaList,
          providerDeliverMeta,
        );
      }
      return;
    }

    if (!getDshReady()) await sendQueueHintOnce(key);
    const result = await deliverPrompt(key, promptText, { media: mediaList, ...providerDeliverMeta });
    if (result?.queued) {
      await sendQueueHintOnce(key);
      log(`推理引擎不可用，消息入队 (${key})`);
      return;
    }
    if (result?.retried) return;
    if (result?.ok && !result.command && cfg.ackMessage && currentMode !== 'reserved2') {
      await sendToQQ(key, cfg.ackMessage);
    }
    if (result?.ok) log(`已投递 ${key}: ${promptText.slice(0, 80)}${promptText.length > 80 ? '…' : ''}`);
  }

  async function handlePokeNoticeImpl(event, cfg) {
    if (!event || event.sub_type !== 'poke') return;
    const selfId = event.self_id;
    const groupId = event.group_id ?? event.groupId ?? null;
    const senderIdRaw = event.sender_id ?? event.user_id ?? event.sender?.user_id ?? null;
    const targetIdRaw = event.target_id ?? event.targetId ?? null;
    const senderId = senderIdRaw != null ? String(senderIdRaw) : '';
    if (ignoredSender(senderId, cfg)) return;
    const targetId = targetIdRaw != null ? String(targetIdRaw) : '';
    if (senderId && selfId != null && String(senderId) === String(selfId)) return;
    const pokeChannel = event?._channel === 'wechat' ? 'wechat' : 'qq';
    let key;
    let kind;
    let id;
    if (groupId != null) {
      kind = 'group';
      id = String(groupId);
      key = convKey('group', id, pokeChannel);
    } else {
      kind = 'private';
      const peer = event.user_id ?? senderId;
      if (!peer) return;
      id = String(peer);
      key = convKey('private', id, pokeChannel);
    }
    const currentMode = getCurrentMode();
    if (!modeAllowed(key, kind, id, cfg, currentMode, pokeChannel)) return;
    if (currentMode !== 'reserved2') {
      appendActivity(`${key} 收到拍一拍事件（非 reserved2，仅记录）：${senderId} -> ${targetId}`);
      return;
    }
    const POKE_MEMBER_NAME_BUDGET_MS = 450;
    let sender = senderId;
    if (kind === 'group' && senderId) {
      let pokeTimer = null;
      try {
        const resolvedName = await Promise.race([
          Promise.resolve(resolveGroupMemberName(Number(id), senderId, pokeChannel)),
          new Promise((resolve) => {
            pokeTimer = setTimeout(() => resolve(''), POKE_MEMBER_NAME_BUDGET_MS);
          }),
        ]);
        sender = resolvedName || senderId;
      } catch {} finally {
        if (pokeTimer) clearTimeout(pokeTimer);
      }
    }
    const targetIsSelf = !!targetId && selfId != null && String(targetId) === String(selfId);
    const isOwner = typeof isOwnerUser === 'function'
      ? Boolean(isOwnerUser(senderId, pokeChannel))
      : (pokeChannel === 'qq' && cfg.ownerQQ != null && String(cfg.ownerQQ).trim() !== '' && String(senderId) === String(cfg.ownerQQ).trim());
    const msg = appendSocialV2Poke(key, {
      sender,
      userId: senderId || null,
      targetId: targetId || null,
      targetIsSelf,
      isOwner,
      groupId: groupId != null ? String(groupId) : null,
      action: event.action,
      suffix: event.suffix,
    });
    appendActivity(`${key} 拍一拍事件：${msg.text.slice(0, 80)}`);
    if (getCurrentMode() !== 'reserved2') return;
    if (getSocialV2().paused) return;
    if (typeof isPokeBlockedByOverride === 'function' && isPokeBlockedByOverride(key)) return;
    const st = getSocialV2State(key);
    if (!st.bootstrapSent) {
      st.bootstrapSent = true;
      saveSocialV2State({ key });
      scheduleWakeV2(key, 'bootstrap');
    } else if (st.wakeConfig?.triggers?.poke) {
      scheduleWakeV2(key, 'poke');
    }
  }

  async function handleIncoming(kind, id, event, cfg, { liveOneBot = false } = {}) {
    const receivedAt = Date.now();
    const ticket = { liveOneBot };
    try {
      const prep = await preprocessIncomingMessage(kind, id, event, cfg, ticket);
      if (!prep || prep.handled || ticket.recalled) return;
      return await dispatchIncoming(kind, id, event, cfg, receivedAt, prep, ticket);
    } finally {
      ticket.release?.();
    }
  }

  async function dispatchIncoming(kind, id, event, cfg, receivedAt, prep, ticket) {
    const {
      incomingChannel,
      key,
      textContent,
      plainContent,
      mediaList,
      messageRef,
      quotedForwardIds,
      quotedMetaList = [],
      quoteTargetIsSelf,
      isOwner,
      roleState,
    } = prep;

    if (remoteTaskRunner) {
      const allForwardIdsPre = [...new Set([...extractForwardIds(event.message ?? []), ...(quotedForwardIds || [])])];
      const hasReplySeg = Array.isArray(event.message) && event.message.some((s) => s?.type === 'reply' && s?.data?.id != null);
      const quotedNonOwner = Boolean(hasReplySeg && !quoteTargetIsSelf && kind === 'group');
      const rtRes = await remoteTaskRunner.tryHandleIncomingMessage({
        key,
        kind,
        incomingChannel,
        userId: event.user_id,
        plainContent,
        isOwner,
        forwardIds: allForwardIdsPre,
        quotedNonOwner,
        hasMedia: Array.isArray(mediaList) && mediaList.length > 0,
        cfg,
      });
      if (rtRes?.handled) {
        return;
      }
    }

    if (joinRequestManager) {
      const jrRes = await joinRequestManager.tryHandleIncomingOwnerCommand({
        key,
        kind,
        id,
        incomingChannel,
        userId: event.user_id,
        plainContent,
        rawSegments: event.message ?? [],
        isOwner,
      });
      if (jrRes?.handled) {
        return;
      }
    }

    if (await handleAdminSlashCommand({ key, kind, id, incomingChannel, plainContent, isOwner, roleState, cfg })) {
      return;
    }

    if (extensionManager) {
      const extCtx = { sessionKey: key, kind, id, userId: event.user_id, isOwner, text: plainContent, rawText: textContent };
      if (plainContent.startsWith('/')) {
        const cmdRes = await extensionManager.runCommand(plainContent, extCtx);
        if (cmdRes?.handled) {
          if (cmdRes.reply) await sendToQQ(key, cmdRes.reply);
          return;
        }
      }
      const msgHook = await extensionManager.runHook('onMessage', extCtx);
      if (Array.isArray(msgHook?.replies)) {
        for (const r of msgHook.replies) {
          if (r?.reply) await sendToQQ(key, r.reply);
        }
      }
      if (msgHook?.blocked || msgHook?.block) {
        log(`[extensions] 消息已被扩展钩子拦截 ${key}`);
        return;
      }
    }
    if (plainContent.startsWith('/') && !isOwner) {
      log(`忽略非管理员斜杠命令 ${key}`);
      return;
    }

    if (ticket.recalled) return;
    const currentMode = getCurrentMode();
    const socialV2 = getSocialV2();
    const selfUserId = getSelfUserId();

    const extractNonSelfMentions = () => {
      const list = [];
      if (!Array.isArray(event?.message)) return list;
      const effSelf = String(event?.self_id ?? selfUserId ?? '').trim();
      const stLocal = (currentMode === 'reserved2' && typeof getSocialV2State === 'function') ? getSocialV2State(key) : null;
      for (const seg of event.message) {
        if (seg?.type !== 'at') continue;
        const qq = String(seg.data?.qq ?? '').trim();
        if (!qq || qq.toLowerCase() === 'all' || (effSelf && qq === effSelf)) continue;
        let nm = sanitizeDisplayName(seg.data?.name || String(seg.data?.text || '').replace(/^@/, '') || '');
        if (!nm && stLocal) {
          for (const pool of [stLocal.recentMessages, stLocal.unread]) {
            const hit = Array.isArray(pool) ? pool.findLast((m) => m && String(m.userId ?? '') === qq && m.sender) : null;
            if (hit) { nm = String(hit.sender); break; }
          }
        }
        list.push({ userId: qq, name: nm });
      }
      return list;
    };

    const effSelfIdForBot = String(event?.self_id ?? selfUserId ?? '').trim();
    const explicitAtSelfForBot = Boolean(effSelfIdForBot)
      && Array.isArray(event?.message)
      && event.message.some((seg) => seg?.type === 'at' && String(seg?.data?.qq ?? '') === effSelfIdForBot);
    const senderIsListedBot = Boolean(event?.user_id && trpgStore?.isBotListed?.(key, event.user_id));

    let trpgCritEvent = null;
    const canEnterTrpg = !senderIsListedBot
      && plainContent
      && (plainContent[0] === '.' || plainContent[0] === '。' || (explicitAtSelfForBot && /(?:^|\s)[.。]\S/.test(plainContent)));
    if (canEnterTrpg) {
      const trpgSender = kind === 'group'
        ? (sanitizeDisplayName(event.sender?.card || event.sender?.nickname) || String(event.user_id))
        : (sanitizeDisplayName(event.sender?.nickname || event.sender?.card) || String(event.user_id));
      const trpgMentions = extractNonSelfMentions();
      const trpgRes = handleTrpgCommand({
        text: plainContent,
        sessionKey: key,
        userId: event.user_id,
        senderName: trpgSender,
        store: trpgStore,
        config: cfg.socialV2?.trpg,
        mentions: trpgMentions,
        explicitAtSelf: explicitAtSelfForBot,
        isOwner,
      });
      if (trpgRes.handled) {
        if (trpgRes.groupCardUpdate && incomingChannel === 'qq') {
          const gcu = trpgRes.groupCardUpdate;
          void Promise.resolve(getBot?.()?.setGroupCard?.(Number(gcu.groupId), Number(gcu.userId), gcu.card)).catch(() => {});
        }
        if (trpgRes.privateReply && event.user_id) {
          const privTarget = convKey('private', event.user_id, incomingChannel);
          if (privTarget === key) {
            await sendToQQ(key, trpgRes.privateReply, { ai: false }).catch(() => {});
            if (currentMode === 'reserved2') recordSentMessagesV2(key, [trpgRes.privateReply], { skipTrpgLog: true });
          } else {
            if (trpgRes.publicReply) {
              await sendToQQ(key, trpgRes.publicReply, { ai: false }).catch(() => {});
              if (currentMode === 'reserved2') recordSentMessagesV2(key, [trpgRes.publicReply], { skipTrpgLog: true });
            }
            await sendToQQ(privTarget, trpgRes.privateReply, { ai: false }).catch(() => {});
          }
        } else if (trpgRes.publicReply) {
          await sendToQQ(key, trpgRes.publicReply, { ai: false }).catch(() => {});
          if (currentMode === 'reserved2') recordSentMessagesV2(key, [trpgRes.publicReply], { skipTrpgLog: true });
        }
        if (trpgStore?.logs?.isRecording?.(key) && !/(?:^|\s)[.。]\s*log(?:\s|$)/i.test(plainContent)) {
          const sheetWho = trpgStore.getSheet?.(key, event.user_id)?.customName || trpgSender;
          trpgStore.logs.recordLine(key, {
            sender: sheetWho,
            userId: event.user_id,
            text: plainContent,
            isDice: true,
            isBot: false,
            nowMs: receivedAt,
          });
          if (trpgRes.publicReply) {
            trpgStore.logs.recordLine(key, {
              sender: (typeof getSelfDisplayName === 'function' && getSelfDisplayName()) || '骰娘',
              userId: selfUserId || 'bot',
              text: trpgRes.publicReply,
              isDice: true,
              isBot: true,
              nowMs: receivedAt + 1,
            });
          }
        }
        appendActivity(`${key} [trpg] ${trpgSender} 执行骰娘指令：${plainContent.slice(0, 60)}`);
        if (currentMode === 'reserved2' && trpgRes.critEvent && cfg.socialV2?.trpg?.personaRoastOnCrit !== false && !socialV2.paused && !isGroupMutedNow(key)) {
          trpgCritEvent = trpgRes;
        } else {
          if (currentMode === 'reserved2') {
            appendSocialV2Message(key, trpgSender, textContent, plainContent, quoteTargetIsSelf, isOwner, event.message_id ?? event.msg_id ?? null, mediaList, event.user_id ?? null, []);
            if (trpgRes.publicReply) {
              appendSocialV2Message(key, '骰娘', trpgRes.publicReply, trpgRes.publicReply, false, false, null, [], selfUserId, []);
            }
          }
          return;
        }
      }
    }

    if (!senderIsListedBot && !trpgCritEvent && plainContent && trpgStore?.tabletop?.handleIncomingMessage) {
      const ttSender = kind === 'group'
        ? (sanitizeDisplayName(event.sender?.card || event.sender?.nickname) || String(event.user_id))
        : (sanitizeDisplayName(event.sender?.nickname || event.sender?.card) || String(event.user_id));
      const aiHostAvailable = Boolean(
        currentMode === 'reserved2'
        && cfg.socialV2?.tabletop?.aiHost !== false
        && !socialV2.paused
        && !(kind === 'group' && isGroupMutedNow(key))
      );
      const ttRes = trpgStore.tabletop.handleIncomingMessage({
        text: plainContent,
        sessionKey: key,
        kind,
        userId: event.user_id,
        senderName: ttSender,
        mentions: extractNonSelfMentions(),
        isOwner,
        config: cfg.socialV2?.tabletop,
        aiHostAvailable,
      });
      if (ttRes?.handled) {
        const pubTargetKey = ttRes.targetSessionKey || key;
        const failedDealTargets = [];
        if (Array.isArray(ttRes.privateReplies)) {
          for (const pr of ttRes.privateReplies) {
            if (!pr?.userId || !pr?.text) continue;
            const privKey = convKey('private', pr.userId, incomingChannel);
            let dmDelivered = false;
            try {
              const sentRes = await sendToQQ(privKey, pr.text, { ai: false });
              dmDelivered = sentRes !== false && (typeof lastSendSucceeded === 'function' ? Boolean(lastSendSucceeded(privKey)) : true);
            } catch {
              dmDelivered = false;
            }
            if (dmDelivered && currentMode === 'reserved2' && privKey === key) {
              recordSentMessagesV2(key, [pr.text], { skipTrpgLog: true });
            }
            if (!dmDelivered && pr.isDealCard && privKey !== pubTargetKey) {
              failedDealTargets.push(pr.seatNo ? `[#${pr.seatNo} ${pr.name || pr.userId}]` : String(pr.name || pr.userId));
            }
          }
        }
        if (ttRes.publicReply) {
          await sendToQQ(pubTargetKey, ttRes.publicReply, { ai: false }).catch(() => {});
          if (currentMode === 'reserved2') {
            recordSentMessagesV2(pubTargetKey, [ttRes.publicReply], { skipTrpgLog: true });
          }
        }
        if (failedDealTargets.length > 0) {
          const fallbackGuide = `⚠️ 检测到 ${failedDealTargets.join('、')} 私聊通道受限（非好友或临时会话拦截），底词未能主动送达！请直接私戳机器人发送「.查词」0-Token 秒领你的专属底词。`;
          await sendToQQ(pubTargetKey, fallbackGuide, { ai: false }).catch(() => {});
          if (currentMode === 'reserved2') {
            recordSentMessagesV2(pubTargetKey, [fallbackGuide], { skipTrpgLog: true });
          }
        }
        appendActivity(`${pubTargetKey} [tabletop] ${ttSender}：${plainContent.slice(0, 60)}`);
        if (currentMode === 'reserved2') {
          appendSocialV2Message(key, ttSender, textContent, plainContent, quoteTargetIsSelf, isOwner, event.message_id ?? event.msg_id ?? null, mediaList, event.user_id ?? null, [], receivedAt);
          if (ttRes.aiHostDirective) {
            const hostNote = `[海龟汤汤主指令] ${ttRes.aiHostDirective}`;
            appendSocialV2Message(key, '系统', hostNote, hostNote, false, false, null, [], null, []);
            const hostSt = getSocialV2State(key);
            hostSt.bootstrapSent = true;
            saveSocialV2State({ key });
            scheduleWakeV2(key, 'tabletop_host');
          } else if (ttRes.publicReply && pubTargetKey === key) {
            appendSocialV2Message(key, '桌游裁判', ttRes.publicReply, ttRes.publicReply, false, false, null, [], selfUserId, []);
          }
        }
        return;
      }
    }

    if (ticket.recalled) return;
    if (!trpgCritEvent && trpgStore?.logs?.isRecording?.(key) && plainContent) {
      const rpSender = trpgStore.getSheet?.(key, event.user_id)?.customName
        || (kind === 'group'
          ? (sanitizeDisplayName(event.sender?.card || event.sender?.nickname) || String(event.user_id))
          : (sanitizeDisplayName(event.sender?.nickname || event.sender?.card) || '私聊'));
      trpgStore.logs.recordLine(key, {
        sender: rpSender,
        userId: event.user_id,
        text: plainContent,
        isDice: false,
        isBot: false,
        nowMs: receivedAt,
      });
    }
    if (currentMode === 'reserved2') {
      const sender = kind === 'group'
        ? (sanitizeDisplayName(event.sender?.card || event.sender?.nickname) || String(event.user_id))
        : (sanitizeDisplayName(event.sender?.nickname || event.sender?.card) || '私聊');
      const allForwardIds = [...new Set([...extractForwardIds(event.message ?? []), ...quotedForwardIds])];
      const incoming = appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, event.message_id ?? event.msg_id ?? null, mediaList, event.user_id ?? null, allForwardIds, receivedAt);
      // QQ 的 @ 段与正文不一定有空格。仅给实时、明确点名后的纯文字保留断句提示；
      // 展示、权限、发给模型的原文及落盘快照均不改变。
      if (incoming && ticket.liveOneBot && kind === 'group' && incomingChannel === 'qq'
        && selfUserId && String(event.self_id) === String(selfUserId)
        && !mediaList.length && !allForwardIds.length && Array.isArray(event.message)) {
        const offset = event.message[0]?.type === 'reply' ? 1 : 0;
        const at = event.message[offset];
        const body = event.message[offset + 1];
        if (event.message.length === offset + 2 && at?.type === 'at' && String(at.data?.qq) === String(selfUserId)
          && body?.type === 'text' && typeof body.data?.text === 'string' && body.data.text.length <= 200) {
          Object.defineProperty(incoming, 'mergeBody', { value: body.data.text.trim() });
        }
      }
      if (kind === 'group') {
        observeSmartChimeIncoming(getSocialV2State(key), { isOwner, now: Date.now() });
      }
      if (trpgCritEvent && !(kind === 'group' && resolveSessionWakeOverrideV2(key)?.preset === 'at_only')) {
        const critSummary = `[骰娘刚播报结果] ${trpgCritEvent.publicReply}（玩家刚刚触发了大成功/大失败，你可以用自己的角色口吻简短吐槽或接茬一句）`;
        appendSocialV2Message(key, '系统', critSummary, critSummary, false, false, null, [], null, []);
        const critSt = getSocialV2State(key);
        critSt.bootstrapSent = true;
        saveSocialV2State({ key });
        scheduleWakeV2(key, 'trpg_crit');
        appendActivity(`${key} [trpg] 大成功/大失败触发 AI 人设吐槽唤醒`);
        return;
      }
      if (kind === 'group') feedSlangWindow(key, sender, plainContent);
      if (isGroupMutedNow(key)) {
        appendActivity(`${key} [reserved2] 群禁言退避中，消息仅记录不唤醒：${textContent.slice(0, 60)}`);
        return;
      }
      if (socialV2.paused) {
        appendActivity(`${key} [reserved2] AI 已暂停，消息仅入库不唤醒：${textContent.slice(0, 80)}`);
        return;
      }
      const st = getSocialV2State(key);

      if (incomingChannel === 'qq' && cfg.socialV2?.fastPath?.simpleQuestionCompact === true) {
        noteSimpleQuestion(key, st.unread?.at(-1), event, receivedAt, selfUserId);
      }
      const fcCfg = cfg.socialV2?.factCheck ?? {};
      const isAtOnlyGroup = kind === 'group' && resolveSessionWakeOverrideV2(key)?.preset === 'at_only';
      const isAtOnlyForFc = isAtOnlyGroup;
      const effectiveSelfIdForRepeat = String(event?.self_id ?? selfUserId ?? '').trim();
      const explicitAtSelfForRepeat = Boolean(effectiveSelfIdForRepeat)
        && Array.isArray(event?.message)
        && event.message.some((seg) => seg?.type === 'at' && String(seg.data?.qq) === effectiveSelfIdForRepeat);
      const replySegIds = Array.isArray(event?.message)
        ? [...new Set(event.message.filter((s) => s?.type === 'reply' && s?.data?.id != null).map((s) => String(s.data.id).trim()).filter(Boolean))]
        : [];
      const extractStableMediaKeys = (items) => (Array.isArray(items)
        ? [...new Set(items.map((m) => {
          const rawFile = String(m?.file || m?.fileId || '').trim();
          if (rawFile && !/^base64:\/\//i.test(rawFile)) {
            return path.basename(rawFile.split('?')[0]);
          }
          return '';
        }).filter((s) => s.length >= 6))]
        : []);

      let effFcTextContent = textContent;
      let effFcMediaList = Array.isArray(mediaList) ? [...mediaList] : [];
      let effFcForwardIds = [...allForwardIds];
      let resolvedQuoteMeta = quotedMetaList[0] || null;
      const findLocalMsgByMessageId = (msgId) => {
        if (!msgId) return null;
        for (const pool of [st.recentMessages, st.unread]) {
          if (!Array.isArray(pool)) continue;
          const hit = pool.findLast((m) => m && !m.recalled && String(m.messageId ?? '') === String(msgId));
          if (hit) return hit;
        }
        return null;
      };
      const localQuotedMsg = replySegIds.length > 0 ? findLocalMsgByMessageId(replySegIds[0]) : null;
      if (replySegIds.length > 0 && localQuotedMsg) {
        if (!effFcMediaList.length && Array.isArray(localQuotedMsg.media) && localQuotedMsg.media.length) {
          effFcMediaList = [...localQuotedMsg.media].slice(0, MAX_MEDIA_COUNT);
        }
        if (Array.isArray(localQuotedMsg.forwardIds) && localQuotedMsg.forwardIds.length) {
          effFcForwardIds = [...new Set([...effFcForwardIds, ...localQuotedMsg.forwardIds])];
        }
      }

      // 先探测是否命中求真；若用户引用了更早历史消息且 280ms 入站预算内超时未取到引用详情，在主动求真分支放宽至 1800ms 二次补取
      let fcTrigger = detectFactCheckTrigger({
        plainContent,
        textContent: effFcTextContent,
        hasForward: effFcForwardIds.length > 0,
        hasMedia: effFcMediaList.length > 0,
        mediaKeys: extractStableMediaKeys(effFcMediaList),
        sessionKey: key,
        config: isAtOnlyForFc ? { ...fcCfg, autoSniff: false } : fcCfg,
        atOnly: isAtOnlyForFc,
        explicitAtBot: explicitAtSelfForRepeat,
        now: Date.now(),
        lastAutoAt: factCheckAutoCooldown.get(key) || 0,
      });

      if (
        fcTrigger.triggered
        && fcTrigger.mode === 'manual'
        && replySegIds.length > 0
        && !resolvedQuoteMeta
        && !localQuotedMsg
        && typeof resolveReplyInfo === 'function'
      ) {
        try {
          const lateInfo = await withTimeout(
            resolveReplyInfo(kind, id, replySegIds[0], event.self_id, incomingChannel),
            1800,
            'factCheckQuoteFallback',
          );
          if (lateInfo && typeof lateInfo === 'object') {
            resolvedQuoteMeta = {
              messageId: replySegIds[0],
              seq: null,
              sender: String(lateInfo.sender || ''),
              text: String(lateInfo.text || ''),
              userId: lateInfo.userId ?? null,
              forwardIds: Array.isArray(lateInfo.forwardIds) ? [...lateInfo.forwardIds] : [],
              media: Array.isArray(lateInfo.media) ? [...lateInfo.media] : [],
            };
            if (resolvedQuoteMeta.media.length && !effFcMediaList.length) {
              effFcMediaList = resolvedQuoteMeta.media.slice(0, MAX_MEDIA_COUNT);
            }
            if (resolvedQuoteMeta.forwardIds.length) {
              effFcForwardIds = [...new Set([...effFcForwardIds, ...resolvedQuoteMeta.forwardIds])];
            }
            if (effFcTextContent.includes('[引用消息]') && (resolvedQuoteMeta.sender || resolvedQuoteMeta.text)) {
              const qParts = [resolvedQuoteMeta.sender, resolvedQuoteMeta.text].filter(Boolean);
              effFcTextContent = effFcTextContent.replace('[引用消息]', `[引用 ${qParts.join('：')}]`);
            }
            fcTrigger = detectFactCheckTrigger({
              plainContent,
              textContent: effFcTextContent,
              hasForward: effFcForwardIds.length > 0,
              hasMedia: effFcMediaList.length > 0,
              mediaKeys: extractStableMediaKeys(effFcMediaList),
              sessionKey: key,
              config: isAtOnlyForFc ? { ...fcCfg, autoSniff: false } : fcCfg,
              atOnly: isAtOnlyForFc,
              explicitAtBot: explicitAtSelfForRepeat,
              now: Date.now(),
              lastAutoAt: factCheckAutoCooldown.get(key) || 0,
            });
          }
        } catch {}
      }

      if (fcTrigger.triggered) {
        // 若引用解析或二次补取拿到了被引用图片/转发，同步写回当前入库消息与 messageMediaStore，确保快照预缓存与 qq_get_message_images 均可直接读取
        if (replySegIds.length > 0) {
          if (incoming && effFcTextContent !== incoming.text) {
            incoming.text = effFcTextContent;
          }
          if (effFcMediaList.length > 0) {
            if (incoming && (!Array.isArray(incoming.media) || incoming.media.length === 0)) {
              incoming.media = [...effFcMediaList];
              incoming.hasMedia = true;
            }
            let mediaByRef = messageMediaStore.get(key);
            if (!mediaByRef) {
              mediaByRef = new Map();
              messageMediaStore.set(key, mediaByRef);
            }
            for (const refKey of [messageRef, incoming?.seq != null ? String(incoming.seq) : '', replySegIds[0], localQuotedMsg?.seq != null ? String(localQuotedMsg.seq) : ''].filter(Boolean)) {
              if (!mediaByRef.has(refKey)) mediaByRef.set(refKey, effFcMediaList);
            }
          }
          if (effFcForwardIds.length > 0 && incoming && (!Array.isArray(incoming.forwardIds) || incoming.forwardIds.length === 0)) {
            incoming.forwardIds = [...effFcForwardIds];
            incoming.hasForward = true;
          }
        }

        const cachedFc = fcTrigger.fingerprint && factCheckStore
          ? factCheckStore.lookupCache(fcTrigger.fingerprint, fcCfg.cacheHours)
          : null;
        if (cachedFc) {
          if (fcTrigger.mode === 'auto' && !isDebunkVerdict(cachedFc.verdict)) {
            appendActivity(`${key} [fact_check] 命中历史真/未定论缓存（自动模式静默跳过）`);
          } else {
            const snapSeq = readThroughSeqV2(st);
            let sentOk = false;
            try {
              sentOk = Boolean(await sendToQQ(key, cachedFc.reply, { ai: false }));
            } catch {
              sentOk = false;
            }
            if (sentOk && lastSendSucceeded(key)) {
              recordSentMessagesV2(key, [cachedFc.reply]);
              acknowledgeMessagesV2(st, snapSeq);
              saveSocialV2State({ key });
              appendActivity(`${key} [fact_check] 命中 24h 缓存，0 Token 秒回辟谣卡`);
              log(`[fact_check] ${key} 命中 24h 缓存 (${fcTrigger.mode})，0 Token 秒回`);
            } else {
              appendActivity(`${key} [fact_check] 24h 缓存辟谣卡发送失败，保留未读水位`);
              log(`[fact_check] ${key} 24h 缓存辟谣卡发送失败，未推进已读水位`);
            }
            return;
          }
        } else {
          const hasExplicitQuote = replySegIds.length > 0;
          const selfCarriesPayload = effFcMediaList.length > 0 || effFcForwardIds.length > 0;
          let targetForwardIds = [];
          let targetHasMedia = false;
          let quotedTarget = null;
          let targetMessageRefs = [];

          if (hasExplicitQuote) {
            const qId = replySegIds[0];
            targetForwardIds = [...effFcForwardIds];
            targetHasMedia = effFcMediaList.length > 0 || Boolean(localQuotedMsg?.hasMedia);
            const imgMsgId = effFcMediaList.length > 0 && messageRef
              ? messageRef
              : String(localQuotedMsg?.messageId || qId);
            quotedTarget = {
              messageId: qId,
              seq: localQuotedMsg?.seq ?? resolvedQuoteMeta?.seq ?? null,
              imageMessageId: targetHasMedia ? imgMsgId : '',
              sender: String(resolvedQuoteMeta?.sender || localQuotedMsg?.sender || ''),
              preview: String(resolvedQuoteMeta?.text || localQuotedMsg?.plain || localQuotedMsg?.text || '')
                .replace(/\s*\[画面:[^\]]*\]/g, '')
                .trim()
                .slice(0, 120),
              hasMedia: targetHasMedia,
              forwardIds: targetForwardIds,
            };
            targetMessageRefs = [...new Set([
              messageRef,
              incoming?.seq != null ? String(incoming.seq) : '',
              qId,
              localQuotedMsg?.seq != null ? String(localQuotedMsg.seq) : '',
            ].filter(Boolean))];
          } else if (selfCarriesPayload) {
            targetForwardIds = [...effFcForwardIds];
            targetHasMedia = effFcMediaList.length > 0;
            targetMessageRefs = [...new Set([
              messageRef,
              incoming?.seq != null ? String(incoming.seq) : '',
            ].filter(Boolean))];
          } else {
            const priorUnread = (Array.isArray(st.unread) ? st.unread : [])
              .filter((m) => m && !m.isSelf && m !== incoming)
              .slice(-3);
            const latestPayloadMsg = [...priorUnread].reverse().find(
              (m) => m?.hasMedia || (Array.isArray(m?.media) && m.media.length > 0) || (Array.isArray(m?.forwardIds) && m.forwardIds.length > 0),
            );
            if (latestPayloadMsg) {
              targetForwardIds = Array.isArray(latestPayloadMsg.forwardIds) ? [...latestPayloadMsg.forwardIds] : [];
              targetHasMedia = Boolean(latestPayloadMsg.hasMedia || (Array.isArray(latestPayloadMsg.media) && latestPayloadMsg.media.length > 0));
              targetMessageRefs = [...new Set([
                latestPayloadMsg.messageId != null ? String(latestPayloadMsg.messageId) : '',
                latestPayloadMsg.seq != null ? String(latestPayloadMsg.seq) : '',
              ].filter(Boolean))];
            }
          }

          const directive = buildFactCheckDirective({
            mode: fcTrigger.mode,
            sender,
            hasForward: targetForwardIds.length > 0,
            forwardIds: targetForwardIds,
            hasMedia: targetHasMedia,
            quotedTarget,
          });
          pendingFactCheckByKey.set(key, {
            fingerprint: fcTrigger.fingerprint,
            mode: fcTrigger.mode,
            preview: plainContent.slice(0, 80),
            directive,
            quotedTarget,
            targetMessageRefs,
            hasMedia: targetHasMedia,
            mediaFetched: false,
            mediaOffloaded: false,
            mediaReadInTurn: false,
            turnActive: false,
            deferredSave: null,
            at: Date.now(),
          });
          if (fcTrigger.mode === 'auto') {
            pendingFactCheckPrevCooldown.set(key, factCheckAutoCooldown.get(key) || 0);
            factCheckAutoCooldown.set(key, Date.now());
          }
          st.bootstrapSent = true;
          saveSocialV2State({ key });
          scheduleWakeV2(key, fcTrigger.mode === 'manual' ? 'fact_check' : 'fact_check_auto');
          appendActivity(`${key} [fact_check] 触发${fcTrigger.mode === 'manual' ? '主动求真' : '自动嗅探'}（${(fcTrigger.matchedSignals || []).join(', ')}）`);
          return;
        }
      }


      if (
        kind === 'group'
        && !isAtOnlyGroup
        && !quoteTargetIsSelf
        && !explicitAtSelfForRepeat
        && !hasAtAllWithoutExplicitSelf(event?.message, event?.self_id ?? selfUserId)
      ) {
        const hit = repeatChain.observe(key, event.user_id, plainContent, cfg.socialV2?.repeatChain, Date.now(), event.message);
        if (hit.shouldRepeat && hit.text) {
          void sendToQQ(key, hit.text, { ai: false, segments: hit.segments }).catch(() => {});
          recordSentMessagesV2(key, [hit.text]);
          appendActivity(`${key} [repeat_chain] 0 Token 跟风复读：${hit.text}`);
          log(`[repeat_chain] ${key} 触发 0 Token 跟风复读: ${hit.text}`);
          return;
        }
      }
      if (!st.bootstrapSent && !isAtOnlyGroup) {
        if (kind === 'group' && hasAtAllWithoutExplicitSelf(event?.message, event?.self_id ?? selfUserId)) {
          appendActivity(`${key} [reserved2] 忽略 @全体成员 群公告首次唤醒`);
          return;
        }
        st.bootstrapSent = true;
        saveSocialV2State({ key });
        scheduleWakeV2(key, 'bootstrap');
      } else {
        const reason = evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf);
        if (reason) {
          if (mediaList.length > 0 && typeof warmIncomingMediaForWake === 'function') {
            try { warmIncomingMediaForWake(key, messageRef ?? incoming?.seq, mediaList); } catch {}
          }
          if (!st.bootstrapSent) {
            st.bootstrapSent = true;
            saveSocialV2State({ key });
          }
          const isDirect = isPrivateSessionKey(key)
            || explicitAtSelfForRepeat
            || Boolean(quoteTargetIsSelf)
            || isDirectedWakeReason(reason);
          const sjDriver = cfg.socialV2?.silenceJudge?.judgeDriver || 'hybrid';
          const useLlmSilence = Boolean(
            sjDriver !== 'rule-only'
            && cfg.semanticAux?.enabled
            && (cfg.semanticAux?.llmSilenceJudgeEnabled || sjDriver === 'llm-all')
          );
          const judge = await silenceJudge.evaluateAsync({
            backgroundShadow: true,
            key,
            reason,
            text: plainContent,
            recentMessages: st.recentMessages,
            isDirect,
            llmJudge: useLlmSilence ? (args) => semanticAux.judgeSilenceWithLlm(args) : null,
          });
          if (judge.blocked) {
            appendActivity(`${key} [silence_judge] 旁路拦截低价值唤醒 (score=${judge.score}, ${judge.reason})`);
            log(`[silence_judge] ${key} 0 Token 拦截唤醒 (${reason}, score=${judge.score}, ${judge.reason})`);
          } else {
            // atMention 还可能来自引用。只有正常入站、刚刚通过去重及全部消息钩子的
            // 单条显式 @ + 纯文字才附带一次性提示；不写入快照、排队项或回放。
            const direct = cfg.socialV2?.fastPath?.directAtTurbo === true && reason === 'atMention'
              && incoming && ticket.liveOneBot && !ticket.recalled && !ticket.previous
              && ticket.lane?.pending.size === 1 && incomingChannel === 'qq' && kind === 'group'
              && event.post_type === 'message' && event.message_type === 'group' && event.sub_type === 'normal'
              && Math.abs(receivedAt - Number(event.time) * 1000) <= 5000
              && /^-?[1-9]\d*$/.test(ticket.id) && /^[1-9]\d*$/.test(String(event.user_id))
              && explicitAtSelfForRepeat && String(event.self_id) === String(selfUserId)
              && event.message.length === 2 && event.message[0]?.type === 'at'
              && event.message[1]?.type === 'text' && typeof event.message[1].data?.text === 'string'
              && !quoteTargetIsSelf && !mediaList.length && !allForwardIds.length;
            if (direct) {
              scheduleWakeV2(key, reason, null, {
                msg: incoming, text: event.message[1].data.text.trim(),
                intakeClear: () => !intake.has(key) && getSelfUserId() === selfUserId,
              });
            } else {
              scheduleWakeV2(key, reason);
            }
          }
        } else {
          extendPendingMessageMergeV2(key, st);
        }
      }
      appendActivity(`${key} [reserved2] 消息已入未读：${textContent.slice(0, 80)}`);
      return;
    }

    await routeNonV2IncomingMessage({
      key,
      kind,
      event,
      cfg,
      textContent,
      plainContent,
      mediaList,
      messageRef,
      quoteTargetIsSelf,
      isOwner,
    });
  }

  async function handlePokeNotice(event) {
    if (event && event.sub_type === 'poke') {
      const pokeChannel = event?._channel === 'wechat' ? 'wechat' : 'qq';
      const groupId = event.group_id ?? event.groupId ?? null;
      const kind = groupId != null ? 'group' : 'private';
      const key = groupId != null ? convKey('group', String(groupId), pokeChannel) : '';
      if (kind === 'group' && resolveSessionWakeOverrideV2(key)?.preset === 'at_only') return;
    }
    const cfg = typeof getCfg === 'function' ? getCfg() : {};
    return handlePokeNoticeImpl(event, cfg);
  }

  return {
    preprocessIncomingMessage,
    recallIncoming,
    handleAdminSlashCommand,
    routeNonV2IncomingMessage,
    handlePokeNoticeImpl,
    handleIncoming,
    handlePokeNotice,
  };
}
