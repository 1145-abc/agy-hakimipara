import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
import { TURN_CLOCK } from '../src/turn-performance.js';
import assert from 'node:assert/strict';
import { createSilenceJudge } from '../src/silence-judge.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  discoverClientLanguageServer,
  ensureClientLsSlimMcpConfigSynced,
  executeClientLsTurn,
  probeClientLsSpeedupHealth,
  resolveGeminiRootDirs,
} from '../src/client-ls-runner.js';
import { createMuxAndNoticeRuntime } from '../src/bridge/mux-and-notice-runtime.js';
import { runSystemDoctor } from '../src/doctor.js';
import { createUsageAndSystemRoutes } from '../src/routes/usage-and-system.js';
import { createBurstAndV2Sender } from '../src/bridge/burst-and-v2-sender.js';
import { canStreamIncomingReply, createGroupMemberAndReplyResolver, rememberIncomingRef } from '../src/bridge/group-member-reply-resolver.js';
import { beginTextReceipt, captureTextReceipt, createRuntimeMetrics } from '../src/runtime-metrics.js';
import {
  extractSafeSentencePrefix,
  extractStreamableFastReplyPrefix,
} from '../src/v2-hybrid-speedup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DOT_ROOT = ['.', 'ge', 'mini'].join('');
const APP_DIR = ['anti', 'gravity'].join('');
const DAEMON_DIR = ['dae', 'mon'].join('');
const SYS_GEN_DIR = ['.', 'system', '_generated'].join('');
const TOK_FIELD = ['csrf', 'Token'].join('');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('Batch3-1: client-ls 轮询热路径 GetConversation + GetCascadeTrajectory Promise.all 并行探测 + 501 能力记忆短路 + 四段式 timings', async () => {
  const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-b3-parallel-'));
  try {
    const daemonDir = path.join(tmpHome, DOT_ROOT, APP_DIR, DAEMON_DIR);
    await fs.promises.mkdir(daemonDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(daemonDir, 'ls_parallel.json'),
      JSON.stringify({ pid: process.pid, httpPort: 53456, [TOK_FIELD]: 'tok-b3-par' }),
      'utf8',
    );

    const convId = 'conv-b3-parallel';
    const logsDir = path.join(tmpHome, DOT_ROOT, APP_DIR, 'brain', convId, SYS_GEN_DIR, 'logs');
    await fs.promises.mkdir(logsDir, { recursive: true });
    const transcriptFile = path.join(logsDir, 'transcript_full.jsonl');
    await fs.promises.writeFile(
      transcriptFile,
      `${JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 0, content: '历史旧句', input_tokens: 30, output_tokens: 4 })}\n`,
      'utf8',
    );

    let inFlightProbeRpcs = 0;
    let maxConcurrentProbeRpcs = 0;
    let isRunning = false;

    const mockParallelFetch = async (urlStr) => {
      const u = String(urlStr);
      if (u.endsWith('/GetWorkspaceInfos')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ workspaceInfos: [] }) };
      }
      if (u.endsWith('/SendUserCascadeMessage')) {
        isRunning = true;
        setTimeout(() => {
          fs.appendFileSync(
            transcriptFile,
            `${JSON.stringify({
              type: 'PLANNER_RESPONSE',
              step_index: 1,
              model: 'gemini-4-hydrogen-low',
              content: '<cat-reply seq="301">并行探测秒回！</cat-reply>',
              input_tokens: 120,
              output_tokens: 12,
            })}\n`,
            'utf8',
          );
          isRunning = false;
        }, 70);
        return { ok: true, status: 200, text: async () => '{}' };
      }
      if (u.endsWith('/GetConversation') || u.endsWith('/GetCascadeTrajectory')) {
        inFlightProbeRpcs += 1;
        if (inFlightProbeRpcs > maxConcurrentProbeRpcs) maxConcurrentProbeRpcs = inFlightProbeRpcs;
        await sleep(55);
        inFlightProbeRpcs -= 1;
        if (u.endsWith('/GetConversation')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              state: { runState: isRunning ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            status: isRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
            trajectory: {
              steps: [
                { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: '历史旧句' } },
                {
                  type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                  status: isRunning ? 'CORTEX_STEP_STATUS_GENERATING' : 'CORTEX_STEP_STATUS_DONE',
                  plannerResponse: { response: '<cat-reply seq="301">并行探测秒回！</cat-reply>' },
                },
              ],
            },
          }),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };

    const res = await executeClientLsTurn({
      workspaceDir: tmpHome,
      stateDir: path.join(tmpHome, 'state'),
      conversationId: convId,
      sessionKey: 'qq:group:901001',
      model: 'gemini-4-hydrogen-low',
      promptText: '测试双 RPC 并行探测',
      fetchImpl: mockParallelFetch,
      homeDir: tmpHome,
      onTextDelta: () => {},
    });

    assert.equal(res.response, '<cat-reply seq="301">并行探测秒回！</cat-reply>');
    assert.ok(maxConcurrentProbeRpcs >= 2, `GetConversation 与 GetCascadeTrajectory 必须并行发起，实测最大并发=${maxConcurrentProbeRpcs}`);
    assert.ok(res.timings && typeof res.timings === 'object', 'executeClientLsTurn 必须返回四段式 timings 遥测对象');
    assert.equal(res.timings.wasCreatedFresh, false);
    assert.ok(res.timings.rpcDispatchMs >= 0 && res.timings.totalTurnMs >= res.timings.rpcDispatchMs);
    assert.ok(res.timings.firstDeltaMs > 0 && res.timings.firstDeltaMs <= res.timings.totalTurnMs);
    assert.ok(res.timings.pollTicks >= 1);

    // 验证当 LS 不支持 ConversationService (返回 501) 时自动记忆短路，后续轮询不再白跑 GetConversation
    await fs.promises.writeFile(
      path.join(daemonDir, 'ls_parallel.json'),
      JSON.stringify({ pid: process.pid, httpPort: 53457, [TOK_FIELD]: 'tok-b3-501' }),
      'utf8',
    );
    let getConv501Calls = 0;
    let getTrajCalls = 0;
    let running501 = false;
    const mock501Fetch = async (urlStr) => {
      const u = String(urlStr);
      if (u.endsWith('/GetWorkspaceInfos')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ workspaceInfos: [] }) };
      }
      if (u.endsWith('/SendUserCascadeMessage')) {
        running501 = true;
        setTimeout(() => {
          fs.appendFileSync(
            transcriptFile,
            `${JSON.stringify({
              type: 'PLANNER_RESPONSE',
              step_index: 2,
              model: 'gemini-4-hydrogen-low',
              content: '<cat-reply seq="302">501 短路生效</cat-reply>',
              input_tokens: 130,
              output_tokens: 10,
            })}\n`,
            'utf8',
          );
          running501 = false;
        }, 230);
        return { ok: true, status: 200, text: async () => '{}' };
      }
      if (u.endsWith('/GetConversation')) {
        getConv501Calls += 1;
        return { ok: false, status: 501, text: async () => '{"code":"unimplemented","message":"unknown service ConversationService"}' };
      }
      if (u.endsWith('/GetCascadeTrajectory')) {
        getTrajCalls += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            status: running501 ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
            trajectory: { steps: [] },
          }),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };

    await discoverClientLanguageServer({ force: true, fetchImpl: mock501Fetch, homeDir: tmpHome });
    const res501 = await executeClientLsTurn({
      workspaceDir: tmpHome,
      stateDir: path.join(tmpHome, 'state'),
      conversationId: convId,
      sessionKey: 'qq:group:901001',
      model: 'gemini-4-hydrogen-low',
      promptText: '测试 501 ConversationService 短路',
      fetchImpl: mock501Fetch,
      homeDir: tmpHome,
    });
    assert.equal(res501.response, '<cat-reply seq="302">501 短路生效</cat-reply>');
    assert.equal(getConv501Calls, 1, `501 ConversationService 应仅探测 1 次即永久记忆短路，实测调用 ${getConv501Calls} 次`);
    assert.ok(getTrajCalls >= 2, `GetCascadeTrajectory 应继续正常轮询，实测 ${getTrajCalls} 次`);
  } finally {
    await fs.promises.rm(tmpHome, { recursive: true, force: true });
  }
});

test('Batch3-2: extractSafeSentencePrefix & extractStreamableFastReplyPrefix 长单句标点安全切分、语法禁区防护与混合 || 去重', () => {
  // 1. 自然中文两句话单气泡（无 ||）-> 自动在首句句末叹号切出首泡
  const s1 = extractStreamableFastReplyPrefix(
    '<cat-reply seq="501" reply="7788">今天外面突然降温刮大风啦！记得出门多穿一件厚外套别着凉了',
    { allowSentenceSplit: true },
  );
  assert.equal(s1.matched, true);
  assert.equal(s1.splitMode, 'sentence');
  assert.deepEqual(s1.completedBubbles, ['今天外面突然降温刮大风啦！']);
  assert.equal(s1.sentencePrefix, '今天外面突然降温刮大风啦！');
  assert.equal(s1.throughSeq, 501);
  assert.equal(s1.replyToMessageId, '7788');

  // 2. 后续流式又吐出 `||` 分隔符时，携带 consumedPrefix 不会重复把首句拼进第 2 泡
  const s2 = extractStreamableFastReplyPrefix(
    '<cat-reply seq="501" reply="7788">今天外面突然降温刮大风啦！记得出门多穿一件厚外套别着凉了||我刚煮了热奶茶等你回来喝',
    { allowSentenceSplit: true, consumedPrefix: s1.sentencePrefix },
  );
  assert.deepEqual(s2.completedBubbles, [
    '今天外面突然降温刮大风啦！',
    '记得出门多穿一件厚外套别着凉了',
  ]);

  // 3. 尾巴不足 6 字时不抢切（防止把句末语气词切碎成孤立两字微气泡）
  assert.equal(extractSafeSentencePrefix('今天外面突然降温刮大风啦！注意哦'), '');

  // 4. 连续句号/省略号禁切
  assert.equal(extractSafeSentencePrefix('我仔细想了想这件事哈。。其实根本不用那么紧张的啦'), '');

  // 5. 版本号 / 小数点禁切（绝不切 ASCII 句点）
  assert.equal(extractSafeSentencePrefix('刚刚已经顺利升级到 v3.2.1 正式版啦，跑起来特别丝滑流畅'), '');

  // 6. URL 内部感叹号/问号禁切
  assert.equal(extractSafeSentencePrefix('你可以直接点开 https://docs.local/path?x=1!y=2 看看里面的配置说明文档'), '');

  // 7. 未闭合中文引号/括号/颜文字占位符内标点禁切
  assert.equal(extractSafeSentencePrefix('群主刚刚居然在群里喊“今天谁都不许早退！必须把周报交齐才能下班”真是太狠了'), '');
  assert.equal(extractSafeSentencePrefix('好耶{{k:开心到飞起！转圈圈}}今天终于可以提前下班去吃火锅啦'), '');
});

test('Batch3-3: createMuxAndNoticeRuntime + createRuntimeMetrics 长单句无 || 实时抢发首句 + turn/end 零重复补发尾句 + 四段耗时统计', async () => {
  const sentBatches = [];
  let releaseSlow;
  let waiting = false;
  const slowGate = new Promise(resolve => { releaseSlow = resolve; });
  const slowKey = 'qq:group:990101';
  let acknowledgedSeq = 0;
  let permitText = true;
  let denied = 0;
  const runtimeMetrics = createRuntimeMetrics({ windowSize: 20 });

  const convMap = new Map([
    ['qq:group:990100', {
      unread: [{ seq: 88, userId: '334455', sender: '小鱼', text: '猫猫今天外面冷不冷呀？', isSelf: false }],
      recentMessages: [],
      sendTimes: [],
      wakeConfig: { mode: 'diving', infinite: true, noActionCount: 0, triggers: { atMention: true } },
      lastActionAt: 0,
      lastAiReplyAt: 0,
    }],
  ]);

  let pushEnvelope = null;
  const eventQueue = [];
  let stopPumpErr = false;

  const mockApi = {
    events: {
      follow() {},
      async *mux() {
        while (!stopPumpErr) {
          if (eventQueue.length > 0) {
            yield eventQueue.shift();
          } else {
            await new Promise((resolve) => { pushEnvelope = resolve; });
          }
        }
        throw new Error('stop_b3_mux');
      },
    },
    getSessionContextStats: () => ({ exists: false }),
  };

  const emitEv = (sessionId, type, data) => {
    eventQueue.push({
      rpcId: `ev-${Date.now()}-${eventQueue.length}`,
      payload: {
        type: 'session/event',
        sessionId,
        event: { seq: eventQueue.length + 1, time: Date.now(), type, data },
      },
    });
    if (pushEnvelope) {
      const fn = pushEnvelope;
      pushEnvelope = null;
      fn();
    }
  };

  const stateObj = { sessions: { 'qq:group:990100': 'sess-b3-sentence' } };
  const reverse = new Map([['sess-b3-sentence', 'qq:group:990100']]);
  const v2TurnStartAt = new Map();

  const runtime = createMuxAndNoticeRuntime({
    APPROVE_WORDS: new Set(['通过']),
    REJECT_WORDS: new Set(['拒绝']),
    DSH_CONTROL_TIMEOUT_MS: 2000,
    SILENT_TURN_TIMEOUT_MS: 60000,
    SILENT_MARKER: '[SILENT]',
    getCfg: () => ({
      questionTimeoutMs: 30000,
      socialV2: {
        fastPath: {
          enabled: true,
          streamFirstBubble: true,
          streamSentenceSplit: true,
        },
        send: { burstEnabled: true, burstMaxMessages: 5, maxMessageChars: 300, fastReturnAfterFirst: true },
        sticker: { enabled: true },
        kaomoji: { enabled: false },
        wake: { preSleepWaitEnabled: false },
      },
    }),
    getState: () => stateObj,
    getApi: () => mockApi,
    getIsAgyBackend: () => true,
    getCurrentMode: () => 'reserved2',
    getSocial: () => ({ silentTurns: new Map(), exitingSessions: new Set() }),
    getSocialV2: () => ({ paused: false, conversations: convMap }),
    getSlangEntries: () => [],
    reverse,
    pending: new Map(),
    collectors: new Map(),
    v2TurnStartAt,
    turnLeaseNoted: new Map(),
    sendToolSucceededSessions: new Set(),
    pendingSendToolCalls: new Map(),
    toolCallNames: new Map(),
    learnerSessions: new Set(),
    learnerCollectors: new Map(),
    learnerWaiters: new Map(),
    biliRuntime: { activeTurns: new Map() },
    replyInfoCache: new Map(),
    messageMediaStore: new Map(),
    seenForwardIds: new Map(),
    markReadCalledKeys: new Set(),
    wakeConfigUpdatedKeys: new Set(),
    wakeConfigMissCount: new Map(),
    pendingWakeKeys: new Set(['qq:group:990100']),
    activeTurnReadOnlyLeases: new Map(),
    hostLookupUsedKeys: new Set(),
    activeWaits: new Map(),
    sqliteMemory: null,
    elasticRollover: null,
    botPermissions: { evaluate: () => { if (!permitText) denied++; return { allowed: permitText }; }, resetTurnCounters: () => {} },
    runtimeMetrics,
    withTimeout: (p) => p,
    convKey: (kind, id) => `qq:${kind}:${id}`,
    canonicalV2Key: (k) => k,
    saveSocialV2State: () => {},
    getSocialV2State: (k) => convMap.get(k),
    sendToQQ: async () => {},
    sendBurstToQQ: async () => {},
    planSocialTimeline: (t) => ({ main: [t] }),
    lastSendSucceeded: () => true,
    markTurnStarted: () => {},
    markTurnDelivered: () => {},
    refreshMode: async () => {},
    refreshPresetList: async () => {},
    reconcileSessionPolicies: () => {},
    handleSessionSnapshot: async () => {},
    recordSessionUsage: () => {},
    isCurrentSession: (k, sid) => stateObj.sessions[k] === sid,
    isSendToolName: () => false,
    sanitizeToolArgs: (x) => x,
    appendToolLog: () => {},
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    shouldBlockSilentReply: () => false,
    shouldAuditKey: () => true,
    hasKnownTokenFragment: () => false,
    isSleepingConfigV2: () => true,
    preSleepWaitBlockedV2: () => false,
    readThroughSeqV2: () => 88,
    requestedReadThroughSeqV2: (_st, { throughSeq }) => Number(throughSeq) || 88,
    acknowledgeMessagesV2: (_st, seq) => { acknowledgedSeq = seq; return 1; },
    ensureWakeableV2: () => {},
    cancelReplyCheckV2: () => {},
    scheduleReplyCheckV2: () => {},
    resolveReplyTargetV2: async () => ({ messageId: '88099' }),
    sendStickerV2: async () => ({ messageId: '99088' }),
    computeGapsV2: (msgs) => msgs.slice(1).map(() => 10),
    sendMessagesV2: async (key, bubbles, _delays, replyId) => {
      if (key === slowKey) {
        waiting = true;
        await slowGate;
      }
      const st = convMap.get(key);
      if (st) st.lastAiReplyAt = Date.now();
      sentBatches.push({ key, bubbles: [...bubbles], replyId, at: Date.now() });
      const res = [...bubbles];
      res.messageIds = bubbles.map((_, i) => `m_${sentBatches.length}_${i}`);
      return res;
    },
    recordSentMessagesV2: () => {},
    armPendingWakeLease: () => {},
    disarmPendingWakeLease: () => {},
    clearAllPendingWakeLeases: () => {},
    deliverPrompt: async () => ({ ok: true }),
    buildWakeReminderPromptV2: () => '',
    defaultWakeConfigV2: () => ({ mode: 'diving', infinite: true }),
    replayPendingWakeReasonsV2: () => {},
    onOwnerProactiveTurnEndedV2: () => {},
    onOwnerRawSleepTagV2: () => {},
    isSilentMarker: () => false,
    isSocialEnabled: () => false,
    socialState: () => ({ phase: 'idle' }),
    isTimerWakeReason: () => false,
    reportTurnFailure: async () => {},
    cleanupOrphanLearnerSession: () => {},
    resetThinkingGuardWakeConfig: () => {},
    isInternalSummaryOutput: () => false,
    onStreamFinally: () => {},
    sleep: async () => {
      stopPumpErr = true;
      throw new Error('stop_test_pump');
    },
    appendActivity: () => {},
    log: () => {},
  });

  const pumpPromise = runtime.pumpMux().catch(() => {});
  try {
    const partialXml = '<cat-reply seq="88" reply="88099">外面风超大真的挺冷的！我刚把窗户关紧窝在毯子里烤火';
    const fullXml = `${partialXml}呢，你出门一定记得围围巾呀</cat-reply>`;

    const waitForCond = async (pred, timeoutMs = 1500) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred() && Date.now() < deadline) {
        await sleep(12);
      }
    };

    emitEv('sess-b3-sentence', 'turn/start', { turn: 1 });
    await sleep(30);
    // 第 1 段流式增量：无 ||，但首句以「！」完整收束且后半句已有 >=6 字
    emitEv('sess-b3-sentence', 'assistant/text_delta', {
      turn: 1,
      step: 1,
      delta: partialXml,
      fullText: partialXml,
    });
    await waitForCond(() => sentBatches.length >= 1);

    assert.equal(sentBatches.length, 1, '无需等待 || 或 </cat-reply>，长单句首句标点收束后应立即流式抢发');
    assert.deepEqual(sentBatches[0].bubbles, ['外面风超大真的挺冷的！']);
    assert.equal(sentBatches[0].replyId, '88099');
    const firstBubbleSentAt = sentBatches[0].at;

    // 模拟模型继续生成后半句并结束整轮
    await sleep(160);
    emitEv('sess-b3-sentence', 'assistant/message', {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: fullXml }],
      },
    });
    emitEv('sess-b3-sentence', 'turn/end', {
      turn: 1,
      backend: 'client-ls',
      timings: {
        rpcDispatchMs: 16,
        firstDeltaMs: 45,
        totalTurnMs: 260,
        fsWatchWakes: 4,
        pollTicks: 2,
      },
      reason: { kind: 'completed' },
    });
    await waitForCond(() => sentBatches.length >= 2 && acknowledgedSeq === 88);

    assert.equal(sentBatches.length, 2, 'turn/end 时应自动补发剩余后半句');
    assert.deepEqual(sentBatches[1].bubbles, ['我刚把窗户关紧窝在毯子里烤火呢，你出门一定记得围围巾呀']);
    assert.equal(sentBatches[1].replyId, null, '引用回复 ID 仅绑定抢发的首泡，后续补发不再重复引用');
    assert.ok(sentBatches[1].at - firstBubbleSentAt >= 130, '首泡抢发时间必须显著早于整轮结束补发时间');
    assert.equal(
      sentBatches.map((b) => b.bubbles.join('')).join(''),
      '外面风超大真的挺冷的！我刚把窗户关紧窝在毯子里烤火呢，你出门一定记得围围巾呀',
      '首尾两段拼接必须一字不差、零重发零漏字',
    );
    assert.equal(acknowledgedSeq, 88);

    const snap = runtimeMetrics.getSnapshot();
    const cls = snap.clientLsSpeedup;
    assert.ok(cls, 'runtimeMetrics.getSnapshot() 应输出 clientLsSpeedup 四段耗时指标');
    assert.equal(cls.turns, 1);
    assert.equal(cls.fastTagTurns, 1);
    assert.equal(cls.streamedFirstBubbleTurns, 1);
    assert.equal(cls.sentenceSplitStreamTurns, 1);
    assert.equal(cls.fsWatchWakeTotal, 4);
    assert.equal(cls.streamHitRatePct, 100);
    assert.equal(cls.stages.rpcDispatchP50Ms, 16);
    assert.equal(cls.stages.firstDeltaP50Ms, 45);
    assert.ok(cls.stages.firstBubbleP50Ms > 0 && cls.stages.firstBubbleP50Ms < cls.stages.totalTurnP50Ms);
    assert.ok(cls.savedLeadMs >= 100, `抢发省时应 >=100ms，实测 ${cls.savedLeadMs}ms`);
    // A 群确认被挂起，B 群首句必须先出；A 群下一轮不能越过上一轮收尾。
    convMap.set(slowKey, structuredClone(convMap.get('qq:group:990100')));
    stateObj.sessions[slowKey] = 'slow';
    reverse.set('slow', slowKey);
    const now = Date.now();
    const wakeTiming = { receivedAt: now - 1400, scheduledAt: now - 1380, wakeAt: now - 160, enqueuedAt: now - 100,
      retryWaitMs: 1000, retryCount: 1, chat: 'group', content: 'image' };
    const clock = { ...wakeTiming, backend: 'client-ls', model: 'flash', fresh: false, active: 2,
      sentAt: now - 55, confirmedAt: now - 52, textAt: now - 12 };
    emitEv('slow', 'turn/start', { turn: 1, wakeTiming, [TURN_CLOCK]: clock });
    emitEv('slow', 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '<cat-reply>慢群回复</cat-reply>' }] } });
    emitEv('slow', 'turn/end', { turn: 1, reason: { kind: 'completed' } });
    await waitForCond(() => waiting);
    assert.ok(waiting);
    const slowStart = v2TurnStartAt.get('slow');
    await sleep(35);
    emitEv('slow', 'turn/start', { turn: 2 });
    emitEv('sess-b3-sentence', 'turn/start', { turn: 2 });
    emitEv('sess-b3-sentence', 'assistant/text_delta', { turn: 2, step: 1, fullText: '<cat-reply>快群回复 || ' });
    await waitForCond(() => sentBatches.some(x => x.bubbles.includes('快群回复')));
    assert.ok(sentBatches.some(x => x.bubbles.includes('快群回复')));
    assert.equal(v2TurnStartAt.get('slow'), slowStart);
    releaseSlow();
    await waitForCond(() => runtimeMetrics.getSnapshot().clientLsSpeedup.delivery.sampleCount > 0);
    const delivery = runtimeMetrics.getSnapshot().clientLsSpeedup.delivery;
    const perf = runtimeMetrics.getSnapshot().clientLsSpeedup.performance;
    assert.equal(perf.groups.content.image.stages.endToEndMs.p50, delivery.endToEndMs.p50);
    assert.equal(perf.stages.submitAckMs.p50, 3);
    assert.equal(perf.counts.retryCount, 1);
    assert.equal(perf.counts.acknowledged, 1);
    assert.ok(perf.stages.readyToAckMs.p50 >= 30);
    assert.equal(delivery.debounceMs.p50, 220);
    assert.equal(delivery.retryCount, 1);
    assert.equal(delivery.retryWaitMs.p50, 1000);
    assert.equal(delivery.breakdown.group.sampleCount, 1);
    assert.equal(delivery.breakdown.image.p50, delivery.endToEndMs.p50);
    assert.equal(delivery.breakdown.text.sampleCount, 0);
    assert.ok(delivery.endToEndMs.p50 >= 1430);
    assert.equal(delivery.prepareMs.p50, 60);
    assert.ok(delivery.endToEndMs.p50 >= 430, '首泡计时必须包含慢群真实回执等待');
    assert.ok(v2TurnStartAt.get('slow') > slowStart);

    // 工具发送没有极速标签，也必须按首个成功回执计入耗时。
    emitEv('slow', 'turn/end', { turn: 2, reason: { kind: 'completed' } });
    await waitForCond(() => !v2TurnStartAt.has('slow'));
    const anchor = Date.now();
    const measuredWake = { ...wakeTiming, receivedAt: anchor - 120, scheduledAt: anchor - 100,
      wakeAt: anchor - 25, enqueuedAt: anchor - 21, retryWaitMs: 0, retryCount: 0 };
    const observedClock = { ...measuredWake, backend: 'client-ls', fresh: false,
      sentAt: anchor - 20, textAt: anchor - 10 };
    emitEv('slow', 'turn/start', { turn: 3, wakeTiming: measuredWake, [TURN_CLOCK]: observedClock });
    await waitForCond(() => v2TurnStartAt.has('slow'));
    const st = convMap.get(slowKey);
    const confirm = captureTextReceipt(st);
    const sendAt = Date.now();
    await sleep(12);
    confirm(sendAt, Date.now());
    emitEv('slow', 'turn/end', { turn: 3, reason: { kind: 'completed' } });
    await waitForCond(() => !v2TurnStartAt.has('slow'));
    const next = runtimeMetrics.getSnapshot().clientLsSpeedup.delivery;
    assert.equal(next.sampleCount, 2);
    assert.equal(next.outboundCount, 1);
    assert.ok(next.transportMs.p50 >= 8);
    assert.ok(next.beforeSendMs.p50 >= 0 && next.sendQueueMs.p50 >= 0);
    const [qq] = runtimeMetrics.getSnapshot().clientLsSpeedup.performance.qqFirstReply;
    assert.equal(qq.backend, 'client-ls');
    assert.equal(qq.conversation, 'continued');
    assert.equal(qq.n, 1);
    assert.equal(qq.stages.mergeMs.p50, 75);
    assert.equal(qq.stages.firstTextMs.p50, 10);
    assert.ok(qq.stages.oneBotMs.p50 >= 8);
    assert.ok(qq.stages.totalMs.p50 >= 120);


    // 完整短句在 turn/end 前可见，重复帧和最终消息均不得二次发送。
    const shortSid = 'slow';
    const short = '<cat-reply seq="88">收到啦！</cat-reply>';
    const emitShort = (turn, fullText = short) => emitEv(shortSid, 'assistant/text_delta', { turn, step: 1, fullText });
    const sentBefore = sentBatches.length;
    acknowledgedSeq = 0;
    emitEv(shortSid, 'turn/start', { turn: 4 });
    emitShort(4);
    emitShort(4);
    await waitForCond(() => sentBatches.length > sentBefore);
    assert.equal(sentBatches.length, sentBefore + 1);
    assert.equal(acknowledgedSeq, 0);
    emitEv(shortSid, 'assistant/message', { turn: 4, message: { content: [{ type: 'text', text: short }] } });
    emitEv(shortSid, 'turn/end', { turn: 4, reason: { kind: 'completed' } });
    await waitForCond(() => acknowledgedSeq === 88);
    assert.equal(acknowledgedSeq, 88);
    assert.deepEqual(sentBatches.slice(sentBefore).map(row => row.bubbles), [['收到啦！']]);
    const midText = '周末一起去逛公园再吃晚饭'.repeat(8);
    const mid = short.replace('收到啦！', midText);
    acknowledgedSeq = 0;
    emitEv(shortSid, 'turn/start', { turn: 40, guidedWake: true });
    emitShort(40, mid);
    emitShort(40, mid);
    await waitForCond(() => sentBatches.length > sentBefore + 1);
    assert.equal(acknowledgedSeq, 0);
    emitEv(shortSid, 'assistant/message', { turn: 40, message: { content: [{ type: 'text', text: mid }] } });
    emitEv(shortSid, 'turn/end', { turn: 40, reason: { kind: 'completed' } });
    await waitForCond(() => acknowledgedSeq === 88);
    assert.deepEqual(sentBatches.slice(sentBefore + 1).map(row => row.bubbles), [[midText]]);
    // 引用上一条真实来信，完整标签已到，模拟模型延后 200ms 才结束回合。
    const prior = { seq: 87, messageId: '77001', text: '上一条' };
    const slowState = convMap.get(slowKey);
    slowState.recentMessages = [prior, ...slowState.unread];
    rememberIncomingRef(slowKey, prior);
    const quoted = short.replace('seq="88"', 'seq="88" reply="77001"');
    acknowledgedSeq = 0;
    emitEv(shortSid, 'turn/start', { turn: 41 });
    const began = Date.now();
    emitShort(41, quoted);
    emitShort(41, quoted);
    await sleep(200);
    const earlyCount = sentBatches.length - sentBefore - 2;
    assert.equal(acknowledgedSeq, 0);
    emitEv(shortSid, 'assistant/message', { turn: 41, message: { content: [{ type: 'text', text: quoted }] } });
    emitEv(shortSid, 'turn/end', { turn: 41, reason: { kind: 'completed' } });
    await waitForCond(() => acknowledgedSeq === 88);
    const quotedRows = sentBatches.slice(sentBefore + 2);
    console.log('[quoted reply ms]', quotedRows[0]?.at - began);
    assert.equal(earlyCount, 1);
    assert.equal(acknowledgedSeq, 88);
    assert.deepEqual(quotedRows.map(row => [row.bubbles, row.replyId]), [[['收到啦！'], '77001']]);
    emitShort(4); // 迟到的已结束回合
    emitEv(shortSid, 'turn/start', { turn: 5 });
    emitShort(4);
    emitShort(5, short.replace('88', '89'));
    await sleep(35);
    permitText = false;
    emitShort(5);
    await waitForCond(() => denied > 0);
    assert.equal(denied, 1);
    emitEv(shortSid, 'turn/end', { turn: 5, reason: { kind: 'aborted' } });
    await waitForCond(() => !v2TurnStartAt.has(shortSid));
    assert.equal(sentBatches.length, sentBefore + 3);
  } finally {
    releaseSlow();
    stopPumpErr = true;
    if (pushEnvelope) pushEnvelope();
    await pumpPromise;
  }
});

test('Batch3-4: probeClientLsSpeedupHealth + /api/system/client-ls-speedup 路由鉴权 + doctor 识别 client_ls_slim + 控制台面板完整性', async () => {
  const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-b3-probe-'));
  try {
    const daemonDir = path.join(tmpHome, DOT_ROOT, APP_DIR, DAEMON_DIR);
    await fs.promises.mkdir(daemonDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(daemonDir, 'ls_probe.json'),
      JSON.stringify({ pid: process.pid, httpPort: 54567, [TOK_FIELD]: 'tok-probe' }),
      'utf8',
    );

    const slimTools = Array.from({ length: 44 }, (_, idx) => ({ name: `qq_tool_${idx}` }));
    let refreshCount = 0;
    const mockProbeFetch = async (urlStr) => {
      const u = String(urlStr);
      if (u.endsWith('/GetWorkspaceInfos')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ workspaceInfos: [] }) };
      }
      if (u.endsWith('/GetMcpServerStates')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            states: [{
              spec: { serverName: 'agy-hakimipara_onebot', originalServerName: 'onebot' },
              status: 'MCP_SERVER_STATUS_READY',
              tools: slimTools,
            }],
          }),
        };
      }
      if (u.endsWith('/RefreshMcpServers')) {
        refreshCount += 1;
        return { ok: true, status: 200, text: async () => '{}' };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };

    const probeRes = await probeClientLsSpeedupHealth({
      fetchImpl: mockProbeFetch,
      homeDir: tmpHome,
      refreshMcp: true,
    });
    assert.equal(probeRes.ok, true);
    assert.equal(probeRes.connected, true);
    assert.equal(probeRes.mcpStatus, 'MCP_SERVER_STATUS_READY');
    assert.equal(probeRes.mcpReady, true);
    assert.equal(probeRes.mcpToolCount, 44);
    assert.equal(probeRes.slimActive, true);
    assert.equal(probeRes.refreshed, true);
    assert.equal(refreshCount, 1);

    // 验证 /api/system/client-ls-speedup 路由（拦截 Agent 越权请求 + 控制台正常返回）
    const metrics = createRuntimeMetrics();
    metrics.recordTurnOutcome({
      replied: true,
      latencyMs: 420,
      backend: 'client-ls',
      fastTagUsed: true,
      streamedFirstBubble: true,
      streamSplitMode: 'sentence',
      stageTimings: { rpcDispatchMs: 12, firstDeltaMs: 160, firstBubbleMs: 210, totalTurnMs: 420, fsWatchWakes: 2 },
    });

    const handleRoutes = createUsageAndSystemRoutes({
      ROOT: tmpHome,
      CODE_ROOT: REPO_ROOT,
      getCfg: () => ({
        agy: { mode: 'agy-cli', backendMode: 'auto' },
        socialV2: {
          fastPath: {
            enabled: true,
            clientLsSlimMcp: true,
            streamFirstBubble: true,
            streamSentenceSplit: true,
            compactGroupLifePrompt: true,
            scopedReadOnlyMcp: 'auto',
          },
        },
      }),
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      runtimeMetrics: metrics,
      log: () => {},
    });

    const AGENT_HDR = ['x-agent', 'token'].join('-');
    let status403 = 0;
    await handleRoutes(
      { method: 'GET', headers: { [AGENT_HDR]: 'agent-tok' } },
      null,
      new URL('http://localhost/api/system/client-ls-speedup'),
      {
        readBody: async () => ({}),
        sendJson: (_payload, code = 200) => { status403 = code; },
      },
    );
    assert.equal(status403, 403, '携带 Agent 令牌请求头的访问必须被 403 拦截');

    let getPayload = null;
    await handleRoutes(
      { method: 'GET', headers: {} },
      null,
      new URL('http://localhost/api/system/client-ls-speedup'),
      {
        readBody: async () => ({}),
        sendJson: (payload) => { getPayload = payload; },
      },
    );
    assert.equal(getPayload?.ok, true);
    assert.equal(getPayload?.backendMode, 'auto');
    assert.equal(getPayload?.actualBackend, 'client-ls');
    assert.equal(getPayload?.fastPath?.streamSentenceSplit, true);
    assert.equal(getPayload?.metrics?.sentenceSplitStreamTurns, 1);
    assert.equal(getPayload?.metrics?.savedLeadMs, 210);

    // 验证离线 Doctor 体检输出免 CLI 瘦身开关摘要
    const docReport = await runSystemDoctor({
      rootDir: tmpHome,
      cfg: { socialV2: { fastPath: { replyGuard: true, clientLsSlimMcp: true, scopedReadOnlyMcp: 'auto' } } },
      skipNetworkProbes: true,
    });
    const mcpGuardCheck = docReport.checks.find((c) => c.id === 'client_mcp_guard');
    assert.ok(mcpGuardCheck && mcpGuardCheck.detail.includes('免CLI瘦身=开启'));

    // 验证前端控制台 DOM 与脚本挂载完整性
    const html = assembleConsoleTemplate(path.join(REPO_ROOT, 'public', 'console.html'));
    for (const id of [
      'ovClientLsSpeedupDrawer',
      'ovClsRpcMs',
      'ovClsFirstDeltaMs',
      'ovClsFirstBubbleMs',
      'ovClsTotalMs',
      'ovClsSavedMs',
      'btnOvClsPing',
      'btnOvClsRefreshMcp',
    ]) {
      assert.ok(html.includes(`id="${id}"`), `console.html 必须包含 #${id}`);
    }
    for (const fpKey of ['clientLsSlimMcp', 'streamFirstBubble', 'streamSentenceSplit', 'compactGroupLifePrompt']) {
      assert.ok(html.includes(`data-cls-fp="${fpKey}"`), `console.html 必须包含开关 data-cls-fp="${fpKey}"`);
    }
  } finally {
    await fs.promises.rm(tmpHome, { recursive: true, force: true });
  }
});


test('发送实测覆盖旧版连发、单发、同步多泡和首条快返，失败与过期回执不污染新轮次', async () => {
  const key = 'qq:private:100';
  const st = {};
  let fail = false;
  const bot = {
    sendPrivateMessage: async () => ({}),
    call: async () => {
      if (fail) throw new Error('测试拒发');
      await sleep(3);
      return { message_id: 20 };
    },
  };
  let chain = Promise.resolve();
  const sender = createBurstAndV2Sender({
    getCfg: () => ({}), getSocialV2: () => ({ conversations: new Map([[key, st]]) }),
    getBotForKey: () => bot, captureSendGuard: () => () => {},
    sendChainFor: () => chain, rememberSendChain: (_, task) => (chain = task),
    sendChainKey: k => k, runInActiveSendChain: (_, fn) => fn(),
    rememberSelfSentMessageId: () => {}, hasKnownTokenFragment: () => false,
    redactKnownTokensOnly: s => s, escapeCqText: s => s,
    withTimeout: p => p, lastSendFailed: new Map(), sleep, log: () => {},
  });
  assert.deepEqual(await sender.sendBurstToQQ(key, ['旧版'], 0, 0), ['旧版']);
  for (const [messages, quick] of [[['单条'], false], [['第一', '第二'], false], [['先发', '尾句'], true]]) {
    const receipt = beginTextReceipt(st);
    const confirmations = [];
    const sent = await sender.sendMessagesV2(key, messages, [], null, null, {
      returnAfterFirst: quick, onFirstBubbleSent: at => confirmations.push(at),
    });
    await chain;
    assert.equal(sent.length, quick ? 1 : messages.length);
    assert.deepEqual(confirmations, [receipt.ackAt]);
    assert.ok(receipt.ackAt >= receipt.sendAt && receipt.sendAt >= receipt.readyAt && receipt.readyAt > 0);
  }
  const old = beginTextReceipt(st);
  const late = captureTextReceipt(st);
  const current = beginTextReceipt(st);
  late(10, 20);
  assert.equal(old.ackAt, 0);
  assert.equal(current.ackAt, 0);
  fail = true;
  await assert.rejects(sender.sendMessagesV2(key, ['拒发'], []), /测试拒发/);
  assert.equal(current.ackAt, 0);
  fail = false;
  const ok = await sender.sendMessagesV2(key, ['确认'], [], null, null, {
    onFirstBubbleSent() { throw new Error('模拟回调异常'); },
  });
  assert.equal(ok.length, 1);
  assert.ok(current.ackAt > 0);
  const metrics = createRuntimeMetrics();
  metrics.recordTurnOutcome({ replied: true, latencyMs: 50, stageTimings: { firstBubbleMs: 0 } });
  metrics.recordTurnOutcome({ replied: true, latencyMs: 300, stageTimings: { firstBubbleMs: 120 } });
  assert.equal(metrics.getSnapshot().clientLsSpeedup.stages.firstBubbleCount, 1);
  assert.equal(metrics.getSnapshot().clientLsSpeedup.savedLeadMs, 180);
});

test('新收到的引用按平台和会话复用，历史记录重新核验，并发查名片与原消息合并', async () => {
  let lookups = 0, names = 0, lists = 0;
  const resolver = createGroupMemberAndReplyResolver({
    getBotForKey: () => ({
      getMessage: async () => {
        lookups++;
        await sleep(3);
        return { group_id: 12, sender: { user_id: 34 }, message: [] };
      },
      getGroupMemberInfo: async () => { names++; return null; },
      getGroupMemberList: async () => { lists++; await sleep(5); return [{ user_id: 34, nickname: '猫' }, { user_id: 35, nickname: '鱼' }]; },
    }),
    segmentsToText: async () => '原文', extractMediaFromSegments: () => [],
  });
  const msg = { messageId: '-789', userId: '34', seq: 7, text: '最近的消息' };
  rememberIncomingRef('qq:group:12', msg);
  const recent = { recentMessages: [msg] };
  const resolve = (ref, id = 12, platform = 'qq') => resolver.resolveReplyTargetV2(recent, 'group', id, ref, platform);
  assert.equal((await resolve('7')).messageId, '-789');
  assert.equal((await resolve('-789')).info.userId, '34');
  assert.equal(await resolve('7', 13), null);
  assert.equal(await resolve('-789', 12, 'wechat'), null);
  assert.equal(lookups, 0);
  recent.recentMessages = [{ ...msg, recalled: true }];
  assert.equal(await resolve('7'), null);
  recent.recentMessages = [structuredClone(msg)];
  const results = await Promise.all([resolve('-789'), resolve('-789'), resolve('-789', 13)]);
  assert.equal(results[0].info.text, '原文');
  assert.equal(results[2], null);
  assert.equal(lookups, 2);
  const nicknames = await Promise.all([34, 35, 34].map(v => resolver.resolveGroupMemberName(12, v, 'qq')));
  assert.deepEqual(nicknames, ['猫', '鱼', '猫']);
  assert.equal(names, 2);
  assert.equal(lists, 1);
});

test('影子判定不阻塞唤醒，跨会话乱序完成不改错记录，主动模式仍等待二审', async () => {
  const judge = createSilenceJudge({ mode: 'shadow', threshold: 0.45 });
  const request = { key: 'group:1001', reason: 'random', text: '真是太聪明啦', backgroundShadow: true };
  const { promise, resolve } = Promise.withResolvers();
  const first = await judge.evaluateAsync({ ...request, llmJudge: () => promise });
  assert.equal(first.blocked, false);
  judge.evaluate({ ...request, key: 'group:1002' });
  judge.updateConfig({ mode: 'active' });
  resolve({ speak: false, confidence: 1, reason: '慢查询' });
  await new Promise(done => setImmediate(done));
  const stats = judge.getStats();
  assert.equal(stats.actuallyBlocked, 0);
  assert.match(stats.recentDecisions.find(t => t.key === request.key).reason, /慢查询/);
  assert.doesNotMatch(stats.recentDecisions.find(t => t.key !== request.key).reason, /慢查询/);
  const active = await judge.evaluateAsync({ ...request, llmJudge: async () => ({ speak: false, confidence: 1 }) });
  assert.equal(active.llmUsed, true);
  assert.equal(active.blocked, true);
});

test('只有序号明确的独立短句可走闭合标签快发', () => {
  const parse = text => extractStreamableFastReplyPrefix(text, { allowClosedShort: true });
  const plain = '<cat-reply seq="8">好呀</cat-reply>';
  assert.deepEqual(parse(plain).completedBubbles, ['好呀']);
  assert.deepEqual(extractStreamableFastReplyPrefix(plain).completedBubbles, []);
  for (const text of [plain.slice(0, -1), plain + '另有内容', plain + plain,
    plain.replace('好呀', '字'.repeat(65)), plain.replace('好呀', '[sleep]'),
    plain.replace('好呀', '{{k:笑}}'), plain.replace('好呀', '<tool/>'),
    plain.replace('seq="8"', 'seq="0"'), plain.replace('seq="8"', 'seq="8" reply="11"'),
    plain.replace('seq="8"', 'seq="8" sticker="11"')]) {
    assert.deepEqual(parse(text).completedBubbles, [], text);
  }
});

test('完整文字快照可提前发送至 160 字符，额外属性、模板或未闭合内容仍等待', () => {
  const parse = text => extractStreamableFastReplyPrefix(text, { allowClosedShort: true, guidedWake: true }).completedBubbles;
  const body = '字'.repeat(160);
  const full = '<cat-reply seq="88">' + body + '</cat-reply>';
  assert.deepEqual(parse(full), [body]);
  for (const value of [full.slice(0, -1), full + '附言', full.replace('字', '文字'),
    full.replace(body, '[sleep]' + body.slice(10)), full.replace(body, '{{k:笑}}' + body.slice(10)), full.replace('88"', '88" reply="7"')]) {
    assert.deepEqual(parse(value), []);
  }
});

test('本地引用快发只接受本会话真实来信，撤回、序号冲突、过期和附加动作仍等待', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const key = 'qq:group:987';
  const msg = { seq: 7, messageId: '-456', text: '原消息' };
  rememberIncomingRef(key, msg);
  const st = { recentMessages: [msg] };
  const raw = '<cat-reply seq="8" reply="-456">好的</cat-reply>';
  const parse = (text = raw, scope = key) => extractStreamableFastReplyPrefix(text, {
    allowClosedShort: true,
    canStreamReply: (id, seq) => canStreamIncomingReply(scope, st, id, seq),
  }).completedBubbles;
  assert.deepEqual(parse(), ['好的']);
  assert.deepEqual(parse(raw, 'qq:group:988'), []);
  assert.deepEqual(parse(raw, 'wechat:group:987'), []);
  for (const value of [raw.slice(0, -1), raw + '附言', raw.replace('8', '6'),
    raw.replace('-456', '7'), raw.replace('-456', '0'), raw.replace('好的', '[sleep]'),
    raw.replace('>', ' sticker="9">'), raw.replace('>', ' reply="9">')]) {
    assert.deepEqual(parse(value), [], value);
  }
  st.recentMessages = [{ ...msg }];
  assert.deepEqual(parse(), []);
  st.recentMessages = [msg];
  msg.recalled = true;
  assert.deepEqual(parse(), []);
  delete msg.recalled;
  const clash = { seq: 4, messageId: '7' };
  rememberIncomingRef(key, clash);
  st.recentMessages.push(clash);
  assert.deepEqual(parse(raw.replace('-456', '7')), []);
  t.mock.timers.tick(600000);
  assert.deepEqual(parse(), []);
});

test('Batch 3+ Multi-profile HOME: probeClientLsSpeedupHealth ascends to shared daemon & syncs sub-profile slim config', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-b3-mp-'));
  const mcpCfgName = ['mcp', '_config.json'].join('');
  try {
    const sharedDaemonDir = path.join(tmpRoot, DOT_ROOT, 'antigravity', 'daemon');
    const subProfileHome = path.join(tmpRoot, DOT_ROOT, 'users', 'user1');
    const subPluginDir = path.join(subProfileHome, DOT_ROOT, 'config', 'plugins', 'agy-hakimipara');
    fs.mkdirSync(sharedDaemonDir, { recursive: true });
    fs.mkdirSync(subPluginDir, { recursive: true });

    fs.writeFileSync(
      path.join(sharedDaemonDir, 'hub_19999.json'),
      JSON.stringify({ httpPort: 19999, csrfToken: 'mp-tok', pid: process.pid, lsVersion: '2.9.1' }),
      'utf8',
    );
    const subMcpPath = path.join(subPluginDir, mcpCfgName);
    fs.writeFileSync(
      subMcpPath,
      JSON.stringify({
        mcpServers: {
          'hakimi-onebot': {
            command: 'node',
            args: ['/mock/src/mcp-onebot-safe.js'],
            env: {},
          },
        },
      }, null, 2),
      'utf8',
    );

    const fromSub = resolveGeminiRootDirs(subProfileHome, { includeEnv: false });
    assert.equal(fromSub.includes(path.join(subProfileHome, DOT_ROOT)), true);
    assert.equal(fromSub.includes(path.join(tmpRoot, DOT_ROOT)), true);

    const syncRes = ensureClientLsSlimMcpConfigSynced({ homeDir: tmpRoot });
    assert.equal(syncRes.patchedPaths.length, 1);
    const syncedJson = JSON.parse(fs.readFileSync(subMcpPath, 'utf8'));
    assert.equal(syncedJson.mcpServers['hakimi-onebot'].env.QQ_MCP_HOST, 'client-ls');

    const mockFetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/GetWorkspaceInfos')) {
        return new Response(JSON.stringify({ workspaceInfos: [] }), { status: 200 });
      }
      if (u.endsWith('/GetMcpServerStates')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            states: [{
              spec: { serverName: 'agy-hakimipara_onebot', originalServerName: 'onebot' },
              status: 'MCP_SERVER_STATUS_READY',
              tools: Array.from({ length: 44 }, (_, idx) => ({ name: `qq_t_${idx}` })),
            }],
          }),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };
    const probe = await probeClientLsSpeedupHealth({ fetchImpl: mockFetch, homeDir: subProfileHome });
    assert.equal(probe.connected, true);
    assert.equal(probe.address, '127.0.0.1:19999');
    assert.equal(probe.slimActive, true);
    assert.equal(probe.mcpToolCount, 44);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Batch 3+ Console UI contract: core.js api() normalizes options object & router.js #btnOvClsPing updates RTT UI + toast', () => {
  const coreSrc = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'core.js'), 'utf8');
  const routerSrc = (fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'overview-dashboard.js'), 'utf8'));
  const htmlSrc = assembleConsoleTemplate(path.join(REPO_ROOT, 'public', 'console.html'));

  const pingPos = htmlSrc.indexOf('id="btnOvClsPing"');
  const resPos = htmlSrc.indexOf('id="ovClsBenchResult"');
  const concPos = htmlSrc.indexOf('id="ovConcurrency"');
  assert.ok(pingPos > 0 && resPos > pingPos && concPos > resPos, 'ovClsBenchResult placed right below bench buttons');

  assert.match(coreSrc, /if\s*\(\s*method\s*&&\s*typeof\s+method\s*===\s*'object'\s*&&\s*!Array\.isArray\(method\)\)/);
  assert.match(routerSrc, /api\('\/api\/system\/client-ls-speedup\/bench',\s*'POST',\s*\{\s*refreshMcp\s*\}\)/);
  assert.match(routerSrc, /api\('\/api\/socialV2\/config',\s*'POST',\s*\{/);
  assert.match(routerSrc, /LS RPC 测速完成：RTT/);
  assert.match(routerSrc, /LS RPC 测速失败：/);
});

// 本地时钟 + 真正的 per-key 队列。OneBot 仅记录动作并模拟 40ms 回执，不接网络。
async function burstScenario(t, {
  key = 'qq:group:100', secondKey = key, enqueueAt = 210, cancel = false, rejectFirst = false,
  config = {}, sendDelayMs = 300, mode = 'auto', gapMs = NaN, gaps = [], copy = false, manual = false, edit = false, fastPath = true,
} = {}) {
  const { createSendChainAndPromptQueue } = await import('../src/bridge/qq-send-chain-and-prompt-queue.js');
  const send = { burstEnabled: true, fastReturnAfterFirst: true, burstIntervalMinMs: 350,
    burstIntervalMaxMs: 750, longGapProbability: 0, maxGapMs: 10000, ...config };
  const cfg = { sendDelayMs, socialV2: { send, fastPath: { enabled: fastPath } } };
  let generation = 0;
  const queue = createSendChainAndPromptQueue({
    cfg, readRoleState: () => ({ mode: 'active' }), sessionPolicy: () => 'allow',
    isSessionAllowedInCurrentMode: () => true, getBotForKey: () => ({ _connectionEpoch: generation }),
  });
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  const calls = [], receipts = [], tails = [], failed = [];
  const sender = createBurstAndV2Sender({
    ...queue,
    getCfg: () => cfg, getSocialV2: () => ({ conversations: new Map() }),
    getBotForKey: k => ({ call: async (_, p) => {
      const msg = p.message.at(-1).data.text;
      calls.push([k, msg, elapsed()]);
      await sleep(40);
      if (rejectFirst && msg === '甲') throw new Error('拒发');
      return { message_id: calls.length };
    } }),
    runInActiveSendChain: (activeKey, fn) => queue.activeSendChainStore.run(activeKey, fn),
    rememberSelfSentMessageId() {}, hasKnownTokenFragment: () => false,
    escapeCqText: s => s, randInt: (_, max) => max, sleep, log() {},
  });
  const messages = ['甲', '乙', '丙'];
  const plan = sender.computeGapsV2(messages, mode, gapMs, gaps, send);
  if (edit) plan[0] = 710;
  const delays = manual ? [750, 750] : copy ? [...plan] : plan;
  const first = sender.sendMessagesV2(key, messages, delays, null, null, {
    returnAfterFirst: true,
    onFirstBubbleSent: at => receipts.push(at - started),
    onTailBubbleSent: msg => tails.push(msg),
    onTailBubbleFailed: (err, msg) => failed.push([msg, err.code]),
    afterTail: async () => {
      if (cancel) return;
      await sleep(240);
      calls.push([key, '表情', elapsed()]);
    },
  }).then(r => ({ r, at: elapsed() }), e => ({ e, at: elapsed() }));
  let second;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  for (let ms = 0; ms <= 2000; ms += 10) {
    if (ms === enqueueAt) {
      if (cancel) generation++;
      second = sender.sendMessagesV2(secondKey, ['新回复'], [], null, null, {
        onFirstBubbleSent: at => receipts.push(at - started),
      });
      await flush();
    }
    t.mock.timers.tick(10);
    await flush();
  }
  assert.equal(queue.sendChains.size, 0);
  const { r, e, at } = await first;
  assert.equal(at, 40);
  if (rejectFirst) assert.match(e.message, /拒发/);
  else {
    assert.equal(r.length, 1);
    assert.equal(r[0], '甲');
    assert.equal(r.tailScheduled, true);
    assert.equal(r.queuedTailCount, 2);
  }
  if (second) assert.equal((await second)[0], '新回复');
  return { calls, receipts, tails, failed };
}

function mockBurstTime(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  t.mock.method(performance, 'now', () => Date.now());
}

test('同会话尾泡：真实积压仅省默认随机余量，保持回执、顺序、尾随表情和冷却', async t => {
  mockBurstTime(t);
  const control = await burstScenario(t, { copy: true });
  const queued = await burstScenario(t);
  const late = await burstScenario(t, { enqueueAt: 600 });
  const early = await burstScenario(t, { enqueueAt: 10 });
  const floor = await burstScenario(t, { sendDelayMs: 600 });
  const times = x => x.calls.map(c => c[2]);
  t.diagnostic('同会话：甲/乙/丙/表情/新回复 (ms) ' + JSON.stringify([times(control), times(queued), times(late)]));
  assert.deepEqual(times(control), [0, 790, 1580, 1860, 1860]);
  assert.deepEqual(times(queued), [0, 390, 780, 1060, 1060]);
  assert.deepEqual(times(late), [0, 600, 990, 1270, 1270]);
  assert.deepEqual(times(early), times(queued));
  assert.deepEqual(times(await burstScenario(t, { key: 'qq:private:100' })), times(queued));
  assert.deepEqual(times(floor), [0, 640, 1280, 1560, 1560]);
  assert.deepEqual(queued.receipts, [40, 1100]);
  assert.deepEqual(queued.tails, ['乙', '丙']);
  assert.deepEqual(queued.calls.map(c => c[1]), ['甲', '乙', '丙', '表情', '新回复']);
});

test('同会话尾泡：不同会话、非 QQ、手填/复制间隔、按字数和自定义节奏不提速', async t => {
  mockBurstTime(t);
  const other = await burstScenario(t, { secondKey: 'qq:private:100' });
  assert.deepEqual(other.calls.map(c => c.slice(1)), [['甲', 0], ['新回复', 210], ['乙', 790], ['丙', 1580], ['表情', 1860]]);
  const idle = await burstScenario(t, { enqueueAt: null });
  assert.deepEqual(idle.calls.map(c => c[2]), [0, 790, 1580, 1860]);
  const edited = await burstScenario(t, { edit: true });
  assert.deepEqual(edited.calls.map(c => c[2]), [0, 750, 1540, 1820, 1820]);
  for (const opts of [
    { fastPath: false }, { key: 'wechat:group:100' }, { mode: 'fixed', gapMs: 750 }, { mode: 'fixed', gaps: [750, 750] },
    { mode: 'byLength', config: { gapBaseMs: 730, gapPerCharMs: 20 } },
    { gaps: [750, 750] }, { gapMs: 750 }, { manual: true }, { config: { burstIntervalMinMs: 500 } },
    { config: { longGapProbability: 1, longGapMinMs: 750, longGapMaxMs: 750 } },
  ]) {
    const result = await burstScenario(t, opts);
    assert.deepEqual(result.calls.map(c => c[2]), [0, 790, 1580, 1860, 1860], JSON.stringify(opts));
  }
});

test('同会话尾泡：停止后逐条复核，首泡拒发无回执、无重发或孤立尾泡', async t => {
  mockBurstTime(t);
  const cancelled = await burstScenario(t, { cancel: true });
  assert.deepEqual(cancelled.calls.map(c => c[1]), ['甲', '新回复']);
  assert.deepEqual(cancelled.failed, [['乙', 'ONEBOT_RECONFIGURED'], ['丙', 'ONEBOT_RECONFIGURED']]);
  assert.deepEqual(cancelled.tails, []);
  const denied = await burstScenario(t, { rejectFirst: true, enqueueAt: 10 });
  assert.deepEqual(denied.calls.map(c => c[1]), ['甲', '新回复']);
  assert.deepEqual(denied.receipts, [80]);
  assert.deepEqual(denied.tails, []);
});
test('Client-LS 文字来源统计只保留计数，且仅统计明确上报的免 CLI 回合', () => {
  const m = createRuntimeMetrics({ maxLatencySamples: 10 });
  for (const source of ['transcript', 'trajectory', 'trajectory', '', 'secret-not-a-category']) {
    m.recordTurnOutcome({ backend: 'client-ls', stageTimings: {
      firstTextSource: source, transcriptWatchErrors: source === 'trajectory' ? 2 : 0,
    }});
  }
  m.recordTurnOutcome({ backend: 'agy-cli', stageTimings: { firstTextSource: 'trajectory', transcriptWatchErrors: 10 } });
  m.recordTurnOutcome({ backend: 'client-ls', stageTimings: { firstTextMs: 5 } });
  const data = m.getSnapshot().clientLsSpeedup.transcriptSource;
  assert.deepEqual(data, { samples: 5, disk: 1, trajectory: 2, noText: 2, watchErrorTurns: 2 });
  assert.ok(!JSON.stringify(data).includes('secret'));
});
