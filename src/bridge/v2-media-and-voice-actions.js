import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordSmartChimeReply } from '../group-enhancements.js';
import { truncateText } from '../md-to-plain.js';
import { stripHiddenProactiveTags } from '../owner-proactive.js';
import { parsePlatformKey, isGroupSessionKey } from '../platform-key.js';
import { executeOneBotPoke, resolveGroupPokeTargetUid } from '../onebot-client.js';
import { compressImageForSticker } from '../media-normalize.js';
import { SENSITIVE_RE } from '../sensitive.js';
import { evaluateReplyGuard } from '../v2-hybrid-speedup.js';
import { safeFetchBuffer } from '../safe-fetch.js';
import { getImageDimensions, mimeFromBuffer } from './media-pipeline.js';
import { resolveAudioProcessing } from '../send-voice-lib.js';
import { normalizeTtsConfig, stripTtsPerformanceMarkup, synthesizeSpeech } from '../tts-engine.js';
import { createAutoVoiceAbortError, hasRecentCrossChannelEcho } from './outbound-reply-pipeline.js';
import {
  buildResearchPrompt,
  parseResearchJson,
  normalizeSlangScope,
  SLANG_STATUS,
} from '../slang-learner.js';
import {
  stickerForScope,
  markStickerUsed,
} from '../sticker-lib.js';
import { shouldAttachSelfRefForMessage } from '../ref-image-lib.js';
import { extractRoleMetadata } from '../role-card.js';
import { escapeCqText, sleep } from './bootstrap-fs-and-lock.js';

export function createMediaAndVoiceActions(deps) {
  const {
    ROOT,
    CODE_ROOT,
    STATE_DIR,
    MAX_MEDIA_BYTES,
    MAX_MEDIA_PIXELS,
    MEDIA_FETCH_ALLOW_PORTS,
    cfg,
    api,
    isAgyBackend,
    sqliteMemory,
    botPermissions,
    refImageStore,
    markReadCalledKeys,
    sendToolSucceededSessions,
    slangResearchingIds,
    activeSendChainStore,
    getBot,
    getBotForKey,
    getState,
    getDshReady,
    getStickerEntries,
    setStickerEntries,
    getSlangEntries,
    getSelfDisplayName,
    getSocialV2State,
    saveSocialV2State,
    isOwnerQqSessionKey,
    isOwnerChatSessionKey = isOwnerQqSessionKey,
    onOwnerPrivateSentV2,
    onOwnerRawSleepTagV2,
    voiceCfg,
    resolveVoicePathForV2,
    voiceBudgetCheck,
    voiceBudgetCommit,
    sendVoiceV2,
    redactKnownTokensOnly,
    shouldAuditKey,
    hasKnownTokenFragment,
    isSleepingConfigV2,
    preSleepWaitBlockedV2,
    onManualWebImageSent = null,
    acknowledgeMessagesV2,
    ensureWakeableV2,
    cancelReplyCheckV2,
    sendMessagesV2,
    recordSentMessagesV2,
    captureSendGuard,
    assertGroupMember = null,
    v2ToolEnabled = null,
    getStickerImageData,
    readStickerImageBuffer,
    saveStickerStoreSafe,
    sendChainKey,
    sendChainFor,
    rememberSendChain,
    resolveSessionRole,
    canonicalV2Key,
    ensureSlangLearnerSession,
    waitLearnerTurn,
    saveSlangStore,
    invalidateSlangLearnerSession,
    ownerContext = null,
    randInt,
    appendActivity,
    log,
    sessionRegistry = null,
  } = deps;

  let state = {};
  let stickerEntries = [];
  let slangEntries = [];
  let selfDisplayName = '';
  let dshReady = false;
  let bot = null;

  function recordVoiceSentV2(key, sent, label) {
    const st = getSocialV2State(key);
    const display = label || `[语音 ${sent.detail}]`;
    const nowVoice = Date.now();
    const activeScopeId = ownerContext?.isTargetKey?.(key) ? ownerContext.getActiveScopeId(key) : '';
    const entry = {
      messageId: sent.messageId ? String(sent.messageId) : null,
      ...(activeScopeId ? { scopeId: activeScopeId } : {}),
      sender: '我',
      text: truncateText(display, 200),
      plain: truncateText(display, 200),
      quoteTargetIsSelf: false,
      isOwner: false,
      ownerLabel: '',
      isSelf: true,
      time: nowVoice,
      at: nowVoice,
    };
    st.recentMessages.push(entry);
    if (st.recentMessages.length > 200) st.recentMessages = st.recentMessages.slice(-200);
    st.lastAiReplyAt = entry.at;
    st.lastActionAt = entry.at;
    st.wakeConfig.noActionCount = 0;
    if (isGroupSessionKey(key)) {
      recordSmartChimeReply(st, { count: 1, now: entry.at });
    }
    if ((typeof isOwnerChatSessionKey === 'function' ? isOwnerChatSessionKey : isOwnerQqSessionKey)(key)) {
      onOwnerPrivateSentV2(key, st, [display]);
    }
    if (ownerContext?.isTargetKey?.(key)) {
      ownerContext.recordDeliveredText(key, [display]);
    }
    saveSocialV2State({ key });
    if (cfg.socialV2?.memoryV2?.enabled !== false && !ownerContext?.isTargetKey?.(key)) {
      sqliteMemory.recordEvent({
        scope: key,
        groupId: isGroupSessionKey(key) ? (parsePlatformKey(key)?.id || '') : '',
        userId: '',
        nickname: '我',
        text: entry.text,
        isSelf: true,
        isDirectToBot: false,
        ts: entry.at,
      });
    }
  }

  async function verifyVoiceMessageSent(messageId, key = '') {
    if (!messageId) return null;
    try {
      const liveBot = typeof getBot === 'function' ? getBot() : bot;
      const targetBot = key ? getBotForKey(key) : liveBot;
      const msgData = await targetBot.call('get_msg', { message_id: Number(messageId) }, { timeoutMs: 30000 });
      const segments = Array.isArray(msgData?.message) ? msgData.message : [];
      const record = segments.find((s) => s?.type === 'record');
      if (!record) return null;
      return {
        confirmed: true,
        duration: record.data?.duration != null ? Number(record.data.duration) : null,
      };
    } catch (error) {
      log(`[voice] 发送后回读校验失败（不影响已发送）：${error?.message ?? error}`);
      return null;
    }
  }

  async function sendVoiceForV2(key, voiceRef, { label = '', verify = null, readback = false, audio = null } = {}) {
    const vc = voiceCfg();
    if (!vc.enabled) throw new Error('语音功能已关闭（socialV2.voice.enabled=false）');
    const resolved = resolveVoicePathForV2(voiceRef);
    if (audio) resolveAudioProcessing({ volume: audio.volume ?? vc.defaultVolume, normalize: audio.normalize === true, loudness: audio.loudness ?? vc.loudness });
    voiceBudgetCheck(key, vc);
    const sent = await sendVoiceV2(key, resolved.path, { guard: true, audit: true, audio });
    voiceBudgetCommit(key);
    recordVoiceSentV2(key, sent, label);
    log(`[voice] ${key} 已发送语音 ${path.basename(resolved.path)} (${sent.detail}, messageId=${sent.messageId ?? '?'})`);
    appendActivity(`${key} [voice] 发送语音 ${path.basename(resolved.path)} (${sent.detail})`);
    let readbackText = null;
    const wantReadback = readback === true;
    if (wantReadback && sent.messageId) {
      try {
        const pttData = await getBotForKey(key).call('fetch_ptt_text', { message_id: String(sent.messageId) }, { timeoutMs: 30000 });
        readbackText = pttData?.text ?? '';
      } catch (error) {
        log(`[voice] 语音转写回读失败（不影响已发送）：${error?.message ?? error}`);
      }
    }
    const wantVerify = verify === true || (verify !== false && vc.autoReadback);
    const verification = wantVerify ? await verifyVoiceMessageSent(sent.messageId, key) : null;
    return { ...sent, key, file: resolved.path, via: resolved.via, verification, readback: readbackText };
  }

  const recentSpeakDedup = new Map();
  const SPEAK_DEDUP_WINDOW_MS = 30_000;

  async function speakVoiceV2(key, text, { throughSeq = null, instructions = '', signal = null, autoVoiceGuard = null, isAutoVoice = false, allowRepeatText = false, fetchImpl = undefined } = {}) {
    const liveState = typeof getState === 'function' ? getState() : state;
    const ttsCfg = normalizeTtsConfig(cfg.socialV2?.voice?.tts ?? {});
    if (!ttsCfg.enabled) {
      throw new Error('AI 语音合成（TTS）尚未启用，请先在控制台打开「AI 语音条合成」开关');
    }
    const vc = voiceCfg();
    const origVoiceText = String(text ?? '').trim();
    if (/\[sleep\]/i.test(origVoiceText)) {
      onOwnerRawSleepTagV2(key);
    }
    const rawText = stripHiddenProactiveTags(origVoiceText);
    if (!rawText) throw new Error('语音内容不能为空（请勿仅传入 [SKIP]/[SLEEP] 隐藏标记）');
    const safeText = redactKnownTokensOnly(rawText);
    const auditVoice = shouldAuditKey(key);
    const runVoiceGuard = (val) => (typeof evaluateReplyGuard === 'function'
      ? evaluateReplyGuard(val, { shouldAudit: auditVoice, hasKnownTokenFragment })
      : { allowed: !auditVoice || !hasKnownTokenFragment(val), reason: 'token_fragment' });
    const textGuard = runVoiceGuard(safeText);
    if (!textGuard.allowed || (auditVoice && SENSITIVE_RE.test(safeText))) {
      throw new Error(`语音内容疑似包含敏感信息或违规标记（${textGuard.reason || 'sensitive_pattern'}），已拒绝合成发送`);
    }
    const rawInst = typeof instructions === 'string' ? instructions.trim().slice(0, 300) : '';
    const safeInst = rawInst ? redactKnownTokensOnly(rawInst) : '';
    if (safeInst) {
      const instGuard = runVoiceGuard(safeInst);
      if (!instGuard.allowed || (auditVoice && SENSITIVE_RE.test(safeInst))) {
        throw new Error(`语音表演指令疑似包含敏感信息或违规标记（${instGuard.reason || 'sensitive_pattern'}），已拒绝合成发送`);
      }
    }

    const activeRoleName = typeof resolveSessionRole === 'function'
      ? String(resolveSessionRole(key) || '').trim()
      : '';
    const normText = safeText.replace(/\s+/g, ' ').trim();
    const dedupParts = [normText];
    if (activeRoleName) dedupParts.push(`__role__:${activeRoleName}`);
    if (safeInst) dedupParts.push(`__inst__:${safeInst}`);
    const dedupSig = dedupParts.join('\n');
    const nowMs = Date.now();
    const prevSpeak = recentSpeakDedup.get(key);
    if (prevSpeak && (nowMs - prevSpeak.at) <= SPEAK_DEDUP_WINDOW_MS && prevSpeak.normText === dedupSig) {
      log(`[tts] ${key} 30 秒内重复请求相同语音（已拦截防重发）: ${normText.slice(0, 40)}`);
      return {
        ...prevSpeak.result,
        ok: true,
        key,
        deduplicated: true,
      };
    }

    const advanceSeqIfNeeded = () => {
      const seqNum = Number(throughSeq);
      if (!(Number.isSafeInteger(seqNum) && seqNum > 0)) {
        return { markedRead: false, markedCount: 0 };
      }
      try {
        const st = getSocialV2State(key);
        const canAutoFinish = !(isSleepingConfigV2(st.wakeConfig) && preSleepWaitBlockedV2(st, key));
        const markedCount = acknowledgeMessagesV2(st, seqNum);
        if (!canAutoFinish) {
          saveSocialV2State({ key });
          return { markedRead: false, markedCount };
        }
        if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) st.wakeConfig.infinite = true;
        ensureWakeableV2(st, { key });
        st.wakeConfig.confirmedAt = Date.now();
        st.wakeConfig.confirmedBy = 'speak_through_seq';
        cancelReplyCheckV2(key);
        markReadCalledKeys.add(key);
        saveSocialV2State({ key });
        return { markedRead: true, markedCount };
      } catch {
        return { markedRead: false, markedCount: 0 };
      }
    };

    const avGuard = autoVoiceGuard || signal?._autoVoiceGuard || null;
    if (!allowRepeatText) {
      const stForEcho = getSocialV2State(key);
      if (hasRecentCrossChannelEcho(stForEcho?.recentMessages, safeText, { targetChannel: 'voice', nowMs })) {
        const readResEcho = advanceSeqIfNeeded();
        log(`[tts] ${key} 检测到 20 秒内已发送相同文字气泡，已拦截重复语音复述: ${normText.slice(0, 40)}`);
        return {
          ok: true,
          key,
          deduplicated: true,
          deduplicatedAgainstText: true,
          skippedEcho: true,
          fallbackText: false,
          markedRead: readResEcho.markedRead,
          markedCount: readResEcho.markedCount,
        };
      }
    }

    try {
      if (signal?.aborted || avGuard?.cancelled || avGuard?.textFallbackCommitted) throw createAutoVoiceAbortError(signal);
      voiceBudgetCheck(key, vc);
      const cacheDir = path.join(STATE_DIR, 'voice-cache');
      const synth = await synthesizeSpeech({
        text: safeText,
        config: ttsCfg,
        roleName: activeRoleName,
        instructions: safeInst,
        cacheDir,
        ...(typeof fetchImpl === 'function' ? { fetchImpl } : {}),
        signal,
        log,
      });
      if (signal?.aborted || avGuard?.cancelled || avGuard?.textFallbackCommitted) throw createAutoVoiceAbortError(signal);
      const sent = await sendVoiceV2(key, synth.filePath, { guard: true, audit: false, signal, autoVoiceGuard: avGuard });
      voiceBudgetCommit(key);
      rememberSelfSentMessageId(key, sent.messageId);
      if (liveState.sessions?.[key]) {
        sendToolSucceededSessions.add(liveState.sessions[key]);
      }
      const spokenLabel = synth.displayText || cleanTextForTtsFallback(synth.cleanText) || synth.cleanText;
      recordVoiceSentV2(key, sent, `[语音] ${spokenLabel}`);
      const readRes = advanceSeqIfNeeded();
      log(`[tts] ${key} 已发送 ${synth.engineUsed}${synth.hasRoleBinding ? ` (角色声线:${synth.roleName})` : ''} 语音条 (${sent.detail}, messageId=${sent.messageId ?? '?'})`);
      appendActivity(`${key} [tts:${synth.engineUsed}] ${spokenLabel.slice(0, 60)}`);
      const result = {
        ok: true,
        key,
        messageId: sent.messageId ?? null,
        engineUsed: synth.engineUsed,
        roleName: synth.roleName || '',
        hasRoleBinding: Boolean(synth.hasRoleBinding),
        cleanText: synth.cleanText,
        displayText: spokenLabel,
        detail: sent.detail,
        duration: sent.duration,
        fallbackText: false,
        markedRead: readRes.markedRead,
        markedCount: readRes.markedCount,
      };
      recentSpeakDedup.set(key, { normText: dedupSig, at: Date.now(), result });
      if (recentSpeakDedup.size > 100) {
        const oldest = recentSpeakDedup.keys().next().value;
        if (oldest) recentSpeakDedup.delete(oldest);
      }
      return result;
    } catch (err) {
      const isAborted = Boolean(
        signal?.aborted
        || avGuard?.cancelled
        || avGuard?.textFallbackCommitted
        || err?.name === 'AbortError'
        || err?.code === 'AUTO_VOICE_TIMEOUT'
        || err?.code === 'AUTO_VOICE_ABORTED'
        || err?.code === 'ABORT_ERR'
      );
      if (isAborted || isAutoVoice || !ttsCfg.fallbackToText) throw err;
      const reason = err?.message ?? String(err);
      log(`[tts] ${key} 语音合成/发送失败（${reason}），按兜底策略降级改发文字`);
      const fallbackMsg = cleanTextForTtsFallback(safeText);
      if (!fallbackMsg) throw err;
      const fbGuard = runVoiceGuard(fallbackMsg);
      if (!fbGuard.allowed) throw err;
      await sendMessagesV2(key, [fallbackMsg], []);
      recordSentMessagesV2(key, [fallbackMsg]);
      const readRes = advanceSeqIfNeeded();
      return {
        ok: true,
        key,
        fallbackText: true,
        fallbackReason: reason,
        text: fallbackMsg,
        markedRead: readRes.markedRead,
        markedCount: readRes.markedCount,
      };
    }
  }

  function cleanTextForTtsFallback(raw) {
    return stripTtsPerformanceMarkup(raw).slice(0, 220);
  }

  const selfSentMessageIds = new Map();
  function rememberSelfSentMessageId(key, messageId) {
    const idStr = messageId != null ? String(messageId).trim() : '';
    if (!key || !idStr) return;
    let list = selfSentMessageIds.get(key);
    if (!list) {
      list = [];
      selfSentMessageIds.set(key, list);
    }
    if (!list.includes(idStr)) {
      list.push(idStr);
      if (list.length > 200) list.splice(0, list.length - 200);
    }
  }
  function isSelfSentMessageId(key, messageId) {
    const idStr = messageId != null ? String(messageId).trim() : '';
    if (!key || !idStr) return false;
    const list = selfSentMessageIds.get(key);
    return Array.isArray(list) && list.includes(idStr);
  }

  const stickerBase64Lru = new Map();
  const localFileUriRejectedPeers = new Set();

  function detectExplicitLoopbackBotPeer(targetBot) {
    if (!targetBot || typeof targetBot !== 'object') return '';
    if (targetBot.isLoopbackPeer === true) return String(targetBot.peerId || 'loopback:explicit');
    const addrCandidates = [
      targetBot.httpUrl,
      targetBot.wsUrl,
      targetBot.remoteAddress,
      targetBot._activePeerAddress,
    ].filter((x) => typeof x === 'string' && x.trim());
    for (const raw of addrCandidates) {
      const s = raw.trim();
      if (/^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1|localhost)$/i.test(s)) return s.toLowerCase();
      try {
        const u = new URL(s);
        const h = String(u.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
        if (h === '127.0.0.1' || h === 'localhost' || h === '::1') return `${u.protocol}//${u.host}`;
      } catch {}
    }
    return '';
  }

  function resolveLocalStickerFileUri(targetBot, entry, options = {}) {
    if (cfg?.socialV2?.fastPath?.localMediaFileUri === false) return null;
    if (options?.preferLocalFileUri === false) return null;
    const localPath = typeof entry?.localPath === 'string' ? entry.localPath.trim() : '';
    if (!localPath || !path.isAbsolute(localPath)) return null;
    const peerKey = detectExplicitLoopbackBotPeer(targetBot);
    if (!peerKey || localFileUriRejectedPeers.has(peerKey)) return null;
    try {
      const st = fs.statSync(localPath);
      if (!st.isFile() || st.size <= 0) return null;
      return { fileUri: pathToFileURL(localPath).href, peerKey };
    } catch {
      return null;
    }
  }
  const MAX_STICKER_B64_CACHE = 48;
  let stickerSaveDebounceTimer = null;
  function scheduleSaveStickerStoreDeferred() {
    if (stickerSaveDebounceTimer) return;
    stickerSaveDebounceTimer = setTimeout(() => {
      stickerSaveDebounceTimer = null;
      try { saveStickerStoreSafe(); } catch {}
    }, 350);
    stickerSaveDebounceTimer.unref?.();
  }

  async function sendStickerV2(key, stickerRef, options = {}) {
    const assertSendAllowed = captureSendGuard(key, { ai: true, explicitAllow: true });
    const entry = await getStickerImageData(stickerRef, key);
    const url = entry.url;
    if (!url) throw new Error(`表情 ${entry.id} 没有可发送的图片地址`);
    const partsSticker = parsePlatformKey(key);
    if (!partsSticker) throw new Error(`无效会话 key: ${key}`);
    const { kind, id } = partsSticker;
    if (kind === 'group') {
      const perm = botPermissions.evaluate({ action: 'sendSticker', actorRole: 'autonomous', groupId: id, sessionKey: key, commit: true });
      if (!perm.allowed) throw new Error(perm.reason || '权限矩阵禁止发送表情');
    }
    const segments = [];
    const replyToMessageId = options.replyToMessageId;
    const atUserId = options.atUserId;
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    const targetBotForSticker = getBotForKey(key);
    const cacheKey = `${entry.id || ''}::${entry.url || ''}::${entry.localPath || ''}`;
    const ensureBase64EncodedSticker = async () => {
      let b64 = stickerBase64Lru.get(cacheKey) || '';
      if (b64) {
        stickerBase64Lru.delete(cacheKey);
        stickerBase64Lru.set(cacheKey, b64);
        return b64;
      }
      let image;
      try {
        image = await readStickerImageBuffer(entry);
      } catch (error) {
        throw new Error(`表情 ${entry.id} 的图片读取失败：${error?.message ?? error}`);
      }
      b64 = 'base64://' + image.buffer.toString('base64');
      if (b64.length <= 2_800_000) {
        stickerBase64Lru.set(cacheKey, b64);
        while (stickerBase64Lru.size > MAX_STICKER_B64_CACHE) {
          const oldest = stickerBase64Lru.keys().next().value;
          if (oldest === undefined) break;
          stickerBase64Lru.delete(oldest);
        }
      }
      return b64;
    };

    const localFastUri = resolveLocalStickerFileUri(targetBotForSticker, entry, options);
    let encodedFile = localFastUri ? localFastUri.fileUri : await ensureBase64EncodedSticker();
    const imageSegData = {
      file: encodedFile,
      sub_type: 1,
      subType: 1,
      summary: '[动画表情]',
    };
    segments.push({ type: 'image', data: imageSegData });
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const buildParams = () => (kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments });
    const callBotWithLocalUriFallback = async () => {
      const botInst = getBotForKey(key);
      try {
        return await botInst.call(action, buildParams(), { timeoutMs: 20000 });
      } catch (err) {
        if (!localFastUri) throw err;
        localFileUriRejectedPeers.add(localFastUri.peerKey);
        imageSegData.file = await ensureBase64EncodedSticker();
        return await botInst.call(action, buildParams(), { timeoutMs: 20000 });
      }
    };

    const isInlineChain = options?.inlineOnCurrentChain === true
      || activeSendChainStore.getStore() === sendChainKey(key);
    const delayBeforeSendMs = Number.isFinite(Number(options?.customDelayMs))
      ? Math.max(0, Math.round(Number(options.customDelayMs)))
      : (isInlineChain ? 0 : randInt(800, 2000));
    let data;
    if (isInlineChain) {
      if (delayBeforeSendMs > 0) await sleep(delayBeforeSendMs);
      assertSendAllowed();
      data = await callBotWithLocalUriFallback();
    } else {
      let sendResolve;
      let sendReject;
      const sendResult = new Promise((resolve, reject) => {
        sendResolve = resolve;
        sendReject = reject;
      });
      let sendChain = sendChainFor(key).then(async () => {
        try {
          if (delayBeforeSendMs > 0) await sleep(delayBeforeSendMs);
          assertSendAllowed();
          const resp = await callBotWithLocalUriFallback();
          sendResolve(resp);
        } catch (error) {
          sendReject(error);
        }
      });
      rememberSendChain(key, sendChain);
      data = await sendResult;
    }
    const curEntries = typeof getStickerEntries === 'function' ? getStickerEntries() : stickerEntries;
    const updated = markStickerUsed(curEntries, entry.id, 'sticker');
    if (typeof setStickerEntries === 'function') setStickerEntries(updated.entries);
    else stickerEntries = updated.entries;
    scheduleSaveStickerStoreDeferred();
    rememberSelfSentMessageId(key, data?.message_id);
    return { entry: stickerForScope(updated.entry, key), messageId: data?.message_id ?? null };
  }

  const selfRefShownSessions = new Set();

  function resolveRoleBoundRasterAvatar(roleName) {
    const rn = String(roleName || '').trim();
    if (!rn || rn.includes('..') || rn.includes('/') || rn.includes('\\')) return '';
    try {
      const roleFp = path.join(ROOT, 'roles', `${rn}.md`);
      if (!fs.existsSync(roleFp)) return '';
      const meta = extractRoleMetadata(fs.readFileSync(roleFp, 'utf8'), rn);
      if (!meta.avatar || !/\.(?:png|jpe?g|webp)$/i.test(meta.avatar)) return '';
      const baseDir = path.resolve(STATE_DIR, 'role-avatars');
      const avFp = path.resolve(baseDir, meta.avatar);
      if (avFp.startsWith(baseDir + path.sep) && fs.existsSync(avFp)) return avFp;
    } catch {}
    return '';
  }

  function resolveSelfAvatarPath(sessionKey = '') {
    const ck = sessionKey && typeof canonicalV2Key === 'function' ? canonicalV2Key(sessionKey) : String(sessionKey || '').trim();
    if (ck) {
      try {
        const rsRaw = fs.existsSync(path.join(STATE_DIR, 'role.json'))
          ? JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'role.json'), 'utf8'))
          : null;
        const ovRole = rsRaw?.overrides?.[ck];
        if (ovRole) {
          const ovAvatar = resolveRoleBoundRasterAvatar(ovRole);
          if (ovAvatar) return ovAvatar;
        }
      } catch {}
    }
    const customSelf = refImageStore.getSelfEntry();
    if (customSelf?.filePath && fs.existsSync(customSelf.filePath)) {
      return customSelf.filePath;
    }
    const effRole = typeof resolveSessionRole === 'function' ? resolveSessionRole(ck || '') : '';
    const roleAvatar = resolveRoleBoundRasterAvatar(effRole);
    if (roleAvatar) return roleAvatar;
    const candidates = [
      path.join(ROOT, 'assets', 'cat-avatar.png'),
      path.join(ROOT, 'assets', 'cat-avatar.jpg'),
      path.join(CODE_ROOT, 'assets', 'cat-avatar.png'),
    ];
    return candidates.find((p) => fs.existsSync(p)) || candidates[candidates.length - 1];
  }

  async function getSelfAvatarThumbForSession(sessionKey, images = [], contextText = '') {
    const studioCfg = refImageStore.getStudioConfig({ maskSecret: false });
    if (studioCfg.autoSelfRefInImages === false) return null;
    const roleName = sessionKey ? resolveSessionRole(sessionKey) : '';
    const liveSelfDisp = typeof getSelfDisplayName === 'function' ? getSelfDisplayName() : selfDisplayName;
    const roleNames = [roleName, liveSelfDisp, cfg.workspaceTitle].filter(Boolean);
    const shouldAttach = shouldAttachSelfRefForMessage({
      images,
      contextText,
      roleNames,
      alreadySentInSession: selfRefShownSessions.has(sessionKey),
    });
    if (!shouldAttach) return null;
    const ffmpegPath = process.env.FFMPEG_PATH || cfg.socialV2?.voice?.ffmpegPath || null;
    const thumb = await refImageStore.getSelfThumbCache({
      fallbackFilePath: resolveSelfAvatarPath(),
      compressFn: (buf, opts) => compressImageForSticker(buf, { ...opts, ffmpegPath }),
    });
    if (!thumb) return null;
    selfRefShownSessions.add(sessionKey);
    return thumb;
  }

  async function sendSelfImageV2(key) {
    const assertSendAllowed = captureSendGuard(key, { ai: true, explicitAllow: true });
    const selfPath = resolveSelfAvatarPath();
    if (!fs.existsSync(selfPath)) throw new Error('未找到猫猫形象图片 assets/cat-avatar.png');
    const stat = fs.statSync(selfPath);
    if (stat.size > 8 * 1024 * 1024) throw new Error('形象图片过大（超过 8MB）');
    const buf = fs.readFileSync(selfPath);
    const partsSelfImg = parsePlatformKey(key);
    if (!partsSelfImg) throw new Error(`无效会话 key: ${key}`);
    const { kind, id } = partsSelfImg;
    const segments = [{ type: 'image', data: { file: 'base64://' + buf.toString('base64') } }];
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    let sendResolve;
    let sendReject;
    const sendResult = new Promise((resolve, reject) => { sendResolve = resolve; sendReject = reject; });
    let sendChain = sendChainFor(key).then(async () => {
      try {
        await sleep(randInt(1200, 2600));
        assertSendAllowed();
        const data = await getBotForKey(key).call(action, params, { timeoutMs: 20000 });
        sendResolve(data);
      } catch (error) {
        sendReject(error);
      }
    });
    rememberSendChain(key, sendChain);
    const data = await sendResult;
    rememberSelfSentMessageId(key, data?.message_id);
    return { messageId: data?.message_id ?? null };
  }

  const genImageSendTimes = new Map();
  sessionRegistry?.registerCleanupHooks?.({
    onCleanupKey: (cleanKey) => {
      let cleaned = 0;
      if (selfSentMessageIds.delete(cleanKey)) cleaned += 1;
      if (selfRefShownSessions.delete(cleanKey)) cleaned += 1;
      if (genImageSendTimes.delete(cleanKey)) cleaned += 1;
      for (const dk of [...recentSpeakDedup.keys()]) {
        if (dk === cleanKey || dk.startsWith(`${cleanKey}::`) || dk.startsWith(`${cleanKey}|`)) {
          recentSpeakDedup.delete(dk);
          cleaned += 1;
        }
      }
      return cleaned;
    },
  });

  async function sendGeneratedImageV2(key, imagePath, options = {}) {
    const assertSendAllowed = captureSendGuard(key, { ai: true, explicitAllow: true });
    let rawPath = String(imagePath ?? '').trim();
    if (!rawPath || rawPath.includes('\0')) throw new Error('imagePath 不能为空');
    if (/^file:\/\//i.test(rawPath)) {
      try {
        const u = new URL(rawPath);
        let p = decodeURIComponent(u.pathname || '');
        if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) p = p.slice(1);
        rawPath = p;
      } catch {
        throw new Error('无效的 file:// 图片地址');
      }
    }
    const candidateHomes = [os.homedir()];
    const activeBotHome = String(cfg.agy?.botAgyHome || process.env.BOT_AGY_HOME || '').trim();
    if (activeBotHome) candidateHomes.push(path.resolve(ROOT, activeBotHome));
    const brainRoots = [...new Set(candidateHomes)].flatMap((hDir) =>
      ['antigravity', 'antigravity-cli', 'antigravity-ide'].map((d) =>
        path.resolve(hDir, '.gemini', d, 'brain'),
      ),
    );
    const catWsRoot = path.resolve(ROOT, 'cat-workspace');
    const isInside = (base, target) => {
      const rel = path.relative(base, target);
      return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    const isAllowedPath = (target) => (
      (brainRoots.some((root) => isInside(root, target)) && !target.split(/[\\/]+/).includes('.system_generated'))
      || isInside(catWsRoot, target)
    );

    const normKey = canonicalV2Key(key) || key;
    const ownerSession = isAgyBackend
      ? (api.getLiveStatus?.()?.sessions ?? []).find((s) => (canonicalV2Key(s?.key) || s?.key) === normKey)
      : null;
    const ownerConvId = String(ownerSession?.conversationId || '').trim();
    const baseFileName = path.basename(rawPath);

    let resolved = path.resolve(rawPath);
    if ((!isAllowedPath(resolved) || !fs.existsSync(resolved)) && ownerConvId && /^[A-Za-z0-9_.-]+\.(png|jpe?g|webp|gif)$/i.test(baseFileName)) {
      for (const bRoot of brainRoots) {
        const candidate = path.join(bRoot, ownerConvId, baseFileName);
        if (isAllowedPath(candidate) && fs.existsSync(candidate)) {
          resolved = candidate;
          break;
        }
      }
    }

    if (!/\.(png|jpe?g|webp|gif)$/i.test(resolved)) {
      throw new Error('仅支持发送 png/jpg/jpeg/webp/gif 图片文件');
    }
    if (!isAllowedPath(resolved)) {
      throw new Error('拒绝发送：图片路径不在允许的生图目录内');
    }
    if (!fs.existsSync(resolved)) {
      throw new Error(`生成的图片不存在：${path.basename(resolved)}`);
    }
    const realPath = fs.realpathSync(resolved);
    if (!isAllowedPath(realPath)) {
      throw new Error('拒绝发送：图片真实路径超出允许目录');
    }
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) throw new Error('目标不是普通图片文件');
    if (stat.size > MAX_MEDIA_BYTES) throw new Error(`生成图片过大（超过 ${Math.round(MAX_MEDIA_BYTES / 1024 / 1024)}MB）`);
    const buf = fs.readFileSync(realPath);
    const mimeType = mimeFromBuffer(buf);
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mimeType)) {
      throw new Error('文件内容不是受支持的图片格式');
    }

    const now = Date.now();
    const recent = (genImageSendTimes.get(key) ?? []).filter((t) => now - t < 3600_000);
    const recentMin = recent.filter((t) => now - t < 60_000);
    if (recentMin.length >= 2) throw new Error('生图发送过于频繁（每分钟最多 2 张）');
    if (recent.length >= 10) throw new Error('生图发送已达每小时上限（最多 10 张）');

    const partsGenImg = parsePlatformKey(key);
    if (!partsGenImg) throw new Error(`无效会话 key: ${key}`);
    const { kind, id } = partsGenImg;
    const segments = [];
    const replyToMessageId = options.replyToMessageId;
    const atUserId = options.atUserId;
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    segments.push({ type: 'image', data: { file: 'base64://' + buf.toString('base64') } });

    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    let sendResolve;
    let sendReject;
    const sendResult = new Promise((resolve, reject) => { sendResolve = resolve; sendReject = reject; });
    let sendChain = sendChainFor(key).then(async () => {
      try {
        await sleep(randInt(800, 1800));
        assertSendAllowed();
        const data = await getBotForKey(key).call(action, params, { timeoutMs: 45000 });
        sendResolve(data);
      } catch (error) {
        sendReject(error);
      }
    });
    rememberSendChain(key, sendChain);
    const data = await sendResult;
    rememberSelfSentMessageId(key, data?.message_id);
    genImageSendTimes.set(key, [...recent, Date.now()]);
    return { messageId: data?.message_id ?? null };
  }

  async function sendWebImageV2(key, { imageUrl, fallbackUrl = '', replyToMessageId = null, atUserId = null, caption = '', inlineOnCurrentChain = false, customDelayMs = null, fromPendingRoamCover = false } = {}) {
    if (!fromPendingRoamCover && typeof onManualWebImageSent === 'function') {
      try { onManualWebImageSent(key); } catch {}
    }
    const assertSendAllowed = captureSendGuard(key, { ai: true, explicitAllow: true });
    const primaryUrl = String(imageUrl ?? '').trim();
    const altUrl = String(fallbackUrl ?? '').trim();
    if (!/^https?:\/\//i.test(primaryUrl)) {
      throw new Error('imageUrl 必须为 http(s):// 公网图片链接');
    }
    if (altUrl && !/^https?:\/\//i.test(altUrl)) {
      throw new Error('fallbackUrl 必须为 http(s):// 公网图片链接');
    }
    const safeCaption = String(caption ?? '').trim().slice(0, 300);
    if (safeCaption) {
      const capGuard = evaluateReplyGuard(safeCaption, {
        shouldAudit: shouldAuditKey(key),
        hasKnownTokenFragment,
      });
      if (!capGuard.allowed) {
        throw new Error(capGuard.reason === 'token_fragment' ? '配文包含会话令牌，已阻止发送' : `配文被安全守卫拦截（${capGuard.reason}），已阻止发送`);
      }
    }

    const now = Date.now();
    const recent = (genImageSendTimes.get(key) ?? []).filter((t) => now - t < 3600_000);
    const recentMin = recent.filter((t) => now - t < 60_000);
    if (recentMin.length >= 2) throw new Error('图片发送过于频繁（每分钟最多 2 张）');
    if (recent.length >= 10) throw new Error('图片发送已达每小时上限（最多 10 张）');

    let fetched = null;
    let usedUrl = primaryUrl;
    let usedFallback = false;
    try {
      fetched = await safeFetchBuffer(primaryUrl, MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
    } catch (primaryErr) {
      if (altUrl && altUrl !== primaryUrl) {
        try {
          fetched = await safeFetchBuffer(altUrl, MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
          usedUrl = altUrl;
          usedFallback = true;
        } catch (altErr) {
          throw new Error(`主图与兜底图均抓取失败（主图：${primaryErr?.message ?? primaryErr}；兜底：${altErr?.message ?? altErr}）`);
        }
      } else {
        throw primaryErr;
      }
    }

    const buf = fetched.buffer;
    const dims = getImageDimensions(buf);
    if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
      throw new Error(`图片像素超限（${dims.width}x${dims.height}），已拒绝发送`);
    }
    const mimeType = mimeFromBuffer(buf);
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mimeType)) {
      throw new Error('抓取内容不是受支持的图片格式（PNG/JPEG/GIF/WebP）');
    }

    const partsWebImg = parsePlatformKey(key);
    if (!partsWebImg) throw new Error(`无效会话 key: ${key}`);
    const { kind, id } = partsWebImg;
    const segments = [];
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    segments.push({ type: 'image', data: { file: 'base64://' + buf.toString('base64') } });
    if (safeCaption) {
      segments.push({ type: 'text', data: { text: '\n' + escapeCqText(redactKnownTokensOnly(safeCaption)) } });
    }

    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const isInlineChain = inlineOnCurrentChain === true
      || activeSendChainStore.getStore() === sendChainKey(key);
    const delayBeforeSendMs = Number.isFinite(Number(customDelayMs))
      ? Math.max(0, Math.round(Number(customDelayMs)))
      : (isInlineChain ? 0 : randInt(700, 1500));
    let data;
    if (isInlineChain) {
      if (delayBeforeSendMs > 0) await sleep(delayBeforeSendMs);
      assertSendAllowed();
      data = await getBotForKey(key).call(action, params, { timeoutMs: 45000 });
    } else {
      let sendResolve;
      let sendReject;
      const sendResult = new Promise((resolve, reject) => { sendResolve = resolve; sendReject = reject; });
      let sendChain = sendChainFor(key).then(async () => {
        try {
          if (delayBeforeSendMs > 0) await sleep(delayBeforeSendMs);
          assertSendAllowed();
          const resp = await getBotForKey(key).call(action, params, { timeoutMs: 45000 });
          sendResolve(resp);
        } catch (error) {
          sendReject(error);
        }
      });
      rememberSendChain(key, sendChain);
      data = await sendResult;
    }
    rememberSelfSentMessageId(key, data?.message_id);
    genImageSendTimes.set(key, [...recent, Date.now()]);
    return {
      messageId: data?.message_id ?? null,
      usedUrl,
      usedFallback,
      bytes: buf.length,
    };
  }

  // 更新本地 AI 认知（含义/标签/用法）。
  async function runSlangResearch(candidates) {
    if (!candidates || !candidates.length) return;
    if (cfg.slang?.enabled === false) return;
    const liveReady = typeof getDshReady === 'function' ? getDshReady() : dshReady;
    if (!liveReady) return;
    const batches = new Map();
    for (const entry of candidates) {
      if (!entry) continue;
      const scope = normalizeSlangScope(entry.scope);
      if (!batches.has(scope)) batches.set(scope, []);
      batches.get(scope).push(entry);
    }
    if (batches.size > 1) {
      for (const batch of batches.values()) await runSlangResearch(batch);
      return;
    }
    const targets = candidates.filter((e) => e && !slangResearchingIds.has(e.id));
    if (!targets.length) return;
    const MAX_RESEARCH_BATCH = 3;
    if (targets.length > MAX_RESEARCH_BATCH) {
      for (let i = 0; i < targets.length; i += MAX_RESEARCH_BATCH) {
        await runSlangResearch(targets.slice(i, i + MAX_RESEARCH_BATCH));
      }
      return;
    }
    for (const e of targets) slangResearchingIds.add(e.id);
    let sessionId;
    try {
      sessionId = await ensureSlangLearnerSession(targets[0].scope);
    } catch (error) {
      for (const e of targets) slangResearchingIds.delete(e.id);
      log('黑话研究会话创建失败:', error?.message ?? error);
      return;
    }
    const normMatchKey = (s) => String(s ?? '').trim().replace(/^["'「『【]+|["'」』】]+$/g, '').toLowerCase();
    const promptText = buildResearchPrompt(targets);
    try {
      const accepted = await api.sessions.prompt({
        sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }],
        ...(isAgyBackend ? { priority: 'background' } : {}),
      });
      if (!accepted.result.ok) {
        log(`黑话研究被拒: ${accepted.result.error.code}: ${accepted.result.error.message}`);
        return;
      }
      const output = await waitLearnerTurn(sessionId, 180000);
      const results = parseResearchJson(output);
      const liveSlang = typeof getSlangEntries === 'function' ? getSlangEntries() : slangEntries;
      let updatedCount = 0;
      for (const r of results) {
        const target = targets.find((e) => e.content === r.content)
          || targets.find((e) => normMatchKey(e.content) === normMatchKey(r.content));
        const entry = target && liveSlang.find((e) => e.id === target.id
          && normalizeSlangScope(e.scope) === normalizeSlangScope(target.scope));
        if (!entry) continue;
        if (r.confirmed !== true) {
          entry.lastInferenceCount = entry.count;
          entry.updatedAt = new Date().toISOString();
          log(`黑话研究：${entry.content} 未确认，保留候选待后续积累`);
          continue;
        }
        if (r.meaning) entry.meaning = r.meaning;
        if (r.usage) entry.usage = r.usage;
        if (r.example) entry.example = r.example;
        if (r.risk) entry.risk = r.risk;
        if (Array.isArray(r.sources) && r.sources.length) entry.sources = r.sources.map((s) => String(s ?? '').trim()).filter(Boolean).slice(0, 10);
        entry.lastInferenceCount = entry.count;
        entry.updatedAt = new Date().toISOString();
        updatedCount += 1;
        if (
          cfg.slang?.autoConfirm === true
          && entry.meaning
          && !/(?:高风险|严重敏感|涉政|色情|暴力|攻击|辱骂)/i.test(String(entry.risk || ''))
          && entry.status !== SLANG_STATUS.CONFIRMED
        ) {
          entry.status = SLANG_STATUS.CONFIRMED;
          log(`黑话研究：${entry.content} 已自动确认生效`);
        }
      }
      saveSlangStore();
      if (results.length > 0 && updatedCount === 0) {
        log(`黑话研究：解析到 ${results.length} 条结果但均未填写有效解释或未匹配到候选词`);
      } else {
        log(`黑话研究：已更新 ${updatedCount} 条候选解释`);
      }
    } catch (error) {
      const errMsg = String(error?.message ?? error);
      if (/turn 超时|timeout/i.test(errMsg)) {
        try { await api.stopSessionWork?.(sessionId); } catch {}
      } else if (/会话不存在|session.*not found|unknown session|404/i.test(errMsg)) {
        invalidateSlangLearnerSession();
      }
      log('黑话研究失败:', errMsg);
    } finally {
      for (const e of targets) slangResearchingIds.delete(e.id);
      if (isAgyBackend && sessionId) {
        try { api.rotateSessionConversation?.(sessionId, 'slang_stateless_reset'); } catch {}
      }
    }
  }

  async function sendFastPokeV2(key, rawTarget = '') {
    if (typeof v2ToolEnabled === 'function' && !v2ToolEnabled('sendPoke')) {
      return { ok: false, skipped: 'tool_disabled' };
    }
    const parsed = parsePlatformKey(key);
    if (!parsed) return { ok: false, skipped: 'unsupported_platform' };
    const { kind, id, platform } = parsed;
    const targetBot = getBotForKey(key);
    if (!targetBot) return { ok: false, skipped: 'bot_unavailable' };
    const isWhale4x = platform === 'wechat' && targetBot?.peerId === 'whale-wechat-4x';
    if (platform === 'wechat' && !isWhale4x) {
      return { ok: false, skipped: 'unsupported_platform' };
    }
    const st = getSocialV2State(key);

    let resolvedUid = '';
    let resolvedDisplayName = '';
    if (kind === 'group') {
      const resolved = await resolveGroupPokeTargetUid(st, rawTarget || 'auto', {
        ownerQq: cfg.ownerQQ,
        targetBot,
        groupId: id,
      });
      if (!resolved.userId && isWhale4x) {
        const lastPeer = [...(st.unread || []), ...(st.recentMessages || [])].findLast((m) => m && !m.isSelf);
        resolvedUid = String(lastPeer?.userId || id);
        resolvedDisplayName = String((rawTarget && !/^(?:auto|back|1|true)$/i.test(rawTarget) ? rawTarget : lastPeer?.sender) || '').trim();
      } else if (!resolved.userId) {
        return { ok: false, error: resolved.error || 'unresolved_target' };
      } else {
        resolvedUid = resolved.userId;
        resolvedDisplayName = resolved.displayName || '';
      }
      if (!isWhale4x && typeof assertGroupMember === 'function') {
        const memberErr = await assertGroupMember(id, resolvedUid, platform);
        if (memberErr) return { ok: false, error: memberErr };
      }
      const pPoke = botPermissions.evaluate({
        action: 'sendPoke',
        actorRole: 'autonomous',
        groupId: String(id),
        sessionKey: key,
        commit: true,
      });
      if (!pPoke.allowed) return { ok: false, error: pPoke.reason };
    } else {
      resolvedUid = String(id);
    }

    const assertSendAllowed = captureSendGuard(key, { ai: true, explicitAllow: true });
    const sendCfg = cfg.socialV2?.send ?? {};
    const now = Date.now();
    const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
    const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
    const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
    const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
    if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
      return { ok: false, error: 'rate_limited' };
    }
    st.sendTimes.push(now);
    if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
    try {
      assertSendAllowed();
      const pokeRes = await executeOneBotPoke(targetBot, { kind, groupId: id, userId: resolvedUid });
      st.lastActionAt = now;
      st.lastAiReplyAt = now;
      st.wakeConfig.noActionCount = 0;
      const targetLabel = resolvedDisplayName ? `${resolvedDisplayName}(${resolvedUid})` : resolvedUid;
      const pokeText = kind === 'group' ? `[拍一拍] 我拍了拍 ${targetLabel}` : '[拍一拍] 我拍了拍你';
      st.recentMessages.push({
        messageId: null,
        sender: '我',
        text: pokeText,
        plain: pokeText,
        tail: pokeText,
        kind: 'poke',
        quoteTargetIsSelf: false,
        isOwner: false,
        ownerLabel: '',
        isSelf: true,
        media: [],
        hasMedia: false,
        forwardIds: [],
        hasForward: false,
        poke: { targetId: resolvedUid, targetIsSelf: false, groupId: kind === 'group' ? String(id) : null },
        time: Date.now(),
      });
      const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
      if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
      saveSocialV2State({ key });
      log(`[reserved2] ⚡ 极速标签拍一拍 ${key}${kind === 'group' ? ' -> ' + targetLabel : ''} (${pokeRes.actionUsed})`);
      appendActivity(`${key} [reserved2] 极速拍一拍${kind === 'group' ? ' -> ' + targetLabel : ''}`);
      return { ok: true, targetUserId: resolvedUid, actionUsed: pokeRes.actionUsed };
    } catch (err) {
      const idx = st.sendTimes.indexOf(now);
      if (idx >= 0) st.sendTimes.splice(idx, 1);
      throw err;
    }
  }

  return {
    recentSpeakDedup,
    selfRefShownSessions,
    genImageSendTimes,
    recordVoiceSentV2,
    verifyVoiceMessageSent,
    sendVoiceForV2,
    speakVoiceV2,
    cleanTextForTtsFallback,
    rememberSelfSentMessageId,
    isSelfSentMessageId,
    sendStickerV2,
    sendFastPokeV2,
    resolveSelfAvatarPath,
    getSelfAvatarThumbForSession,
    sendSelfImageV2,
    sendGeneratedImageV2,
    sendWebImageV2,
    runSlangResearch,
  };
}
