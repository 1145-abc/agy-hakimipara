/**
 * Antigravity CLI 回合槽位调度与常驻/单次子进程流式执行器 (src/agy/cli-turn-executor.js)
 *
 * 从 src/agy-client.js 拆出的独立执行器（绑定 AgyApiClient 实例上下文调用）。
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { TURN_CLOCK } from '../turn-performance.js';
import { isExternalChatBackendMode } from '../external-chat-backend.js';
import {
  AGY_ACCEPTED_EFFORT_OPTIONS,
  DEFAULT_AGY_MODEL,
  MODEL_HAS_EFFORT_SUFFIX_RE,
   extractToolArgs,
  finishInputSample,
  normalizeAgyToolName,
  normalizeAgyUsage,
  noteFirstInput,
  pickBestAvailableAgyModel,
  recentCacheRatio,
  resolveAgyBinary,
  validateSafeAgyBinaryPath,
  sanitizeForLive,
  startInputSample,
  summarizePromptForLivePreview,
} from './prompt-budget-and-preview.js';
import { buildAgyCliEnv } from './bot-home-isolation.js';

export async function executeCliTurnWithSlot(session, job, isRetryWithoutConversation = false) {
    if (!isRetryWithoutConversation) {
      const autoRot = this.checkAndRotateIfNeeded(session.sessionId);
      if (autoRot.rotated) {
        this.log(`[context-guard] 🧹 会话 ${this._resolveSessionKey(session.sessionId) || session.sessionId} 自动换新归档旧上下文 (${autoRot.reason})`);
      }
    }
    if (job.clock) {
      job.clock.selectAt ??= Date.now();
      if (isRetryWithoutConversation) job.clock.retryCount++;
    }
    const chosenBackend = await this._selectTurnBackend();
    if (job.clock) {
      job.clock.selectedAt ??= Date.now();
      job.clock.backend = chosenBackend;
    }
    if (session.activeTurn?.aborted) {
      if (job.clock) this.recordPerformance?.(job.clock, 'cancelled');
      session.activeTurn.finished = true;
      return;
    }
    if (session.lastBackend && session.lastBackend !== chosenBackend && session.conversationId) {
      this.log(`[agy-client] 会话 ${session.sessionId} 推理引擎从 ${session.lastBackend} 切换至 ${chosenBackend}，已重置会话绑定`);
      if (String(session.conversationId).startsWith('ext-')) {
        this._externalConvStore.delete(session.conversationId);
      }
      session.conversationId = null;
      session.conversationModel = null;
      this._closeWarmProcess(session.sessionId);
      this._saveState();
    }
    session.lastBackend = chosenBackend;

    if (isExternalChatBackendMode(chosenBackend)) {
      const isQuotaFallback = !isExternalChatBackendMode(this.backendMode);
      return this._runTurnViaExternalApi(session, job, chosenBackend, { isQuotaFallback });
    }
    if (chosenBackend === 'client-ls') {
      return this._runTurnViaClientLs(session, job);
    }

    const sessionId = session.sessionId;
    const turnNumber = isRetryWithoutConversation ? session.turnSeq : (session.turnSeq = (session.turnSeq || 0) + 1);
    const turnId = `t-${sessionId}-${turnNumber}-${Date.now().toString(36)}`;
    let turnModel = session.model || this.defaultModel;
    if (
      !this._modelsCache
      && !this._hasCustomSpawn
      && !this._hasCustomExecFile
      && (/^gemini-3\.8-flash/i.test(turnModel) || /^gemini-4-argon-(?:low|medium|high)$/i.test(turnModel))
    ) {
      try { await this.fetchAvailableModels({ force: false }); } catch {}
    }
    if (session.activeTurn?.aborted) {
      session.activeTurn.finished = true;
      return;
    }
    if (Array.isArray(this._modelsCache) && this._modelsCache.length > 0 && this._modelsProbed) {
      const compatModel = pickBestAvailableAgyModel(turnModel, this._modelsCache);
      if (compatModel && compatModel !== turnModel) {
        this.log(`[agy-client] 模型 "${turnModel}" 不在当前账号可用列表中，自动适配为 "${compatModel}"`);
        turnModel = compatModel;
        session.model = compatModel;
      }
    }
    const turnEffort = session.effort ?? this.defaultEffort;
    const startedAt = Date.now();
    const hadExistingConv = Boolean(session.conversationId);
    startInputSample(job, session, turnModel, startedAt);
    const promptPreview = summarizePromptForLivePreview(job.promptText, job.promptPreview);
    const usedConversationId = session.conversationId || null;
    if (job.clock) job.clock.fresh = !usedConversationId;

    const MAX_CLI_PROMPT_CHARS = 24000;
    const promptForCli = job.promptText.length > MAX_CLI_PROMPT_CHARS
      ? `${job.promptText.slice(0, MAX_CLI_PROMPT_CHARS)}\n\n[提示：上下文过长已截断，未读消息请调用 qq_get_unread_messages 读取]`
      : job.promptText;

    const cliArgs = [
      '--output-format', 'stream-json',
      '--model', turnModel,
    ];
    // 模型 ID 已携带强度后缀（如 -low/-medium/-high/-xhigh/-max）时不重复传 --effort，避免 agy.exe 冲突报错
    if (!MODEL_HAS_EFFORT_SUFFIX_RE.test(turnModel) && turnEffort && AGY_ACCEPTED_EFFORT_OPTIONS.includes(turnEffort)) {
      cliArgs.push('--effort', turnEffort);
    }
    if (usedConversationId) {
      cliArgs.push('--conversation', usedConversationId);
    }
    cliArgs.push(
      '--dangerously-skip-permissions',
      '--disable-slash-commands',
    );
    if (Number.isFinite(this.turnTimeoutMs) && this.turnTimeoutMs > 0) {
      const secs = Math.max(10, Math.ceil(this.turnTimeoutMs / 1000));
      cliArgs.push('--print-timeout', `${secs}s`);
    }
    // agy.exe 的 --print/-p 必须显式绑定值且不消费 stdin，使用 --print=<text> 传递多行提示词
    cliArgs.push(`--print=${promptForCli}`);

    const turnState = {
      turnNumber,
      turnId,
      child: null,
      aborted: false,
      finished: false,
      donePromise: session.activeTurn?.donePromise || null,
    };
    session.activeTurn = turnState;
    session.lastTurnId = turnId;

    if (!isRetryWithoutConversation) {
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
        conversationId: usedConversationId,
        promptPreview,
      });
    }

    const stepTextByIndex = new Map();
    const emittedAssistantSteps = new Set();
    const emittedToolCalls = new Map(); // stepIndex -> { callId, toolName }
    const emittedToolResults = new Set();
    let emittedAnyAssistantText = false;
    let emittedAnyUsage = false;
    let lastCliPromptTokens = 0;
    let finalResult = null;
    let stderrText = '';
    let spawnError = null;
    let timedOut = false;
    let thinkingGuardReason = '';
    let cliThinkingStartAt = 0;
    let cliThinkingChars = 0;
    let cliThinkingTimer = null;

    const resetCliThinkingGuard = () => {
      cliThinkingStartAt = 0;
      cliThinkingChars = 0;
      if (cliThinkingTimer) {
        clearTimeout(cliThinkingTimer);
        cliThinkingTimer = null;
      }
    };

    const tripCliThinkingGuard = () => {
      if (thinkingGuardReason) return;
      const elapsedSec = cliThinkingStartAt ? Number(((Date.now() - cliThinkingStartAt) / 1000).toFixed(1)) : 0;
      thinkingGuardReason = `单步思考超过防卡死上限（${cliThinkingChars} 字 / ${elapsedSec}s），已自动中止思考避免卡死`;
      if (cliThinkingTimer) {
        clearTimeout(cliThinkingTimer);
        cliThinkingTimer = null;
      }
      this.log(`[agy-client] 🛡️ ${thinkingGuardReason}`);
      turnState.abortThinkingGuard?.(thinkingGuardReason);
    };

    const maybeUpdateConversationId = (convId) => {
      if (typeof convId === 'string' && convId.trim()) {
        const cleanId = convId.trim();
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

    const emitToolCallForStep = (stepIndex, rawToolName, toolInfo) => {
      if (emittedToolCalls.has(stepIndex)) return emittedToolCalls.get(stepIndex);
      const normalizedToolName = normalizeAgyToolName(rawToolName, toolInfo);
      const callId = `${turnId}-s${stepIndex}`;
      const rawArgs = extractToolArgs(rawToolName, toolInfo);
      const record = { callId, toolName: normalizedToolName };
      emittedToolCalls.set(stepIndex, record);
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
      return record;
    };

    const handleNdjsonLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.event === 'init') {
        const convId = msg.conversation_id || msg.init?.conversation_id || null;
        maybeUpdateConversationId(convId);
        const initModel = msg.init?.model || turnModel;
        if (job.clock) job.clock.model = initModel;
        this._emitLive({
          type: 'init',
          sessionId,
          turnId,
          model: initModel,
          effort: turnEffort,
          conversationId: session.conversationId || convId,
        });
        return;
      }

      if (msg.event === 'step_update' && msg.step_update && typeof msg.step_update === 'object') {
        const su = msg.step_update;
        maybeUpdateConversationId(su.conversation_id || msg.conversation_id);
        const stepIndex = Number.isFinite(Number(su.step_index)) ? Number(su.step_index) : 0;
        const stepType = String(su.step_type || '');
        const state = String(su.state || '').toUpperCase();

        if (typeof su.thinking_delta === 'string' && su.thinking_delta.length > 0) {
          this._emitLive({
            type: 'thinking_delta',
            sessionId,
            turnId,
            model: turnModel,
            delta: su.thinking_delta,
          });
          if (!cliThinkingStartAt) {
            cliThinkingStartAt = Date.now();
            if (this.maxThinkingMs > 0) {
              cliThinkingTimer = setTimeout(tripCliThinkingGuard, this.maxThinkingMs);
              cliThinkingTimer.unref?.();
            }
          }
          cliThinkingChars += su.thinking_delta.length;
          if (
            (this.maxThinkingChars > 0 && cliThinkingChars >= this.maxThinkingChars)
            || (this.maxThinkingMs > 0 && (Date.now() - cliThinkingStartAt) >= this.maxThinkingMs)
          ) {
            tripCliThinkingGuard();
            return;
          }
        }

        if (!turnState.aborted && session.activeTurn === turnState && typeof su.text_delta === 'string' && su.text_delta.length > 0) {
          resetCliThinkingGuard();
          if (job.clock && su.text_delta.trim()) job.clock.textAt ??= Date.now();
          const prev = stepTextByIndex.get(stepIndex) || '';
          const nextFull = prev + su.text_delta;
          stepTextByIndex.set(stepIndex, nextFull);
          this._emitSessionEvent(sessionId, 'assistant/text_delta', {
            turn: turnNumber,
            step: stepIndex,
            delta: su.text_delta,
            fullText: nextFull,
          });
          this._emitLive({
            type: 'text_delta',
            sessionId,
            turnId,
            model: turnModel,
            delta: su.text_delta,
          });
        }

        if (stepType === 'tool') {
          if (job.clock) job.clock.tools = true;
          const rawToolName = String(su.tool_name || su.tool_info?.name || '');
          const toolInfo = su.tool_info && typeof su.tool_info === 'object' ? su.tool_info : {};
          const hasMcpParams = rawToolName !== 'call_mcp_tool'
            || Boolean(toolInfo.parameters && (toolInfo.parameters.ServerName || toolInfo.parameters.serverName || toolInfo.parameters.ToolName || toolInfo.parameters.toolName));

          if (state === 'ACTIVE') {
            resetCliThinkingGuard();
            if (rawToolName && hasMcpParams) {
              emitToolCallForStep(stepIndex, rawToolName, toolInfo);
            }
          } else if (state === 'DONE' || state === 'ERROR') {
            resetCliThinkingGuard();
            const callRec = emitToolCallForStep(stepIndex, rawToolName, toolInfo);
            if (!emittedToolResults.has(stepIndex)) {
              emittedToolResults.add(stepIndex);
              if (session.currentTool === callRec.toolName) {
                session.currentTool = null;
              }
              session.updatedAt = Date.now();
              const isError = state === 'ERROR' || Boolean(toolInfo.error);
              const errMessage = toolInfo.error
                ? (typeof toolInfo.error === 'string' ? toolInfo.error : String(toolInfo.error.message || toolInfo.error.type || 'tool error'))
                : '';
              const rawOutput = toolInfo.output !== undefined
                ? (typeof toolInfo.output === 'string' ? toolInfo.output : JSON.stringify(toolInfo.output))
                : '';
              const displayOutput = rawOutput || errMessage;

              this._emitSessionEvent(sessionId, 'tool/result', {
                turn: turnNumber,
                step: stepIndex,
                message: {
                  source: { callId: callRec.callId },
                  isError,
                  error: isError ? (errMessage || displayOutput || 'tool failed') : undefined,
                  content: [
                    {
                      type: 'text',
                      text: displayOutput,
                      isError,
                    },
                  ],
                },
              });
              this._emitLive({
                type: 'tool_result',
                sessionId,
                turnId,
                model: turnModel,
                toolName: callRec.toolName,
                output: sanitizeForLive(displayOutput),
                isError,
                error: isError ? (errMessage || displayOutput) : undefined,
                durationSeconds: Number.isFinite(Number(su.duration_seconds)) ? Number(su.duration_seconds) : undefined,
              });
            }
          }
          return;
        }

        if (stepType === 'agent_response' && state === 'DONE' && !emittedAssistantSteps.has(stepIndex)) {
          emittedAssistantSteps.add(stepIndex);
          const text = stepTextByIndex.get(stepIndex) || '';
          const normUsage = normalizeAgyUsage(su.usage, turnModel);
          noteFirstInput(job, normUsage, (su.usage?.cache_read_tokens ?? su.usage?.cacheReadTokens) != null);
          if (normUsage) {
            const stepCtx = (Number(normUsage.inputTokens) || 0) + (Number(normUsage.cacheReadTokens) || 0);
            if (stepCtx > 0) lastCliPromptTokens = stepCtx;
          }
          if (text || normUsage) {
            if (text) emittedAnyAssistantText = true;
            if (normUsage) emittedAnyUsage = true;
            this._emitSessionEvent(sessionId, 'assistant/message', {
              turn: turnNumber,
              step: stepIndex,
              model: turnModel,
              provider: 'antigravity',
              usage: normUsage,
              message: {
                role: 'assistant',
                content: text ? [{ type: 'text', text }] : [],
              },
            });
          }
        }
        return;
      }

      if (msg.event === 'result' && msg.result && typeof msg.result === 'object') {
        finalResult = msg.result;
        // Some CLI builds return the entire response only in the final frame.
        if (job.clock && !turnState.aborted && session.activeTurn === turnState
          && String(finalResult.status || 'SUCCESS').toUpperCase() === 'SUCCESS'
          && typeof finalResult.response === 'string' && finalResult.response.trim()) {
          job.clock.textAt ??= Date.now();
        }
        maybeUpdateConversationId(finalResult.conversation_id || msg.conversation_id);
      }
    };

    let turnDurationOverride = null;
    const exitCode = this.warmPoolEnabled
      ? await (async () => {
        let entry;
        try {
          entry = this._getOrSpawnWarmProcess(sessionId, { turnModel, turnEffort, usedConversationId });
        } catch (err) {
          spawnError = err;
          return -1;
        }
        entry.busy = true;
        entry.stderrRing.length = 0;
        turnState.child = entry.child;
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = null;
        }

        return new Promise((resolve) => {
          const idleTimeoutMs = (this.turnTimeoutMs >= 300_000 ? this.turnTimeoutMs + 45_000 : this.turnTimeoutMs) + 15_000;
          const maxWallMs = Math.max(idleTimeoutMs, 45 * 60_000);
          let settled = false;
          let idleTimer = null;

          const finishWarmTurn = (code, killBroken = false) => {
            if (settled) return;
            settled = true;
            if (idleTimer) clearTimeout(idleTimer);
            clearTimeout(absWallTimer);
            resetCliThinkingGuard();
            entry.lineListener = null;
            entry.closeListener = null;
            entry.busy = false;
            if (killBroken || entry.closed) {
              stderrText = entry.stderrRing.join('\n');
              this._closeWarmProcess(sessionId, { forceKill: true });
            } else {
              if (session.conversationId) entry.conversationId = session.conversationId;
              this._touchWarmIdleTimer(sessionId, entry);
              while (this._warmPool.size > this.maxWarmProcesses) {
                const oldestIdle = [...this._warmPool.entries()].find(([k, v]) => k !== sessionId && !v.busy);
                if (!oldestIdle) break;
                this._closeWarmProcess(oldestIdle[0]);
              }
            }
            resolve(code);
          };
          turnState.abortThinkingGuard = () => {
            finishWarmTurn(-1, true);
          };

          const resetIdleTimer = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
              timedOut = true;
              finishWarmTurn(-1, true);
            }, idleTimeoutMs);
            idleTimer.unref?.();
          };
          resetIdleTimer();
          const absWallTimer = setTimeout(() => {
            timedOut = true;
            finishWarmTurn(-1, true);
          }, maxWallMs);
          absWallTimer.unref?.();

          entry.lineListener = (line) => {
            resetIdleTimer();
            handleNdjsonLine(line);
            if (finalResult) {
              // 对常驻 stream-json 进程的累计 usage / duration_seconds 计算精确单轮差分（参考官方 headless.md 规范）
              if (finalResult.usage && typeof finalResult.usage === 'object') {
                const u = finalResult.usage;
                const curIn = Number(u.input_tokens ?? u.inputTokens ?? 0) || 0;
                const curOut = Number(u.output_tokens ?? u.outputTokens ?? 0) || 0;
                const curTh = Number(u.thinking_tokens ?? u.thinkingTokens ?? 0) || 0;
                const curCr = Number(u.cache_read_tokens ?? u.cacheReadTokens ?? 0) || 0;
                const curTot = Number(u.total_tokens ?? u.totalTokens ?? 0) || 0;
                finalResult = {
                  ...finalResult,
                  usage: {
                    input_tokens: Math.max(0, curIn - entry.prevCumUsage.input),
                    output_tokens: Math.max(0, curOut - entry.prevCumUsage.output),
                    thinking_tokens: Math.max(0, curTh - entry.prevCumUsage.thinking),
                    cache_read_tokens: Math.max(0, curCr - entry.prevCumUsage.cacheRead),
                    total_tokens: Math.max(0, curTot - entry.prevCumUsage.total),
                  },
                };
                entry.prevCumUsage = { input: curIn, output: curOut, thinking: curTh, cacheRead: curCr, total: curTot };
              }
              if (Number.isFinite(Number(finalResult.duration_seconds))) {
                const curDur = Number(finalResult.duration_seconds);
                turnDurationOverride = Math.max(0, Number((curDur - entry.prevCumDuration).toFixed(3)));
                entry.prevCumDuration = curDur;
              }
              const stCode = String(finalResult.status || 'SUCCESS').toUpperCase();
              const failedTurn = stCode !== 'SUCCESS';
              if (failedTurn) stderrText = entry.stderrRing.join('\n');
              finishWarmTurn(failedTurn ? 1 : 0, failedTurn);
            }
          };

          entry.closeListener = (code, err) => {
            if (err) spawnError = err;
            stderrText = entry.stderrRing.join('\n');
            if (entry.stdoutBuf.trim()) {
              const tail = entry.stdoutBuf;
              entry.stdoutBuf = '';
              handleNdjsonLine(tail);
            }
            finishWarmTurn(finalResult && String(finalResult.status || '').toUpperCase() === 'SUCCESS' ? 0 : (code || -1), true);
          };

          try {
            const payloadLine = JSON.stringify({ event: 'user', message: { content: promptForCli } }) + '\n';
            if (job.clock) job.clock.sentAt ??= Date.now();
            entry.child.stdin.write(payloadLine, 'utf8');
          } catch (writeErr) {
            spawnError = writeErr;
            finishWarmTurn(-1, true);
          }
        });
      })()
      : await new Promise((resolve) => {
        let child;
        try {
          const boundKey = this._resolveSessionKey(sessionId);
          const boundToken = this._resolveSessionToken(sessionId);
          const mcpProfile = this._resolveMcpProfile(sessionId);
          if (job.clock) job.clock.sentAt ??= Date.now();
          child = this._spawn(this.binaryPath, cliArgs, {
            cwd: this.workspaceDir,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            env: buildAgyCliEnv({ botAgyHome: this.botAgyHome, dataDir: this.dataDir, boundKey, boundToken, mcpProfile }),
          });
        } catch (error) {
          spawnError = error;
          resolve(-1);
          return;
        }

        turnState.child = child;
        turnState.abortThinkingGuard = () => {
          this._killProcess(child);
        };
        let stdoutBuf = '';

        const idleTimeoutMs = (this.turnTimeoutMs >= 300_000 ? this.turnTimeoutMs + 45_000 : this.turnTimeoutMs) + 15_000;
        const maxWallMs = Math.max(idleTimeoutMs, 45 * 60_000);
        let idleTimer = null;
        const resetIdleTimer = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            timedOut = true;
            this._killProcess(child);
          }, idleTimeoutMs);
          idleTimer.unref?.();
        };
        resetIdleTimer();
        const absWallTimer = setTimeout(() => {
          timedOut = true;
          this._killProcess(child);
        }, maxWallMs);
        absWallTimer.unref?.();

        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk) => {
          resetIdleTimer();
          stdoutBuf += chunk;
          let idx;
          while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
            const line = stdoutBuf.slice(0, idx);
            stdoutBuf = stdoutBuf.slice(idx + 1);
            handleNdjsonLine(line);
          }
        });

        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk) => {
          if (stderrText.length < 8192) stderrText += chunk;
        });

        child.stdin?.on('error', () => {
          // ignore EPIPE if child exits before consuming stdin
        });
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }

        let settled = false;
        const finish = (code) => {
          if (settled) return;
          settled = true;
          if (idleTimer) clearTimeout(idleTimer);
          clearTimeout(absWallTimer);
          resetCliThinkingGuard();
          if (stdoutBuf.trim()) {
            handleNdjsonLine(stdoutBuf);
            stdoutBuf = '';
          }
          resolve(code);
        };

        child.on('error', (error) => {
          spawnError = error;
          finish(-1);
        });
        child.on('close', (code) => {
          finish(typeof code === 'number' ? code : -1);
        });
      });

    const durationSeconds = turnDurationOverride !== null
      ? turnDurationOverride
      : (Number.isFinite(Number(finalResult?.duration_seconds))
        ? Number(finalResult.duration_seconds)
        : Number(((Date.now() - startedAt) / 1000).toFixed(3)));

    const resultStatus = String(finalResult?.status || '').toUpperCase();
    const resultErrorText = String(finalResult?.error?.message || finalResult?.error || stderrText.trim() || '');

    // If CLI rejected an unavailable/retired model (e.g., gemini-3.8-flash-* or tier-restricted model), probe real models & retry once.
    if (
      !isRetryWithoutConversation
      && !turnState.aborted
      && !timedOut
      && emittedToolCalls.size === 0
      && !emittedAnyAssistantText
      && (exitCode !== 0 || (resultStatus && resultStatus !== 'SUCCESS'))
      && /unknown model|invalid.*model|model.*not (?:found|available|supported)/i.test(resultErrorText)
    ) {
      try {
        const fetched = await this.fetchAvailableModels({ force: true });
        const nextModel = pickBestAvailableAgyModel(turnModel, fetched?.models || []);
        if (nextModel && nextModel !== turnModel) {
          this.log(`[agy-client] CLI 报告模型 "${turnModel}" 不可用，已自动切换为当前账号可用模型 "${nextModel}" 重试`);
          this.defaultModel = nextModel;
          session.model = nextModel;
          session.conversationId = null;
          this._closeWarmProcess(sessionId);
          this._saveState();
          return this._runTurnWithSlot(session, job, true);
        }
      } catch {}
    }
    if (
      !isRetryWithoutConversation
      && !turnState.aborted
      && !timedOut
      && usedConversationId
      && emittedToolCalls.size === 0
      && !emittedAnyAssistantText
      && (exitCode !== 0 || (resultStatus && resultStatus !== 'SUCCESS'))
      && /conversation.*not found|invalid conversation|unknown conversation/i.test(resultErrorText)
    ) {
      this.log(`[agy-client] 会话 ${sessionId} 的 conversationId (${usedConversationId}) 已失效，自动新建对话重试`);
      session.conversationId = null;
      this._closeWarmProcess(sessionId);
      this._saveState();
      return this._runTurnWithSlot(session, job, true);
    }

    if (job.clock && !turnState.aborted && !timedOut && !spawnError && exitCode === 0) {
      job.clock.completedAt = Date.now();
    }
    turnState.finished = true;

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
        backend: 'agy-cli',
        reason: { kind: 'aborted', message: 'turn aborted by user or session reset' },
      });
      return;
    }

    const resultResponse = typeof finalResult?.response === 'string' ? finalResult.response : '';
    const normFinalUsage = normalizeAgyUsage(finalResult?.usage, turnModel);

    // Emit assistant/message from final result if not already emitted at step level (prevents duplicate text/usage)
    if ((resultResponse && !emittedAnyAssistantText) || (normFinalUsage && !emittedAnyUsage)) {
      const content = (resultResponse && !emittedAnyAssistantText)
        ? [{ type: 'text', text: resultResponse }]
        : [];
      const finalStep = Math.max(1, emittedAssistantSteps.size + emittedToolCalls.size + 1);
      this._emitSessionEvent(sessionId, 'assistant/message', {
        turn: turnNumber,
        step: finalStep,
        model: turnModel,
        provider: 'antigravity',
        usage: !emittedAnyUsage ? normFinalUsage : undefined,
        message: {
          role: 'assistant',
          content,
        },
      });
    }

    const succeeded = !spawnError && !timedOut && !thinkingGuardReason && exitCode === 0 && (!resultStatus || resultStatus === 'SUCCESS');

    if (succeeded) {
      const finalCtx = lastCliPromptTokens
        || ((Number(normFinalUsage?.inputTokens) || 0) + (Number(normFinalUsage?.cacheReadTokens) || 0));
      if (finalCtx > 0) session.lastPromptTokens = finalCtx;
      session.lastCacheRatio = recentCacheRatio(normFinalUsage);
      finishInputSample(session, job, hadExistingConv);
      session.convTurns = (Number(session.convTurns) || 0) + 1;
      session.lastTurnEndedAt = Date.now();
      const needSeedFlush = Boolean(this.stateFile && !this._stateFileSeeded);
      this._saveState();
      if (needSeedFlush) {
        await this.flushStateAsync();
      }
      this._emitLive({
        type: 'turn_end',
        sessionId,
        turnId,
        model: turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: resultStatus || 'SUCCESS',
        durationSeconds,
        response: resultResponse || [...stepTextByIndex.values()].join(''),
        usage: normFinalUsage || undefined,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        turnId,
        backend: 'agy-cli',
        reason: { kind: 'completed' },
      });
    } else {
      const errMsg = thinkingGuardReason
        ? thinkingGuardReason
        : spawnError
          ? `agy 启动失败: ${spawnError.message}`
          : timedOut
            ? `agy 回合超时 (${Math.ceil(this.turnTimeoutMs / 1000)}s)`
            : (resultErrorText || `agy 进程异常退出 (exit=${exitCode}, status=${resultStatus || 'ERROR'})`);
      const fbFromCli = !thinkingGuardReason && !timedOut
        ? this._canSeamlessFallbackToExternal(errMsg, {
            emittedToolCallsCount: emittedToolCalls.size,
            emittedAnyAssistantText: emittedAnyAssistantText || Boolean(resultResponse),
            aborted: turnState.aborted,
          })
        : '';
      if (fbFromCli) {
        this._tripQuotaFallbackCircuit(errMsg);
        session.conversationId = null;
        session.conversationModel = null;
        session.convTurns = 0;
        session.lastPromptTokens = 0;
        session.lastBackend = fbFromCli;
        this._closeWarmProcess(sessionId);
        this._saveState();
        this.log(`[agy-client] ⚡ Antigravity (agy-cli) 配额耗尽/限流 (${errMsg.slice(0, 120)})，本轮自动切换至 ${fbFromCli} 继续回复`);
        return this._runTurnViaExternalApi(session, job, fbFromCli, {
          isQuotaFallback: true,
          fallbackReason: errMsg.slice(0, 180),
          reuseTurn: { turnNumber, turnId, startedAt, fromBackend: 'agy-cli' },
        });
      }
      this._tripCircuitIfMatched(errMsg);
      this._emitLive({
        type: 'turn_error',
        sessionId,
        turnId,
        model: turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: thinkingGuardReason ? 'THINKING_GUARD' : (resultStatus || (timedOut ? 'TIMEOUT' : 'ERROR')),
        durationSeconds,
        error: errMsg,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        turnId,
        backend: 'agy-cli',
        reason: {
          kind: 'error',
          message: errMsg,
          thinkingGuardTripped: Boolean(thinkingGuardReason),
          error: { message: errMsg, thinkingGuardTripped: Boolean(thinkingGuardReason) },
        },
      });
    }
}

/**
 * 纯无桌面端 / agy-cli 模式下单轮执行 `agy --print`（供长期记忆画像整理、AI Sleep 与好感评估使用）。
 */
export async function executeAgyCliPrintTurn({
  binaryPath = '',
  dataDir = '',
  workspaceDir = '',
  botAgyHome = '',
  model = DEFAULT_AGY_MODEL,
  effort = 'low',
  promptText = '',
  timeoutMs = 45_000,
  turnState = null,
  onConversationId = null,
  onTextDelta = null,
  spawnImpl = nodeSpawn,
} = {}) {
  const rawCandidate = resolveAgyBinary(binaryPath, { dataDir });
  const checkRes = validateSafeAgyBinaryPath(rawCandidate, { checkExists: false });
  const resolvedBin = checkRes.ok ? checkRes.value : '';
  if (!resolvedBin) {
    throw new Error(checkRes.error || '未找到可用的 agy CLI 可执行文件');
  }
  const startedAt = Date.now();
  const turnModel = String(model || DEFAULT_AGY_MODEL).trim() || DEFAULT_AGY_MODEL;
  const safeTimeout = Math.min(3_600_000, Math.max(10_000, Number(timeoutMs) || 45_000));
  const secs = Math.max(10, Math.ceil(safeTimeout / 1000));
  const cliArgs = [
    '--output-format', 'stream-json',
    '--model', turnModel,
  ];
  if (!MODEL_HAS_EFFORT_SUFFIX_RE.test(turnModel) && effort && AGY_ACCEPTED_EFFORT_OPTIONS.includes(effort)) {
    cliArgs.push('--effort', effort);
  }
  cliArgs.push(
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
    '--print-timeout', `${secs}s`,
    `--print=${String(promptText || '')}`,
  );

  if (turnState?.aborted) {
    return { response: '', conversationId: '', aborted: true, timings: { totalMs: 0, backend: 'agy-cli' } };
  }

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(resolvedBin, cliArgs, {
        cwd: workspaceDir || process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: buildAgyCliEnv({ botAgyHome, dataDir, baseEnv: process.env }),
      });
    } catch (err) {
      reject(err);
      return;
    }

    let stdoutBuf = '';
    let stderrText = '';
    const plainLines = [];
    const stepTextByIndex = new Map();
    let finalResult = null;
    let conversationId = '';
    let lastNotifiedConvId = '';
    let settled = false;

    const killChild = () => {
      try { child.kill('SIGTERM'); } catch {}
    };

    if (turnState && typeof turnState === 'object') {
      turnState.child = child;
      turnState.cancelClientLs = () => {
        turnState.aborted = true;
        killChild();
      };
      if (turnState.aborted) {
        killChild();
      }
    }

    const notifyConvId = (cid) => {
      const clean = String(cid || '').trim();
      if (!clean) return;
      conversationId = clean;
      if (clean !== lastNotifiedConvId) {
        lastNotifiedConvId = clean;
        if (typeof onConversationId === 'function') {
          try { onConversationId(clean); } catch {}
        }
      }
    };

    const timer = setTimeout(() => {
      killChild();
      if (!settled) {
        settled = true;
        reject(new Error(`agy --print 单轮执行超时 (${secs}s)`));
      }
    }, safeTimeout + 5000);
    timer.unref?.();

    const handleLine = (rawLine) => {
      const line = String(rawLine || '').trim();
      if (!line) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        plainLines.push(line);
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.conversation_id) notifyConvId(msg.conversation_id);
      if (msg.event === 'init' && msg.init?.conversation_id) {
        notifyConvId(msg.init.conversation_id);
      } else if (msg.event === 'step_update' && msg.step_update && typeof msg.step_update === 'object') {
        const su = msg.step_update;
        if (su.conversation_id) notifyConvId(su.conversation_id);
        const idx = Number.isFinite(Number(su.step_index)) ? Number(su.step_index) : 0;
        if (typeof su.text_delta === 'string' && su.text_delta) {
          const nextStep = (stepTextByIndex.get(idx) || '') + su.text_delta;
          stepTextByIndex.set(idx, nextStep);
          if (typeof onTextDelta === 'function' && !turnState?.aborted) {
            const fullText = [...stepTextByIndex.entries()]
              .sort((a, b) => a[0] - b[0])
              .map((x) => x[1])
              .join('');
            try { onTextDelta(su.text_delta, nextStep, fullText); } catch {}
          }
        }
      } else if (msg.event === 'result' && msg.result && typeof msg.result === 'object') {
        finalResult = msg.result;
        if (finalResult.conversation_id) notifyConvId(finalResult.conversation_id);
      } else if (typeof msg.response === 'string') {
        finalResult = { ...(finalResult || {}), response: msg.response, status: msg.status || 'SUCCESS' };
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdoutBuf += chunk;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        handleLine(line);
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      if (stderrText.length < 4096) stderrText += chunk;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (turnState?.aborted) {
        resolve({ response: '', conversationId, aborted: true, timings: { totalMs: Date.now() - startedAt, backend: 'agy-cli' } });
        return;
      }
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      if (settled) return;
      settled = true;

      if (turnState?.aborted) {
        resolve({ response: '', conversationId, aborted: true, timings: { totalMs: Date.now() - startedAt, backend: 'agy-cli' } });
        return;
      }

      if (finalResult && String(finalResult.status || '').toUpperCase() === 'ERROR') {
        const errMsg = String(finalResult.error?.message || finalResult.error || stderrText || 'agy --print 执行错误').trim();
        reject(new Error(errMsg.slice(0, 200)));
        return;
      }

      const stepJoined = [...stepTextByIndex.entries()]
        .sort((a, b) => a[0] - b[0])
        .map((x) => x[1])
        .join('')
        .trim();
      const response = String(finalResult?.response || stepJoined || plainLines.join('\n') || '').trim();
      if (!response && code !== 0) {
        reject(new Error((stderrText || `agy CLI 退出码 ${code}`).trim().slice(0, 200)));
        return;
      }
      resolve({ response, conversationId, aborted: false, timings: { totalMs: Date.now() - startedAt, backend: 'agy-cli' } });
    });
  });
}
