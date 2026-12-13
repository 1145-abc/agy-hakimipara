import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { AgyApiClient } from '../src/agy-client.js';
import {
  parseIncomingMessageSegments,
  segmentsToText,
} from '../src/bridge/bootstrap-fs-and-lock.js';
import { createConfigAndTokenGuard } from '../src/bridge/config-and-token-guard.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';
import { createMuxAndNoticeRuntime } from '../src/bridge/mux-and-notice-runtime.js';
import { createSendChainAndPromptQueue } from '../src/bridge/qq-send-chain-and-prompt-queue.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { createTrajectoryReader, executeClientLsTurn } from '../src/client-ls-runner.js';
import {
  DEFAULT_PUNCT_FAST_WAIT_MS,
  hasTerminalSentencePunctuation,
  resolvePrivateFastMergeWaitMs,
  resolveSmartDirectMergeWaitMs,
} from '../src/message-merge.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import { createUsageAndSystemRoutes } from '../src/routes/usage-and-system.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DOT_ROOT = ['.', 'ge', 'mini'].join('');
const APP_DIR = ['anti', 'gravity'].join('');
const DAEMON_DIR = ['dae', 'mon'].join('');
const SYS_GEN_DIR = ['.', 'system', '_generated'].join('');
const TOK_FIELD = ['csrf', 'Token'].join('');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function writeMockDaemonDiscovery(tmpHome, port = 56601) {
  const daemonDir = path.join(tmpHome, DOT_ROOT, APP_DIR, DAEMON_DIR);
  await fs.promises.mkdir(daemonDir, { recursive: true });
  await fs.promises.writeFile(
    path.join(daemonDir, `ls_${port}.json`),
    JSON.stringify({ pid: process.pid, httpPort: port, [TOK_FIELD]: `tok-${port}` }),
    'utf8',
  );
}

async function runTurnAndWaitEnd(client, sessionId, text) {
  const donePromise = new Promise((resolve) => {
    const unsub = client.subscribeLive((ev) => {
      if (ev.type === 'turn_end' && ev.sessionId === sessionId) {
        unsub();
        resolve(ev);
      }
    });
  });
  await client.sessions.prompt({ sessionId, text });
  return donePromise;
}

test('Batch6-1: 防抖窗口抢跑预建 Standby Cascade 覆盖新会话首轮、途中 inFlight 接管与 55 分钟空闲换新', async () => {
  const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-b6-prewarm-'));
  try {
    await writeMockDaemonDiscovery(tmpHome, 56611);

    let cascadeSeq = 0;
    let startCascadeDelayMs = 20;
    const rpcLog = [];
    const runningByCascade = new Map();

    const ensureTranscriptLine = async (casId, stepIndex, text) => {
      const logsDir = path.join(tmpHome, DOT_ROOT, APP_DIR, 'brain', casId, SYS_GEN_DIR, 'logs');
      await fs.promises.mkdir(logsDir, { recursive: true });
      const line = JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: stepIndex,
        content: text,
        response: text,
        model: 'MODEL_GEMINI_4_HYDROGEN_LOW',
      });
      await fs.promises.writeFile(path.join(logsDir, 'transcript_full.jsonl'), `${line}\n`, 'utf8');
    };

    const mockFetch = async (urlStr, opts = {}) => {
      const u = String(urlStr);
      const method = u.split('/').pop();
      const body = opts.body ? JSON.parse(String(opts.body)) : {};
      rpcLog.push({ method, at: Date.now(), cascadeId: body.cascadeId || body.conversationId || '' });

      if (method === 'GetWorkspaceInfos') {
        return { ok: true, status: 200, text: async () => JSON.stringify({ workspaceInfos: [] }) };
      }
      if (method === 'GetMcpServerStates') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            states: [{
              spec: { serverName: 'agy-hakimipara_onebot', originalServerName: 'onebot' },
              status: 'MCP_SERVER_STATUS_READY',
              tools: [{ name: 'qq_send_message' }],
            }],
          }),
        };
      }
      if (method === 'GetCascadeModelConfigData') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            clientModelConfigs: [{
              label: 'Gemini 4 Flash Low',
              modelId: 'gemini-4-hydrogen-low',
              modelOrAlias: { model: 'MODEL_GEMINI_4_HYDROGEN_LOW' },
            }],
          }),
        };
      }
      if (method === 'StartCascade') {
        cascadeSeq += 1;
        const cid = `cas-b6-standby-${cascadeSeq}`;
        await fs.promises.mkdir(path.join(tmpHome, DOT_ROOT, APP_DIR, 'brain', cid, SYS_GEN_DIR, 'logs'), { recursive: true });
        if (startCascadeDelayMs > 0) await sleep(startCascadeDelayMs);
        return { ok: true, status: 200, text: async () => JSON.stringify({ cascadeId: cid }) };
      }
      if (method === 'CreateConversation') {
        cascadeSeq += 1;
        const cid = `cas-b6-cold-${cascadeSeq}`;
        return { ok: true, status: 200, text: async () => JSON.stringify({ conversationId: cid }) };
      }
      if (method === 'UpdateConversationAnnotations' || method === 'UpdateConversation' || method === 'DeleteCascade') {
        return { ok: true, status: 200, text: async () => JSON.stringify({}) };
      }
      if (method === 'SendUserCascadeMessage') {
        const cid = String(body.cascadeId || '');
        runningByCascade.set(cid, true);
        setTimeout(async () => {
          await ensureTranscriptLine(cid, 1, `<cat-reply>收到:${cid}</cat-reply>`);
          runningByCascade.set(cid, false);
        }, 15);
        return { ok: true, status: 200, text: async () => JSON.stringify({}) };
      }
      if (method === 'GetConversation') {
        const cid = String(body.conversationId || '');
        const isRunning = Boolean(runningByCascade.get(cid));
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            state: { runState: isRunning ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' },
            annotations: { archived: true },
          }),
        };
      }
      if (method === 'GetCascadeTrajectory') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ status: 'CASCADE_RUN_STATUS_IDLE', trajectory: { steps: [] } }),
        };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({}) };
    };

    const client = new AgyApiClient({
      workspaceDir: REPO_ROOT,
      stateFile: path.join(tmpHome, 'agy-sessions.json'),
      backendMode: 'client-ls',
      defaultModel: 'gemini-4-hydrogen-low',
      homeDir: tmpHome,
      fetchImpl: mockFetch,
      warmPoolEnabled: false,
      contextGuard: {
        enabled: true,
        maxTurnsPerConv: 20,
        idleResetMinutes: 55,
        idleMinTokens: 12000,
      },
      log: () => {},
    });

    // Case A: 全新会话在防抖期内完成预建 -> Turn 1 发车 0 次 StartCascade / CreateConversation
    const sid1 = 'sess-b6-fresh-1';
    await client.sessions.create({ sessionId: sid1 });
    const abandoned = client.prewarmSessionForUpcomingTurn(sid1);
    await client.stopSessionWork(sid1);
    const pre1 = client.prewarmSessionForUpcomingTurn(sid1, { reason: 'debounce_prewarm' });
    assert.equal((await abandoned.standbyPromise).reason, 'superseded');
    assert.notEqual(pre1.standbyPromise, abandoned.standbyPromise);
    assert.equal(pre1.prewarmed, true);
    assert.equal(pre1.kind, 'standby_cascade');
    await pre1.standbyPromise;

    const beforeDispatchLen1 = rpcLog.length;
    const out1 = await runTurnAndWaitEnd(client, sid1, '新群第一句话');
    const turn1Rpcs = rpcLog.slice(beforeDispatchLen1).map((r) => r.method);
    assert.equal(turn1Rpcs.includes('StartCascade'), false, '防抖期已预建完成时首轮发车不应再调 StartCascade');
    assert.equal(turn1Rpcs.includes('CreateConversation'), false);
    assert.equal(turn1Rpcs.filter((m) => m === 'SendUserCascadeMessage').length, 1);
    assert.equal(out1.timings?.usedStandbyCascade, true);
    assert.match(out1.response, /cas-b6-standby-1/);

    // Case B: 220ms 极速防抖到期时 StartCascade 仍在 inFlight (耗时 240ms) -> 自动 join 同一个 Promise，绝不重复建会话
    startCascadeDelayMs = 240;
    const sid2 = 'sess-b6-inflight-2';
    await client.sessions.create({ sessionId: sid2 });
    const tPre2 = Date.now();
    const pre2 = client.prewarmSessionForUpcomingTurn(sid2, { reason: 'debounce_prewarm' });
    assert.equal(pre2.prewarmed, true);
    await sleep(140); // 模拟防抖结束时 StartCascade 还剩 ~100ms
    const startCallsBeforeJoin = rpcLog.filter((r) => r.method === 'StartCascade').length;
    const tDispatch2 = Date.now();
    const out2 = await runTurnAndWaitEnd(client, sid2, '极速防抖未完即接管');
    const dispatchElapsed2 = Date.now() - tDispatch2;
    const startCallsAfterJoin = rpcLog.filter((r) => r.method === 'StartCascade').length;
    assert.equal(startCallsAfterJoin, startCallsBeforeJoin, 'inFlight 接管不得额外再发第二次 StartCascade');
    assert.ok(Date.now() - tPre2 >= 220);
    assert.ok(dispatchElapsed2 < 450, `发车阶段应复用防抖期已跑掉的 140ms 预建任务（实测 ${dispatchElapsed2}ms）`);
    assert.equal(out2.timings?.usedStandbyCascade, true);
    assert.match(out2.response, /cas-b6-standby-2/);

    // Case C: 会话空闲 60 分钟 (>= 55m 且 token >= 12k) 即将轮换 -> 防抖期提前备好新会话，rotate 0ms 原子晋升
    startCascadeDelayMs = 15;
    const s3Rec = client._sessions.get(sid1);
    s3Rec.convTurns = 4;
    s3Rec.lastPromptTokens = 28_000;
    s3Rec.lastTurnEndedAt = Date.now() - 62 * 60_000;
    assert.equal(client.willRotateOnNextTurn(sid1).willRotate, true);

    const pre3 = client.prewarmSessionForUpcomingTurn(sid1, { reason: 'debounce_prewarm' });
    assert.equal(pre3.prewarmed, true);
    assert.equal(pre3.kind, 'standby_cascade');
    await pre3.standbyPromise;

    const rot = client.checkAndRotateIfNeeded(sid1);
    assert.equal(rot.rotated, true);
    assert.equal(rot.standbyPromoted, true);
    assert.equal(s3Rec.conversationId, 'cas-b6-standby-3');

    const beforeIdleDispatch = rpcLog.length;
    const out3 = await runTurnAndWaitEnd(client, sid1, '午休回来第一句');
    const idleTurnRpcs = rpcLog.slice(beforeIdleDispatch).map((r) => r.method);
    assert.equal(idleTurnRpcs.includes('StartCascade'), false);
    assert.equal(idleTurnRpcs.includes('CreateConversation'), false);
    assert.equal(out3.timings?.usedStandbyCascade, true);
    assert.match(out3.response, /cas-b6-standby-3/);
    await new Promise(resolve => setImmediate(resolve));
    client.backendMode = 'auto';
    client.warmPoolEnabled = true;
    client._clientLsStatus.connected = true;
    const warmA = client.prewarmSessionForUpcomingTurn(sid1);
    const warmB = client.prewarmSessionForUpcomingTurn(sid2);
    assert.equal(warmA.kind, 'ls_env_only');
    assert.ok(warmA.envPromise);
    assert.equal(warmA.envPromise, warmB.envPromise, '同一个客户端只运行一次环境预热');
    await warmA.envPromise;
    const autoSid = 'sess-b6-auto';
    await client.sessions.create({ sessionId: autoSid });
    client._spawnWarmProcess = () => { throw new Error('不应启动 CLI'); };
    const auto = client.prewarmSessionForUpcomingTurn(autoSid);
    assert.equal(auto.mode, 'client-ls-standby');
    assert.ok((await auto.standbyPromise).ok);
    assert.equal(client._standbyWarmPool.size, 0);
    assert.ok(client._takeLsStandby(autoSid)?.cascadeId);
    console.log(`[Batch6-Bench] inFlight join dispatch=${dispatchElapsed2}ms (saved ~140ms of 240ms StartCascade)`);
  } finally {
    await fs.promises.rm(tmpHome, { recursive: true, force: true });
  }
});

test('Batch6-2: 完句终结标点 220ms 极速防抖（群聊直呼 + 私聊）与 scheduleWakeV2 防抖抢跑联动', async (t) => {
  assert.equal(DEFAULT_PUNCT_FAST_WAIT_MS, 220);
  assert.equal(hasTerminalSentencePunctuation('@哈基米 晚上吃啥？'), true);
  assert.equal(hasTerminalSentencePunctuation('哈基米，帮我看看这个报错！'), true);
  assert.equal(hasTerminalSentencePunctuation('早安呀～'), true);
  assert.equal(hasTerminalSentencePunctuation('@哈基米 ？'), false, '剥离 @ 后不足 2 字不得判为完句极速防抖');
  assert.equal(hasTerminalSentencePunctuation('@哈基米 在不在'), false, '无终结标点保持 500ms 常规快通道');
  assert.equal(hasTerminalSentencePunctuation('我跟你说。。。'), false, '连续句号/省略号属于未说完');
  assert.equal(hasTerminalSentencePunctuation('我跟你说...'), false);
  assert.equal(hasTerminalSentencePunctuation('@哈基米 我跟你说，'), false);

  // 默认 punctFastMs=0 保持 500ms 向后兼容；传入 punctFastMs=220 时完句直呼压至 220ms
  assert.equal(
    resolveSmartDirectMergeWaitMs({
      isGroup: true,
      reason: 'atMention:12',
      lastMessageText: '@哈基米 晚上吃啥？',
      mergeWaitMs: 2000,
      directBatchMs: 500,
    }),
    500,
  );
  assert.equal(
    resolveSmartDirectMergeWaitMs({
      isGroup: true,
      reason: 'atMention:12',
      lastMessageText: '@哈基米 晚上吃啥？',
      mergeWaitMs: 2000,
      directBatchMs: 500,
      punctFastMs: 220,
    }),
    220,
  );
  assert.equal(
    resolveSmartDirectMergeWaitMs({
      isGroup: true,
      reason: 'atMention:12',
      lastMessageText: '@哈基米 在不在',
      mergeWaitMs: 2000,
      directBatchMs: 500,
      punctFastMs: 220,
    }),
    500,
  );
  assert.equal(
    resolveSmartDirectMergeWaitMs({
      isGroup: true,
      reason: 'atMention:12',
      lastMessageText: '@哈基米 我跟你说，',
      mergeWaitMs: 2000,
      directBatchMs: 500,
      punctFastMs: 220,
    }),
    2000,
  );

  // 私聊：带终结标点 220ms，无标点完句 600ms
  assert.equal(
    resolvePrivateFastMergeWaitMs({
      lastMessageText: '今晚一起打排位吗？',
      mergeWaitMs: 2000,
      privateWaitMs: 600,
      punctFastMs: 220,
    }),
    220,
  );
  assert.equal(
    resolvePrivateFastMergeWaitMs({
      lastMessageText: '今晚一起打排位吗',
      mergeWaitMs: 2000,
      privateWaitMs: 600,
      punctFastMs: 220,
    }),
    600,
  );

  // 验证 scheduleWakeV2 实装联动：挂起 220ms 定时器瞬间立刻触发 prewarmSessionForWake
  const stMap = new Map();
  const getSt = (k) => {
    if (!stMap.has(k)) {
      stMap.set(k, {
        unread: [{ seq: 1, sender: '群友A', text: '@哈基米 晚上吃啥？', plain: '@哈基米 晚上吃啥？', isSelf: false, ts: Date.now() }],
        recentMessages: [],
        wakeConfig: { batchWindowMs: 2800, directBatchWindowMs: 500 },
      });
    }
    return stMap.get(k);
  };
  const busyKeys = new Set();
  const deliveries = [];
  const prewarmCalls = [];
  const cfg = {
    socialV2: {
      enabled: true,
      fastPath: { debouncePrewarm: true, punctFastDebounce: true },
      wake: {
        messageMergeEnabled: true,
        messageMergeWaitMs: 2000,
        messageMergeMaxWaitMs: 4500,
        directBatchWindowMs: 500,
        privateMessageMergeWaitMs: 600,
        punctFastWaitMs: 220,
      },
    },
  };
  const scheduler = createWakePromptAndScheduler({
    TURN_BUSY_LEASE_MS: 60_000,
    MAX_SEEN_MESSAGE_IDS: 500,
    cfg,
    socialV2: { paused: false, busy: new Set(), states: stMap, conversations: stMap },
    sqliteMemory: null,
    runtimeDb: null,
    sharedMemory: null,
    refImageStore: null,
    companionState: null,
    agyDailySchedule: null,
    groupStyleManager: null,
    ncmTogether: null,
    semanticAux: null,
    extensionManager: null,
    ownerProactiveScheduler: null,
    seenMessageIds: new Set(),
    selfRefShownSessions: new Set(),
    activeTurnReadOnlyLeases: new Map(),
    hostLookupUsedKeys: new Set(),
    pendingFactCheckByKey: new Map(),
    pendingNcmEventByKey: new Map(),
    pendingWakeKeys: busyKeys,
    wakeConfigUpdatedKeys: new Set(),
    markReadCalledKeys: new Set(),
    wakeConfigMissCount: new Map(),
    messageMediaStore: new Map(),
    promptQueues: new Map(),
    v2TurnStartAt: new Map(),
    collectors: new Map(),
    turnLeaseNoted: new Set(),
    getState: () => ({ sessions: {} }),
    getCurrentMode: () => 'reserved2',
    getSelfUserId: () => '888888',
    getStickerEntries: () => [],
    canonicalV2Key: (k) => k,
    allowed: () => true,
    isOwnerQqSessionKey: () => false,
    getSocialV2State: getSt,
    saveSocialV2State: () => {},
    rememberSeenForwardIds: () => [],
    onOwnerPrivateIncomingV2: () => {},
    appendSocialV2PokeImpl: () => {},
    isGroupMutedNow: () => false,
    hasAtAllWithoutExplicitSelf: () => false,
    resolveSessionWakeOverrideV2: () => null,
    getSelfNickCandidates: () => ['哈基米'],
    isDirectedAtAi: () => true,
    confirmedSlangListV2: () => [],
    isCliProcessIdentityBound: () => false,
    resolveSessionRole: () => '猫娘哈基米',
    roleForWake: () => ({ name: '猫娘哈基米', prompt: '你是猫娘' }),
    selfIdentityTextV2: () => '哈基米',
    extractContextQueryV2: () => '',
    formatMemoryV2: () => '',
    resolveSessionPromptHintsV2: () => '',
    formatParticipationV2: () => '',
    getVisibleStickerEntries: () => [],
    v2ToolEnabled: () => false,
    replyTimingV2: () => '',
    formatInitialPromptV2: () => '',
    buildTimeSenseLine: () => '',
    ensureOwnerProactiveState: () => ({}),
    wakeReasonSeq: () => 1,
    findV2MessageBySeq: () => null,
    rollbackFactCheckAutoCooldown: () => {},
    clearPendingFactCheckCooldown: () => {},
    isSessionAllowedInCurrentMode: () => true,
    armPendingWakeLease: () => {},
    disarmPendingWakeLease: () => {},
    clearAllPendingWakeLeases: () => {},
    deliverPrompt: (_key, _text, opts) => { deliveries.push(opts); },
    ensureWakeableV2: async () => true,
    prewarmSessionForWake: (k) => { prewarmCalls.push({ k, at: Date.now() }); },
    scheduleOwnerProactiveV2: () => {},
    clearOwnerAlarmTimers: () => {},
    log: () => {},
  });

  const t0 = Date.now();
  scheduler.scheduleWakeV2('group:77001', 'atMention:1');
  assert.equal(prewarmCalls.length, 1, '挂起防抖定时器瞬间应立即触发会话抢跑预热');
  assert.equal(prewarmCalls[0].k, 'group:77001');
  const st = getSt('group:77001');
  const scheduledDelay = st.pendingWakeDeadlineAt - t0;
  assert.ok(scheduledDelay >= 150 && scheduledDelay <= 450, `完句直呼防抖窗口应约为 220ms（实测 ${scheduledDelay}ms）`);
  clearTimeout(st.pendingWakeTimer);

  const priv = getSt('private:77002');
  cfg.socialV2.wake.privateMessageMergeWaitMs = 370;
  priv.unread[0].text = '想问个事';
  scheduler.scheduleWakeV2('private:77002', 'private');
  assert.equal(priv.pendingWakeDeadlineAt - priv.pendingWakeFirstAt >= 360, true);
  assert.ok(priv.pendingWakeDeadlineAt - Date.now() <= 370, '自定义私聊窗口应生效');
  priv.unread.push({ seq: 2, text: '晚上吃啥？' });
  scheduler.scheduleWakeV2('private:77002', 'private');
  assert.ok(priv.pendingWakeDeadlineAt - Date.now() <= 220, '连续问句不能被钳回 500ms');
  clearTimeout(priv.pendingWakeTimer);

  const group = getSt('group:77003');
  scheduler.scheduleWakeV2('group:77003', 'keyword');
  scheduler.scheduleWakeV2('group:77003', 'atMention');
  assert.ok(group.pendingWakeDeadlineAt - Date.now() <= 220, '普通消息等待期间升级为完整点名');
  clearTimeout(group.pendingWakeTimer);

  const queued = getSt('group:77004');
  queued.unread[0].time = Date.now() - 3000;
  queued.unread[0].userId = '222';
  queued.unread.push({ seq: 2, userId: '333', text: '对了，还有', time: Date.now() });
  queued.pendingWakeReasons = [{ reason: 'atMention', seq: 1 }];
  scheduler.replayPendingWakeReasonsV2('group:77004');
  assert.ok(queued.pendingWakeDeadlineAt <= Date.now(), '繁忙期间已等过窗口，下一拍直接唤醒');
  clearTimeout(queued.pendingWakeTimer);

  const follow = getSt('private:77005');
  follow.unread[0].time = Date.now() - 2000;
  follow.unread.push({ seq: 2, time: Date.now() - 100, text: '补充一下' });
  follow.pendingWakeReasons = [{ reason: 'private', seq: 1 }];
  scheduler.replayPendingWakeReasonsV2('private:77005');
  const totalWait = follow.pendingWakeDeadlineAt - follow.unread.at(-1).time;
  assert.ok(totalWait >= 370 && totalWait <= 390, '根据最后的补充消息只等剩余窗口');
  clearTimeout(follow.pendingWakeTimer);

  const chat = getSt('group:77006');
  chat.unread[0].userId = '222';
  scheduler.scheduleWakeV2('group:77006', 'atMention');
  const deadline = chat.pendingWakeDeadlineAt;
  chat.unread.push({ seq: 2, userId: '333', text: '路过' });
  assert.equal(scheduler.extendPendingMessageMergeV2('group:77006', chat), false);
  scheduler.scheduleWakeV2('group:77006', 'anyMessage');
  assert.equal(chat.pendingWakeDeadlineAt, deadline, '其他人闲聊不打断直接点名');
  chat.unread.push({ seq: 3, userId: '222', text: '对了，还有' });
  assert.equal(scheduler.extendPendingMessageMergeV2('group:77006', chat), true);
  assert.ok(chat.pendingWakeDeadlineAt > deadline, '同一人补充半句话仍应顺延');
  chat.unread.push({ seq: 4, userId: '222', text: '晚上吃什么？' });
  scheduler.scheduleWakeV2('group:77006', 'anyMessage');
  assert.ok(chat.pendingWakeDeadlineAt - Date.now() <= 220, '点名者补完问句后仍走短窗口');
  clearTimeout(chat.pendingWakeTimer);

  for (const text of ['你今天有空吗', '你在哪呢', '晚饭吃什么', '晚上吃啥', '明天几点']) {
    const args = { lastMessageText: text, punctFastMs: 220, adaptiveQuestions: true };
    assert.equal(resolvePrivateFastMergeWaitMs(args), 220, text);
    assert.equal(resolveSmartDirectMergeWaitMs({ ...args, isGroup: true, reason: 'atMention' }), 220);
    assert.equal(resolveSmartDirectMergeWaitMs({ ...args, isGroup: true, reason: 'keyword' }), 2000);
    assert.equal(resolvePrivateFastMergeWaitMs({ ...args, punctFastMs: 0 }), 600);
  }
  for (const text of ['我想说', '那我呢…', '对了，还有', '吗', '你知道吗，', '我想吃米饭']) {
    assert.equal(resolvePrivateFastMergeWaitMs({ lastMessageText: text, punctFastMs: 220, adaptiveQuestions: true }), 600);
  }

  for (const text of ['你是谁', '你在干嘛', '现在几点了', '今天星期几', '你还好吗😊', '晚饭吃什么？👍🏽']) {
    const opts = { lastMessageText: text, punctFastMs: 220, adaptiveQuestions: true };
    assert.equal(resolvePrivateFastMergeWaitMs(opts), 220, text);
    assert.equal(resolveSmartDirectMergeWaitMs({ ...opts, isGroup: true, reason: 'atMention', lastMessageText: '@猫 ' + text }), 220);
    assert.equal(resolveSmartDirectMergeWaitMs({ ...opts, isGroup: true, reason: 'keyword' }), 2000);
    assert.equal(resolvePrivateFastMergeWaitMs({ ...opts, adaptiveQuestions: false }), 600);
    assert.equal(resolvePrivateFastMergeWaitMs({ ...opts, punctFastMs: 0 }), 600);
  }
  for (const text of ['我不知道你是谁', '我想说🙃', '在吗', '怎么了…', '你在干嘛，', '然后，😊', '🙃🙃']) {
    assert.equal(resolvePrivateFastMergeWaitMs({ lastMessageText: text, punctFastMs: 220, adaptiveQuestions: true }), 600, text);
  }
  const question = getSt('private:77010');
  question.unread[0].text = '今晚一起打排位吗';
  scheduler.scheduleWakeV2('private:77010', 'private');
  assert.ok(question.pendingWakeDeadlineAt - Date.now() <= 220);
  clearTimeout(question.pendingWakeTimer);

  const parsed = getSt('private:77008');
  cfg.socialV2.wake.privateMessageMergeWaitMs = 600;
  parsed.unread[0] = { seq: 1, text: '我想吃米饭', receivedAt: Date.now() - 350 };
  scheduler.scheduleWakeV2('private:77008', 'private');
  assert.ok(Math.abs(parsed.pendingWakeDeadlineAt - parsed.unread[0].receivedAt - 600) <= 20);
  parsed.unread.push({ seq: 2, text: '对了，还有', receivedAt: Date.now() - 800 });
  scheduler.extendPendingMessageMergeV2('private:77008', parsed);
  assert.ok(parsed.pendingWakeDeadlineAt - Date.now() >= 550, '解析慢也要保留半句话的续发时间');
  parsed.unread.push({ seq: 3, text: '想吃什么？', receivedAt: Date.now() - 350 });
  scheduler.scheduleWakeV2('private:77008', 'private');
  assert.ok(parsed.pendingWakeDeadlineAt <= Date.now() + 5);
  clearTimeout(parsed.pendingWakeTimer);

  const multiple = getSt('group:77007');
  multiple.unread[0].userId = '222';
  multiple.unread[0].time = Date.now() - 3000;
  multiple.unread.push({ seq: 2, userId: '333', text: '对了，还有', time: Date.now() });
  multiple.pendingWakeReasons = [{ reason: 'atMention', seq: 1 }, { reason: 'nameMention', seq: 2 }];
  scheduler.replayPendingWakeReasonsV2('group:77007');
  assert.equal(multiple.pendingDirectSender, '333');
  assert.equal(multiple.pendingWakeReason, 'atMention');
  assert.ok(multiple.pendingWakeDeadlineAt - Date.now() > 500, '后续点名者的半句话仍可继续合并');
  clearTimeout(multiple.pendingWakeTimer);

  let fixedNow = Date.now();
  t.mock.method(Date, 'now', () => fixedNow);
  function busyReplay(key, reason, elapsed, merge = true) {
    cfg.socialV2.wake.messageMergeEnabled = merge;
    const st = getSt(key);
    st.lastUnreadSeq = 1;
    st.unread[0].time = fixedNow;
    busyKeys.add(key);
    scheduler.scheduleWakeV2(key, reason);
    assert.equal(st.pendingWakeReasons[0].queuedAt, fixedNow);
    busyKeys.delete(key);
    fixedNow += elapsed;
    st.unread.push({ seq: 2, text: '对了，还有', time: fixedNow });
    scheduler.replayPendingWakeReasonsV2(key);
    clearTimeout(st.pendingWakeTimer);
    return st.pendingWakeDeadlineAt - fixedNow;
  }
  assert.equal(busyReplay('private:781', 'private', 4300), 200, '排队计入最长合并窗口');
  assert.equal(busyReplay('private:782', 'private', 4700), 0, '已到上限的补发无需再等');
  assert.equal(busyReplay('private:783', 'private', 300), 600, '未到上限时保留半句等待');
  assert.equal(busyReplay('group:784', 'keyword', 2300, false), 500, '固定批次只等剩余时间');
  assert.equal(busyReplay('group:785', 'atMention', 800, false), 0);
  assert.equal(busyReplay('group:786', 'admin', 800, false), 500, '管理操作保留原窗口');
  cfg.socialV2.wake.messageMergeEnabled = true;
  const switched = getSt('group:787');
  switched.unread = [
    { seq: 1, userId: 'A', text: '在吗？', time: fixedNow - 5000 },
    { seq: 2, userId: 'B', text: '对了，还有', time: fixedNow },
  ];
  switched.pendingWakeReasons = [
    { reason: 'atMention', seq: 1, queuedAt: fixedNow - 5000 },
    { reason: 'nameMention', seq: 2, queuedAt: fixedNow },
  ];
  scheduler.replayPendingWakeReasonsV2('group:787');
  clearTimeout(switched.pendingWakeTimer);
  assert.equal(switched.pendingWakeDeadlineAt - fixedNow, 2000, '后点名者不继承前一人的积压');
  const stale = getSt('private:788');
  stale.unread = [{ seq: 2, text: '对了，还有', time: fixedNow }];
  stale.pendingWakeReasons = [{ reason: 'private', seq: 1, queuedAt: fixedNow - 5000 }];
  scheduler.replayPendingWakeReasonsV2('private:788');
  clearTimeout(stale.pendingWakeTimer);
  assert.equal(stale.pendingWakeDeadlineAt - fixedNow, 600, '已读触发消息不能抵扣新消息的窗口');
  delete cfg.socialV2.wake.punctFastWaitMs;
  function cadenceWait(key, gap, reason, text = '几点了？') {
    const st = getSt(key);
    const now = Date.now();
    st.recentMessages = Array.from({ length: 5 }, (_, n) => ({
      seq: n + 1, userId: '42', text, plain: text, receivedAt: now - (4 - n) * gap,
    }));
    st.unread = st.recentMessages.slice(-1);
    scheduler.scheduleWakeV2(key, reason);
    clearTimeout(st.pendingWakeTimer);
    return st.pendingWakeDeadlineAt - now;
  }
  assert.equal(cadenceWait('private:991', 8000, 'private'), 150);
  assert.equal(cadenceWait('group:992', 8000, 'atMention'), 150);
  assert.equal(cadenceWait('private:993', 300, 'private'), 220);
  assert.equal(cadenceWait('private:994', 8000, 'private', '对了，还有'), 600);
  assert.equal(cadenceWait('private:995', 50000, 'private'), 220);
  cfg.socialV2.fastPath.adaptiveMerge = false;
  assert.equal(cadenceWait('private:996', 8000, 'private'), 220);
  cfg.socialV2.fastPath.adaptiveMerge = true;
  cfg.socialV2.wake.punctFastWaitMs = 280;
  assert.equal(cadenceWait('private:997', 8000, 'private'), 280);
  cfg.socialV2.wake.punctFastWaitMs = 220;

  Date.now.mock.restore();
  const key = 'group:77009';
  const now = Date.now();
  const limited = getSt(key);
  cfg.socialV2.wake.maxWakePerMinute = 1;
  limited.unread[0].receivedAt = now - 700;
  limited.wakeTimes = [now - 59000];
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  await scheduler.sendWakePromptV2(key, 'keyword', now - 600);
  assert.equal(deliveries.length, 0);
  limited.unread.push({ seq: 2, text: '新消息', receivedAt: now + 100 });
  t.mock.timers.tick(1500);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].scheduledAt, now - 600);
  assert.equal(deliveries[0].retry.count, 1);
  assert.equal(deliveries[0].retry.triggerSeq, 1);
  assert.equal(deliveries[0].wakeAt - deliveries[0].retry.firstWakeAt, 1500);
});

test('Batch6-3: 入站消息段单遍并发去重解析（消除 3 次串行解析与重复 OneBot 查询）', async () => {
  let inFlight = 0;
  let maxConcurrency = 0;
  const memberCalls = [];
  const replyCalls = [];
  let fallbackQuoteSelfCalls = 0;

  const segments = [
    { type: 'reply', data: { id: '9001' } },
    { type: 'text', data: { text: ' ' } },
    { type: 'at', data: { qq: '10001' } },
    { type: 'text', data: { text: ' ' } },
    { type: 'at', data: { qq: '10002' } },
    { type: 'text', data: { text: ' ' } },
    { type: 'at', data: { qq: '10001' } },
    { type: 'text', data: { text: ' 帮我看看这个问题？' } },
  ];

  const mockResolveMember = async (_gid, qq) => {
    memberCalls.push(String(qq));
    inFlight += 1;
    maxConcurrency = Math.max(maxConcurrency, inFlight);
    await sleep(55);
    inFlight -= 1;
    return qq === '10001' ? '阿良' : '阿泽';
  };
  const mockResolveReply = async (_kind, _id, msgId) => {
    replyCalls.push(String(msgId));
    inFlight += 1;
    maxConcurrency = Math.max(maxConcurrency, inFlight);
    await sleep(55);
    inFlight -= 1;
    return {
      sender: '哈基米',
      text: '上次那段日志发我看看',
      userId: '888888',
      forwardIds: [],
      media: [],
    };
  };

  const committed = [];
  let voiceOverlap = false;
  const { transcribeIncomingVoiceSegments: realVoice } = await import('../src/group-enhancements.js');
  const voiceCalls = [];
  let releaseNative;
  const voiceBot = { call: async action => {
    voiceCalls.push(action);
    if (action === 'voice_msg_to_text') return new Promise(resolve => { releaseNative = resolve; });
    return { text: '备用转写' };
  } };
  let appendedRecord = null;
  const cfgObj = { ownerQQ: '123456', socialV2: { enabled: true, smartChime: { autoAsrEnabled: false } } };
  const handler = createIncomingCommandAndChatHandler({
    ROOT: REPO_ROOT,
    MAX_MEDIA_COUNT: 6,
    MAX_MEDIA_STORE_PER_KEY: 50,
    DSH_CONTROL_TIMEOUT_MS: 5000,
    SILENT_MARKER: '[SILENT]',
    DIRECTION_HINT: '',
    SPACE_SPLIT_HINT: '',
    getCfg: () => cfgObj,
    getState: () => ({ sessions: {} }),
    getApi: () => null,
    getBot: () => voiceBot,
    getWechatBot: () => null,
    getDshReady: () => true,
    getCurrentMode: () => 'reserved2',
    getSelfUserId: () => '888888',
    getSelfDisplayName: () => '哈基米',
    wechatHealth: {},
    sessionTransportMap: new Map(),
    qqEntityIds: { groups: new Set(), friends: new Set() },
    wechatEntityIds: { groups: new Set(), friends: new Set() },
    messageMediaStore: new Map(),
    seenForwardIds: new Set(),
    modelAppliedSessions: new Set(),
    reverse: new Map(),
    collectors: new Map(),
    sendToolSucceededSessions: new Set(),
    pendingSendToolCalls: new Map(),
    v2TurnStartAt: new Map(),
    turnLeaseNoted: new Set(),
    toolCallNames: new Map(),
    pending: new Map(),
    queued: new Map(),
    queuedHintAt: new Map(),
    sessionPromises: new Map(),
    selfRefShownSessions: new Set(),
    pendingWakeKeys: new Set(),
    wakeConfigUpdatedKeys: new Set(),
    markReadCalledKeys: new Set(),
    wakeConfigMissCount: new Map(),
    slangWindows: new Map(),
    slangExtractionCooldowns: new Map(),
    slangSubmitTimes: new Map(),
    getSocial: () => ({}),
    getSocialV2: () => ({ paused: true, conversations: new Map() }),
    bumpSessionEpoch: () => {},
    agyDailySchedule: null,
    ncmTogether: null,
    extensionManager: null,
    trpgStore: null,
    repeatChain: null,
    factCheckStore: null,
    factCheckAutoCooldown: new Map(),
    pendingFactCheckPrevCooldown: new Map(),
    pendingFactCheckByKey: new Map(),
    silenceJudge: null,
    semanticAux: null,
    convKey: (kind, id, channel) => channel + ':' + kind + ':' + id,
    matchesPlatformScopedList: () => false,
    modeAllowed: () => true,
    allowed: () => true,
    ignoredSender: () => false,
    isSessionAllowedInCurrentMode: () => true,
    resolveGroupMemberName: mockResolveMember,
    resolveReplyInfo: mockResolveReply,
    segmentsToText,
    extractMediaFromSegments: segs => Array.isArray(segs) && segs.some(x => x.type === 'record') ? [{ kind: 'audio', file: 'fixture.amr' }] : [],
    isQuoteTargetSelf: async () => {
      fallbackQuoteSelfCalls += 1;
      return false;
    },
    transcribeIncomingVoiceSegments: async opts => {
      if (opts.messageId >= 110) return realVoice(opts);
      await sleep(5);
      voiceOverlap = inFlight > 0;
      await sleep(50);
      return { transcribed: true, transcripts: [{ text: '你好' }] };
    },
    fetchOneBotAvBuffer: async () => null,
    detectAudioFormat: () => 'wav',
    readRoleState: () => ({}),
    writeRoleState: () => {},
    resolveSessionRole: () => '猫娘哈基米',
    sanitizeRoleName: (n) => n,
    currentRoleHint: () => '',
    handlePendingAnswer: async () => false,
    cancelPendingEntry: () => {},
    forgetDeliveryCursor: () => {},
    drainPromptQueue: () => {},
    cancelSocialTimers: () => {},
    clearSocialV2Timers: () => {},
    disarmPendingWakeLease: () => {},
    forgetAgentToken: () => {},
    saveSocialV2State: () => {},
    saveState: () => {},
    withTimeout: (p) => p,
    sendToQQ: async () => true,
    lastSendSucceeded: () => true,
    recordSentMessagesV2: () => {},
    appendSocialV2Message: (_key, _sender, textContent, plainContent, quoteTargetIsSelf) => {
      committed.push(plainContent);
      appendedRecord = { textContent, plainContent, quoteTargetIsSelf };
    },
    resolveSessionWakeOverrideV2: () => null,
    readThroughSeqV2: () => 1,
    acknowledgeMessagesV2: () => {},
    evaluateWakeTriggerV2: async () => null,
    isDirectedWakeReason: () => true,
    extendPendingMessageMergeV2: () => false,
    feedSlangWindow: () => {},
    sanitizeDisplayName: (s) => String(s || ''),
    sanitizeUntrustedText: (s) => String(s || ''),
    mediaHintFor: () => '',
    isGroupMutedNow: () => false,
    hasAtAllWithoutExplicitSelf: () => false,
    isSocialEnabled: () => false,
    appendRecentMessage: () => {},
    socialState: () => ({}),
    appendSummary: () => {},
    triggerActiveDurationExit: () => {},
    scheduleSocialReply: () => {},
    isDirectAddress: () => false,
    enterActive: () => {},
    buildContextBlock: () => '',
    deliverPrompt: () => {},
    sendQueueHintOnce: () => {},
    appendSocialV2Poke: () => ({ text: '' }),
    getSocialV2State: () => ({ unread: [], recentMessages: [] }),
    scheduleWakeV2: () => {},
    isPokeBlockedByOverride: () => false,
    appendActivity: () => {},
    log: () => {},
  });

  const t0 = Date.now();
  await handler.handleIncoming('group', 99001, {
    post_type: 'message',
    message_type: 'group',
    group_id: 99001,
    user_id: 23333,
    self_id: 888888,
    message_id: 'm-101',
    sender: { card: '测试群友', nickname: '测试群友' },
    message: segments,
  }, cfgObj);
  const elapsedMs = Date.now() - t0;

  assert.ok(appendedRecord, '入站消息应完成解析并写入 appendSocialV2Message');
  assert.equal(appendedRecord.textContent, '[引用 哈基米：上次那段日志发我看看] @阿良 @阿泽 @阿良 帮我看看这个问题？');
  assert.equal(appendedRecord.plainContent, '@阿良 @阿泽 @阿良 帮我看看这个问题？');
  assert.equal(appendedRecord.quoteTargetIsSelf, true, '应直接复用已拉取的 reply info 判定引用目标为自身');
  assert.deepEqual(memberCalls.sort(), ['10001', '10002'], '重复 @ 同一群友及 text/plain 双视图应严格只查 1 次');
  assert.deepEqual(replyCalls, ['9001'], '引用消息应严格只查 1 次');
  assert.equal(fallbackQuoteSelfCalls, 0, '不应再二次调用 isQuoteTargetSelf 重复查询引用');
  assert.equal(maxConcurrency, 3, '2 个唯一 @ 与 1 个 reply 应三路并发同时飞行');
  assert.ok(elapsedMs < 350, `三路各 55ms 并发解析应在 <350ms 内完成（实测 ${elapsedMs}ms）`);
  console.log(`[Batch6-Bench] single-pass segment parse: 3x55ms lookups finished in ${elapsedMs}ms (maxConcurrency=${maxConcurrency})`);

  const send = (message_id, message, channel = 'qq') => handler.handleIncoming('group', 99001, {
    group_id: 99001, user_id: 23333, self_id: 888888, _channel: channel, message_id, message,
  }, cfgObj);
  const at = { type: 'at', data: { qq: '10001' } };
  const text = value => ({ type: 'text', data: { text: value } });
  committed.length = 0;
  await Promise.all([send(101, [at, text('先')]), send(102, []), send(103, [text('后')]),
    send(104, [text('跨平台')], 'wechat')]);
  assert.deepEqual(committed, ['跨平台', '@阿良先', '后'], '同会话按接收顺序入库，空消息不能放行后续消息');
  cfgObj.socialV2.smartChime.autoAsrEnabled = true;
  const voiceStart = Date.now();
  await send(105, [at, { type: 'record', data: {} }]);
  assert.equal(voiceOverlap, true, '语音转写和昵称查询应同时进行');
  assert.equal(committed.at(-1), '@阿良[语音转写: 你好]');
  console.log('[Perf6] concurrent voice + nickname (55ms each):', Date.now() - voiceStart, 'ms');
  const recalled = send(106, [at, text('撤回')]);
  handler.recallIncoming({ group_id: 99001, message_id: 106 });
  await send(107, [text('继续')]);
  assert.ok(inFlight > 0, '撤回后无需继续等昵称');
  await recalled;
  assert.equal(committed.at(-1), '继续');
  assert.ok(!committed.includes('@阿良撤回'));
  const invalid = { get type() { throw new Error('fixture_error'); } };
  await Promise.all([assert.rejects(send(108, [invalid]), /fixture_error/), send(109, [text('异常后')])]);
  assert.equal(committed.at(-1), '异常后');

  const started = Date.now();
  const voice = send(110, [{ type: 'record', data: { file: 'fixture.amr' } }]);
  const next = send(111, [text('后续文字')]);
  const another = send(112, [text('又一条')]);
  const timer = setTimeout(() => releaseNative({ text: '原生转写' }), 900);
  try {
    await Promise.all([voice, next, another]);
    console.log('[voice queue ms]', Date.now() - started, voiceCalls);
    assert.deepEqual(voiceCalls, ['voice_msg_to_text', 'get_record']);
    assert.deepEqual(committed.slice(-3), ['[语音转写: 备用转写]', '后续文字', '又一条']);
  } finally {
    clearTimeout(timer);
    releaseNative({ text: '迟到转写' });
  }

  // 直接校验 parseIncomingMessageSegments 对纯字符串与无引用消息的零开销路径
  const quick = await parseIncomingMessageSegments('纯文本消息');
  assert.equal(quick.textContent, '纯文本消息');
  assert.equal(quick.plainContent, '纯文本消息');
  assert.equal(quick.quoteTargetIsSelf, false);
});

test('Batch6-4: 无磁盘日志续聊内存轨迹基线缓存（免除发车前阻塞 GetCascadeTrajectory）+ 步数回缩自愈 + 控制台配置暴露', async () => {
  const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-b6-trajcache-'));
  try {
    await writeMockDaemonDiscovery(tmpHome, 56644);
    const convId = 'cas-b6-nodisk-conv';

    let serverSteps = [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: '历史问题0' }] } },
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: '历史回答0' } },
    ];
    let isRunning = false;
    let currentTurnPreSendTrajCalls = 0;
    let sendDispatchedInTurn = false;
    let nextReplyText = '第一轮续聊回复';
    let shrinkOnNextSend = false;

    const mockFetch = async (urlStr) => {
      const u = String(urlStr);
      const method = u.split('/').pop();
      if (method === 'GetWorkspaceInfos') {
        return { ok: true, status: 200, text: async () => JSON.stringify({ workspaceInfos: [] }) };
      }
      if (method === 'UpdateConversationAnnotations' || method === 'UpdateConversation') {
        return { ok: true, status: 200, text: async () => JSON.stringify({}) };
      }
      if (method === 'GetCascadeTrajectory') {
        if (!sendDispatchedInTurn) currentTurnPreSendTrajCalls += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            status: isRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
            trajectory: { steps: serverSteps },
          }),
        };
      }
      if (method === 'SendUserCascadeMessage') {
        sendDispatchedInTurn = true;
        isRunning = true;
        const replySnapshot = nextReplyText;
        setTimeout(() => {
          if (shrinkOnNextSend) {
            serverSteps = [
              { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: '回缩后提问' }] } },
              {
                type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                status: 'CORTEX_STEP_STATUS_DONE',
                plannerResponse: { response: replySnapshot },
              },
            ];
          } else {
            serverSteps = [
              ...serverSteps,
              { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: '新提问' }] } },
              {
                type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                status: 'CORTEX_STEP_STATUS_DONE',
                plannerResponse: { response: replySnapshot },
              },
            ];
          }
          isRunning = false;
        }, 20);
        return { ok: true, status: 200, text: async () => JSON.stringify({}) };
      }
      if (method === 'GetConversation') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            state: { runState: isRunning ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' },
            annotations: { archived: true },
          }),
        };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({}) };
    };

    // 第 1 次续聊（缓存未命中）：发车前执行 1 次 GetCascadeTrajectory 探底，回合结束写入缓存 (rawLen=4)
    currentTurnPreSendTrajCalls = 0;
    sendDispatchedInTurn = false;
    nextReplyText = '第一轮无盘续聊回复';
    const r1 = await executeClientLsTurn({
      workspaceDir: REPO_ROOT,
      stateDir: tmpHome,
      conversationId: convId,
      sessionKey: 'group:88001',
      model: 'gemini-4-hydrogen-low',
      promptText: '第一句续聊',
      homeDir: tmpHome,
      fetchImpl: mockFetch,
      log: () => {},
    });
    assert.equal(currentTurnPreSendTrajCalls, 1);
    assert.equal(r1.timings.usedCachedTrajBaseline, false);
    assert.equal(r1.response, '第一轮无盘续聊回复');

    // 第 2 次续聊（命中内存轨迹基线缓存）：发车前 0 次 GetCascadeTrajectory，直发 SendUserCascadeMessage！
    currentTurnPreSendTrajCalls = 0;
    sendDispatchedInTurn = false;
    nextReplyText = '第二轮命中基线缓存零探底直发';
    const r2 = await executeClientLsTurn({
      workspaceDir: REPO_ROOT,
      stateDir: tmpHome,
      conversationId: convId,
      sessionKey: 'group:88001',
      model: 'gemini-4-hydrogen-low',
      promptText: '第二句续聊',
      homeDir: tmpHome,
      fetchImpl: mockFetch,
      log: () => {},
    });
    assert.equal(currentTurnPreSendTrajCalls, 0, '命中 TRAJECTORY_BASELINE_CACHE 时发车前不得再阻塞调用 GetCascadeTrajectory');
    assert.equal(r2.timings.usedCachedTrajBaseline, true);
    assert.equal(r2.response, '第二轮命中基线缓存零探底直发');
    assert.equal(r2.timings.trajectoryStepsScanned, 2, '续聊只遍历本轮新增的用户输入和回答');

    // 第 3 次续聊（模拟服务端步数异常回缩 < 缓存基线 6 -> 自动归零游标自愈，不丢回复）
    currentTurnPreSendTrajCalls = 0;
    sendDispatchedInTurn = false;
    shrinkOnNextSend = true;
    nextReplyText = '第三轮步数回缩自愈成功';
    const r3 = await executeClientLsTurn({
      workspaceDir: REPO_ROOT,
      stateDir: tmpHome,
      conversationId: convId,
      sessionKey: 'group:88001',
      model: 'gemini-4-hydrogen-low',
      promptText: '第三句续聊',
      homeDir: tmpHome,
      fetchImpl: mockFetch,
      log: () => {},
    });
    assert.equal(currentTurnPreSendTrajCalls, 0);
    assert.equal(r3.timings.usedCachedTrajBaseline, false, '检测到服务端步数回缩后应自动撤销旧基线标记并自愈');
    assert.equal(r3.response, '第三轮步数回缩自愈成功');

    // 校验默认配置、/api/socialV2/config 热切换、/api/system/client-ls-speedup 摘要接口与控制台开关
    const cfgFile = path.join(tmpHome, 'config.json');
    await fs.promises.writeFile(cfgFile, JSON.stringify({ ownerQQ: '10001' }), 'utf8');
    const cfgGuard = createConfigAndTokenGuard({
      ROOT: tmpHome,
      safeResolveAgyBinary: () => '',
      setRoleInjectMaxChars: () => {},
      log: () => {},
    });
    const loadedCfg = cfgGuard.loadConfig();
    assert.equal(loadedCfg.socialV2.fastPath.debouncePrewarm, true);
    assert.equal(loadedCfg.socialV2.fastPath.punctFastDebounce, true);
    assert.equal(loadedCfg.socialV2.fastPath.streamClosedShort, true);
    assert.equal(loadedCfg.socialV2.fastPath.adaptiveQuestions, true);

    const socialRoutes = createSocialV2CoreRoutes({
      ROOT: tmpHome,
      cfg: loadedCfg,
      socialV2: { paused: false, conversations: new Map() },
      readConfigObject: () => JSON.parse(fs.readFileSync(cfgFile, 'utf8')),
      atomicWriteJson: (fp, obj) => fs.writeFileSync(fp, JSON.stringify(obj, null, 2), 'utf8'),
      log: () => {},
    });
    let socialUpdateOut = null;
    await socialRoutes(
      { method: 'POST', headers: {} },
      {},
      new URL('http://localhost/api/socialV2/config'),
      {
        readBody: async () => ({ fastPath: { punctFastDebounce: false, streamClosedShort: false, adaptiveQuestions: false, voiceQueueOverlap: false } }),
        sendJson: (payload) => { socialUpdateOut = payload; },
      },
    );
    assert.equal(socialUpdateOut?.ok, true);
    assert.equal(loadedCfg.socialV2.fastPath.punctFastDebounce, false);

    const sysRoutes = createUsageAndSystemRoutes({
      getCfg: () => loadedCfg,
      CODE_ROOT: REPO_ROOT,
      ROOT: tmpHome,
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      tokenLedger: {},
      promptAudit: {},
      runtimeMetrics: { getSnapshot: () => ({ clientLsSpeedup: { turns: 0 } }) },
      silenceJudge: {},
      getDefaultModel: () => 'flash',
      priceTable: { symbol: '¥' },
      getLocalVersionInfo: () => ({}),
      getInstalledPluginDir: () => tmpHome,
      checkPluginUpdate: async () => ({}),
      performOnlineUpdate: async () => ({}),
      discoverClientLanguageServer: async () => null,
      callClientLsRpc: async () => ({}),
      saveState: () => {},
      saveSocialV2State: () => {},
      releaseLock: () => {},
      spawnDetached: () => ({ unref() {} }),
      appendActivity: () => {},
      log: () => {},
    });
    let speedupSummary = null;
    await sysRoutes(
      { method: 'GET', headers: {} },
      {},
      new URL('http://localhost/api/system/client-ls-speedup'),
      {
        readBody: async () => ({}),
        sendJson: (payload) => { speedupSummary = payload; },
      },
    );
    assert.equal(speedupSummary?.ok, true);
    assert.equal(speedupSummary?.fastPath?.debouncePrewarm, true);
    assert.equal(speedupSummary?.fastPath?.punctFastDebounce, false);
    for (const k of ['streamClosedShort', 'adaptiveQuestions', 'voiceQueueOverlap']) {
      assert.equal(speedupSummary.fastPath[k], false);
      assert.equal(cfgGuard.loadConfig().socialV2.fastPath[k], false);
    }

    const consoleHtml = await fs.promises.readFile(path.join(REPO_ROOT, 'public/console.html'), 'utf8');
    for (const k of ['streamClosedShort', 'adaptiveQuestions', 'debouncePrewarm', 'voiceQueueOverlap']) {
      assert.ok(consoleHtml.includes(`data-cls-fp="${k}"`));
    }
    assert.ok(consoleHtml.includes('data-cls-fp="punctFastDebounce"'), 'console.html 应包含完句极速防抖 (220ms) 开关');
  } finally {
    await fs.promises.rm(tmpHome, { recursive: true, force: true });
  }
});


test('无盘轨迹使用原始索引，生成与审批步骤原位更新，工具和用量仅消费一次', () => {
  const history = Array.from({ length: 2000 }, () => ({
    get type() { throw new Error('不得扫描已完成的历史'); },
  }));
  const reader = createTrajectoryReader(history.length);
  const steps = [...history, null, { type: 'CORTEX_STEP_TYPE_USER_INPUT' }, {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'GENERATING',
    plannerResponse: { response: '正在生成', toolCalls: [{ name: 'demo', argumentsJson: '{"id":7}' }] },
    metadata: { modelUsage: { inputTokens: 9, outputTokens: 2 } },
  }];
  assert.deepEqual(reader.read(steps), []);
  assert.equal(reader.next, 2002);
  assert.equal(reader.progressed, false);
  steps.at(-1).status = 'DONE';
  steps.push({ type: 'CORTEX_STEP_TYPE_MCP_TOOL', status: 'WAITING_FOR_APPROVAL' });
  const [message] = reader.read(steps);
  assert.equal(message.step_index, 2002);
  assert.equal(message.input_tokens, 9);
  assert.deepEqual(message.tool_calls[0].args, { id: 7 });
  assert.deepEqual(reader.read(steps), []);
  steps.at(-1).status = 'FAILED';
  steps.push({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'DONE', plannerResponse: { response: '结束' } });
  const tail = reader.read(steps);
  assert.deepEqual(tail.map(e => e.step_index), [2003, 2004]);
  assert.equal(tail[0].status, 'ERROR');
  assert.equal(tail[1].content, '结束');
  const before = reader.scanned;
  for (let i = 0; i < 100; i++) assert.deepEqual(reader.read(steps), []);
  assert.equal(reader.scanned, before);
});

test('无盘轨迹中滞后的工具回执不拦截最终答复，晚到的回执仍按原顺序配对', () => {
  const reader = createTrajectoryReader();
  const steps = [
    { type: 'CORTEX_STEP_TYPE_MCP_TOOL', status: 'RUNNING' },
    { type: 'CORTEX_STEP_TYPE_MCP_TOOL', status: 'FAILED' },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'GENERATING', plannerResponse: { response: '草稿' } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'DONE', plannerResponse: { response: '最终答复' } },
  ];
  assert.deepEqual(reader.read(steps).map(e => e.content), ['最终答复']);
  assert.deepEqual(reader.read(steps), []);
  steps[0].status = 'DONE';
  steps[2].status = 'DONE';
  assert.deepEqual(reader.read(steps).map(e => [e.step_index, e.status]), [[0, 'DONE'], [1, 'ERROR']]);
  assert.deepEqual(reader.read(steps), []);
});

test('perf3 审查修复回归 1: 无盘轨迹同拍工具完成与下一步正文流式输出保持因果顺序，冲刺采样命中思考熔断即刻退出', async () => {
  const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-b6-audit1-'));
  try {
    await writeMockDaemonDiscovery(tmpHome, 56681);
    const events = [];
    let trajCalls = 0;
    let isRunning = true;
    const steps = [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: '查一下再回' }] } },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: { toolCalls: [{ id: 'tc1', name: 'call_mcp_tool', args: { ToolName: 'qq_send_message' } }] },
      },
      { type: 'CORTEX_STEP_TYPE_MCP_TOOL', status: 'CORTEX_STEP_STATUS_RUNNING' },
    ];
    const mockFetch = async (urlStr) => {
      const method = String(urlStr).split('/').pop();
      if (method === 'GetWorkspaceInfos') return { ok: true, status: 200, text: async () => JSON.stringify({ workspaceInfos: [] }) };
      if (method === 'CreateConversation') return { ok: true, status: 200, text: async () => JSON.stringify({ conversationId: 'cas-audit-order' }) };
      if (method === 'GetConversation') {
        return { ok: true, status: 200, text: async () => JSON.stringify({ state: { runState: isRunning ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' }, annotations: { archived: true } }) };
      }
      if (method === 'GetCascadeTrajectory') {
        trajCalls += 1;
        if (trajCalls === 2) {
          steps[2].status = 'CORTEX_STEP_STATUS_FAILED';
          steps.push({
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            status: 'CORTEX_STEP_STATUS_GENERATING',
            plannerResponse: { response: '<cat-reply seq="1">降级直出</cat-reply>' },
          });
        } else if (trajCalls >= 3) {
          steps[3].status = 'CORTEX_STEP_STATUS_DONE';
          isRunning = false;
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: isRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE', trajectory: { steps } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({}) };
    };

    await executeClientLsTurn({
      workspaceDir: REPO_ROOT,
      stateDir: tmpHome,
      sessionKey: 'group:88901',
      model: 'flash',
      promptText: '测试因果顺序',
      homeDir: tmpHome,
      fetchImpl: mockFetch,
      onToolCall: (_step, name) => events.push(`call:${name}`),
      onToolResult: (_step, name, _res, isErr) => events.push(`result:${name}:${isErr}`),
      onTextDelta: (delta) => events.push(`delta:${delta}`),
      log: () => {},
    });
    const resIdx = events.findIndex((x) => x.startsWith('result:call_mcp_tool:true'));
    const deltaIdx = events.findIndex((x) => x.startsWith('delta:<cat-reply'));
    assert.ok(resIdx > 0 && deltaIdx > resIdx, `工具完成回执必须先于下一步流式正文送达: ${events.join(' -> ')}`);

    // 冲刺采样期间 GetConversation 慢阻塞 450ms，但第 1 次 Trajectory 已超限熔断 -> 立即唤醒退出，不等满 450ms
    const guardFetch = async (urlStr) => {
      const method = String(urlStr).split('/').pop();
      if (method === 'GetWorkspaceInfos') return { ok: true, status: 200, text: async () => JSON.stringify({ workspaceInfos: [] }) };
      if (method === 'CreateConversation') return { ok: true, status: 200, text: async () => JSON.stringify({ conversationId: 'cas-audit-guard' }) };
      if (method === 'GetConversation') {
        await sleep(120);
        return { ok: true, status: 200, text: async () => JSON.stringify({ state: { runState: 'RUN_STATE_RUNNING' }, annotations: { archived: true } }) };
      }
      if (method === 'GetCascadeTrajectory') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            status: 'CASCADE_RUN_STATUS_RUNNING',
            trajectory: {
              steps: [
                { type: 'CORTEX_STEP_TYPE_USER_INPUT' },
                { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_GENERATING', plannerResponse: { thinking: '思'.repeat(200) } },
              ],
            },
          }),
        };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({}) };
    };
    const tGuard = Date.now();
    await assert.rejects(
      () => executeClientLsTurn({
        workspaceDir: REPO_ROOT,
        stateDir: tmpHome,
        sessionKey: 'group:88902',
        model: 'flash',
        promptText: '测试冲刺熔断',
        homeDir: tmpHome,
        fetchImpl: guardFetch,
        maxThinkingChars: 80,
        onTextDelta: () => {},
        log: () => {},
      }),
      (err) => err?.thinkingGuardTripped === true,
    );
    assert.ok(Date.now() - tGuard < 600, '冲刺期触发思考字数熔断后应在单拍内快速退出');
  } finally {
    await fs.promises.rm(tmpHome, { recursive: true, force: true });
  }
});

test('perf3 审查修复回归 2: scheduledAt 之后路人插话不冲掉本轮 wakeTiming，预算截断不切碎 UTF-16 代理对且保留角色卡空行', async () => {
  const now = Date.now();
  const wakeState = {
    agentToken: 'tok-w2',
    lastUnreadSeq: 2,
    unread: [
      { seq: 1, messageId: 'm1', sender: '点名者', userId: '2001', text: '@哈基米 在吗？', plain: '@哈基米 在吗？', isSelf: false, receivedAt: now - 300, time: now - 290 },
      { seq: 2, messageId: 'm2', sender: '路人甲', userId: '2002', text: '路过冒泡', plain: '路过冒泡', isSelf: false, receivedAt: now - 40, time: now - 35 },
    ],
    recentMessages: [],
    wakeConfig: { mode: 'diving', infinite: true, triggers: { atMention: true } },
  };
  let capturedPromptCall = null;
  const queue = createSendChainAndPromptQueue({
    SEND_TIMEOUT_MS: 5000,
    QUEUE_MAX: 20,
    KNOWN_AGENT_TOKENS: new Set(),
    EXTRA_PROTECTED_TOKENS: new Set(),
    cfg: { agy: { maxPromptChars: 28000 }, socialV2: { enabled: true, fastPath: { enabled: true, debouncePrewarm: false } } },
    api: {
      getSessionContextStats: () => ({ exists: true, conversationId: 'c1', convTurns: 2, rotationCount: 0 }),
      checkAndRotateIfNeeded: () => ({ rotated: false }),
      sessions: {
        prompt: async (payload) => {
          capturedPromptCall = payload;
          return { result: { ok: true, value: {} } };
        },
      },
    },
    isAgyBackend: true,
    social: { exitingSessions: new Set(), recentMessages: new Map() },
    socialV2: { paused: false, conversations: new Map([['group:99100', wakeState]]) },
    botPermissions: { evaluate: () => ({ allowed: true }) },
    sqliteMemory: null,
    semanticAux: null,
    sharedMemory: { buildPromptInjection: () => '' },
    promptAudit: { record: () => {} },
    elasticRollover: null,
    wechatHealth: {},
    pendingWakeKeys: new Set(),
    pendingCarryoverReasons: new Map(),
    queued: new Map(),
    turnNoticeTimes: new Map(),
    promptQueues: new Map(),
    getBot: () => null,
    getBotForKey: () => null,
    isWechatKey: () => false,
    getState: () => ({ sessions: { 'group:99100': 'sess-99100' } }),
    getDshReady: () => true,
    getCurrentMode: () => 'reserved2',
    getSelfUserId: () => '888888',
    getSelfDisplayName: () => '哈基米',
    getSelfNickname: () => '哈基米',
    hasKnownTokenFragment: () => false,
    redactSensitiveText: (s) => s,
    canonicalV2Key: (k) => k,
    allowed: () => true,
    isOwnerQqSessionKey: () => false,
    rememberSelfSentMessageId: () => {},
    markGroupMuted: () => {},
    sessionPolicy: () => 'allow',
    isSessionAllowedInCurrentMode: () => true,
    readRoleState: () => ({ mode: 'normal', role: '猫娘' }),
    resolveSessionRole: () => '猫娘',
    isDirectedAtAi: () => true,
    saveSocialV2State: () => {},
    proactiveTargetEnabled: () => false,
    disarmPendingWakeLease: () => {},
    ensureSession: async () => 'sess-99100',
    enqueueForRetry: () => {},
    getSocialV2State: () => wakeState,
    extractContextQueryV2: () => '@哈基米 在吗？',
    buildWakePromptV2: () => '【目标会话】group:99100\n\n',
    buildWakeSnapshotV2: () => ({
      readThroughSeq: 2,
      partial: false,
      messages: wakeState.unread,
      recent: [],
    }),
    preCacheWakeSnapshotImages: async () => [],
    wakeReasonSeq: () => 1,
    currentRoleHint: () => '',
    buildContextBlock: () => '',
    withSlangContext: (t) => t,
    resolveMediaList: async () => [],
    isCurrentSession: () => true,
    noteModelMessagesV2: () => {},
    auditAndSend: async () => {},
    roleCardSignature: () => 'sig',
    roleInjectStore: () => ({}),
    saveRoleInjectStore: () => {},
    roleHintForMode: () => '',
    convertExampleSpacesToComma: (s) => s,
    appendActivity: () => {},
    log: () => {},
  });

  await queue.deliverPromptNow('group:99100', '', {
    wakeReason: 'atMention:1',
    scheduledAt: now - 120,
    wakeAt: now,
  });
  assert.ok(capturedPromptCall?.wakeTiming, '路人在 scheduledAt 后插话时不得丢失本轮 wakeTiming');
  assert.equal(capturedPromptCall.wakeTiming.receivedAt, now - 300, '应回溯匹配触发窗口内的最后一条用户消息 seq=1');

  // 校验 buildWakePromptV2 maxPromptChars 截断：绝不产生孤立 UTF-16 代理对，且角色卡截断后与后续区块保留双换行分隔
  const emojiRole = '🐱✨'.repeat(300);
  const stMap = new Map([['group:99101', wakeState]]);
  const scheduler = createWakePromptAndScheduler({
    TURN_BUSY_LEASE_MS: 60_000,
    MAX_SEEN_MESSAGE_IDS: 500,
    cfg: { socialV2: { enabled: true, fastPath: { enabled: true } } },
    socialV2: { paused: false, conversations: stMap },
    sqliteMemory: { buildPromptInjection: () => '' },
    runtimeDb: null,
    sharedMemory: { buildPromptInjection: () => '' },
    refImageStore: { getStudioConfig: () => ({ provider: 'none' }), matchByText: () => [] },
    companionState: { buildPromptLine: () => '' },
    agyDailySchedule: { buildPromptInjection: () => '', getActiveStudioLinkText: () => '' },
    groupStyleManager: { buildPromptInjection: () => '' },
    ncmTogether: null,
    semanticAux: null,
    extensionManager: null,
    ownerProactiveScheduler: { getOwnerProactiveSchedule: () => ({}) },
    seenMessageIds: new Set(),
    selfRefShownSessions: new Set(),
    activeTurnReadOnlyLeases: new Map(),
    hostLookupUsedKeys: new Set(),
    pendingFactCheckByKey: new Map(),
    pendingNcmEventByKey: new Map(),
    pendingWakeKeys: new Set(),
    wakeConfigUpdatedKeys: new Set(),
    markReadCalledKeys: new Set(),
    wakeConfigMissCount: new Map(),
    messageMediaStore: new Map(),
    promptQueues: new Map(),
    v2TurnStartAt: new Map(),
    collectors: new Map(),
    turnLeaseNoted: new Set(),
    getState: () => ({ sessions: {} }),
    getCurrentMode: () => 'reserved2',
    getSelfUserId: () => '888888',
    getStickerEntries: () => [],
    canonicalV2Key: (k) => k,
    allowed: () => true,
    isOwnerQqSessionKey: () => false,
    getSocialV2State: () => wakeState,
    saveSocialV2State: () => {},
    rememberSeenForwardIds: () => [],
    onOwnerPrivateIncomingV2: () => {},
    appendSocialV2PokeImpl: () => {},
    isGroupMutedNow: () => false,
    hasAtAllWithoutExplicitSelf: () => false,
    resolveSessionWakeOverrideV2: () => null,
    getSelfNickCandidates: () => ['哈基米'],
    isDirectedAtAi: () => true,
    confirmedSlangListV2: () => [],
    isCliProcessIdentityBound: () => false,
    resolveSessionRole: () => '哈基米',
    roleForWake: () => ({ full: true, text: emojiRole }),
    selfIdentityTextV2: () => '【你的身份】哈基米\n\n',
    extractContextQueryV2: () => '在吗',
    formatMemoryV2: () => '',
    resolveSessionPromptHintsV2: () => ({ participationHintEnabled: false, proactiveHintEnabled: false }),
    formatParticipationV2: () => '',
    getVisibleStickerEntries: () => [],
    v2ToolEnabled: () => false,
    replyTimingV2: () => ({ remainingQuietMs: 0, quietMs: 0 }),
    formatInitialPromptV2: () => '',
    buildTimeSenseLine: () => '',
    ensureOwnerProactiveState: () => ({}),
    wakeReasonSeq: () => 1,
    findV2MessageBySeq: () => null,
    rollbackFactCheckAutoCooldown: () => {},
    clearPendingFactCheckCooldown: () => {},
    isSessionAllowedInCurrentMode: () => true,
    armPendingWakeLease: () => {},
    disarmPendingWakeLease: () => {},
    clearAllPendingWakeLeases: () => {},
    deliverPrompt: () => {},
    ensureWakeableV2: () => {},
    scheduleOwnerProactiveV2: () => {},
    clearOwnerAlarmTimers: () => {},
    log: () => {},
  });
  for (const budget of [520, 521, 522, 523]) {
    const audit = {};
    const trimmed = scheduler.buildWakePromptV2('group:99101', 'atMention:1', {
      maxPromptChars: budget,
      directSeq: 2,
      auditSections: audit,
    });
    assert.ok(trimmed.length <= budget, `裁剪后长度 ${trimmed.length} 必须 <= 预算 ${budget}`);
    assert.equal(trimmed.isWellFormed(), true, `预算 ${budget} 裁剪不得切出孤立 UTF-16 代理对`);
    if (audit.role) {
      assert.ok(audit.role.endsWith('\n\n'), '被截断的角色卡末尾应保留双换行分隔，避免粘连下一区块标题');
    }
  }
});

test('perf3 审查修复回归 3: closed 短回复遇到新到未读消息时同步跳过抢发，不锁死后续步骤流式状态且不上报虚假 splitMode', async () => {
  const st = {
    agentToken: 'tok-m3',
    unread: [
      { seq: 1, messageId: 'm1', text: '在吗', plain: '在吗', isSelf: false },
      { seq: 2, messageId: 'm2', text: '刚补了一句', plain: '刚补了一句', isSelf: false },
    ],
    recentMessages: [],
    sendTimes: [],
    wakeConfig: { mode: 'diving', infinite: true, noActionCount: 0, triggers: { atMention: true } },
    lastActionAt: 0,
    lastAiReplyAt: 0,
  };
  const sentPayloads = [];
  const metricRecords = [];
  const mux = createMuxAndNoticeRuntime({
    APPROVE_WORDS: new Set(['通过']),
    REJECT_WORDS: new Set(['拒绝']),
    DSH_CONTROL_TIMEOUT_MS: 5000,
    SILENT_TURN_TIMEOUT_MS: 60000,
    SILENT_MARKER: '[SILENT]',
    getCfg: () => ({ socialV2: { enabled: true, fastPath: { enabled: true, streamFirstBubble: true, streamClosedShort: true }, send: { burstEnabled: true, fastReturnAfterFirst: false } } }),
    getState: () => ({ sessions: { 'group:99200': 'sess-99200' } }),
    getApi: () => ({ emitLive: () => {}, getSessionContextStats: () => null }),
    getIsAgyBackend: () => true,
    getCurrentMode: () => 'reserved2',
    getSocial: () => ({ silentTurns: new Map(), exitingSessions: new Set() }),
    getSocialV2: () => ({ paused: false, conversations: new Map([['group:99200', st]]) }),
    getSlangEntries: () => [],
    reverse: new Map([['sess-99200', 'group:99200']]),
    pending: new Map(),
    collectors: new Map(),
    v2TurnStartAt: new Map(),
    turnLeaseNoted: new Set(),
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
    pendingWakeKeys: new Set(),
    activeTurnReadOnlyLeases: new Map(),
    hostLookupUsedKeys: new Set(),
    activeWaits: new Map(),
    sqliteMemory: null,
    elasticRollover: null,
    botPermissions: { evaluate: () => ({ allowed: true }), resetTurnCounters: () => {} },
    runtimeMetrics: { recordTurnOutcome: (rec) => metricRecords.push(rec) },
    withTimeout: (p) => p,
    convKey: () => 'group:99200',
    canonicalV2Key: (k) => k,
    saveSocialV2State: () => {},
    getSocialV2State: () => st,
    sendToQQ: async () => true,
    sendBurstToQQ: async () => true,
    planSocialTimeline: (t) => ({ main: [t] }),
    lastSendSucceeded: () => true,
    markTurnStarted: () => {},
    markTurnDelivered: () => {},
    refreshMode: async () => {},
    refreshPresetList: async () => {},
    reconcileSessionPolicies: () => {},
    handleSessionSnapshot: async () => {},
    recordSessionUsage: () => {},
    isCurrentSession: () => true,
    isSendToolName: () => false,
    sanitizeToolArgs: (x) => x,
    appendToolLog: () => {},
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    shouldBlockSilentReply: () => false,
    shouldAuditKey: () => false,
    hasKnownTokenFragment: () => false,
    isSleepingConfigV2: () => false,
    preSleepWaitBlockedV2: () => false,
    readThroughSeqV2: () => 1,
    requestedReadThroughSeqV2: (_st, a) => a.throughSeq,
    acknowledgeMessagesV2: () => 1,
    ensureWakeableV2: () => {},
    cancelReplyCheckV2: () => {},
    scheduleReplyCheckV2: () => {},
    resolveReplyTargetV2: async () => null,
    sendStickerV2: async () => ({}),
    computeGapsV2: () => [0],
    sendMessagesV2: async (_k, msgs) => { sentPayloads.push([...msgs]); return [...msgs]; },
    recordSentMessagesV2: () => {},
    armPendingWakeLease: () => {},
    disarmPendingWakeLease: () => {},
    clearAllPendingWakeLeases: () => {},
    deliverPrompt: async () => ({ ok: true }),
    buildWakeReminderPromptV2: () => '',
    defaultWakeConfigV2: () => st.wakeConfig,
    replayPendingWakeReasonsV2: () => {},
    onOwnerProactiveTurnEndedV2: () => {},
    onOwnerRawSleepTagV2: () => {},
    isSilentMarker: () => false,
    isSocialEnabled: () => false,
    socialState: () => ({}),
    isTimerWakeReason: () => false,
    reportTurnFailure: async () => {},
    cleanupOrphanLearnerSession: () => {},
    resetThinkingGuardWakeConfig: () => {},
    isInternalSummaryOutput: () => false,
    onStreamFinally: () => {},
    sleep,
    appendActivity: () => {},
    log: () => {},
  });

  const sid = 'sess-99200';
  await mux.processMuxEnvelope({ payload: { type: 'session/event', sessionId: sid, event: { type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1, turnId: 't-1' } } } });
  // Step 0 输出了单句闭合 <cat-reply seq="1">你好</cat-reply>，但此时 st.unread 末尾已是 seq=2 -> closed 抢发必须同步跳过，不锁死 queuedRawCount
  const closedTag = '<cat-reply seq="1">你好</cat-reply>';
  await mux.processMuxEnvelope({ payload: { type: 'session/event', sessionId: sid, event: { type: 'assistant/text_delta', seq: 2, data: { turn: 1, step: 0, delta: closedTag, fullText: closedTag } } } });
  assert.equal(sentPayloads.length, 0, '存在新未读 seq=2 时不得提前流式抢发 seq=1 的单句闭合标签');

  // Case A: 若本轮不走流式、直接由 turn/end 统一收尾发送，streamedFirstBubble 为 false 且 streamSplitMode 必须为空串而非残留 closed
  await mux.processMuxEnvelope({ payload: { type: 'session/event', sessionId: sid, event: { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: closedTag }] } } } } });
  await mux.processMuxEnvelope({ payload: { type: 'session/event', sessionId: sid, event: { type: 'turn/end', seq: 4, data: { turn: 1, turnId: 't-1', reason: { kind: 'completed' } } } } });
  assert.equal(sentPayloads.length, 1, '应在 turn/end 正常发送一次');
  assert.equal(metricRecords.length, 1);
  assert.equal(metricRecords[0].streamedFirstBubble, false);
  assert.equal(metricRecords[0].streamSplitMode, '', '未实际触发流式抢发时 streamSplitMode 不得虚报为 closed');

  // Case B: 若同回合后续 step 1 继续输出显式 || 多气泡回复，queuedRawCount 未被 step 0 污染，仍可正常推进 stepIndex 实时抢发首泡
  await mux.processMuxEnvelope({ payload: { type: 'session/event', sessionId: sid, event: { type: 'turn/start', seq: 5, time: Date.now(), data: { turn: 2, turnId: 't-2' } } } });
  await mux.processMuxEnvelope({ payload: { type: 'session/event', sessionId: sid, event: { type: 'assistant/text_delta', seq: 6, data: { turn: 2, step: 0, delta: closedTag, fullText: closedTag } } } });
  assert.equal(sentPayloads.length, 1);
  const multiStep1 = '<cat-reply seq="2">刚看到补充||马上回你</cat-reply>';
  await mux.processMuxEnvelope({ payload: { type: 'session/event', sessionId: sid, event: { type: 'assistant/text_delta', seq: 7, data: { turn: 2, step: 1, delta: multiStep1, fullText: multiStep1 } } } });
  await sleep(10);
  assert.equal(sentPayloads.length, 2, '后续 step 1 不得被跳过的 step 0 锁死流式抢发');
  assert.deepEqual(sentPayloads[1], ['刚看到补充']);
});

test('备用 LS 会话按访问顺序保留，到期回收不误伤已晋升会话', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const client = new AgyApiClient({ backendMode: 'client-ls', warmIdleTtlMs: 10000 });
  const closed = [];
  client._closeLsStandby = sid => { closed.push(sid); client._takeLsStandby(sid); };
  for (const sid of ['a', 'b']) {
    client._sessions.set(sid, { model: 'flash', convTurns: 2 });
    client._storeLsStandby(sid, { requestedModel: 'flash', cascadeId: sid, createdAt: Date.now() });
  }
  assert.equal(client.prepareStandbySession('a').reused, true);
  assert.deepEqual([...client._standbyClientLsCascades.keys()], ['b', 'a']);
  client._takeLsStandby('a');
  t.mock.timers.tick(10001);
  assert.deepEqual(closed, ['b']);
  assert.equal(client._standbyClientLsCascades.size, 0);
});

test('QQ 回执与队列冷却分离，降级分段不重复等待，嵌套发送仍串行', async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const sent = [];
  const results = [];
  let release;
  const send = async id => {
    sent.push([id, Date.now() - start]);
    if (id === 11) await new Promise(resolve => { release = resolve; });
    if (id === 12) throw new Error('模拟发送失败');
    return { message_id: sent.length };
  };
  const bot = { sendGroupMessage: send, sendPrivateMessage: send, call: () => send(15) };
  const queue = createSendChainAndPromptQueue({
    cfg: { sendDelayMs: 300, socialV2: { longForward: { enabled: true, minChars: 1000 } } },
    SEND_TIMEOUT_MS: 5000, KNOWN_AGENT_TOKENS: new Set(), EXTRA_PROTECTED_TOKENS: new Set(),
    hasKnownTokenFragment: () => false, getBot: () => bot, sessionPolicy: () => 'allow',
    isSessionAllowedInCurrentMode: () => true, rememberSelfSentMessageId() {}, log() {},
    canonicalV2Key: key => key.replace(/^qq:/, ''),
    botPermissions: { evaluate: ({ groupId }) => ({ allowed: groupId === '15' }) },
  });
  const track = (key, msg, options) => queue.sendToQQ(key, msg, options)
    .then(ok => results.push([key, ok, Date.now() - start]));
  const long = '文'.repeat(4100);
  track('private:11', '等待真实回执');
  track('private:12', '失败');
  track('group:13', long);
  track('qq:group:13', '后续');
  track('private:14', long);
  track('group:15', long);
  track('group:16', '', { segments: [{ type: 'face', data: { id: '1' } }] });
  queue.activeSendChainStore.run('group:17', () => track('group:17', '嵌套'));
  await tick(0);
  assert.equal(results.some(([key]) => key === 'private:11'), false);
  release();
  await tick(0);
  await tick(299);
  assert.equal(sent.filter(([id]) => id === 13).length, 1);
  await tick(1);
  await tick(299);
  assert.equal(sent.filter(([id]) => id === 13).length, 2);
  await tick(1);
  await tick(300);
  await tick(300);
  results.sort(([a], [b]) => a.localeCompare(b));
  console.log('[QQ completion ms]', JSON.stringify(results), sent.filter(([id]) => id === 13));
  assert.deepEqual(sent.filter(([id]) => id === 13), [[13, 0], [13, 300], [13, 600]]);
  assert.deepEqual(sent.filter(([id]) => id === 14), [[14, 0], [14, 300]]);
  assert.deepEqual(results, [
    ['group:13', true, 300], ['group:15', true, 0], ['group:16', true, 0],
    ['group:17', true, 300], ['private:11', true, 0], ['private:12', false, 0],
    ['private:14', true, 300], ['qq:group:13', true, 600],
  ]);
  assert.equal(queue.sendChains.size, 0);
});

test('语音排队只采用有效文本，备用失败或仅返回文件不打断原生转写，撤回停止补查', async t => {
  const { transcribeIncomingVoiceSegments } = await import('../src/group-enhancements.js');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  for (const mode of ['noWait', 'fast', 'file', 'failure', 'recalled', 'gone', 'reuse', 'lateError']) {
    const pressure = new AbortController();
    const native = Promise.withResolvers();
    let records = 0;
    const media = { kind: 'audio', file: 'test.amr' };
    const job = transcribeIncomingVoiceSegments({
      bot: { call: async action => {
        if (action === 'voice_msg_to_text') return native.promise;
        records++;
        if (mode === 'failure') throw new Error('unavailable');
        if (mode === 'lateError') return { text: '备用' };
        return { file: 'test.wav' };
      } },
      mediaList: [media], messageId: 101, queuePressure: pressure.signal,
      canReadVoice: () => mode !== 'recalled' || !pressure.signal.aborted,
      stillQueued: () => mode !== 'gone',
    });
    if (mode !== 'noWait') pressure.abort();
    if (mode === 'fast') native.resolve({ text: '原生' });
    await tick(0);
    await tick(299);
    assert.equal(records, 0, mode);
    await tick(1);
    assert.equal(records, ['failure', 'file', 'reuse', 'lateError'].includes(mode) ? 1 : 0, mode);
    if (mode === 'lateError') native.reject(new Error('late'));
    else native.resolve(mode === 'reuse' ? {} : { text: '原生' });
    const result = await job;
    assert.equal(result.transcripts[0]?.text, ['recalled', 'reuse'].includes(mode) ? undefined
      : mode === 'lateError' ? '备用' : '原生', mode);
    if (mode === 'reuse') {
      assert.equal(records, 1);
      assert.equal(media.resolvedFile, 'test.wav');
    }
    await tick(2500);
  }
});
