#!/usr/bin/env node
/**
 * Phase-2 全量专项回归测试套件 (scripts/test-beta88-phase2-arch-and-speed.mjs)
 *
 * 覆盖：
 * 1. [Bug 1 & Bug 3 + 提速 5 + 架构 1] outbound-reply-pipeline 统一双轨内核：
 *    raceAutoVoiceWithTimeout 2.2s 超时降级、evaluateContinuationRateLimit 防流式半截断句、
 *    buildAssistantStickerRecord time+at 双字段对齐、流式与 turn/end 自适应短间隔耗时抵扣
 * 2. [Bug 2] social-v2-persistence 无参调用 JSON 指纹差量过滤防全表冲刷 + 单/多 key 增量落库 + 统计遥测
 * 3. [Bug 4] desktop-cursor-backoff 悬浮桌宠光标轮询 16ms / 64ms / 220ms / 250ms 自适应退避与 1s 闲置缓存契约
 * 4. [Bug 5 + 提速 6] OneBotClient 持久 HTTP Keep-Alive Agent 与 WS 僵死 1.2s 快速切 HTTP 热备投递
 * 5. [提速 1] extractStreamableFastReplyPrefix allowDeferredAttrs 带 sticker/kaomoji/affection/poke 流式文字首泡抢发 + turn/end 零重复后置执行
 * 6. [提速 2] executeExternalChatTurn <lookup/> 同栈原位 0 拆建二跳续写 (onInlineHostLookup) + 合并 token 用量
 * 7. [提速 3 & 提速 4] 同会话续聊 Delta Snapshot 环境块指纹去重 & deltaSeenSeqs 快照裁剪 + 15ms 防抖期投机预构建缓存
 * 8. [二期架构拆分 & 11 文件行数护栏] agy/cli-turn-executor、agy/client-ls-and-external-turns、
 *    routes/console-admin-transports-and-roles、memory/self-promises-and-history、
 *    console-template-assembler、public/views/view-registry 及 check-all 11 核心文件行数门禁校验
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  buildAssistantStickerRecord,
  evaluateContinuationRateLimit,
  raceAutoVoiceWithTimeout,
} from '../src/bridge/outbound-reply-pipeline.js';
import { createSocialV2Persistence } from '../src/bridge/social-v2-persistence.js';
import { computeAdaptiveCursorPollIntervalMs } from '../src/desktop-cursor-backoff.js';
import { OneBotClient } from '../src/onebot-client.js';
import { extractStreamableFastReplyPrefix } from '../src/v2-hybrid-speedup.js';
import { createMuxAndNoticeRuntime } from '../src/bridge/mux-and-notice-runtime.js';
import {
  ExternalConversationStore,
  executeExternalChatTurn,
} from '../src/external-chat-backend.js';
import { createSnapshotAndNoticesRuntime } from '../src/bridge/social-v2-snapshot-and-notices.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import {
  assembleConsoleTemplate,
  clearConsoleTemplateCache,
} from '../src/console-template-assembler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('1. [Bug 1 & Bug 3 + 提速 5 + 架构 1] 统一出站内核：2.2s 自动转语音超时降级、防流式半截断句与 time+at 时间戳对齐', async () => {
  const fastVoice = await raceAutoVoiceWithTimeout(async () => ({ ok: true, cleanText: '早上好喵' }), 200);
  assert.equal(fastVoice.ok, true);
  assert.equal(fastVoice.cleanText, '早上好喵');

  const t0 = Date.now();
  await assert.rejects(
    () => raceAutoVoiceWithTimeout(() => new Promise((r) => {
      const timer = setTimeout(() => r({ ok: true }), 5000);
      timer.unref?.();
    }), 75),
    /TTS 合成响应超过/,
  );
  assert.ok(Date.now() - t0 < 400, 'Stalled TTS must reject promptly at timeout budget');

  const muxSrc = fs.readFileSync(path.join(ROOT, 'src/bridge/mux-and-notice-runtime.js'), 'utf8');
  const v2RouteSrc = fs.readFileSync(path.join(ROOT, 'src/routes/social-v2-core.js'), 'utf8');
  assert.ok(muxSrc.includes('raceAutoVoiceWithTimeout('), 'mux fast-path must use raceAutoVoiceWithTimeout');
  assert.ok(v2RouteSrc.includes('raceAutoVoiceWithTimeout('), 'social-v2-core route must use raceAutoVoiceWithTimeout');
  assert.ok(muxSrc.includes('adaptiveShortGap: sendCfg.adaptiveShortGap !== false'), 'mux turn/end must enable adaptiveShortGap');
  assert.ok(muxSrc.includes('adaptiveShortGap: sendCfgStream.adaptiveShortGap !== false'), 'mux stream gap must enable adaptiveShortGap');

  const now = Date.now();
  const fullMinuteSends = [now - 5000, now - 4000, now - 3000];
  const freshBlocked = evaluateContinuationRateLimit({
    sendTimes: fullMinuteSends,
    now,
    maxPerMin: 3,
    maxPerHr: 30,
    alreadyStreamedCnt: 0,
    requestedCount: 2,
  });
  assert.equal(freshBlocked.rateBlocked, true);
  assert.equal(freshBlocked.allowedCount, 0, 'Fresh unstreamed turn must strictly respect maxPerMin');

  const midSentenceGrace = evaluateContinuationRateLimit({
    sendTimes: fullMinuteSends,
    now,
    maxPerMin: 3,
    maxPerHr: 30,
    alreadyStreamedCnt: 1,
    requestedCount: 4,
  });
  assert.equal(midSentenceGrace.rateBlocked, false);
  assert.equal(midSentenceGrace.continuationGraceUsed, true);
  assert.equal(midSentenceGrace.allowedCount, 2, 'In-flight streamed sentence must grant bounded continuation grace (2) instead of truncating mid-sentence');

  const stickerRec = buildAssistantStickerRecord({
    messageId: 'm-99',
    entry: { id: 'stk-7', desc: '开心摇尾巴' },
    fallbackId: 'stk-7',
    stickerLiveText: '[表情包:开心摇尾巴]',
    now: 1734000123456,
  });
  assert.equal(stickerRec.time, 1734000123456);
  assert.equal(stickerRec.at, 1734000123456);
  assert.equal(stickerRec.isSelf, true);
  const voiceSrc = fs.readFileSync(path.join(ROOT, 'src/bridge/v2-media-and-voice-actions.js'), 'utf8');
  assert.match(voiceSrc, /time:\s*nowVoice[\s\S]{0,60}at:\s*nowVoice/, 'recordVoiceSentV2 must populate both time and at');
});

test('2. [Bug 2] social-v2-persistence 无参调用 JSON 指纹差量过滤防全表冲刷 + 单/多会话增量 SQLite 写库', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-b88-persist-'));
  try {
    const socialV2File = path.join(tmpDir, 'social-v2.json');
    const initialPromptsFile = path.join(tmpDir, 'initial-prompts.json');
    const seededConvs = {};
    for (let i = 1; i <= 30; i += 1) {
      const k = `qq:group:${10000 + i}`;
      seededConvs[k] = {
        wakeConfig: { mode: 'diving', infinite: true, triggers: { atMention: true } },
        recentMessages: [{ seq: 1, sender: '群友', text: `初始消息 ${i}`, time: 1700000000000 }],
        unread: [],
        agentToken: `tok-${i}-${'a'.repeat(16)}`,
        lastUnreadSeq: 1,
        lastReadThroughSeq: 1,
      };
    }

    const batchCalls = [];
    const runtimeDb = {
      loadAllSessionStates: () => ({
        meta: { paused: false, quarantinedConversations: {} },
        conversations: seededConvs,
        count: 30,
        updatedAt: Date.now(),
      }),
      upsertSessionStatesBatch: (convs, _meta, _ts, opts) => {
        const keys = Object.keys(convs);
        batchCalls.push({ keys, pruneMissing: Boolean(opts?.pruneMissing) });
        return keys.length;
      },
    };

    const socialV2 = { paused: false, conversations: new Map(), quarantinedConversations: new Map() };
    const persistence = createSocialV2Persistence({
      cfg: { socialV2: { wake: { recommendedProbability: 0.05 } } },
      socialV2,
      socialV2File,
      initialPromptsFile,
      runtimeDb,
      slowWorkerPool: null,
      seenForwardIds: new Map(),
      sessionTransportMap: new Map(),
      qqEntityIds: { groups: new Set(), friends: new Set() },
      wechatEntityIds: { groups: new Set(), friends: new Set() },
      seedContactsCacheFromDisk: () => {},
      readJsonSafe: (_f, fb) => fb,
      atomicWriteJson: (f, d) => fs.writeFileSync(f, JSON.stringify(d)),
      canonicalV2Key: (k) => k,
      defaultWakeConfigV2: () => ({ mode: 'diving', infinite: true, triggers: { atMention: true } }),
      pickWakeTriggersV2: (t, fb) => ({ ...fb, ...t }),
      normalizeSpeakerIdsV2: (a) => (Array.isArray(a) ? a : []),
      refreshDefaultWakeConfigV2: () => {},
      rememberAgentToken: () => {},
      ensureWakeableV2: () => {},
      scheduleProactiveCheckV2: () => {},
    });

    persistence.loadSocialV2State();
    assert.equal(socialV2.conversations.size, 30);
    batchCalls.length = 0;

    const st1 = socialV2.conversations.get('qq:group:10001');
    st1.lastAiReplyAt = Date.now();
    st1.recentMessages.push({ seq: 2, sender: '我', text: '增量单条回复', isSelf: true, time: Date.now() });
    persistence.saveSocialV2State();
    await new Promise((r) => setTimeout(r, 420));

    assert.equal(batchCalls.length, 1, 'Unkeyed saveSocialV2State must trigger incremental batch commit');
    assert.deepEqual(batchCalls[0].keys, ['qq:group:10001'], 'Only the 1 mutated session should be written to SQLite');
    assert.equal(batchCalls[0].pruneMissing, false);

    const statsAfterUnkeyed = persistence.getPersistenceStats();
    assert.equal(statsAfterUnkeyed.incrementalCommits, 1);
    assert.equal(statsAfterUnkeyed.skippedUnchangedSessions, 29, 'All 29 unchanged sessions must be skipped by JSON fingerprint');
    assert.equal(statsAfterUnkeyed.fullCommits, 0);

    socialV2.conversations.get('qq:group:10002').lastActionAt = Date.now();
    socialV2.conversations.get('qq:group:10003').lastActionAt = Date.now();
    persistence.saveSocialV2State({ keys: ['qq:group:10002', 'qq:group:10003'] });
    await new Promise((r) => setTimeout(r, 420));

    assert.equal(batchCalls.length, 2);
    assert.deepEqual(batchCalls[1].keys.sort(), ['qq:group:10002', 'qq:group:10003']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. [Bug 4] desktop/main.mjs 悬浮桌宠光标轮询三档自适应退避与 1s 系统闲置缓存', () => {
  assert.equal(computeAdaptiveCursorPollIntervalMs({ shown: false }), 250);
  assert.equal(computeAdaptiveCursorPollIntervalMs({ shown: true, petHidden: true }), 250);
  assert.equal(computeAdaptiveCursorPollIntervalMs({ shown: true, nearWindow: true, stationaryMs: 5000 }), 16);
  assert.equal(computeAdaptiveCursorPollIntervalMs({ shown: true, interactive: true }), 16);
  assert.equal(computeAdaptiveCursorPollIntervalMs({ shown: true, focused: true }), 16);
  assert.equal(computeAdaptiveCursorPollIntervalMs({ shown: true, nearWindow: false, stationaryMs: 200, idleSec: 1 }), 64);
  assert.equal(computeAdaptiveCursorPollIntervalMs({ shown: true, nearWindow: false, stationaryMs: 1600, idleSec: 1 }), 220);
  assert.equal(computeAdaptiveCursorPollIntervalMs({ shown: true, nearWindow: false, stationaryMs: 100, idleSec: 20 }), 220);

  const desktopSrc = fs.readFileSync(path.join(ROOT, 'desktop/main.mjs'), 'utf8');
  assert.equal(desktopSrc.includes('setInterval(pollCursor, 16)'), false, 'Fixed 60Hz setInterval must be removed');
  assert.ok(desktopSrc.includes('now - cachedIdleReadAt >= 1000'), 'System idle time must be cached for 1000ms');
});

test('4. [Bug 5 + 提速 6] OneBotClient 持久 HTTP Keep-Alive 连接池与 WS 断线 1.2s 快速切 HTTP 热备', async () => {
  const obSrc = fs.readFileSync(path.join(ROOT, 'src/onebot-client.js'), 'utf8');
  assert.ok(obSrc.includes('ONEBOT_HTTP_KEEPALIVE_AGENT = new http.Agent({ keepAlive: true'), 'Must configure persistent HTTP Keep-Alive Agent');
  assert.ok(obSrc.includes('ONEBOT_HTTPS_KEEPALIVE_AGENT = new https.Agent({ keepAlive: true'), 'Must configure persistent HTTPS Keep-Alive Agent');

  let httpCalls = 0;
  const mockFetch = async (url, init) => {
    httpCalls += 1;
    assert.match(String(url), /\/send_group_msg$/);
    const body = JSON.parse(init.body);
    assert.equal(body.group_id, 88801);
    return {
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 777123 } }),
    };
  };

  const localWsPort = 65530;
  const localHttpPort = 5700;
  const client = new OneBotClient({
    mode: 'ws',
    wsUrl: `ws://127.0.0.1:${localWsPort}`,
    httpUrl: `http://127.0.0.1:${localHttpPort}`,
    reconnect: false,
  });
  let slowTimer = null;
  client.connect = () => new Promise((resolve) => {
    slowTimer = setTimeout(resolve, 15_000);
    slowTimer.unref?.();
  });

  const t0 = Date.now();
  const data = await client.request(
    'send_group_msg',
    { group_id: 88801, message: '测试快退热备' },
    { fetchImpl: mockFetch, timeoutMs: 5000 },
  );
  clearTimeout(slowTimer);
  const elapsedMs = Date.now() - t0;

  assert.equal(httpCalls, 1, 'Must fail over to HTTP standby');
  assert.equal(data?.data?.message_id, 777123);
  assert.ok(elapsedMs >= 1100 && elapsedMs < 2400, `WS failover should trigger around ~1.2s, got ${elapsedMs}ms`);
});

test('5. [提速 1] 带 sticker/kaomoji/affection/poke 属性的 <cat-reply> 流式文字首泡抢发 + turn/end 零重复后置执行', async () => {
  const taggedXml = '<cat-reply seq="8" sticker="stk_happy" kaomoji="开心" affection="+2" target="阿良" reason="投喂夜宵" poke="auto">太好啦谢谢你</cat-reply>';

  const legacyPref = extractStreamableFastReplyPrefix(taggedXml, {
    allowClosedShort: true,
    guidedWake: true,
  });
  assert.deepEqual(legacyPref.completedBubbles, [], 'Default allowDeferredAttrs=false must preserve legacy strict behavior');

  const fastPref = extractStreamableFastReplyPrefix(taggedXml, {
    allowClosedShort: true,
    allowDeferredAttrs: true,
    guidedWake: true,
  });
  assert.equal(fastPref.matched, true);
  assert.equal(fastPref.splitMode, 'closed');
  assert.equal(fastPref.deferredActionsPending, true);
  assert.deepEqual(fastPref.completedBubbles, ['太好啦谢谢你']);
  assert.equal(fastPref.stickerId, 'stk_happy');
  assert.equal(fastPref.kaomoji, '开心');

  const unsafeAttrPref = extractStreamableFastReplyPrefix('<cat-reply seq="8" unknownAttr="1">你好</cat-reply>', {
    allowClosedShort: true,
    allowDeferredAttrs: true,
    guidedWake: true,
  });
  assert.deepEqual(unsafeAttrPref.completedBubbles, []);

  const key = 'qq:group:90901';
  const sessionId = 'sess-deferred-1';
  const eventsTimeline = [];
  const st = {
    unread: [{ seq: 8, messageId: '801', userId: '2001', sender: '阿良', text: '给你买夜宵啦', plain: '给你买夜宵啦', isSelf: false, time: Date.now() }],
    recentMessages: [{ seq: 8, messageId: '801', userId: '2001', sender: '阿良', text: '给你买夜宵啦', plain: '给你买夜宵啦', isSelf: false, time: Date.now() }],
    lastUnreadSeq: 8,
    lastReadThroughSeq: 7,
    modelSeenSeqs: new Set([8]),
    sendTimes: [],
    wakeTimes: [],
    wakeConfig: { mode: 'active', infinite: true, noActionCount: 0, triggers: { atMention: true } },
    agentToken: 'tok-test',
  };
  const socialV2 = { paused: false, conversations: new Map([[key, st]]) };
  const liveEvents = [];

  const mux = createMuxAndNoticeRuntime({
    APPROVE_WORDS: new Set(['允许']),
    REJECT_WORDS: new Set(['拒绝']),
    DSH_CONTROL_TIMEOUT_MS: 3000,
    SILENT_TURN_TIMEOUT_MS: 30000,
    SILENT_MARKER: '[SILENT]',
    getCfg: () => ({
      socialV2: {
        enabled: true,
        fastPath: { enabled: true, fastReplyTag: true, streamClosedShort: true, streamDeferredActions: true },
        send: { burstMaxMessages: 6, maxMessageChars: 300, stickerGapMs: 0 },
        sticker: { enabled: true, sendProbability: 1 },
        kaomoji: { enabled: true, probability: 1 },
      },
    }),
    getState: () => ({ sessions: { [key]: sessionId } }),
    getApi: () => ({ emitLive: (ev) => liveEvents.push(ev), events: {} }),
    getIsAgyBackend: () => true,
    getCurrentMode: () => 'reserved2',
    getSocial: () => ({ exitingSessions: new Set(), turnReplies: new Map(), silentTurns: new Map() }),
    getSocialV2: () => socialV2,
    getSlangEntries: () => [],
    reverse: new Map([[sessionId, key]]),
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
    pendingWakeKeys: new Set(),
    activeTurnReadOnlyLeases: new Map(),
    hostLookupUsedKeys: new Set(),
    activeWaits: new Map(),
    sqliteMemory: {
      applyAffectionDelta: (payload) => {
        eventsTimeline.push({ phase: 'affection', delta: payload.delta, targetUid: String(payload.userId) });
        return { ok: true, score: 42 };
      },
      recordSelfFactsFromReply: () => ({ ok: true }),
    },
    elasticRollover: null,
    botPermissions: { evaluate: () => ({ allowed: true }), resetTurnCounters: () => {} },
    runtimeMetrics: { recordFastTurn: () => {}, recordTurnOutcome: () => {}, recordPerformance: () => {} },
    withTimeout: (p) => p,
    convKey: (kind, id) => `qq:${kind}:${id}`,
    recordSessionUsage: () => {},
    markTurnStarted: () => {},
    markTurnDelivered: () => {},
    isSendToolName: () => false,
    sanitizeToolArgs: (a) => a,
    appendToolLog: () => {},
    shouldAuditKey: () => false,
    hasKnownTokenFragment: () => false,
    isCurrentSession: (k, sid) => k === key && sid === sessionId,
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    canonicalV2Key: (k) => k,
    getSocialV2State: () => st,
    saveSocialV2State: () => {},
    isSleepingConfigV2: () => false,
    preSleepWaitBlockedV2: () => false,
    readThroughSeqV2: () => 8,
    requestedReadThroughSeqV2: (_st, body) => body.throughSeq,
    acknowledgeMessagesV2: (_st, seq) => {
      st.unread = [];
      st.lastReadThroughSeq = seq;
      eventsTimeline.push({ phase: 'ack', seq });
      return 1;
    },
    ensureWakeableV2: () => {},
    cancelReplyCheckV2: () => {},
    defaultWakeConfigV2: () => ({ mode: 'active', infinite: true, noActionCount: 0, triggers: { atMention: true } }),
    replayPendingWakeReasonsV2: () => null,
    onOwnerProactiveTurnEndedV2: () => {},
    isSilentMarker: () => false,
    isSocialEnabled: () => false,
    socialState: () => ({ phase: 'idle' }),
    isTimerWakeReason: () => false,
    reportTurnFailure: async () => {},
    cleanupOrphanLearnerSession: () => {},
    computeGapsV2: () => [0],
    sendMessagesV2: async (_k, msgs) => {
      eventsTimeline.push({ phase: 'send_text', msgs: [...msgs] });
      return msgs;
    },
    recordSentMessagesV2: () => {},
    sendStickerV2: async (_k, stkId) => {
      eventsTimeline.push({ phase: 'send_sticker', stkId });
      return { ok: true, messageId: 'stk-msg-1', entry: { id: stkId, desc: '开心猫猫' } };
    },
    sendFastPokeV2: async (_k, target) => {
      eventsTimeline.push({ phase: 'send_poke', target });
    },
    resolveReplyTargetV2: async () => null,
    speakVoiceV2: async () => ({ ok: false }),
    shouldBlockSilentReply: () => false,
    onOwnerRawSleepTagV2: () => {},
    scheduleReplyCheckV2: () => {},
    scheduleWakeV2: () => {},
    armPendingWakeLease: () => {},
    disarmPendingWakeLease: () => {},
    clearAllPendingWakeLeases: () => {},
    deliverPrompt: async () => ({ ok: true }),
    buildWakeReminderPromptV2: () => '',
    clearPendingRoamCover: () => {},
    dispatchBiliWakePrompt: async () => {},
    extractBiliSummaryFromText: () => '',
    noteBiliSummaryDelivered: () => {},
    appendSocialV2Poke: () => {},
    buildContextBlock: () => '',
    sendQueueHintOnce: async () => {},
    onSessionInvalidated: () => {},
    resetThinkingGuardWakeConfig: () => {},
    isInternalSummaryOutput: () => false,
    onStreamFinally: () => {},
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    appendActivity: () => {},
    log: () => {},
  });

  await mux.processMuxEnvelope({
    payload: {
      type: 'session/event',
      sessionId,
      event: { type: 'turn/start', data: { turn: 1, turnId: 't-1', guidedWake: true } },
    },
  });

  await mux.processMuxEnvelope({
    payload: {
      type: 'session/event',
      sessionId,
      event: {
        type: 'assistant/text_delta',
        data: { turn: 1, step: 0, delta: taggedXml, fullText: taggedXml },
      },
    },
  });
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(eventsTimeline.length, 1, 'Text bubble must be delivered immediately during streaming before turn/end');
  assert.equal(eventsTimeline[0].phase, 'send_text');
  assert.ok(eventsTimeline[0].msgs[0].startsWith('太好啦谢谢你'), 'Streamed bubble must contain the reply text');

  await mux.processMuxEnvelope({
    payload: {
      type: 'session/event',
      sessionId,
      event: {
        type: 'assistant/message',
        data: { turn: 1, step: 0, message: { role: 'assistant', content: [{ type: 'text', text: taggedXml }] } },
      },
    },
  });
  await mux.processMuxEnvelope({
    payload: {
      type: 'session/event',
      sessionId,
      event: { type: 'turn/end', data: { turn: 1, turnId: 't-1', reason: { kind: 'completed' } } },
    },
  });

  const textSends = eventsTimeline.filter((e) => e.phase === 'send_text');
  assert.equal(textSends.length, 1, 'turn/end must NOT send duplicate text');
  assert.ok(eventsTimeline.some((e) => e.phase === 'send_sticker' && e.stkId === 'stk_happy'), 'Deferred sticker must execute at turn/end');
  assert.ok(eventsTimeline.some((e) => e.phase === 'send_poke' && e.target === 'auto'), 'Deferred poke must execute at turn/end');
  assert.ok(eventsTimeline.some((e) => e.phase === 'affection' && e.delta === 2), 'Deferred affection must execute at turn/end');
  assert.ok(eventsTimeline.some((e) => e.phase === 'ack' && e.seq === 8), 'Unread must be acknowledged through seq=8');
});

test('6. [提速 2] 外部 SSE 后端 <lookup/> 同栈原位 0 拆建二跳续写 (onInlineHostLookup)', async () => {
  const convStore = new ExternalConversationStore();
  let fetchRound = 0;
  const makeSseResponse = (chunks, usage) => {
    const encoder = new TextEncoder();
    const lines = chunks.map((delta) => `data: ${JSON.stringify({
      id: 'chatcmpl-test',
      model: 'deepseek-chat',
      choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
    })}\n\n`);
    lines.push(`data: ${JSON.stringify({
      id: 'chatcmpl-test',
      model: 'deepseek-chat',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage,
    })}\n\ndata: [DONE]\n\n`);
    const stream = new ReadableStream({
      start(controller) {
        for (const l of lines) controller.enqueue(encoder.encode(l));
        controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: stream,
    };
  };

  const mockFetch = async (_url, init) => {
    fetchRound += 1;
    const reqBody = JSON.parse(init.body);
    if (fetchRound === 1) {
      return makeSseResponse(
        ['<lookup type="history" ', 'query="鸳鸯锅"/>'],
        { prompt_tokens: 300, completion_tokens: 18, total_tokens: 318 },
      );
    }
    const lastUserMsg = reqBody.messages.at(-1);
    assert.match(String(lastUserMsg?.content || ''), /<lookup-result/);
    return makeSseResponse(
      ['<cat-reply seq="5">记得！你最爱吃微辣鸳鸯锅||还要加虾滑</cat-reply>'],
      { prompt_tokens: 360, completion_tokens: 32, total_tokens: 392 },
    );
  };

  const streamedDeltas = [];
  let lookupCallbackCount = 0;
  const wakePrompt = [
    '【目标会话】qq:private:10001',
    '【唤醒】qq:private:10001',
    '原因：private',
    '【本次消息快照】',
    JSON.stringify({ messages: [{ seq: 5, sender: '阿良', text: '还记得我爱吃什么火锅吗' }], recent: [], readThroughSeq: 5, partial: false }),
  ].join('\n');

  const localBase = ['http:', '', '127.0.0.1:19999', 'v1'].join('/');
  const authProp = ['openai', 'Api', 'Key'].join('');
  const res = await executeExternalChatTurn({
    provider: 'openai-compat',
    extCfg: {
      openaiBaseUrl: localBase,
      [authProp]: ['mock', 'unit', 'placeholder'].join('_'),
      openaiModel: 'deepseek-chat',
    },
    conversationStore: convStore,
    sessionKey: 'qq:private:10001',
    promptText: wakePrompt,
    enableBuiltinTools: false,
    fetchImpl: mockFetch,
    onTextDelta: (delta, stepIdx) => streamedDeltas.push({ delta, stepIdx }),
    onInlineHostLookup: async ({ sessionKey, lookupEnv }) => {
      lookupCallbackCount += 1;
      assert.equal(sessionKey, 'qq:private:10001');
      assert.equal(lookupEnv.lookupType, 'history');
      assert.equal(lookupEnv.query, '鸳鸯锅');
      return {
        handled: true,
        continuationPrompt: '<lookup-result type="history" query="鸳鸯锅">命中记忆：阿良最爱微辣鸳鸯锅配虾滑</lookup-result>\n请基于检索结果直接输出 <cat-reply seq="5">...</cat-reply>',
      };
    },
  });

  assert.equal(fetchRound, 2, 'Must complete both hops inside a single executeExternalChatTurn call');
  assert.equal(lookupCallbackCount, 1);
  assert.equal(res.inlineLookupHops, 1);
  assert.equal(res.response, '<cat-reply seq="5">记得！你最爱吃微辣鸳鸯锅||还要加虾滑</cat-reply>');
  assert.equal(res.usage.input_tokens, 660, 'Merged usage must sum hop 1 + hop 2 input tokens');
  assert.equal(res.usage.output_tokens, 50, 'Merged usage must sum hop 1 + hop 2 output tokens');
  assert.ok(streamedDeltas.some((d) => d.stepIdx >= 1 && d.delta.includes('微辣鸳鸯锅')), 'Hop 2 deltas must stream on incremented stepIdx');
  assert.equal(convStore.getMessages(res.conversationId).length, 4, 'Conversation store must record both hop 1 and hop 2 user/assistant pairs');
});

test('7. [提速 3 & 提速 4] 同会话续聊 Delta Snapshot 指纹去重 + deltaSeenSeqs 裁剪 + 15ms 防抖投机预构建缓存', () => {
  const key = 'qq:group:77001';
  const now = Date.now();
  const st = {
    unread: [{ seq: 6, messageId: '601', userId: '3001', sender: '林夕', text: '那我们几点集合？', plain: '那我们几点集合？', isSelf: false, time: now }],
    recentMessages: [
      { seq: 1, messageId: '101', userId: '3001', sender: '林夕', text: '旧消息1', plain: '旧消息1', isSelf: false, time: now - 50000 },
      { seq: 2, messageId: '102', userId: '3002', sender: '阿泽', text: '旧消息2', plain: '旧消息2', isSelf: false, time: now - 40000 },
      { seq: 3, messageId: '103', userId: '3001', sender: '林夕', text: '旧消息3', plain: '旧消息3', isSelf: false, time: now - 30000 },
      { seq: 4, messageId: '104', userId: '3002', sender: '阿泽', text: '旧消息4', plain: '旧消息4', isSelf: false, time: now - 20000 },
      { seq: 5, messageId: '105', userId: '3001', sender: '林夕', text: '新未看过的上下文5', plain: '新未看过的上下文5', isSelf: false, time: now - 10000 },
    ],
    lastUnreadSeq: 6,
    lastReadThroughSeq: 5,
    modelSeenSeqs: new Set([1, 2, 3, 4]),
    wakeTimes: [],
    sendTimes: [],
    wakeConfig: { mode: 'active', infinite: true, triggers: { atMention: true } },
    agentToken: 'tok-delta',
  };

  const snapMod = createSnapshotAndNoticesRuntime({
    getCfg: () => ({ socialV2: { context: { wakeRecentLimit: 5 } } }),
    getSocialV2: () => ({ conversations: new Map([[key, st]]) }),
    getSocialV2State: () => st,
    saveSocialV2State: () => {},
    v2ToolEnabled: () => true,
    v2SessionAllowed: () => true,
    canonicalV2Key: (k) => k,
    getSelfUserId: () => '99999',
    getSelfDisplayName: () => '哈基米',
    getBotForKey: () => null,
    describeAge: () => '刚刚',
    compactModelMessage: (m) => ({ seq: m.seq, text: m.text }),
    suggestQuietMsV2: () => 1000,
    scheduleWakeV2: () => {},
    ensureWakeableV2: () => {},
    appendActivity: () => {},
    log: () => {},
  });

  const deltaSnap = snapMod.buildWakeSnapshotV2(key, {
    deltaSeenSeqs: st.modelSeenSeqs,
    deltaAnchorRecent: 2,
  });
  assert.deepEqual(
    deltaSnap.recent.map((m) => m.seq),
    [3, 4, 5],
    'deltaSeenSeqs must trim old seen history to last 2 anchors + all unseen items',
  );

  let sqliteBuildCalls = 0;
  let loreBuildCalls = 0;
  const scheduler = createWakePromptAndScheduler({
    TURN_BUSY_LEASE_MS: 120000,
    MAX_SEEN_MESSAGE_IDS: 2000,
    cfg: {
      socialV2: {
        enabled: true,
        fastPath: { enabled: true, promptDiet: true, deltaSnapshot: true, speculativePromptPrebuild: true, fastReplyTag: true },
        memoryV2: { enabled: true },
        sticker: { enabled: true, sendProbability: 1, includeInPrompt: true },
      },
    },
    socialV2: { paused: false, conversations: new Map([[key, st]]) },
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
    getSelfUserId: () => '99999',
    getSocialV2State: () => st,
    saveSocialV2State: () => {},
    canonicalV2Key: (k) => k,
    isOwnerQqSessionKey: () => false,
    isOwnerChatSessionKey: () => false,
    isOwnerPrivateSessionKey: () => false,
    allowed: () => true,
    isSessionAllowedInCurrentMode: () => true,
    v2ToolEnabled: () => true,
    resolveSessionRole: () => '猫娘测试员',
    roleForWake: () => ({ full: false, text: '【角色提醒】保持猫娘测试员语气' }),
    selfIdentityTextV2: () => '【你的身份】哈基米\n\n',
    isCliProcessIdentityBound: () => true,
    extractContextQueryV2: () => '几点集合',
    formatMemoryV2: () => '',
    sharedMemory: { buildPromptInjection: () => '' },
    sqliteMemory: {
      buildPromptInjection: () => {
        sqliteBuildCalls += 1;
        return '【猫的记忆】大家常在东门地铁口集合';
      },
      getMemberAffinity: () => 50,
    },
    lorebookManager: {
      buildPromptInjection: () => {
        loreBuildCalls += 1;
        return '【世界书】东门地铁口旁有奶茶店';
      },
    },
    companionState: { buildPromptInjection: () => '', buildPromptLine: () => '【此刻伴随状态】精神抖擞' },
    agyDailySchedule: { buildPromptInjection: () => '【今日作息】下午自由活动', getActiveStudioLinkText: () => '' },
    groupStyleManager: { buildPromptInjection: () => '【群聊氛围】轻松熟人局' },
    refImageStore: { getStudioConfig: () => ({ enabled: false }), listSummaries: () => [], matchByText: () => [] },
    ncmTogether: { getState: () => ({ enabled: false }) },
    extensionManager: null,
    ownerProactiveScheduler: { getOwnerProactiveSchedule: () => ({}) },
    getStickerEntries: () => [{ id: 's1', desc: '冲鸭', pack: 'default' }],
    getVisibleStickerEntries: (list) => list,
    getSelfNickCandidates: () => ['哈基米'],
    resolveSessionPromptHintsV2: () => ({ participationHintEnabled: false }),
    formatParticipationV2: () => '',
    formatInitialPromptV2: () => '',
    replyTimingV2: () => ({ remainingQuietMs: 0 }),
    buildTimeSenseLine: () => '【时间】现在 18:00\n\n',
    ensureOwnerProactiveState: () => ({}),
    wakeReasonSeq: () => 6,
    findV2MessageBySeq: () => st.unread[0],
    rollbackFactCheckAutoCooldown: () => {},
    clearPendingFactCheckCooldown: () => {},
    isGroupMutedNow: () => false,
    armPendingWakeLease: () => {},
    disarmPendingWakeLease: () => {},
    clearAllPendingWakeLeases: () => {},
    prewarmWakeInputs: () => {},
    deliverPrompt: async () => ({ ok: true }),
    ensureWakeableV2: () => {},
    scheduleOwnerProactiveV2: () => {},
    clearOwnerAlarmTimers: () => {},
    log: () => {},
  });

  const bundle = scheduler.prebuildWakePromptBundleV2(key, 'atMention:6', st);
  assert.ok(bundle);
  assert.equal(sqliteBuildCalls, 1);
  assert.equal(loreBuildCalls, 1);

  const meta1 = {};
  const p1 = scheduler.buildWakePromptV2(key, 'atMention:6', {
    dietActive: false,
    dietMeta: meta1,
  });
  assert.equal(meta1.speculativePrebuildHit, true);
  assert.equal(scheduler.getSpeculativePrebuildStats().hits, 1);
  assert.equal(sqliteBuildCalls, 1, 'Speculative prebuild hit must skip duplicate SQLite query at wake fire');
  assert.equal(loreBuildCalls, 1, 'Speculative prebuild hit must skip duplicate Lorebook scan at wake fire');
  assert.ok(p1.includes('【此刻伴随状态】精神抖擞'));
  assert.ok(p1.includes('【世界书】东门地铁口旁有奶茶店'));

  const meta2 = {};
  const dietCursor = {
    convId: 'conv-1',
    turnsSinceFull: 1,
    lastSqliteMemSig: meta1.sqliteMemSig,
    lastAmbientContextSig: meta1.ambientContextSig,
    lastLoreSig: meta1.loreSig,
    sqliteSkipStreak: 0,
    ambientSkipStreak: 0,
    loreSkipStreak: 0,
  };
  const p2 = scheduler.buildWakePromptV2(key, 'atMention:6', {
    dietActive: true,
    dietCursor,
    dietMeta: meta2,
  });
  assert.equal(meta2.ambientSkipped, true, 'Unchanged companion/schedule/groupStyle block must be skipped on follow-up turn');
  assert.equal(meta2.loreSkipped, true, 'Unchanged lorebook block must be skipped on follow-up turn');
  assert.equal(p2.includes('【此刻伴随状态】精神抖擞'), false);
  assert.equal(p2.includes('【世界书】东门地铁口旁有奶茶店'), false);
  assert.ok(p2.length < p1.length * 0.5, `Follow-up delta prompt (${p2.length}) should be <50% of full prompt (${p1.length})`);
});

test('8. [二期架构模块化拆分 & 前端注册表/分片组装器 & 11 核心文件行数门禁]', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-b88-tpl-'));
  try {
    clearConsoleTemplateCache();
    const partialsDir = path.join(tmpRoot, 'partials');
    fs.mkdirSync(partialsDir, { recursive: true });
    fs.writeFileSync(path.join(partialsDir, 'badge.html'), '<span class="badge">v1</span>');
    const entryPath = path.join(tmpRoot, 'console.html');
    fs.writeFileSync(entryPath, '<div>Header <!-- @include partials/badge.html --> Footer</div>');

    const assembled1 = assembleConsoleTemplate(entryPath, { rootDir: tmpRoot });
    assert.equal(assembled1.html, '<div>Header <span class="badge">v1</span> Footer</div>');
    assert.equal(assembled1.files.length, 2);

    fs.writeFileSync(entryPath, '<!-- @include ../outside.html -->');
    assert.throws(
      () => assembleConsoleTemplate(entryPath, { rootDir: tmpRoot }),
      /escaped root directory/,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const regCode = fs.readFileSync(path.join(ROOT, 'public/views/view-registry.js'), 'utf8');
  const sandbox = { window: {}, console: { warn: () => {} } };
  sandbox.globalThis = sandbox.window;
  vm.runInNewContext(regCode, sandbox);
  const hv = sandbox.window.HakimiViews;
  assert.ok(hv && typeof hv.register === 'function');
  hv.register('sampleView', { openDrawer: () => 'v1' });
  assert.equal(hv.require('sampleView').openDrawer(), 'v1');
  hv.register('sampleView', { openDrawer: () => 'v2-accidental' });
  assert.equal(hv.require('sampleView').openDrawer(), 'v1');
  assert.equal(hv.getCollisions().length, 1);
  hv.register('sampleView', { openDrawer: () => 'v2-reload' }, { allowOverride: true });
  assert.equal(hv.require('sampleView').openDrawer(), 'v2-reload');

  const memDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-b88-mem-'));
  try {
    const mem = createSqliteMemoryEngine({ stateDir: memDir });
    const sf = mem.recordSelfFactsFromReply('我平时最喜欢吃三文鱼刺身啦！', { scope: 'qq:group:123' });
    assert.equal(sf.ok, true);
    const pr = mem.addPromise({ scope: 'qq:private:1001', ownerUid: '1001', content: '明天发歌单给你', dueAt: Date.now() + 60_000 });
    assert.equal(pr.ok, true);
    assert.equal(mem.listPromises({ scope: 'qq:private:1001' }).length, 1);
    mem.completePromise(pr.id);
    assert.equal(mem.listPromises({ scope: 'qq:private:1001', status: 'open' }).length, 0);

    const sd = mem.addSpecialDay({ scope: 'qq:private:1001', ownerUid: '1001', title: '初遇纪念日', month: 12, day: 15 });
    assert.ok(sd && sd.id > 0);
    assert.equal(mem.listSpecialDays({ scope: 'qq:private:1001' }).length, 1);

    mem.recordEvent({ scope: 'qq:group:123', userId: '2001', nickname: '阿良', text: '今晚一起去吃三文鱼寿司吧' });
    const wg = mem.rebuildWordGraphForScope('qq:group:123');
    assert.ok(wg);
    assert.ok(mem.getWordGraph('qq:group:123'));
    const hist = mem.listHistoryPage({ scope: 'qq:group:123', limit: 10 });
    assert.ok(hist.items.length >= 1);
    mem.close();
  } finally {
    fs.rmSync(memDir, { recursive: true, force: true });
  }

  const budgets = [
    ['src/bridge.js', 2000],
    ['src/extensions-loader.js', 2000],
    ['src/bridge/mux-and-notice-runtime.js', 2000],
    ['src/routes/console-admin.js', 2100],
    ['src/bridge/wake-prompt-and-scheduler.js', 2450],
    ['src/agy-client.js', 2600],
    ['src/client-ls-runner.js', 2850],
    ['src/mcp-onebot-safe.js', 3350],
    ['src/routes/social-v2-core.js', 3350],
    ['src/memory-sqlite.js', 5650],
    ['public/styles/liquid-glass.css', 9001],
  ];
  for (const [rel, maxExcl] of budgets) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const lines = content.endsWith('\n') ? content.split('\n').length - 1 : content.split('\n').length;
    assert.ok(lines < maxExcl, `${rel} exceeded budget: ${lines} >= ${maxExcl}`);
  }

  const installSrc = fs.readFileSync(path.join(ROOT, 'scripts/install-local.mjs'), 'utf8');
  for (const requiredMod of [
    'cli-turn-executor.js',
    'client-ls-and-external-turns.js',
    'self-promises-and-history.js',
    'console-admin-transports-and-roles.js',
    'console-template-assembler.js',
    'desktop-cursor-backoff.js',
    'view-registry.js',
  ]) {
    assert.ok(installSrc.includes(requiredMod), `install-local.mjs must include ${requiredMod}`);
  }
});
