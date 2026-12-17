import { createDomainContextFacade } from './domain-context-facade.js';
import { createRoleCoCreateLlmRunner } from '../role-cocreate-and-share.js';
import { assembleConsoleTemplate } from '../console-template-assembler.js';
import { readConsoleHtmlCached } from '../console-template-assembler.js';
import { isAllowedDockerBridgeHostHeader, isWhaleProtocolPath } from '../whale-wechat-adapter.js';
import { syncLiveFfmpegPathFromDisk } from '../voice-core.js';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const STATIC_ASSET_GZIP_CACHE = new Map();
const MAX_STATIC_GZIP_ENTRIES = 64;
const STATIC_ASSET_STAT_TTL_MS = 1500;

export function negotiateGzipPayload(req, rawPayload, minBytes = 1024) {
  const buf = Buffer.isBuffer(rawPayload) ? rawPayload : Buffer.from(String(rawPayload ?? ''), 'utf8');
  const acceptEnc = String(req?.headers?.['accept-encoding'] || '');
  if (buf.length < minBytes || !/\bgzip\b/i.test(acceptEnc)) {
    return { body: buf, gzipped: false };
  }
  return { body: zlib.gzipSync(buf, { level: 1 }), gzipped: true };
}

export function negotiateGzipPayloadAsync(req, rawPayload, minBytes = 1024) {
  const buf = Buffer.isBuffer(rawPayload) ? rawPayload : Buffer.from(String(rawPayload ?? ''), 'utf8');
  const acceptEnc = String(req?.headers?.['accept-encoding'] || '');
  if (buf.length < minBytes || !/\bgzip\b/i.test(acceptEnc)) {
    return Promise.resolve({ body: buf, gzipped: false });
  }
  return new Promise((resolve) => {
    zlib.gzip(buf, { level: 1 }, (err, compressed) => {
      if (err || !compressed) resolve({ body: buf, gzipped: false });
      else resolve({ body: compressed, gzipped: true });
    });
  });
}

export function readStaticAssetWithGzipCache(absPath, { nowMs = Date.now(), statTtlMs = STATIC_ASSET_STAT_TTL_MS } = {}) {
  const cached = STATIC_ASSET_GZIP_CACHE.get(absPath);
  if (cached && statTtlMs > 0 && (nowMs - cached.checkedAt) < statTtlMs) {
    return cached;
  }
  const st = fs.statSync(absPath);
  const sig = st.mtimeMs + ':' + st.size;
  if (cached && cached.sig === sig) {
    cached.checkedAt = nowMs;
    return cached;
  }
  const raw = fs.readFileSync(absPath);
  const gz = raw.length >= 1024 ? zlib.gzipSync(raw, { level: 6 }) : null;
  const entry = { sig, raw, gz, checkedAt: nowMs };
  if (STATIC_ASSET_GZIP_CACHE.size >= MAX_STATIC_GZIP_ENTRIES) {
    const oldest = STATIC_ASSET_GZIP_CACHE.keys().next().value;
    if (oldest) STATIC_ASSET_GZIP_CACHE.delete(oldest);
  }
  STATIC_ASSET_GZIP_CACHE.set(absPath, entry);
  return entry;
}

export function startConsoleServerRuntime(deps) {
  const {
    PLUGIN_VERSION,
    ROOT,
    CODE_ROOT,
    STATE_DIR,
    USER_STICKERS_DIR,
    BUILTIN_STICKERS_DIR,
    ACTIVE_WAIT_LEASE_MS,
    ACTIVITY_LOG,
    CONVERSATION_TOKENS,
    DSH_CONTROL_TIMEOUT_MS,
    FEEDBACK_FILE,
    KNOWN_AGENT_TOKENS,
    MAX_MEDIA_COUNT,
    MAX_MEDIA_PIXELS,
    PRESET_BACKUP_DIR,
    PRESET_NAMES,
    ROLE_CONTENT_MAX_BYTES,
    ROLE_NAME_MAX,
    ROLE_SNAPSHOTS_DIR,
    SOCIAL_V2_FILE,
    TOOL_LOG_FILE,
    VALID_MODES,
    VoiceRateLimitError,
    WAKE_TRIGGER_KEYS,
    EDGE_TTS_VOICES,
    DOUBAO_TTS_VOICES,
    GOOGLECLOUD_TTS_VOICES,
    DEFAULT_TTS_CONFIG,
    SENSITIVE_RE,
    port,
    tokenEq,
    agentTokenOk,
    desktopOwnerToken,
    getConsoleToken,
    setConsoleToken,
    hasActiveNonOwnerCatTurn,
    resolveSessionDisplayMeta,
    buildLiveSessionDisplayPayload,
    adminOnlyV2Paths,
    tokenlessAgentAllowedPrefixes,
    isBlockedAvatarUid,
    guardResponseAlive,
    markConnectionClose,
    probeExistingBridgePort,
    fetchImpl,
    proxyAwareFetch,
    createBridgeRouter,
    handleConsoleDoctorRoutes,
    evaluateScopedMcpAccess,
    probeFfmpegExecutable,
    renderConsoleAuthHtml,
    getConsoleAssetVer,
    isVirtualSystemFriend,
    getCfg,
    getState,
    setState,
    getStateWritable,
    getStateDirHardened,
    setStateDirHardened,
    getApi,
    getIsAgyBackend,
    getBot,
    getWechatBot,
    getWechatLauncher,
    wechatHealth,
    onebotHealth,
    getDshReady,
    setDshReady,
    getCurrentMode,
    setCurrentMode,
    getLastMode,
    setLastMode,
    getClosedAgentPreset,
    setClosedAgentPreset,
    getSessionEpoch,
    setSessionEpoch,
    getModelSelectionEpoch,
    setModelSelectionEpoch,
    getRoleInjectMaxChars,
    setRoleInjectMaxChars,
    getSelfDisplayName,
    setSelfDisplayName,
    getSelfNickname,
    setSelfNickname,
    getSelfUserId,
    setSelfUserId,
    getStickerEntries,
    setStickerEntries,
    getStickerStoreWritable,
    setStickerStoreWritable,
    getStickerSyncedAt,
    setStickerSyncedAt,
    getSlangEntries,
    setSlangEntries,
    getSlangStoreWritable,
    setSlangStoreWritable,
    getInitialPromptsWritable,
    setInitialPromptsWritable,
    getPending,
    setPending,
    setConsoleServerRef,
    social,
    socialV2,
    biliRuntime,
    activeWaits,
    sessionTransportMap,
    qqEntityIds,
    wechatEntityIds,
    collectors,
    feedbackTimes,
    forwardMediaRefs,
    initialPrompts,
    markReadCalledKeys,
    memContactsCache,
    messageMediaStore,
    modelAppliedSessions,
    pendingCarryoverReasons,
    pendingSendToolCalls,
    pendingWakeKeys,
    activeTurnReadOnlyLeases,
    queued,
    queuedHintAt,
    reverse,
    seenForwardIds,
    sendToolSucceededSessions,
    sessionModels,
    sessionPromises,
    slangExtractionCooldowns,
    slangResearchingIds,
    slangSubmitTimes,
    slangWindows,
    toolCallNames,
    turnLeaseNoted,
    v2TurnStartAt,
    wakeConfigMissCount,
    wakeConfigUpdatedKeys,
    selfRefShownSessions,
    botPermissions,
    silenceJudge,
    sqliteMemory,
    semanticAux,
    sharedMemory,
    genericAdapter,
    whaleWechatAdapter = null,
    ownerContext = null,
    biliClient,
    BiliAuthError,
    companionState,
    agyDailySchedule,
    groupStyleManager,
    douyinCdp,
    douyinWatch,
    tokenLedger,
    runtimeDb,
    slowWorkerPool,
    elasticRollover,
    promptAudit,
    runtimeMetrics,
    onebotLauncher,
    priceTable,
    extensionManager,
    extensionMarket,
    refImageStore,
    trpgStore,
    factCheckStore,
    reminderStore,
    musicClient,
    ncmTogether,
    autoHealWatchdog,
    drainSlowRuntimeQueue,
    readConfigObject,
    atomicWriteJson,
    atomicWriteText,
    readJsonSafe,
    normalizeSemanticAuxConfig,
    maskSemanticAuxConfig,
    runSleepWithSemantic,
    embedSingleFactQuietly,
    currentEmbeddingModelLabel,
    getMemContactsCached,
    dismissFriendProfile,
    undismissFriendProfile,
    sanitizeDisplayName,
    normalizeSharedMemoryConfig,
    normalizeGenericChannelConfig,
    getAllowedBiliMids,
    isOwnerBiliSessionKey,
    isOwnerQqSessionKey,
    isOwnerWechatSessionKey = () => false,
    isOwnerChatSessionKey = isOwnerQqSessionKey,
    isOwnerPrivateSessionKey = isOwnerQqSessionKey,
    isOwnerUser = () => false,
    resolveOwnerWechatUid = () => '',
    getResolvedIdentityLinks = () => [],
    resolveLinkedPeer = () => null,
    sendToQQ,
    canonicalV2Key,
    normalizeBiliConfig,
    parseRoamShareTargets,
    normalizeCompanionConfig,
    normalizeGroupStyleConfig,
    getGroupRecentMessagesForStyle,
    getBiliShareCandidates,
    isSessionAllowedInCurrentMode,
    normalizeDouyinConfig,
    scheduleBiliWatch,
    triggerBiliRoamShare,
    resolveBiliStickerFilePath,
    hasKnownTokenFragment,
    redactSensitiveText,
    redactKnownTokensOnly,
    onebotHealthSnapshot,
    wechatHealthSnapshot,
    isAgyEngineReady,
    getLocalVersionInfo,
    getInstalledPluginDir,
    checkPluginUpdate,
    performOnlineUpdate,
    discoverClientLanguageServer,
    callClientLsRpc,
    saveState,
    saveSocialV2State,
    syncStickerLibrary,
    scanLocalStickerEntries,
    saveStickerStoreSafe,
    readStickerImageBuffer,
    getSelfAvatarThumbForSession,
    releaseLock,
    spawnDetached,
    appendActivity,
    readActivityTail,
    log,
    acknowledgeMessagesV2,
    agyEffortOptions,
    allowSlangSubmit,
    allowed,
    appendFeedbackEntry,
    appendMemoryV2,
    applyContactsSnapshot,
    applyRoleInjectLimit,
    applyStickerNoteV2,
    assertGroupMember,
    backupPresetFile,
    invalidateRolePresetCache,
    resolveWechatLauncherConfig,
    normalizeWechatConfig,
    isWechatKey,
    getBotForKey,
    resolveSessionPlatform,
    parsePlatformKey,
    makePlatformKey,
    contactCompositeKey,
    isGroupSessionKey,
    isPrivateSessionKey,
    buildV2TargetTokenHeader,
    isCliProcessIdentityBound,
    cancelAllSocialTimers,
    cancelPendingEntry,
    cancelProactiveCheckV2,
    cancelReplyCheckV2,
    cancelSocialTimers,
    captureSendGuard,
    catAgentsMdPath,
    checkDsh,
    cleanupSocialForModeChange,
    clearAllPendingWakeLeases,
    disarmPendingWakeLease,
    resetSendChain,
    clearAllSocialV2Timers,
    clearSocialV2Timers,
    collectStickerV2,
    computeGapsV2,
    computeWakeSafetyV2,
    confirmedSlangListV2,
    currentRoleHint,
    currentRoleHintV2,
    deliverPrompt,
    dispatchBiliWakePrompt,
    drainAllPromptQueues,
    drainPromptQueue,
    ensureMissingGroupNames,
    ensureSession,
    ensureWakeableV2,
    enterActive,
    escapeCqText,
    fetchMediaData,
    fetchModelCatalog,
    fetchOneBotAvBuffer,
    findCjkSpaceWarning,
    findMessageMedia,
    findSplitBoundaryWarning,
    flushSummaries,
    forgetAgentToken,
    forgetDeliveryCursor,
    formatMemoryV2,
    formatParticipationV2,
    resolveSessionPromptHintsV2,
    resolveSessionWakeOverrideV2,
    applySessionWakeOverrideNowV2,
    defaultWakeConfigV2,
    forwardMediaKey,
    getSocialV2State,
    getStickerImageData,
    hardenStateDirAcl,
    initialPromptMaxChars,
    invalidateSlangLearnerSession,
    isSelfSentMessageId,
    isSleepingConfigV2,
    knownPresetName,
    leaveActive,
    listPresetBackups,
    maybeQueueSlangResearch,
    modeAllowed,
    normalizeModeInput,
    normalizeOwnerQQ,
    normalizeReasoningEffort,
    normalizeSpeakerIdsV2,
    noteModelMessagesV2,
    pickWakeTriggersV2,
    preSleepWaitBlockedV2,
    presetPromptWarnings,
    presetStatus,
    publicSlangEntry,
    queueSlangTask,
    readFeedbackEntries,
    readPresetPromptText,
    readRoleContent,
    readRoleState,
    readThroughSeqV2,
    readToolLog,
    reconcileSessionPolicies,
    recordSentMessagesV2,
    refreshAllDefaultWakeConfigsV2,
    rememberForwardMedia,
    replyTimingV2,
    requestedReadThroughSeqV2,
    resolveReplyInfo,
    resolveReplyTargetV2,
    resolveSelfAvatarPath,
    resolveVoicePathForOperator,
    resolveVoicePathForV2,
    roleFilePath,
    roleForWake,
    roleSummaries,
    roleWarnings,
    runSlangExtraction,
    runSlangResearch,
    safeResolveAgyBinary,
    sanitizeRoleName,
    saveSlangStore,
    scheduleProactiveCheckV2,
    scheduleReplyCheckV2,
    seedContactsCacheFromDisk,
    selfIdentityTextV2,
    sendGeneratedImageV2,
    sendMessagesV2,
    sendSelfImageV2,
    sendStickerV2,
    sendVoiceForV2,
    speakVoiceV2,
    normalizeTtsConfig,
    maskTtsConfig,
    synthesizeSpeech,
    triggerReminderNow,
    shareMusicCardV2,
    sendVoiceV2,
    sendWakePromptV2,
    syncProactiveTimersV2,
    getOwnerProactiveStatusV2,
    scheduleOwnerProactiveV2,
    runOwnerProactiveCheckNowV2,
    enterOwnerSleepModeV2,
    cancelOwnerSleepModeV2,
    wakeResetOwnerProactiveV2,
    createOwnerEventAlarmV2,
    cancelOwnerEventAlarmV2,
    adjustOwnerSlotByBotV2,
    clearOwnerProactiveLogsV2,
    onOwnerRawSleepTagV2,
    normalizeOwnerProactiveSchedule,
    stripHiddenProactiveTags,
    sendWebImageV2,
    resolveSessionRole,
    setSessionRoleOverride,
    setInitialPrompt,
    setStickerRemarkV2,
    setupSleepTimerV2,
    shouldBlockSilentReply,
    sleep,
    stickerEnabled,
    commitStickerEntries,
    getVisibleStickerEntries,
    stopRetiredSessionWork,
    suggestQuietMsV2,
    toModelMedia,
    unquoteJsonString,
    unwrap,
    v2ToolEnabled,
    validateRoleContent,
    validateRoleName,
    verifyVoiceMessageSent,
    voiceBudgetCheck,
    voiceBudgetCommit,
    voiceCfg,
    voiceLibrary,
    withTimeout,
    writeRoleContent,
    writeRoleState,
  } = deps;

  const v2AgentTokenIndex = new Map();
  const biliAgentTokenIndex = new Map();

  const lookupV2SessionByAgentToken = (token) => {
    if (typeof token !== 'string' || !token) return null;
    const cachedKey = v2AgentTokenIndex.get(token);
    if (cachedKey) {
      const st = socialV2.conversations.get(cachedKey);
      if (st?.agentToken && tokenEq(token, st.agentToken)) {
        return [cachedKey, st];
      }
      v2AgentTokenIndex.delete(token);
    }
    v2AgentTokenIndex.clear();
    let matched = null;
    for (const [k, st] of socialV2.conversations.entries()) {
      if (st?.agentToken) {
        v2AgentTokenIndex.set(st.agentToken, k);
        if (!matched && tokenEq(token, st.agentToken)) matched = [k, st];
      }
    }
    return matched;
  };

  const lookupBiliSessionByAgentToken = (token) => {
    if (typeof token !== 'string' || !token) return null;
    const cachedBKey = biliAgentTokenIndex.get(token);
    if (cachedBKey) {
      const bTok = biliRuntime.sessionTokens.get(cachedBKey);
      if (bTok && tokenEq(token, bTok)) return [cachedBKey, bTok];
      biliAgentTokenIndex.delete(token);
    }
    biliAgentTokenIndex.clear();
    let matched = null;
    for (const [bKey, bTok] of biliRuntime.sessionTokens.entries()) {
      if (bTok) {
        biliAgentTokenIndex.set(bTok, bKey);
        if (!matched && tokenEq(token, bTok)) matched = [bKey, bTok];
      }
    }
    return matched;
  };

  const isLiveAgentToken = (token) => Boolean(lookupV2SessionByAgentToken(token) || lookupBiliSessionByAgentToken(token));

  const isBiliAgentToken = (token) => Boolean(lookupBiliSessionByAgentToken(token));

  const resolveAgentTokenIdentity = (token) => {
    if (typeof token !== 'string' || !token) {
      return { valid: false, kind: 'unknown', key: '', mid: '' };
    }
    const v2Hit = lookupV2SessionByAgentToken(token);
    if (v2Hit) {
      const [k] = v2Hit;
      const isOwnerChat = typeof isOwnerChatSessionKey === 'function'
        ? isOwnerChatSessionKey(k)
        : isOwnerQqSessionKey(k);
      return {
        valid: true,
        kind: isOwnerChat ? 'qq-owner' : 'qq-other',
        channel: String(k).startsWith('wechat:') ? 'wechat' : 'qq',
        key: k,
        mid: '',
      };
    }
    const biliHit = lookupBiliSessionByAgentToken(token);
    for (const [bKey, bTok] of (biliHit ? [biliHit] : [])) {
      if (bTok && tokenEq(token, bTok)) {
        const dmMatch = /^bili-dm:(\d{1,20})$/.exec(bKey);
        if (dmMatch) {
          return {
            valid: true,
            kind: isOwnerBiliSessionKey(bKey) ? 'bili-owner-dm' : 'bili-friend-dm',
            key: bKey,
            mid: dmMatch[1],
          };
        }
        const inboxMatch = /^bili-inbox:(\d{1,20})$/.exec(bKey);
        if (inboxMatch) {
          const now = Date.now();
          const allowedCommentTargets = (biliRuntime.commentTargets.get(bKey) || []).filter((t) => now - t.createdAt < 2 * 3600_000);
          return { valid: true, kind: 'bili-inbox', key: bKey, mid: inboxMatch[1], allowedCommentTargets };
        }
        if (bKey === 'bili-roam' || bKey === 'bili-roam-comment') {
          const now = Date.now();
          const targets = [
            ...(biliRuntime.commentTargets.get('bili-roam') || []),
            ...(biliRuntime.commentTargets.get('bili-roam-comment') || []),
          ].filter((t) => now - t.createdAt < 2 * 3600_000);
          return { valid: true, kind: 'bili-roam', key: 'bili-roam', mid: '', allowedCommentTargets: targets };
        }
        return { valid: false, kind: 'unknown', key: bKey, mid: '' };
      }
    }
    return { valid: false, kind: 'unknown', key: '', mid: '' };
  };

  const verifyDesktopOwnerCall = (reqObj) => {
    if (!reqObj || !reqObj.headers) return false;
    if (reqObj.headers['x-agent-self-key']) return false;
    const dTok = String(reqObj.headers['x-desktop-token'] || '').trim();
    if (!desktopOwnerToken || !dTok || !tokenEq(dTok, desktopOwnerToken)) return false;
    if (hasActiveNonOwnerCatTurn()) return false;
    return true;
  };

  const isOwnerAgentToken = (token) => {
    const info = resolveAgentTokenIdentity(token);
    return Boolean(info.valid && (info.kind === 'qq-owner' || info.kind === 'bili-owner-dm'));
  };

  const v2SessionAllowed = (key) => {
    if (!isSessionAllowedInCurrentMode(key)) return false;
    if (getCurrentMode() !== 'closed-agent') return true;
    const parsed = parsePlatformKey(key);
    return Boolean(parsed && allowed(parsed.kind, parsed.id, getCfg(), parsed.platform));
  };

  const agentMemberView = (value, agentCall) => {
    if (!agentCall || getCfg().socialV2?.privacy?.exposeUserId === true) return value;
    if (Array.isArray(value)) return value.map((item) => agentMemberView(item, true));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([name]) => !['userId', 'user_id', 'isOwner'].includes(name))
        .map(([name, child]) => [name, agentMemberView(child, true)]),
    );
  };

  const qqAvatarCache = new Map();
  let server = null;

  const bridgeRouter = createBridgeRouter(createDomainContextFacade({
    sessionRegistry: deps.sessionRegistry,
    getCfg,
    ROOT,
    CODE_ROOT,
    readConfigObject,
    atomicWriteJson,
    botPermissions,
    silenceJudge,
    sqliteMemory,
    remoteTaskRunner: deps.remoteTaskRunner,
    joinRequestManager: deps.joinRequestManager,
    semanticAux,
    normalizeSemanticAuxConfig,
    maskSemanticAuxConfig,
    runSleepWithSemantic,
    embedSingleFactQuietly,
    currentEmbeddingModelLabel,
    getMemContactsCached,
    dismissFriendProfile,
    undismissFriendProfile,
    sanitizeDisplayName,
    getRoleName: (sessionKey) => {
      const r = sessionKey ? resolveSessionRole(sessionKey) : readRoleState()?.role;
      return String(r || '哈基米').trim() || '哈基米';
    },
    sharedMemory,
    normalizeSharedMemoryConfig,
    normalizeGenericChannelConfig,
    genericAdapter,
    whaleWechatAdapter,
    ownerContext,
    biliRuntime,
    getAllowedBiliMids,
    isOwnerBiliSessionKey,
    isOwnerAgentToken,
    sendToQQ,
    canonicalV2Key,
    socialV2,
    tokenEq,
    v2SessionAllowed,
    isOwnerQqSessionKey,
    isOwnerWechatSessionKey,
    isOwnerChatSessionKey,
    isOwnerPrivateSessionKey,
    isOwnerUser,
    resolveOwnerWechatUid,
    getResolvedIdentityLinks,
    resolveLinkedPeer,
    getBoundBridgePort: () => server?.address()?.port ?? port,
    biliClient,
    BiliAuthError,
    normalizeBiliConfig,
    parseRoamShareTargets,
    companionState,
    agyDailySchedule,
    normalizeCompanionConfig,
    groupStyleManager,
    normalizeGroupStyleConfig,
    getGroupRecentMessagesForStyle,
    learnStyleChatJsonFn: ({ systemPrompt, userPrompt, timeoutMs }) => {
      const sc = getCfg().semanticAux || {};
      if (sc.backend === 'openai-compatible' && !String(sc.openaiBaseUrl || '').trim()) {
        return Promise.resolve(null);
      }
      return semanticAux.chatJson({ systemPrompt, userPrompt, timeoutMs });
    },
    getBiliShareCandidates,
    isSessionAllowedInCurrentMode,
    resolveAgentTokenIdentity,
    hasActiveNonOwnerCatTurn,
    verifyDesktopOwnerCall,
    douyinCdp,
    douyinWatch,
    normalizeDouyinConfig,
    qzoneClient: deps.qzoneClient,
    runAutonomousQzonePost: deps.runAutonomousQzonePost,
    syncQzoneAutoScheduler: deps.syncQzoneAutoScheduler,
    desktopPetRuntime: deps.desktopPetRuntime,
    chatWithDesktopPet: deps.chatWithDesktopPet,
    roleCoCreateLlmFn: deps.roleCoCreateLlmFn || createRoleCoCreateLlmRunner({
      getCfg,
      getDshReady,
      getIsAgyBackend,
      getApi,
      semanticAux,
      genericChannelLocks: deps.genericChannelLocks,
      learnerSessions: deps.learnerSessions,
      learnerCollectors: deps.learnerCollectors,
      waitLearnerTurn: deps.waitLearnerTurn,
      ensureChatModel: deps.ensureChatModel,
      log,
    }),
    resolveSelfAvatarPath: deps.resolveSelfAvatarPath,
    getConsoleToken,
    appendActivity,
    scheduleBiliWatch,
    triggerBiliRoamShare,
    resolveBiliStickerFilePath,
    SENSITIVE_RE,
    rememberProtectedCredential: deps.rememberProtectedCredential || (() => {}),
    hasKnownTokenFragment,
    redactSensitiveText,
    redactKnownTokensOnly,
    tokenLedger,
    runtimeDb,
    elasticRollover,
    isOnebotConnected: () => Boolean(onebotHealthSnapshot()?.connected),
    promptAudit,
    runtimeMetrics,
    getDefaultModel: () => {
      const api = getApi();
      const cfg = getCfg();
      return (getIsAgyBackend() && typeof api?.getLiveStatus === 'function' ? api.getLiveStatus()?.defaultModel : cfg.agy?.model) || '';
    },
    onebotLauncher,
    priceTable,
    getLocalVersionInfo,
    getInstalledPluginDir,
    checkPluginUpdate,
    performOnlineUpdate,
    discoverClientLanguageServer,
    callClientLsRpc,
    saveState,
    saveSocialV2State,
    extensionManager,
    extensionMarket,
    getStickerEntries,
    setStickerEntries,
    get stickerStoreWritable() { return getStickerStoreWritable(); },
    set stickerStoreWritable(v) { setStickerStoreWritable(v); },
    syncStickerLibrary,
    scanLocalStickerEntries,
    saveStickerStoreSafe,
    readStickerImageBuffer,
    USER_STICKERS_DIR,
    BUILTIN_STICKERS_DIR,
    refImageStore,
    getSelfAvatarThumbForSession,
    clearSelfRefShownSessions: () => selfRefShownSessions.clear(),
    releaseLock,
    spawnDetached,
    appendActivity,
    log,
    enableFullBridgeRoutes: true,
    get boundBridgePort() { return server?.address()?.port ?? port; },
    get ACTIVE_WAIT_LEASE_MS() { return ACTIVE_WAIT_LEASE_MS; },
    get ACTIVITY_LOG() { return ACTIVITY_LOG; },
    get CONVERSATION_TOKENS() { return CONVERSATION_TOKENS; },
    get DSH_CONTROL_TIMEOUT_MS() { return DSH_CONTROL_TIMEOUT_MS; },
    get FEEDBACK_FILE() { return FEEDBACK_FILE; },
    get KNOWN_AGENT_TOKENS() { return KNOWN_AGENT_TOKENS; },
    get MAX_MEDIA_COUNT() { return MAX_MEDIA_COUNT; },
    get MAX_MEDIA_PIXELS() { return MAX_MEDIA_PIXELS; },
    get PRESET_BACKUP_DIR() { return PRESET_BACKUP_DIR; },
    get PRESET_NAMES() { return PRESET_NAMES; },
    get ROLE_CONTENT_MAX_BYTES() { return ROLE_CONTENT_MAX_BYTES; },
    get ROLE_NAME_MAX() { return ROLE_NAME_MAX; },
    get ROLE_SNAPSHOTS_DIR() { return ROLE_SNAPSHOTS_DIR; },
    get SOCIAL_V2_FILE() { return SOCIAL_V2_FILE; },
    get STATE_DIR() { return STATE_DIR; },
    get TOOL_LOG_FILE() { return TOOL_LOG_FILE; },
    get VALID_MODES() { return VALID_MODES; },
    get VoiceRateLimitError() { return VoiceRateLimitError; },
    get WAKE_TRIGGER_KEYS() { return WAKE_TRIGGER_KEYS; },
    acknowledgeMessagesV2,
    get activeWaits() { return activeWaits; },
    get agentMemberView() { return agentMemberView; },
    get agentTokenOk() { return agentTokenOk; },
    agyEffortOptions,
    allowSlangSubmit,
    allowed,
    get api() { return getApi(); },
    appendFeedbackEntry,
    appendMemoryV2,
    applyContactsSnapshot,
    applyRoleInjectLimit,
    applyStickerNoteV2,
    assertGroupMember,
    atomicWriteText,
    backupPresetFile,
    invalidateRolePresetCache,
    get bot() { return getBot(); },
    get wechatBot() { return getWechatBot(); },
    get wechatLauncher() { return getWechatLauncher(); },
    get wechatHealth() { return wechatHealth; },
    wechatHealthSnapshot,
    resolveOwnerWechatUid,
    resolveWechatLauncherConfig,
    normalizeWechatConfig,
    isWechatKey,
    getBotForKey,
    resolveSessionPlatform,
    parsePlatformKey,
    makePlatformKey,
    contactCompositeKey,
    isGroupSessionKey,
    isPrivateSessionKey,
    sessionTransportMap,
    qqEntityIds,
    wechatEntityIds,
    buildLiveSessionDisplayPayload,
    buildV2TargetTokenHeader,
    isCliProcessIdentityBound,
    cancelAllSocialTimers,
    cancelPendingEntry,
    cancelProactiveCheckV2,
    cancelReplyCheckV2,
    cancelSocialTimers,
    captureSendGuard,
    catAgentsMdPath,
    get cfg() { return getCfg(); },
    get checkDsh() { return checkDsh; },
    cleanupSocialForModeChange,
    clearAllPendingWakeLeases,
    disarmPendingWakeLease,
    resetSendChain,
    clearAllSocialV2Timers,
    clearSocialV2Timers,
    get closedAgentPreset() { return getClosedAgentPreset(); },
    set closedAgentPreset(v) { setClosedAgentPreset(v); },
    collectStickerV2,
    get collectors() { return collectors; },
    computeGapsV2,
    computeWakeSafetyV2,
    confirmedSlangListV2,
    get consoleToken() { return getConsoleToken(); },
    set consoleToken(v) { setConsoleToken(v); deps.desktopPetRuntime?.syncManifest?.(); },
    get currentMode() { return getCurrentMode(); },
    set currentMode(v) { setCurrentMode(v); },
    currentRoleHint,
    currentRoleHintV2,
    deliverPrompt,
    dispatchBiliWakePrompt,
    drainAllPromptQueues,
    drainPromptQueue,
    get dshReady() { return getDshReady(); },
    set dshReady(v) { setDshReady(v); },
    ensureMissingGroupNames,
    ensureSession,
    ensureWakeableV2,
    enterActive,
    escapeCqText,
    get feedbackTimes() { return feedbackTimes; },
    fetchImpl: fetchImpl || proxyAwareFetch,
    get fetchMediaData() { return fetchMediaData; },
    fetchModelCatalog,
    get fetchOneBotAvBuffer() { return fetchOneBotAvBuffer; },
    findCjkSpaceWarning,
    get findMessageMedia() { return findMessageMedia; },
    findSplitBoundaryWarning,
    flushSummaries,
    forgetAgentToken,
    forgetDeliveryCursor,
    formatMemoryV2,
    formatParticipationV2,
    resolveSessionPromptHintsV2,
    resolveSessionWakeOverrideV2,
    applySessionWakeOverrideNowV2,
    defaultWakeConfigV2,
    forwardMediaKey,
    get forwardMediaRefs() { return forwardMediaRefs; },
    getSocialV2State,
    getStickerImageData,
    hardenStateDirAcl,
    initialPromptMaxChars,
    get initialPrompts() { return initialPrompts; },
    get initialPromptsWritable() { return getInitialPromptsWritable(); },
    set initialPromptsWritable(v) { setInitialPromptsWritable(v); },
    invalidateSlangLearnerSession,
    get isAgyBackend() { return getIsAgyBackend(); },
    isSelfSentMessageId,
    isSleepingConfigV2,
    knownPresetName,
    get lastMode() { return getLastMode(); },
    set lastMode(v) { setLastMode(v); },
    leaveActive,
    listPresetBackups,
    get markReadCalledKeys() { return markReadCalledKeys; },
    maybeQueueSlangResearch,
    get memContactsCache() { return memContactsCache; },
    get messageMediaStore() { return messageMediaStore; },
    modeAllowed,
    get modelAppliedSessions() { return modelAppliedSessions; },
    get modelSelectionEpoch() { return getModelSelectionEpoch(); },
    set modelSelectionEpoch(v) { setModelSelectionEpoch(v); },
    normalizeModeInput,
    normalizeOwnerQQ,
    normalizeReasoningEffort,
    normalizeSpeakerIdsV2,
    noteModelMessagesV2,
    get onebotHealth() { return onebotHealth; },
    onebotHealthSnapshot,
    get pending() { return getPending(); },
    set pending(v) { setPending(v); },
    get pendingCarryoverReasons() { return pendingCarryoverReasons; },
    get pendingSendToolCalls() { return pendingSendToolCalls; },
    pickWakeTriggersV2,
    get pendingWakeKeys() { return pendingWakeKeys; },
    preSleepWaitBlockedV2,
    presetPromptWarnings,
    presetStatus,
    publicSlangEntry,
    queueSlangTask,
    get queued() { return queued; },
    get queuedHintAt() { return queuedHintAt; },
    readFeedbackEntries,
    readJsonSafe,
    readPresetPromptText,
    readRoleContent,
    readRoleState,
    readThroughSeqV2,
    readToolLog,
    reconcileSessionPolicies,
    recordSentMessagesV2,
    refreshAllDefaultWakeConfigsV2,
    rememberForwardMedia,
    replyTimingV2,
    requestedReadThroughSeqV2,
    resolveReplyInfo,
    resolveReplyTargetV2,
    resolveSelfAvatarPath,
    resolveSessionDisplayMeta,
    resolveVoicePathForOperator,
    resolveVoicePathForV2,
    get reverse() { return reverse; },
    roleFilePath,
    roleForWake,
    get roleInjectMaxChars() { return getRoleInjectMaxChars(); },
    set roleInjectMaxChars(v) { setRoleInjectMaxChars(v); },
    roleSummaries,
    roleWarnings,
    runSlangExtraction,
    runSlangResearch,
    safeResolveAgyBinary,
    sanitizeRoleName,
    saveSlangStore,
    scheduleProactiveCheckV2,
    scheduleReplyCheckV2,
    seedContactsCacheFromDisk,
    get seenForwardIds() { return seenForwardIds; },
    get selfDisplayName() { return getSelfDisplayName(); },
    set selfDisplayName(v) { setSelfDisplayName(v); },
    selfIdentityTextV2,
    get selfNickname() { return getSelfNickname(); },
    set selfNickname(v) { setSelfNickname(v); },
    get selfUserId() { return getSelfUserId(); },
    set selfUserId(v) { setSelfUserId(v); },
    sendGeneratedImageV2,
    sendMessagesV2,
    sendSelfImageV2,
    sendStickerV2,
    get sendToolSucceededSessions() { return sendToolSucceededSessions; },
    sendVoiceForV2,
    speakVoiceV2,
    EDGE_TTS_VOICES,
    DOUBAO_TTS_VOICES,
    GOOGLECLOUD_TTS_VOICES,
    DEFAULT_TTS_CONFIG,
    normalizeTtsConfig,
    maskTtsConfig,
    synthesizeSpeech,
    trpgStore,
    factCheckStore,
    reminderStore,
    triggerReminderNow,
    musicClient,
    ncmTogether,
    shareMusicCardV2,
    sendVoiceV2,
    sendWakePromptV2,
    syncProactiveTimersV2,
    getOwnerProactiveStatusV2,
    scheduleOwnerProactiveV2,
    runOwnerProactiveCheckNowV2,
    enterOwnerSleepModeV2,
    cancelOwnerSleepModeV2,
    wakeResetOwnerProactiveV2,
    createOwnerEventAlarmV2,
    cancelOwnerEventAlarmV2,
    adjustOwnerSlotByBotV2,
    clearOwnerProactiveLogsV2,
    onOwnerRawSleepTagV2,
    normalizeOwnerProactiveSchedule,
    stripHiddenProactiveTags,
    sendWebImageV2,
    resolveSessionRole,
    setSessionRoleOverride,
    get sessionEpoch() { return getSessionEpoch(); },
    set sessionEpoch(v) { setSessionEpoch(v); },
    get sessionModels() { return sessionModels; },
    get sessionPromises() { return sessionPromises; },
    setInitialPrompt,
    setStickerRemarkV2,
    setupSleepTimerV2,
    shouldBlockSilentReply,
    get slangEntries() { return getSlangEntries(); },
    set slangEntries(v) { setSlangEntries(v); },
    get slangExtractionCooldowns() { return slangExtractionCooldowns; },
    get slangResearchingIds() { return slangResearchingIds; },
    get slangStoreWritable() { return getSlangStoreWritable(); },
    set slangStoreWritable(v) { setSlangStoreWritable(v); },
    get slangSubmitTimes() { return slangSubmitTimes; },
    get slangWindows() { return slangWindows; },
    get sleep() { return sleep; },
    get social() { return social; },
    get state() { return getState(); },
    set state(v) { setState(v); },
    get stateDirHardened() { return getStateDirHardened(); },
    set stateDirHardened(v) { setStateDirHardened(v); },
    stickerEnabled,
    commitStickerEntries,
    get stickerEntries() { return getStickerEntries(); },
    set stickerEntries(v) { setStickerEntries(v); },
    getVisibleStickerEntries,
    get stickerSyncedAt() { return getStickerSyncedAt(); },
    set stickerSyncedAt(v) { setStickerSyncedAt(v); },
    stopRetiredSessionWork,
    suggestQuietMsV2,
    get toModelMedia() { return toModelMedia; },
    get toolCallNames() { return toolCallNames; },
    get turnLeaseNoted() { return turnLeaseNoted; },
    unquoteJsonString,
    get unwrap() { return unwrap; },
    v2ToolEnabled,
    get v2TurnStartAt() { return v2TurnStartAt; },
    validateRoleContent,
    validateRoleName,
    verifyVoiceMessageSent,
    voiceBudgetCheck,
    voiceBudgetCommit,
    voiceCfg,
    voiceLibrary,
    get wakeConfigMissCount() { return wakeConfigMissCount; },
    get wakeConfigUpdatedKeys() { return wakeConfigUpdatedKeys; },
    withTimeout,
    writeRoleContent,
    writeRoleState,
  }));

  const runtimeSidecarToken = String(
    process.env.QQ_CAT_SIDECAR_TOKEN
    || process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN
    || process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN
    || process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN
    || ''
  ).trim() || crypto.randomBytes(24).toString('hex');

  const readBridgeCookie = (reqObj, name) => {
    const rawCookie = String(reqObj?.headers?.cookie || '');
    if (!rawCookie) return '';
    for (const part of rawCookie.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      if (part.slice(0, eq).trim() === name) {
        try { return decodeURIComponent(part.slice(eq + 1).trim()); } catch { return part.slice(eq + 1).trim(); }
      }
    }
    return '';
  };

  server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`); }
    catch {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'Connection': 'close' });
      res.end(JSON.stringify({ ok: false, error: '无效的请求地址' }));
      return;
    }
    const isSidecarReq = Boolean(req.__isSidecarPort);
    const remoteAddr = String(req.socket?.remoteAddress || '').trim().toLowerCase();
    const isLoopback = isSidecarReq || remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
    const SECURITY_HEADERS = isSidecarReq
      ? {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'self' data: blob:; img-src 'self' data: blob: https: http:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self' plugin: vscode-webview: file: http://127.0.0.1:* http://localhost:*;",
        }
      : {
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "default-src 'self' data: blob:; img-src 'self' data: blob: https: http:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'",
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        };
    const sendJson = (obj, status = 200, { safeError = false } = {}) => {
      if (typeof guardResponseAlive === 'function') {
        if (!guardResponseAlive(res)) return;
      } else if (res.headersSent || res.writableEnded || res.destroyed) {
        return;
      }
      if (status >= 500 && obj?.ok === false && !safeError) {
        log(`控制台请求失败 ${req.method} ${url.pathname}:`, obj.error);
        obj = {
          ok: false,
          error: '操作失败，请查看本机 state/bridge.log 排查。',
          ...(obj.status ? { status: obj.status } : {}),
        };
      }
      const redactTtsSecrets = (k, v) => (
        k === 'tts'
        && v
        && typeof v === 'object'
        && !Array.isArray(v)
        && typeof maskTtsConfig === 'function'
        && ('fishApiKey' in v || 'doubaoApiKey' in v || 'geminiApiKey' in v || 'googlecloudApiKey' in v || 'breezeApiKey' in v || 'openaiApiKey' in v)
          ? maskTtsConfig(v)
          : v
      );
      const jsonText = JSON.stringify(obj, redactTtsSecrets, 2);
      if (Buffer.byteLength(jsonText, 'utf8') >= 16384 && /\bgzip\b/i.test(String(req?.headers?.['accept-encoding'] || ''))) {
        void negotiateGzipPayloadAsync(req, jsonText, 1536).then(({ body: outBuf, gzipped }) => {
          if (res.headersSent || res.writableEnded || res.destroyed) return;
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'vary': 'Accept-Encoding',
            ...(gzipped ? { 'content-encoding': 'gzip' } : {}),
            ...SECURITY_HEADERS,
          });
          res.end(outBuf);
        });
        return;
      }
      const { body: outBuf, gzipped } = negotiateGzipPayload(req, jsonText, 1536);
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'vary': 'Accept-Encoding',
        ...(gzipped ? { 'content-encoding': 'gzip' } : {}),
        ...SECURITY_HEADERS,
      });
      res.end(outBuf);
    };
    const readBody = (opts = undefined) => new Promise((resolve, reject) => {
      const customLimit = typeof opts === 'number' ? opts : opts?.maxBytes;
      const MAX_BODY_BYTES = Number.isFinite(customLimit) && customLimit > 0
        ? customLimit
        : (url.pathname === '/api/ui-prefs/bg' ? 14_000_000 : 1_000_000);
      const maxLabel = MAX_BODY_BYTES >= 10_000_000 ? `${Math.round(MAX_BODY_BYTES / 1_000_000)}MB` : '1MB';
      const chunks = [];
      let total = 0;
      let settled = false;
      let bodyTimer = null;
      const fail = (status, message) => {
        if (settled) return;
        settled = true;
        if (bodyTimer) clearTimeout(bodyTimer);
        const err = new Error(message);
        err.statusCode = status;
        reject(err);
      };
      const done = (val) => {
        if (settled) return;
        settled = true;
        if (bodyTimer) clearTimeout(bodyTimer);
        resolve(val);
      };
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        try {
          if (typeof markConnectionClose === 'function') markConnectionClose(res);
          else res.setHeader('Connection', 'close');
        } catch {}
        try { req.destroy?.(); } catch {}
        fail(413, `请求体过大（超过 ${maxLabel}）`);
        return;
      }
      bodyTimer = setTimeout(() => fail(400, '请求体读取超时'), 30000);
      req.on('data', (c) => {
        if (settled) return;
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
        total += buf.length;
        if (total > MAX_BODY_BYTES) {
          try {
            if (typeof markConnectionClose === 'function') markConnectionClose(res);
            else res.setHeader('Connection', 'close');
          } catch {}
          try { req.pause(); } catch {}
          try { req.destroy?.(); } catch {}
          fail(413, `请求体过大（超过 ${maxLabel}）`);
          return;
        }
        chunks.push(buf);
      });
      req.on('end', () => {
        if (settled) return;
        const data = Buffer.concat(chunks).toString('utf8');
        if (!data.trim()) { done({}); return; }
        let parsed;
        try { parsed = JSON.parse(data); } catch { fail(400, '请求体必须是合法 JSON'); return; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          fail(400, '请求体必须是 JSON 对象');
          return;
        }
        done(parsed);
      });
      req.on('error', () => fail(400, '请求体读取失败'));
      req.on('aborted', () => fail(400, '请求体读取中断'));
    });

    const hostHeader = String(req.headers.host ?? '').trim();
    const boundBridgePort = server.address()?.port ?? port;
    const boundPort = isSidecarReq ? (req.socket?.localPort ?? boundBridgePort) : boundBridgePort;
    const allowedHosts = [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`];
    const isWhaleReq = Boolean(whaleWechatAdapter && isWhaleProtocolPath(url.pathname));
    const hostAllowed = allowedHosts.includes(hostHeader.toLowerCase())
      || (isSidecarReq && /^agy-hakimipara--cat_studio(?:-\d+)?$/i.test(hostHeader))
      || (isWhaleReq && getCfg()?.wechat?.whaleWebhook?.allowDockerHost !== false && isAllowedDockerBridgeHostHeader(hostHeader, boundPort));
    if (!hostAllowed) {
      sendJson({ ok: false, error: `Host 头不被允许（${hostHeader || '缺失'}）：控制台只接受本机回环访问` }, 403);
      return;
    }

    const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const isWallpaperWebSiteReq = (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS')
      && /^\/api\/ui-prefs\/wallpaper\/web-site\/[0-9a-f]{48}(?:\/|$)/i.test(url.pathname);
    const isTrustedPluginOrigin = /^(?:plugin:\/\/agy-hakimipara(?:--|$|[/:])|vscode-webview:\/\/[a-z0-9._-]+$)/i.test(reqOrigin);
    const isSelfLocalOrigin = (() => {
      if (!reqOrigin || reqOrigin === 'null') return false;
      try {
        const u = new URL(reqOrigin);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
        const h = u.hostname.toLowerCase();
        if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(h)) return false;
        const op = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
        return op === Number(boundPort) || op === Number(boundBridgePort);
      } catch {
        return false;
      }
    })();
    if (reqOrigin && !isTrustedPluginOrigin && !isSelfLocalOrigin && !(isWallpaperWebSiteReq && reqOrigin === 'null')) {
      sendJson({ ok: false, error: 'Origin 不被允许：拒绝跨域访问本机控制台' }, 403);
      return;
    }

    if (req.method === 'OPTIONS') {
      if (isWallpaperWebSiteReq) {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, HEAD, OPTIONS',
          'access-control-allow-headers': 'Range, Content-Type',
          'x-content-type-options': 'nosniff',
        });
        res.end();
        return;
      }
      if (isSidecarReq || isTrustedPluginOrigin || isSelfLocalOrigin) {
        const optHeaders = {
          ...(reqOrigin ? { 'access-control-allow-origin': reqOrigin, vary: 'Origin' } : {}),
          'access-control-allow-methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
          'access-control-allow-headers': 'Content-Type, X-Sidecar-Token, X-Console-Token, Cache-Control',
          ...(isTrustedPluginOrigin ? { 'access-control-allow-private-network': 'true' } : {}),
          ...SECURITY_HEADERS,
        };
        res.writeHead(204, optHeaders);
        res.end();
        return;
      }
    }
    if (reqOrigin && (isTrustedPluginOrigin || (isSidecarReq && isSelfLocalOrigin))) {
      res.setHeader('access-control-allow-origin', reqOrigin);
      res.setHeader('vary', 'Origin');
      if (isTrustedPluginOrigin) res.setHeader('access-control-allow-private-network', 'true');
    }
    if (req.method === 'GET' && url.pathname === '/preload.js' && isSidecarReq) {
      const preloadShim = `(function(){var p=new URLSearchParams(window.location.search);var tok=p.get('token')||'';var cid=p.get('conversationId')||'';if(!window.sidecar){window.sidecar={conversationId:cid,fetch:function(u,o){var init=Object.assign({},o||{});var h=new Headers(init.headers||{});if(tok&&!h.has('X-Sidecar-Token'))h.set('X-Sidecar-Token',tok);if(init.body&&typeof init.body==='string'&&!h.has('Content-Type'))h.set('Content-Type','application/json');init.headers=h;return window.fetch(u,init);}};}})();`;
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', ...SECURITY_HEADERS });
      res.end(preloadShim);
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/favicon.ico' || url.pathname === '/apple-touch-icon.png')) {
      res.writeHead(204, SECURITY_HEADERS);
      res.end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/author-avatar.jpg') {
      try {
        const buf = fs.readFileSync(path.join(CODE_ROOT, 'assets', 'author-avatar.jpg'));
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-cache' });
        res.end(buf);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/feedback-qq-qr.jpg' || url.pathname === '/feedback-qq-qr-light.jpg')) {
      try {
        const assetFile = url.pathname === '/feedback-qq-qr-light.jpg'
          ? 'feedback-qq-group-qr-light.jpg'
          : 'feedback-qq-group-qr.jpg';
        const buf = fs.readFileSync(path.join(CODE_ROOT, 'assets', assetFile));
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-cache' });
        res.end(buf);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/styles/')) {
      const fileName = url.pathname.slice(8);
      if (!/^[a-z0-9-]+\.css$/i.test(fileName)) {
        res.writeHead(404, SECURITY_HEADERS);
        res.end();
        return;
      }
      try {
        const asset = readStaticAssetWithGzipCache(path.join(CODE_ROOT, 'public', 'styles', fileName));
        const useGz = Boolean(asset.gz && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || '')));
        const cacheControl = url.searchParams.has('v') ? 'public, max-age=31536000, immutable' : 'no-cache';
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': cacheControl, 'vary': 'Accept-Encoding', ...(useGz ? { 'content-encoding': 'gzip' } : {}), ...SECURITY_HEADERS });
        res.end(useGz ? asset.gz : asset.raw);
      } catch {
        res.writeHead(404, SECURITY_HEADERS);
        res.end();
      }
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/views/')) {
      const fileName = url.pathname.slice(7);
      if (!/^[a-z0-9-]+\.js$/i.test(fileName)) {
        res.writeHead(404, SECURITY_HEADERS);
        res.end();
        return;
      }
      try {
        const asset = readStaticAssetWithGzipCache(path.join(CODE_ROOT, 'public', 'views', fileName));
        const useGz = Boolean(asset.gz && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || '')));
        const cacheControl = url.searchParams.has('v') ? 'public, max-age=31536000, immutable' : 'no-cache';
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': cacheControl, 'vary': 'Accept-Encoding', ...(useGz ? { 'content-encoding': 'gzip' } : {}), ...SECURITY_HEADERS });
        res.end(useGz ? asset.gz : asset.raw);
      } catch {
        res.writeHead(404, SECURITY_HEADERS);
        res.end();
      }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/memory-v2/avatar') {
      const uid = String(url.searchParams.get('uid') ?? '').trim();
      const asJson = url.searchParams.get('format') === 'json';
      if (!/^\d{5,12}$/.test(uid) || isVirtualSystemFriend({ user_id: uid })) {
        if (asJson) sendJson({ ok: false, error: '无效 QQ 号' }, 404);
        else { res.writeHead(404); res.end(); }
        return;
      }
      const sendAvatarHit = (buf, ct) => {
        if (asJson) {
          sendJson({ ok: true, dataUri: `data:${ct};base64,${buf.toString('base64')}` });
          return;
        }
        res.writeHead(200, {
          'content-type': ct,
          'cache-control': 'public, max-age=21600',
          'x-content-type-options': 'nosniff',
        });
        res.end(buf);
      };
      if (typeof isBlockedAvatarUid === 'function' && isBlockedAvatarUid(uid)) {
        if (asJson) sendJson({ ok: false, error: '系统虚拟设备不支持拉取头像' }, 404);
        else { res.writeHead(404); res.end(); }
        return;
      }
      const now = Date.now();
      const cached = qqAvatarCache.get(uid);
      if (cached && now - cached.at < 6 * 3600_000) {
        sendAvatarHit(cached.buf, cached.ct);
        return;
      }
      try {
        const upstream = await proxyAwareFetch(`https://q1.qlogo.cn/g?b=qq&nk=${uid}&s=100`, {
          signal: AbortSignal.timeout(5000),
        });
        const ct = String(upstream.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
        if (!upstream.ok || !ct.startsWith('image/')) {
          if (asJson) sendJson({ ok: false, error: '头像拉取失败' }, 404);
          else { res.writeHead(404); res.end(); }
          return;
        }
        const buf = Buffer.from(await upstream.arrayBuffer());
        if (!buf.length || buf.length > 256 * 1024) {
          if (asJson) sendJson({ ok: false, error: '头像大小异常' }, 404);
          else { res.writeHead(404); res.end(); }
          return;
        }
        if (qqAvatarCache.size >= 256) {
          qqAvatarCache.delete(qqAvatarCache.keys().next().value);
        }
        qqAvatarCache.set(uid, { buf, ct, at: now });
        sendAvatarHit(buf, ct);
      } catch {
        if (asJson) sendJson({ ok: false, error: '头像拉取超时' }, 404);
        else { res.writeHead(404); res.end(); }
      }
      return;
    }

    // Web 交互壁纸能力隔离静态站点（sandbox="allow-scripts" 内子资源无控制台令牌，由 192-bit 随机能力令牌与工程目录围栏保护）
    if (isWallpaperWebSiteReq) {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return;
      }
      if (await bridgeRouter(req, res, url, { readBody, sendJson, closedAgentMedia: false, isLoopback })) {
        return;
      }
      sendJson({ ok: false, error: '无效或已过期的 Web 壁纸访问会话' }, 404);
      return;
    }

    const consoleToken = getConsoleToken();
    const suppliedSidecarToken = String(
      req.headers['x-sidecar-token']
      ?? url.searchParams.get('sidecarToken')
      ?? (isSidecarReq ? url.searchParams.get('token') : '')
      ?? readBridgeCookie(req, '__cat_sidecar_tok')
      ?? ''
    ).trim();
    const sidecarShellGet = isSidecarReq && req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/preload.js');
    const sidecarAuthOk = isSidecarReq && (
      sidecarShellGet
      || tokenEq(suppliedSidecarToken, runtimeSidecarToken)
    );
    const suppliedToken = String(url.searchParams.get('token') ?? req.headers['x-console-token'] ?? '');
    const tokenMatches = sidecarAuthOk || (() => {
      if (!consoleToken) return false;
      const a = Buffer.from(suppliedToken, 'utf8');
      const b = Buffer.from(consoleToken, 'utf8');
      if (a.length !== b.length) return false;
      return crypto.timingSafeEqual(a, b);
    })();
    if (req.method === 'POST' && url.pathname === '/api/generic/v1/message') {
      const ctype = String(req.headers['content-type'] ?? '');
      if (!ctype.toLowerCase().includes('application/json')) {
        sendJson({ ok: false, error: '请求必须是 application/json' }, 415);
        return;
      }
      await genericAdapter.handleHttpMessage(req, res, url, readBody, sendJson);
      return;
    }
    if (isWhaleReq) {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '禁止内部会话代理调用外部微信桥接网关端点' }, 403);
        return;
      }
      if (req.method !== 'GET') {
        const hasBody = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0;
        const ctype = String(req.headers['content-type'] ?? '');
        if (hasBody && !ctype.toLowerCase().includes('application/json')) {
          sendJson({ ok: false, error: '请求必须是 application/json' }, 415);
          return;
        }
      }
      try {
        const handled = await whaleWechatAdapter.handleHttpRequest(req, res, url, { readBody, sendJson, isLoopback });
        if (!handled) sendJson({ ok: false, error: 'not found' }, 404);
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, Number(err?.statusCode) || 500, { safeError: true });
      }
      return;
    }
    if (consoleToken && !tokenMatches) {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/pet' || url.pathname === '/pet.html')) {
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
        res.end(renderConsoleAuthHtml(suppliedToken));
      } else {
        sendJson({ ok: false, error: '未授权：请提供控制台访问令牌' }, 401);
      }
      return;
    }
    if (req.headers['x-agent-call'] !== undefined) {
      const agentToken = req.headers['x-agent-token'];
      const hasToken = typeof agentToken === 'string' && agentToken !== '';
      if (hasToken && !isLiveAgentToken(agentToken)) {
        sendJson({ ok: false, error: '未授权：智能体调用携带的会话令牌无效' }, 403);
        return;
      }
      if (!hasToken) {
        const prefixes = Array.isArray(tokenlessAgentAllowedPrefixes) ? tokenlessAgentAllowedPrefixes : [];
        const tokenlessAgentAllowed = url.pathname === '/api/status'
          || prefixes.some((pfx) => url.pathname.startsWith(pfx));
        if (!tokenlessAgentAllowed) {
          sendJson({ ok: false, error: '未授权：该接口的智能体调用必须携带有效的会话令牌' }, 403);
          return;
        }
      }
    }
    if (req.method !== 'GET') {
      const ctype = String(req.headers['content-type'] ?? '');
      if (!ctype.toLowerCase().includes('application/json')) {
        sendJson({ ok: false, error: '请求必须是 application/json' }, 415);
        return;
      }
      const origin = req.headers['origin'];
      if (origin && !isSidecarReq && !isTrustedPluginOrigin) {
        let originHost = '';
        try { originHost = new URL(String(origin)).host; } catch {}
        if (![`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`].includes(originHost)) {
          sendJson({ ok: false, error: '跨站请求被拒绝' }, 403);
          return;
        }
      }
    }

    const cfg = getCfg();
    const currentMode = getCurrentMode();
    try {
      const closedAgentMedia = currentMode === 'closed-agent' && [
        '/api/socialV2/sticker-list', '/api/socialV2/sticker-image',
        '/api/socialV2/send-sticker', '/api/socialV2/self-image',
        '/api/socialV2/shared-memory', '/api/socialV2/shared-memory-add',
      ].includes(url.pathname);
      const biliSharedMemPass = (url.pathname === '/api/socialV2/shared-memory' || url.pathname === '/api/socialV2/shared-memory-add')
        && isBiliAgentToken(String(req.headers['x-agent-token'] || ''));
      if (req.headers['x-agent-token'] === '') {
        sendJson({ ok: false, error: 'agent token 不能为空' }, 403);
        return;
      }
      if (!closedAgentMedia && !biliSharedMemPass && socialV2.paused && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/') || url.pathname === '/api/music/agent/share')) {
        sendJson({ ok: false, error: 'AI 已暂停，当前不允许执行 v2 工具' }, 403);
        return;
      }
      if (!closedAgentMedia && !biliSharedMemPass && cfg.socialV2?.enabled === false && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/') || url.pathname === '/api/music/agent/share')) {
        sendJson({ ok: false, error: '二代模式已关闭，当前不允许执行 v2 工具' }, 403);
        return;
      }
      if (req.headers['x-agent-token'] && url.pathname.startsWith('/api/socialV2/') && currentMode !== 'reserved2' && !closedAgentMedia && !biliSharedMemPass) {
        sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403);
        return;
      }
      if (req.headers['x-agent-token'] && !biliSharedMemPass) {
        const qKey = url.searchParams.has('key') ? String(url.searchParams.get('key') || '').trim() : '';
        const ident = resolveAgentTokenIdentity(String(req.headers['x-agent-token']));
        if (ident?.key) {
          const canonIdent = canonicalV2Key(ident.key) || ident.key;
          const rawLease = activeTurnReadOnlyLeases.get(canonIdent);
          const validLease = (rawLease && rawLease.expiresAt > Date.now()) ? rawLease : null;
          if (rawLease && !validLease) activeTurnReadOnlyLeases.delete(canonIdent);
          const scCheck = evaluateScopedMcpAccess({
            boundKey: ident.key,
            requestedKey: qKey || ident.key,
            toolName: url.pathname,
            scopedReadOnlyMcp: cfg.socialV2?.fastPath?.scopedReadOnlyMcp === true,
            turnPolicy: validLease,
            canonicalizeKey: canonicalV2Key,
          });
          if (!scCheck.allowed) {
            sendJson({ ok: false, error: scCheck.reason, code: scCheck.code }, scCheck.status);
            return;
          }
        }
      }
      if (req.headers['x-agent-token'] && (adminOnlyV2Paths.includes(url.pathname) || url.pathname.startsWith('/api/memory-v2/') || (url.pathname === '/api/socialV2/feedback' && req.method === 'GET') || (url.pathname === '/api/socialV2/tool-log' && req.method === 'GET'))) {
        sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
        return;
      }
      if (req.headers['x-agent-token'] && (url.pathname === '/api/stickers' || url.pathname.startsWith('/api/stickers/'))) {
        sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
        return;
      }
      if (req.headers['x-agent-token']) {
        const agentAllowed = url.pathname === '/api/status'
          || url.pathname.startsWith('/api/socialV2/')
          || url.pathname.startsWith('/api/send/')
          || url.pathname.startsWith('/api/images/')
          || url.pathname.startsWith('/api/bili/agent/')
          || url.pathname.startsWith('/api/douyin/agent/')
          || url.pathname.startsWith('/api/qzone/agent/')
          || url.pathname.startsWith('/api/ncm/agent/')
          || url.pathname.startsWith('/api/music/agent/')
          || url.pathname.startsWith('/api/remote-task/agent/')
          || url.pathname.startsWith('/api/group-admin/agent/')
          || url.pathname === '/api/authorize/read';
        if (!agentAllowed) {
          sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
          return;
        }
      }
      if (req.method !== 'GET') {
        const readonlyStore = (!getSlangStoreWritable() && (url.pathname === '/api/slang'
          || url.pathname === '/api/slang/clear'
          || url.pathname === '/api/slang/extract'
          || url.pathname === '/api/slang/research'
          || url.pathname === '/api/slang/import'
          || url.pathname === '/api/slang/lookup-online'
          || url.pathname.startsWith('/api/slang/batch-')
          || url.pathname === '/api/socialV2/slang/submit')) ? '黑话库'
          : (!getStickerStoreWritable() && (url.pathname === '/api/stickers/sync'
            || url.pathname === '/api/stickers/note'
            || url.pathname === '/api/stickers/remark'
            || url.pathname === '/api/stickers/batch-import'
            || url.pathname === '/api/stickers/auto-tag'
            || url.pathname === '/api/stickers/update'
            || url.pathname === '/api/stickers/delete'
            || url.pathname === '/api/socialV2/sticker-note'
            || url.pathname === '/api/socialV2/sticker-remark'
            || url.pathname === '/api/socialV2/collect-sticker')) ? '表情库'
            : '';
        if (readonlyStore) {
          sendJson({ ok: false, error: `${readonlyStore}处于只读降级状态（启动时加载失败，未覆盖原文件），本次修改不会落盘；请修复 state/ 下的对应文件后重启桥接` }, 503, { safeError: true });
          return;
        }
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const pageHeaders = {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache, no-store, must-revalidate',
          ...SECURITY_HEADERS,
        };
        try {
          let html = readConsoleHtmlCached(CODE_ROOT);
          const verSuffix = encodeURIComponent(getConsoleAssetVer());
          html = html
            .replace(/href="(\/styles\/[a-z0-9-]+\.css)(?:\?[^"]*)?"/gi, `href="$1?v=${verSuffix}"`)
            .replace(/src="(\/views\/[a-z0-9-]+\.js)(?:\?[^"]*)?"/gi, `src="$1?v=${verSuffix}"`);
          if (isSidecarReq) {
            const bootPayload = JSON.stringify({
              embedded: true,
              bridgePort: boundBridgePort,
            }).replace(/</g, '\\u003c');
            const bootScript = `<script src="/preload.js"></script>\n<script>window.__CAT_SIDECAR__=${bootPayload};</script>`;
            html = html.replace('<head>', () => `<head>\n${bootScript}`);
            const urlTok = String(url.searchParams.get('sidecarToken') ?? url.searchParams.get('token') ?? '').trim();
            if (urlTok && tokenEq(urlTok, runtimeSidecarToken)) {
              pageHeaders['set-cookie'] = `__cat_sidecar_tok=${encodeURIComponent(runtimeSidecarToken)}; HttpOnly; SameSite=Strict; Path=/`;
            }
          }
          const { body: htmlOut, gzipped: htmlGz } = negotiateGzipPayload(req, html, 1024);
          res.writeHead(200, { ...pageHeaders, vary: 'Accept-Encoding', ...(htmlGz ? { 'content-encoding': 'gzip' } : {}) });
          res.end(htmlOut);
        } catch {
          res.writeHead(500, pageHeaders);
          res.end('控制台页面缺失：public/console.html');
        }
        return;
      }
      if (req.method === 'GET' && (url.pathname === '/pet' || url.pathname === '/pet.html')) {
        const petHeaders = {
          ...SECURITY_HEADERS,
          ...(isSidecarReq ? {} : { 'X-Frame-Options': 'SAMEORIGIN' }),
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache, no-store, must-revalidate',
        };
        try {
          let petHtml = fs.readFileSync(path.join(CODE_ROOT, 'public', 'pet.html'), 'utf8');
          const verSuffix = encodeURIComponent(getConsoleAssetVer());
          petHtml = petHtml.replace(/src="(\/views\/[a-z0-9-]+\.js)(?:\?[^"]*)?"/gi, `src="$1?v=${verSuffix}"`);
          const { body: petOut, gzipped: petGz } = negotiateGzipPayload(req, petHtml, 1024);
          res.writeHead(200, { ...petHeaders, vary: 'Accept-Encoding', ...(petGz ? { 'content-encoding': 'gzip' } : {}) });
          res.end(petOut);
        } catch {
          res.writeHead(500, petHeaders);
          res.end('桌宠页面缺失：public/pet.html');
        }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        const rs = readRoleState();
        const dshReady = getDshReady();
        const isAgyBackend = getIsAgyBackend();
        const api = getApi();
        if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
          sendJson({
            mode: currentMode,
            role: rs.role ?? null,
            roleMode: rs.mode ?? 'active',
            dshReady,
            socialV2Paused: socialV2.paused,
          });
          return;
        }
        if (isAgyBackend) {
          try { await api.refreshClientLsStatus?.({ force: false }); } catch {}
        }
        const agyStatus = isAgyBackend ? (api.getLiveStatus?.() ?? null) : null;
        const agyReady = isAgyBackend ? isAgyEngineReady(agyStatus) : false;
        if (agyStatus) agyStatus.engineReady = agyReady;
        sendJson({
          version: PLUGIN_VERSION,
          backend: cfg.backend,
          mode: currentMode,
          closedAgentPreset: getClosedAgentPreset(),
          role: rs.role ?? null,
          roleMode: rs.mode ?? 'active',
          dshReady: isAgyBackend ? (dshReady || agyReady) : dshReady,
          dshConnected: isAgyBackend ? agyReady : dshReady,
          agy: agyStatus,
          ownerQQ: cfg.ownerQQ ?? null,
          allowGroups: cfg.allow?.groups ?? [],
          allowPrivate: cfg.allow?.private ?? [],
          socialV2Paused: socialV2.paused,
          onebot: onebotHealthSnapshot(),
          wechat: wechatHealthSnapshot(),
          ...(() => {
            const liveFfmpegPath = syncLiveFfmpegPathFromDisk(cfg, STATE_DIR ? path.dirname(STATE_DIR) : '');
            const ffmpegInfo = probeFfmpegExecutable({
              ffmpegPath: liveFfmpegPath || null,
              extraRoots: [cfg.wechat?.whaleWebhook?.managedLauncher?.installDir || ''],
            });
            return {
              ffmpeg: ffmpegInfo,
              observability: runtimeMetrics.getSnapshot({
                silenceJudgeStats: silenceJudge.getStats(),
                onebot: { ...onebotHealthSnapshot(), mode: cfg.onebot?.mode || 'hybrid' },
                agy: agyStatus,
                ffmpeg: ffmpegInfo,
                sseClients: globalThis.__catActiveLiveSseStreams?.size || 0,
                sqliteDbPath: path.join(STATE_DIR, 'memory-v2.sqlite'),
                activeSessions: Object.keys(getState().sessions || {}).length,
              }),
            };
          })(),
          bilibili: {
            ...(await biliClient.getStatus({
              verifyOnline: false,
              dailyCommentLimit: cfg.bilibili?.dailyCommentLimit ?? 10,
            })),
            enabled: Boolean(cfg.bilibili?.enabled),
            ownerMid: cfg.bilibili?.ownerMid || '',
            ownerName: cfg.bilibili?.ownerName || '主人',
            pollerRunning: biliRuntime.running,
            lastPollAt: biliRuntime.lastPollAt,
          },
          consolePort: boundBridgePort,
          reverseWsUrl: `ws://127.0.0.1:${boundBridgePort}${cfg.onebot?.reversePath || '/onebot/v11/ws'}`,
          sidecarMode: Boolean(process.env.QQ_CAT_SIDECAR_MODE),
          dataDir: ROOT,
          uiAssetVer: getConsoleAssetVer(),
          pluginVersion: getLocalVersionInfo(CODE_ROOT),
          activity: readActivityTail(100),
        });
        return;
      }
      if (await handleConsoleDoctorRoutes(req, url, {
        readBody,
        sendJson,
        rootDir: ROOT,
        cfg,
        isAgyBackend: getIsAgyBackend(),
        api: getApi(),
        getDshReady,
        isAgyEngineReady,
        onebotHealthSnapshot,
        getSelfUserId,
        boundBridgePort,
        getStateWritable,
        sqliteMemory,
        runtimeDb,
        slowWorkerPool,
        elasticRollover,
        extensionManager,
        botPermissions,
        autoHealWatchdog,
        semanticAux,
        drainSlowRuntimeQueue,
      })) {
        return;
      }
      if (await bridgeRouter(req, res, url, { readBody, sendJson, closedAgentMedia, isLoopback })) {
        return;
      }
      sendJson({ ok: false, error: 'not found' }, 404);
    } catch (error) {
      const status = Number(error?.statusCode) || 500;
      sendJson({ ok: false, error: error?.message ?? String(error) }, status);
    }
  });

  setConsoleServerRef(server);
  server.on('upgrade', (req, socket, head) => {
    try {
      const wechatBot = getWechatBot();
      const bot = getBot();
      if (!wechatBot?.handleUpgrade?.(req, socket, head) && !bot.handleUpgrade(req, socket, head) && !genericAdapter.handleUpgrade(req, socket, head)) {
        socket.destroy();
      }
    } catch {
      try { socket.destroy(); } catch {}
    }
  });
  server.listen(port, '127.0.0.1', () => {
    const actual = server.address()?.port ?? port;
    deps.desktopPetRuntime?.bindServerPort?.(actual, (boundP) => {
      const u = new URL(`http://127.0.0.1:${boundP}/pet`);
      const liveTok = typeof getConsoleToken === 'function' ? String(getConsoleToken() || '').trim() : '';
      if (liveTok) u.searchParams.set('token', liveTok);
      u.searchParams.set('mode', 'popup');
      return u.toString();
    });
    log(`本地桥接与反向 WS 网关已启动：http://127.0.0.1:${actual} (反向 WS: ws://127.0.0.1:${actual}${getCfg().onebot?.reversePath || '/onebot/v11/ws'})`);
  });
  server.on('error', (error) => {
    log(`桥接端口服务错误: ${error?.message ?? error}`);
    if (error?.code === 'EADDRINUSE') {
      if (process.env.QQ_CAT_SIDECAR_MODE) {
        const probe = probeExistingBridgePort(port, (pRes) => {
          pRes.resume();
          if (pRes.statusCode === 200 || pRes.statusCode === 401 || pRes.statusCode === 403) {
            log(`⚠️ 检测到固定桥接端口 ${port} 已有本桥接实例在线，退出当前重复 Sidecar 后端实例以防止双活竞争`);
            releaseLock();
            process.exit(0);
            return;
          }
          log(`⚠️ 固定桥接端口 ${port} 已被外部程序占用，自动改为系统分配空闲端口运行（可在控制台修改 consolePort）`);
          server.listen(0, '127.0.0.1');
        });
        probe.on('error', () => {
          log(`⚠️ 固定桥接端口 ${port} 已被占用，自动改为系统分配空闲端口运行（可在控制台修改 consolePort）`);
          server.listen(0, '127.0.0.1');
        });
        probe.on('timeout', () => {
          probe.destroy();
        });
        return;
      }
      console.error(`[bridge] 桥接端口 ${port} 已被占用（可能已有实例在运行），退出。`);
      process.exit(2);
    }
    process.exit(1);
  });

  const sidecarPort = parseInt(process.env.QQ_CAT_SIDECAR_PORT || '', 10);
  let sidecarServer = null;
  if (Number.isFinite(sidecarPort) && sidecarPort > 0 && sidecarPort !== port) {
    sidecarServer = http.createServer((req, res) => {
      req.__isSidecarPort = true;
      server.emit('request', req, res);
    });
    sidecarServer.on('upgrade', (req, socket, head) => {
      try {
        const wechatBot = getWechatBot();
        const bot = getBot();
        if (!wechatBot?.handleUpgrade?.(req, socket, head) && !bot.handleUpgrade(req, socket, head)) socket.destroy();
      } catch {
        try { socket.destroy(); } catch {}
      }
    });
    sidecarServer.listen(sidecarPort, '127.0.0.1', () => {
      log(`Antigravity 客户端内嵌面板服务已就绪：http://127.0.0.1:${sidecarPort}`);
    });
    sidecarServer.on('error', (err) => {
      log(`Sidecar 面板监听异常: ${err?.message ?? err}`);
    });
  }
  globalThis.__qqCatCloseConsoleServers = () => {
    try { sidecarServer?.closeAllConnections?.(); } catch {}
    try { sidecarServer?.close?.(); } catch {}
    try { server?.closeAllConnections?.(); } catch {}
    try { server?.close?.(); } catch {}
  };
  return server;
}
