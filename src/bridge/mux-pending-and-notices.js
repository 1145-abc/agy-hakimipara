/**
 * 多路复用挂起问答/撤回通知/学习会话流式分发与回退投递辅助模块
 * (src/bridge/mux-pending-and-notices.js)
 */
import crypto from 'node:crypto';
import { createTurnCollector } from '../turn-collector.js';
import { mdToPlain } from '../md-to-plain.js';
import { sanitizeUntrustedText } from '../qq-model-view.js';
import { parsePlatformKey, isPrivateSessionKey } from '../platform-key.js';
import {
  evaluateReplyGuard,
  executeHostLookupAsync,
  sanitizeInterceptPreview,
  notifyInterceptedReply,
} from '../v2-hybrid-speedup.js';
import { SLANG_STATUS, slangScopeVisible } from '../slang-learner.js';
import { detectEmptyToolPromise, buildEmptyPromiseNudgePrompt } from '../empty-promise-guard.js';
import { lookupMemeOnline, sanitizeMemeLookupTerm } from '../web-search.js';
import { SENSITIVE_RE } from '../sensitive.js';

const HARD_PROOF_OR_CODE_RE = /(?:证明|推导|微积分|矩阵|定理|方程|复杂度|源码|编译|报错|stack\s*trace|function\s*\(|```|\$\$|\\frac|\\int|\\sum)/i;

export function createMuxPendingAndNoticeHelpers({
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
  v2ToolEnabled = null,
  botPermissions = null,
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
  webLookupFn = null,
  appendActivity,
  log,
}) {
  function clearPendingRoamCover(targetKey) {
    const map = biliRuntime?.pendingRoamCovers;
    if (!(map instanceof Map) || !targetKey) return;
    map.delete(targetKey);
    const canon = typeof canonicalV2Key === 'function' ? canonicalV2Key(targetKey) : '';
    if (canon) map.delete(canon);
    const parsed = parsePlatformKey(targetKey);
    if (parsed && (!parsed.platform || parsed.platform === 'qq')) {
      map.delete(parsed.bareKey);
      map.delete(`qq:${parsed.bareKey}`);
    }
  }

  async function cancelPendingEntry(entry) {
    if (!entry) return;
    const api = getApi();
    try {
      if (entry.kind === 'approval') {
        await withTimeout(api.respond({
          clientId: entry.clientId,
          eventId: entry.eventId,
          outcome: { kind: 'result', value: 'rejected' },
        }), 5000, '取消挂起回执');
        log(`已取消挂起审批（拒绝回执）: ${entry.eventId ?? entry.rpcId}`);
      } else if (entry.kind === 'question') {
        await withTimeout(api.respond({
          clientId: entry.clientId,
          eventId: entry.eventId,
          outcome: { kind: 'result', value: { answers: [] } },
        }), 5000, '取消挂起回执');
        log(`已取消挂起提问（空答案回执）: ${entry.eventId ?? entry.rpcId}`);
      }
    } catch (error) {
      log('取消挂起请求回执失败:', error?.message ?? error);
    }
  }

  async function handlePendingAnswer(p, answerText, key, isOwner = false) {
    const api = getApi();
    if (p.kind === 'question') {
      if (!isOwner) return false;
      const answers = [];
      for (const q of p.questions) {
        const opts = q.options ?? [];
        const hit = opts.find((o) => o.label.trim().toLowerCase() === answerText.trim().toLowerCase());
        if (hit) answers.push({ id: q.id, selected: [hit.label] });
        else answers.push({ id: q.id, selected: [], custom: answerText });
      }
      try {
        const receipt = await api.respond({
          clientId: p.clientId,
          eventId: p.eventId,
          outcome: { kind: 'result', value: { answers } },
        });
        log(`已回答提问 (${key}):`, receipt);
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('回答问题失败（保留挂起以便重试）:', error.message);
        await sendToQQ(key, '⚠️ 回答提交失败，请再回复一次。');
      }
      return;
    }
    if (p.kind === 'approval') {
      if (!isOwner) {
        await sendToQQ(key, '审批仅管理员可操作');
        return;
      }
      const t = answerText.trim().toLowerCase();
      let outcome = null;
      for (const w of APPROVE_WORDS) if (t === w) outcome = 'allowed-once';
      for (const w of REJECT_WORDS) if (t === w) outcome = 'rejected';
      if (!outcome) {
        await sendToQQ(key, '请回复「通过」或「拒绝」来决定这个审批');
        return;
      }
      try {
        const receipt = await api.respond({
          clientId: p.clientId,
          eventId: p.eventId,
          outcome: { kind: 'result', value: outcome },
        });
        log(`已处理审批 (${key}): ${outcome}`, receipt);
        await sendToQQ(key, outcome === 'allowed-once' ? '✅ 已通过审批' : '❌ 已拒绝审批');
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('处理审批失败（保留挂起以便重试）:', error.message);
        await sendToQQ(key, '⚠️ 审批回执提交失败，请再回复一次「通过」或「拒绝」。');
      }
      return;
    }
  }

  function handleRecallNotice(event) {
    const type = event?.notice_type;
    if (type !== 'group_recall' && type !== 'friend_recall') return false;
    const channel = event?._channel === 'wechat' ? 'wechat' : 'qq';
    const groupId = event?.group_id ?? event?.groupId ?? null;
    const key = groupId != null ? convKey('group', String(groupId), channel) : convKey('private', String(event?.user_id ?? ''), channel);
    const canonical = canonicalV2Key(key);
    const messageId = event?.message_id != null ? String(event.message_id) : '';
    if (!canonical || !messageId) return false;
    const st = getSocialV2().conversations.get(canonical);
    if (!st) return false;

    const originals = [...(st.recentMessages || []), ...(st.unread || [])]
      .filter((m) => m && String(m.messageId ?? '') === messageId);
    if (!originals.length) return false;

    const placeholder = (m) => ({
      ...m,
      text: '[该消息已被撤回]',
      plain: '[该消息已被撤回]',
      tail: '',
      media: [],
      hasMedia: false,
      forwardIds: [],
      hasForward: false,
      recalled: true,
    });
    for (const field of ['recentMessages', 'unread']) {
      st[field] = (st[field] || []).map((m) => (String(m?.messageId ?? '') === messageId ? placeholder(m) : m));
    }
    for (const cached of replyInfoCache.keys()) {
      if (String(cached).startsWith(`${canonical}:`)) replyInfoCache.delete(cached);
    }
    const media = messageMediaStore.get(canonical);
    if (media) {
      media.delete(messageId);
      for (const m of originals) if (m.seq != null) media.delete(String(m.seq));
    }
    for (const m of originals) {
      for (const fid of m.forwardIds || []) seenForwardIds.get(canonical)?.delete(String(fid));
    }
    saveSocialV2State({ key: canonical });
    log(`已处理撤回：${canonical} messageId=${messageId}`);
    return true;
  }

  async function registerPending(key, entry) {
    const existing = pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      pending.delete(key);
      log(`新挂起请求覆盖旧请求 (${key})`);
      cancelPendingEntry(existing).catch(() => {});
    }
    const timer = setTimeout(() => {
      if (pending.get(key) === entry) {
        pending.delete(key);
        log(`挂起请求超时 (${key})`);
        cancelPendingEntry(entry).catch(() => {});
        sendToQQ(key, '⏰ 等待回答超时，已取消该请求');
      }
    }, getCfg().questionTimeoutMs);
    entry.timer = timer;
    pending.set(key, entry);
  }

  function queryConfirmedSlangForLookup(q, sc) {
    const entries = Array.isArray(getSlangEntries?.()) ? getSlangEntries() : [];
    const kw = String(q || '').trim().toLowerCase();
    const scoreHit = (e) => {
      if (!kw) return 1;
      const c = String(e.content || e.term || '').toLowerCase();
      const m = String(e.meaning || '').toLowerCase();
      const u = String(e.usage || '').toLowerCase();
      const ex = String(e.example || '').toLowerCase();
      if (c === kw) return 5;
      if (c.startsWith(kw)) return 4;
      if (c.includes(kw)) return 3;
      if (c.length >= 2 && kw.includes(c)) return 2;
      if (m.includes(kw) || u.includes(kw) || ex.includes(kw)) return 1;
      return 0;
    };
    return entries
      .filter((e) => e && (!e.status || e.status === SLANG_STATUS.CONFIRMED) && (e.content || e.term) && e.meaning && slangScopeVisible(e.scope, sc))
      .map((e, idx) => ({ e, idx, score: scoreHit(e) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || (Number(b.e.count) || 0) - (Number(a.e.count) || 0) || b.idx - a.idx)
      .slice(0, 6)
      .map((x) => x.e);
  }

  async function runAsyncHostLookupForSession(key, lookupEnv, stFast = null) {
    const cfg = getCfg() || {};
    const st = stFast || getSocialV2State(key);
    const effWebLookupFn = typeof webLookupFn === 'function'
      ? webLookupFn
      : (q, opts) => lookupMemeOnline(q, { ...opts, root: cfg.rootDir || process.cwd(), selfNames: [cfg.workspaceTitle, cfg.wechat?.selfName].filter(Boolean) });
    return executeHostLookupAsync({
      lookupEnv,
      key,
      readThroughSeq: readThroughSeqV2(st),
      sqliteMemory,
      querySlangFn: queryConfirmedSlangForLookup,
      webLookupFn: effWebLookupFn,
      onlineSlangFallback: cfg.slang?.onlineLookup !== false,
      sanitize: sanitizeUntrustedText,
    });
  }

  async function handleInlineHostLookup({ sessionKey, lookupEnv } = {}) {
    const cfg = getCfg();
    const socialV2 = getSocialV2();
    const key = String(sessionKey || '').trim();
    if (!key || !lookupEnv || lookupEnv.kind !== 'lookup') return { handled: false };
    if (cfg.socialV2?.fastPath?.inlineExternalLookup === false) return { handled: false };
    if (getCurrentMode() !== 'reserved2' || socialV2?.paused || !v2SessionAllowed(key)) {
      return { handled: false };
    }
    const canonFastKey = canonicalV2Key(key) || key;
    if (hostLookupUsedKeys.has(canonFastKey)) {
      return { handled: false, quotaExhausted: true };
    }
    hostLookupUsedKeys.add(canonFastKey);
    const stFast = getSocialV2State(key);
    const lkp = await runAsyncHostLookupForSession(key, lookupEnv, stFast);
    const prevLease = activeTurnReadOnlyLeases.get(canonFastKey);
    if (prevLease) {
      activeTurnReadOnlyLeases.set(canonFastKey, { ...prevLease, expiresAt: Date.now() + 90_000 });
    }
    log(`[reserved2] ⚡ 同栈原位代查 <lookup type="${lkp.lookupType}" query="${lkp.query}"/> (${key}, 来源=${lkp.source || 'local'}, 命中 ${lkp.hitCount} 条)，0 拆建热续写二跳`);
    return {
      handled: true,
      lookupType: lkp.lookupType,
      query: lkp.query,
      hitCount: lkp.hitCount,
      source: lkp.source || 'local',
      continuationPrompt: lkp.continuationPrompt,
    };
  }

  function handleLearnerSessionEvent(frame) {
    if (!learnerSessions.has(frame.sessionId)) return false;
    let learnerCollector = learnerCollectors.get(frame.sessionId) ?? null;
    if (!learnerCollector && frame.event.type === 'turn/start') {
      learnerCollector = createTurnCollector();
      learnerCollectors.set(frame.sessionId, learnerCollector);
      const activeWaiter = (learnerWaiters.get(frame.sessionId) ?? [])[0];
      if (activeWaiter) activeWaiter._accumText = '';
    }
    if (frame.event.type === 'assistant/text_delta') {
      const activeWaiter = (learnerWaiters.get(frame.sessionId) ?? [])[0];
      if (activeWaiter && typeof activeWaiter.onDelta === 'function') {
        const delta = String(frame.event.data?.delta ?? '');
        const fullText = typeof frame.event.data?.fullText === 'string'
          ? frame.event.data.fullText
          : `${activeWaiter._accumText || ''}${delta}`;
        activeWaiter._accumText = fullText;
        try {
          activeWaiter.onDelta({
            delta,
            fullText,
            step: Number.isFinite(Number(frame.event.data?.step)) ? Number(frame.event.data.step) : 0,
          });
        } catch {}
      }
    }
    const learnerEnded = learnerCollector ? learnerCollector.push(frame.event) : null;
    if (learnerEnded) {
      learnerCollectors.delete(frame.sessionId);
      const waiters = learnerWaiters.get(frame.sessionId) ?? [];
      const waiter = waiters.shift();
      if (waiters.length === 0) learnerWaiters.delete(frame.sessionId);
      if (waiter) {
        clearTimeout(waiter.timer);
        if (learnerEnded.reason.kind === 'completed') {
          const finalText = learnerEnded.text.trim()
            ? learnerEnded.text
            : String(waiter._accumText || '');
          if (finalText.trim()) {
            waiter.resolve(finalText);
          } else {
            waiter.reject(new Error('学习会话已完成但返回空文本'));
          }
        } else {
          const errDetail = learnerEnded.reason?.error?.message || learnerEnded.reason.kind;
          waiter.reject(new Error(`学习会话 turn 未正常完成：${errDetail}`));
        }
      }
      cleanupOrphanLearnerSession?.(frame);
    }
    return true;
  }

  function handleTurnPostWakeSettlement({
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
  }) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const socialV2 = getSocialV2();
    if (key) {
      const canonDoneKey = canonicalV2Key(key) || key;
      activeTurnReadOnlyLeases.delete(canonDoneKey);
      hostLookupUsedKeys.delete(canonDoneKey);
      if (currentMode === 'reserved2' && ended.reason?.kind === 'completed' && cfg.socialV2?.fastPath?.emptyPromiseGuard !== false) {
        const lastSelf = sendToolSucceeded && !fastEnvelopeHandled && turnNonSendTools === 0 && !emptyPromiseRetriedKeys.has(canonDoneKey)
          ? getSocialV2State(key)?.recentMessages?.at(-1)
          : null;
        const epSent = lastSelf?.isSelf && Number(lastSelf.ts) >= prevTurnStartAt
          ? detectEmptyToolPromise(lastSelf.plain || lastSelf.text || '', { nonSendToolCount: 0 })
          : { matched: false };
        if (epSent.matched) {
          emptyPromiseRetriedKeys.add(canonDoneKey);
          pendingWakeKeys.add(key);
          armPendingWakeLease(key);
          log(`[reserved2] 🛡️ 检测到已发消息含未兑现承诺 (${key}, 命中="${epSent.matchedPhrase}")，自动触发单次补救续写`);
          void deliverPrompt(
            key,
            buildEmptyPromiseNudgePrompt({
              matchedPhrase: epSent.matchedPhrase,
              mode: 'v2-after-send',
              key,
              readThroughSeq: readThroughSeqV2(getSocialV2State(key)),
            }),
            { silent: true, promptPreview: `[empty-promise-followup] ${epSent.matchedPhrase}` },
          ).catch(() => {
            emptyPromiseRetriedKeys.delete(canonDoneKey);
            pendingWakeKeys.delete(key);
            disarmPendingWakeLease(key);
          });
          return { nudgedFollowup: true };
        }
        emptyPromiseRetriedKeys.delete(canonDoneKey);
      }
    }
    if (pendingWakeKeys.has(key)) {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      if (isPrivateSessionKey(key)) {
        const ownerActuallyReplied = sendToolSucceeded && (Number(socialV2.conversations.get(key)?.lastAiReplyAt) || 0) >= prevTurnStartAt;
        onOwnerProactiveTurnEndedV2(key, ownerActuallyReplied);
        wakeConfigUpdatedKeys.delete(key);
        markReadCalledKeys.delete(key);
        wakeConfigMissCount.delete(key);
        replayPendingWakeReasonsV2(key);
      } else if (fastSilentPreBlocked || hadExplicitWakeConfig || hadExplicitMarkRead) {
        ensureWakeableV2(getSocialV2State(key), { key });
        wakeConfigUpdatedKeys.delete(key);
        markReadCalledKeys.delete(key);
        wakeConfigMissCount.delete(key);
        replayPendingWakeReasonsV2(key);
      } else if (sendToolSucceeded && cfg.socialV2?.wake?.preSleepWaitEnabled !== true) {
        const stAuto = getSocialV2State(key);
        acknowledgeMessagesV2(stAuto, readThroughSeqV2(stAuto));
        ensureWakeableV2(stAuto, { key });
        wakeConfigMissCount.delete(key);
        saveSocialV2State({ key });
        log(`[reserved2] ${key} 本轮已发送消息，省流模式自动确认已读收尾（免除追问提醒）`);
        replayPendingWakeReasonsV2(key);
      } else {
        const currentMiss = (wakeConfigMissCount.get(key) ?? 0) + 1;
        const maxReminders = Number(cfg.socialV2?.wake?.maxWakeConfigReminders) || 1;
        if (currentMiss < maxReminders) {
          wakeConfigMissCount.set(key, currentMiss);
          pendingWakeKeys.add(key);
          armPendingWakeLease(key);
          deliverPrompt(key, buildWakeReminderPromptV2(key)).then((result) => {
            if (result && result.ok === false) {
              pendingWakeKeys.delete(key);
              disarmPendingWakeLease(key);
            }
          }).catch((error) => {
            pendingWakeKeys.delete(key);
            disarmPendingWakeLease(key);
            log(`[reserved2] ${key} 唤醒提醒投递失败: ${error?.message ?? error}`);
          });
          log(`[reserved2] ${key} 未设置唤醒条件，发送提醒 (${currentMiss}/${maxReminders})`);
        } else {
          const st = getSocialV2State(key);
          acknowledgeMessagesV2(st, readThroughSeqV2(st));
          st.wakeConfig = defaultWakeConfigV2(key);
          wakeConfigMissCount.delete(key);
          saveSocialV2State({ key });
          log(`[reserved2] ${key} 未显式收尾，已自动标读并重置为默认潜水唤醒配置`);
          replayPendingWakeReasonsV2(key);
        }
      }
    } else {
      replayPendingWakeReasonsV2(key);
    }
    return { nudgedFollowup: false };
  }

  async function handleLegacyOrFallbackTurnEnd({
    key,
    ended,
    isFarewell,
    sendToolSucceeded,
    fastEnvelopeHandled,
    fastEnvelopeMatched,
    hadExplicitMarkRead,
    hadExplicitWakeConfig,
    activeRoamTurn = null,
  }) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const socialV2 = getSocialV2();
    const resetExitingFarewell = (msg) => {
      if (!isFarewell) return;
      const st = socialState(key);
      if (st.phase === 'exiting') {
        st.phase = 'idle';
        st.activeDeadlineAt = 0;
        st.activeExitAt = 0;
        if (msg) log(msg);
      }
    };

    if (ended.reason.kind === 'completed' && ended.text.trim()) {
      const plain = mdToPlain(ended.text);
      if (!plain.trim()) {
        log(`agent 回复为空（仅格式/空白）(${key})`);
        resetExitingFarewell(`社交模式：${key} 空退场回合，回到观望`);
        return;
      }
      if (isSilentMarker(plain)) {
        log(`社交模式：AI 选择静默（${SILENT_MARKER}）(${key})`);
        resetExitingFarewell(`社交模式：${key} 退场选择静默，回到观望`);
        return;
      }
      if (sendToolSucceeded) {
        log(`工具已发送消息，跳过自动转发 (${key})`);
        resetExitingFarewell(`社交模式：${key} 工具发送后退场完成，回到观望`);
        return;
      }
      if (fastEnvelopeHandled || fastEnvelopeMatched) {
        return;
      }
      if (!isSocialEnabled() && currentMode === 'reserved2') {
        const cleanedText = plain.replace(/^\[abuse\|gpt\]\s*/i, '').trim();
        const looksInternal = isInternalSummaryOutput(cleanedText);
        const looksRoamSkip = /^(?:好的[，,。！!]?\s*)?(?:这条|这个视频|先)?(?:先)?(?:不发|不分享|不说|不回|跳过|略过|保持潜水|继续潜水|先潜水)|(?:先不发了|继续潜水|保持潜水)[。！!~～]*$/i.test(cleanedText);
        const mentionsRoamVideo = Boolean(
          activeRoamTurn
          && cleanedText
          && !looksInternal
          && !looksRoamSkip
          && (
            (activeRoamTurn.bvid && cleanedText.toLowerCase().includes(String(activeRoamTurn.bvid).toLowerCase()))
            || /https?:\/\/(?:www\.)?bilibili\.com\/video\/BV[0-9A-Za-z]+/i.test(cleanedText)
            || /https?:\/\/b23\.tv\/[0-9A-Za-z]+/i.test(cleanedText)
          ),
        );
        const canForwardRoamFallback = Boolean(
          mentionsRoamVideo
          && !socialV2?.paused
          && (typeof v2SessionAllowed !== 'function' || v2SessionAllowed(key))
          && (typeof v2ToolEnabled !== 'function' || v2ToolEnabled('sendMessage')),
        );
        const pst = isPrivateSessionKey(key) ? getSocialV2State(key) : null;
        const canForwardPrivateFallback = Boolean(
          !canForwardRoamFallback
          && isPrivateSessionKey(key)
          && !hadExplicitMarkRead
          && !hadExplicitWakeConfig
          && !isTimerWakeReason(pst?.lastWakeReason)
          && (Array.isArray(pst?.unread) && pst.unread.length > 0)
          && cleanedText
          && !looksInternal,
        );
        if (!canForwardRoamFallback && !canForwardPrivateFallback) {
          const hasSensitiveInternal = shouldAuditKey(key) && (hasKnownTokenFragment(plain) || SENSITIVE_RE.test(plain));
          if (hasSensitiveInternal) {
            log(`[reserved2] AI 内部输出（不自动转发，已脱敏）(${key})`);
            appendActivity(`${key} [reserved2] AI 内部输出（不自动转发，已脱敏）`);
          } else {
            log(`[reserved2] AI 内部输出（不自动转发）(${key}): ${plain.slice(0, 80)}`);
            appendActivity(`${key} [reserved2] AI 内部输出：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
          }
          return;
        }
        if (shouldBlockSilentReply(key)) {
          log(`静默模式，拦截在途回复 (${key})`);
          appendActivity(`${key} 静默模式，拦截在途回复`);
          return;
        }
        const parsedFb = parsePlatformKey(key);
        if (canForwardRoamFallback && parsedFb?.kind === 'group' && botPermissions && typeof botPermissions.evaluate === 'function') {
          const permRes = botPermissions.evaluate({
            action: 'sendText',
            actorRole: 'autonomous',
            groupId: String(parsedFb.id),
            sessionKey: key,
            commit: true,
          });
          if (!permRes?.allowed) {
            log(`[reserved2] [bili-roam] 兜底转发被群权限/限频策略拦截 (${key})`);
            return;
          }
        }
        const cleanedPrivate = cleanedText;
        const hasKnownToken = hasKnownTokenFragment(cleanedPrivate);
        const replyGuardCheck = evaluateReplyGuard(cleanedPrivate, { shouldAudit: shouldAuditKey(key), hasKnownTokenFragment });
        if (!replyGuardCheck.allowed || (shouldAuditKey(key) && (SENSITIVE_RE.test(cleanedPrivate) || hasKnownToken))) {
          const blockReason = replyGuardCheck.reason || `疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`;
          const safePrev = sanitizeInterceptPreview(cleanedPrivate, { redactSensitiveText, hasKnownTokenFragment });
          log(`⚠️ 回复被安全策略拦截 (${key})，${blockReason}`);
          appendActivity(`${key} agent 回复被拦截（${blockReason}）${safePrev ? `｜摘要：${safePrev}` : ''}`);
          await notifyInterceptedReply({
            key,
            rawText: cleanedPrivate,
            reason: blockReason,
            cfg,
            sendToQQ,
            redactSensitiveText,
            hasKnownTokenFragment,
            cooldownMap: interceptOwnerCooldowns,
            sendSessionNotice: true,
            log,
          });
          return;
        }
        if (canForwardRoamFallback) {
          const stRoam = getSocialV2State(key);
          log(`[reserved2] [bili-roam] 模型裸文本分享未包标签，已自动兜底转发 (${key}) ${cleanedPrivate.length} 字`);
          appendActivity(`${key} [bili-roam] 兜底分享：${cleanedPrivate.slice(0, 80)}${cleanedPrivate.length > 80 ? '…' : ''}`);
          await sendToQQ(key, cleanedPrivate, { ai: true });
          if (lastSendSucceeded(key)) {
            ownerContext?.recordDeliveredText?.(key, [cleanedPrivate]);
            recordSentMessagesV2(key, [cleanedPrivate]);
            if (stRoam) {
              const nowRoam = Date.now();
              stRoam.lastAiReplyAt = nowRoam;
              stRoam.lastActionAt = nowRoam;
              if (stRoam.wakeConfig) stRoam.wakeConfig.noActionCount = 0;
              saveSocialV2State({ key });
            }
          }
          return;
        }
        const snapSeq = readThroughSeqV2(pst);
        log(`[reserved2] 私聊未调发送工具，自动兜底转发文本回复 (${key}) ${cleanedPrivate.length} 字`);
        appendActivity(`${key} [reserved2] 私聊兜底回复：${cleanedPrivate.slice(0, 80)}${cleanedPrivate.length > 80 ? '…' : ''}`);
        await sendToQQ(key, cleanedPrivate, { ai: true });
        if (lastSendSucceeded(key)) {
          ownerContext?.recordDeliveredText?.(key, [cleanedPrivate]);
          acknowledgeMessagesV2(pst, snapSeq);
          recordSentMessagesV2(key, [cleanedPrivate]);
          saveSocialV2State({ key });
        }
        return;
      }
      if (shouldBlockSilentReply(key)) {
        log(`静默模式，拦截在途回复 (${key})`);
        appendActivity(`${key} 静默模式，拦截在途回复`);
        resetExitingFarewell(`社交模式：${key} 静默模式下退场回合被拦截，回到观望`);
        return;
      }
      const hasKnownToken = hasKnownTokenFragment(plain);
      const replyGuardCheck = evaluateReplyGuard(plain, { shouldAudit: shouldAuditKey(key), hasKnownTokenFragment });
      if (!replyGuardCheck.allowed || (shouldAuditKey(key) && (SENSITIVE_RE.test(plain) || hasKnownToken))) {
        const blockReason = replyGuardCheck.reason || `疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`;
        const safePrev = sanitizeInterceptPreview(plain, { redactSensitiveText, hasKnownTokenFragment });
        log(`⚠️ 回复被安全策略拦截 (${key})，${blockReason}`);
        appendActivity(`${key} agent 回复被拦截（${blockReason}）${safePrev ? `｜摘要：${safePrev}` : ''}`);
        await notifyInterceptedReply({
          key,
          rawText: plain,
          reason: blockReason,
          cfg,
          sendToQQ,
          redactSensitiveText,
          hasKnownTokenFragment,
          cooldownMap: interceptOwnerCooldowns,
          sendSessionNotice: true,
          log,
        });
        resetExitingFarewell(`社交模式：${key} 退场发言被拦截，回到观望`);
        return;
      }
      if (isSocialEnabled()) {
        const timeline = planSocialTimeline(plain, cfg.social);
        const messages = timeline.main;
        log(`agent 回复 (${key}) ${plain.length} 字 → ${messages.length} 条`);
        appendActivity(`${key} agent 回复：${messages[0].slice(0, 80)}${messages.length > 1 ? '（分' + messages.length + '条）' : ''}${messages[0].length > 80 ? '…' : ''}`);
        if (messages.length > 1) {
          const delivered = await sendBurstToQQ(key, messages, cfg.social);
          if (delivered?.length) ownerContext?.recordDeliveredText?.(key, delivered);
        } else {
          await sendToQQ(key, messages[0], { ai: true });
          if (lastSendSucceeded(key)) ownerContext?.recordDeliveredText?.(key, [messages[0]]);
        }
        const st = socialState(key);
        if (isFarewell) {
          st.phase = 'idle';
          st.activeDeadlineAt = 0;
          st.activeExitAt = 0;
          log(`社交模式：${key} 退场发言完成，进入观望`);
        } else if (st.phase === 'exiting') {
          log(`社交模式：${key} 退场期间旧回复完成，保持退场状态`);
        } else if (lastSendSucceeded(key)) {
          st.lastActiveMessageAt = Date.now();
          st.lastAiReplyAt = Date.now();
          log(`社交模式：发言完成，刷新活跃时间 (${key})`);
        } else {
          log(`社交模式：${key} 本轮发言未送达（QQ 发送失败），不刷新活跃时间`);
        }
      } else {
        log(`agent 回复 (${key}) ${plain.length} 字`);
        appendActivity(`${key} agent 回复：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
        await sendToQQ(key, plain, { ai: true });
        if (lastSendSucceeded(key)) ownerContext?.recordDeliveredText?.(key, [plain]);
      }
    } else if (ended.reason.kind === 'error') {
      clearPendingRoamCover(key);
      const isThinkingGuard = Boolean(ended.reason?.thinkingGuardTripped || ended.reason?.error?.thinkingGuardTripped)
        || /单步思考超过防卡死上限/.test(String(ended.reason?.message || ended.reason?.error?.message || ''));
      const isToolStall = Boolean(ended.reason?.toolStallTripped || ended.reason?.error?.toolStallTripped);
      if (isToolStall) {
        const detail = ended.reason?.error || { message: ended.reason?.message || '客户端工具调用超时' };
        await reportTurnFailure(key, 'error', detail, !sendToolSucceeded);
      } else if (isThinkingGuard) {
        log(`🛡️ 触发防长思考熔断 (${key})：${ended.reason?.message || ended.reason?.error?.message || ''}`);
        if (currentMode === 'reserved2') {
          const stRescue = key ? getSocialV2State(key) : null;
          const lastHumanMsg = stRescue
            ? ([...(Array.isArray(stRescue.unread) ? stRescue.unread : []), ...(Array.isArray(stRescue.recentMessages) ? stRescue.recentMessages : [])]
                .filter((m) => m && !m.isSelf)
                .at(-1))
            : null;
          const rawLastText = String(lastHumanMsg?.plain || lastHumanMsg?.text || '').trim();
          const cleanMemeQuery = sanitizeMemeLookupTerm(rawLastText);
          const isCasualShortMsg = Boolean(
            cleanMemeQuery.length >= 2
            && cleanMemeQuery.length <= 90
            && !HARD_PROOF_OR_CODE_RE.test(rawLastText),
          );
          const canonRescueKey = key ? (canonicalV2Key(key) || key) : '';
          if (
            isCasualShortMsg
            && canonRescueKey
            && cfg.slang?.onlineLookup !== false
            && !sendToolSucceeded
            && !shouldBlockSilentReply(key)
            && !socialV2.paused
            && v2SessionAllowed(key)
            && !hostLookupUsedKeys.has(canonRescueKey)
          ) {
            hostLookupUsedKeys.add(canonRescueKey);
            appendActivity(`${key} 🔍 防长思考自动转联网查梗救援：${cleanMemeQuery.slice(0, 36)}`);
            try {
              const lkp = await runAsyncHostLookupForSession(
                key,
                { lookupType: 'slang', query: cleanMemeQuery },
                stRescue,
              );
              const rescuePrompt = [
                `【防卡死极速接梗救援】上一轮你在内部思考拆解「${cleanMemeQuery}」耗时过长已被宿主中断。严禁在 thinking 中反复拆字硬猜！宿主已自动为你检索该词条/梗的背景：`,
                lkp.continuationPrompt,
                '请勿长考（思考控制在 2 句以内），若看懂了梗就自然俏皮接一句，若仍不确定也可坦率装傻或反问群友是什么新梗（绝不要说“CPU烧了”或“硬核证明”）！',
              ].join('\n\n');
              pendingWakeKeys.add(key);
              armPendingWakeLease(key);
              const prevLease = activeTurnReadOnlyLeases.get(canonRescueKey);
              if (prevLease) {
                activeTurnReadOnlyLeases.set(canonRescueKey, { ...prevLease, expiresAt: Date.now() + 90_000 });
              }
              log(`[reserved2] 🚀 触发防长思考联网查梗救援 (${key}, query="${cleanMemeQuery}", hits=${lkp.hitCount})`);
              void deliverPrompt(key, rescuePrompt, {
                silent: true,
                promptPreview: `[thinking-guard-meme-rescue] ${cleanMemeQuery.slice(0, 36)}`,
              }).catch((rescueErr) => {
                pendingWakeKeys.delete(key);
                disarmPendingWakeLease(key);
                resetThinkingGuardWakeConfig(key);
                log(`[reserved2] 防长思考联网查梗救援投递失败 (${key}): ${rescueErr?.message ?? rescueErr}`);
              });
              return;
            } catch (rescueLookupErr) {
              log(`[reserved2] 防长思考联网查梗异常 (${key}): ${rescueLookupErr?.message ?? rescueLookupErr}`);
            }
          }
          appendActivity(`${key} 🛡️ 防长思考熔断：思考过长已中止，自动脱身`);
          resetThinkingGuardWakeConfig(key);
          if (!sendToolSucceeded && !shouldBlockSilentReply(key) && !socialV2.paused) {
            const bailoutMsg = isCasualShortMsg
              ? '喵？这串暗号有点超纲了，快给本猫科普一下是什么新梗～'
              : '差点被这道难题把 CPU 想冒烟了…这种硬核证明还是交给人类科学家吧，本猫不推了！';
            await sendToQQ(key, bailoutMsg, { ai: true }).catch(() => {});
            recordSentMessagesV2(key, [bailoutMsg]);
          }
        } else if (!sendToolSucceeded && !shouldBlockSilentReply(key)) {
          appendActivity(`${key} 🛡️ 防长思考熔断：思考过长已中止，自动脱身`);
          await sendToQQ(key, '差点把脑子想冒烟了，这道硬核证明本猫不硬推啦～', { ai: true }).catch(() => {});
        }
      } else {
        await reportTurnFailure(key, 'error', ended.reason.error);
      }
      resetExitingFarewell(`社交模式：${key} 退场发言出错，回到观望`);
    } else if (ended.reason.kind === 'aborted') {
      await reportTurnFailure(key, 'aborted');
      resetExitingFarewell(`社交模式：${key} 退场发言中止，回到观望`);
    } else if (!ended.text.trim()) {
      log(`回合完成但无文本 (${key})`);
      resetExitingFarewell(`社交模式：${key} 退场回合无文本，回到观望`);
    }
  }

  async function handleMuxControlRequestFrame(envelope, frame) {
    const api = getApi();
    if ((frame.type === 'question/requested' || frame.type === 'approval/requested') && learnerSessions.has(frame.sessionId)) {
      try {
        if (frame.type === 'question/requested') {
          await api.respond({
            clientId: frame.clientId,
            eventId: frame.eventId,
            outcome: { kind: 'result', value: { answers: frame.questions.map((q) => ({ id: q.id, selected: [], custom: '' })) } },
          });
        } else {
          await api.respond({
            clientId: frame.clientId,
            eventId: frame.eventId,
            outcome: { kind: 'result', value: 'rejected' },
          });
        }
        log('黑话学习会话自动跳过提问/审批');
      } catch (error) {
        log('自动响应学习会话提问/审批失败:', error?.message ?? error);
      }
      return true;
    }
    if (frame.type === 'question/requested') {
      const key = reverse.get(frame.sessionId);
      if (!key) return true;
      if (!isCurrentSession(key, frame.sessionId)) {
        await cancelPendingEntry({ ...frame, kind: 'question' });
        return true;
      }
      const lines = frame.questions.map((q, i) => {
        const qText = String(q.question ?? '');
        const sensitive = shouldAuditKey(key) && SENSITIVE_RE.test(qText);
        if (sensitive) log(`⚠️ 提问文本含敏感信息，已隐藏 (${key})`);
        const safeQuestion = sensitive ? '（含敏感信息，已隐藏）' : qText;
        let s = `${i + 1}. ${safeQuestion}`;
        if (q.options?.length) {
          const opts = q.options.map((o) => {
            const label = String(o.label ?? '');
            const optSensitive = shouldAuditKey(key) && SENSITIVE_RE.test(label);
            if (optSensitive) log(`⚠️ 提问选项含敏感信息，已隐藏 (${key})`);
            return `「${optSensitive ? '（含敏感信息，已隐藏）' : label}」`;
          });
          s += '\n   ' + opts.join(' ');
        }
        return s;
      });
      await sendToQQ(key, '❓ agent 需要你回答：\n' + lines.join('\n') + '\n（直接回复选项文字或输入你的回答）');
      await registerPending(key, {
        kind: 'question',
        rpcId: envelope.rpcId,
        sessionId: frame.sessionId,
        clientId: frame.clientId,
        eventId: frame.eventId,
        questions: frame.questions,
      });
      return true;
    }
    if (frame.type === 'approval/requested') {
      const key = reverse.get(frame.sessionId);
      if (!key) return true;
      if (!isCurrentSession(key, frame.sessionId)) {
        await cancelPendingEntry({ ...frame, kind: 'approval' });
        return true;
      }
      const rawReason = frame.reason ?? '';
      const sensitiveReason = shouldAuditKey(key) && SENSITIVE_RE.test(rawReason);
      if (sensitiveReason) log(`⚠️ 审批理由含敏感信息，已隐藏 (${key})`);
      const safeReason = sensitiveReason ? '（含敏感信息，已隐藏）' : rawReason;
      const reason = safeReason ? `\n理由：${safeReason}` : '';
      const rawToolName = frame.toolName ?? '';
      const sensitiveTool = shouldAuditKey(key) && SENSITIVE_RE.test(rawToolName);
      if (sensitiveTool) log(`⚠️ 审批工具名含敏感信息，已隐藏 (${key})`);
      const safeToolName = sensitiveTool ? '（含敏感信息，已隐藏）' : rawToolName;
      await sendToQQ(key, `🔐 agent 请求审批：${safeToolName}${reason}\n回复「通过」或「拒绝」`);
      await registerPending(key, {
        kind: 'approval',
        rpcId: envelope.rpcId,
        sessionId: frame.sessionId,
        clientId: frame.clientId,
        eventId: frame.eventId,
        toolName: frame.toolName,
      });
      return true;
    }
    if (frame.type === 'stream/error') {
      log('事件流错误:', frame.error);
      return true;
    }
    return false;
  }

  return {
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
  };
}
