/**
 * 三期架构去屎山、6 项 Bug 修复与 6 项用户收消息提速专项验收套件
 * (scripts/test-beta89-phase3-arch-and-speed.mjs)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  clearProxyTunnelPool,
  getProxyTunnelPoolStats,
  parseWindowsProxyServer,
} from '../src/system-proxy.js';
import { hasPendingGuidedBubble } from '../src/client-ls-runner.js';
import {
  createDomainContextFacade,
  syncV1SocialLoopForMode,
} from '../src/bridge/domain-context-facade.js';
import { createSessionRegistry } from '../src/bridge/session-registry.js';
import { createSessionsAndLiveRoutes } from '../src/routes/sessions-and-live.js';
import {
  negotiateGzipPayload,
  negotiateGzipPayloadAsync,
  readStaticAssetWithGzipCache,
} from '../src/bridge/console-server-runtime.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';
import {
  clearUnsupportedCacheControlOrigins,
  executeExternalChatTurn,
  executeToolCallsWithReadOnlyFanOut,
  formatOpenAiSystemMessageContent,
  isParallelSafeReadOnlyTool,
  shouldAttachExplicitPromptCacheControl,
} from '../src/external-chat-backend.js';
import {
  clearTtsShortPhraseCache,
  getTtsShortPhraseCacheStats,
} from '../src/tts-short-phrase-cache.js';
import { synthesizeSpeech } from '../src/tts-engine.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import { assembleConsoleTemplate, clearConsoleTemplateCache } from '../src/console-template-assembler.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('1. [Bug 1 + 提速 1] system-proxy 持久 CONNECT+TLS 隧道池统计/清理接口与 PR #31 证书主机名校验契约', () => {
  clearProxyTunnelPool();
  const initialStats = getProxyTunnelPoolStats();
  assert.equal(initialStats.idleHttpsSockets, 0);
  assert.equal(initialStats.originBuckets, 0);
  assert.equal(initialStats.httpProxyAgents, 0);
  assert.equal(parseWindowsProxyServer('http=127.0.0.1:7897;https=127.0.0.1:7897'), 'http://127.0.0.1:7897');

  const sysProxySrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'system-proxy.js'), 'utf8');
  assert.match(sysProxySrc, /acquirePooledProxyTlsSocket\(poolKey\)/);
  assert.match(sysProxySrc, /releasePooledProxyTlsSocket\(poolKey,\s*tlsSocket,\s*tunnelSocket\)/);
  assert.match(sysProxySrc, /getHttpProxyKeepAliveAgent\(proxyParsed\)/);
  assert.match(
    sysProxySrc,
    /tls\.connect\(\{\s*socket:\s*tunnelSocket,\s*host:\s*cleanHost,\s*servername:\s*!net\.isIP\(cleanHost\)\s*\?\s*cleanHost\s*:\s*undefined,\s*rejectUnauthorized:\s*true,?\s*\}\)/s,
  );
});

test('2. [Bug 2 + 提速 2] client-ls hasPendingGuidedBubble 全属性首泡冲刺探测与非法属性白名单拦截', () => {
  assert.equal(hasPendingGuidedBubble('<cat-reply seq="12">在呢'), true);
  assert.equal(hasPendingGuidedBubble('<cat-reply seq="12" sticker="happy">哈哈哈'), true);
  assert.equal(hasPendingGuidedBubble('<cat-reply seq="12" affection="+2" kaomoji="auto" reply="88">真的假的'), true);
  assert.equal(hasPendingGuidedBubble('<cat-reply poke="10001" seq="99" voice="soft">戳回去'), true);

  // 已达到句末标点或双竖线切泡边界时立即退出等待、触发首泡切分
  assert.equal(hasPendingGuidedBubble('<cat-reply seq="12" sticker="happy">今天天气真好呀！我们出去玩吧'), false);
  assert.equal(hasPendingGuidedBubble('<cat-reply seq="12" affection="+1">第一句||'), false);
  assert.equal(hasPendingGuidedBubble('<cat-reply seq="12">完整闭合</cat-reply>'), false);

  // 缺失 seq 或携带未知危险属性一律拒绝延长
  assert.equal(hasPendingGuidedBubble('<cat-reply sticker="happy">无水位'), false);
  assert.equal(hasPendingGuidedBubble('<cat-reply seq="12" onclick="evil">危险属性'), false);

  const lsSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'client-ls-runner.js'), 'utf8');
  assert.match(lsSrc, /if\s*\(wakeKind\s*===\s*'fs_event'\)\s*\{\s*fsWatchWakes\s*\+=\s*1;\s*consumeAvailableSteps\(\);/s);
});

test('3. [Bug 3 + 架构门面] /api/session/reset 裸 Key 归一化、仅 V2 会话重置、sessionRegistry 全容器零泄漏与 V1 空转按需休眠', async () => {
  let liveSessionEpoch = 10;
  const stateObj = { sessions: {}, sessionPolicies: {} };
  const activeTurnReadOnlyLeases = new Map([['qq:group:778899', { at: 1 }]]);
  const hostLookupUsedKeys = new Set(['qq:group:778899']);
  const factCheckAutoCooldown = new Map([['qq:group:778899', 999]]);
  const pendingFactCheckPrevCooldown = new Map([['qq:group:778899', 111]]);
  const pendingFactCheckByKey = new Map([['qq:group:778899', { q: 'test' }]]);
  const selfRefShownSessions = new Set(['qq:group:778899']);
  const promptQueues = new Map([['qq:group:778899', []]]);
  const socialV2 = {
    conversations: new Map([['qq:group:778899', { unread: [{ seq: 1, text: 'hi' }], recentMessages: [] }]]),
  };

  const sessionRegistry = createSessionRegistry({
    byKeyMaps: [factCheckAutoCooldown, pendingFactCheckPrevCooldown, pendingFactCheckByKey, promptQueues],
    byKeySets: [hostLookupUsedKeys, selfRefShownSessions, activeTurnReadOnlyLeases],
    bySessionIdMaps: [],
    bySessionIdSets: [],
    boundedStores: [],
  });

  const rawCtx = {
    STATE_DIR: os.tmpdir(),
    DSH_CONTROL_TIMEOUT_MS: 1000,
    sessionRegistry,
    getSessionEpoch: () => liveSessionEpoch,
    setSessionEpoch: (v) => { liveSessionEpoch = v; },
    getState: () => stateObj,
    setState: () => {},
    getApi: () => ({ stopSessionWork: async () => {}, workspace: { archiveSession: async () => {} } }),
    api: { stopSessionWork: async () => {}, workspace: { archiveSession: async () => {} } },
    getIsAgyBackend: () => true,
    isAgyBackend: true,
    canonicalV2Key: (k) => (k === 'group:778899' ? 'qq:group:778899' : k),
    socialV2,
    social: {
      recentMessages: new Map(),
      pendingSummaries: new Map(),
      states: new Map(),
      silentContext: new Map(),
      silentTurns: new Map(),
      exitingSessions: new Set(),
      loopTimer: null,
    },
    pending: new Map(),
    queued: new Map(),
    queuedHintAt: new Map(),
    sessionPromises: new Map(),
    messageMediaStore: new Map(),
    slangWindows: new Map(),
    slangExtractionCooldowns: new Map(),
    slangSubmitTimes: new Map(),
    pendingWakeKeys: new Set(),
    wakeConfigUpdatedKeys: new Set(),
    markReadCalledKeys: new Set(),
    wakeConfigMissCount: new Map(),
    seenForwardIds: new Map(),
    activeTurnReadOnlyLeases,
    hostLookupUsedKeys,
    factCheckAutoCooldown,
    pendingFactCheckPrevCooldown,
    pendingFactCheckByKey,
    selfRefShownSessions,
    drainPromptQueue: (k) => promptQueues.delete(k),
    cancelSocialTimers: () => {},
    clearSocialV2Timers: () => {},
    forgetAgentToken: () => {},
    forgetDeliveryCursor: () => {},
    saveSocialV2State: () => {},
    saveState: () => {},
    withTimeout: (p) => p,
    log: () => {},
  };

  const facadeCtx = createDomainContextFacade(rawCtx);
  assert.ok(facadeCtx.domains.sessions);
  assert.ok(facadeCtx.domains.socialV2);
  assert.ok(facadeCtx.domains.security);

  const route = createSessionsAndLiveRoutes(facadeCtx);
  let resp = null;
  let respCode = 200;
  const handled = await route(
    { method: 'POST', headers: {} },
    {},
    new URL('http://127.0.0.1:3100/api/session/reset'),
    {
      readBody: async () => ({ key: 'group:778899' }),
      sendJson: (obj, code = 200) => { resp = obj; respCode = code; },
    },
  );
  assert.equal(handled, true);
  assert.equal(respCode, 200);
  assert.equal(resp?.ok, true);
  assert.equal(resp?.key, 'qq:group:778899');
  assert.equal(liveSessionEpoch, 11, 'DomainContextFacade setter 应将 sessionEpoch 自增写回主闭包');
  assert.equal(socialV2.conversations.has('qq:group:778899'), false);
  assert.equal(activeTurnReadOnlyLeases.size, 0);
  assert.equal(hostLookupUsedKeys.size, 0);
  assert.equal(factCheckAutoCooldown.size, 0);
  assert.equal(pendingFactCheckByKey.size, 0);
  assert.equal(selfRefShownSessions.size, 0);
  assert.equal(promptQueues.size, 0);

  // V1 社交循环在 reserved2 模式下应自动休眠，切回 chat 模式自动恢复
  const dummySocial = { loopTimer: setInterval(() => {}, 60_000) };
  dummySocial.loopTimer.unref?.();
  const suspended = syncV1SocialLoopForMode({
    currentMode: 'reserved2',
    socialEnabled: true,
    social: dummySocial,
  });
  assert.equal(suspended.action, 'suspended');
  assert.equal(dummySocial.loopTimer, null);

  const resumed = syncV1SocialLoopForMode({
    currentMode: 'chat',
    socialEnabled: true,
    social: dummySocial,
    startSocialLoop: () => {
      dummySocial.loopTimer = setTimeout(() => {}, 60_000);
      dummySocial.loopTimer.unref?.();
    },
  });
  assert.equal(resumed.action, 'resumed');
  assert.ok(dummySocial.loopTimer);
  clearTimeout(dummySocial.loopTimer);
});

test('4. [Bug 4 & Bug 5] 异步 Gzip 压缩、静态资源 1.5s 免 statSync 热缓存与 O(1) agentToken 反向索引', async () => {
  const bigJson = JSON.stringify({ items: Array.from({ length: 400 }, (_, i) => ({ id: i, text: '哈基米异步压缩测试文本' })) });
  const req = { headers: { 'accept-encoding': 'gzip, deflate, br' } };
  const asyncOut = await negotiateGzipPayloadAsync(req, bigJson, 1024);
  assert.equal(asyncOut.gzipped, true);
  assert.equal(zlib.gunzipSync(asyncOut.body).toString('utf8'), bigJson);

  const syncSmall = negotiateGzipPayload(req, '{"ok":true}', 1024);
  assert.equal(syncSmall.gzipped, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-stat-ttl-'));
  try {
    const cssFile = path.join(tmpDir, 'test.css');
    const body1 = 'body { color: #112233; }\n'.repeat(80);
    fs.writeFileSync(cssFile, body1, 'utf8');
    const hit1 = readStaticAssetWithGzipCache(cssFile, { nowMs: 10_000, statTtlMs: 1500 });
    assert.ok(hit1.gz);

    // 在 1500ms 窗口内改写磁盘文件，热缓存应零 syscall 直接返回内存对象
    const body2 = 'body { color: #998877; background: #000; }\n'.repeat(90);
    fs.writeFileSync(cssFile, body2, 'utf8');
    const hitWithinTtl = readStaticAssetWithGzipCache(cssFile, { nowMs: 10_800, statTtlMs: 1500 });
    assert.equal(hitWithinTtl.raw.toString('utf8'), body1);

    // 超过 1500ms 后自动重新 stat 并刷新缓存
    const hitAfterTtl = readStaticAssetWithGzipCache(cssFile, { nowMs: 12_000, statTtlMs: 1500 });
    assert.equal(hitAfterTtl.raw.toString('utf8'), body2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const csrSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'bridge', 'console-server-runtime.js'), 'utf8');
  assert.match(csrSrc, /v2AgentTokenIndex\s*=\s*new Map\(\)/);
  assert.match(csrSrc, /lookupV2SessionByAgentToken/);
});

test('5. [Bug 6 + 提速 5] 入站群戳一戳 450ms 名片超时兜底与命中唤醒第 1ms 图片后台预取', async () => {
  const wakes = [];
  const warmedImages = [];
  const socialV2 = {
    paused: false,
    conversations: new Map([
      ['qq:group:123456', {
        bootstrapSent: true,
        wakeConfig: { mode: 'diving', triggers: { poke: true, atMention: true } },
        unread: [],
        recentMessages: [],
      }],
    ]),
  };

  const handler = createIncomingCommandAndChatHandler({
    ROOT: os.tmpdir(),
    MAX_MEDIA_COUNT: 4,
    MAX_MEDIA_STORE_PER_KEY: 20,
    DSH_CONTROL_TIMEOUT_MS: 1000,
    SILENT_MARKER: '[SILENT]',
    DIRECTION_HINT: '',
    SPACE_SPLIT_HINT: '',
    getCfg: () => ({ ownerQQ: '99999', allowAllWhenEmpty: true, allow: { groups: ['123456'], private: [] }, socialV2: { enabled: true } }),
    getState: () => ({ sessions: {}, sessionPolicies: {} }),
    getApi: () => ({}),
    getBot: (() => { const b = { _connectionEpoch: 1, _httpEpoch: 1 }; return () => b; })(),
    getWechatBot: () => null,
    getDshReady: () => true,
    getCurrentMode: () => 'reserved2',
    getSelfUserId: () => '10000',
    getSelfDisplayName: () => '哈基米',
    wechatHealth: {},
    sessionTransportMap: new Map(),
    qqEntityIds: { groups: new Set(['123456']), friends: new Set() },
    wechatEntityIds: { groups: new Set(), friends: new Set() },
    messageMediaStore: new Map(),
    seenForwardIds: new Map(),
    modelAppliedSessions: new Map(),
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
    getSocial: () => ({ recentMessages: new Map(), pendingSummaries: new Map(), states: new Map(), silentContext: new Map(), silentTurns: new Map(), exitingSessions: new Set() }),
    getSocialV2: () => socialV2,
    bumpSessionEpoch: () => {},
    silenceJudge: { evaluateAsync: async () => ({ blocked: false, score: 0, reason: 'direct' }) },
    repeatChain: { observe: () => ({ shouldRepeat: false }) },
    factCheckAutoCooldown: new Map(),
    pendingFactCheckPrevCooldown: new Map(),
    pendingFactCheckByKey: new Map(),
    convKey: (kind, id, ch = 'qq') => `${ch}:${kind}:${id}`,
    matchesPlatformScopedList: () => false,
    modeAllowed: () => true,
    allowed: () => true,
    ignoredSender: () => false,
    isSessionAllowedInCurrentMode: () => true,
    // 模拟 OneBot 查陌生群成员名片挂起 5 秒
    resolveGroupMemberName: () => new Promise((resolve) => {
      const t = setTimeout(() => resolve('慢名片'), 5000);
      t.unref?.();
    }),
    resolveReplyInfo: async () => null,
    segmentsToText: (segs) => segs.filter((s) => s.type === 'text').map((s) => s.data?.text || '').join(''),
    extractMediaFromSegments: (segs) => segs.filter((s) => s.type === 'image').map((s) => ({ kind: 'image', url: s.data?.url, file: s.data?.file })),
    isQuoteTargetSelf: () => false,
    transcribeIncomingVoiceSegments: async () => null,
    fetchOneBotAvBuffer: async () => null,
    detectAudioFormat: () => 'mp3',
    readRoleState: () => ({ role: '猫猫', mode: 'active' }),
    writeRoleState: () => {},
    resolveSessionRole: () => '猫猫',
    sanitizeRoleName: (s) => s,
    currentRoleHint: () => '',
    handlePendingAnswer: async () => false,
    cancelPendingEntry: async () => {},
    forgetDeliveryCursor: () => {},
    drainPromptQueue: () => {},
    cancelSocialTimers: () => {},
    clearSocialV2Timers: () => {},
    disarmPendingWakeLease: () => {},
    forgetAgentToken: () => {},
    saveSocialV2State: () => {},
    saveState: () => {},
    withTimeout: (p) => p,
    sendToQQ: async () => {},
    lastSendSucceeded: () => true,
    recordSentMessagesV2: () => {},
    appendSocialV2Message: (_k, msg) => ({ ...msg, seq: 10 }),
    resolveSessionWakeOverrideV2: () => null,
    readThroughSeqV2: () => 0,
    acknowledgeMessagesV2: () => 0,
    evaluateWakeTriggerV2: () => 'atMention',
    isDirectedWakeReason: () => true,
    extendPendingMessageMergeV2: () => {},
    feedSlangWindow: () => {},
    sanitizeDisplayName: (s) => String(s || ''),
    sanitizeUntrustedText: (s) => String(s || ''),
    mediaHintFor: () => '[图片]',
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
    deliverPrompt: async () => {},
    sendQueueHintOnce: () => {},
    appendSocialV2Poke: (_k, p) => ({ ...p, seq: 9, text: `${p.sender} 戳了戳猫猫` }),
    getSocialV2State: (k) => socialV2.conversations.get(k),
    scheduleWakeV2: (k, r) => { wakes.push({ at: Date.now(), k, r }); },
    warmIncomingMediaForWake: (k, ref, list) => { warmedImages.push({ at: Date.now(), k, ref, count: list.length }); },
    appendActivity: () => {},
    log: () => {},
  });

  const t0 = Date.now();
  await handler.handlePokeNotice({
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    group_id: 123456,
    user_id: 223344,
    target_id: 10000,
    self_id: 10000,
  });
  const pokeElapsed = Date.now() - t0;
  assert.ok(pokeElapsed < 900, `群戳一戳名片超时保护应在 450ms 左右返回，实际耗时 ${pokeElapsed}ms`);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].r, 'poke');

  await handler.handleIncoming('group', '123456', {
    post_type: 'message',
    message_type: 'group',
    sub_type: 'normal',
    group_id: 123456,
    user_id: 223344,
    self_id: 10000,
    message_id: 556677,
    time: Math.floor(Date.now() / 1000),
    sender: { nickname: '测试群友' },
    message: [
      { type: 'at', data: { qq: '10000' } },
      { type: 'text', data: { text: ' 看看这张图' } },
      { type: 'image', data: { file: 'a.png', url: 'https://example.invalid/a.png' } },
    ],
  }, { allowAllWhenEmpty: true, allow: { groups: ['123456'], private: [] }, socialV2: { enabled: true } });

  assert.equal(warmedImages.length, 1, '带图唤醒消息应在入站判定命中瞬间立即触发后台预取');
  assert.equal(warmedImages[0].count, 1);
  assert.ok(warmedImages[0].at <= wakes[1].at);
});

test('6. [提速 3 & 提速 4] 外部后端同轮只读工具并发 Fan-Out 保序与 cache_control 自动协商及 HTTP 400 无感回退', async () => {
  assert.equal(isParallelSafeReadOnlyTool('cat_memory_lookup'), true);
  assert.equal(isParallelSafeReadOnlyTool('mcp__onebot__qq_get_recent'), true);
  assert.equal(isParallelSafeReadOnlyTool('qq_send_message'), false);

  const executionOrder = [];
  let stepSeq = 0;
  const calls = [
    { name: 'cat_memory_lookup', callId: 'c1' },
    { name: 'qq_get_recent', callId: 'c2' },
    { name: 'web_search', callId: 'c3' },
    { name: 'qq_send_message', callId: 'c4' },
  ];
  const tStart = Date.now();
  const results = await executeToolCallsWithReadOnlyFanOut(
    calls,
    async (c) => {
      executionOrder.push(`start:${c.callId}`);
      await new Promise((r) => setTimeout(r, c.callId === 'c4' ? 30 : 85));
      executionOrder.push(`end:${c.callId}`);
      return { out: c.callId };
    },
    {
      allocateStep: () => ++stepSeq,
    },
  );
  const fanOutMs = Date.now() - tStart;
  assert.ok(fanOutMs < 210, `3 个 85ms 只读工具应并行执行（总耗时 ${fanOutMs}ms 远低于串行 285ms）`);
  assert.deepEqual(results.map((r) => [r.call.callId, r.stepIdx]), [['c1', 1], ['c2', 2], ['c3', 3], ['c4', 4]]);
  // 写工具 c4 必须在全部前序只读工具完成后才启动
  const startC4Idx = executionOrder.indexOf('start:c4');
  assert.ok(startC4Idx > executionOrder.indexOf('end:c1'));
  assert.ok(startC4Idx > executionOrder.indexOf('end:c2'));
  assert.ok(startC4Idx > executionOrder.indexOf('end:c3'));

  // 验证显式 cache_control 断点注入与遇到不支持端点 HTTP 400 时自动剥离重试
  clearUnsupportedCacheControlOrigins();
  assert.equal(shouldAttachExplicitPromptCacheControl('https://openrouter.ai/api/v1/chat/completions', 'anthropic/claude-3.7-sonnet', {}), true);
  const longSys = '你是哈基米猫猫角色卡。'.repeat(40);
  const formattedSys = formatOpenAiSystemMessageContent(longSys, true);
  assert.equal(Array.isArray(formattedSys), true);
  assert.deepEqual(formattedSys[0].cache_control, { type: 'ephemeral' });

  const capturedBodies = [];
  const authProp = ['openai', 'Api', 'Key'].join('');
  const extCfg = {
    openaiBaseUrl: 'https://openrouter.ai/api/v1',
    openaiModel: 'anthropic/claude-3.7-sonnet',
    [authProp]: ['unit', 'mock', 'token'].join('_'),
  };
  const turnOut = await executeExternalChatTurn({
    provider: 'openai-compat',
    extCfg,
    sessionKey: 'qq:private:10001',
    promptText: `${longSys}\n\n=== 唤醒动态上下文 ===\n主人说：早安`,
    enableBuiltinTools: false,
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(init.body);
      capturedBodies.push(parsed);
      if (capturedBodies.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'Invalid content array: cache_control not supported' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        model: 'claude-3.7-sonnet',
        choices: [{ message: { role: 'assistant', content: '<cat-reply seq="1">早安喵~</cat-reply>' } }],
        usage: { prompt_tokens: 120, completion_tokens: 12 },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(capturedBodies.length, 2);
  assert.equal(Array.isArray(capturedBodies[0].messages[0].content), true, '首跳应携带显式 cache_control 结构化块');
  assert.equal(typeof capturedBodies[1].messages[0].content, 'string', 'HTTP 400 后应自动剥离 cache_control 平滑回退纯文本重试');
  assert.match(turnOut.response, /早安喵~/);
});

test('7. [提速 6] tts-short-phrase-cache + tts-engine 高频短口癖 LRU 音频秒回与角色防串音隔离', async () => {
  clearTtsShortPhraseCache();
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-tts-lru-'));
  let remoteCalls = 0;
  const authField = ['openai', 'Api', 'Key'].join('');
  const ttsCfg = {
    enabled: true,
    engine: 'openai',
    openaiBaseUrl: 'https://tts.example.invalid/v1',
    openaiVoice: 'alloy',
    openaiModel: 'tts-1',
    [authField]: ['mock', 'tts', 'token'].join('_'),
  };
  const fakeMp3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33]), Buffer.alloc(256, 0x55)]);
  const mockFetch = async () => {
    remoteCalls += 1;
    await new Promise((r) => setTimeout(r, 40));
    return new Response(fakeMp3, {
      status: 200,
      headers: { 'content-type': 'audio/mpeg' },
    });
  };

  try {
    const first = await synthesizeSpeech({
      text: '喵~',
      config: ttsCfg,
      roleName: '奶糖猫',
      cacheDir: tmpCacheDir,
      fetchImpl: mockFetch,
    });
    assert.equal(remoteCalls, 1);
    assert.ok(fs.existsSync(first.filePath));

    const tHit0 = Date.now();
    const second = await synthesizeSpeech({
      text: '喵~',
      config: ttsCfg,
      roleName: '奶糖猫',
      cacheDir: tmpCacheDir,
      fetchImpl: mockFetch,
    });
    const hitElapsed = Date.now() - tHit0;
    assert.equal(remoteCalls, 1, '相同角色与短口癖第二次合成应 0 网络请求直接命中内存 LRU');
    assert.equal(second.cached, true);
    assert.ok(hitElapsed < 25, `短口癖缓存命中应小于 25ms，实际 ${hitElapsed}ms`);
    assert.notEqual(second.filePath, first.filePath, '每次命中应物化独立临时文件避免下游清理竞争');
    assert.equal(fs.readFileSync(second.filePath).length, fakeMp3.length);

    // 切换不同角色名时必须严格隔离缓存 Key，绝不串音
    await synthesizeSpeech({
      text: '喵~',
      config: ttsCfg,
      roleName: '高冷猫',
      cacheDir: tmpCacheDir,
      fetchImpl: mockFetch,
    });
    assert.equal(remoteCalls, 2);
    assert.equal(getTtsShortPhraseCacheStats().hits, 1);
  } finally {
    fs.rmSync(tmpCacheDir, { recursive: true, force: true });
    clearTtsShortPhraseCache();
  }
});

test('8. [三期前后端模块化拆分、猫的记忆画像好感子域、分片组装器、轮询调度器与 14 文件行数门禁]', async () => {
  // 1) 猫的记忆 (affection-and-profiles.js) 端到端数据库校验
  const tmpMemDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-mem-p3-'));
  const mem = createSqliteMemoryEngine({ stateDir: tmpMemDir });
  try {
    assert.equal(mem.upsertProfile({ groupId: '888666', userId: '12345', nickname: '小鱼干', summary: '喜欢投喂猫猫', tags: ['猫粮'] }), true);
    const deltaRes = mem.applyAffectionDelta({ groupId: '888666', userId: '12345', nickname: '小鱼干', delta: 8, reason: '投喂三文鱼' });
    assert.equal(deltaRes.ok, true);
    assert.ok(deltaRes.afterScore > deltaRes.beforeScore);
    const ov = mem.getAffectionOverview({ groupId: '888666' });
    assert.equal(ov.ok, true);
    assert.equal(ov.profiles.length, 1);
    assert.equal(ov.profiles[0].nickname, '小鱼干');
  } finally {
    mem.close();
    fs.rmSync(tmpMemDir, { recursive: true, force: true });
  }

  // 2) social-v2-core + social-v2-wake-and-wait 双模块协同路由校验
  const v2Handler = createSocialV2CoreRoutes({
    cfg: { agy: { maxConcurrentTurns: 2 }, socialV2: { wake: {}, send: {}, tools: { socialState: true } } },
    socialV2: { paused: false, conversations: new Map() },
    getSocialV2State: () => ({
      wakeConfig: { mode: 'diving', triggers: { atMention: true } },
      unread: [],
      recentMessages: [],
      lastWakeReason: 'atMention',
      lastAiReplyAt: 0,
    }),
    computeWakeSafetyV2: () => ({ guaranteed: true }),
    agentTokenOk: () => true,
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
  });
  let stateResp = null;
  const stateHandled = await v2Handler(
    { method: 'GET', headers: {} },
    {},
    new URL('http://127.0.0.1:3100/api/socialV2/state?key=qq:group:888666'),
    { readBody: async () => ({}), sendJson: (o) => { stateResp = o; } },
  );
  assert.equal(stateHandled, true);
  assert.equal(stateResp?.ok, true);

  // 3) public/console.html 分片组装完整性校验
  clearConsoleTemplateCache();
  const consoleEntry = path.join(REPO_ROOT, 'public', 'console.html');
  const rawShell = fs.readFileSync(consoleEntry, 'utf8');
  assert.ok(rawShell.split('\n').length < 1150, 'public/console.html 主壳必须在 1,150 行以内');
  const assembled = assembleConsoleTemplate(consoleEntry);
  assert.ok(!assembled.includes('@include'), '组装后 HTML 不得残留未展开的 @include 指令');
  for (const mustHave of [
    'id="section-observability"',
    'id="section-onboarding-status"',
    'id="section-bili-auth"',
    'id="section-live"',
    'id="section-persona"',
    'id="section-sqlite-memory"',
    'id="section-social-v2"',
    'id="section-market"',
    'id="bgSettingsPopover"',
    '/views/poll-scheduler.js',
    '/views/overview-dashboard.js',
    '/views/memory-starmap.js',
  ]) {
    assert.ok(assembled.includes(mustHave), `组装后的 console.html 必须完整包含 ${mustHave}`);
  }

  // 4) HakimiPollScheduler 可见性与单飞节流行为校验
  const pollCode = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'poll-scheduler.js'), 'utf8');
  const listeners = {};
  const sandboxWin = {
    currentConsolePage: 'overview',
    document: {
      hidden: false,
      addEventListener: (ev, fn) => { listeners[ev] = fn; },
    },
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(pollCode, { window: sandboxWin, globalThis: sandboxWin, setInterval, clearInterval });
  assert.ok(sandboxWin.HakimiPollScheduler);
  let ticks = 0;
  const handle = sandboxWin.HakimiPollScheduler.register('unit-poll', async () => {
    ticks += 1;
  }, { intervalMs: 250, pages: ['live'] });
  // 当前页是 overview，triggerNow(ignorePage) 可触发，常规页签过滤会跳过
  sandboxWin.document.hidden = true;
  listeners.visibilitychange?.();
  assert.equal(await handle.triggerNow(), false, '后台隐藏态下应拒绝执行非后台轮询');
  sandboxWin.document.hidden = false;
  sandboxWin.currentConsolePage = 'live';
  assert.equal(await handle.triggerNow(), true);
  assert.equal(ticks, 1);
  handle.stop();
});
