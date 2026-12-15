#!/usr/bin/env node
/**
 * v4.0.3 回归测试：
 * 1. 修复 GitHub Actions Node 22.x CI 报错：`raceAutoVoiceWithTimeout` 超时定时器在未完成竞速前不得提前 `.unref()`。
 * 2. 修复群聊潜水榨干社交精力导致哈基米不再主动找主人聊天的 Bug：
 *    - 群聊/非主人被动入站消息（`consumeEnergy: false`）零精力消耗、不打断安静回血、不污染群级 `transientUserState`；
 *    - 群聊就算真实高频发言 100 轮也保留 25% 保底精力（高于 14% `low_social_energy` 门禁），绝不饿死主动私聊主人。
 * 3. 修复私聊防抢话优先级被群聊对话合并覆盖压制，以及对话合并与 `qq_wait_for_messages` 互相冲突抽风导致等待失效的 Bug：
 *    - `resolvePrivateFastMergeWaitMs` 与 `scheduleWakeV2` 彻底解除群聊 `messageMergeWaitMs` / `messageMergeMaxWaitMs` / `messageMergeEnabled=false` 对私聊防抢话（`privateMessageMergeWaitMs`）的封顶与拦截；
 *    - `activeWaits` 等待租约纳入 `isConversationBusyV2`（`activeWait`），防止 `qq_wait_for_messages` 等待期间被对话合并定时器抢跑双发唤醒；
 *    - `/api/socialV2/wait`、`/wake`、`/wake-config` 清理 `pendingWakeTimer` 时同步归零 `pendingWakeFirstAt` 等时间戳，杜绝等待结束后残留时间戳导致后续合并 0ms 瞬发失灵；
 *    - `buildWakePromptV2` 在 `client_ls_slim` 裁剪 `qq_wait_for_messages` 时不再诱导调用不存在的等待工具，在工具可用时消除 `replyLine` 与 `preSleepLine` 的自相矛盾指令。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { raceAutoVoiceWithTimeout } from '../src/bridge/outbound-reply-pipeline.js';
import { createCompanionStateManager } from '../src/companion-state.js';
import { evaluateLocalZeroTokenProactiveGate } from '../src/autonomy-v20.js';
import { resolvePrivateFastMergeWaitMs, computeMessageMergeDelay } from '../src/message-merge.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { wakeSlotPriority } from '../src/bridge/qq-send-chain-and-prompt-queue.js';
import { createWaitAndInspectRoutes } from '../src/routes/social-v2-wait-and-inspect.js';

test('CI Fix: raceAutoVoiceWithTimeout 在回调含 unref 定时器时保持事件循环存活并准时超时拒绝', async () => {
  const t0 = Date.now();
  await assert.rejects(
    () => raceAutoVoiceWithTimeout(() => new Promise((resolve) => {
      const stalled = setTimeout(() => resolve({ ok: true }), 5000);
      stalled.unref?.();
    }), 200),
    /TTS 合成响应超过/,
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 150 && elapsed < 1500, `超时应在 ~200ms 触发，实际=${elapsed}ms`);
});

test('Social Energy Fix 1: 群聊高频刷屏潜水 (consumeEnergy:false) 零消耗且不打断低精力回血', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-lurk-energy-'));
  try {
    let clockNow = Date.parse('2026-12-15T14:00:00+08:00');
    const comp = createCompanionStateManager({
      stateDir: tmpDir,
      now: () => clockNow,
    });

    const startSoc = comp.getState(clockNow).social;
    assert.ok(startSoc >= 0.85);

    for (let i = 0; i < 80; i += 1) {
      clockNow += 60_000;
      comp.recordChatInteraction({
        scope: 'qq:group:888888',
        userText: i % 2 === 0 ? '群友在水群聊天哈哈' : '还在加班写代码好烦啊',
        consumeEnergy: false,
        nowMs: clockNow,
      });
    }

    const afterLurk = comp.getState(clockNow).social;
    assert.ok(afterLurk >= startSoc, `群聊潜水 80 条消息不应扣减任何精力: before=${startSoc}, after=${afterLurk}`);
    assert.equal(comp.getTransientUserState('qq:group:888888', clockNow), null, '群友状态词不应污染群会话瞬时画像');

    for (let i = 0; i < 40; i += 1) {
      clockNow += 15_000;
      comp.recordChatInteraction({
        scope: 'qq:private:10001',
        userText: '和主人高强度连聊',
        isConflict: true,
        consumeEnergy: true,
        nowMs: clockNow,
      });
    }
    const drainedSoc = comp.getState(clockNow).social;
    assert.ok(drainedSoc <= 0.10, `私聊高强度后精力应见底: ${drainedSoc}`);

    for (let i = 0; i < 60; i += 1) {
      clockNow += 2 * 60_000;
      comp.recordChatInteraction({
        scope: 'group:888888',
        userText: '水群一直在刷消息',
        consumeEnergy: false,
        nowMs: clockNow,
      });
    }
    const recoveredDuringGroupNoise = comp.getState(clockNow).social;
    assert.ok(
      recoveredDuringGroupNoise > 0.35,
      `水群刷屏潜水期间猫猫应正常安静回血 (>0.35)，实际=${recoveredDuringGroupNoise}`,
    );
    const gateAfterRecovery = evaluateLocalZeroTokenProactiveGate({
      nowTs: clockNow,
      candidateEvent: { category: 'life_share' },
      socialEnergy: recoveredDuringGroupNoise,
    });
    assert.equal(gateAfterRecovery.allowWake, true, '回血后主动找主人门卫必须放行');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Social Energy Fix 2: 群聊就算真实高频插话 100 轮也保留 25% 保底精力，绝不触发 low_social_energy 饿死主人主动私聊', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-group-floor-'));
  try {
    let clockNow = Date.parse('2026-12-15T19:00:00+08:00');
    const comp = createCompanionStateManager({
      stateDir: tmpDir,
      now: () => clockNow,
    });

    for (let i = 0; i < 100; i += 1) {
      clockNow += 30_000;
      comp.recordChatInteraction({
        scope: 'group:999999',
        consumeEnergy: true,
        isGroup: true,
        isConflict: true,
        nowMs: clockNow,
      });
    }

    const after100GroupReplies = comp.getState(clockNow).social;
    assert.ok(
      after100GroupReplies >= 0.25,
      `群聊高频发言 100 轮后仍应保留 >=0.25 保底精力，实际=${after100GroupReplies}`,
    );

    const gate = evaluateLocalZeroTokenProactiveGate({
      nowTs: clockNow,
      candidateEvent: { category: 'long_absence_miss' },
      socialEnergy: after100GroupReplies,
    });
    assert.equal(gate.allowWake, true, '群聊再活跃也绝不能卡死主动找主人聊天门禁');

    const wakeSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'bridge', 'wake-prompt-and-scheduler.js'), 'utf8');
    assert.match(wakeSrc, /recordChatInteraction\?\.\(\{\s*scope:\s*key,\s*userText:\s*plainContent\s*\|\|\s*textContent,\s*consumeEnergy:\s*false/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Private Anti-Interrupt Fix 1: 私聊防抢话等待优先级高于群聊对话合并，不受群聊 mergeWaitMs 或完句 220ms 压制', () => {
  // 群聊合并仅 800ms（极速档），但用户把私聊防抢话设为 5000ms（5s）
  const waitFinished = resolvePrivateFastMergeWaitMs({
    lastMessageText: '在吗？',
    mergeWaitMs: 800,
    privateWaitMs: 5000,
    punctFastMs: 220,
    adaptiveQuestions: true,
    smartMerge: true,
  });
  assert.equal(waitFinished, 5000, '显式调高私聊防抢话 (>1s) 时，不应被群聊 800ms 或完句 50ms/220ms 截断');

  // 默认 600ms (<=1s) 时保持完句 220ms 极速秒回，同时当群聊为 500ms、私聊未说话完 800ms 时仍保留 800ms
  const waitDefaultFast = resolvePrivateFastMergeWaitMs({
    lastMessageText: '今天吃啥？',
    mergeWaitMs: 800,
    privateWaitMs: 600,
    punctFastMs: 220,
    adaptiveQuestions: true,
  });
  assert.equal(waitDefaultFast, 220);

  const waitUnfinished800 = resolvePrivateFastMergeWaitMs({
    lastMessageText: '我跟你说，',
    mergeWaitMs: 500,
    privateWaitMs: 800,
    punctFastMs: 220,
    adaptiveQuestions: true,
  });
  assert.equal(waitUnfinished800, 800, '私聊 800ms 未完句防抢话也不应被更短的群聊 500ms 压低');

  // 队列槽位优先级：无论唤醒原因为何（如 messageMerge），私聊始终保持 owner / direct 高优先级
  assert.equal(wakeSlotPriority('qq:private:10001', 'messageMerge', true), 'owner');
  assert.equal(wakeSlotPriority('qq:private:20002', 'messageMerge', false), 'direct');
});

function createSchedulerHarness({ cfgOverrides = {}, cliBound = false } = {}) {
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
  });
  return { cfg, scheduler, getSocialV2State, activeWaits };
}

test('Private Anti-Interrupt Fix 2: 就算群聊关闭对话合并或设短上限，私聊防抢话依然独立生效并保留 private 原因顺延', () => {
  const { scheduler, getSocialV2State } = createSchedulerHarness();
  const privKey = 'qq:private:10001';
  const st = getSocialV2State(privKey);
  try {
    scheduler.appendSocialV2Message(privKey, '主人', '第一句还没说完', '第一句还没说完', false, true, 'm1', [], '10001');
    scheduler.scheduleWakeV2(privKey, 'private');

    assert.ok(st.pendingWakeTimer, '即使群聊 messageMergeEnabled=false，显式私聊防抢话 (>600ms) 仍应启用防抖定时器');
    const rem1 = st.pendingWakeDeadlineAt - Date.now();
    assert.ok(rem1 >= 4100 && rem1 <= 4600, `私聊防抢话应完整等待 ~4500ms（不受群聊 1800ms maxWait 封顶），实际=${rem1}ms`);

    // 模拟 2.5s 后主人发第二句补充消息（早已超过群聊 1800ms maxWait，但私聊应平滑顺延另一段 4500ms！）
    st.pendingWakeFirstAt = Date.now() - 2500;
    scheduler.appendSocialV2Message(privKey, '主人', '这是第二句补充！', '这是第二句补充！', false, true, 'm2', [], '10001');
    const extended = scheduler.extendPendingMessageMergeV2(privKey, st);
    assert.equal(extended, true, '私聊补充消息在 2.5s 后仍应成功顺延防抢话窗口');
    assert.equal(st.pendingWakeReason, 'private', '顺延后唤醒原因必须保持 private，不得降级为 messageMerge');
    const rem2 = st.pendingWakeDeadlineAt - Date.now();
    assert.ok(rem2 >= 4100 && rem2 <= 4600, `顺延后仍应有完整 ~4500ms 防抢话静默，实际=${rem2}ms`);
  } finally {
    scheduler.clearAllSocialV2Timers();
  }
});

test('Wait & Merge Mutual Glitch Fix 1: qq_wait_for_messages 活跃租约期间自动判忙拦截合并抢跑，结束后彻底清空残留时间戳', async () => {
  const { cfg, scheduler, getSocialV2State, activeWaits } = createSchedulerHarness({
    cfgOverrides: {
      wake: {
        messageMergeEnabled: true,
        messageMergeWaitMs: 2000,
        privateMessageMergeWaitMs: 3000,
        messageMergeMaxWaitMs: 5000,
        preSleepWaitEnabled: false,
      },
      wait: { minMs: 100, defaultMs: 300, maxMs: 600_000, defaultQuietMs: 120, minQuietAfterNewMs: 120 },
    },
  });
  const privKey = 'qq:private:10001';
  const st = getSocialV2State(privKey);
  try {
    // 1. 当 activeWaits 持有该会话等待租约时，isConversationBusyV2 必须识别为 activeWait 忙碌，绝不再挂竞争 pendingWakeTimer
    activeWaits.set(privKey, Date.now());
    assert.equal(scheduler.busyReasonV2(privKey, st), 'activeWait');
    assert.equal(scheduler.isConversationBusyV2(privKey, st), true);

    scheduler.appendSocialV2Message(privKey, '主人', '等待期间发来的新消息', '等待期间发来的新消息', false, true, 'm10', [], '10001');
    scheduler.scheduleWakeV2(privKey, 'private');
    assert.ok(!st.pendingWakeTimer, 'qq_wait_for_messages 等待期间绝不能并存竞争的对话合并定时器');
    assert.equal(st.pendingWakeReasons.length, 1, '新消息应安全记入 pendingWakeReasons 兜底队列');
    activeWaits.delete(privKey);
    st.pendingWakeReasons.length = 0;

    // 2. 模拟等待前残留了一个 15 秒前的 pendingWakeTimer / pendingWakeFirstAt，随后进入 /api/socialV2/wait
    st.pendingWakeTimer = setTimeout(() => {}, 60_000);
    st.pendingWakeTimer.unref?.();
    st.pendingWakeFirstAt = Date.now() - 15_000;
    st.pendingWakeDeadlineAt = Date.now() + 45_000;
    st.pendingWakeReason = 'private';

    const handleWaitRoute = createWaitAndInspectRoutes({
      cfg,
      isAgyBackend: true,
      api: { getLiveStatus: () => ({ backend: 'agy-cli' }) },
      currentMode: 'reserved2',
      socialV2: { conversations: new Map([[privKey, st]]), paused: false },
      activeWaits,
      ACTIVE_WAIT_LEASE_MS: 900_000,
      canonicalV2Key: (k) => (k.startsWith('qq:') ? k : `qq:${k}`),
      agentTokenOk: () => true,
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      getSocialV2State: () => st,
      saveSocialV2State: () => {},
      cancelReplyCheckV2: () => {},
      suggestQuietMsV2: () => 120,
      preSleepWaitBlockedV2: () => false,
      readThroughSeqV2: (s) => s.lastUnreadSeq || 0,
      noteModelMessagesV2: (s) => s.lastUnreadSeq || 0,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });

    let waitPayload = null;
    const fakeReq = {
      method: 'POST',
      headers: { 'x-agent-token': 'tok-test' },
      on: () => {},
    };
    const fakeRes = { on: () => {} };
    const handled = await handleWaitRoute(
      fakeReq,
      fakeRes,
      new URL('http://local.test/api/socialV2/wait'),
      {
        readBody: async () => ({ key: privKey, purpose: 'reply', quietMs: 120, timeoutMs: 250 }),
        sendJson: (obj) => { waitPayload = obj; },
      },
    );
    assert.equal(handled, true);
    assert.equal(waitPayload?.ok, true);
    assert.equal(st.pendingWakeTimer, null);
    assert.equal(st.pendingWakeFirstAt, 0, '/wait 清理定时器时必须同步归零 pendingWakeFirstAt，防止后续合并 0ms 瞬发');
    assert.equal(st.pendingWakeDeadlineAt, 0);
    assert.equal(st.pendingWakeReason, null);
    assert.match(String(waitPayload?.hint || ''), /readThroughSeq=/, 'purpose="reply" 返回应附带最新水位收尾提示');

    // 验证归零后下一次对话合并延迟恢复满额 3000ms，而不会因旧时间戳退化为 0ms
    const nextMerge = computeMessageMergeDelay({
      nowMs: Date.now(),
      firstMessageAt: st.pendingWakeFirstAt,
      waitMs: 3000,
      maxWaitMs: 5000,
    });
    assert.equal(nextMerge.delayMs, 3000);
  } finally {
    scheduler.clearAllSocialV2Timers();
  }
});

test('Wait & Merge Mutual Glitch Fix 2: client_ls_slim 裁剪时不诱导调不存在的等待工具；工具可用时消除提示词自相矛盾', () => {
  // 场景 A：client_ls_slim 默认裁剪了 qq_wait_for_messages
  const slimHarness = createSchedulerHarness({ cliBound: false });
  const slimKey = 'qq:private:10001';
  slimHarness.scheduler.appendSocialV2Message(slimKey, '主人', '我跟你说，', '我跟你说，', false, true, 'm21', [], '10001');
  const slimPrompt = slimHarness.scheduler.buildWakePromptV2(slimKey, 'private');
  assert.ok(
    !slimPrompt.includes('可调 qq_wait_for_messages(purpose="reply"'),
    'client_ls_slim 未注册等待工具时绝不能诱导模型调用 qq_wait_for_messages',
  );

  // 场景 B：CLI / 完整 MCP 模式下 qq_wait_for_messages 可用，且对方话没说完
  const fullHarness = createSchedulerHarness({ cliBound: true });
  const fullKey = 'qq:private:10001';
  fullHarness.scheduler.appendSocialV2Message(fullKey, '主人', '我跟你说，', '我跟你说，', false, true, 'm22', [], '10001');
  const fullPrompt = fullHarness.scheduler.buildWakePromptV2(fullKey, 'private');
  assert.ok(
    fullPrompt.includes('可调 qq_wait_for_messages(purpose="reply"'),
    '等待工具可用且对方话未说完时，首回复节奏应引导 purpose="reply" 短静默防抢话',
  );
  assert.ok(
    fullPrompt.includes('除上方首回复 `purpose="reply"` 短静默防抢话外'),
    '一步极速协议不得与首回复防抢话指令自相矛盾一刀切严禁调用',
  );
});


// ── Issue #62: 代码库架构瘦身、CSS 结构/主题解耦、上游遗留清理与测试套件纳管 ────────────
test('Issue #62 (1): base.css 提取共享布局密度/层级令牌，components.css 承载跨主题结构层，且全站 4 份 CSS 花括号严格配平', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const baseCss = fs.readFileSync(path.join(repoRoot, 'public/styles/base.css'), 'utf8');
  const compCss = fs.readFileSync(path.join(repoRoot, 'public/styles/components.css'), 'utf8');
  const lgCss = fs.readFileSync(path.join(repoRoot, 'public/styles/liquid-glass.css'), 'utf8');
  const gdCss = fs.readFileSync(path.join(repoRoot, 'public/styles/google-dark.css'), 'utf8');

  for (const token of [
    '--layout-card-pad:',
    '--layout-card-pad-sm:',
    '--layout-card-pad-compact:',
    '--layout-grid-gap:',
    '--layout-seg-pill-min-h:',
    '--layout-seg-pill-pad:',
    '--layout-dock-tab-min-h:',
    '--layout-dock-tab-pad:',
    '--z-seg-thumb:',
    '--z-seg-item:',
    '--z-bottom-dock:',
  ]) {
    assert.ok(baseCss.includes(token), `base.css 必须声明跨主题共享布局令牌 ${token}`);
  }

  // 结构层（padding / gap / z-index / ellipsis / 底部浮岛定位）沉淀于 components.css，不依赖主题否定选择器
  assert.ok(!compCss.includes('data-theme-variant'), 'components.css 结构基础层不得耦合 data-theme-variant 主题否定选择器');
  for (const anchor of [
    '.has-lg-thumb {',
    'z-index: var(--z-seg-item, 2);',
    '.ms-scope-name {',
    'section.card {',
    'padding: var(--layout-card-pad, 20px 24px);',
    '#lgBottomDockHost {',
    'z-index: var(--z-bottom-dock, 45);',
  ]) {
    assert.ok(compCss.includes(anchor), `components.css 必须包含跨主题共享结构规则: ${anchor}`);
  }

  // 校验全部 4 份样式表去注释后花括号严格配平
  for (const [name, css] of [
    ['base.css', baseCss],
    ['components.css', compCss],
    ['liquid-glass.css', lgCss],
    ['google-dark.css', gdCss],
  ]) {
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
    let depth = 0;
    for (const ch of stripped) {
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      assert.ok(depth >= 0, `${name} 出现多余闭合花括号`);
    }
    assert.equal(depth, 0, `${name} 花括号未闭合 (depth=${depth})`);
  }
});

test('Issue #62 (2): 退役无引用死文件 src/preset-prompt.js、清理孤儿 DOM 查询与孤儿 CSS #id 规则，并收敛用户可见 DSH 遗留日志文案', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  assert.equal(
    fs.existsSync(path.join(repoRoot, 'src/preset-prompt.js')),
    false,
    '零引用的历史遗留文件 src/preset-prompt.js 必须彻底移除',
  );

  // 35+ 已从 HTML 模板退役的孤儿 DOM ID 不得再残留于前端视图脚本中
  const orphanDomIds = [
    'v2InitPromptText', 'v2InitPromptKey', 'v2InitPromptMsg', 'v2InitPromptCount', 'v2InitPromptMax',
    'v2InitPromptList', 'v2InitPromptLoad', 'v2InitPromptSave', 'v2InitPromptClear',
    'v2SessionSelect', 'v2SessionRefresh', 'v2MemoryKey',
    'v2StateKey', 'v2StateOutput', 'v2StateView', 'v2ForceWake', 'v2StatesList', 'v2AllStatesOutput',
    'v2WakeKey', 'v2WakeStatusLoad', 'v2WakeStatusMsg', 'v2WakeStatusOutput',
    'wlGroups', 'wlPrivate', 'dnGroups', 'dnPrivate', 'pendingList', 'metricPending', 'pendingCount',
    'obsReplyRatio', 'obsReplyDetail', 'obsLatencyMain', 'obsLatencyDetail',
    'obsMemoryMain', 'obsMemoryDetail', 'obsModulesGrid',
    'sidebarBottomSub', 'metricDshLabel', 'metricDsh', 'metricDshHint',
    'consoleSearchInput', 'lgTunerPanel',
  ];
  const viewsDir = path.join(repoRoot, 'public/views');
  for (const file of fs.readdirSync(viewsDir).filter((f) => f.endsWith('.js'))) {
    const js = fs.readFileSync(path.join(viewsDir, file), 'utf8');
    for (const id of orphanDomIds) {
      assert.ok(
        !js.includes(`'${id}'`) && !js.includes(`"${id}"`),
        `public/views/${file} 不应再查询或残留孤儿 DOM ID "${id}"`,
      );
    }
  }

  // 孤儿 CSS #id 选择器不得残留于样式表
  const baseCss = fs.readFileSync(path.join(repoRoot, 'public/styles/base.css'), 'utf8');
  const lgCss = fs.readFileSync(path.join(repoRoot, 'public/styles/liquid-glass.css'), 'utf8');
  for (const sel of ['#metricMode', '#pendingList']) {
    assert.ok(!baseCss.includes(sel), `base.css 不应残留孤儿选择器 ${sel}`);
  }
  for (const sel of ['#metricDsh', '#metricMode', '#lgTunerPanel']) {
    assert.ok(!lgCss.includes(sel), `liquid-glass.css 不应残留孤儿选择器 ${sel}`);
  }

  // 用户可见运行日志收敛为中立「推理引擎」术语
  const wakeSchedSrc = fs.readFileSync(path.join(repoRoot, 'src/bridge/wake-prompt-and-scheduler.js'), 'utf8');
  const incomingSrc = fs.readFileSync(path.join(repoRoot, 'src/bridge/incoming-command-and-chat-handler.js'), 'utf8');
  assert.ok(!wakeSchedSrc.includes('等待 DSH 恢复后补投'), 'wake-prompt-and-scheduler.js 应将 DSH 补投文案收敛为推理引擎');
  assert.ok(wakeSchedSrc.includes('等待推理引擎就绪后补投'));
  assert.ok(!incomingSrc.includes('DSH 不可用，消息入队'), 'incoming-command-and-chat-handler.js 应将入队提示收敛为推理引擎');
});

test('Issue #62 (3): src/core/session-router.test.mjs 正式纳入 npm test CI 门禁，且主题分支绝不拦截业务保存接口', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.ok(
    pkg.scripts.test.includes('src/core/session-router.test.mjs'),
    'package.json scripts.test 必须显式纳管 src/core/session-router.test.mjs',
  );
  assert.ok(
    pkg.scripts.test.includes('scripts/test-v403-ci-and-group-lurk-energy.mjs'),
    'package.json scripts.test 必须显式纳管 scripts/test-v403-ci-and-group-lurk-energy.mjs',
  );

  // 确保业务表单保存模块零耦合 isGoogleVariantMode 主题门控
  for (const rel of [
    'public/views/social-v2.js',
    'public/views/social-v2-proactive-and-groups.js',
    'public/views/sessions.js',
    'public/views/models.js',
    'public/views/persona.js',
    'public/views/memory.js',
    'public/views/updater-shared.js',
  ]) {
    const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.ok(
      !content.includes('isGoogleVariantMode'),
      `${rel} 业务与配置保存逻辑严禁耦合 isGoogleVariantMode() 主题分支`,
    );
  }
});
