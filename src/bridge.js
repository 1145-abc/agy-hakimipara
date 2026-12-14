// Antigravity QQ 猫猫桥接主程序（纯装配层：通用 OneBot v11 ↔ Antigravity CLI & 客户端内嵌 Sidecar 服务）。
//
// 支持 NapCatQQ / Lagrange.OneBot / LLOneBot 等任意标准 OneBot v11 机器人框架，
// 支持反向 WebSocket、正向 WebSocket 与 HTTP API 多模式热切换。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn as spawnDetached } from 'node:child_process';
import { selectRoleText } from './role-card.js';
import { createPromptAuditStore } from './prompt-audit.js';
import { OneBotClient, text } from './onebot-client.js';
import { createOneBotLauncher } from './onebot-launcher.js';
import { unwrap } from './turn-collector.js';
import {
  AgyApiClient, DEFAULT_AGY_MODEL, executeAgyCliPrintTurn, inspectBotAgyHomeCredentials,
  normalizeContextGuardConfig, resolveEffectiveContextGuard, resolveAgyBinary, syncBotAgyHomeCredentials,
} from './agy-client.js';
import { executeExternalChatTurn, isExternalChatBackendMode } from './external-chat-backend.js';
import { CODE_ROOT, ensureRuntimeInitialized } from './runtime-paths.js';
import { BiliAuthError, createBiliClient, normalizeBiliConfig, parseRoamShareTargets } from './bili-client.js';
import { normalizeCompanionConfig } from './companion-state.js';
import { normalizeGroupStyleConfig } from './group-style.js';
import { normalizeDouyinConfig } from './douyin-watch.js';
import { createSharedMemoryStore, normalizeSharedMemoryConfig } from './shared-memory.js';
import { normalizeGenericChannelConfig } from './generic-adapter.js';
import { selectHybridMemories } from './bm25-search.js';
import {
  createGroupWelcomeTracker, createRepeatChainTracker, recordSmartChimeReply,
  transcribeIncomingVoiceSegments,
} from './group-enhancements.js';
import { detectAudioFormat } from './native-media.js';
import { createBotPermissionsManager } from './bot-permissions.js';
import { createSilenceJudge } from './silence-judge.js';
import { isVirtualSystemFriend, isVirtualSystemUid } from './contacts-filter.js';
import { loadMonitor } from './load-monitor.js';
import { createRuntimeMetrics } from './runtime-metrics.js';
import { createSqliteMemoryEngine, sanitizeDisplayName } from './memory-sqlite.js';
import { createMusicClient } from './music-client.js';
import { checkPluginUpdate, getInstalledPluginDir, getLocalVersionInfo, performOnlineUpdate } from './self-updater.js';
import { applySystemProxyToEnv, proxyAwareFetch } from './system-proxy.js';
import {
  archiveClientConversationQuietly, callClientLsRpc, discoverClientLanguageServer,
  executeClientLsTurn,
} from './client-ls-runner.js';
import { mdToPlain, truncateText } from './md-to-plain.js';
import {
  normalizeOwnerProactiveSchedule, normalizeOwnerProactiveState, stripHiddenProactiveTags,
} from './owner-proactive.js';
import {
  parsePlatformKey, makePlatformKey, contactCompositeKey, isGroupSessionKey,
  isPrivateSessionKey,
} from './platform-key.js';
import { evaluateScopedMcpAccess, createElasticRolloverManager, isDefaultInternalSummaryOutput } from './v2-hybrid-speedup.js';
import { createRuntimeDb } from './runtime-db.js';
import { createSlowWorkerPool } from './slow-worker-pool.js';
import { compressImageForSticker } from './media-normalize.js';
import { computeImageDHash, computeImageDHashAsync, importStickerBatch, importStickerBatchAsync } from './sticker-ops.js';
import { SENSITIVE_RE } from './sensitive.js';
import { compactModelMessage, describeAge, sanitizeUntrustedText } from './qq-model-view.js';
import { safeFetchBuffer } from './safe-fetch.js';
import { createMediaPipeline, getImageDimensions, mimeFromBuffer, mimeFromUrl } from './bridge/media-pipeline.js';
import { probeFfmpegExecutable } from './voice-core.js';
import {
  DEFAULT_TTS_CONFIG, DOUBAO_TTS_VOICES, EDGE_TTS_VOICES, GOOGLECLOUD_TTS_VOICES, maskTtsConfig,
  normalizeTtsConfig, synthesizeSpeech,
} from './tts-engine.js';
import { createTrpgStore } from './trpg-dice.js';
import { createFactCheckStore } from './fact-check.js';
import { createReminderStore } from './reminders.js';
import { createBridgeRouter } from './routes/index.js';
import { attachOneBotEventDispatch } from './events/onebot-dispatch.js';
import { createExtensionManager } from './extensions-loader.js';
import { createExtensionMarket } from './extension-market.js';
import { createSemanticAuxClient, maskSemanticAuxConfig, normalizeSemanticAuxConfig } from './semantic-backend.js';
import {
  DESKTOP_PET_SESSION_KEY,
  createDesktopPetChatRunner,
  createDesktopPetRuntime,
  normalizeDesktopPetConfig,
} from './desktop-pet.js';
import { createIdentityResolver } from './identity-links.js';
import { sanitizeForwardId } from './forward.js';
import { loadSlang } from './slang-learner.js';
import {
  loadStickerStore, saveStickerStore, normalizeStickerEntry, findSticker, stickerForScope,
  applyStickerNote, normalizeNoteScope, noteScopeVisible, getStickerPrivacyScope,
} from './sticker-lib.js';
import { createRefImageStore } from './ref-image-lib.js';
import {
  ROLE_NAME_MAX, ROLE_CONTENT_MAX_BYTES, ROLE_INJECT_MAX_CHARS_DEFAULT, PRESET_NAMES,
  applyRoleInjectLimit, createRoleAndPresetFileManager,
} from './bridge/role-preset-files.js';
import {
  VALID_MODES, normalizeModeInput, settingFromDshNamespace, readJsonSafe, readConfigObject,
  atomicWriteText, atomicWriteJson, SILENT_MARKER, isSilentMarker, isSendToolName,
  SPACE_SPLIT_HINT, DIRECTION_HINT, agyEffortOptions, normalizeReasoningEffort, escapeCqText,
  unquoteJsonString, sanitizeRoleName, normalizeOwnerQQ, ignoredSender, normalizeWechatConfig,
  boundedTimerDelay, sleep, convKey, withTimeout, segmentsToText,
  createBootstrapFsAndLockManager,
} from './bridge/bootstrap-fs-and-lock.js';
import {
  SEND_TIMEOUT_MS, DSH_CONTROL_TIMEOUT_MS, BOUND_SESSION_ID_RE, APPROVE_WORDS, REJECT_WORDS,
  createConfigAndTokenGuard,
} from './bridge/config-and-token-guard.js';
import { createStickerLibraryRuntime } from './bridge/sticker-library-runtime.js';
import { createVoiceAndMusicRuntime } from './bridge/voice-and-music-runtime.js';
import { createMediaAndVoiceActions } from './bridge/v2-media-and-voice-actions.js';
import { createStickerCollectAndNotesRuntime } from './bridge/sticker-collect-and-notes.js';
import { createSlangRuntime } from './bridge/slang-runtime.js';
import { createDeliveryCursorManager } from './bridge/delivery-cursors.js';
import { createCompanionAndSlowRuntime } from './bridge/companion-and-slow-runtime.js';
import { createBiliPollRuntime } from './bridge/bili-poll-runtime.js';
import { createBiliAndReminderRuntime } from './bridge/bili-and-reminder-scheduler.js';
import { createTokenAndModeLifecycle } from './bridge/token-and-mode-lifecycle.js';
import { createContactsAndSessionRunner } from './bridge/contacts-and-session-runner.js';
import { renderConsoleAuthHtml, handleConsoleDoctorRoutes } from './bridge/console-shell.js';
import { startConsoleServerRuntime } from './bridge/console-server-runtime.js';
import { createSendChainAndPromptQueue } from './bridge/qq-send-chain-and-prompt-queue.js';
import { createBurstAndV2Sender } from './bridge/burst-and-v2-sender.js';
import { createWakeAndRoleHelpers } from './bridge/social-v2-wake-and-role-helpers.js';
import { createOwnerProactiveScheduler } from './bridge/owner-proactive-scheduler.js';
import { createSocialV2Persistence } from './bridge/social-v2-persistence.js';
import { createSocialV1Engine } from './bridge/social-v1-engine.js';
import { createGroupMemberAndReplyResolver } from './bridge/group-member-reply-resolver.js';
import { createSnapshotAndNoticesRuntime } from './bridge/social-v2-snapshot-and-notices.js';
import { createAuditAndToolLogManager } from './bridge/audit-and-tool-log.js';
import { createWakePromptAndScheduler } from './bridge/wake-prompt-and-scheduler.js';
import { createIncomingCommandAndChatHandler } from './bridge/incoming-command-and-chat-handler.js';
import { createMuxAndNoticeRuntime } from './bridge/mux-and-notice-runtime.js';
import { createRemoteTaskRunner } from './remote-task-runner.js';
import { createJoinRequestManager } from './join-requests.js';

for (const stream of [process.stdout, process.stderr]) {
  stream?.on?.('error', (err) => {
    if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') return;
    throw err;
  });
}

const RUNTIME_PATHS = ensureRuntimeInitialized();
const ROOT = RUNTIME_PATHS.dataDir;
const PLUGIN_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(CODE_ROOT, 'package.json'), 'utf8'));
    return String(pkg?.version || '').trim() || '3.0.7';
  } catch {
    return '3.0.7';
  }
})();

const STATE_DIR = path.join(ROOT, 'state');
const STATE_FILE = path.join(STATE_DIR, 'sessions.json');
const ROLE_STATE_FILE = path.join(STATE_DIR, 'current-role.json');
const SLANG_FILE = path.join(STATE_DIR, 'slang.json');
const SLANG_SESSION_FILE = path.join(STATE_DIR, 'slang-session.json');
const SOCIAL_V2_FILE = path.join(STATE_DIR, 'social-v2.json');
const INITIAL_PROMPTS_FILE = path.join(STATE_DIR, 'initial-prompts.json');
const STICKER_FILE = path.join(STATE_DIR, 'stickers.json');
const SHARED_MEMORY_FILE = path.join(STATE_DIR, 'shared-memory.json');
const FEEDBACK_FILE = path.join(STATE_DIR, 'feedback.json');
const TOOL_LOG_FILE = path.join(STATE_DIR, 'tool-calls.jsonl');
const TOKEN_USAGE_FILE = path.join(STATE_DIR, 'token-usage.jsonl');
const ACTIVITY_LOG = path.join(STATE_DIR, 'qq-activity.log');
const BRIDGE_LOG = path.join(STATE_DIR, 'bridge.log');

let state = { sessions: {} };
let stateDirHardened = null;
let roleInjectMaxChars = ROLE_INJECT_MAX_CHARS_DEFAULT;
let modelSelectionEpoch = 0;

const {
  getConsoleAssetVer, createCappedLogger, log, appendActivity, readActivityTail,
  loadOrCreateConsoleToken, loadOrCreateDesktopOwnerToken, hardenStateDirAcl,
  safeResolveAgyBinary, readRoleState, writeRoleState, resolveSessionRole,
  setSessionRoleOverride, loadState, saveState, getStateWritable, acquireLock, releaseLock,
} = createBootstrapFsAndLockManager({
  ROOT, CODE_ROOT, PLUGIN_VERSION, STATE_DIR, STATE_FILE, ROLE_STATE_FILE, ACTIVITY_LOG,
  BRIDGE_LOG,
  getRolesDir: () => ROLES_DIR,
  canonicalV2Key: (k) => canonicalV2Key(k),
  redactSensitiveText: (t) => redactSensitiveText(t),
  setStateDirHardened: (v) => { stateDirHardened = v; },
  getState: () => state,
  setState: (s) => { state = s; },
});

const {
  ROLES_DIR, PRESET_BACKUP_DIR, roleFilePath, roleWarnings, roleSummaries, validateRoleName,
  validateRoleContent, readRoleContent, writeRoleContent, knownPresetName, catAgentsMdPath,
  readPresetPromptText, backupPresetFile, listPresetBackups, presetStatus, presetPromptWarnings,
} = createRoleAndPresetFileManager({
  rootDir: ROOT,
  codeRoot: CODE_ROOT,
  stateDir: STATE_DIR,
  atomicWriteText,
  sanitizeRoleName: (raw) => sanitizeRoleName(raw),
  getRoleInjectMaxChars: () => roleInjectMaxChars,
});

let lateResolveOwnerWechatUid = () => '';
const {
  KNOWN_AGENT_TOKENS, CONVERSATION_TOKENS, EXTRA_PROTECTED_TOKENS, rememberAgentToken,
  forgetAgentToken, rememberProtectedCredential, hasKnownTokenFragment, redactSensitiveText,
  loadConfig, extractMediaFromSegments, matchesPlatformScopedList, allowed, canonicalV2Key,
  encodeSelfKey,
} = createConfigAndTokenGuard({
  ROOT, safeResolveAgyBinary,
  setRoleInjectMaxChars: (v) => { roleInjectMaxChars = v; },
  resolveOwnerWechatUid: () => lateResolveOwnerWechatUid(),
  log,
});

// ── 主流程装配层 ────────────────────────────────────────────────────────────
async function main() {
  const proxyBoot = applySystemProxyToEnv(process.env, { includeNodeUseEnvProxy: true });
  const cfg = loadConfig();
  fs.mkdirSync(STATE_DIR, { recursive: true });
  hardenStateDirAcl();
  acquireLock();
  if (proxyBoot?.applied && proxyBoot.proxyUrl) {
    log(`[proxy] 已自动继承系统代理 ${proxyBoot.proxyUrl}（来源=${proxyBoot.source}，本地回环与内网直连）`);
  }
  loadState();

  // ── 共享可变状态与容器声明（消除跨模块工厂 TDZ） ─────────────────────────
  const randInt = (min, max) => {
    if (min > max) [min, max] = [max, min];
    return Math.floor(min + Math.random() * (max - min + 1));
  };

  let bot = null;
  let wechatBot = null;
  let wechatLauncher = null;
  let onebotLauncher = null;
  let joinRequestManager = null;
  let consoleServerRef = null;
  let dshReady = false;
  let currentMode = 'chat';
  let modeKnown = false;
  let closedAgentPreset = '';
  let dshPresetIds = [];
  let dshDefaultPreset = '';
  let sessionEpoch = 0;
  let pending = new Map();
  let selfNickname = 'deepseek';
  let selfDisplayName = '';
  let selfUserId = '';

  let slangEntries = [];
  let slangStoreWritable = true;
  try {
    slangEntries = loadSlang(SLANG_FILE, { onCorrupt: (message) => log(`⚠️ ${message}`) });
  } catch (error) {
    slangStoreWritable = false;
    log(`⚠️ 黑话库加载失败，已暂停写入以免覆盖磁盘数据（修好后重启即可恢复）：${error?.message ?? error}`);
  }
  const slangWindows = new Map();
  const slangExtractionCooldowns = new Map();
  const slangSubmitTimes = new Map();
  const feedbackTimes = new Map();
  const turnNoticeTimes = new Map();
  const slangResearchingIds = new Set();
  const learnerSessions = new Set();
  const learnerCollectors = new Map();
  const learnerWaiters = new Map();
  let slangLearnerSessionId = null;
  let slangResearchCooldownAt = 0;
  const SLANG_RESEARCH_COOLDOWN_MS = 10 * 60 * 1000;

  let stickerEntries = [];
  let stickerStoreWritable = true;
  try {
    stickerEntries = loadStickerStore(STICKER_FILE);
  } catch (error) {
    stickerStoreWritable = false;
    log(`⚠️ 表情库读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
  }
  const BUILTIN_STICKERS_DIR = path.join(CODE_ROOT, 'assets', 'stickers');
  const USER_STICKERS_DIR = path.join(ROOT, 'assets', 'stickers');
  const refImageStore = createRefImageStore({ rootDir: ROOT, atomicWriteJson, log });

  const ACTIVE_WAIT_LEASE_MS = 15 * 60 * 1000;
  const TURN_BUSY_LEASE_MS = 15 * 60 * 1000;
  const RESTORED_TURN_GRACE_MS = 45 * 1000;
  const SILENT_TURN_TIMEOUT_MS = 300000;
  const MAX_SEEN_MESSAGE_IDS = 500;
  const ROLE_SNAPSHOTS_DIR = path.join(STATE_DIR, 'role-snapshots');
  const ROLE_INJECT_FILE = path.join(STATE_DIR, 'role-inject.json');
  const CONTACTS_CACHE_FILE = path.join(STATE_DIR, 'contacts-cache.json');
  const WECHAT_ID_MAP_FILE = path.join(STATE_DIR, 'wechat-id-map.json');

  const collectors = new Map();
  const sendToolSucceededSessions = new Set();
  const v2TurnStartAt = new Map();
  const toolCallNames = new Map();
  const pendingSendToolCalls = new Map();
  const pendingWakeKeys = new Set();
  const activeTurnReadOnlyLeases = new Map();
  const hostLookupUsedKeys = new Set();
  const activeWaits = new Map();
  const turnLeaseNoted = new Set();
  const pendingWakeLeaseTimers = new Map();
  const wakeConfigUpdatedKeys = new Set();
  const markReadCalledKeys = new Set();
  const wakeConfigMissCount = new Map();
  const sessionPromises = new Map();
  const promptQueues = new Map();
  const pendingCarryoverReasons = new Map();
  const genericWakeCounter = new Map();
  const genericChannelLocks = new Map();
  const pendingNcmEventByKey = new Map();
  const messageMediaStore = new Map();
  const seenForwardIds = new Map();
  const seenMessageIds = new Set();
  const forwardMediaRefs = new Map();
  const sessionTransportMap = new Map();
  const qqEntityIds = { groups: new Set(), friends: new Set() };
  const wechatEntityIds = { groups: new Set(), friends: new Set() };
  const modelAppliedSessions = new Map();

  const social = {
    states: new Map(),
    recentMessages: new Map(),
    pendingSummaries: new Map(),
    silentContext: new Map(),
    loopTimer: null,
    silentTurns: new Map(),
    pendingTimers: new Map(),
    exitingSessions: new Set(),
  };
  const socialV2 = {
    conversations: new Map(),
    quarantinedConversations: new Map(),
    paused: false,
  };
  const biliRuntime = {
    running: false,
    busy: false,
    roamBusy: false,
    lastPollAt: '',
    lastRoamCheckAt: 0,
    lastError: '',
    timer: null,
    wakeCounter: new Map(),
    sessionTokens: new Map(),
    activeTurns: new Map(),
    commentTargets: new Map(),
    pendingRoamCovers: new Map(),
  };
  const wechatHealth = {
    connected: false,
    accountOnline: null,
    selfId: '',
    nickname: '',
    lastPacketAt: 0,
    lastError: '',
  };
  const onebotHealth = {
    connected: false,
    lastPacketAt: 0,
    lastPacketKind: '',
    accountOnline: null,
    good: null,
    goodSource: '',
    goodError: '',
    goodCheckedAt: 0,
    degraded: false,
    reason: '',
  };
  const memContactsCache = {
    at: 0,
    hydrated: false,
    friends: [],
    groups: [],
    friendMap: new Map(),
    groupMap: new Map(),
    friendPlatformMap: new Map(),
    groupPlatformMap: new Map(),
    dismissedFriendUids: new Set(),
    quarantinedContacts: [],
  };
  let findSocialV2StateReadOnly = (k) => socialV2.conversations.get(k) || null;

  if (!cfg.allow.private.length && !cfg.allow.groups.length && cfg.allowAllWhenEmpty) {
    log('⚠️  白名单为空且 allowAllWhenEmpty=true：将转发所有私聊/群聊消息给 agent');
  } else if (!cfg.allow.private.length && !cfg.allow.groups.length) {
    log(`⚠️  白名单为空且 allowAllWhenEmpty=false：不会响应任何 QQ 消息。请在 config.json 填 allow.private / allow.groups，或在控制台 http://127.0.0.1:${cfg.consolePort} 填写白名单`);
  }
  if (!cfg.ownerQQ) {
    log('⚠️  未配置 ownerQQ：审批/管理命令/封闭 agent 模式将全部不可用。请在 config.json 或控制台「访问与安全」页填写管理员 QQ');
  }
  if (cfg.socialV2?.voice?.allowAbsolutePath === true) {
    log('ℹ️  socialV2.voice.allowAbsolutePath=true 已不再放宽 AI 通道：AI 发的语音始终只允许来自语音库（库外文件请用语音工具/CLI 发送）');
  }

  // ── 推理引擎客户端、插件沙箱与媒体管线 ───────────────────────────────────
  const isAgyBackend = cfg.backend !== 'dsh';
  const reverse = new Map();
  for (const [key, sessionId] of Object.entries(state.sessions)) reverse.set(sessionId, key);
  if (isAgyBackend) {
    cfg.dsh.provider = 'antigravity';
    cfg.dsh.model = cfg.agy.model;
    cfg.dsh.reasoningEffort = cfg.agy.effort;
  }
  cfg.agy.contextGuard = normalizeContextGuardConfig(cfg.agy?.contextGuard);
  const startupBotAgyHome = String(cfg.agy?.botAgyHome || process.env.BOT_AGY_HOME || '').trim();
  if (startupBotAgyHome) {
    try {
      const preCreds = inspectBotAgyHomeCredentials(startupBotAgyHome);
      if (!preCreds.hasCredentials) {
        const bootSync = syncBotAgyHomeCredentials({
          targetHomeDir: startupBotAgyHome,
          dataDir: ROOT,
          workspaceDir: cfg.agy.workspaceDir,
        });
        if (bootSync.ok && bootSync.syncedCount > 0) {
          log(`[botAgyHome] 已自动为独立隔离目录同步桌面端登录凭据 (files=${bootSync.syncedCount}, hasCreds=${bootSync.hasCredentials})`);
        }
      }
    } catch {}
  }

  const api = new AgyApiClient({
    backendMode: cfg.agy?.backendMode || 'auto',
    performance: cfg.agy?.performance,
    recordPerformance: (...args) => runtimeMetrics.recordPerformance(...args),
    binaryPath: cfg.agy.binaryPath,
    dataDir: ROOT,
    botAgyHome: startupBotAgyHome,
    workspaceDir: cfg.agy.workspaceDir,
    stateFile: path.join(STATE_DIR, 'agy-sessions.json'),
    defaultModel: cfg.agy.model,
    defaultEffort: cfg.agy.effort,
    turnTimeoutMs: cfg.agy.turnTimeoutMs,
    maxThinkingMs: cfg.agy.maxThinkingMs,
    maxThinkingChars: cfg.agy.maxThinkingChars,
    warmIdleTtlMs: cfg.agy.warmIdleTtlMs,
    maxConcurrentTurns: cfg.agy?.maxConcurrentTurns ?? 2,
    contextGuard: cfg.agy.contextGuard,
    externalApi: cfg.agy?.externalApi,
    log,
    resolveKey: (sid) => reverse.get(sid)
      || (String(sid || '').startsWith('bili-') ? String(sid) : '')
      || (learnerSessions.has(sid) || (slangLearnerSessionId && sid === slangLearnerSessionId) ? 'slang:learner' : ''),
    resolveSessionToken: (sid) => {
      const k = reverse.get(sid)
        || (String(sid || '').startsWith('bili-') ? String(sid) : '')
        || (learnerSessions.has(sid) || (slangLearnerSessionId && sid === slangLearnerSessionId) ? 'slang:learner' : '');
      if (!k) return '';
      const v2st = findSocialV2StateReadOnly(k);
      if (v2st?.agentToken) return String(v2st.agentToken);
      if (biliRuntime.sessionTokens.has(k)) return String(biliRuntime.sessionTokens.get(k) || '');
      if (/^(?:bili-dm:\d{1,20}|bili-inbox:\d{1,20}|bili-roam(?:-comment)?)$/.test(k)) {
        return getBiliSessionToken(k);
      }
      return '';
    },
    resolveMcpProfile: (sid) => {
      const k = reverse.get(sid) || '';
      if (!k) return '';
      if (isGroupSessionKey(k)) {
        return cfg.socialV2?.fastPath?.scopedReadOnlyMcp === true ? 'group_readonly' : 'group_scoped';
      }
      return 'full';
    },
  });

  const extensionManager = createExtensionManager({
    extensionsDir: path.join(ROOT, 'extensions'),
    stateDir: STATE_DIR,
    sandboxHomeDir: path.join(STATE_DIR, 'plugin-sandbox-home'),
    log,
  });
  await extensionManager.init();
  extensionManager.startWatch();
  globalThis.__qqCatStopExtensions = () => {
    try { extensionManager.close?.(); } catch {}
    try { extensionManager.stopWatch(); } catch {}
  };

  const extensionMarket = createExtensionMarket({
    extensionManager,
    localCatalogDir: path.join(CODE_ROOT, 'market-catalog'),
    getConfig: () => cfg,
    saveMarketConfig: (nextMarketCfg) => {
      const configFile = path.join(ROOT, 'config.json');
      const disk = readConfigObject(configFile);
      const nextDisk = {
        ...disk,
        extensions: {
          ...(disk.extensions && typeof disk.extensions === 'object' ? disk.extensions : {}),
          market: nextMarketCfg,
        },
      };
      atomicWriteJson(configFile, nextDisk);
      if (!cfg.extensions || typeof cfg.extensions !== 'object') cfg.extensions = {};
      cfg.extensions.market = nextMarketCfg;
    },
    pluginVersion: getLocalVersionInfo()?.version || '3.5.0',
    log,
  });
  void api.refreshClientLsStatus({ force: true }).catch(() => {});

  async function fetchModelCatalog() {
    try {
      return await api.callUnary('session.modelCatalog', {});
    } catch (error) {
      const message = String(error?.message ?? error);
      if (!/not.?found|unknown|unsupported|404|invalid server-response/i.test(message)) throw error;
      return api.callUnary('session.models', {});
    }
  }

  const {
    MAX_MEDIA_COUNT, MAX_MEDIA_BYTES, MAX_MEDIA_PIXELS, MAX_MEDIA_STORE_PER_KEY,
    MEDIA_FETCH_ALLOW_PORTS, toModelMedia, fetchOneBotImage, fetchOneBotAvBuffer,
    fetchFaceMedia, resolveMediaList, fetchMediaData, mediaHintFor, findMessageMedia,
  } = createMediaPipeline({
    getCfg: () => cfg,
    getCurrentMode: () => currentMode,
    getBot: () => bot,
    getBotForMedia: (media, opts) => {
      const fileRef = String(media?.file || '');
      const hasSessionKey = Boolean(opts?.sessionKey && String(opts.sessionKey).trim());
      let resolved = null;
      if (hasSessionKey) {
        resolved = resolveSessionPlatform(opts.sessionKey);
        if (!resolved.ok) return null;
      }
      if (fileRef.startsWith('wximg_')) {
        if (resolved && resolved.platform !== 'wechat') return null;
        return wechatBot || null;
      }
      if (resolved) return resolved.platform === 'wechat' ? (wechatBot || null) : bot;
      return bot;
    },
    getSocialV2: () => socialV2,
    getSocialV2State: (k) => getSocialV2State(k),
    getMessageMediaStore: () => messageMediaStore,
    extractMediaFromSegments, log,
  });

  // ── 记忆、权限、弹性轮转与快慢通道数据库 ─────────────────────────────────
  cfg.sharedMemory = normalizeSharedMemoryConfig(cfg.sharedMemory);
  const sharedMemory = createSharedMemoryStore({
    filePath: SHARED_MEMORY_FILE,
    getConfig: () => cfg.sharedMemory,
  });

  const {
    resolveOwnerWechatUid, isOwnerQqSessionKey, isOwnerWechatSessionKey, isOwnerChatSessionKey,
    isOwnerPrivateSessionKey, isOwnerUser, getOwnerInteropContext, getResolvedIdentityLinks,
    resolveLinkedPeer,
  } = createIdentityResolver({
    getCfg: () => cfg,
    getWechatFriends: () => [
      ...(Array.isArray(memContactsCache?.friends) ? memContactsCache.friends : []),
      ...(Array.isArray(state?.contacts?.friends) ? state.contacts.friends : []),
    ],
    getWechatIdMap: () => {
      const raw = readJsonSafe(WECHAT_ID_MAP_FILE, null);
      return raw?.entries && typeof raw.entries === 'object' ? raw.entries : raw;
    },
    getWechatEntityIds: () => wechatEntityIds,
  });
  lateResolveOwnerWechatUid = resolveOwnerWechatUid;

  function isOwnerBiliSessionKey(sessionKey) {
    const ownerMid = String(cfg.bilibili?.ownerMid || '').trim();
    return Boolean(ownerMid && sessionKey === `bili-dm:${ownerMid}`);
  }

  function v2ToolEnabled(flag) {
    return cfg.socialV2?.tools?.[flag] !== false;
  }

  const v2SessionAllowed = (key) => {
    if (!isSessionAllowedInCurrentMode(key)) return false;
    if (currentMode !== 'closed-agent') return true;
    const parsed = parsePlatformKey(key);
    return Boolean(parsed && allowed(parsed.kind, parsed.id, cfg, parsed.platform));
  };

  cfg.bilibili = normalizeBiliConfig(cfg.bilibili);
  const biliClient = createBiliClient({ dataDir: ROOT });
  const musicClient = createMusicClient({ dataDir: ROOT, log });
  const repeatChain = createRepeatChainTracker();
  const groupWelcomeTracker = createGroupWelcomeTracker();
  const trpgStore = createTrpgStore(STATE_DIR);
  const factCheckStore = createFactCheckStore(STATE_DIR);
  const reminderStore = createReminderStore({ filePath: path.join(STATE_DIR, 'reminders.json'), log });

  const factCheckAutoCooldown = new Map();
  const pendingFactCheckPrevCooldown = new Map();
  const pendingFactCheckByKey = new Map();
  function rollbackFactCheckAutoCooldown(key, reason) {
    if (String(reason ?? '').split(':')[0] !== 'fact_check_auto') return;
    if (!pendingFactCheckPrevCooldown.has(key)) return;
    const prev = pendingFactCheckPrevCooldown.get(key);
    pendingFactCheckPrevCooldown.delete(key);
    if (Number.isFinite(prev) && prev > 0) {
      factCheckAutoCooldown.set(key, prev);
    } else {
      factCheckAutoCooldown.delete(key);
    }
  }
  function clearPendingFactCheckCooldown(key, reason) {
    if (String(reason ?? '').split(':')[0] === 'fact_check_auto') {
      pendingFactCheckPrevCooldown.delete(key);
    }
  }
  const botPermissions = createBotPermissionsManager({ stateDir: STATE_DIR, atomicWriteJson });
  const silenceJudge = createSilenceJudge(cfg.socialV2?.silenceJudge);
  loadMonitor.enable(cfg.agy?.performance?.metrics !== false);
  const runtimeMetrics = createRuntimeMetrics();
  const promptAudit = createPromptAuditStore({ maxEntries: 40 });
  const sqliteMemory = createSqliteMemoryEngine({
    stateDir: STATE_DIR,
    affectionConfig: cfg.socialV2?.affection,
    getOwnerQq: () => cfg.ownerQQ,
    getOwnerWechatId: () => resolveOwnerWechatUid(),
    getIdentityLinks: () => getResolvedIdentityLinks({ includeUnresolved: false }),
    getMoodState: () => (typeof companionState !== 'undefined' ? companionState?.getState?.() : null), getRoleText: (sc) => roleHintForMode(sc),
    log,
  });
  globalThis.__sqliteMemoryClose = () => sqliteMemory.close();

  const runtimeDb = createRuntimeDb({ stateDir: STATE_DIR, log });
  const slowWorkerPool = createSlowWorkerPool({
    enabled: cfg.socialV2?.fastPath?.workerOffload !== false,
    log,
  });

  const SEMANTIC_AUX_WS_DIR = path.join(STATE_DIR, 'semantic-aux-workspace');
  try { fs.mkdirSync(SEMANTIC_AUX_WS_DIR, { recursive: true }); } catch {}
  let activeSemanticAuxTurns = 0;

  const semanticAux = createSemanticAuxClient({
    getConfig: () => cfg.semanticAux,
    antigravityChatFn: async ({ model, prompt, timeoutMs }) => {
      activeSemanticAuxTurns += 1;
      try {
        const targetModel = model || cfg.agy?.model || DEFAULT_AGY_MODEL;
        const backendMode = String(cfg.agy?.backendMode || 'auto').toLowerCase();
        const cliBin = resolveAgyBinary(cfg.agy?.binaryPath || '', { dataDir: ROOT });
        const runCliFallback = () => executeAgyCliPrintTurn({
          binaryPath: cliBin,
          dataDir: ROOT,
          workspaceDir: SEMANTIC_AUX_WS_DIR,
          botAgyHome: cfg.agy?.botAgyHome || process.env.BOT_AGY_HOME || '',
          model: targetModel,
          effort: cfg.agy?.effort || 'low',
          promptText: prompt,
          timeoutMs: timeoutMs || 45_000,
        });
        const runClientLs = async () => {
          let convId = '';
          try {
            try { fs.mkdirSync(SEMANTIC_AUX_WS_DIR, { recursive: true }); } catch {}
            const res = await executeClientLsTurn({
              workspaceDir: SEMANTIC_AUX_WS_DIR,
              stateDir: STATE_DIR,
              sessionKey: 'semantic-aux',
              model: targetModel,
              promptText: prompt,
              timeoutMs: timeoutMs || 45_000,
              log: () => {},
              onConversationId: (id) => { convId = id; },
            });
            convId = res?.conversationId || convId;
            return res?.response || '';
          } finally {
            if (convId) {
              void archiveClientConversationQuietly(convId, { tags: ['qq-cat', 'semantic-aux'] }).catch(() => {});
            }
          }
        };

        const runExt = (prov, isFb = false) => executeExternalChatTurn({ provider: prov, extCfg: api.getExternalApiConfig({ maskSecret: false }), isQuotaFallback: isFb, promptText: prompt, workspaceDir: SEMANTIC_AUX_WS_DIR, stateDir: STATE_DIR, timeoutMs: timeoutMs || 45_000, fetchImpl: proxyAwareFetch });
        try { fs.mkdirSync(SEMANTIC_AUX_WS_DIR, { recursive: true }); } catch {}
        if (isExternalChatBackendMode(backendMode)) return (await runExt(backendMode, false))?.response || '';
        if (backendMode === 'agy-cli') return (await runCliFallback())?.response || '';
        if (backendMode === 'client-ls') return await runClientLs();
        try {
          return await runClientLs();
        } catch (lsErr) {
          if (cliBin) {
            log(`[semantic-aux] 客户端 LS 不可用 (${lsErr?.message ?? lsErr})，自动回退 agy --print 单轮执行`);
            return (await runCliFallback())?.response || '';
          }
          const fbExt = api.getFallbackExternalBackend?.();
          if (fbExt) return (await runExt(fbExt, true))?.response || '';
          throw lsErr;
        }
      } finally {
        activeSemanticAuxTurns = Math.max(0, activeSemanticAuxTurns - 1);
      }
    },
    log,
  });

  const elasticRollover = createElasticRolloverManager({
    defaultPreWashLeadTurns: Number(cfg.agy?.contextGuard?.preWashLeadTurns) || 4,
    maxActiveGroupPool: Number(cfg.agy?.contextGuard?.maxActiveGroupPool) || 5,
    summarizeFn: async (targetKey, stObj) => {
      const guard = resolveEffectiveContextGuard(cfg.agy?.contextGuard, targetKey);
      if (guard.isPrivateOverride) return compressPrivateSessionSummaryV2(targetKey, stObj, guard);
      if (!cfg.semanticAux?.enabled || typeof semanticAux?.chatJson !== 'function') return '';
      const unreadSeqs = new Set((Array.isArray(stObj?.unread) ? stObj.unread : []).map((u) => u?.seq).filter(Boolean));
      const readHist = (Array.isArray(stObj?.recentMessages) ? stObj.recentMessages : []).filter((m) => m && !unreadSeqs.has(m.seq)).slice(-28);
      if (readHist.length < 4) return '';
      const lines = readHist.map((m) => {
        const who = m.isSelf ? '猫猫' : (m.isOwner ? '管理员' : sanitizeUntrustedText(m.sender || '群友'));
        const txt = truncateText(sanitizeUntrustedText(String(m.plain || m.text || '')), 140);
        return txt ? `${who}: ${txt}` : '';
      }).filter(Boolean);
      if (lines.length < 4) return '';
      const res = await semanticAux.chatJson({
        systemPrompt: '你是群聊/私聊高密度接力摘要助手。请将下方对话浓缩为 220 字以内的中文接力摘要，输出 JSON：{"summary":"重点保留当前未完结话题、活跃发言人、双方约定与猫猫刚才的态度"}。严禁编造事实。',
        userPrompt: `会话: ${targetKey}\n近期对话:\n${lines.join('\n')}`,
        timeoutMs: 3500,
      });
      return String(res?.summary || '').trim();
    },
    onEvictGroup: (evictedKey) => {
      const sid = state.sessions[evictedKey];
      if (sid && isAgyBackend) {
        try { api._closeWarmProcess?.(sid); } catch {}
      }
    },
    log,
  });
  globalThis.__runtimeDbClose = () => {
    try { slowWorkerPool.close(); } catch {}
    try { runtimeDb.close(); } catch {}
  };

  const {
    genericAdapter, ncmTogether, companionState, agyDailySchedule, groupStyleManager,
    currentEmbeddingModelLabel, embedSingleFactQuietly, runSleepWithSemantic,
    drainSlowRuntimeQueue, autoHealWatchdog, douyinCdp, douyinWatch,
    qzoneClient, runAutonomousQzonePost, syncQzoneAutoScheduler, stopQzoneAutoScheduler,
  } = createCompanionAndSlowRuntime({
    ROOT, CODE_ROOT, STATE_DIR,
    getCfg: () => cfg,
    getApi: () => api,
    getBot: () => bot,
    getIsAgyBackend: () => isAgyBackend,
    getDshReady: () => dshReady,
    getCurrentMode: () => currentMode,
    getSocialV2: () => socialV2,
    getSelfDisplayName: () => selfDisplayName,
    getSelfUserId: () => selfUserId,
    getSemanticAux: () => semanticAux,
    getFetchMediaData: () => fetchMediaData,
    proxyAwareFetch, genericWakeCounter, genericChannelLocks, pendingNcmEventByKey,
    learnerSessions, learnerCollectors,
    waitLearnerTurn: (...a) => waitLearnerTurn(...a),
    ensureChatModel: (...a) => ensureChatModel(...a),
    currentRoleHintV2: (...a) => currentRoleHintV2(...a),
    sharedMemory, refImageStore, runtimeDb, slowWorkerPool, sqliteMemory, readRoleState,
    readRoleContent, readJsonSafe, atomicWriteJson, convKey, canonicalV2Key,
    isSessionAllowedInCurrentMode: (k) => isSessionAllowedInCurrentMode(k),
    ensureWakeableV2: (...a) => ensureWakeableV2(...a),
    getSocialV2State: (k) => getSocialV2State(k),
    saveSocialV2State: (...a) => saveSocialV2State(...a),
    sendWakePromptV2: (...a) => sendWakePromptV2(...a),
    isSilentMarker, hasKnownTokenFragment, rememberProtectedCredential,
    resolveSelfAvatarPath: (...a) => resolveSelfAvatarPath(...a),
    redactKnownTokensOnly: (t) => redactKnownTokensOnly(t),
    isOwnerUpdateNotifyDisabled: () => cfg.updater?.notifyOwnerQQ !== true,
    appendActivity, log,
  });

  agyDailySchedule.startAutoScheduler();
  globalThis.__qqCatStopAgySchedule = () => {
    stopQzoneAutoScheduler?.();
    return agyDailySchedule.stopAutoScheduler();
  };
  globalThis.__qqCatStopDouyin = () => {
    douyinWatch.stopChatPoller?.();
    return douyinWatch.stopAutonomousWatch('桥接退出', { pauseBrowser: true });
  };

  // ── 投递游标、模式生命周期与发送链/投递队列 ──────────────────────────────
  const {
    markTurnStarted, markTurnDelivered, forgetDeliveryCursor, handleSessionSnapshot,
    replayDeferredDeliveries,
  } = createDeliveryCursorManager({
    stateDir: STATE_DIR,
    reverse, readJsonSafe, atomicWriteJson, isSendToolName,
    getCurrentMode: () => currentMode,
    getModeKnown: () => modeKnown,
    isCurrentSession: (k, sid) => isCurrentSession(k, sid),
    mdToPlain, isSilentMarker,
    shouldBlockSilentReply: (k) => shouldBlockSilentReply(k),
    shouldAuditKey: (k) => shouldAuditKey(k),
    sensitiveRe: SENSITIVE_RE,
    hasKnownTokenFragment,
    sendToQQ: (...a) => sendToQQ(...a),
    lastSendSucceeded: (k) => lastSendSucceeded(k),
    appendActivity,
    recordSessionSnapshot: (sid, snap) => recordSessionSnapshot(sid, snap),
    log,
  });

  const {
    priceTable, tokenLedger, sessionModels, recordSessionUsage, recordSessionSnapshot,
    armPendingWakeLease, disarmPendingWakeLease, clearAllPendingWakeLeases, queued,
    queuedHintAt, QUEUE_MAX, getLastMode, setLastMode, sendQueueHintOnce, enqueueForRetry,
    refreshMode, refreshPresetList, modeAllowed, resolvePresetName, modePreset,
    isSessionAllowedInCurrentMode, sessionPolicy, isCurrentSession, stopRetiredSessionWork,
    retireSession, reconcileSessionPolicies, isAgyEngineReady, checkDsh, startDshWatch,
  } = createTokenAndModeLifecycle({
    STATE_DIR, TOKEN_USAGE_FILE, TURN_BUSY_LEASE_MS, RESTORED_TURN_GRACE_MS,
    DSH_CONTROL_TIMEOUT_MS,
    getCfg: () => cfg,
    getState: () => state,
    getApi: () => api,
    getIsAgyBackend: () => isAgyBackend,
    reverse, learnerSessions,
    getSlangLearnerSessionId: () => slangLearnerSessionId,
    runtimeDb, collectors, v2TurnStartAt, turnLeaseNoted, toolCallNames, pendingWakeKeys,
    pendingWakeLeaseTimers,
    getModelAppliedSessions: () => modelAppliedSessions,
    sendToolSucceededSessions, pendingSendToolCalls,
    getLastSendFailed: () => lastSendFailed,
    activeWaits, slangSubmitTimes, feedbackTimes, turnNoticeTimes, wakeConfigMissCount,
    wakeConfigUpdatedKeys, markReadCalledKeys,
    getPending: () => pending,
    slangWindows,
    getQqEntityIds: () => qqEntityIds,
    getWechatEntityIds: () => wechatEntityIds,
    getSocial: () => social,
    getSocialV2: () => socialV2,
    getDshReady: () => dshReady,
    setDshReady: (v) => { dshReady = v; },
    getCurrentMode: () => currentMode,
    setCurrentMode: (v) => { currentMode = v; },
    setModeKnown: (v) => { modeKnown = v; },
    getClosedAgentPreset: () => closedAgentPreset,
    setClosedAgentPreset: (v) => { closedAgentPreset = v; },
    getDshPresetIds: () => dshPresetIds,
    setDshPresetIds: (v) => { dshPresetIds = v; },
    getDshDefaultPreset: () => dshDefaultPreset,
    setDshDefaultPreset: (v) => { dshDefaultPreset = v; },
    settingFromDshNamespace, normalizeModeInput, normalizeOwnerQQ, isOwnerQqSessionKey, isOwnerChatSessionKey, resolveOwnerWechatUid, allowed,
    readJsonSafe, withTimeout, forgetDeliveryCursor,
    cancelPendingEntry: (...a) => cancelPendingEntry(...a),
    clearSocialV2Timers: (k) => clearSocialV2Timers(k),
    cancelSocialTimers: (k) => cancelSocialTimers(k),
    rememberAgentToken, saveState,
    saveSocialV2State: (...a) => saveSocialV2State(...a),
    sendToQQ: (...a) => sendToQQ(...a),
    deliverPrompt: (...a) => deliverPrompt(...a),
    setupSleepTimerV2: (k) => setupSleepTimerV2(k),
    syncProactiveTimersV2: () => syncProactiveTimersV2(),
    triggerOwnerStartupProactiveCheckV2: (r) => triggerOwnerStartupProactiveCheckV2(r),
    maybeQueueSlangExtraction: (k) => maybeQueueSlangExtraction(k),
    cleanupSocialForModeChange: () => cleanupSocialForModeChange(),
    clearAllSocialV2Timers: () => clearAllSocialV2Timers(),
    drainAllPromptQueues: (m) => drainAllPromptQueues(m),
    replayDeferredDeliveries,
    onForgetConversation: (key) => {
      genericWakeCounter.delete(key);
      genericChannelLocks.delete(key);
    },
    stopSessionWorkFn: async (sessionId) => {
      await api.stopSessionWork?.(sessionId);
    },
    log,
  });

  const {
    activeSendChainStore, lastSendFailed, sendChains, sendChainKey, sendChainFor, rememberSendChain,
    resetSendChain, redactKnownTokensOnly, trySendGroupForward, sendToQQ, lastSendSucceeded,
    shouldAuditKey, captureSendGuard, shouldBlockSilentReply, reportTurnFailure,
    resolveSessionPromptHintsV2, formatParticipationV2, suggestQuietMsV2, appendMemoryV2,
    getSelfNickCandidates, prewarmWakeInputs, deliverPrompt, scheduleSocialReply, drainPromptQueue,
    drainAllPromptQueues, roleForWake, currentRoleHintV2,
  } = createSendChainAndPromptQueue({
    SEND_TIMEOUT_MS, QUEUE_MAX, KNOWN_AGENT_TOKENS, EXTRA_PROTECTED_TOKENS, cfg, api,
    isAgyBackend, social, socialV2, botPermissions, sqliteMemory, semanticAux, sharedMemory,
    promptAudit, elasticRollover, wechatHealth, pendingWakeKeys, pendingCarryoverReasons,
    queued, turnNoticeTimes, promptQueues,
    getBot: () => bot,
    getBotForKey: (k) => getBotForKey(k),
    isWechatKey: (k) => isWechatKey(k),
    getState: () => state,
    getDshReady: () => dshReady,
    getCurrentMode: () => currentMode,
    getSelfUserId: () => selfUserId,
    getSelfDisplayName: () => selfDisplayName,
    getSelfNickname: () => selfNickname,
    hasKnownTokenFragment, redactSensitiveText, canonicalV2Key, allowed, isOwnerQqSessionKey, isOwnerChatSessionKey,
    isOwnerPrivateSessionKey, getOwnerInteropContext,
    rememberSelfSentMessageId: (k, id) => rememberSelfSentMessageId(k, id),
    markGroupMuted: (...a) => markGroupMuted(...a),
    sessionPolicy, isSessionAllowedInCurrentMode, readRoleState, resolveSessionRole,
    isDirectedAtAi: (...a) => isDirectedAtAi(...a),
    saveSocialV2State: (...a) => saveSocialV2State(...a),
    proactiveTargetEnabled: (k) => proactiveTargetEnabled(k),
    disarmPendingWakeLease,
    ensureSession: (k) => ensureSession(k),
    enqueueForRetry,
    getSocialV2State: (k) => getSocialV2State(k),
    extractContextQueryV2: (...a) => extractContextQueryV2(...a),
    buildWakePromptV2: (...a) => buildWakePromptV2(...a),
    buildWakeSnapshotV2: (...a) => buildWakeSnapshotV2(...a),
    preCacheWakeSnapshotImages: (...a) => preCacheWakeSnapshotImages(...a),
    wakeReasonSeq: (...a) => wakeReasonSeq(...a),
    currentRoleHint: (...a) => currentRoleHint(...a),
    buildContextBlock: (...a) => buildContextBlock(...a),
    withSlangContext: (...a) => withSlangContext(...a),
    resolveMediaList, isCurrentSession,
    noteModelMessagesV2: (...a) => noteModelMessagesV2(...a),
    auditAndSend: (...a) => auditAndSend(...a),
    roleCardSignature: (...a) => roleCardSignature(...a),
    roleInjectStore: () => roleInjectStore(),
    saveRoleInjectStore: () => saveRoleInjectStore(),
    roleHintForMode: (...a) => roleHintForMode(...a),
    convertExampleSpacesToComma: (...a) => convertExampleSpacesToComma(...a),
    beforeAiTextSend: (k) => queuePendingRoamCoverIfAny(k),
    scheduleSocialReplyImpl: (...a) => socialV1Engine.scheduleSocialReply(...a),
    appendActivity, log,
  });

  function roamCoverKeyVariants(key) {
    const raw = String(key || '').trim();
    if (!raw) return [];
    const out = new Set([raw]);
    const canon = canonicalV2Key(raw);
    if (canon) out.add(canon);
    const parsed = parsePlatformKey(raw);
    if (parsed && (!parsed.platform || parsed.platform === 'qq')) {
      out.add(parsed.bareKey);
      out.add(`qq:${parsed.bareKey}`);
    }
    return [...out];
  }

  function clearPendingRoamCoverByKey(key) {
    const map = biliRuntime.pendingRoamCovers;
    if (!(map instanceof Map) || !key) return;
    for (const k of roamCoverKeyVariants(key)) map.delete(k);
  }

  function queuePendingRoamCoverIfAny(key) {
    const map = biliRuntime.pendingRoamCovers;
    if (!(map instanceof Map) || map.size === 0 || !key) return;
    const rawKey = String(key).trim();
    const variants = roamCoverKeyVariants(rawKey);
    let entry = null;
    for (const k of variants) {
      if (map.has(k)) {
        entry = entry || map.get(k);
        map.delete(k);
      }
    }
    if (!entry) return;
    if (entry.expiresAt > 0 && Date.now() > entry.expiresAt) return;
    if (!entry.imageUrl) return;
    const coverChain = sendChainFor(rawKey)
      .then(async () => {
        await sendWebImageV2(rawKey, {
          imageUrl: entry.imageUrl,
          inlineOnCurrentChain: true,
          customDelayMs: 0,
          fromPendingRoamCover: true,
        });
        log(`[bili-roam-cover] 猫猫开口分享 ${entry.bvid || ''}，已随首条发言先行发出封面图 (${rawKey})`);
      })
      .catch((covErr) => {
        log(`[bili-roam-cover] 向 ${rawKey} 附带 B 站封面图失败（不影响文字分享）：${covErr?.message ?? covErr}`);
      });
    rememberSendChain(rawKey, coverChain);
  }

  // ── 分条发送、表情库、语音/TTS/生图动作与黑话运行时 ───────────────────────
  const {
    planSocialTimeline, sendBurstToQQ, computeGapsV2, sendMessagesV2,
  } = createBurstAndV2Sender({
    SEND_TIMEOUT_MS,
    getCfg: () => cfg,
    getSocialV2: () => socialV2,
    getBotForKey: (k) => getBotForKey(k),
    sendChainFor, sendChainKey, rememberSendChain,
    runInActiveSendChain: (activeKey, fn) => activeSendChainStore.run(activeKey, fn),
    captureSendGuard, redactKnownTokensOnly, hasKnownTokenFragment, escapeCqText, withTimeout,
    lastSendFailed, trySendGroupForward,
    rememberSelfSentMessageId: (k, id) => rememberSelfSentMessageId(k, id),
    cancelProactiveCheckV2: (k) => cancelProactiveCheckV2(k),
    markGroupMuted: (...a) => markGroupMuted(...a), getTypingScale: () => companionState?.getTypingScale?.() ?? 1,
    beforeAiTextSend: (k) => queuePendingRoamCoverIfAny(k), isProactiveSessionTurn: (k) => Boolean(findSocialV2StateReadOnly(k)?.ownerProactive?.pendingProactiveTurn || findSocialV2StateReadOnly(k)?.lastWakeReason === 'proactiveCheck'),
    sleep, randInt, log,
  });

  const {
    getStickerSyncedAt, setStickerSyncedAt, scanLocalStickerEntries,
    mergeLocalStickersIntoLibrary, readStickerImageBuffer, stickerEnabled, saveStickerStoreSafe,
    commitStickerEntries, syncStickerLibrary, getVisibleStickerEntries, getStickerImageData,
  } = createStickerLibraryRuntime({
    cfg,
    stickerFile: STICKER_FILE,
    builtinStickersDir: BUILTIN_STICKERS_DIR,
    userStickersDir: USER_STICKERS_DIR,
    maxMediaBytes: MAX_MEDIA_BYTES,
    mediaFetchAllowPorts: MEDIA_FETCH_ALLOW_PORTS,
    getStickerEntries: () => stickerEntries,
    setStickerEntries: (list) => { stickerEntries = Array.isArray(list) ? list : []; },
    isStickerStoreWritable: () => stickerStoreWritable,
    getBot: () => bot,
    log,
  });

  stickerEntries = mergeLocalStickersIntoLibrary(stickerEntries);
  if (stickerEntries.length > 0 && stickerStoreWritable) {
    try { saveStickerStore(STICKER_FILE, stickerEntries); } catch {}
  }

  const {
    voiceCfg, voiceLibrary, resolveVoicePathForV2, resolveVoicePathForOperator,
    VoiceRateLimitError, voiceBudgetCheck, voiceBudgetCommit, sendVoiceV2, shareMusicCardV2,
  } = createVoiceAndMusicRuntime({
    ROOT,
    getCfg: () => cfg,
    getState: () => state,
    getMusicClient: () => musicClient,
    getBotForKey: (k) => getBotForKey(k),
    getSocialV2State: (k) => getSocialV2State(k),
    saveSocialV2State: (...a) => saveSocialV2State(...a),
    hasKnownTokenFragment, shouldAuditKey, captureSendGuard, sendChainFor, rememberSendChain,
    rememberSelfSentMessageId: (k, id) => rememberSelfSentMessageId(k, id),
    recordSentMessagesV2: (k, m) => recordSentMessagesV2(k, m),
    sendMessagesV2,
    getSendToolSucceededSessions: () => sendToolSucceededSessions,
    getMarkReadCalledKeys: () => markReadCalledKeys,
    requestedReadThroughSeqV2: (...a) => requestedReadThroughSeqV2(...a),
    acknowledgeMessagesV2: (...a) => acknowledgeMessagesV2(...a),
    isSleepingConfigV2: (...a) => isSleepingConfigV2(...a),
    preSleepWaitBlockedV2: (...a) => preSleepWaitBlockedV2(...a),
    ensureWakeableV2: (...a) => ensureWakeableV2(...a),
    cancelReplyCheckV2: (k) => cancelReplyCheckV2(k),
    scheduleReplyCheckV2: (k) => scheduleReplyCheckV2(k),
    sleep, randInt, appendActivity, log,
  });

  const {
    selfRefShownSessions, verifyVoiceMessageSent, sendVoiceForV2, speakVoiceV2,
    rememberSelfSentMessageId, isSelfSentMessageId, sendStickerV2, sendFastPokeV2, resolveSelfAvatarPath,
    getSelfAvatarThumbForSession, sendSelfImageV2, sendGeneratedImageV2, sendWebImageV2,
    runSlangResearch,
  } = createMediaAndVoiceActions({
    ROOT, CODE_ROOT, STATE_DIR, MAX_MEDIA_BYTES, MAX_MEDIA_PIXELS, MEDIA_FETCH_ALLOW_PORTS, cfg,
    api, isAgyBackend, sqliteMemory, botPermissions, refImageStore, markReadCalledKeys,
    sendToolSucceededSessions, slangResearchingIds, activeSendChainStore,
    getBot: () => bot,
    getBotForKey: (k) => getBotForKey(k),
    getState: () => state,
    getDshReady: () => dshReady,
    getStickerEntries: () => stickerEntries,
    setStickerEntries: (list) => { stickerEntries = Array.isArray(list) ? list : []; },
    getSlangEntries: () => slangEntries,
    getSelfDisplayName: () => selfDisplayName,
    getSocialV2State: (k) => getSocialV2State(k),
    saveSocialV2State: (...a) => saveSocialV2State(...a),
    isOwnerQqSessionKey, isOwnerChatSessionKey,
    onOwnerPrivateSentV2: (...a) => onOwnerPrivateSentV2(...a),
    onOwnerRawSleepTagV2: (...a) => onOwnerRawSleepTagV2(...a),
    voiceCfg, resolveVoicePathForV2, voiceBudgetCheck, voiceBudgetCommit, sendVoiceV2,
    redactKnownTokensOnly, shouldAuditKey, hasKnownTokenFragment,
    isSleepingConfigV2: (...a) => isSleepingConfigV2(...a),
    preSleepWaitBlockedV2: (...a) => preSleepWaitBlockedV2(...a),
    onManualWebImageSent: (k) => clearPendingRoamCoverByKey(k),
    acknowledgeMessagesV2: (...a) => acknowledgeMessagesV2(...a),
    ensureWakeableV2: (...a) => ensureWakeableV2(...a),
    cancelReplyCheckV2: (k) => cancelReplyCheckV2(k),
    sendMessagesV2,
    recordSentMessagesV2: (k, m) => recordSentMessagesV2(k, m),
    captureSendGuard, assertGroupMember: (...a) => assertGroupMember(...a), v2ToolEnabled, getStickerImageData, readStickerImageBuffer,
    saveStickerStoreSafe, sendChainKey, sendChainFor, rememberSendChain, resolveSessionRole,
    canonicalV2Key,
    ensureSlangLearnerSession: (...a) => ensureSlangLearnerSession(...a),
    waitLearnerTurn: (...a) => waitLearnerTurn(...a),
    saveSlangStore: () => saveSlangStore(),
    invalidateSlangLearnerSession: () => invalidateSlangLearnerSession(),
    randInt, appendActivity, log,
  });

  const {
    applyStickerNoteV2, setStickerRemarkV2, collectStickerV2,
  } = createStickerCollectAndNotesRuntime({
    USER_STICKERS_DIR, MAX_MEDIA_PIXELS, MEDIA_FETCH_ALLOW_PORTS,
    getCfg: () => cfg,
    getBot: () => bot,
    getStickerEntries: () => stickerEntries,
    setStickerEntries: (list) => { stickerEntries = Array.isArray(list) ? list : []; },
    findSticker, getVisibleStickerEntries, applyStickerNote, normalizeStickerEntry,
    normalizeNoteScope, getStickerPrivacyScope, noteScopeVisible, stickerForScope,
    importStickerBatch, importStickerBatchAsync, mergeLocalStickersIntoLibrary, syncStickerLibrary, saveStickerStoreSafe,
    canonicalV2Key, captureSendGuard,
    getSocialV2State: (k) => getSocialV2State(k),
    safeFetchBuffer, mimeFromBuffer, getImageDimensions, fetchOneBotImage, fetchFaceMedia,
    compressImageForSticker, computeImageDHash, computeImageDHashAsync,
    shouldForkScopedSticker: (existingScope, key) => existingScope === 'global' || !noteScopeVisible(existingScope, key),
    log,
  });

  function maybeQueueSlangResearch(candidates) {
    if (!Array.isArray(candidates) || candidates.length === 0) return;
    if (cfg.slang?.enabled !== true || cfg.slang?.autoResearch !== true) return;
    const now = Date.now();
    if (now - slangResearchCooldownAt < SLANG_RESEARCH_COOLDOWN_MS) return;
    slangResearchCooldownAt = now;
    queueSlangTask(() => runSlangResearch(candidates));
  }

  const {
    saveSlangStore, queueSlangTask, ensureSlangLearnerSession, invalidateSlangLearnerSession,
    waitLearnerTurn, runSlangExtraction, maybeQueueSlangExtraction, feedSlangWindow,
    allowSlangSubmit, publicSlangEntry, confirmedSlangListV2, withSlangContext, recordSlangUsedOnSendV2, observeIncomingSlangReactionV2,
  } = createSlangRuntime({
    STATE_DIR, SLANG_FILE, SLANG_SESSION_FILE,
    getCfg: () => cfg,
    getApi: () => api,
    getIsAgyBackend: () => isAgyBackend,
    getDshReady: () => dshReady,
    getCurrentMode: () => currentMode,
    getSlangEntries: () => slangEntries,
    setSlangEntries: (list) => { slangEntries = Array.isArray(list) ? list : []; },
    getSlangStoreWritable: () => slangStoreWritable,
    getSlangLearnerSessionId: () => slangLearnerSessionId,
    setSlangLearnerSessionId: (sid) => { slangLearnerSessionId = sid; },
    slangWindows, slangExtractionCooldowns, slangSubmitTimes, learnerSessions,
    learnerCollectors, learnerWaiters,
    getModelAppliedSessions: () => modelAppliedSessions,
    resolvePresetName, stopRetiredSessionWork,
    ensureChatModel: (...a) => ensureChatModel(...a),
    canonicalV2Key,
    getSocialV2State: (k) => getSocialV2State(k),
    maybeQueueSlangResearch, readJsonSafe, atomicWriteJson, log,
  });

  // ── 社交引擎（V1 & V2 状态机、主人主动关怀、持久化、唤醒提示词与调度器） ─
  const SESSION_WAKE_PRESETS = Object.freeze({
    at_only: Object.freeze({ label: '仅@唤醒', mode: 'diving', atMention: true, nameMention: false, keywordsFromGlobal: false, question: false, poke: false, anyMessage: false, probability: 0, proactiveDisabled: true }),
    eco: Object.freeze({ label: '极简省流', mode: 'diving', atMention: true, nameMention: true, keywordsFromGlobal: false, question: false, poke: false, anyMessage: false, probability: 0.02, proactiveDisabled: true }),
    balanced: Object.freeze({ label: '日常均衡', mode: 'diving', atMention: true, nameMention: true, keywordsFromGlobal: true, question: false, poke: true, anyMessage: false, probability: 0.05, proactiveDisabled: false }),
    lively: Object.freeze({ label: '活跃群聊', mode: 'diving', atMention: true, nameMention: true, keywordsFromGlobal: true, question: true, poke: true, anyMessage: false, probability: 0.3, proactiveDisabled: false }),
  });

  const {
    WAKE_TRIGGER_KEYS, rememberSeenForwardIds, forwardMediaKey, rememberForwardMedia,
    normalizeSpeakerIdsV2, pickWakeTriggersV2, resolveSessionWakeOverrideV2,
    defaultWakeConfigV2, refreshDefaultWakeConfigV2, applySessionWakeOverrideNowV2,
    hasExplicitEndV2, isSleepingConfigV2, computeWakeSafetyV2, findSocialV2StateReadOnly: findV2StateReadOnly, getSocialV2State,
    extractContextQueryV2, formatMemoryV2, roleHintForMode, currentRoleHint,
    convertExampleSpacesToComma, findCjkSpaceWarning, findSplitBoundaryWarning,
    roleCardSignature, roleInjectStore, saveRoleInjectStore,
  } = createWakeAndRoleHelpers({
    ROLES_DIR, ROLE_STATE_FILE, ROLE_INJECT_FILE, SESSION_WAKE_PRESETS,
    getCfg: () => cfg,
    getSocialV2: () => socialV2,
    seenForwardIds, forwardMediaRefs,
    getRoleInjectMaxChars: () => roleInjectMaxChars,
    sanitizeForwardId, canonicalV2Key, parsePlatformKey,
    resolveSessionPlatform: (k) => resolveSessionPlatform(k),
    normalizeOwnerProactiveState, rememberAgentToken,
    saveSocialV2State: (...a) => saveSocialV2State(...a),
    cancelReplyCheckV2: (k) => cancelReplyCheckV2(k),
    cancelProactiveCheckV2: (k) => cancelProactiveCheckV2(k),
    scheduleProactiveCheckV2: (k) => scheduleProactiveCheckV2(k),
    setupSleepTimerV2: (k) => setupSleepTimerV2(k),
    selectHybridMemories, sanitizeUntrustedText, readRoleState, resolveSessionRole,
    sanitizeRoleName, selectRoleText, truncateText, atomicWriteJson,
  });
  findSocialV2StateReadOnly = findV2StateReadOnly;

  function refreshAllDefaultWakeConfigsV2() {
    let changed = false;
    for (const [key, st] of socialV2.conversations.entries()) {
      if (refreshDefaultWakeConfigV2(st, key)) changed = true;
    }
    if (changed) saveSocialV2State();
    return changed;
  }

  function preSleepWaitBlockedV2(st, key = '') {
    if (!st) return false;
    const effectiveKey = String(key || st?.key || '').trim();
    if (effectiveKey && isPrivateSessionKey(effectiveKey)) return false;
    const w = cfg.socialV2?.wake ?? {};
    if (w.preSleepWaitEnabled === false) return false;
    if (hasExplicitEndV2(st)) return false;
    const waitMs = Math.max(0, Number(w.preSleepWaitMs) || 300000);
    const now = Date.now();
    if ((st.lastIncomingAt || 0) && now - st.lastIncomingAt >= waitMs) return false;
    if (st.preSleepWaitSatisfiedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitSatisfiedAt)) return false;
    if (st.preSleepWaitObservedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitObservedAt)) return false;
    return true;
  }

  function ensureWakeableV2(st, opts = {}) {
    if (!st || !st.wakeConfig) return;
    const key = opts.key || st.key;
    const wc = st.wakeConfig;
    if (!wc.triggers || typeof wc.triggers !== 'object') wc.triggers = {};
    const tr = wc.triggers;
    tr.speakerIds = normalizeSpeakerIdsV2(tr.speakerIds);
    const timed = !wc.infinite && wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) && Date.parse(wc.sleepUntil) > Date.now();
    const wakeable = wc.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.poke
      || (Array.isArray(tr.keywords) && tr.keywords.length > 0) || tr.question || Number(tr.probability) > 0
      || tr.speakerIds.length > 0 || timed;
    if (!wakeable) {
      if (st.sleepTimer) {
        clearTimeout(st.sleepTimer);
        st.sleepTimer = null;
      }
      st.wakeConfig = defaultWakeConfigV2(key);
      if (!opts.skipSave) saveSocialV2State();
      if (key) setupSleepTimerV2(key);
      log('[reserved2] 唤醒配置无任何触发条件，已重置为默认配置，避免永眠');
    }
  }

  cfg.desktopPet = normalizeDesktopPetConfig(cfg.desktopPet);
  const desktopPetRuntime = createDesktopPetRuntime({
    stateDir: STATE_DIR,
    getConfig: () => cfg.desktopPet,
    saveConfig: (nextPetCfg) => {
      cfg.desktopPet = nextPetCfg;
      try {
        const diskCfg = readConfigObject(path.join(ROOT, 'config.json'));
        diskCfg.desktopPet = nextPetCfg;
        atomicWriteJson(path.join(ROOT, 'config.json'), diskCfg);
      } catch {}
    },
    getOwnerIdentity: () => getOwnerInteropContext(),
    getCompanionContext: () => companionState?.getSnapshot?.() ?? null,
    getRoleName: () => resolveSessionRole(DESKTOP_PET_SESSION_KEY) || readRoleState()?.role || '哈基米',
    fetchImpl: proxyAwareFetch,
    log,
  });
  globalThis.__qqCatStopDesktopPet = () => { desktopPetRuntime.close(); globalThis.__qqCatStopFloatingPetSidecar?.(); };

  const ownerProactiveScheduler = createOwnerProactiveScheduler({
    rootDir: ROOT,
    cfg, socialV2, convKey, boundedTimerDelay, readConfigObject, atomicWriteJson,
    getCurrentMode: () => currentMode,
    getDshReady: () => dshReady,
    isOnebotOnline: () => Boolean(onebotHealth.connected || bot?.isConnected),
    isWechatOnline: () => Boolean(wechatHealth.connected || wechatBot?.isConnected),
    isOwnerQqSessionKey, isOwnerChatSessionKey, resolveOwnerWechatUid,
    proactiveTargetEnabled: (k) => proactiveTargetEnabled(k),
    getSocialV2State,
    saveSocialV2State: (...a) => saveSocialV2State(...a),
    ensureWakeableV2,
    isConversationBusyV2: (k, st) => isConversationBusyV2(k, st),
    sendWakePromptV2: (k, r) => sendWakePromptV2(k, r), sqliteMemory, companionState,
    getCompanionSnapshot: (ts, circCtx) => companionState?.getSnapshot?.(ts, circCtx) ?? null,
    getDailyScheduleSlot: (ts) => agyDailySchedule?.getCurrentSlot?.(ts)?.current ?? null,
    isDesktopPetFocusMode: () => Boolean(desktopPetRuntime?.isFocusModeActive?.()),
    log,
  });

  const {
    ensureOwnerProactiveState, clearOwnerAlarmTimers, createOwnerEventAlarmV2,
    cancelOwnerEventAlarmV2, enterOwnerSleepModeV2, cancelOwnerSleepModeV2,
    wakeResetOwnerProactiveV2, adjustOwnerSlotByBotV2, clearOwnerProactiveLogsV2,
    onOwnerRawSleepTagV2, onOwnerPrivateIncomingV2, onOwnerPrivateSentV2,
    onOwnerProactiveTurnEndedV2, triggerOwnerStartupProactiveCheckV2,
    runOwnerProactiveCheckNowV2, scheduleOwnerProactiveV2, getOwnerProactiveStatusV2,
  } = ownerProactiveScheduler;

  const socialV2Persistence = createSocialV2Persistence({
    cfg, socialV2,
    socialV2File: SOCIAL_V2_FILE,
    initialPromptsFile: INITIAL_PROMPTS_FILE,
    runtimeDb, slowWorkerPool, seenForwardIds, sessionTransportMap, qqEntityIds,
    wechatEntityIds,
    seedContactsCacheFromDisk: () => seedContactsCacheFromDisk(),
    readJsonSafe, atomicWriteJson, canonicalV2Key, defaultWakeConfigV2, pickWakeTriggersV2,
    normalizeSpeakerIdsV2, refreshDefaultWakeConfigV2, rememberAgentToken, ensureWakeableV2,
    scheduleProactiveCheckV2: (k) => scheduleProactiveCheckV2(k),
    log,
  });

  const {
    initialPrompts, getInitialPromptsWritable, setInitialPromptsWritable, initialPromptMaxChars,
    loadInitialPrompts, setInitialPrompt, formatInitialPromptV2, saveSocialV2State,
  } = socialV2Persistence;

  const socialV1Engine = createSocialV1Engine({
    cfg, social, state, messageMediaStore, promptQueues,
    getCurrentMode: () => currentMode,
    getSelfNickname: () => selfNickname,
    getSelfNickCandidates, mediaHintFor, randInt, boundedTimerDelay, currentRoleHint,
    ensureSession: (k) => ensureSession(k),
    deliverPrompt,
    silentMarker: SILENT_MARKER,
    spaceSplitHint: SPACE_SPLIT_HINT,
    directionHintText: DIRECTION_HINT,
    log,
  });

  const {
    isSocialEnabled, socialState, isDirectAddress, isDirectedAtAi, appendRecentMessage,
    appendSummary, buildContextBlock, enterActive, cancelSocialTimers, cancelAllSocialTimers,
    cleanupSocialForModeChange, leaveActive, triggerActiveDurationExit, startSocialLoop,
    flushSummaries,
  } = socialV1Engine;

  if (cfg.social?.enabled !== false) {
    startSocialLoop();
  }

  const {
    replyInfoCache, assertGroupMember, resolveGroupMemberName, resolveReplyInfo,
    resolveReplyTargetV2, isQuoteTargetSelf,
  } = createGroupMemberAndReplyResolver({
    getBotForKey: (k) => getBotForKey(k),
    segmentsToText, extractMediaFromSegments, rememberSeenForwardIds, log,
  });

  const {
    appendSocialV2PokeImpl, recordSentMessagesV2, hasAtAllWithoutExplicitSelf, isGroupMutedNow,
    markGroupMuted, handleGroupBanNotice, handleGroupIncreaseNotice, readThroughSeqV2,
    noteModelMessagesV2, requestedReadThroughSeqV2, acknowledgeMessagesV2, wakeReasonSeq,
    findV2MessageBySeq, buildTimeSenseLine, preCacheWakeSnapshotImages, buildWakeSnapshotV2,
    replyTimingV2, selfIdentityTextV2,
  } = createSnapshotAndNoticesRuntime({
    STATE_DIR, SEND_TIMEOUT_MS,
    getCfg: () => cfg,
    getCurrentMode: () => currentMode,
    getSocialV2: () => socialV2,
    getSelfUserId: () => selfUserId,
    getSelfDisplayName: () => selfDisplayName,
    getBot: () => bot,
    getBotForKey: (k) => getBotForKey(k),
    getJoinRequestManager: () => joinRequestManager,
    wechatHealth, sqliteMemory, semanticAux, companionState, extensionManager, factCheckStore,
    pendingFactCheckByKey, groupWelcomeTracker, parsePlatformKey, isGroupSessionKey, convKey,
    canonicalV2Key, allowed, modeAllowed, shouldBlockSilentReply, getSocialV2State, recordSlangUsedOnSendV2,
    saveSocialV2State, isOwnerQqSessionKey, isOwnerChatSessionKey, onOwnerPrivateIncomingV2, onOwnerPrivateSentV2,
    onOwnerCrossChannelBubble: (k, dir, txt) => {
      if (isOwnerQqSessionKey(k)) desktopPetRuntime?.notifyCrossChannelOwnerMessage?.({ channel: 'qq', direction: dir, text: txt });
      else if (isOwnerWechatSessionKey(k)) desktopPetRuntime?.notifyCrossChannelOwnerMessage?.({ channel: 'wechat', direction: dir, text: txt });
    },
    recordSmartChimeReply, redactKnownTokensOnly, resolveSessionRole,
    clearSocialV2Timers: (k) => clearSocialV2Timers(k),
    cancelSocialTimers, drainPromptQueue, resolveGroupMemberName, sanitizeDisplayName,
    appendSocialV2Message: (...a) => appendSocialV2Message(...a),
    scheduleWakeV2: (...a) => scheduleWakeV2(...a),
    captureSendGuard, text, withTimeout, rememberSelfSentMessageId, describeAge,
    compactModelMessage, findMessageMedia, fetchMediaData, v2ToolEnabled, suggestQuietMsV2,
    isLiftBanEvent: (sub, duration) => {
      if (sub === 'lift_ban' || (sub !== 'ban' && duration <= 0)) return true;
      return false;
    },
    shouldWelcomeGroupSession: (welcomeCfg, key) => {
      if (!welcomeCfg?.enabled) return;
      if (resolveSessionWakeOverrideV2(key)?.preset === 'at_only') return;
      return true;
    },
    appendActivity, log,
  });

  const {
    readFeedbackEntries, appendFeedbackEntry, readToolLog, appendToolLog, sanitizeToolArgs,
  } = createAuditAndToolLogManager({
    feedbackFile: FEEDBACK_FILE,
    toolLogFile: TOOL_LOG_FILE,
    readJsonSafe, atomicWriteJson, createCappedLogger, redactSensitiveText, log,
  });

  const {
    appendSocialV2Message, appendSocialV2Poke, evaluateWakeTriggerV2, buildV2TargetTokenHeader,
    compressPrivateSessionSummaryV2, buildWakePromptV2, buildWakeReminderPromptV2,
    sendWakePromptV2, cancelReplyCheckV2, scheduleReplyCheckV2, isConversationBusyV2,
    isDirectedWakeReason, isTimerWakeReason, extendPendingMessageMergeV2, scheduleWakeV2,
    replayPendingWakeReasonsV2, setupSleepTimerV2, cancelProactiveCheckV2,
    proactiveTargetEnabled, syncProactiveTimersV2, scheduleProactiveCheckV2,
    clearSocialV2Timers, clearAllSocialV2Timers,
  } = createWakePromptAndScheduler({
    STATE_DIR, TURN_BUSY_LEASE_MS, MAX_SEEN_MESSAGE_IDS, cfg, socialV2, sqliteMemory, runtimeDb, observeIncomingSlangReactionV2,
    sharedMemory, refImageStore, companionState, agyDailySchedule, groupStyleManager,
    ncmTogether, semanticAux, extensionManager, ownerProactiveScheduler, seenMessageIds,
    selfRefShownSessions, activeTurnReadOnlyLeases, hostLookupUsedKeys, pendingFactCheckByKey,
    pendingNcmEventByKey, pendingWakeKeys, wakeConfigUpdatedKeys, markReadCalledKeys,
    wakeConfigMissCount, messageMediaStore, promptQueues, v2TurnStartAt, collectors,
    turnLeaseNoted,
    getState: () => state,
    getCurrentMode: () => currentMode,
    getSelfUserId: () => selfUserId,
    getStickerEntries: () => stickerEntries,
    canonicalV2Key, allowed, isOwnerQqSessionKey, isOwnerChatSessionKey, isOwnerPrivateSessionKey, isOwnerUser, resolveLinkedPeer, getOwnerInteropContext, getSocialV2State, saveSocialV2State,
    rememberSeenForwardIds, onOwnerPrivateIncomingV2,
    onOwnerCrossChannelBubble: (k, dir, txt) => {
      if (isOwnerQqSessionKey(k)) desktopPetRuntime?.notifyCrossChannelOwnerMessage?.({ channel: 'qq', direction: dir, text: txt });
      else if (isOwnerWechatSessionKey(k)) desktopPetRuntime?.notifyCrossChannelOwnerMessage?.({ channel: 'wechat', direction: dir, text: txt });
    },
    appendSocialV2PokeImpl, isGroupMutedNow,
    hasAtAllWithoutExplicitSelf, resolveSessionWakeOverrideV2, getSelfNickCandidates,
    isDirectedAtAi, confirmedSlangListV2,
    isCliProcessIdentityBound: () => isCliProcessIdentityBound(),
    resolveSessionRole, roleForWake, selfIdentityTextV2, extractContextQueryV2, formatMemoryV2,
    resolveSessionPromptHintsV2, formatParticipationV2, getVisibleStickerEntries, v2ToolEnabled,
    replyTimingV2, formatInitialPromptV2, buildTimeSenseLine, ensureOwnerProactiveState,
    wakeReasonSeq, findV2MessageBySeq, rollbackFactCheckAutoCooldown,
    clearPendingFactCheckCooldown, isSessionAllowedInCurrentMode, armPendingWakeLease,
    disarmPendingWakeLease, clearAllPendingWakeLeases, deliverPrompt, ensureWakeableV2,
    resolveSelfAvatarPath,
    scheduleOwnerProactiveV2, clearOwnerAlarmTimers,
    isIdleAgyGroup: key => isAgyBackend && dshReady && !queued.has(key) && !pending.has(key)
      && !sendChains.has(sendChainKey(key)) && !pendingSendToolCalls.get(state.sessions[key])?.size
      && api.isIdleFixedBackendSession(state.sessions[key]),
    prewarmWakeInputs,
    prewarmSessionForWake: (targetKey) => {
      if (!isAgyBackend || !dshReady || cfg.socialV2?.fastPath?.debouncePrewarm === false) return;
      void (async () => {
        try {
          const sid = state.sessions[targetKey] || await ensureSession(targetKey);
          if (sid && typeof api.prewarmSessionForUpcomingTurn === 'function') {
            api.prewarmSessionForUpcomingTurn(sid, { reason: 'debounce_prewarm' });
          }
        } catch {}
      })();
    },
    log,
  });

  // ── B站巡检、持久化提醒、OneBot 健康监测与联系人/会话运行器 ───────────────
  const {
    recordBiliCommentTarget, getAllowedBiliMids, resolveBiliStickerFilePath,
    runBiliPollTickImpl,
    scheduleBiliWatch: scheduleBiliWatchImpl,
  } = createBiliPollRuntime({
    STICKER_FILE, USER_STICKERS_DIR, BUILTIN_STICKERS_DIR,
    getCfg: () => cfg,
    biliRuntime, biliClient,
    getStickerEntries: () => stickerEntries,
    mergeLocalStickersIntoLibrary, getVisibleStickerEntries,
    triggerBiliRoamShare: (...a) => triggerBiliRoamShare(...a),
    dispatchBiliWakePrompt: (...a) => dispatchBiliWakePrompt(...a),
    appendActivity, log,
  });

  const {
    getGroupRecentMessagesForStyle, isCliProcessIdentityBound, getBiliSessionToken,
    triggerBiliRoamShare, dispatchBiliWakePrompt, scheduleBiliWatch, triggerReminderNow,
    scheduleReminderWatch, onebotHealthSnapshot, reportOnebotHealth, pollOnebotStatus,
    startOnebotWatch,
  } = createBiliAndReminderRuntime({
    cfg, api, isAgyBackend, socialV2, sqliteMemory, biliRuntime, biliClient, companionState,
    sharedMemory, reminderStore, onebotHealth, qqEntityIds, wechatEntityIds,
    pendingCarryoverReasons,
    getBot: () => bot,
    getDshReady: () => dshReady,
    getCurrentMode: () => currentMode,
    getSelfUserId: () => selfUserId,
    getSelfDisplayName: () => selfDisplayName,
    rememberAgentToken, recordBiliCommentTarget, runBiliPollTickImpl, scheduleBiliWatchImpl,
    isSessionAllowedInCurrentMode, sendWebImageV2, getSocialV2State, buildV2TargetTokenHeader,
    deliverPrompt, resolvePresetName, currentRoleHintV2, isOwnerBiliSessionKey,
    ensureChatModel: (...a) => ensureChatModel(...a),
    v2ToolEnabled, resolveSessionRole, roleForWake, currentRoleHint, selfIdentityTextV2,
    noteReceiveHealth: (...a) => noteReceiveHealth(...a),
    appendActivity, log,
  });

  const {
    resolveSessionPlatform, isWechatKey, getBotForKey, resolveWechatLauncherConfig,
    wechatHealthSnapshot, noteUpstreamPacket, noteReceiveHealth, applyContactsSnapshotImpl,
    seedContactsCacheFromDiskImpl, dismissFriendProfile, undismissFriendProfile,
    getMemContactsCached, ensureMissingGroupNames, resolveSessionDisplayMetaImpl,
    buildLiveSessionDisplayPayloadImpl, getBiliShareCandidates, auditAndSend, ensureChatModel,
    ensureSession, attachWechatBotDispatch,
  } = createContactsAndSessionRunner({
    ROOT, CODE_ROOT, STATE_DIR, CONTACTS_CACHE_FILE, WECHAT_ID_MAP_FILE, DSH_CONTROL_TIMEOUT_MS,
    BOUND_SESSION_ID_RE,
    getCfg: () => cfg,
    getState: () => state,
    getApi: () => api,
    getBot: () => bot,
    getWechatBot: () => wechatBot,
    getWechatLauncher: () => wechatLauncher,
    getConsoleServerRef: () => consoleServerRef,
    getCurrentMode: () => currentMode,
    getDshPresetIds: () => dshPresetIds,
    getSessionEpoch: () => sessionEpoch,
    getModelSelectionEpoch: () => modelSelectionEpoch,
    getSocialV2: () => socialV2,
    sqliteMemory, reverse, sessionPromises, modelAppliedSessions, sessionTransportMap,
    qqEntityIds, wechatEntityIds, wechatHealth, onebotHealth, memContactsCache, readJsonSafe,
    atomicWriteJson, withTimeout, encodeSelfKey, modePreset, sessionPolicy,
    isSessionAllowedInCurrentMode, isCurrentSession, retireSession, saveState,
    hasKnownTokenFragment, redactSensitiveText, shouldAuditKey, sendToQQ,
    handleIncoming: (...a) => handleIncoming(...a),
    resolveOwnerWechatUid,
    onWechatConnected: () => { triggerOwnerStartupProactiveCheckV2('wechat_connected'); },
    sleep, appendActivity, log,
  });

  function applyContactsSnapshot(opts = {}) {
    return applyContactsSnapshotImpl(opts);
  }

  function seedContactsCacheFromDisk() {
    return seedContactsCacheFromDiskImpl();
  }

  function startConsoleServer() {
    const port = cfg.consolePort ?? 3100;
    const configuredToken = String(cfg.consoleToken ?? '').trim();
    const tokenValid = configuredToken.length >= 16 && configuredToken.length <= 128 && /^[A-Za-z0-9_-]+$/.test(configuredToken);
    let consoleToken = tokenValid ? configuredToken : loadOrCreateConsoleToken();
    const desktopOwnerToken = loadOrCreateDesktopOwnerToken();
    rememberProtectedCredential(consoleToken);
    rememberProtectedCredential(desktopOwnerToken);
    if (!consoleToken) throw new Error('控制台令牌为空：拒绝以无鉴权方式启动控制台 API');
    if (!tokenValid && configuredToken) log('控制台 config.consoleToken 长度/字符不合法，已忽略并回退到自动生成令牌');
    if (!configuredToken) log('控制台未配置 consoleToken，已自动生成并保存到 state/console-token');

    const tokenEq = (a, b) => {
      if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
      const x = Buffer.from(a, 'utf8');
      const y = Buffer.from(b, 'utf8');
      return x.length === y.length && crypto.timingSafeEqual(x, y);
    };
    const agentTokenOk = (key, token) => {
      const st = findSocialV2StateReadOnly(key);
      return !!st && !!st.agentToken && tokenEq(token, st.agentToken);
    };
    const resolveKeyBySessionId = (sid) => {
      if (!sid) return '';
      const hit = reverse.get(sid);
      if (hit) return hit;
      for (const [k, sVal] of Object.entries(state.sessions || {})) {
        if (sVal === sid) return k;
      }
      return '';
    };
    const hasActiveNonOwnerCatTurn = () => {
      const now = Date.now();
      if (activeSemanticAuxTurns > 0) return true;
      for (const sid of v2TurnStartAt.keys()) {
        const k = resolveKeyBySessionId(sid);
        if (!k || !isOwnerChatSessionKey(k)) return true;
      }
      for (const sid of learnerCollectors.keys()) {
        if (!isOwnerBiliSessionKey(sid)) return true;
      }
      for (const [sid, val] of biliRuntime.activeTurns.entries()) {
        const count = typeof val === 'object' ? (Number(val?.count) || 0) : (val ? 1 : 0);
        const ts = typeof val === 'object' ? (Number(val?.updatedAt) || 0) : Number(val);
        if (count > 0 && ts > 0 && now - ts < 15 * 60_000 && !isOwnerBiliSessionKey(sid)) return true;
      }
      return false;
    };

    function resolveSessionDisplayMeta(key, contacts = memContactsCache, overviewCacheRef = null) {
      return resolveSessionDisplayMetaImpl(key, contacts, overviewCacheRef);
    }
    function buildLiveSessionDisplayPayload(rawStatus, history = [], contacts = memContactsCache) {
      return buildLiveSessionDisplayPayloadImpl(rawStatus, history, contacts);
    }

    const adminOnlyV2Paths = ['/api/socialV2/config', '/api/socialV2/session-hints', '/api/socialV2/session-wake', '/api/socialV2/custom-preset', '/api/socialV2/activity', '/api/socialV2/reset', '/api/socialV2/states', '/api/socialV2/wake', '/api/socialV2/wake-quota-reset', '/api/socialV2/initial-prompt', '/api/permissions', '/api/silence-judge'];
    const chatWithDesktopPet = createDesktopPetChatRunner({
      stateDir: STATE_DIR,
      getCfg: () => cfg,
      getDshReady: () => dshReady,
      getIsAgyBackend: () => isAgyBackend,
      getApi: () => api,
      getSocialV2: () => socialV2,
      getSocialV2State, saveSocialV2State, sqliteMemory, sharedMemory, companionState, agyDailySchedule,
      genericChannelLocks, learnerSessions, learnerCollectors,
      waitLearnerTurn: (...a) => waitLearnerTurn(...a),
      ensureChatModel: (...a) => ensureChatModel(...a),
      currentRoleHintV2: (...a) => currentRoleHintV2(...a),
      resolveSessionRole, readRoleState,
      getSelfUserId: () => selfUserId,
      getSelfDisplayName: () => selfDisplayName,
      allowed, isOwnerPrivateSessionKey, getOwnerInteropContext, sanitizeUntrustedText, redactKnownTokensOnly,
      appendActivity, log,
    });

    const tokenlessAgentAllowedPrefixes = ['/api/send/', '/api/images/', '/api/bili/agent/', '/api/douyin/agent/', '/api/qzone/agent/', '/api/ncm/agent/', '/api/music/agent/listen', '/api/music/agent/search', '/api/shared-memory/desktop/', '/api/remote-task/agent/'];

    return startConsoleServerRuntime({
      PLUGIN_VERSION, ROOT, CODE_ROOT, STATE_DIR, USER_STICKERS_DIR, BUILTIN_STICKERS_DIR,
      ACTIVE_WAIT_LEASE_MS, ACTIVITY_LOG, CONVERSATION_TOKENS, DSH_CONTROL_TIMEOUT_MS,
      FEEDBACK_FILE, KNOWN_AGENT_TOKENS, MAX_MEDIA_COUNT, MAX_MEDIA_PIXELS, PRESET_BACKUP_DIR,
      PRESET_NAMES, ROLE_CONTENT_MAX_BYTES, ROLE_NAME_MAX, ROLE_SNAPSHOTS_DIR, SOCIAL_V2_FILE,
      TOOL_LOG_FILE, VALID_MODES, VoiceRateLimitError, WAKE_TRIGGER_KEYS, EDGE_TTS_VOICES,
      DOUBAO_TTS_VOICES, GOOGLECLOUD_TTS_VOICES, DEFAULT_TTS_CONFIG, SENSITIVE_RE,
      port, tokenEq, agentTokenOk, desktopOwnerToken,
      getConsoleToken: () => consoleToken, setConsoleToken: (v) => { consoleToken = v; },
      hasActiveNonOwnerCatTurn, resolveSessionDisplayMeta, buildLiveSessionDisplayPayload,
      adminOnlyV2Paths, tokenlessAgentAllowedPrefixes, remoteTaskRunner, joinRequestManager,
      desktopPetRuntime, chatWithDesktopPet, resolveSelfAvatarPath,
      isBlockedAvatarUid: (uid) => { if (isVirtualSystemUid(uid)) return true; return false; },
      guardResponseAlive: (res) => { if (res.headersSent || res.writableEnded || res.destroyed) return; return true; },
      markConnectionClose: (res) => { res.setHeader('Connection', 'close'); },
      probeExistingBridgePort: (port, cb) => http.get(`http://127.0.0.1:${port}/api/status`, { timeout: 1200 }, cb),
      fetchImpl: proxyAwareFetch, proxyAwareFetch, createBridgeRouter, handleConsoleDoctorRoutes,
      evaluateScopedMcpAccess, probeFfmpegExecutable, renderConsoleAuthHtml, getConsoleAssetVer, isVirtualSystemFriend,
      getCfg: () => cfg, getState: () => state, setState: (v) => { state = v; }, getStateWritable,
      getStateDirHardened: () => stateDirHardened, setStateDirHardened: (v) => { stateDirHardened = v; },
      getApi: () => api, getIsAgyBackend: () => isAgyBackend,
      getBot: () => bot, getWechatBot: () => wechatBot, getWechatLauncher: () => wechatLauncher,
      wechatHealth, onebotHealth,
      getDshReady: () => dshReady, setDshReady: (v) => { dshReady = v; },
      getCurrentMode: () => currentMode, setCurrentMode: (v) => { currentMode = v; },
      getLastMode, setLastMode,
      getClosedAgentPreset: () => closedAgentPreset, setClosedAgentPreset: (v) => { closedAgentPreset = v; },
      getSessionEpoch: () => sessionEpoch, setSessionEpoch: (v) => { sessionEpoch = v; },
      getModelSelectionEpoch: () => modelSelectionEpoch, setModelSelectionEpoch: (v) => { modelSelectionEpoch = v; },
      getRoleInjectMaxChars: () => roleInjectMaxChars, setRoleInjectMaxChars: (v) => { roleInjectMaxChars = v; },
      getSelfDisplayName: () => selfDisplayName, setSelfDisplayName: (v) => { selfDisplayName = v; },
      getSelfNickname: () => selfNickname, setSelfNickname: (v) => { selfNickname = v; },
      getSelfUserId: () => selfUserId, setSelfUserId: (v) => { selfUserId = v; },
      getStickerEntries: () => stickerEntries, setStickerEntries: (v) => { stickerEntries = Array.isArray(v) ? v : []; },
      getStickerStoreWritable: () => stickerStoreWritable, setStickerStoreWritable: (v) => { stickerStoreWritable = v; },
      getStickerSyncedAt, setStickerSyncedAt,
      getSlangEntries: () => slangEntries, setSlangEntries: (v) => { slangEntries = v; },
      getSlangStoreWritable: () => slangStoreWritable, setSlangStoreWritable: (v) => { slangStoreWritable = v; },
      getInitialPromptsWritable, setInitialPromptsWritable,
      getPending: () => pending, setPending: (v) => { pending = v; },
      setConsoleServerRef: (s) => { consoleServerRef = s; },
      social, socialV2, biliRuntime, activeWaits, sessionTransportMap, qqEntityIds, wechatEntityIds,
      collectors, feedbackTimes, forwardMediaRefs, initialPrompts, markReadCalledKeys, memContactsCache,
      messageMediaStore, modelAppliedSessions, pendingCarryoverReasons, pendingSendToolCalls,
      pendingWakeKeys, activeTurnReadOnlyLeases, queued, queuedHintAt, reverse, seenForwardIds,
      sendToolSucceededSessions, sessionModels, sessionPromises, slangExtractionCooldowns,
      slangResearchingIds, slangSubmitTimes, slangWindows, toolCallNames, turnLeaseNoted,
      v2TurnStartAt, wakeConfigMissCount, wakeConfigUpdatedKeys, selfRefShownSessions,
      botPermissions, silenceJudge, sqliteMemory, semanticAux, sharedMemory, genericAdapter,
      biliClient, BiliAuthError, companionState, agyDailySchedule, groupStyleManager,
      douyinCdp, douyinWatch, qzoneClient, runAutonomousQzonePost, syncQzoneAutoScheduler, tokenLedger, runtimeDb, slowWorkerPool, elasticRollover,
      promptAudit, runtimeMetrics, onebotLauncher, priceTable, extensionManager, extensionMarket, refImageStore,
      trpgStore, factCheckStore, reminderStore, musicClient, ncmTogether, autoHealWatchdog,
      drainSlowRuntimeQueue, readConfigObject, atomicWriteJson, atomicWriteText, readJsonSafe,
      normalizeSemanticAuxConfig, maskSemanticAuxConfig, runSleepWithSemantic, embedSingleFactQuietly,
      currentEmbeddingModelLabel, getMemContactsCached, dismissFriendProfile, undismissFriendProfile,
      sanitizeDisplayName, normalizeSharedMemoryConfig, normalizeGenericChannelConfig,
      getAllowedBiliMids, isOwnerBiliSessionKey, isOwnerQqSessionKey, isOwnerWechatSessionKey, isOwnerChatSessionKey, isOwnerPrivateSessionKey, isOwnerUser, resolveOwnerWechatUid, getResolvedIdentityLinks, resolveLinkedPeer, sendToQQ, canonicalV2Key,
      normalizeBiliConfig, parseRoamShareTargets, normalizeCompanionConfig, normalizeGroupStyleConfig,
      getGroupRecentMessagesForStyle, getBiliShareCandidates, isSessionAllowedInCurrentMode,
      normalizeDouyinConfig, scheduleBiliWatch, triggerBiliRoamShare, resolveBiliStickerFilePath,
      rememberProtectedCredential, hasKnownTokenFragment, redactSensitiveText, redactKnownTokensOnly, onebotHealthSnapshot,
      wechatHealthSnapshot, isAgyEngineReady, getLocalVersionInfo, getInstalledPluginDir,
      checkPluginUpdate, performOnlineUpdate, discoverClientLanguageServer, callClientLsRpc,
      saveState, saveSocialV2State, syncStickerLibrary, scanLocalStickerEntries, saveStickerStoreSafe,
      readStickerImageBuffer, getSelfAvatarThumbForSession, releaseLock, spawnDetached,
      appendActivity, readActivityTail, log, acknowledgeMessagesV2, agyEffortOptions, allowSlangSubmit,
      allowed, appendFeedbackEntry, appendMemoryV2, applyContactsSnapshot, applyRoleInjectLimit,
      applyStickerNoteV2, assertGroupMember, backupPresetFile, resolveWechatLauncherConfig,
      normalizeWechatConfig, isWechatKey, getBotForKey, resolveSessionPlatform, parsePlatformKey,
      makePlatformKey, contactCompositeKey, isGroupSessionKey, isPrivateSessionKey,
      buildV2TargetTokenHeader, isCliProcessIdentityBound, cancelAllSocialTimers, cancelPendingEntry, cancelProactiveCheckV2,
      cancelReplyCheckV2, cancelSocialTimers, captureSendGuard, catAgentsMdPath, checkDsh,
      cleanupSocialForModeChange, clearAllPendingWakeLeases, disarmPendingWakeLease, resetSendChain,
      clearAllSocialV2Timers, clearSocialV2Timers, collectStickerV2, computeGapsV2, computeWakeSafetyV2,
      confirmedSlangListV2, currentRoleHint, currentRoleHintV2, deliverPrompt, dispatchBiliWakePrompt,
      drainAllPromptQueues, drainPromptQueue, ensureMissingGroupNames, ensureSession, ensureWakeableV2,
      enterActive, escapeCqText, fetchMediaData, fetchModelCatalog, fetchOneBotAvBuffer,
      findCjkSpaceWarning, findMessageMedia, findSplitBoundaryWarning, flushSummaries, forgetAgentToken,
      forgetDeliveryCursor, formatMemoryV2, formatParticipationV2, resolveSessionPromptHintsV2,
      resolveSessionWakeOverrideV2, applySessionWakeOverrideNowV2, defaultWakeConfigV2, forwardMediaKey,
      getSocialV2State, getStickerImageData, hardenStateDirAcl, initialPromptMaxChars,
      invalidateSlangLearnerSession, isSelfSentMessageId, isSleepingConfigV2, knownPresetName,
      leaveActive, listPresetBackups, maybeQueueSlangResearch, modeAllowed, normalizeModeInput,
      normalizeOwnerQQ, normalizeReasoningEffort, normalizeSpeakerIdsV2, noteModelMessagesV2,
      pickWakeTriggersV2, preSleepWaitBlockedV2, presetPromptWarnings, presetStatus, publicSlangEntry,
      queueSlangTask, readFeedbackEntries, readPresetPromptText, readRoleContent, readRoleState,
      readThroughSeqV2, readToolLog, reconcileSessionPolicies, recordSentMessagesV2,
      refreshAllDefaultWakeConfigsV2, rememberForwardMedia, replyTimingV2, requestedReadThroughSeqV2,
      resolveReplyInfo, resolveReplyTargetV2, resolveSelfAvatarPath, resolveVoicePathForOperator,
      resolveVoicePathForV2, roleFilePath, roleForWake, roleSummaries, roleWarnings,
      runSlangExtraction, runSlangResearch, safeResolveAgyBinary, sanitizeRoleName, saveSlangStore,
      scheduleProactiveCheckV2, scheduleReplyCheckV2, seedContactsCacheFromDisk, selfIdentityTextV2,
      sendGeneratedImageV2, sendMessagesV2, sendSelfImageV2, sendStickerV2, sendVoiceForV2,
      speakVoiceV2, normalizeTtsConfig, maskTtsConfig, synthesizeSpeech, triggerReminderNow,
      shareMusicCardV2, sendVoiceV2, sendWakePromptV2, syncProactiveTimersV2,
      getOwnerProactiveStatusV2, scheduleOwnerProactiveV2, runOwnerProactiveCheckNowV2,
      enterOwnerSleepModeV2, cancelOwnerSleepModeV2, wakeResetOwnerProactiveV2,
      createOwnerEventAlarmV2, cancelOwnerEventAlarmV2, adjustOwnerSlotByBotV2,
      clearOwnerProactiveLogsV2, onOwnerRawSleepTagV2, normalizeOwnerProactiveSchedule,
      stripHiddenProactiveTags, sendWebImageV2, resolveSessionRole, setSessionRoleOverride,
      setInitialPrompt, setStickerRemarkV2, setupSleepTimerV2, shouldBlockSilentReply, sleep,
      stickerEnabled, commitStickerEntries, getVisibleStickerEntries, stopRetiredSessionWork,
      suggestQuietMsV2, toModelMedia, unquoteJsonString, unwrap, v2ToolEnabled, validateRoleContent,
      validateRoleName, verifyVoiceMessageSent, voiceBudgetCheck, voiceBudgetCommit, voiceCfg,
      voiceLibrary, withTimeout, writeRoleContent, writeRoleState,
    });
  }

  function loadSocialV2State() {
    return socialV2Persistence.loadSocialV2State();
  }

  loadSocialV2State();
  if (cfg.socialV2?.memoryV2?.enabled !== false) {
    try {
      const bf = sqliteMemory.backfillFromSocialV2(socialV2.conversations);
      if (!bf.skipped && (bf.eventsAdded || bf.profilesAdded || bf.factsAdded)) {
        log(`[memory-sqlite] 已从存量 social-v2 自动回填历史记忆: 事件=${bf.eventsAdded}, 事实=${bf.factsAdded}, 画像=${bf.profilesAdded}`);
      }
    } catch (bfErr) {
      log(`[memory-sqlite] 历史记忆回填异常: ${bfErr?.message ?? bfErr}`);
    }
  }
  loadInitialPrompts();

  const remoteTaskRunner = createRemoteTaskRunner({
    ROOT,
    stateDir: STATE_DIR,
    workspaceDir: ROOT,
    fetchImpl: proxyAwareFetch,
    getCfg: () => cfg,
    sendToQQ: (...a) => sendToQQ(...a),
    getSocialV2: () => socialV2,
    getBot: () => bot,
    sqliteMemory,
    redactSensitiveText: redactKnownTokensOnly,
    appendActivity,
    log,
  });

  joinRequestManager = createJoinRequestManager({
    runtimeDb,
    getCfg: () => cfg,
    getBot: () => bot,
    getSelfUserId: () => selfUserId,
    botPermissions,
    isOwnerUser,
    sendToQQ: (...a) => sendToQQ(...a),
    convKey,
    appendActivity,
    log,
  });

  // ── 入站消息处理、事件多路复用与 OneBot 双通道启动 ─────────────────────────
  const {
    handleIncoming, handlePokeNotice, recallIncoming,
  } = createIncomingCommandAndChatHandler({
    ROOT, MAX_MEDIA_COUNT, MAX_MEDIA_STORE_PER_KEY, DSH_CONTROL_TIMEOUT_MS, SILENT_MARKER,
    DIRECTION_HINT, SPACE_SPLIT_HINT,
    getCfg: () => cfg,
    getState: () => state,
    getApi: () => api,
    getBot: () => bot,
    getWechatBot: () => wechatBot,
    getDshReady: () => dshReady,
    getCurrentMode: () => currentMode,
    getSelfUserId: () => selfUserId,
    getSelfDisplayName: () => selfDisplayName,
    wechatHealth, sessionTransportMap, qqEntityIds, wechatEntityIds, messageMediaStore,
    seenForwardIds, modelAppliedSessions, reverse, collectors, sendToolSucceededSessions,
    pendingSendToolCalls, v2TurnStartAt, turnLeaseNoted, toolCallNames, pending, queued,
    queuedHintAt, sessionPromises, selfRefShownSessions, pendingWakeKeys, wakeConfigUpdatedKeys,
    markReadCalledKeys, wakeConfigMissCount, slangWindows, slangExtractionCooldowns,
    slangSubmitTimes,
    getSocial: () => social,
    getSocialV2: () => socialV2,
    bumpSessionEpoch: () => { sessionEpoch += 1; },
    agyDailySchedule, ncmTogether, extensionManager, remoteTaskRunner, joinRequestManager, trpgStore, repeatChain, factCheckStore,
    factCheckAutoCooldown, pendingFactCheckPrevCooldown, pendingFactCheckByKey, silenceJudge,
    semanticAux, convKey, matchesPlatformScopedList, modeAllowed, allowed, ignoredSender,
    isSessionAllowedInCurrentMode, resolveGroupMemberName, resolveReplyInfo, segmentsToText,
    extractMediaFromSegments, isQuoteTargetSelf, transcribeIncomingVoiceSegments,
    fetchOneBotAvBuffer, detectAudioFormat, readRoleState, writeRoleState, resolveSessionRole,
    sanitizeRoleName, currentRoleHint,
    handlePendingAnswer: (...a) => handlePendingAnswer(...a),
    cancelPendingEntry: (...a) => cancelPendingEntry(...a),
    forgetDeliveryCursor, drainPromptQueue, cancelSocialTimers, clearSocialV2Timers,
    disarmPendingWakeLease, forgetAgentToken, saveSocialV2State, saveState, withTimeout,
    sendToQQ, lastSendSucceeded, recordSentMessagesV2, appendSocialV2Message,
    resolveSessionWakeOverrideV2, readThroughSeqV2, acknowledgeMessagesV2,
    evaluateWakeTriggerV2, isDirectedWakeReason, extendPendingMessageMergeV2, feedSlangWindow,
    sanitizeDisplayName, sanitizeUntrustedText, mediaHintFor, isGroupMutedNow,
    hasAtAllWithoutExplicitSelf, isSocialEnabled, appendRecentMessage, socialState,
    appendSummary, triggerActiveDurationExit, scheduleSocialReply, isDirectAddress, enterActive,
    buildContextBlock, deliverPrompt, sendQueueHintOnce, appendSocialV2Poke, getSocialV2State,
    scheduleWakeV2,
    isOwnerUser,
    isPokeBlockedByOverride: (a, b) => resolveSessionWakeOverrideV2(b || a)?.preset === 'at_only',
    appendActivity, log,
  });

  const {
    cancelPendingEntry, handlePendingAnswer, handleRecallNotice, pumpMux,
  } = createMuxAndNoticeRuntime({
    APPROVE_WORDS, REJECT_WORDS, DSH_CONTROL_TIMEOUT_MS, SILENT_TURN_TIMEOUT_MS, SILENT_MARKER,
    getCfg: () => cfg,
    getState: () => state,
    getApi: () => api,
    getIsAgyBackend: () => isAgyBackend,
    getCurrentMode: () => currentMode,
    getSocial: () => social,
    getSocialV2: () => socialV2,
    getSlangEntries: () => slangEntries,
    reverse, pending, collectors, v2TurnStartAt, turnLeaseNoted, sendToolSucceededSessions,
    pendingSendToolCalls, toolCallNames, learnerSessions, learnerCollectors, learnerWaiters,
    biliRuntime, replyInfoCache, messageMediaStore, seenForwardIds, markReadCalledKeys,
    wakeConfigUpdatedKeys, wakeConfigMissCount, pendingWakeKeys, activeTurnReadOnlyLeases,
    hostLookupUsedKeys, activeWaits, sqliteMemory, elasticRollover, botPermissions,
    runtimeMetrics, withTimeout, convKey, canonicalV2Key, saveSocialV2State, getSocialV2State,
    sendToQQ, sendBurstToQQ, planSocialTimeline, lastSendSucceeded, markTurnStarted,
    markTurnDelivered, refreshMode, refreshPresetList, reconcileSessionPolicies,
    handleSessionSnapshot, recordSessionUsage, isCurrentSession, isSendToolName,
    sanitizeToolArgs, appendToolLog, v2SessionAllowed, v2ToolEnabled, shouldBlockSilentReply,
    shouldAuditKey, hasKnownTokenFragment, redactSensitiveText, isSleepingConfigV2, preSleepWaitBlockedV2,
    readThroughSeqV2, requestedReadThroughSeqV2, acknowledgeMessagesV2, ensureWakeableV2,
    cancelReplyCheckV2, scheduleReplyCheckV2, resolveReplyTargetV2, sendStickerV2, sendFastPokeV2, speakVoiceV2,
    computeGapsV2, sendMessagesV2, recordSentMessagesV2, armPendingWakeLease,
    disarmPendingWakeLease, clearAllPendingWakeLeases, deliverPrompt, buildWakeReminderPromptV2,
    defaultWakeConfigV2, replayPendingWakeReasonsV2, onOwnerProactiveTurnEndedV2,
    onOwnerRawSleepTagV2, isSilentMarker, isSocialEnabled, socialState, isTimerWakeReason,
    reportTurnFailure,
    cleanupOrphanLearnerSession: (frame) => {
      if (frame.sessionId !== slangLearnerSessionId && !(learnerWaiters.get(frame.sessionId)?.length > 0)) {
        learnerSessions.delete(frame.sessionId);
        api.events.forget?.(frame.sessionId);
        modelAppliedSessions.delete(frame.sessionId);
      }
    },
    resetThinkingGuardWakeConfig: (key) => {
      const guardSt = getSocialV2State(key);
      acknowledgeMessagesV2(guardSt, readThroughSeqV2(guardSt));
      guardSt.wakeConfig = defaultWakeConfigV2(key);
      saveSocialV2State();
    },
    isInternalSummaryOutput: (cleanedPrivate) => {
      const isPureFinishPunctuation = /^[。\.…·\s]+$/.test(cleanedPrivate);
      const looksLikeInternalSummary = isPureFinishPunctuation
        || /(?:^(?:已收尾|进入潜水|本轮唤醒|发送失败|调用失败|操作失败)|unreadCount|throughSeq|preSleepWait|qq_wait_for_messages|qq_set_wake_config|qq_mark_read|qq_send_message|私聊会话\s*(?:qq:|wechat:)?private:|保持不打扰|无需回复|agent\s*token|会话令牌|token\s*无效|未授权|Encountered error|403\s*Forbidden)/i.test(cleanedPrivate)
        || isDefaultInternalSummaryOutput(cleanedPrivate);
      return looksLikeInternalSummary;
    },
    onStreamFinally: () => {
      biliRuntime.activeTurns.clear();
    },
    sleep, appendActivity, log,
  });

  onebotLauncher = createOneBotLauncher({
    getConfig: () => cfg.onebotLauncher,
    log,
  });
  globalThis.__qqCatStopOnebotLauncher = () => onebotLauncher.stop();

  bot = new OneBotClient({
    ...cfg.onebot,
    reconnect: true,
  });

  attachOneBotEventDispatch(bot, {
    getCfg: () => cfg,
    handleIncoming, handlePokeNotice, handleGroupBanNotice, handleGroupIncreaseNotice,
    handleRecallNotice: event => {
      recallIncoming(event);
      return handleRecallNotice(event);
    },
    handleRequestEvent: (ev) => joinRequestManager?.handleOneBotRequestEvent(ev),
    noteUpstreamPacket, noteReceiveHealth, reportOnebotHealth, onebotHealth,
    runtimeMetrics, pollOnebotStatus,
    getSelfUserId: () => selfUserId,
    setSelfUserId: (uid) => { selfUserId = uid; },
    setSelfIdentity: (nick) => {
      selfNickname = String(nick).toLowerCase();
      selfDisplayName = String(nick).trim();
    },
    onOnebotConnected: () => {
      triggerOwnerStartupProactiveCheckV2('qq_connected');
      if (cfg.joinRequests?.enabled === true && cfg.joinRequests?.syncOnConnect !== false) {
        void joinRequestManager?.syncFromOneBot().catch(() => {});
      }
    },
    log,
  });

  wechatLauncher = createOneBotLauncher({
    getConfig: () => resolveWechatLauncherConfig(),
    log,
  });
  globalThis.__qqCatStopWechatLauncher = () => wechatLauncher.stop();

  wechatBot = new OneBotClient({
    mode: 'ws-reverse',
    reversePath: cfg.wechat?.reversePath || '/onebot/v11/wechat',
    strictReversePath: true,
    accessToken: cfg.onebot?.accessToken || '',
    reconnect: true,
  });
  globalThis.__qqCatStopWechatBot = () => wechatBot?.close?.();

  attachWechatBotDispatch(wechatBot);

  startConsoleServer();
  if (isAgyBackend && cfg.remoteTask?.enabled === true && cfg.remoteTask?.bootPrewarm !== false) {
    setTimeout(() => { remoteTaskRunner.prewarmStandby().catch(() => {}); }, 1500).unref?.();
  }
  startDshWatch();
  startOnebotWatch();
  scheduleBiliWatch();
  scheduleReminderWatch();

  if (cfg.onebotLauncher?.enabled && cfg.onebotLauncher?.executablePath) {
    onebotLauncher.start({ manual: false }).catch((err) => {
      log(`[onebot-launcher] 自动拉起协议端失败: ${err?.message ?? err}`);
    });
  }

  if (cfg.wechat?.enabled && cfg.wechat?.autoStart) {
    wechatLauncher.start({ manual: false }).catch((err) => {
      log(`[wechat] 自动拉起微信本地桥失败: ${err?.message ?? err}`);
    });
  }

  if (cfg.onebot?.mode !== 'ws-reverse') {
    bot.connect().catch((error) => {
      log(`OneBot 首次正向连接未成功（将在后台自动重连，也可在控制台切换接入方式）: ${error?.message ?? error}`);
    });
  } else {
    log('正在等待 OneBot 机器人通过反向 WebSocket 连入...');
  }

  if (cfg.socialV2?.sticker?.enabled !== false) {
    syncStickerLibrary(true).catch(() => {});
  }

  await pumpMux();
}

process.on('SIGINT', () => {
  log('退出中…');
  try { globalThis.__qqCatStopReminders?.(); } catch {}
  try { globalThis.__qqCatStopAgySchedule?.(); } catch {}
  try { globalThis.__qqCatStopDouyin?.(); } catch {}
  try { globalThis.__qqCatStopNcm?.(); } catch {}
  try { globalThis.__qqCatStopOnebotLauncher?.(); } catch {}
  try { globalThis.__qqCatStopWechatLauncher?.(); } catch {}
  try { globalThis.__qqCatStopWechatBot?.(); } catch {}
  try { globalThis.__qqCatStopDesktopPet?.(); } catch {}
  try { globalThis.__qqCatStopExtensions?.(); } catch {}
  try { globalThis.__agyApiInstance?.closeAllWarmProcesses?.(); } catch {}
  try { globalThis.__qqCatFlushSocialV2State?.(); } catch {}
  try { globalThis.__sqliteMemoryClose?.(); } catch {}
  try { globalThis.__runtimeDbClose?.(); } catch {}
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('SIGTERM', () => {
  try { globalThis.__qqCatStopReminders?.(); } catch {}
  try { globalThis.__qqCatStopAgySchedule?.(); } catch {}
  try { globalThis.__qqCatStopDouyin?.(); } catch {}
  try { globalThis.__qqCatStopNcm?.(); } catch {}
  try { globalThis.__qqCatStopOnebotLauncher?.(); } catch {}
  try { globalThis.__qqCatStopWechatLauncher?.(); } catch {}
  try { globalThis.__qqCatStopWechatBot?.(); } catch {}
  try { globalThis.__qqCatStopDesktopPet?.(); } catch {}
  try { globalThis.__qqCatStopExtensions?.(); } catch {}
  try { globalThis.__agyApiInstance?.closeAllWarmProcesses?.(); } catch {}
  try { globalThis.__qqCatFlushSocialV2State?.(); } catch {}
  try { globalThis.__sqliteMemoryClose?.(); } catch {}
  try { globalThis.__runtimeDbClose?.(); } catch {}
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('unhandledRejection', (error) => {
  log('未处理异常:', error?.stack ?? error?.message ?? error);
});
process.on('uncaughtException', (error) => {
  if (error?.code === 'EPIPE' || error?.code === 'ERR_STREAM_DESTROYED') {
    return;
  }
  try { log('致命异常（进程即将退出）:', error?.stack ?? error?.message ?? error); } catch {}
  try { globalThis.__qqCatFlushSocialV2State?.(); } catch {}
  try { saveState(); } catch {}
  releaseLock();
  process.exit(1);
});
process.on('exit', () => releaseLock());

main().catch((error) => {
  console.error('[bridge] 启动失败:', error);
  process.exit(1);
});
