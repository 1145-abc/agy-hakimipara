import path from 'node:path';
import crypto from 'node:crypto';
import { unwrap, createTurnCollector } from '../turn-collector.js';
import { DEFAULT_AGY_MODEL } from '../agy-client.js';
import { GOOGLE_OFFICIAL_PRICE_TABLE, normalizeUsage, priceUsage, resolvePriceTable } from '../model-prices.js';
import { createTokenLedger } from '../token-ledger.js';
import { parsePlatformKey, resolveLegacyBareKey } from '../platform-key.js';

export function createTokenAndModeLifecycle({
  STATE_DIR,
  TOKEN_USAGE_FILE,
  TURN_BUSY_LEASE_MS,
  RESTORED_TURN_GRACE_MS,
  DSH_CONTROL_TIMEOUT_MS,
  getCfg,
  getState,
  getApi,
  getIsAgyBackend,
  reverse,
  learnerSessions,
  getSlangLearnerSessionId,
  runtimeDb,
  collectors,
  v2TurnStartAt,
  turnLeaseNoted,
  toolCallNames,
  pendingWakeKeys,
  pendingWakeLeaseTimers,
  getModelAppliedSessions,
  sendToolSucceededSessions,
  pendingSendToolCalls,
  getLastSendFailed,
  activeWaits,
  slangSubmitTimes,
  feedbackTimes,
  turnNoticeTimes,
  wakeConfigMissCount,
  wakeConfigUpdatedKeys,
  markReadCalledKeys,
  getPending,
  slangWindows,
  getQqEntityIds,
  getWechatEntityIds,
  getSocial,
  getSocialV2,
  getDshReady,
  setDshReady,
  getCurrentMode,
  setCurrentMode,
  setModeKnown,
  getClosedAgentPreset,
  setClosedAgentPreset,
  getDshPresetIds,
  setDshPresetIds,
  getDshDefaultPreset,
  setDshDefaultPreset,
  settingFromDshNamespace,
  normalizeModeInput,
  normalizeOwnerQQ,
  isOwnerQqSessionKey,
  isOwnerChatSessionKey = isOwnerQqSessionKey,
  resolveOwnerWechatUid = () => '',
  allowed,
  readJsonSafe,
  withTimeout,
  forgetDeliveryCursor,
  cancelPendingEntry,
  clearSocialV2Timers,
  cancelSocialTimers,
  rememberAgentToken,
  saveState,
  saveSocialV2State,
  sendToQQ,
  deliverPrompt,
  setupSleepTimerV2,
  syncProactiveTimersV2,
  triggerOwnerStartupProactiveCheckV2,
  maybeQueueSlangExtraction,
  cleanupSocialForModeChange,
  clearAllSocialV2Timers,
  drainAllPromptQueues,
  replayDeferredDeliveries,
  onForgetConversation,
  stopSessionWorkFn,
  log,
}) {
  const cfgInit = getCfg();
  const priceTable = resolvePriceTable(cfgInit.pricing, getIsAgyBackend() ? GOOGLE_OFFICIAL_PRICE_TABLE : undefined);
  const tokenLedger = createTokenLedger({
    file: TOKEN_USAGE_FILE,
    log: (...args) => log(...args),
    priceTable,
    resolveKey: (sessionId) => reverse.get(sessionId)
      ?? (String(sessionId || '').startsWith('bili-') || String(sessionId || '').startsWith('ext:')
        ? String(sessionId)
        : (learnerSessions.has(sessionId) || (getSlangLearnerSessionId() && sessionId === getSlangLearnerSessionId())
            ? 'internal:黑话学习'
            : undefined)),
  });

  const sessionModels = new Map();
  const nominalModel = () => {
    const cfg = getCfg();
    if (getIsAgyBackend()) {
      const liveDefault = getApi()?.getLiveStatus?.()?.defaultModel;
      return liveDefault || cfg.agy?.model || DEFAULT_AGY_MODEL;
    }
    return cfg.dsh?.model || 'deepseek-flash';
  };

  try {
    const curBill = runtimeDb?.queryDailyBill?.({ days: 365 });
    if (curBill && (Number(curBill.totals?.turns) || 0) === 0) {
      const samples = tokenLedger.recent(500);
      for (const s of samples) {
        runtimeDb.recordTokenTurn({
          sessionKey: String(s.key || s.sessionId || 'unknown'),
          model: String(s.model || nominalModel() || 'unknown'),
          turns: 1,
          inputTokens: Number(s.cacheMiss) || 0,
          cacheReadTokens: Number(s.cacheHit) || 0,
          cacheWriteTokens: Number(s.cacheWrite) || 0,
          outputTokens: Number(s.output) || 0,
          reasoningTokens: Number(s.reasoning) || 0,
          estimatedCost: Number(s.cost) || 0,
          at: Number(s.time) || Date.now(),
        });
      }
    }
  } catch {}

  function rememberModel(sessionId, selection) {
    const model = selection?.model;
    if (typeof model === 'string' && model) {
      sessionModels.set(sessionId, { model, provider: selection?.provider });
    }
  }

  function recordSessionUsage(sessionId, event) {
    try {
      if (event?.type === 'model/selection') rememberModel(sessionId, event.data);
      const known = sessionModels.get(sessionId);
      const effectiveModel = event?.data?.usage?.model ?? known?.model;
      tokenLedger.ingestEvent({
        sessionId,
        event,
        model: effectiveModel,
        provider: event?.data?.provider ?? known?.provider,
      });
      if (event?.type === 'assistant/message' && event?.data?.usage && runtimeDb) {
        const u = event.data.usage;
        const buckets = normalizeUsage({
          inputTokens: Number(u.inputTokens ?? u.input_tokens ?? 0) || 0,
          cacheReadTokens: Number(u.cacheReadTokens ?? u.cache_read_tokens ?? 0) || 0,
          cacheWriteTokens: Number(u.cacheWriteTokens ?? u.cache_write_tokens ?? 0) || 0,
          outputTokens: Number(u.outputTokens ?? u.output_tokens ?? 0) || 0,
          reasoningTokens: Number(u.reasoningTokens ?? u.thinking_tokens ?? 0) || 0,
        });
        if (buckets.cacheMiss || buckets.cacheHit || buckets.cacheWrite || buckets.output || buckets.reasoning) {
          const resolvedKey = reverse.get(sessionId) || String(sessionId || 'unknown');
          const modLabel = String(effectiveModel || nominalModel() || 'unknown');
          const nowAt = Date.now();
          const priced = priceUsage(buckets, { model: modLabel, at: nowAt, table: priceTable });
          runtimeDb.recordTokenTurn({
            sessionKey: resolvedKey,
            model: modLabel,
            turns: 1,
            inputTokens: buckets.cacheMiss,
            cacheReadTokens: buckets.cacheHit,
            cacheWriteTokens: buckets.cacheWrite,
            outputTokens: buckets.output,
            reasoningTokens: buckets.reasoning,
            estimatedCost: Number(priced?.cost?.total) || 0,
            at: nowAt,
          });
        }
      }
    } catch (error) {
      log('token 账本：摄入事件失败', error?.message ?? error);
    }
  }

  function rebuildInFlightCollector(sessionId, records) {
    if (!Array.isArray(records) || !records.length) return;
    const eventOf = (entry) => (entry?.type === 'event' ? entry.event : entry);
    const open = new Set();
    for (const entry of records) {
      const event = eventOf(entry);
      if (event?.type === 'turn/start') open.add(event.data?.turn);
      else if (event?.type === 'turn/end') open.delete(event.data?.turn);
    }
    if (!open.size) return;
    const collector = createTurnCollector();
    let restored = 0;
    for (const entry of records) {
      const event = eventOf(entry);
      if (event?.type !== 'turn/start' && event?.type !== 'assistant/message') continue;
      if (!open.has(event.data?.turn)) continue;
      collector.push(event);
      restored += 1;
    }
    if (!restored) return;
    collectors.set(sessionId, collector);
    if (!v2TurnStartAt.has(sessionId)) {
      v2TurnStartAt.set(sessionId, Date.now() - (TURN_BUSY_LEASE_MS - RESTORED_TURN_GRACE_MS));
    }
    log(`重连后恢复了进行中的回合（${sessionId}，turn ${[...open].join(',')}）`);
  }

  function recordSessionSnapshot(sessionId, snapshot) {
    try {
      if (!snapshot) return;
      const cfg = getCfg();
      const selection = snapshot.projections?.values?.modelSelection;
      rememberModel(sessionId, selection?.lastUsed ?? selection?.pending ?? null);
      const known = sessionModels.get(sessionId);
      tokenLedger.ingestBaseline({
        sessionId,
        projection: snapshot.projections,
        at: Date.now(),
        model: known?.model ?? nominalModel(),
        provider: known?.provider ?? cfg.dsh?.provider,
      });
      tokenLedger.ingestSnapshotRecords({ sessionId, records: snapshot.records });
      rebuildInFlightCollector(sessionId, snapshot.records);
    } catch (error) {
      log('token 账本：处理会话快照失败', error?.message ?? error);
    }
  }

  function armPendingWakeLease(key) {
    const old = pendingWakeLeaseTimers.get(key);
    if (old) clearTimeout(old);
    const cfg = getCfg();
    const leaseMs = Math.min(
      TURN_BUSY_LEASE_MS,
      Math.max(120_000, (Number(cfg.agy?.turnTimeoutMs) || 600_000) + 90_000),
    );
    const timer = setTimeout(() => {
      pendingWakeKeys.delete(key);
      pendingWakeLeaseTimers.delete(key);
    }, leaseMs);
    timer.unref?.();
    pendingWakeLeaseTimers.set(key, timer);
  }

  function disarmPendingWakeLease(key) {
    const old = pendingWakeLeaseTimers.get(key);
    if (old) clearTimeout(old);
    pendingWakeLeaseTimers.delete(key);
  }

  function clearAllPendingWakeLeases() {
    for (const t of pendingWakeLeaseTimers.values()) clearTimeout(t);
    pendingWakeLeaseTimers.clear();
  }

  let dshCheckStarted = false;
  let lastMode = getCurrentMode();
  const queued = new Map();
  const queuedHintAt = new Map();
  const QUEUE_MAX = 50;
  const QUEUE_HINT_COOLDOWN_MS = 30_000;
  const queueRetries = new Map();

  const sendQueueHintOnce = async (key) => {
    const now = Date.now();
    if ((queuedHintAt.get(key) ?? 0) + QUEUE_HINT_COOLDOWN_MS < now) {
      queuedHintAt.set(key, now);
      await sendToQQ(key, '⏳ 系统服务重启中，消息已排队，恢复后自动处理。');
    }
  };

  let flushingQueue = false;
  let flushQueueAgain = false;

  const enqueueForRetry = (key, promptText, opts = {}) => {
    const items = queued.get(key) ?? [];
    if (!items.some((it) => it.promptText === promptText)) {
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
    }
    queueRetries.delete(key);
    setTimeout(() => { void flushQueue(); }, 3000);
  };

  async function refreshMode({ requireOnline = false } = {}) {
    const cfg = getCfg();
    const api = getApi();
    try {
      const s = unwrap(await api.settings.describe({}), 'settings.describe');
      const presetNs = s.namespaces.find((n) => n.ns === 'agent-presets');
      const defaultPreset = settingFromDshNamespace(presetNs, 'default');
      if (typeof defaultPreset === 'string' && defaultPreset) {
        setDshDefaultPreset(defaultPreset);
      }
      const ns = s.namespaces.find((n) => n.ns === 'qq-mode');
      const fromDsh = normalizeModeInput(settingFromDshNamespace(ns, 'mode'));
      if (fromDsh) {
        setCurrentMode(fromDsh);
        const rawOwnerValue = settingFromDshNamespace(ns, 'ownerQQ');
        if (rawOwnerValue !== undefined) {
          const rawOwner = String(rawOwnerValue ?? '').trim();
          if (rawOwner) {
            try {
              cfg.ownerQQ = normalizeOwnerQQ(rawOwner);
            } catch (error) {
              log(`DSH settings ownerQQ 无效，已忽略: ${error?.message ?? error}`);
            }
          }
        }
        const localPreset = readJsonSafe(path.join(STATE_DIR, 'mode.json'), null);
        if (typeof localPreset?.closedAgentPreset === 'string') {
          setClosedAgentPreset(localPreset.closedAgentPreset);
        }
        setModeKnown(true);
        return;
      }
    } catch (error) {
      if (requireOnline) throw error;
    }
    const local = readJsonSafe(path.join(STATE_DIR, 'mode.json'), null);
    const fromLocal = local ? normalizeModeInput(local.mode) : null;
    if (fromLocal) setCurrentMode(fromLocal);
    if (typeof local?.closedAgentPreset === 'string' && local.closedAgentPreset) {
      setClosedAgentPreset(local.closedAgentPreset);
    }
    setModeKnown(true);
  }

  async function refreshPresetList({ requireOnline = false } = {}) {
    const api = getApi();
    try {
      const { presets: list } = unwrap(await api.agentPresets.list({}), 'agentPresets.list');
      if (requireOnline && list.length === 0) throw new Error('DSH preset 清单为空，暂不恢复会话');
      setDshPresetIds(list.map((p) => String(p.id)));
      if (!getDshDefaultPreset()) {
        const marked = list.find((p) => p.isDefault === true);
        if (marked) setDshDefaultPreset(String(marked.id));
      }
    } catch (error) {
      if (requireOnline) throw error;
      log(`获取 DSH preset 列表失败：${error?.message ?? error}（会话将按配置的 preset 尝试创建）`);
    }
  }

  function modeAllowed(key, kind, id, cfg, mode, platform = '') {
    if (mode === 'closed-agent') {
      const checkFn = typeof isOwnerChatSessionKey === 'function' ? isOwnerChatSessionKey : isOwnerQqSessionKey;
      return Boolean(checkFn?.(key));
    }
    const parsed = parsePlatformKey(key);
    const effPlat = platform || parsed?.platform || '';
    return allowed(kind, id, cfg, effPlat);
  }

  function resolvePresetName(name, { strict = false } = {}) {
    const dshPresetIds = getDshPresetIds();
    const dshDefaultPreset = getDshDefaultPreset();
    const wanted = String(name ?? '').trim();
    if (!wanted) return strict ? '' : (dshDefaultPreset || '');
    if (dshPresetIds.length === 0) return strict ? '' : wanted;
    if (dshPresetIds.includes(wanted)) return wanted;
    log(`⚠️ preset "${wanted}" 不在 DSH 可用清单（${dshPresetIds.join(', ')}）中`);
    if (strict) {
      log(`⛔ 群聊/仿真会话缺少 preset "${wanted}"，拒绝回退到 DSH 默认 preset（会把本地工具暴露给 QQ 群）；请运行 node scripts/setup-dsh.mjs 并重启 DSH`);
      return '';
    }
    return dshDefaultPreset || '';
  }

  function modePreset(key, mode, cfg) {
    if (mode === 'closed-agent') {
      const chosen = resolvePresetName(getClosedAgentPreset());
      if (!chosen) log('⚠️ 无法确定 closed-agent 的 preset（DSH preset 清单未知），将按 DSH 默认 preset 建会话');
      return chosen || undefined;
    }
    const wanted = mode === 'reserved2' ? (cfg.socialV2?.agentPreset || cfg.agentPreset) : cfg.agentPreset;
    return resolvePresetName(wanted, { strict: true }) || undefined;
  }

  function isSessionAllowedInCurrentMode(key) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const parsed = parsePlatformKey(key);
    if (!parsed) return false;
    if (!parsed.explicit) {
      const qqIds = getQqEntityIds();
      const wxIds = getWechatEntityIds();
      const res = resolveLegacyBareKey(key, {
        qqGroups: qqIds.groups,
        qqFriends: qqIds.friends,
        wechatGroups: wxIds.groups,
        wechatFriends: wxIds.friends,
      });
      if (res.status === 'ambiguous') return false;
      return modeAllowed(key, parsed.kind, parsed.id, cfg, currentMode, res.platform || '');
    }
    return modeAllowed(key, parsed.kind, parsed.id, cfg, currentMode, parsed.platform);
  }

  function sessionPolicy(key) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const ownerSig = currentMode === 'closed-agent'
      ? `${cfg.ownerQQ ?? ''}|${(typeof resolveOwnerWechatUid === 'function' ? resolveOwnerWechatUid() : '') || cfg.wechat?.ownerWechatId || ''}`
      : null;
    return JSON.stringify([currentMode, modePreset(key, currentMode, cfg) ?? '', ownerSig]);
  }

  function isCurrentSession(key, sessionId) {
    const state = getState();
    return isSessionAllowedInCurrentMode(key) && state.sessions[key] === sessionId
      && state.sessionPolicies[key] === sessionPolicy(key);
  }

  function stopRetiredSessionWork(sessionId, key = '') {
    const api = getApi();
    void (async () => {
      try { await withTimeout(stopSessionWorkFn(sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
      catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；本地映射已撤销，请在推理引擎检查旧任务`); }
      try { await withTimeout(api.workspace.archiveSession({ sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); }
      catch (error) { log(`归档失效会话失败 ${key}: ${error?.message ?? error}`); }
    })();
  }

  function forgetConversationCaches(key) {
    getLastSendFailed().delete(key);
    activeWaits.delete(key);
    queuedHintAt.delete(key);
    slangSubmitTimes.delete(key);
    feedbackTimes.delete(key);
    turnNoticeTimes.delete(key);
    wakeConfigMissCount.delete(key);
    wakeConfigUpdatedKeys.delete(key);
    markReadCalledKeys.delete(key);
    onForgetConversation?.(key);
  }

  function retireSession(key) {
    const state = getState();
    const api = getApi();
    const social = getSocial();
    const socialV2 = getSocialV2();
    const sessionId = state.sessions[key];
    delete state.sessions[key];
    delete state.sessionPolicies[key];
    forgetConversationCaches(key);
    if (!sessionId) return;
    reverse.delete(sessionId);
    forgetDeliveryCursor(sessionId);
    collectors.delete(sessionId);
    sessionModels.delete(sessionId);
    getModelAppliedSessions().delete(sessionId);
    sendToolSucceededSessions.delete(sessionId);
    pendingSendToolCalls.delete(sessionId);
    v2TurnStartAt.delete(sessionId);
    turnLeaseNoted.delete(sessionId);
    toolCallNames.delete(sessionId);
    social?.silentTurns?.delete(sessionId);
    social?.exitingSessions?.delete(sessionId);
    api.events.forget?.(sessionId);
    const pending = getPending();
    const entry = pending.get(key);
    if (entry) {
      clearTimeout(entry.timer);
      void cancelPendingEntry(entry).catch(() => {});
    }
    pending.delete(key);
    clearSocialV2Timers(key);
    cancelSocialTimers(key);
    disarmPendingWakeLease(key);
    pendingWakeKeys.delete(key);
    const st = socialV2.conversations.get(key);
    if (st) {
      st.agentToken = crypto.randomBytes(24).toString('hex');
      rememberAgentToken(key, st.agentToken);
      st.bootstrapSent = false;
      st.modelSeenSeqs = new Set();
    }
    saveState();
    saveSocialV2State();
    stopRetiredSessionWork(sessionId, key);
    log(`会话权限已变化，停用旧映射 ${key} -> ${sessionId}`);
  }

  function reconcileSessionPolicies() {
    if (getDshPresetIds().length === 0) return;
    const state = getState();
    for (const [key, sessionId] of Object.entries(state.sessions)) {
      if (!isCurrentSession(key, sessionId)) retireSession(key);
    }
  }

  const flushQueue = async () => {
    if (flushingQueue) { flushQueueAgain = true; return; }
    flushingQueue = true;
    try {
      const cfg = getCfg();
      const entries = [...queued.entries()];
      queued.clear();
      for (const [key, items] of entries) {
        let sent = 0;
        let failed = 0;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          try {
            const partsFlush = parsePlatformKey(key);
            if (!partsFlush) continue;
            const kind = partsFlush.kind;
            const id = Number(partsFlush.id);
            const currentMode = getCurrentMode();
            if (!modeAllowed(key, kind, id, cfg, currentMode, partsFlush.platform)) {
              log(`补投跳过未授权会话 ${key}（当前模式 ${currentMode}）`);
              continue;
            }
            const result = await deliverPrompt(key, item.promptText, {
              farewell: item.farewell,
              silent: item.silent,
              media: item.media ?? [],
              wakeReason: item.wakeReason,
              promptPreview: item.promptPreview || '',
              ...(item.eventId ? { eventId: item.eventId } : {}),
              ...(item.userText !== undefined ? { userText: item.userText } : {}),
              ...(item.selfUserId ? { selfUserId: item.selfUserId } : {}),
            });
            if (!result.ok) {
              log(`补投失败 ${key}: ${result.error || '未知错误'}`);
              failed += 1;
              const rest = items.slice(i);
              const existing = queued.get(key) ?? [];
              queued.set(key, rest.concat(existing));
              break;
            }
            queueRetries.delete(key);
            sent += 1;
          } catch (error) {
            log(`补投异常 ${key}: ${error?.message ?? error}`);
            failed += 1;
            const rest = items.slice(i);
            const existing = queued.get(key) ?? [];
            queued.set(key, rest.concat(existing));
            break;
          }
        }
        log(`已补投 ${key}: 成功 ${sent} 条，失败 ${failed} 条`);
        if (failed > 0) {
          const retries = (queueRetries.get(key) ?? 0) + 1;
          queueRetries.set(key, retries);
          if (retries > 5) {
            log(`补投持续失败，暂停快速重试，队列保留 (${key})，60 秒后恢复一次`);
            setTimeout(() => {
              queueRetries.delete(key);
              void flushQueue();
            }, 60000);
          } else {
            const delay = Math.min(3000 * Math.pow(2, retries - 1), 60000);
            setTimeout(() => { void flushQueue(); }, delay);
          }
        }
      }
    } finally {
      flushingQueue = false;
      if (flushQueueAgain) {
        flushQueueAgain = false;
        if (queued.size > 0) setTimeout(() => { void flushQueue(); }, 200);
      }
    }
  };

  const rediscoverDshBase = async () => false;
  const isAgyEngineReady = (live) => {
    if (!live) return false;
    const m = live.backendMode || 'auto';
    if (m === 'openai-compat') return Boolean(live.externalApi?.openaiReady);
    if (m === 'gemini-api') return Boolean(live.externalApi?.geminiReady);
    if (m === 'client-ls') return Boolean(live.clientLsConnected || live.externalApi?.fallbackReady);
    if (m === 'agy-cli') return Boolean(live.binaryExists || live.externalApi?.fallbackReady);
    return Boolean(live.clientLsConnected || live.binaryExists || live.externalApi?.fallbackReady);
  };

  let dshCheckBusy = false;
  const runCheckDshOnce = async () => {
    const cfg = getCfg();
    const api = getApi();
    const isAgyBackend = getIsAgyBackend();
    const socialV2 = getSocialV2();
    let ok = false;
    let agyLive = null;
    if (isAgyBackend) {
      try { await api.refreshClientLsStatus?.({ force: false }); } catch {}
      agyLive = api.getLiveStatus?.() ?? null;
      ok = isAgyEngineReady(agyLive);
    } else {
      try {
        await api.settings.describe({});
        ok = true;
      } catch {}
      if (!ok && await rediscoverDshBase()) {
        try {
          await api.settings.describe({});
          ok = true;
        } catch {}
      }
    }
    if (ok) {
      await refreshMode();
      if (!getDshReady() || getDshPresetIds().length === 0) {
        try { await refreshPresetList(); } catch {}
      }
      reconcileSessionPolicies();
      const currentMode = getCurrentMode();
      if (!getDshReady()) {
        setDshReady(true);
        lastMode = currentMode;
        if (isAgyBackend) {
          const engDesc = agyLive?.backend === 'openai-compat'
            ? `OpenAI 兼容 API (${agyLive.externalApi?.openaiBaseUrl || '自定义端点'})`
            : (agyLive?.backend === 'gemini-api'
                ? 'Google Gemini 官方 API'
                : (agyLive?.backend === 'client-ls'
                    ? `客户端内置引擎 (${agyLive.clientLsAddress || '本地连接'})`
                    : 'AGY CLI'));
          const effMod = agyLive?.defaultModel || cfg.agy.model;
          log(`推理后端已就绪（引擎: ${engDesc}，模型: ${effMod}，思考强度: ${cfg.agy.effort}，模式: ${currentMode}）`);
        } else {
          log(`DSH 已就绪（模式: ${currentMode}）`);
        }
        if (currentMode === 'reserved2') {
          for (const key of socialV2.conversations.keys()) {
            setupSleepTimerV2(key);
          }
          syncProactiveTimersV2();
          triggerOwnerStartupProactiveCheckV2('dsh_ready');
          log('桥接模式已确定为 reserved2，恢复有限睡眠定时器');
        }
        try { await flushQueue(); } catch (error) { log('补投队列异常:', error?.message ?? error); }
        for (const key of [...slangWindows.keys()]) maybeQueueSlangExtraction(key);
      } else if (currentMode !== lastMode) {
        if (lastMode === 'reserved' && currentMode !== 'reserved') {
          cleanupSocialForModeChange();
          log('桥接模式已离开一代仿真模式，清理社交状态');
        }
        if (lastMode === 'reserved2' && currentMode !== 'reserved2') {
          clearAllSocialV2Timers();
          drainAllPromptQueues('模式切换，已取消排队中的投递');
          log('桥接模式已离开二代仿真模式，清理 reserved2 定时器与排队投递');
        }
        if (currentMode === 'reserved2' && lastMode !== 'reserved2') {
          for (const key of socialV2.conversations.keys()) {
            setupSleepTimerV2(key);
          }
          syncProactiveTimersV2();
          log('桥接模式已进入二代仿真模式，重建有限睡眠定时器');
        }
        log(`桥接模式已切换为: ${currentMode}`);
        lastMode = currentMode;
      }
      void replayDeferredDeliveries();
    } else if (getDshReady()) {
      setDshReady(false);
      if (isAgyBackend) {
        log('⚠️ 推理引擎暂不可用（请保持反重力客户端开启、配置 agy CLI 或配置 OpenAI 兼容 / Google Gemini API），QQ 消息将入队等待');
      } else {
        log('⚠️ DSH 不可用（重启中？），QQ 消息将入队等待');
      }
    }
  };

  const checkDsh = async () => {
    if (dshCheckBusy) return;
    dshCheckBusy = true;
    try {
      await runCheckDshOnce();
    } finally {
      dshCheckBusy = false;
    }
  };

  function startDshWatch() {
    if (dshCheckStarted) return;
    dshCheckStarted = true;
    void checkDsh().catch(() => {});
    const timer = setInterval(() => {
      void checkDsh().catch(() => {});
    }, 5000);
    timer.unref?.();
  }

  return {
    priceTable,
    tokenLedger,
    sessionModels,
    nominalModel,
    rememberModel,
    recordSessionUsage,
    recordSessionSnapshot,
    rebuildInFlightCollector,
    armPendingWakeLease,
    disarmPendingWakeLease,
    clearAllPendingWakeLeases,
    queued,
    queuedHintAt,
    QUEUE_MAX,
    getLastMode: () => lastMode,
    setLastMode: (v) => { lastMode = v; },
    sendQueueHintOnce,
    enqueueForRetry,
    refreshMode,
    refreshPresetList,
    modeAllowed,
    resolvePresetName,
    modePreset,
    isSessionAllowedInCurrentMode,
    sessionPolicy,
    isCurrentSession,
    stopRetiredSessionWork,
    forgetConversationCaches,
    retireSession,
    reconcileSessionPolicies,
    flushQueue,
    isAgyEngineReady,
    checkDsh,
    runCheckDshOnce,
    startDshWatch,
  };
}
