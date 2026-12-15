import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AgyApiClient } from '../src/agy-client.js';
import {
  ExternalConversationStore,
  executeExternalChatTurn,
  prewarmExternalChatConnection,
} from '../src/external-chat-backend.js';
import {
  buildDefaultExternalChatToolset,
  sniffExternalToolIntents,
} from '../src/external-chat-tools.js';
import { createExtensionManager } from '../src/extensions-loader.js';
import {
  classifySmartMergeWaitMs,
  computeMessageMergeDelay,
  resolvePrivateFastMergeWaitMs,
  resolveSmartDirectMergeWaitMs,
} from '../src/message-merge.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { createSendChainAndPromptQueue } from '../src/bridge/qq-send-chain-and-prompt-queue.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { executeClientLsTurn } from '../src/client-ls-runner.js';
import { extractStreamableFastReplyPrefix } from '../src/v2-hybrid-speedup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beta86-round3-'));
const PROTO_SEC = ['https:', '//'].join('');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS: ${name}`);
}

function makeJsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function makeSseResponse(chunks, status = 200) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

try {
  console.log('Running v3.5.0-beta.86 Round-3 runtime hazards & message-reply latency test suite...');

  await test('1. [隐患 1 & 提速 2A] AgyApiClient._saveState() 80ms 异步合并原子写盘 + 跨实例 _loadState 自动刷盘 + flushStateSync()', async () => {
    const stateDir = path.join(tmpDir, 'agy-async-state');
    fs.mkdirSync(stateDir, { recursive: true });
    const stateFile = path.join(stateDir, 'agy-sessions.json');

    let renameCalls = 0;
    const origRename = fs.promises.rename;
    fs.promises.rename = async (...args) => {
      if (String(args[1] || '') === stateFile) renameCalls += 1;
      return origRename(...args);
    };

    try {
      const clientA = new AgyApiClient({
        workspaceDir: path.join(ROOT, 'cat-workspace'),
        stateFile,
        backendMode: 'client-ls',
        warmPoolEnabled: false,
        log: () => {},
      });

      const t0 = performance.now();
      for (let i = 1; i <= 12; i += 1) {
        await clientA.sessions.create({ sessionId: `sess-burst-${i}` });
      }
      const syncElapsedMs = performance.now() - t0;
      assert.ok(syncElapsedMs < 40, `12 rapid session saves must not block event loop (took ${syncElapsedMs.toFixed(2)}ms)`);
      assert.equal(renameCalls, 0, 'Debounced async writer should coalesce in memory before timer fires');

      // Cross-instance read BEFORE 80ms timer expires must auto-flush LIVE_STATE_WRITERS synchronously
      await clientA.sessions.create({ sessionId: 'sess-cross-instance' });
      const clientB = new AgyApiClient({
        workspaceDir: path.join(ROOT, 'cat-workspace'),
        stateFile,
        backendMode: 'client-ls',
        warmPoolEnabled: false,
        log: () => {},
      });
      assert.equal(clientB._sessions.has('sess-cross-instance'), true, 'New AgyApiClient instance must see dirty state via LIVE_STATE_WRITERS flush');
      assert.equal(clientB._sessions.has('sess-burst-12'), true);

      // Another burst of 10 saves coalesces into 1 async rename after ~90ms
      const beforeBurstRenames = renameCalls;
      for (let i = 1; i <= 10; i += 1) {
        clientB._sessions.get('sess-burst-1').convTurns = i;
        clientB._saveState();
      }
      await sleep(140);
      const asyncRenamesDelta = renameCalls - beforeBurstRenames;
      assert.equal(asyncRenamesDelta, 1, `10 burst _saveState() calls must coalesce into 1 async disk rename (got ${asyncRenamesDelta})`);

      clientB._sessions.get('sess-burst-2').convTurns = 77;
      clientB._saveState();
      assert.equal(clientB.flushStateSync(), true);
      const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.equal(persisted.sessions['sess-burst-2'].convTurns, 77);
    } finally {
      fs.promises.rename = origRename;
    }
  });

  await test('2. [隐患 2 + 记忆过滤] 外部后端调工具前过渡文本零外泄（拦截流式误发首泡）+ cat_memory_lookup 严格排除 no_inject 与 superseded_by', async () => {
    const memDir = path.join(tmpDir, 'ext-guard-mem');
    fs.mkdirSync(memDir, { recursive: true });
    const mem = createSqliteMemoryEngine({ stateDir: memDir });
    try {
      const oldFact = mem.addFact({
        scope: 'group:88200',
        category: '饮食喜好',
        factKey: 'fav_drink',
        content: '以前喜欢喝冰美式咖啡',
        importance: 4,
        visibility: 'public',
      });
      assert.equal(oldFact.ok, true);
      // Same factKey supersedes oldFact
      const newFact = mem.addFact({
        scope: 'group:88200',
        category: '饮食喜好',
        factKey: 'fav_drink',
        content: '现在最喜欢喝杨枝甘露少冰',
        importance: 5,
        visibility: 'public',
        autoSupersede: true,
      });
      assert.equal(newFact.ok, true);
      const hiddenFact = mem.addFact({
        scope: 'group:88200',
        category: '归档卡片',
        factKey: 'archived_secret_card',
        content: '杨枝甘露隐藏归档卡不得被常规检索注入',
        importance: 5,
        visibility: 'public',
        noInject: true,
      });
      assert.equal(hiddenFact.ok, true);
    } finally {
      mem.close();
    }

    // Verify cat_memory_lookup filters out superseded_by and no_inject=1
    const toolset = buildDefaultExternalChatToolset({
      sessionKey: 'group:88200',
      stateDir: memDir,
      workspaceDir: path.join(ROOT, 'cat-workspace'),
    });
    const lookupOut = await toolset.executeToolCall({
      name: 'cat_memory_lookup',
      args: { query: '杨枝甘露 咖啡' },
      callId: 'c1',
    });
    assert.equal(lookupOut.ok, true);
    assert.equal(lookupOut.facts.length, 1);
    assert.ok(lookupOut.facts[0].content.includes('现在最喜欢喝杨枝甘露少冰'));
    assert.equal(lookupOut.facts.some((f) => f.content.includes('冰美式')), false, 'Superseded fact must be excluded');
    assert.equal(lookupOut.facts.some((f) => f.content.includes('隐藏归档卡')), false, 'no_inject=1 fact must be excluded');

    // OpenAI SSE: emits transitional text BEFORE delta.tool_calls in round 1
    const oaiDeltas = [];
    let oaiRound = 0;
    const oaiRes = await executeExternalChatTurn({
      provider: 'openai-compat',
      extCfg: {
        openaiBaseUrl: `${PROTO_SEC}oai-guard.invalid`,
        openaiApiKey: 'k-oai-1',
        openaiModel: 'deepseek-chat',
      },
      sessionKey: 'group:88200',
      stateDir: memDir,
      workspaceDir: path.join(ROOT, 'cat-workspace'),
      promptText: '【目标会话】group:88200\n【本次消息快照】{"readThroughSeq":9}\n还记得我最爱喝什么饮料吗？',
      onTextDelta: (delta, _step, full) => oaiDeltas.push({ delta, full }),
      fetchImpl: async () => {
        oaiRound += 1;
        if (oaiRound === 1) {
          return makeSseResponse([
            `data: ${JSON.stringify({ choices: [{ delta: { content: '我先帮你翻一下猫的记忆哦～' } }] })}\n\n`,
            `data: ${JSON.stringify({
              choices: [{
                delta: {
                  tool_calls: [{ index: 0, id: 'tc_1', type: 'function', function: { name: 'cat_memory_lookup', arguments: '{"query":"杨枝甘露"}' } }],
                },
              }],
            })}\n\n`,
            'data: [DONE]\n\n',
          ]);
        }
        return makeSseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: '<cat-reply seq="9">当然记得喵～' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: '你最爱喝杨枝甘露少冰！</cat-reply>' } }] })}\n\n`,
          'data: [DONE]\n\n',
        ]);
      },
    });
    assert.equal(oaiRound, 2);
    assert.equal(oaiDeltas.some((d) => d.full.includes('我先帮你翻一下')), false, 'OpenAI pre-tool transition text must never leak into onTextDelta');
    assert.ok(oaiDeltas.length >= 2, 'Final <cat-reply> round must unlock and stream incrementally');
    assert.equal(oaiRes.response, '<cat-reply seq="9">当然记得喵～你最爱喝杨枝甘露少冰！</cat-reply>');

    // Gemini SSE: emits transitional text part BEFORE functionCall part in round 1
    const gemDeltas = [];
    let gemRound = 0;
    const gemRes = await executeExternalChatTurn({
      provider: 'gemini-api',
      extCfg: {
        geminiBaseUrl: `${PROTO_SEC}gem-guard.invalid`,
        geminiApiKey: 'k-gem-1',
        geminiModel: 'gemini-2.5-flash',
      },
      sessionKey: 'group:88200',
      stateDir: memDir,
      workspaceDir: path.join(ROOT, 'cat-workspace'),
      promptText: '【目标会话】group:88200\n【本次消息快照】{"readThroughSeq":10}\n现在几点啦？',
      onTextDelta: (delta, _step, full) => gemDeltas.push({ delta, full }),
      fetchImpl: async () => {
        gemRound += 1;
        if (gemRound === 1) {
          return makeSseResponse([
            `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: '稍等我看一眼手表喵！' }] } }] })}\n\n`,
            `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'g1', name: 'get_current_time', args: {} } }] } }] })}\n\n`,
          ]);
        }
        return makeSseResponse([
          `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: '<cat-reply seq="10">报时完毕喵～</cat-reply>' }] } }] })}\n\n`,
        ]);
      },
    });
    assert.equal(gemRound, 2);
    assert.equal(gemDeltas.some((d) => d.full.includes('稍等我看一眼手表')), false, 'Gemini pre-tool transition text must never leak into onTextDelta');
    assert.equal(gemRes.response, '<cat-reply seq="10">报时完毕喵～</cat-reply>');
  });

  await test('3. [隐患 3] extensions-loader.js 热监听遇 EMFILE 同步/异步句柄耗尽指数退避自愈重挂与漏事件自动追平', async () => {
    const extRoot = path.join(tmpDir, 'ext-emfile');
    const extDir = path.join(extRoot, 'extensions');
    const stateDir = path.join(extRoot, 'state');
    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    let watchCalls = 0;
    let activeHandle = null;
    const mockWatchImpl = (_dir, listener) => {
      watchCalls += 1;
      if (watchCalls <= 2) {
        const err = new Error('EMFILE: too many open files, watch');
        err.code = 'EMFILE';
        throw err;
      }
      const handle = new EventEmitter();
      handle.listener = listener;
      handle.closed = false;
      handle.close = () => { handle.closed = true; };
      handle.unref = () => handle;
      activeHandle = handle;
      return handle;
    };

    const mgr = createExtensionManager({
      extensionsDir: extDir,
      stateDir,
      sandbox: false,
      watchImpl: mockWatchImpl,
      watchRetryBaseMs: 25,
      log: () => {},
    });

    try {
      await mgr.init();
      mgr.startWatch();
      assert.equal(mgr.getStats().watchActive, false);
      assert.equal(mgr.getStats().watchRecovering, true, 'Should enter exponential backoff recovery after sync EMFILE');

      // Write a new extension while watcher is down due to EMFILE
      fs.writeFileSync(
        path.join(extDir, 'heal-probe.mjs'),
        'export default { id: "heal-probe", name: "Heal Probe", commands: { "/heal": () => ({ handled: true, reply: "v1-recovered" }) } };\n',
        'utf8',
      );

      // Wait for retry #1 (25ms -> fail #2) + retry #2 (50ms -> succeed #3) + 200ms reload debounce
      await sleep(360);
      assert.equal(mgr.getStats().watchActive, true, 'Watcher must self-heal once EMFILE clears');
      assert.equal(mgr.getStats().watchRecovering, false);
      const r1 = await mgr.runCommand('/heal');
      assert.equal(r1.handled, true, 'Catch-up reload after EMFILE recovery must discover plugin written during outage');
      assert.equal(r1.reply, 'v1-recovered');

      // Now simulate runtime async EMFILE error emitted on active watcher handle while plugin updates to v2
      const prevHandle = activeHandle;
      const runtimeEmfile = Object.assign(new Error('EMFILE runtime handle drop'), { code: 'EMFILE' });
      const futureMtime = new Date(Date.now() + 5000);
      fs.writeFileSync(
        path.join(extDir, 'heal-probe.mjs'),
        'export default { id: "heal-probe", name: "Heal Probe", commands: { "/heal": () => ({ handled: true, reply: "v2-after-async-emfile" }) } };\n',
        'utf8',
      );
      fs.utimesSync(path.join(extDir, 'heal-probe.mjs'), futureMtime, futureMtime);
      prevHandle.emit('error', runtimeEmfile);
      assert.equal(prevHandle.closed, true, 'Broken watcher handle must be closed immediately');
      assert.equal(mgr.getStats().watchRecovering, true);

      await sleep(320);
      assert.equal(mgr.getStats().watchActive, true);
      const r2 = await mgr.runCommand('/heal');
      assert.equal(r2.reply, 'v2-after-async-emfile');
    } finally {
      await mgr.close();
    }
  });

  await test('4. [提速 1] 非连发完句极速防抖（50ms/65ms/85ms 分级）+ 连发党保护 + 15ms 抢跑预热联动', async () => {
    assert.equal(classifySmartMergeWaitMs('早安～', { baseWaitMs: 500 }), 50);
    assert.equal(classifySmartMergeWaitMs('@哈基米 今晚吃点什么好呢？', { baseWaitMs: 500 }), 65);
    assert.equal(classifySmartMergeWaitMs('这家店味道真不错！', { baseWaitMs: 500 }), 65);
    assert.equal(classifySmartMergeWaitMs('今天天气真暖和呀～', { baseWaitMs: 500 }), 85);
    assert.equal(classifySmartMergeWaitMs('我跟你说，', { baseWaitMs: 500 }), 600);
    assert.ok(
      classifySmartMergeWaitMs('@哈基米 今晚吃点什么好呢？', { baseWaitMs: 500, isBurstContinuation: true }) >= 500,
      'Multi-bubble burst continuation must preserve >=500ms merge window',
    );
    assert.ok(
      classifySmartMergeWaitMs('@哈基米 今晚吃点什么好呢？', { baseWaitMs: 500, cadenceStyle: 'burst' }) >= 500,
      'Learned burst sender must not be interrupted at 65ms',
    );

    assert.equal(computeMessageMergeDelay({ nowMs: 1000, firstMessageAt: 0, waitMs: 65, maxWaitMs: 4500 }).delayMs, 65);
    assert.equal(
      resolveSmartDirectMergeWaitMs({
        isGroup: true,
        reason: 'atMention',
        lastMessageText: '@哈基米 今晚吃点什么好呢？',
        mergeWaitMs: 2000,
        directBatchMs: 500,
        punctFastMs: 220,
        smartMerge: true,
      }),
      65,
    );
    assert.equal(
      resolvePrivateFastMergeWaitMs({
        lastMessageText: '今晚一起玩游戏吗？',
        mergeWaitMs: 2000,
        privateWaitMs: 600,
        punctFastMs: 220,
        smartMerge: true,
      }),
      65,
    );

    // End-to-end scheduleWakeV2: 65ms debounce + 15ms prewarmWakeInputs lead
    const now0 = Date.now();
    const st = {
      unread: [{ seq: 1, messageId: 'm1', userId: '2001', sender: '阿良', text: '@哈基米 今晚吃点什么好呢？', plain: '@哈基米 今晚吃点什么好呢？', tail: '@哈基米 今晚吃点什么好呢？', isSelf: false, receivedAt: now0, time: now0 }],
      recentMessages: [],
      wakeTimes: [],
      wakeConfig: { batchWindowMs: 2800, directBatchWindowMs: 500 },
    };
    const timelineEvents = [];
    const scheduler = createWakePromptAndScheduler({
      TURN_BUSY_LEASE_MS: 60_000,
      MAX_SEEN_MESSAGE_IDS: 100,
      cfg: {
        socialV2: {
          enabled: true,
          fastPath: {
            enabled: true,
            debouncePrewarm: true,
            punctFastDebounce: true,
            adaptiveQuestions: true,
            smartMergeCadence: true,
          },
          wake: {
            messageMergeEnabled: true,
            messageMergeWaitMs: 2000,
            messageMergeMaxWaitMs: 4500,
            directBatchWindowMs: 500,
          },
        },
      },
      socialV2: { paused: false, conversations: new Map([['qq:group:77100', st]]) },
      seenMessageIds: new Set(),
      pendingWakeKeys: new Set(),
      promptQueues: new Map(),
      v2TurnStartAt: new Map(),
      collectors: new Map(),
      turnLeaseNoted: new Set(),
      wakeConfigUpdatedKeys: new Set(),
      markReadCalledKeys: new Set(),
      wakeConfigMissCount: new Map(),
      messageMediaStore: new Map(),
      getState: () => ({ sessions: {} }),
      getCurrentMode: () => 'reserved2',
      getSelfUserId: () => '888888',
      getSocialV2State: () => st,
      saveSocialV2State: () => {},
      rememberSeenForwardIds: () => [],
      isGroupMutedNow: () => false,
      hasAtAllWithoutExplicitSelf: () => false,
      resolveSessionWakeOverrideV2: () => null,
      getSelfNickCandidates: () => ['哈基米'],
      rollbackFactCheckAutoCooldown: () => {},
      clearPendingFactCheckCooldown: () => {},
      isSessionAllowedInCurrentMode: () => true,
      armPendingWakeLease: () => {},
      disarmPendingWakeLease: () => {},
      clearAllPendingWakeLeases: () => {},
      prewarmSessionForWake: () => timelineEvents.push({ kind: 'session_prewarm', dt: Date.now() - now0 }),
      prewarmWakeInputs: () => timelineEvents.push({ kind: 'inputs_prewarm', dt: Date.now() - now0 }),
      deliverPrompt: async () => {
        timelineEvents.push({ kind: 'wake_deliver', dt: Date.now() - now0 });
        return { ok: true };
      },
      log: () => {},
    });

    scheduler.scheduleWakeV2('qq:group:77100', 'atMention:1');
    const plannedWindow = st.pendingWakeDeadlineAt - now0;
    assert.ok(plannedWindow <= 75, `Expected ~65ms ultra-fast debounce window, got ${plannedWindow}ms`);
    await sleep(120);
    const kinds = timelineEvents.map((e) => e.kind);
    assert.deepEqual(kinds, ['session_prewarm', 'inputs_prewarm', 'wake_deliver']);
    const inputsEv = timelineEvents.find((e) => e.kind === 'inputs_prewarm');
    const wakeEv = timelineEvents.find((e) => e.kind === 'wake_deliver');
    assert.ok(inputsEv.dt < wakeEv.dt, `15ms prewarm (${inputsEv.dt}ms) must fire ahead of 65ms wake (${wakeEv.dt}ms)`);
  });

  await test('5. [提速 2B] 短闲聊（<=24 字且无回忆线索）本地 SQLite FTS5 0ms 短路远程 HTTP Embedding + 回忆意图自动放行', async () => {
    const memStateDir = path.join(tmpDir, 'fts-shortcircuit');
    fs.mkdirSync(memStateDir, { recursive: true });
    let embedCalls = 0;
    const slowEmbedFn = async () => {
      embedCalls += 1;
      await sleep(140);
      return [0.25, 0.5, 0.75, 0.1];
    };

    const store = createSqliteMemoryEngine({
      stateDir: memStateDir,
    });
    try {
      store.addFact({
        scope: 'group:88300',
        category: '美食',
        factKey: 'salmon_lover',
        content: '群友阿良超爱吃厚切三文鱼刺身',
        importance: 5,
        visibility: 'public',
      });

      // Even with long recentContext that previously tripped the >20-char expansion trap,
      // skipRemoteEmbed=true + short casual query must do 0 remote HTTP calls and still hit local FTS5!
      const casualTiming = {};
      const tCasual = performance.now();
      const casualHits = await store.recallAsync({
        scope: 'group:88300',
        query: '今天想吃三文鱼呀',
        recentContext: [
          '刚才大家在群里聊了好多关于周末出去聚餐吃日料还是火锅的话题',
          '还有人提到了上次去的那家自助餐厅排队排了两个小时',
        ],
        embedFn: slowEmbedFn,
        skipRemoteEmbed: true,
        timing: casualTiming,
      });
      const casualMs = performance.now() - tCasual;
      assert.equal(embedCalls, 0, 'Short casual chat must short-circuit remote HTTP embedding');
      assert.equal(casualTiming.skipped, true);
      assert.ok(casualMs < 25, `Local SQLite FTS5 recall must finish in <25ms (took ${casualMs.toFixed(2)}ms)`);
      assert.ok(casualHits.some((f) => f.content.includes('三文鱼刺身')), 'Local FTS5 must still recall lexical match without remote embedding');

      // End-to-end queue pre-dispatch: casual <=24 chars vs explicit recall cue
      const makeWakeState = (msgText) => ({
        agentToken: 'tok-88300',
        lastUnreadSeq: 1,
        unread: [{ seq: 1, messageId: 'm1', sender: '阿良', userId: '2001', text: msgText, plain: msgText, isSelf: false, time: Date.now() }],
        recentMessages: [
          { seq: 0, sender: '路人', userId: '2002', text: '周末聚餐大家想吃什么呀，上次那家店还不错', plain: '周末聚餐大家想吃什么呀，上次那家店还不错', isSelf: false, time: Date.now() - 5000 },
        ],
        wakeConfig: { mode: 'diving', infinite: true, triggers: { atMention: true } },
      });

      let activeState = makeWakeState('今天想吃三文鱼呀');
      const convMap = new Map([['group:88300', activeState]]);
      const queue = createSendChainAndPromptQueue({
        SEND_TIMEOUT_MS: 5000,
        QUEUE_MAX: 20,
        KNOWN_AGENT_TOKENS: new Set(),
        EXTRA_PROTECTED_TOKENS: new Set(),
        cfg: {
          agy: { maxPromptChars: 28000 },
          semanticAux: { enabled: true, embeddingEnabled: true, wakeEmbedTimeoutMs: 400 },
          socialV2: { enabled: true, memoryV2: { enabled: true }, fastPath: { enabled: true, shortChatSkipRemoteEmbed: true } },
        },
        api: {
          getSessionContextStats: () => ({ exists: true, conversationId: 'c1', convTurns: 1, rotationCount: 0 }),
          checkAndRotateIfNeeded: () => ({ rotated: false }),
          sessions: { prompt: async () => ({ result: { ok: true, value: {} } }) },
        },
        isAgyBackend: true,
        social: { exitingSessions: new Set(), recentMessages: new Map() },
        socialV2: { paused: false, conversations: convMap },
        botPermissions: { evaluate: () => ({ allowed: true }) },
        sqliteMemory: store,
        semanticAux: { embedText: slowEmbedFn },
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
        getState: () => ({ sessions: { 'group:88300': 'sess-88300' } }),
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
        ensureSession: async () => 'sess-88300',
        enqueueForRetry: () => {},
        getSocialV2State: () => activeState,
        extractContextQueryV2: (s) => s.unread[0]?.plain || '',
        buildWakePromptV2: () => '【目标会话】group:88300\n\n',
        buildWakeSnapshotV2: () => ({ readThroughSeq: 1, partial: false, messages: activeState.unread, recent: activeState.recentMessages }),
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

      const tDeliverCasual = performance.now();
      await queue.deliverPromptNow('group:88300', '', { wakeReason: 'atMention:1' });
      const deliverCasualMs = performance.now() - tDeliverCasual;
      assert.equal(embedCalls, 0, 'deliverPromptNow must skip 140ms remote embedding on short casual chat');
      assert.ok(deliverCasualMs < 60, `Expected fast pre-dispatch <60ms without HTTP embed, got ${deliverCasualMs.toFixed(1)}ms`);

      // Recall cue ("还记得...") MUST invoke remote embedding
      activeState = makeWakeState('你还记得我上次说的忌口吗？');
      convMap.set('group:88300', activeState);
      await queue.deliverPromptNow('group:88300', '', { wakeReason: 'atMention:1' });
      assert.equal(embedCalls, 1, 'Recall cue query must invoke remote vector embedding');
    } finally {
      store.close();
    }
  });

  await test('6. [提速 3] 外部 API 意图感知按需挂载 Tools（闲聊 0 工具直发）+ 防抖期 TLS Keep-Alive 预连接与 45s 冷却', async () => {
    const casualPrompt = '【目标会话】group:88400\n【本次消息快照】{"readThroughSeq":5,"messages":[{"sender":"阿良","text":"早安呀小猫～"}]}';
    const casualIntent = sniffExternalToolIntents(casualPrompt, { hasBridgeSessionAuth: true });
    assert.equal(casualIntent.hasAnyIntent, false);
    assert.equal(casualIntent.matchedTools.size, 0);

    const timeAndStickerPrompt = '【目标会话】group:88400\n【本次消息快照】{"readThroughSeq":6,"messages":[{"sender":"阿良","text":"现在几点啦？发个表情包看看"}]}';
    const richIntent = sniffExternalToolIntents(timeAndStickerPrompt, { hasBridgeSessionAuth: true });
    assert.equal(richIntent.hasAnyIntent, true);
    assert.deepEqual(
      [...richIntent.matchedTools].sort(),
      ['get_current_time', 'qq_list_stickers', 'qq_send_sticker'],
    );

    const capturedBodies = [];
    await executeExternalChatTurn({
      provider: 'openai-compat',
      extCfg: {
        openaiBaseUrl: `${PROTO_SEC}oai-slim.invalid`,
        openaiApiKey: 'k-oai-1',
        openaiModel: 'deepseek-chat',
      },
      conversationStore: new ExternalConversationStore(),
      sessionKey: 'group:88400',
      boundToken: 'tok-88400',
      promptText: casualPrompt,
      fetchImpl: async (_url, init = {}) => {
        capturedBodies.push(JSON.parse(String(init.body || '{}')));
        return makeSseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: '<cat-reply seq="5">早安喵～</cat-reply>' } }] })}\n\n`,
          'data: [DONE]\n\n',
        ]);
      },
    });
    assert.equal(capturedBodies.length, 1);
    assert.equal(capturedBodies[0].tools, undefined, 'Casual V2 chat with 0 tool intent must mount 0 tools');

    await executeExternalChatTurn({
      provider: 'openai-compat',
      extCfg: {
        openaiBaseUrl: `${PROTO_SEC}oai-slim.invalid`,
        openaiApiKey: 'k-oai-1',
        openaiModel: 'deepseek-chat',
      },
      conversationStore: new ExternalConversationStore(),
      sessionKey: 'group:88400',
      boundToken: 'tok-88400',
      promptText: '【目标会话】group:88400\n【本次消息快照】{"readThroughSeq":7}\n现在几点了？',
      fetchImpl: async (_url, init = {}) => {
        const b = JSON.parse(String(init.body || '{}'));
        capturedBodies.push(b);
        return makeSseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: '<cat-reply seq="7">中午12点喵～</cat-reply>' } }] })}\n\n`,
          'data: [DONE]\n\n',
        ]);
      },
    });
    assert.deepEqual(
      capturedBodies[1].tools.map((t) => t.function.name),
      ['get_current_time'],
      'Time query must mount ONLY get_current_time instead of all 8 tools',
    );

    // TLS Keep-Alive prewarm + 45s cooldown + AgyApiClient debounce wiring
    let probeHits = 0;
    const prewarmFetch = async (url) => {
      probeHits += 1;
      assert.ok(String(url).endsWith('/v1/models'));
      return makeJsonResponse({ data: [{ id: 'deepseek-chat' }] });
    };
    const extCfg = {
      openaiBaseUrl: `${PROTO_SEC}prewarm-host.invalid`,
      openaiApiKey: 'k-oai-1',
      openaiModel: 'deepseek-chat',
    };
    const pw1 = await prewarmExternalChatConnection(extCfg, 'openai-compat', {
      fetchImpl: prewarmFetch,
      nowMs: 1_000_000,
    });
    assert.equal(pw1.prewarmed, true);
    assert.equal(probeHits, 1);

    const pw2 = await prewarmExternalChatConnection(extCfg, 'openai-compat', {
      fetchImpl: prewarmFetch,
      nowMs: 1_010_000,
    });
    assert.equal(pw2.prewarmed, false);
    assert.equal(pw2.cached, true);
    assert.equal(probeHits, 1, '45s origin cooldown must deduplicate repeated debounce prewarms');

    let clientProbeHits = 0;
    const extClient = new AgyApiClient({
      workspaceDir: path.join(ROOT, 'cat-workspace'),
      stateFile: path.join(tmpDir, 'ext-prewarm-sessions.json'),
      backendMode: 'openai-compat',
      externalApi: {
        openaiBaseUrl: `${PROTO_SEC}client-prewarm.invalid`,
        openaiApiKey: 'k-oai-1',
        openaiModel: 'deepseek-chat',
      },
      fetchImpl: async () => {
        clientProbeHits += 1;
        return makeJsonResponse({ data: [] });
      },
      log: () => {},
    });
    await extClient.sessions.create({ sessionId: 'sess-ext-pw' });
    const pwInfo = extClient.prewarmSessionForUpcomingTurn('sess-ext-pw', { reason: 'debounce_prewarm' });
    assert.equal(pwInfo.prewarmed, true);
    assert.equal(pwInfo.kind, 'external_tls_keepalive');
    await pwInfo.prewarmPromise;
    assert.equal(clientProbeHits, 1);
  });

  await test('7. [提速 4] client-ls 首泡黄金窗口 35ms 微步长冲刺捕获首句 + 跨首泡后自动退避省开销', async () => {
    const lsHome = path.join(tmpDir, 'ls-sprint-home');
    fs.mkdirSync(lsHome, { recursive: true });
    let sentAt = 0;
    const trajProbeTimes = [];
    let firstBubbleCapturedMs = 0;

    const res = await executeClientLsTurn({
      homeDir: lsHome,
      stateDir: '',
      conversationId: 'conv-micro-sprint',
      sessionKey: 'qq:group:88500',
      endpointOverride: { address: '127.0.0.1:57701' },
      guidedWake: true,
      promptText: '在干嘛呢？',
      fetchImpl: async (url) => {
        const method = String(url).split('/').pop();
        if (method === 'SendUserCascadeMessage') {
          sentAt = Date.now();
          return { ok: true, status: 200, text: async () => '{}' };
        }
        if (method === 'GetConversation') {
          const isRunning = sentAt > 0 && (Date.now() - sentAt) < 160;
          if (isRunning) await sleep(170);
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ state: { runState: isRunning ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' } }),
          };
        }
        if (method === 'GetCascadeTrajectory') {
          if (!sentAt) {
            return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'IDLE', trajectory: { steps: [] } }) };
          }
          const elapsed = Date.now() - sentAt;
          trajProbeTimes.push(elapsed);
          const steps = [{ type: 'CORTEX_STEP_TYPE_USER_INPUT' }];
          if (elapsed >= 28 && elapsed < 150) {
            steps.push({
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'GENERATING',
              plannerResponse: { response: '<cat-reply seq="1">在晒太阳喵～||顺便伸个懒腰' },
            });
          } else if (elapsed >= 150) {
            steps.push({
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'DONE',
              plannerResponse: { response: '<cat-reply seq="1">在晒太阳喵～||顺便伸个懒腰</cat-reply>' },
            });
          }
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ status: elapsed >= 150 ? 'IDLE' : 'RUNNING', trajectory: { steps } }),
          };
        }
        return { ok: true, status: 200, text: async () => '{}' };
      },
      onTextDelta: (_delta, _step, full) => {
        if (!firstBubbleCapturedMs) {
          const parsed = extractStreamableFastReplyPrefix(full, { guidedWake: true, allowSentenceSplit: true });
          if (parsed.completedBubbles.length > 0) {
            firstBubbleCapturedMs = Date.now() - sentAt;
          }
        }
      },
      log: () => {},
    });

    assert.ok(firstBubbleCapturedMs > 0 && firstBubbleCapturedMs < 62, `35ms micro-sprint must capture 28ms reply before legacy 65ms tick (captured at ${firstBubbleCapturedMs}ms, probes=${JSON.stringify(trajProbeTimes)})`);
    assert.equal(res.response, '<cat-reply seq="1">在晒太阳喵～||顺便伸个懒腰</cat-reply>');
  });

  await test('8. [提速 5] guidedWake 流式首句轻切分（6+4 阈值与波浪号～/~收束抢发）且保留非引导默认 8+6 护栏', async () => {
    const partialGuided = '<cat-reply seq="12">在呢在呢喵～！今天想吃';
    const guidedCut = extractStreamableFastReplyPrefix(partialGuided, {
      guidedWake: true,
      allowSentenceSplit: true,
    });
    assert.deepEqual(guidedCut.completedBubbles, ['在呢在呢喵～！']);
    assert.equal(guidedCut.splitMode, 'sentence');

    const waveOnlyGuided = '<cat-reply seq="12">早安呀主人～今天天气';
    const waveCut = extractStreamableFastReplyPrefix(waveOnlyGuided, {
      guidedWake: true,
      allowSentenceSplit: true,
    });
    assert.deepEqual(waveCut.completedBubbles, ['早安呀主人～']);

    // Non-guided default keeps conservative 8+6 threshold so short prefixes do not split prematurely
    const unguidedCut = extractStreamableFastReplyPrefix(waveOnlyGuided, {
      guidedWake: false,
      allowSentenceSplit: true,
    });
    assert.deepEqual(unguidedCut.completedBubbles, []);
  });

  console.log(`\nAll ${passed} v3.5.0-beta.86 Round-3 runtime stability & latency tests passed!`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
