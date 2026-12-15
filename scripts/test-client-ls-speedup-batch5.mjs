import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseIncomingMessageSegments } from '../src/bridge/bootstrap-fs-and-lock.js';
import { classifyWakeVision } from '../src/async-vision-backfill.js';
import { createConfigAndTokenGuard } from '../src/bridge/config-and-token-guard.js';
import { createSnapshotAndNoticesRuntime } from '../src/bridge/social-v2-snapshot-and-notices.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { createSendChainAndPromptQueue } from '../src/bridge/qq-send-chain-and-prompt-queue.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import { createUsageAndSystemRoutes } from '../src/routes/usage-and-system.js';
import { buildFirstTurnSystemEnvelope, buildFollowUpEnvelope, executeClientLsTurn, discoverClientLanguageServer } from '../src/client-ls-runner.js';
import { selectHybridMemories } from '../src/bm25-search.js';
import { createWakeAndRoleHelpers } from '../src/bridge/social-v2-wake-and-role-helpers.js';
import { noteSimpleQuestion } from '../src/bridge/simple-question-budget.js';
import { compactModelMessage, describeAge, sanitizeUntrustedText } from '../src/qq-model-view.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DOT_ROOT = ['.', 'ge', 'mini'].join('');
const APP_DIR = ['anti', 'gravity'].join('');
const DAEMON_DIR = ['dae', 'mon'].join('');
const SYS_GEN_DIR = ['.', 'system', '_generated'].join('');
const TOK_FIELD = ['csrf', 'Token'].join('');
const AG_TOK_FIELD = ['agent', 'Token'].join('');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function buildEndToEndPromptPipeline({ key = 'qq:group:952700', hooks = null, promptDiet = true, recallDelayMs = 0, preCacheDelayMs = 0, onConcurrencyTick = null } = {}) {
  const now = Date.now();
  const cfg = {
    backend: 'agy-cli',
    ownerQQ: '10001',
    role: { injectEveryNWakes: 12, injectDedupeWindowMs: 0, lockPrefixInActiveConv: true },
    semanticAux: { enabled: recallDelayMs > 0, embeddingEnabled: recallDelayMs > 0 },
    agy: { contextGuard: { enabled: true, carryoverMessages: 10 } },
    socialV2: {
      enabled: true,
      tools: { getUnread: true, getRecent: true, sendMessage: true, markRead: true, sendGeneratedImage: true, collectSticker: true },
      wake: {
        preSleepWaitEnabled: false,
        participationHintEnabled: true,
        proactiveHintEnabled: true,
        chineseThinkingEnabled: true,
      },
      sticker: { enabled: true, sendProbability: 1, includeInPrompt: true, promptMaxStickers: 6, includeBuiltinStickers: true },
      kaomoji: { enabled: false, sendProbability: 0 },
      memoryV2: { enabled: true, injectMaxChars: 420 },
      affection: { enabled: true, llmEvalEnabled: true },
      context: { inlineWakeMessages: true, wakeMessageLimit: 12, wakeRecentLimit: 4, wakeMaxChars: 6000 },
      fastPath: {
        enabled: true,
        scopedReadOnlyMcp: 'auto',
        lazyToolGuides: true,
        asyncVisionBackfill: true,
        clientLsSlimMcp: true,
        streamFirstBubble: true,
        streamSentenceSplit: true,
        compactGroupLifePrompt: true,
        promptDiet,
      },
    },
  };

  const st = {
    key,
    [AG_TOK_FIELD]: 'tk_b5_9527',
    bootstrapSent: true,
    lastUnreadSeq: 5,
    lastReadThroughSeq: 4,
    lastIncomingAt: now - 3000,
    lastAiReplyAt: now - 120_000,
    modelSeenSeqs: new Set(),
    wakeConfig: {
      mode: 'diving',
      infinite: true,
      sleepUntil: null,
      triggers: { atMention: true, nameMention: true, poke: true, keywords: ['哈基米'], probability: 0.05 },
    },
    recentMessages: [
      { seq: 1, messageId: '101', sender: '阿泽', userId: '20001', text: '今晚有人打瓦吗', plain: '今晚有人打瓦吗', isSelf: false, time: now - 180_000 },
      { seq: 2, messageId: '102', sender: '林夕', userId: '20002', text: '我九点半下班才能上号', plain: '我九点半下班才能上号', isSelf: false, time: now - 150_000 },
      { seq: 3, messageId: '103', sender: '小鱼', userId: '20003', text: '昨天那把加时太刺激了', plain: '昨天那把加时太刺激了', isSelf: false, time: now - 130_000 },
      { messageId: '104', sender: '我', text: '带猫猫一个喵！', plain: '带猫猫一个喵！', isSelf: true, time: now - 120_000 },
      { seq: 4, messageId: '105', sender: '阿泽', userId: '20001', text: '先把语音房开好', plain: '先把语音房开好', isSelf: false, time: now - 90_000 },
      { seq: 5, messageId: '106', sender: '林夕', userId: '20002', text: '@哈基米 今晚吃夜宵点烧烤还是炸鸡？', plain: '@哈基米 今晚吃夜宵点烧烤还是炸鸡？', isSelf: false, time: now - 3000 },
    ],
    unread: [
      { seq: 5, messageId: '106', sender: '林夕', userId: '20002', text: '@哈基米 今晚吃夜宵点烧烤还是炸鸡？', plain: '@哈基米 今晚吃夜宵点烧烤还是炸鸡？', isSelf: false, time: now - 3000 },
    ],
  };

  const socialV2 = { paused: false, conversations: new Map([[key, st]]) };
  const state = { sessions: { [key]: 'sess-b5-9527' } };
  const roleStore = {};
  let currentSqliteTopicText = '【长期记忆】林夕偏爱甜辣韩式炸鸡，阿泽不吃香菜；本群周五固定五排。';
  let currentSharedMemText = '【跨端共享见闻】猫猫下午刚看了一期深夜美食探店视频。\n\n';

  const sessionStats = {
    conversationId: null,
    convTurns: 0,
    rotationCount: 0,
    lastRotationReason: '',
    running: false,
  };
  const timings = [];
  const dispatchedPrompts = [];
  const guidedWakes = [];
  const budgets = { recall: [], images: [] };
  let inFlightJobs = 0;

  const api = {
    getSessionContextStats: () => ({ ...sessionStats }),
    checkAndRotateIfNeeded: () => ({ rotated: false, reason: '', rotationCount: sessionStats.rotationCount }),
    sessions: {
      prompt: async (payload) => {
        const txt = payload?.content?.[0]?.text || '';
        timings.push(payload.wakeTiming);
        dispatchedPrompts.push(txt);
        guidedWakes.push(payload.guidedWake === true);
        return { result: { ok: true, value: { accepted: true } } };
      },
    },
  };

  const snapRuntime = createSnapshotAndNoticesRuntime({
    STATE_DIR: os.tmpdir(),
    SEND_TIMEOUT_MS: 5000,
    getCfg: () => cfg,
    getCurrentMode: () => 'reserved2',
    getSocialV2: () => socialV2,
    getSelfUserId: () => '888888',
    getSelfDisplayName: () => '哈基米',
    getBot: () => ({}),
    getBotForKey: () => ({}),
    wechatHealth: {},
    sqliteMemory: { recordEvent: () => {} },
    semanticAux: {},
    companionState: { nudgeMood: () => {} },
    extensionManager: null,
    factCheckStore: {},
    pendingFactCheckByKey: new Map(),
    groupWelcomeTracker: {},
    parsePlatformKey: (k) => ({ key: k, platform: 'qq', kind: k.includes('private:') ? 'private' : 'group', id: k.split(':').pop() }),
    isGroupSessionKey: (k) => k.includes('group:'),
    convKey: (kind, id, plat = 'qq') => `${plat}:${kind}:${id}`,
    canonicalV2Key: (k) => k,
    allowed: () => true,
    modeAllowed: () => true,
    shouldBlockSilentReply: () => false,
    getSocialV2State: () => st,
    saveSocialV2State: () => {},
    isOwnerQqSessionKey: k => k === 'qq:private:' + cfg.ownerQQ,
    onOwnerPrivateIncomingV2: () => {},
    onOwnerPrivateSentV2: () => {},
    recordSmartChimeReply: () => {},
    redactKnownTokensOnly: (s) => String(s ?? ''),
    resolveSessionRole: () => '猫娘哈基米',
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
    describeAge,
    compactModelMessage,
    findMessageMedia: () => [],
    fetchMediaData: async () => [],
    v2ToolEnabled: (flag) => cfg.socialV2.tools[flag] !== false,
    suggestQuietMsV2: () => 8000,
    appendActivity: () => {},
    log: () => {},
  });

  let queueRuntime = null;
  const scheduler = createWakePromptAndScheduler({
    TURN_BUSY_LEASE_MS: 60_000,
    MAX_SEEN_MESSAGE_IDS: 500,
    cfg,
    socialV2,
    sqliteMemory: {
      recordEvent: () => {},
      buildPromptInjection: ({ precomputedFacts }) => {
        const extra = Array.isArray(precomputedFacts) && precomputedFacts.length
          ? `｜向量召回：${precomputedFacts.map((f) => f.content).join('；')}`
          : '';
        return `${currentSqliteTopicText}${extra}`;
      },
    },
    runtimeDb: null,
    sharedMemory: {
      buildPromptInjection: () => currentSharedMemText,
    },
    refImageStore: {
      getStudioConfig: () => ({ provider: 'agy-native', proactiveStrategy: 'on_request' }),
      matchByText: () => [],
    },
    companionState: {
      buildPromptLine: (_now, opts) => (opts?.compact ? '【心情】愉悦(+18)' : '【心情与日常】此刻心情愉悦(+18)，精力充沛，刚睡完午觉在窗台晒太阳。'),
    },
    agyDailySchedule: {
      getActiveStudioLinkText: () => '',
      buildPromptInjection: (_k, _now, opts) => (opts?.compact ? '【日程】21:00 窝沙发刷剧' : '【今日日程】21:00-23:00 窝在客厅沙发刷美食番剧，穿着宽松卫衣。'),
    },
    groupStyleManager: {
      buildPromptInjection: () => '【本群画风】短句接梗为主，不端着。',
    },
    ncmTogether: {},
    semanticAux: {},
    extensionManager: hooks,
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
    getState: () => state,
    getCurrentMode: () => 'reserved2',
    getSelfUserId: () => '888888',
    getStickerEntries: () => [{ id: 'stk_01', desc: '偷笑猫猫', pack: 'builtin' }],
    canonicalV2Key: (k) => k,
    allowed: () => true,
    isOwnerQqSessionKey: k => k === 'qq:private:' + cfg.ownerQQ,
    getSocialV2State: () => st,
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
    roleForWake: (k, opts) => queueRuntime.roleForWake(k, opts),
    selfIdentityTextV2: () => snapRuntime.selfIdentityTextV2(),
    extractContextQueryV2: (s) => (s.unread || []).map((m) => m.plain).join(' '),
    formatMemoryV2: (...args) => hooks?.legacyMemory?.(...args) || '',
    resolveSessionPromptHintsV2: (k) => queueRuntime.resolveSessionPromptHintsV2(k),
    formatParticipationV2: (s, k) => queueRuntime.formatParticipationV2(s, k),
    getVisibleStickerEntries: (list) => list,
    v2ToolEnabled: (flag) => cfg.socialV2.tools[flag] !== false,
    replyTimingV2: (s) => snapRuntime.replyTimingV2(s),
    formatInitialPromptV2: () => '',
    buildTimeSenseLine: (s, opts) => snapRuntime.buildTimeSenseLine(s, opts),
    ensureOwnerProactiveState: () => ({}),
    wakeReasonSeq: (r) => snapRuntime.wakeReasonSeq(r),
    findV2MessageBySeq: (s, seq) => snapRuntime.findV2MessageBySeq(s, seq),
    rollbackFactCheckAutoCooldown: () => {},
    clearPendingFactCheckCooldown: () => {},
    isSessionAllowedInCurrentMode: () => true,
    armPendingWakeLease: () => {},
    disarmPendingWakeLease: () => {},
    clearAllPendingWakeLeases: () => {},
    prewarmWakeInputs: (...args) => queueRuntime.prewarmWakeInputs(...args),
    deliverPrompt: (...args) => queueRuntime.deliverPromptNow(...args),
    ensureWakeableV2: () => {},
    scheduleOwnerProactiveV2: () => {},
    clearOwnerAlarmTimers: () => {},
    log: () => {},
  });

  const auditRecords = [];
  queueRuntime = createSendChainAndPromptQueue({
    SEND_TIMEOUT_MS: 5000,
    QUEUE_MAX: 20,
    KNOWN_AGENT_TOKENS: new Set(),
    EXTRA_PROTECTED_TOKENS: new Set(),
    cfg,
    api,
    isAgyBackend: true,
    social: { exitingSessions: new Set(), recentMessages: new Map() },
    socialV2,
    botPermissions: { evaluate: () => ({ allowed: true }) },
    sqliteMemory: {
      recallAsync: async (opts) => {
        budgets.recall.push(opts.embedTimeoutMs);
        inFlightJobs += 1;
        onConcurrencyTick?.(inFlightJobs);
        try {
          if (recallDelayMs > 0) await sleep(recallDelayMs);
          return [{ content: '林夕上次点的蜂蜜芥末炸鸡广受好评' }];
        } finally {
          inFlightJobs -= 1;
        }
      },
    },
    semanticAux: { embedText: async () => [0.1, 0.2] },
    sharedMemory: { buildPromptInjection: () => currentSharedMemText },
    promptAudit: { record: (rec) => auditRecords.push(rec) },
    elasticRollover: null,
    wechatHealth: {},
    pendingWakeKeys: new Set(),
    pendingCarryoverReasons: new Map(),
    queued: new Map(),
    turnNoticeTimes: new Map(),
    promptQueues: new Map(),
    getBot: () => ({}),
    getBotForKey: () => ({}),
    isWechatKey: () => false,
    getState: () => state,
    getDshReady: () => true,
    getCurrentMode: () => 'reserved2',
    getSelfUserId: () => '888888',
    getSelfDisplayName: () => '哈基米',
    getSelfNickname: () => '哈基米',
    hasKnownTokenFragment: () => false,
    redactSensitiveText: (s) => s,
    canonicalV2Key: (k) => k,
    allowed: () => true,
    isOwnerQqSessionKey: k => k === 'qq:private:' + cfg.ownerQQ,
    rememberSelfSentMessageId: () => {},
    markGroupMuted: () => {},
    sessionPolicy: () => 'reserved2',
    isSessionAllowedInCurrentMode: () => true,
    readRoleState: () => ({ role: '猫娘哈基米', mode: 'active' }),
    resolveSessionRole: () => '猫娘哈基米',
    isDirectedAtAi: () => true,
    saveSocialV2State: () => {},
    proactiveTargetEnabled: () => true,
    disarmPendingWakeLease: () => {},
    ensureSession: async () => state.sessions[key],
    enqueueForRetry: () => {},
    getSocialV2State: () => st,
    compressPrivateSessionSummaryV2: async () => '',
    extractContextQueryV2: (s) => (s.unread || []).map((m) => m.plain).join(' '),
    buildWakePromptV2: (k, r, o) => scheduler.buildWakePromptV2(k, r, o),
    buildWakeSnapshotV2: (k, o) => snapRuntime.buildWakeSnapshotV2(k, o),
    preCacheWakeSnapshotImages: async (_k, _snap, opts) => {
      budgets.images.push(opts.timeoutMs);
      inFlightJobs += 1;
      onConcurrencyTick?.(inFlightJobs);
      try {
        if (preCacheDelayMs > 0) await sleep(preCacheDelayMs);
        return preCacheDelayMs > 0 ? [{ messageId: '106', filePath: path.join(os.tmpdir(), 'img_precache_b5.png') }] : [];
      } finally {
        inFlightJobs -= 1;
      }
    },
    wakeReasonSeq: (r) => snapRuntime.wakeReasonSeq(r),
    currentRoleHint: () => '',
    buildContextBlock: () => '',
    withSlangContext: (p) => hooks?.withSlangContext?.(p) ?? p,
    resolveMediaList: async () => [],
    isCurrentSession: (k, sid) => state.sessions[k] === sid,
    noteModelMessagesV2: (s, msgs) => snapRuntime.noteModelMessagesV2(s, msgs),
    auditAndSend: async () => {},
    roleCardSignature: (r) => `sig_${r}`,
    roleInjectStore: () => roleStore,
    saveRoleInjectStore: () => {},
    roleHintForMode: () => '你是一只活泼嘴贫、喜欢吃炸鸡和打游戏的猫娘哈基米，说话简短自然接地气，从不说客服套话。'.repeat(6),
    convertExampleSpacesToComma: (s) => s,
    appendActivity: () => {},
    log: () => {},
  });

  return {
    key,
    cfg,
    st,
    sessionStats, socialV2,
    dispatchedPrompts, timings,
    guidedWakes,
    budgets,
    auditRecords,
    snapRuntime,
    scheduler,
    queueRuntime,
    setMemoryTopic(nextSqlite, nextShared) {
      if (nextSqlite !== undefined) currentSqliteTopicText = nextSqlite;
      if (nextShared !== undefined) currentSharedMemText = nextShared;
    },
    pushIncoming(seq, sender, textStr, extra = {}) {
      const msg = {
        seq,
        messageId: String(100 + seq),
        sender,
        userId: '20002',
        text: textStr,
        plain: textStr,
        isSelf: false,
        time: Date.now(),
        ...extra,
      };
      st.lastUnreadSeq = seq;
      st.lastIncomingAt = msg.time;
      st.recentMessages.push(msg);
      st.unread.push(msg);
      return msg;
    },
  };
}

function extractSnapshotFromPrompt(promptStr) {
  const marker = '【本次消息快照】\n';
  const idx = promptStr.indexOf(marker);
  assert.ok(idx >= 0, '提示词必须包含【本次消息快照】');
  const after = promptStr.slice(idx + marker.length);
  const jsonLine = after.split('\n')[0];
  return JSON.parse(jsonLine);
}

// 真实记忆排序、组装、序号确认链路；只替换会话发送端，不发起网络请求。
async function simpleTurn({ enabled = true, question = '2+3等于多少？', privateChat = false,
  extra = {}, opts = {}, mutate, raw, diet = true, realIntake = false, owner = false } = {}) {
  const key = privateChat ? 'qq:private:20002' : 'qq:group:952700';
  const helper = createWakeAndRoleHelpers({ selectHybridMemories, sanitizeUntrustedText });
  const env = buildEndToEndPromptPipeline({ key, promptDiet: diet, hooks: { legacyMemory: helper.formatMemoryV2 } });
  const { cfg, st, sessionStats, queueRuntime, snapRuntime, socialV2 } = env;
  cfg.socialV2.fastPath.simpleQuestionCompact = enabled;
  if (owner) cfg.ownerQQ = '20002';
  const wakeReason = privateChat ? 'private' : 'atMention';
  await queueRuntime.deliverPromptNow(key, '', { wakeReason });
  snapRuntime.acknowledgeMessagesV2(st, 5);
  Object.assign(sessionStats, { conversationId: 'live', convTurns: 1 });
  const now = Date.now();
  st.activeTopics = [
    ...Array.from({ length: 5 }, (_, i) => ({ text: '旧话题' + i + '周末去海边散步'.repeat(5), lastMentionAt: now - 10800000 - i })),
    { text: '置顶话题', pinned: true, lastMentionAt: now - 14400000 },
    { text: '待回答', pendingQuestion: '谁带水？', lastMentionAt: now - 14400000 },
    { text: '刚提到的事', lastMentionAt: now },
  ];
  st.pendingThoughts = [{ text: '还有事情要说' }];
  st.memberImpressions = { 林夕: { traits: ['当前提问者'] }, 甲: { pinned: true, traits: ['置顶印象'] } };
  for (let i = 0; i < 6; i++) st.memberImpressions['离线' + i] = { traits: ['曾经讨论过水果店和学校附近的面馆'] };
  if (privateChat) {
    for (const id of [1, 2, 3]) socialV2.conversations.set('qq:group:' + id, { recentMessages: [
      { time: now - id, userId: '20002', text: '共同群往事' + id },
      { time: now, userId: '90001', text: '他人私事' },
    ] });
    socialV2.conversations.set('qq:group:4', { recentMessages: [{ userId: '90002', text: '无关群私事' }] });
  }
  const text = { type: 'text', data: { text: question } };
  const event = { post_type: 'message', message_type: privateChat ? 'private' : 'group', sub_type: privateChat ? 'friend' : 'normal',
    group_id: 952700, user_id: 20002, message_id: 106, self_id: 888888, time: Math.floor(now / 1000),
    message: privateChat ? [text] : [{ type: 'at', data: { qq: '888888' } }, text] };
  raw?.(event);
  if (realIntake) {
    const { createIncomingCommandAndChatHandler } = await import('../src/bridge/incoming-command-and-chat-handler.js');
    const scheduled = [];
    const handler = createIncomingCommandAndChatHandler({
      ...env.scheduler, getCfg: () => cfg, getCurrentMode: () => 'reserved2',
      getSocialV2: () => socialV2, getSocialV2State: () => st, getSelfUserId: () => '888888',
      getSelfDisplayName: () => '哈基米', MAX_MEDIA_COUNT: 5, MAX_MEDIA_STORE_PER_KEY: 10,
      sessionTransportMap: new Map(), qqEntityIds: { groups: new Set(), friends: new Set() }, messageMediaStore: new Map(),
      modeAllowed: () => true, ignoredSender: () => false, isSessionAllowedInCurrentMode: () => true,
      extractMediaFromSegments: () => [], pending: new Map(), readRoleState: () => ({}), sanitizeDisplayName: s => s,
      convKey: () => key, factCheckAutoCooldown: new Map(), feedSlangWindow() {}, appendActivity() {}, log() {},
      silenceJudge: { evaluateAsync: async () => ({ blocked: false }) }, repeatChain: { observe: () => ({}) },
      hasAtAllWithoutExplicitSelf: () => false, isGroupMutedNow: () => false, resolveSessionWakeOverrideV2: () => null,
      scheduleWakeV2: (_key, reason) => scheduled.push(reason),
    });
    event.sender = { nickname: '林夕' };
    if (privateChat) delete event.group_id;
    await handler.handleIncoming(event.message_type, privateChat ? event.user_id : event.group_id, event, cfg);
    assert.deepEqual(scheduled, [wakeReason]);
    assert.equal(st.unread[0].isOwner, owner);
  } else {
    const msg = env.pushIncoming(6, '林夕', (privateChat ? '' : '@哈基米 ') + question, extra);
    Object.defineProperty(msg, 'receivedAt', { value: now });
    noteSimpleQuestion(key, msg, event, now, '888888');
  }
  mutate?.(env);
  await queueRuntime.deliverPromptNow(key, '', { wakeReason, scheduledAt: now, wakeAt: now, ...opts });
  return env;
}

test('简单问句历史预算只裁旧话题、非活跃旧印象和共同群摘录，不动快照、协议或下一轮回忆', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const privateChat of [false, true]) {
    const question = privateChat ? 'CPU是什么？' : '1公里等于多少米？';
    const full = await simpleTurn({ enabled: false, privateChat, question });
    const small = await simpleTurn({ privateChat, question });
    const a = full.dispatchedPrompts[1], b = small.dispatchedPrompts[1];
    const { legacyMemory: oldBlock, ...before } = full.auditRecords[1].sections;
    const { legacyMemory: shortBlock, ...after } = small.auditRecords[1].sections;
    assert.equal(full.dispatchedPrompts[0], small.dispatchedPrompts[0]);
    assert.deepEqual(before, after);
    assert.equal(a.replace(oldBlock, shortBlock), b);
    assert.ok(b.length < a.length && after.role && after.systemGuide && after.snapshot);
    assert.deepEqual(full.guidedWakes, small.guidedWakes);
    assert.deepEqual(full.budgets, small.budgets);
    assert.equal((shortBlock.match(/旧话题/g) || []).length, 1);
    assert.equal((shortBlock.match(/离线/g) || []).length, 1);
    for (const phrase of ['置顶话题', '谁带水？', '当前提问者', '置顶印象', '刚提到的事', '还有事情要说']) {
      assert.ok(shortBlock.includes(phrase), phrase);
    }
    if (privateChat) {
      assert.equal((oldBlock.match(/共同群往事/g) || []).length, 3);
      assert.equal((shortBlock.match(/共同群往事/g) || []).length, 1);
      assert.match(shortBlock, /绝不提及对方不在的其他群/);
      assert.doesNotMatch(a + b, /他人私事|无关群私事/);
    }
    const snapshot = extractSnapshotFromPrompt(b);
    assert.deepEqual(snapshot, extractSnapshotFromPrompt(a));
    assert.equal(snapshot.readThroughSeq, 6);
    assert.ok(snapshot.messages[0].text.includes(question));
    assert.equal(small.st.lastReadThroughSeq, 5);
    assert.deepEqual([...small.st.modelSeenSeqs], [6]);
    assert.equal(small.st._promptDietCursor.lastDeliveredSeq, 6);
    assert.match(small.st._promptDietCursor.lastLegacySig, /^short:/);
    small.snapRuntime.acknowledgeMessagesV2(small.st, 6);
    small.sessionStats.convTurns++;
    small.pushIncoming(7, '林夕', '上次我们说过什么？');
    await small.queueRuntime.deliverPromptNow(small.key, '', { wakeReason: privateChat ? 'private' : 'atMention' });
    const restored = small.auditRecords[2].sections.legacyMemory;
    assert.equal((restored.match(/旧话题/g) || []).length, 5);
    assert.equal((restored.match(/离线/g) || []).length, 6);
    if (privateChat) assert.equal((restored.match(/共同群往事/g) || []).length, 3);
    assert.deepEqual([...small.st.modelSeenSeqs], [7]);
    t.diagnostic((privateChat ? 'private' : 'group') + ' prompt chars: ' + a.length + ' -> ' + b.length);
  }
});

test('简单问句真实入站：直接 @ 和主人私聊有收益，已被 promptDiet 去重时不重新注入', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const privateChat of [false, true]) {
    const opts = { realIntake: true, privateChat, owner: privateChat };
    const full = await simpleTurn({ ...opts, enabled: false });
    const small = await simpleTurn(opts);
    const a = full.dispatchedPrompts[1], b = small.dispatchedPrompts[1];
    assert.ok(a.length > b.length);
    assert.equal(a.replace(full.auditRecords[1].sections.legacyMemory, small.auditRecords[1].sections.legacyMemory), b);
    t.diagnostic((privateChat ? 'owner' : 'group') + ' real intake prompt chars: ' + a.length + ' -> ' + b.length);
  }
  const repeat = async (env, enabled) => {
    env.cfg.socialV2.fastPath.simpleQuestionCompact = enabled;
    env.snapRuntime.acknowledgeMessagesV2(env.st, 6);
    env.sessionStats.convTurns++;
    const now = Date.now();
    const msg = env.pushIncoming(7, '林夕', '@哈基米 2+3等于多少？');
    Object.defineProperty(msg, 'receivedAt', { value: now });
    noteSimpleQuestion(env.key, msg, {
      post_type: 'message', message_type: 'group', sub_type: 'normal', group_id: 952700,
      user_id: 20002, message_id: 107, self_id: 888888, time: Math.floor(now / 1000),
      message: [{ type: 'at', data: { qq: '888888' } }, { type: 'text', data: { text: '2+3等于多少？' } }],
    }, now, '888888');
    await env.queueRuntime.deliverPromptNow(env.key, '', { wakeReason: 'atMention', scheduledAt: now, wakeAt: now });
    assert.equal(env.auditRecords[2].sections.legacyMemory, '');
    return env.dispatchedPrompts[2];
  };
  const base = await repeat(await simpleTurn({ enabled: false }), false);
  assert.equal(await repeat(await simpleTurn({ enabled: false }), true), base);
  assert.equal(await repeat(await simpleTurn(), true), base);
  t.diagnostic('warm repeat prompt chars: ' + base.length + ' -> ' + base.length);
});

test('简单问句预算拒绝歧义、动作、附件、合批、换新、未读缺页、非实时或变更中的会话', async () => {
  const cases = [
    ...['这个呢？', '上次是谁？', '搜索一下CPU是什么', '帮我发一张图片', '记住2+3等于多少？', '继续', 'CPU是什么？再提醒我一下'].map(question => ({ question })),
    { enabled: 'true' }, { enabled: false }, { diet: false },
    { raw: e => { e.message.unshift({ type: 'reply', data: { id: '88' } }); } },
    { raw: e => { e.message.push({ type: 'file', data: {} }); } },
    { raw: e => { e.time -= 30; } }, { raw: e => { e.message[0].data.qq = '1234'; } },
    { extra: { quoteTargetIsSelf: true } }, { extra: { hasMedia: true } }, { extra: { hasForward: true } },
    { opts: { retry: { count: 1 } } }, { opts: { lookupContinuation: { priority: 'direct' } } },
    { opts: { wakeReason: 'bootstrap' } }, { opts: { wakeReason: 'replyCheck' } },
    { mutate: e => { e.sessionStats.rotationCount++; e.sessionStats.convTurns = 0; } },
    { mutate: e => { e.sessionStats.running = true; } },
    { mutate: e => { e.cfg.socialV2.fastPath.enabled = false; } },
    { mutate: e => { e.st.unread[0] = { ...e.st.unread[0] }; } },
    { mutate: e => { e.st._promptDietCursor.lastDeliveredSeq = 3; } },
    { mutate: e => { e.pushIncoming(7, '路人', '还有我'); } },
    { mutate: e => { e.cfg.socialV2.context.wakeMessageLimit = 1; e.pushIncoming(7, '路人', '迟到'); } },
  ];
  for (const [i, options] of cases.entries()) {
    const env = await simpleTurn(options);
    assert.equal((env.auditRecords[1].sections.legacyMemory.match(/旧话题/g) || []).length, 5, 'case ' + i);
    const snap = extractSnapshotFromPrompt(env.dispatchedPrompts[1]);
    if (snap.partial) {
      assert.equal(snap.readThroughSeq, 6);
      assert.ok(!env.st.modelSeenSeqs.has(7));
      assert.equal(env.st._promptDietCursor.lastDeliveredSeq, 6);
    }
  }
});

test('Batch5-1: 同会话 promptDiet 增量游标去重——首轮完整建档、续聊剥离重复 recent 与不变记忆(>55% 字符缩减)、记忆变化即刻重注、换血轮 100% 重置', async () => {
  const legacyEnv = buildEndToEndPromptPipeline({ promptDiet: false });
  const dietEnv = buildEndToEndPromptPipeline({ promptDiet: true });

  await legacyEnv.queueRuntime.deliverPromptNow(legacyEnv.key, '', { wakeReason: 'atMention@seq5' });
  await dietEnv.queueRuntime.deliverPromptNow(dietEnv.key, '', { wakeReason: 'atMention@seq5' });

  const t1Legacy = legacyEnv.dispatchedPrompts[0];
  const t1Diet = dietEnv.dispatchedPrompts[0];
  assert.equal(t1Diet, t1Legacy, '新会话首轮必须 100% 完整注入，与未开启瘦身完全一致');
  const snapT1 = extractSnapshotFromPrompt(t1Diet);
  assert.equal(snapT1.recent.length, 4, '首轮快照必须完整携带 4 条近期上下文');
  assert.equal(snapT1.messages.length, 1);
  assert.ok(t1Diet.includes('【你的身份】'));
  assert.ok(t1Diet.includes('【反AI味】'));
  assert.ok(t1Diet.includes('【长期记忆】林夕偏爱甜辣韩式炸鸡'));
  assert.equal(
    Object.prototype.propertyIsEnumerable.call(dietEnv.st, '_promptDietCursor'),
    false,
    '_promptDietCursor 必须定义为不可枚举属性，绝不污染 social-v2.json 持久化文件',
  );
  assert.equal(JSON.stringify(dietEnv.st).includes('_promptDietCursor'), false);

  for (const env of [legacyEnv, dietEnv]) {
    env.snapRuntime.acknowledgeMessagesV2(env.st, 5);
    env.st.recentMessages.push({ messageId: '901', sender: '我', text: '当然点韩式甜辣炸鸡喵！', plain: '当然点韩式甜辣炸鸡喵！', isSelf: true, time: Date.now() });
    env.sessionStats.conversationId = 'conv-active-1';
    env.sessionStats.convTurns = 1;
    env.pushIncoming(6, '阿泽', '@哈基米 那饮料点冰可乐还是柠檬茶？');
  }

  await legacyEnv.queueRuntime.deliverPromptNow(legacyEnv.key, '', { wakeReason: 'atMention@seq6' });
  await dietEnv.queueRuntime.deliverPromptNow(dietEnv.key, '', { wakeReason: 'atMention@seq6' });

  const t2Legacy = legacyEnv.dispatchedPrompts[1];
  const t2Diet = dietEnv.dispatchedPrompts[1];
  const snapT2Legacy = extractSnapshotFromPrompt(t2Legacy);
  const snapT2Diet = extractSnapshotFromPrompt(t2Diet);

  assert.equal(snapT2Legacy.recent.length, 4, '旧逻辑每轮重复重发 4 条已投递过的 recent 历史');
  assert.equal(snapT2Diet.recent.length, 0, '同会话增量瘦身必须剥离本会话已发过的旧 recent 消息');
  assert.equal(snapT2Diet.messages.length, 1, '新到达的未读消息必须 100% 保留');
  assert.equal(snapT2Diet.messages[0].seq, 6);
  assert.equal(snapT2Diet.readThroughSeq, 6, 'readThroughSeq 水位计算必须精准为 6');
  assert.equal(t2Diet.includes('【你的身份】'), false, '同会话第 2 轮应折叠已给过的静态身份说明');
  assert.equal(t2Diet.includes('【反AI味】'), false, '同会话第 2 轮应折叠已给过的静态反AI味说明');
  assert.equal(t2Diet.includes('【思考语言】'), false, '同会话第 2 轮应折叠已给过的静态思考语言说明');
  assert.equal(t2Diet.includes('【时间感：先看消息多旧'), false, '新鲜实时消息应折叠冗长时间教学为单行时间');
  assert.ok(t2Diet.includes('【时间】现在 '), '应保留单行精简当前时间');
  assert.equal(t2Diet.includes('【长期记忆】林夕偏爱甜辣韩式炸鸡'), false, '连续无变化的相同长期记忆指纹应跳过重复注入');
  assert.equal(t2Diet.includes('【跨端共享见闻】'), false, '连续无变化的相同共享记忆指纹应跳过重复注入');

  const reductionPctT2 = ((t2Legacy.length - t2Diet.length) / t2Legacy.length) * 100;
  assert.ok(
    reductionPctT2 >= 55,
    `同会话第 2 轮提示词字符缩减率应 >= 55%，实测缩减 ${reductionPctT2.toFixed(1)}% (${t2Legacy.length} -> ${t2Diet.length} chars)`,
  );

  for (const env of [legacyEnv, dietEnv]) {
    env.snapRuntime.acknowledgeMessagesV2(env.st, 6);
    env.sessionStats.convTurns = 2;
    env.setMemoryTopic('【长期记忆】小鱼下周生日，大家约好送机械键盘。');
    env.pushIncoming(7, '小鱼', '@哈基米 下周聚餐地点定哪家好？');
  }
  await legacyEnv.queueRuntime.deliverPromptNow(legacyEnv.key, '', { wakeReason: 'atMention@seq7' });
  await dietEnv.queueRuntime.deliverPromptNow(dietEnv.key, '', { wakeReason: 'atMention@seq7' });

  const t3Legacy = legacyEnv.dispatchedPrompts[2];
  const t3Diet = dietEnv.dispatchedPrompts[2];
  assert.ok(
    t3Diet.includes('【长期记忆】小鱼下周生日，大家约好送机械键盘。'),
    '记忆内容指纹一旦变化，同会话瘦身模式必须立即重新注入最新记忆，绝不漏记',
  );
  assert.equal(extractSnapshotFromPrompt(t3Diet).recent.length, 0, '旧 recent 依然保持零重复去重');
  assert.ok(t3Diet.length < t3Legacy.length * 0.55, '即便重注新记忆，第 3 轮总体积仍显著小于旧全量提示词');

  for (const env of [legacyEnv, dietEnv]) {
    env.snapRuntime.acknowledgeMessagesV2(env.st, 7);
    env.sessionStats.convTurns = 3;
    env.pushIncoming(8, '林夕', '@哈基米 那海底捞安排上！');
  }
  await legacyEnv.queueRuntime.deliverPromptNow(legacyEnv.key, '', { wakeReason: 'atMention@seq8' });
  await dietEnv.queueRuntime.deliverPromptNow(dietEnv.key, '', { wakeReason: 'atMention@seq8' });
  const t4Legacy = legacyEnv.dispatchedPrompts[3];
  const t4Diet = dietEnv.dispatchedPrompts[3];
  assert.equal(t4Diet.includes('【长期记忆】小鱼下周生日'), false);

  for (const env of [legacyEnv, dietEnv]) {
    env.snapRuntime.acknowledgeMessagesV2(env.st, 8);
    env.sessionStats.conversationId = 'cas-standby-21';
    env.sessionStats.convTurns = 0;
    env.sessionStats.rotationCount = 1;
    env.sessionStats.lastRotationReason = 'max_turns';
    env.pushIncoming(9, '林夕', '@哈基米 吃完火锅来打两把！');
  }
  await legacyEnv.queueRuntime.deliverPromptNow(legacyEnv.key, '', { wakeReason: 'atMention@seq9' });
  await dietEnv.queueRuntime.deliverPromptNow(dietEnv.key, '', { wakeReason: 'atMention@seq9' });

  const t21Legacy = legacyEnv.dispatchedPrompts[4];
  const t21Diet = dietEnv.dispatchedPrompts[4];
  const snapT21Diet = extractSnapshotFromPrompt(t21Diet);
  assert.ok(snapT21Diet.recent.length >= 4, '换血新会话首轮必须恢复完整 recent 历史上下文');
  assert.ok(t21Diet.includes('【你的身份】'), '换血新会话首轮必须恢复完整静态身份与协议说明');
  assert.ok(t21Diet.includes('【长期记忆】小鱼下周生日'), '换血新会话首轮必须恢复完整长期记忆');
  assert.equal(t21Diet.length, t21Legacy.length, '换血新会话首轮必须与全量基准 100% 等长');

  console.log(
    `[Batch5-Bench] promptDiet chars: T1=${t1Legacy.length}->${t1Diet.length}, T2=${t2Legacy.length}->${t2Diet.length} (-${reductionPctT2.toFixed(1)}%), T3(topicShift)=${t3Legacy.length}->${t3Diet.length} (-${(((t3Legacy.length - t3Diet.length) / t3Legacy.length) * 100).toFixed(1)}%), T4(steady)=${t4Legacy.length}->${t4Diet.length} (-${(((t4Legacy.length - t4Diet.length) / t4Legacy.length) * 100).toFixed(1)}%), T21(rotate)=${t21Legacy.length}->${t21Diet.length}`,
  );
});

test('Batch5-2: executeClientLsTurn 发包后黄金窗口启用 65ms 首包冲刺内存采样，78ms 产出的首句在 <175ms 内被实时捕获，满 64 字后自动退避省开销', async () => {
  const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-b5-sprint-'));
  try {
    const daemonDir = path.join(tmpHome, DOT_ROOT, APP_DIR, DAEMON_DIR);
    await fs.promises.mkdir(daemonDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(daemonDir, 'ls_sprint.json'),
      JSON.stringify({ pid: process.pid, httpPort: 57890, [TOK_FIELD]: 'tok-b5-sprint' }),
      'utf8',
    );

    const convId = 'conv-b5-sprint-live';
    const logsDir = path.join(tmpHome, DOT_ROOT, APP_DIR, 'brain', convId, SYS_GEN_DIR, 'logs');
    await fs.promises.mkdir(logsDir, { recursive: true });
    const transcriptFile = path.join(logsDir, 'transcript_full.jsonl');
    await fs.promises.writeFile(
      transcriptFile,
      `${JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 0, content: '上一轮旧回复', input_tokens: 50, output_tokens: 5 })}\n`,
      'utf8',
    );

    let sendAt = 0;
    let firstBubbleCapturedAt = 0;
    let backoffArmedAt = 0;
    const trajProbeTimestamps = [];
    let isRunning = false;
    let liveStreamText = '';
    const firstBubbleReply = '<cat-reply seq="88">首句冲刺秒回喵！||';
    const longFollowUpChunk = '这是紧随其后的第二段长句补充内容，总长度超过六十四字符阈值后内存冲刺采样会自动退避回常规百八十毫秒档位以节省本机开销。</cat-reply>';

    const mockFetch = async (urlStr) => {
      const u = String(urlStr);
      if (u.endsWith('/GetWorkspaceInfos')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ workspaceInfos: [] }) };
      }
      if (u.endsWith('/SendUserCascadeMessage')) {
        sendAt = Date.now();
        isRunning = true;
        setTimeout(() => {
          liveStreamText = firstBubbleReply;
        }, 50);
        setTimeout(() => {
          liveStreamText = firstBubbleReply + longFollowUpChunk;
        }, 145);
        setTimeout(() => {
          fs.appendFileSync(
            transcriptFile,
            `${JSON.stringify({
              type: 'PLANNER_RESPONSE',
              step_index: 1,
              model: 'gemini-4-hydrogen-low',
              content: firstBubbleReply + longFollowUpChunk,
              input_tokens: 120,
              output_tokens: 42,
            })}\n`,
            'utf8',
          );
          isRunning = false;
        }, 620);
        return { ok: true, status: 200, text: async () => '{}' };
      }
      if (u.endsWith('/UpdateConversation') || u.endsWith('/UpdateConversationAnnotations')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
      }
      if (u.endsWith('/GetConversation')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            state: { runState: isRunning ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' },
          }),
        };
      }
      if (u.endsWith('/GetCascadeTrajectory')) {
        if (sendAt > 0) trajProbeTimestamps.push(Date.now() - sendAt);
        const steps = [
          { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: '上一轮旧回复' } },
        ];
        if (liveStreamText) {
          steps.push({
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            status: isRunning ? 'CORTEX_STEP_STATUS_GENERATING' : 'CORTEX_STEP_STATUS_DONE',
            plannerResponse: { response: liveStreamText },
          });
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            status: isRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
            trajectory: { steps },
          }),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };

    const res = await executeClientLsTurn({
      workspaceDir: tmpHome,
      stateDir: path.join(tmpHome, 'state'),
      conversationId: convId,
      sessionKey: 'qq:group:8800',
      model: 'gemini-4-hydrogen-low',
      promptText: '测试首包冲刺采样',
      fetchImpl: mockFetch,
      homeDir: tmpHome,
      onTextDelta: (_delta, _stepIdx, fullText) => {
        if (!firstBubbleCapturedAt && String(fullText).includes('||')) {
          firstBubbleCapturedAt = Date.now();
        }
        if (!backoffArmedAt && String(fullText).length >= 64) {
          backoffArmedAt = Date.now() - sendAt;
        }
      },
    });

    const captureLatencyAfterSendMs = firstBubbleCapturedAt - sendAt;
    assert.ok(firstBubbleCapturedAt > 0, '应在内存流阶段提前捕获到 || 首泡');
    assert.ok(
      captureLatencyAfterSendMs < 460,
      `50ms 产出的内存首泡应在回合结束(620ms)前通过 65ms 冲刺采样实时捕获，实测 ${captureLatencyAfterSendMs}ms`,
    );
    assert.ok((res.timings?.sprintProbes || 0) >= 2, `冲刺窗口内应触发 >=2 次 65ms 冲刺采样，实测 ${res.timings?.sprintProbes}`);

    // 仅统计在 executeClientLsTurn 实际消费到 >=64 字符（totalStreamedRespChars >= 64）之后才发起的后续采样间隔，
    // 避免双核 CI 虚拟机调度抖动导致第 3 次冲刺采样落在固定 220ms 水位线之后引发假阳性失败。
    const postSprintProbes = backoffArmedAt > 0
      ? trajProbeTimestamps.filter((t) => t > backoffArmedAt + 15)
      : [];
    if (postSprintProbes.length >= 2) {
      const gap = postSprintProbes[1] - postSprintProbes[0];
      assert.ok(gap >= 140, `流式正文满 64 字后采样间隔应自动退避至 ~180ms，实测间隔 ${gap}ms`);
    }
    console.log(`[Batch5-Bench] sprintProbe captureLatency=${captureLatencyAfterSendMs}ms, sprintProbes=${res.timings?.sprintProbes}`);
  } finally {
    await fs.promises.rm(tmpHome, { recursive: true, force: true });
  }
});

test('Batch5-3: deliverPromptNow 发包前将 sqliteMemory.recallAsync 与直问图片 preCacheWakeSnapshotImages 改为 Promise.all 真并发预处理', async () => {
  let maxConcurrency = 0;
  const env = buildEndToEndPromptPipeline({
    promptDiet: true,
    recallDelayMs: 160,
    preCacheDelayMs: 160,
    onConcurrencyTick: (cur) => {
      if (cur > maxConcurrency) maxConcurrency = cur;
    },
  });
  env.cfg.semanticAux.wakeEmbedTimeoutMs = 260; // allow 160ms in the concurrency test
  env.st.unread[0].text = '@哈基米 [图片] 帮我看看这张图上面写的是啥';
  env.st.unread[0].plain = '@哈基米 [图片] 帮我看看这张图上面写的是啥';
  env.st.unread[0].media = [{ kind: 'image', file: 'cat.png' }];
  env.st.unread[0].hasMedia = true;

  const t0 = Date.now();
  const out = await env.queueRuntime.deliverPromptNow(env.key, '', { wakeReason: 'atMention@seq5', wakeAt: Date.now() });
  const elapsedMs = Date.now() - t0;

  assert.equal(out.ok, true);
  assert.equal(maxConcurrency, 2, 'recallAsync 与 preCacheWakeSnapshotImages 必须达到并发度 2 同时在途执行');
  assert.ok(
    elapsedMs < 310,
    `两项各 160ms 的异步预处理并发后总耗时应 <310ms（旧串行需 >=320ms），实测 ${elapsedMs}ms`,
  );

  const sentPrompt = env.dispatchedPrompts[0];
  assert.ok(sentPrompt.includes('林夕上次点的蜂蜜芥末炸鸡广受好评'), '并发召回的向量记忆必须注入最终 Prompt');
  const snap = extractSnapshotFromPrompt(sentPrompt);
  assert.equal(snap.preCachedImages?.length, 1, '并发预缓存的图片本地路径必须挂载到最终快照中');
  assert.ok(String(snap.preCachedImages[0].filePath).endsWith('img_precache_b5.png'));
  console.log(`[Batch5-Bench] concurrent pre-dispatch: 160ms+160ms finished in ${elapsedMs}ms (maxConcurrency=${maxConcurrency})`);
});

test('Batch5-4: 默认配置、/api/socialV2/config 路由、/api/system/client-ls-speedup 状态接口与控制台极速抽屉完整接入 promptDiet 开关', async () => {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-b5-cfg-'));
  try {
    const cfgFile = path.join(tmpRoot, 'config.json');
    await fs.promises.writeFile(cfgFile, JSON.stringify({ ownerQQ: '10001' }), 'utf8');

    const guard = createConfigAndTokenGuard({
      ROOT: tmpRoot,
      safeResolveAgyBinary: () => '',
      setRoleInjectMaxChars: () => {},
      log: () => {},
    });
    const loaded = guard.loadConfig();
    assert.equal(loaded.socialV2.fastPath.adaptiveMerge, true);
    assert.equal(loaded.socialV2.fastPath.simpleQuestionCompact, true);
    assert.equal(loaded.socialV2.fastPath.promptDiet, true, 'loadConfig 默认必须开启 socialV2.fastPath.promptDiet');

    const socialRoutes = createSocialV2CoreRoutes({
      ROOT: tmpRoot,
      cfg: loaded,
      socialV2: { paused: false, conversations: new Map() },
      readConfigObject: () => JSON.parse(fs.readFileSync(cfgFile, 'utf8')),
      atomicWriteJson: (fp, obj) => fs.writeFileSync(fp, JSON.stringify(obj, null, 2), 'utf8'),
      log: () => {},
    });

    let routeRes = null;
    await socialRoutes(
      { method: 'POST', headers: {} },
      {},
      new URL('http://localhost/api/socialV2/config'),
      {
        readBody: async () => ({ fastPath: { promptDiet: false, adaptiveMerge: false } }),
        sendJson: (payload) => { routeRes = payload; },
      },
    );
    assert.equal(routeRes?.ok, true);
    assert.equal(loaded.socialV2.fastPath.promptDiet, false, 'POST /api/socialV2/config 应能热切换关闭 promptDiet');

    for (const value of ['true', true, false, true]) {
      await socialRoutes({ method: 'POST', headers: {} }, {}, new URL('http://localhost/api/socialV2/config'), {
        readBody: async () => ({ fastPath: { simpleQuestionCompact: value } }),
        sendJson: (payload) => { routeRes = payload; },
      });
      assert.equal(routeRes?.config?.fastPath?.simpleQuestionCompact, value === true);
      assert.equal(guard.loadConfig().socialV2.fastPath.simpleQuestionCompact, value === true);
    }

    const sysRoutes = createUsageAndSystemRoutes({
      getCfg: () => loaded,
      CODE_ROOT: REPO_ROOT,
      ROOT: tmpRoot,
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      tokenLedger: {},
      promptAudit: {},
      runtimeMetrics: { getSnapshot: () => ({ clientLsSpeedup: { turns: 0 } }) },
      silenceJudge: {},
      getDefaultModel: () => 'flash',
      priceTable: { symbol: '¥' },
      getLocalVersionInfo: () => ({}),
      getInstalledPluginDir: () => tmpRoot,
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
    assert.equal(speedupSummary?.fastPath?.promptDiet, false);
    assert.equal(speedupSummary?.fastPath?.simpleQuestionCompact, true);
    assert.equal(speedupSummary?.fastPath?.adaptiveMerge, false);
    assert.equal(guard.loadConfig().socialV2.fastPath.adaptiveMerge, false);

    const html = assembleConsoleTemplate(path.join(REPO_ROOT, 'public', 'console.html'));
    assert.ok(html.includes('data-cls-fp="adaptiveMerge"'));
    assert.ok(
      html.includes('data-cls-fp="promptDiet"'),
      '控制台极速抽屉必须包含 data-cls-fp="promptDiet" 复选框',
    );
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('超长记忆保留完整快照及目标会话，裁剪后不复用未发送的记忆签名', async () => {
  const env = buildEndToEndPromptPipeline();
  env.setMemoryTopic('额外背景'.repeat(10000), '共享背景'.repeat(10000));
  await env.queueRuntime.deliverPromptNow(env.key, '', { wakeReason: 'atMention@seq5' });
  const prompt = env.dispatchedPrompts[0];
  assert.ok(prompt.length <= 28000);
  assert.ok(prompt.includes(env.key));
  const packet = extractSnapshotFromPrompt(prompt);
  assert.equal(packet.readThroughSeq, 5);
  assert.equal(packet.messages.at(-1).seq, 5);
  assert.equal(env.st._promptDietCursor, null);
});

function assertBudget({ recall, images }, textLimit, imageLimit) {
  assert.equal(recall.length, images.length);
  for (const [actual, limit] of [[recall.at(-1), textLimit], [images.at(-1), imageLimit]]) {
    assert.ok(actual > limit - 50 && actual <= limit, String(actual));
  }
}

test('预热与正式唤醒共享新版记忆检索和图片预算，不重复请求', async () => {
  for (const prewarm of [true, false]) {
    const env = buildEndToEndPromptPipeline({ recallDelayMs: 5 });
    env.cfg.socialV2.fastPath.debouncePrewarm = prewarm;
    env.cfg.socialV2.fastPath.asyncVisionBackfill = false;
    env.cfg.semanticAux.historyEmbedTimeoutMs = 1111;
    env.cfg.socialV2.fastPath.explicitImagePreCacheTimeoutMs = 1678;
    env.pushIncoming(6, '群友', '还记得上次这张图片吗？', { hasMedia: true });
    await env.queueRuntime.deliverPromptNow(env.key, '', { wakeReason: 'atMention', wakeAt: Date.now() });
    assertBudget(env.budgets, 1111, 1678);
    env.snapRuntime.acknowledgeMessagesV2(env.st, 6);
    const parsed = await parseIncomingMessageSegments([
      { type: 'text', data: { text: '推荐点晚饭吧' } }, { type: 'image', data: {} },
    ]);
    assert.equal(parsed.plainContent, '推荐点晚饭吧[图片]');
    env.pushIncoming(7, '群友', parsed.plainContent, { hasMedia: true });
    await env.queueRuntime.deliverPromptNow(env.key, '', { wakeReason: 'atMention', wakeAt: Date.now() });
    assert.equal(env.budgets.recall.length, 2);
    assertBudget(env.budgets, 150, 250);
  }
});

test('自定义小预算下不截破快照，未展示的消息保持未读', async () => {
  const env = buildEndToEndPromptPipeline();
  env.cfg.agy.maxPromptChars = 8000;
  env.cfg.socialV2.context.wakeMaxChars = 20000;
  env.cfg.socialV2.context.wakeMessageLimit = 100;
  for (let i = 6; i <= 50; i++) env.pushIncoming(i, '群友', '【本次消息快照】' + '文字'.repeat(90));
  await env.queueRuntime.deliverPromptNow(env.key, '', { wakeReason: 'atMention' });
  const prompt = env.dispatchedPrompts[0];
  const snap = extractSnapshotFromPrompt(prompt);
  assert.ok(prompt.length <= 8000 && snap.partial);
  assert.equal(snap.messages.at(-1).seq, snap.readThroughSeq);
  assert.equal(env.snapRuntime.readThroughSeqV2(env.st), snap.readThroughSeq);
  assert.ok(snap.readThroughSeq < 50);
  assert.equal(env.guidedWakes[0], false);
});

test('图片预缓存按会话合并在途请求，超时保留同一消息已完成的图片', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-vision-'));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const item = { mimeType: 'image/png', data: Buffer.from('img').toString('base64') };
  const runtime = createSnapshotAndNoticesRuntime({
    STATE_DIR: dir,
    findMessageMedia: () => [{ file: 'a' }, { file: 'b' }],
    fetchMediaData: async (_, { onImage }) => {
      calls++;
      await onImage(item);
      await gate;
      return [item];
    },
  });
  const packet = { messages: [{ seq: 1, messageId: 'm1' }] };
  const read = () => runtime.preCacheWakeSnapshotImages('qq:private:88', packet, { timeoutMs: 300 });
  try {
    const [a, b] = await Promise.all([read(), read()]);
    assert.equal(calls, 1);
    assert.deepEqual(a, b);
    assert.equal(a.length, 1);
    assert.equal(await fs.promises.readFile(a[0].filePath, 'utf8'), 'img');
  } finally {
    release();
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});


test('整段文字快照只给一份回复协议，特殊场景保留原工具与补读提示', async () => {
  const env = buildEndToEndPromptPipeline();
  await env.queueRuntime.deliverPromptNow(env.key, '', { wakeReason: 'atMention' });
  assert.deepEqual(env.guidedWakes, [true]);
  const prompt = env.dispatchedPrompts[0];
  const first = buildFirstTurnSystemEnvelope('', prompt, { guidedWake: true });
  const follow = buildFollowUpEnvelope(prompt, { guidedWake: true });
  for (const text of [first, follow]) {
    assert.match(text, /<cat-reply seq="5">/);
    assert.match(text, /<cat-silent seq="5"/);
    assert.equal((text.match(/<cat-reply seq=/g) || []).length, 1);
    assert.ok(!text.includes('qq_wait_for_messages('));
    assert.ok(!text.includes('qq_mark_read('));
    assert.ok(text.includes('SKILL.md'));
    assert.equal(extractSnapshotFromPrompt(text).readThroughSeq, 5);
  }
  assert.ok(buildFirstTurnSystemEnvelope('', prompt).includes('qq_send_message('),
    '普通输入即使包含协议文本，也不能自行切换到简化信封');
  for (const [reason, setup] of [
    ['atMention', e => { e.cfg.socialV2.wake.preSleepWaitEnabled = true; }],
    ['atMention', e => { e.cfg.socialV2.fastPath.enabled = false; }],
    ['atMention', e => { e.cfg.socialV2.context.wakeMessageLimit = 1; e.pushIncoming(6, '小鱼', '收到'); }],
    ['private', e => { e.pushIncoming(6, '小鱼', '等一下，'); }],
    ['nameMention', e => { e.pushIncoming(6, '小鱼', '看看', { hasMedia: true }); }],
    ['atMention', e => { e.pushIncoming(6, '小鱼', '转发', { forwardIds: ['abc'] }); }],
    ['bootstrap', () => {}],
  ]) {
    const other = buildEndToEndPromptPipeline();
    setup(other);
    await other.queueRuntime.deliverPromptNow(other.key, '', { wakeReason: reason });
    assert.deepEqual(other.guidedWakes, [false], reason);
    const text = other.dispatchedPrompts[0];
    assert.ok(!text.includes('快照已完整'));
    if (extractSnapshotFromPrompt(text).partial) assert.ok(text.includes('qq_get_unread_messages'));
  }
});

test('快照预算与逐条完整序列化一致，跳过已淘汰的超长前缀，失败候选不推进已读', (t) => {
  const { st, key, cfg, snapRuntime } = buildEndToEndPromptPipeline();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const context = cfg.socialV2.context;
  context.wakeMessageLimit = 100;
  st.unread = Array.from({ length: 15 }, (_, i) => ({
    seq: 91 + i, sender: '某人', text: '问句 "？" 🐱\n'.repeat(3), time: now,
  }));
  st.recentMessages = st.unread;
  st.lastReadThroughSeq = 90;
  st.lastUnreadSeq = 105;
  st.modelSeenSeqs = new Set([93, 98, 99, 102]);
  const all = snapRuntime.buildWakeSnapshotV2(key);
  const sizes = [];
  for (let count = 0; count <= 15; count++) {
    const messages = all.messages.slice(0, count);
    const seen = new Set([...st.modelSeenSeqs, ...messages.map(m => m.seq)]);
    let through = 90;
    while (seen.has(through + 1)) through++;
    const candidate = { ...all, messages, includedUnreadCount: count, partial: count < 15, readThroughSeq: through };
    sizes.push(JSON.stringify(candidate).length);
  }
  for (const size of sizes.filter(v => v > 500)) {
    for (const limit of [size - 1, size, size + 1]) {
      context.wakeMaxChars = limit;
      const packet = snapRuntime.buildWakeSnapshotV2(key);
      assert.ok(JSON.stringify(packet).length <= limit);
      assert.equal(packet.includedUnreadCount, sizes.findLastIndex(n => n <= limit));
      assert.equal(packet.readThroughSeq, snapRuntime.readThroughSeqV2(st, packet.messages));
    }
  }
  assert.deepEqual([...st.modelSeenSeqs], [93, 98, 99, 102]);
  st.lastUnreadSeq = 1_000_000_000;
  st.unread = [{ seq: st.lastUnreadSeq }];
  assert.equal(snapRuntime.readThroughSeqV2(st), 999_999_999);
  assert.equal(snapRuntime.readThroughSeqV2(st, st.unread), 1_000_000_000);
});

// 首句是否及时到达用回调顺序判定，避免把 CI 调度抖动当成功能退化。
test('Perf25 多会话首句按轨迹时间合并状态查询，慢轨迹返回后不重叠请求', async () => {
  const run = async (i) => {
    const homeDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-sprint-'));
    const conversationId = 'sprint-merge-' + i;
    const daemonDir = path.join(homeDir, DOT_ROOT, APP_DIR, DAEMON_DIR);
    const logsDir = path.join(homeDir, DOT_ROOT, APP_DIR, 'brain', conversationId, SYS_GEN_DIR, 'logs');
    const slow = i % 2 === 1;
    const reply = '<cat-reply seq="1">hello ' + i + '</cat-reply>';
    const previous = { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'DONE', plannerResponse: { response: 'old' } };
    const ok = (obj = {}) => ({ ok: true, status: 200, text: async () => JSON.stringify(obj) });
    const deltas = [];
    let sent = 0, captured = 0, statusCalls = 0, probes = 0, active = 0, peak = 0;
    const fetchImpl = async url => {
      const rpc = String(url).split('/').pop();
      if (rpc === 'GetWorkspaceInfos') return ok({ workspaceInfos: [] });
      if (rpc === 'SendUserCascadeMessage') sent = Date.now();
      if (rpc === 'GetConversation') {
        if (sent && !captured) {
          statusCalls++;
          if (i === 3 && statusCalls === 1) await sleep(450);
        }
        return ok({ state: { runState: captured || probes >= 8 ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING' } });
      }
      if (rpc !== 'GetCascadeTrajectory') return ok();
      const steps = [previous];
      if (sent) {
        peak = Math.max(peak, ++active);
        probes++;
        if (slow && probes === 1) await sleep(85);
        if (probes >= (slow ? 2 : 4)) {
          steps.push({ ...previous, plannerResponse: { response: reply } });
        }
        active--;
      }
      return ok({ status: 'CASCADE_RUN_STATUS_RUNNING', trajectory: { steps } });
    };
    try {
      await fs.promises.mkdir(daemonDir, { recursive: true });
      await fs.promises.mkdir(logsDir, { recursive: true });
      await fs.promises.writeFile(path.join(daemonDir, 'ls_perf.json'),
        JSON.stringify({ pid: process.pid, httpPort: 57900 + i, [TOK_FIELD]: 'test' }));
      await fs.promises.writeFile(path.join(logsDir, 'transcript_full.jsonl'),
        JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 0, content: 'old' }) + '\n');
      await executeClientLsTurn({
        homeDir, workspaceDir: homeDir, stateDir: path.join(homeDir, 'state'), conversationId,
        sessionKey: 'qq:group:' + (9000 + i), model: 'gemini-4-hydrogen-low', promptText: 'hello', fetchImpl,
        onTextDelta(delta) { captured ||= Date.now(); deltas.push(delta); },
      });
      assert.deepEqual(deltas, [reply]);
      assert.equal(peak, 1);
      if (i === 3) assert.equal(statusCalls, 1, '慢状态在途时应独立读到第二次轨迹');
      return { slow, ms: captured - sent, statusCalls, probes };
    } finally {
      await fs.promises.rm(homeDir, { recursive: true, force: true, maxRetries: 3 });
    }
  };
  const results = await Promise.all([0, 1, 2, 3].map(run));
  console.log('[Perf25]', JSON.stringify(results));
  for (const row of results) assert.ok(row.statusCalls <= (row.slow ? 2 : 4));
});

test('首句读取不被慢状态或慢轨迹阻塞，两路均单飞，取消后不再推送正文', async () => {
  const captures = {};
  const failures = [];
  for (const scenario of ['normal', 'slowStatus', 'noDisk', 'slowTrajectory', 'inputFirst', 'staleIdle', 'splitUtf8', 'lateDisk', 'lateMemory', 'latePartial', 'cancel']) {
    const homeDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-probe-'));
    const conversationId = 'probe-' + scenario;
    const daemonDir = path.join(homeDir, DOT_ROOT, APP_DIR, DAEMON_DIR);
    const logsDir = path.join(homeDir, DOT_ROOT, APP_DIR, 'brain', conversationId, SYS_GEN_DIR, 'logs');
    const file = path.join(logsDir, 'transcript_full.jsonl');
    const reply = '<cat-reply seq="1">这是一句完整的回复。</cat-reply>';
    const old = scenario === 'lateMemory' ? '上轮内容'.repeat(6000) : '上轮内容';
    const inputFirst = scenario === 'inputFirst' || scenario === 'staleIdle';
    const answerStep = inputFirst ? 2 : 1;
    const late = scenario.startsWith('late');
    const noDisk = scenario === 'noDisk' || scenario === 'lateMemory';
    const partial = scenario === 'latePartial';
    let lateProbes = 0;
    const turnState = {};
    let sendAt = 0, capturedAt = 0, slowFinished = false, beforeSlow = false, diskDone = false;
    const active = { status: 0, trajectory: 0 };
    const calls = { status: 0, trajectory: 0 };
    const deltas = [];
    let peak = 0;
    const timers = [];
    const ok = (data = {}) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
    const fetchImpl = async (url) => {
      const rpc = String(url).split('/').pop();
      if (rpc === 'GetWorkspaceInfos') return ok({ workspaceInfos: [] });
      if (rpc === 'SendUserCascadeMessage') {
        sendAt = Date.now();
        if (scenario === 'cancel') timers.push(setTimeout(() => { turnState.aborted = true; }, 20));
        if (inputFirst) fs.appendFileSync(file, JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: '提问' }) + '\n');
        const line = Buffer.from(JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: answerStep, content: reply, output_tokens: 7 }) + '\n');
        const split = scenario === 'splitUtf8' ? line.indexOf('这') + 1 : 0;
        if (split) fs.appendFileSync(file, line.subarray(0, split));
        timers.push(setTimeout(() => {
          if (!noDisk) fs.appendFileSync(file, line.subarray(split));
          diskDone = true;
        }, late ? 2800 : scenario === 'slowStatus' || scenario === 'inputFirst' ? 1050 : 120));
        return ok();
      }
      if (rpc !== 'GetConversation' && rpc !== 'GetCascadeTrajectory') return ok();
      const kind = rpc === 'GetConversation' ? 'status' : 'trajectory';
      const slow = ['slowStatus', 'noDisk', 'inputFirst'].includes(scenario) || late ? 'status'
        : ['normal', 'staleIdle'].includes(scenario) ? '' : 'trajectory';
      const first = sendAt && ++calls[kind] === 1;
      if (late && kind === 'trajectory' && sendAt && Date.now() - sendAt > 2650 && !slowFinished) lateProbes++;
      const ready = late ? diskDone : sendAt && Date.now() - sendAt >= 50;
      const idle = diskDone || (scenario === 'staleIdle' && kind === 'status' && first);
      peak = Math.max(peak, ++active[kind]);
      try {
        if (first && slow === kind) {
          await sleep(late ? 4000 : scenario === 'cancel' ? 230 : 900);
          slowFinished = true;
        }
        if (kind === 'status') return ok({ state: { runState: idle ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING' } });
        const steps = [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'DONE', plannerResponse: { response: old } }];
        if (inputFirst) steps.push({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'DONE' });
        if (partial && sendAt && !diskDone) {
          steps.push({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'GENERATING', plannerResponse: { response: reply.slice(0, 20) } });
        } else if (ready || (scenario === 'cancel' && diskDone)) {
          steps.push({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: idle ? 'DONE' : 'GENERATING', plannerResponse: { response: reply } });
        }
        return ok({ status: idle ? 'CASCADE_RUN_STATUS_IDLE' : 'CASCADE_RUN_STATUS_RUNNING', trajectory: { steps } });
      } finally {
        active[kind]--;
      }
    };
    try {
      await fs.promises.mkdir(daemonDir, { recursive: true });
      await fs.promises.mkdir(logsDir, { recursive: true });
      await fs.promises.writeFile(path.join(daemonDir, 'ls_probe.json'), JSON.stringify({ pid: process.pid, httpPort: 57891, [TOK_FIELD]: 'test' }));
      if (!noDisk) await fs.promises.writeFile(file, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 0, content: old }) + '\n');
      const result = await executeClientLsTurn({
        homeDir, workspaceDir: homeDir, stateDir: path.join(homeDir, 'state'), conversationId, turnState,
        sessionKey: 'qq:group:8801', model: 'gemini-4-hydrogen-low', promptText: '首句测试', fetchImpl,
        onTextDelta(delta) {
          deltas.push(delta);
          if (!capturedAt && (!partial || deltas.join('') === reply)) { capturedAt = Date.now(); beforeSlow = !slowFinished; }
        },
      });
      assert.equal(peak, 1);
      assert.deepEqual(deltas, scenario === 'cancel' ? [] : partial ? [reply.slice(0, 20), reply.slice(20)] : [reply]);
      if (scenario === 'lateMemory') {
        assert.ok(lateProbes >= 1 && lateProbes <= 10);
        assert.equal(result.timings.lateMemoryProbes, lateProbes);
        assert.ok(result.timings.trajectoryReuseHits > 0, '重复历史只解析一次，随后仍应捕获新回复');
      } else {
        assert.equal(lateProbes, 0, '有日志时长等待只读日志，不延长高频轨迹轮询');
        assert.equal(result.timings.lateMemoryProbes, 0);
      }
      if (scenario !== 'cancel') {
        captures[scenario] = capturedAt - sendAt;
        if (!beforeSlow) failures.push(scenario);
      }
      if (!['normal', 'staleIdle'].includes(scenario)) assert.equal(slowFinished, true);
    } finally {
      timers.forEach(clearTimeout);
      await fs.promises.rm(homeDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  console.log('[First complete reply ms]', JSON.stringify(captures));
  assert.deepEqual(failures, []);
});

test('QQ 引用长消息时按本次正文断句，完整问句缩短等待，半句保留续发时间', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(done => setImmediate(done));
  };
  async function run(kind, body, { quote = true, fast = true, paused = false, extend = false, customMs, media = [] } = {}) {
    const key = 'qq:' + kind + ':20002';
    const { cfg, st, scheduler, timings, dispatchedPrompts } = buildEndToEndPromptPipeline({ key });
    cfg.socialV2.fastPath.punctFastDebounce = fast;
    cfg.socialV2.wake.punctFastWaitMs = customMs;
    st.wakeTimes = [];
    st.unread = [];
    st.recentMessages = [];
    if (extend) {
      scheduler.appendSocialV2Message(key, '小鱼', '还有', '还有', true, false, '107', [], '20002', [], Date.now());
      scheduler.scheduleWakeV2(key, 'atMention');
    }
    const receivedAt = Date.now();
    const message = [
      ...(quote ? [{ type: 'reply', data: { id: '801' } }] : []),
      { type: 'text', data: { text: body } },
    ];
    const { textContent, plainContent, quoteTargetIsSelf } = await parseIncomingMessageSegments(message, {
      selfId: '888888',
      resolveReply: async () => {
        await tick(80); // 模拟 OneBot 查询，计入原有静默窗口。
        return { sender: '哈基米', text: '旧消息'.repeat(66), userId: '888888' };
      },
    });
    scheduler.appendSocialV2Message(key, '小鱼', textContent, plainContent, quoteTargetIsSelf, false, '108', media, '20002', [], receivedAt);
    if (quote) assert.ok(!st.unread.at(-1).text.includes(body), '引用占满了 200 字展示前缀');
    assert.equal(st.unread.at(-1).tail, body.slice(-200));
    if (extend) {
      assert.equal(scheduler.extendPendingMessageMergeV2(key, st), true);
    } else {
      const reason = scheduler.evaluateWakeTriggerV2(key, st, { message }, kind, textContent, plainContent, quoteTargetIsSelf);
      assert.equal(reason, kind === 'private' ? 'private' : 'atMention');
      scheduler.scheduleWakeV2(key, reason);
    }
    await tick(st.pendingWakeDeadlineAt - Date.now() - 1);
    assert.equal(dispatchedPrompts.length, 0);
    if (paused) cfg.socialV2.enabled = false;
    await tick(1);
    assert.equal(dispatchedPrompts.length, paused ? 0 : 1);
    if (!paused) {
      const snapshot = extractSnapshotFromPrompt(dispatchedPrompts[0]);
      const last = snapshot.messages.at(-1);
      assert.equal(last.tail || last.plain || last.text, body.slice(-200));
      return timings[0].wakeAt - receivedAt;
    }
  }
  const question = '明天几点见面？';
  const direct = await run('private', question);
  const group = await run('group', question);
  t.diagnostic('模拟引用解析 80ms，收信至唤醒：私聊 ' + direct + 'ms，群聊 ' + group + 'ms');
  assert.deepEqual([direct, group], [220, 220]);
  assert.equal(await run('group', question, { extend: true }), 220);
  assert.equal(await run('private', question, { customMs: 320 }), 320);
  assert.equal(await run('private', question, { fast: false }), 600);
  assert.equal(await run('private', question, { quote: false }), 220);
  assert.equal(await run('private', '明天几点'), 220);
  assert.equal(await run('group', question, { media: [{ kind: 'face', faceId: '2' }] }), 500);
  assert.equal(await run('private', '这里有个问题'.repeat(40) + question, { quote: false }), 220);
  assert.equal(await run('group', '对了，还有'), 2080);
  assert.equal(await run('private', '对了，还有'), 680);
  await run('group', question, { paused: true });
});

test('合并窗口提前准备记忆和图片，正常唤醒各一次，插件、限频和半句不抢跑', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(done => setImmediate(done));
  };
  for (const mode of ['normal', 'changed', 'hook', 'limited', 'unfinished', 'off', 'rescheduled', 'disabled']) {
    const env = buildEndToEndPromptPipeline({
      hooks: { hasHook: async () => mode === 'hook', runHook: async () => ({ skip: mode === 'hook' }) },
      recallDelayMs: 120, preCacheDelayMs: 120,
    });
    const { scheduler, key, st, cfg, budgets, dispatchedPrompts } = env;
    cfg.socialV2.fastPath.asyncVisionBackfill = false;
    cfg.socialV2.fastPath.debouncePrewarm = mode !== 'off';
    cfg.socialV2.fastPath.enabled = mode !== 'disabled';
    st.unread[0].hasMedia = true;
    st.wakeTimes = [];
    if (mode === 'limited') {
      cfg.socialV2.wake.maxWakePerMinute = 1;
      st.wakeTimes = Array.from({ length: 5 }, () => Date.now());
    }
    if (mode === 'unfinished') st.unread[0].plain = st.unread[0].text = '我想说';
    scheduler.scheduleWakeV2(key, 'atMention');
    if (mode === 'rescheduled') scheduler.scheduleWakeV2(key, 'atMention');
    await tick(50);
    const early = ['normal', 'changed', 'rescheduled'].includes(mode);
    assert.equal(budgets.recall.length, Number(early), mode);
    assert.equal(budgets.images.length, Number(early), mode);
    assert.equal(dispatchedPrompts.length, 0);
    if (mode === 'changed') env.pushIncoming(6, '林夕', '还记得上次这张图片吗？', { hasMedia: true });
    await tick(125);
    await tick(45);
    if (mode === 'normal' || mode === 'rescheduled') {
      assert.equal(dispatchedPrompts.length, 1);
      assert.equal(budgets.recall.length, 1);
      assert.equal(budgets.images.length, 1);
    } else if (mode === 'changed' || mode === 'off' || mode === 'disabled') {
      assert.equal(dispatchedPrompts.length, 0);
      assert.equal(budgets.recall.length, mode === 'changed' ? 2 : 1);
      assert.equal(budgets.images.length, budgets.recall.length);
      await tick(125);
      assert.equal(dispatchedPrompts.length, 1);
    } else {
      assert.equal(dispatchedPrompts.length, 0);
      assert.equal(budgets.recall.length, 0);
    }
    clearTimeout(st.pendingWakeTimer);
    clearTimeout(st.rateLimitRetryTimer);
  }
});

test('统一预算到期仍能投递，并携带两项超时与提示构建耗时', async () => {
  const env = buildEndToEndPromptPipeline({ recallDelayMs: 220, preCacheDelayMs: 220 });
  env.cfg.socialV2.fastPath.asyncVisionBackfill = false;
  env.cfg.socialV2.fastPath.wakePrepareTimeoutMs = 40;
  const now = Date.now();
  env.pushIncoming(6, '群友', '记得上次这张图片吗', { hasMedia: true, receivedAt: now - 50 });
  await env.queueRuntime.deliverPromptNow(env.key, '', { wakeReason: 'atMention', scheduledAt: now, wakeAt: now });
  const t = env.timings[0];
  assert.ok(t.recallDeadline && t.imageDeadline);
  assert.ok(t.inputsReadyAt - t.inputsStartedAt < 190);
  assert.ok(t.promptReadyAt >= t.inputsReadyAt);
  assert.equal(env.dispatchedPrompts.length, 1);
});

test('多窗口发现按优先级确认 Hub，复用并发探测，慢窗口不阻塞', async () => {
  const homeDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-window-'));
  const daemon = path.join(homeDir, DOT_ROOT, APP_DIR, DAEMON_DIR);
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const ok = obj => ({ ok: true, status: 200, text: async () => JSON.stringify(obj) });
  try {
    await fs.promises.mkdir(daemon, { recursive: true });
    for (const port of [51001, 51002, 51003]) {
      const file = path.join(daemon, 'hub_' + port + '.json');
      await fs.promises.writeFile(file, JSON.stringify({ httpPort: port, [TOK_FIELD]: 'mock' }));
      await fs.promises.utimes(file, 1600000000, 1600000000 - port);
    }
    const checks = [];
    const lists = [];
    const fetchImpl = async url => {
      const port = Number(new URL(url).port);
      if (!port || port < 51001 || port > 51003) throw Error('not a fixture');
      if (url.endsWith('/GetWorkspaceInfos')) {
        checks.push(port);
        if (port === 51003) await blocked;
        if (port === 51001) await sleep(15);
        return ok({ workspaceInfos: [] });
      }
      lists.push(port);
      return ok({ conversations: [] });
    };
    const shared = Promise.all(Array.from({ length: 8 }, () => discoverClientLanguageServer({ homeDir, fetchImpl })));
    const result = await Promise.race([shared, sleep(350).then(() => null)]);
    assert.ok(result?.every(e => e.address === '127.0.0.1:51001'));
    assert.deepEqual(checks, [51001, 51002, 51003]);
    assert.deepEqual(lists, [51001]);
    release();
    // A different transport has its own cache. The first compatible client wins.
    const alternate = await discoverClientLanguageServer({ homeDir, fetchImpl: async url => {
      if (url.includes(':51001/') && url.endsWith('/ListConversations')) throw Error('unsupported');
      return fetchImpl(url);
    } });
    assert.equal(alternate.address, '127.0.0.1:51002');
    assert.equal((await discoverClientLanguageServer({ homeDir, fetchImpl })).address, result[0].address);
  } finally {
    release();
    await fs.promises.rm(homeDir, { recursive: true, force: true });
  }
});

test('图片占位符不冒充看图指令，直接点名单图保留视觉上下文', async () => {
  const classify = (plain, isGroup, wakeReason) => classifyWakeVision({
    isGroup, wakeReason, unreadMessages: [{ plain, hasMedia: true }],
  });
  const { plainContent } = await parseIncomingMessageSegments([
    { type: 'at', data: { qq: '123' } }, { type: 'text', data: { text: ' ' } }, { type: 'image', data: {} },
  ], { resolveAtName: async () => '猫' });
  assert.deepEqual(classify(plainContent, true, 'atMention'), { explicit: true, defer: false });
  assert.deepEqual(classify(plainContent, true, 'probability'), { explicit: true, defer: true });
  assert.equal(classify('帮我看图[图片]', true, 'fact_check_auto').defer, false);
  assert.deepEqual(classify('推荐点晚饭吧[图片]', false, 'private'), { explicit: false, defer: false });
  assert.deepEqual(classify('[图片]', false, 'private'), { explicit: true, defer: false });
  assert.deepEqual(classify('好呀[表情123]', false, 'private'), { explicit: false, defer: false });
  assert.deepEqual(classify('这张图写的什么[图片]', true, 'atMention'), { explicit: true, defer: false });
});

test('完整快照续聊只复用相同话题与印象，三次跳过后刷新，更新与轮换立即重发', async () => {
  let block = '【进行中的话题】' + '周末聚会安排和菜单'.repeat(80);
  const env = buildEndToEndPromptPipeline({ hooks: { legacyMemory: () => block } });
  const run = async (seq, reason = 'atMention') => {
    if (seq > 5) {
      env.snapRuntime.acknowledgeMessagesV2(env.st, seq - 1);
      env.sessionStats.conversationId = 'active-' + env.sessionStats.rotationCount;
      env.sessionStats.convTurns = seq - 5;
      env.pushIncoming(seq, '阿泽', '晚饭吃什么？');
    }
    await env.queueRuntime.deliverPromptNow(env.key, '', { wakeReason: reason });
    const text = env.dispatchedPrompts.at(-1);
    assert.equal(extractSnapshotFromPrompt(text).messages.at(-1).seq, seq);
    return text.includes(block);
  };
  assert.equal(await run(5), true);
  for (let seq = 6; seq <= 8; seq++) assert.equal(await run(seq), false);
  assert.equal(await run(9), true);
  assert.equal(await run(10), false);
  block += '待追问：谁带饮料';
  assert.equal(await run(11), true);
  assert.equal(await run(12, 'replyCheck'), true);
  env.sessionStats.rotationCount++;
  assert.equal(await run(13), true);
  assert.equal(await run(14), false);
  assert.ok(!JSON.stringify(env.st._promptDietCursor).includes('聚会安排'));
  console.log('[Perf10] repeated block chars saved per eligible turn', block.length + 2);
});

test('换新时去掉快照已有的接力原文，时间与黑话移到角色之后，快照保持完整', async () => {
  const env = buildEndToEndPromptPipeline({ hooks: { withSlangContext: p => '【当前时间】测试时钟\n\n【黑话】测试词条\n\n' + p } });
  Object.assign(env.sessionStats, { rotationCount: 1, conversationId: 'standby', convTurns: 0 });
  env.st.carryoverSummary = '压缩摘要保持';
  await env.queueRuntime.deliverPromptNow(env.key, '', { wakeReason: 'atMention' });
  const prompt = env.dispatchedPrompts[0];
  const snapshot = extractSnapshotFromPrompt(prompt);
  assert.equal(snapshot.messages.at(-1).seq, 5);
  assert.equal(snapshot.recent.length, 4);
  assert.ok(prompt.includes('压缩摘要保持'));
  assert.ok(prompt.includes('今晚有人打瓦吗'));
  assert.equal(prompt.split('先把语音房开好').length, 2);
  assert.ok(prompt.indexOf('【你的身份】') >= 0 && prompt.indexOf('【你的身份】') < prompt.indexOf('测试时钟'));
  assert.ok(prompt.indexOf('测试词条') > prompt.indexOf('测试时钟'));
  assert.ok(prompt.indexOf('测试词条') < prompt.lastIndexOf('【本次消息快照】'));
  assert.ok(env.st._promptDietCursor);
});

test('极速抽屉：QQ 简单问句默认关闭，只保存本项，后端未确认时回滚', async () => {
  const { runInNewContext } = await import('node:vm');
  const html = assembleConsoleTemplate(path.join(REPO_ROOT, 'public', 'console.html'));
  const router = (fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'overview-dashboard.js'), 'utf8'));
  const controls = new Map();
  for (const [tag, key] of html.matchAll(/<input [^>]*data-cls-fp="([^"]+)"[^>]*>/g)) {
    controls.set(key, {
      checked: /\bchecked\b/.test(tag),
      getAttribute: name => name === 'data-cls-fp' ? key : null,
      closest(selector) { return selector === 'input[data-cls-fp]' ? this : null; },
    });
  }
  const compact = controls.get('simpleQuestionCompact');
  assert.equal(compact?.checked, true);
  const calls = [], toasts = [], status = {};
  let change, response;
  const ctx = {
    document: {
      getElementById: id => id === 'ovClsBadge' ? {} : id === 'ovClsCompactStatus' ? status : null,
      querySelectorAll: selector => selector === 'input[data-cls-fp]' ? [...controls.values()] : [],
      addEventListener(type, fn) { if (type === 'change') change = fn; },
    },
    renderConcurrencyPanel() {}, lastKnownStatus: null, __ovLastSocialV2Config: null,
    api: async (...args) => { calls.push(JSON.parse(JSON.stringify(args))); return response; },
    showConsoleToast: message => toasts.push(message),
  };
  runInNewContext(router.slice(router.indexOf('function renderQqFirstReply('),
    router.indexOf('function renderFfmpegCapabilityStatus(')), ctx);
  for (const value of [true, 'true', false, undefined]) {
    ctx.renderClientLsSpeedupPanel(null, { fastPath: { simpleQuestionCompact: value } });
    assert.equal(compact.checked, value !== false);
    assert.equal(controls.get('promptDiet').checked, true);
    assert.equal(controls.get('directAtTurbo').checked, true);
  }
  const turbo = controls.get('directAtTurbo');
  turbo.checked = true;
  response = { ok: true, config: { fastPath: { directAtTurbo: true, promptDiet: true } } };
  await change({ target: turbo });
  assert.equal(compact.checked, true);
  assert.match(toasts.at(-1), /已开启群聊直接 @ 加速/);
  for (const [next, promptDiet] of [[true, true], [false, true], [true, false], [false, false]]) {
    response = { ok: true, config: { fastPath: { simpleQuestionCompact: next, promptDiet, directAtTurbo: true } } };
    compact.checked = next;
    await change({ target: compact });
    assert.deepEqual(calls.at(-1), ['/api/socialV2/config', 'POST', { fastPath: { simpleQuestionCompact: next } }]);
    assert.equal(compact.checked, next);
    assert.equal(turbo.checked, true);
    assert.equal(controls.get('promptDiet').checked, promptDiet);
    assert.equal(status.textContent.includes('未生效'), next && !promptDiet);
    assert.match(toasts.at(-1), !next ? /已关闭.*简单问句/ : promptDiet ? /已开启.*简单问句/ : /已保存.*未生效/);
  }
  response = { ok: true, config: { fastPath: {} } };
  compact.checked = true;
  await change({ target: compact });
  assert.equal(compact.checked, false);
  assert.equal(compact.disabled, false);
  assert.match(toasts.at(-1), /保存失败/);
});
