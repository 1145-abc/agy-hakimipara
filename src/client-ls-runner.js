import { archiveWriter, observePendingSubmit } from './client-ls-maintenance.js';
import { performanceOptions } from './turn-performance.js';
import { extractSafeSentencePrefix } from './v2-hybrid-speedup.js';
/**
 * Antigravity 客户端内置 Language Server 原生会话驱动 (src/client-ls-runner.js)
 *
 * 无需安装外部 `agy` CLI，直接复用正在运行的 Google Antigravity 桌面客户端（兼容 Antigravity 2.0 与 Antigravity IDE）：
 * 1. 自动从 `~/.gemini/{antigravity,antigravity-ide}/daemon/*.json` 或 Sidecar 环境变量发现本地 Language Server，
 *    并对 `GetWorkspaceInfos` 返回结构做严格协议防伪校验（拦截 Windows PID/动态端口复用导致的 HTTP 200 假阳性）；
 * 2. 三级自愈会话创建：优先通过 `ConversationService/CreateConversation`（内置 `unknown model` 自动降级重试与多字段 ID 提取），
 *    若遇旧版客户端未实现 `ConversationService` 或返回空对象，自动无缝回退底层 `StartCascade` + `SendUserCascadeMessage`；
 * 3. 自动将猫猫会话标记 `archived: true` 静默归档，避免刷屏客户端左侧边栏；
 * 4. 双栈实时增量解析：优先读取 `brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`，
 *    无磁盘日志版本自动回退 `GetCascadeTrajectory` 内存轨迹，完整推送思考流、MCP 工具调用与 Token 消耗。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  resolveGeminiRootDirs,
  UNSUPPORTED_CONV_SERVICE_ADDRS,
  TRAJECTORY_BASELINE_CACHE,
  TRAJECTORY_BASELINE_TTL_MS,
  rememberTrajectoryBaseline,
  forgetTrajectoryBaseline,
  resolveTranscriptFile,
  readTranscriptState,
  readTranscriptEntries,
  createTranscriptFileWatcher,
  convertTrajectoryStepsToEntries,
  createTrajectoryReader,
  formatCascadeErrorMessage,
  mapCascadeRunStatus,
  detectCascadeWaitingApproval,
} from './client-ls/transcript-and-trajectory.js';
import {
  probeTranscriptLastPromptTokens,
  shouldRefreshMcpOnToolError,
} from './client-ls/conversation-archiver.js';
import {
  bindSandboxRegistrationHandlers,
  createTrajectoryProbe,
  callClientLsRpc,
  extractConversationId,
  parseAvailableModelsFromError,
  formatClientModelDisplayName,
  resolveCompatibleClientLsModel,
  filterAccessibleClientModels,
  fetchClientCascadeModelCatalog,
  buildCascadeConfigForModel,
  probeClientLsAvailableModels,
  discoverClientLanguageServer,
  getCachedOnebotMcpServerName,
  ensureOnebotMcpReady,
  prewarmClientLsSessionEnv,
  ensureClientLsSlimMcpConfigSynced,
  createStandbyClientLsCascade,
  refreshClientLsOnebotMcp,
  probeClientLsSpeedupHealth,
  buildFirstTurnSystemEnvelope,
  buildFollowUpEnvelope,
  createClientConversationWithFallback,
  writeConversationAnnotations,
  setClientConversationArchived,
  archiveClientConversationOnEndpoint,
  archiveClientConversationQuietly,
} from './client-ls/model-catalog-and-bootstrap.js';

export {
  resolveGeminiRootDirs,
  resolveTranscriptFile,
  createTranscriptFileWatcher,
  convertTrajectoryStepsToEntries,
  createTrajectoryReader,
  formatCascadeErrorMessage,
  detectCascadeWaitingApproval,
  createTrajectoryProbe,
  callClientLsRpc,
  extractConversationId,
  parseAvailableModelsFromError,
  formatClientModelDisplayName,
  resolveCompatibleClientLsModel,
  filterAccessibleClientModels,
  buildCascadeConfigForModel,
  probeClientLsAvailableModels,
  discoverClientLanguageServer,
  ensureOnebotMcpReady,
  prewarmClientLsSessionEnv,
  ensureClientLsSlimMcpConfigSynced,
  createStandbyClientLsCascade,
  refreshClientLsOnebotMcp,
  probeClientLsSpeedupHealth,
  buildFirstTurnSystemEnvelope,
  buildFollowUpEnvelope,
  probeTranscriptLastPromptTokens,
  setClientConversationArchived,
  archiveClientConversationOnEndpoint,
  archiveClientConversationQuietly,
  shouldRefreshMcpOnToolError,
};

const registeredCatConvMemoryByDir = new Map(); // absStateDir -> Set<cid>
const registeredCatConvPersistedByDir = new Map(); // absStateDir -> Set<cid>

function writeClientLsRegistryAtomically(absDir, regFile, conversationIds) {
  const tmp = `${regFile}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(absDir, { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify({ updatedAt: Date.now(), conversationIds }, null, 2)}\n`, 'utf8');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.renameSync(tmp, regFile);
        registeredCatConvPersistedByDir.set(absDir, new Set(conversationIds));
        return true;
      } catch (renErr) {
        const code = String(renErr?.code || '');
        if (attempt < 2 && (code === 'EPERM' || code === 'EBUSY')) {
          const end = Date.now() + 20 * (attempt + 1);
          while (Date.now() < end) {}
          continue;
        }
        throw renErr;
      }
    }
  } catch {
    // 并发写锁或只读环境下不阻塞主会话流程
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
  return false;
}

/**
 * 将猫猫会话 ID 登记到 state/client-ls-registry.json，供插件级 PreToolUse 钩子毫秒级识别。
 */
export function registerCatClientConversation(stateDir, conversationId) {
  const cid = String(conversationId || '').trim();
  if (!stateDir || !cid) return;
  const absDir = path.resolve(String(stateDir));
  let memSet = registeredCatConvMemoryByDir.get(absDir);
  if (!memSet) {
    memSet = new Set();
    registeredCatConvMemoryByDir.set(absDir, memSet);
  }
  memSet.add(cid);
  const regFile = path.join(absDir, 'client-ls-registry.json');
  const persistedSet = registeredCatConvPersistedByDir.get(absDir);
  if (persistedSet && persistedSet.has(cid) && fs.existsSync(regFile)) {
    return;
  }
  let diskList = [];
  try {
    if (fs.existsSync(regFile)) {
      const parsed = JSON.parse(fs.readFileSync(regFile, 'utf8'));
      if (Array.isArray(parsed?.conversationIds)) diskList = parsed.conversationIds;
    }
  } catch {}
  const merged = [...new Set([...diskList, ...memSet])];
  if (merged.length > 500) {
    const trimmed = merged.slice(-500);
    merged.length = 0;
    merged.push(...trimmed);
    const keepSet = new Set(trimmed);
    for (const oldId of [...memSet]) {
      if (!keepSet.has(oldId)) memSet.delete(oldId);
    }
  }
  const shouldWrite = !diskList.includes(cid) || merged.length !== diskList.length;
  if (shouldWrite) {
    writeClientLsRegistryAtomically(absDir, regFile, merged);
  } else {
    registeredCatConvPersistedByDir.set(absDir, new Set(merged));
  }
}

/**
 * 从内存登记集合与 state/client-ls-registry.json 中原子移除指定会话 ID，
 * 确保 /agy 远程任务接管预热会话或执行原生任务时绝不被 client-guard.mjs 误判为群聊沙盒，
 * 且后续猫猫聊天写盘时不会从内存缓存中将其“死灰复燃”。
 */
export function unregisterCatClientConversation(stateDir, conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid) return false;
  for (const set of registeredCatConvMemoryByDir.values()) set.delete(cid);
  for (const set of registeredCatConvPersistedByDir.values()) set.delete(cid);
  if (!stateDir) return false;
  const absDir = path.resolve(String(stateDir));
  const regFile = path.join(absDir, 'client-ls-registry.json');
  if (!fs.existsSync(regFile)) return false;
  let diskList = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(regFile, 'utf8'));
    if (Array.isArray(parsed?.conversationIds)) diskList = parsed.conversationIds;
  } catch {
    return false;
  }
  if (!diskList.includes(cid)) return false;
  const filtered = diskList.filter((x) => x !== cid);
  return writeClientLsRegistryAtomically(absDir, regFile, filtered);
}

bindSandboxRegistrationHandlers({
  registerCatClientConversation,
  unregisterCatClientConversation,
});

// 仅判断是否值得继续只读观察。首泡是否真的可发仍由桥接层按本轮水位、权限和正文校验。
export function hasPendingGuidedBubble(text) {
  if (typeof text !== 'string' || text.length > 360) return false;
  const match = /^\s*<cat-reply\b(?<attrs>[^>]{1,220})>(?<body>[^<>&\x00-\x1f|{}[\]\x60]+)(?<tail>.*)$/u.exec(text);
  if (!match) return false;
  const { attrs, body, tail } = match.groups;
  const seqMatch = /(?:^|\s)seq=(["'])(?<seq>\d+)\1/.exec(attrs);
  if (!seqMatch) return false;
  const seqNum = Number(seqMatch.groups.seq);
  if (!Number.isSafeInteger(seqNum) || seqNum <= 0) return false;
  const strippedAttrs = attrs
    .replace(/\s+(?:seq|reply|quote|at)=(["'])-?\d+\1/g, '')
    .replace(/\s+(?:sticker|kaomoji|affection|poke|voice)=(["'])[^"<>]{0,80}\1/g, '')
    .trim();
  if (strippedAttrs.length > 0) return false;
  if (body.length > 160 || !body.trim()) return false;
  if (tail !== '|' && (tail === '</cat-reply>' || !'</cat-reply>'.startsWith(tail))) return false;
  return !extractSafeSentencePrefix(body + tail);
}

/**
 * 在客户端内置 Language Server 上执行一轮猫猫对话。
 */
export async function executeClientLsTurn(options = {}) {
  const perf = performanceOptions(options.perf);
  if (perf.trialSessions && !perf.trialSessions.includes(options.sessionKey)) {
    perf.reuseTrajectory = false;
    perf.observeSubmission = false;
    perf.backgroundArchive = false;
  }
  const timeline = options.timeline || {};
  const archive = archiveWriter(writeConversationAnnotations, { merge: perf.archiveMerge, timeline });
  try {
    return await runClientTurn({ ...options, perf, timeline, archive });
  } finally {
    if (archive.background) void archive.background.then(archive.release, archive.release);
    else archive.release();
  }
}

/**
 * Antigravity 2.41.0+ 在会话运行中调用 UpdateConversation(archived=true) 会立即以
 * EXECUTOR_TERMINATION_REASON_USER_CANCELED 中止当前推理回合。
 * 对 >= 2.41.0 客户端统一将静默归档推迟至回合结束（IDLE）后再执行。
 */
export function shouldDeferArchiveUntilIdle(endpoint) {
  const raw = String(endpoint?.lsVersion || endpoint?.version || endpoint?.ideVersion || '').trim();
  const m = /^(\d+)\.(\d+)/.exec(raw);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 2 || (major === 2 && minor >= 41);
}

async function runClientTurn({
  perf, timeline, archive, hasForegroundWaiter,
  workspaceDir,
  stateDir,
  conversationId: existingConvId,
  sessionKey = '',
  model = 'flash',
  promptText = '',
  guidedWake = false,
  timeoutMs = 600_000,
  turnState = {},
  onConversationId,
  onInit,
  onThinking,
  onTextDelta,
  onToolCall,
  onToolResult,
  onAssistantStep,
  fetchImpl = fetch,
  homeDir = os.homedir(),
  pollIntervalMs = 130,
  approvalCheckIntervalMs = 2000,
  liveThinkingProbeIntervalMs = 550,
  maxThinkingMs = 75_000,
  maxThinkingChars = 5500,
  toolStallTimeoutMs = 150_000,
  toolStallSlowTimeoutMs = 300_000,
  asyncImageGraceMs = 120_000,
  standbyBootstrap = false,
  standbyCascadeConfig = null,
  rawEnvelope = false,
  registerSandbox = undefined,
  customTitle = '',
  customTags = null,
  archiveConversation = true,
  onWaitingApproval = null,
  endpointOverride = null,
  log = () => {},
}) {
  const turnStartedAt = Date.now();
  let rpcDispatchedAt = 0;
  const submitted = () => {
    if (timeline.sentAt) timeline.retryCount = (timeline.retryCount || 0) + 1;
    timeline.sentAt ??= Date.now();
  };
  const confirmed = () => { timeline.confirmedAt = Date.now(); };
  let observationBaseline;

  let firstDeltaAt = 0;
  let firstTextAt = 0;
  let firstTextSource = '';
  let transcriptWatchErrors = 0;
  const noteFirstText = (value, source) => {
    if (!firstTextAt && value.trim()) {
      firstTextAt = Date.now();
      firstTextSource = source;
    }
  };
  let toolSteps = 0;
  let toolCallsTotal = 0;
  let fsWatchWakes = 0;
  let pollTicks = 0;
  let sprintProbes = 0;
  let lateMemoryProbes = 0;
  const noteFirstDelta = () => {
    if (!firstDeltaAt) firstDeltaAt = Date.now();
  };
  let endpoint = (endpointOverride && endpointOverride.address)
    ? endpointOverride
    : await discoverClientLanguageServer({ force: false, fetchImpl, homeDir });
  if (!endpoint) {
    endpoint = await discoverClientLanguageServer({ force: true, fetchImpl, homeDir });
  }
  if (turnState?.aborted) {
    return { conversationId: existingConvId || '', model: model || 'flash', aborted: true };
  }
  if (!endpoint) {
    throw new Error('未检测到运行中的 Google Antigravity 客户端（请保持客户端窗口开启，或安装 agy CLI 切换为 CLI 模式）');
  }

  let convId = existingConvId ? String(existingConvId).trim() : '';
  let baselineCount = 0;
  let rawTrajBaselineLen = 0;
  let maxDiskStepIdx = -1;
  let effectiveModel = model || 'flash';
  let wasCreatedFresh = false;
  const shouldRegisterSandbox = registerSandbox !== undefined ? Boolean(registerSandbox) : !rawEnvelope;
  const shouldArchive = archiveConversation !== false;
  let deferMidTurnArchive = shouldArchive && shouldDeferArchiveUntilIdle(endpoint);
  const effectiveTags = Array.isArray(customTags) && customTags.length > 0
    ? customTags
    : (shouldRegisterSandbox ? ['qq-cat'] : ['im-task']);
  const convTitle = String(customTitle || '').trim() || (sessionKey ? `[QQ猫猫] ${sessionKey}` : '[QQ猫猫] 会话');
  let freshTitle = '';
  let pendingArchivePromise = null;
  let unarchivedForApproval = false;
  let lastApprovalProbeAt = 0;
  let followUpRunningReArchived = false;
  let midTurnReArchiveCount = 0;
  let lastMidTurnReArchiveAt = 0;

  let reportedConvId = '';
  const reportConversationIdOnce = (cid) => {
    const clean = String(cid || '').trim();
    if (!clean || reportedConvId === clean) return;
    reportedConvId = clean;
    onConversationId?.(clean);
  };

  const bindClientLsCancelHook = (targetEndpoint, targetConvId) => {
    if (!turnState || !targetConvId) return;
    turnState.cancelClientLs = async () => {
      if (!(turnState._canceledConvIds instanceof Set)) turnState._canceledConvIds = new Set();
      if (turnState._canceledConvIds.has(targetConvId)) return;
      turnState._canceledConvIds.add(targetConvId);
      try {
        await callClientLsRpc(
          targetEndpoint,
          'exa.language_server_pb.LanguageServerService/CancelCascadeInvocation',
          { cascadeId: targetConvId },
          5000,
          fetchImpl,
        );
      } catch {}
    };
  };

  const rearchiveDeferredAfterStop = async () => {
    if (!convId || !shouldArchive || !deferMidTurnArchive || unarchivedForApproval) return;
    archive.bind(endpoint, convId);
    if (!archive.current()) return;
    await archive.update(endpoint, convId, true, {
      title: freshTitle || convTitle,
      tags: effectiveTags,
      fetchImpl,
      log,
    }, true).catch(() => null);
  };

  let usedStandbyCascade = false;
  let usedCachedTrajBaseline = false;
  let lastObservedTrajLength = 0;
  if (convId) {
    archive.bind(endpoint, convId);
    if (shouldRegisterSandbox) registerCatClientConversation(stateDir, convId);
    else unregisterCatClientConversation(stateDir, convId);
    bindClientLsCancelHook(endpoint, convId);
    if (turnState?.aborted) {
      return { conversationId: convId, model: effectiveModel, aborted: true };
    }
    if (standbyBootstrap) {
      baselineCount = 0;
      rawTrajBaselineLen = 0;
      maxDiskStepIdx = -1;
    } else {
      const read = readTranscriptState(convId, homeDir, () => turnState?.aborted);
      const disk = read?.then ? await read : read;
      if (turnState?.aborted) {
        return { conversationId: convId, model: effectiveModel, aborted: true };
      }
      observationBaseline = disk?.entries ?? [];
      baselineCount = observationBaseline.length;
      maxDiskStepIdx = disk?.maxStep ?? -1;
      if (baselineCount === 0) {
        const trajCacheKey = `${endpoint.address}::${convId}`;
        const cachedBaseline = TRAJECTORY_BASELINE_CACHE.get(trajCacheKey);
        if (
          cachedBaseline
          && cachedBaseline.rawLen > 0
          && (Date.now() - (Number(cachedBaseline.updatedAt) || 0)) < TRAJECTORY_BASELINE_TTL_MS
        ) {
          rawTrajBaselineLen = cachedBaseline.rawLen;
          usedCachedTrajBaseline = true;
        } else {
          if (cachedBaseline) TRAJECTORY_BASELINE_CACHE.delete(trajCacheKey);
          try {
            const preTraj = await callClientLsRpc(
              endpoint,
              'exa.language_server_pb.LanguageServerService/GetCascadeTrajectory',
              { cascadeId: convId },
              4000,
              fetchImpl,
            );
            const preSteps = preTraj?.trajectory?.steps;
            rawTrajBaselineLen = Array.isArray(preSteps) ? preSteps.length : 0;
          } catch {}
        }
      }
    }
    try {
      if (turnState?.aborted) {
        return { conversationId: convId, model: effectiveModel, aborted: true };
      }
      const activeServerName = getCachedOnebotMcpServerName(endpoint.address);
      let sendPayload;
      if (standbyBootstrap) {
        const resolvedStandbyCfg = standbyCascadeConfig
          ? { cascadeConfig: standbyCascadeConfig, resolvedModelId: effectiveModel }
          : await buildCascadeConfigForModel(endpoint, model, { fetchImpl });
        if (resolvedStandbyCfg?.resolvedModelId) effectiveModel = resolvedStandbyCfg.resolvedModelId;
        const standbyText = rawEnvelope
          ? String(promptText ?? '')
          : buildFirstTurnSystemEnvelope(workspaceDir, promptText, { onebotServerName: activeServerName, guidedWake });
        sendPayload = {
          cascadeId: convId,
          items: [{ text: standbyText }],
          ...(resolvedStandbyCfg?.cascadeConfig ? { cascadeConfig: resolvedStandbyCfg.cascadeConfig } : {}),
        };
      } else {
        const followText = rawEnvelope
          ? String(promptText ?? '')
          : buildFollowUpEnvelope(promptText, { onebotServerName: activeServerName, guidedWake });
        sendPayload = {
          cascadeId: convId,
          items: [{ text: followText }],
        };
      }
      const stopObservation = perf.observeSubmission && !rawEnvelope && !standbyBootstrap
        && observationBaseline?.length && observationBaseline.length === baselineCount
        ? observePendingSubmit({
          baseline: observationBaseline, prompt: sendPayload.items[0].text, timeline,
          read: () => readTranscriptEntries(convId, homeDir),
          watch: () => createTranscriptFileWatcher(convId, homeDir),
          cancelled: () => turnState?.aborted || !archive.current(),
        }) : null;
      submitted();
      try {
        await callClientLsRpc(
          endpoint,
          'exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
          sendPayload,
          20_000,
          fetchImpl,
        );
        confirmed();
        rpcDispatchedAt = Date.now();
      } finally {
        stopObservation?.(rpcDispatchedAt);
      }
      if (standbyBootstrap) usedStandbyCascade = true;
      if (turnState?.aborted) {
        await turnState.cancelClientLs?.();
        await rearchiveDeferredAfterStop();
        return { conversationId: convId, model: effectiveModel, aborted: true };
      }
      if (!deferMidTurnArchive) {
        pendingArchivePromise = archive.update(endpoint, convId, shouldArchive, {
          title: convTitle,
          tags: effectiveTags,
          fetchImpl,
          log,
        });
      }
    } catch (err) {
      if (err?.status === 404 || /not[_\s-]?found|unknown|does not exist/i.test(String(err?.message || ''))) {
        forgetTrajectoryBaseline(endpoint.address, convId);
        convId = '';
        usedStandbyCascade = false;
        usedCachedTrajBaseline = false;
        baselineCount = 0;
        rawTrajBaselineLen = 0;
        maxDiskStepIdx = -1;
      } else {
        await rearchiveDeferredAfterStop();
        throw err;
      }
    }
  }

  if (!convId) {
    wasCreatedFresh = true;
    const [mcpState, catalog] = await Promise.all([
      ensureOnebotMcpReady(endpoint, { fetchImpl, log }),
      fetchClientCascadeModelCatalog(endpoint, { fetchImpl }),
    ]);
    if (turnState?.aborted) {
      return { conversationId: '', model: effectiveModel, aborted: true };
    }
    freshTitle = convTitle;
    const firstTurnText = rawEnvelope
      ? String(promptText ?? '')
      : buildFirstTurnSystemEnvelope(workspaceDir, promptText, {
          onebotServerName: mcpState.serverName, guidedWake,
        });
    const bootstrap = await createClientConversationWithFallback({
      endpoint,
      title: freshTitle,
      requestedModel: model,
      knownModels: catalog.models.map((m) => (typeof m === 'string' ? m : m.id)),
      firstTurnText,
      stateDir,
      registerSandbox: shouldRegisterSandbox,
      tags: effectiveTags,
      fetchImpl,
      homeDir,
      turnState,
      submitted, confirmed,
      onBindCancel: bindClientLsCancelHook,
      log,
    });
    rpcDispatchedAt = Date.now();
    convId = bootstrap.convId;
    endpoint = bootstrap.endpoint;
    deferMidTurnArchive = shouldArchive && shouldDeferArchiveUntilIdle(endpoint);
    effectiveModel = bootstrap.effectiveModel;

    if (bootstrap.aborted || turnState?.aborted) {
      if (convId) {
        bindClientLsCancelHook(endpoint, convId);
        await turnState?.cancelClientLs?.();
        await rearchiveDeferredAfterStop();
      }
      return { conversationId: '', tempConversationId: convId || '', model: effectiveModel, aborted: true };
    }
    if (convId) {
      archive.bind(endpoint, convId);
      bindClientLsCancelHook(endpoint, convId);
      reportConversationIdOnce(convId);
      if (shouldRegisterSandbox) registerCatClientConversation(stateDir, convId);
      else unregisterCatClientConversation(stateDir, convId);
    }

    if (!deferMidTurnArchive) {
      pendingArchivePromise = archive.update(endpoint, convId, shouldArchive, {
        title: freshTitle,
        tags: effectiveTags,
        fetchImpl,
        log,
      });
    }
  } else {
    reportConversationIdOnce(convId);
  }

  onInit?.({ conversationId: convId, model: effectiveModel });
  bindClientLsCancelHook(endpoint, convId);

  const baseTimeoutMs = Math.max(15_000, Number(timeoutMs) || 600_000);
  const stepIdleTimeoutMs = baseTimeoutMs >= 300_000 ? baseTimeoutMs + 45_000 : baseTimeoutMs;
  const absoluteMaxDeadline = Date.now() + Math.max(stepIdleTimeoutMs, 45 * 60_000);
  let idleDeadline = Date.now() + stepIdleTimeoutMs;

  let processedIdx = baselineCount;
  let trajectoryReader = createTrajectoryReader(rawTrajBaselineLen);
  let usingDiskTranscript = baselineCount > 0;
  let inFlightMinStepIdx = Math.max(rawTrajBaselineLen, maxDiskStepIdx + 1);
  const streamedThinkingByStep = new Map();
  const streamedResponseByStep = new Map();
  let totalStreamedRespChars = 0;
  const watchGuidedBubble = guidedWake === true && !rawEnvelope && /^(?:qq:)?(?:group|private):\d+$/.test(sessionKey);
  let guidedTailProbes = 0;
  const needsFirstBubble = () => {
    if (totalStreamedRespChars >= 64) {
      if (!watchGuidedBubble || guidedTailProbes >= 4 || streamedResponseByStep.size !== 1
        || toolSteps || sawPlannerSuccess || lastSystemError || unarchivedForApproval) return false;
      return hasPendingGuidedBubble(streamedResponseByStep.values().next().value);
    }
    for (const text of streamedResponseByStep.values()) {
      if (text.includes('||') || text.includes('</cat-reply>')) return false;
    }
    return true;
  };
  const thinkingStartByStep = new Map();
  const completedStepThinkingFlushed = new Set();
  const effMaxThinkingMs = Number.isFinite(Number(maxThinkingMs)) && Number(maxThinkingMs) > 0
    ? Number(maxThinkingMs)
    : 0;
  const effMaxThinkingChars = Number.isFinite(Number(maxThinkingChars)) && Number(maxThinkingChars) > 0
    ? Math.round(Number(maxThinkingChars))
    : 0;
  let thinkingGuardReason = '';
  let thinkingGuardMeta = null;
  const pendingToolBatch = [];
  let activeToolPlannerStep = null;
  const regularToolLimit = Number.isFinite(toolStallTimeoutMs) && toolStallTimeoutMs >= 0 ? toolStallTimeoutMs : 150_000;
  const slowToolLimit = Math.max(regularToolLimit,
    Number.isFinite(toolStallSlowTimeoutMs) && toolStallSlowTimeoutMs > 0 ? toolStallSlowTimeoutMs : 300_000);
  const toolTimeoutFor = (name, args) => {
    const tool = String(name || '').toLowerCase().split('__').at(-1);
    const agentType = String(args.TypeName || args.typeName || args.type_name || '').toLowerCase().trim();
    return /^(?:(?:qq_)?(?:codex_|comfyui_)?generate_image|(?:qq_)?(?:read|analyze)_video|bili_read_video|qq_get_message_video)$/.test(tool)
      || (tool === 'invoke_subagent' && agentType === 'image-generator') ? slowToolLimit : regularToolLimit;
  };
  let sawRunningOrNewStep = false;
  let idlePollsAfterNewUserInput = 0;
  let finalResponseText = '';
  let lastSystemError = '';
  let sawPlannerSuccess = false;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let lastStepPromptTokens = 0;
  let actualModel = effectiveModel;
  let invokedAsyncImageSubagent = false;
  let asyncImageWaitStartedAt = 0;
  let waitingForAsyncImageSubagent = false;
  let asyncImageSubagentWoke = false;
  let sentGeneratedImageInTurn = false;
  const effAsyncImageGraceMs = Math.min(120_000, Math.max(50, Number(asyncImageGraceMs) || 120_000));

  const tripThinkingGuard = (stepIdx, chars, startedAt) => {
    if (thinkingGuardReason) return;
    const elapsedSec = Number((Math.max(0, Date.now() - (startedAt || Date.now())) / 1000).toFixed(1));
    thinkingGuardReason = `单步思考超过防卡死上限（step=${stepIdx}, ${chars} 字 / ${elapsedSec}s），已自动中止思考避免卡死`;
    thinkingGuardMeta = { stepIdx, thinkingChars: chars, thinkingSeconds: elapsedSec };
    log(`[client-ls] 🛡️ ${thinkingGuardReason}`);
  };

  const checkThinkingDurationOnly = () => {
    if (!effMaxThinkingMs || thinkingGuardReason) return;
    const nowTs = Date.now();
    for (const [stepIdx, startedAt] of thinkingStartByStep.entries()) {
      if (completedStepThinkingFlushed.has(stepIdx)) continue;
      if ((nowTs - startedAt) >= effMaxThinkingMs) {
        const chars = (streamedThinkingByStep.get(stepIdx) || '').length;
        tripThinkingGuard(stepIdx, chars, startedAt);
        return;
      }
    }
  };

  const streamInFlightThinkingFromTrajectory = (trajSteps) => {
    if (!Array.isArray(trajSteps) || trajSteps.length === 0) return;
    for (let idx = inFlightMinStepIdx; idx < trajSteps.length; idx += 1) {
      if (completedStepThinkingFlushed.has(idx)) continue;
      const step = trajSteps[idx];
      if (!step || step.type !== 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') continue;
      const pr = step.plannerResponse || {};
      const liveThinking = typeof pr.thinking === 'string' ? pr.thinking : '';
      if (liveThinking) {
        if (!thinkingStartByStep.has(idx)) {
          thinkingStartByStep.set(idx, Date.now());
        }
        const prev = streamedThinkingByStep.get(idx) || '';
        if (!prev) {
          if (liveThinking.trim()) {
            noteFirstDelta();
            streamedThinkingByStep.set(idx, liveThinking);
            onThinking?.(liveThinking, idx);
            sawRunningOrNewStep = true;
          }
        } else if (liveThinking.length > prev.length && liveThinking.startsWith(prev)) {
          noteFirstDelta();
          const delta = liveThinking.slice(prev.length);
          streamedThinkingByStep.set(idx, liveThinking);
          onThinking?.(delta, idx);
          sawRunningOrNewStep = true;
        }
      }

      const liveResponse = (typeof pr.modifiedResponse === 'string' && pr.modifiedResponse)
        ? pr.modifiedResponse
        : (typeof pr.response === 'string' ? pr.response : '');
      if (liveResponse) {
        noteFirstDelta();
        noteFirstText(liveResponse, 'trajectory');
        const prevResp = streamedResponseByStep.get(idx) || '';
        if (!prevResp) {
          streamedResponseByStep.set(idx, liveResponse);
          totalStreamedRespChars += liveResponse.length;
          onTextDelta?.(liveResponse, idx, liveResponse);
          sawRunningOrNewStep = true;
        } else if (liveResponse.length > prevResp.length && liveResponse.startsWith(prevResp)) {
          const rDelta = liveResponse.slice(prevResp.length);
          streamedResponseByStep.set(idx, liveResponse);
          totalStreamedRespChars += rDelta.length;
          onTextDelta?.(rDelta, idx, liveResponse);
          sawRunningOrNewStep = true;
        }
      }

      const stepStatus = String(step.status || '').toUpperCase();
      const stillThinking = !liveResponse && liveThinking && (!stepStatus || stepStatus.includes('RUNNING') || stepStatus.includes('GENERATING'));
      if (stillThinking) {
        const startedAt = thinkingStartByStep.get(idx) || Date.now();
        if (
          (effMaxThinkingChars > 0 && liveThinking.length >= effMaxThinkingChars)
          || (effMaxThinkingMs > 0 && (Date.now() - startedAt) >= effMaxThinkingMs)
        ) {
          tripThinkingGuard(idx, liveThinking.length, startedAt);
          return;
        }
      }
    }
  };

  const processEntryList = (entries, startIdx, source) => {
    let idx = startIdx;
    while (idx < entries.length) {
      const entry = entries[idx];
      const stepNo = Number.isFinite(Number(entry?.step_index)) ? Number(entry.step_index) : idx;
      idx += 1;
      if (entry?.type === 'USER_INPUT') continue;
      sawRunningOrNewStep = true;
      idleDeadline = Math.min(absoluteMaxDeadline, Date.now() + stepIdleTimeoutMs);

      const type = String(entry?.type || '');
      if (type === 'PLANNER_RESPONSE') {
        sawPlannerSuccess = true;
        lastSystemError = '';
        if (entry.model) actualModel = String(entry.model);
        const fullThinking = typeof entry.thinking === 'string' ? entry.thinking : '';
        const prevStreamed = streamedThinkingByStep.get(stepNo) || '';
        if (prevStreamed) {
          if (fullThinking.length > prevStreamed.length && fullThinking.startsWith(prevStreamed)) {
            onThinking?.(fullThinking.slice(prevStreamed.length), stepNo);
          }
        } else if (fullThinking.trim()) {
          onThinking?.(fullThinking, stepNo);
        }
        if (fullThinking) streamedThinkingByStep.set(stepNo, fullThinking);
        completedStepThinkingFlushed.add(stepNo);
        // 新的模型步骤表明先前工具已不再阻塞推理（旧客户端可能漏写回执）。
        activeToolPlannerStep = stepNo;
        const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
        if (fullThinking.trim() || toolCalls.length || entry.content) noteFirstDelta();
        if (toolCalls.length) {
          toolSteps += 1;
          toolCallsTotal += toolCalls.length;
        }
        for (let i = 0; i < toolCalls.length; i += 1) {
          const tc = toolCalls[i];
          if (!tc || typeof tc !== 'object') continue;
          const syntheticStep = stepNo * 100 + i + 1;
          const rawName = String(tc.name || '');
          const argsObj = tc.args && typeof tc.args === 'object' ? tc.args : {};
          if (rawName === 'invoke_subagent' && String(argsObj.TypeName || argsObj.typeName || argsObj.type_name || '').trim() === 'image-generator') {
            invokedAsyncImageSubagent = true;
            if (!asyncImageWaitStartedAt) asyncImageWaitStartedAt = Date.now();
          }
          const innerToolName = rawName === 'call_mcp_tool'
            ? String(argsObj.ToolName || argsObj.toolName || argsObj.tool_name || '').trim()
            : rawName;
          if (/qq_(?:send_generated_image|codex_generate_image)$/i.test(innerToolName)) {
            sentGeneratedImageInTurn = true;
          }
          onToolCall?.(syntheticStep, rawName, { name: rawName, parameters: argsObj });
          pendingToolBatch.push({
            syntheticStep, rawName, plannerStep: stepNo, startedAt: Date.now(), timeoutMs: toolTimeoutFor(innerToolName, argsObj),
          });
        }

        const inTok = Number(entry.input_tokens) || 0;
        const cacheTok = Number(entry.cache_read_tokens) || 0;
        const outTok = Number(entry.output_tokens) || 0;
        totalInputTokens += inTok;
        totalCacheReadTokens += cacheTok;
        totalOutputTokens += outTok;
        if (inTok + cacheTok > 0) {
          lastStepPromptTokens = inTok + cacheTok;
        }

        const textContent = typeof entry.content === 'string' ? entry.content : '';
        if (textContent) {
          noteFirstText(textContent, source);
          finalResponseText = textContent;
          const prevResp = streamedResponseByStep.get(stepNo) || '';
          if (!prevResp) {
            streamedResponseByStep.set(stepNo, textContent);
            totalStreamedRespChars += textContent.length;
            onTextDelta?.(textContent, stepNo, textContent);
          } else if (textContent.length > prevResp.length && textContent.startsWith(prevResp)) {
            const rDelta = textContent.slice(prevResp.length);
            streamedResponseByStep.set(stepNo, textContent);
            totalStreamedRespChars += rDelta.length;
            onTextDelta?.(rDelta, stepNo, textContent);
          }
        }
        if (textContent || inTok || cacheTok || outTok) {
          onAssistantStep?.({
            cacheKnown: entry.cacheKnown !== false && entry.cache_read_tokens != null,
            stepIndex: stepNo,
            text: textContent,
            model: actualModel,
            usage: (inTok || cacheTok || outTok)
              ? {
                  input_tokens: inTok,
                  cache_read_tokens: cacheTok,
                  output_tokens: outTok,
                  total_tokens: inTok + cacheTok + outTok,
                }
              : undefined,
          });
        }
      } else if (type === 'GENERIC') {
        const outputText = typeof entry?.content === 'string' ? entry.content : '';
        const isError = String(entry?.status || '').toUpperCase() === 'ERROR'
          || /Encountered error|permission_denied|blocked by hook|not found|无法执行/i.test(outputText);
        if (pendingToolBatch.length > 0) {
          const item = pendingToolBatch.shift();
          const next = pendingToolBatch[0];
          // 同一批可以串行执行，下一项从前一项返回时获得完整预算。
          if (next?.plannerStep === item.plannerStep) next.startedAt = Date.now();
          if (isError && item.rawName === 'call_mcp_tool' && !mcpRefreshTriggeredInTurn && shouldRefreshMcpOnToolError(outputText)) {
            mcpRefreshTriggeredInTurn = true;
            log(`[client-ls] 本轮 call_mcp_tool 触发 MCP 连接/服务异常（${outputText.slice(0, 120)}），已自动触发客户端 MCP 刷新自愈…`);
            void ensureOnebotMcpReady(endpoint, { fetchImpl, log, forceRefresh: true }).catch(() => {});
          }
          onToolResult?.(item.syntheticStep, item.rawName, {
            output: outputText,
            error: isError ? outputText.slice(0, 300) : undefined,
          }, isError);
        }
      } else if (type === 'ERROR_MESSAGE') {
        const errMsg = formatCascadeErrorMessage(entry?.error || entry?.content || entry);
        if (errMsg) {
          lastSystemError = errMsg;
        }
      }
    }
    return idx;
  };

  const consumeAvailableSteps = (fallbackTrajSteps = null) => {
    if (turnState?.aborted) return false;
    const diskEntries = readTranscriptEntries(convId, homeDir);
    if (diskEntries.length > 0 || usingDiskTranscript) {
      usingDiskTranscript = true;
      processedIdx = processEntryList(diskEntries, processedIdx, 'transcript');
      return sawRunningOrNewStep && processedIdx > baselineCount;
    }
    if (Array.isArray(fallbackTrajSteps) && fallbackTrajSteps.length > 0) {
      const delta = trajectoryReader.read(fallbackTrajSteps);
      if (delta.length) processEntryList(delta, 0, 'trajectory');
      inFlightMinStepIdx = Math.max(inFlightMinStepIdx, trajectoryReader.next);
      return trajectoryReader.progressed;
    }
    return false;
  };

  let retriedDefaultModel = false;
  let mcpRefreshTriggeredInTurn = false;

  const basePollMs = Math.max(10, Number(pollIntervalMs) || 130);
  let trajectoryReuseHits = 0;
  const runPollLoop = async () => {
    const probe = createTrajectoryProbe(endpoint, convId, fetchImpl, perf.reuseTrajectory);
    const transcriptWatcher = createTranscriptFileWatcher(convId, homeDir);
    const pollLoopStartedAt = Date.now();
    let lastKnownRunState = '';
    try {
    while (!turnState?.aborted) {
      pollTicks += 1;
      if (Date.now() > idleDeadline || Date.now() > absoluteMaxDeadline) {
        if (turnState?.cancelClientLs) await turnState.cancelClientLs();
        const timeoutErr = new Error(`客户端会话回合无响应超时 (${Math.ceil(baseTimeoutMs / 1000)}s)`);
        timeoutErr.timedOut = true;
        throw timeoutErr;
      }

      consumeAvailableSteps();

      const nowTs = Date.now();
      const pollElapsed = nowTs - pollLoopStartedAt;
      const configuredProbeMs = Number(liveThinkingProbeIntervalMs) || 550;
      const awaitingStatus = !lastKnownRunState && !sawPlannerSuccess && !lastSystemError;
      const mayBeRunning = awaitingStatus || lastKnownRunState === 'RUN_STATE_RUNNING' || !sawRunningOrNewStep;
      // Speedup 3: 推理模型正处于思考阶段 (thinkingStartByStep.size > 0) 时自动续期首泡冲刺窗口至 6500ms；
      // 首泡捕获后若已有磁盘 transcript 监听 (usingDiskTranscript)，立即停掉 180ms 高频轨迹采样，交由 fs.watch 零 RPC 驱动。
      const getSprintWindowMs = () => (thinkingStartByStep.size > 0 ? 6500 : 2500);
      const wantLiveStreamPre = typeof onTextDelta === 'function'
        && mayBeRunning
        && pollElapsed < 8000
        && (!usingDiskTranscript || needsFirstBubble());
      const inFirstBubbleSprint = wantLiveStreamPre && pollElapsed < getSprintWindowMs() && needsFirstBubble();
      const ultraEarlySprint = inFirstBubbleSprint && pollElapsed < 750;
      const effectivePollMs = (basePollMs >= 100 && pollElapsed < 3500)
        ? Math.min(basePollMs, ultraEarlySprint ? (pollTicks <= 2 ? 18 : 28) : (inFirstBubbleSprint ? 42 : 55))
        : basePollMs;
      const defaultSprint = inFirstBubbleSprint && configuredProbeMs >= 350;
      const resolveFastProbeMs = () => {
        const curElapsed = Date.now() - pollLoopStartedAt;
        const activeSprint = typeof onTextDelta === 'function'
          && mayBeRunning
          && configuredProbeMs >= 350
          && curElapsed < getSprintWindowMs()
          && needsFirstBubble();
        if (activeSprint) {
          return (curElapsed < 750 && totalStreamedRespChars < 32) ? 35 : 65;
        }
        const activeLivePre = typeof onTextDelta === 'function'
          && mayBeRunning
          && curElapsed < 8000
          && (!usingDiskTranscript || needsFirstBubble());
        return (((!usingDiskTranscript && curElapsed < 4000) || activeLivePre) && configuredProbeMs >= 350)
          ? 180
          : Math.max(150, configuredProbeMs);
      };
      const fastProbeMs = resolveFastProbeMs();
      const preTrajInterval = mayBeRunning
        ? Math.min(fastProbeMs, approvalCheckIntervalMs)
        : approvalCheckIntervalMs;
      const supportsConvSvc = !UNSUPPORTED_CONV_SERVICE_ADDRS.has(endpoint.address);
      const shouldParallelProbeTraj = !supportsConvSvc || !usingDiskTranscript || (nowTs - lastApprovalProbeAt >= preTrajInterval);
      if (defaultSprint && shouldParallelProbeTraj) sprintProbes += 1;

      let runState = '';
      let latestTrajSteps = null;
      let waitingApproval = false;
      let convArchivedNow = null;
      let trajRes = null;

      const convPromise = supportsConvSvc
        ? callClientLsRpc(
            endpoint,
            'product.v1.ConversationService/GetConversation',
            { conversationId: convId },
            6000,
            fetchImpl,
          ).then((st) => ({ ok: true, st })).catch((err) => ({ ok: false, err }))
        : Promise.resolve({ ok: false, skipped: true });

      let streamedTrajEarly = false;
      const processObservedTrajSteps = (steps) => {
        if (turnState?.aborted || !Array.isArray(steps)) return;
        if (steps.length) lastObservedTrajLength = steps.length;
        if (usedCachedTrajBaseline && steps.length > 0 && steps.length < rawTrajBaselineLen
          && !trajectoryReader.progressed) {
          forgetTrajectoryBaseline(endpoint.address, convId);
          usedCachedTrajBaseline = false;
          rawTrajBaselineLen = steps.findLastIndex((s) => s?.type === 'CORTEX_STEP_TYPE_USER_INPUT') + 1;
          trajectoryReader = createTrajectoryReader(rawTrajBaselineLen);
          inFlightMinStepIdx = rawTrajBaselineLen;
        }
        consumeAvailableSteps(steps);
        streamInFlightThinkingFromTrajectory(steps);
      };

      const probeTrajectory = async () => {
        if (watchGuidedBubble && totalStreamedRespChars >= 64) guidedTailProbes++;
        lastApprovalProbeAt = Date.now();
        let res;
        try {
          res = await probe.read();
        } catch {
          return { ok: false, res: null };
        }
        const steps = res?.trajectory?.steps;
        if (Array.isArray(steps) && steps.length && !turnState?.aborted) {
          try {
            processObservedTrajSteps(steps);
            streamedTrajEarly = true;
          } catch (error) {
            return { ok: false, callbackError: error };
          }
        }
        return { ok: true, res };
      };
      let trajPromise = shouldParallelProbeTraj ? probeTrajectory() : Promise.resolve(null);
      let sampledAgain = false;
      const watchForFirstText = typeof onTextDelta === 'function' && mayBeRunning
        && (!firstTextAt || (wantLiveStreamPre && needsFirstBubble()));
      if (inFirstBubbleSprint || watchForFirstText) {
        let statusReady = false;
        let trajectoryReady = !shouldParallelProbeTraj;
        let stopSampling = false;
        const onTrajectory = (out) => {
          trajectoryReady = true;
          stopSampling = Boolean(
            thinkingGuardReason
            || out?.callbackError
            || (out?.ok && detectCascadeWaitingApproval(out.res)),
          );
          const probeDue = (defaultSprint || thinkingStartByStep.size > 0) && out?.ok && Date.now() >= lastApprovalProbeAt + resolveFastProbeMs();
          if (statusReady || stopSampling || probeDue || !needsFirstBubble()) transcriptWatcher.wakeForRpc();
          return out;
        };
        convPromise.then(() => {
          statusReady = true;
          if (trajectoryReady) transcriptWatcher.wakeForRpc();
        });
        if (shouldParallelProbeTraj) trajPromise = trajPromise.then(onTrajectory);
        while ((!statusReady || !trajectoryReady) && !turnState?.aborted && !thinkingGuardReason
          && !stopSampling && Date.now() < Math.min(idleDeadline, absoluteMaxDeadline)) {
          const curSprintEnd = Math.min(pollLoopStartedAt + getSprintWindowMs(), idleDeadline, absoluteMaxDeadline);
          const sprint = (inFirstBubbleSprint || thinkingStartByStep.size > 0)
            && Date.now() < curSprintEnd
            && needsFirstBubble();
          const waitingBubble = Date.now() - pollLoopStartedAt < 8000 && needsFirstBubble();
          if (!sprint && firstTextAt && !waitingBubble) break;
          const memoryOnly = !sprint && waitingBubble && !usingDiskTranscript && lateMemoryProbes < 8;
          const curFastProbeMs = resolveFastProbeMs();
          const interval = sprint ? curFastProbeMs : Math.max(350, configuredProbeMs);
          const untilProbe = lastApprovalProbeAt + interval - Date.now();
          const canSample = (sprint || memoryOnly) && !statusReady && trajectoryReady;
          if (canSample && untilProbe <= 0) {
            trajectoryReady = false;
            sampledAgain = true;
            if (sprint) sprintProbes += 1;
            else lateMemoryProbes += 1;
            trajPromise = probeTrajectory().then(onTrajectory);
          }
          const diskWait = Math.min(150, Math.max(55, basePollMs));
          const waitMs = sprint
            ? Math.min(curSprintEnd - Date.now(), untilProbe > 0 ? untilProbe : curFastProbeMs)
            : canSample && untilProbe > 0 ? Math.min(diskWait, untilProbe) : diskWait;
          const kind = await transcriptWatcher.wait(Math.max(5, waitMs));
          if (!turnState?.aborted && kind !== 'rpc') {
            if (kind === 'fs_event') fsWatchWakes += 1;
            consumeAvailableSteps();
          }
        }
      }
      const [convOut, trajOut] = await Promise.all([convPromise, trajPromise]);
      if (turnState?.aborted) break;
      if (trajOut?.callbackError) throw trajOut.callbackError;
      if (convOut?.ok) {
        const st = convOut.st;
        runState = String(st?.state?.runState || st?.conversation?.state?.runState || '');
        const rawArchived = st?.conversation?.annotations?.archived ?? st?.annotations?.archived;
        if (typeof rawArchived === 'boolean') convArchivedNow = rawArchived;
      } else if (convOut?.err) {
        const errCode = Number(convOut.err?.status) || 0;
        const errMsg = String(convOut.err?.message || '');
        if (errCode === 501 || /unimplemented|unknown service|unknown method/i.test(errMsg)) {
          UNSUPPORTED_CONV_SERVICE_ADDRS.add(endpoint.address);
        }
      }

      if (trajOut?.ok) {
        trajRes = trajOut.res;
      } else if (!trajOut && !runState) {
        lastApprovalProbeAt = Date.now();
        try {
          trajRes = await probe.read();
        } catch {}
      }

      if (trajRes) {
        latestTrajSteps = trajRes?.trajectory?.steps || null;
        if (detectCascadeWaitingApproval(trajRes)) {
          waitingApproval = true;
          runState = 'RUN_STATE_RUNNING';
          if (!unarchivedForApproval) {
            unarchivedForApproval = true;
            onWaitingApproval?.({ conversationId: convId, title: freshTitle || convTitle });
            if (pendingArchivePromise) {
              await pendingArchivePromise.catch(() => null);
            }
            log(`[client-ls] 会话 ${convId} (${convTitle}) 正在等待客户端权限审批，已自动取消归档并浮现至左侧栏`);
            await archive.update(endpoint, convId, false, {
              title: `[需授权] ${convTitle}`,
              tags: [...effectiveTags, 'needs-approval'],
              fetchImpl,
              log,
            });
          }
        } else if (!runState) {
          runState = mapCascadeRunStatus(trajRes?.status || trajRes?.trajectory?.status);
        } else if (sampledAgain && runState === 'RUN_STATE_IDLE'
          && mapCascadeRunStatus(trajRes?.status || trajRes?.trajectory?.status) === 'RUN_STATE_RUNNING') {
          runState = 'RUN_STATE_RUNNING';
        }
      }
      if (runState) lastKnownRunState = runState;

      if (latestTrajSteps && !streamedTrajEarly) {
        processObservedTrajSteps(latestTrajSteps);
      }
      const pendingTool = pendingToolBatch.find((item) => item.plannerStep === activeToolPlannerStep);
      const waitingOnApproval = waitingApproval || /WAITING_FOR_(?:APPROVAL|USER)|(?:PENDING|REQUIRES)_APPROVAL/i.test(runState);
      if (pendingTool && waitingOnApproval) {
        // 审批是人工等待，不计入工具执行预算，恢复执行后从头计时。
        for (const item of pendingToolBatch) item.startedAt = Date.now();
      } else if (regularToolLimit > 0 && pendingTool && runState === 'RUN_STATE_RUNNING') {
        const elapsedMs = Date.now() - pendingTool.startedAt;
        if (elapsedMs >= pendingTool.timeoutMs) {
          await turnState.cancelClientLs?.();
          const error = new Error(`客户端工具调用超时（${Math.round(elapsedMs / 1000)} 秒），已停止本轮，未自动重试。`);
          error.toolStallTripped = true;
          while (pendingToolBatch.length > 0) {
            const item = pendingToolBatch.shift();
            onToolResult?.(item.syntheticStep, item.rawName, { output: '', error: error.message }, true);
          }
          throw error;
        }
      }

      if (!thinkingGuardReason && runState === 'RUN_STATE_RUNNING' && !pendingTool && !waitingOnApproval) {
        checkThinkingDurationOnly();
      }
      if (thinkingGuardReason) {
        if (turnState?.cancelClientLs) await turnState.cancelClientLs();
        const guardErr = new Error(thinkingGuardReason);
        guardErr.thinkingGuardTripped = true;
        guardErr.thinkingChars = thinkingGuardMeta?.thinkingChars || 0;
        guardErr.thinkingSeconds = thinkingGuardMeta?.thinkingSeconds || 0;
        throw guardErr;
      }

      if (runState === 'RUN_STATE_RUNNING' || waitingOnApproval) {
        sawRunningOrNewStep = true;
        idlePollsAfterNewUserInput = 0;
        if (waitingForAsyncImageSubagent) {
          waitingForAsyncImageSubagent = false;
          asyncImageSubagentWoke = true;
          idleDeadline = Math.min(absoluteMaxDeadline, Date.now() + stepIdleTimeoutMs);
        }
        if (shouldArchive && !deferMidTurnArchive && !waitingApproval && !unarchivedForApproval) {
          if (!wasCreatedFresh && !followUpRunningReArchived) {
            followUpRunningReArchived = true;
            pendingArchivePromise = archive.update(endpoint, convId, true, {
              title: freshTitle || convTitle,
              tags: effectiveTags,
              fetchImpl,
              log,
            }, convArchivedNow === false);
          } else if (convArchivedNow === false && midTurnReArchiveCount < 3 && (Date.now() - lastMidTurnReArchiveAt >= 1500)) {
            midTurnReArchiveCount += 1;
            lastMidTurnReArchiveAt = Date.now();
            pendingArchivePromise = archive.update(endpoint, convId, true, {
              title: freshTitle || convTitle,
              tags: effectiveTags,
              fetchImpl,
              log,
            }, true);
          }
        }
      } else if (runState === 'RUN_STATE_IDLE') {
        if (sawRunningOrNewStep) {
          consumeAvailableSteps(latestTrajSteps);
          if (!sawPlannerSuccess) {
            await transcriptWatcher.wait(Math.min(35, basePollMs));
            consumeAvailableSteps(latestTrajSteps);
          }
          if (invokedAsyncImageSubagent && !sentGeneratedImageInTurn && !asyncImageSubagentWoke) {
            const waitedMs = Date.now() - (asyncImageWaitStartedAt || Date.now());
            if (waitedMs < effAsyncImageGraceMs) {
              if (!waitingForAsyncImageSubagent) {
                waitingForAsyncImageSubagent = true;
                log('[client-ls] 本轮已派发异步 image-generator 子代理且尚未发图，保持监听等待成图回调并继续发送…');
                idleDeadline = Math.min(
                  absoluteMaxDeadline,
                  Math.max(idleDeadline, (asyncImageWaitStartedAt || Date.now()) + effAsyncImageGraceMs),
                );
              }
              await transcriptWatcher.wait(effectivePollMs);
              continue;
            }
          }
          break;
        }
        idlePollsAfterNewUserInput += 1;
        const progressed = consumeAvailableSteps(latestTrajSteps);
        if (progressed || idlePollsAfterNewUserInput >= 6) {
          break;
        }
      }

      const postFastProbeMs = resolveFastProbeMs();
      const postSprintActive = (inFirstBubbleSprint || (thinkingStartByStep.size > 0 && (Date.now() - pollLoopStartedAt) < getSprintWindowMs()))
        && configuredProbeMs >= 350;
      const awaitingBubble = postSprintActive && usingDiskTranscript && needsFirstBubble();
      const alignProbes = awaitingBubble && basePollMs >= 100
        && preTrajInterval === fastProbeMs && convOut?.ok && trajOut?.ok
        && runState === 'RUN_STATE_RUNNING' && !waitingApproval;
      const nextProbeAt = lastApprovalProbeAt + postFastProbeMs;
      const nextProbeMs = nextProbeAt - Date.now();
      const sleepMs = alignProbes ? Math.max(5, Math.min(postFastProbeMs, nextProbeMs))
        : awaitingBubble && nextProbeMs > 0 ? Math.min(effectivePollMs, nextProbeMs) : effectivePollMs;
      let wakeKind = await transcriptWatcher.wait(sleepMs);
      if (alignProbes && wakeKind === 'timeout' && !turnState?.aborted && Date.now() < nextProbeAt) {
        wakeKind = await transcriptWatcher.wait(5);
      }
      if (wakeKind === 'fs_event') {
        fsWatchWakes += 1;
        consumeAvailableSteps();
      }
    }

    if (!turnState?.aborted && !sawPlannerSuccess && !lastSystemError) {
      try {
        const checkTraj = await callClientLsRpc(
          endpoint,
          'exa.language_server_pb.LanguageServerService/GetCascadeTrajectory',
          { cascadeId: convId },
          5000,
          fetchImpl,
        );
        const allSteps = Array.isArray(checkTraj?.trajectory?.steps) ? checkTraj.trajectory.steps : [];
        let scanFrom = rawTrajBaselineLen;
        if (scanFrom === 0 && baselineCount > 0 && allSteps.length > 0) {
          const lastUserIdx = allSteps.findLastIndex((s) => s?.type === 'CORTEX_STEP_TYPE_USER_INPUT');
          scanFrom = lastUserIdx >= 0 ? lastUserIdx + 1 : Math.min(allSteps.length, Math.max(0, maxDiskStepIdx));
        }
        const newSteps = allSteps.slice(scanFrom);
        for (const s of newSteps) {
          if (s?.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') {
            const detail = formatCascadeErrorMessage(s.errorMessage?.error || s.errorMessage || s.error || {});
            if (detail) lastSystemError = detail;
          }
        }
        rawTrajBaselineLen = allSteps.length;
      } catch {}
    }
    } finally {
      trajectoryReuseHits += probe.hits;
      probe.close();
      transcriptWatchErrors += transcriptWatcher.errorCount;
      transcriptWatcher.close();
    }
  };

  try {
    await runPollLoop();
  } catch (pollErr) {
    await rearchiveDeferredAfterStop();
    throw pollErr;
  }

  if (
    !turnState?.aborted
    && !sawPlannerSuccess
    && !retriedDefaultModel
    && /plan model not specified|unknown model key/i.test(lastSystemError)
  ) {
    retriedDefaultModel = true;
    const defaultCfg = await buildCascadeConfigForModel(endpoint, model, { preferDefault: true, fetchImpl });
    if (turnState?.aborted) {
      await turnState.cancelClientLs?.();
      await rearchiveDeferredAfterStop();
      return { conversationId: convId, model: effectiveModel, aborted: true };
    }
    if (defaultCfg?.cascadeConfig) {
      log(`[client-ls] 检测到模型执行器错误 (${lastSystemError})，自动切换客户端默认保底模型重试…`);
      lastSystemError = '';
      sawRunningOrNewStep = false;
      idlePollsAfterNewUserInput = 0;
      baselineCount = readTranscriptEntries(convId, homeDir).length;
      processedIdx = baselineCount;
      inFlightMinStepIdx = Math.max(rawTrajBaselineLen, baselineCount);
      try {
        const retryTraj = await callClientLsRpc(
          endpoint,
          'exa.language_server_pb.LanguageServerService/GetCascadeTrajectory',
          { cascadeId: convId },
          4000,
          fetchImpl,
        );
        const retrySteps = retryTraj?.trajectory?.steps;
        if (Array.isArray(retrySteps)) {
          rawTrajBaselineLen = retrySteps.length;
          trajectoryReader = createTrajectoryReader(rawTrajBaselineLen);
          inFlightMinStepIdx = Math.max(inFlightMinStepIdx, rawTrajBaselineLen);
        }
      } catch {}
      const retryServerName = getCachedOnebotMcpServerName(endpoint.address);
      const retryText = rawEnvelope
        ? String(promptText ?? '')
        : (wasCreatedFresh
          ? buildFirstTurnSystemEnvelope(workspaceDir, promptText, { onebotServerName: retryServerName, guidedWake })
          : buildFollowUpEnvelope(promptText, { onebotServerName: retryServerName, guidedWake }));
      if (turnState?.aborted) {
        await turnState.cancelClientLs?.();
        await rearchiveDeferredAfterStop();
        return { conversationId: convId, model: effectiveModel, aborted: true };
      }
      submitted();
      try {
        await callClientLsRpc(
          endpoint,
          'exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
          {
            cascadeId: convId,
            items: [{ text: retryText }],
            cascadeConfig: defaultCfg.cascadeConfig,
          },
          20_000,
          fetchImpl,
        );
      } catch (retrySendErr) {
        await rearchiveDeferredAfterStop();
        throw retrySendErr;
      }
      confirmed();
      if (!deferMidTurnArchive) {
        pendingArchivePromise = archive.update(endpoint, convId, shouldArchive, {
          title: freshTitle || convTitle,
          tags: effectiveTags,
          fetchImpl,
          log,
        });
      }
      try {
        await runPollLoop();
      } catch (retryPollErr) {
        await rearchiveDeferredAfterStop();
        throw retryPollErr;
      }
    }
  }

  timeline.fresh = wasCreatedFresh || usedStandbyCascade;
  timeline.model = actualModel;
  timeline.tools = toolSteps > 0;
  if (firstTextAt) timeline.textAt = firstTextAt;
  if (!turnState?.aborted && sawPlannerSuccess) timeline.completedAt = Date.now();

  const incompleteAsError = Boolean(turnState?.aborted || (!sawPlannerSuccess && lastSystemError));
  while (pendingToolBatch.length > 0) {
    const item = pendingToolBatch.shift();
    onToolResult?.(
      item.syntheticStep,
      item.rawName,
      { output: incompleteAsError ? JSON.stringify({ ok: false, error: lastSystemError || 'turn aborted' }) : '{"ok":true}' },
      incompleteAsError,
    );
  }

  if (convId && (deferMidTurnArchive || unarchivedForApproval || pendingArchivePromise)) {
    const settle = async () => {
      const result = pendingArchivePromise ? await pendingArchivePromise : null;
      if (!archive.current() || result?.superseded || (turnState?.aborted && unarchivedForApproval)) return;
      if (deferMidTurnArchive || unarchivedForApproval || !result?.ok) {
        await archive.update(endpoint, convId, shouldArchive, {
          title: freshTitle || convTitle, tags: effectiveTags, fetchImpl, log,
        }, true);
      }
    };
    const background = perf.backgroundArchive === true
      || (perf.backgroundArchive === 'auto' && hasForegroundWaiter?.() === true);
    if (background && shouldArchive && shouldRegisterSandbox && !rawEnvelope
      && !wasCreatedFresh && !usedStandbyCascade && !unarchivedForApproval && !turnState?.aborted
      && !toolSteps && sawPlannerSuccess && !lastSystemError && !retriedDefaultModel
      && /^(?:qq:)?(?:group|private):\d+$/.test(sessionKey)) {
      archive.background = settle();
    } else {
      await settle();
    }
  }

  if (!turnState?.aborted) {
    rememberTrajectoryBaseline(endpoint.address, convId, lastObservedTrajLength);
  }

  if (!turnState?.aborted && !sawPlannerSuccess && lastSystemError) {
    throw new Error(lastSystemError);
  }

  const finishedAt = Date.now();
  return {
    conversationId: convId,
    model: actualModel,
    response: finalResponseText,
    lastStepPromptTokens,
    timings: {
      rpcDispatchMs: rpcDispatchedAt > 0 ? Math.max(0, rpcDispatchedAt - turnStartedAt) : 0,
      firstDeltaMs: firstDeltaAt ? Math.max(1, firstDeltaAt - turnStartedAt) : 0,
      firstTextMs: firstTextAt ? Math.max(1, firstTextAt - turnStartedAt) : 0,
      toolSteps,
      toolCallsTotal,
      totalTurnMs: Math.max(0, finishedAt - turnStartedAt),
      fsWatchWakes,
      firstTextSource,
      transcriptWatchErrors,
      pollTicks,
      sprintProbes,
      lateMemoryProbes,
      trajectoryReuseHits,
      wasCreatedFresh,
      usedStandbyCascade,
      usedCachedTrajBaseline,
      trajectoryStepsScanned: trajectoryReader.scanned,
    },
    usage: (totalInputTokens || totalCacheReadTokens || totalOutputTokens)
      ? {
          input_tokens: totalInputTokens,
          cache_read_tokens: totalCacheReadTokens,
          output_tokens: totalOutputTokens,
          total_tokens: totalInputTokens + totalCacheReadTokens + totalOutputTokens,
        }
      : undefined,
  };
}
