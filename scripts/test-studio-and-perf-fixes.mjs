import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import {
  sniffWakePromptIntents,
  resolveTurnReadOnlyPolicy,
  evaluateScopedMcpAccess,
} from '../src/v2-hybrid-speedup.js';
import {
  createRefImageStore,
  buildRefImagePromptHint,
} from '../src/ref-image-lib.js';
import { decide as guardDecide } from '../cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs';
import {
  computeMessageMergeDelay,
  normalizeMessageMergeConfig,
  resolveExistingWakeUpdate,
  resolvePrivateFastMergeWaitMs,
  resolveSmartDirectMergeWaitMs,
} from '../src/message-merge.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { createMuxAndNoticeRuntime } from '../src/bridge/mux-and-notice-runtime.js';
import { fitPromptWithinBudget, MAX_CLIENT_LS_PROMPT_CHARS } from '../src/agy-client.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createSnapshotAndNoticesRuntime } from '../src/bridge/social-v2-snapshot-and-notices.js';
import { convertTrajectoryStepsToEntries } from '../src/client-ls-runner.js';

function makeTinyPngBuffer() {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const tBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([tBuf, data])), 0);
    return Buffer.concat([lenBuf, tBuf, data, crcBuf]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = zlib.deflateSync(Buffer.from([0, 255, 128, 192]));
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

const TINY_PNG_BUF = makeTinyPngBuffer();
const TINY_PNG_B64 = TINY_PNG_BUF.toString('base64');

test('Phase 1.1: sniffWakePromptIntents catches natural self-drawing prompts and gates image routes accurately', () => {
  const positivePrompts = [
    '画你自己',
    '画你',
    '画一下你自己',
    '把你自己画出来',
    '画哈基米',
    '画猫猫',
    '拍张照看看',
    '来张图',
    '生张图',
  ];
  for (const text of positivePrompts) {
    const res = sniffWakePromptIntents({
      unreadMessages: [{ text }],
      contextQuery: text,
      lazyEnabled: true,
    });
    assert.equal(res.needsImageGen, true, `应当识别生图意图: "${text}"`);
  }

  const customRoleHit = sniffWakePromptIntents({
    unreadMessages: [{ text: '画小八在吃拉面' }],
    contextQuery: '画小八在吃拉面',
    selfNames: ['小八'],
    lazyEnabled: true,
  });
  assert.equal(customRoleHit.needsImageGen, true);

  const negativePrompts = [
    '今天下午的计划是什么？',
    '别给我画饼了哈哈',
    '这部番的动画画面和画质真不错，画风很舒服',
  ];
  for (const text of negativePrompts) {
    const res = sniffWakePromptIntents({
      unreadMessages: [{ text }],
      contextQuery: text,
      lazyEnabled: true,
    });
    assert.equal(res.needsImageGen, false, `不应误触发生图意图: "${text}"`);
  }

  const casualPolicy = resolveTurnReadOnlyPolicy({
    isGroup: true,
    isOwnerSession: false,
    fastPathEnabled: true,
    scopedReadOnlyMcp: 'auto',
    intentSniff: { needsImageGen: false },
  });
  assert.equal(
    evaluateScopedMcpAccess({
      boundKey: 'group:1001',
      requestedKey: 'group:1001',
      toolName: '/api/socialV2/codex-generate-image',
      turnPolicy: casualPolicy,
    }).allowed,
    false,
  );
  assert.equal(
    evaluateScopedMcpAccess({
      boundKey: 'group:1001',
      requestedKey: 'group:1001',
      toolName: '/api/socialV2/send-self-image',
      turnPolicy: casualPolicy,
    }).allowed,
    false,
  );

  const imagePolicy = resolveTurnReadOnlyPolicy({
    isGroup: true,
    isOwnerSession: false,
    fastPathEnabled: true,
    scopedReadOnlyMcp: 'auto',
    intentSniff: { needsImageGen: true },
  });
  assert.equal(
    evaluateScopedMcpAccess({
      boundKey: 'group:1001',
      requestedKey: 'group:1001',
      toolName: '/api/socialV2/codex-generate-image',
      turnPolicy: imagePolicy,
    }).allowed,
    true,
  );
  assert.equal(
    evaluateScopedMcpAccess({
      boundKey: 'group:1001',
      requestedKey: 'group:1001',
      toolName: '/api/socialV2/send-self-image',
      turnPolicy: imagePolicy,
    }).allowed,
    true,
  );
});

test('Phase 1.2 & 1.3: Wake prompt auto-pins ⭐本人 reference image (or built-in avatar fallback) and enforces visual override over role card', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-studio-fix-'));
  try {
    const builtinAvatar = path.join(tmpRoot, 'assets', 'cat-avatar.png');
    fs.mkdirSync(path.dirname(builtinAvatar), { recursive: true });
    fs.writeFileSync(builtinAvatar, TINY_PNG_BUF);

    const refImageStore = createRefImageStore({ rootDir: tmpRoot });
    const convState = {
      agentToken: 'test_session_tok_1',
      unread: [{ seq: 1, sender: '主人', userId: '10001', text: '画你自己', plain: '画你自己', time: Date.now() }],
      recentMessages: [{ seq: 1, sender: '主人', userId: '10001', text: '画你自己', plain: '画你自己', isSelf: false, time: Date.now() }],
      wakeConfig: { mode: 'diving', infinite: true, triggers: { atMention: true } },
    };

    let currentQuery = '画你自己';
    let roleText = '旧角色卡文字：白发红瞳';
    const scheduler = createWakePromptAndScheduler({
      TURN_BUSY_LEASE_MS: 60_000,
      MAX_SEEN_MESSAGE_IDS: 100,
      cfg: { ownerQQ: '10001', socialV2: { fastPath: { enabled: true, lazyToolGuides: true } } },
      socialV2: { conversations: new Map([['private:10001', convState]]), paused: false },
      sqliteMemory: { buildPromptInjection: () => '', recordEvent: () => {} },
      runtimeDb: null,
      sharedMemory: { buildPromptInjection: () => '' },
      refImageStore,
      companionState: { buildPromptLine: () => '' },
      agyDailySchedule: { getActiveStudioLinkText: () => '', buildPromptInjection: () => '' },
      groupStyleManager: { buildPromptInjection: () => '' },
      ncmTogether: { getState: () => ({}) },
      semanticAux: null,
      extensionManager: null,
      ownerProactiveScheduler: { getOwnerProactiveSchedule: () => ({ tiers: {} }) },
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
      getStickerEntries: () => [],
      canonicalV2Key: (k) => k,
      allowed: () => true,
      isOwnerQqSessionKey: () => true,
      getSocialV2State: () => convState,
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
      isCliProcessIdentityBound: () => true,
      resolveSessionRole: () => '测试猫娘',
      roleForWake: () => ({ full: true, text: roleText }),
      selfIdentityTextV2: () => '',
      extractContextQueryV2: () => currentQuery,
      formatMemoryV2: () => '',
      resolveSessionPromptHintsV2: () => ({ participationHintEnabled: false, proactiveHintEnabled: false }),
      formatParticipationV2: () => '',
      getVisibleStickerEntries: () => [],
      v2ToolEnabled: () => true,
      replyTimingV2: () => ({ remainingQuietMs: 0, quietMs: 8000 }),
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
      deliverPrompt: async () => ({ ok: true }),
      ensureWakeableV2: () => {},
      resolveSelfAvatarPath: () => builtinAvatar,
      scheduleOwnerProactiveV2: () => {},
      clearOwnerAlarmTimers: () => {},
      log: () => {},
    });

    const fallbackPrompt = scheduler.buildWakePromptV2('private:10001', 'private');
    assert.match(fallbackPrompt, /默认猫猫本人主设/);
    assert.match(fallbackPrompt, /ImagePaths:/);
    assert.match(fallbackPrompt, /本人外貌最高优先级/);
    assert.ok(fallbackPrompt.includes(builtinAvatar));

    const customSelf = refImageStore.add({
      name: '粉发双马尾新主设',
      category: 'character',
      isSelf: true,
      tags: ['新主设'],
      note: '粉色双马尾与金色猫瞳',
      dataBase64: TINY_PNG_B64,
    });
    const customPrompt = scheduler.buildWakePromptV2('private:10001', 'private');
    assert.match(customPrompt, /\[人物·⭐本人\] 粉发双马尾新主设/);
    assert.match(customPrompt, /粉色双马尾与金色猫瞳/);
    assert.match(customPrompt, /严禁在生图 Prompt 中照抄与参考图冲突的旧外貌设定文字/);
    assert.equal(customPrompt.includes('默认猫猫本人主设'), false);

    const shortRole = roleText;
    roleText = shortRole.repeat(3000);
    for (const maxPromptChars of [2400, 1100]) {
      const trimmed = scheduler.buildWakePromptV2('private:10001', 'private', { directSeq: 1, maxPromptChars });
      assert.ok(trimmed.length <= maxPromptChars);
      assert.match(trimmed, /本人外貌最高优先级/);
      assert.ok(trimmed.includes(JSON.stringify(refImageStore.getSelfEntry().filePath)));
      assert.match(trimmed, /ImagePaths:/);
      assert.match(trimmed, /qq_send_generated_image/);
      assert.match(trimmed, /<cat-reply seq="1">/);
    }
    roleText = shortRole;

    currentQuery = '画一幅桂林山水风景画';
    convState.unread = [{ seq: 2, sender: '主人', userId: '10001', text: currentQuery, plain: currentQuery, time: Date.now() }];
    convState.recentMessages = [...convState.unread];
    const landscapePrompt = scheduler.buildWakePromptV2('private:10001', 'private');
    assert.equal(landscapePrompt.includes('粉发双马尾新主设'), false);

    const extHint = buildRefImagePromptHint(
      [{ ...customSelf, filePath: path.join(refImageStore.refDir, customSelf.file), isSelf: true }],
      { provider: 'openai-compat' },
    );
    assert.match(extHint, /优先直接调用 `qq_codex_generate_image`/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Phase 1.4: guard-hook.mjs permits read-only access to state/ref-images images & cat-avatar while blocking studio-config.json', () => {
  const prevEnv = process.env.QQ_CAT_DATA_DIR;
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-guard-ref-'));
  try {
    process.env.QQ_CAT_DATA_DIR = tmpData;
    const refDir = path.join(tmpData, 'state', 'ref-images');
    const assetsDir = path.join(tmpData, 'assets');
    fs.mkdirSync(refDir, { recursive: true });
    fs.mkdirSync(assetsDir, { recursive: true });

    const validRefPng = path.join(refDir, 'ref_a1b2c3d4e5f6.png');
    const validAvatarPng = path.join(assetsDir, 'cat-avatar.png');
    const secretStudioJson = path.join(refDir, 'studio-config.json');
    const indexJson = path.join(refDir, 'index.json');
    const nestedPng = path.join(refDir, 'nested', 'evil.png');
    const rootCfgJson = path.join(tmpData, 'config.json');

    fs.writeFileSync(validRefPng, TINY_PNG_BUF);
    fs.writeFileSync(validAvatarPng, TINY_PNG_BUF);
    fs.writeFileSync(secretStudioJson, JSON.stringify({ provider: 'openai-compat' }));
    fs.writeFileSync(indexJson, '{}');
    fs.mkdirSync(path.dirname(nestedPng), { recursive: true });
    fs.writeFileSync(nestedPng, TINY_PNG_BUF);
    fs.writeFileSync(rootCfgJson, JSON.stringify({ consolePort: 3100 }));

    for (const toolName of ['read_file', 'view_file']) {
      assert.equal(
        guardDecide({ toolCall: { name: toolName, args: { AbsolutePath: validRefPng } } }).decision,
        'allow',
      );
      assert.equal(
        guardDecide({ toolCall: { name: toolName, args: { Path: validAvatarPng } } }).decision,
        'allow',
      );
      assert.equal(
        guardDecide({ toolCall: { name: toolName, args: { AbsolutePath: secretStudioJson } } }).decision,
        'deny',
      );
      assert.equal(
        guardDecide({ toolCall: { name: toolName, args: { AbsolutePath: indexJson } } }).decision,
        'deny',
      );
      assert.equal(
        guardDecide({ toolCall: { name: toolName, args: { AbsolutePath: nestedPng } } }).decision,
        'deny',
      );
      assert.equal(
        guardDecide({ toolCall: { name: toolName, args: { AbsolutePath: rootCfgJson } } }).decision,
        'deny',
      );
    }

    assert.equal(
      guardDecide({
        toolCall: { name: 'generate_image', args: { ImagePaths: [validRefPng, validAvatarPng] } },
      }).decision,
      'allow',
    );
    assert.equal(
      guardDecide({
        toolCall: { name: 'generate_image', args: { ImagePaths: [secretStudioJson] } },
      }).decision,
      'deny',
    );
  } finally {
    if (prevEnv === undefined) delete process.env.QQ_CAT_DATA_DIR;
    else process.env.QQ_CAT_DATA_DIR = prevEnv;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Phase 2.1: 220ms fast debounce is preserved across consecutive messages and @ complete questions', () => {
  assert.deepEqual(
    normalizeMessageMergeConfig({ messageMergeEnabled: false, messageMergeWaitMs: 200, messageMergeMaxWaitMs: 999999 }),
    { enabled: false, waitMs: 500, maxWaitMs: 60000 },
  );

  const privSingle = resolvePrivateFastMergeWaitMs({
    lastMessageText: '今天晚上吃什么？',
    mergeWaitMs: 2000,
    privateMergeWaitMs: 300,
    punctFastMs: 220,
  });
  assert.equal(privSingle, 220);

  const privNormal = resolvePrivateFastMergeWaitMs({
    lastMessageText: '在吗',
    mergeWaitMs: 2000,
    privateWaitMs: 300,
    punctFastMs: 220,
  });
  assert.equal(privNormal, 300);

  const t0 = 1_700_000_000_000;
  const secondPrivDelay = computeMessageMergeDelay({
    nowMs: t0 + 120,
    firstMessageAt: t0,
    waitMs: 220,
    maxWaitMs: 10_000,
  });
  assert.equal(secondPrivDelay.delayMs, 220);
  assert.equal(secondPrivDelay.reset, true);

  const groupAtWait = resolveSmartDirectMergeWaitMs({
    isGroup: true,
    reason: 'atMention',
    lastMessageText: '@哈基米 你现在醒着吗？',
    mergeWaitMs: 2000,
    directBatchMs: 500,
    punctFastMs: 220,
  });
  assert.equal(groupAtWait, 220);

  const wakePlan = resolveExistingWakeUpdate({
    curReason: 'anyMessage',
    nextReason: 'atMention',
    curPriority: 50,
    nextPriority: 90,
    nowMs: t0 + 300,
    firstMessageAt: t0,
    deadlineAt: t0 + 2000,
    immediateDeadlineAt: 0,
    mergeEnabled: true,
    waitMs: groupAtWait,
    maxWaitMs: 10_000,
    normalTargetMs: 500,
    normalBatchMs: 2800,
    curIsDirect: false,
    nextIsDirect: true,
    nextDirectFast: true,
  });
  assert.equal(wakePlan.action, 'shorten');
  assert.equal(wakePlan.finalReason, 'atMention');
  assert.equal(wakePlan.delayMs, 220);
});

test('Phase 2.2: pumpMux session dispatcher isolates cross-group send delays and records post-send firstBubbleMs', async () => {
  const sendStarts = new Map();
  const recordedOutcomes = [];
  const convMap = new Map([
    ['group:1001', { unread: [{ seq: 1 }], recentMessages: [], sendTimes: [], wakeConfig: { mode: 'diving', infinite: true, triggers: { atMention: true } } }],
    ['group:2002', { unread: [{ seq: 1 }], recentMessages: [], sendTimes: [], wakeConfig: { mode: 'diving', infinite: true, triggers: { atMention: true } } }],
  ]);

  const muxRuntime = createMuxAndNoticeRuntime({
    APPROVE_WORDS: new Set(['通过']),
    REJECT_WORDS: new Set(['拒绝']),
    DSH_CONTROL_TIMEOUT_MS: 5000,
    SILENT_TURN_TIMEOUT_MS: 60_000,
    SILENT_MARKER: '[SILENT]',
    getCfg: () => ({
      socialV2: {
        fastPath: { enabled: true, streamFirstBubble: true },
        send: { burstEnabled: true, fastReturnAfterFirst: true },
      },
    }),
    getState: () => ({ sessions: { 'group:1001': 'sid_A', 'group:2002': 'sid_B' } }),
    getApi: () => ({ emitLive: () => {}, events: { follow: () => {} } }),
    getIsAgyBackend: () => true,
    getCurrentMode: () => 'reserved2',
    getSocial: () => ({ silentTurns: new Map(), exitingSessions: new Set() }),
    getSocialV2: () => ({ conversations: convMap, paused: false }),
    getSlangEntries: () => [],
    reverse: new Map([['sid_A', 'group:1001'], ['sid_B', 'group:2002']]),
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
    botPermissions: {
      evaluate: () => ({ allowed: true }),
      resetTurnCounters: () => {},
    },
    runtimeMetrics: {
      recordTurnOutcome: (outcome) => recordedOutcomes.push(outcome),
    },
    withTimeout: (p) => p,
    convKey: (kind, id) => `${kind}:${id}`,
    canonicalV2Key: (k) => k,
    saveSocialV2State: () => {},
    getSocialV2State: (k) => convMap.get(k),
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
    requestedReadThroughSeqV2: () => 1,
    acknowledgeMessagesV2: (st) => { st.unread = []; return 1; },
    ensureWakeableV2: () => {},
    cancelReplyCheckV2: () => {},
    scheduleReplyCheckV2: () => {},
    resolveReplyTargetV2: async () => null,
    sendStickerV2: async () => ({}),
    computeGapsV2: () => [0],
    sendMessagesV2: async (key, bubbles) => {
      sendStarts.set(key, Date.now());
      if (key === 'group:1001') {
        await new Promise((r) => setTimeout(r, 260));
      }
      return bubbles;
    },
    recordSentMessagesV2: () => {},
    armPendingWakeLease: () => {},
    disarmPendingWakeLease: () => {},
    clearAllPendingWakeLeases: () => {},
    deliverPrompt: async () => ({ ok: true }),
    buildWakeReminderPromptV2: () => '',
    defaultWakeConfigV2: () => ({ mode: 'diving', infinite: true, triggers: { atMention: true } }),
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
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    appendActivity: () => {},
    log: () => {},
  });

  const dispatcher = muxRuntime.createMuxSessionDispatcher({ maxBacklog: 32 });
  const tStart = Date.now();

  for (const [sid, replyText] of [['sid_A', '<cat-reply seq="1">A群回复</cat-reply>'], ['sid_B', '<cat-reply seq="1">B群秒回</cat-reply>']]) {
    dispatcher.enqueue({ payload: { type: 'session/event', sessionId: sid, event: { type: 'turn/start', data: { turn: 1, turnId: `t_${sid}` } } } });
    dispatcher.enqueue({ payload: { type: 'session/event', sessionId: sid, event: { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: replyText }] } } } } });
    dispatcher.enqueue({ payload: { type: 'session/event', sessionId: sid, event: { type: 'turn/end', data: { turn: 1, turnId: `t_${sid}`, reason: { kind: 'completed' } } } } });
  }

  await dispatcher.flushAll();

  const bWaitMs = (sendStarts.get('group:2002') || 0) - tStart;
  assert.ok(bWaitMs < 60, `B 群不应被 A 群 260ms 发送延迟阻塞 (实际等待=${bWaitMs}ms)`);

  const outcomeA = recordedOutcomes.find((o) => o.key === 'group:1001');
  assert.ok(outcomeA, '应记录 A 群回合耗时');
  assert.ok(
    (outcomeA.stageTimings?.firstBubbleMs || 0) >= 230,
    `非流式极速标签首气泡耗时应包含真实发送延迟而非 1ms (实际=${outcomeA.stageTimings?.firstBubbleMs}ms)`,
  );
});

test('Phase 2.3: fitPromptWithinBudget preserves core role header and trailing 【本次消息快照】 under >28k prompt', () => {
  const roleHeader = '【当前角色】哈基米\n【角色卡 —— 以下是你的设定，必须按它说话】\n核心身份规则不可丢失\n【角色卡结束】\n\n';
  const lowPrioNoise = `【表情包推荐】\n${'表情条目_'.repeat(2600)}\n\n【今日日程】\n${'日常状态_'.repeat(2600)}\n\n`;
  const midPrioMemory = `【前情对话接力】\n${'历史旧账_'.repeat(2600)}\n\n`;
  const wakeDirective = '【一步极速省流协议】请单轮直出 <cat-reply seq="88">回复</cat-reply>。\n';
  const snapshotTail = '\n\n【本次消息快照】\n{"messages":[{"seq":88,"sender":"阿杰","text":"今晚打瓦吗？"}],"readThroughSeq":88,"partial":false}';

  const hugePrompt = roleHeader + lowPrioNoise + midPrioMemory + wakeDirective + snapshotTail;
  assert.ok(hugePrompt.length > MAX_CLIENT_LS_PROMPT_CHARS + 5000);

  const fitted = fitPromptWithinBudget(hugePrompt, MAX_CLIENT_LS_PROMPT_CHARS);
  assert.ok(fitted.length <= MAX_CLIENT_LS_PROMPT_CHARS, `裁剪后长度应 <= ${MAX_CLIENT_LS_PROMPT_CHARS} (实际=${fitted.length})`);
  assert.ok(fitted.startsWith('【当前角色】哈基米'), '必须保留头部核心身份与角色设定');
  assert.ok(fitted.includes('【本次消息快照】'), '必须完整保留尾部消息快照');
  assert.ok(fitted.includes('"今晚打瓦吗？"'), '必须保留最新待回复消息正文');
  assert.ok(fitted.includes('"readThroughSeq":88'), '必须保留快照 readThroughSeq 水位');
});

test('Phase 2.4: recallAsync soft timeout degrades to BM25 & caches late vectors; preCache returns partial images; trajectory converts cleanly', async () => {
  const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-perf-p24-'));
  try {
    const mem = createSqliteMemoryEngine({ stateDir: tmpStateDir });
    mem.addFact({
      scope: 'group:3003',
      kind: 'fact',
      factKey: 'fav_game',
      content: '阿杰最喜欢玩无畏契约和APEX',
      importance: 4,
    });

    let embedCalls = 0;
    const slowEmbedFn = async () => {
      embedCalls += 1;
      await new Promise((r) => setTimeout(r, 260));
      return [0.25, 0.5, 0.75, 0.1];
    };

    const t0 = Date.now();
    const fastFallbackHits = await mem.recallAsync({
      scope: 'group:3003',
      query: '阿杰喜欢玩什么无畏契约',
      limit: 4,
      embedFn: slowEmbedFn,
      embedTimeoutMs: 60,
    });
    const firstElapsed = Date.now() - t0;
    assert.ok(firstElapsed < 190, `向量超时时应在预算内快速降级返回 BM25 结果 (实际=${firstElapsed}ms)`);
    assert.ok(fastFallbackHits.some((f) => String(f.content).includes('无畏契约')));

    await new Promise((r) => setTimeout(r, 250));
    const t1 = Date.now();
    await mem.recallAsync({
      scope: 'group:3003',
      query: '阿杰喜欢玩什么无畏契约',
      limit: 4,
      embedFn: slowEmbedFn,
      embedTimeoutMs: 60,
    });
    const secondElapsed = Date.now() - t1;
    assert.equal(embedCalls, 1, '迟到完成的查询向量应被缓存复用，不重复触发远程 embedFn');
    assert.ok(secondElapsed < 50);
    mem.close();

    const snapRuntime = createSnapshotAndNoticesRuntime({
      STATE_DIR: tmpStateDir,
      SEND_TIMEOUT_MS: 5000,
      getCfg: () => ({ socialV2: {} }),
      getCurrentMode: () => 'reserved2',
      getSocialV2: () => ({ conversations: new Map(), paused: false }),
      getSelfUserId: () => '99999',
      getSelfDisplayName: () => '哈基米',
      getBot: () => null,
      getBotForKey: () => null,
      getJoinRequestManager: () => null,
      wechatHealth: {},
      sqliteMemory: null,
      semanticAux: null,
      companionState: null,
      extensionManager: null,
      factCheckStore: null,
      pendingFactCheckByKey: new Map(),
      groupWelcomeTracker: null,
      parsePlatformKey: () => null,
      isGroupSessionKey: () => true,
      convKey: (k, id) => `${k}:${id}`,
      canonicalV2Key: (k) => k,
      allowed: () => true,
      modeAllowed: () => true,
      shouldBlockSilentReply: () => false,
      getSocialV2State: () => ({ unread: [], recentMessages: [] }),
      saveSocialV2State: () => {},
      isOwnerQqSessionKey: () => false,
      onOwnerPrivateIncomingV2: () => {},
      onOwnerPrivateSentV2: () => {},
      recordSmartChimeReply: () => {},
      redactKnownTokensOnly: (s) => s,
      resolveSessionRole: () => '',
      clearSocialV2Timers: () => {},
      cancelSocialTimers: () => {},
      drainPromptQueue: () => {},
      resolveGroupMemberName: async () => '',
      sanitizeDisplayName: (s) => s,
      appendSocialV2Message: () => {},
      scheduleWakeV2: () => {},
      captureSendGuard: () => () => {},
      text: (s) => s,
      withTimeout: (p) => p,
      rememberSelfSentMessageId: () => {},
      describeAge: () => '',
      compactModelMessage: (m) => m,
      findMessageMedia: (_key, msgId) => [{ kind: 'image', file: `${msgId}.png` }],
      fetchMediaData: async (items) => {
        const f = String(items?.[0]?.file || '');
        if (f.startsWith('101')) {
          await new Promise((r) => setTimeout(r, 800));
        } else {
          await new Promise((r) => setTimeout(r, 15));
        }
        return [{ mimeType: 'image/png', data: TINY_PNG_B64 }];
      },
      v2ToolEnabled: () => true,
      suggestQuietMsV2: () => 8000,
      appendActivity: () => {},
      log: () => {},
    });

    const partialCached = await snapRuntime.preCacheWakeSnapshotImages(
      'private:10001',
      {
        messages: [
          { seq: 1, messageId: '101', text: '[图片]' },
          { seq: 2, messageId: '102', text: '[图片]' },
        ],
      },
      { maxImages: 2, timeoutMs: 160 },
    );
    assert.equal(partialCached.length, 1, '超时前已完成下载的图片必须保留返回，不能连坐丢弃');
    assert.equal(partialCached[0].messageId, '102');
    assert.equal(fs.existsSync(partialCached[0].filePath), true);

    const steps = [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT' },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: { response: '<cat-reply seq="1">第一轮</cat-reply>' },
      },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_RUNNING',
        plannerResponse: { thinking: '思考中…' },
      },
    ];
    const converted = convertTrajectoryStepsToEntries(steps);
    assert.equal(converted.length, 1);
    assert.equal(converted[0].step_index, 1);
    assert.equal(converted[0].content, '<cat-reply seq="1">第一轮</cat-reply>');
  } finally {
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }
});

test('低信息量门控、并发复用、跨端权限与向量更新', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-recall-'));
  const mem = createSqliteMemoryEngine({ stateDir });
  try {
    let calls = 0;
    const embedFn = async () => { calls++; return [1, 0]; };
    const scope = 'qq:private:123456';
    await mem.recallAsync({ scope, query: '哈哈哈', embedFn });
    assert.equal(calls, 0);
    const row = mem.addFact({ scope: 'desktop:pet', visibility: 'dm', content: '秘密花园藏着蓝色水晶', importance: 3 });
    assert.ok(mem.upsertFactEmbedding({ factId: row.id, vector: [1, 0] }));
    const opts = { scope, ownerInterop: { ownerQq: '123456', ownerWechatId: '654321' },
      query: '我们下周去哪里游泳', embedFn, vectorWeight: 0.85 };
    const timing = {};
    const [qq, wx, group] = await Promise.all([mem.recallAsync(opts),
      mem.recallAsync({ ...opts, scope: 'wechat:private:654321', timing }),
      mem.recallAsync({ ...opts, scope: 'group:123456' })]);
    assert.equal(calls, 1);
    assert.equal(timing.joined, true);
    const hasSecret = rows => rows.some(f => f.id === row.id);
    assert.ok(hasSecret(qq) && hasSecret(wx));
    assert.ok(!hasSecret(group));
    assert.ok(!hasSecret(await mem.recallAsync({ ...opts, ownerInterop: null })));
    assert.ok(mem.upsertFactEmbedding({ factId: row.id, vector: [0, 1] }));
    assert.ok(!(await mem.recallAsync(opts)).some(f => f.vector_json));
    assert.equal(calls, 1);
  } finally {
    mem.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('语义配置加载和局部更新保留两档召回预算', async () => {
  const { normalizeSemanticAuxConfig, maskSemanticAuxConfig } = await import('../src/semantic-backend.js');
  const custom = normalizeSemanticAuxConfig({ wakeEmbedTimeoutMs: 225, historyEmbedTimeoutMs: 1370 });
  const updated = maskSemanticAuxConfig(normalizeSemanticAuxConfig({ enabled: true }, custom));
  assert.equal(updated.wakeEmbedTimeoutMs, 225);
  assert.equal(updated.historyEmbedTimeoutMs, 1370);
  assert.equal(normalizeSemanticAuxConfig({ wakeEmbedTimeoutMs: -1 }).wakeEmbedTimeoutMs, 150);
});

test('记忆向量仅批量读取缺失项，同毫秒覆盖、外部写入和归档立即生效', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-vector-read-'));
  const mem = createSqliteMemoryEngine({ stateDir });
  const other = new DatabaseSync(mem.dbPath);
  try {
    const scope = 'group:67891';
    const t = Date.now();
    const insert = content => {
      const { id } = mem.addFact({ scope, content, importance: 3 });
      assert.ok(mem.upsertFactEmbedding({ factId: id, nowMs: t, vector: [1, 0] }));
      return id;
    };
    const a = insert('玉米浓汤配法式面包');
    const b = insert('橘猫害怕陌生的游客');
    const embedFn = async () => [1, 0];
    const read = async (hits, reads) => {
      const timing = {};
      const facts = await mem.recallAsync({ scope, query: '羽毛球比赛', embedFn, timing });
      assert.deepEqual([timing.vectorHits, timing.vectorReads], [hits, reads]);
      return facts.map(f => f.id);
    };
    const cold = await read(0, 2);
    assert.deepEqual(await read(2, 0), cold);
    assert.ok(mem.upsertFactEmbedding({ factId: a, nowMs: t, vector: [0, 1] }));
    await read(1, 1);
    other.prepare('UPDATE memory_embeddings SET vector_json = ? WHERE fact_id = ?').run('[0,1]', b);
    await read(0, 2);
    mem.archiveFact(a);
    const ids = await read(1, 0);
    assert.ok(!ids.includes(a));
  } finally {
    other.close();
    mem.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
