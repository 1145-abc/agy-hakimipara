import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { extractAndStripHakimiScoreBlocks } from '../v2-hybrid-speedup.js';
import { evaluateFactCheckCacheEligibility } from '../fact-check.js';

export function createSnapshotAndNoticesRuntime({
  STATE_DIR,
  SEND_TIMEOUT_MS,
  getCfg,
  getCurrentMode,
  getSocialV2,
  getSelfUserId,
  getSelfDisplayName,
  getBot,
  getBotForKey,
  getJoinRequestManager,
  wechatHealth,
  sqliteMemory,
  semanticAux,
  companionState,
  extensionManager,
  factCheckStore,
  trpgStore = null,
  pendingFactCheckByKey,
  groupWelcomeTracker,
  parsePlatformKey,
  isGroupSessionKey,
  convKey,
  canonicalV2Key,
  allowed,
  modeAllowed,
  shouldBlockSilentReply,
  getSocialV2State,
  saveSocialV2State,
  isOwnerQqSessionKey,
  isOwnerChatSessionKey = isOwnerQqSessionKey,
  onOwnerPrivateIncomingV2,
  onOwnerPrivateSentV2,
  onOwnerCrossChannelBubble = null,
  recordSlangUsedOnSendV2 = null,
  recordSmartChimeReply,
  redactKnownTokensOnly,
  resolveSessionRole,
  clearSocialV2Timers,
  cancelSocialTimers,
  drainPromptQueue,
  resolveGroupMemberName,
  sanitizeDisplayName,
  appendSocialV2Message,
  scheduleWakeV2,
  captureSendGuard,
  text,
  withTimeout,
  rememberSelfSentMessageId,
  describeAge,
  compactModelMessage,
  findMessageMedia,
  fetchMediaData,
  v2ToolEnabled,
  suggestQuietMsV2,
  isLiftBanEvent,
  shouldWelcomeGroupSession,
  ownerContext = null,
  appendActivity,
  log,
}) {
  function appendSocialV2PokeImpl(key, { sender, userId, targetId, targetIsSelf, isOwner = false, groupId = null, action = '', suffix = '' }) {
    const cfg = getCfg();
    const st = getSocialV2State(key);
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const unreadLimit = Number(cfg.socialV2?.context?.unreadLimit) || 30;
    const actor = String(sender || userId || '未知');
    const target = targetIsSelf ? '你' : (String(targetId || '未知'));
    const actionText = action ? String(action) : '拍了拍';
    const suffixText = suffix ? ` ${String(suffix)}` : '';
    const msgText = `[拍一拍] ${actor} ${actionText} ${target}${suffixText}`.slice(0, 200);
    const msg = {
      seq: (st.lastUnreadSeq || 0) + 1,
      messageId: null,
      sender: actor,
      userId: userId != null ? String(userId) : null,
      text: msgText,
      plain: msgText,
      tail: msgText,
      kind: 'poke',
      quoteTargetIsSelf: !!targetIsSelf,
      isOwner: !!isOwner,
      ownerLabel: isOwner
        ? (String(key).startsWith('wechat:') ? `管理员（微信 ${userId ?? ''}）` : `管理员（ownerQQ ${cfg.ownerQQ ?? ''}）`)
        : '',
      isSelf: false,
      media: [],
      hasMedia: false,
      forwardIds: [],
      hasForward: false,
      poke: { targetId: targetId != null ? String(targetId) : null, targetIsSelf: !!targetIsSelf, groupId: groupId != null ? String(groupId) : null },
      time: Date.now(),
    };
    st.lastUnreadSeq = msg.seq;
    st.lastIncomingAt = Date.now();
    if ((typeof isOwnerChatSessionKey === 'function' ? isOwnerChatSessionKey : isOwnerQqSessionKey)(key)) {
      onOwnerPrivateIncomingV2(key, st, msgText);
    }
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    st.recentMessages.push(msg);
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    st.unread.push(msg);
    if (st.unread.length > unreadLimit) st.unread.splice(0, st.unread.length - unreadLimit);
    saveSocialV2State({ key });
    return msg;
  }

  function createReadCursor(st) {
    const seen = new Set(st.modelSeenSeqs || []);
    const last = Number.isSafeInteger(st.lastUnreadSeq) ? st.lastUnreadSeq : 0;
    const read = Number.isSafeInteger(st.lastReadThroughSeq) ? st.lastReadThroughSeq : 0;
    // 已从有限缓冲区淘汰的前缀可直接跳过，不能逐个遍历历史序号。
    let firstBuffered = Infinity;
    for (const m of st.unread) {
      if (Number.isSafeInteger(m.seq) && m.seq > 0) firstBuffered = Math.min(firstBuffered, m.seq);
    }
    const advance = (through, candidate) => {
      while (through < last && (through + 1 === candidate || seen.has(through + 1))) through += 1;
      return through;
    };
    return {
      through: advance(Math.max(read, Math.min(last, firstBuffered - 1))),
      add(seq) {
        if (!Number.isSafeInteger(seq) || seq <= this.through) return;
        seen.add(seq);
        this.through = advance(this.through);
      },
      preview(seq) { return advance(this.through, seq); },
    };
  }

  function readThroughSeqV2(st, additional = []) {
    let cursor = createReadCursor(st);
    for (const msg of additional) cursor.add(msg?.seq);
    return cursor.through;
  }

  function noteModelMessagesV2(st, messages) {
    const unread = new Set(st.unread.map((m) => m.seq));
    st.modelSeenSeqs = new Set([...st.modelSeenSeqs || []].filter((seq) => unread.has(seq)));
    for (const msg of messages) {
      if (Number.isSafeInteger(msg?.seq) && msg.seq > 0 && unread.has(msg.seq)) st.modelSeenSeqs.add(msg.seq);
    }
    return readThroughSeqV2(st);
  }

  function requestedReadThroughSeqV2(st, body, isAgent) {
    if (!Object.prototype.hasOwnProperty.call(body, 'throughSeq')) return null;
    const seq = body.throughSeq;
    const max = isAgent ? readThroughSeqV2(st) : st.lastUnreadSeq;
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > max || seq > st.lastUnreadSeq) {
      const error = new Error('throughSeq 必须是不超过已展示连续消息水位的非负安全整数；请先读取未读消息并使用返回的 readThroughSeq');
      error.statusCode = 400;
      throw error;
    }
    return seq;
  }

  function acknowledgeMessagesV2(st, throughSeq) {
    const before = st.unread.length;
    if (throughSeq === null) {
      st.unread = [];
      st.lastReadThroughSeq = st.lastUnreadSeq;
    } else {
      st.unread = st.unread.filter((m) => !Number.isSafeInteger(m.seq) || m.seq > throughSeq);
      st.lastReadThroughSeq = Math.max(st.lastReadThroughSeq || 0, throughSeq);
    }
    noteModelMessagesV2(st, []);
    return before - st.unread.length;
  }

  function recordSentMessagesV2(key, messages, opts = {}) {
    const cfg = getCfg();
    const st = getSocialV2State(key);
    const now = Date.now();
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const list = Array.isArray(messages) ? messages : [];
    const msgIds = Array.isArray(messages?.messageIds) ? messages.messageIds : [];
    const activeScopeId = ownerContext?.isTargetKey?.(key) ? ownerContext.getActiveScopeId(key) : '';
    const deliveredTexts = [];
    for (let i = 0; i < list.length; i++) {
      const rawStr = String(list[i] ?? '').trim();
      if (rawStr) deliveredTexts.push(rawStr);
      const msgText = redactKnownTokensOnly(String(list[i] ?? '')).slice(0, 200);
      const msgIdStr = msgIds[i] != null ? String(msgIds[i]) : null;
      st.recentMessages.push({
        ...(msgIdStr ? { messageId: msgIdStr } : {}),
        ...(activeScopeId ? { scopeId: activeScopeId } : {}),
        sender: '我',
        text: msgText,
        plain: msgText,
        quoteTargetIsSelf: false,
        isOwner: false,
        ownerLabel: '',
        isSelf: true,
        time: now + i * 1000,
      });
    }
    if (!opts?.skipTrpgLog && list.length > 0 && trpgStore?.logs?.isRecording?.(key)) {
      const botName = (typeof getSelfDisplayName === 'function' && getSelfDisplayName()) || 'KP';
      const botUid = (typeof getSelfUserId === 'function' && getSelfUserId()) || 'bot';
      for (let i = 0; i < list.length; i++) {
        trpgStore.logs.recordLine(key, {
          sender: botName,
          userId: botUid,
          text: redactKnownTokensOnly(String(list[i] ?? '')),
          isDice: false,
          isBot: true,
          nowMs: now + i,
        });
      }
    }
    if (deliveredTexts.length > 0 && ownerContext?.isTargetKey?.(key)) {
      ownerContext.recordDeliveredText(key, deliveredTexts);
    }
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    if (isGroupSessionKey(key) && list.length > 0) {
      recordSmartChimeReply(st, { count: list.length, now });
    }
    const isOwnerSession = (typeof isOwnerChatSessionKey === 'function' ? isOwnerChatSessionKey : isOwnerQqSessionKey)(key);
    if (isOwnerSession && list.length > 0) {
      onOwnerPrivateSentV2(key, st, list);
    } else if (!isOwnerSession && list.length > 0) {
      try { companionState?.recordChatInteraction?.({ scope: key, consumeEnergy: true, isGroup: isGroupSessionKey(key), nowMs: now }); } catch {}
    }
    if (list.length > 0 && typeof recordSlangUsedOnSendV2 === 'function') {
      try { recordSlangUsedOnSendV2(key, st, list); } catch {}
    }
    const joinedSent = list.map((x) => String(x ?? '')).join('\n');
    if (list.length > 0 && typeof onOwnerCrossChannelBubble === 'function') {
      try { onOwnerCrossChannelBubble(key, 'out', joinedSent); } catch {}
    }
    const pendingFc = pendingFactCheckByKey.get(key);
    if (pendingFc && (now - pendingFc.at) < 10 * 60_000 && joinedSent.includes('【基米求真】')) {
      const savePayload = {
        fingerprint: pendingFc.fingerprint || '',
        sessionKey: key,
        mode: pendingFc.mode || 'manual',
        preview: pendingFc.preview || joinedSent.slice(0, 80),
        reply: joinedSent,
      };
      if (pendingFc.hasMedia && pendingFc.turnActive && !pendingFc.mediaReadInTurn) {
        // 等待本轮 turn/end 消费完全部 tool/result 轨迹后再决定是否入库，避免异步轨迹轮询竞态与落盘盲猜污染缓存
        pendingFc.deferredSave = savePayload;
      } else {
        const elig = evaluateFactCheckCacheEligibility(pendingFc);
        if (elig.allow) {
          factCheckStore.saveRecord(savePayload);
        } else {
          log(`[fact_check] 🛡️ 跳过写入 24h 缓存 (${key})：${elig.reason === 'offloaded_media_unread' ? '图片经宿主落盘后未被 read_file 查看' : '本轮未执行有效读图'}`);
        }
        pendingFactCheckByKey.delete(key);
      }
    }
    if (joinedSent.includes('【汤底揭晓】') && trpgStore?.tabletop?.settleSolvedSoup) {
      trpgStore.tabletop.settleSolvedSoup(key);
    }
    saveSocialV2State({ key });
    const skipLocalLongTermMemory = Boolean(ownerContext?.isTargetKey?.(key));
    if (!skipLocalLongTermMemory && cfg.socialV2?.memoryV2?.enabled !== false) {
      for (const m of list) {
        sqliteMemory.recordEvent({
          scope: key,
          groupId: isGroupSessionKey(key) ? (parsePlatformKey(key)?.id || '') : '',
          userId: getSelfUserId() || '',
          nickname: getSelfDisplayName() || '我',
          text: String(m ?? ''),
          isSelf: true,
        });
      }
    }
    const pendingScores = Array.isArray(st._pendingScoreBlocks) && st._pendingScoreBlocks.length > 0
      ? st._pendingScoreBlocks.splice(0, st._pendingScoreBlocks.length)
      : extractAndStripHakimiScoreBlocks(joinedSent).scoreBlocks;
    const turnOwnerCtx = st.lastWakeOwnerCtx;
    if ((list.length > 0 || pendingScores.length > 0) && extensionManager) {
      void extensionManager.runHook('onAfterReply', {
        sessionKey: key,
        messages: list,
        ...(pendingScores.length > 0 ? { rawScoreBlocks: pendingScores } : {}),
        ...(typeof turnOwnerCtx?.isOwner === 'boolean' ? { triggerIsOwner: turnOwnerCtx.isOwner, triggerUserId: turnOwnerCtx.triggerUserId || '' } : {}),
      });
    }
    if (
      !skipLocalLongTermMemory
      && list.length > 0
      && cfg.socialV2?.memoryV2?.enabled !== false
      && cfg.socialV2?.affection?.enabled !== false
      && cfg.socialV2?.affection?.llmEvalEnabled !== false
      && cfg.socialV2?.affection?.autoBackgroundEval === true
      && now - (Number(st.lastAffectionEvalAt) || 0) > 30_000
      && typeof semanticAux?.evaluateAffectionWithLlm === 'function'
    ) {
      const maxVisibleSeqBg = readThroughSeqV2(st);
      const visibleBgPool = (Array.isArray(st.recentMessages) ? st.recentMessages : []).filter(
        (m) => m && !m.isSelf && (m.userId || m.sender) && !(Number.isSafeInteger(m.seq) && maxVisibleSeqBg > 0 && m.seq > maxVisibleSeqBg),
      );
      const recentBgWindow = visibleBgPool.slice(-4);
      const uniqueBgUids = new Set(recentBgWindow.map((m) => String(m.userId || m.sender || '')).filter(Boolean));
      const targetMsg = (parsePlatformKey(key)?.kind === 'private' || uniqueBgUids.size === 1)
        ? recentBgWindow[recentBgWindow.length - 1]
        : null;
      if (targetMsg) {
        st.lastAffectionEvalAt = now;
        const parsedAff = parsePlatformKey(key);
        const gid = parsedAff?.kind === 'group' ? parsedAff.id : 'private';
        const uid = parsedAff?.kind === 'private' ? parsedAff.id : String(targetMsg.userId || '');
        const nick = String(targetMsg.sender || '');
        const sliceEvents = st.recentMessages.slice(-16).map((m) => ({
          userId: m.userId != null ? String(m.userId) : '',
          nickname: m.sender || '',
          text: m.plain || m.text || '',
          isSelf: Boolean(m.isSelf),
        }));
        void (async () => {
          try {
            const det = uid ? sqliteMemory.getMemberDetail({ groupId: gid, userId: uid }) : null;
            if (det?.profile?.affinityLocked) return;
            const roleName = String(resolveSessionRole(key) || '哈基米').trim() || '哈基米';
            const evalOut = await semanticAux.evaluateAffectionWithLlm({
              roleName,
              nickname: nick || uid,
              userId: uid,
              currentScore: det?.profile?.affinity ?? 0,
              currentTrust: det?.profile?.trust ?? 0,
              currentIntimacy: det?.profile?.intimacy ?? 0,
              currentStage: det?.profile?.affinityStage?.label || '正常',
              dialogueEvents: sliceEvents,
            });
            if (Math.abs(Number(evalOut?.delta) || 0) >= 0.1 || Math.abs(Number(evalOut?.trustDelta) || 0) >= 0.1 || Math.abs(Number(evalOut?.intimacyDelta) || 0) >= 0.1) {
              sqliteMemory.applyAffectionDelta({
                groupId: gid,
                userId: uid,
                nickname: nick,
                delta: evalOut.delta,
                trustDelta: evalOut.trustDelta,
                intimacyDelta: evalOut.intimacyDelta,
                emotionTag: evalOut.emotionTag,
                emotionLabel: evalOut.emotionLabel,
                milestone: evalOut.milestone,
                isFriendlyBanter: evalOut.isFriendlyBanter,
                reason: evalOut.reason,
                source: 'llm_bg',
              });
              try {
                const d = Number(evalOut.delta) || 0;
                if (d > 0) companionState.nudgeMood({ dValence: Math.min(8, d * 2), dArousal: 2, reason: `${nick || '群友'}聊天聊得很投缘`, source: 'affection' });
                else if (d < 0 && !evalOut.isFriendlyBanter) companionState.nudgeMood({ dValence: Math.max(-12, d * 2.5), dArousal: 5, reason: `${nick || '群友'}让猫猫有点不开心`, source: 'affection' });
              } catch {}
            }
          } catch {}
        })();
      }
    }
  }

  function hasAtAllWithoutExplicitSelf(segments, selfId) {
    if (!Array.isArray(segments) || !segments.length) return false;
    const sid = String(selfId || getSelfUserId() || '').trim();
    let hasAll = false;
    let hasExplicitSelf = false;
    for (const seg of segments) {
      if (!seg || seg.type !== 'at') continue;
      const qq = String(seg.data?.qq ?? '').trim().toLowerCase();
      if (qq === 'all') hasAll = true;
      else if (sid && qq === sid) hasExplicitSelf = true;
    }
    return hasAll && !hasExplicitSelf;
  }

  const groupMutedFallback = new Map();

  function isGroupMutedNow(key) {
    if (!isGroupSessionKey(key)) return false;
    const now = Date.now();
    const stV2 = getSocialV2().conversations.get(key);
    if (stV2 && stV2.mutedUntil > 0) {
      if (stV2.mutedUntil > now) return true;
      stV2.mutedUntil = 0;
      saveSocialV2State({ key });
    }
    const fb = groupMutedFallback.get(key) || 0;
    if (fb > now) return true;
    if (fb > 0) groupMutedFallback.delete(key);
    return false;
  }

  function markGroupMuted(key, durationSec, reason = 'group_ban') {
    const cKey = canonicalV2Key(key);
    if (!cKey || !isGroupSessionKey(cKey)) return;
    const durMs = Math.max(0, Number(durationSec) || 0) * 1000;
    const stV2 = getSocialV2State(cKey);
    if (durMs <= 0) {
      stV2.mutedUntil = 0;
      groupMutedFallback.delete(cKey);
      saveSocialV2State({ key });
      log(`[mute-guard] 🔓 ${cKey} 已解除禁言（进入礼貌静默退避态，等待群内显式 @ 激活）`);
      appendActivity(`${cKey} 已解除禁言（等待显式 @ 激活）`);
      return;
    }
    const until = Date.now() + durMs;
    stV2.mutedUntil = until;
    stV2.postMuteWaitExplicitAt = true;
    groupMutedFallback.set(cKey, until);
    clearSocialV2Timers(cKey);
    cancelSocialTimers(cKey);
    drainPromptQueue(cKey, '群聊处于禁言期，已自动取消排队唤醒');
    saveSocialV2State({ key });
    const mins = Math.max(1, Math.round(durMs / 60000));
    log(`[mute-guard] 🔇 ${cKey} 触发禁言自动退避（约 ${mins} 分钟，原因=${reason}），已挂起该群一切唤醒防空耗额度`);
    appendActivity(`${cKey} 禁言自动退避 ${mins} 分钟（暂停唤醒）`);
  }

  function handleGroupBanNotice(event) {
    if (!event || event.notice_type !== 'group_ban') return;
    const gid = event.group_id ?? event.groupId;
    if (gid == null) return;
    const cfg = getCfg();
    const channel = event?._channel === 'wechat' ? 'wechat' : 'qq';
    const key = convKey('group', String(gid), channel);
    if (!allowed('group', gid, cfg, channel)) return;
    const targetUid = String(event.user_id ?? '');
    const selfId = String(event.self_id ?? (channel === 'wechat' ? wechatHealth.selfId : getSelfUserId()) ?? '');
    if (targetUid !== '0' && (!selfId || targetUid !== selfId)) return;
    const sub = String(event.sub_type || '').toLowerCase();
    const duration = Number(event.duration) || 0;
    const lift = typeof isLiftBanEvent === 'function'
      ? isLiftBanEvent(sub, duration)
      : (sub === 'lift_ban' || (sub !== 'ban' && duration <= 0));
    if (lift) {
      markGroupMuted(key, 0, 'OneBot lift_ban');
    } else {
      const effectiveSec = duration > 0 ? duration : 12 * 3600;
      markGroupMuted(key, effectiveSec, targetUid === '0' ? '全员禁言' : '机器人被禁言');
    }
  }

  async function handleGroupIncreaseNotice(event) {
    if (!event || event.notice_type !== 'group_increase') return;
    const gid = event.group_id ?? event.groupId;
    const uid = event.user_id ?? event.userId;
    if (gid == null || uid == null) return;
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const channel = event?._channel === 'wechat' ? 'wechat' : 'qq';
    if (channel === 'qq') {
      try { getJoinRequestManager?.()?.markExternalGroupIncrease?.(gid, uid, event.operator_id ?? ''); } catch {}
    }
    const key = convKey('group', String(gid), channel);
    if (!allowed('group', gid, cfg, channel)) return;
    if (!modeAllowed(key, 'group', String(gid), cfg, currentMode, channel)) return;
    if (shouldBlockSilentReply(key) || isGroupMutedNow(key)) return;
    const welcomeCfg = cfg.socialV2?.groupWelcome;
    if (typeof shouldWelcomeGroupSession === 'function') {
      if (!shouldWelcomeGroupSession(welcomeCfg, key)) return;
    } else if (!welcomeCfg?.enabled) {
      return;
    }

    let nickname = '';
    try {
      nickname = await resolveGroupMemberName(Number(gid), String(uid), channel) || '';
    } catch {}
    if (!nickname && channel === 'qq') {
      try {
        const stranger = await getBot().call('get_stranger_info', { user_id: Number(uid) }, { timeoutMs: 3000 });
        nickname = sanitizeDisplayName(stranger?.nickname || '') || '';
      } catch {}
    }

    const res = groupWelcomeTracker.evaluate({
      groupId: gid,
      userId: uid,
      selfId: event.self_id ?? (channel === 'wechat' ? wechatHealth.selfId : getSelfUserId()),
      nickname,
      rawCfg: welcomeCfg,
    });
    if (!res.shouldWelcome) return;

    if (res.mode === 'ai' && currentMode === 'reserved2' && !getSocialV2().paused) {
      const displayName = sanitizeDisplayName(nickname) || `QQ ${uid}`;
      const welcomeText = `[新人入群] ${displayName} (${uid}) 刚刚加入了群聊`;
      appendSocialV2Message(key, '系统', welcomeText, welcomeText, false, false, null, [], String(uid), []);
      appendActivity(`${key} 新人入群（AI 欢迎触发）：${displayName} (${uid})`);
      const st = getSocialV2State(key);
      if (!st.bootstrapSent) {
        st.bootstrapSent = true;
        saveSocialV2State();
        scheduleWakeV2(key, 'bootstrap');
      } else {
        scheduleWakeV2(key, 'group_increase');
      }
      return;
    }

    if (res.mode === 'template') {
      const assertSendAllowed = captureSendGuard(key, { ai: false, explicitAllow: true });
      try {
        assertSendAllowed();
        const segs = [
          { type: 'at', data: { qq: String(uid) } },
          text(' ' + res.text),
        ];
        const sent = await withTimeout(getBotForKey(key).sendGroupMessage(Number(gid), segs), SEND_TIMEOUT_MS, `群欢迎 ${key}`);
        rememberSelfSentMessageId(key, sent?.message_id);
        const rMsg = `@${nickname || uid} ${res.text}`;
        const rec = [rMsg];
        if (sent?.message_id != null) rec.messageIds = [String(sent.message_id)];
        recordSentMessagesV2(key, rec);
        log(`[group-welcome] 已发送入群欢迎 ${key} -> ${uid}: ${res.text}`);
        appendActivity(`${key} 新人入群欢迎（0 Token 模板）：${nickname || uid}`);
      } catch (err) {
        log(`[group-welcome] 发送入群欢迎失败 ${key}:`, err?.message ?? err);
      }
    }
  }

  const pad2 = (n) => (n < 10 ? `0${n}` : String(n));

  function localClockText(ms) {
    const d = new Date(Number(ms));
    if (!Number.isFinite(d.getTime())) return '';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function timeSenseCfg() {
    const wake = getCfg().socialV2?.wake ?? {};
    const boundedMin = (value, fallback, min, max) => {
      const n = Number(value);
      return Number.isFinite(n) && n >= min ? Math.min(max, Math.round(n)) : fallback;
    };
    const chatMin = boundedMin(wake.staleChatMinutes, 10, 1, 600);
    const silentMin = Math.max(chatMin, boundedMin(wake.staleSilentMinutes, 120, 5, 2880));
    return { chatMin, silentMin };
  }

  function wakeReasonSeq(reason) {
    const match = /@seq(\d+)$/.exec(String(reason ?? '').trim());
    if (!match) return null;
    const seq = Number(match[1]);
    return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
  }

  function findV2MessageBySeq(st, seq) {
    if (!st || !Number.isSafeInteger(seq)) return null;
    for (const list of [st.unread, st.recentMessages]) {
      const hit = (Array.isArray(list) ? list : []).find((m) => m && m.seq === seq);
      if (hit) return hit;
    }
    return null;
  }

  function buildTimeSenseLine(st, opts = {}) {
    const now = Date.now();
    const newest = [...(Array.isArray(st.unread) ? st.unread : [])].reverse().find((m) => m && !m.isSelf)
      || [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf)
      || null;
    if (!newest) return '';
    const ageText = describeAge(newest.time, now);
    if (!ageText) return '';
    const { chatMin, silentMin } = timeSenseCfg();
    const sender = String(newest.sender || '未知');
    const ageMin = Math.max(0, Math.floor((now - Number(newest.time)) / 60000));
    const staleNow = ageMin >= chatMin;
    const tooOld = ageMin >= silentMin;
    if (opts?.compact && !staleNow) {
      return `【时间】现在 ${localClockText(now)}；最新来自「${sender}」（${ageText}前，${localClockText(newest.time)}）。\n\n`;
    }
    const lines = [
      `【时间感：先看消息多旧，再决定怎么开口】现在 ${localClockText(now)}；最新一条来自「${sender}」，是 ${ageText} 之前发的（${localClockText(newest.time)}）。`,
      '- 消息里的 at 是本地时间、ago 是距现在多久；开口前先确认最新那条的 ago，不要凭感觉当成"刚刚"。',
      `- ${chatMin} 分钟以内：正常接，当实时对话。`,
    ];
    if (silentMin > chatMin) {
      lines.push(`- ${chatMin}～${silentMin} 分钟：可以接，但别用"刚""哈哈哈刚看到"这类实时语气；先确认这个话题还在不在、对方还在不在。`);
    }
    lines.push(`- 超过 ${silentMin} 分钟：默认不回，直接 qq_mark_read 收尾；只有当那条明确是找你/提问你、而且回答现在仍然有用时才回，并且开头要带时间感（"这条我才看到""过了挺久才看到"）。`);
    if (staleNow) {
      lines.push(`⚠️ 本次属于「旧账」：最新消息已经是 ${ageText} 前，${tooOld ? `超过 ${silentMin} 分钟` : `超过 ${chatMin} 分钟`}。不要用秒回语气，也不要把别人的旧话题当现在的事接。`);
    }
    return `${lines.join('\n')}\n\n`;
  }

  const imageExtensions = new Map([
    ['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/jpg', 'jpg'],
    ['image/webp', 'webp'], ['image/gif', 'gif'],
  ]);
  const imageLoads = new Map();
  const imageWrites = new Map();
  let nextCleanupAt = 0;

  async function trimImageCache(dir) {
    if (Date.now() < nextCleanupAt) return;
    nextCleanupAt = Date.now() + 60_000;
    const rows = [];
    for (const name of await fs.promises.readdir(dir)) {
      if (!/^img_[0-9a-f]{12,40}\.(?:png|jpe?g|webp|gif)$/i.test(name)) continue;
      const file = path.join(dir, name);
      const stat = await fs.promises.stat(file).catch(() => null);
      if (stat) rows.push({ file, at: stat.mtimeMs });
    }
    rows.sort((a, b) => b.at - a.at);
    for (const row of rows.slice(40)) {
      if (!imageWrites.has(row.file) && row.at < Date.now() - 60_000) {
        await fs.promises.unlink(row.file).catch(() => {});
      }
    }
  }

  function loadSnapshotImages(key, messageId, items) {
    const id = JSON.stringify([key, messageId, items]);
    if (imageLoads.has(id)) return imageLoads.get(id);
    const dir = path.join(STATE_DIR, 'media-cache');
    const entry = { ready: [] };
    const seen = new Set();
    const onImage = async (item) => {
      if (!item?.data || seen.has(item)) return;
      seen.add(item);
      const ext = imageExtensions.get(String(item.mimeType || '').toLowerCase());
      if (!ext) return;
      const buf = Buffer.from(item.data, 'base64');
      if (!buf.length || buf.length > 4 * 1024 * 1024) return;
      const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
      const filePath = path.join(dir, `img_${hash}.${ext}`);
      if (!imageWrites.has(filePath)) {
        const write = fs.promises.mkdir(dir, { recursive: true })
          .then(() => fs.promises.writeFile(filePath, buf, { flag: 'wx' }))
          .catch((e) => {
            if (e.code !== 'EEXIST') throw e;
            const now = new Date();
            return fs.promises.utimes(filePath, now, now);
          }).finally(() => imageWrites.delete(filePath));
        imageWrites.set(filePath, write);
      }
      await imageWrites.get(filePath);
      entry.ready.push({ messageId, filePath });
    };
    // 同一消息内仍由媒体管线统一执行张数、像素和总字节上限。
    entry.done = Promise.resolve().then(async () => {
      const fetched = await fetchMediaData(items, { sessionKey: key, onImage });
      for (const item of fetched || []) await onImage(item);
    }).catch(() => {}).finally(() => {
      imageLoads.delete(id);
      if (entry.ready.length) void trimImageCache(dir).catch(() => {});
    });
    imageLoads.set(id, entry);
    return entry;
  }

  function warmIncomingMediaForWake(key, messageRef, mediaList, { maxImages = 2 } = {}) {
    if (typeof fetchMediaData !== 'function' || !key || messageRef == null || messageRef === '') return null;
    const list = Array.isArray(mediaList) ? mediaList : [];
    const items = list
      .filter((it) => it && !['video', 'record', 'audio'].includes(it.kind))
      .slice(0, Math.max(1, Number(maxImages) || 2));
    if (!items.length) return null;
    return loadSnapshotImages(key, messageRef, items);
  }

  async function preCacheWakeSnapshotImages(key, wakeSnapshot, { maxImages = 2, timeoutMs = 2200, timing = null } = {}) {
    if (typeof findMessageMedia !== 'function' || typeof fetchMediaData !== 'function') return [];
    const msgs = wakeSnapshot?.messages || [];
    const pendingFc = pendingFactCheckByKey?.get?.(key);
    const fcLockedRefs = (
      pendingFc
      && (Date.now() - Number(pendingFc.at || 0)) < 10 * 60_000
      && Array.isArray(pendingFc.targetMessageRefs)
      && pendingFc.targetMessageRefs.length > 0
    )
      ? new Set(pendingFc.targetMessageRefs.map((r) => String(r)))
      : null;
    const jobs = [];
    let remaining = maxImages;
    for (let i = msgs.length - 1; i >= 0 && remaining > 0; i--) {
      if (fcLockedRefs) {
        const msgIdStr = msgs[i]?.messageId != null ? String(msgs[i].messageId) : '';
        const seqStr = msgs[i]?.seq != null ? String(msgs[i].seq) : '';
        if (!fcLockedRefs.has(msgIdStr) && !fcLockedRefs.has(seqStr)) continue;
      }
      const ref = msgs[i]?.messageId ?? msgs[i]?.seq;
      if (ref == null || ref === '') continue;
      const media = findMessageMedia(key, String(ref));
      if (!Array.isArray(media)) continue;
      const items = media.filter(it => it && !['video', 'record', 'audio'].includes(it.kind)).slice(0, remaining);
      if (!items.length) continue;
      jobs.push(loadSnapshotImages(key, ref, items));
      remaining -= items.length;
    }
    if (!jobs.length) return [];
    let timer;
    try {
      await Promise.race([
        Promise.all(jobs.map(job => job.done)),
        new Promise(resolve => { timer = setTimeout(() => {
          if (timing) timing.expired = true;
          resolve();
        }, Math.max(1, Number(timeoutMs) || 2200)); }),
      ]);
      return jobs.flatMap(job => job.ready).slice(0, maxImages);
    } finally {
      clearTimeout(timer);
    }
  }

  function buildWakeSnapshotV2(key, opts = {}) {
    const context = getCfg().socialV2?.context ?? {};
    if (context.inlineWakeMessages === false || (!v2ToolEnabled('getUnread') && !v2ToolEnabled('getRecent'))) return null;
    const st = getSocialV2State(key);
    const minRecentAfterSeq = Math.max(0, Number(opts?.minRecentAfterSeq) || 0);
    const bounded = (name, fallback, min, max) => {
      const value = Number(context[name] ?? fallback);
      return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
    };
    const maxChars = Math.min(bounded('wakeMaxChars', 6000, 500, 20000), opts.snapshotLimit || Infinity);
    const maxUnread = bounded('wakeMessageLimit', 12, 1, 100);
    const maxRecent = bounded('wakeRecentLimit', 4, 0, 20);
    const now = Date.now();
    let cursor = createReadCursor(st);
    const newestIncoming = st.unread.findLast(m => m && !m.isSelf);
    const newestAgo = newestIncoming ? describeAge(newestIncoming.time, now) : '';
    const packet = {
      messages: [],
      recent: [],
      now: localClockText(now),
      ...(newestAgo ? { newestAgo } : {}),
      unreadCount: st.unread.length,
      includedUnreadCount: 0,
      readThroughSeq: cursor.through,
      partial: st.unread.length > 0,
    };
    // 数组括号已计入空包。每条只序列化一次，另计逗号、计数位数和 true/false 的长度差。
    let chars = JSON.stringify(packet).length;
    const tryAdd = (field, msg) => {
      const item = compactModelMessage(msg, { now });
      const count = packet.messages.length + (field === 'messages' ? 1 : 0);
      const through = cursor.preview(item?.seq);
      const partial = count < st.unread.length;
      const size = chars + JSON.stringify([item]).length - 2 + (packet[field].length ? 1 : 0)
        + String(count).length - String(packet.includedUnreadCount).length
        + String(through).length - String(packet.readThroughSeq).length
        + String(partial).length - String(packet.partial).length;
      if (size > maxChars) return false;
      cursor.add(item?.seq);
      packet[field].push(item);
      packet.includedUnreadCount = count;
      packet.readThroughSeq = cursor.through;
      packet.partial = partial;
      chars = size;
      return true;
    };
    const resolveWakeTriggerIdx = () => {
      if (!st.unread.length) return -1;
      const explicitSeq = Number(opts?.triggerSeq || wakeReasonSeq(opts?.wakeReason) || 0) || 0;
      if (explicitSeq > 0) {
        const idx = st.unread.findIndex((m) => m && m.seq === explicitSeq);
        if (idx >= 0) return idx;
      }
      const rawReason = String(opts?.wakeReason || '').trim();
      if (!rawReason) return -1;
      const reasonBase = rawReason.split(/[:@]/)[0];
      if (st.unread.length <= maxUnread) return -1;
      if (reasonBase === 'atMention') {
        const selfNick = String(getSelfDisplayName?.() || '').trim();
        const selfId = String(getSelfUserId?.() || '').trim();
        const idx = st.unread.findLastIndex((m) => {
          if (!m || m.isSelf) return false;
          if (m.quoteTargetIsSelf || m.atSelf) return true;
          const t = String(m.text || m.plain || '');
          if (selfNick && t.includes(`@${selfNick}`)) return true;
          if (selfId && t.includes(`@${selfId}`)) return true;
          return false;
        });
        if (idx >= 0) return idx;
      } else if (reasonBase === 'poke') {
        const idx = st.unread.findLastIndex((m) => m && /\[拍一拍\]/.test(String(m.text || '')));
        if (idx >= 0) return idx;
      } else if (reasonBase === 'group_increase') {
        const idx = st.unread.findLastIndex((m) => m && /\[新人入群\]/.test(String(m.text || '')));
        if (idx >= 0) return idx;
      } else if (['fact_check', 'fact_check_auto', 'trpg_crit', 'tabletop_host'].includes(reasonBase)) {
        const idx = st.unread.findLastIndex((m) => m && !m.isSelf);
        if (idx >= 0) return idx;
      }
      // 常规多未读唤醒（积压超过单次窗口）：优先聚焦含最新消息的尾部窗口，避免回复几分钟前的旧消息答非所问
      if (maxUnread >= 4) {
        const lastNonSelf = st.unread.findLastIndex((m) => m && !m.isSelf);
        return lastNonSelf >= 0 ? lastNonSelf : (st.unread.length - 1);
      }
      return -1;
    };

    const fillAnchoredUnreadWindow = (targetTriggerIdx) => {
      const endExclusive = (st.unread.length - targetTriggerIdx <= maxUnread)
        ? st.unread.length
        : Math.min(st.unread.length, targetTriggerIdx + maxUnread);
      const minStart = Math.max(0, endExclusive - maxUnread);
      const pickedRev = [];
      for (let i = endExclusive - 1; i >= minStart; i -= 1) {
        const item = compactModelMessage(st.unread[i], { now });
        const nextMsgs = [item, ...pickedRev.slice().reverse()];
        const actualStart = i;
        const nextPartial = endExclusive < st.unread.length;
        const probeCursor = createReadCursor(st);
        for (let k = 0; k < actualStart; k += 1) probeCursor.add(st.unread[k]?.seq);
        for (const m of nextMsgs) probeCursor.add(m?.seq);
        const probePacket = {
          ...packet,
          messages: nextMsgs,
          includedUnreadCount: nextMsgs.length,
          readThroughSeq: probeCursor.through,
          partial: nextPartial,
          ...(actualStart > 0 ? { skippedOlderUnreadCount: actualStart } : {}),
        };
        if (JSON.stringify(probePacket).length > maxChars) {
          if (pickedRev.length === 0) {
            // 至少尝试保留触发消息本身（若单条仍超限则放弃聚焦回退原逻辑）
            break;
          }
          break;
        }
        pickedRev.push(item);
      }
      if (!pickedRev.length) return false;
      const actualStart = endExclusive - pickedRev.length;
      const skippedOlder = actualStart > 0 ? st.unread.slice(0, actualStart) : [];
      for (const sm of skippedOlder) cursor.add(sm?.seq);
      const chronMsgs = pickedRev.reverse();
      for (const m of chronMsgs) cursor.add(m?.seq);
      packet.messages = chronMsgs;
      packet.includedUnreadCount = chronMsgs.length;
      packet.readThroughSeq = cursor.through;
      packet.partial = endExclusive < st.unread.length;
      if (actualStart > 0) {
        packet.skippedOlderUnreadCount = actualStart;
        Object.defineProperty(packet, '_skippedUnreadMsgs', {
          value: skippedOlder,
          enumerable: false,
          configurable: true,
        });
      }
      chars = JSON.stringify(packet).length;
      return true;
    };

    if (v2ToolEnabled('getUnread')) {
      const triggerIdx = resolveWakeTriggerIdx();
      const shouldFocusTail = triggerIdx >= maxUnread;
      let anchoredOk = false;
      if (shouldFocusTail) {
        anchoredOk = fillAnchoredUnreadWindow(triggerIdx);
      }
      if (!anchoredOk) {
        for (const msg of st.unread.slice(0, maxUnread)) if (!tryAdd('messages', msg)) break;
        // 若因 maxChars 预算截断导致触发消息被前面的超长卡片挤出，回退聚焦包含触发消息的最新窗口
        if (triggerIdx >= 0 && triggerIdx < st.unread.length) {
          const trigSeq = st.unread[triggerIdx]?.seq;
          const includedTrigger = packet.messages.some((m) => m && m.seq === trigSeq);
          if (!includedTrigger) {
            packet.messages = [];
            packet.includedUnreadCount = 0;
            packet.readThroughSeq = createReadCursor(st).through;
            packet.partial = st.unread.length > 0;
            // 重建干净游标后再聚焦窗口
            cursor = createReadCursor(st);
            packet.readThroughSeq = cursor.through;
            if (!fillAnchoredUnreadWindow(triggerIdx)) {
              chars = JSON.stringify(packet).length;
              for (const msg of st.unread.slice(0, maxUnread)) if (!tryAdd('messages', msg)) break;
            }
          }
        }
      }
    }
    if (v2ToolEnabled('getRecent') && maxRecent > 0) {
      const unread = new Set(st.unread.map((m) => m.seq));
      const baseRecent = ownerContext?.isTargetKey?.(key)
        ? ownerContext.filterMessagesForScope(key, st.recentMessages)
        : st.recentMessages;
      let recentCandidates = baseRecent
        .filter((m) => (!Number.isSafeInteger(m.seq) || !unread.has(m.seq))
          && (!minRecentAfterSeq || (Number.isSafeInteger(m.seq) && m.seq > minRecentAfterSeq)));
      const deltaSeen = (!minRecentAfterSeq && opts?.deltaSeenSeqs instanceof Set && opts.deltaSeenSeqs.size > 0)
        ? opts.deltaSeenSeqs
        : null;
      if (deltaSeen) {
        const anchorKeep = Math.max(0, Math.min(maxRecent, Number(opts?.deltaAnchorRecent ?? 2) || 0));
        const seenAnchors = recentCandidates.filter((m) => Number.isSafeInteger(m?.seq) && deltaSeen.has(m.seq)).slice(-anchorKeep);
        const anchorSet = new Set(seenAnchors);
        recentCandidates = recentCandidates.filter((m) => !Number.isSafeInteger(m?.seq) || !deltaSeen.has(m.seq) || anchorSet.has(m));
      }
      const recent = recentCandidates.slice(-maxRecent);
      for (const msg of recent.reverse()) if (!tryAdd('recent', msg)) break;
      packet.recent.reverse();
    }
    return packet;
  }

  function replyTimingV2(st) {
    const cfg = getCfg();
    const minimum = Number(cfg.socialV2?.wait?.minQuietAfterNewMs);
    const minQuietMs = Number.isFinite(minimum) ? Math.max(0, minimum) : 10000;
    const maxQuietMs = Math.max(minQuietMs, Math.min(120000, Number(cfg.socialV2?.wait?.maxMs) || 600000));
    const quietMs = Math.min(maxQuietMs, Math.max(minQuietMs, Math.round(suggestQuietMsV2(st)) || 0));
    const value = Number(st.lastIncomingAt);
    const elapsedMs = Number.isFinite(value) && value > 0 ? Math.max(0, Date.now() - value) : 0;
    return { purpose: 'reply', quietMs, remainingQuietMs: Math.max(0, quietMs - elapsedMs) };
  }

  function selfIdentityTextV2() {
    const name = String(getSelfDisplayName() || '').trim();
    const id = String(getSelfUserId() || '').trim();
    if (!name && !id) return '';
    const label = name ? `「${name}」` : '（昵称未取到）';
    const idText = id ? `（QQ ${id}）` : '';
    const callBits = name
      ? `消息里出现「@${name}」、有人叫「${name}」、或引用你的消息，指的都是你 —— 不要当成别人`
      : '被 @、被叫到你的昵称、或引用你的消息，指的都是你 —— 不要当成别人';
    return `【你的身份】你在 QQ 上的昵称是${label}${idText}。${callBits}；群名片可能与昵称不同，at/引用段里带${id ? ` ${id} ` : '你的 QQ 号'}就是在叫你。\n\n`;
  }

  return {
    appendSocialV2PokeImpl,
    recordSentMessagesV2,
    hasAtAllWithoutExplicitSelf,
    groupMutedFallback,
    isGroupMutedNow,
    markGroupMuted,
    handleGroupBanNotice,
    handleGroupIncreaseNotice,
    readThroughSeqV2,
    noteModelMessagesV2,
    requestedReadThroughSeqV2,
    acknowledgeMessagesV2,
    localClockText,
    timeSenseCfg,
    wakeReasonSeq,
    findV2MessageBySeq,
    buildTimeSenseLine,
    warmIncomingMediaForWake,
    preCacheWakeSnapshotImages,
    buildWakeSnapshotV2,
    replyTimingV2,
    selfIdentityTextV2,
  };
}
