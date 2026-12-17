import { isExternalChatBackendMode } from '../external-chat-backend.js';
import { canBudgetHistory } from './simple-question-budget.js';
import { passesMemoryQueryGate } from '../bm25-search.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { GEN1_ROLE_LINE_RE } from '../role-card.js';
import { text } from '../onebot-client.js';
import {
  MAX_CLIENT_LS_PROMPT_CHARS,
  fitPromptWithinBudget,
  mapWakeReasonToPreviewTag,
  summarizePromptForLivePreview,
} from '../agy-client.js';
import {
  buildLongForwardNodes,
  isUpstreamQuotaOrAuthError,
  shouldPackLongForward,
} from '../group-enhancements.js';
import { mdToPlain, splitForQQ, truncateText } from '../md-to-plain.js';
import {
  parsePlatformKey,
  isGroupSessionKey,
  isPrivateSessionKey,
} from '../platform-key.js';
import { classifyWakeVision } from '../async-vision-backfill.js';
import { SENSITIVE_RE } from '../sensitive.js';
import { looksLikeUnfinished } from '../v2-wait.js';
import { sanitizeUntrustedText } from '../qq-model-view.js';
import {
  buildProviderMemoryBlock,
  buildProviderPersonaBlock,
} from '../owner-context.js';
import { escapeCqText, sleep, withTimeout } from './bootstrap-fs-and-lock.js';

// 仅使用桥接层判定的唤醒原因；关键词或消息正文不能自行抬高队列优先级。
export function wakeSlotPriority(key, reason, isOwner) {
  const kind = String(reason || '').split(/[:@]/, 1)[0];
  if (['replyCheck', 'timeout', 'proactiveCheck', 'ncmTrackChange', 'ncm_track_change'].includes(kind)) return 'proactive';
  if (isPrivateSessionKey(key)) {
    return isOwner ? 'owner' : 'direct';
  }
  if (['atMention', 'nameMention', 'question', 'poke', 'quote', 'fact_check', 'admin', 'reminder'].includes(kind)) return 'direct';
  return 'interactive';
}

export function createSendChainAndPromptQueue(deps) {
  const {
    SEND_TIMEOUT_MS,
    QUEUE_MAX,
    KNOWN_AGENT_TOKENS,
    EXTRA_PROTECTED_TOKENS,
    cfg,
    api,
    isAgyBackend,
    social,
    socialV2,
    botPermissions,
    sqliteMemory,
    semanticAux,
    sharedMemory,
    promptAudit,
    elasticRollover,
    wechatHealth,
    pendingWakeKeys,
    pendingCarryoverReasons,
    queued,
    turnNoticeTimes,
    promptQueues,
    getBot,
    getBotForKey,
    isWechatKey,
    getState,
    getDshReady,
    getCurrentMode,
    getSelfUserId,
    getSelfDisplayName,
    getSelfNickname,
    hasKnownTokenFragment,
    redactSensitiveText,
    canonicalV2Key,
    allowed,
    isOwnerQqSessionKey,
    isOwnerChatSessionKey = isOwnerQqSessionKey,
    rememberSelfSentMessageId,
    markGroupMuted,
    sessionPolicy,
    isSessionAllowedInCurrentMode,
    readRoleState,
    resolveSessionRole,
    isDirectedAtAi,
    saveSocialV2State,
    proactiveTargetEnabled,
    disarmPendingWakeLease,
    ensureSession,
    enqueueForRetry,
    getSocialV2State,
    extractContextQueryV2,
    buildWakePromptV2,
    buildWakeSnapshotV2,
    preCacheWakeSnapshotImages,
    wakeReasonSeq,
    currentRoleHint,
    buildContextBlock,
    withSlangContext,
    resolveMediaList,
    isCurrentSession,
    noteModelMessagesV2,
    auditAndSend,
    roleCardSignature,
    roleInjectStore,
    saveRoleInjectStore,
    roleHintForMode, resolveRoleAnchorText = () => '',
    convertExampleSpacesToComma,
    beforeAiTextSend = null,
    retireSession,
    ownerContext = null,
    appendActivity,
    log,
  } = deps;

  let bot = null;
  let state = { sessions: {} };
  let dshReady = false;
  let currentMode = 'chat';
  let selfUserId = '';
  let selfDisplayName = '';
  let selfNickname = '';

  const sendChains = new Map();
  const activeSendChainStore = typeof AsyncLocalStorage === 'function'
    ? new AsyncLocalStorage()
    : { getStore: () => undefined, run: (_store, fn) => fn() };
  const SEND_CHAIN_SAFETY_TIMEOUT_MS = 90_000;
  const sendChainKey = (key) => (typeof canonicalV2Key === 'function' ? canonicalV2Key(key) : '') || String(key);
  const sendChainFor = (key) => {
    const canonical = sendChainKey(key);
    if (activeSendChainStore.getStore() === canonical) {
      return Promise.resolve();
    }
    return sendChains.get(canonical) ?? Promise.resolve();
  };
  function rememberSendChain(key, chain) {
    const canonical = sendChainKey(key);
    if (activeSendChainStore.getStore() === canonical) {
      return chain;
    }
    sendChains.set(canonical, chain);
    let guardTimer = setTimeout(() => {
      guardTimer = null;
      if (sendChains.get(canonical) === chain) {
        sendChains.delete(canonical);
        if (typeof log === 'function') {
          log(`[send-chain] 警告：${canonical} 发送链超过 ${Math.round(SEND_CHAIN_SAFETY_TIMEOUT_MS / 1000)}s 未收口，已自动释放队列锁防止消息阻塞`);
        }
      }
    }, SEND_CHAIN_SAFETY_TIMEOUT_MS);
    guardTimer.unref?.();
    const cleanup = () => {
      if (guardTimer) {
        clearTimeout(guardTimer);
        guardTimer = null;
      }
      if (sendChains.get(canonical) === chain) sendChains.delete(canonical);
    };
    chain.then(cleanup, cleanup);
    return chain;
  }
  function resetSendChain(key) {
    if (!key) return;
    sendChains.delete(sendChainKey(key));
  }
  function redactKnownTokensOnly(textVal) {
    let s = String(textVal ?? '');
    for (const setRef of [KNOWN_AGENT_TOKENS, EXTRA_PROTECTED_TOKENS]) {
      for (const token of setRef) {
        if (token && s.includes(token)) s = s.split(token).join('***');
      }
    }
    return hasKnownTokenFragment(s) ? '***' : s;
  }

  const lastSendFailed = new Map();

  function canFallbackAfterForwardError(err) {
    if (!err || typeof err !== 'object') return false;
    const code = String(err.code || '').trim();
    if (code === 'ONEBOT_RECONFIGURED' || code === 'ONEBOT_RESET' || code === 'ONEBOT_CLOSED') {
      return false;
    }
    if (err._notSentOverWs === true) return true;
    if (err.name === 'OneBotApiError') {
      const textMsg = `${err.wording || ''} ${err.message || ''}`;
      if (err.retcode === 404 || err.retcode === 1404) return true;
      if (/(?:unsupported|not[_\s-]?(?:support|implement)|unknown[_\s-]?(?:action|api)|invalid[_\s-]?action|does[_\s-]?not[_\s-]?exist|不支持|未实现|未知(?:动作|接口))/i.test(textMsg)) {
        return true;
      }
    }
    return false;
  }

  async function trySendGroupForward(groupId, rawText, sessionKey = '') {
    const fwdKey = sessionKey || `group:${groupId}`;
    if (String(fwdKey).startsWith('wechat:') || (typeof isWechatKey === 'function' && isWechatKey(fwdKey))) return false;
    const pFwd = botPermissions.evaluate({ action: 'sendForward', actorRole: 'autonomous', groupId: String(groupId), sessionKey: fwdKey, commit: true });
    if (!pFwd.allowed) return false;
    let nodes = [];
    const liveSelfUid = typeof getSelfUserId === 'function' ? getSelfUserId() : selfUserId;
    const liveSelfDisp = typeof getSelfDisplayName === 'function' ? getSelfDisplayName() : selfDisplayName;
    const liveBot = typeof getBot === 'function' ? getBot() : bot;
    try {
      nodes = buildLongForwardNodes(rawText, {
        selfUserId: liveSelfUid || '10000',
        selfNickname: liveSelfDisp || '哈基米',
        chunkMaxChars: cfg.socialV2?.longForward?.chunkMaxChars,
      });
      if (!nodes.length) return false;
      const targetBot = typeof getBotForKey === 'function' ? getBotForKey(fwdKey) : liveBot;
      await withTimeout(
        targetBot.call('send_group_forward_msg', { group_id: Number(groupId), messages: nodes }, { timeoutMs: SEND_TIMEOUT_MS }),
        SEND_TIMEOUT_MS,
        `QQ合并转发 ${fwdKey}`,
      );
      log(`[long_forward] 群 ${groupId} 超长回复（${String(rawText || '').length} 字）已打包为合并转发卡片发送`);
      return true;
    } catch (err) {
      if (!canFallbackAfterForwardError(err)) {
        log(`[long_forward] 群 ${groupId} 合并转发中止且禁止降级重发：${err?.message ?? err}`);
        throw err;
      }
      log(`[long_forward] 群 ${groupId} 合并转发明确未发送或不支持，回落普通分条：${err?.message ?? err}`);
      return false;
    }
  }

  function sendToQQ(key, msg, { ai = false, segments = null } = {}) {
    const safeMsg = redactKnownTokensOnly(msg);
    const parsedTarget = typeof parsePlatformKey === 'function' ? parsePlatformKey(key) : null;
    const kind = parsedTarget ? parsedTarget.kind : key.split(':')[0];
    const id = parsedTarget ? parsedTarget.id : key.split(':')[1];
    const liveBot = typeof getBot === 'function' ? getBot() : bot;
    const targetBot = typeof getBotForKey === 'function' ? getBotForKey(key) : liveBot;
    if (kind === 'group' && ai && /^\s*(?:❌|⚠️|Error[:\s]|\[(?:error|429|403|401)\])/i.test(safeMsg) && isUpstreamQuotaOrAuthError(safeMsg)) {
      log(`[quota_error_hidden] 拦截向群 ${key} 输出疑似上游故障文案: ${safeMsg.slice(0, 120)}`);
      return Promise.resolve(false);
    }
    if (ai && typeof beforeAiTextSend === 'function') {
      try { beforeAiTextSend(key); } catch {}
    }
    let sendChain = sendChainFor(key);
    const assertSendAllowed = captureSendGuard(key, { ai });
    let thisCallFailed = false;
    // 最后一段确认后即可返回结果，后续同会话发送仍排在冷却之后。
    // 嵌套发送由外层链串行化，必须在本次调用内等完间隔。
    function finishSend(chain) {
      const result = chain.then(() => !thisCallFailed);
      const paced = result.then(async ok => {
        await sleep(cfg.sendDelayMs);
        return ok;
      });
      if (activeSendChainStore.getStore() === sendChainKey(key)) return paced;
      rememberSendChain(key, paced);
      return result;
    }
    const safeSegments = [];
    if (Array.isArray(segments) && segments.length > 0) {
      for (const seg of segments) {
        if (seg?.type === 'text') {
          const cleanTxt = escapeCqText(redactKnownTokensOnly(String(seg.data?.text ?? '')));
          if (cleanTxt) safeSegments.push({ type: 'text', data: { text: cleanTxt } });
        } else if (seg?.type === 'face' && /^\d{1,6}$/.test(String(seg.data?.id ?? '').trim())) {
          safeSegments.push({ type: 'face', data: { id: String(seg.data.id).trim() } });
        }
      }
    }
    if (Array.isArray(segments) && safeSegments.length > 0) {
      lastSendFailed.delete(key);
      sendChain = sendChain
        .then(async () => {
          assertSendAllowed();
          const sent = kind === 'private'
            ? await withTimeout(targetBot.sendPrivateMessage(Number(id), safeSegments), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`)
            : await withTimeout(targetBot.sendGroupMessage(Number(id), safeSegments), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          rememberSelfSentMessageId(key, sent?.message_id);
        })
        .catch((error) => {
          thisCallFailed = true;
          lastSendFailed.set(key, true);
          const errMsg = String(error?.message ?? error);
          log(`QQ 发送失败 (${key}):`, errMsg);
          if (kind === 'group' && /禁言|shut\s*up|muted|retcode[=:\s]*120\b|result[=:\s]*120\b/i.test(errMsg)) {
            markGroupMuted(key, 600, '发送触发禁言错误码');
          }
        });
      return finishSend(sendChain);
    }
    const useForward = kind === 'group' && shouldPackLongForward(safeMsg, cfg.socialV2?.longForward);
    const parts = splitForQQ(safeMsg);
    lastSendFailed.delete(key);
    if (useForward) {
      sendChain = sendChain
        .then(async () => {
          assertSendAllowed();
          const packed = await trySendGroupForward(id, safeMsg, key);
          if (!packed) {
            for (const [index, part] of parts.entries()) {
              if (index > 0) await sleep(cfg.sendDelayMs);
              assertSendAllowed();
              await withTimeout(targetBot.sendGroupMessage(Number(id), text(escapeCqText(part))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
            }
          }
        })
        .catch((error) => {
          thisCallFailed = true;
          lastSendFailed.set(key, true);
          const errMsg = String(error?.message ?? error);
          log(`QQ 发送失败 (${key}):`, errMsg);
          if (/禁言|shut\s*up|muted|retcode[=:\s]*120\b|result[=:\s]*120\b/i.test(errMsg)) {
            markGroupMuted(key, 600, '发送触发禁言错误码');
          }
        });
      return finishSend(sendChain);
    }
    for (const [index, part] of parts.entries()) {
      if (index > 0) sendChain = sendChain.then(() => sleep(cfg.sendDelayMs));
      sendChain = sendChain
        .then(async () => {
          assertSendAllowed();
          if (kind === 'private') await withTimeout(targetBot.sendPrivateMessage(Number(id), text(escapeCqText(part))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          else await withTimeout(targetBot.sendGroupMessage(Number(id), text(escapeCqText(part))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
        })
        .catch((error) => {
          thisCallFailed = true;
          lastSendFailed.set(key, true);
          const errMsg = String(error?.message ?? error);
          log(`QQ 发送失败 (${key}):`, errMsg);
          if (kind === 'group' && /禁言|shut\s*up|muted|retcode[=:\s]*120\b|result[=:\s]*120\b/i.test(errMsg)) {
            markGroupMuted(key, 600, '发送触发禁言错误码');
          }
        });
    }
    if (parts.length) return finishSend(sendChain);
    sendChain = sendChain.then(() => !thisCallFailed);
    return rememberSendChain(key, sendChain);
  }

  function lastSendSucceeded(key) {
    return lastSendFailed.get(key) !== true;
  }

  const checkOwnerChat = (k) => (typeof isOwnerChatSessionKey === 'function'
    ? Boolean(isOwnerChatSessionKey(k))
    : Boolean(isOwnerQqSessionKey?.(k)));

  function shouldAuditKey(key) {
    const liveMode = typeof getCurrentMode === 'function' ? getCurrentMode() : currentMode;
    if (liveMode === 'closed-agent') {
      return !checkOwnerChat(key);
    }
    return true;
  }

  function captureSendGuard(key, { ai = false, explicitAllow = false } = {}) {
    const liveState = typeof getState === 'function' ? getState() : (typeof state !== 'undefined' ? state : { sessions: {} });
    const liveBot = typeof getBot === 'function' ? getBot() : bot;
    const policy = sessionPolicy(key);
    const sessionId = liveState.sessions[key];
    const targetBot = typeof getBotForKey === 'function' ? getBotForKey(key) : liveBot;
    const startEpoch = Number(targetBot?._connectionEpoch ?? 0);
    return () => {
      const curState = typeof getState === 'function' ? getState() : state;
      const curMode = typeof getCurrentMode === 'function' ? getCurrentMode() : currentMode;
      const curBot = typeof getBot === 'function' ? getBot() : bot;
      const currentTargetBot = typeof getBotForKey === 'function' ? getBotForKey(key) : curBot;
      if (currentTargetBot && Number(currentTargetBot._connectionEpoch ?? 0) !== startEpoch) {
        const err = new Error('发送已取消：OneBot 连接或账号已切换');
        err.code = 'ONEBOT_RECONFIGURED';
        throw err;
      }
      if (ai && (shouldBlockSilentReply(key) || (curMode === 'reserved2'
          && (socialV2.paused || cfg.socialV2?.enabled === false)))) {
        throw new Error('发送已取消：AI 已暂停、关闭或进入静默模式');
      }
      if (!isSessionAllowedInCurrentMode(key) || policy !== sessionPolicy(key)
          || (sessionId && curState.sessions[key] !== sessionId)) {
        throw new Error('发送已取消：会话、模式或白名单已变化');
      }
      if (explicitAllow && curMode === 'closed-agent') {
        const parsedGuard = typeof parsePlatformKey === 'function' ? parsePlatformKey(key) : null;
        const [kind, id] = parsedGuard ? [parsedGuard.kind, parsedGuard.id] : key.split(':');
        const guardPlat = parsedGuard ? parsedGuard.platform : '';
        if (!allowed(kind, id, cfg, guardPlat)) throw new Error('发送已取消：目标已不在白名单');
      }
    };
  }

  function shouldBlockSilentReply(key) {
    const roleState = readRoleState();
    return roleState.mode === 'silent' && !checkOwnerChat(key);
  }

  async function reportTurnFailure(key, kind, error, notify = true) {
    if (kind === 'error') {
      const detail = redactSensitiveText(redactKnownTokensOnly(String(error?.message ?? error ?? '未知错误'))).slice(0, 500);
      log(`⚠️ agent 处理出错 (${key})：${detail}`);
      appendActivity(`${key} agent 处理出错：${detail.slice(0, 80)}`);
    } else {
      log(`⏹️ 回合被中止 (${key})`);
    }
    const detailStr = String(error?.message ?? error ?? '');
    if (isGroupSessionKey(key) || isUpstreamQuotaOrAuthError(detailStr)) return false;
    const liveMode = typeof getCurrentMode === 'function' ? getCurrentMode() : currentMode;
    if (!notify || liveMode === 'reserved2' || shouldBlockSilentReply(key)) return false;
    const now = Date.now();
    if (now - (turnNoticeTimes.get(key) ?? 0) < 5 * 60 * 1000) return false;
    turnNoticeTimes.set(key, now);
    await sendToQQ(key, kind === 'error' ? '⚠️ 暂时无法处理消息，请稍后再试。' : '⏹️ 已停止', { ai: true });
    return true;
  }

  function normalizeSessionHintOverrideEntry(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out = {};
    if (typeof raw.participationHintEnabled === 'boolean') out.participationHintEnabled = raw.participationHintEnabled;
    if (typeof raw.proactiveHintEnabled === 'boolean') out.proactiveHintEnabled = raw.proactiveHintEnabled;
    return Object.keys(out).length ? out : null;
  }

  function resolveSessionPromptHintsV2(key) {
    const canonical = canonicalV2Key(key) || String(key ?? '').trim();
    const wakeCfg = cfg.socialV2?.wake ?? {};
    const globalParticipation = wakeCfg.participationHintEnabled !== false;
    const globalProactive = wakeCfg.proactiveHintEnabled !== false;
    const rawMap = (wakeCfg.sessionHintOverrides && typeof wakeCfg.sessionHintOverrides === 'object' && !Array.isArray(wakeCfg.sessionHintOverrides))
      ? wakeCfg.sessionHintOverrides
      : {};
    const ov = canonical ? normalizeSessionHintOverrideEntry(rawMap[canonical]) : null;
    return {
      participationHintEnabled: typeof ov?.participationHintEnabled === 'boolean' ? ov.participationHintEnabled : globalParticipation,
      proactiveHintEnabled: typeof ov?.proactiveHintEnabled === 'boolean' ? ov.proactiveHintEnabled : globalProactive,
      override: ov,
      global: {
        participationHintEnabled: globalParticipation,
        proactiveHintEnabled: globalProactive,
      },
    };
  }

  function formatParticipationV2(st, key) {
    if (!st) return '';
    const targetKey = String(key || st.key || '').trim();
    if (!resolveSessionPromptHintsV2(targetKey).participationHintEnabled) return '';
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const fiveMin = 5 * 60 * 1000;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const aiCount = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < hour).length;
    const otherCount = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < hour).length;
    if (!aiCount && !otherCount) return '';
    const fiveMinOthers = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < fiveMin);
    const activeSenders = new Set(fiveMinOthers.map((m) => m && (m.sender || m.user_id || '?'))).size;
    const directUnread = Array.isArray(st.unread) ? st.unread.filter((m) => m && isDirectedAtAi(String(m.plain || m.text || ''))).length : 0;
    const lastAiGap = now - (Number(st.lastAiReplyAt) || 0);
    const recentAi2m = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < 2 * 60 * 1000).length;
    let hint = '';
    if (directUnread > 0) {
      hint = '有人直接找你，优先回应；其余热闹可以挑着参与。';
    } else if (recentAi2m >= 2) {
      hint = '你刚刚已经连回过好几次了，这轮可以少说，但别直接消失；有值得接的仍要自然接一句。';
    } else if (lastAiGap < 120000) {
      hint = '你刚说过话，先听一会儿；有能接住的话再自然接，不用硬等点名。';
    } else if (aiCount >= 5) {
      hint = '你最近发言偏多，这轮可以少说，但遇到真正想说的仍主动说。';
    } else if (fiveMinOthers.length >= 10 || (fiveMinOthers.length >= 6 && activeSenders >= 3)) {
      hint = `群聊正热（近5分钟${fiveMinOthers.length}条${activeSenders ? `/${activeSenders}人` : ''}在聊），不用逐条关注；挑最值得接的一句主动参与，插不上再潜水。`;
    } else if (otherCount >= 10 && aiCount === 0) {
      hint = '群聊很热闹但没叫你，可以插一句有趣的，或只看不说。';
    } else if (otherCount < 3 && aiCount > 0) {
      hint = '群聊有点冷，不要一个人撑场；但有想法时仍可主动抛一句。';
    } else if (aiCount <= 1 && otherCount >= 10) {
      hint = '这轮可以简短接一句，别潜水；挑一个点参与。';
    }
    const burstText = fiveMinOthers.length ? `；近5分钟群聊 ${fiveMinOthers.length} 条${activeSenders ? `/${activeSenders}人` : ''}` : '';
    return `【参与度参考】你最近 1 小时发言 ${aiCount} 次，群友发言 ${otherCount} 条${burstText}。${hint}`;
  }

  function suggestQuietMsV2(st) {
    const defaultMs = Number(cfg.socialV2?.wait?.defaultQuietMs) || 8000;
    if (!st) return defaultMs;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const last = [...recent].reverse().find((m) => m && !m.isSelf);
    if (!last) return defaultMs;
    const msgTxt = String(last.tail || last.plain || last.text || '').trim();
    if (looksLikeUnfinished(msgTxt)) return 12000;
    const burst = recent.filter((m) => m && !m.isSelf && Date.now() - Number(m.time || 0) < 15000).length;
    if (burst >= 3) return 12000;
    return defaultMs;
  }

  function appendMemoryV2(st, category, content, extra = {}) {
    if (!st) return;
    const textVal = redactKnownTokensOnly(String(content ?? '')).trim();
    const cat = String(category || '').trim();
    if (Array.isArray(st.pendingThoughts)) {
      st.pendingThoughts = st.pendingThoughts.filter((t) => t && (!t.expiresAt || Date.now() < Number(t.expiresAt)));
    }
    if (Array.isArray(st.activeTopics)) {
      st.activeTopics = st.activeTopics.filter((t) => t && (!t.lastMentionAt || Date.now() - Number(t.lastMentionAt) < 24 * 60 * 60 * 1000));
    }
    if (cat === 'activeTopic' && textVal) {
      if (!Array.isArray(st.activeTopics)) st.activeTopics = [];
      const existing = st.activeTopics.find((t) => t && String(t.text || '') === textVal);
      if (existing) {
        existing.lastMentionAt = Date.now();
        if (Array.isArray(extra.participants)) {
          const set = new Set([...(existing.participants || []), ...extra.participants.map((p) => redactKnownTokensOnly(String(p)))]);
          existing.participants = [...set].slice(0, 10);
        }
        if (extra.pendingQuestion) existing.pendingQuestion = truncateText(redactKnownTokensOnly(String(extra.pendingQuestion)), 200);
      } else {
        st.activeTopics.push({
          text: truncateText(textVal, 200),
          lastMentionAt: Date.now(),
          participants: Array.isArray(extra.participants) ? extra.participants.map((p) => redactKnownTokensOnly(String(p))).slice(0, 10) : [],
          pendingQuestion: redactKnownTokensOnly(String(extra.pendingQuestion || '')).slice(0, 200),
        });
      }
      if (st.activeTopics.length > 20) st.activeTopics.splice(0, st.activeTopics.length - 20);
    } else if (cat === 'pendingThought' && textVal) {
      if (!Array.isArray(st.pendingThoughts)) st.pendingThoughts = [];
      const existing = st.pendingThoughts.find((t) => t && String(t.text || '') === textVal);
      if (existing) {
        existing.createdAt = Date.now();
        existing.expiresAt = Date.now() + (Number(extra.expiresAtMs) || 2 * 60 * 60 * 1000);
        if (extra.motivation) existing.motivation = redactKnownTokensOnly(String(extra.motivation)).slice(0, 50);
      } else {
        st.pendingThoughts.push({
          text: textVal.slice(0, 200),
          createdAt: Date.now(),
          expiresAt: Date.now() + (Number(extra.expiresAtMs) || 2 * 60 * 60 * 1000),
          motivation: redactKnownTokensOnly(String(extra.motivation || 'curiosity')).slice(0, 50),
        });
      }
      if (st.pendingThoughts.length > 20) st.pendingThoughts.splice(0, st.pendingThoughts.length - 20);
    } else if (cat === 'memberImpression') {
      const target = String(extra.target || '').trim();
      if (!target || ['__proto__', 'constructor', 'prototype'].includes(target)) return;
      if (!st.memberImpressions || typeof st.memberImpressions !== 'object') st.memberImpressions = {};
      const old = st.memberImpressions[target] || {};
      const traits = Array.isArray(old.traits) ? old.traits.slice(0, 10) : [];
      if (textVal && !traits.includes(textVal.slice(0, 50))) traits.push(textVal.slice(0, 50));
      st.memberImpressions[target] = {
        traits,
        interactionCount: (Number(old.interactionCount) || 0) + 1,
        lastSeenAt: Date.now(),
      };
      const impressionEntries = Object.entries(st.memberImpressions);
      if (impressionEntries.length > 50) {
        impressionEntries.sort((a, b) => (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0));
        for (let i = 0; i < impressionEntries.length - 50; i++) {
          delete st.memberImpressions[impressionEntries[i][0]];
        }
      }
    }
    saveSocialV2State();
  }
  // 锚点：在主流程装配阶段紧跟执行 loadSocialV2State();

  function getSelfNickCandidates(sessionKey = '') {
    const liveSelfNick = typeof getSelfNickname === 'function' ? getSelfNickname() : selfNickname;
    const k = String(sessionKey || '').trim().toLowerCase();
    const rawList = k.startsWith('wechat:')
      ? [wechatHealth?.nickname, cfg.wechat?.selfName, liveSelfNick]
      : [liveSelfNick];
    return [...new Set(rawList.map((n) => String(n || '').trim().toLowerCase()).filter(Boolean))];
  }

  // 预热和正式唤醒都走同一个 recallAsync，让 3.4.6 的缓存命中、超时降级和迟到向量复用生效。
  let embedWakeText;
  let embedBackend;
  function currentEmbedder() {
    const aux = cfg.semanticAux;
    const backend = JSON.stringify([aux?.embeddingBackend, aux?.embeddingModel, aux?.embeddingBaseUrl, aux?.openaiBaseUrl]);
    if (backend !== embedBackend) {
      embedBackend = backend;
      embedWakeText = txt => semanticAux.embedText(txt);
    }
    return embedWakeText;
  }

  function wakeAccess(key) {
    const raw = deps.isOwnerPrivateSessionKey?.(key) ? deps.getOwnerInteropContext?.() : null;
    return raw && raw.syncEnabled !== false ? raw : null;
  }

  function accessKey(owner) {
    return JSON.stringify([!!owner, owner?.ownerQq ?? owner?.ownerQQ, owner?.ownerWechatId]);
  }

  function inputPlan(key, st, context, reason) {
    // Context includes sender names and earlier replies. Classify only new user text.
    const incoming = (st?.unread || []).filter(m => m && !m.isSelf).slice(-8);
    const texts = incoming.map(m => String(m.plain || m.text || '').trim());
    const query = texts.join(' ').trim() || context;
    const idle = texts.length && texts.every(t => t && !passesMemoryQueryGate(t))
      && !incoming.some(m => m.hasMedia || m.media?.length || m.hasForward);
    const recallQuery = idle ? texts.at(-1) : context;
    const fast = cfg.socialV2?.fastPath;
    const history = /记得|以前|之前|上次|去年|当时|说过|聊过|回忆|旧账|档案|谁是|印象/i.test(query);
    const deepFactCue = history || /喜欢|最爱|讨厌|爱好|生日|约定|答应|叫什么|忌口|过敏|在哪|什么梗/i.test(query);
    const hasAnyMedia = incoming.some(m => m.hasMedia || m.media?.length || m.hasForward);
    const skipRemoteEmbed = Boolean(fast?.shortChatSkipRemoteEmbed !== false && !deepFactCue && !hasAnyMedia && query.length > 0 && query.length <= 24);
    const { explicit, defer } = classifyWakeVision({
      isGroup: isGroupSessionKey(key), wakeReason: reason, unreadMessages: st?.unread,
    });
    const recall = history ? Number(cfg.semanticAux?.historyEmbedTimeoutMs) || 1200
      : Number(cfg.semanticAux?.wakeEmbedTimeoutMs) || 150;
    const image = explicit ? Number(fast?.explicitImagePreCacheTimeoutMs) || 1800
      : Number(fast?.preCacheTimeoutMs) || 250;
    const cap = Number(fast?.wakePrepareTimeoutMs) || Math.max(recall, image);
    const ownerInterop = wakeAccess(key);
    return { start: Date.now(), deferVision: !isActiveExternalBackend() && fast?.asyncVisionBackfill !== false && defer, access: accessKey(ownerInterop), ownerInterop, recallQuery, skipRemoteEmbed,
      recall: Math.max(1, Math.min(cap, recall)), image: Math.max(1, Math.min(cap, image)) };
  }

  // Both deadlines start at prewarm. Reusing a ticket never restarts the clock.
  function timedInput(plan, kind, run, fallback) {
    const start = Date.now();
    const remaining = Math.max(0, plan.start + plan[kind] - start);
    const info = {};
    let timer;
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => { info.expired = true; resolve(fallback); }, remaining);
    });
    // Leave the inner timeout room to return partial images or text matches.
    const work = Promise.resolve().then(() => run(Math.max(1, remaining - 5), info)).catch(() => fallback);
    const task = Promise.race([work, deadline]).finally(() => {
      clearTimeout(timer);
      info.ms = Date.now() - start;
    });
    return { task, info };
  }

  function recallWakeFacts(key, st, plan) {
    return timedInput(plan, 'recall', (embedTimeoutMs, info) => {
      const isPriv = isPrivateSessionKey(key) || key === 'desktop:pet';
      const lastIn = st.recentMessages?.findLast(m => m && !m.isSelf);
      const speaker = String(lastIn?.userId ?? lastIn?.senderId ?? '').replace(/\D/g, '');
      return sqliteMemory.recallAsync({
        scope: key, query: plan.recallQuery, limit: 4, includeDm: isPriv,
        recentContext: (st.recentMessages || []).filter(m => m && !m.isSelf)
          .slice(-4).map(m => String(m.plain || m.text || '')),
        ownerUid: speaker || (isPriv ? parsePlatformKey(key)?.id : '') || '',
        historyBudgetMs: 30, ownerInterop: plan.ownerInterop, embedFn: currentEmbedder(), embedTimeoutMs, skipRemoteEmbed: Boolean(plan.skipRemoteEmbed), timing: info,
      });
    }, null);
  }

  function cacheWakeImages(key, snapshot, plan) {
    return timedInput(plan, 'image', (timeoutMs, timing) =>
      preCacheWakeSnapshotImages(key, snapshot, { timeoutMs, timing }), []);
  }

  // 每次合并计时器独享一个票据。改期或取消后，不会把旧结果交给下一条唤醒。
  const preparedByTimer = new WeakMap();

  function isActiveExternalBackend() {
    return isExternalChatBackendMode(cfg.agy?.backendMode || cfg.agy?.mode || api?.backendMode)
      || Boolean(api?.isExternalBackendActive?.());
  }

  function prewarmWakeInputs(key, reason, st, ticket) {
    const liveReady = typeof getDshReady === 'function' ? getDshReady() : true;
    if (!liveReady || cfg.socialV2?.fastPath?.enabled === false || cfg.socialV2?.fastPath?.debouncePrewarm === false) return;
    if (isActiveExternalBackend()) {
      try { api?.prewarmExternalConnection?.(); } catch {}
    }
    const defaultBudget = typeof MAX_CLIENT_LS_PROMPT_CHARS === 'number' ? MAX_CLIENT_LS_PROMPT_CHARS : 28000;
    const limit = Math.min(defaultBudget, Math.max(8000, Number(cfg.agy?.maxPromptChars) || defaultBudget));
    const snapshotLimit = (isAgyBackend || isActiveExternalBackend()) ? limit - 2400 : Infinity;
    const inputs = startWakeInputs(key, reason, st, snapshotLimit);
    if (inputs) preparedByTimer.set(ticket, { key, reason, inputs, startedAt: Date.now() });
  }

  function takeWakeInputs(key, opts, st, snapshotLimit) {
    const slot = preparedByTimer.get(opts.prepTicket);
    if (slot) preparedByTimer.delete(opts.prepTicket);
    if (slot && slot.key === key && slot.reason === opts.wakeReason && Date.now() - slot.startedAt < 2000
      && slot.inputs.st === st && slot.inputs.seq === st.lastUnreadSeq && slot.inputs.token === st.agentToken
      && slot.inputs.query === extractContextQueryV2(st)) return slot.inputs;
    return startWakeInputs(key, opts.wakeReason, st, snapshotLimit);
  }

  function startWakeInputs(key, reason, st, snapshotLimit) {
    const recall = !ownerContext?.isTargetKey?.(key) && cfg.semanticAux?.enabled && cfg.semanticAux?.embeddingEnabled
      && cfg.socialV2?.memoryV2?.enabled !== false && typeof sqliteMemory?.recallAsync === 'function';
    const hasMedia = st.unread?.some(m => m?.hasMedia);
    if (!recall && !hasMedia) return null;
    const query = extractContextQueryV2(st);
    const plan = inputPlan(key, st, query, reason);
    const wantImage = hasMedia && !plan.deferVision;
    if (!recall && !wantImage) return null;
    const facts = recall ? recallWakeFacts(key, st, plan) : null;
    const snapshot = wantImage
      ? buildWakeSnapshotV2(key, {
          snapshotLimit,
          wakeReason: reason,
          ...(Number(st.pendingWakeTriggerSeq) > 0 ? { triggerSeq: Number(st.pendingWakeTriggerSeq) } : {}),
        })
      : null;
    const images = snapshot && typeof preCacheWakeSnapshotImages === 'function'
      ? cacheWakeImages(key, snapshot, plan) : null;
    return { st, access: plan.access, token: st.agentToken, seq: st.lastUnreadSeq, query, facts, images, messages: snapshot?.messages };
  }

  async function deliverPromptNow(key, promptText, opts = {}) {
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`当前模式不允许会话 ${key}`);
    const wakeBlocked = () => {
      const curMode = typeof getCurrentMode === 'function' ? getCurrentMode() : currentMode;
      return opts.wakeReason && (curMode !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false
        || ((opts.wakeReason === 'proactiveCheck' || opts.wakeReason === 'ownerEventAlarm' || opts.wakeReason === 'ownerMorningAlarm')
          && (typeof proactiveTargetEnabled === 'function' && !proactiveTargetEnabled(key))
          && !(checkOwnerChat(key) && socialV2.conversations?.get?.(key)?.ownerProactive?.forceTestWake)));
    };
    const skipWake = () => {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      return { ok: true, skipped: true };
    };
    if (typeof opts.beforeDispatch === 'function' && opts.beforeDispatch() === false) {
      return opts.wakeReason ? skipWake() : { ok: true, skipped: true };
    }
    if (wakeBlocked()) return skipWake();
    const liveReady = typeof getDshReady === 'function' ? getDshReady() : dshReady;
    if (!liveReady) {
      if (opts.noOfflineQueue) {
        return { ok: false, transient: true, reason: 'engine_not_ready' };
      }
      const items = queued.get(key) ?? [];
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({
        promptText,
        farewell: !!opts.farewell,
        silent: !!opts.silent,
        media: opts.media ?? [],
        wakeReason: opts.wakeReason,
        promptPreview: opts.promptPreview || '',
        ...(opts.eventId ? { eventId: opts.eventId } : {}),
        ...(opts.userText !== undefined ? { userText: opts.userText } : {}),
        ...(opts.selfUserId ? { selfUserId: opts.selfUserId } : {}),
      });
      queued.set(key, items);
      return { ok: true, queued: true };
    }
    const checkExtBackend = () => (typeof isActiveExternalBackend === 'function'
      ? isActiveExternalBackend()
      : (['openai-compatible', 'gemini'].includes(String(cfg?.agy?.backendMode || cfg?.agy?.mode || api?.backendMode || '').trim().toLowerCase())
        || Boolean(api?.isExternalBackendActive?.())));
    const defaultPromptBudget = typeof MAX_CLIENT_LS_PROMPT_CHARS === 'number' ? MAX_CLIENT_LS_PROMPT_CHARS : 28000;
    const promptCharBudget = Math.min(defaultPromptBudget, Math.max(8000, Number(cfg.agy?.maxPromptChars) || defaultPromptBudget));
    const snapshotLimit = (isAgyBackend || checkExtBackend()) ? promptCharBudget - 2400 : Infinity;
    const sessionStartAt = Date.now();
    const early = opts.wakeReason && opts.wakeAt && cfg.socialV2?.fastPath?.debouncePrewarm !== false
      ? takeWakeInputs(key, opts, getSocialV2State(key), snapshotLimit) : null;
    let sessionId;
    try {
      sessionId = await ensureSession(key);
    } catch (error) {
      if (String(error?.message ?? error).includes('会话创建期间已重置')) {
        if (opts.noOfflineQueue) {
          return { ok: false, transient: true, reason: 'session_reset' };
        }
        enqueueForRetry(key, promptText, opts);
        return { ok: true, retried: true };
      }
      throw error;
    }
    let wakeState;
    let wakeToken;
    let wakeSnapshot;
    const sessionReadyAt = Date.now();
    let wakeTiming;
    let rotatedReason = pendingCarryoverReasons.get(key) || '';
    if (rotatedReason) pendingCarryoverReasons.delete(key);
    let providerTurn = null;
    if (ownerContext?.isTargetKey?.(key) && !opts.skipProvider) {
      if (opts.isProviderContinuation) {
        const activeTurn = ownerContext.getActiveTurn?.(key);
        const latestCtx = activeTurn?.context || ownerContext.getLatestContext?.(key);
        if (!latestCtx) {
          return { ok: false, error: '外部角色续写上下文已失效' };
        }
        providerTurn = { active: true, ok: true, context: latestCtx, scopeChanged: false, turn: activeTurn || null };
      } else {
        providerTurn = await ownerContext.prepareTurnForPrompt(key, {
          sessionId,
          wakeReason: opts.wakeReason || '',
          eventId: opts.eventId || '',
          userText: opts.userText || '',
          selfUserId: opts.selfUserId || '',
        });
        if (providerTurn.active && !providerTurn.ok) {
          log(`[owner-context] ${key} 获取假面上下文失败（已阻止降级到其他人格）: ${providerTurn.error}`);
          appendActivity(`${key} [owner-context] 假面上下文不可用，已安全中止本轮`);
          if (!opts.silent) {
            await reportTurnFailure(key, 'error', { message: '假面上下文暂不可用' }, true);
          }
          return { ok: false, error: providerTurn.error || '外部角色上下文不可用' };
        }
        if (providerTurn.active && providerTurn.ok && providerTurn.scopeChanged) {
          const stSwitch = getSocialV2State(key);
          if (stSwitch) {
            stSwitch.carryoverSummary = '';
            delete stSwitch._promptDietCursor;
          }
          social.silentContext?.delete?.(key);
          social.pendingSummaries?.delete?.(key);
          if (social.recentMessages?.has?.(key)) {
            const curMsgId = opts.eventId ? String(opts.eventId) : '';
            const curList = social.recentMessages.get(key) || [];
            const kept = curMsgId ? curList.filter((m) => m && String(m.messageId || '') === curMsgId) : [];
            if (kept.length > 0) social.recentMessages.set(key, kept);
            else social.recentMessages.delete(key);
          }
          if (typeof elasticRollover?.clearPreWashedSummary === 'function') {
            elasticRollover.clearPreWashedSummary(key);
          }
          if (isAgyBackend && typeof api.rotateSessionConversation === 'function') {
            const rot = api.rotateSessionConversation(sessionId, 'provider_scope_switch');
            if (rot?.rotated) {
              rotatedReason = 'provider_scope_switch';
            } else if (rot?.queued && typeof retireSession === 'function') {
              retireSession(key);
              sessionId = await ensureSession(key);
              rotatedReason = 'provider_scope_switch';
            }
          } else if (typeof retireSession === 'function') {
            retireSession(key);
            sessionId = await ensureSession(key);
            rotatedReason = 'provider_scope_switch';
          }
          if (providerTurn.turn) providerTurn.turn.sessionId = sessionId;
          log(`[owner-context] ${key} 假面切换 -> ${providerTurn.context.scopeId}，已隔离旧会话与本地上下文`);
        }
      }
    }
    const providerActive = Boolean(providerTurn?.active && providerTurn.ok);
    const liveState = typeof getState === 'function' ? getState() : (typeof state !== 'undefined' ? state : { sessions: {} });
    if (typeof elasticRollover !== 'undefined' && elasticRollover && typeof isGroupSessionKey === 'function') {
      elasticRollover.touchGroupActivity(key, {
        isGroup: isGroupSessionKey(key),
        isBusy: (candKey) => {
          const candSid = liveState?.sessions?.[candKey];
          return Boolean(candSid && isAgyBackend && typeof api.getSessionContextStats === 'function' && api.getSessionContextStats(candSid)?.running);
        },
      });
    }
    if (isAgyBackend && typeof api.checkAndRotateIfNeeded === 'function') {
      const autoRot = api.checkAndRotateIfNeeded(sessionId);
      if (autoRot.rotated) {
        rotatedReason = autoRot.reason;
        const stPre = getSocialV2State(key);
        const stPreForSummary = providerActive
          ? {
              ...stPre,
              recentMessages: ownerContext.filterMessagesForScope(key, stPre.recentMessages, providerTurn.context.scopeId),
            }
          : stPre;
        const preWarmed = (typeof elasticRollover !== 'undefined' && elasticRollover)
          ? elasticRollover.consumePreWashedSummary(key, stPreForSummary, {
              rotationEpoch: Number.isInteger(autoRot.rotationCount) ? autoRot.rotationCount - 1 : undefined,
              sanitize: typeof sanitizeUntrustedText === 'function' ? sanitizeUntrustedText : ((s) => String(s ?? '')),
            })
          : null;
        // 后台摘要未完成时直接使用本地摘要与已读原文，不在发车路径上再次调用模型。
        stPre.carryoverSummary = preWarmed?.summary || '';
        log(`[context-guard] 🧹 会话 ${key} 触发定量换新 (${autoRot.reason})，已归档旧上下文并无缝接力（第 ${autoRot.rotationCount} 次瘦身${stPre.carryoverSummary ? (preWarmed?.preWarmed ? '，0ms 挂载后台预洗白摘要' : '，已挂载前情摘要') : ''}）`);
        appendActivity(`${key} 上下文定量换新瘦身（${autoRot.reason}${stPre.carryoverSummary ? ' · 已生成压缩摘要' : ''}）`);
      }
    }
    let activeSessionStats = null;
    if (isAgyBackend && typeof api.getSessionContextStats === 'function') {
      activeSessionStats = api.getSessionContextStats(sessionId);
      if (!rotatedReason && activeSessionStats && (!activeSessionStats.conversationId
        || (activeSessionStats.rotationCount > 0 && activeSessionStats.convTurns === 0))) {
        rotatedReason = activeSessionStats.rotationCount > 0
          ? (activeSessionStats.lastRotationReason || 'persisted_compact')
          : 'fresh_underlying_conversation';
      }
    }
    let auditSections = null;
    let dietCursor = null;
    let dietEligible = false;
    let activeConvId = '';
    let curRotCount = 0;
    const dietMeta = {
      sqliteMemSig: '',
      sharedMemSig: '',
      sqliteSkipped: false,
      sharedSkipped: false,
    };
    let livePromptPreview = typeof opts.promptPreview === 'string' ? opts.promptPreview.trim() : '';
    let slangContextQuery = '';
    if (opts.wakeReason) {
      if (typeof opts.beforeDispatch === 'function' && opts.beforeDispatch() === false) {
        return opts.wakeReason ? skipWake() : { ok: true, skipped: true };
      }
      if (wakeBlocked()) return skipWake();
      wakeState = getSocialV2State(key);
      wakeToken = wakeState.agentToken;
      auditSections = {};
      activeConvId = (!rotatedReason && activeSessionStats?.conversationId && Number(activeSessionStats?.convTurns) > 0)
        ? String(activeSessionStats.conversationId).trim()
        : '';
      curRotCount = Number(activeSessionStats?.rotationCount) || 0;
      dietCursor = (wakeState && typeof wakeState === 'object') ? wakeState._promptDietCursor : null;
      if (
        dietCursor
        && activeConvId
        && dietCursor.sessionId === sessionId
        && dietCursor.rotationCount === curRotCount
        && !dietCursor.convId
        && dietCursor.awaitingBind
      ) {
        dietCursor.convId = activeConvId;
        dietCursor.awaitingBind = false;
      }
      dietEligible = Boolean(
        cfg.socialV2?.fastPath?.promptDiet !== false
        && activeConvId
        && opts.wakeReason !== 'bootstrap'
        && !rotatedReason
        && dietCursor
        && dietCursor.convId === activeConvId
        && dietCursor.sessionId === sessionId
        && dietCursor.rotationCount === curRotCount
        && (Number(dietCursor.turnsSinceFull) || 0) < 8,
      );
      const useDeltaSeenFilter = Boolean(
        !dietEligible
        && cfg.socialV2?.fastPath?.deltaSnapshot !== false
        && activeConvId
        && !rotatedReason
        && opts.wakeReason !== 'bootstrap'
        && wakeState?.modelSeenSeqs instanceof Set
        && wakeState.modelSeenSeqs.size > 0,
      );
      const effectiveWakeTriggerSeq = Number(opts.triggerSeq || opts.retry?.triggerSeq || (typeof wakeReasonSeq === 'function' ? wakeReasonSeq(opts.wakeReason) : 0) || 0) || 0;
      wakeSnapshot = buildWakeSnapshotV2(
        key,
        {
          snapshotLimit,
          wakeReason: opts.wakeReason,
          ...(effectiveWakeTriggerSeq > 0 ? { triggerSeq: effectiveWakeTriggerSeq } : {}),
          minRecentAfterSeq: dietEligible ? Number(dietCursor.lastDeliveredSeq) || 0 : 0,
          ...(useDeltaSeenFilter ? { deltaSeenSeqs: wakeState.modelSeenSeqs, deltaAnchorRecent: 2 } : {}),
        },
      );
      if (isAgyBackend && opts.scheduledAt && opts.wakeAt && wakeSnapshot?.messages?.length) {
        // 合并时从本轮实际展示的最后一条触发窗口内用户消息开始计时，不受 scheduledAt 之后路人插话影响，排除主动唤醒和离线回放。
        const shown = new Set(wakeSnapshot.messages.map((msg) => msg.seq));
        const retrySeq = opts.retry?.triggerSeq;
        const incoming = retrySeq != null
          ? (shown.has(retrySeq) ? wakeState.unread?.find((msg) => msg && !msg.isSelf && msg.seq === retrySeq) : null)
          : wakeState.unread?.findLast((msg) => msg && !msg.isSelf && shown.has(msg.seq) && msg.receivedAt > 0 && msg.receivedAt <= opts.scheduledAt);
        if (incoming?.receivedAt > 0 && incoming.receivedAt <= opts.scheduledAt) {
          const hasImage = wakeState.unread.some(msg => shown.has(msg.seq) && msg.media?.some(item => item.kind === 'image'));
          wakeTiming = {
            receivedAt: incoming.receivedAt, scheduledAt: opts.scheduledAt, wakeAt: opts.wakeAt,
            retryWaitMs: opts.retry ? Math.max(0, opts.wakeAt - opts.retry.firstWakeAt) : 0,
            retryCount: opts.retry?.count ?? 0,
            chat: isPrivateSessionKey(key) ? 'private' : 'group',
            content: hasImage ? 'image' : (wakeSnapshot.messages.some(msg => msg.hasMedia || msg.media?.length || msg.hasForward) ? 'other' : 'text'),
          };
        }
      }
      const wantRecallAsync = Boolean(
        !providerActive
        && cfg.semanticAux?.enabled
        && cfg.semanticAux?.embeddingEnabled
        && cfg.socialV2?.memoryV2?.enabled !== false
        && typeof sqliteMemory?.recallAsync === 'function',
      );
      const wakeContextQuery = ((wantRecallAsync || wakeSnapshot) && typeof extractContextQueryV2 === 'function')
        ? extractContextQueryV2(wakeState)
        : '';
      slangContextQuery = wakeContextQuery || (typeof extractContextQueryV2 === 'function' ? extractContextQueryV2(wakeState) : '');
      const plan = inputPlan(key, wakeState, wakeContextQuery, opts.wakeReason);
      const deferVision = !wakeSnapshot || plan.deferVision;
      const reuse = early && early.access === plan.access && early.st === wakeState && early.seq === wakeState.lastUnreadSeq
        && early.token === wakeToken && early.query === wakeContextQuery;
      const recallTask = wantRecallAsync
        ? (reuse && early.facts ? early.facts : recallWakeFacts(key, wakeState, plan))
        : null;
      const preCacheTask = (!deferVision && wakeSnapshot && typeof preCacheWakeSnapshotImages === 'function')
        ? (reuse && early.images && early.messages?.length === wakeSnapshot.messages.length
            && early.messages.every((msg, i) => msg.seq === wakeSnapshot.messages[i].seq && msg.messageId === wakeSnapshot.messages[i].messageId)
          ? early.images
          : cacheWakeImages(key, wakeSnapshot, plan))
        : null;
      const [facts, rawPreCachedImages] = await Promise.all([recallTask?.task, preCacheTask?.task]);
      const precomputedFacts = recallTask && plan.access === accessKey(wakeAccess(key)) ? facts : null;
      if (wakeTiming) Object.assign(wakeTiming, {
        sessionStartAt, sessionReadyAt, inputsStartedAt: plan.start, inputsReadyAt: Date.now(),
        vectorHits: recallTask?.info.vectorHits, vectorReads: recallTask?.info.vectorReads,
        recallMs: recallTask?.info.ms, imageMs: preCacheTask?.info.ms,
        recallDeadline: !!recallTask?.info.expired, imageDeadline: !!preCacheTask?.info.expired,
        embedCacheHit: !!recallTask?.info.cached, embedJoined: !!recallTask?.info.joined,
        embedSkipped: !!recallTask?.info.skipped,
        prewarmReused: !!(reuse && ((recallTask && recallTask === early.facts) || (preCacheTask && preCacheTask === early.images))),
      });
      const preCachedImages = Array.isArray(rawPreCachedImages) ? rawPreCachedImages : [];
      // 仅对本轮完整且已说完的文字快照提供具体水位。特殊唤醒、媒体与缺页仍按原协议处理。
      const lastMessage = wakeSnapshot?.messages?.at(-1);
      const externalNativeVisionReady = Boolean(
        checkExtBackend()
        && preCachedImages.length > 0
        && Array.isArray(wakeSnapshot?.messages)
        && !wakeSnapshot.messages.some((msg) =>
          msg.hasForward
          || msg.forwardIds?.length
          || (Array.isArray(msg.media) && msg.media.some((it) => it && it.type && it.type !== 'image' && it.type !== 'sticker'))
        )
      );
      const hasNoBlockingMedia = (!preCachedImages.length && !wakeSnapshot?.messages?.some(msg => msg.hasMedia || msg.media?.length || msg.hasForward || msg.forwardIds?.length))
        || externalNativeVisionReady;
      const guidedWake = Boolean(
        (isAgyBackend || checkExtBackend()) && cfg.socialV2?.fastPath?.enabled !== false
        && !(cfg.socialV2?.wake?.preSleepWaitEnabled === true && !isPrivateSessionKey(key))
        && /^(?:atMention|nameMention|private|speaker|question|keyword|probability|anyMessage|direct)(?:[:@]|$)/.test(opts.wakeReason)
        && lastMessage && wakeSnapshot.partial === false && hasNoBlockingMedia
        && Number.isSafeInteger(wakeSnapshot.readThroughSeq) && wakeSnapshot.readThroughSeq > 0
        && wakeSnapshot.readThroughSeq === lastMessage.seq && wakeState.lastUnreadSeq === lastMessage.seq
        && !looksLikeUnfinished(String(lastMessage.tail || lastMessage.plain || lastMessage.text || ''))
      );
      let snapBlock = '';
      if (wakeSnapshot) {
        if (preCachedImages.length) {
          wakeSnapshot.preCachedImages = preCachedImages;
        }
        const skippedNote = Number(wakeSnapshot.skippedOlderUnreadCount) > 0
          ? `（已聚焦含触发消息的最新窗口，略过更早 ${wakeSnapshot.skippedOlderUnreadCount} 条潜水期未读；如需翻更早上下文可查最近消息/历史）`
          : '';
        if (guidedWake) {
          const visionDirectNote = externalNativeVisionReady ? '图片已作为原生多模态画面直接附带，无需额外调看图工具，可直接流式回复。' : '';
          snapBlock = `\n\n【本次消息快照】\n${JSON.stringify(wakeSnapshot)}\n快照已完整${skippedNote}，无需再查未读或等待。${visionDirectNote}仅确认已处理的本地 seq=${wakeSnapshot.readThroughSeq}，新消息留待下轮。`;
        } else if (dietEligible && !preCachedImages.length) {
          snapBlock = `\n\n【本次消息快照】\n${JSON.stringify(wakeSnapshot)}\n（接续本会话：上方为本轮增量消息${skippedNote}，partial=true 可调 qq_get_unread_messages(afterSeq=readThroughSeq)，收尾请用快照 readThroughSeq）`;
        } else {
          const activeAgyMode = String(api?.getEffectiveBackend?.() || api?.backendMode || cfg?.agy?.backendMode || cfg?.agy?.mode || '').trim().toLowerCase();
          const isClientLsVisionMode = Boolean(isAgyBackend && !checkExtBackend() && activeAgyMode !== 'agy-cli');
          const waitCallableInSnap = Boolean(
            cfg.socialV2?.tools?.waitMessages !== false
            && (checkExtBackend() || activeAgyMode === 'agy-cli' || cfg.socialV2?.fastPath?.clientLsSlimMcp === false || cfg.socialV2?.wake?.preSleepWaitEnabled === true)
          );
          const waitSnapGuide = waitCallableInSnap
            ? '先处理当前消息；回复前若对方明显话没说完，可用 qq_wait_for_messages(purpose="reply") 补足短静默，已安静够久会立即返回，不要先长等。'
            : '请直接处理当前消息并一步收尾，无需额外等待。';
          const imgHint = preCachedImages.length
            ? (isClientLsVisionMode
              ? ' 消息含图片或动图，请先调 qq_get_message_images(key, messageId, token)；若返回 [Resource offloaded to ...]，该当前会话 media_* 已免弹窗预授权，必须立即调 read_file 读该会话下的 media_* 文件看图（多图也可传 imageIndex=1..N 逐张内联查看；仅禁调 read_file 读 media-cache 本地缓存路径）。'
              : ' 若快照含 preCachedImages，可直接 read_file(Path=filePath) 看图后一步回复，无需再调 qq_get_message_images。')
            : '';
          snapBlock = `\n\n【本次消息快照】\n${JSON.stringify(wakeSnapshot)}\n以上消息已提供${skippedNote}，无需重复查询；partial=true 时用 qq_get_unread_messages(afterSeq=readThroughSeq) 继续读取。${waitSnapGuide}${imgHint}收尾只确认你已处理的 readThroughSeq（本地 seq，非 QQ messageId），传给 qq_mark_read 或 qq_set_wake_config 的 throughSeq；新到消息留待处理。`;
        }
        auditSections.snapshot = snapBlock;
      }
      // Use only the displayed unread slice. A later arrival belongs to the next turn.
      const shownSeqs = new Set(wakeSnapshot?.messages?.map(m => m.seq));
      const shownRows = (wakeState.unread || []).filter(m => shownSeqs.has(m.seq) && !m.isSelf);
      const question = shownRows.findLast(m => /上午|下午|早上|昨天|前天|记得|之前|说过|答应|当时|上次/.test(m.plain || m.text)) || shownRows.at(-1);
      let episode = null;
      if (!providerActive && cfg.socialV2?.memoryV2?.enabled !== false && cfg.socialV2?.memoryV2?.groupEpisodes !== false
          && question && typeof sqliteMemory?.episodes?.recall === 'function') {
        const hit = sqliteMemory.episodes.recall({
          key, query: question.plain || question.text || '', speaker: String(question.userId || ''),
          before: Math.min(...shownRows.map(m=>m.time || Date.now())), fresh: !!rotatedReason || opts.wakeReason === 'bootstrap',
        });
        if (hit && (hit.explicit || !dietEligible || hit.block !== dietCursor?.lastEpisode)) episode = hit;
      }
      dietMeta.episode = episode;
      promptText = buildWakePromptV2(key, opts.wakeReason, {
        providerScopeContext: providerActive ? providerTurn.context : null,
        compactHistory: Boolean(cfg.socialV2?.fastPath?.simpleQuestionCompact === true
          && dietEligible && guidedWake && !activeSessionStats?.running && !episode?.explicit
          && canBudgetHistory(key, wakeState, wakeSnapshot, dietCursor, opts, getSelfUserId?.())),
        snapshotRecent: wakeSnapshot?.recent,
        episodeLine: episode?.block || '',
        maxPromptChars: isAgyBackend && snapBlock ? promptCharBudget - snapBlock.length : Infinity,
        rotatedReason,
        auditSections,
        precomputedFacts,
        dietActive: dietEligible,
        directSeq: guidedWake ? wakeSnapshot.readThroughSeq : null,
        dietCursor,
        dietMeta,
      });
      if (isAgyBackend && snapBlock && promptText.length + snapBlock.length > promptCharBudget) {
        throw new Error('消息快照超过投递预算，保留未读');
      }
      dietMeta.guidedWake = guidedWake;
      promptText += snapBlock;
      if (wakeTiming) wakeTiming.promptReadyAt = Date.now();
      if (!livePromptPreview) {
        const tag = typeof mapWakeReasonToPreviewTag === 'function' ? mapWakeReasonToPreviewTag(opts.wakeReason) : 'message';
        const trigSeq = typeof wakeReasonSeq === 'function' ? wakeReasonSeq(opts.wakeReason) : 0;
        const unreadIn = (Array.isArray(wakeState?.unread) ? wakeState.unread : []).filter((m) => m && !m.isSelf);
        const recentIn = (Array.isArray(wakeState?.recentMessages) ? wakeState.recentMessages : []).filter((m) => m && !m.isSelf);
        let pickedMsgs = [];
        if (unreadIn.length > 0) {
          if (trigSeq > 0) {
            const hitIdx = unreadIn.findIndex((m) => Number(m.seq) === trigSeq);
            if (hitIdx >= 0) {
              const start = Math.max(0, Math.min(hitIdx, unreadIn.length - 3));
              pickedMsgs = unreadIn.slice(start, Math.max(hitIdx + 1, start + 3)).slice(-3);
            }
          }
          if (pickedMsgs.length === 0) pickedMsgs = unreadIn.slice(-3);
        } else if (recentIn.length > 0 && !['proactive', 'timeout', 'replyCheck', 'alarm', 'ncm'].includes(tag)) {
          pickedMsgs = recentIn.slice(-1);
        }
        const cleanTxt = (s) => (typeof sanitizeUntrustedText === 'function' ? sanitizeUntrustedText(s) : s);
        const fmtLine = (m) => {
          const sender = cleanTxt(String(m?.sender || '').trim());
          const body = cleanTxt(String(m?.text || m?.plain || '').replace(/\s+/g, ' ').trim());
          if (!body) return '';
          const clipped = typeof truncateText === 'function' ? truncateText(body, 110) : (body.length > 110 ? `${body.slice(0, 110)}…` : body);
          if (!sender || sender === '系统' || sender === '私聊' || /^\[(?:拍一拍|新人入群)\]/.test(clipped)) return clipped;
          return `${sender}：${clipped}`;
        };
        const msgLines = pickedMsgs.map(fmtLine).filter(Boolean);
        if (msgLines.length > 0) {
          const extraCnt = unreadIn.length > pickedMsgs.length ? `（另有 ${unreadIn.length - pickedMsgs.length} 条未读）` : '';
          livePromptPreview = `[${tag}] ${msgLines.join('\n')}${extraCnt}`;
        } else if (typeof summarizePromptForLivePreview === 'function') {
          livePromptPreview = summarizePromptForLivePreview(promptText);
        }
      }
    } else if (providerActive && !opts.isProviderContinuation && !opts.isSilentSummary) {
      if (!livePromptPreview && typeof summarizePromptForLivePreview === 'function') {
        livePromptPreview = summarizePromptForLivePreview(promptText);
      }
      const personaBlock = buildProviderPersonaBlock(providerTurn.context);
      const memoryBlock = buildProviderMemoryBlock(providerTurn.context);
      const ctxBlock = (rotatedReason && !providerTurn.scopeChanged && typeof buildContextBlock === 'function')
        ? buildContextBlock(key)
        : '';
      promptText = [
        personaBlock,
        memoryBlock,
        ctxBlock ? `【前情对话接力】\n${ctxBlock}` : '',
        promptText,
      ].filter(Boolean).join('\n\n');
    } else if (!opts.silent) {
      if (!livePromptPreview && typeof summarizePromptForLivePreview === 'function') {
        livePromptPreview = summarizePromptForLivePreview(promptText);
      }
      const isOwnerNow = checkOwnerChat(key);
      const recentPlainQuery = (social.recentMessages?.get?.(key) || [])
        .slice(-5)
        .map((m) => m?.plain || m?.text || '')
        .join(' ');
      slangContextQuery = `${String(promptText || '').slice(0, 600)} ${recentPlainQuery}`.trim();
      const sharedMemBlock = typeof sharedMemory?.buildPromptInjection === 'function'
        ? sharedMemory.buildPromptInjection({
            isOwnerSession: isOwnerNow,
            isGroupSession: typeof isGroupSessionKey === 'function' ? isGroupSessionKey(key) : false,
            contextQuery: `${promptText.slice(0, 300)} ${recentPlainQuery}`.trim(),
          })
        : '';
      const curMode = typeof getCurrentMode === 'function' ? getCurrentMode() : currentMode;
      const closedAgentTokLine = (curMode === 'closed-agent' && isOwnerNow)
        ? `【会话身份与令牌】key="${key}"，token="${getSocialV2State(key).agentToken}"（如需调用 qq_shared_memory_add / qq_shared_memory_list 跨端记录约定，请传入此 key 与 token）\n\n`
        : '';
      if (rotatedReason) {
        const roleHint = currentRoleHint(key);
        const ctxBlock = typeof buildContextBlock === 'function' ? buildContextBlock(key) : '';
        promptText = [
          roleHint || '',
          sharedMemBlock ? sharedMemBlock.trim() : '',
          closedAgentTokLine ? closedAgentTokLine.trim() : '',
          ctxBlock ? `【前情对话接力】\n${ctxBlock}` : '',
          promptText,
        ].filter(Boolean).join('\n\n');
      } else if (sharedMemBlock || closedAgentTokLine) {
        promptText = `${sharedMemBlock}${closedAgentTokLine}${promptText}`;
      }
    } else if (!livePromptPreview && typeof summarizePromptForLivePreview === 'function') {
      livePromptPreview = summarizePromptForLivePreview(promptText);
    }
    const rawWithSlang = withSlangContext(promptText, key, { contextQuery: slangContextQuery });
    const slangFits = rawWithSlang.length <= promptCharBudget || rawWithSlang.length === promptText.length;
    let preBudgetPrompt = slangFits ? rawWithSlang : promptText;
    // The clock and glossary used to precede even the static role card. Move
    // only a verified prefix and keep the exact snapshot as the final suffix.
    const suffix = auditSections?.snapshot;
    if (isAgyBackend && slangFits && suffix && promptText.endsWith(suffix)
      && rawWithSlang.length > promptText.length && rawWithSlang.endsWith(promptText)) {
      const dynamic = rawWithSlang.slice(0, -promptText.length);
      preBudgetPrompt = promptText.slice(0, -suffix.length) + '\n\n' + dynamic.trimEnd() + suffix;
      if (preBudgetPrompt.length > promptCharBudget) preBudgetPrompt = rawWithSlang;
    }
    const finalPromptWithSlang = (isAgyBackend && preBudgetPrompt.length > promptCharBudget && typeof fitPromptWithinBudget === 'function')
      ? fitPromptWithinBudget(preBudgetPrompt, promptCharBudget)
      : preBudgetPrompt;
    if (auditSections) {
      const prefixLen = slangFits ? Math.max(0, rawWithSlang.length - promptText.length) : 0;
      auditSections.slang = prefixLen > 0 ? rawWithSlang.slice(0, prefixLen) : '';
      promptAudit.record({ key, reason: opts.wakeReason || '', sections: auditSections });
    }
    let content = [{ type: 'text', text: finalPromptWithSlang }];
    if (Array.isArray(opts.media) && opts.media.length > 0) {
      const imageParts = await resolveMediaList(opts.media, { sessionKey: key });
      content = [{ type: 'text', text: finalPromptWithSlang }, ...imageParts];
    }
    if (!isCurrentSession(key, sessionId)) throw new Error('投递前会话已重置或权限已变化');
    if (wakeBlocked()) return skipWake();
    if (typeof opts.beforeDispatch === 'function' && opts.beforeDispatch() === false) {
      return opts.wakeReason ? skipWake() : { ok: true, skipped: true };
    }
    if (opts.farewell) social.exitingSessions.add(sessionId);
    let accepted;
    try {
      accepted = await api.sessions.prompt({
        sessionId,
        mode: 'queue',
        content,
        silent: Boolean(opts.silent),
        ...(isAgyBackend && opts.wakeReason
          ? { priority: wakeSlotPriority(key, opts.wakeReason, checkOwnerChat(key)) }
          : {}),
        ...(wakeTiming ? { wakeTiming } : {}),
        ...(isAgyBackend && opts.lookupContinuation ? {
          lookupContinuation: true, priority: opts.lookupContinuation.priority,
          wakeTiming: opts.lookupContinuation.timing,
        } : {}),
        ...(dietMeta.guidedWake ? { guidedWake: true } : {}),
        ...(livePromptPreview ? { promptPreview: livePromptPreview } : {}),
      });
    } catch (error) {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      if (providerActive && !opts.isProviderContinuation) ownerContext?.clearActiveTurn?.(key);
      throw error;
    }
    if (!accepted.result.ok) {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      if (providerActive && !opts.isProviderContinuation) ownerContext?.clearActiveTurn?.(key);
      const errText = `${accepted.result.error.code}: ${accepted.result.error.message}`;
      const safeErrText = shouldAuditKey(key) && SENSITIVE_RE.test(errText) ? '（含敏感信息，已隐藏）' : errText;
      await reportTurnFailure(key, 'error', { message: errText }, !opts.silent);
      return { ok: false, error: safeErrText };
    }
    if (opts.wakeReason && wakeState && isCurrentSession(key, sessionId)
        && socialV2.conversations.get(canonicalV2Key(key)) === wakeState
        && wakeState.agentToken === wakeToken) {
      if (!dietMeta.sqliteSkipped) dietMeta.confirmMemory?.(finalPromptWithSlang);
      // 直接比较本轮组装的完整快照，避免消息中的伪标记或相似序号导致错误确认。
      const snapshotIntactInPrompt = Boolean(wakeSnapshot && auditSections.snapshot
        && finalPromptWithSlang.endsWith(auditSections.snapshot));
      const deliveredUnreadMsgs = snapshotIntactInPrompt ? wakeSnapshot.messages : [];
      const deliveredRecentMsgs = snapshotIntactInPrompt ? wakeSnapshot.recent : [];
      const injected = snapshotIntactInPrompt && dietMeta.episode && finalPromptWithSlang.includes(dietMeta.episode.block);
      if (injected) sqliteMemory.episodes.track(dietMeta.episode);
      const skippedUnreadMsgs = (snapshotIntactInPrompt && Array.isArray(wakeSnapshot._skippedUnreadMsgs))
        ? wakeSnapshot._skippedUnreadMsgs
        : [];
      if (snapshotIntactInPrompt) noteModelMessagesV2(wakeState, [...skippedUnreadMsgs, ...deliveredUnreadMsgs, ...deliveredRecentMsgs]);
      if (isAgyBackend && cfg.socialV2?.fastPath?.promptDiet !== false) {
        let snapMaxSeq = snapshotIntactInPrompt ? (Number(wakeSnapshot?.readThroughSeq) || 0) : (Number(dietCursor?.lastDeliveredSeq) || 0);
        for (const list of [deliveredUnreadMsgs, deliveredRecentMsgs]) {
          for (const m of (Array.isArray(list) ? list : [])) {
            if (Number.isSafeInteger(m?.seq) && m.seq > snapMaxSeq) snapMaxSeq = m.seq;
          }
        }
        let nextCursor;
        if (dietEligible && dietCursor) {
          nextCursor = {
            sessionId,
            rotationCount: curRotCount,
            convId: activeConvId,
            awaitingBind: false,
            turnsSinceFull: (Number(dietCursor.turnsSinceFull) || 0) + 1,
            lastDeliveredSeq: Math.max(Number(dietCursor.lastDeliveredSeq) || 0, snapMaxSeq),
            lastEpisode: injected ? dietMeta.episode.block : dietCursor.lastEpisode,
            lastSqliteMemSig: dietMeta.sqliteSkipped ? dietCursor.lastSqliteMemSig : (dietMeta.sqliteMemSig || ''),
            lastSharedMemSig: dietMeta.sharedSkipped ? dietCursor.lastSharedMemSig : (dietMeta.sharedMemSig || ''),
            lastAmbientContextSig: dietMeta.ambientSkipped ? dietCursor.lastAmbientContextSig : (dietMeta.ambientContextSig || ''),
            lastCrossGroupSig: dietMeta.crossGroupSkipped ? dietCursor.lastCrossGroupSig : (dietMeta.crossGroupSig || ''),
            lastLoreSig: dietMeta.loreSkipped ? dietCursor.lastLoreSig : (dietMeta.loreSig || ''),
            sqliteSkipStreak: dietMeta.sqliteSkipped ? ((Number(dietCursor.sqliteSkipStreak) || 0) + 1) : 0,
            sharedSkipStreak: dietMeta.sharedSkipped ? ((Number(dietCursor.sharedSkipStreak) || 0) + 1) : 0,
            ambientSkipStreak: dietMeta.ambientSkipped ? ((Number(dietCursor.ambientSkipStreak) || 0) + 1) : 0,
            crossGroupSkipStreak: dietMeta.crossGroupSkipped ? ((Number(dietCursor.crossGroupSkipStreak) || 0) + 1) : 0,
            loreSkipStreak: dietMeta.loreSkipped ? ((Number(dietCursor.loreSkipStreak) || 0) + 1) : 0,
          };
        } else {
          const postStats = (typeof api.getSessionContextStats === 'function')
            ? api.getSessionContextStats(sessionId)
            : activeSessionStats;
          const boundConvId = (postStats?.conversationId && Number(postStats?.convTurns) > 0)
            ? String(postStats.conversationId).trim()
            : activeConvId;
          nextCursor = {
            sessionId,
            rotationCount: Number(postStats?.rotationCount ?? curRotCount) || 0,
            convId: boundConvId || '',
            awaitingBind: !boundConvId,
            turnsSinceFull: 0,
            lastDeliveredSeq: snapMaxSeq,
            lastEpisode: injected ? dietMeta.episode.block : '',
            lastSqliteMemSig: dietMeta.sqliteMemSig || '',
            lastSharedMemSig: dietMeta.sharedMemSig || '',
            lastAmbientContextSig: dietMeta.ambientContextSig || '',
            lastCrossGroupSig: dietMeta.crossGroupSig || '',
            lastLoreSig: dietMeta.loreSig || '',
            sqliteSkipStreak: 0,
            sharedSkipStreak: 0,
            ambientSkipStreak: 0,
            crossGroupSkipStreak: 0,
            loreSkipStreak: 0,
          };
        }
        nextCursor.lastLegacySig = dietMeta.legacySig || '';
        nextCursor.legacySkips = dietMeta.legacySkipped ? (dietCursor?.legacySkips || 0) + 1 : 0;
        Object.defineProperty(wakeState, '_promptDietCursor', {
          value: dietMeta.budgetTrimmed || (wakeSnapshot && !snapshotIntactInPrompt) ? null : nextCursor,
          writable: true,
          configurable: true,
          enumerable: false,
        });
      }
    }
    const curModeAfter = typeof getCurrentMode === 'function' ? getCurrentMode() : currentMode;
    if (accepted.result.value.command?.text && !opts.silent && curModeAfter !== 'reserved2') {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      const plainCmd = mdToPlain(accepted.result.value.command.text);
      const sentCmd = await auditAndSend(key, plainCmd);
      if (sentCmd && lastSendSucceeded(key)) {
        ownerContext?.recordDeliveredText?.(key, [plainCmd]);
        ownerContext?.markTurnCompleted?.(key);
      } else {
        ownerContext?.clearActiveTurn?.(key);
      }
    } else if (accepted.result.value.command?.text && opts.silent && opts.farewell) {
      social.exitingSessions.delete(sessionId);
    }
    return { ok: true, command: Boolean(accepted.result.value.command) };
  }

  function deliverPrompt(key, promptText, opts = {}) {
    return new Promise((resolve, reject) => {
      let entry = promptQueues.get(key);
      if (!entry) {
        entry = { queue: [], running: false };
        promptQueues.set(key, entry);
      }
      entry.queue.push({ promptText, opts, resolve, reject });
      processPromptQueue(key);
    });
  }

  async function processPromptQueue(key) {
    const entry = promptQueues.get(key);
    if (!entry || entry.running) return;
    const item = entry.queue.shift();
    if (!item) {
      if (entry.queue.length === 0) promptQueues.delete(key);
      return;
    }
    entry.running = true;
    try {
      const result = await deliverPromptNow(key, item.promptText, item.opts);
      item.resolve(result);
    } catch (error) {
      item.reject(error);
    } finally {
      entry.running = false;
      if (promptQueues.get(key) === entry) {
        if (entry.queue.length) processPromptQueue(key);
        else promptQueues.delete(key);
      }
    }
  }

  function scheduleSocialReply(...args) {
    return deps.scheduleSocialReplyImpl(...args);
  }

  function drainPromptQueue(key, errorMsg) {
    const entry = promptQueues.get(key);
    if (!entry) return;
    for (const item of entry.queue) item.reject(new Error(errorMsg));
    entry.queue = [];
    promptQueues.delete(key);
  }

  function drainAllPromptQueues(errorMsg) {
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) item.reject(new Error(errorMsg));
    }
    promptQueues.clear();
  }

  function roleForWake(key, { allowStub = true, forceFull = false } = {}) {
    const activeRole = resolveSessionRole(key);
    if (!activeRole) return { text: '', full: false };
    const every = Math.max(1, Number(cfg.role?.injectEveryNWakes) || 12);
    const liveState = typeof getState === 'function' ? getState() : (typeof state !== 'undefined' ? state : { sessions: {} });
    const sessionTag = key ? String(liveState.sessions[key] ?? '') : '';
    const cs = (sessionTag && isAgyBackend && typeof api.getSessionContextStats === 'function')
      ? api.getSessionContextStats(sessionTag)
      : null;
    const rotTag = cs ? `:r${Number(cs.rotationCount) || 0}` : '';
    const curConvId = String(cs?.conversationId || '').trim();
    const sig = `${roleCardSignature(activeRole)}@${sessionTag}${rotTag}`;
    const fullText = () => currentRoleHintV2(key);
    let full = true;
    if (key && allowStub) {
      const store = roleInjectStore();
      const rec = store[key] && typeof store[key] === 'object' ? store[key] : { sig: '', n: 0 };
      const n = Math.max(0, Number(rec.n) || 0);
      const now = Date.now();
      const dedupeMs = Number.isFinite(Number(cfg.role?.injectDedupeWindowMs)) ? Number(cfg.role.injectDedupeWindowMs) : 8000;
      const sameWake = dedupeMs > 0 && rec.lastAt && now - Number(rec.lastAt) < dedupeMs && rec.sig === sig;
      if (rec.lastAt && now - Number(rec.lastAt) >= Math.max(60_000, Number(cfg.role?.reanchorIdleMs) || 2700_000)) rec.sig = '';
      const freshUnderlying = Boolean(cs && !curConvId);
      const convSwitched = Boolean(rec.convId && curConvId && rec.convId !== curConvId);
      if (forceFull || freshUnderlying || convSwitched || rec.sig !== sig) {
        rec.sig = sig;
        rec.convId = curConvId;
        rec.n = 1;
        rec.lastFull = true;
        rec.lastAt = now;
        full = true;
      } else if (sameWake) {
        if (curConvId && !rec.convId) rec.convId = curConvId;
        full = rec.lastFull === true;
      } else {
        if (curConvId && !rec.convId) rec.convId = curConvId;
        const lockPrefix = Boolean(curConvId) && cfg.role?.lockPrefixInActiveConv !== false;
        full = every <= 1 ? true : (lockPrefix ? false : (n % every === 0));
        rec.n = n + 1;
        rec.lastFull = full;
        rec.lastAt = now;
      }
      store[key] = rec;
      saveRoleInjectStore();
    }
    if (!full) {
      const anchor = typeof resolveRoleAnchorText === 'function' ? resolveRoleAnchorText(activeRole, key) : '';
      return {
        text: anchor
          ? `【当前角色】${activeRole}（灵魂锚点：${anchor}；完整角色卡已在本会话前面给过，需要回顾请调用 qq_get_prompt(section="role")）`
          : `【当前角色】${activeRole}（角色卡已在本会话前面完整给过，继续按它说话；需要回顾请调用 qq_get_prompt(section="role")）`,
        full: false,
      };
    }
    return { text: fullText(), full: true };
  }

  function currentRoleHintV2(key = null) {
    const targetRole = key ? resolveSessionRole(key) : readRoleState().role;
    const raw = roleHintForMode('v2', targetRole, key);
    if (!raw) return '';
    const lines = raw.split('\n');
    const kept = [];
    let inExampleSection = false;
    for (const line of lines) {
      if (/^##\s*.*回复示例/.test(line)) {
        inExampleSection = true;
        kept.push(line.replace(/（空格代表前后分两条消息回答）/, '（示例中已用逗号表示停顿；想分多条请用数组）'));
        continue;
      }
      if (inExampleSection && /^#{1,2}\s/.test(line)) {
        inExampleSection = false;
      }
      if (inExampleSection) {
        kept.push(convertExampleSpacesToComma(line));
      } else if (!GEN1_ROLE_LINE_RE.test(line)) {
        kept.push(line);
      }
    }
    return kept.join('\n');
  }

  return {
    sendChains,
    activeSendChainStore,
    lastSendFailed,
    sendChainKey,
    sendChainFor,
    rememberSendChain,
    resetSendChain,
    redactKnownTokensOnly,
    canFallbackAfterForwardError,
    trySendGroupForward,
    sendToQQ,
    lastSendSucceeded,
    shouldAuditKey,
    captureSendGuard,
    shouldBlockSilentReply,
    reportTurnFailure,
    normalizeSessionHintOverrideEntry,
    resolveSessionPromptHintsV2,
    formatParticipationV2,
    suggestQuietMsV2,
    appendMemoryV2,
    getSelfNickCandidates,
    deliverPromptNow,
    prewarmWakeInputs,
    deliverPrompt,
    processPromptQueue,
    scheduleSocialReply,
    drainPromptQueue,
    drainAllPromptQueues,
    roleForWake,
    currentRoleHintV2,
  };
}
