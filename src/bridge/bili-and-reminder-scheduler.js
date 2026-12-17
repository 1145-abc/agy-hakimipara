import crypto from 'node:crypto';
import { summarizePromptForLivePreview } from '../agy-client.js';
import { parseRoamShareTargets } from '../bili-client.js';
import {
  parsePlatformKey,
  makePlatformKey,
  resolveLegacyBareKey,
} from '../platform-key.js';
import { sanitizeUntrustedText } from '../qq-model-view.js';

export function createBiliAndReminderRuntime(deps) {
  const {
    cfg,
    api,
    isAgyBackend,
    socialV2,
    sqliteMemory,
    biliRuntime,
    biliClient,
    companionState,
    sharedMemory,
    reminderStore,
    onebotHealth,
    qqEntityIds,
    wechatEntityIds,
    pendingCarryoverReasons,
    getBot,
    getDshReady,
    getCurrentMode,
    getSelfUserId,
    getSelfDisplayName,
    rememberAgentToken,
    recordBiliCommentTarget,
    runBiliPollTickImpl,
    scheduleBiliWatchImpl,
    isSessionAllowedInCurrentMode,
    sendWebImageV2,
    getSocialV2State,
    buildV2TargetTokenHeader,
    deliverPrompt,
    resolvePresetName,
    currentRoleHintV2,
    isOwnerBiliSessionKey,
    ensureChatModel,
    v2ToolEnabled,
    resolveSessionRole,
    roleForWake,
    currentRoleHint,
    selfIdentityTextV2,
    noteReceiveHealth,
    activeTurnReadOnlyLeases = null,
    canonicalV2Key = null,
    ownerContext = null,
    appendActivity,
    log,
  } = deps;

  let dshReady = false;
  let currentMode = 'chat';
  let selfUserId = '';
  let selfDisplayName = '';
  let bot = null;
  let onebotWatchStarted = false;
  const ONEBOT_STATUS_POLL_MS = 60_000;

  function getGroupRecentMessagesForStyle(groupKey) {
    const key = String(groupKey || '').trim();
    const parsed = parsePlatformKey(key);
    if (!parsed || parsed.kind !== 'group') return [];
    const scopedKey = makePlatformKey(parsed.platform, 'group', parsed.id);
    const st = socialV2.conversations.get(scopedKey)
      || socialV2.conversations.get(key)
      || (parsed.platform === 'qq' ? socialV2.conversations.get(`group:${parsed.id}`) : null);
    const liveMsgs = Array.isArray(st?.recentMessages) ? st.recentMessages.slice(-40) : [];
    if (liveMsgs.length >= 6) return liveMsgs;
    try {
      const l0 = sqliteMemory.listMemberEvents({ groupId: parsed.id, limit: 40 });
      const filteredL0 = (Array.isArray(l0) ? l0 : []).filter((ev) => {
        const evScope = String(ev?.scope || '').trim().toLowerCase();
        if (parsed.platform === 'wechat') {
          return evScope === `wechat:group:${parsed.id}`;
        }
        return !evScope || evScope === `qq:group:${parsed.id}` || evScope === `group:${parsed.id}`;
      });
      const mapped = filteredL0.reverse().map((ev) => ({
        isSelf: Boolean(ev.is_self),
        sender: ev.nickname || String(ev.user_id || ''),
        text: ev.text || '',
      }));
      return [...mapped, ...liveMsgs].slice(-40);
    } catch {
      return liveMsgs;
    }
  }

  function isCliProcessIdentityBound() {
    if (!isAgyBackend) return false;
    if (cfg.agy?.backendMode === 'agy-cli') return true;
    try {
      return api.getLiveStatus?.()?.backend === 'agy-cli';
    } catch {
      return false;
    }
  }

  function getBiliSessionToken(sessionId) {
    const key = String(sessionId || '').trim();
    if (!key) return '';
    let tok = biliRuntime.sessionTokens.get(key);
    if (!tok) {
      tok = crypto.randomBytes(24).toString('hex');
      biliRuntime.sessionTokens.set(key, tok);
    }
    rememberAgentToken(key, tok);
    return tok;
  }

  async function triggerBiliRoamShare(bCfg, { force = false } = {}) {
    if (biliRuntime.roamBusy) return { ok: false, error: '正在执行逛 B 站选题中，请稍候' };
    if (!force && socialV2.paused) return { ok: true, triggered: false, reason: 'paused' };
    const liveReady = typeof getDshReady === 'function' ? getDshReady() : dshReady;
    if (!liveReady) return { ok: false, error: 'AI 推理引擎尚未就绪' };

    biliRuntime.roamBusy = true;
    try {
      const pick = await biliClient.runSilentRoamPick(bCfg, { force });
      if (!pick.triggered || !pick.video) {
        return { ok: true, ...pick };
      }
      const v = pick.video;
      try {
        companionState.recordRealActivity({ activity: `刚逛B站看了《${String(v.title || v.bvid).slice(0, 32)}》`, source: 'bilibili' });
        companionState.nudgeMood({ dValence: 5, dArousal: 3, reason: '逛B站刷到新鲜视频', source: 'bilibili' });
      } catch {}
      const subPreview = v.subtitle?.lines?.length
        ? `【字幕节选 (${v.subtitle.lanDoc || v.subtitle.lan})】\n${v.subtitle.lines.slice(0, 25).join('\n')}`
        : '【字幕】（无字幕轨道；如需细看画面可调用 bili_read_video 并传 visual="grid" 查看 3×3 九宫格雪碧图）';
      const cmPreview = Array.isArray(v.comments) && v.comments.length
        ? `【热评参考】\n${v.comments.slice(0, 5).map((c, i) => `${i + 1}. [♥${c.like}] ${sanitizeUntrustedText(c.uname)}：${sanitizeUntrustedText(c.message)}`).join('\n')}`
        : '';

      const rawSource = (Array.isArray(bCfg.roamShareTargets) && bCfg.roamShareTargets.length)
        ? bCfg.roamShareTargets
        : (bCfg.roamShareTarget ?? '');
      const hasRawInput = Boolean(
        (Array.isArray(bCfg.roamShareTargets) && bCfg.roamShareTargets.length)
        || String(bCfg.roamShareTarget || '').trim(),
      );
      const parsed = parseRoamShareTargets(rawSource);
      const rejectedTargets = parsed.invalid.map((x) => ({ target: x.raw, reason: x.reason }));
      const validQqTargets = [];
      const validBiliDms = [];
      const seenBiliMid = new Set();

      const wantRoamComment = Boolean(bCfg.roamCommentEnabled);
      const canRoamComment = Boolean(wantRoamComment && bCfg.allowPublicComment);
      const roamWarnings = [];
      if (wantRoamComment && !bCfg.allowPublicComment) {
        roamWarnings.push('已开启逛站主动评论，但尚未开启「允许发表公开 B 站评论/回复」总开关');
      }

      if (hasRawInput) {
        const seenQqTarget = new Set();
        for (const t of parsed.targets) {
          const pk = parsePlatformKey(t);
          if (pk) {
            if (!isSessionAllowedInCurrentMode(t)) {
              rejectedTargets.push({ target: t, reason: '不在当前模式的白名单内或会话已关闭' });
            } else {
              let canonicalKey = pk.key;
              if (!pk.explicit) {
                const resolved = resolveLegacyBareKey(t, {
                  qqGroups: qqEntityIds.groups,
                  qqFriends: qqEntityIds.friends,
                  wechatGroups: wechatEntityIds.groups,
                  wechatFriends: wechatEntityIds.friends,
                });
                canonicalKey = (resolved.ok && resolved.key) ? resolved.key : `qq:${pk.bareKey}`;
              }
              if (!seenQqTarget.has(canonicalKey)) {
                seenQqTarget.add(canonicalKey);
                validQqTargets.push(canonicalKey);
              }
            }
          } else if (t === 'bili-dm' || t.startsWith('bili-dm:')) {
            const targetMid = t.startsWith('bili-dm:') ? t.slice('bili-dm:'.length) : bCfg.ownerMid;
            if (!targetMid) {
              rejectedTargets.push({ target: t, reason: '未填主人 B 站 UID' });
            } else if (!bCfg.allowSendDm) {
              rejectedTargets.push({ target: t, reason: '未开启「允许猫猫主动发送 B 站私信」' });
            } else if (!seenBiliMid.has(targetMid)) {
              seenBiliMid.add(targetMid);
              validBiliDms.push(targetMid);
            }
          }
        }
        if (validQqTargets.length === 0 && validBiliDms.length === 0 && !canRoamComment) {
          const reasonText = rejectedTargets.map((r) => `${r.target}: ${r.reason}`).join('；') || '分享目标格式无效';
          return {
            ok: true,
            triggered: true,
            bvid: v.bvid,
            title: v.title,
            deliveredTo: '',
            deliveredTargets: [],
            rejectedTargets,
            coverSentTargets: [],
            warn: `分享目标无效或不在白名单，未投递（${reasonText}）`,
          };
        }
      } else if (bCfg.ownerMid && bCfg.allowSendDm) {
        validBiliDms.push(bCfg.ownerMid);
      } else if (!canRoamComment) {
        return {
          ok: true,
          triggered: true,
          bvid: v.bvid,
          title: v.title,
          deliveredTo: '',
          deliveredTargets: [],
          rejectedTargets,
          coverSentTargets: [],
          warn: '已成功挑出视频，但尚未配置分享目标（请在「自主逛 B 站」下拉选择或填写 QQ 群/私聊，或配置主人 B 站 UID）',
        };
      }

      const deliveredTargets = [];
      const coverSentTargets = [];
      const liveMode = typeof getCurrentMode === 'function' ? getCurrentMode() : currentMode;
      const isV2 = liveMode === 'reserved2';
      const videoFacts = [
        `选题关键词：${pick.keyword}`,
        `标题：${sanitizeUntrustedText(v.title)}`,
        `UP主：${sanitizeUntrustedText(v.owner?.name || '')} ｜ 链接：${v.url} ｜ 时长：${v.durationText}`,
        v.desc ? `简介：${sanitizeUntrustedText(v.desc.slice(0, 300))}` : '',
        subPreview,
        cmPreview,
      ].filter(Boolean);

      const clearReadOnlyLeaseForTarget = (targetKey) => {
        if (!(activeTurnReadOnlyLeases instanceof Map) || !targetKey) return;
        activeTurnReadOnlyLeases.delete(targetKey);
        const canon = typeof canonicalV2Key === 'function' ? canonicalV2Key(targetKey) : '';
        if (canon) activeTurnReadOnlyLeases.delete(canon);
        const parsed = parsePlatformKey(targetKey);
        if (parsed && (!parsed.platform || parsed.platform === 'qq')) {
          activeTurnReadOnlyLeases.delete(parsed.bareKey);
          activeTurnReadOnlyLeases.delete(`qq:${parsed.bareKey}`);
        }
      };
      const armActiveRoamTurn = (targetKey, bvid, url) => {
        if (!biliRuntime || !targetKey) return;
        if (!(biliRuntime.activeRoamTurns instanceof Map)) {
          biliRuntime.activeRoamTurns = new Map();
        }
        const entry = {
          bvid: String(bvid || ''),
          url: String(url || ''),
          expiresAt: Date.now() + 5 * 60_000,
        };
        biliRuntime.activeRoamTurns.set(targetKey, entry);
        const canon = typeof canonicalV2Key === 'function' ? canonicalV2Key(targetKey) : '';
        if (canon && canon !== targetKey) biliRuntime.activeRoamTurns.set(canon, entry);
      };
      const fastTagEnabled = cfg.socialV2?.fastPath?.enabled !== false;

      for (const rawTarget of validQqTargets) {
        const shouldStageCover = Boolean(bCfg.roamShareCover !== false && v.coverUrl);
        if (shouldStageCover) {
          coverSentTargets.push(rawTarget);
        }
        const useProvider = Boolean(ownerContext?.isTargetKey?.(rawTarget));
        const activeRole = useProvider ? '' : (typeof resolveSessionRole === 'function' ? resolveSessionRole(rawTarget) : '');
        let roleLine = '';
        if (!useProvider && activeRole) {
          if (isV2 && typeof roleForWake === 'function') {
            const rolePick = roleForWake(rawTarget);
            roleLine = rolePick?.full
              ? `【当前角色】${activeRole}\n【角色卡 —— 以下是你的设定，必须按它说话，不要复述这份卡】\n${rolePick.text || ''}\n【角色卡结束】\n\n`
              : (rolePick?.text ? `${rolePick.text}\n\n` : '');
          } else if (typeof currentRoleHint === 'function') {
            const h = currentRoleHint(rawTarget);
            if (h) roleLine = `${h}\n\n`;
          }
        }
        let tokenLine = `【目标会话】${rawTarget}\n\n`;
        let stV2 = null;
        if (isV2) {
          stV2 = getSocialV2State(rawTarget);
          tokenLine = buildV2TargetTokenHeader(rawTarget, stV2.agentToken);
        }
        let shareHint = '';
        if (isV2 && fastTagEnabled) {
          shareHint = shouldStageCover
            ? `说明：你刚刚自己闲逛 B 站刷到了上面这条视频（封面图已就绪，**仅当你决定开口分享时宿主才会自动随首条消息附上封面**）。若确实有趣值得分享，请直接单轮输出 \`<cat-reply seq="0">你的 1~2 句自然分享感受 ${v.url}</cat-reply>\`（多条气泡用 \`||\` 分隔，由宿主代发并自动附封面；严禁在标签外裸写正文，否则不会被转发到群里，严禁客服式摘要或自动点赞）；若平平无奇或刚聊过类似内容，直接输出 \`<cat-silent seq="0"/>\` 保持潜水即可（不会发封面图，也不会误标群内未读）。`
            : `说明：你刚刚自己闲逛 B 站刷到了上面这条视频。若确实有趣、有槽点值得分享，请直接单轮输出 \`<cat-reply seq="0">你的 1~2 句自然分享感受 ${v.url}</cat-reply>\`（多条气泡用 \`||\` 分隔，由宿主代发；严禁在标签外裸写正文，否则不会被转发到群里，严禁客服式摘要或自动点赞）；若觉得平平无奇不值得水群，直接输出 \`<cat-silent seq="0"/>\` 保持潜水即可（不会误标群内未读）。`;
        } else if (isV2) {
          shareHint = shouldStageCover
            ? `说明：你刚刚自己闲逛 B 站刷到了上面这条视频（封面图已就绪，**仅当你决定开口分享时宿主才会自动随首条消息附上封面**）。若确实有趣值得分享，请调用 \`qq_send_message(key="${rawTarget}", token="${stV2.agentToken}", messages=["你的 1~2 句自然分享感受 ${v.url}"])\` 发出（勿传 throughSeq 以免误标未读，发完仅输出「。」；严禁客服式摘要或自动点赞）；若平平无奇，仅输出「。」保持潜水即可（不会发封面图）。`
            : `说明：你刚刚自己闲逛 B 站刷到了上面这条视频。若确实有趣值得分享，请调用 \`qq_send_message(key="${rawTarget}", token="${stV2.agentToken}", messages=["你的 1~2 句自然分享感受 ${v.url}"])\` 发出（勿传 throughSeq，发完仅输出「。」）；若平平无奇，仅输出「。」保持潜水即可。`;
        } else {
          shareHint = shouldStageCover
            ? `说明：你刚刚自己闲逛 B 站刷到了上面这条视频（封面图已就绪，**仅当你决定开口分享时宿主才会自动随首条消息附上封面**）。若确实有趣值得分享，请用你自己的角色语气自然地发 1~2 句分享感受并带上链接 ${v.url}（严禁客服式摘要或自动点赞）；若平平无奇或刚聊过类似内容，直接输出 [SILENT]（不会发封面图）。`
            : `说明：你刚刚自己闲逛 B 站刷到了上面这条视频。如果觉得确实有趣、有槽点值得分享，请用你自己的角色语气自然地发到当前会话（带上视频标题或链接 ${v.url}，严禁做客服式摘要，严禁尝试自动点赞）；如果觉得平平无奇不值得水群，直接输出 [SILENT]。`;
        }
        const promptText = [
          `${roleLine}${tokenLine}【自主逛 B 站发现的新鲜视频（本地 0-Token 静默选题）】`,
          ...videoFacts,
          shareHint,
        ].join('\n\n');
        let armedOnDispatch = false;
        const armPendingRoam = () => {
          armedOnDispatch = true;
          armActiveRoamTurn(rawTarget, v.bvid, v.url);
          if (isV2 && !fastTagEnabled) {
            clearReadOnlyLeaseForTarget(rawTarget);
          }
          if (shouldStageCover && biliRuntime?.pendingRoamCovers instanceof Map) {
            biliRuntime.pendingRoamCovers.set(rawTarget, {
              imageUrl: v.coverUrl,
              bvid: v.bvid,
              expiresAt: Date.now() + 5 * 60_000,
            });
          }
          return true;
        };
        await deliverPrompt(rawTarget, promptText, {
          silent: isV2,
          promptPreview: `[B站逛片] ${v.bvid} ${String(v.title || '').slice(0, 40)}`,
          beforeDispatch: armPendingRoam,
        });
        if (!armedOnDispatch) {
          armPendingRoam();
        }
        deliveredTargets.push(rawTarget);
        log(`[bili-roam] 已刷到视频 ${v.bvid} (${v.title.slice(0, 30)}) 并投递至 QQ 会话 ${rawTarget}${shouldStageCover ? '（开口分享时自动附封面）' : ''}`);
        appendActivity(`B站逛片 刷到 ${v.bvid} → 投递 ${rawTarget}${shouldStageCover ? '（待发言附封面）' : ''}`);
      }

      for (const targetMid of validBiliDms) {
        const dmKey = `bili-dm:${targetMid}`;
        const promptText = [
          `【自主逛 B 站发现的新鲜视频（本地 0-Token 静默选题）】`,
          ...videoFacts,
          `说明：你刚刚闲逛 B 站刷到了上面这条视频。如果觉得有意思，请调用 \`bili_send_dm(toMid="${targetMid}")\` 自然地分享给${bCfg.ownerName || '主人'}（带上 ${v.bvid} 或链接，也可配一张表情包）；如果觉得没意思就不发。`,
        ].join('\n\n');
        await dispatchBiliWakePrompt(dmKey, promptText, { fromAdmin: force });
        deliveredTargets.push(dmKey);
        log(`[bili-roam] 已刷到视频 ${v.bvid} (${v.title.slice(0, 30)}) 并投递至 B 站私信 UID:${targetMid}`);
        appendActivity(`B站逛片 刷到 ${v.bvid} → 私信 UID:${targetMid}`);
      }

      if (canRoamComment) {
        const alreadyCommented = biliClient.hasCommentedVideo(v.bvid);
        const quota = biliClient.getCommentQuotaStatus(bCfg.dailyCommentLimit);
        if (alreadyCommented) {
          roamWarnings.push(`视频 ${v.bvid} 之前已留过一级评论，已跳过主动评论`);
        } else if (quota.remaining <= 0) {
          roamWarnings.push(`今日 B 站评论配额已用尽（${quota.used}/${quota.limit}），已跳过主动评论`);
        } else {
          const commentPrompt = [
            `【自主逛 B 站发现的新鲜视频（评论区留评判定 · 今日剩余评论配额 ${quota.remaining}/${quota.limit}）】`,
            ...videoFacts,
            `说明：你刚刚在 B 站闲逛刷到这条视频。如果觉得确实有梗、有真情实感或值得吐个槽，请结合视频内容与热评氛围，用你自己的角色语气写 1 条 10~60 字的自然口语短评并调用 \`bili_reply_comment(bvid="${v.bvid}", message="...")\`（不要传 root/parent，可直接发一级评论，也可附带一张合适表情包的 \`stickerId\`）。严禁写“很棒的视频/感谢分享”等 AI 味客服套话，严禁刷屏或尝试自动点赞；如果觉得平平无奇没啥好说的，直接结束回合即可。`,
          ].join('\n\n');
          recordBiliCommentTarget('bili-roam', {
            bvid: v.bvid,
            oid: String(v.aid || ''),
            type: 1,
            allowTopLevel: true,
          });
          await dispatchBiliWakePrompt('bili-roam', commentPrompt, { fromAdmin: force });
          deliveredTargets.push(`bili-comment:${v.bvid}`);
          log(`[bili-roam] 已触发自主逛片评论区品鉴 ${v.bvid} (${v.title.slice(0, 30)})`);
          appendActivity(`B站逛片 评片唤醒 ${v.bvid}`);
        }
      }

      if (rejectedTargets.length) {
        roamWarnings.unshift(`部分目标未投递：${rejectedTargets.map((r) => `${r.target} (${r.reason})`).join('；')}`);
      }
      const warn = roamWarnings.join('；');

      return {
        ok: true,
        triggered: true,
        bvid: v.bvid,
        title: v.title,
        deliveredTo: deliveredTargets.join(', '),
        deliveredTargets,
        rejectedTargets,
        coverSentTargets,
        ...(warn ? { warn } : {}),
      };
    } catch (err) {
      return { ok: false, error: err?.message ?? String(err) };
    } finally {
      biliRuntime.roamBusy = false;
    }
  }

  async function dispatchBiliWakePrompt(sessionKey, promptBody, { fromAdmin = false, promptPreview = '' } = {}) {
    const liveReady = typeof getDshReady === 'function' ? getDshReady() : dshReady;
    if (!liveReady) return;
    if (!fromAdmin && socialV2.paused) {
      log(`[bili] 当前全局 AI 已处于暂停状态，跳过自动唤醒 ${sessionKey}`);
      return;
    }
    const preset = resolvePresetName(cfg.socialV2?.agentPreset || cfg.agentPreset || 'qq-chat-v2') || 'qq-chat-v2';
    const sessionId = sessionKey;
    await api.sessions.create({ sessionId, agentPreset: preset });
    const rot = (isAgyBackend && typeof api.checkAndRotateIfNeeded === 'function')
      ? api.checkAndRotateIfNeeded(sessionId)
      : { rotated: false };
    const manualCarry = pendingCarryoverReasons.get(sessionId) || '';
    if (manualCarry) pendingCarryoverReasons.delete(sessionId);
    if (rot.rotated) {
      log(`[context-guard] 🧹 B站会话 ${sessionId} 自动换新归档旧上下文 (${rot.reason})`);
      appendActivity(`${sessionId} 上下文自动瘦身换新（${rot.reason}）`);
    }
    const ctxStatsNow = (isAgyBackend && typeof api.getSessionContextStats === 'function')
      ? api.getSessionContextStats(sessionId)
      : null;
    const isFreshConv = Boolean(ctxStatsNow && !ctxStatsNow.conversationId);
    const count = (biliRuntime.wakeCounter.get(sessionId) || 0) + 1;
    biliRuntime.wakeCounter.set(sessionId, count);

    const injectEvery = Math.max(1, Number(cfg.role?.injectEveryNWakes ?? 12) || 12);
    const needRole = isFreshConv || rot.rotated || Boolean(manualCarry) || count === 1 || (count - 1) % injectEvery === 0;
    const roleHint = needRole ? currentRoleHintV2() : '';
    const sharedMemBlock = sharedMemory.buildPromptInjection({
      isOwnerSession: isOwnerBiliSessionKey(sessionId),
      isGroupSession: false,
    });
    const biliSessionTokenLine = /^(?:bili-dm:\d{1,20}|bili-inbox:\d{1,20}|bili-roam(?:-comment)?)$/.test(sessionId)
      ? (() => {
          const tok = getBiliSessionToken(sessionId);
          if (isCliProcessIdentityBound()) {
            return `【会话身份】key="${sessionId}"（身份令牌已由 CLI 进程环境变量安全绑定，无需在文本中传递或复述明文 token）`;
          }
          return `【会话身份与令牌】key="${sessionId}"，token="${tok}"（调用 bili_* 工具时请传入此 token；如需调用 qq_shared_memory_add / qq_shared_memory_list 跨端记录约定或见闻，请一并传入此 key 与 token）`;
        })()
      : '';
    const fullPrompt = [
      roleHint ? `【当前角色设定】\n${roleHint}` : '',
      sharedMemBlock ? sharedMemBlock.trim() : '',
      biliSessionTokenLine,
      promptBody,
    ].filter(Boolean).join('\n\n');

    const prevActive = biliRuntime.activeTurns.get(sessionId);
    const prevCount = typeof prevActive === 'object' ? (Number(prevActive?.count) || 0) : (prevActive ? 1 : 0);
    biliRuntime.activeTurns.set(sessionId, { count: prevCount + 1, updatedAt: Date.now() });
    const releaseActiveBiliTurn = () => {
      const cur = biliRuntime.activeTurns.get(sessionId);
      if (!cur) return;
      const nextCount = (typeof cur === 'object' ? (Number(cur.count) || 0) : 1) - 1;
      if (nextCount <= 0) biliRuntime.activeTurns.delete(sessionId);
      else biliRuntime.activeTurns.set(sessionId, { count: nextCount, updatedAt: Date.now() });
    };
    try {
      api.events.follow?.(sessionId);
      await ensureChatModel(sessionId);
      const biliPreview = typeof summarizePromptForLivePreview === 'function'
        ? summarizePromptForLivePreview(promptBody, promptPreview)
        : String(promptPreview || '').trim();
      const qRes = await api.sessions.prompt({
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: fullPrompt }],
        ...(biliPreview ? { promptPreview: biliPreview } : {}),
      });
      if (qRes?.result && qRes.result.ok === false) {
        releaseActiveBiliTurn();
      }
    } catch (err) {
      releaseActiveBiliTurn();
      log(`[bili] 唤醒会话 ${sessionId} 失败:`, err?.message ?? err);
    }
  }

  async function runBiliPollTick() {
    return runBiliPollTickImpl();
  }

  function scheduleBiliWatch() {
    return scheduleBiliWatchImpl(runBiliPollTick);
  }

  let reminderTimer = null;
  let reminderPollBusy = false;

  async function triggerReminderNow(rem, { manual = false } = {}) {
    const liveMode = typeof getCurrentMode === 'function' ? getCurrentMode() : currentMode;
    const liveReady = typeof getDshReady === 'function' ? getDshReady() : dshReady;
    if (!rem || !rem.key) return { ok: false, error: '无效提醒项' };
    if (!manual && !v2ToolEnabled('reminders')) {
      log(`[reminder] 提醒工具总开关已关闭，跳过到点闹钟 ${rem.key} (${rem.time})`);
      return { ok: false, skipped: true, reason: 'disabled' };
    }
    if (!manual && (socialV2.paused || (liveMode === 'reserved2' && cfg.socialV2?.enabled === false))) {
      log(`[reminder] AI 已暂停，跳过到点闹钟 ${rem.key} (${rem.time})`);
      return { ok: false, skipped: true, reason: 'paused' };
    }
    if (!isSessionAllowedInCurrentMode(rem.key)) {
      log(`[reminder] ${rem.key} 不在当前模式白名单内，跳过到点闹钟`);
      return { ok: false, skipped: true, reason: 'not_allowed' };
    }
    if (!liveReady) {
      return { ok: false, deliveryState: 'engine_not_ready', error: 'AI 推理引擎尚未就绪' };
    }
    const isV2 = liveMode === 'reserved2';
    const useProvider = Boolean(ownerContext?.isTargetKey?.(rem.key));
    const activeRole = useProvider ? '' : resolveSessionRole(rem.key);
    let roleLine = '';
    if (!useProvider) {
      if (isV2) {
        if (activeRole) {
          const rolePick = roleForWake(rem.key);
          roleLine = rolePick.full
            ? `【当前角色】${activeRole}\n【角色卡 —— 以下是你的设定，必须按它说话，不要复述这份卡】\n${rolePick.text || ''}\n【角色卡结束】\n\n`
            : `${rolePick.text}\n\n`;
        }
      } else {
        const h = currentRoleHint(rem.key);
        if (h) roleLine = `${h}\n\n`;
      }
    }
    const identityLine = isV2 ? selfIdentityTextV2() : '';
    const stV2 = isV2 ? getSocialV2State(rem.key) : null;
    const tokenLine = isV2 ? buildV2TargetTokenHeader(rem.key, stV2.agentToken) : `【目标会话】${rem.key}\n\n`;
    const ttsReady = cfg.socialV2?.voice?.tts?.enabled === true && v2ToolEnabled('sendVoice');
    const voiceGuide = (rem.speakVoice && ttsReady)
      ? '；且已开启语音提醒，你可以顺便用 `qq_speak` 发一条口语短语音条（不超过 40 字）叫对方'
      : '';
    const scheduleLabel = rem.scheduleType === 'once'
      ? `单次提醒 (${rem.date || ''} ${rem.time})`
      : (rem.scheduleType === 'weekdays' ? `工作日闹钟 (${rem.time})` : `每日闹钟 (${rem.time})`);
    const actionGuide = isV2
      ? `请用符合角色设定的自然熟人语气，直接调用 \`qq_send_message(key="${rem.key}", token=..., messages=...)\` 发 1~2 句到 QQ 提醒对方${voiceGuide}，完成后立即结束回合。`
      : '请用符合角色设定的自然熟人语气直接回复 1~2 句提醒对方。';
    const promptText = `${roleLine}${identityLine}${tokenLine}【持久化闹钟到点触发】\n类型：${scheduleLabel}${manual ? '（控制台测试触发）' : ''}\n预定内容：${rem.message}\n\n${actionGuide}`;
    const res = await deliverPrompt(rem.key, promptText, {
      silent: isV2,
      noOfflineQueue: !manual,
      promptPreview: `[定时提醒] ${scheduleLabel}：${rem.message}`,
      beforeDispatch: () => {
        if (manual) return true;
        if (!v2ToolEnabled('reminders')) return false;
        const latest = reminderStore.get(rem.id);
        if (!latest || !latest.enabled) return false;
        const curMode = typeof getCurrentMode === 'function' ? getCurrentMode() : currentMode;
        if (socialV2.paused || (curMode === 'reserved2' && cfg.socialV2?.enabled === false)) return false;
        if (!isSessionAllowedInCurrentMode(rem.key)) return false;
        if (activeTurnReadOnlyLeases instanceof Map) {
          activeTurnReadOnlyLeases.delete(rem.key);
          const canon = typeof canonicalV2Key === 'function' ? canonicalV2Key(rem.key) : '';
          if (canon) activeTurnReadOnlyLeases.delete(canon);
        }
        return true;
      },
    });
    if (res?.queued || res?.retried) {
      return { ...res, deliveryState: 'queued_in_bridge' };
    }
    if (res?.skipped) {
      return { ...res, deliveryState: 'skipped' };
    }
    if (res?.ok === true) {
      log(`[reminder] ⏰ 闹钟${manual ? '测试' : '准点'}已由引擎接单 (${rem.key} [${rem.time}])：${rem.message.slice(0, 40)}`);
      appendActivity(`${rem.key} ⏰ 闹钟已由引擎接单 [${rem.time}]：${rem.message.slice(0, 50)}`);
      return { ...res, deliveryState: 'accepted_by_engine' };
    }
    return { ...(res || { ok: false }), deliveryState: 'deferred_retry' };
  }

  async function runReminderPollTick() {
    if (!v2ToolEnabled('reminders')) return;
    if (reminderPollBusy) return;
    reminderPollBusy = true;
    try {
      const dueList = reminderStore.claimDue(Date.now());
      for (const rem of dueList) {
        let acked = false;
        try {
          const fresh = reminderStore.get(rem.id);
          if (!fresh || !fresh.enabled) {
            continue;
          }
          const res = await triggerReminderNow(fresh, { manual: false });
          if (res?.ok === true && res.deliveryState === 'accepted_by_engine' && !res.queued && !res.skipped && !res.retried) {
            const ackRes = reminderStore.ackDue(rem._claim, Date.now());
            acked = true;
            if (!ackRes?.ok) {
              log(`[reminder] 确认落盘失败 (${fresh.key} ${fresh.time}): ${ackRes?.error || '未知错误'}`);
            }
          }
        } catch (err) {
          log(`[reminder] 触发失败 (${rem.key} ${rem.time}): ${err?.message ?? err}`);
        } finally {
          if (!acked) reminderStore.releaseDue(rem._claim);
        }
      }
    } finally {
      reminderPollBusy = false;
    }
  }

  function scheduleReminderWatch() {
    if (reminderTimer) {
      clearInterval(reminderTimer);
      reminderTimer = null;
    }
    void runReminderPollTick();
    reminderTimer = setInterval(() => {
      void runReminderPollTick();
    }, 30_000);
    reminderTimer.unref?.();
    globalThis.__qqCatStopReminders = () => {
      if (reminderTimer) {
        clearInterval(reminderTimer);
        reminderTimer = null;
      }
    };
  }

  function onebotHealthSnapshot() {
    const liveBot = typeof getBot === 'function' ? getBot() : bot;
    const liveSelfUid = typeof getSelfUserId === 'function' ? getSelfUserId() : selfUserId;
    const liveSelfDisp = typeof getSelfDisplayName === 'function' ? getSelfDisplayName() : selfDisplayName;
    const now = Date.now();
    const silenceWarnMs = Math.max(60_000, Number(cfg.onebot?.silenceWarnMs) || 10 * 60_000);
    const agoMs = onebotHealth.lastPacketAt ? now - onebotHealth.lastPacketAt : null;
    const silent = onebotHealth.connected && onebotHealth.lastPacketAt > 0 && agoMs > silenceWarnMs;
    const confirmed = onebotHealth.accountOnline === false
      || (!onebotHealth.connected && onebotHealth.good === false);
    let hint = null;
    if (confirmed) {
      hint = 'OneBot 机器人自报账号已离线（online=false），请检查机器人客户端登录状态。';
    } else if (silent) {
      hint = `已连接但 ${Math.round(agoMs / 60000)} 分钟未收到任何事件或心跳包，请检查 OneBot 机器人的心跳开关与在线状态。`;
    } else if (onebotHealth.hint) { hint = onebotHealth.hint; }
    return {
      connected: Boolean(onebotHealth.connected),
      mode: cfg.onebot?.mode || 'ws-reverse',
      preset: cfg.onebot?.preset || 'napcat-reverse',
      accountOnline: onebotHealth.accountOnline,
      good: onebotHealth.good,
      goodSource: onebotHealth.goodSource || null,
      goodError: onebotHealth.goodError || null,
      lastPacketAgoMs: agoMs,
      lastPacketKind: onebotHealth.lastPacketKind || null,
      silent,
      degraded: confirmed || silent,
      hint,
      self: liveBot?.selfInfo || (liveSelfUid ? { user_id: liveSelfUid, nickname: liveSelfDisp } : null),
      implementation: liveBot?.peerImplementation || null,
    };
  }

  function reportOnebotHealth() {
    const snap = onebotHealthSnapshot();
    if (snap.degraded && !onebotHealth.degraded) {
      onebotHealth.degraded = true;
      onebotHealth.reason = snap.hint ?? '';
      log(`⚠️ OneBot 网关状态告警：${snap.hint}`);
    } else if (!snap.degraded && onebotHealth.degraded) {
      onebotHealth.degraded = false;
      onebotHealth.reason = '';
      log('✅ OneBot 网关状态已恢复正常');
    }
  }

  async function pollOnebotStatus() {
    const liveBot = typeof getBot === 'function' ? getBot() : bot;
    if (!liveBot?.isConnected && !cfg.onebot?.httpUrl) return;
    const pollEpoch = Number(liveBot?._connectionEpoch ?? 0);
    const isStaleEpoch = () => Number(liveBot?._connectionEpoch ?? 0) !== pollEpoch;
    try {
      const statusData = await liveBot.getStatus({ timeoutMs: 6000 });
      if (isStaleEpoch()) return;
      if (statusData && typeof statusData === 'object') {
        if (typeof statusData.good === 'boolean') noteReceiveHealth(statusData.good, 'get_status');
        if (typeof statusData.online === 'boolean') onebotHealth.accountOnline = statusData.online;
      }
      if (!liveBot.selfInfo || !liveBot.peerImplementation) {
        await liveBot._refreshPeerMetadata?.();
        if (isStaleEpoch()) return;
      }
    } catch (error) {
      if (isStaleEpoch()) return;
      onebotHealth.goodError = error?.message ?? String(error);
    }
    if (isStaleEpoch()) return;
    onebotHealth.goodCheckedAt = Date.now();
    reportOnebotHealth();
  }

  function startOnebotWatch() {
    if (onebotWatchStarted) return;
    onebotWatchStarted = true;
    setTimeout(() => { void pollOnebotStatus(); }, 4000);
    setInterval(() => { void pollOnebotStatus(); }, ONEBOT_STATUS_POLL_MS);
    setInterval(reportOnebotHealth, 30_000);
  }

  return {
    getGroupRecentMessagesForStyle,
    isCliProcessIdentityBound,
    getBiliSessionToken,
    triggerBiliRoamShare,
    dispatchBiliWakePrompt,
    runBiliPollTick,
    scheduleBiliWatch,
    triggerReminderNow,
    runReminderPollTick,
    scheduleReminderWatch,
    onebotHealthSnapshot,
    reportOnebotHealth,
    pollOnebotStatus,
    startOnebotWatch,
  };
}
