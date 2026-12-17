import { buildAssistantStickerRecord, evaluateContinuationRateLimit, hasRecentCrossChannelEcho, raceAutoVoiceWithTimeout, resolveAutoVoiceTimeoutMs } from './outbound-reply-pipeline.js';
import { createMuxQueue } from '../mux-queue.js';
import { loadMonitor } from '../load-monitor.js';
import { canStreamIncomingReply } from './group-member-reply-resolver.js';
import { TURN_CLOCK } from '../turn-performance.js';
import { beginTextReceipt } from '../runtime-metrics.js';
import { createTurnCollector } from '../turn-collector.js';
import { resolveEffectiveContextGuard } from '../agy-client.js';
import { truncateText } from '../md-to-plain.js';
import { sanitizeUntrustedText } from '../qq-model-view.js';
import { parsePlatformKey, isPrivateSessionKey } from '../platform-key.js';
import {
  parseV2FastEnvelope,
  extractStreamableFastReplyPrefix,
  evaluateReplyGuard,
  extractAndStripHakimiScoreBlocks,
  executeHostLookup,
  isDefaultInternalSummaryOutput,
  sanitizeInterceptPreview,
  notifyInterceptedReply,
} from '../v2-hybrid-speedup.js';
import { stripHiddenProactiveTags } from '../owner-proactive.js';
import { createMuxPendingAndNoticeHelpers } from './mux-pending-and-notices.js';
import { evaluateStickerTurnGate } from '../sticker-lib.js';
import {
  DEFAULT_KAOMOJI_CONFIG,
  normalizeKaomojiConfig,
  evaluateKaomojiTurnGate,
  pickKaomojiSample,
  replaceKaomojiPlaceholders,
  stripKaomojiPlaceholders,
  stripKaomojiFromText,
} from '../kaomoji-lib.js';
import { shouldConvertReplyToAutoVoice, pickContextualAutoSticker } from '../group-enhancements.js';
import { detectEmptyToolPromise, buildEmptyPromiseNudgePrompt } from '../empty-promise-guard.js';
import { observeFactCheckToolCall, observeFactCheckToolResult, finalizeDeferredFactCheckCache } from '../fact-check.js';
import { SENSITIVE_RE } from '../sensitive.js';

export function createMuxAndNoticeRuntime({
  sessionRegistry = null,
  APPROVE_WORDS,
  REJECT_WORDS,
  DSH_CONTROL_TIMEOUT_MS,
  SILENT_TURN_TIMEOUT_MS,
  SILENT_MARKER,
  getCfg,
  getState,
  getApi,
  getIsAgyBackend,
  getCurrentMode,
  getSocial,
  getSocialV2,
  getSlangEntries,
  getStickerEntries = null,
  getVisibleStickerEntries = null,
  reverse,
  pending,
  collectors,
  v2TurnStartAt,
  turnLeaseNoted,
  sendToolSucceededSessions,
  pendingSendToolCalls,
  toolCallNames,
  learnerSessions,
  learnerCollectors,
  learnerWaiters,
  biliRuntime,
  replyInfoCache,
  messageMediaStore,
  seenForwardIds,
  markReadCalledKeys,
  wakeConfigUpdatedKeys,
  wakeConfigMissCount,
  pendingWakeKeys,
  activeTurnReadOnlyLeases,
  hostLookupUsedKeys,
  activeWaits,
  sqliteMemory,
  elasticRollover,
  botPermissions,
  factCheckStore = null,
  pendingFactCheckByKey = null,
  runtimeMetrics,
  withTimeout,
  convKey,
  canonicalV2Key,
  saveSocialV2State,
  getSocialV2State,
  sendToQQ,
  sendBurstToQQ,
  planSocialTimeline,
  lastSendSucceeded,
  markTurnStarted,
  markTurnDelivered,
  refreshMode,
  refreshPresetList,
  reconcileSessionPolicies,
  handleSessionSnapshot,
  recordSessionUsage,
  isCurrentSession,
  isSendToolName,
  sanitizeToolArgs,
  appendToolLog,
  v2SessionAllowed,
  v2ToolEnabled,
  shouldBlockSilentReply,
  shouldAuditKey,
  hasKnownTokenFragment,
  redactSensitiveText = null,
  isSleepingConfigV2,
  preSleepWaitBlockedV2,
  readThroughSeqV2,
  requestedReadThroughSeqV2,
  acknowledgeMessagesV2,
  ensureWakeableV2,
  cancelReplyCheckV2,
  scheduleReplyCheckV2,
  resolveReplyTargetV2,
  sendStickerV2,
  sendFastPokeV2 = null,
  speakVoiceV2 = null,
  autoVoiceRng = Math.random,
  computeGapsV2,
  sendMessagesV2,
  recordSentMessagesV2,
  armPendingWakeLease,
  disarmPendingWakeLease,
  clearAllPendingWakeLeases,
  deliverPrompt,
  buildWakeReminderPromptV2,
  defaultWakeConfigV2,
  replayPendingWakeReasonsV2,
  onOwnerProactiveTurnEndedV2,
  ownerContext = null,
  onOwnerRawSleepTagV2,
  isSilentMarker,
  isSocialEnabled,
  socialState,
  isTimerWakeReason,
  reportTurnFailure,
  cleanupOrphanLearnerSession,
  resetThinkingGuardWakeConfig,
  isInternalSummaryOutput = isDefaultInternalSummaryOutput,
  webLookupFn = null,
  onStreamFinally,
  sleep,
  appendActivity,
  log,
}) {
  const interceptOwnerCooldowns = new Map();
  function canSessionAutoVoice(targetKey) {
    const cfg = getCfg();
    const sc = cfg?.socialV2?.smartChime;
    if (!sc || typeof sc !== 'object') return false;
    const pt = parsePlatformKey(targetKey);
    if (!pt || pt.platform !== 'qq') return false;
    const prob = pt.kind === 'private' ? (Number(sc.privateAutoVoiceProb) || 0) : (Number(sc.groupAutoVoiceProb) || 0);
    if (!(prob > 0)) return false;
    if (cfg?.socialV2?.voice?.enabled === false || cfg?.socialV2?.voice?.tts?.enabled !== true) return false;
    if (typeof speakVoiceV2 !== 'function') return false;
    if (pt.kind === 'group' && typeof botPermissions?.evaluate === 'function') {
      const perm = botPermissions.evaluate({
        action: 'sendVoice',
        actorRole: 'autonomous',
        groupId: String(pt.id),
        sessionKey: targetKey,
        commit: false,
      });
      if (!perm.allowed) return false;
    }
    return true;
  }
  function rollTurnAutoVoicePlan(targetKey) {
    if (!canSessionAutoVoice(targetKey)) {
      return { reserved: false, preRoll: undefined };
    }
    const cfg = getCfg();
    const sc = cfg?.socialV2?.smartChime;
    const pt = parsePlatformKey(targetKey);
    const prob = pt?.kind === 'private' ? (Number(sc?.privateAutoVoiceProb) || 0) : (Number(sc?.groupAutoVoiceProb) || 0);
    if (!(prob > 0)) return { reserved: false, preRoll: undefined };
    const roll = Number(autoVoiceRng());
    const safeRoll = Number.isFinite(roll) ? roll : 1;
    return { reserved: safeRoll < prob, preRoll: safeRoll };
  }
  function isTurnAutoVoiceReserved(sessionId, targetKey) {
    if (!canSessionAutoVoice(targetKey)) return false;
    const live = wakeTimings.get(sessionId);
    if (live && typeof live.autoVoiceReserved === 'boolean') {
      return live.autoVoiceReserved;
    }
    return true;
  }
  const {
    clearPendingRoamCover,
    cancelPendingEntry,
    handlePendingAnswer,
    handleRecallNotice,
    registerPending,
    queryConfirmedSlangForLookup,
    runAsyncHostLookupForSession,
    handleInlineHostLookup,
    handleLearnerSessionEvent,
    handleTurnPostWakeSettlement,
    handleLegacyOrFallbackTurnEnd,
    handleMuxControlRequestFrame,
  } = createMuxPendingAndNoticeHelpers({
    ownerContext,
    APPROVE_WORDS,
    REJECT_WORDS,
    SILENT_MARKER,
    getCfg,
    getApi,
    getCurrentMode,
    getSocialV2,
    getSlangEntries,
    reverse,
    pending,
    learnerSessions,
    learnerCollectors,
    learnerWaiters,
    biliRuntime,
    replyInfoCache,
    messageMediaStore,
    seenForwardIds,
    markReadCalledKeys,
    wakeConfigUpdatedKeys,
    wakeConfigMissCount,
    pendingWakeKeys,
    activeTurnReadOnlyLeases,
    hostLookupUsedKeys,
    sqliteMemory,
    withTimeout,
    convKey,
    canonicalV2Key,
    saveSocialV2State,
    getSocialV2State,
    sendToQQ,
    sendBurstToQQ,
    planSocialTimeline,
    lastSendSucceeded,
    isCurrentSession,
    v2SessionAllowed,
    v2ToolEnabled,
    botPermissions,
    shouldBlockSilentReply,
    shouldAuditKey,
    hasKnownTokenFragment,
    redactSensitiveText,
    readThroughSeqV2,
    acknowledgeMessagesV2,
    ensureWakeableV2,
    recordSentMessagesV2,
    armPendingWakeLease,
    disarmPendingWakeLease,
    deliverPrompt,
    buildWakeReminderPromptV2,
    defaultWakeConfigV2,
    replayPendingWakeReasonsV2,
    onOwnerProactiveTurnEndedV2,
    isSilentMarker,
    isSocialEnabled,
    socialState,
    isTimerWakeReason,
    reportTurnFailure,
    cleanupOrphanLearnerSession,
    resetThinkingGuardWakeConfig,
    isInternalSummaryOutput,
    interceptOwnerCooldowns,
    webLookupFn,
    appendActivity,
    log,
  });

  function trackTurnEvent(sessionId, event) {
    if (event?.type === 'turn/start') markTurnStarted(sessionId, event.data?.turn, event.seq);
    let collector = collectors.get(sessionId);
    if (!collector && event?.type === 'turn/start') {
      collector = createTurnCollector();
      collectors.set(sessionId, collector);
    }
    const ended = collector ? collector.push(event) : null;
    if (ended) {
      markTurnDelivered(sessionId, ended.turn, event?.seq);
      collectors.delete(sessionId);
    } else if (event?.type === 'turn/end' && (!collector || collector.size?.() === 0)) {
      collectors.delete(sessionId);
      v2TurnStartAt.delete(sessionId);
      turnLeaseNoted.delete(sessionId);
    }
    return { collector, ended };
  }

  async function* sessionEvents() {
    const api = getApi();
    const state = getState();
    await withTimeout(refreshMode({ requireOnline: true }), DSH_CONTROL_TIMEOUT_MS, '恢复会话模式校验');
    await withTimeout(refreshPresetList({ requireOnline: true }), DSH_CONTROL_TIMEOUT_MS, '恢复会话 preset 校验');
    reconcileSessionPolicies();
    for (const sessionId of Object.values(state.sessions)) api.events.follow(sessionId);
    yield* api.events.mux({});
  }

  const fastStreamStates = new Map();
  const activeTurnIds = new Map();
  const wakeTimings = new Map();
  const nonSendToolCounts = new Map();
  const emptyPromiseRetriedKeys = new Set();
  sessionRegistry?.registerCleanupHooks?.({
    onCleanupKey: (k) => (emptyPromiseRetriedKeys.delete(k) ? 1 : 0),
    onCleanupSessionId: (sid) => {
      let cleaned = 0;
      if (fastStreamStates.delete(sid)) cleaned += 1;
      if (activeTurnIds.delete(sid)) cleaned += 1;
      if (wakeTimings.delete(sid)) cleaned += 1;
      if (nonSendToolCounts.delete(sid)) cleaned += 1;
      return cleaned;
    },
  });

  function emitFastReplyLive(apiInst, { sessionId, key: sessionKey, turnId, text, entries, streamed = false }) {
    if (typeof apiInst?.emitLive !== 'function') return;
    const normalizedEntries = Array.isArray(entries)
      ? entries.map((x) => String(x ?? '').trim()).filter(Boolean)
      : (String(text ?? '').trim() ? [String(text).trim()] : []);
    if (normalizedEntries.length === 0) return;
    try {
      apiInst.emitLive({
        type: 'fast_reply',
        sessionId,
        key: sessionKey,
        ...(turnId ? { turnId } : {}),
        text: normalizedEntries[0],
        entries: normalizedEntries,
        streamed: Boolean(streamed),
      });
    } catch {}
  }

  const DEFAULT_MAX_SESSION_LANE_BACKLOG = 512;

  async function processMuxEnvelope(envelope) {
          const frame = envelope?.payload;
          if (!frame) return;
          const cfg = getCfg();
          const api = getApi();
          const isAgyBackend = getIsAgyBackend();
          const currentMode = getCurrentMode();
          const social = getSocial();
          const socialV2 = getSocialV2();

          if (frame.type === 'session/snapshot') {
            await handleSessionSnapshot(frame.sessionId, frame.snapshot);
            return;
          }
          if (frame.type === 'session/event') {
            recordSessionUsage(frame.sessionId, frame.event);
            if (biliRuntime.activeTurns.has(frame.sessionId) && frame.event?.type === 'turn/end') {
              const cur = biliRuntime.activeTurns.get(frame.sessionId);
              const nextCount = (typeof cur === 'object' ? (Number(cur?.count) || 0) : 1) - 1;
              if (nextCount <= 0) biliRuntime.activeTurns.delete(frame.sessionId);
              else biliRuntime.activeTurns.set(frame.sessionId, { count: nextCount, updatedAt: Date.now() });
            }
            const key = reverse.get(frame.sessionId);
            if (!key) {
              handleLearnerSessionEvent(frame);
              return;
            }
            if (!isCurrentSession(key, frame.sessionId)) return;
            if (frame.event.type === 'turn/start') {
              fastStreamStates.delete(frame.sessionId);
              if (frame.event.data?.turnId) {
                activeTurnIds.set(frame.sessionId, String(frame.event.data.turnId));
              } else {
                activeTurnIds.delete(frame.sessionId);
              }
              sendToolSucceededSessions.delete(frame.sessionId);
              pendingSendToolCalls.delete(frame.sessionId);
              nonSendToolCounts.delete(frame.sessionId);
              const timing = frame.event.data?.wakeTiming;
              const receipt = currentMode === 'reserved2' ? beginTextReceipt(socialV2.conversations.get(key)) : null;
              const voicePlan = currentMode === 'reserved2' && key ? rollTurnAutoVoicePlan(key) : { reserved: false, preRoll: undefined };
              wakeTimings.set(frame.sessionId, { timing, receipt, guidedWake: frame.event.data?.guidedWake === true, priority: frame.event.data?.priority, clock: frame.event.data?.[TURN_CLOCK], turn: frame.event.data?.turn, backend: String(frame.event.data?.backend || ''), autoVoiceReserved: voicePlan.reserved, autoVoicePreRoll: voicePlan.preRoll });
              const startedAt = Number(frame.event.time);
              v2TurnStartAt.set(frame.sessionId, timing && startedAt >= timing.enqueuedAt ? startedAt : Date.now());
              turnLeaseNoted.delete(frame.sessionId);
              const fcStart = key ? pendingFactCheckByKey?.get(key) : null;
              if (fcStart) fcStart.turnActive = true;
            }
            if (frame.event.type === 'tool/call') {
              const toolName = String(frame.event.data?.name ?? '');
              if (toolName && !isSendToolName(toolName)) nonSendToolCounts.set(frame.sessionId, (nonSendToolCounts.get(frame.sessionId) || 0) + 1);
              const callId = frame.event.data?.callId;
              const rawArgs = frame.event.data?.arguments ?? frame.event.data?.input ?? frame.event.data;
              if (key) observeFactCheckToolCall(pendingFactCheckByKey?.get(key), toolName, callId, rawArgs);
              const args = sanitizeToolArgs(rawArgs);
              appendToolLog({ type: 'call', time: new Date().toISOString(), key, sessionId: frame.sessionId, tool: toolName, args });
              if (callId != null) {
                if (isSendToolName(toolName)) {
                  let pendingSet = pendingSendToolCalls.get(frame.sessionId);
                  if (!pendingSet) {
                    pendingSet = new Set();
                    pendingSendToolCalls.set(frame.sessionId, pendingSet);
                  }
                  pendingSet.add(callId);
                }
                let nameMap = toolCallNames.get(frame.sessionId);
                if (!nameMap) {
                  nameMap = new Map();
                  toolCallNames.set(frame.sessionId, nameMap);
                }
                nameMap.set(String(callId), toolName);
              }
            }
            if (frame.event.type === 'tool/result') {
              const callId = frame.event.data?.message?.source?.callId;
              const toolName = callId != null ? (toolCallNames.get(frame.sessionId)?.get(String(callId)) ?? '') : '';
              const resultBlock = frame.event.data?.message?.content?.[0];
              const resultError = frame.event.data?.message?.isError === true || resultBlock?.isError === true;
              const errorText = resultError ? String(resultBlock?.text ?? resultBlock?.error ?? frame.event.data?.message?.error ?? '') : '';
              if (key) observeFactCheckToolResult(pendingFactCheckByKey?.get(key), toolName, callId, { isError: resultError, outputText: String(resultBlock?.text ?? '') });
              appendToolLog({
                type: 'result',
                time: new Date().toISOString(),
                key,
                sessionId: frame.sessionId,
                tool: toolName,
                ok: !resultError,
                error: errorText ? sanitizeToolArgs(errorText) : null,
              });
              if (callId != null) {
                toolCallNames.get(frame.sessionId)?.delete(String(callId));
                const pendingSet = pendingSendToolCalls.get(frame.sessionId);
                if (pendingSet?.has(callId)) {
                  pendingSet.delete(callId);
                  if (pendingSet.size === 0) pendingSendToolCalls.delete(frame.sessionId);
                  if (!resultError) {
                    sendToolSucceededSessions.add(frame.sessionId);
                  } else {
                    const liveClock = wakeTimings.get(frame.sessionId)?.clock;
                    if (liveClock) liveClock.sendFailed = true;
                  }
                }
              }
            }
            if (
              frame.event.type === 'assistant/text_delta'
              && currentMode === 'reserved2'
              && key
              && wakeTimings.has(frame.sessionId)
              && (frame.event.data?.turn == null || wakeTimings.get(frame.sessionId).turn === frame.event.data.turn)
              && (cfg.socialV2?.fastPath?.enabled !== false || ['openai-compat', 'gemini-api'].includes(String(frame.event.data?.backend || wakeTimings.get(frame.sessionId)?.backend || '')))
              && cfg.socialV2?.fastPath?.streamFirstBubble !== false
              && !isTurnAutoVoiceReserved(frame.sessionId, key)
              && cfg.socialV2?.send?.burstEnabled !== false
              && (social.silentTurns.get(frame.sessionId) ?? []).length === 0
              && !sendToolSucceededSessions.has(frame.sessionId)
              && !(pendingSendToolCalls.get(frame.sessionId)?.size > 0)
              && !socialV2.paused
              && v2SessionAllowed(key)
              && v2ToolEnabled('sendMessage')
              && !shouldBlockSilentReply(key)
            ) {
              const stepNo = Number.isFinite(Number(frame.event.data?.step)) ? Number(frame.event.data.step) : 0;
              const deltaText = String(frame.event.data?.delta ?? '');
              const fullText = typeof frame.event.data?.fullText === 'string' ? frame.event.data.fullText : null;
              let stStream = fastStreamStates.get(frame.sessionId);
              if (!stStream) {
                stStream = {
                  turnId: activeTurnIds.get(frame.sessionId) || '',
                  stepIndex: stepNo,
                  stepText: '',
                  queuedRawCount: 0,
                  streamedRawCount: 0,
                  sentCount: 0,
                  sentTexts: [],
                  splitMode: '',
                  sentSentencePrefix: '',
                  poisoned: false,
                  abortedByPerm: false,
                  permEvaluated: false,
                  sleepTagNoted: false,
                  kaomojiEvaluated: false,
                  kaomojiAllowed: false,
                  actualReplyIdResolved: false,
                  actualReplyId: null,
                  firstSentAt: 0,
                  lastDispatchAt: 0,
                  lastSentAt: 0,
                  lastSentText: '',
                  chain: Promise.resolve(),
                };
                fastStreamStates.set(frame.sessionId, stStream);
              }
              if (stStream.queuedRawCount === 0 && stStream.stepIndex !== stepNo) {
                stStream.stepIndex = stepNo;
                stStream.stepText = fullText !== null ? fullText : deltaText;
              } else if (stStream.stepIndex === stepNo) {
                stStream.stepText = fullText !== null ? fullText : (stStream.stepText + deltaText);
              }
              if (stStream.stepIndex === stepNo && !stStream.poisoned && !stStream.abortedByPerm) {
                const allowSentenceSplit = cfg.socialV2?.fastPath?.streamSentenceSplit !== false;
                const liveTurn = wakeTimings.get(frame.sessionId);
                const isExternalXmlStream = ['openai-compat', 'gemini-api'].includes(String(frame.event.data?.backend || ''));
                const pref = extractStreamableFastReplyPrefix(stStream.stepText, {
                  guidedWake: (liveTurn?.guidedWake === true || isExternalXmlStream) && Number.isSafeInteger(liveTurn?.turn),
                  allowClosedShort: Boolean(liveTurn && liveTurn.turn === frame.event.data?.turn
                    && cfg.socialV2?.fastPath?.streamClosedShort !== false),
                  allowDeferredAttrs: cfg.socialV2?.fastPath?.streamDeferredActions !== false,
                  canStreamReply: (id, seq) => canStreamIncomingReply(key, getSocialV2State(key), id, seq),
                  allowSentenceSplit,
                  consumedPrefix: stStream.sentSentencePrefix,
                });
                const stShort = pref.splitMode === 'closed' ? getSocialV2State(key) : null;
                const validShort = pref.splitMode !== 'closed'
                  || (pref.throughSeq === readThroughSeqV2(stShort) && pref.throughSeq === stShort?.unread?.at(-1)?.seq);
                const holdForEmptyPromise = stStream.queuedRawCount === 0 && cfg.socialV2?.fastPath?.emptyPromiseGuard !== false
                  && detectEmptyToolPromise(pref.completedBubbles.join(' '), { nonSendToolCount: nonSendToolCounts.get(frame.sessionId) || 0, alreadyRetried: emptyPromiseRetriedKeys.has(canonicalV2Key(key) || key) }).matched;
                if (!holdForEmptyPromise && validShort && pref.matched && pref.completedBubbles.length > stStream.queuedRawCount) {
                  if (pref.splitMode === 'sentence' && pref.sentencePrefix && !stStream.sentSentencePrefix) {
                    stStream.sentSentencePrefix = pref.sentencePrefix;
                    stStream.splitMode = 'sentence';
                  } else if (!stStream.splitMode && pref.splitMode) {
                    stStream.splitMode = pref.splitMode;
                  }
                  const sendCfgStream = cfg.socialV2?.send ?? {};
                  const maxMsgsStream = Math.max(1, Number(sendCfgStream.burstMaxMessages) || 8);
                  const maxCharsStream = Math.max(1, Number(sendCfgStream.maxMessageChars) || 500);
                  const cappedPref = pref.completedBubbles.slice(0, maxMsgsStream);
                  while (stStream.queuedRawCount < cappedPref.length) {
                    const rawIdx = stStream.queuedRawCount;
                    const rawBubble = cappedPref[rawIdx];
                    stStream.queuedRawCount += 1;
                    stStream.chain = stStream.chain.then(async () => {
                      if (
                        stStream.poisoned
                        || stStream.abortedByPerm
                        || sendToolSucceededSessions.has(frame.sessionId)
                        || (pendingSendToolCalls.get(frame.sessionId)?.size > 0)
                        || socialV2.paused
                        || shouldBlockSilentReply(key)
                      ) {
                        return;
                      }
                      const stFastLive = getSocialV2State(key);
                      if (pref.splitMode === 'closed' && (
                        wakeTimings.get(frame.sessionId) !== liveTurn
                        || !isCurrentSession(key, frame.sessionId) || !v2SessionAllowed(key) || !v2ToolEnabled('sendMessage')
                        || pref.throughSeq !== readThroughSeqV2(stFastLive)
                        || pref.throughSeq !== stFastLive.unread?.at(-1)?.seq
                        || (pref.replyToMessageId && !canStreamIncomingReply(key, stFastLive, pref.replyToMessageId, pref.throughSeq))
                        || rawBubble.length > maxCharsStream
                      )) return;
                      if (/\[sleep\]/i.test(String(rawBubble || '')) && !stStream.sleepTagNoted) {
                        stStream.sleepTagNoted = true;
                        onOwnerRawSleepTagV2?.(key);
                      }
                      let cleanMsg = truncateText(stripHiddenProactiveTags(rawBubble), maxCharsStream);
                      const guardRes = evaluateReplyGuard(cleanMsg, { shouldAudit: shouldAuditKey(key), hasKnownTokenFragment });
                      if (!guardRes.allowed || (shouldAuditKey(key) && SENSITIVE_RE.test(cleanMsg))) {
                        stStream.poisoned = true;
                        log(`⚠️ [reply-guard] 流式极速气泡被安全策略拦截 (${key})`);
                        appendActivity(`${key} 流式极速回复被安全守卫拦截（疑似敏感路径/令牌/系统指令片段）`);
                        return;
                      }
                      const kaomojiCfgLive = normalizeKaomojiConfig(cfg.socialV2?.kaomoji ?? DEFAULT_KAOMOJI_CONFIG);
                      const hasPhLive = /\{\{\s*k\s*[:：]/i.test(cleanMsg);
                      if (!kaomojiCfgLive.enabled) {
                        cleanMsg = stripKaomojiFromText(stripKaomojiPlaceholders(cleanMsg)) || stripKaomojiPlaceholders(cleanMsg);
                      } else if (hasPhLive) {
                        if (!stStream.kaomojiEvaluated) {
                          stStream.kaomojiEvaluated = true;
                          stStream.kaomojiAllowed = Boolean(evaluateKaomojiTurnGate(stFastLive, kaomojiCfgLive)?.allowed);
                        }
                        cleanMsg = stStream.kaomojiAllowed ? replaceKaomojiPlaceholders(cleanMsg) : stripKaomojiPlaceholders(cleanMsg);
                      } else if (pref.kaomoji && pref.isClosed && rawIdx === cappedPref.length - 1) {
                        if (!stStream.kaomojiEvaluated) {
                          stStream.kaomojiEvaluated = true;
                          stStream.kaomojiAllowed = Boolean(evaluateKaomojiTurnGate(stFastLive, kaomojiCfgLive)?.allowed);
                        }
                        if (stStream.kaomojiAllowed) {
                          const sampleLive = pickKaomojiSample(pref.kaomoji);
                          if (sampleLive && (cleanMsg.length + 1 + sampleLive.length) <= maxCharsStream) {
                            cleanMsg = `${cleanMsg} ${sampleLive}`;
                          }
                        }
                      }
                      if (stStream.splitMode === 'sentence') {
                        cleanMsg = String(cleanMsg || '').replace(/[，；]+$/u, '');
                      }
                      cleanMsg = String(cleanMsg || '').trim();
                      if (!cleanMsg) {
                        stStream.streamedRawCount = rawIdx + 1;
                        return;
                      }
                      if (!stStream.permEvaluated) {
                        stStream.permEvaluated = true;
                        const ptLive = parsePlatformKey(key);
                        if (ptLive?.kind === 'group') {
                          const permLive = botPermissions.evaluate({
                            action: 'sendText',
                            actorRole: 'autonomous',
                            groupId: String(ptLive.id),
                            sessionKey: key,
                            commit: true,
                          });
                          if (!permLive.allowed) {
                            stStream.abortedByPerm = true;
                            return;
                          }
                        }
                      }
                      const nowLive = Date.now();
                      const maxPerMinLive = Number(sendCfgStream.maxSendPerMinute) || 0;
                      const maxPerHrLive = Number(sendCfgStream.maxSendPerHour) || 0;
                      const recMinLive = (stFastLive.sendTimes || []).filter((t) => nowLive - t < 60000).length;
                      const recHrLive = (stFastLive.sendTimes || []).filter((t) => nowLive - t < 3600000).length;
                      if ((maxPerMinLive > 0 && recMinLive + 1 > maxPerMinLive) || (maxPerHrLive > 0 && recHrLive + 1 > maxPerHrLive)) {
                        stStream.abortedByPerm = true;
                        return;
                      }
                      if (stStream.sentCount === 0 && !stStream.actualReplyIdResolved) {
                        stStream.actualReplyIdResolved = true;
                        if (pref.splitMode === 'closed' && pref.replyToMessageId) {
                          stStream.actualReplyId = pref.replyToMessageId;
                        } else if (pref.replyToMessageId && /^-?[1-9]\d*$/.test(pref.replyToMessageId)) {
                          const ptLive = parsePlatformKey(key);
                          try {
                            const resolved = await resolveReplyTargetV2(stFastLive, ptLive?.kind || 'group', ptLive?.id || '', pref.replyToMessageId, ptLive?.platform, { idOnly: true });
                            if (resolved?.messageId) stStream.actualReplyId = resolved.messageId;
                          } catch {}
                        }
                      }
                      const prevAnchorAt = stStream.lastDispatchAt || stStream.lastSentAt;
                      if (stStream.sentCount > 0 && prevAnchorAt > 0) {
                        const pairGap = computeGapsV2([stStream.lastSentText, cleanMsg], 'auto', undefined, undefined, { ...sendCfgStream, adaptiveShortGap: sendCfgStream.adaptiveShortGap !== false })[0] || 0;
                        const remMs = pairGap - (Date.now() - prevAnchorAt);
                        if (remMs > 15) await new Promise((r) => setTimeout(r, remMs));
                      }
                      if (liveTurn?.clock) liveTurn.clock.readyAt ??= Date.now();
                      const stampLive = Date.now();
                      stStream.lastDispatchAt = stampLive;
                      stFastLive.sendTimes.push(stampLive);
                      if (stFastLive.sendTimes.length > 500) stFastLive.sendTimes = stFastLive.sendTimes.slice(-500);
                      try {
                        const sentOne = await sendMessagesV2(
                          key,
                          [cleanMsg],
                          [],
                          stStream.sentCount === 0 ? stStream.actualReplyId : null,
                          null,
                        );
                        const sentDoneAt = Date.now();
                        recordSentMessagesV2(key, sentOne);
                        if (!stStream.firstSentAt) stStream.firstSentAt = sentDoneAt;
                        stStream.sentCount += sentOne.length;
                        stStream.streamedRawCount = rawIdx + 1;
                        stStream.lastSentAt = sentDoneAt;
                        stStream.lastSentText = cleanMsg;
                        stStream.sentTexts.push(cleanMsg);
                        stFastLive.lastAiReplyAt = stStream.lastSentAt;
                        stFastLive.lastActionAt = stStream.lastSentAt;
                        if (sentOne.length > 0) {
                          emitFastReplyLive(api, {
                            sessionId: frame.sessionId,
                            key,
                            turnId: stStream.turnId || activeTurnIds.get(frame.sessionId) || '',
                            entries: sentOne,
                            streamed: true,
                          });
                        }
                        log(`[reserved2] 🚀 流式抢发第 ${stStream.sentCount} 条气泡 ${key}: ${cleanMsg.slice(0, 48)}`);
                      } catch (streamSendErr) {
                        if (liveTurn?.clock) liveTurn.clock.sendFailed = true;
                        const sIdx = stFastLive.sendTimes.indexOf(stampLive);
                        if (sIdx >= 0) stFastLive.sendTimes.splice(sIdx, 1);
                        stStream.abortedByPerm = true;
                        log(`[reserved2] 流式首气泡抢发异常 ${key}: ${streamSendErr?.message ?? streamSendErr}`);
                      }
                    });
                  }
                }
              }
            }
            const { ended } = trackTurnEvent(frame.sessionId, frame.event);
            if (ended) {
              let keepPendingRoamCover = false;
              let isSilentTurn = false;
              let continuingLookup = false;
              const clearActiveRoamTurn = (targetKey) => {
                const map = biliRuntime?.activeRoamTurns;
                if (!(map instanceof Map) || !targetKey) return;
                map.delete(targetKey);
                const canon = typeof canonicalV2Key === 'function' ? canonicalV2Key(targetKey) : '';
                if (canon) map.delete(canon);
                const parsed = parsePlatformKey(targetKey);
                if (parsed && (!parsed.platform || parsed.platform === 'qq')) {
                  map.delete(parsed.bareKey);
                  map.delete(`qq:${parsed.bareKey}`);
                }
              };
              try {
              const streamSt = fastStreamStates.get(frame.sessionId) || null;
              const endedTurnId = String(frame.event?.data?.turnId || streamSt?.turnId || activeTurnIds.get(frame.sessionId) || '');
              activeTurnIds.delete(frame.sessionId);
              const { timing: wakeTiming, receipt, clock, priority, backend: startedTurnBackend, autoVoicePreRoll } = wakeTimings.get(frame.sessionId) || {};
              wakeTimings.delete(frame.sessionId);
              fastStreamStates.delete(frame.sessionId);
              if (streamSt?.chain) {
                await streamSt.chain.catch(() => {});
              }
              const activeRoamTurn = (() => {
                const map = biliRuntime?.activeRoamTurns;
                if (!(map instanceof Map) || !key) return null;
                const canon = typeof canonicalV2Key === 'function' ? canonicalV2Key(key) : '';
                const hit = map.get(key) || (canon ? map.get(canon) : null) || null;
                if (!hit) return null;
                if (hit.expiresAt > 0 && Date.now() > hit.expiresAt) return null;
                return hit;
              })();
              const silentQueueNow = social.silentTurns.get(frame.sessionId) ?? [];
              isSilentTurn = silentQueueNow.length > 0;
              let fastEnvelopeHandled = false;
              let fastEnvelopeMatched = false;
              let fastSilentPreBlocked = false;
              let fastReplyFirstSentAt = 0;
              if (
                currentMode === 'reserved2'
                && key
                && !isSilentTurn
                && ended.reason?.kind === 'completed'
                && (cfg.socialV2?.fastPath?.enabled !== false || ['openai-compat', 'gemini-api'].includes(String(frame.event?.data?.backend || startedTurnBackend || '')))
                && !sendToolSucceededSessions.has(frame.sessionId)
                && typeof ended.text === 'string'
                && ended.text.includes('<')
              ) {
                const fastEnv = parseV2FastEnvelope(ended.text);
                if (!fastEnv && streamSt?.sentCount > 0) {
                  const stPartial = getSocialV2State(key);
                  acknowledgeMessagesV2(stPartial, readThroughSeqV2(stPartial));
                  ensureWakeableV2(stPartial, { key });
                  markReadCalledKeys.add(key);
                  sendToolSucceededSessions.add(frame.sessionId);
                  fastEnvelopeHandled = true;
                  saveSocialV2State({ key });
                }
                if (fastEnv) {
                  fastEnvelopeMatched = true;
                  const stFast = getSocialV2State(key);
                  const nowFast = Date.now();
                  if (fastEnv.kind === 'silent') {
                    let fastPoked = false;
                    if (fastEnv.pokeTarget && v2SessionAllowed(key) && !socialV2.paused && !shouldBlockSilentReply(key) && typeof sendFastPokeV2 === 'function') {
                      try {
                        const pRes = await sendFastPokeV2(key, fastEnv.pokeTarget);
                        if (pRes?.ok) {
                          fastPoked = true;
                          sendToolSucceededSessions.add(frame.sessionId);
                        }
                      } catch (pokeErr) {
                        log(`[reserved2] 极速静默标签顺带拍一拍失败 ${key}: ${pokeErr?.message ?? pokeErr}`);
                      }
                    }
                    const preBlocked = isSleepingConfigV2(stFast.wakeConfig) && preSleepWaitBlockedV2(stFast, key);
                    if (!preBlocked && v2SessionAllowed(key) && !socialV2.paused) {
                      const skipUnreadAck = fastEnv.throughSeq === 0 || (Boolean(activeRoamTurn) && fastEnv.throughSeq === null);
                      let markedCnt = 0;
                      if (!skipUnreadAck) {
                        let effSeq = readThroughSeqV2(stFast);
                        if (fastEnv.throughSeq !== null) {
                          try {
                            effSeq = requestedReadThroughSeqV2(stFast, { throughSeq: fastEnv.throughSeq }, true);
                          } catch {}
                        }
                        markedCnt = acknowledgeMessagesV2(stFast, effSeq);
                      }
                      stFast.lastActionAt = nowFast;
                      stFast.wakeConfig.noActionCount = 0;
                      if (!stFast.wakeConfig.infinite && !stFast.wakeConfig.sleepUntil) stFast.wakeConfig.infinite = true;
                      ensureWakeableV2(stFast, { key });
                      stFast.wakeConfig.confirmedAt = nowFast;
                      if (clock && !fastPoked) clock.silent = true;
                      stFast.wakeConfig.confirmedBy = fastPoked ? 'fast_tag_poke' : 'fast_tag_silent';
                      cancelReplyCheckV2(key);
                      markReadCalledKeys.add(key);
                      saveSocialV2State({ key });
                      fastEnvelopeHandled = true;
                      log(`[reserved2] ⚡ 单轮极速${fastPoked ? '回拍+' : '静默'}标签收尾 ${key}: 标已读 ${markedCnt} 条`);
                    } else if (preBlocked) {
                      fastSilentPreBlocked = true;
                      scheduleReplyCheckV2(key);
                      log(`[reserved2] ⏳ 极速静默标签命中沉睡前观察窗口，暂缓收尾 (${key})`);
                    }
                  } else if (fastEnv.kind === 'lookup' && v2SessionAllowed(key) && !socialV2.paused) {
                    const canonFastKey = canonicalV2Key(key) || key;
                    if (!hostLookupUsedKeys.has(canonFastKey)) {
                      hostLookupUsedKeys.add(canonFastKey);
                      const lookupAt = Date.now();
                      let lkp;
                      if (ownerContext?.isTargetKey?.(key)) {
                        const lType = String(fastEnv.lookupType || 'memory').trim().toLowerCase();
                        const q = String(fastEnv.query || '').trim().slice(0, 80);
                        const activeScopeId = ownerContext.getActiveScopeId(key);
                        const lines = [];
                        if (lType === 'history') {
                          const kw = q.toLowerCase();
                          const scoped = ownerContext.filterMessagesForScope(key, stFast.recentMessages, activeScopeId);
                          for (const m of scoped.slice(-20).reverse()) {
                            const txt = sanitizeUntrustedText(String(m?.plain || m?.text || '')).replace(/\s+/g, ' ').trim().slice(0, 110);
                            if (!txt) continue;
                            if (kw && !txt.toLowerCase().includes(kw)) continue;
                            const who = m.isSelf ? '我' : sanitizeUntrustedText(String(m.sender || '对方')).slice(0, 20);
                            lines.push(`- ${who}: ${txt}`);
                            if (lines.length >= 6) break;
                          }
                        }
                        const bodyText = lType === 'history'
                          ? (lines.length ? lines.reverse().join('\n') : '（当前假面短期对话内未检索到匹配记录）')
                          : '（当前主人私聊已启用 外部角色适配，本地长期记忆检索已隔离；请直接使用提示词上方注入的【外部记忆】作答）';
                        const seqHint = String(readThroughSeqV2(stFast));
                        lkp = {
                          lookupType: lType,
                          query: q,
                          hitCount: lines.length,
                          bodyText,
                          continuationPrompt: [
                            `<lookup-result type="${lType}" query="${q.replace(/"/g, "'")}" hits="${lines.length}">`,
                            bodyText,
                            '</lookup-result>',
                            `以上为宿主在当前假面作用域内的检索结果（本轮查询配额已用完，严禁再次输出 <lookup/>）。请立即单轮输出 <cat-reply seq="${seqHint}">回复正文</cat-reply> 或 <cat-silent seq="${seqHint}"/> 结束本回合！`,
                          ].join('\n'),
                        };
                      } else {
                        lkp = await runAsyncHostLookupForSession(key, fastEnv, stFast);
                      }
                      const prevLease = activeTurnReadOnlyLeases.get(canonFastKey);
                      if (prevLease) {
                        activeTurnReadOnlyLeases.set(canonFastKey, { ...prevLease, expiresAt: Date.now() + 90_000 });
                      }
                      armPendingWakeLease(key);
                      v2TurnStartAt.delete(frame.sessionId);
                      collectors.delete(frame.sessionId);
                      turnLeaseNoted.delete(frame.sessionId);
                      sendToolSucceededSessions.delete(frame.sessionId);
                      pendingSendToolCalls.delete(frame.sessionId);
                      toolCallNames.delete(frame.sessionId);
                      keepPendingRoamCover = true;
                      continuingLookup = true;
                      log(`[reserved2] 🔍 宿主只读代查 <lookup type="${lkp.lookupType}" query="${lkp.query}"/> (${key}, 来源=${lkp.source || 'local'}, 命中 ${lkp.hitCount} 条)，投递二轮单飞续写`);
                      void deliverPrompt(key, lkp.continuationPrompt, {
                        silent: true,
                        lookupContinuation: priority && priority !== 'background' ? {
                          priority,
                          timing: wakeTiming && { ...wakeTiming, originalEnqueuedAt: wakeTiming.enqueuedAt,
                            lookupAt, lookupDoneAt: Date.now() },
                        } : undefined,
                        isProviderContinuation: true,
                        promptPreview: `[lookup:${lkp.lookupType}] ${lkp.query || '(近期记忆)'}`,
                      }).catch((lkpErr) => {
                        clearPendingRoamCover(key);
                        log(`[reserved2] <lookup/> 续写投递异常 ${key}: ${lkpErr?.message ?? lkpErr}`);
                      });
                      return;
                    } else {
                      acknowledgeMessagesV2(stFast, readThroughSeqV2(stFast));
                      stFast.lastActionAt = nowFast;
                      stFast.wakeConfig.noActionCount = 0;
                      ensureWakeableV2(stFast, { key });
                      markReadCalledKeys.add(key);
                      saveSocialV2State({ key });
                      fastEnvelopeHandled = true;
                      log(`[reserved2] ⚠️ 会话 ${key} 重复输出 <lookup/> 已触发单次配额熔断并安全收尾`);
                    }
                  } else if (fastEnv.kind === 'reply' && v2SessionAllowed(key) && v2ToolEnabled('sendMessage') && !socialV2.paused && !shouldBlockSilentReply(key)) {
                    const alreadyStreamedCnt = Number(streamSt?.sentCount) || 0;
                    const streamedRawCnt = Number(streamSt?.streamedRawCount) || 0;
                    if (streamSt?.poisoned) {
                      fastEnvelopeHandled = true;
                      if (alreadyStreamedCnt > 0) sendToolSucceededSessions.add(frame.sessionId);
                      acknowledgeMessagesV2(stFast, readThroughSeqV2(stFast));
                      markReadCalledKeys.add(key);
                      saveSocialV2State({ key });
                    } else if (streamSt?.abortedByPerm && alreadyStreamedCnt === 0) {
                      // 流式首气泡阶段已被权限或限频策略拦截
                    } else {
                      const parsedTarget = parsePlatformKey(key);
                      const isGrp = parsedTarget?.kind === 'group';
                      const grpId = isGrp ? String(parsedTarget.id) : '';
                      const permCheck = streamSt?.permEvaluated
                        ? { allowed: !streamSt.abortedByPerm || alreadyStreamedCnt > 0 }
                        : (isGrp
                          ? botPermissions.evaluate({ action: 'sendText', actorRole: 'autonomous', groupId: grpId, sessionKey: key, commit: true })
                          : { allowed: true });
                      if (permCheck.allowed) {
                        const sendCfg = cfg.socialV2?.send ?? {};
                        const maxMsgs = sendCfg.burstEnabled === false ? 1 : Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
                        const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
                        const preExtractedScores = extractAndStripHakimiScoreBlocks(fastEnv.rawBody || '').scoreBlocks;
                        const canonPromiseKey = canonicalV2Key(key) || key;
                        const epFast = alreadyStreamedCnt === 0 && cfg.socialV2?.fastPath?.emptyPromiseGuard !== false
                          ? detectEmptyToolPromise(ended.text, { nonSendToolCount: nonSendToolCounts.get(frame.sessionId) || 0, alreadyRetried: emptyPromiseRetriedKeys.has(canonPromiseKey), hasScoreBlock: preExtractedScores.length > 0 })
                          : { matched: false };
                        if (epFast.matched) {
                          emptyPromiseRetriedKeys.add(canonPromiseKey);
                          armPendingWakeLease(key);
                          v2TurnStartAt.delete(frame.sessionId); collectors.delete(frame.sessionId); turnLeaseNoted.delete(frame.sessionId); nonSendToolCounts.delete(frame.sessionId);
                          keepPendingRoamCover = true;
                          log(`[reserved2] 🛡️ 拦截空头承诺极速气泡 (${key}, 命中="${epFast.matchedPhrase}")，自动追问兑现工具动作`);
                          void deliverPrompt(key, buildEmptyPromiseNudgePrompt({ matchedPhrase: epFast.matchedPhrase, mode: 'v2-pre-send', key, readThroughSeq: readThroughSeqV2(stFast) }), { silent: true, promptPreview: `[empty-promise-guard] ${epFast.matchedPhrase}` }).catch(() => { emptyPromiseRetriedKeys.delete(canonPromiseKey); });
                          return;
                        }
                        let reconciledRawMessages = preExtractedScores.length > 0
                          ? fastEnv.messages.map((m) => extractAndStripHakimiScoreBlocks(m).cleanText).filter(Boolean)
                          : fastEnv.messages;
                        if (preExtractedScores.length > 0 && reconciledRawMessages.length === 0) {
                          reconciledRawMessages = ['🎼 正在为你编曲渲染，稍等一下下喵～'];
                        }
                        if (preExtractedScores.length > 0) {
                          stFast._pendingScoreBlocks = preExtractedScores;
                        }
                        if (streamSt?.sentSentencePrefix && streamedRawCnt > 0) {
                          const trimmedFullBody = String(fastEnv.rawBody || '').trimStart();
                          if (trimmedFullBody.startsWith(streamSt.sentSentencePrefix)) {
                            const afterPrefix = trimmedFullBody
                              .slice(streamSt.sentSentencePrefix.length)
                              .replace(/^\s*\|\|\s*/, '')
                              .trim();
                            const tailParts = afterPrefix
                              ? afterPrefix.split(/\s*\|\|\s*/).map((s) => s.trim()).filter(Boolean)
                              : [];
                            reconciledRawMessages = [streamSt.sentSentencePrefix, ...tailParts];
                          }
                        }
                        const cappedRaw = sendCfg.burstEnabled === false
                          ? [reconciledRawMessages.join(' ')]
                          : reconciledRawMessages.slice(0, maxMsgs);
                        if (!streamSt?.sleepTagNoted && cappedRaw.some((m) => /\[sleep\]/i.test(String(m || '')))) {
                          onOwnerRawSleepTagV2?.(key);
                        }
                        const allSanitized = cappedRaw.map((m) => truncateText(stripHiddenProactiveTags(m), maxChars)).filter(Boolean);
                        let failedFastGuardRes = null;
                        const guardFailed = allSanitized.find((m) => {
                          const g = evaluateReplyGuard(m, { shouldAudit: shouldAuditKey(key), hasKnownTokenFragment });
                          if (!g.allowed) { failedFastGuardRes = g; return true; }
                          return false;
                        });
                        if (guardFailed) {
                          fastEnvelopeHandled = true;
                          if (alreadyStreamedCnt > 0) sendToolSucceededSessions.add(frame.sessionId);
                          const fastReason = failedFastGuardRes?.reason || '疑似敏感路径/令牌/系统指令片段';
                          const fastSafePreview = sanitizeInterceptPreview(guardFailed, { redactSensitiveText, hasKnownTokenFragment });
                          log(`⚠️ [reply-guard] 极速标签回复被安全策略拦截 (${key})，${fastReason}`);
                          appendActivity(`${key} 极速标签回复被安全守卫拦截（${fastReason}）${fastSafePreview ? `｜摘要：${fastSafePreview}` : ''}`);
                          await notifyInterceptedReply({
                            key,
                            rawText: guardFailed,
                            reason: `极速标签回复：${fastReason}`,
                            cfg,
                            sendToQQ,
                            redactSensitiveText,
                            hasKnownTokenFragment,
                            cooldownMap: interceptOwnerCooldowns,
                            sendSessionNotice: false,
                            log,
                          });
                          acknowledgeMessagesV2(stFast, readThroughSeqV2(stFast));
                          markReadCalledKeys.add(key);
                          saveSocialV2State({ key });
                        } else {
                          const rawRemaining = streamedRawCnt > 0 ? cappedRaw.slice(streamedRawCnt) : cappedRaw;
                          let bubbles = rawRemaining.map((m) => truncateText(stripHiddenProactiveTags(m), maxChars)).filter(Boolean);
                          const kaomojiCfg = normalizeKaomojiConfig(cfg.socialV2?.kaomoji ?? DEFAULT_KAOMOJI_CONFIG);
                          const hasPh = bubbles.some((m) => /\{\{\s*k\s*[:：]/i.test(m));
                          if (!kaomojiCfg.enabled) {
                            bubbles = bubbles.map((m) => stripKaomojiFromText(stripKaomojiPlaceholders(m)) || stripKaomojiPlaceholders(m)).filter(Boolean);
                          } else if (hasPh || fastEnv.kaomoji) {
                            const kAllowed = streamSt?.kaomojiEvaluated
                              ? Boolean(streamSt.kaomojiAllowed)
                              : Boolean(evaluateKaomojiTurnGate(stFast, kaomojiCfg)?.allowed);
                            if (!kAllowed) {
                              if (hasPh) bubbles = bubbles.map((m) => stripKaomojiPlaceholders(m)).filter(Boolean);
                            } else if (hasPh) {
                              bubbles = bubbles.map((m) => replaceKaomojiPlaceholders(m));
                            } else if (fastEnv.kaomoji && bubbles.length > 0) {
                              const sample = pickKaomojiSample(fastEnv.kaomoji);
                              if (sample && (bubbles[bubbles.length - 1].length + 1 + sample.length) <= maxChars) {
                                bubbles[bubbles.length - 1] = `${bubbles[bubbles.length - 1]} ${sample}`;
                              }
                            }
                          }
                          const maxPerMin = Number(sendCfg.maxSendPerMinute) || 0;
                          const maxPerHr = Number(sendCfg.maxSendPerHour) || 0;
                          const contRate = evaluateContinuationRateLimit({
                            sendTimes: stFast.sendTimes,
                            now: nowFast,
                            maxPerMin,
                            maxPerHr,
                            alreadyStreamedCnt,
                            requestedCount: bubbles.length,
                          });
                          if (contRate.allowedCount < bubbles.length) {
                            bubbles = bubbles.slice(0, contRate.allowedCount);
                          }
                          if ((bubbles.length > 0 && !contRate.rateBlocked) || alreadyStreamedCnt > 0) {
                            for (let i = 0; i < bubbles.length; i++) stFast.sendTimes.push(nowFast);
                            if (stFast.sendTimes.length > 500) stFast.sendTimes = stFast.sendTimes.slice(-500);
                            let actualReplyId = null;
                            if (alreadyStreamedCnt === 0 && fastEnv.replyToMessageId && /^-?[1-9]\d*$/.test(fastEnv.replyToMessageId)) {
                              try {
                                const resolved = await resolveReplyTargetV2(stFast, parsedTarget?.kind || 'group', parsedTarget?.id || '', fastEnv.replyToMessageId, parsedTarget?.platform, { idOnly: true });
                                if (resolved?.messageId) actualReplyId = resolved.messageId;
                              } catch {}
                            }
                            let effStickerId = fastEnv.stickerId || '';
                            let shouldSendFastSticker = false;
                            if (effStickerId && cfg.socialV2?.sticker?.enabled !== false && v2ToolEnabled('sendSticker')) {
                              const sGate = evaluateStickerTurnGate(stFast, cfg.socialV2?.sticker?.sendProbability);
                              if (sGate.allowed) shouldSendFastSticker = true;
                            } else if (
                              !effStickerId
                              && cfg.socialV2?.smartChime && typeof cfg.socialV2.smartChime === 'object'
                              && cfg.socialV2?.sticker?.enabled !== false
                              && v2ToolEnabled('sendSticker')
                              && typeof getStickerEntries === 'function'
                            ) {
                              const rawEntries = getStickerEntries() || [];
                              const visibleStickers = typeof getVisibleStickerEntries === 'function'
                                ? getVisibleStickerEntries(rawEntries, key)
                                : rawEntries;
                              const pickedSticker = pickContextualAutoSticker({
                                kind: parsedTarget?.kind || 'group',
                                config: cfg.socialV2.smartChime,
                                stickerEntries: visibleStickers,
                                replyText: (bubbles.length ? bubbles : [streamSt?.lastSentText || '']).join(' '),
                                recentMessages: stFast.recentMessages,
                                lastStickerId: stFast.lastAutoStickerId || '',
                              });
                              if (pickedSticker?.id) {
                                const sGate = evaluateStickerTurnGate(stFast, cfg.socialV2?.sticker?.sendProbability);
                                if (sGate.allowed) {
                                  effStickerId = String(pickedSticker.id);
                                  stFast.lastAutoStickerId = effStickerId;
                                  shouldSendFastSticker = true;
                                }
                              }
                            }
                            const stickerGap = Number.isFinite(Number(sendCfg.stickerGapMs))
                              ? Math.min(3000, Math.max(0, Math.round(Number(sendCfg.stickerGapMs))))
                              : 240;
                            const sendFastSticker = async (inlineOnChain = false) => {
                              if (stickerGap > 0) await new Promise((r) => setTimeout(r, stickerGap));
                              const sRes = await sendStickerV2(key, effStickerId, inlineOnChain ? { inlineOnCurrentChain: true, customDelayMs: 0 } : {});
                              const entry = sRes?.entry || { id: effStickerId };
                              const sLabel = entry?.desc || entry?.localNote || '表情包';
                              const stickerLiveText = truncateText(`[表情包:${sLabel}]`, 200);
                              stFast.recentMessages.push(buildAssistantStickerRecord({
                                messageId: sRes?.messageId,
                                entry,
                                fallbackId: effStickerId,
                                stickerLiveText,
                              }));
                              const rLim = Number(cfg.socialV2?.context?.recentLimit) || 100;
                              if (stFast.recentMessages.length > rLim) stFast.recentMessages.splice(0, stFast.recentMessages.length - rLim);
                              saveSocialV2State({ key });
                              emitFastReplyLive(api, {
                                sessionId: frame.sessionId,
                                key,
                                turnId: endedTurnId,
                                text: stickerLiveText,
                                streamed: false,
                              });
                            };
                            if (bubbles.length > 0 && Array.isArray(stFast?.recentMessages) && stFast.recentMessages.length > 0) {
                              const nowFastEcho = Date.now();
                              const nonEchoFast = bubbles.filter((b) => !hasRecentCrossChannelEcho(stFast.recentMessages, b, { targetChannel: 'text', nowMs: nowFastEcho }));
                              if (nonEchoFast.length < bubbles.length) { log(`[tts] ${key} 极速标签检测到 20 秒内已发相同语音条，已过滤 ${bubbles.length - nonEchoFast.length} 条重复文字气泡`); bubbles.splice(0, bubbles.length, ...nonEchoFast); }
                            }
                            try {
                              let acceptedTailCnt = 0;
                              if (bubbles.length > 0) {
                                let autoVoiceHandled = false;
                                if (alreadyStreamedCnt === 0 && canSessionAutoVoice(key)) {
                                  const preRolledVal = autoVoicePreRoll;
                                  const autoVoiceCheck = shouldConvertReplyToAutoVoice({
                                    kind: parsedTarget?.kind || 'group',
                                    messages: bubbles,
                                    config: cfg.socialV2?.smartChime,
                                    ttsEnabled: true,
                                    hasAt: false,
                                    hasReply: Boolean(actualReplyId),
                                    rng: typeof preRolledVal === 'number' ? () => preRolledVal : autoVoiceRng,
                                  });
                                  if (autoVoiceCheck.convert) {
                                    if (clock) clock.readyAt ??= Date.now();
                                    let avGuard = null;
                                    try {
                                      const autoVoiceTimeoutMs = resolveAutoVoiceTimeoutMs(cfg.socialV2?.smartChime, cfg.socialV2?.voice?.tts);
                                      const vRes = await raceAutoVoiceWithTimeout((signal, guard) => { avGuard = guard; return speakVoiceV2(key, bubbles[0], { signal, autoVoiceGuard: guard, isAutoVoice: true }); }, autoVoiceTimeoutMs);
                                      if (vRes?.ok) {
                                        autoVoiceHandled = true;
                                        fastReplyFirstSentAt = Date.now();
                                        acceptedTailCnt = 1;
                                        const liveEntry = vRes.fallbackText
                                          ? String(vRes.cleanText || bubbles[0])
                                          : `[语音] ${String(vRes.cleanText || bubbles[0])}`;
                                        emitFastReplyLive(api, {
                                          sessionId: frame.sessionId,
                                          key,
                                          turnId: endedTurnId,
                                          entries: [liveEntry],
                                          streamed: false,
                                        });
                                      }
                                    } catch (vErr) {
                                      if (avGuard?.voiceCommitted) { autoVoiceHandled = true; acceptedTailCnt = 1; }
                                      else { avGuard?.markTextFallback?.(); log(`[tts] ${key} 极速标签回复自动转语音降级为文字发送（${vErr?.message ?? vErr}）`); }
                                    }
                                  }
                                }
                                if (autoVoiceHandled) {
                                  if (shouldSendFastSticker) {
                                    try { await sendFastSticker(false); } catch {}
                                  }
                                } else {
                                  const tailAnchorAt = streamSt?.lastDispatchAt || streamSt?.lastSentAt || 0;
                                  if (alreadyStreamedCnt > 0 && tailAnchorAt > 0) {
                                    const adaptiveFastSendCfg = { ...sendCfg, adaptiveShortGap: sendCfg.adaptiveShortGap !== false };
                                    const leadGap = computeGapsV2([streamSt.lastSentText, bubbles[0]], 'auto', undefined, undefined, adaptiveFastSendCfg)[0] || 0;
                                    const remGap = leadGap - (Date.now() - tailAnchorAt);
                                    if (remGap > 15) await new Promise((r) => setTimeout(r, remGap));
                                  }
                                  const delays = computeGapsV2(bubbles, 'auto', undefined, undefined, { ...sendCfg, adaptiveShortGap: sendCfg.adaptiveShortGap !== false });
                                  const useFastRet = sendCfg.fastReturnAfterFirst !== false;
                                  const trackTail = useFastRet && (bubbles.length > 1 || shouldSendFastSticker) && ownerContext?.isTargetKey?.(key);
                                  if (trackTail) ownerContext.beginTailDelivery(key);
                                  let firstFastEmitted = false;
                                  const deferredTailLive = [];
                                  if (clock && bubbles.length) clock.readyAt ??= Date.now();
                                  const sentFast = await sendMessagesV2(key, bubbles, delays, actualReplyId, null, {
                                    returnAfterFirst: useFastRet,
                                    onTailFinish: trackTail ? () => ownerContext.finishTailDelivery(key) : undefined,
                                    onFirstBubbleSent: (at) => { fastReplyFirstSentAt = at; },
                                    onTailBubbleSent: (msg, msgIdStr) => {
                                      const single = [msg];
                                      single.messageIds = [msgIdStr];
                                      recordSentMessagesV2(key, single);
                                      if (!firstFastEmitted) {
                                        deferredTailLive.push(msg);
                                      } else {
                                        emitFastReplyLive(api, {
                                          sessionId: frame.sessionId,
                                          key,
                                          turnId: endedTurnId,
                                          text: msg,
                                          streamed: false,
                                        });
                                      }
                                    },
                                    onTailBubbleFailed: () => {
                                      const idx = stFast.sendTimes.indexOf(nowFast);
                                      if (idx >= 0) stFast.sendTimes.splice(idx, 1);
                                      saveSocialV2State({ key });
                                    },
                                    ...(useFastRet && shouldSendFastSticker ? {
                                      afterTail: async () => {
                                        try { await sendFastSticker(true); } catch {}
                                      },
                                    } : {}),
                                  });
                                  const fastSentDoneAt = Date.now();
                                  if (sentFast.length > 0 && !fastReplyFirstSentAt) {
                                    fastReplyFirstSentAt = fastSentDoneAt;
                                  }
                                  recordSentMessagesV2(key, sentFast);
                                  firstFastEmitted = true;
                                  if (sentFast.length > 0 || deferredTailLive.length > 0) {
                                    emitFastReplyLive(api, {
                                      sessionId: frame.sessionId,
                                      key,
                                      turnId: endedTurnId,
                                      entries: [...sentFast, ...deferredTailLive],
                                      streamed: false,
                                    });
                                  }
                                  acceptedTailCnt = sentFast.length + (sentFast?.tailScheduled ? (Number(sentFast.queuedTailCount) || 0) : 0);
                                  if (shouldSendFastSticker && sentFast.length > 0 && !(sentFast?.tailScheduled && useFastRet)) {
                                    try { await sendFastSticker(false); } catch {}
                                  }
                                }
                              } else if (shouldSendFastSticker && alreadyStreamedCnt > 0) {
                                try { await sendFastSticker(false); } catch {}
                              }
                              if (fastEnv.pokeTarget && typeof sendFastPokeV2 === 'function') {
                                try {
                                  await sendFastPokeV2(key, fastEnv.pokeTarget);
                                } catch (pokeErr) {
                                  log(`[reserved2] 极速回复标签顺带拍一拍失败 ${key}: ${pokeErr?.message ?? pokeErr}`);
                                }
                              }
                              if (
                                !ownerContext?.isTargetKey?.(key)
                                && (fastEnv.affectionDelta !== undefined || fastEnv.affectionTrustDelta !== undefined || fastEnv.affectionIntimacyDelta !== undefined)
                                && typeof sqliteMemory?.applyAffectionDelta === 'function'
                              ) {
                                try {
                                  const poolMsgs = [...(Array.isArray(stFast.unread) ? stFast.unread : []), ...(Array.isArray(stFast.recentMessages) ? stFast.recentMessages : [])]
                                    .filter((m) => m && !m.isSelf);
                                  const wantTgt = String(fastEnv.affectionTarget || '').trim();
                                  const matchedMsg = (wantTgt
                                    ? poolMsgs.findLast((m) => String(m.userId || '') === wantTgt || String(m.sender || '').includes(wantTgt))
                                    : null) || poolMsgs.at(-1) || null;
                                  const tgtUserId = matchedMsg?.userId ? String(matchedMsg.userId) : (!isGrp ? String(parsedTarget?.id || '') : '');
                                  const tgtNick = String(matchedMsg?.sender || wantTgt || tgtUserId || '').trim();
                                  if (tgtUserId || tgtNick) {
                                    sqliteMemory.applyAffectionDelta({
                                      groupId: isGrp ? grpId : '',
                                      userId: tgtUserId,
                                      nickname: tgtNick,
                                      delta: fastEnv.affectionDelta !== undefined ? fastEnv.affectionDelta : 0,
                                      trustDelta: fastEnv.affectionTrustDelta,
                                      intimacyDelta: fastEnv.affectionIntimacyDelta,
                                      reason: String(fastEnv.affectionReason || '极速单轮互动好感动态评估').slice(0, 100),
                                      isFriendlyBanter: Boolean(fastEnv.affectionFriendlyBanter),
                                      source: 'llm_turn',
                                    });
                                    stFast.lastAffectionEvalAt = nowFast;
                                  }
                                } catch {}
                              }
                              const skipUnreadAckReply = fastEnv.throughSeq === 0 || (Boolean(activeRoamTurn) && fastEnv.throughSeq === null);
                              let markedCnt = 0;
                              if (!skipUnreadAckReply) {
                                let effSeq = readThroughSeqV2(stFast);
                                if (fastEnv.throughSeq !== null) {
                                  try {
                                    effSeq = requestedReadThroughSeqV2(stFast, { throughSeq: fastEnv.throughSeq }, true);
                                  } catch {}
                                }
                                markedCnt = acknowledgeMessagesV2(stFast, effSeq);
                              }
                              const preBlocked = isSleepingConfigV2(stFast.wakeConfig) && preSleepWaitBlockedV2(stFast, key);
                              const doneFastAt = Date.now();
                              if (!preBlocked) {
                                if (!stFast.wakeConfig.infinite && !stFast.wakeConfig.sleepUntil) stFast.wakeConfig.infinite = true;
                                ensureWakeableV2(stFast, { key });
                                stFast.wakeConfig.confirmedAt = doneFastAt;
                                stFast.wakeConfig.confirmedBy = alreadyStreamedCnt > 0 ? 'fast_tag_stream_reply' : 'fast_tag_reply';
                                cancelReplyCheckV2(key);
                                markReadCalledKeys.add(key);
                              } else {
                                scheduleReplyCheckV2(key);
                              }
                              stFast.lastAiReplyAt = (Number(streamSt?.lastSentAt) > 0 && bubbles.length === 0)
                                ? Number(streamSt.lastSentAt)
                                : (fastReplyFirstSentAt || doneFastAt);
                              stFast.lastActionAt = doneFastAt;
                              stFast.wakeConfig.noActionCount = 0;
                              sendToolSucceededSessions.add(frame.sessionId);
                              fastEnvelopeHandled = true;
                              saveSocialV2State({ key });
                              const totalAccepted = alreadyStreamedCnt + acceptedTailCnt;
                              const totalPlanned = alreadyStreamedCnt + bubbles.length;
                              const firstPreview = (streamSt?.sentTexts?.[0] || bubbles[0] || '').slice(0, 60);
                              log(`[reserved2] ⚡ 单轮极速标签发送 ${key}: 成功 ${totalAccepted}/${totalPlanned} 条${alreadyStreamedCnt > 0 ? ` (流式抢发${alreadyStreamedCnt}条)` : ''}${shouldSendFastSticker ? ' (+1表情)' : ''} (一步标已读 ${markedCnt} 条)`);
                              appendActivity(`${key} [reserved2] 极速单轮回复：${firstPreview}${totalPlanned > 1 ? `（共${totalPlanned}条）` : ''}`);
                            } catch (fastErr) {
                              if (clock) clock.sendFailed = true;
                              for (let i = 0; i < bubbles.length; i++) {
                                const idx = stFast.sendTimes.indexOf(nowFast);
                                if (idx >= 0) stFast.sendTimes.splice(idx, 1);
                              }
                              saveSocialV2State({ key });
                              log(`[reserved2] 极速标签发送失败 ${key}: ${fastErr?.message ?? fastErr}`);
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
              if (currentMode === 'reserved2' && key && !isSilentTurn) {
                const st = getSocialV2State(key);
                if (isAgyBackend && typeof api.getSessionContextStats === 'function' && elasticRollover) {
                  const cStats = api.getSessionContextStats(frame.sessionId);
                  const effCgPost = resolveEffectiveContextGuard(cfg.agy?.contextGuard, key);
                  if (cStats?.exists && effCgPost.enabled) {
                    const stForPreWash = ownerContext?.isTargetKey?.(key)
                      ? { ...st, recentMessages: ownerContext.filterMessagesForScope(key, st.recentMessages) }
                      : st;
                    const scheduledPreWash = elasticRollover.maybeSchedulePreWash({
                      key,
                      st: stForPreWash,
                      convTurns: Number(cStats.convTurns) || 0,
                      maxTurnsPerConv: effCgPost.maxTurnsPerConv,
                      rotationCount: Number(cStats.rotationCount) || 0,
                      promptTokens: Number(cStats.lastPromptTokens) || 0,
                      maxContextTokens: effCgPost.maxContextTokens,
                      sanitize: sanitizeUntrustedText,
                    });
                    if (scheduledPreWash && typeof api.prepareStandbySession === 'function') {
                      try {
                        api.prepareStandbySession(frame.sessionId, { reason: 'turn16_prewash' });
                      } catch {}
                    }
                  }
                }
                const turnStart = v2TurnStartAt.get(frame.sessionId) ?? 0;
                const sendToolHit = sendToolSucceededSessions.has(frame.sessionId);
                if (turnStart > 0 || sendToolHit || fastSilentPreBlocked) {
                  const actionTaken = sendToolHit || fastSilentPreBlocked || Boolean(activeRoamTurn) || (turnStart > 0 && st.lastActionAt >= turnStart);
                  if (actionTaken) {
                    st.wakeConfig.noActionCount = 0;
                  } else {
                    st.wakeConfig.noActionCount = (st.wakeConfig.noActionCount || 0) + 1;
                    const limit = Number(cfg.socialV2?.wake?.noActionLimit) || 3;
                    if (st.wakeConfig.noActionCount >= limit) {
                      log(`[reserved2] ${key} 连续 ${st.wakeConfig.noActionCount} 次唤醒无行动，重置唤醒配置`);
                      st.wakeConfig = defaultWakeConfigV2(key);
                      st.bootstrapSent = true;
                      st.wakeConfig.noActionCount = 0;
                    }
                  }
                  saveSocialV2State({ key });
                } else {
                  log(`[reserved2] ${key} 回合结束但缺少 turn/start（重连补发），跳过无行动计数`);
                }
                const turnReplied = Boolean(receipt?.ackAt || sendToolHit || (turnStart > 0 && st.lastAiReplyAt >= turnStart));
                const turnLatencyMs = turnStart > 0 ? Math.max(0, Date.now() - turnStart) : 0;
                const streamedFirst = Number(streamSt?.sentCount) > 0;
                // 只认实际发送确认。拍一拍、语音、工具成功和回合结束都不能代替文字回执。
                const firstBubbleAt = receipt?.ackAt || streamSt?.firstSentAt || fastReplyFirstSentAt;
                const firstBubbleMs = turnStart > 0 && firstBubbleAt >= turnStart
                  ? Math.max(1, firstBubbleAt - turnStart) : 0;
                if (clock) {
                  if (receipt?.readyAt) clock.readyAt = Math.min(clock.readyAt || Infinity, receipt.readyAt);
                  if (receipt?.sendAt) clock.sendAt = receipt.sendAt;
                  // The comparison uses the same successful V2 send for ready/send/ACK.
                  // A tool hit or optimistic fallback is not a matching OneBot receipt.
                  if (receipt?.ackAt && !sendToolHit && parsePlatformKey(key)?.platform === 'qq') {
                    clock.qqTextReadyAt = receipt.readyAt;
                  }
                  if (firstBubbleAt > 0) clock.ackAt = firstBubbleAt;
                  const reason = ended.reason || {};
                  const message = String(reason.message || reason.error?.message || '');
                  clock.sendFailed ||= receipt?.failed;
                  clock.timedOut = receipt?.timedOut || /timeout|timed out|超时/i.test(message);
                  clock.rateLimited = receipt?.rateLimited || /\b429\b|限流|rate limit/i.test(message);
                  const status = reason.kind === 'aborted' ? 'cancelled'
                    : reason.kind === 'error' || (clock.sendFailed && !clock.ackAt) ? 'failed'
                    : clock.ackAt ? 'acknowledged' : clock.silent ? 'silent' : 'missingReceipt';
                  if (status === 'acknowledged') loadMonitor.record(key, clock);
                  runtimeMetrics.recordPerformance?.(clock, status);
                }
                const rawLsTimings = frame.event?.data?.timings || null;
                runtimeMetrics.recordTurnOutcome({
                  replied: turnReplied,
                  latencyMs: turnLatencyMs,
                  delivery: wakeTiming && firstBubbleMs ? {
                    intakeMs: wakeTiming.scheduledAt - wakeTiming.receivedAt,
                    debounceMs: wakeTiming.wakeAt - wakeTiming.scheduledAt - (wakeTiming.retryWaitMs || 0),
                    retryWaitMs: wakeTiming.retryWaitMs || 0,
                    retryCount: wakeTiming.retryCount || 0,
                    chat: wakeTiming.chat,
                    content: wakeTiming.content,
                    prepareMs: (wakeTiming.originalEnqueuedAt ?? wakeTiming.enqueuedAt) - wakeTiming.wakeAt,
                    queueMs: turnStart - wakeTiming.enqueuedAt,
                    endToEndMs: firstBubbleAt - wakeTiming.receivedAt,
                    ...(receipt?.ackAt ? {
                      beforeSendMs: receipt.readyAt - turnStart,
                      sendQueueMs: receipt.sendAt - receipt.readyAt,
                      transportMs: receipt.ackAt - receipt.sendAt,
                    } : {}),
                  } : null,
                  key,
                  backend: String(frame.event?.data?.backend || ''),
                  stageTimings: rawLsTimings
                    ? {
                        ...rawLsTimings,
                        firstBubbleMs: turnReplied ? firstBubbleMs : 0,
                        totalTurnMs: turnLatencyMs || rawLsTimings.totalTurnMs || 0,
                      }
                    : (turnReplied && turnStart > 0 ? { firstBubbleMs, totalTurnMs: turnLatencyMs } : null),
                  streamedFirstBubble: streamedFirst,
                  streamSplitMode: streamedFirst ? String(streamSt?.splitMode || '') : '',
                  fastTagUsed: Boolean(fastEnvelopeHandled),
                });
              }
              const prevTurnStartAt = v2TurnStartAt.get(frame.sessionId) ?? 0;
              v2TurnStartAt.delete(frame.sessionId);
              collectors.delete(frame.sessionId);
              turnLeaseNoted.delete(frame.sessionId);
              if (key) {
                finalizeDeferredFactCheckCache(pendingFactCheckByKey, key, factCheckStore, log);
                botPermissions.resetTurnCounters(key);
              }
              const sendToolSucceeded = sendToolSucceededSessions.has(frame.sessionId);
              const turnNonSendTools = nonSendToolCounts.get(frame.sessionId) || 0;
              nonSendToolCounts.delete(frame.sessionId);
              sendToolSucceededSessions.delete(frame.sessionId);
              pendingSendToolCalls.delete(frame.sessionId);
              toolCallNames.delete(frame.sessionId);
              const isFarewell = social.exitingSessions.has(frame.sessionId);
              if (isFarewell) social.exitingSessions.delete(frame.sessionId);
              const silentQueue = social.silentTurns.get(frame.sessionId) ?? [];
              const silentNow = Date.now();
              while (silentQueue.length && silentNow - silentQueue[0].ts > SILENT_TURN_TIMEOUT_MS) silentQueue.shift();
              if (silentQueue.length > 0) {
                silentQueue.shift();
                if (silentQueue.length > 0) social.silentTurns.set(frame.sessionId, silentQueue);
                else social.silentTurns.delete(frame.sessionId);
                log(`摘要投喂 turn 结束，静默 (${key})`);
                return;
              }
              const hadExplicitMarkRead = markReadCalledKeys.has(key);
              const hadExplicitWakeConfig = wakeConfigUpdatedKeys.has(key);
              const postWake = handleTurnPostWakeSettlement({
                key,
                ended,
                prevTurnStartAt,
                fastEnvelopeHandled,
                fastSilentPreBlocked,
                sendToolSucceeded,
                turnNonSendTools,
                emptyPromiseRetriedKeys,
                hadExplicitMarkRead,
                hadExplicitWakeConfig,
              });
              if (postWake?.nudgedFollowup) return;
              await handleLegacyOrFallbackTurnEnd({
                key,
                ended,
                isFarewell,
                sendToolSucceeded,
                fastEnvelopeHandled,
                fastEnvelopeMatched,
                hadExplicitMarkRead,
                hadExplicitWakeConfig,
                activeRoamTurn,
              });
              } finally {
                if (!keepPendingRoamCover && key) {
                  clearPendingRoamCover(key);
                  clearActiveRoamTurn(key);
                }
                if (key && !isSilentTurn && !continuingLookup && ownerContext?.isTargetKey?.(key)) {
                  if (ended.reason?.kind === 'completed') ownerContext.markTurnCompleted(key);
                  else ownerContext.clearActiveTurn(key);
                }
              }
            }
          } else {
            await handleMuxControlRequestFrame(envelope, frame);
          }
  }

  function createMuxSessionDispatcher({ maxBacklog = DEFAULT_MAX_SESSION_LANE_BACKLOG } = {}) {
    return createMuxQueue(processMuxEnvelope, {
      maxBacklog,
      onError: (key, error) => log('会话事件处理异常 (' + key + '):', error?.message ?? error),
    });
  }

  async function pumpMux() {
    let retryMs = 3000;
    let failureStreak = 0;
    for (;;) {
      let framesThisStream = 0;
      const maxBacklogCfg = Number(getCfg()?.socialV2?.fastPath?.maxMuxSessionBacklog) || DEFAULT_MAX_SESSION_LANE_BACKLOG;
      const dispatcher = createMuxSessionDispatcher({ maxBacklog: maxBacklogCfg });
      try {
        log(getIsAgyBackend() ? '连接 AGY CLI 事件流…' : '连接 DSH 事件流…');
        for await (const envelope of sessionEvents()) {
          framesThisStream += 1;
          dispatcher.enqueue(envelope);
          const capacity = dispatcher.waitForCapacity();
          if (capacity) await capacity;
        }
        await dispatcher.flushAll();
        log(`推理引擎事件流已结束（本次收到 ${framesThisStream} 帧）`);
      } catch (error) {
        log('事件流中断:', error?.message ?? error);
        await dispatcher.flushAll();
      } finally {
        const social = getSocial();
        fastStreamStates.clear();
        wakeTimings.clear();
        activeTurnIds.clear();
        collectors.clear();
        learnerCollectors.clear();
        onStreamFinally?.();
        for (const [, waiters] of learnerWaiters.entries()) {
          for (const w of (Array.isArray(waiters) ? waiters : [])) {
            try { clearTimeout(w.timer); } catch {}
            try { w.reject?.(new Error('事件流已断开')); } catch {}
          }
        }
        learnerWaiters.clear();
        social?.silentTurns?.clear();
        sendToolSucceededSessions.clear();
        pendingSendToolCalls.clear();
        v2TurnStartAt.clear();
        toolCallNames.clear();
        pendingWakeKeys.clear();
        clearAllPendingWakeLeases();
        social?.exitingSessions?.clear();
        wakeConfigUpdatedKeys.clear();
        markReadCalledKeys.clear();
        wakeConfigMissCount.clear();
        activeWaits.clear();
      }
      if (framesThisStream > 0) {
        failureStreak = 0;
        retryMs = 3000;
      } else {
        failureStreak += 1;
        retryMs = Math.min(30000, retryMs * 2);
        if (failureStreak === 3) {
          log('⚠️ 连续多次连上 DSH 事件流后一帧都没收到就断开：多半是 DSH 侧事件流协议/版本不匹配'
            + '（可在 DSH 里核对版本，或查看 issue #34）。已改为指数退避重连，不再每 3 秒刷屏。');
        }
      }
      await sleep(retryMs);
    }
  }



  return {
    cancelPendingEntry,
    handlePendingAnswer,
    handleRecallNotice,
    handleInlineHostLookup,
    registerPending,
    trackTurnEvent,
    processMuxEnvelope,
    createMuxSessionDispatcher,
    pumpMux,
  };
}
