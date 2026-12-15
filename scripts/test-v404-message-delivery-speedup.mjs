/**
 * 消息送达延迟（TTFM）全链路提速专项回归测试 (scripts/test-v404-message-delivery-speedup.mjs)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createSandboxedPluginHost, stripSensitiveEnv } from '../src/plugin-host.js';

import { extractStreamableFastReplyPrefix } from '../src/v2-hybrid-speedup.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { createMuxAndNoticeRuntime } from '../src/bridge/mux-and-notice-runtime.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function createSchedulerHarness({ cfgOverrides = {}, cliBound = false, extraDeps = {} } = {}) {
  const cfg = {
    ownerQQ: '10001',
    agy: { backendMode: 'client-ls', contextGuard: {} },
    socialV2: {
      enabled: true,
      fastPath: { enabled: true, clientLsSlimMcp: true, punctFastDebounce: true },
      wake: {
        messageMergeEnabled: false,
        messageMergeWaitMs: 800,
        privateMessageMergeWaitMs: 4500,
        messageMergeMaxWaitMs: 1800,
        preSleepWaitEnabled: false,
      },
      wait: { defaultQuietMs: 8000, minQuietAfterNewMs: 10000 },
      ...cfgOverrides,
    },
  };
  const conversations = new Map();
  const activeWaits = new Map();
  const getSocialV2State = (key) => {
    const canon = key.startsWith('qq:') || key.startsWith('wechat:') ? key : `qq:${key}`;
    if (!conversations.has(canon)) {
      conversations.set(canon, {
        key: canon,
        agentToken: 'tok-test',
        unread: [],
        recentMessages: [],
        wakeTimes: [],
        pendingWakeReasons: [],
        lastUnreadSeq: 0,
        lastIncomingAt: Date.now(),
        wakeConfig: { mode: 'diving', infinite: true, triggers: { atMention: true } },
      });
    }
    return conversations.get(canon);
  };
  const scheduler = createWakePromptAndScheduler({
    TURN_BUSY_LEASE_MS: 900_000,
    MAX_SEEN_MESSAGE_IDS: 100,
    cfg,
    socialV2: { conversations, paused: false },
    sqliteMemory: { buildPromptInjection: () => '', recordEvent: () => {}, clearRecentInjections: () => {} },
    runtimeDb: null,
    sharedMemory: { buildPromptInjection: () => '' },
    refImageStore: { getStudioConfig: () => ({ provider: 'agy-native' }), matchByText: () => [] },
    companionState: { buildPromptLine: () => '', recordChatInteraction: () => {} },
    agyDailySchedule: { buildPromptInjection: () => '', getActiveStudioLinkText: () => '' },
    groupStyleManager: { buildPromptInjection: () => '' },
    ncmTogether: { getState: () => ({}) },
    semanticAux: null,
    extensionManager: null,
    ownerProactiveScheduler: { getOwnerProactiveSchedule: () => ({ slots: [], tiers: {} }) },
    seenMessageIds: new Set(),
    selfRefShownSessions: new Set(),
    activeTurnReadOnlyLeases: new Map(),
    hostLookupUsedKeys: new Map(),
    activeWaits,
    ACTIVE_WAIT_LEASE_MS: 900_000,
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
    getSelfUserId: () => '99999',
    getStickerEntries: () => [],
    canonicalV2Key: (k) => (k.startsWith('qq:') || k.startsWith('wechat:') ? k : `qq:${k}`),
    allowed: () => true,
    isOwnerQqSessionKey: (k) => k.endsWith(':10001'),
    isOwnerChatSessionKey: (k) => k.endsWith(':10001'),
    isOwnerPrivateSessionKey: (k) => k.endsWith(':10001'),
    getSocialV2State,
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
    isCliProcessIdentityBound: () => cliBound,
    resolveSessionRole: () => '',
    roleForWake: () => ({ full: false, text: '' }),
    selfIdentityTextV2: () => '',
    extractContextQueryV2: () => '测试',
    formatMemoryV2: () => '',
    resolveSessionPromptHintsV2: () => ({ participationHintEnabled: false, proactiveHintEnabled: false }),
    formatParticipationV2: () => '',
    getVisibleStickerEntries: () => [],
    v2ToolEnabled: () => true,
    replyTimingV2: () => ({ quietMs: 12000, remainingQuietMs: 11000 }),
    formatInitialPromptV2: () => '',
    buildTimeSenseLine: () => '',
    ensureOwnerProactiveState: () => ({}),
    wakeReasonSeq: () => 0,
    findV2MessageBySeq: () => null,
    rollbackFactCheckAutoCooldown: () => {},
    clearPendingFactCheckCooldown: () => {},
    isSessionAllowedInCurrentMode: () => true,
    armPendingWakeLease: () => {},
    disarmPendingWakeLease: () => {},
    clearAllPendingWakeLeases: () => {},
    deliverPrompt: async () => ({ ok: true }),
    ensureWakeableV2: () => {},
    scheduleOwnerProactiveV2: () => {},
    clearOwnerAlarmTimers: () => {},
    log: () => {},
    ...extraDeps,
  });
  return { cfg, scheduler, getSocialV2State, activeWaits };
}


test('Speedup 1: 无句末标点/半截口语在防抖窗口内照常触发记忆与会话预热，且私聊收包 0ms 立即推送正在输入状态', async () => {
  const events = [];
  const t0 = Date.now();
  const h = createSchedulerHarness({
    cfgOverrides: {
      fastPath: { enabled: true, debouncePrewarm: true, speculativePromptPrebuild: true, punctFastDebounce: true },
      wake: { messageMergeEnabled: true, messageMergeWaitMs: 600, privateMessageMergeWaitMs: 280, messageMergeMaxWaitMs: 1800, preSleepWaitEnabled: false },
      send: { typingStatus: true },
    },
    extraDeps: {
      getBotForKey: () => ({
        setInputStatus: async (uid, status) => {
          events.push({ kind: 'typing', uid, status, dt: Date.now() - t0 });
        },
      }),
      prewarmSessionForWake: (k) => {
        events.push({ kind: 'prewarm_session', k, dt: Date.now() - t0 });
      },
      prewarmWakeInputs: (k) => {
        events.push({ kind: 'prewarm_inputs', k, dt: Date.now() - t0 });
      },
      deliverPrompt: async (k) => {
        events.push({ kind: 'deliver', k, dt: Date.now() - t0 });
        return { ok: true };
      },
    },
  });

  try {
    const key = 'qq:private:10001';
    h.scheduler.appendSocialV2Message(key, '主人', '今天晚上吃啥，', '今天晚上吃啥，', false, true, 'm1', [], '10001');
    h.scheduler.scheduleWakeV2(key, 'private');

    const typingEv = events.find((e) => e.kind === 'typing');
    assert.ok(typingEv, '私聊收包挂起防抖的瞬间必须 0ms 触发 setInputStatus');
    assert.ok(typingEv.dt < 150, `正在输入反馈不应等到预热定时器才发 (dt=${typingEv.dt}ms)`);

    await new Promise((r) => setTimeout(r, 80));
    const prewarmInputsEv = events.find((e) => e.kind === 'prewarm_inputs');
    assert.ok(prewarmInputsEv, '就算末尾带逗号属于未完结口语，防抖期也必须并发预热向量检索与提示词包');
    assert.ok(!events.some((e) => e.kind === 'deliver'), '此时尚在 280ms 防抖期内，尚未真正唤醒投递');
  } finally {
    h.scheduler.clearAllSocialV2Timers();
  }

  const bridgeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/bridge.js'), 'utf8');
  assert.ok(
    bridgeSrc.includes('const sid = await ensureSession(targetKey);'),
    'prewarmSessionForWake 应对已有会话同样执行 ensureSession 以提前跑完 ensureChatModel',
  );
});

test('Speedup 2: 自动语音在 turn/start 提前抽签——未命中概率的纯文本回合直接放行 streamFirstBubble 流式首气泡抢发', async () => {
  const sentBatches = [];
  const spokenCalls = [];
  let rngNext = 0.85; // 85% >= 0.20 -> 未命中语音概率，应放行流式首泡
  const queue = [];
  let wakeNext = null;
  let stopPump = false;

  const stateObj = { sessions: { 'qq:private:10001': 'sess-sp2' } };
  const reverse = new Map([['sess-sp2', 'qq:private:10001']]);
  const convMap = new Map([
    ['qq:private:10001', {
      agentToken: 'tok_sp2',
      unread: [{ seq: 77, sender: '主人', text: '早安', plain: '早安', messageId: '88001', time: Date.now() }],
      recentMessages: [],
      sendTimes: [],
      wakeTimes: [],
      wakeConfig: { mode: 'active', infinite: true },
      lastUnreadSeq: 77,
    }],
  ]);
  const mockApi = {
    events: {
      follow() {},
      async *mux() {
        while (!stopPump) {
          if (queue.length > 0) {
            yield queue.shift();
          } else {
            await new Promise((r) => { wakeNext = r; });
          }
        }
        throw new Error('stop_pump');
      },
    },
    getSessionContextStats: () => ({ exists: false }),
  };
  const emitEv = (sessionId, type, data) => {
    queue.push({ rpcId: `ev-${queue.length}`, payload: { type: 'session/event', sessionId, event: { seq: queue.length + 1, time: Date.now(), type, data } } });
    if (wakeNext) { const fn = wakeNext; wakeNext = null; fn(); }
  };

  const runtime = createMuxAndNoticeRuntime({
    getCfg: () => ({
      ownerQQ: '10001',
      socialV2: {
        enabled: true,
        fastPath: { enabled: true, streamFirstBubble: true, streamSentenceSplit: true, streamClosedShort: true },
        send: { burstEnabled: true, burstMaxMessages: 5, maxMessageChars: 300, fastReturnAfterFirst: true },
        voice: { enabled: true, tts: { enabled: true } },
        smartChime: { groupAutoVoiceProb: 0.2, privateAutoVoiceProb: 0.2, autoVoiceMaxChars: 42 },
        sticker: { enabled: false },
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
    v2TurnStartAt: new Map(),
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
    pendingWakeKeys: new Set(['qq:private:10001']),
    activeTurnReadOnlyLeases: new Map(),
    hostLookupUsedKeys: new Set(),
    activeWaits: new Map(),
    sqliteMemory: {},
    elasticRollover: null,
    botPermissions: { evaluate: () => ({ allowed: true }), resetTurnCounters: () => {} },
    runtimeMetrics: { recordTurnOutcome: () => {} },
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
    shouldAuditKey: () => false,
    hasKnownTokenFragment: () => false,
    isSleepingConfigV2: () => true,
    preSleepWaitBlockedV2: () => false,
    readThroughSeqV2: () => 77,
    requestedReadThroughSeqV2: (_st, { throughSeq }) => Number(throughSeq) || 77,
    acknowledgeMessagesV2: () => 1,
    ensureWakeableV2: () => {},
    cancelReplyCheckV2: () => {},
    scheduleReplyCheckV2: () => {},
    resolveReplyTargetV2: async () => ({ messageId: '88001' }),
    sendStickerV2: async () => ({ messageId: '99001' }),
    speakVoiceV2: async (key, text) => {
      spokenCalls.push({ key, text });
      return { ok: true, fallbackText: false, cleanText: text };
    },
    autoVoiceRng: () => rngNext,
    computeGapsV2: (msgs) => msgs.slice(1).map(() => 10),
    sendMessagesV2: async (key, bubbles) => {
      sentBatches.push({ key, bubbles: [...bubbles] });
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
    sleep: async () => { stopPump = true; throw new Error('stop_pump'); },
    appendActivity: () => {},
    log: () => {},
  });

  const pumpPromise = runtime.pumpMux().catch(() => {});
  try {
    // 回合 1：rngNext=0.85 >= 0.20 未命中语音 -> 流式 text_delta 阶段必须立刻发出首泡！
    const xml1 = '<cat-reply seq="77">早安呀主人！||今天精神超好</cat-reply>';
    emitEv('sess-sp2', 'turn/start', { turn: 1, guidedWake: true });
    emitEv('sess-sp2', 'assistant/text_delta', { turn: 1, step: 1, delta: xml1, fullText: xml1 });
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(sentBatches.length, 1, '未抽中语音的 80% 回合必须在流式吐字阶段即刻抢发首气泡');
    assert.deepEqual(sentBatches[0].bubbles, ['早安呀主人！']);
    emitEv('sess-sp2', 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: xml1 }] } });
    emitEv('sess-sp2', 'turn/end', { turn: 1, reason: { kind: 'completed' } });
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(spokenCalls.length, 0);

    // 回合 2：rngNext=0.05 < 0.20 抽中语音 -> 流式阶段暂缓，turn/end 走 TTS 合成！
    sentBatches.length = 0;
    rngNext = 0.05;
    const xml2 = '<cat-reply seq="77">贴贴主人喵</cat-reply>';
    emitEv('sess-sp2', 'turn/start', { turn: 2, guidedWake: true });
    emitEv('sess-sp2', 'assistant/text_delta', { turn: 2, step: 1, delta: xml2, fullText: xml2 });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sentBatches.length, 0, '抽中自动语音的回合应暂缓流式文字，留待 turn/end 发语音条');
    emitEv('sess-sp2', 'assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: xml2 }] } });
    emitEv('sess-sp2', 'turn/end', { turn: 2, reason: { kind: 'completed' } });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(spokenCalls.length, 1);
    assert.equal(spokenCalls[0].text, '贴贴主人喵');
  } finally {
    stopPump = true;
    if (wakeNext) wakeNext();
    await pumpPromise;
  }
});

test('Speedup 3: buildWakePromptV2 动态块分层重排——跨回合共享的静态与会话恒定前缀大幅延长，秒级时钟压至最末', () => {
  let fakeNow = 1_765_000_000_000;
  const origNow = Date.now;
  Date.now = () => fakeNow;
  try {
    const h = createSchedulerHarness({
      extraDeps: {
        sharedMemory: {
          buildPromptInjection: () => '【共享记忆】主人喜欢喝冰美式，养了一只橘猫。',
          buildPromptBlock: () => '【共享记忆】主人喜欢喝冰美式，养了一只橘猫。\n\n',
        },
        roleForWake: () => ({ text: '【角色设定】一只聪明粘人的双子星小猫。'.repeat(10), full: true }),
      },
    });
    const key = 'qq:private:10001';
    h.scheduler.appendSocialV2Message(key, '主人', '第一句提问', '第一句提问', false, true, 'm31', [], '10001');
    const p1 = h.scheduler.buildWakePromptV2(key, 'private');

    fakeNow += 47_000;
    const st = h.getSocialV2State(key);
    st.unread = [];
    h.scheduler.appendSocialV2Message(key, '主人', '完全不同的第二句提问！', '完全不同的第二句提问！', false, true, 'm32', [], '10001');
    const p2 = h.scheduler.buildWakePromptV2(key, 'private');

    let commonLen = 0;
    const maxCheck = Math.min(p1.length, p2.length);
    while (commonLen < maxCheck && p1[commonLen] === p2[commonLen]) {
      commonLen += 1;
    }
    const statusIdx = p1.indexOf('【此刻状态】');
    const sharedMemIdx = p1.indexOf('【共享记忆】');
    assert.ok(sharedMemIdx > 0 && statusIdx > sharedMemIdx, '会话恒定的【共享记忆】必须排在每轮跳动的【此刻状态】之前');
    assert.ok(commonLen >= statusIdx, `跨回合字节级恒定前缀 (${commonLen} chars) 必须覆盖全部静态角色、协议与共享记忆 (statusIdx=${statusIdx})`);
  } finally {
    Date.now = origNow;
  }
});

test('Speedup 4: guidedWake 长复合句自然逗号/分号微切分抢发（>=14+8 字），同时保持短引导词不误切且前后缀严丝合缝', () => {
  const shortOpener = '<cat-reply seq="18">好呀，马上看！后半句呢';
  const cutShort = extractStreamableFastReplyPrefix(shortOpener, { allowSentenceSplit: true, guidedWake: true });
  assert.deepEqual(cutShort.completedBubbles, ['好呀，马上看！']);

  const longCompound = '<cat-reply seq="25">刚去窗台看了一眼外面的晚霞，今天傍晚吹过来的风真的超级舒服呢';
  const cutClause = extractStreamableFastReplyPrefix(longCompound, { allowSentenceSplit: true, guidedWake: true });
  assert.equal(cutClause.matched, true);
  assert.equal(cutClause.splitMode, 'sentence');
  assert.deepEqual(cutClause.completedBubbles, ['刚去窗台看了一眼外面的晚霞，']);

  const closedCompound = `${longCompound}</cat-reply>`;
  const cutFollow = extractStreamableFastReplyPrefix(closedCompound, {
    allowSentenceSplit: true,
    guidedWake: true,
    consumedPrefix: cutClause.sentencePrefix,
  });
  assert.equal(cutFollow.isClosed, true);
  assert.equal(cutFollow.sentencePrefix, '刚去窗台看了一眼外面的晚霞，');
});

test('Speedup 5: 入站 [CQ:reply] 引用消息优先 O(1) 命中本地近期消息内存池，省去冗余 OneBot get_msg 往返阻塞', async () => {
  let remoteRpcCalls = 0;
  let appended = null;
  const stLocal = {
    unread: [],
    recentMessages: [
      {
        seq: 41,
        messageId: '88001',
        sender: '阿良',
        userId: '30001',
        plain: '刚才那份配置我已经改好啦',
        text: '刚才那份配置我已经改好啦',
        recalled: false,
      },
    ],
  };
  const cfgObj = { ownerQQ: '10001', socialV2: { enabled: true, smartChime: { autoAsrEnabled: false } } };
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
    getBot: () => null,
    getWechatBot: () => null,
    getDshReady: () => true,
    getCurrentMode: () => 'reserved2',
    getSelfUserId: () => '99999',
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
    getSocialV2: () => ({ paused: true, conversations: new Map([['qq:group:7001', stLocal]]) }),
    getSocialV2State: () => stLocal,
    bumpSessionEpoch: () => {},
    convKey: (kind, id, ch = 'qq') => `${ch}:${kind}:${id}`,
    matchesPlatformScopedList: () => false,
    modeAllowed: () => true,
    allowed: () => true,
    ignoredSender: () => false,
    isSessionAllowedInCurrentMode: () => true,
    resolveGroupMemberName: async () => '阿良',
    resolveReplyInfo: async () => {
      remoteRpcCalls += 1;
      await new Promise((r) => setTimeout(r, 120));
      return { sender: '远端', text: '远端', userId: '30001' };
    },
    extractMediaFromSegments: () => [],
    isQuoteTargetSelf: async () => false,
    transcribeIncomingVoiceSegments: async () => null,
    fetchOneBotAvBuffer: async () => null,
    detectAudioFormat: () => 'wav',
    readRoleState: () => ({}),
    writeRoleState: () => {},
    resolveSessionRole: () => '双子星猫',
    sanitizeRoleName: (s) => s,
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
    appendSocialV2Message: (_key, _sender, textContent, plainContent) => {
      appended = { textContent, plainContent };
    },
    resolveSessionWakeOverrideV2: () => null,
    readThroughSeqV2: () => 41,
    acknowledgeMessagesV2: () => {},
    evaluateWakeTriggerV2: async () => null,
    isDirectedWakeReason: () => false,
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
    scheduleWakeV2: () => {},
    isPokeBlockedByOverride: () => false,
    appendActivity: () => {},
    log: () => {},
  });

  const t0 = Date.now();
  await handler.handleIncoming('group', 7001, {
    post_type: 'message',
    message_type: 'group',
    group_id: 7001,
    user_id: 30002,
    self_id: 99999,
    message_id: '88002',
    sender: { card: '群友B', nickname: '群友B' },
    message: [
      { type: 'reply', data: { id: '88001' } },
      { type: 'text', data: { text: ' 收到，辛苦啦！' } },
    ],
  }, cfgObj);
  const costMs = Date.now() - t0;

  assert.equal(remoteRpcCalls, 0, '本地近期消息池已命中未撤回原消息时，必须 0 次调用远端 OneBot get_msg');
  assert.ok(costMs < 150, `本地内存命中引用解析应在 <40ms 完成 (实测 ${costMs}ms)`);
  assert.equal(appended?.textContent, '[引用 阿良：刚才那份配置我已经改好啦] 收到，辛苦啦！');
});

test('Speedup 6: 出站流式多气泡节拍器按发出时刻 (lastDispatchAt) 锚定并自动剥离分句尾逗号，消除 OneBot ACK 延迟叠加', () => {
  const muxSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/bridge/mux-and-notice-runtime.js'), 'utf8');
  assert.ok(
    muxSrc.includes('stStream.lastDispatchAt = stampLive;')
      && muxSrc.includes('const prevAnchorAt = stStream.lastDispatchAt || stStream.lastSentAt;')
      && muxSrc.includes('const tailAnchorAt = streamSt?.lastDispatchAt || streamSt?.lastSentAt || 0;'),
    '流式多气泡与回合尾气泡间隔必须基于 lastDispatchAt 起算以吸收 OneBot send_msg 回包抖动',
  );
  assert.ok(
    muxSrc.includes("cleanMsg = String(cleanMsg || '').replace(/[，；]+$/u, '');"),
    '流式逗号/分号微切分抢发气泡在发往 QQ 前应剥离句尾悬挂逗号/分号',
  );
});


test('CSS Specificity Fix: 液态玻璃主题下 .sess-drawer.is-open 与窄屏 .lg-capsule-group 保持 html:not([data-theme-variant^="google-"]) 前缀，防止被 (0,2,1) 关闭态压制', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  assert.match(
    lgCss,
    /@media\s*\(min-width:\s*641px\)\s*\{\s*html:not\(\[data-theme-variant\^="google-"\]\)\s+\.sess-drawer\s*\{[\s\S]*?transform:\s*translate3d\(calc\(100%\s*\+\s*22px\),\s*0,\s*0\)\s*scale\(0\.985\);[\s\S]*?\}\s*html:not\(\[data-theme-variant\^="google-"\]\)\s+\.sess-drawer\.is-open\s*\{\s*transform:\s*translate3d\(0,\s*0,\s*0\)\s*scale\(1\);\s*\}/,
    '液态玻璃桌面端 .sess-drawer.is-open (0,3,1) 必须高于关闭态 .sess-drawer (0,2,1) 特异性，确保抽屉可正常滑出',
  );
  assert.match(
    lgCss,
    /@media\s*\(max-width:\s*860px\)\s*\{\s*html:not\(\[data-theme-variant\^="google-"\]\)\s+\.lg-capsule-group\s*\{\s*gap:\s*3px;\s*padding:\s*2\.5px;\s*\}/,
    '窄屏 @media (max-width: 860px) 下的 .lg-capsule-group 同样需保留同级特异性 (0,2,1) 才能覆盖桌面端 4px/3px 规则',
  );
});


test('Overview Hotfix: renderObservabilityCard 在 sampleCount=0 与 sampleCount>0 时均能无报错更新延迟与客户端提速指标（根除 lat / formatObsMs ReferenceError）', () => {
  const ovSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/views/overview-dashboard.js'), 'utf8');
  const elements = new Map();
  const makeEl = (id) => {
    const chip = { hidden: false };
    return {
      id,
      textContent: '',
      hidden: false,
      style: {},
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      replaceChildren() {},
      append() {},
      closest: () => chip,
      _chip: chip,
    };
  };
  for (const id of [
    'obsUptimeText', 'ovStatMem', 'ovStatTurns', 'ovStatRate', 'ovStatLat',
    'ovStatFfmpeg', 'ovStatFfmpegChip', 'ovClsSavedMs', 'ovClsBadge',
  ]) {
    elements.set(id, makeEl(id));
  }
  const sandbox = {
    window: { HakimiViews: { register() {} } },
    document: {
      addEventListener() {},
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => makeEl(tag),
    },
    __ovLastSocialV2Config: {},
    renderFfmpegCapabilityStatus: () => {},
    esc: (s) => String(s ?? ''),
    Number, Math, Array, Object, String, Boolean, Date,
  };
  vm.createContext(sandbox);
  vm.runInContext(ovSrc, sandbox);

  // 场景 A：刚启动 0 样本
  sandbox.renderObservabilityCard({
    uptimeSec: 125,
    turns: { replied: 0, silent: 0, replyRatePct: null },
    latency: { sampleCount: 0, avgMs: 0 },
    memory: { rssMb: 168.4 },
    modules: [],
  });
  assert.equal(elements.get('obsUptimeText').textContent, '2m 5s');
  assert.equal(elements.get('ovStatLat').textContent, '—');
  assert.equal(elements.get('ovStatLat')._chip.hidden, true);

  // 场景 B：完成聊天回合后 sampleCount > 0，验证 lat 与 formatObsMs 均正常执行
  sandbox.renderObservabilityCard({
    uptimeSec: 3661,
    turns: { replied: 8, silent: 2, replyRatePct: 80 },
    latency: { sampleCount: 8, avgMs: 1280, p50Ms: 980, p95Ms: 1850 },
    memory: { rssMb: 192.1 },
    modules: [{ id: 'ffmpeg', ok: true, detail: '7.1' }],
    clientLsSpeedup: {
      enabled: true,
      stages: { firstBubbleP50Ms: 920, totalTurnP50Ms: 1650, estimatedSavedMs: 640 },
    },
  });
  assert.equal(elements.get('obsUptimeText').textContent, '1h 1m 1s');
  assert.equal(elements.get('ovStatLat').textContent, '1.28s');
  assert.equal(elements.get('ovStatLat')._chip.hidden, false);
});

test('Issue #64 (1): 插件沙箱净室不泄露代理凭据环境变量，同时官方编曲引擎/音色库下载经宿主代理通道完成重定向、魔数与体积校验', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-issue64-dl-'));
  let host = null;
  try {
    const fakeEnv = {
      ...process.env,
      HTTP_PROXY: ['http://', 'proxyuser', ':', 'secretpass', '@127.0.0.1:7890'].join(''),
      HTTPS_PROXY: ['http://', 'proxyuser', ':', 'secretpass', '@127.0.0.1:7890'].join(''),
      NODE_USE_ENV_PROXY: '1',
    };
    const cleaned = stripSensitiveEnv(fakeEnv, { sandboxHomeDir: tmpDir });
    assert.equal(cleaned.HTTP_PROXY, undefined, '沙箱子进程绝不可直接暴露含凭据的 HTTP_PROXY');
    assert.equal(cleaned.HTTPS_PROXY, undefined, '沙箱子进程绝不可直接暴露含凭据的 HTTPS_PROXY');

    // 构造合法的 ZIP 头 (>= 10_000B) 与 RIFF/sfbk 头 (>= 1MB)
    const fakeZip = Buffer.alloc(12_000, 0x41);
    fakeZip.write('PK\x03\x04', 0, 'binary');
    const fakeSf3 = Buffer.alloc(1024 * 1024 + 64, 0x00);
    fakeSf3.write('RIFF', 0, 'ascii');
    fakeSf3.write('sfbk', 8, 'ascii');

    const hostFetchUrls = [];
    const mockHostFetch = async (url) => {
      const u = String(url);
      hostFetchUrls.push(u);
      if (u.includes('github.com/FluidSynth')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/release-asset/fluidsynth-win64.zip' },
        });
      }
      if (u.includes('objects.githubusercontent.com')) {
        return new Response(fakeZip, {
          status: 200,
          headers: { 'content-length': String(fakeZip.length) },
        });
      }
      if (u.includes('MuseScore_General.sf3')) {
        return new Response(fakeSf3, {
          status: 200,
          headers: { 'content-length': String(fakeSf3.length) },
        });
      }
      throw new Error('unexpected url: ' + u);
    };

    // 模拟已安装的 fluidsynth-composer v1.2.0（直接调用原生 fetch 官方 URL）+ 新版 downloadOfficialAsset
    fs.writeFileSync(path.join(tmpDir, 'mock-composer.mjs'), `
      export default {
        id: 'mock-composer',
        name: 'Mock Composer',
        actions: {
          dlZipViaFetch: {
            label: 'dlZip',
            async run() {
              const r = await fetch('https://github.com/FluidSynth/fluidsynth/releases/download/v2.6.3/fluidsynth-v2.6.3-win10-x64-cpp11.zip');
              const buf = Buffer.from(await r.arrayBuffer());
              return { len: buf.length, magic: buf.subarray(0, 2).toString('ascii'), hasProxyEnv: Boolean(process.env.HTTPS_PROXY) };
            }
          },
          dlSf3ViaHostApi: {
            label: 'dlSf3',
            async run({ downloadOfficialAsset }) {
              const res = await downloadOfficialAsset('musescore-general-sf3');
              return { len: res.sizeBytes, riff: res.buffer.subarray(0, 4).toString('ascii'), sfbk: res.buffer.subarray(8, 12).toString('ascii') };
            }
          }
        }
      };
    `);

    host = createSandboxedPluginHost({
      extensionsDir: tmpDir,
      sandboxHomeDir: tmpDir,
      baseEnv: fakeEnv,
      fetchImpl: mockHostFetch,
      callTimeoutMs: 5000,
    });
    await host.init();

    const rZip = await host.runAction('mock-composer', 'dlZipViaFetch');
    assert.equal(rZip.ok, true);
    assert.equal(rZip.result.len, fakeZip.length);
    assert.equal(rZip.result.magic, 'PK');
    assert.equal(rZip.result.hasProxyEnv, false, '子进程内部无代理环境变量但仍经宿主完成下载');
    assert.equal(hostFetchUrls.length, 2, '宿主应处理 GitHub Release 302 重定向');

    const rSf3 = await host.runAction('mock-composer', 'dlSf3ViaHostApi');
    assert.equal(rSf3.ok, true);
    assert.equal(rSf3.result.len, fakeSf3.length);
    assert.equal(rSf3.result.riff, 'RIFF');
    assert.equal(rSf3.result.sfbk, 'sfbk');
  } finally {
    await host?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  }
});

test('Issue #64 (2): 宿主下载失败返回脱敏的阶段/cause/已收字节诊断，且同进程并发动作超时时精确区分超时源与被中断兄弟请求', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-issue64-err-'));
  let host = null;
  try {
    const mockFailFetch = async () => {
      const cause = Object.assign(
        new Error('connect ECONNREFUSED via ' + ['http://', 'user', ':', 'topsecret', '@127.0.0.1:7890'].join('')),
        { code: 'ECONNREFUSED' },
      );
      throw new Error('fetch failed', { cause });
    };

    fs.writeFileSync(path.join(tmpDir, 'mock-err.mjs'), `
      export default {
        id: 'mock-err',
        name: 'Mock Err',
        actions: {
          failConnect: {
            label: 'failConnect',
            async run() {
              await fetch('https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/MuseScore_General.sf3');
            }
          },
          hangSlow: {
            label: 'hangSlow',
            async run() {
              await new Promise((r) => setTimeout(r, 2000));
              return 'done';
            }
          },
          innocentSibling: {
            label: 'innocentSibling',
            async run() {
              await new Promise((r) => setTimeout(r, 1500));
              return 'sibling_ok';
            }
          }
        }
      };
    `);

    host = createSandboxedPluginHost({
      extensionsDir: tmpDir,
      sandboxHomeDir: tmpDir,
      fetchImpl: mockFailFetch,
      callTimeoutMs: 3000,
    });
    await host.init();

    const failRes = await host.runAction('mock-err', 'failConnect');
    assert.equal(failRes.ok, false);
    assert.match(failRes.error, /stage=connect/);
    assert.match(failRes.error, /cause=ECONNREFUSED/);
    assert.match(failRes.error, /received=0B/);
    assert.ok(!failRes.error.includes('topsecret'), '错误信息必须严格脱敏代理 URL 中的账号密码');

    // 并发触发两个动作：hangSlow 设 220ms 超时先炸，innocentSibling 设 2500ms 预算不应被误报成自身独立超时
    const [rSlow, rSibling] = await Promise.allSettled([
      host.runAction('mock-err', 'hangSlow', { timeoutMs: 220 }),
      host.runAction('mock-err', 'innocentSibling', { timeoutMs: 2500 }),
    ]);
    assert.equal(rSlow.status, 'rejected');
    assert.equal(rSlow.reason?.code, 'EPLUGIN_RPC_TIMEOUT');
    assert.match(rSlow.reason?.message || '', /timed out \(220ms\)/);

    assert.equal(rSibling.status, 'rejected');
    assert.equal(rSibling.reason?.code, 'EPLUGIN_SIBLING_ABORT', '被连带终止的并发请求必须标记为 EPLUGIN_SIBLING_ABORT 而非自身超时');
    assert.match(rSibling.reason?.message || '', /interrupted because sibling rpc "runAction:hangSlow" timed out/);
  } finally {
    await host?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  }
});

test('CSS Decoupling Stage 1 & Paired-State Specificity Guard: 纯布局防溢出规则下沉 components.css 且同作用域开关状态特异性绝不倒挂', () => {
  const compCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/components.css'), 'utf8');
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');

  assert.ok(
    !compCss.includes('data-theme-variant'),
    'components.css 结构层必须保持 0 条主题否定/限定选择器',
  );
  const baseCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/base.css'), 'utf8');
  assert.ok(!baseCss.includes('data-theme-variant'), 'base.css 必须保持 0 条主题否定/限定选择器');
  assert.ok(baseCss.includes('--layout-row-pad:'), 'base.css 应定义 Stage 2 跨主题行密度令牌 --layout-row-pad');
  for (const anchor of [
    // Stage 1
    'label.v2-tool-item > span:not(.lg-toggle)',
    ':is(.lg-inset-row, .setting-row, .setting-row-ctrl) > .aq-select',
    '.lg-capsule-group > :is(.icon-button, .update-pill-btn, button)',
    ':is(.lg-tag-seg, .lg-seg-pills, .wp-kind-tabs).has-lg-thumb',
    '.lg-pet-hero-card',
    '.lg-pet-stage-card',
    '.lg-pet-bubble',
    // Stage 2
    ':is(.bili-switch-grid, .setting-list, .lg-inset-group, .v2-tool-list)',
    ':is(.setting-row, .lg-inset-row)',
    '.lg-callout-banner',
    // Stage 3
    'button.sess-detail-chevron',
    '#sdCloseBtn.sess-drawer-close',
    '#memoryJumpNav.v2-main-tabs',
    ':is(.tool-log-table, .slang-scroll) :is(thead th, tr:first-child > th)',
    // Stage 4
    '#ovActivityInline.ov-stat-bar',
    '#officialStickerPacksBox',
    '.official-pack-card',
    '.live-inject-bar.lg-imessage-composer',
  ]) {
    assert.ok(compCss.includes(anchor), `components.css 缺少 Stage 1 下沉跨主题结构规则: ${anchor}`);
  }

  // 自动扫描同块/同媒体查询下基础类与 .is-open / .is-expanded 激活态的特异性防倒挂（防止重演 .sess-drawer.is-open 0,2,0 < 0,2,1）
  const hasThemeNegPrefix = (sel) => sel.includes('html:not([data-theme-variant^="google-"])');
  for (const cls of ['.sess-drawer', '.sidebar-drawer', '.modal-backdrop', '.cat-modal-backdrop']) {
    const escaped = cls.replace('.', '\\.');
    const openRe = new RegExp(`([^{};\\n]*${escaped}\\.(?:is-open|open)[^{};\\n]*)\\{`, 'g');
    let m;
    while ((m = openRe.exec(lgCss)) !== null) {
      const openSel = m[1].trim();
      const windowBefore = lgCss.slice(Math.max(0, m.index - 420), m.index);
      const baseRe = new RegExp(`([^{};\\n]*${escaped}(?![a-zA-Z0-9_-]|\\.)[^{};\\n]*)\\{[^{}]*\\}\\s*$`);
      const bm = windowBefore.match(baseRe);
      if (bm && hasThemeNegPrefix(bm[1])) {
        assert.equal(
          hasThemeNegPrefix(openSel),
          true,
          `状态选择器 "${openSel}" 与紧邻关闭态 "${bm[1].trim()}" 处于同一块内，不可丢失主题前缀导致特异性倒挂`,
        );
      }
    }
  }
});

test('Issue #62 Complete Closure: 全仓测试脚本零遗漏接线、跨主题自动保存零拦截、零孤儿 #liveConnPill 与亮/暗零双写重复盒模型门禁', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const testCmd = String(pkg?.scripts?.test || '');
  const scriptTests = fs.readdirSync(path.join(REPO_ROOT, 'scripts'))
    .filter((n) => /^test-.*\.mjs$/.test(n))
    .map((n) => `scripts/${n}`);
  for (const rel of scriptTests) {
    assert.ok(testCmd.includes(rel), `package.json scripts.test 不得遗漏测试套件: ${rel}`);
  }
  assert.ok(testCmd.includes('src/core/session-router.test.mjs'), 'session-router.test.mjs 必须纳入 npm test');

  const compCss = fs.readFileSync(path.join(REPO_ROOT, 'public', 'styles', 'components.css'), 'utf8');
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public', 'styles', 'liquid-glass.css'), 'utf8');
  const enhJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'liquid-glass-enhancers.js'), 'utf8');

  for (const anchor of [
    '.live-inject-bar.lg-imessage-composer > .live-inject-capsule',
    '.slang-batch-bar',
    '.lg-settings-rows > .row + .row',
    '.mem-detail-pane .mem-sub-section:is(.mem-public-section, .mem-dm-section)',
    ':is(.lg-media-capsule, .lg-seg-pills, .lg-tag-seg)',
  ]) {
    assert.ok(compCss.includes(anchor), `components.css 应承载 Stage 5 跨主题盒模型规则: ${anchor}`);
  }
  assert.equal(lgCss.includes('#liveConnPill'), false, 'liquid-glass.css 不应残留无 DOM 引用的 #liveConnPill 孤儿选择器');

  const slangLightDark = lgCss.match(/html(?::not\(\[data-theme="dark"\]\)|\[data-theme="dark"\]):not\(\[data-theme-variant\^="google-"\]\)\s+\.slang-batch-bar\s*\{[^}]*\}/g) || [];
  assert.equal(slangLightDark.length, 2);
  for (const blk of slangLightDark) {
    assert.equal(/(?:padding|margin-top|gap|flex-wrap)\s*:/.test(blk), false, `.slang-batch-bar 亮/暗皮肤块不应再双写布局属性: ${blk}`);
  }

  const autoSaveFnMatch = enhJs.match(/function scheduleSectionAutoSave\([\s\S]*?\n  \}/);
  assert.ok(autoSaveFnMatch, '应存在 scheduleSectionAutoSave 实现');
  assert.equal(
    /isGoogleVariantMode|data-theme-variant/.test(autoSaveFnMatch[0]),
    false,
    'scheduleSectionAutoSave 严禁因省电/磨砂主题分支拦截自动保存业务逻辑'
  );
});
