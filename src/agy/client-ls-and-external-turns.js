/**
 * Client-LS 内置引擎与外部 OpenAI/Gemini API 回合执行器 (src/agy/client-ls-and-external-turns.js)
 *
 * 从 src/agy-client.js 拆出的独立回合执行层（绑定 AgyApiClient 实例上下文调用）。
 */
import path from 'node:path';
import { TURN_CLOCK } from '../turn-performance.js';
import {
  archiveClientConversationQuietly,
  executeClientLsTurn,
  probeTranscriptLastPromptTokens,
} from '../client-ls-runner.js';
import {
  executeExternalChatTurn,
  resolveExternalTurnModel,
} from '../external-chat-backend.js';
import {
  MAX_CLIENT_LS_PROMPT_CHARS,
  extractToolArgs,
  finishInputSample,
  fitPromptWithinBudget,
  normalizeAgyToolName,
  normalizeAgyUsage,
  noteFirstInput,
  recentCacheRatio,
  sanitizeForLive,
  startInputSample,
  summarizePromptForLivePreview,
} from './prompt-budget-and-preview.js';

export async function executeClientLsTurnMethod(session, job) {
    const sessionId = session.sessionId;
    const turnNumber = (session.turnSeq = (session.turnSeq || 0) + 1);
    const turnId = `t-${sessionId}-${turnNumber}-${Date.now().toString(36)}`;
    const turnModel = session.model || this.defaultModel;
    const turnEffort = session.effort ?? this.defaultEffort;
    // client-ls 会话在服务端强绑定创建时的模型；若目标模型与已绑模型不一致，自动归档旧会话并新建会话，
    // 防止 Claude 等模型额度耗尽后切到 Gemini 仍续聊旧 Claude conversationId。
    if (
      session.conversationId
      && (
        String(session.conversationId).startsWith('ext-')
        || (session.conversationModel && session.conversationModel !== turnModel)
      )
    ) {
      const oldConvId = session.conversationId;
      const prevBoundModel = session.conversationModel || 'external';
      const isExtOld = String(oldConvId).startsWith('ext-');
      if (isExtOld) {
        this._externalConvStore.delete(oldConvId);
      } else if (!this._hasCustomSpawn) {
        void archiveClientConversationQuietly(oldConvId, {
          fetchImpl: this._fetch,
          homeDir: this._homeDir,
        });
      }
      session.conversationId = null;
      session.conversationModel = null;
      session.convTurns = 0;
      session.lastPromptTokens = 0;
      session.rotationCount = (Number(session.rotationCount) || 0) + 1;
      session.lastRotationReason = isExtOld
        ? `外部备用会话切回 Client-LS (${turnModel})`
        : `切换模型 ${prevBoundModel} -> ${turnModel}`;
      session.updatedAt = Date.now();
      this._saveState();
      this.log(`[agy-client] 检测到会话 ${this._resolveSessionKey(sessionId) || sessionId} ${session.lastRotationReason}，已清理旧会话并准备新建会话`);
    }
    const startedAt = Date.now();
    const hadExistingConv = Boolean(session.conversationId);
    startInputSample(job, session, turnModel, startedAt);
    const promptPreview = summarizePromptForLivePreview(job.promptText, job.promptPreview);
    const promptForLs = fitPromptWithinBudget(job.promptText, MAX_CLIENT_LS_PROMPT_CHARS);

    if (session.activeTurn?.aborted) {
      session.activeTurn.finished = true;
      return;
    }
    const turnState = {
      turnNumber,
      turnId,
      child: null,
      cancelClientLs: null,
      aborted: false,
      finished: false,
      donePromise: session.activeTurn?.donePromise || null,
    };
    session.activeTurn = turnState;
    session.lastTurnId = turnId;

    this._emitSessionEvent(sessionId, 'model/selection', {
      provider: 'antigravity',
      model: turnModel,
      reasoningEffort: turnEffort === 'none' ? undefined : turnEffort,
    });
    this._emitSessionEvent(sessionId, 'turn/start', {
      turn: turnNumber, turnId,
      ...(job.clock ? { [TURN_CLOCK]: job.clock } : {}),
      priority: job.priority, guidedWake: job.guidedWake === true,
      ...(job.wakeTiming ? { wakeTiming: { ...job.wakeTiming, enqueuedAt: job.enqueuedAt } } : {}),
    });
    this._emitLive({
      type: 'turn_start',
      sessionId,
      turnId,
      model: turnModel,
      effort: turnEffort,
      conversationId: session.conversationId || null,
      promptPreview,
    });

    const emittedToolCalls = new Map();
    const emittedToolResults = new Set();
    const streamedTextSteps = new Set();
    let emittedAnyAssistantText = false;
    let emittedAnyUsage = false;

    const maybeUpdateConvId = (cid) => {
      if (typeof cid === 'string' && cid.trim()) {
        const cleanId = cid.trim();
        let dirty = false;
        if (session.conversationId !== cleanId) {
          session.conversationId = cleanId;
          dirty = true;
        }
        if (session.conversationModel !== turnModel) {
          session.conversationModel = turnModel;
          dirty = true;
        }
        if (dirty) {
          session.updatedAt = Date.now();
          this._saveState();
        }
      }
    };

    if (!session.conversationId && !this._hasCustomSpawn) {
      let lsStandby = this._standbyClientLsCascades.get(sessionId);
      if (!lsStandby && this._standbyClientLsInFlight.has(sessionId)) {
        try {
          await this._standbyClientLsInFlight.get(sessionId);
        } catch {}
        lsStandby = this._standbyClientLsCascades.get(sessionId);
      }
      if (lsStandby) {
        this._takeLsStandby(sessionId);
        const freshEnough = (Date.now() - (Number(lsStandby.createdAt) || 0)) < 25 * 60_000;
        if (lsStandby.cascadeId && freshEnough && (!lsStandby.requestedModel || lsStandby.requestedModel === turnModel)) {
          session.conversationId = lsStandby.cascadeId;
          session.conversationModel = turnModel;
          session._standbyBootstrapPending = true;
          session._standbyCascadeConfig = lsStandby.cascadeConfig || null;
          session.updatedAt = Date.now();
          this._saveState();
        } else if (lsStandby.cascadeId) {
          void archiveClientConversationQuietly(lsStandby.cascadeId, {
            fetchImpl: this._fetch,
            homeDir: this._homeDir,
          });
        }
      }
    }
    const standbyBootstrap = Boolean(session._standbyBootstrapPending && session.conversationId);
    const standbyCascadeConfig = standbyBootstrap ? (session._standbyCascadeConfig || null) : null;
    if (standbyBootstrap) {
      session._standbyBootstrapPending = false;
      session._standbyCascadeConfig = null;
    }
    try {
      const stateDir = this.stateFile ? path.dirname(this.stateFile) : '';
      const hotLookupContinuation = Boolean(
        job.lookupContinuation
        && session._lastClientLsHotAt
        && (Date.now() - session._lastClientLsHotAt) < 15_000,
      );
      const result = await executeClientLsTurn({
        hotLookupContinuation,
        perf: this.perf,
        hasForegroundWaiter: () => this._globalSlotWaiters.some(w => w && !w.isBackground && !w.settled),
        timeline: job.clock,
        workspaceDir: this.workspaceDir,
        stateDir,
        conversationId: session.conversationId,
        sessionKey: this._resolveSessionKey(sessionId),
        model: turnModel,
        promptText: promptForLs,
        guidedWake: job.guidedWake === true,
        rawEnvelope: job.rawEnvelope === true,
        ...(job.registerSandbox !== undefined ? { registerSandbox: Boolean(job.registerSandbox) } : {}),
        timeoutMs: this.turnTimeoutMs,
        maxThinkingMs: this.maxThinkingMs,
        maxThinkingChars: this.maxThinkingChars,
        toolStallTimeoutMs: this.toolStallTimeoutMs,
        toolStallSlowTimeoutMs: this.toolStallSlowTimeoutMs,
        standbyBootstrap,
        standbyCascadeConfig,
        turnState,
        fetchImpl: this._fetch,
        homeDir: this._homeDir,
        log: this.log,
        onConversationId: (cid) => {
          session._lastClientLsHotAt = Date.now();
          maybeUpdateConvId(cid);
        },
        onInit: ({ conversationId, model: initModel }) => {
          this._emitLive({
            type: 'init',
            sessionId,
            turnId,
            model: initModel || turnModel,
            effort: turnEffort,
            conversationId,
          });
        },
        onThinking: (thinkingText) => {
          this._emitLive({
            type: 'thinking_delta',
            sessionId,
            turnId,
            model: turnModel,
            delta: thinkingText,
          });
        },
        onTextDelta: (delta, stepIndex, fullText) => {
          if (turnState.aborted || session.activeTurn !== turnState || typeof delta !== 'string' || !delta) return;
          streamedTextSteps.add(stepIndex);
          this._emitSessionEvent(sessionId, 'assistant/text_delta', {
            turn: turnNumber,
            step: stepIndex,
            delta,
            fullText: typeof fullText === 'string' ? fullText : delta,
          });
          this._emitLive({
            type: 'text_delta',
            sessionId,
            turnId,
            model: turnModel,
            delta,
          });
        },
        onToolCall: (stepIndex, rawToolName, toolInfo) => {
          if (job.clock) job.clock.tools = true;
          const normalizedToolName = normalizeAgyToolName(rawToolName, toolInfo);
          const callId = `${turnId}-s${stepIndex}`;
          const rawArgs = extractToolArgs(rawToolName, toolInfo);
          emittedToolCalls.set(stepIndex, { callId, toolName: normalizedToolName });
          session.currentTool = normalizedToolName;
          session.updatedAt = Date.now();

          this._emitSessionEvent(sessionId, 'tool/call', {
            turn: turnNumber,
            step: stepIndex,
            callId,
            name: normalizedToolName,
            arguments: rawArgs,
          });
          this._emitLive({
            type: 'tool_call',
            sessionId,
            turnId,
            model: turnModel,
            toolName: normalizedToolName,
            args: sanitizeForLive(rawArgs),
          });
        },
        onToolResult: (stepIndex, rawToolName, toolInfo, isError) => {
          if (emittedToolResults.has(stepIndex)) return;
          emittedToolResults.add(stepIndex);
          const rec = emittedToolCalls.get(stepIndex) || {
            callId: `${turnId}-s${stepIndex}`,
            toolName: normalizeAgyToolName(rawToolName, toolInfo),
          };
          if (session.currentTool === rec.toolName) session.currentTool = null;
          session.updatedAt = Date.now();

          const displayOutput = String(toolInfo?.output ?? toolInfo?.error ?? '');
          this._emitSessionEvent(sessionId, 'tool/result', {
            turn: turnNumber,
            step: stepIndex,
            message: {
              source: { callId: rec.callId },
              isError: Boolean(isError),
              error: isError ? (toolInfo?.error || displayOutput || 'tool failed') : undefined,
              content: [{ type: 'text', text: displayOutput, isError: Boolean(isError) }],
            },
          });
          this._emitLive({
            type: 'tool_result',
            sessionId,
            turnId,
            model: turnModel,
            toolName: rec.toolName,
            output: sanitizeForLive(displayOutput),
            isError: Boolean(isError),
            error: isError ? (toolInfo?.error || displayOutput) : undefined,
          });
        },
        onAssistantStep: ({ stepIndex, text, model: stepModel, usage, cacheKnown }) => {
          if (text) {
            emittedAnyAssistantText = true;
            if (!streamedTextSteps.has(stepIndex)) {
              this._emitLive({
                type: 'text_delta',
                sessionId,
                turnId,
                model: stepModel || turnModel,
                delta: text,
              });
            }
          }
          const normUsage = normalizeAgyUsage(usage, stepModel || turnModel);
          noteFirstInput(job, normUsage, cacheKnown);
          if (normUsage) emittedAnyUsage = true;
          if (text || normUsage) {
            this._emitSessionEvent(sessionId, 'assistant/message', {
              turn: turnNumber,
              step: stepIndex,
              model: stepModel || turnModel,
              provider: 'antigravity',
              usage: normUsage,
              message: {
                role: 'assistant',
                content: text ? [{ type: 'text', text }] : [],
              },
            });
          }
        },
      });

      turnState.finished = true;
      const durationSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(3));

      if (turnState.aborted) {
        this._emitLive({
          type: 'turn_aborted',
          sessionId,
          turnId,
          model: turnModel,
          effort: turnEffort,
          conversationId: session.conversationId,
          status: 'ABORTED',
          durationSeconds,
        });
        this._emitSessionEvent(sessionId, 'turn/end', {
          turn: turnNumber,
          turnId,
          backend: 'client-ls',
          reason: { kind: 'aborted', message: 'turn aborted by user or session reset' },
        });
        return;
      }

      const normFinalUsage = normalizeAgyUsage(result?.usage, result?.model || turnModel);
      let stepCtx = Number(result?.lastStepPromptTokens) || 0;
      if (stepCtx <= 0 && session.conversationId && !this._hasCustomSpawn) {
        stepCtx = probeTranscriptLastPromptTokens(session.conversationId, this._homeDir);
      }
      if (stepCtx > 0) session.lastPromptTokens = stepCtx;
      session.lastCacheRatio = recentCacheRatio(normFinalUsage);
      finishInputSample(session, job, hadExistingConv);
      session.convTurns = (Number(session.convTurns) || 0) + 1;
      session.lastTurnEndedAt = Date.now();
      const needSeedFlush = Boolean(this.stateFile && !this._stateFileSeeded);
      this._saveState();
      if ((result?.response && !emittedAnyAssistantText) || (normFinalUsage && !emittedAnyUsage)) {
        this._emitSessionEvent(sessionId, 'assistant/message', {
          turn: turnNumber,
          step: 99,
          model: result?.model || turnModel,
          provider: 'antigravity',
          usage: !emittedAnyUsage ? normFinalUsage : undefined,
          message: {
            role: 'assistant',
            content: (result?.response && !emittedAnyAssistantText) ? [{ type: 'text', text: result.response }] : [],
          },
        });
      }
      if (needSeedFlush) {
        await this.flushStateAsync();
      }

      this._emitLive({
        type: 'turn_end',
        sessionId,
        turnId,
        model: result?.model || turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: 'SUCCESS',
        durationSeconds,
        backend: 'client-ls',
        timings: result?.timings || undefined,
        response: result?.response || '',
        usage: normFinalUsage || undefined,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        turnId,
        backend: 'client-ls',
        timings: result?.timings || null,
        reason: { kind: 'completed' },
      });
    } catch (error) {
      turnState.finished = true;
      const durationSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(3));
      const errMsg = error?.message || String(error);
      const toolStallTripped = Boolean(error?.toolStallTripped);
      const fbFromLs = (!toolStallTripped && !error?.thinkingGuardTripped && !error?.timedOut)
        ? this._canSeamlessFallbackToExternal(errMsg, {
            emittedToolCallsCount: emittedToolCalls.size,
            emittedAnyAssistantText,
            aborted: turnState.aborted,
          })
        : '';
      if (fbFromLs) {
        const prevConvId = session.conversationId;
        if (prevConvId && !String(prevConvId).startsWith('ext-') && !this._hasCustomSpawn) {
          void archiveClientConversationQuietly(prevConvId, {
            fetchImpl: this._fetch,
            homeDir: this._homeDir,
          });
        }
        this._tripQuotaFallbackCircuit(errMsg);
        session.conversationId = null;
        session.conversationModel = null;
        session.convTurns = 0;
        session.lastPromptTokens = 0;
        session.lastBackend = fbFromLs;
        session.updatedAt = Date.now();
        this._saveState();
        this.log(`[agy-client] ⚡ Antigravity (client-ls) 配额耗尽/限流 (${errMsg.slice(0, 120)})，本轮自动切换至 ${fbFromLs} 继续回复`);
        return this._runTurnViaExternalApi(session, job, fbFromLs, {
          isQuotaFallback: true,
          fallbackReason: errMsg.slice(0, 180),
          reuseTurn: { turnNumber, turnId, startedAt, fromBackend: 'client-ls' },
        });
      }
      const isThirdPartyQuotaOnGemini = !toolStallTripped && hadExistingConv
        && Boolean(session.conversationId)
        && /third[-_\s]?party\s+quota|please\s+switch\s+to\s+gemini/i.test(errMsg)
        && /gemini|flash/i.test(turnModel);
      if (isThirdPartyQuotaOnGemini) {
        const staleConvId = session.conversationId;
        if (!this._hasCustomSpawn) {
          void archiveClientConversationQuietly(staleConvId, {
            fetchImpl: this._fetch,
            homeDir: this._homeDir,
          });
        }
        session.conversationId = null;
        session.conversationModel = null;
        session.convTurns = 0;
        session.lastPromptTokens = 0;
        session.rotationCount = (Number(session.rotationCount) || 0) + 1;
        session.lastRotationReason = '第三方模型 429 配额耗尽，自动解绑旧会话并切换至当前模型';
        session.updatedAt = Date.now();
        this._saveState();
        this.log(`[agy-client] 会话 ${this._resolveSessionKey(sessionId) || sessionId} 续聊旧 conversationId (${staleConvId}) 命中第三方模型 429 配额上限，已自动归档并解绑旧会话，下一轮将使用当前模型 (${turnModel}) 重建且不触发全局熔断`);
      } else if (!toolStallTripped) {
        this._tripCircuitIfMatched(errMsg);
      }
      this._emitLive({
        type: 'turn_error',
        sessionId,
        turnId,
        model: turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: toolStallTripped ? 'TOOL_STALL' : error?.thinkingGuardTripped ? 'THINKING_GUARD' : (error?.timedOut ? 'TIMEOUT' : 'ERROR'),
        durationSeconds,
        error: errMsg,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        turnId,
        backend: 'client-ls',
        reason: {
          kind: 'error',
          message: errMsg,
          thinkingGuardTripped: Boolean(error?.thinkingGuardTripped),
          toolStallTripped,
          error: { message: errMsg, thinkingGuardTripped: Boolean(error?.thinkingGuardTripped), toolStallTripped },
        },
      });
    }
}

export async function executeExternalApiTurnMethod(session, job, provider = 'openai-compat', {
    isQuotaFallback = false,
    fallbackReason = '',
    reuseTurn = null,
  } = {}) {
    const effProvider = provider === 'gemini-api' ? 'gemini-api' : 'openai-compat';
    const expectedPrefix = effProvider === 'gemini-api' ? 'ext-gemini-' : 'ext-openai-';
    const sessionId = session.sessionId;
    const sessionKey = this._resolveSessionKey(sessionId);
    const turnNumber = reuseTurn ? reuseTurn.turnNumber : (session.turnSeq = (session.turnSeq || 0) + 1);
    const turnId = reuseTurn ? reuseTurn.turnId : `t-${sessionId}-${turnNumber}-${Date.now().toString(36)}`;
    const requestedModel = session.model || this.defaultModel;
    const turnModel = resolveExternalTurnModel(effProvider, this.externalApi, requestedModel, { isQuotaFallback });
    const turnEffort = session.effort ?? this.defaultEffort;

    if (
      session.conversationId
      && (
        !String(session.conversationId).startsWith(expectedPrefix)
        || !this._externalConvStore.has(session.conversationId)
        || (session.conversationModel && session.conversationModel !== turnModel)
      )
    ) {
      const oldConv = session.conversationId;
      if (String(oldConv).startsWith('ext-')) {
        this._externalConvStore.delete(oldConv);
      } else if (!this._hasCustomSpawn) {
        void archiveClientConversationQuietly(oldConv, {
          fetchImpl: this._fetch,
          homeDir: this._homeDir,
        });
      }
      session.conversationId = null;
      session.conversationModel = null;
      session.convTurns = 0;
      session.lastPromptTokens = 0;
      session.updatedAt = Date.now();
      this._saveState();
    }

    const startedAt = reuseTurn?.startedAt || Date.now();
    const hadExistingConv = Boolean(session.conversationId);
    if (!reuseTurn) {
      startInputSample(job, session, turnModel, startedAt);
    } else if (job.clock) {
      Object.assign(job.clock, { model: turnModel, backend: effProvider });
    }
    const promptPreview = summarizePromptForLivePreview(job.promptText, job.promptPreview);
    const promptForExternal = fitPromptWithinBudget(job.promptText, MAX_CLIENT_LS_PROMPT_CHARS);

    if (session.activeTurn?.aborted) {
      session.activeTurn.finished = true;
      if (reuseTurn) {
        const durationSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(3));
        this._emitLive({
          type: 'turn_aborted',
          sessionId,
          turnId,
          model: turnModel,
          effort: turnEffort,
          backend: effProvider,
          conversationId: session.conversationId,
          status: 'ABORTED',
          durationSeconds,
        });
        this._emitSessionEvent(sessionId, 'turn/end', {
          turn: turnNumber,
          turnId,
          backend: effProvider,
          reason: { kind: 'aborted', message: 'turn aborted by user or session reset' },
        });
      }
      return;
    }

    const turnState = {
      turnNumber,
      turnId,
      child: null,
      cancelClientLs: null,
      aborted: false,
      finished: false,
      donePromise: session.activeTurn?.donePromise || null,
    };
    session.activeTurn = turnState;
    session.lastTurnId = turnId;

    this._emitSessionEvent(sessionId, 'model/selection', {
      provider: effProvider,
      model: turnModel,
    });
    if (!reuseTurn) {
      this._emitSessionEvent(sessionId, 'turn/start', {
        turn: turnNumber,
        turnId,
        backend: effProvider,
        isQuotaFallback,
        ...(job.clock ? { [TURN_CLOCK]: job.clock } : {}),
        priority: job.priority,
        guidedWake: job.guidedWake === true,
        ...(job.wakeTiming ? { wakeTiming: { ...job.wakeTiming, enqueuedAt: job.enqueuedAt } } : {}),
      });
      this._emitLive({
        type: 'turn_start',
        sessionId,
        turnId,
        backend: effProvider,
        isQuotaFallback,
        model: turnModel,
        effort: turnEffort,
        conversationId: session.conversationId || null,
        promptPreview,
      });
    } else {
      this._emitLive({
        type: 'quota_fallback',
        sessionId,
        turnId,
        fromBackend: reuseTurn.fromBackend || 'antigravity',
        backend: effProvider,
        model: turnModel,
        reason: fallbackReason,
      });
    }

    const streamedTextSteps = new Set();
    let emittedAnyAssistantText = false;
    let emittedAnyUsage = false;

    const maybeUpdateConvId = (cid) => {
      if (typeof cid === 'string' && cid.trim()) {
        const cleanId = cid.trim();
        let dirty = false;
        if (session.conversationId !== cleanId) {
          session.conversationId = cleanId;
          dirty = true;
        }
        if (session.conversationModel !== turnModel) {
          session.conversationModel = turnModel;
          dirty = true;
        }
        if (dirty) {
          session.updatedAt = Date.now();
          this._saveState();
        }
      }
    };

    try {
      const stateDir = this.stateFile ? path.dirname(this.stateFile) : '';
      const boundToken = this._resolveSessionToken(sessionId);
      const emittedToolCalls = new Map();
      const emittedToolResults = new Set();
      const result = await executeExternalChatTurn({
        onInlineHostLookup: this._onInlineHostLookup,
        provider: effProvider,
        extCfg: this.externalApi,
        conversationStore: this._externalConvStore,
        conversationId: session.conversationId || '',
        sessionKey,
        boundToken,
        requestedModel,
        isQuotaFallback,
        promptText: promptForExternal,
        workspaceDir: this.workspaceDir,
        stateDir,
        sqliteMemory: this.sqliteMemory,
        timeoutMs: this.turnTimeoutMs,
        turnState,
        timeline: job.clock,
        fetchImpl: this._fetch,
        onConversationId: maybeUpdateConvId,
        onInit: ({ conversationId, model: initModel }) => {
          this._emitLive({
            type: 'init',
            sessionId,
            turnId,
            backend: effProvider,
            isQuotaFallback,
            model: initModel || turnModel,
            effort: turnEffort,
            conversationId,
          });
        },
        onThinking: (thinkingText) => {
          this._emitLive({
            type: 'thinking_delta',
            sessionId,
            turnId,
            backend: effProvider,
            model: turnModel,
            delta: thinkingText,
          });
        },
        onTextDelta: (delta, stepIndex, fullText) => {
          if (turnState.aborted || session.activeTurn !== turnState || typeof delta !== 'string' || !delta) return;
          streamedTextSteps.add(stepIndex);
          this._emitSessionEvent(sessionId, 'assistant/text_delta', {
            turn: turnNumber,
            step: stepIndex,
            backend: effProvider,
            delta,
            fullText: typeof fullText === 'string' ? fullText : delta,
          });
          this._emitLive({
            type: 'text_delta',
            sessionId,
            turnId,
            backend: effProvider,
            model: turnModel,
            delta,
          });
        },
        onToolCall: ({ stepIndex, callId, name, args }) => {
          if (job.clock) job.clock.tools = true;
          const toolName = String(name || 'external_tool').trim();
          const resolvedCallId = String(callId || `${turnId}-s${stepIndex}`);
          const rawArgs = typeof args === 'string' ? args : JSON.stringify(args ?? {});
          emittedToolCalls.set(stepIndex, { callId: resolvedCallId, toolName });
          session.currentTool = toolName;
          session.updatedAt = Date.now();

          this._emitSessionEvent(sessionId, 'tool/call', {
            turn: turnNumber,
            step: stepIndex,
            backend: effProvider,
            callId: resolvedCallId,
            name: toolName,
            arguments: rawArgs,
          });
          this._emitLive({
            type: 'tool_call',
            sessionId,
            turnId,
            backend: effProvider,
            model: turnModel,
            toolName,
            args: sanitizeForLive(rawArgs),
          });
        },
        onToolResult: ({ stepIndex, callId, name, output, isError, error: toolErr, durationSeconds }) => {
          if (emittedToolResults.has(stepIndex)) return;
          emittedToolResults.add(stepIndex);
          const rec = emittedToolCalls.get(stepIndex) || {
            callId: String(callId || `${turnId}-s${stepIndex}`),
            toolName: String(name || 'external_tool').trim(),
          };
          if (session.currentTool === rec.toolName) session.currentTool = null;
          session.updatedAt = Date.now();

          const displayOutput = String(output ?? toolErr ?? '');
          this._emitSessionEvent(sessionId, 'tool/result', {
            turn: turnNumber,
            step: stepIndex,
            backend: effProvider,
            message: {
              source: { callId: rec.callId },
              isError: Boolean(isError),
              error: isError ? (toolErr || displayOutput || 'tool failed') : undefined,
              content: [{ type: 'text', text: displayOutput, isError: Boolean(isError) }],
            },
          });
          this._emitLive({
            type: 'tool_result',
            sessionId,
            turnId,
            backend: effProvider,
            model: turnModel,
            toolName: rec.toolName,
            output: sanitizeForLive(displayOutput),
            isError: Boolean(isError),
            error: isError ? (toolErr || displayOutput) : undefined,
            ...(Number.isFinite(Number(durationSeconds)) ? { durationSeconds: Number(durationSeconds) } : {}),
          });
        },
        onAssistantStep: ({ stepIndex, text, model: stepModel, usage, cacheKnown }) => {
          if (text) {
            emittedAnyAssistantText = true;
            if (!streamedTextSteps.has(stepIndex)) {
              this._emitLive({
                type: 'text_delta',
                sessionId,
                turnId,
                backend: effProvider,
                model: stepModel || turnModel,
                delta: text,
              });
            }
          }
          const normUsage = normalizeAgyUsage(usage, stepModel || turnModel);
          noteFirstInput(job, normUsage, cacheKnown);
          if (normUsage) emittedAnyUsage = true;
          if (text || normUsage) {
            this._emitSessionEvent(sessionId, 'assistant/message', {
              turn: turnNumber,
              step: stepIndex,
              model: stepModel || turnModel,
              provider: effProvider,
              usage: normUsage,
              message: {
                role: 'assistant',
                content: text ? [{ type: 'text', text }] : [],
              },
            });
          }
        },
      });

      turnState.finished = true;
      const durationSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(3));

      if (turnState.aborted) {
        this._emitLive({
          type: 'turn_aborted',
          sessionId,
          turnId,
          backend: effProvider,
          model: turnModel,
          effort: turnEffort,
          conversationId: session.conversationId,
          status: 'ABORTED',
          durationSeconds,
        });
        this._emitSessionEvent(sessionId, 'turn/end', {
          turn: turnNumber,
          turnId,
          backend: effProvider,
          reason: { kind: 'aborted', message: 'turn aborted by user or session reset' },
        });
        return;
      }

      const normFinalUsage = normalizeAgyUsage(result?.usage, result?.model || turnModel);
      const stepCtx = Number(result?.lastStepPromptTokens) || 0;
      if (stepCtx > 0) session.lastPromptTokens = stepCtx;
      session.lastCacheRatio = recentCacheRatio(normFinalUsage);
      finishInputSample(session, job, hadExistingConv);
      session.convTurns = (Number(session.convTurns) || 0) + 1;
      session.lastTurnEndedAt = Date.now();
      const needSeedFlush = Boolean(this.stateFile && !this._stateFileSeeded);
      this._saveState();

      if ((result?.response && !emittedAnyAssistantText) || (normFinalUsage && !emittedAnyUsage)) {
        this._emitSessionEvent(sessionId, 'assistant/message', {
          turn: turnNumber,
          step: 99,
          model: result?.model || turnModel,
          provider: effProvider,
          usage: !emittedAnyUsage ? normFinalUsage : undefined,
          message: {
            role: 'assistant',
            content: (result?.response && !emittedAnyAssistantText) ? [{ type: 'text', text: result.response }] : [],
          },
        });
      }
      if (needSeedFlush) {
        await this.flushStateAsync();
      }

      this._emitLive({
        type: 'turn_end',
        sessionId,
        turnId,
        backend: effProvider,
        isQuotaFallback,
        model: result?.model || turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: 'SUCCESS',
        durationSeconds,
        timings: result?.timings || undefined,
        response: result?.response || '',
        usage: normFinalUsage || undefined,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        turnId,
        backend: effProvider,
        isQuotaFallback,
        timings: result?.timings || null,
        reason: { kind: 'completed' },
      });
    } catch (error) {
      turnState.finished = true;
      const durationSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(3));
      const errMsg = error?.message || String(error);
      this._emitLive({
        type: 'turn_error',
        sessionId,
        turnId,
        backend: effProvider,
        isQuotaFallback,
        model: turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: 'ERROR',
        durationSeconds,
        error: errMsg,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        turnId,
        backend: effProvider,
        isQuotaFallback,
        reason: {
          kind: 'error',
          message: errMsg,
          error: { message: errMsg },
        },
      });
    }
}
