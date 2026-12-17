import { executeCliTurnWithSlot, executeAgyCliPrintTurn } from './agy/cli-turn-executor.js';
export { executeAgyCliPrintTurn };
import { executeClientLsTurnMethod, executeExternalApiTurnMethod } from './agy/client-ls-and-external-turns.js';
import { loadMonitor } from './load-monitor.js';
import { TURN_CLOCK, performanceOptions } from './turn-performance.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn as nodeSpawn, execFile as nodeExecFile } from 'node:child_process';
import { applySystemProxyToEnv, proxyAwareFetch } from './system-proxy.js';
import {
  archiveClientConversationQuietly,
  createStandbyClientLsCascade,
  discoverClientLanguageServer,
  executeClientLsTurn,
  formatClientModelDisplayName,
  prewarmClientLsSessionEnv,
  probeClientLsAvailableModels,
  probeTranscriptLastPromptTokens,
} from './client-ls-runner.js';
import {
  ExternalConversationStore,
  executeExternalChatTurn,
  prewarmExternalChatEndpoint,
  isExternalChatBackendMode,
  isExternalProviderConfigured,
  isQuotaExhaustedError,
  maskExternalApiConfig,
  normalizeExternalApiConfig,
  prewarmExternalChatConnection,
  probeExternalChatModels,
  resolveConfiguredFallbackProvider,
  resolveExternalTurnModel,
} from './external-chat-backend.js';
import { createAsyncAtomicJsonWriter } from './v2-hybrid-speedup.js';

import {
  AGY_ACCEPTED_EFFORT_OPTIONS,
  AGY_BACKEND_MODES,
  AGY_EFFORT_OPTIONS,
  DEFAULT_AGY_MODEL,
  DEFAULT_CONTEXT_GUARD,
  EFFORT_LABELS,
  FALLBACK_AGY_MODELS,
  MAX_CLIENT_LS_PROMPT_CHARS,
  MODEL_HAS_EFFORT_SUFFIX_RE,
  atomicWriteJson,
  classifyAgyModelGroup,
  classifyUpstreamError,
  extractToolArgs,
  finishInputSample,
  fitPromptWithinBudget,
  mapWakeReasonToPreviewTag,
  normalizeAgyToolName,
  normalizeAgyUsage,
  normalizeContextGuardConfig,
  normalizeEffortValue,
  noteFirstInput,
  parseAgyModelsOutput,
  pickBestAvailableAgyModel,
  promptContentToText,
  readJsonSafe,
  recentCacheRatio,
  resolveAgyBinary,
  resolveEffectiveContextGuard,
  resolvePinnedAgyBinary,
  sanitizeForLive,
  startInputSample,
  summarizePromptForLivePreview,
  validateSafeAgyBinaryPath,
} from './agy/prompt-budget-and-preview.js';
import {
  buildAgyCliEnv,
  buildIsolatedAgyLoginCommand,
  buildWindowsDetachedLoginSpawnSpec,
  inspectBotAgyHomeCredentials,
  resolveDefaultBotAgyHome,
  resolveEffectiveBotAgyHome,
  syncBotAgyHomeCredentials,
  validateSafeBotAgyHomePath,
} from './agy/bot-home-isolation.js';

export {
  AGY_ACCEPTED_EFFORT_OPTIONS,
  AGY_BACKEND_MODES,
  AGY_EFFORT_OPTIONS,
  DEFAULT_AGY_MODEL,
  DEFAULT_CONTEXT_GUARD,
  FALLBACK_AGY_MODELS,
  MAX_CLIENT_LS_PROMPT_CHARS,
  buildAgyCliEnv,
  buildIsolatedAgyLoginCommand,
  buildWindowsDetachedLoginSpawnSpec,
  classifyAgyModelGroup,
  classifyUpstreamError,
  finishInputSample,
  fitPromptWithinBudget,
  inspectBotAgyHomeCredentials,
  mapWakeReasonToPreviewTag,
  normalizeAgyToolName,
  normalizeAgyUsage,
  normalizeContextGuardConfig,
  noteFirstInput,
  parseAgyModelsOutput,
  pickBestAvailableAgyModel,
  resolveAgyBinary,
  resolveDefaultBotAgyHome,
  resolveEffectiveBotAgyHome,
  resolveEffectiveContextGuard,
  resolvePinnedAgyBinary,
  summarizePromptForLivePreview,
  syncBotAgyHomeCredentials,
  validateSafeAgyBinaryPath,
  validateSafeBotAgyHomePath,
};

export function normalizeMaxConcurrentTurns(raw, fallback = 2) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  const rounded = Math.round(n);
  return rounded === 0 ? 0 : Math.min(16, Math.max(1, rounded));
}

// Perf 12: 多会话 P0~P4 优先级调度 + 等效等待时间老化补偿（Aging）防饥饿：
// P0 (owner/p0): 主人私聊 / 直接 @ 最高优；P1 (direct/interactive/p1): 普通私聊/连续对话；
// P2 (group_active/p2): 群聊主动参与；P3 (proactive/p3): 主动关怀/定时任务；P4 (background/p4): 后台整理。
// 等效排队时间 orderAt = queuedAt - headStart，普通消息等满差值后新到高优任务不会无限插队。
const SLOT_HEAD_START_MS = new Map([
  ['owner', 4000],
  ['p0', 4000],
  ['direct', 2400],
  ['p1', 1200],
  ['interactive', 0],
  ['group_active', -600],
  ['p2', -600],
  ['proactive', -2000],
  ['p3', -2000],
  ['background', -4000],
  ['p4', -4000],
]);

// Use metadata already in memory. Missing media classification or a lookup
// continuation must not promote a task to the short-text lane.
function estimateSlotCost(session, job, background) {
  if (background) return 'background';
  if (job.lookupContinuation) return 'unknown';
  if (job.wakeTiming?.content === 'image') return 'image';
  if (session.conversationId && session.lastPromptTokens >= 50000
    && !(session.lastCacheRatio >= 0.75)) return 'long';
  if (job.wakeTiming?.content === 'text' && job.promptText?.length <= 12000) return 'text';
  return 'unknown';
}

const LIVE_STATE_WRITERS = new Map();
let stateExitHookRegistered = false;
function ensureStateExitHook() {
  if (stateExitHookRegistered) return;
  stateExitHookRegistered = true;
  process.once('exit', () => {
    for (const writer of LIVE_STATE_WRITERS.values()) {
      try {
        if (writer.isPending()) writer.flushSync();
      } catch {}
    }
  });
}

export class AgyApiClient {
  constructor({
    backendMode = 'auto',
    performance,
    recordPerformance,
    binaryPath = '',
    dataDir = '',
    botAgyHome = '',
    workspaceDir = process.cwd(),
    stateFile = '',
    defaultModel = DEFAULT_AGY_MODEL,
    defaultEffort = 'low',
    turnTimeoutMs = 600000,
    maxThinkingMs = 75_000,
    maxThinkingChars = 5500,
    toolStallTimeoutMs = 150_000,
    toolStallSlowTimeoutMs = 300_000,
    contextGuard = undefined,
    externalApi = undefined,
    maxConcurrentTurns = 2,
    warmPoolEnabled = undefined,
    maxWarmProcesses = 4,
    warmIdleTtlMs = 2 * 60 * 60 * 1000,
    rateLimitCooldownMs = 45 * 1000,
    fatalAuthCooldownMs = 180 * 1000,
    log = () => {},
    resolveKey = () => '',
    resolveSessionToken = () => '',
    resolveMcpProfile = () => '',
    onInlineHostLookup = null,
    sqliteMemory = null,
    spawnImpl = nodeSpawn,
    execFileImpl = nodeExecFile,
    fetchImpl = proxyAwareFetch,
    homeDir = os.homedir(),
    maxLiveHistory = 500,
    modelsCacheTtlMs = 5 * 60 * 1000,
  } = {}) {
    this.perf = performanceOptions(performance);
    this.recordPerformance = recordPerformance;
    this.backendMode = AGY_BACKEND_MODES.includes(String(backendMode || '').trim())
      ? String(backendMode).trim()
      : 'auto';
    this.stateFile = stateFile ? path.resolve(String(stateFile)) : '';
    this.dataDir = String(dataDir || '').trim()
      ? path.resolve(String(dataDir).trim())
      : (this.stateFile ? path.dirname(path.dirname(this.stateFile)) : '');
    this.botAgyHome = String(botAgyHome || process.env.BOT_AGY_HOME || '').trim();
    this.binaryPath = resolveAgyBinary(binaryPath, { dataDir: this.dataDir });
    this.workspaceDir = path.resolve(String(workspaceDir || process.cwd()));
    this.defaultModel = String(defaultModel || DEFAULT_AGY_MODEL).trim();
    this.defaultEffort = normalizeEffortValue(defaultEffort, 'low');
    this.toolStallTimeoutMs = toolStallTimeoutMs;
    this.toolStallSlowTimeoutMs = toolStallSlowTimeoutMs;
    this.turnTimeoutMs = Number.isFinite(Number(turnTimeoutMs)) && Number(turnTimeoutMs) > 0
      ? Number(turnTimeoutMs)
      : 600000;
    this.maxThinkingMs = Number.isFinite(Number(maxThinkingMs)) && Number(maxThinkingMs) >= 0
      ? Math.round(Number(maxThinkingMs))
      : 75_000;
    this.maxThinkingChars = Number.isFinite(Number(maxThinkingChars)) && Number(maxThinkingChars) >= 0
      ? Math.round(Number(maxThinkingChars))
      : 5500;
    this.contextGuard = normalizeContextGuardConfig(contextGuard);
    this.externalApi = normalizeExternalApiConfig(externalApi);
    this._externalConvStore = new ExternalConversationStore();
    this.log = typeof log === 'function' ? log : () => {};
    this.resolveKey = typeof resolveKey === 'function' ? resolveKey : () => '';
    this.resolveSessionToken = typeof resolveSessionToken === 'function' ? resolveSessionToken : () => '';
    this.resolveMcpProfile = typeof resolveMcpProfile === 'function' ? resolveMcpProfile : () => '';
    this._onInlineHostLookup = typeof onInlineHostLookup === 'function' ? onInlineHostLookup : null;
    this.sqliteMemory = sqliteMemory || null;
    this._spawn = spawnImpl;
    this._execFile = execFileImpl;
    this._fetch = fetchImpl;
    this._homeDir = homeDir;
    this._hasCustomSpawn = spawnImpl !== nodeSpawn;
    this._hasCustomExecFile = execFileImpl !== nodeExecFile;
    this.warmPoolEnabled = warmPoolEnabled !== undefined ? Boolean(warmPoolEnabled) : !this._hasCustomSpawn;
    this.maxWarmProcesses = Math.max(1, Math.min(12, Math.round(Number(maxWarmProcesses) || 4)));
    this.warmIdleTtlMs = Math.max(10_000, Number(warmIdleTtlMs) || 2 * 60 * 60_000);
    this.maxConcurrentTurns = normalizeMaxConcurrentTurns(maxConcurrentTurns, 2);
    this.rateLimitCooldownMs = Math.max(1000, Number(rateLimitCooldownMs) || 45_000);
    this.fatalAuthCooldownMs = Math.max(5000, Number(fatalAuthCooldownMs) || 180_000);

    this._warmPool = new Map(); // sessionId -> WarmProcEntry
    this._standbyWarmPool = new Map(); // sessionId -> Standby WarmProcEntry (Turn-16 pre-warmed)
    this._standbyClientLsCascades = new Map(); // sessionId -> { cascadeId, model, cascadeConfig, createdAt }
    this._standbyClientLsInFlight = new Map(); // sessionId -> Promise
    this._globalRunningSlots = 0;
    this._backgroundRunningSlots = 0;
    this._globalSlotWaiters = [];
    this._circuitUntil = 0;
    this._circuitReason = '';
    this._circuitKind = '';
    this._clientLsStatus = { connected: false, address: '', lsVersion: '', checkedAt: 0 };
    this._maxLiveHistory = Math.max(50, Number(maxLiveHistory) || 500);
    this._modelsCacheTtlMs = Math.max(1000, Number(modelsCacheTtlMs) || 300000);

    this._rpcSeq = 0;
    this._liveSeq = 0;
    this._liveHistory = [];
    this._liveListeners = new Set();
    this._muxConsumers = new Set();
    this._desiredFollows = new Set();

    this._workspacesById = new Map();
    this._workspacesByPath = new Map();
    this._sessions = new Map();
    this._settings = new Map();
    this._modelsCache = null;
    this._modelsFetchedAt = 0;
    this._modelsSource = 'fallback';
    this._modelsInFlight = null;
    this._stateFileSeeded = Boolean(this.stateFile && fs.existsSync(this.stateFile));
    this._asyncStateWriter = this.stateFile
      ? createAsyncAtomicJsonWriter(this.stateFile, {
          debounceMs: 80,
          syncWriteFn: (target, data) => atomicWriteJson(target, data),
          log: this.log,
        })
      : null;

    this._loadState();
    if (this.stateFile && this._asyncStateWriter) {
      ensureStateExitHook();
      LIVE_STATE_WRITERS.set(this.stateFile, this._asyncStateWriter);
    }
  }

  _nextRpcId() {
    this._rpcSeq += 1;
    return `agy-rpc-${this._rpcSeq}`;
  }

  _ok(value) {
    return { rpcId: this._nextRpcId(), result: { ok: true, value } };
  }

  _err(code, message) {
    return { rpcId: this._nextRpcId(), result: { ok: false, error: { code: String(code), message: String(message) } } };
  }

  _binaryExists() {
    if (!this.binaryPath) return false;
    try {
      return fs.existsSync(this.binaryPath) && fs.statSync(this.binaryPath).isFile();
    } catch {
      return false;
    }
  }

  _resolveSessionKey(sessionId) {
    if (!sessionId) return '';
    try {
      return String(this.resolveKey(sessionId) || '');
    } catch {
      return '';
    }
  }

  _resolveSessionToken(sessionId) {
    if (!sessionId) return '';
    try {
      return String(this.resolveSessionToken(sessionId) || '').trim();
    } catch {
      return '';
    }
  }

  _resolveMcpProfile(sessionId) {
    if (!sessionId) return '';
    try {
      return String(this.resolveMcpProfile(sessionId) || '').trim().toLowerCase();
    } catch {
      return '';
    }
  }

  _loadState() {
    if (!this.stateFile) return;
    const priorWriter = LIVE_STATE_WRITERS.get(this.stateFile);
    if (priorWriter && priorWriter !== this._asyncStateWriter && priorWriter.isPending()) {
      try { priorWriter.flushSync(); } catch {}
    }
    const data = readJsonSafe(this.stateFile);
    if (!data || typeof data !== 'object' || !data.sessions || typeof data.sessions !== 'object') return;
    for (const [sessionId, rec] of Object.entries(data.sessions)) {
      if (!sessionId || !rec || typeof rec !== 'object') continue;
      const rawConvId = typeof rec.conversationId === 'string' && rec.conversationId ? rec.conversationId : null;
      const isEphemeralExtConv = Boolean(rawConvId && rawConvId.startsWith('ext-'));
      const convId = isEphemeralExtConv ? null : rawConvId;
      const recModel = typeof rec.model === 'string' && rec.model ? rec.model : this.defaultModel;
      const convModel = convId
        ? (typeof rec.conversationModel === 'string' && rec.conversationModel ? rec.conversationModel : recModel)
        : null;
      let restoredPromptTokens = isEphemeralExtConv
        ? 0
        : (Number.isFinite(Number(rec.lastPromptTokens)) ? Number(rec.lastPromptTokens) : 0);
      if (convId && restoredPromptTokens <= 0 && !this._hasCustomSpawn) {
        restoredPromptTokens = probeTranscriptLastPromptTokens(convId, this._homeDir);
      }
      this._sessions.set(sessionId, {
        sessionId,
        sessionKey: typeof rec.sessionKey === 'string' ? rec.sessionKey : '',
        workspaceId: String(rec.workspaceId || 'ws-default'),
        cwd: String(rec.cwd || this.workspaceDir),
        agentPreset: String(rec.agentPreset || 'qq-chat-v2'),
        conversationId: convId,
        conversationModel: convModel,
        lastBackend: typeof rec.lastBackend === 'string' ? rec.lastBackend : '',
        model: recModel,
        effort: normalizeEffortValue(rec.effort, this.defaultEffort),
        queue: [],
        running: false,
        activeTurn: null,
        currentTool: null,
        turnSeq: Number.isFinite(Number(rec.turnSeq)) ? Number(rec.turnSeq) : 0,
        convTurns: isEphemeralExtConv ? 0 : (Number.isFinite(Number(rec.convTurns)) ? Number(rec.convTurns) : 0),
        lastPromptTokens: restoredPromptTokens,
        lastTurnEndedAt: Number.isFinite(Number(rec.lastTurnEndedAt)) ? Number(rec.lastTurnEndedAt) : 0,
        rotationCount: Number.isFinite(Number(rec.rotationCount)) ? Number(rec.rotationCount) : 0,
        lastRotationReason: typeof rec.lastRotationReason === 'string' ? rec.lastRotationReason : '',
        eventSeq: Number.isFinite(Number(rec.eventSeq)) ? Number(rec.eventSeq) : 0,
        createdAt: Number(rec.createdAt) || Date.now(),
        updatedAt: Number(rec.updatedAt) || Date.now(),
      });
    }
  }

  _buildStateSnapshot() {
    const sessions = {};
    for (const [sessionId, s] of this._sessions.entries()) {
      let resolvedKey = String(s.sessionKey || '').trim();
      if (!resolvedKey && typeof this.resolveKey === 'function') {
        try { resolvedKey = String(this.resolveKey(sessionId) || '').trim(); } catch {}
      }
      sessions[sessionId] = {
        sessionKey: resolvedKey,
        conversationId: s.conversationId || null,
        conversationModel: s.conversationId ? (s.conversationModel || null) : null,
        lastBackend: s.lastBackend || '',
        model: s.model || this.defaultModel,
        effort: s.effort ?? this.defaultEffort,
        workspaceId: s.workspaceId || 'ws-default',
        cwd: s.cwd || this.workspaceDir,
        agentPreset: s.agentPreset || 'qq-chat-v2',
        turnSeq: s.turnSeq || 0,
        convTurns: s.convTurns || 0,
        lastPromptTokens: s.lastPromptTokens || 0,
        lastTurnEndedAt: s.lastTurnEndedAt || 0,
        rotationCount: s.rotationCount || 0,
        lastRotationReason: s.lastRotationReason || '',
        eventSeq: s.eventSeq || 0,
        createdAt: s.createdAt || Date.now(),
        updatedAt: s.updatedAt || Date.now(),
      };
    }
    return { version: 1, updatedAt: Date.now(), sessions };
  }

  _saveState({ sync = false } = {}) {
    if (!this.stateFile || !this._asyncStateWriter) return;
    if (sync) {
      this.flushStateSync();
      return;
    }
    this._asyncStateWriter.schedule(() => {
      this._stateFileSeeded = true;
      return this._buildStateSnapshot();
    });
  }

  flushStateSync() {
    if (!this.stateFile || !this._asyncStateWriter) return false;
    this._stateFileSeeded = true;
    return this._asyncStateWriter.flushSync(() => this._buildStateSnapshot());
  }

  async flushStateAsync() {
    if (!this.stateFile || !this._asyncStateWriter) return;
    await this._asyncStateWriter.flushAsync();
    this._stateFileSeeded = true;
  }

  _ensureSessionRecord(sessionId, overrides = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) throw new Error('sessionId is required');
    let session = this._sessions.get(sid);
    if (!session) {
      const now = Date.now();
      session = {
        sessionId: sid,
        workspaceId: String(overrides.workspaceId || 'ws-default'),
        cwd: String(overrides.cwd || this.workspaceDir),
        agentPreset: String(overrides.agentPreset || 'qq-chat-v2'),
        conversationId: null,
        conversationModel: null,
        model: String(overrides.model || this.defaultModel),
        effort: normalizeEffortValue(overrides.effort, this.defaultEffort),
        queue: [],
        running: false,
        activeTurn: null,
        currentTool: null,
        turnSeq: 0,
        convTurns: 0,
        lastPromptTokens: 0,
        lastTurnEndedAt: 0,
        rotationCount: 0,
        lastRotationReason: '',
        eventSeq: 0,
        createdAt: now,
        updatedAt: now,
      };
      this._sessions.set(sid, session);
      this._saveState();
    } else {
      let dirty = false;
      if (overrides.workspaceId && session.workspaceId !== overrides.workspaceId) {
        session.workspaceId = String(overrides.workspaceId);
        dirty = true;
      }
      if (overrides.cwd && session.cwd !== overrides.cwd) {
        session.cwd = String(overrides.cwd);
        dirty = true;
      }
      if (overrides.agentPreset && session.agentPreset !== overrides.agentPreset) {
        session.agentPreset = String(overrides.agentPreset);
        dirty = true;
      }
      if (dirty) {
        session.updatedAt = Date.now();
        this._saveState();
      }
    }
    return session;
  }

  // ── Base / Control ──────────────────────────────────────────────────────────

  resolveBase() {
    return `agy-cli://${this.workspaceDir}`;
  }

  rebind(_nextBase) {
    return false;
  }

  setContextGuard(nextCfg) {
    this.contextGuard = normalizeContextGuardConfig(nextCfg);
    return { ...this.contextGuard };
  }

  getContextGuard() {
    return { ...this.contextGuard };
  }

  setInlineHostLookupHandler(fn) {
    this._onInlineHostLookup = typeof fn === 'function' ? fn : null;
  }

  setSqliteMemory(mem) {
    this.sqliteMemory = mem || null;
  }

  isExternalBackendActive() {
    if (isExternalChatBackendMode(this.backendMode)) return true;
    const now = Date.now();
    if (this._quotaFallbackUntil && now < this._quotaFallbackUntil) return true;
    return false;
  }

  prewarmExternalConnection() {
    const provider = this.backendMode === 'gemini-api'
      ? 'gemini-api'
      : (this.backendMode === 'openai-compat'
        ? 'openai-compat'
        : (this.externalApi?.fallbackProvider === 'gemini-api' ? 'gemini-api' : 'openai-compat'));
    return prewarmExternalChatEndpoint(this.externalApi, provider);
  }

  getSessionContextStats(sessionId) {
    const s = this._sessions.get(String(sessionId || ''));
    if (!s) {
      return {
        exists: false,
        conversationId: null,
        convTurns: 0,
        lastPromptTokens: 0,
        lastTurnEndedAt: 0,
        rotationCount: 0,
        lastRotationReason: '',
        running: false,
      };
    }
    let promptTokens = Number(s.lastPromptTokens) || 0;
    if (s.conversationId && !String(s.conversationId).startsWith('ext-') && promptTokens <= 0 && !this._hasCustomSpawn) {
      promptTokens = probeTranscriptLastPromptTokens(s.conversationId, this._homeDir);
      if (promptTokens > 0) s.lastPromptTokens = promptTokens;
    }
    return {
      exists: true,
      conversationId: s.conversationId || null,
      convTurns: Number(s.convTurns) || 0,
      lastPromptTokens: promptTokens,
      lastTurnEndedAt: Number(s.lastTurnEndedAt) || 0,
      rotationCount: Number(s.rotationCount) || 0,
      lastRotationReason: s.lastRotationReason || '',
      running: Boolean(s.running),
    };
  }

  rotateSessionConversation(sessionId, reason = 'manual_compact') {
    const s = this._sessions.get(String(sessionId || ''));
    if (!s) return { rotated: false, reason: 'session_not_found' };
    if (s.running) {
      // turn/end 事件在 _runTurn.finally(session.running=false) 之前同步发出；
      // 挂起重置原因，待当前回合退出微任务后立即补执行，彻底消除无状态会话（如黑话提取）漏轮换雪球。
      s._pendingRotateReason = reason;
      return { rotated: false, queued: true, reason: 'session_busy_queued' };
    }
    s._pendingRotateReason = '';
    const oldConvId = s.conversationId || null;
    if (!oldConvId && !s.convTurns && !s.lastPromptTokens) {
      return { rotated: false, reason: 'already_clean' };
    }
    const prevTokens = Number(s.lastPromptTokens) || 0;
    const prevTurns = Number(s.convTurns) || 0;
    s.conversationId = null;
    s.conversationModel = null;
    s._standbyBootstrapPending = false;
    s._standbyCascadeConfig = null;
    s.convTurns = 0;
    s.lastCacheRatio = 0;
    s.coldInputStreak = 0;
    s.lastPromptTokens = 0;
    s.rotationCount = (Number(s.rotationCount) || 0) + 1;
    s.lastRotationReason = String(reason || 'manual_compact');
    s.updatedAt = Date.now();
    const sid = String(sessionId || '');
    this._closeWarmProcess(sid);

    let standbyPromoted = false;
    const turnModel = String(s.model || this.defaultModel).trim();
    const standby = this._standbyWarmPool.get(sid);
    if (standby) {
      const turnEffort = normalizeEffortValue(s.effort || this.defaultEffort, this.defaultEffort);
      const { configSig } = this._buildWarmConfigSig(sid, { turnModel, turnEffort });
      if (
        !standby.closed
        && !standby.busy
        && standby.child
        && standby.child.exitCode === null
        && standby.child.signalCode === null
        && standby.configSig === configSig
        && !standby.conversationId
      ) {
        this._standbyWarmPool.delete(sid);
        while (this._warmPool.size >= this.maxWarmProcesses) {
          const oldestFree = [...this._warmPool.entries()].find(([, v]) => !v.busy);
          if (!oldestFree) break;
          this._closeWarmProcess(oldestFree[0]);
        }
        this._warmPool.set(sid, standby);
        this._touchWarmIdleTimer(sid, standby);
        standbyPromoted = true;
      } else {
        this._closeStandbyWarmProcess(sid);
      }
    }

    const lsStandby = this._takeLsStandby(sid);
    if (lsStandby) {
      const freshEnough = (Date.now() - (Number(lsStandby.createdAt) || 0)) < 25 * 60_000;
      if (!standbyPromoted && lsStandby.cascadeId && freshEnough && (!lsStandby.requestedModel || lsStandby.requestedModel === turnModel)) {
        s.conversationId = lsStandby.cascadeId;
        s.conversationModel = turnModel;
        s._standbyBootstrapPending = true;
        s._standbyCascadeConfig = lsStandby.cascadeConfig || null;
        standbyPromoted = true;
      } else if (lsStandby.cascadeId && !this._hasCustomSpawn) {
        void archiveClientConversationQuietly(lsStandby.cascadeId, {
          fetchImpl: this._fetch,
          homeDir: this._homeDir,
        });
      }
    }
    this._saveState();

    if (oldConvId) {
      if (String(oldConvId).startsWith('ext-')) {
        this._externalConvStore.delete(oldConvId);
      } else if (!this._hasCustomSpawn) {
        void archiveClientConversationQuietly(oldConvId, {
          fetchImpl: this._fetch,
          homeDir: this._homeDir,
        });
      }
    }

    return {
      rotated: true,
      oldConversationId: oldConvId,
      prevTokens,
      prevTurns,
      rotationCount: s.rotationCount,
      reason: s.lastRotationReason,
      standbyPromoted,
    };
  }

  willRotateOnNextTurn(sessionId, nowMs = Date.now()) {
    const s = this._sessions.get(String(sessionId || ''));
    const sessionKey = this._resolveSessionKey(sessionId) || s?.sessionKey || String(sessionId || '');
    const cg = resolveEffectiveContextGuard(this.contextGuard, sessionKey);
    if (!cg || !cg.enabled) return { willRotate: false, reason: '' };
    if (!s || s.running || !s.conversationId) return { willRotate: false, reason: '' };

    let promptTokens = Number(s.lastPromptTokens) || 0;
    if (promptTokens <= 0 && !String(s.conversationId).startsWith('ext-') && !this._hasCustomSpawn) {
      promptTokens = probeTranscriptLastPromptTokens(s.conversationId, this._homeDir);
      if (promptTokens > 0) s.lastPromptTokens = promptTokens;
    }
    const turns = Number(s.convTurns) || 0;
    const lastEnd = Number(s.lastTurnEndedAt) || Number(s.updatedAt) || 0;
    const idleMin = lastEnd > 0 ? Math.max(0, (nowMs - lastEnd) / 60_000) : 0;
    const scopeTag = cg.isPrivateOverride ? '私聊长会话' : '上下文';

    if (cg.maxContextTokens > 0 && promptTokens >= cg.maxContextTokens) {
      return {
        willRotate: true,
        reason: `${scopeTag}达 ${(promptTokens / 1000).toFixed(1)}k ≥ 上限 ${(cg.maxContextTokens / 1000).toFixed(0)}k`,
      };
    }
    // Recent cache hit ratio is a hint only. Never postpone a hard token cap or an idle reset.
    const warmGroup = cg.warmGroupGrace && idleMin >= 0 && idleMin < 10
      && s.lastCacheRatio >= 0.75 && turns < cg.maxTurnsPerConv + 10
      && /^(?:qq:)?group:\d+$/.test(sessionKey);
    if (!warmGroup && cg.maxTurnsPerConv > 0 && turns >= cg.maxTurnsPerConv) {
      return {
        willRotate: true,
        reason: `${cg.isPrivateOverride ? '私聊长会话' : '连续对话'}达 ${turns} 轮 ≥ 上限 ${cg.maxTurnsPerConv} 轮`,
      };
    }
    if (cg.coldGroupRotation && cg.idleResetMinutes > 0 && idleMin >= 5 && idleMin < cg.idleResetMinutes
      && s.lastTurnEndedAt > 0 && s.coldInputStreak >= 2 && s.coldConversation === s.conversationId
      && promptTokens >= Math.max(50000, cg.idleMinTokens) && /^(?:qq:)?group:\d+$/.test(sessionKey)) {
      return { willRotate: true, reason: '群聊连续两轮大上下文零命中，空闲后换新' };
    }
    if (cg.idleResetMinutes > 0 && idleMin >= cg.idleResetMinutes && promptTokens >= cg.idleMinTokens) {
      return {
        willRotate: true,
        reason: `空闲 ${Math.round(idleMin)} 分钟防缓存过期全价重算 (${(promptTokens / 1000).toFixed(1)}k)`,
      };
    }
    return { willRotate: false, reason: '' };
  }

  checkAndRotateIfNeeded(sessionId, nowMs = Date.now()) {
    const verdict = this.willRotateOnNextTurn(sessionId, nowMs);
    if (!verdict.willRotate) return { rotated: false };
    return this.rotateSessionConversation(sessionId, verdict.reason);
  }

  async respond(_message, _signal) {
    return this._ok({ acknowledged: true });
  }

  async stopSessionWork(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new Error('sessionId is required');
    }
    const session = this._sessions.get(sessionId);
    if (!session) return { removed: 0, stopped: false };

    // Invalidate the preparation ticket before a late completion can repopulate
    // a cancelled or recreated session. A started standby is already archived.
    this._standbyClientLsInFlight.delete(sessionId);
    const removed = session.queue.length;
    session.queue.length = 0;

    let stopped = removed > 0;
    const active = session.activeTurn;
    if (active && !active.finished) {
      active.aborted = true;
      stopped = true;
      if (typeof active.cancelSlotWait === 'function') {
        active.cancelSlotWait();
      }
      this._closeWarmProcess(sessionId, { forceKill: true });
      this._closeStandbyWarmProcess(sessionId, { forceKill: true });
      this._killProcess(active.child);
      if (typeof active.cancelClientLs === 'function') {
        void active.cancelClientLs().catch(() => {});
      }
      if (active.donePromise) {
        try {
          await Promise.race([
            active.donePromise,
            new Promise((resolve) => setTimeout(resolve, 3500)),
          ]);
        } catch {
          // ignore
        }
      }
    } else {
      this._closeWarmProcess(sessionId);
      this._closeStandbyWarmProcess(sessionId);
    }
    session.updatedAt = Date.now();
    return { removed, stopped };
  }

  _killProcess(child) {
    if (!child || child.killed) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    const timer = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      } catch {
        // ignore
      }
    }, 1500);
    timer.unref?.();
  }

  // ── Model Discovery & Switching ─────────────────────────────────────────────

  async fetchAvailableModels({ force = false } = {}) {
    const now = Date.now();
    if (!force && Array.isArray(this._modelsCache) && this._modelsCache.length > 0 && (now - this._modelsFetchedAt) < this._modelsCacheTtlMs) {
      return {
        models: this._modelsCache.map((m) => ({ ...m })),
        source: this._modelsSource,
      };
    }

    if (!force && this._modelsInFlight) {
      return this._modelsInFlight;
    }

    const run = (async () => {
      if (isExternalChatBackendMode(this.backendMode)) {
        const extModels = await probeExternalChatModels(this.externalApi, this.backendMode, {
          fetchImpl: this._fetch,
        });
        this._modelsSource = extModels.source;
        this._modelsProbed = Boolean(extModels.probed);
        this._modelsCache = extModels.models.map((m) => ({ ...m }));
        this._modelsFetchedAt = Date.now();
        return {
          models: this._modelsCache.map((m) => ({ ...m })),
          source: extModels.source,
          probed: Boolean(extModels.probed),
        };
      }
      // 在 auto / client-ls 模式下只要桌面客户端在线（且非单测注入的 mock CLI），优先从客户端 LS 实时探测该账号真实开放的模型列表
      if (!this._hasCustomSpawn && !this._hasCustomExecFile && this.backendMode !== 'agy-cli') {
        const ls = await this.refreshClientLsStatus({ force });
        if (ls.connected) {
          let probedList = [];
          try {
            const rawModels = await probeClientLsAvailableModels({ force, fetchImpl: this._fetch, homeDir: this._homeDir });
            probedList = rawModels
              .map((item) => {
                const id = typeof item === 'string' ? item : item.id;
                const name = (typeof item === 'object' && item?.name) ? item.name : formatClientModelDisplayName(id);
                return { id, name, group: classifyAgyModelGroup(id, name) };
              })
              .filter((m) => !/^gpt(?:-|_|$)|\bgpt-oss\b/i.test(String(m?.id || '').trim()));
          } catch {}
          if (probedList.length > 0) {
            this._modelsSource = 'client-ls';
            this._modelsProbed = true;
            this._modelsCache = probedList;
            this._modelsFetchedAt = Date.now();
            return {
              models: this._modelsCache.map((m) => ({ ...m })),
              source: 'client-ls',
              probed: true,
            };
          }
          if (this.backendMode === 'client-ls' || !this._binaryExists()) {
            this._modelsSource = 'client-ls';
            this._modelsProbed = false;
            this._modelsCache = FALLBACK_AGY_MODELS.map((m) => ({ ...m }));
            this._modelsFetchedAt = Date.now();
            return {
              models: this._modelsCache.map((m) => ({ ...m })),
              source: 'client-ls',
              probed: false,
            };
          }
        } else if (this.backendMode === 'client-ls' || !this._binaryExists()) {
          this._modelsSource = 'fallback';
          this._modelsProbed = false;
          this._modelsCache = FALLBACK_AGY_MODELS.map((m) => ({ ...m }));
          this._modelsFetchedAt = Date.now();
          return {
            models: this._modelsCache.map((m) => ({ ...m })),
            source: 'fallback',
            probed: false,
          };
        }
      }
      try {
        const stdout = await new Promise((resolve, reject) => {
          this._execFile(
            this.binaryPath,
            ['models'],
            {
              cwd: this.workspaceDir,
              timeout: 15000,
              maxBuffer: 2 * 1024 * 1024,
              windowsHide: true,
              encoding: 'utf8',
              env: buildAgyCliEnv({ botAgyHome: this.botAgyHome, dataDir: this.dataDir }),
            },
            (err, out) => {
              if (err) return reject(err);
              resolve(String(out ?? ''));
            }
          );
        });
        const parsed = parseAgyModelsOutput(stdout);
        if (parsed.length > 0) {
          this._modelsCache = parsed;
          this._modelsFetchedAt = Date.now();
          this._modelsSource = 'agy-cli';
          this._modelsProbed = true;
          return {
            models: parsed.map((m) => ({ ...m })),
            source: 'agy-cli',
            probed: true,
          };
        }
        throw new Error('agy models returned no parseable models');
      } catch (error) {
        this.log(`[agy-client] 拉取 agy models 失败，使用内置清单: ${error?.message ?? error}`);
        this._modelsSource = 'fallback';
        if (!this._modelsCache || force) {
          this._modelsCache = FALLBACK_AGY_MODELS.map((m) => ({ ...m }));
          this._modelsFetchedAt = Date.now();
        }
        return {
          models: this._modelsCache.map((m) => ({ ...m })),
          source: 'fallback',
        };
      }
    })();

    this._modelsInFlight = run;
    try {
      return await run;
    } finally {
      if (this._modelsInFlight === run) this._modelsInFlight = null;
    }
  }

  setDefaultModel({ model, effort, skipSessionIds = null } = {}) {
    const modelChanged = typeof model === 'string' && model.trim().length > 0;
    if (modelChanged) {
      this.defaultModel = model.trim();
    }
    if (effort !== undefined) {
      this.defaultEffort = normalizeEffortValue(effort, this.defaultEffort);
    }
    const skipSet = skipSessionIds instanceof Set
      ? skipSessionIds
      : new Set(Array.isArray(skipSessionIds) ? skipSessionIds : []);
    const now = Date.now();
    this.resetCircuitBreaker();
    for (const sid of [...this._warmPool.keys()]) {
      if (skipSet.has(sid)) continue;
      const entry = this._warmPool.get(sid);
      if (entry && !entry.busy) this._closeWarmProcess(sid);
    }
    for (const sid of [...this._standbyWarmPool.keys()]) {
      if (skipSet.has(sid)) continue;
      this._closeStandbyWarmProcess(sid);
    }
    let rotatedCount = 0;
    for (const session of this._sessions.values()) {
      if (skipSet.has(session.sessionId)) continue;
      const prevBoundModel = session.conversationModel || session.model || '';
      session.model = this.defaultModel;
      session.effort = this.defaultEffort;
      session.updatedAt = now;
      if (
        modelChanged
        && session.conversationId
        && prevBoundModel
        && prevBoundModel !== this.defaultModel
        && (session.lastBackend === 'client-ls' || !this._hasCustomSpawn)
      ) {
        const rot = this.rotateSessionConversation(session.sessionId, `切换模型 ${prevBoundModel} -> ${this.defaultModel}`);
        if (rot?.rotated || rot?.queued) rotatedCount += 1;
      }
    }
    this._saveState();
    this._emitLive({
      type: 'model_changed',
      sessionId: '',
      key: '',
      model: this.defaultModel,
      effort: this.defaultEffort,
      rotatedCount,
    });
    return { model: this.defaultModel, effort: this.defaultEffort, rotatedCount };
  }

  // ── Live Viewer API ─────────────────────────────────────────────────────────

  subscribeLive(fn) {
    if (typeof fn !== 'function') return () => {};
    this._liveListeners.add(fn);
    return () => {
      this._liveListeners.delete(fn);
    };
  }

  getLiveHistory({ key = '', limit = 150 } = {}) {
    const filterKey = String(key || '').trim();
    const maxItems = Math.max(1, Math.min(this._maxLiveHistory, Number(limit) || 150));
    const list = filterKey
      ? this._liveHistory.filter((item) => item.key === filterKey || item.type === 'model_changed')
      : this._liveHistory;
    return list.slice(-maxItems);
  }

  setBackendMode(mode) {
    const m = String(mode || '').trim();
    if (AGY_BACKEND_MODES.includes(m) && m !== this.backendMode) {
      this.backendMode = m;
      this._modelsCache = null;
      this._modelsFetchedAt = 0;
      this._reviewBackendSlots();
      if (
        (m === 'openai-compat' && this.externalApi?.openaiApiKey)
        || (m === 'gemini-api' && this.externalApi?.geminiApiKey)
      ) {
        this.prewarmExternalConnection();
      }
    }
    return this.backendMode;
  }

  setExternalApiConfig(patch = {}, { replace = false } = {}) {
    this.externalApi = replace
      ? normalizeExternalApiConfig(patch)
      : normalizeExternalApiConfig(patch, this.externalApi);
    this._modelsCache = null;
    this._modelsFetchedAt = 0;
    this._reviewBackendSlots();
    if (
      (this.backendMode === 'openai-compat' && this.externalApi?.openaiApiKey)
      || (this.backendMode === 'gemini-api' && this.externalApi?.geminiApiKey)
    ) {
      this.prewarmExternalConnection();
    }
    return this.getExternalApiConfig({ maskSecret: true });
  }

  getExternalApiConfig({ maskSecret = true } = {}) {
    return maskSecret ? maskExternalApiConfig(this.externalApi) : { ...this.externalApi };
  }

  getFallbackExternalBackend() {
    return resolveConfiguredFallbackProvider(this.externalApi);
  }

  setBotAgyHome(nextHome = '') {
    const normalized = String(nextHome || '').trim() ? path.resolve(String(nextHome).trim()) : '';
    if (this.botAgyHome === normalized) return this.botAgyHome;
    this.botAgyHome = normalized;
    this._modelsCache = null;
    this._modelsFetchedAt = 0;
    for (const [sid, entry] of [...this._warmPool.entries()]) {
      if (!entry?.busy) {
        this._closeWarmProcess(sid);
      }
    }
    for (const sid of [...this._standbyWarmPool.keys()]) {
      this._closeStandbyWarmProcess(sid);
    }
    return this.botAgyHome;
  }

  async refreshClientLsStatus({ force = false } = {}) {
    let ep;
    try {
      ep = await discoverClientLanguageServer({
        force,
        fetchImpl: this._fetch,
        homeDir: this._homeDir,
      });
    } catch {
      ep = null;
    }
    // 在异步探测结束后比较，多个调用共享一次发现时只处理一次状态切换。
    const wasConnected = Boolean(this._clientLsStatus?.connected);
    this._clientLsStatus = ep
      ? { connected: true, address: ep.address, lsVersion: ep.lsVersion || '', checkedAt: Date.now() }
      : { connected: false, address: '', lsVersion: '', checkedAt: Date.now() };
    if (this.backendMode === 'auto' && wasConnected !== this._clientLsStatus.connected) {
      this._reviewBackendSlots();
    }
    return this._clientLsStatus;
  }

  _canBypassCircuitViaExternal(cbStatus = this.getCircuitStatus()) {
    if (isExternalChatBackendMode(this.backendMode)) return true;
    return Boolean(cbStatus?.open && cbStatus.kind === 'rate_limit' && this.getFallbackExternalBackend());
  }

  _reviewBackendSlots() {
    // 后端切换会改变前台上限和后台保留名额。仅复查已排队任务，不抢占运行中的回合。
    if (!this._globalSlotWaiters?.length) return;
    if (this._circuitUntil > Date.now() && !this._canBypassCircuitViaExternal()) return;
    this._drainEligibleSlotWaiters();
  }

  async _selectTurnBackend() {
    if (this.backendMode === 'openai-compat') return 'openai-compat';
    if (this.backendMode === 'gemini-api') return 'gemini-api';
    const cb = this.getCircuitStatus();
    const quotaFallback = this.getFallbackExternalBackend();
    if (cb.open && cb.kind === 'rate_limit' && quotaFallback) {
      return quotaFallback;
    }
    if (this.backendMode === 'client-ls') return 'client-ls';
    if (this.backendMode === 'agy-cli') return 'agy-cli';
    // 测试注入了自定义 spawnMock 时保持走 CLI 路径，避免离线单测误连本机真实客户端
    if (this._hasCustomSpawn) return 'agy-cli';

    // auto 模式：优先探测本机正在运行的 Antigravity 客户端内置引擎（免装 CLI 开箱即用）；
    // 若客户端未打开且本机安装了 agy CLI，则无缝回退到 agy CLI。
    const ls = await this.refreshClientLsStatus({ force: false });
    if (ls.connected) return 'client-ls';
    if (this._binaryExists()) return 'agy-cli';
    const retryLs = await this.refreshClientLsStatus({ force: true });
    if (retryLs.connected) return 'client-ls';
    return 'client-ls';
  }

  // 调度热路径只查内存，不探测端口或 CLI；auto 在实际投递时仍可能回退，不能提前认定。
  isIdleFixedBackendSession(sessionId) {
    if (isExternalChatBackendMode(this.backendMode)) {
      if (!isExternalProviderConfigured(this.externalApi, this.backendMode)) return false;
      const extSession = this._sessions.get(sessionId);
      return Boolean(extSession && extSession.lastBackend === this.backendMode && !extSession.running && !extSession.queue.length);
    }
    if ((this.backendMode !== 'client-ls' && this.backendMode !== 'agy-cli')
      || (this.backendMode === 'client-ls' && (this._hasCustomSpawn || !this._clientLsStatus?.connected))
      || this._circuitUntil > Date.now()) return false;
    const session = this._sessions.get(sessionId);
    return Boolean(session && session.lastBackend === this.backendMode && !session.running && !session.queue.length);
  }

  getLiveStatus() {
    let activeTurns = 0;
    const sessions = [];
    for (const s of this._sessions.values()) {
      if (s.running) activeTurns += 1;
      sessions.push({
        sessionId: s.sessionId,
        key: this._resolveSessionKey(s.sessionId),
        conversationId: s.conversationId || null,
        lastBackend: s.lastBackend || null,
        model: s.model || this.defaultModel,
        effort: s.effort ?? this.defaultEffort,
        running: Boolean(s.running),
        queued: s.queue.length,
        currentTool: s.currentTool || null,
        updatedAt: s.updatedAt,
      });
    }
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    const cliOk = this._binaryExists();
    const lsOk = Boolean(this._clientLsStatus?.connected);
    const cbStatus = this.getCircuitStatus();
    const extMasked = maskExternalApiConfig(this.externalApi);
    const quotaFallbackBackend = (!isExternalChatBackendMode(this.backendMode) && cbStatus.open && cbStatus.kind === 'rate_limit')
      ? this.getFallbackExternalBackend()
      : '';
    let resolvedBackend;
    if (isExternalChatBackendMode(this.backendMode)) {
      resolvedBackend = this.backendMode;
    } else if (quotaFallbackBackend) {
      resolvedBackend = quotaFallbackBackend;
    } else if (this._hasCustomSpawn) {
      resolvedBackend = 'agy-cli';
    } else {
      resolvedBackend = this.backendMode === 'client-ls'
        ? 'client-ls'
        : (this.backendMode === 'agy-cli' ? 'agy-cli' : (lsOk || !cliOk ? 'client-ls' : 'agy-cli'));
    }
    const effectiveDefaultModel = resolvedBackend === 'openai-compat'
      ? (this.externalApi.openaiModel || this.defaultModel)
      : (resolvedBackend === 'gemini-api'
          ? (this.externalApi.geminiModel || this.defaultModel)
          : this.defaultModel);
    return {
      backend: resolvedBackend,
      backendMode: this.backendMode,
      clientLsConnected: lsOk,
      clientLsAddress: this._clientLsStatus?.address || '',
      clientLsVersion: this._clientLsStatus?.lsVersion || '',
      binaryPath: this.binaryPath,
      binaryExists: cliOk,
      botAgyHome: this.botAgyHome || '',
      botAgyHomeIsolated: Boolean(this.botAgyHome),
      workspaceDir: this.workspaceDir,
      defaultModel: effectiveDefaultModel,
      agyDefaultModel: this.defaultModel,
      defaultEffort: this.defaultEffort,
      modelsSource: this._modelsSource,
      externalApi: extMasked,
      quotaFallbackActive: Boolean(quotaFallbackBackend),
      quotaFallbackBackend: quotaFallbackBackend || '',
      activeTurns,
      backgroundRunningSlots: this._backgroundRunningSlots,
      slotPressure: {
        foregroundCap: this._effectiveTotalSlotCap(),
        backgroundCap: this._maxBackgroundSlots(),
        waiting: this._globalSlotWaiters.filter(w => !w.settled && !w.isBackground).length,
        waitingBackground: this._globalSlotWaiters.filter(w => !w.settled && w.isBackground).length,
      },
      warmPoolSize: this._warmPool.size,
      maxConcurrentTurns: this.maxConcurrentTurns,
      circuitBreaker: cbStatus,
      sessions,
    };
  }

  // ── 跨会话全局并发信号量 + 429/403 上游熔断器 + stream-json 常驻热进程池 ─────────

  getCircuitStatus(nowMs = Date.now()) {
    const remainingMs = Math.max(0, this._circuitUntil - nowMs);
    if (remainingMs <= 0) {
      return { open: false, remainingMs: 0, kind: '', reason: '' };
    }
    return {
      open: true,
      remainingMs,
      kind: this._circuitKind || 'rate_limit',
      reason: this._circuitReason || '上游限流保护冷却中',
    };
  }

  resetCircuitBreaker() {
    this._circuitUntil = 0;
    this._circuitReason = '';
    this._circuitKind = '';
  }

  _tripCircuitIfMatched(errText) {
    const cls = classifyUpstreamError(errText);
    if (!cls.isRateLimit && !cls.isFatalAuth) return false;
    const dur = cls.isFatalAuth ? this.fatalAuthCooldownMs : this.rateLimitCooldownMs;
    this._circuitUntil = Math.max(this._circuitUntil, Date.now() + dur);
    if (this._adaptiveSlotsEnabled()) {
      // Keep the normal cap for one extra minute after upstream cooldown.
      this._burstPausedUntil = this._circuitUntil + 60_000;
      this._scheduleSlotReview();
    }
    this._circuitKind = cls.isFatalAuth ? 'fatal_auth' : 'rate_limit';
    this._circuitReason = String(errText || '').slice(0, 180);
    this.log(
      `[circuit-breaker] 🛡️ 触发 Antigravity 上游熔断保护 (${this._circuitKind}, 冷却 ${Math.round(dur / 1000)}s): ${this._circuitReason}`,
    );
    return true;
  }

  _tripQuotaFallbackCircuit(errText) {
    const dur = this.rateLimitCooldownMs;
    this._circuitUntil = Math.max(this._circuitUntil, Date.now() + dur);
    if (this._adaptiveSlotsEnabled()) {
      this._burstPausedUntil = this._circuitUntil + 60_000;
      this._scheduleSlotReview();
    }
    this._circuitKind = 'rate_limit';
    this._circuitReason = String(errText || '').slice(0, 180);
    const fallbackProvider = this.getFallbackExternalBackend();
    if (fallbackProvider) {
      prewarmExternalChatEndpoint(this.externalApi, fallbackProvider);
    }
    this.log(
      `[circuit-breaker] ⚡ Antigravity 配额耗尽/429 冷却 ${Math.round(dur / 1000)}s，期间自动由备用外部 API 接管: ${this._circuitReason}`,
    );
  }

  _canSeamlessFallbackToExternal(errText, {
    emittedToolCallsCount = 0,
    emittedAnyAssistantText = false,
    aborted = false,
  } = {}) {
    if (aborted || emittedToolCallsCount > 0 || emittedAnyAssistantText) return '';
    if (isExternalChatBackendMode(this.backendMode)) return '';
    if (!isQuotaExhaustedError(errText)) return '';
    return this.getFallbackExternalBackend();
  }

  _adaptiveSlotsEnabled() {
    return this.perf?.adaptiveConcurrency === true && this.maxConcurrentTurns >= 2 && !this._hasCustomSpawn
      && (this.backendMode === 'client-ls' || (this.backendMode === 'auto' && this._clientLsStatus?.connected));
  }

  _scheduleSlotReview() {
    clearTimeout(this._slotReviewTimer);
    const now = Date.now();
    const next = Math.min(...[this._reserveUntil, this._burstPausedUntil].filter(t => t > now));
    if (!Number.isFinite(next)) return;
    this._slotReviewTimer = setTimeout(() => {
      this._drainEligibleSlotWaiters();
      this._scheduleSlotReview();
    }, next - now);
    this._slotReviewTimer.unref?.();
  }

  _maxBackgroundSlots() {
    if (this.maxConcurrentTurns <= 0) return 0;
    if (this.maxConcurrentTurns === 1) return 1;
    const reserve = this._adaptiveSlotsEnabled() && this._reserveUntil > Date.now()
      && this._globalRunningSlots > this._backgroundRunningSlots ? 2 : 1;
    return this.maxConcurrentTurns - reserve;
  }

  _effectiveTotalSlotCap(isBackground = false) {
    if (this.maxConcurrentTurns <= 0) return 0;
    const isLiveClientLs = !this._hasCustomSpawn
      && (this.backendMode === 'client-ls' || (this.backendMode === 'auto' && Boolean(this._clientLsStatus?.connected)));
    if (!isBackground && isLiveClientLs && this.maxConcurrentTurns >= 2) {
      if (this._adaptiveSlotsEnabled() && this._burstPausedUntil > Date.now()) return this.maxConcurrentTurns;
      return Math.min(16, this.maxConcurrentTurns + 1);
    }
    return this.maxConcurrentTurns;
  }

  _canGrantSlot(isBackground = false) {
    if (this.maxConcurrentTurns <= 0) return true;
    const totalCap = this._effectiveTotalSlotCap(isBackground);
    if (this._globalRunningSlots >= totalCap) return false;
    if (isBackground && this.maxConcurrentTurns >= 2 && this._backgroundRunningSlots >= this._maxBackgroundSlots()) {
      return false;
    }
    return true;
  }

  _pickNextEligibleWaiter() {
    // 清理已失效条目，并严格优先放行前台实时互动（!isBackground），再考虑后台静默任务
    for (let i = this._globalSlotWaiters.length - 1; i >= 0; i -= 1) {
      if (!this._globalSlotWaiters[i] || this._globalSlotWaiters[i].settled) {
        this._globalSlotWaiters.splice(i, 1);
      }
    }
    // 先按优先级和入队时间选出前两名，再判断是否可做一次同级让行。
    let best = -1;
    let second = -1;
    let background = -1;
    for (let i = 0; i < this._globalSlotWaiters.length; i += 1) {
      const w = this._globalSlotWaiters[i];
      if (w.isBackground) {
        if (background < 0) background = i;
      } else if (best < 0 || w.orderAt < this._globalSlotWaiters[best].orderAt) {
        second = best;
        best = i;
      } else if (second < 0 || w.orderAt < this._globalSlotWaiters[second].orderAt) {
        second = i;
      }
    }
    if (best < 0) best = background;
    if (best < 0 || !this._canGrantSlot(this._globalSlotWaiters[best].isBackground)) return null;
    // Only swap adjacent foreground candidates. No slot is reserved or
    // preempted. Each expensive job may yield once during its first 750 ms.
    const first = this._globalSlotWaiters[best];
    const next = this._globalSlotWaiters[second];
    if (next?.cost === 'text' && (first.cost === 'image' || first.cost === 'long')
      && first.priority === next.priority && !first.yielded && Date.now() - first.queuedAt < 750
      && this.perf?.costAwareScheduling && this._adaptiveSlotsEnabled()) {
      first.yielded = true;
      loadMonitor.promote();
      best = second;
    }
    return this._globalSlotWaiters.splice(best, 1)[0];
  }

  _acquireGlobalSlot(onCancelHook, { isBackground = false, priority = 'interactive', cost = 'unknown' } = {}) {
    const bg = Boolean(isBackground);
    if (!this._globalSlotWaiters.length && this._canGrantSlot(bg)) {
      this._globalRunningSlots += 1;
      if (bg) this._backgroundRunningSlots += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const queuedAt = Date.now();
      const waiter = {
        settled: false,
        isBackground: bg, priority, cost,
        queuedAt,
        orderAt: queuedAt - (SLOT_HEAD_START_MS.get(priority) ?? 0),
        grant: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          resolve(true);
        },
        cancel: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = this._globalSlotWaiters.indexOf(waiter);
          if (idx >= 0) this._globalSlotWaiters.splice(idx, 1);
          resolve(false);
        },
      };
      this._globalSlotWaiters.push(waiter);
      if (typeof onCancelHook === 'function') onCancelHook(waiter.cancel);
      if (this._canGrantSlot(bg)) this._drainEligibleSlotWaiters();
    });
  }

  _releaseGlobalSlot({ isBackground = false } = {}) {
    const bg = Boolean(isBackground);
    this._globalRunningSlots = Math.max(0, this._globalRunningSlots - 1);
    if (bg) {
      this._backgroundRunningSlots = Math.max(0, this._backgroundRunningSlots - 1);
    }
    this._drainEligibleSlotWaiters();
  }

  _drainEligibleSlotWaiters() {
    while (this._globalSlotWaiters.length > 0) {
      const next = this._pickNextEligibleWaiter();
      if (!next) break;
      this._globalRunningSlots += 1;
      if (next.isBackground) this._backgroundRunningSlots += 1;
      // Reserve one more place for follow-up traffic after a real foreground
      // wait. Never preempt active jobs or indefinitely extend a reservation.
      const now = Date.now();
      if (!next.isBackground && this._adaptiveSlotsEnabled()
        && now - next.queuedAt >= 150 && !(this._reserveUntil + 2000 > now)) {
        this._reserveUntil = now + 2000;
        this._scheduleSlotReview();
      }
      next.grant();
    }
  }

  /**
   * 运行时热更新全局并发上限（0=无限制，1~16=限量），放宽时立即按优先级唤醒排队中的会话。
   */
  setMaxConcurrentTurns(nextVal) {
    const clamped = normalizeMaxConcurrentTurns(nextVal, 2);
    this.maxConcurrentTurns = clamped;
    this._drainEligibleSlotWaiters();
    return this.maxConcurrentTurns;
  }

  _disposeWarmEntry(entry, { forceKill = false } = {}) {
    if (!entry) return;
    entry.closed = true;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    const child = entry.child;
    if (!child) return;
    try { child.stdin?.end(); } catch {}
    if (forceKill) {
      this._killProcess(child);
      return;
    }
    const grace = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        this._killProcess(child);
      }
    }, 1500);
    grace.unref?.();
  }

  _closeWarmProcess(sessionId, { forceKill = false } = {}) {
    const sid = String(sessionId || '');
    const entry = this._warmPool.get(sid);
    if (!entry) return;
    this._warmPool.delete(sid);
    this._disposeWarmEntry(entry, { forceKill });
  }

  _takeLsStandby(sid) {
    const entry = this._standbyClientLsCascades.get(sid);
    if (entry) {
      clearTimeout(entry.idleTimer);
      this._standbyClientLsCascades.delete(sid);
    }
    return entry;
  }

  _storeLsStandby(sid, created) {
    const entry = { ...created };
    const ttl = Math.min(this.warmIdleTtlMs, 25 * 60_000);
    entry.idleTimer = setTimeout(() => {
      if (this._standbyClientLsCascades.get(sid) === entry) this._closeLsStandby(sid);
    }, ttl);
    entry.idleTimer.unref?.();
    this._standbyClientLsCascades.set(sid, entry);
  }

  _closeLsStandby(sid) {
    const lsStandby = this._takeLsStandby(sid);
    if (lsStandby) {
      if (lsStandby.cascadeId && !this._hasCustomSpawn) {
        void archiveClientConversationQuietly(lsStandby.cascadeId, {
          fetchImpl: this._fetch,
          homeDir: this._homeDir,
        });
      }
    }
  }

  _closeStandbyWarmProcess(sessionId, { forceKill = false } = {}) {
    const sid = String(sessionId || '');
    this._closeLsStandby(sid);
    const entry = this._standbyWarmPool.get(sid);
    if (!entry) return;
    this._standbyWarmPool.delete(sid);
    this._disposeWarmEntry(entry, { forceKill });
  }

  closeAllWarmProcesses() {
    this._lsEnvWarm = null;
    this._standbyClientLsInFlight.clear();
    for (const sid of [...this._warmPool.keys()]) {
      this._closeWarmProcess(sid, { forceKill: true });
    }
    for (const sid of [...this._standbyWarmPool.keys(), ...this._standbyClientLsCascades.keys()]) {
      this._closeStandbyWarmProcess(sid, { forceKill: true });
    }
  }

  _touchWarmIdleTimer(sessionId, entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (!entry.busy && this._warmPool.get(sessionId) === entry) {
        this.log(`[warm-pool] 💤 会话 ${this._resolveSessionKey(sessionId) || sessionId} 常驻 CLI 空闲满 ${Math.round(this.warmIdleTtlMs / 60000)}m，自动回收进程释放内存`);
        this._closeWarmProcess(sessionId);
      }
    }, this.warmIdleTtlMs);
    entry.idleTimer.unref?.();
  }

  _touchStandbyIdleTimer(sessionId, entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    const standbyTtl = Math.min(this.warmIdleTtlMs, 30 * 60_000);
    entry.idleTimer = setTimeout(() => {
      if (!entry.busy && this._standbyWarmPool.get(sessionId) === entry) {
        this._closeStandbyWarmProcess(sessionId);
      }
    }, standbyTtl);
    entry.idleTimer.unref?.();
  }

  _buildWarmConfigSig(sessionId, { turnModel, turnEffort }) {
    const boundKey = this._resolveSessionKey(sessionId);
    const boundToken = this._resolveSessionToken(sessionId);
    const mcpProfile = this._resolveMcpProfile(sessionId);
    const tokSig = boundToken ? createHash('sha256').update(boundToken).digest('hex').slice(0, 12) : '';
    const homeSig = this.botAgyHome ? createHash('sha256').update(path.resolve(this.botAgyHome)).digest('hex').slice(0, 10) : 'shared';
    const configSig = `${turnModel}|${turnEffort || ''}|${boundKey || ''}|${tokSig}|${homeSig}|${mcpProfile || ''}`;
    return { boundKey, boundToken, mcpProfile, configSig };
  }

  _spawnWarmEntry(sessionId, { turnModel, turnEffort, usedConversationId, boundKey, boundToken, mcpProfile, configSig }) {
    const cliArgs = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--model', turnModel,
    ];
    if (!MODEL_HAS_EFFORT_SUFFIX_RE.test(turnModel) && turnEffort && AGY_ACCEPTED_EFFORT_OPTIONS.includes(turnEffort)) {
      cliArgs.push('--effort', turnEffort);
    }
    if (usedConversationId) {
      cliArgs.push('--conversation', usedConversationId);
    }
    cliArgs.push('--dangerously-skip-permissions', '--disable-slash-commands');

    const child = this._spawn(this.binaryPath, cliArgs, {
      cwd: this.workspaceDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildAgyCliEnv({ botAgyHome: this.botAgyHome, dataDir: this.dataDir, boundKey, boundToken, mcpProfile }),
    });

    const entry = {
      sessionId,
      child,
      configSig,
      conversationId: usedConversationId || '',
      busy: false,
      closed: false,
      idleTimer: null,
      stdoutBuf: '',
      stderrRing: [],
      lineListener: null,
      closeListener: null,
      prevCumUsage: { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 },
      prevCumDuration: 0,
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      entry.stdoutBuf += chunk;
      let idx;
      while ((idx = entry.stdoutBuf.indexOf('\n')) !== -1) {
        const line = entry.stdoutBuf.slice(0, idx);
        entry.stdoutBuf = entry.stdoutBuf.slice(idx + 1);
        if (typeof entry.lineListener === 'function') {
          entry.lineListener(line);
        }
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      const s = String(chunk || '').trim();
      if (s) {
        entry.stderrRing.push(s.slice(0, 1024));
        if (entry.stderrRing.length > 20) entry.stderrRing.shift();
      }
    });

    child.stdin?.on('error', () => {});
    child.on('error', (err) => {
      entry.closed = true;
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      if (this._warmPool.get(sessionId) === entry) {
        this._warmPool.delete(sessionId);
      }
      if (this._standbyWarmPool.get(sessionId) === entry) {
        this._standbyWarmPool.delete(sessionId);
      }
      if (typeof entry.closeListener === 'function') entry.closeListener(-1, err);
    });
    child.on('close', (code) => {
      entry.closed = true;
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      if (this._warmPool.get(sessionId) === entry) {
        this._warmPool.delete(sessionId);
      }
      if (this._standbyWarmPool.get(sessionId) === entry) {
        this._standbyWarmPool.delete(sessionId);
      }
      if (typeof entry.closeListener === 'function') entry.closeListener(typeof code === 'number' ? code : -1, null);
    });

    return entry;
  }

  /**
   * 在入站消息进入防抖合并窗口（220ms~2000ms）瞬间抢跑预热：
   * - 若会话尚无 conversationId（新群首轮、/reset 后首轮、重启后首轮）
   * - 或当前会话即将触发上下文轮换（如空闲 55 分钟过期、达到轮数/Token 上限）
   * 立即后台并发预建 Standby Cascade（或预探测 LS 端口/MCP），把冷启动隐藏在用户防抖等待期内。
   */
  _prewarmLsEnvironment() {
    // One client environment is shared by all its sessions. Only cache success.
    const prior = this._lsEnvWarm;
    if (prior && (prior.pending || prior.until > Date.now())) return prior.promise;
    const ticket = { pending: true, until: 0 };
    ticket.promise = prewarmClientLsSessionEnv({ fetchImpl: this._fetch, homeDir: this._homeDir, log: this.log })
      .catch(() => ({ ok: false }))
      .then(result => {
        ticket.pending = false;
        if (result?.ok && result.mcpReady) ticket.until = Date.now() + 3000;
        return result;
      });
    this._lsEnvWarm = ticket;
    return ticket.promise;
  }

  prewarmSessionForUpcomingTurn(sessionId, { nowMs = Date.now(), reason = 'debounce_prewarm' } = {}) {
    const activeFallbackExt = (!isExternalChatBackendMode(this.backendMode) && this.getCircuitStatus(nowMs).open)
      ? this.getFallbackExternalBackend()
      : '';
    const extTarget = isExternalChatBackendMode(this.backendMode) ? this.backendMode : activeFallbackExt;
    if (extTarget) {
      const warmPromise = prewarmExternalChatConnection(this.externalApi, extTarget, {
        fetchImpl: this._fetch,
        nowMs,
      }).catch(() => ({ prewarmed: false }));
      return { prewarmed: true, kind: 'external_tls_keepalive', provider: extTarget, warmPromise, reason };
    }
    const sid = String(sessionId || '');
    if (!sid) return { prewarmed: false, reason: 'missing_session_id' };
    const s = this._sessions.get(sid);
    if (!s) return { prewarmed: false, reason: 'session_not_found' };
    if (s.running) return { prewarmed: false, reason: 'session_running' };
    const needsFreshCascade = !s.conversationId || this.willRotateOnNextTurn(sid, nowMs).willRotate;
    if (needsFreshCascade) {
      const res = this.prepareStandbySession(sid, { reason, allowFreshSession: true });
      return {
        prewarmed: Boolean(res?.prepared),
        kind: 'standby_cascade',
        ...res,
      };
    }
    if (!this._hasCustomSpawn && this.backendMode !== 'agy-cli') {
      const envPromise = this._prewarmLsEnvironment();
      return { prewarmed: true, kind: 'ls_env_only', envPromise, reason };
    }
    return { prewarmed: false, reason: 'already_bound_conv' };
  }

  /**
   * 在第 16 轮预洗记忆阶段（或防抖预热阶段）提前孵化干净的备用热会话（usedConversationId=''），
   * 使 rotateSessionConversation 或首轮 _runTurnViaClientLs 可直接原子晋升接管，消除冷启动毛刺。
   */
  prepareStandbySession(sessionId, { reason = 'prewash', allowFreshSession = false } = {}) {
    if (isExternalChatBackendMode(this.backendMode)) {
      return { prepared: false, reason: 'external_api_stateless' };
    }
    const sid = String(sessionId || '');
    if (!sid) return { prepared: false, reason: 'missing_session_id' };
    const s = this._sessions.get(sid);
    if (!s) return { prepared: false, reason: 'session_not_found' };
    if (!s.conversationId && !s.convTurns && !allowFreshSession) {
      return { prepared: false, reason: 'already_fresh' };
    }
    const autoLs = this.backendMode === 'auto' && !this._hasCustomSpawn && this._clientLsStatus?.connected;
    if (autoLs && this._standbyWarmPool.has(sid)) this._closeStandbyWarmProcess(sid);
    if (this.warmPoolEnabled && this.backendMode !== 'client-ls' && !autoLs) {
      const turnModel = String(s.model || this.defaultModel).trim();
      const turnEffort = normalizeEffortValue(s.effort || this.defaultEffort, this.defaultEffort);
      const { boundKey, boundToken, mcpProfile, configSig } = this._buildWarmConfigSig(sid, { turnModel, turnEffort });
      const existing = this._standbyWarmPool.get(sid);
      if (
        existing
        && !existing.closed
        && !existing.busy
        && existing.child
        && existing.child.exitCode === null
        && existing.child.signalCode === null
        && existing.configSig === configSig
        && !existing.conversationId
      ) {
        this._touchStandbyIdleTimer(sid, existing);
        return { prepared: true, reused: true, mode: 'warm-cli', reason };
      }
      if (existing) {
        this._closeStandbyWarmProcess(sid);
      }
      const maxStandby = Math.max(2, Math.ceil(this.maxWarmProcesses / 2));
      while (this._standbyWarmPool.size >= maxStandby) {
        const oldestSid = this._standbyWarmPool.keys().next().value;
        if (!oldestSid) break;
        this._closeStandbyWarmProcess(oldestSid);
      }
      const entry = this._spawnWarmEntry(sid, {
        turnModel,
        turnEffort,
        usedConversationId: '',
        boundKey,
        boundToken,
        mcpProfile,
        configSig,
      });
      this._standbyWarmPool.set(sid, entry);
      this._touchStandbyIdleTimer(sid, entry);
      this.log(`[warm-pool] 🔥 会话 ${boundKey || sid} 已预热备用新会话进程 (${reason})`);
      return { prepared: true, reused: false, mode: 'warm-cli', reason };
    }
    if (!this._hasCustomSpawn && this.backendMode !== 'agy-cli') {
      const turnModel = String(s.model || this.defaultModel).trim();
      const existingLs = this._standbyClientLsCascades.get(sid);
      if (
        existingLs
        && existingLs.cascadeId
        && existingLs.requestedModel === turnModel
        && (Date.now() - (Number(existingLs.createdAt) || 0)) < 25 * 60_000
      ) {
        // Move recently used entries to the back without extending absolute expiry.
        this._standbyClientLsCascades.delete(sid);
        this._standbyClientLsCascades.set(sid, existingLs);
        return {
          prepared: true,
          reused: true,
          mode: 'client-ls-standby',
          cascadeId: existingLs.cascadeId,
          reason,
        };
      }
      if (existingLs) this._closeLsStandby(sid);
      let inFlight = this._standbyClientLsInFlight.get(sid);
      if (!inFlight) {
        const stateDir = this.stateFile ? path.dirname(this.stateFile) : '';
        const sessionKey = this._resolveSessionKey(sid);
        inFlight = (async () => {
          try {
            await this._prewarmLsEnvironment();
            if (this._standbyClientLsInFlight.get(sid) !== inFlight || this._sessions.get(sid) !== s) {
              return { ok: false, reason: 'superseded', cascadeId: '' };
            }
            const created = await createStandbyClientLsCascade({
              stateDir,
              sessionKey,
              model: turnModel,
              fetchImpl: this._fetch,
              homeDir: this._homeDir,
              log: this.log,
            });
            if (this._standbyClientLsInFlight.get(sid) !== inFlight || this._sessions.get(sid) !== s) {
              return { ok: false, reason: 'superseded', cascadeId: '' };
            }
            if (created?.ok && created.cascadeId) {
              const maxLsStandby = Math.max(4, this.maxWarmProcesses * 2);
              while (this._standbyClientLsCascades.size >= maxLsStandby) {
                const oldestSid = this._standbyClientLsCascades.keys().next().value;
                if (!oldestSid) break;
                this._closeLsStandby(oldestSid);
              }
              this._storeLsStandby(sid, created);
              this.log(`[client-ls] 🔥 会话 ${sessionKey || sid} 已预建备用空会话 cascadeId=${created.cascadeId} (${reason})`);
            }
            return created;
          } catch {
            return { ok: false, cascadeId: '' };
          } finally {
            if (this._standbyClientLsInFlight.get(sid) === inFlight) {
              this._standbyClientLsInFlight.delete(sid);
            }
          }
        })();
        this._standbyClientLsInFlight.set(sid, inFlight);
      }
      return {
        prepared: true,
        reused: false,
        mode: 'client-ls-standby',
        standbyPromise: inFlight,
        reason,
      };
    }
    return { prepared: false, reason: 'warm_pool_disabled' };
  }

  _getOrSpawnWarmProcess(sessionId, { turnModel, turnEffort, usedConversationId }) {
    const { boundKey, boundToken, mcpProfile, configSig } = this._buildWarmConfigSig(sessionId, { turnModel, turnEffort });
    const existing = this._warmPool.get(sessionId);
    if (
      existing
      && !existing.closed
      && !existing.busy
      && existing.child
      && existing.child.exitCode === null
      && existing.child.signalCode === null
      && existing.configSig === configSig
      && (existing.conversationId || '') === (usedConversationId || '')
    ) {
      // Refresh LRU order
      this._warmPool.delete(sessionId);
      this._warmPool.set(sessionId, existing);
      return existing;
    }
    if (existing) {
      this._closeWarmProcess(sessionId);
    }

    // 若请求的是新会话（!usedConversationId）且已有匹配 standby 进程，直接晋升复用
    if (!usedConversationId) {
      const standby = this._standbyWarmPool.get(sessionId);
      if (
        standby
        && !standby.closed
        && !standby.busy
        && standby.child
        && standby.child.exitCode === null
        && standby.child.signalCode === null
        && standby.configSig === configSig
        && !standby.conversationId
      ) {
        this._standbyWarmPool.delete(sessionId);
        while (this._warmPool.size >= this.maxWarmProcesses) {
          const oldestFree = [...this._warmPool.entries()].find(([, v]) => !v.busy);
          if (!oldestFree) break;
          this._closeWarmProcess(oldestFree[0]);
        }
        this._warmPool.set(sessionId, standby);
        this._touchWarmIdleTimer(sessionId, standby);
        return standby;
      }
      if (standby) {
        this._closeStandbyWarmProcess(sessionId);
      }
    }

    // Evict oldest idle warm process if pool is full
    while (this._warmPool.size >= this.maxWarmProcesses) {
      const oldestFree = [...this._warmPool.entries()].find(([, v]) => !v.busy);
      if (!oldestFree) break;
      this._closeWarmProcess(oldestFree[0]);
    }

    const entry = this._spawnWarmEntry(sessionId, {
      turnModel,
      turnEffort,
      usedConversationId,
      boundKey,
      boundToken,
      mcpProfile,
      configSig,
    });
    this._warmPool.set(sessionId, entry);
    this._touchWarmIdleTimer(sessionId, entry);
    return entry;
  }

  _emitLive(fields) {
    this._liveSeq += 1;
    const sessionId = String(fields.sessionId || '');
    const key = fields.key !== undefined ? String(fields.key) : this._resolveSessionKey(sessionId);
    const entry = {
      seq: this._liveSeq,
      ts: Date.now(),
      ...fields,
      sessionId,
      key,
    };
    this._liveHistory.push(entry);
    if (this._liveHistory.length > this._maxLiveHistory) {
      this._liveHistory.splice(0, this._liveHistory.length - this._maxLiveHistory);
    }
    for (const fn of this._liveListeners) {
      try {
        fn(entry);
      } catch {
        // ignore listener errors
      }
    }
    return entry;
  }

  emitLive(fields) {
    if (!fields || typeof fields !== 'object') return null;
    const sessionId = String(fields.sessionId || '');
    const session = sessionId ? this._sessions.get(sessionId) : null;
    const resolvedTurnId = fields.turnId
      || session?.activeTurn?.turnId
      || session?.lastTurnId
      || undefined;
    return this._emitLive({
      ...fields,
      ...(resolvedTurnId ? { turnId: String(resolvedTurnId) } : {}),
    });
  }

  // ── DSH-Compatible RPC Facades ──────────────────────────────────────────────

  async callUnary(method, payload = {}, _signal) {
    const endpoint = String(method || '').replace(/\./g, '/');

    if (endpoint === 'session/modelCatalog' || endpoint === 'session/models') {
      const { models } = await this.fetchAvailableModels();
      const efforts = AGY_ACCEPTED_EFFORT_OPTIONS.map((id) => ({
        id,
        name: EFFORT_LABELS[id]?.name || id,
        description: EFFORT_LABELS[id]?.description || '',
      }));
      const catId = this.backendMode === 'openai-compat'
        ? 'openai-compat'
        : (this.backendMode === 'gemini-api' ? 'gemini-api' : 'antigravity');
      const catName = this.backendMode === 'openai-compat'
        ? 'OpenAI 兼容 API'
        : (this.backendMode === 'gemini-api' ? 'Google Gemini API' : 'Antigravity CLI (Ultra)');
      return this._ok({
        groups: [
          {
            id: catId,
            name: catName,
            models: models.map((m) => ({
              id: m.id,
              name: m.name,
              group: m.group,
              reasoning: {
                defaultEffort: AGY_ACCEPTED_EFFORT_OPTIONS.includes(this.defaultEffort) ? this.defaultEffort : 'medium',
                efforts,
              },
            })),
          },
        ],
      });
    }

    if (endpoint === 'session/projections') {
      const sid = String(payload?.sessionId || '');
      const session = this._sessions.get(sid);
      if (!session) return this._ok(null);
      return this._ok({
        asOfSeq: session.eventSeq || 0,
        values: {
          inbox: {
            'next-turn': session.queue.map((q) => ({ id: q.requestId })),
            'next-step': [],
          },
          modelSelection: {
            lastUsed: {
              provider: 'antigravity',
              model: session.model || this.defaultModel,
              reasoningEffort: session.effort,
            },
          },
        },
      });
    }

    if (endpoint === 'session/cancel') {
      const sid = String(payload?.sessionId || '');
      if (!sid) return this._err('session/invalid', 'sessionId is required');
      const res = await this.stopSessionWork(sid);
      return this._ok({ cancelled: true, ...res });
    }

    if (endpoint === 'session/list') return this.sessions.list(payload);
    if (endpoint === 'session/create') return this.sessions.create(payload);
    if (endpoint === 'session/selectModel') return this.sessions.selectModel(payload);
    if (endpoint === 'session/prompt') return this.sessions.prompt(payload);
    if (endpoint === 'workspace/create') return this.workspace.create(payload);
    if (endpoint === 'workspace/rename') return this.workspace.rename(payload);
    if (endpoint === 'workspace/archiveSession') return this.workspace.archiveSession(payload);
    if (endpoint === 'agentPresets/list') return this.agentPresets.list(payload);
    if (endpoint === 'settings/describe') return this.settings.describe(payload);
    if (endpoint === 'settings/update') return this.settings.update(payload);

    return this._err('method/not-found', `unsupported agy-client method: ${method}`);
  }

  agentPresets = {
    list: async () => this._ok({
      presets: [
        { id: 'qq-chat-v2', name: 'QQ 二代仿真猫猫 (AGY)', isDefault: false },
        { id: 'qq-chat', name: 'QQ 聊天猫猫 (AGY)', isDefault: false },
        { id: 'standard', name: '标准模式 (AGY)', isDefault: true },
      ],
    }),
  };

  settings = {
    describe: async () => {
      const namespaces = [
        {
          ns: 'agent-presets',
          user: { default: 'standard' },
          value: { default: 'standard' },
        },
      ];
      for (const [ns, data] of this._settings.entries()) {
        if (ns === 'agent-presets') continue;
        namespaces.push({
          ns,
          user: { ...data },
          value: { ...data },
        });
      }
      return this._ok({ namespaces });
    },
    update: async (payload = {}) => {
      const ns = String(payload?.ns || '').trim();
      if (!ns) return this._err('settings/invalid', 'ns is required');
      const patch = payload?.patch && typeof payload.patch === 'object' ? payload.patch : {};
      const prev = this._settings.get(ns) || {};
      const next = { ...prev, ...patch };
      this._settings.set(ns, next);
      return this._ok({ ns, value: next });
    },
  };

  workspace = {
    create: async (payload = {}) => {
      const rawPath = String(payload?.path || this.workspaceDir);
      const normPath = path.resolve(rawPath);
      const existing = this._workspacesByPath.get(normPath);
      if (existing) {
        return this._ok({ created: false, workspace: { ...existing } });
      }
      const ws = {
        workspaceId: `agy-ws-${this._workspacesById.size + 1}`,
        path: normPath,
        title: String(payload?.title || 'QQ 聊天'),
      };
      this._workspacesById.set(ws.workspaceId, ws);
      this._workspacesByPath.set(normPath, ws);
      return this._ok({ created: true, workspace: { ...ws } });
    },
    rename: async (payload = {}) => {
      const workspaceId = String(payload?.workspaceId || '');
      const title = String(payload?.title || '');
      const ws = this._workspacesById.get(workspaceId);
      if (ws) ws.title = title;
      return this._ok({ workspace: ws ? { ...ws } : { workspaceId, title } });
    },
    archiveSession: async (payload = {}) => {
      const sessionId = String(payload?.sessionId || '');
      if (!sessionId) return this._err('session/invalid', 'sessionId is required');
      await this.stopSessionWork(sessionId);
      const prev = this._sessions.get(sessionId);
      if (prev?.conversationId) {
        if (String(prev.conversationId).startsWith('ext-')) {
          this._externalConvStore.delete(prev.conversationId);
        } else if (!this._hasCustomSpawn) {
          void archiveClientConversationQuietly(prev.conversationId, {
            fetchImpl: this._fetch,
            homeDir: this._homeDir,
          });
        }
      }
      this._desiredFollows.delete(sessionId);
      this._sessions.delete(sessionId);
      this._saveState();
      await this.flushStateAsync();
      return this._ok({ archived: true, sessionId });
    },
  };

  sessions = {
    list: async () => {
      const items = [];
      for (const s of this._sessions.values()) {
        items.push({
          sessionId: s.sessionId,
          workspaceId: s.workspaceId,
          cwd: s.cwd || this.workspaceDir,
          agentPreset: s.agentPreset,
          origin: 'root',
          conversationId: s.conversationId || null,
          model: s.model || this.defaultModel,
          effort: s.effort ?? this.defaultEffort,
        });
      }
      return this._ok({ items });
    },
    create: async (payload = {}) => {
      const workspaceId = String(payload?.workspaceId || 'ws-default');
      const ws = this._workspacesById.get(workspaceId);
      const sessionId = String(payload?.sessionId || `agy-session-${randomUUID()}`);
      const session = this._ensureSessionRecord(sessionId, {
        workspaceId,
        cwd: ws?.path || this.workspaceDir,
        agentPreset: payload?.agentPreset || 'qq-chat-v2',
      });
      return this._ok({
        sessionId: session.sessionId,
        session: {
          sessionId: session.sessionId,
          workspaceId: session.workspaceId,
          agentPreset: session.agentPreset,
        },
      });
    },
    selectModel: async (payload = {}) => {
      const sessionId = String(payload?.sessionId || '');
      if (!sessionId) return this._err('session/invalid', 'sessionId is required');
      const session = this._ensureSessionRecord(sessionId);
      const provider = String(payload?.provider || 'antigravity');
      const hasExplicitModel = typeof payload?.model === 'string' && payload.model.trim().length > 0;
      const nextModel = hasExplicitModel
        ? payload.model.trim()
        : (session.model || this.defaultModel);
      const nextEffort = payload?.reasoningEffort !== undefined
        ? normalizeEffortValue(payload.reasoningEffort, 'none')
        : (session.effort ?? this.defaultEffort);
      const prevModel = session.model || '';
      const prevEffort = session.effort || '';
      const prevBoundModel = session.conversationModel || prevModel;

      session.model = nextModel;
      session.effort = nextEffort;
      session.updatedAt = Date.now();
      if (prevModel !== nextModel || prevEffort !== nextEffort) {
        const warmEntry = this._warmPool.get(sessionId);
        if (warmEntry && !warmEntry.busy) this._closeWarmProcess(sessionId);
        if (this._standbyWarmPool.has(sessionId)) this._closeStandbyWarmProcess(sessionId);
      }
      if (
        hasExplicitModel
        && session.conversationId
        && prevBoundModel
        && prevBoundModel !== nextModel
        && (session.lastBackend === 'client-ls' || !this._hasCustomSpawn)
      ) {
        this.rotateSessionConversation(sessionId, `切换模型 ${prevBoundModel} -> ${nextModel}`);
      }
      this._saveState();

      this._emitSessionEvent(sessionId, 'model/selection', {
        provider,
        model: nextModel,
        reasoningEffort: nextEffort === 'none' ? undefined : nextEffort,
      });

      return this._ok({
        sessionId,
        selected: {
          provider,
          model: nextModel,
          reasoningEffort: nextEffort === 'none' ? null : nextEffort,
        },
      });
    },
    prompt: async (payload = {}) => {
      const sessionId = String(payload?.sessionId || '');
      if (!sessionId) return this._err('session/invalid', 'sessionId is required');
      const promptText = promptContentToText(payload?.content ?? payload?.text ?? '');
      if (!promptText) return this._err('session/empty-prompt', 'prompt content is empty');
      const promptPreview = typeof payload?.promptPreview === 'string' ? payload.promptPreview.trim() : '';
      const requestId = typeof payload?.requestId === 'string' && payload.requestId
        ? payload.requestId
        : randomUUID();
      const lookupContinuation = payload.lookupContinuation === true && SLOT_HEAD_START_MS.has(payload.priority);
      const isBg = payload?.priority === 'background' || (Boolean(payload?.silent) && !lookupContinuation);
      const session = this._ensureSessionRecord(sessionId);
      session.queue.push({
        requestId,
        promptText,
        promptPreview,
        silent: Boolean(payload?.silent), lookupContinuation,
        priority: isBg ? 'background' : (SLOT_HEAD_START_MS.has(payload.priority) ? payload.priority : 'interactive'),
        enqueuedAt: Date.now(),
        wakeTiming: payload.wakeTiming,
        guidedWake: payload.guidedWake === true,
        rawEnvelope: payload.rawEnvelope === true,
        ...(payload.registerSandbox !== undefined ? { registerSandbox: Boolean(payload.registerSandbox) } : {}),
      });
      session.updatedAt = Date.now();
      this._drainSessionQueue(sessionId);
      return this._ok({
        accepted: true,
        requestId,
        sessionId,
      });
    },
  };

  // ── Event Multiplexer ───────────────────────────────────────────────────────

  events = {
    follow: (sessionId) => {
      if (!sessionId) return;
      this._desiredFollows.add(String(sessionId));
    },
    forget: (sessionId) => {
      if (!sessionId) return;
      this._desiredFollows.delete(String(sessionId));
    },
    mux: (_payload, signal, onOpen) => this._openMuxStream(signal, onOpen),
    host: (_payload, signal, onOpen) => this._openMuxStream(signal, onOpen),
  };

  _openMuxStream(signal, onOpen) {
    const gen = this._muxGenerator(signal, onOpen);
    return {
      [Symbol.asyncIterator]: () => gen,
      follow: (sessionId) => this.events.follow(sessionId),
      forget: (sessionId) => this.events.forget(sessionId),
    };
  }

  async *_muxGenerator(signal, onOpen) {
    const inbox = [];
    let wake = null;
    let ended = false;
    const consumer = {
      push: (envelope) => {
        if (ended) return;
        inbox.push(envelope);
        if (wake) {
          const fn = wake;
          wake = null;
          fn();
        }
      },
      end: () => {
        if (ended) return;
        ended = true;
        if (wake) {
          const fn = wake;
          wake = null;
          fn();
        }
      },
    };
    this._muxConsumers.add(consumer);
    const onAbort = () => consumer.end();
    if (signal) {
      if (signal.aborted) {
        this._muxConsumers.delete(consumer);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      onOpen?.();
      while (!ended) {
        while (inbox.length > 0) {
          yield inbox.shift();
        }
        if (ended) break;
        await new Promise((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      ended = true;
      this._muxConsumers.delete(consumer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  _emitSessionEvent(sessionId, type, data) {
    const session = this._sessions.get(sessionId);
    const seq = session ? (session.eventSeq = (session.eventSeq || 0) + 1) : ++this._rpcSeq;
    const envelope = {
      rpcId: `agy-ev-${sessionId}-${seq}`,
      payload: {
        type: 'session/event',
        sessionId,
        event: {
          seq,
          time: Date.now(),
          type,
          data,
        },
      },
    };
    if (this._desiredFollows.size === 0 || this._desiredFollows.has(sessionId)) {
      for (const consumer of this._muxConsumers) {
        consumer.push(envelope);
      }
    }
    return envelope;
  }

  // ── Turn Queue & Subprocess Runner ──────────────────────────────────────────

  _drainSessionQueue(sessionId) {
    const session = this._sessions.get(sessionId);
    if (!session || session.running || session.queue.length === 0) return;
    const job = session.queue.shift();
    session.running = true;
    session.currentTool = null;
    session.updatedAt = Date.now();

    const donePromise = this._runTurn(session, job)
      .catch((error) => {
        this.log(`[agy-client] 会话 ${sessionId} 回合执行异常: ${error?.message ?? error}`);
      })
      .finally(() => {
        session.running = false;
        session.activeTurn = null;
        session.currentTool = null;
        session.updatedAt = Date.now();
        if (session._pendingRotateReason) {
          const pendingReason = session._pendingRotateReason;
          session._pendingRotateReason = '';
          try { this.rotateSessionConversation(sessionId, pendingReason); } catch {}
        }
        if (this._sessions.has(sessionId) && session.queue.length > 0) {
          queueMicrotask(() => this._drainSessionQueue(sessionId));
        }
      });

    if (session.activeTurn) {
      session.activeTurn.donePromise = donePromise;
    }
  }

  async _runTurn(session, job, isRetryWithoutConversation = false) {
    if (this.perf?.metrics && (!job.silent || job.lookupContinuation) && !job.clock) {
      const wake = job.wakeTiming;
      job.clock = {
        scheduledAt: wake?.scheduledAt, wakeAt: wake?.wakeAt,
        sessionStartAt: wake?.sessionStartAt, sessionReadyAt: wake?.sessionReadyAt,
        inputsStartedAt: wake?.inputsStartedAt, inputsReadyAt: wake?.inputsReadyAt,
        vectorHits: wake?.vectorHits, vectorReads: wake?.vectorReads,
        promptReadyAt: wake?.promptReadyAt, recallMs: wake?.recallMs,
        imageMs: wake?.imageMs, recallDeadline: wake?.recallDeadline,
        imageDeadline: wake?.imageDeadline, embedCacheHit: wake?.embedCacheHit,
        embedJoined: wake?.embedJoined, embedSkipped: wake?.embedSkipped,
        prewarmReused: wake?.prewarmReused,
        receivedAt: wake?.receivedAt, enqueuedAt: wake?.originalEnqueuedAt ?? job.enqueuedAt,
        lookupAt: wake?.lookupAt, lookupDoneAt: wake?.lookupDoneAt,
        continuationAt: job.lookupContinuation ? job.enqueuedAt : undefined, retryWaitMs: wake?.retryWaitMs,
        retryCount: wake?.retryCount || 0, content: wake?.content, chat: wake?.chat,
      };
    }
    // 1. 熔断器前置快速拦截（防止遇到 429 / 403 时多群并发重试撞击风控墙；若已配置 429 外部备用后端则无感放行）
    const cb = this.getCircuitStatus();
    if (cb.open && !this._canBypassCircuitViaExternal(cb)) {
      const waitSec = Math.max(1, Math.ceil(cb.remainingMs / 1000));
      const turnNum = (session.turnSeq = (session.turnSeq || 0) + 1);
      const cbTurnId = `t-cb-${turnNum}`;
      session.lastTurnId = cbTurnId;
      const msg = `Antigravity 熔断保护冷却中（剩余 ${waitSec}s）：${cb.reason}`;
      this._emitSessionEvent(session.sessionId, 'turn/start', { turn: turnNum, turnId: cbTurnId, [TURN_CLOCK]: job.clock });
      this._emitLive({
        type: 'turn_error',
        sessionId: session.sessionId,
        turnId: cbTurnId,
        model: session.model || this.defaultModel,
        effort: session.effort ?? this.defaultEffort,
        status: 'CIRCUIT_OPEN',
        durationSeconds: 0,
        error: msg,
      });
      this._emitSessionEvent(session.sessionId, 'turn/end', {
        turn: turnNum,
        turnId: cbTurnId,
        reason: { kind: 'error', message: msg, error: { message: msg } },
      });
      return;
    }

    // 2. 跨群全局并发信号量控制（仅首次进入时申请槽位，递归重试沿用当前已持有的槽位防死锁）
    if (!isRetryWithoutConversation) {
      const isBackground = job?.priority === 'background' || (Boolean(job?.silent) && !job.lookupContinuation);
      let cancelWaitFn = null;
      const waitTurnStub = {
        aborted: false, finished: false,
        cancelSlotWait() {
          this.aborted = true;
          cancelWaitFn?.();
        },
      };
      session.activeTurn = waitTurnStub;
      // A fresh LS session can already be under construction during debounce.
      // Keep its place in the session FIFO, but only compete for execution
      // capacity once it is ready. Backend selection and promotion stay below.
      const usingLs = this.backendMode === 'client-ls'
        || (this.backendMode === 'auto' && this._clientLsStatus?.connected);
      const standby = usingLs && !this._hasCustomSpawn && !session.conversationId
        && !this._standbyClientLsCascades?.has(session.sessionId)
        && this._standbyClientLsInFlight?.get(session.sessionId);
      if (standby) {
        if (job.clock) job.clock.standbyWaitAt = Date.now();
        const cancelled = new Promise(resolve => { cancelWaitFn = resolve; });
        // On failed preparation the ordinary cold-start path still runs.
        await Promise.race([standby, cancelled]).catch(() => {});
        cancelWaitFn = null;
        if (waitTurnStub.aborted) {
          waitTurnStub.finished = true;
          if (job.clock) this.recordPerformance?.(job.clock, 'cancelled');
          return;
        }
      }
      if (job.clock) {
        job.clock.slotRequestedAt = Date.now();
        job.clock.dequeuedAt = job.clock.standbyWaitAt ?? job.clock.slotRequestedAt;
      }
      const cost = estimateSlotCost(session, job, isBackground);
      const trial = this.perf?.trialSessions;
      const inTrial = !trial || trial.includes(this._resolveSessionKey?.(session.sessionId) || session.sessionKey);
      const requestedAt = Date.now();
      const granted = await this._acquireGlobalSlot((cancelFn) => { cancelWaitFn = cancelFn; }, {
        isBackground, priority: job.priority, cost: inTrial ? cost : 'unknown',
      });
      if (!granted) {
        waitTurnStub.finished = true;
        if (job.clock) this.recordPerformance?.(job.clock, 'cancelled');
        return;
      }
      if (cost !== 'unknown') loadMonitor.sample(cost + 'SlotWaitMs', Date.now() - requestedAt);
      const heavy = job.wakeTiming?.content === 'image';
      loadMonitor.change('slots', 1);
      if (heavy) loadMonitor.change('heavy', 1);
      try {
        if (job.clock) Object.assign(job.clock, { slotAt: Date.now(), active: this._globalRunningSlots });
        if (waitTurnStub.aborted) {
          if (job.clock) this.recordPerformance?.(job.clock, 'cancelled');
          waitTurnStub.finished = true;
          return;
        }
        return await this._runTurnWithSlot(session, job, false);
      } finally {
        loadMonitor.change('slots', -1);
        if (heavy) loadMonitor.change('heavy', -1);
        this._releaseGlobalSlot({ isBackground });
        if (job.clock) {
          job.clock.releasedAt = Date.now();
          job.clock.refreshStats?.();
        }
      }
    }
    return this._runTurnWithSlot(session, job, true);
  }

  async _runTurnWithSlot(session, job, isRetryWithoutConversation = false) {
    return executeCliTurnWithSlot.call(this, session, job, isRetryWithoutConversation);
  }

  async _runTurnViaClientLs(session, job) {
    return executeClientLsTurnMethod.call(this, session, job);
  }

  async _runTurnViaExternalApi(session, job, provider = 'openai-compat', opts = {}) {
    return executeExternalApiTurnMethod.call(this, session, job, provider, opts);
  }
}
