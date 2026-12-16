import fs from 'node:fs';
import path from 'node:path';
import { createGenericChannelAdapter, normalizeGenericChannelConfig } from '../generic-adapter.js';
import { DEFAULT_NCM_CONFIG, createNcmTogetherManager, normalizeNcmConfig } from '../ncm-together.js';
import { createCompanionStateManager, normalizeCompanionConfig } from '../companion-state.js';
import { createAgyDailySchedule } from '../agy-daily-schedule.js';
import { createGroupStyleManager, normalizeGroupStyleConfig } from '../group-style.js';
import { createDouyinCdpController } from '../douyin-cdp.js';
import { DEFAULT_DOUYIN_CONFIG, createDouyinWatchManager, getBeijingDateParts, normalizeDouyinConfig } from '../douyin-watch.js';
import {
  DEFAULT_QZONE_CONFIG, createQzoneClient, filterPublicSafeMemoriesForQzone, normalizeQzoneConfig,
} from '../qzone-client.js';
import { checkPluginUpdate, getInstalledPluginDir, normalizeUpdaterConfig, resolveUpdaterTarget } from '../self-updater.js';
import { discoverClientLanguageServer, callClientLsRpc } from '../client-ls-runner.js';
import { processVisionBackfillTask } from '../async-vision-backfill.js';
import { createAutoHealWatchdog } from '../auto-heal-watchdog.js';
import { getImageDimensions } from './media-pipeline.js';
import { mdToPlain, splitForQQ, truncateText } from '../md-to-plain.js';
import { sanitizeUntrustedText } from '../qq-model-view.js';
import { parsePlatformKey, isGroupSessionKey } from '../platform-key.js';
import { SENSITIVE_RE } from '../sensitive.js';

export function createCompanionAndSlowRuntime({
  ROOT,
  CODE_ROOT,
  STATE_DIR,
  getCfg,
  getApi,
  getBot,
  getIsAgyBackend,
  getDshReady,
  getCurrentMode,
  getSocialV2,
  getSelfDisplayName,
  getSelfUserId,
  getSemanticAux,
  getFetchMediaData,
  proxyAwareFetch,
  genericWakeCounter,
  genericChannelLocks,
  pendingNcmEventByKey,
  learnerSessions,
  learnerCollectors,
  waitLearnerTurn,
  ensureChatModel,
  currentRoleHintV2,
  sharedMemory,
  refImageStore,
  runtimeDb,
  slowWorkerPool,
  sqliteMemory,
  readRoleState,
  readRoleContent,
  readJsonSafe,
  atomicWriteJson,
  convKey,
  canonicalV2Key,
  isSessionAllowedInCurrentMode,
  ensureWakeableV2,
  getSocialV2State,
  saveSocialV2State,
  sendWakePromptV2,
  isSilentMarker,
  hasKnownTokenFragment,
  rememberProtectedCredential,
  resolveSelfAvatarPath,
  redactKnownTokensOnly,
  isOwnerUpdateNotifyDisabled,
  appendActivity,
  log,
}) {
  const cfgInit = getCfg();
  cfgInit.genericChannel = normalizeGenericChannelConfig(cfgInit.genericChannel);

  async function handleGenericChannelMessage(payload, gCfg) {
    const cfg = getCfg();
    const api = getApi();
    const isAgyBackend = getIsAgyBackend();
    if (!getDshReady()) {
      return { ok: false, status: 503, error: 'AI 推理引擎尚未就绪，请先确认 Antigravity 客户端已打开' };
    }
    const sessionId = payload.sessionKey;
    const prevChain = genericChannelLocks.get(sessionId) || Promise.resolve();
    let releaseLock;
    const nextChain = new Promise((r) => { releaseLock = r; });
    const chainEntry = prevChain.then(() => nextChain);
    genericChannelLocks.set(sessionId, chainEntry);
    await prevChain;

    try {
      learnerSessions.add(sessionId);
      await api.sessions.create({ sessionId, agentPreset: cfg.slang?.learnerPreset || 'qq-chat' });
      api.events.follow?.(sessionId);
      await ensureChatModel(sessionId);

      const rot = (isAgyBackend && typeof api.checkAndRotateIfNeeded === 'function')
        ? api.checkAndRotateIfNeeded(sessionId)
        : { rotated: false };
      const ctxStatsNow = (isAgyBackend && typeof api.getSessionContextStats === 'function')
        ? api.getSessionContextStats(sessionId)
        : null;
      const isFreshConv = Boolean(ctxStatsNow && !ctxStatsNow.conversationId);
      const count = (genericWakeCounter.get(sessionId) || 0) + 1;
      genericWakeCounter.set(sessionId, count);

      const injectEvery = Math.max(1, Number(cfg.role?.injectEveryNWakes ?? 12) || 12);
      const needRole = isFreshConv || rot.rotated || count === 1 || (count - 1) % injectEvery === 0;
      const roleHint = needRole ? currentRoleHintV2() : '';
      const sharedMemBlock = gCfg.injectSharedMemoryPublic !== false
        ? sharedMemory.buildPromptInjection({
          isOwnerSession: false,
          isGroupSession: true,
          contextQuery: payload.text,
        })
        : '';

      const safeSender = sanitizeUntrustedText(payload.senderName || '外部用户');
      const safeText = sanitizeUntrustedText(payload.text);
      const promptBody = [
        `【外部通用桥接通道消息】频道=${payload.channelId}${payload.threadId ? ` 话题=${payload.threadId}` : ''} (${payload.isGroup ? '群聊/公共场景' : '私聊场景'})`,
        `${safeSender}：${safeText}`,
        '请直接输出你想回复的纯文本内容（自然简短，禁止使用 Markdown 代码块或列表格式，不要调用任何 QQ 发送工具；如果认为不需要回复请只输出 [SILENT]）。',
      ].join('\n');

      const fullPrompt = [
        roleHint ? `【当前角色设定】\n${roleHint}` : '',
        sharedMemBlock ? sharedMemBlock.trim() : '',
        promptBody,
      ].filter(Boolean).join('\n\n');

      const timeoutMs = payload.timeoutMs || gCfg.replyTimeoutMs || 120000;
      learnerCollectors.delete(sessionId);
      const waitP = waitLearnerTurn(sessionId, timeoutMs);
      let needStopTurn = true;
      let accepted;
      try {
        accepted = await api.sessions.prompt({
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: fullPrompt }],
          promptPreview: `[外部通道] ${safeSender}：${safeText}`,
        });
      } catch (promptErr) {
        waitP.cancel?.('prompt failed');
        waitP.catch(() => {});
        throw promptErr;
      }
      if (!accepted?.result?.ok) {
        waitP.cancel?.('prompt rejected');
        waitP.catch(() => {});
        needStopTurn = false;
        return { ok: false, status: 500, error: accepted?.result?.error?.message || '提交外部消息失败' };
      }

      let rawReply;
      try {
        rawReply = await waitP;
        needStopTurn = false;
      } catch (waitErr) {
        waitP.cancel?.('wait aborted');
        if (needStopTurn) {
          try { await api.stopSessionWork?.(sessionId); } catch {}
        }
        throw waitErr;
      }
      const plain = mdToPlain(String(rawReply || '')).trim();
      if (!plain || isSilentMarker(plain)) {
        return { ok: true, replyText: '', segments: [], silent: true };
      }
      const hasGenericTokLeak = Boolean(gCfg.token && gCfg.token.length >= 12 && plain.includes(gCfg.token.slice(0, 12)));
      if (SENSITIVE_RE.test(plain) || hasKnownTokenFragment(plain) || hasGenericTokLeak) {
        log(`[generic-channel] ⚠️ 外部通道 (${sessionId}) 回复命中敏感信息安全拦截`);
        return { ok: false, status: 403, error: '回复因包含疑似敏感信息已被安全策略拦截' };
      }
      const segments = splitForQQ(redactKnownTokensOnly(plain));
      appendActivity(`通用接口 [${payload.channelId}] ${safeSender} → 回复 ${plain.slice(0, 50)}`);
      return { ok: true, replyText: plain, segments, silent: false };
    } catch (err) {
      return { ok: false, status: 500, error: err?.message ?? String(err) };
    } finally {
      releaseLock();
      if (genericChannelLocks.get(sessionId) === chainEntry) {
        genericChannelLocks.delete(sessionId);
      }
    }
  }

  const genericAdapter = createGenericChannelAdapter({
    getConfig: () => getCfg().genericChannel,
    onMessage: handleGenericChannelMessage,
    log,
  });

  cfgInit.ncm = normalizeNcmConfig(cfgInit.ncm ?? DEFAULT_NCM_CONFIG);
  const ncmTogether = createNcmTogetherManager({
    stateFile: path.join(STATE_DIR, 'ncm-together.json'),
    cacheDir: path.join(STATE_DIR, 'media-cache'),
    getConfig: () => getCfg().ncm,
    fetchImpl: proxyAwareFetch,
    log,
    onSoloClientOpened: async ({ openedAt, track }) => {
      const cfg = getCfg();
      const socialV2 = getSocialV2();
      if (!getDshReady() || getCurrentMode() !== 'reserved2' || socialV2.paused) return;
      const targetKey = cfg.ownerQQ ? convKey('private', cfg.ownerQQ, 'qq') : '';
      if (!targetKey || !isSessionAllowedInCurrentMode(targetKey)) return;
      pendingNcmEventByKey.set(targetKey, { kind: 'solo_open', openedAt, track });
      ensureWakeableV2(getSocialV2State(targetKey), { key: targetKey });
      void sendWakePromptV2(targetKey, 'ncmSoloOpen').catch(() => {});
    },
    onTrackChanged: async ({ songId, room, cachedCard }) => {
      const cfg = getCfg();
      const socialV2 = getSocialV2();
      if (!getDshReady() || getCurrentMode() !== 'reserved2' || socialV2.paused) return;
      const targetKey = cfg.ownerQQ ? convKey('private', cfg.ownerQQ, 'qq') : '';
      if (!targetKey || !isSessionAllowedInCurrentMode(targetKey)) return;
      pendingNcmEventByKey.set(targetKey, { kind: 'track_change', songId, room, cachedCard });
      ensureWakeableV2(getSocialV2State(targetKey), { key: targetKey });
      void sendWakePromptV2(targetKey, 'ncmTrackChange').catch(() => {});
    },
  });
  ncmTogether.syncProcessHook();
  globalThis.__qqCatStopNcm = () => ncmTogether.stopProcessHook?.();

  cfgInit.companion = normalizeCompanionConfig(cfgInit.companion);
  const companionState = createCompanionStateManager({
    stateDir: STATE_DIR,
    getConfig: () => getCfg().companion,
    getRoleName: () => {
      const r = readRoleState();
      return String(r?.role || '哈基米').trim() || '哈基米';
    },
    log,
  });

  const agyDailySchedule = createAgyDailySchedule({
    rootDir: ROOT,
    getRoleText: () => {
      const r = readRoleState();
      return r?.role ? readRoleContent(r.role) : '';
    },
    getRoleName: () => {
      const r = readRoleState();
      return String(r?.role || getSelfDisplayName() || '猫猫').trim() || '猫猫';
    },
    getStudioItems: () => refImageStore.list(),
    chatJsonFn: ({ systemPrompt, userPrompt, timeoutMs }) => {
      const sc = getCfg().semanticAux || {};
      const semanticAux = getSemanticAux();
      if (sc.backend === 'openai-compatible' && !String(sc.openaiBaseUrl || '').trim()) {
        return Promise.resolve(null);
      }
      if (!semanticAux || sc.enabled === false) {
        return Promise.resolve(null);
      }
      return semanticAux.chatJson({ systemPrompt, userPrompt, timeoutMs });
    },
    atomicWriteJson,
    log,
  });

  cfgInit.groupStyle = normalizeGroupStyleConfig(cfgInit.groupStyle);
  const groupStyleManager = createGroupStyleManager({
    stateDir: STATE_DIR,
    getConfig: () => getCfg().groupStyle,
    log,
  });

  function currentEmbeddingModelLabel() {
    const sc = getCfg().semanticAux || {};
    return sc.embeddingBackend === 'local-hash' ? 'local-hash-256d' : (sc.embeddingModel || 'text-embedding-3-small');
  }

  async function embedSingleFactQuietly(factId, content) {
    if (!factId || !content) return;
    const cfg = getCfg();
    const semanticAux = getSemanticAux();
    if (!cfg.semanticAux?.enabled || !cfg.semanticAux?.embeddingEnabled || !semanticAux) return;
    try {
      const vec = await semanticAux.embedText(content);
      if (Array.isArray(vec) && vec.length > 0) {
        sqliteMemory.upsertFactEmbedding({ factId, model: currentEmbeddingModelLabel(), vector: vec });
      }
    } catch {}
  }

  async function runSleepWithSemantic() {
    const sc = getCfg().semanticAux || {};
    const semanticAux = getSemanticAux();
    if (!sc.enabled || !semanticAux) {
      return sqliteMemory.runSleepConsolidation();
    }
    return sqliteMemory.runSleepConsolidationAsync({
      llmConsolidate: sc.sleepLlmEnabled
        ? ({ scope, events }) => semanticAux.consolidateEventsWithLlm({ scope, events })
        : null,
      embedFn: sc.embeddingEnabled
        ? (txt) => semanticAux.embedText(txt)
        : null,
      embedModel: currentEmbeddingModelLabel(),
      offThreadSanitizeFn: (evs) => slowWorkerPool.sanitizeEventsOffThread(evs),
    });
  }

  let slowQueueDraining = false;
  async function drainSlowRuntimeQueue() {
    if (slowQueueDraining || !runtimeDb) return 0;
    slowQueueDraining = true;
    let processed = 0;
    try {
      while (processed < 4) {
        const task = runtimeDb.claimNextTask({ lane: 'slow' });
        if (!task) break;
        try {
          const cfg = getCfg();
          const semanticAux = getSemanticAux();
          const fetchMediaData = getFetchMediaData();
          let out = null;
          if (task.taskType === 'sleep_consolidation') {
            out = await runSleepWithSemantic();
          } else if (task.taskType === 'wiki_rebuild') {
            out = sqliteMemory.rebuildWikiPages?.() ?? null;
          } else if (task.taskType === 'dlq_replay') {
            const sc = cfg.semanticAux || {};
            out = await sqliteMemory.replayAllPendingDlq({
              llmConsolidate: sc.enabled && typeof semanticAux?.consolidateEventsWithLlm === 'function'
                ? (args) => semanticAux.consolidateEventsWithLlm(args)
                : null,
              llmMemberConsolidate: sc.enabled && typeof semanticAux?.consolidateMemberProfileWithLlm === 'function'
                ? (args) => semanticAux.consolidateMemberProfileWithLlm(args)
                : null,
            });
          } else if (task.taskType === 'member_consolidate') {
            const sc = cfg.semanticAux || {};
            out = await sqliteMemory.consolidateMemberAsync({
              groupId: String(task.payload?.groupId || '').trim(),
              userId: String(task.payload?.userId || '').trim(),
              llmConsolidate: sc.enabled && typeof semanticAux?.consolidateMemberProfileWithLlm === 'function'
                ? (args) => semanticAux.consolidateMemberProfileWithLlm(args)
                : null,
              offThreadSanitizeFn: (evs) => slowWorkerPool.sanitizeEventsOffThread(evs),
            });
          } else if (task.taskType === 'vision_backfill') {
            out = await processVisionBackfillTask({
              payload: task.payload,
              fetchMediaFn: (items, opts) => (typeof fetchMediaData === 'function' ? fetchMediaData(items, opts) : Promise.resolve([])),
              getImageDimensionsFn: getImageDimensions,
              describeImageFn: (args) => (typeof semanticAux?.describeImageWithLlm === 'function' ? semanticAux.describeImageWithLlm(args) : Promise.resolve('')),
              onBackfillComplete: ({ key: bfKey, messageId: bfMsgId, seq: bfSeq, sender: bfSender, userId: bfUid, summary: bfSum }) => {
                const socialV2 = getSocialV2();
                const stBf = socialV2.conversations.get(canonicalV2Key(bfKey) || bfKey);
                if (stBf) {
                  const patchList = (arr) => {
                    for (const m of (Array.isArray(arr) ? arr : [])) {
                      if (!m) continue;
                      const matched = (bfMsgId && String(m.messageId || '') === bfMsgId) || (bfSeq > 0 && Number(m.seq) === bfSeq);
                      if (matched) {
                        m.visionStatus = 'ready';
                        m.visionSummary = bfSum;
                        const tag = `[画面:${bfSum}]`;
                        if (!String(m.text || '').includes('[画面:')) {
                          m.text = truncateText(`${m.text || '[图片]'} ${tag}`.trim(), 220);
                          m.plain = truncateText(`${m.plain || '[图片]'} ${tag}`.trim(), 220);
                        }
                      }
                    }
                  };
                  patchList(stBf.recentMessages);
                  patchList(stBf.unread);
                  saveSocialV2State();
                }
                if (cfg.socialV2?.memoryV2?.enabled !== false) {
                  sqliteMemory.recordEvent({
                    scope: bfKey,
                    groupId: isGroupSessionKey(bfKey) ? (parsePlatformKey(bfKey)?.id || '') : '',
                    userId: bfUid || '',
                    nickname: bfSender || '',
                    text: `[分享画面] ${bfSum}`,
                    isSelf: false,
                    isDirectToBot: false,
                    ts: Date.now(),
                  });
                }
              },
            });
          }
          runtimeDb.completeTask(task.id, out);
          processed += 1;
        } catch (err) {
          runtimeDb.failTask(task.id, err?.message ?? String(err));
          log(`[runtime-db] 慢通道任务 #${task.id} (${task.taskType}) 失败: ${err?.message ?? err}`);
        }
      }
    } finally {
      slowQueueDraining = false;
    }
    return processed;
  }

  try {
    const recoveredSlow = runtimeDb.recoverStaleRunningTasks({ staleAfterMs: 120_000 });
    if (recoveredSlow > 0) {
      log(`[runtime-db] 启动恢复了 ${recoveredSlow} 个上次中断的后台慢任务`);
      setTimeout(() => { void drainSlowRuntimeQueue().catch(() => {}); }, 2500).unref?.();
    }
  } catch {}

  const slowQueueTimer = setInterval(() => {
    void drainSlowRuntimeQueue().catch(() => {});
  }, 20_000);
  slowQueueTimer.unref?.();

  const autoHealWatchdog = createAutoHealWatchdog({
    enabled: cfgInit.doctor?.autoHeal !== false,
    intervalMs: Math.max(1, Number(cfgInit.doctor?.autoHealIntervalMin) || 10) * 60_000,
    discoverLsFn: discoverClientLanguageServer,
    callLsRpcFn: callClientLsRpc,
    runtimeDb,
    drainSlowQueueFn: drainSlowRuntimeQueue,
    sqliteMemory,
    replayDlqFn: () => {
      const sc = getCfg().semanticAux || {};
      const semanticAux = getSemanticAux();
      return sqliteMemory.replayAllPendingDlq({
        llmConsolidate: sc.enabled && typeof semanticAux?.consolidateEventsWithLlm === 'function'
          ? (args) => semanticAux.consolidateEventsWithLlm(args)
          : null,
        llmMemberConsolidate: sc.enabled && typeof semanticAux?.consolidateMemberProfileWithLlm === 'function'
          ? (args) => semanticAux.consolidateMemberProfileWithLlm(args)
          : null,
      });
    },
    onHealed: (items) => {
      try { appendActivity(`[后台静默自愈] ${items.join('；')}`); } catch {}
    },
    log,
  });
  autoHealWatchdog.start();
  const prevRuntimeClose = globalThis.__runtimeDbClose;
  globalThis.__runtimeDbClose = () => {
    try { autoHealWatchdog.stop(); } catch {}
    try { prevRuntimeClose?.(); } catch {}
  };

  let lastAutoSleepDay = '';
  const sleepTimer = setInterval(() => {
    try {
      const memCfg = getCfg().socialV2?.memoryV2 ?? {};
      if (memCfg.enabled === false) return;
      const d = new Date();
      const targetHour = Number.isFinite(Number(memCfg.sleepHour)) ? Number(memCfg.sleepHour) : 3;
      const dayKey = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
      const targetMinute = Math.max(0, Math.min(59, Number(memCfg.sleepMinute) || 0));
      if (d.getHours() === targetHour && d.getMinutes() >= targetMinute && lastAutoSleepDay !== dayKey) {
        lastAutoSleepDay = dayKey;
        const last = sqliteMemory.lastSleepTime?.() || 0;
        const scheduled = new Date(d);
        scheduled.setHours(targetHour, targetMinute, 0, 0);
        if (last >= scheduled.getTime()) return;
        runtimeDb.enqueueTask({
          lane: 'slow',
          taskType: 'sleep_consolidation',
          dedupeKey: `auto-sleep:${dayKey}`,
          priority: 60,
        });
        void drainSlowRuntimeQueue().catch((err) => log(`[memory-sqlite] 夜间 Sleep 异常: ${err?.message ?? err}`));
      }
    } catch {}
  }, 30 * 1000);
  sleepTimer.unref?.();

  const updateNotifyStateFile = path.join(STATE_DIR, 'update-notify-state.json');
  async function checkAndNotifyOwnerUpdate() {
    try {
      if (isOwnerUpdateNotifyDisabled()) return;
      const cfg = getCfg();
      const bot = getBot();
      const ownerId = Number(cfg.ownerQQ);
      if (!Number.isSafeInteger(ownerId) || ownerId <= 0 || !bot?.isConnected) return;
      const updCfg = normalizeUpdaterConfig(cfg.updater);
      const target = resolveUpdaterTarget(updCfg);
      const targetRoot = fs.existsSync(getInstalledPluginDir()) ? getInstalledPluginDir() : CODE_ROOT;
      const res = await checkPluginUpdate({
        codeRoot: targetRoot,
        repo: target.repo,
        branch: target.branch,
        channel: target.channel,
        betaBranch: updCfg.betaBranch,
      });
      if (!res?.ok || res.branchExists === false || !res.hasUpdate) return;
      const isBeta = target.channel === 'beta';
      if (!isBeta && (!res.versionBump || !res.remote?.version)) return;
      const remoteVer = String(res.remote?.version || '').trim();
      const remoteSha = String(res.remote?.shortSha || '').trim();
      const dedupeKey = isBeta
        ? `beta:${remoteVer || 'commit'}@${remoteSha}`
        : `stable:${remoteVer}`;
      const prev = readJsonSafe(updateNotifyStateFile, {});
      if (prev?.lastNotifiedKey === dedupeKey || (!isBeta && prev?.lastNotifiedVersion === remoteVer)) return;
      const localVer = String(res.local?.version || '').trim();
      const summary = String(res.remote?.commitMessage || '').trim().slice(0, 120);
      const headLine = isBeta
        ? `🧪 AGY哈基米控制台发现 Beta 尝鲜更新：v${localVer} → ${remoteVer ? `v${remoteVer}` : ''}${remoteSha ? ` (${remoteSha})` : ''}`
        : `🚀 AGY哈基米控制台发现新版本：v${localVer} → v${remoteVer}`;
      const msg = [
        headLine,
        summary ? `更新摘要：${summary}` : '',
        '打开 Antigravity 右侧控制台点击顶部更新横幅即可一键无损热更新（白名单、角色卡与猫猫记忆不会丢失）。',
      ].filter(Boolean).join('\n');
      await bot.call('send_private_msg', { user_id: ownerId, message: msg }, { timeoutMs: 15000 });
      atomicWriteJson(updateNotifyStateFile, {
        lastNotifiedKey: dedupeKey,
        lastNotifiedChannel: target.channel,
        lastNotifiedVersion: remoteVer,
        remoteShortSha: remoteSha,
        notifiedAt: Date.now(),
      });
      log(`[updater] 已向主人 QQ 发送${isBeta ? ' Beta' : ''}新版本提醒 (${localVer} -> ${remoteVer || remoteSha})`);
    } catch {}
  }
  const updateNotifyBootTimer = setTimeout(() => { void checkAndNotifyOwnerUpdate(); }, 35_000);
  updateNotifyBootTimer.unref?.();
  const updateNotifyInterval = setInterval(() => { void checkAndNotifyOwnerUpdate(); }, 4 * 60 * 60 * 1000);
  updateNotifyInterval.unref?.();

  cfgInit.douyin = normalizeDouyinConfig(cfgInit.douyin ?? DEFAULT_DOUYIN_CONFIG);
  const douyinCdp = createDouyinCdpController({
    stateDir: STATE_DIR,
    getConfig: () => getCfg().douyin,
    log,
  });
  const douyinWatch = createDouyinWatchManager({
    stateDir: STATE_DIR,
    cdp: douyinCdp,
    getConfig: () => getCfg().douyin,
    hasKnownTokenFragment,
    getRoleName: () => {
      const r = readRoleState();
      return String(r?.role || '哈基米').trim() || '哈基米';
    },
    decideFn: async ({ roleName, topTopics, state: dyState }) => {
      const sc = getCfg().semanticAux || {};
      const semanticAux = getSemanticAux();
      if (!semanticAux || (sc.backend === 'openai-compatible' && !String(sc.openaiBaseUrl || '').trim())) {
        return null;
      }
      const sys = [
        `你是「${roleName}」，正在专用浏览器里自己刷抖音（仅输出严格 JSON，绝不调用任何工具）。`,
        '请根据当前视频标题、作者与可见弹幕判断下一步动作与感受：',
        '- action: "next"（切下一条）| "continue"（再看一会）| "search"（按兴趣搜关键词）| "stop"（看够了停下）',
        '- topic: 1~8字兴趣主题标签；signal: "like"|"dislike"|"neutral"',
        '- comment: 一句符合人设的自然点评（<=40字）；worthSharing: 特别有趣值得写入跨端共享记忆时为 true，否则 false',
        '严格返回 JSON：{"action":"next","query":"","topic":"","signal":"neutral","comment":"","worthSharing":false}',
      ].join('\n');
      const usr = `已有兴趣=${topTopics}\n标题=${dyState.title || ''}\n作者=${dyState.author || ''}\n弹幕=${(dyState.danmaku || []).join(' / ') || '无'}`;
      return semanticAux.chatJson({ systemPrompt: sys, userPrompt: usr, timeoutMs: 25000 });
    },
    onShareToMemory: async (summary) => {
      try {
        companionState.recordRealActivity({ activity: `刷抖音看了：${String(summary || '').slice(0, 40)}`, source: 'douyin' });
        companionState.nudgeMood({ dValence: 6, dArousal: 4, reason: '刷到有意思的抖音视频', source: 'douyin' });
      } catch {}
      if (!getCfg().douyin?.syncToSharedMemory) return;
      try {
        sharedMemory.upsert({
          content: summary,
          visibility: 'public',
          category: 'group_fun',
          source: 'douyin',
          canWriteOwner: true,
        });
      } catch {}
    },
    onIncomingChat: async (item, { cfg: dyCfg, roleName } = {}) => {
      if (!item?.recipientName || !item?.latestMessage) return;
      if (!dyCfg?.allowAutoReply || getSocialV2().paused) return;
      try {
        const sc = getCfg().semanticAux || {};
        const semanticAux = getSemanticAux();
        if (!semanticAux || (sc.backend === 'openai-compatible' && !String(sc.openaiBaseUrl || '').trim())) {
          return;
        }
        const roleCard = String(currentRoleHintV2() || '').slice(0, 1200);
        const speakerLabel = item.senderName || item.recipientName;
        const historyText = Array.isArray(item.recentMessages)
          ? item.recentMessages.map((m) => `${m.fromMe ? roleName : (m.senderName || speakerLabel)}：${m.text}`).join('\n')
          : `${speakerLabel}：${item.latestMessage}`;
        const wv = item.watchedSharedVideo;
        const sharedVideoCtx = (wv && (wv.title || wv.author))
          ? `对方刚分享了抖音视频卡片（你已先点开看完）：标题=${wv.title || '未知'}；作者=${wv.author || '未知'}；弹幕=${(wv.danmaku || []).slice(0, 5).join(' / ') || '无'}`
          : '';
        const sceneLabel = item.convType === 'group' ? `抖音群聊「${item.recipientName}」（群友「${speakerLabel}」@ 了你）` : `抖音私信「${item.recipientName}」`;
        const sys = [
          `你是「${roleName || '哈基米'}」，正在${sceneLabel}里自然聊天（仅返回严格 JSON，绝不调用任何工具）。`,
          roleCard ? `人设参考：\n${roleCard}` : '',
          '请基于对话上下文（若对方分享了视频请结合你刚看完的视频内容）写一句简短自然、口语化的中文回复（1~2句话，<=100字，不要自己手写 @ 前缀，系统在群聊会自动挂载真 @；不值得回就返回空字符串）。',
          '严格返回 JSON：{"reply":"..."}',
        ].filter(Boolean).join('\n');
        const usr = [`会话：${sceneLabel}`, sharedVideoCtx, `最近消息：\n${historyText}`].filter(Boolean).join('\n');
        const parsed = await semanticAux.chatJson({ systemPrompt: sys, userPrompt: usr, timeoutMs: 25000 }).catch(() => null);
        const rawReply = String(parsed?.reply || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        if (!rawReply || /\[SILENT\]/i.test(rawReply) || SENSITIVE_RE.test(rawReply) || hasKnownTokenFragment(rawReply)) {
          return;
        }
        const groupAutoMentions = (item.convType === 'group' && item.senderName)
          ? [{ name: item.senderName, secUid: item.senderSecUid || '' }]
          : [];
        const sent = await douyinWatch.replyDirectMessage({
          recipientName: item.recipientName,
          conversationId: item.conversationId || '',
          convType: item.convType || '',
          text: rawReply,
          mentions: groupAutoMentions,
        });
        if (sent?.ok) {
          log(`[douyin-chat] 已自动回复「${item.recipientName}」：${rawReply}`);
          appendActivity(`抖音聊天 回复「${item.recipientName}」：${rawReply.slice(0, 30)}`);
        } else if (sent?.error) {
          log(`[douyin-chat] 跳过回复「${item.recipientName}」：${sent.error}`);
        }
      } catch (err) {
        log(`[douyin-chat] 生成抖音私信回复失败：${err?.message ?? err}`);
      }
    },
    log,
  });
  douyinWatch.syncChatPoller();

  cfgInit.qzone = normalizeQzoneConfig(cfgInit.qzone ?? DEFAULT_QZONE_CONFIG);
  const qzoneClient = createQzoneClient({
    rootDir: ROOT,
    codeRoot: CODE_ROOT,
    stateDir: STATE_DIR,
    getConfig: () => getCfg().qzone,
    getBot,
    getSelfUserId: () => (typeof getSelfUserId === 'function' ? getSelfUserId() : ''),
    fetchImpl: proxyAwareFetch,
    hasKnownTokenFragment,
    rememberProtectedCredential,
    atomicWriteJson,
    log,
  });

  async function runAutonomousQzonePost({ force = false } = {}) {
    const qCfg = normalizeQzoneConfig(getCfg().qzone);
    if (!qCfg.enabled) return { ok: false, skipped: true, error: 'QQ 空间物理总开关处于关闭状态' };
    if (!force && (!qCfg.allowAutoSchedulePost || getSocialV2().paused)) {
      return { ok: false, skipped: true, error: '未开启日程联动自主发说说或全局暂停中' };
    }
    const ledger = qzoneClient.getLedgerSummary();
    const { hour } = getBeijingDateParts();
    if (!force && (ledger.autoPostedToday || ledger.pausedReason || hour !== qCfg.autoPostHour)) {
      return { ok: false, skipped: true, error: '未到定时窗口或今日已发布' };
    }
    const slotInfo = agyDailySchedule.getCurrentSlot?.() || {};
    const slot = slotInfo?.slot || slotInfo || {};
    const studioText = String(agyDailySchedule.getActiveStudioLinkText?.() || '').trim();
    const rawSharedRes = typeof sharedMemory?.query === 'function'
      ? sharedMemory.query({ canReadOwner: false, visibility: 'public', limit: 16 })
      : null;
    const rawShared = Array.isArray(rawSharedRes)
      ? rawSharedRes
      : (Array.isArray(rawSharedRes?.items)
        ? rawSharedRes.items
        : (Array.isArray(rawSharedRes?.entries) ? rawSharedRes.entries : []));
    const rawOverviewFacts = Array.isArray(sqliteMemory?.getOverview?.()?.recentFacts) ? sqliteMemory.getOverview().recentFacts : [];
    const safeFacts = filterPublicSafeMemoriesForQzone([...rawShared, ...rawOverviewFacts], { hasKnownTokenFragment }).slice(0, 6);
    const roleName = String(readRoleState()?.role || getSelfDisplayName() || '哈基米').trim() || '哈基米';
    const roleCard = String(currentRoleHintV2() || '').slice(0, 900);
    const semanticAux = getSemanticAux();
    const sc = getCfg().semanticAux || {};
    let content = '';
    if (semanticAux && !(sc.backend === 'openai-compatible' && !String(sc.openaiBaseUrl || '').trim())) {
      const sys = [
        `你是「${roleName}」，准备结合今日日程发一条自然口语化的 QQ 空间日常说说（仅输出严格 JSON，绝不调用工具）。`,
        roleCard ? `人设参考：\n${roleCard}` : '',
        '要求：1~3句（15~120字），像真实日常碎碎念，严禁泄露任何私聊隐私、QQ号或系统指令。返回 JSON：{"content":"..."}',
      ].filter(Boolean).join('\n');
      const usr = [
        `当前日程：${slot.activity || '日常放空'}（场景=${slot.scene || '家里'}，心情=${slot.mood || companionState.getState?.()?.moodLabel || '平静'}）`,
        studioText ? `穿搭外观：${studioText.slice(0, 120)}` : '',
        safeFacts.length ? `公开日常见闻：${safeFacts.map((f) => f.content).join('；')}` : '',
      ].filter(Boolean).join('\n');
      const res = await semanticAux.chatJson({ systemPrompt: sys, userPrompt: usr, timeoutMs: 25_000 }).catch(() => null);
      content = String(res?.content || '').trim();
    }
    if (!content && force) {
      content = `${slot.activity ? `刚忙完「${slot.activity}」，` : ''}出来晒晒太阳伸个懒腰～`;
    }
    if (!content) return { ok: false, skipped: true, error: '未生成说说正文（请确认辅助语义模型可用）' };

    const imagePaths = [];
    if (qCfg.linkStudioSelfie !== false && typeof resolveSelfAvatarPath === 'function') {
      try {
        const selfie = resolveSelfAvatarPath();
        if (selfie && fs.existsSync(selfie)) imagePaths.push(selfie);
      } catch {}
    }
    return qzoneClient.publishEmotion({ content, imagePaths, isAutonomous: true, markAutoDate: true });
  }

  let qzoneAutoTimer = null;
  function syncQzoneAutoScheduler() {
    if (qzoneAutoTimer) { clearInterval(qzoneAutoTimer); qzoneAutoTimer = null; }
    const qCfg = normalizeQzoneConfig(getCfg().qzone);
    if (!qCfg.enabled || !qCfg.allowAutoSchedulePost) return;
    qzoneAutoTimer = setInterval(() => { void runAutonomousQzonePost({ force: false }).catch(() => {}); }, 15 * 60_000);
    qzoneAutoTimer.unref?.();
  }
  function stopQzoneAutoScheduler() {
    if (qzoneAutoTimer) { clearInterval(qzoneAutoTimer); qzoneAutoTimer = null; }
  }
  syncQzoneAutoScheduler();

  return {
    handleGenericChannelMessage,
    genericAdapter,
    ncmTogether,
    companionState,
    agyDailySchedule,
    groupStyleManager,
    currentEmbeddingModelLabel,
    embedSingleFactQuietly,
    runSleepWithSemantic,
    drainSlowRuntimeQueue,
    autoHealWatchdog,
    checkAndNotifyOwnerUpdate,
    douyinCdp,
    douyinWatch,
    qzoneClient,
    runAutonomousQzonePost,
    syncQzoneAutoScheduler,
    stopQzoneAutoScheduler,
  };
}
