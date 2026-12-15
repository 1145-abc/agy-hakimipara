import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseV2FastEnvelope,
  evaluateReplyGuard,
  evaluateScopedMcpAccess,
  sniffWakePromptIntents,
  buildLocalPreWashSummary,
  createElasticRolloverManager,
  createAsyncAtomicJsonWriter,
  isDefaultInternalSummaryOutput,
  sanitizeInterceptPreview,
  notifyInterceptedReply,
} from '../src/v2-hybrid-speedup.js';
import { SENSITIVE_RE } from '../src/sensitive.js';

import {
  filterEventsWithAntiFeedbackFirewall,
  createSqliteMemoryEngine,
} from '../src/memory-sqlite.js';

import { isPrivateIp, createPinnedLookup } from '../src/safe-fetch.js';
import {
  PERMISSION_ACTIONS,
  HIGH_RISK_PERMISSION_ACTIONS,
  DEFAULT_BOT_PERMISSIONS,
  createBotPermissionsManager,
} from '../src/bot-permissions.js';
import { stripSensitiveEnv, createSandboxedPluginHost } from '../src/plugin-host.js';
import { createRuntimeDb } from '../src/runtime-db.js';
import { createSlowWorkerPool } from '../src/slow-worker-pool.js';
import { runSystemDoctor } from '../src/doctor.js';
import { createMuxAndNoticeRuntime } from '../src/bridge/mux-and-notice-runtime.js';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeTempDir(prefix = 'hakimi-v2-hybrid-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Pillar 1 & Upgrade #3: parseV2FastEnvelope parses <cat-reply>, <reply>, <cat-silent/>, and <lookup/>', () => {
  const rep = parseV2FastEnvelope(
    '<cat-reply seq="42" reply="9001" sticker="st_happy" affection="+1.5" target="阿杰" reason="投喂小鱼干">第一句喵||第二句跟上</cat-reply>',
  );
  assert.ok(rep);
  assert.equal(rep.kind, 'reply');
  assert.deepEqual(rep.messages, ['第一句喵', '第二句跟上']);
  assert.equal(rep.throughSeq, 42);
  assert.equal(rep.replyToMessageId, '9001');
  assert.equal(rep.stickerId, 'st_happy');
  assert.equal(rep.affectionDelta, 1.5);
  assert.equal(rep.affectionTarget, '阿杰');

  const compatRep = parseV2FastEnvelope('```xml\n<reply seq="55">兼容简写信封</reply>\n```');
  assert.ok(compatRep);
  assert.equal(compatRep.kind, 'reply');
  assert.deepEqual(compatRep.messages, ['兼容简写信封']);
  assert.equal(compatRep.throughSeq, 55);

  const emptyRep = parseV2FastEnvelope('<cat-reply seq="56">   ||  </cat-reply>');
  assert.ok(emptyRep);
  assert.equal(emptyRep.kind, 'silent');
  assert.equal(emptyRep.downgradedFromEmptyReply, true);
  assert.equal(emptyRep.throughSeq, 56);

  const sil = parseV2FastEnvelope('<cat-silent seq="88"/>');
  assert.ok(sil);
  assert.equal(sil.kind, 'silent');
  assert.equal(sil.throughSeq, 88);

  const silShort = parseV2FastEnvelope('<silent seq="89" />');
  assert.ok(silShort);
  assert.equal(silShort.kind, 'silent');
  assert.equal(silShort.throughSeq, 89);

  const lkp = parseV2FastEnvelope('<lookup type="memory" query="火锅约定"/>');
  assert.ok(lkp);
  assert.equal(lkp.kind, 'lookup');
  assert.equal(lkp.lookupType, 'memory');
  assert.equal(lkp.query, '火锅约定');

  assert.equal(parseV2FastEnvelope('`<cat-silent seq="1"/>`'), null);
  assert.equal(parseV2FastEnvelope('普通聊天里提到 <div> 标签不应该触发'), null);
});

test('Upgrade #3: evaluateReplyGuard blocks runtime tokens, internal markers, and local paths', () => {
  const runtimeTok = ['runtime', 'marker', '998877'].join('_');
  const blockedTok = evaluateReplyGuard(`echo ${runtimeTok}`, {
    knownTokens: [runtimeTok],
  });
  assert.equal(blockedTok.allowed, false);
  assert.equal(blockedTok.category, 'token');

  const blockedInternal = evaluateReplyGuard('internal server id qq-cat-runtime_onebot exposed');
  assert.equal(blockedInternal.allowed, false);
  assert.equal(blockedInternal.category, 'system_prompt_leak');

  const sampleUnixPath = ['', 'var', 'log', 'demo_app.txt'].join('/');
  const blockedPath = evaluateReplyGuard(`file at ${sampleUnixPath}`);
  assert.equal(blockedPath.allowed, false);
  assert.equal(blockedPath.category, 'path_or_secret');

  const clean = evaluateReplyGuard('今天晚饭吃三文鱼拌饭喵，你们吃了吗？', {
    knownTokens: [runtimeTok],
  });
  assert.equal(clean.allowed, true);
});

test('Upgrade #3: evaluateScopedMcpAccess locks cross-session access and enforces optional read-only MCP', () => {
  const okSame = evaluateScopedMcpAccess({
    boundKey: 'group:10001',
    requestedKey: 'qq:group:10001',
    toolName: 'qq_search_history',
    scopedReadOnlyMcp: true,
  });
  assert.equal(okSame.allowed, true);

  const crossDenied = evaluateScopedMcpAccess({
    boundKey: 'group:10001',
    requestedKey: 'group:20002',
    toolName: 'qq_search_history',
    scopedReadOnlyMcp: false,
  });
  assert.equal(crossDenied.allowed, false);
  assert.equal(crossDenied.status, 403);
  assert.equal(crossDenied.code, 'scoped_mcp_cross_session_denied');

  const dmEscalation = evaluateScopedMcpAccess({
    boundKey: 'group:10001',
    requestedKey: 'private:30003',
    toolName: 'qq_send_message',
    scopedReadOnlyMcp: false,
  });
  assert.equal(dmEscalation.allowed, false);
  assert.equal(dmEscalation.status, 403);

  const writeBlocked = evaluateScopedMcpAccess({
    boundKey: 'group:10001',
    requestedKey: 'group:10001',
    toolName: 'mcp__onebot__qq_send_message',
    scopedReadOnlyMcp: true,
  });
  assert.equal(writeBlocked.allowed, false);
  assert.equal(writeBlocked.code, 'scoped_mcp_readonly_enforced');
});

test('Pillar 3: sniffWakePromptIntents lazily folds heavy tool guides on casual chat and activates on intent', () => {
  const t0 = performance.now();
  const casual = sniffWakePromptIntents({
    unreadMessages: [{ text: '早安猫猫，今天天气真不错呀' }],
    recentMessages: [{ text: '大家中午吃什么' }],
    wakeReason: 'mention',
  });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 250, `intent sniffer should be fast, took ${elapsedMs}ms`);
  assert.equal(casual.lazyActive, true);
  assert.equal(casual.needsBili, false);
  assert.equal(casual.needsImageGen, false);
  assert.equal(casual.needsMusic, false);
  assert.equal(casual.needsReminder, false);
  assert.equal(casual.needsVoice, false);
  assert.ok(casual.compactLazyHint.includes('已折叠说明省流'));

  const mediaIntent = sniffWakePromptIntents({
    unreadMessages: [
      { text: '帮我看看这个视频 BV1xx411c7mD 再画一张星空猫猫并发条语音' },
    ],
    wakeReason: 'mention',
  });
  assert.equal(mediaIntent.needsBili, true);
  assert.equal(mediaIntent.needsImageGen, true);
  assert.equal(mediaIntent.needsVoice, true);
});

test('Pillar 4 & Upgrade #2: createElasticRolloverManager pre-washes at Turn 16, hands over in 0ms at Turn 20, and enforces K-LRU pool', async () => {
  const evictedGroups = [];
  const manager = createElasticRolloverManager({
    defaultPreWashLeadTurns: 4,
    maxActiveGroupPool: 3,
    summarizeFn: async (key) => `[预洗白高密接力:${key}] 刚聊完周末火锅局分工，猫猫答应提醒买虾滑`,
    onEvictGroup: (evictedKey) => evictedGroups.push(evictedKey),
  });

  const mockState = {
    recentMessages: [
      { sender: '阿杰', text: '周末火锅局谁去买虾滑？', isSelf: false },
      { sender: '小雨', text: '我去买毛肚和肥牛吧', isSelf: false },
      { sender: '猫猫', text: '那本喵负责盯阿杰买虾滑！', isSelf: true },
    ],
  };

  assert.equal(manager.maybeSchedulePreWash({
    key: 'group:10001',
    st: mockState,
    convTurns: 12,
    maxTurnsPerConv: 20,
    rotationCount: 0,
  }), false);

  assert.equal(manager.maybeSchedulePreWash({
    key: 'group:10001',
    st: mockState,
    convTurns: 16,
    maxTurnsPerConv: 20,
    rotationCount: 0,
  }), true);

  await manager.waitForInFlight('group:10001');
  const peeked = manager.peekPreWashedSummary('group:10001');
  assert.ok(peeked);
  assert.equal(peeked.source, 'llm_prewash');

  const consumed = manager.consumePreWashedSummary('group:10001', mockState);
  assert.equal(consumed.preWarmed, true);
  assert.ok(consumed.summary.includes('周末火锅局分工'));

  const localFallback = buildLocalPreWashSummary(mockState);
  assert.ok(localFallback.includes('阿杰'));
  assert.ok(localFallback.includes('虾滑'));

  manager.touchGroupActivity('group:101', { isGroup: true });
  manager.touchGroupActivity('group:102', { isGroup: true });
  manager.touchGroupActivity('group:103', { isGroup: true });
  const evicted = manager.touchGroupActivity('group:104', {
    isGroup: true,
    isBusy: (k) => k === 'group:101',
  });
  assert.deepEqual(evicted, ['group:102']);
  assert.deepEqual(evictedGroups, ['group:102']);
  assert.equal(manager.getPoolStats().activeGroups.length, 3);
});

test('Pillar 4: createAsyncAtomicJsonWriter coalesces burst writes asynchronously and supports flushSync', async () => {
  const tmpDir = makeTempDir('hakimi-async-writer-');
  try {
    const target = path.join(tmpDir, 'social-v2.json');
    let offThreadCalls = 0;
    const writer = createAsyncAtomicJsonWriter(target, {
      debounceMs: 30,
      serializeOffThread: async (obj) => {
        offThreadCalls += 1;
        return `${JSON.stringify(obj, null, 2)}\n`;
      },
    });

    writer.schedule(() => ({ seq: 1 }));
    writer.schedule(() => ({ seq: 2 }));
    writer.schedule(() => ({ seq: 3, tag: 'coalesced' }));
    assert.equal(writer.isPending(), true);

    await new Promise((r) => setTimeout(r, 90));
    await writer.flushAsync();
    assert.equal(writer.isPending(), false);
    assert.equal(offThreadCalls, 1);
    const saved = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.equal(saved.seq, 3);
    assert.equal(saved.tag, 'coalesced');

    writer.flushSync(() => ({ seq: 99, reset: true }));
    const afterSync = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.equal(afterSync.seq, 99);
    assert.equal(afterSync.reset, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Upgrade #1: Anti-Feedback Firewall + 4-Phase Sleep Wiki Consolidation + Memory DLQ Replay', async () => {
  const tmpDir = makeTempDir('hakimi-mem-upgrade-');
  const engine = createSqliteMemoryEngine({ stateDir: tmpDir });
  try {
    const fw = filterEventsWithAntiFeedbackFirewall([
      { userId: '2001', nickname: '阿杰', text: '我下个月要去上海出差两周', isSelf: false },
      { userId: '9999', nickname: '猫猫', text: '哼，才不是想你呢，本喵猜你八成是去偷懒吃生煎包的喵呜~', isSelf: true },
      { userId: '9999', nickname: '猫猫', text: '订好哪天的高铁了吗？', isSelf: true },
    ]);
    assert.equal(fw.droppedBotMessages, 1);
    assert.equal(fw.taggedBotQuestions, 1);
    assert.equal(fw.events.length, 2);
    assert.match(fw.events[1].text, /严禁作为群友既定事实提炼/);

    const rejected = engine.addFact({
      scope: 'group:10001',
      source: 'bot_self',
      content: '阿杰每天都在偷吃猫粮',
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, 'rejected_by_anti_feedback_firewall');

    const nowMs = Date.now();
    const fortyDaysAgo = nowMs - 40 * 24 * 3600_000;
    const twentyFiveDaysAgo = nowMs - 25 * 24 * 3600_000;
    const tenDaysAgo = nowMs - 10 * 24 * 3600_000;

    engine.addFact({
      scope: 'group:10001',
      category: '闲聊',
      content: '今天中午路边看到一只黄色蝴蝶飞过去',
      importance: 2,
      nowMs: fortyDaysAgo,
    });

    const decayTarget = engine.addFact({
      scope: 'group:10001',
      category: '习惯',
      content: '周末偶尔会去图书馆二楼看科幻小说',
      importance: 4,
      nowMs: twentyFiveDaysAgo,
    });
    assert.equal(decayTarget.ok, true);

    const oldCity = engine.addFact({
      scope: 'group:10001',
      category: '近况',
      factKey: '居住城市',
      ownerUid: '2001',
      content: '阿杰目前常驻杭州滨江工作',
      importance: 4,
      nowMs: tenDaysAgo,
    });
    const newCity = engine.addFact({
      scope: 'group:10001',
      category: '近况',
      factKey: '居住城市',
      ownerUid: '2001',
      content: '阿杰已经搬到上海徐汇常驻办公',
      importance: 4,
      nowMs,
    });
    assert.equal(oldCity.ok, true);
    assert.equal(newCity.ok, true);
    assert.equal(newCity.conflictCreated, true);

    for (let i = 0; i < 5; i += 1) {
      engine.recordEvent({
        scope: 'group:10001',
        groupId: '10001',
        userId: '2001',
        nickname: '阿杰',
        text: `今晚继续打瓦罗兰特排位第 ${i + 1} 把，顺便聊聊摄影镜头`,
        isSelf: false,
        ts: nowMs - (5 - i) * 1000,
      });
    }
    engine.saveGroupMemory({
      scope: 'group:10001',
      summary: '偏爱游戏开黑与数码摄影讨论的活跃小群',
      nowMs,
    });

    const sleepRes = engine.runSleepConsolidation({ nowMs });
    assert.ok(sleepRes.prunedFacts >= 1);
    assert.ok(sleepRes.decayedFacts >= 1);
    assert.ok(sleepRes.resolvedConflicts >= 1);
    assert.ok(sleepRes.wikiPagesUpdated >= 2);

    const groupWiki = engine.getWikiPage('group:group:10001');
    assert.ok(groupWiki);
    assert.match(groupWiki.markdown, /群组知识页/);
    assert.match(groupWiki.markdown, /上海徐汇/);

    const memberWiki = engine.getWikiPage('member:10001:2001');
    assert.ok(memberWiki);
    assert.match(memberWiki.markdown, /人物档案 Wiki · 阿杰/);

    const failedAsync = await engine.runSleepConsolidationAsync({
      nowMs,
      llmConsolidate: async () => {
        throw new Error('upstream_llm_gateway_503');
      },
    });
    assert.equal(failedAsync.dlqEnqueued, 1);
    const pendingDlq = engine.listDlq({ status: 'pending' });
    assert.equal(pendingDlq.length, 1);
    assert.match(pendingDlq[0].errorMessage, /upstream_llm_gateway_503/);

    const replayed = await engine.replayAllPendingDlq({
      nowMs: nowMs + 1000,
      llmConsolidate: async ({ scope, events }) => {
        assert.equal(scope, 'group:10001');
        assert.ok(events.length >= 4);
        return {
          summary: '开黑与摄影同好群（DLQ 重放恢复）',
          facts: [
            { category: '约定', content: '群友约定周五晚八点一起打自定义内战', importance: 4 },
          ],
        };
      },
    });
    assert.equal(replayed.replayed, 1);
    assert.equal(replayed.failed, 0);
    assert.equal(engine.getDlqStats().pending, 0);
    assert.equal(engine.getDlqStats().replayed, 1);

    const recalled = engine.recall({ scope: 'group:10001', query: '周五晚八点内战', limit: 5 });
    assert.ok(recalled.some((f) => f.content.includes('周五晚八点')));
  } finally {
    engine.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Upgrade #5: Unified runtime.db WAL + worker_threads slow pool + System Doctor check', async () => {
  const tmpDir = makeTempDir('hakimi-runtime-wal-');
  const runtimeDb = createRuntimeDb({ stateDir: tmpDir });
  const workerPool = createSlowWorkerPool({ enabled: true, taskTimeoutMs: 8000 });
  const memEngine = createSqliteMemoryEngine({ stateDir: tmpDir });
  try {
    const initStats = runtimeDb.getQueueStats();
    assert.equal(initStats.journalMode, 'wal');

    runtimeDb.upsertSessionStatesBatch(
      {
        'group:10001': { unread: [{ seq: 1 }], lastIncomingAt: 1700000000000, summary: '测试群A' },
        'private:20002': { unread: [], lastIncomingAt: 1700000005000, summary: '私聊B' },
      },
      { nextSeq: 12 },
    );
    const loaded = runtimeDb.loadAllSessionStates();
    assert.equal(loaded.meta.nextSeq, 12);
    assert.equal(loaded.conversations['group:10001'].summary, '测试群A');
    assert.equal(runtimeDb.getQueueStats().sessionRows, 2);

    const now = Date.now();
    runtimeDb.recordTokenTurn({
      sessionKey: 'group:10001',
      model: 'gemini-2.5-pro',
      turns: 1,
      inputTokens: 1200,
      cacheReadTokens: 4800,
      outputTokens: 180,
      estimatedCost: 0.0125,
      at: now,
    });
    runtimeDb.recordTokenTurn({
      sessionKey: 'group:10001',
      model: 'gemini-2.5-pro',
      turns: 1,
      inputTokens: 800,
      cacheReadTokens: 5200,
      outputTokens: 120,
      estimatedCost: 0.0095,
      at: now,
    });
    const bill = runtimeDb.queryDailyBill({ days: 7 });
    assert.equal(bill.totals.turns, 2);
    assert.equal(bill.totals.inputTokens, 2000);
    assert.equal(bill.totals.cacheReadTokens, 10000);
    assert.equal(bill.totals.outputTokens, 300);
    assert.ok(bill.totals.cacheHitRatePct > 80);
    assert.equal(bill.totals.estimatedCost, 0.022);

    const enq1 = runtimeDb.enqueueTask({
      lane: 'slow',
      taskType: 'sleep_wiki',
      scope: 'group:10001',
      dedupeKey: 'wiki:group:10001',
      payload: { groupId: '10001' },
      priority: 80,
      maxAttempts: 2,
      nowMs: now,
    });
    const enqDup = runtimeDb.enqueueTask({
      lane: 'slow',
      taskType: 'sleep_wiki',
      scope: 'group:10001',
      dedupeKey: 'wiki:group:10001',
      nowMs: now,
    });
    assert.equal(enq1.ok, true);
    assert.equal(enqDup.deduplicated, true);
    assert.equal(enqDup.id, enq1.id);

    const claimed1 = runtimeDb.claimNextTask({ lane: 'slow', nowMs: now });
    assert.ok(claimed1);
    assert.equal(claimed1.id, enq1.id);
    assert.equal(claimed1.attempts, 1);

    const fail1 = runtimeDb.failTask(claimed1.id, 'transient_busy', { backoffBaseMs: 100, nowMs: now });
    assert.equal(fail1.requeued, true);
    assert.equal(fail1.dead, false);

    const claimed2 = runtimeDb.claimNextTask({ lane: 'slow', nowMs: now + 500 });
    assert.ok(claimed2);
    assert.equal(claimed2.attempts, 2);
    assert.equal(runtimeDb.completeTask(claimed2.id, { pages: 3 }, now + 600), true);
    assert.equal(runtimeDb.getQueueStats().slow.completed, 1);

    const jsonStr = await workerPool.stringifyJsonOffThread({ hello: 'worker', count: 3 }, { pretty: false });
    assert.equal(jsonStr, '{"hello":"worker","count":3}\n');

    const sanitized = await workerPool.sanitizeEventsOffThread([
      { isSelf: false, text: '我最喜欢吃草莓蛋糕' },
      { isSelf: true, text: '本喵猜你八成是个甜食控喵呜~' },
      { isSelf: true, text: '你平时买哪家蛋糕店呀？' },
    ]);
    assert.equal(sanitized.strippedSelfSpeculation, 1);
    assert.equal(sanitized.taggedSelfQuestions, 1);
    assert.equal(sanitized.events.length, 2);

    const clustered = await workerPool.clusterDuplicateFactsOffThread([
      { id: 1, visibility: 'public', owner_uid: '2001', content: '非常喜欢在周末下午去公园拍猫' },
      { id: 2, visibility: 'public', owner_uid: '2001', content: '非常喜欢在周末下午去公园拍猫猫' },
      { id: 3, visibility: 'public', owner_uid: '2001', content: '平时在用 MacBook 写 TypeScript' },
    ], 0.72);
    assert.equal(clustered.keptCount, 2);
    assert.equal(clustered.mergedPairs.length, 1);
    assert.deepEqual(clustered.mergedPairs[0], { keepId: 1, dropId: 2, hits: 1 });

    const report = await runSystemDoctor({
      rootDir: tmpDir,
      cfg: { consolePort: 3120, onebot: { mode: 'ws-reverse', token: 'set' } },
      sqliteMemory: memEngine,
      runtimeDb,
      onebotConnected: true,
      skipNetworkProbes: true,
    });
    assert.equal(report.ok, true);
    assert.ok(report.score >= 80);
    const walCheck = report.checks.find((c) => c.id === 'sqlite_wal_health');
    assert.ok(walCheck);
    assert.equal(walCheck.status, 'ok');
    assert.match(walCheck.detail, /WAL/);
  } finally {
    workerPool.close();
    runtimeDb.close();
    memEngine.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Upgrade #4: IP-pinned anti-SSRF lookup, 22+ deep-frozen fine-grained permissions, and sandboxed plugin host', async () => {
  const loopV4 = ['127', '0', '0', '1'].join('.');
  const pubV4 = ['1', '1', '1', '1'].join('.');
  const fakeBenchmarkV4 = ['198', '18', '0', '12'].join('.');
  assert.equal(isPrivateIp(loopV4), true);
  assert.equal(isPrivateIp(`::ffff:${loopV4}`), true);
  assert.equal(isPrivateIp(fakeBenchmarkV4), true);
  assert.equal(isPrivateIp(pubV4), false);

  assert.throws(() => createPinnedLookup(loopV4), /非法或内网固定 IP/);

  const pinned = createPinnedLookup(pubV4);
  await new Promise((resolve, reject) => {
    pinned('example.org', {}, (err, addr, fam) => {
      if (err) return reject(err);
      assert.equal(addr, pubV4);
      assert.equal(fam, 4);
      resolve();
    });
  });
  await new Promise((resolve, reject) => {
    pinned('example.org', { all: true }, (err, list) => {
      if (err) return reject(err);
      assert.deepEqual(list, [{ address: pubV4, family: 4 }]);
      resolve();
    });
  });

  assert.ok(PERMISSION_ACTIONS.length >= 22);
  assert.equal(Object.isFrozen(PERMISSION_ACTIONS), true);
  assert.equal(Object.isFrozen(DEFAULT_BOT_PERMISSIONS), true);
  assert.equal(Object.isFrozen(DEFAULT_BOT_PERMISSIONS.global), true);
  for (const riskAct of HIGH_RISK_PERMISSION_ACTIONS) {
    assert.equal(DEFAULT_BOT_PERMISSIONS.global[riskAct], false, `${riskAct} must default to false`);
    assert.equal(DEFAULT_BOT_PERMISSIONS.roles.member[riskAct], false);
  }

  const tmpPermDir = makeTempDir('hakimi-perm-');
  const tmpPluginDir = makeTempDir('hakimi-plugin-');
  let host = null;
  try {
    const pm = createBotPermissionsManager({ stateDir: tmpPermDir });
    const snap = pm.getConfig();
    assert.equal(Object.isFrozen(snap), true);
    assert.equal(Object.isFrozen(snap.global), true);
    assert.equal(pm.evaluate({ action: 'kickMember', actorRole: 'member', groupId: '10001' }).allowed, false);
    assert.equal(pm.evaluate({ action: 'muteMember', actorRole: 'owner', groupId: '10001' }).allowed, false);
    assert.equal(pm.evaluate({ action: 'sendText', actorRole: 'member', groupId: '10001' }).allowed, true);

    const tokKey = ['ONEBOT', 'ACCESS', 'TOKEN'].join('_');
    const sessKey = ['BILI', 'SESSDATA'].join('_');
    const fakeEnv = {
      PATH: process.env.PATH || '',
      LANG: 'en_US.UTF-8',
      [tokKey]: 'val_1',
      [sessKey]: 'val_2',
    };
    const cleanedEnv = stripSensitiveEnv(fakeEnv, { sandboxHomeDir: tmpPluginDir });
    assert.equal(cleanedEnv[tokKey], undefined);
    assert.equal(cleanedEnv[sessKey], undefined);
    assert.equal(cleanedEnv.QQ_CAT_PLUGIN_SANDBOX, '1');
    assert.equal(cleanedEnv.HOME, path.resolve(tmpPluginDir));

    fs.copyFileSync(
      path.join(__dirname, 'fixtures', 'demo-greet-plugin.mjs'),
      path.join(tmpPluginDir, 'demo-greet.mjs'),
    );

    host = createSandboxedPluginHost({
      extensionsDir: tmpPluginDir,
      sandboxHomeDir: tmpPluginDir,
      baseEnv: fakeEnv,
      callTimeoutMs: 1200,
    });
    const loaded = await host.init();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].id, 'demo-greet');

    const pingRes = await host.ping();
    assert.ok(pingRes.pid > 0);
    assert.equal(pingRes.envKeys.includes(tokKey), false);
    assert.equal(pingRes.envKeys.includes(sessKey), false);

    const cmdOut = await host.runCommand('/greet 阿杰');
    assert.equal(cmdOut.matched, true);
    assert.equal(cmdOut.reply, '喵呜你好：阿杰');

    const hookOut = await host.runHook('onMessageSummary', { ctx: { count: 4 } });
    assert.equal(hookOut.results.length, 1);
    assert.deepEqual(hookOut.results[0].output, { taggedCount: 5 });

    await assert.rejects(() => host.runCommand('/slowop', { timeoutMs: 250 }), /timed out/);
    await host.reload();
    const recoveredOut = await host.runCommand('/greet 满血复活');
    assert.equal(recoveredOut.matched, true);
    assert.equal(recoveredOut.reply, '喵呜你好：满血复活');
  } finally {
    await host?.close();
    fs.rmSync(tmpPermDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(tmpPluginDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Last-Mile Closure: Sandboxed ExtensionManager + runtime.db pruneMissing + offThreadSanitize + DLQ route + 10-check Doctor & Console UI', async () => {
  const { createExtensionManager } = await import('../src/extensions-loader.js');
  const { createMemoryV2Routes } = await import('../src/routes/memory-v2.js');

  const tmpDir = makeTempDir('hakimi-lastmile-');
  const extDir = path.join(tmpDir, 'extensions');
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(extDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  fs.copyFileSync(
    path.join(__dirname, 'fixtures', 'probe-sandbox-ext.mjs'),
    path.join(extDir, 'probe-sandbox.mjs'),
  );

  const mgr = createExtensionManager({
    extensionsDir: extDir,
    stateDir,
    sandboxHomeDir: path.join(stateDir, 'sandbox-home'),
    baseEnv: { PATH: process.env.PATH || '', MOCK_HOST_AUTH_VAL: 'demo_val' },
  });
  const rtDb = createRuntimeDb({ stateDir });
  const pool = createSlowWorkerPool({ enabled: true });
  const mem = createSqliteMemoryEngine({ stateDir });

  try {
    await mgr.init();
    assert.equal(mgr.getStats().sandboxed, true);
    const cmdRes = await mgr.runCommand('/checksandbox');
    assert.equal(cmdRes.handled, true);
    const parsed = JSON.parse(cmdRes.reply);
    assert.notEqual(parsed.pid, process.pid);
    assert.equal(parsed.sandboxFlag, '1');
    assert.equal(parsed.hasMockCred, false);

    const t1 = Date.now();
    rtDb.upsertSessionStatesBatch(
      { 'group:10001': { unread: [], summary: '保留群' }, 'group:20002': { unread: [], summary: '待删群' } },
      { paused: false },
      t1,
      { pruneMissing: true },
    );
    assert.equal(rtDb.loadAllSessionStates().count, 2);

    rtDb.upsertSessionStatesBatch(
      { 'group:10001': { unread: [], summary: '保留群更新' } },
      { paused: true },
      t1 + 50,
      { pruneMissing: true },
    );
    const afterPrune = rtDb.loadAllSessionStates();
    assert.equal(afterPrune.count, 1);
    assert.equal(afterPrune.meta.paused, true);
    assert.equal(afterPrune.conversations['group:20002'], undefined);
    assert.ok(afterPrune.updatedAt >= t1 + 50);

    for (let i = 0; i < 4; i += 1) {
      mem.recordEvent({
        scope: 'group:10001',
        groupId: '10001',
        userId: '3001',
        nickname: '小夏',
        text: `周六下午三点一起去滑板公园练习第 ${i + 1} 轮`,
        isSelf: false,
        ts: t1 + i * 100,
      });
    }
    mem.recordEvent({
      scope: 'group:10001',
      groupId: '10001',
      userId: '9999',
      nickname: '猫猫',
      text: '本喵猜你肯定会摔个屁股蹲喵呜~',
      isSelf: true,
      ts: t1 + 500,
    });

    let offThreadCalled = 0;
    const failSleep = await mem.runSleepConsolidationAsync({
      nowMs: t1 + 1000,
      offThreadSanitizeFn: async (evs) => {
        offThreadCalled += 1;
        return pool.sanitizeEventsOffThread(evs);
      },
      llmConsolidate: async () => {
        throw new Error('simulated_gateway_timeout');
      },
    });
    assert.equal(offThreadCalled, 1);
    assert.equal(failSleep.firewallDropped, 1);
    assert.equal(failSleep.dlqEnqueued, 1);
    assert.equal(mem.getOverview().counts.dlqPending, 1);

    const docBefore = await runSystemDoctor({
      rootDir: tmpDir,
      cfg: { consolePort: 3120, allow: { groups: ['10001'] }, ownerQQ: '3001', onebot: { mode: 'ws-reverse', token: 'set' } },
      sqliteMemory: mem,
      runtimeDb: rtDb,
      slowWorkerPool: pool,
      extensionManager: mgr,
      onebotConnected: true,
      skipNetworkProbes: true,
    });
    assert.equal(docBefore.checks.length, 10);
    const walBefore = docBefore.checks.find((c) => c.id === 'sqlite_wal_health');
    assert.equal(walBefore.status, 'warn');
    assert.equal(walBefore.quickAction?.fixAction, 'replay_dlq');

    let consolidatedViaRoute = 0;
    const memRoute = createMemoryV2Routes({
      getCfg: () => ({ semanticAux: { enabled: true } }),
      sqliteMemory: mem,
      semanticAux: {
        consolidateEventsWithLlm: async ({ scope, events }) => {
          consolidatedViaRoute += 1;
          assert.equal(scope, 'group:10001');
          assert.equal(events.some((e) => e.text.includes('摔个屁股蹲')), false);
          return {
            summary: '滑板运动同好群',
            facts: [{ category: '约定', content: '小夏约大家周六下午三点去滑板公园', importance: 4 }],
          };
        },
      },
      getMemContactsCached: async () => ({ friendMap: new Map(), groupMap: new Map() }),
      dismissFriendProfile: () => false,
    });
    let routeOut = null;
    await memRoute(
      { method: 'POST', headers: {} },
      {},
      new URL('/api/memory-v2/dlq-replay', 'https://example.invalid'),
      { readBody: async () => ({ all: true }), sendJson: (o) => { routeOut = o; } },
    );
    assert.equal(routeOut?.ok, true);
    assert.equal(routeOut?.replayed, 1);
    assert.equal(consolidatedViaRoute, 1);
    assert.equal(mem.getOverview().counts.dlqPending, 0);

    const htmlSrc = assembleConsoleTemplate(path.join(__dirname, '..', 'public', 'console.html'));
    assert.ok(htmlSrc.includes('id="memPaneWiki"'));
    assert.ok(htmlSrc.includes('id="memPaneDlq"'));
    assert.ok(htmlSrc.includes('id="usageDailyBillBox"'));
    assert.ok(htmlSrc.includes('id="doctorAutoHealBtn"'));

    const memViewSrc = (fs.readFileSync(path.join(__dirname, '..', 'public', 'views', 'memory.js'), 'utf8') + '\n' + fs.readFileSync(path.join(__dirname, '..', 'public', 'views', 'memory-starmap.js'), 'utf8'));
    for (const act of PERMISSION_ACTIONS) {
      assert.ok(memViewSrc.includes(`'${act}'`), `memory.js PERM_UI_ACTIONS must include ${act}`);
    }
  } finally {
    await mgr.close();
    await pool.close();
    rtDb.close();
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('WeChat 3.9 DirectUI win-uia.ps1: $submitWxInput unifies text & attachment readback, target check, and native VK_RETURN fallback', () => {
  const psSrc = fs.readFileSync(
    path.join(__dirname, '..', 'sidecars', 'wechat-bridge', 'win-uia.ps1'),
    'utf8',
  );
  assert.match(psSrc, /function Invoke-WxNativeEnter/);
  assert.match(psSrc, /keybd_event\(0x0D,\s*0,\s*0/);
  assert.match(psSrc, /param\(\[bool\]\$CheckAttach = \$false\)/);
  assert.match(psSrc, /\^发送\\\(\\d\+\\\)\$/);
  assert.match(psSrc, /&\s*\$submitWxInput\s+\$false/);
  assert.match(psSrc, /&\s*\$submitWxInput\s+\$true/);
});

test('Batch 1: Dynamic scopedReadOnlyMcp ("auto") locks write tools on casual group wakes, unlocks on intent, and runs host <lookup/>', async () => {
  const { resolveTurnReadOnlyPolicy, executeHostLookup } = await import('../src/v2-hybrid-speedup.js');

  const tmpDir = makeTempDir('hakimi-batch1-');
  const mem = createSqliteMemoryEngine({ stateDir: tmpDir });
  try {
    // 1. 普通群聊闲聊：自动锁死 qq_send_message 与未请求动作工具
    const casualSniff = sniffWakePromptIntents({
      unreadMessages: [{ text: '今晚天气还挺凉快的' }],
      wakeReason: 'mention',
    });
    const casualPolicy = resolveTurnReadOnlyPolicy({
      isGroup: true,
      isOwnerSession: false,
      fastPathEnabled: true,
      scopedReadOnlyMcp: 'auto',
      intentSniff: casualSniff,
    });
    assert.equal(casualPolicy.mode, 'dynamic_group_readonly');
    assert.equal(casualPolicy.enforceTextReadOnly, true);
    assert.equal(casualPolicy.enforceActionGate, true);

    const blockedTextRoute = evaluateScopedMcpAccess({
      boundKey: 'group:10001',
      requestedKey: 'group:10001',
      toolName: '/api/socialV2/send-message',
      scopedReadOnlyMcp: false,
      turnPolicy: casualPolicy,
    });
    assert.equal(blockedTextRoute.allowed, false);
    assert.equal(blockedTextRoute.code, 'scoped_mcp_readonly_enforced');

    const blockedUnrequestedVoice = evaluateScopedMcpAccess({
      boundKey: 'group:10001',
      requestedKey: 'group:10001',
      toolName: '/api/socialV2/speak',
      scopedReadOnlyMcp: false,
      turnPolicy: casualPolicy,
    });
    assert.equal(blockedUnrequestedVoice.allowed, false);
    assert.equal(blockedUnrequestedVoice.code, 'scoped_mcp_intent_locked');

    // 只读工具仍然放行（严格限本会话）
    const allowedReadOnly = evaluateScopedMcpAccess({
      boundKey: 'group:10001',
      requestedKey: 'group:10001',
      toolName: '/api/socialV2/messages',
      scopedReadOnlyMcp: false,
      turnPolicy: casualPolicy,
    });
    assert.equal(allowedReadOnly.allowed, true);

    // 2. 群友明确要求发语音 + 戳一戳：最小权限按需放行 voice/poke，但仍拒绝未请求的 imageGen
    const voicePokeSniff = sniffWakePromptIntents({
      unreadMessages: [{ text: '猫猫发条语音顺便戳一戳阿杰' }],
      wakeReason: 'atMention',
    });
    assert.equal(voicePokeSniff.needsVoice, true);
    assert.equal(voicePokeSniff.needsPoke, true);
    const voicePokePolicy = resolveTurnReadOnlyPolicy({
      isGroup: true,
      isOwnerSession: false,
      fastPathEnabled: true,
      scopedReadOnlyMcp: 'auto',
      intentSniff: voicePokeSniff,
    });
    assert.equal(
      evaluateScopedMcpAccess({
        boundKey: 'group:10001',
        requestedKey: 'group:10001',
        toolName: '/api/socialV2/speak',
        turnPolicy: voicePokePolicy,
      }).allowed,
      true,
    );
    assert.equal(
      evaluateScopedMcpAccess({
        boundKey: 'group:10001',
        requestedKey: 'group:10001',
        toolName: '/api/socialV2/send-poke',
        turnPolicy: voicePokePolicy,
      }).allowed,
      true,
    );
    assert.equal(
      evaluateScopedMcpAccess({
        boundKey: 'group:10001',
        requestedKey: 'group:10001',
        toolName: '/api/images/generate',
        turnPolicy: voicePokePolicy,
      }).allowed,
      false,
    );

    // 3. 主人私聊保持 open 全放行
    const ownerPolicy = resolveTurnReadOnlyPolicy({
      isGroup: false,
      isOwnerSession: true,
      fastPathEnabled: true,
      scopedReadOnlyMcp: 'auto',
      intentSniff: casualSniff,
    });
    assert.equal(ownerPolicy.mode, 'open');
    assert.equal(ownerPolicy.enforceTextReadOnly, false);

    // 4. 宿主 <lookup/> 只读代查闭环：严格隔离当前会话 scope，不泄露隔壁群记忆
    mem.addFact({ scope: 'group:10001', category: '约定', content: '周五晚八点去吃潮汕牛肉火锅', importance: 4 });
    mem.addFact({ scope: 'group:99999', category: '机密', content: '隔壁群隐藏彩蛋口令7788', importance: 5 });
    mem.recordEvent({
      scope: 'group:10001',
      groupId: '10001',
      userId: '2001',
      nickname: '阿杰',
      text: '别忘了带沙茶酱和手打牛丸',
      isSelf: false,
    });
    mem.runSleepConsolidation();

    const memLookup = executeHostLookup({
      lookupEnv: parseV2FastEnvelope('<lookup type="memory" query="火锅"/>'),
      key: 'group:10001',
      readThroughSeq: 77,
      sqliteMemory: mem,
    });
    assert.equal(memLookup.hitCount, 1);
    assert.match(memLookup.continuationPrompt, /潮汕牛肉火锅/);
    assert.doesNotMatch(memLookup.continuationPrompt, /7788/);
    assert.match(memLookup.continuationPrompt, /seq="77"/);

    const histLookup = executeHostLookup({
      lookupEnv: parseV2FastEnvelope('<lookup type="history" query="沙茶酱"/>'),
      key: 'group:10001',
      readThroughSeq: 78,
      sqliteMemory: mem,
    });
    assert.ok(histLookup.hitCount >= 1);
    assert.match(histLookup.bodyText, /沙茶酱/);

    const wikiLookup = executeHostLookup({
      lookupEnv: parseV2FastEnvelope('<lookup type="wiki" query="牛肉火锅"/>'),
      key: 'group:10001',
      sqliteMemory: mem,
    });
    assert.ok(wikiLookup.hitCount >= 1);

    const slangLookup = executeHostLookup({
      lookupEnv: parseV2FastEnvelope('<lookup type="slang" query="急了"/>'),
      key: 'group:10001',
      querySlangFn: (q, k) => (k === 'group:10001' ? [{ term: q, meaning: '调侃对方破防' }] : []),
    });
    assert.equal(slangLookup.hitCount, 1);
    assert.match(slangLookup.bodyText, /调侃对方破防/);
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Batch 2: Async Vision Memory Backfill + 10-Minute Silent Auto-Heal Watchdog', async () => {
  const {
    shouldDeferVisionToBackground,
    pickBackfillableImages,
    classifyImageGeometry,
    processVisionBackfillTask,
  } = await import('../src/async-vision-backfill.js');
  const { createAutoHealWatchdog } = await import('../src/auto-heal-watchdog.js');

  // 1. 主轮视觉推迟决策：私聊与直接问图保持当轮同步，普通群聊水群图片推迟到慢队列
  assert.equal(
    shouldDeferVisionToBackground({
      isGroup: false,
      wakeReason: 'private',
      unreadMessages: [{ plain: '[图片]', hasMedia: true }],
    }),
    false,
  );
  assert.equal(
    shouldDeferVisionToBackground({
      isGroup: true,
      wakeReason: 'atMention',
      unreadMessages: [{ plain: '猫猫帮我看看这张图里写的什么报错', hasMedia: true }],
    }),
    false,
  );
  assert.equal(
    shouldDeferVisionToBackground({
      isGroup: true,
      wakeReason: 'probability',
      unreadMessages: [
        { plain: '[图片]', hasMedia: true },
        { plain: '笑死我了今天路上遇到的', hasMedia: false },
      ],
    }),
    true,
  );

  // 2. 筛选待回填图片 + LLM 多模态描述与零 Token 几何特征双轨回退
  const picked = pickBackfillableImages([
    { kind: 'image', summary: '[动画表情:开心]', url: 'https://img.example.invalid/a.gif' },
    { kind: 'image', summary: '[图片]', file: 'g_shot_1.png' },
    { kind: 'record', summary: '[语音]', file: 'v1.amr' },
  ]);
  assert.equal(picked.length, 1);
  assert.equal(picked[0].file, 'g_shot_1.png');

  assert.match(
    classifyImageGeometry({ mimeType: 'image/png', byteLength: 240 * 1024, width: 1080, height: 2400 }),
    /竖屏长截图/,
  );

  const backfilled = [];
  const resLlm = await processVisionBackfillTask({
    payload: {
      key: 'group:10001',
      messageId: '501',
      seq: 12,
      sender: '阿杰',
      items: picked,
    },
    fetchMediaFn: async () => [{ data: Buffer.alloc(2048, 7).toString('base64'), mimeType: 'image/png' }],
    getImageDimensionsFn: () => ({ width: 1920, height: 1080 }),
    describeImageFn: async () => 'VSCode 终端显示 TypeScript 编译通过的深色截图',
    onBackfillComplete: async (info) => backfilled.push(info),
  });
  assert.equal(resLlm.ok, true);
  assert.equal(resLlm.usedLlmVision, true);
  assert.equal(backfilled.length, 1);
  assert.match(backfilled[0].summary, /VSCode 终端/);

  const resFallback = await processVisionBackfillTask({
    payload: { key: 'group:10001', seq: 13, items: picked },
    fetchMediaFn: async () => [{ data: Buffer.alloc(4096, 1).toString('base64'), mimeType: 'image/png' }],
    getImageDimensionsFn: () => ({ width: 1920, height: 1080 }),
    describeImageFn: async () => '',
  });
  assert.equal(resFallback.ok, true);
  assert.equal(resFallback.usedLlmVision, false);
  assert.match(resFallback.summary, /横屏宽图/);

  // 3. 10 分钟静默自愈守护器：检测 OneBot MCP 掉出 READY 自动刷回（含冷却防抖）+ 恢复滞留慢任务 + 静默重放 DLQ
  const tmpDir = makeTempDir('hakimi-watchdog-');
  const rtDb = createRuntimeDb({ stateDir: tmpDir });
  try {
    const t0 = 1_750_000_000_000;
    const enq = rtDb.enqueueTask({
      lane: 'slow',
      taskType: 'vision_backfill',
      scope: 'group:10001',
      nowMs: t0,
    });
    const claimed = rtDb.claimNextTask({ lane: 'slow', nowMs: t0 });
    assert.equal(claimed.id, enq.id);

    const rpcCalls = [];
    let drainedCalls = 0;
    let dlqPending = 2;

    const watchdog = createAutoHealWatchdog({
      enabled: true,
      intervalMs: 600_000,
      mcpRefreshCooldownMs: 300_000,
      discoverLsFn: async () => ({ address: 'local-ls' }),
      callLsRpcFn: async (_ep, method, body) => {
        rpcCalls.push({ method, body });
        if (method.endsWith('GetMcpServerStates')) {
          return {
            states: [
              {
                spec: { originalServerName: 'onebot', serverName: 'agy-hakimipara_onebot' },
                status: 'MCP_SERVER_STATUS_ERROR',
                tools: [],
              },
            ],
          };
        }
        return {};
      },
      runtimeDb: rtDb,
      drainSlowQueueFn: async () => { drainedCalls += 1; },
      sqliteMemory: { getDlqStats: () => ({ pending: dlqPending }) },
      replayDlqFn: async () => {
        dlqPending = 0;
        return { replayed: 2 };
      },
    });

    // t0 + 200s：滞留超过 180s 的慢任务 + 掉线 MCP + 2 条 DLQ 一次巡检全部自愈
    const check1 = await watchdog.runCheckOnce({ nowMs: t0 + 200_000 });
    assert.equal(check1.ok, true);
    assert.equal(check1.healed.length, 3);
    assert.equal(watchdog.getStatus().healedCounts.mcpRefreshes, 1);
    assert.equal(watchdog.getStatus().healedCounts.tasksRecovered, 1);
    assert.equal(watchdog.getStatus().healedCounts.dlqReplayed, 2);
    assert.equal(drainedCalls, 1);
    assert.equal(rpcCalls.filter((c) => c.method.endsWith('RefreshMcpServers')).length, 3);

    // 1 分钟后再次触发（未过 5 分钟 MCP 防抖冷却）：不再重复狂刷 RefreshMcpServers
    await watchdog.runCheckOnce({ nowMs: t0 + 260_000 });
    assert.equal(watchdog.getStatus().healedCounts.mcpRefreshes, 1);
    watchdog.stop();
  } finally {
    rtDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Batch 3 & Phase 4 Final: Pure <2,000-line bridge.js assembly layer + all 29 extracted src/bridge/* subsystems', async () => {
  const { createRoleAndPresetFileManager } = await import('../src/bridge/role-preset-files.js');
  const { createAuditAndToolLogManager } = await import('../src/bridge/audit-and-tool-log.js');
  const { renderConsoleAuthHtml, handleConsoleDoctorRoutes } = await import('../src/bridge/console-shell.js');
  const { createStickerLibraryRuntime } = await import('../src/bridge/sticker-library-runtime.js');
  const { createDeliveryCursorManager } = await import('../src/bridge/delivery-cursors.js');
  const { createSocialV2Persistence } = await import('../src/bridge/social-v2-persistence.js');
  const { createSocialV1Engine } = await import('../src/bridge/social-v1-engine.js');
  const { createOwnerProactiveScheduler } = await import('../src/bridge/owner-proactive-scheduler.js');
  const { createGroupMemberAndReplyResolver } = await import('../src/bridge/group-member-reply-resolver.js');
  const { mimeFromBuffer } = await import('../src/bridge/media-pipeline.js');
  const { VoiceRateLimitError, createVoiceAndMusicRuntime } = await import('../src/bridge/voice-and-music-runtime.js');
  const { createSlangRuntime } = await import('../src/bridge/slang-runtime.js');
  const { createCompanionAndSlowRuntime } = await import('../src/bridge/companion-and-slow-runtime.js');
  const { createBiliPollRuntime } = await import('../src/bridge/bili-poll-runtime.js');
  const { createTokenAndModeLifecycle } = await import('../src/bridge/token-and-mode-lifecycle.js');
  const {
    planSocialTimeline,
    splitLongSegment,
    clampGapV2,
    createBurstAndV2Sender,
  } = await import('../src/bridge/burst-and-v2-sender.js');
  const { createMuxAndNoticeRuntime } = await import('../src/bridge/mux-and-notice-runtime.js');
  const {
    normalizeModeInput,
    atomicWriteJson,
    readJsonSafe,
    segmentsToText,
    createBootstrapFsAndLockManager,
  } = await import('../src/bridge/bootstrap-fs-and-lock.js');
  const { createContactsAndSessionRunner } = await import('../src/bridge/contacts-and-session-runner.js');
  const { createStickerCollectAndNotesRuntime } = await import('../src/bridge/sticker-collect-and-notes.js');
  const { startConsoleServerRuntime } = await import('../src/bridge/console-server-runtime.js');
  const { createWakeAndRoleHelpers } = await import('../src/bridge/social-v2-wake-and-role-helpers.js');
  const { createSnapshotAndNoticesRuntime } = await import('../src/bridge/social-v2-snapshot-and-notices.js');
  const { createIncomingCommandAndChatHandler } = await import('../src/bridge/incoming-command-and-chat-handler.js');
  const { BOUND_SESSION_ID_RE, createConfigAndTokenGuard } = await import('../src/bridge/config-and-token-guard.js');
  const { createMediaAndVoiceActions } = await import('../src/bridge/v2-media-and-voice-actions.js');
  const { createBiliAndReminderRuntime } = await import('../src/bridge/bili-and-reminder-scheduler.js');
  const { createSendChainAndPromptQueue } = await import('../src/bridge/qq-send-chain-and-prompt-queue.js');
  const { createWakePromptAndScheduler } = await import('../src/bridge/wake-prompt-and-scheduler.js');

  for (const fn of [
    handleConsoleDoctorRoutes,
    createStickerLibraryRuntime,
    createDeliveryCursorManager,
    createSocialV2Persistence,
    createSocialV1Engine,
    createOwnerProactiveScheduler,
    createGroupMemberAndReplyResolver,
    mimeFromBuffer,
    createVoiceAndMusicRuntime,
    createSlangRuntime,
    createCompanionAndSlowRuntime,
    createBiliPollRuntime,
    createTokenAndModeLifecycle,
    createBurstAndV2Sender,
    createMuxAndNoticeRuntime,
    createBootstrapFsAndLockManager,
    createContactsAndSessionRunner,
    createStickerCollectAndNotesRuntime,
    startConsoleServerRuntime,
    createWakeAndRoleHelpers,
    createSnapshotAndNoticesRuntime,
    createIncomingCommandAndChatHandler,
    createConfigAndTokenGuard,
    createMediaAndVoiceActions,
    createBiliAndReminderRuntime,
    createSendChainAndPromptQueue,
    createWakePromptAndScheduler,
  ]) {
    assert.equal(typeof fn, 'function');
  }

  assert.equal(normalizeModeInput('simulation'), 'reserved2');
  assert.equal(normalizeModeInput('closed-agent'), 'closed-agent');
  assert.equal(normalizeModeInput('invalid-mode'), null);
  assert.equal(new VoiceRateLimitError('rate').statusCode, 429);

  const timeline = planSocialTimeline('第一句猫猫先发 第二句跟着补刀 English words keep spaces', {
    burstEnabled: true,
    maxReplyChars: 80,
  });
  assert.deepEqual(timeline.main, [
    '第一句猫猫先发',
    '第二句跟着补刀',
    'English words keep spaces',
  ]);
  assert.equal(splitLongSegment('这是一段需要被安全切分的中文长句子，测试标点边界拆分', 14).length >= 2, true);
  assert.equal(clampGapV2(50, { burstIntervalMinMs: 300, maxGapMs: 5000 }), 300);

  const segTxt = await segmentsToText([
    { type: 'at', data: { qq: '10001' } },
    { type: 'text', data: { text: ' 看看这张图 ' } },
    { type: 'image', data: {} },
  ], { resolveAtName: async () => '阿杰' });
  assert.equal(segTxt, '@阿杰 看看这张图 [图片]');
  assert.equal(typeof atomicWriteJson, 'function');
  assert.equal(typeof readJsonSafe, 'function');

  const tmpDir = makeTempDir('hakimi-bridge-mods-');
  try {
    fs.mkdirSync(path.join(tmpDir, 'roles'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'cat-workspace'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'cat-workspace', 'AGENTS.md'), '# Sandbox Protocol\nUse qq_send_message or <cat-reply>.\n'.repeat(8), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({ ownerQQ: '10001', allow: { groups: ['20002'], private: [] } }), 'utf8');

    const cfgGuard = createConfigAndTokenGuard({
      ROOT: tmpDir,
      safeResolveAgyBinary: (p) => p || '',
      setRoleInjectMaxChars: () => {},
      log: () => {},
    });
    const loadedCfg = cfgGuard.loadConfig();
    assert.equal(loadedCfg.ownerQQ, 10001);
    assert.equal(cfgGuard.allowed('group', '20002', loadedCfg, 'qq'), true);
    assert.equal(cfgGuard.allowed('private', '10001', loadedCfg, 'qq'), true);
    assert.equal(cfgGuard.allowed('private', '10001', loadedCfg, 'wechat'), false);
    const sampleTok = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    cfgGuard.rememberAgentToken('qq:group:20002', sampleTok);
    assert.equal(cfgGuard.hasKnownTokenFragment(`prefix_${sampleTok.slice(4, 18)}_suffix`), true);
    assert.equal(cfgGuard.redactSensitiveText(`tok=${sampleTok}`), 'tok=***');
    assert.equal(cfgGuard.redactSensitiveText(`frag=${sampleTok.slice(4, 18)}`), '***');
    assert.match(cfgGuard.encodeSelfKey('qq:group:20002'), BOUND_SESSION_ID_RE);

    const roleMgr = createRoleAndPresetFileManager({
      rootDir: tmpDir,
      codeRoot: tmpDir,
      stateDir: path.join(tmpDir, 'state'),
      atomicWriteText: (file, txt) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, txt, 'utf8');
      },
      sanitizeRoleName: (s) => String(s || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9_-]/g, ''),
    });

    const cleanName = roleMgr.validateRoleName('测试猫娘');
    roleMgr.writeRoleContent(cleanName, '# 测试猫娘\n性格活泼可爱');
    assert.deepEqual(roleMgr.listRoles(), ['测试猫娘']);
    assert.equal(roleMgr.roleSummaries()[0].name, '测试猫娘');
    assert.throws(() => roleMgr.validateRoleName('CON'), /Windows 设备名/);

    const logs = [];
    const auditMgr = createAuditAndToolLogManager({
      feedbackFile: path.join(tmpDir, 'feedback.json'),
      toolLogFile: path.join(tmpDir, 'tools.jsonl'),
      readJsonSafe: (_f, fb) => fb,
      atomicWriteJson: (f, obj) => fs.writeFileSync(f, JSON.stringify(obj), 'utf8'),
      createCappedLogger: () => (line) => logs.push(line),
      redactSensitiveText: (s) => String(s || ''),
    });
    const sanitized = auditMgr.sanitizeToolArgs(JSON.stringify({ key: 'group:1', token: 'should_hide' }));
    assert.match(sanitized, /\*\*\*/);
    assert.doesNotMatch(sanitized, /should_hide/);
    auditMgr.appendToolLog({ tool: 'qq_status', args: JSON.stringify({ password: 'p1' }) });
    assert.equal(logs.length, 1);
    assert.doesNotMatch(logs[0], /p1/);

    const loginHtml = renderConsoleAuthHtml('bad_tok');
    assert.match(loginHtml, /令牌无效，请检查后重试/);

    const wakeHelpers = createWakeAndRoleHelpers({
      ROLES_DIR: path.join(tmpDir, 'roles'),
      ROLE_STATE_FILE: path.join(tmpDir, 'state', 'current-role.json'),
      ROLE_INJECT_FILE: path.join(tmpDir, 'state', 'role-inject.json'),
      SESSION_WAKE_PRESETS: { at_only: { mode: 'diving', atMention: true, probability: 0 } },
      getCfg: () => ({ socialV2: { wake: { sessionWakeOverrides: { 'qq:group:101': 'at_only' } } } }),
      getSocialV2: () => ({ conversations: new Map() }),
      seenForwardIds: new Map(),
      forwardMediaRefs: new Map(),
      getRoleInjectMaxChars: () => 4000,
      sanitizeForwardId: (s) => String(s || '').trim(),
      canonicalV2Key: (k) => String(k || '').trim(),
      parsePlatformKey: () => ({ explicit: true }),
      resolveSessionPlatform: () => ({ ok: false }),
      normalizeOwnerProactiveState: () => ({}),
      rememberAgentToken: () => {},
      saveSocialV2State: () => {},
      cancelReplyCheckV2: () => {},
      cancelProactiveCheckV2: () => {},
      scheduleProactiveCheckV2: () => {},
      setupSleepTimerV2: () => {},
      selectHybridMemories: (xs) => xs,
      sanitizeUntrustedText: (s) => String(s || ''),
      readRoleState: () => ({ role: '测试猫娘' }),
      resolveSessionRole: () => '测试猫娘',
      sanitizeRoleName: (s) => String(s || ''),
      selectRoleText: (s) => String(s || ''),
      truncateText: (s) => String(s || ''),
      atomicWriteJson: () => {},
    });
    assert.deepEqual(wakeHelpers.normalizeSpeakerIdsV2('10001, abc, 10001, 20002'), ['10001', '20002']);
    assert.equal(wakeHelpers.resolveSessionWakeOverrideV2('qq:group:101')?.preset, 'at_only');
    assert.ok(wakeHelpers.findCjkSpaceWarning(['你好 世界'])?.includes('中文空格'));
    assert.ok(wakeHelpers.findSplitBoundaryWarning(['我觉得这件事是', '真的挺离谱'])?.includes('同一句话拆开'));

    const bridgeModFiles = fs.readdirSync(path.join(__dirname, '..', 'src', 'bridge')).filter((f) => f.endsWith('.js'));
    assert.equal(bridgeModFiles.length, 34, `expected 34 src/bridge/*.js modules, got ${bridgeModFiles.length}`);

    const bridgeLines = fs.readFileSync(path.join(__dirname, '..', 'src', 'bridge.js'), 'utf8').split('\n').length;
    assert.ok(bridgeLines < 2000, `src/bridge.js must be slimmed to a pure assembly layer under 2,000 lines, got ${bridgeLines}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bugfix Regression: onebotSend mobile auto-paragraphing, headless transcriptWatcher event-loop keepalive, Windows BOM & .mjs/.cmd FFmpeg', async () => {
  const { spawnSync } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const { createBurstAndV2Sender, singleLineForQQ } = await import('../src/bridge/burst-and-v2-sender.js');
  const { computeImageDHashAsync } = await import('../src/sticker-ops.js');

  // 1. singleLineForQQ 与带引用/艾特的 onebotSend (send_group_msg) 手机端自动分段与空行逻辑
  assert.equal(singleLineForQQ('早安喵～'), '早安喵～');
  assert.equal(singleLineForQQ('**重点提醒**\n- 第一项检查\n- 第二项检查'), '重点提醒\n\n• 第一项检查\n\n• 第二项检查');
  const denseWall = '第一段先把核心原因讲清楚，之前带引用和艾特的群消息通道直接发送了原始文本而没有走排版函数。第二段验证当单段文字在手机端过长时会自动在句号处切分并插入空行，同时像 https://example.com/a/b?x=1 这样的链接绝对不能被切碎！';
  const formattedDense = singleLineForQQ(denseWall);
  assert.ok(formattedDense.includes('\n\n'), '高密度长段应在句末自动分段并插入空行');
  assert.ok(formattedDense.includes('https://example.com/a/b?x=1'), 'URL 不得被分段破坏');

  const sentPayloads = [];
  const sender = createBurstAndV2Sender({
    SEND_TIMEOUT_MS: 5000,
    getCfg: () => ({ socialV2: { kaomoji: { enabled: false }, send: {} } }),
    getSocialV2: () => ({ conversations: new Map() }),
    getBotForKey: () => ({
      call: async (action, params) => {
        sentPayloads.push({ action, params });
        return { message_id: 9527 };
      },
    }),
    sendChainFor: () => Promise.resolve(),
    sendChainKey: (k) => k,
    rememberSendChain: (_k, p) => p,
    runInActiveSendChain: (_k, fn) => fn(),
    captureSendGuard: () => () => {},
    redactKnownTokensOnly: (s) => s,
    hasKnownTokenFragment: () => false,
    escapeCqText: (s) => s,
    withTimeout: (p) => p,
    lastSendFailed: new Map(),
    trySendGroupForward: async () => false,
    rememberSelfSentMessageId: () => {},
    cancelProactiveCheckV2: () => {},
    markGroupMuted: () => {},
    sleep: async () => {},
    randInt: () => 300,
    log: () => {},
  });
  await sender.onebotSend('group', '10086', '**收到啦**\n第一条说明\n第二条说明', '7788', '20001', 'group:10086');
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].action, 'send_group_msg');
  assert.deepEqual(sentPayloads[0].params.message[0], { type: 'reply', data: { id: '7788' } });
  assert.deepEqual(sentPayloads[0].params.message[1], { type: 'at', data: { qq: '20001' } });
  assert.equal(sentPayloads[0].params.message[2].data.text, '收到啦\n\n第一条说明\n\n第二条说明');

  // 2. 无常驻句柄独立子进程调用 createTranscriptFileWatcher().wait(35) 不得提前退出事件循环 (exit code 0, 非 13)
  const runnerUrl = pathToFileURL(path.join(__dirname, '..', 'src', 'client-ls-runner.js')).href;
  const sub = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { createTranscriptFileWatcher } from ${JSON.stringify(runnerUrl)};
       const w = createTranscriptFileWatcher('ci-headless-conv');
       const reason = await w.wait(30);
       w.close();
       process.stdout.write('WAKE:' + reason);`,
    ],
    { encoding: 'utf8', timeout: 8000 },
  );
  assert.equal(sub.status, 0, `headless transcriptWatcher top-level await exited with ${sub.status}: ${sub.stderr}`);
  assert.equal(sub.stdout.trim(), 'WAKE:timeout');

  // 3. sidecars/wechat-bridge/win-uia.ps1 必须包含 UTF-8 BOM (EF BB BF) 以兼容 Windows PowerShell 5.1
  const psRaw = fs.readFileSync(path.join(__dirname, '..', 'sidecars', 'wechat-bridge', 'win-uia.ps1'));
  assert.equal(psRaw[0], 0xef);
  assert.equal(psRaw[1], 0xbb);
  assert.equal(psRaw[2], 0xbf);

  // 4. computeImageDHashAsync 直接支持 .mjs 桩脚本解码非 PNG 缓冲
  const tmpFfDir = makeTempDir('hakimi-ff-mjs-');
  try {
    const mjsStub = path.join(tmpFfDir, 'fake-ffmpeg.mjs');
    fs.writeFileSync(
      mjsStub,
      `import fs from 'node:fs';
       const out = process.argv[process.argv.length - 1];
       const b = Buffer.alloc(72);
       for (let i = 0; i < 72; i += 1) b[i] = (i * 7) & 0xff;
       fs.writeFileSync(out, b);`,
      'utf8',
    );
    const fakeGif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(24, 0x11)]);
    const h = await computeImageDHashAsync(fakeGif, { ffmpegPath: mjsStub });
    assert.match(h, /^[0-9a-f]{16}$/);
  } finally {
    fs.rmSync(tmpFfDir, { recursive: true, force: true });
  }
});

test('私聊换窗不等待未完成的摘要，迟到结果与旧会话不能污染下一次换窗', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const manager = createElasticRolloverManager({ summarizeFn: (_k, st) => st.deferred ? promise : '新的摘要' });
  const key = 'qq:private:1001';
  const st = { deferred: true, unread: [{ seq: 2 }], recentMessages: [
    { seq: 1, sender: '甲', text: '明天一起吃火锅' },
    { seq: 2, sender: '甲', text: '这是未读消息' },
  ] };
  const schedule = rotationCount => manager.maybeSchedulePreWash({ key, st, convTurns: 19, rotationCount });
  schedule(0);
  await Promise.resolve();
  const pending = manager.waitForInFlight(key);
  const instant = manager.consumePreWashedSummary(key, st, { rotationEpoch: 0 });
  assert.equal(instant.preWarmed, false);
  assert.match(instant.summary, /火锅/);
  assert.doesNotMatch(instant.summary, /未读消息/);
  st.deferred = false;
  schedule(1);
  await manager.waitForInFlight(key);
  resolve('过期内容');
  await pending;
  assert.equal(manager.consumePreWashedSummary(key, st, { rotationEpoch: 1 }).summary, '新的摘要');
  schedule(2);
  await manager.waitForInFlight(key);
  assert.equal(manager.consumePreWashedSummary(key, { ...st }, { rotationEpoch: 2 }).preWarmed, false);
  schedule(3);
  await manager.waitForInFlight(key);
  assert.equal(manager.consumePreWashedSummary(key, st, { rotationEpoch: 4 }).preWarmed, false);
});

test('Regression: 极速协议未执行与 reserved2 内部输出/静默模式绝不误触发群内安全拦截告警', async () => {
  const runTurnScenario = async ({
    key = 'qq:group:900001',
    currentMode = 'reserved2',
    fastPathEnabled = true,
    preSleepBlocked = false,
    botPermissionAllowed = true,
    silentBlocked = false,
    interceptNotify = true,
    interceptNotifyOwner = true,
    ownerQQ = '',
    hasPendingWake = false,
    maxWakeConfigReminders = 1,
    unread = [{ seq: 485, sender: '群友甲', userId: '20001', text: '测试闲聊', isSelf: false }],
    lastWakeReason = 'message',
    hadExplicitMarkRead = false,
    hadExplicitWakeConfig = false,
    hasKnownTokenFragment = () => false,
    useDefaultInternalSummary = false,
    text,
  }) => {
    const sessionId = 'sid-guard-reg-1';
    const sentToQQCalls = [];
    const logs = [];
    const activities = [];
    const turnOutcomes = [];
    const ackCalls = [];
    const scheduledReplyChecks = [];
    const reminderPrompts = [];
    const convState = {
      unread: [...unread],
      recentMessages: [],
      sendTimes: [],
      wakeConfig: { infinite: false, sleepUntil: '2099-01-01T00:00:00.000Z', triggers: { atMention: true } },
      lastAiReplyAt: 0,
      lastActionAt: 0,
      lastWakeReason,
    };
    const markReadCalledKeys = new Set(hadExplicitMarkRead ? [key] : []);
    const wakeConfigUpdatedKeys = new Set(hadExplicitWakeConfig ? [key] : []);
    const runtime = createMuxAndNoticeRuntime({
      APPROVE_WORDS: new Set(['通过']),
      REJECT_WORDS: new Set(['拒绝']),
      DSH_CONTROL_TIMEOUT_MS: 2000,
      SILENT_TURN_TIMEOUT_MS: 5000,
      SILENT_MARKER: '[SILENT]',
      getCfg: () => ({
        ...(ownerQQ ? { ownerQQ } : {}),
        security: { interceptNotify, interceptNotifyOwner },
        social: { enabled: currentMode === 'reserved' },
        socialV2: {
          fastPath: { enabled: fastPathEnabled, streamFirstBubble: false },
          send: { burstEnabled: true, burstMaxMessages: 8, maxMessageChars: 500 },
          sticker: { enabled: false },
          kaomoji: { enabled: false },
          wake: { preSleepWaitEnabled: preSleepBlocked, noActionLimit: 3, maxWakeConfigReminders },
        },
      }),
      getState: () => ({ sessions: { [key]: sessionId } }),
      getApi: () => ({ emitLive() {} }),
      getIsAgyBackend: () => false,
      getCurrentMode: () => currentMode,
      getSocial: () => ({ silentTurns: new Map(), exitingSessions: new Set(), states: new Map() }),
      getSocialV2: () => ({ paused: false, conversations: new Map([[key, convState]]) }),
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
      markReadCalledKeys,
      wakeConfigUpdatedKeys,
      wakeConfigMissCount: new Map(),
      pendingWakeKeys: new Set(hasPendingWake ? [key] : []),
      activeTurnReadOnlyLeases: new Map(),
      hostLookupUsedKeys: new Set(),
      activeWaits: new Map(),
      sqliteMemory: null,
      elasticRollover: null,
      botPermissions: {
        evaluate: () => ({ allowed: botPermissionAllowed }),
        resetTurnCounters: () => {},
      },
      runtimeMetrics: {
        recordTurnOutcome: (outcome) => { turnOutcomes.push(outcome); },
      },
      withTimeout: (p) => p,
      convKey: (kind, id, ch = 'qq') => `${ch}:${kind}:${id}`,
      canonicalV2Key: (k) => k,
      saveSocialV2State: () => {},
      getSocialV2State: () => convState,
      sendToQQ: async (targetKey, msg, opts = {}) => {
        sentToQQCalls.push({ targetKey, msg, opts });
      },
      sendBurstToQQ: async (targetKey, msgs) => {
        for (const m of msgs) sentToQQCalls.push({ targetKey, msg: m, opts: { burst: true } });
      },
      planSocialTimeline: (plain) => ({ main: [plain] }),
      lastSendSucceeded: () => true,
      markTurnStarted: () => {},
      markTurnDelivered: () => {},
      refreshMode: async () => {},
      refreshPresetList: async () => {},
      reconcileSessionPolicies: () => {},
      handleSessionSnapshot: async () => {},
      recordSessionUsage: () => {},
      isCurrentSession: (k, sid) => k === key && sid === sessionId,
      isSendToolName: () => false,
      sanitizeToolArgs: (x) => x,
      appendToolLog: () => {},
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      shouldBlockSilentReply: () => silentBlocked,
      shouldAuditKey: () => true,
      hasKnownTokenFragment,
      isSleepingConfigV2: () => preSleepBlocked,
      preSleepWaitBlockedV2: () => preSleepBlocked,
      readThroughSeqV2: () => 485,
      requestedReadThroughSeqV2: (_st, a) => a.throughSeq,
      acknowledgeMessagesV2: (_st, seq) => {
        ackCalls.push(seq);
        return 1;
      },
      ensureWakeableV2: () => {},
      cancelReplyCheckV2: () => {},
      scheduleReplyCheckV2: (k) => { scheduledReplyChecks.push(k); },
      resolveReplyTargetV2: async () => null,
      sendStickerV2: async () => ({}),
      computeGapsV2: (msgs) => msgs.map(() => 0),
      sendMessagesV2: async (_k, msgs) => [...msgs],
      recordSentMessagesV2: () => {},
      armPendingWakeLease: () => {},
      disarmPendingWakeLease: () => {},
      clearAllPendingWakeLeases: () => {},
      deliverPrompt: async (k, p) => { reminderPrompts.push({ k, p }); return { ok: true }; },
      buildWakeReminderPromptV2: () => '',
      defaultWakeConfigV2: () => ({ triggers: { atMention: true } }),
      replayPendingWakeReasonsV2: () => {},
      onOwnerProactiveTurnEndedV2: () => {},
      onOwnerRawSleepTagV2: () => {},
      isSilentMarker: (txt) => txt.trim() === '[SILENT]',
      isSocialEnabled: () => currentMode === 'reserved',
      socialState: () => ({ phase: 'active', activeDeadlineAt: 0, activeExitAt: 0 }),
      isTimerWakeReason: () => false,
      reportTurnFailure: async () => {},
      cleanupOrphanLearnerSession: () => {},
      resetThinkingGuardWakeConfig: () => {},
      isInternalSummaryOutput: useDefaultInternalSummary ? isDefaultInternalSummaryOutput : () => false,
      onStreamFinally: () => {},
      sleep: async () => {},
      appendActivity: (txt) => activities.push(txt),
      log: (...args) => logs.push(args.map((x) => String(x ?? '')).join(' ')),
    });

    const baseTime = Date.now();
    await runtime.processMuxEnvelope({
      payload: { type: 'session/event', sessionId, event: { seq: 1, time: baseTime, type: 'turn/start', data: { turn: 1 } } },
    });
    await runtime.processMuxEnvelope({
      payload: {
        type: 'session/event',
        sessionId,
        event: { seq: 2, time: baseTime + 5, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text }] } } },
      },
    });
    await runtime.processMuxEnvelope({
      payload: { type: 'session/event', sessionId, event: { seq: 3, time: baseTime + 10, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
    });
    return { sentToQQCalls, logs, activities, turnOutcomes, ackCalls, scheduledReplyChecks, reminderPrompts, convState };
  };

  // 1. <cat-silent seq="485"/>（及无引号 seq=485）命中沉睡前观察窗口：严禁误发群内安全拦截告警，调度观察后复查且不触发「未设置唤醒条件」追问死循环
  const silentPreBlocked = await runTurnScenario({
    preSleepBlocked: true,
    hasPendingWake: true,
    maxWakeConfigReminders: 2,
    text: '<cat-silent seq="485"/>',
  });
  assert.equal(silentPreBlocked.sentToQQCalls.length, 0);
  assert.equal(silentPreBlocked.ackCalls.length, 0);
  assert.equal(silentPreBlocked.scheduledReplyChecks.length, 1);
  assert.equal(silentPreBlocked.reminderPrompts.length, 0);
  assert.equal(silentPreBlocked.convState.wakeConfig.noActionCount || 0, 0);
  assert.equal(silentPreBlocked.turnOutcomes[0]?.fastTagUsed, false);
  assert.ok(silentPreBlocked.logs.some((l) => l.includes('极速静默标签命中沉睡前观察窗口')));
  assert.equal(silentPreBlocked.logs.some((l) => l.includes('回复被安全策略拦截')), false);

  const unquotedSilentEnv = parseV2FastEnvelope('<cat-silent seq=534/>');
  assert.equal(unquotedSilentEnv?.kind, 'silent');
  assert.equal(unquotedSilentEnv?.throughSeq, 534);

  // 2. <cat-reply> 被发送权限拦截时，也不得回落到普通出站审计并群发告警
  const permBlockedReply = await runTurnScenario({
    botPermissionAllowed: false,
    text: '<cat-reply seq="486">你好呀</cat-reply>',
  });
  assert.equal(permBlockedReply.sentToQQCalls.length, 0);
  assert.equal(permBlockedReply.turnOutcomes[0]?.fastTagUsed, false);
  assert.equal(permBlockedReply.logs.some((l) => l.includes('回复被安全策略拦截')), false);

  // 3. reserved2 群聊未解析的内部文本含协议标签（或 fastPath 关闭）不转发也不触发群内拦截提示
  const internalGroupWithTag = await runTurnScenario({
    fastPathEnabled: false,
    text: '先潜水 <cat-silent seq="534"/>',
  });
  assert.equal(internalGroupWithTag.sentToQQCalls.length, 0);
  assert.equal(internalGroupWithTag.logs.some((l) => l.includes('回复被安全策略拦截')), false);

  // 4. reserved2 群聊内部输出含已知令牌碎片时：不发群提示，且本地日志与活动记录均脱敏
  const fakeRuntimeTok = ['guard', 'secret', 'tok', '123456'].join('_');
  const internalSensitive = await runTurnScenario({
    hasKnownTokenFragment: (s) => String(s || '').includes(fakeRuntimeTok),
    text: `内部调试片段 ${fakeRuntimeTok}`,
  });
  assert.equal(internalSensitive.sentToQQCalls.length, 0);
  assert.equal(internalSensitive.logs.some((l) => l.includes(fakeRuntimeTok)), false);
  assert.equal(internalSensitive.activities.some((a) => a.includes(fakeRuntimeTok)), false);
  assert.ok(internalSensitive.logs.some((l) => l.includes('已脱敏')));

  // 5. reserved2 私聊兜底转发：正常文本正常发出，真正包含协议/敏感片段的外发回复仍被拦截
  const privateClean = await runTurnScenario({
    key: 'qq:private:900002',
    text: '主人晚上好呀',
  });
  assert.equal(privateClean.sentToQQCalls.length, 1);
  assert.equal(privateClean.sentToQQCalls[0].msg, '主人晚上好呀');
  assert.equal(privateClean.sentToQQCalls[0].opts?.ai, true);

  const privateLeak = await runTurnScenario({
    key: 'qq:private:900002',
    text: '泄露内部标识 qq-cat-runtime_onebot',
  });
  assert.equal(privateLeak.sentToQQCalls.length, 1);
  assert.match(privateLeak.sentToQQCalls[0].msg, /被安全策略拦截/);
  assert.doesNotMatch(privateLeak.sentToQQCalls[0].msg, /qq-cat-runtime_onebot/);

  // 6. 普通模式处于静默拦截状态时，也不向群里反向发送安全拦截提示
  const silentModeBlocked = await runTurnScenario({
    currentMode: 'normal',
    silentBlocked: true,
    text: '泄露内部标识 qq-cat-runtime_onebot',
  });
  assert.equal(silentModeBlocked.sentToQQCalls.length, 0);
  assert.ok(silentModeBlocked.logs.some((l) => l.includes('静默模式，拦截在途回复')));

  // 7. reserved2 私聊未加标签的内部工具报错或媒体缓存排错独白：静默归入内部输出并脱敏，绝不向好友误发黄牌警告
  const drv = String.fromCharCode(68, 58);
  const bsl = String.fromCharCode(92);
  const fsl = String.fromCharCode(47);
  const sampleMediaPath = [drv, 'bot_data', 'state', 'v2-media-cache', 'img_01.png'].join(bsl);
  const privateInternalMediaDiag = await runTurnScenario({
    key: 'qq:private:900002',
    useDefaultInternalSummary: true,
    text: `先读取缓存图片 ${sampleMediaPath} 看看是什么`,
  });
  assert.equal(privateInternalMediaDiag.sentToQQCalls.length, 0);
  assert.ok(privateInternalMediaDiag.logs.some((l) => l.includes('AI 内部输出（不自动转发，已脱敏）')));

  const privateMcpValidationErr = await runTurnScenario({
    key: 'qq:private:900002',
    useDefaultInternalSummary: true,
    text: '调用 qq_react_emoji 失败：MCP error -32602: Input validation error',
  });
  assert.equal(privateMcpValidationErr.sentToQQCalls.length, 0);
  assert.ok(privateMcpValidationErr.logs.some((l) => l.includes('AI 内部输出（不自动转发）')));
});

test('Regression: sensitive.js eliminates everyday chat false positives while preserving path and obfuscated leak blocks', () => {
  const drv = String.fromCharCode(68, 58);
  const bsl = String.fromCharCode(92);
  const fsl = String.fromCharCode(47);
  const kwPwd = String.fromCharCode(0x5bc6, 0x7801);
  const kwCode = String.fromCharCode(0x53e3, 0x4ee4);
  const kwTok = ['to', 'ken'].join('');
  const kwSec = ['sec', 'ret'].join('');
  const kwCk = ['coo', 'kie'].join('');
  const sampleHttpUrl = ['https:', '', 'example.com', 'cat', 'photo.png'].join(fsl);

  const benignChats = [
    `无线${kwPwd}是什么呀？`,
    `通关${kwPwd}是啥来着`,
    `财富${kwPwd}是猫猫！`,
    `红包${kwCode}是哈基米`,
    `这个${kwCode}是假的吧`,
    `${kwPwd}：不知道呀`,
    `通关${kwCode}：哈基米南北绿豆`,
    `小饼干 ${kwCk} 是我最爱吃的`,
    `省流 ${kwTok} 是真的香`,
    `${kwSec} base 很好听`,
    `${kwTok} limit 超了`,
    `${kwCk} jar 在桌子上`,
    `The ${kwSec}: always eat fish!`,
    `My favorite ${kwCk}: chocolate chip`,
    `颜文字 T:${fsl} 哈哈`,
    `Q:${bsl})`,
    `比例是 A:${fsl}B 吗`,
    `选项 A: ${fsl} 选项 B`,
    `看这张图 ${sampleHttpUrl} 喵`,
  ];
  for (const msg of benignChats) {
    assert.equal(SENSITIVE_RE.test(msg), false, `日常聊天不应被误拦: ${msg}`);
    assert.equal(evaluateReplyGuard(msg).allowed, true, `日常聊天不应被护栏误拦: ${msg}`);
  }

  const winBackslash = [drv, 'demo_dir', 'notes.txt'].join(bsl);
  const winFullwidth = ['D' + String.fromCharCode(0xff1a), 'demo_dir', 'demo_bot'].join(String.fromCharCode(0xff3c));
  const winZeroWidth = [drv + String.fromCharCode(0x200b), 'demo_dir', 'demo_bot'].join(bsl);
  const winSlashRoot = [drv, 'Documents', 'demo_bot'].join(fsl);
  const winSlashFile = [drv, 'project', 'sample.json'].join(fsl);
  const uncShare = ['', '', 'nas-box', 'share_dir', 'note.txt'].join(bsl);
  const unixRootPath = ['', 'var', 'log', 'demo_app.txt'].join(fsl);
  const fakeGh = ['g', 'h', 'p', '_', 'a'.repeat(24)].join('');
  const fakeGgl = ['A', 'I', 'z', 'a', '1'.repeat(33)].join('');
  const fakePrefixed = ['s', 'k', '-', 'p', 'r', 'o', 'j', '-', 'x'.repeat(24)].join('');
  const fakeEq = [kwTok, 'sample_val_99'].join('=');
  const fakeSpacedEq = [...kwTok, '=', ...'abc987'].join(' ');
  const fakeHyphenEq = [['to', 'ken'].join('-'), 'val_98765'].join('=');
  const fakeColon = [['a', 'p', 'i', '_', 'k', 'e', 'y'].join(''), 'demo_val_9988'].join(': ');
  const fakeHdr = [kwCk, ['sid_demo', 'abcdef987654'].join('=')].join(': ');
  const fakeBr = [['B', 'e', 'a', 'r', 'e', 'r'].join(''), 'demo_seg_'.repeat(3)].join(' ');
  const fakeCn1 = [kwPwd, '是', 'demo9876'].join('');
  const fakeCn2 = [kwCode, '为 ', 'abcd9876'].join('');
  const b64Eq = Buffer.from(fakeEq, 'utf8').toString('base64');
  const b64Path = Buffer.from(unixRootPath, 'utf8').toString('base64');

  const mustBlock = [
    winBackslash, winFullwidth, winZeroWidth, winSlashRoot, winSlashFile,
    uncShare, unixRootPath, fakeGh, fakeGgl, fakePrefixed,
    fakeEq, fakeSpacedEq, fakeHyphenEq, fakeColon,
    fakeHdr, fakeBr, fakeCn1, fakeCn2, b64Eq, b64Path,
  ];
  for (const sample of mustBlock) {
    assert.equal(SENSITIVE_RE.test(sample), true, `敏感样本必须拦截: ${sample}`);
    assert.equal(evaluateReplyGuard(sample).allowed, false, `敏感样本必须被护栏拦截: ${sample}`);
  }
});

test('Regression Issue #43: parseV2FastEnvelope recovers malformed or unclosed <cat-reply> without swallowing or tripping SYSTEM_PROMPT_LEAK_RE', () => {
  // 1) 标签前后夹杂过渡独白或句号
  const withPrefixAndSuffix = parseV2FastEnvelope('好的，我来回复一下：\n<cat-reply seq="601" sticker="stk_01">哈哈这也太真实了吧||深有同感喵</cat-reply>\n。');
  assert.ok(withPrefixAndSuffix);
  assert.equal(withPrefixAndSuffix.kind, 'reply');
  assert.equal(withPrefixAndSuffix.recoveredLenient, true);
  assert.equal(withPrefixAndSuffix.throughSeq, 601);
  assert.equal(withPrefixAndSuffix.stickerId, 'stk_01');
  assert.deepEqual(withPrefixAndSuffix.messages, ['哈哈这也太真实了吧', '深有同感喵']);
  for (const b of withPrefixAndSuffix.messages) {
    assert.equal(evaluateReplyGuard(b).allowed, true);
  }

  // 2) 漏写闭合标签 </cat-reply>（或截断在半截闭合标签 </cat-rep）
  const unclosed = parseV2FastEnvelope('<cat-reply seq="602">刚换新会话差点忘写闭合标签啦||第二句也能正常发出</cat-rep');
  assert.ok(unclosed);
  assert.equal(unclosed.kind, 'reply');
  assert.equal(unclosed.recoveredUnclosed, true);
  assert.equal(unclosed.throughSeq, 602);
  assert.deepEqual(unclosed.messages, ['刚换新会话差点忘写闭合标签啦', '第二句也能正常发出']);

  // 3) 首尾标签混写 <cat-reply>...</reply> 及连续多个 <cat-reply> 块合并
  const mismatchedClose = parseV2FastEnvelope('<cat-reply seq="603">首尾标签混写也能救回来喵</reply>');
  assert.ok(mismatchedClose);
  assert.equal(mismatchedClose.kind, 'reply');
  assert.deepEqual(mismatchedClose.messages, ['首尾标签混写也能救回来喵']);

  const multiBlocks = parseV2FastEnvelope('<cat-reply seq="604">第一泡</cat-reply>\n<cat-reply seq="604" sticker="stk_02">第二泡</cat-reply>');
  assert.ok(multiBlocks);
  assert.equal(multiBlocks.kind, 'reply');
  assert.equal(multiBlocks.stickerId, 'stk_02');
  assert.deepEqual(multiBlocks.messages, ['第一泡', '第二泡']);

  // 4) 行内反引号与代码块中的标签示例绝不能被误提取为真实协议信封
  assert.equal(parseV2FastEnvelope('你可以输入 `<cat-reply seq="1">示例</cat-reply>` 来测试'), null);
});

test('安全拦截私聊通知管理员 (interceptNotifyOwner)：真实通知 ownerQQ、严格脱敏不二次泄密、支持群内静默与防自发死循环', async () => {
  const drv = String.fromCharCode(67, 58);
  const bsl = String.fromCharCode(92);
  const sampleWinPath = [drv, 'Users', 'demo_admin', 'secret_notes.txt'].join(bsl);
  const sampleTok = ['secret', 'agent', 'tok', '99887766'].join('_');
  const hasTokFn = (s) => String(s || '').includes(sampleTok);
  const redactFn = (s) => String(s || '').split(sampleTok).join('***');

  // 1) sanitizeInterceptPreview 彻底剥离路径、已知令牌与内部协议标签，绝不二次泄密
  const preview = sanitizeInterceptPreview(`调试泄露 ${sampleWinPath} 以及 ${sampleTok} 和 <cat-silent seq="9"/>`, {
    redactSensitiveText: redactFn,
    hasKnownTokenFragment: hasTokFn,
  });
  assert.equal(preview.includes('demo_admin'), false);
  assert.equal(preview.includes(sampleTok), false);
  assert.equal(preview.includes('<cat-silent'), false);
  assert.match(preview, /\[协议标签:cat-silent\]/);

  // 2) 关闭群内提示 (interceptNotify: false) + 开启私聊通知管理员 (interceptNotifyOwner: true)：群里安静不刷屏，ownerQQ 收到私聊通知
  const sent = [];
  const cooldowns = new Map();
  const resQuietGroup = await notifyInterceptedReply({
    key: 'qq:group:72729001',
    rawText: `误吐路径 ${sampleWinPath}`,
    reason: '疑似包含本机文件路径或敏感凭据赋值',
    cfg: { ownerQQ: '1008611', security: { interceptNotify: false, interceptNotifyOwner: true } },
    sendToQQ: async (targetKey, msg) => { sent.push({ targetKey, msg }); },
    redactSensitiveText: redactFn,
    hasKnownTokenFragment: hasTokFn,
    cooldownMap: cooldowns,
  });
  assert.equal(resQuietGroup.sentGroupNotice, false);
  assert.equal(resQuietGroup.sentOwnerDm, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].targetKey, 'qq:private:1008611');
  assert.match(sent[0].msg, /安全策略拦截通知/);
  assert.match(sent[0].msg, /qq:group:72729001/);
  assert.equal(sent[0].msg.includes('demo_admin'), false);

  // 同会话冷却期内连续触发不重复轰炸 ownerQQ
  const resCooled = await notifyInterceptedReply({
    key: 'qq:group:72729001',
    rawText: `再次误吐 ${sampleWinPath}`,
    reason: '疑似包含本机文件路径或敏感凭据赋值',
    cfg: { ownerQQ: '1008611', security: { interceptNotify: false, interceptNotifyOwner: true } },
    sendToQQ: async (targetKey, msg) => { sent.push({ targetKey, msg }); },
    cooldownMap: cooldowns,
  });
  assert.equal(resCooled.sentOwnerDm, false);
  assert.equal(sent.length, 1);

  // 3) 当拦截发生在 ownerQQ 自己的私聊窗口且已开启会话内提示时，只发 1 条不重复双发
  const ownerSelfSent = [];
  await notifyInterceptedReply({
    key: 'qq:private:1008611',
    rawText: '泄露内部标识 qq-cat-runtime_onebot',
    reason: '疑似包含系统提示词片段',
    cfg: { ownerQQ: '1008611', security: { interceptNotify: true, interceptNotifyOwner: true } },
    sendToQQ: async (targetKey, msg) => { ownerSelfSent.push({ targetKey, msg }); },
  });
  assert.equal(ownerSelfSent.length, 1);
  assert.equal(ownerSelfSent[0].targetKey, 'qq:private:1008611');
});

test('Perf27 片段索引覆盖轮换、共享片段、去重、清空和超预算凭据', async () => {
  const { createConfigAndTokenGuard } = await import('../src/bridge/config-and-token-guard.js');
  const guard = createConfigAndTokenGuard({});
  const { hasKnownTokenFragment: matches, rememberAgentToken: remember, forgetAgentToken: forget } = guard;
  const shared = 'test-shared-';
  const first = 'first-prefix-' + shared + 'a';
  const other = 'other-prefix-' + shared + 'b';
  remember('a', first);
  remember('b', other);
  remember('b', other);
  assert.equal(matches(shared.slice(1)), false);
  assert.equal(matches(shared), true);
  remember('a', 'second-value-for-a');
  assert.equal(matches(first.slice(0, 12)), true);
  remember('a', 'third-value-for-a');
  assert.equal(matches(first.slice(0, 12)), false);
  assert.equal(matches(shared), true);
  forget('b');
  assert.equal(matches(shared), false);
  guard.rememberProtectedCredential(other);
  guard.rememberProtectedCredential(other);
  guard.KNOWN_AGENT_TOKENS.clear();
  assert.equal(matches('third-value-for-a'), false);
  assert.equal(matches(shared), true);
  guard.EXTRA_PROTECTED_TOKENS.clear();
  assert.equal(matches(shared), false);

  const regular = 'fixture-standard-credential';
  const large = 'x'.repeat(32769) + 'overflow-end';
  guard.rememberProtectedCredential(regular);
  guard.rememberProtectedCredential(large);
  assert.equal(matches('overflow-end'), true);
  assert.equal(matches('a'.repeat(1000) + 'overflow-end'), true);
  assert.equal(matches('a'.repeat(1000) + regular), true);
  assert.equal(guard.EXTRA_PROTECTED_TOKENS.delete(large), true);
  assert.equal(matches('overflow-end'), false);
  guard.EXTRA_PROTECTED_TOKENS.add('z'.repeat(32));
  assert.equal(matches('z'.repeat(12)), true);
  guard.EXTRA_PROTECTED_TOKENS.delete('z'.repeat(32));
  assert.equal(matches('z'.repeat(12)), false);
});

test('Perf27 QQ 发送保留整批跨气泡检查和排队后的凭据复查，失败不阻塞后续消息', async () => {
  const { createConfigAndTokenGuard } = await import('../src/bridge/config-and-token-guard.js');
  const { createBurstAndV2Sender } = await import('../src/bridge/burst-and-v2-sender.js');
  const guard = createConfigAndTokenGuard({});
  const sent = [];
  const gate = Promise.withResolvers();
  let chain = gate.promise;
  const sender = createBurstAndV2Sender({
    getCfg: () => ({ socialV2: { send: {} } }),
    getSocialV2: () => ({ conversations: new Map() }),
    getBotForKey: () => ({ call: async (_, params) => {
      sent.push(params.message.at(-1).data.text);
      return { message_id: sent.length };
    } }),
    sendChainFor: () => chain,
    rememberSendChain: (_, p) => (chain = p),
    captureSendGuard: () => () => {},
    hasKnownTokenFragment: guard.hasKnownTokenFragment,
    escapeCqText: s => s,
    rememberSelfSentMessageId() {},
    log() {},
  });
  const send = (...messages) => sender.sendMessagesV2('qq:group:12', messages, []);
  guard.rememberAgentToken('a', 'fixture-cross-bubble');
  await assert.rejects(send('fixture', '-cross'), /令牌/);
  const first = send('one');
  const blocked = assert.rejects(send('queued-sensitive-text'), /令牌/);
  const last = send('two');
  guard.rememberProtectedCredential('queued-sensitive-text');
  gate.resolve();
  await Promise.all([first, blocked, last]);
  assert.deepEqual(sent, ['one', 'two']);
});

test('Wake rate-limit floor (ambient=1, direct=5, owner DM=6), idleResetMinutes=30 default & at_only fact-check gate', async () => {
  const { DEFAULT_CONTEXT_GUARD } = await import('../src/agy-client.js');
  const { createWakePromptAndScheduler } = await import('../src/bridge/wake-prompt-and-scheduler.js');
  const { createIncomingCommandAndChatHandler } = await import('../src/bridge/incoming-command-and-chat-handler.js');

  // 1. 默认空闲换新阈值从 55 分钟调优至 30 分钟
  assert.equal(DEFAULT_CONTEXT_GUARD.idleResetMinutes, 30);
  const exampleCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.example.json'), 'utf8'));
  assert.equal(exampleCfg.agy.contextGuard.idleResetMinutes, 30);

  // 2. 唤醒限频保底：常规水群保持 1 次/分，直接点名/普通私聊 5 次/分，主人私聊 6 次/分
  const convs = new Map();
  const getState = (key) => {
    if (!convs.has(key)) {
      convs.set(key, {
        unread: [{ seq: 1, text: 'hi', receivedAt: Date.now() }],
        wakeTimes: [],
        wakeConfig: { maxWakePerHour: 120, triggers: { atMention: true, anyMessage: true } },
      });
    }
    return convs.get(key);
  };
  let delivered = [];
  const pendingWakeKeys = new Set();
  const sched = createWakePromptAndScheduler({
    TURN_BUSY_LEASE_MS: 60000,
    MAX_SEEN_MESSAGE_IDS: 100,
    cfg: { ownerQQ: '10001', socialV2: { enabled: true, wake: { maxWakePerMinute: 1, maxWakePerHour: 120 } } },
    socialV2: { paused: false, conversations: convs },
    promptQueues: new Map(),
    v2TurnStartAt: new Map(),
    collectors: new Map(),
    turnLeaseNoted: new Set(),
    replyCheckTimers: new Map(),
    pendingWakeKeys,
    pendingFactCheckByKey: new Map(),
    pendingFactCheckPrevCooldown: new Map(),
    factCheckAutoCooldown: new Map(),
    clearPendingFactCheckCooldown: () => {},
    rollbackFactCheckAutoCooldown: () => {},
    getState: () => ({ sessions: {} }),
    getCurrentMode: () => 'reserved2',
    getSelfUserId: () => '9999',
    canonicalV2Key: (k) => k,
    isSessionAllowedInCurrentMode: () => true,
    isGroupMutedNow: () => false,
    isOwnerQqSessionKey: (k) => k === 'qq:private:10001',
    isOwnerChatSessionKey: (k) => k === 'qq:private:10001',
    isOwnerPrivateSessionKey: (k) => k === 'qq:private:10001',
    getSocialV2State: getState,
    saveSocialV2State: () => {},
    armPendingWakeLease: () => {},
    disarmPendingWakeLease: () => {},
    deliverPrompt: async (key, _p, meta) => {
      delivered.push({ key, reason: meta.wakeReason });
      pendingWakeKeys.delete(key);
      return { ok: true };
    },
    log: () => {},
  });

  // 2a) 常规群水群唤醒：1 分钟内仅放行 1 次
  delivered = [];
  await sched.sendWakePromptV2('qq:group:2001', 'anyMessage');
  await sched.sendWakePromptV2('qq:group:2001', 'anyMessage');
  assert.equal(delivered.length, 1);
  if (getState('qq:group:2001').rateLimitRetryTimer) clearTimeout(getState('qq:group:2001').rateLimitRetryTimer);

  // 2b) 群内直接 @ / 引用唤醒：1 分钟内放行 5 次，第 6 次触发防轰炸限频
  delivered = [];
  for (let i = 0; i < 6; i += 1) {
    await sched.sendWakePromptV2('qq:group:2002', 'atMention');
  }
  assert.equal(delivered.length, 5);
  if (getState('qq:group:2002').rateLimitRetryTimer) clearTimeout(getState('qq:group:2002').rateLimitRetryTimer);

  // 2c) 普通好友私聊：1 分钟内放行 5 次，第 6 次限频
  delivered = [];
  for (let i = 0; i < 6; i += 1) {
    await sched.sendWakePromptV2('qq:private:3003', 'private');
  }
  assert.equal(delivered.length, 5);
  if (getState('qq:private:3003').rateLimitRetryTimer) clearTimeout(getState('qq:private:3003').rateLimitRetryTimer);

  // 2d) 主人私聊：1 分钟内放行 6 次，第 7 次限频
  delivered = [];
  for (let i = 0; i < 7; i += 1) {
    await sched.sendWakePromptV2('qq:private:10001', 'private');
  }
  assert.equal(delivered.length, 6);
  if (getState('qq:private:10001').rateLimitRetryTimer) clearTimeout(getState('qq:private:10001').rateLimitRetryTimer);

  // 3. 入站处理器端到端验证：at_only 群聊不因群友未 @ 的「真的假的」误触发基米求真，显式 @ 或「基米求真」前缀正常触发
  const scheduledWakes = [];
  const pendingFc = new Map();
  const groupSt = {
    unread: [],
    recentMessages: [],
    bootstrapSent: true,
    wakeConfig: { triggers: { atMention: true } },
  };
  const handler = createIncomingCommandAndChatHandler({
    ROOT: path.join(__dirname, '..'),
    MAX_MEDIA_COUNT: 4,
    MAX_MEDIA_STORE_PER_KEY: 20,
    DSH_CONTROL_TIMEOUT_MS: 5000,
    SILENT_MARKER: '[SILENT]',
    DIRECTION_HINT: '',
    SPACE_SPLIT_HINT: '',
    getCfg: () => ({
      ownerQQ: '10001',
      socialV2: {
        enabled: true,
        factCheck: { enabled: true, autoSniff: true },
      },
    }),
    getState: () => ({ sessions: {} }),
    getApi: () => null,
    getBot: () => null,
    getWechatBot: () => null,
    getDshReady: () => true,
    getCurrentMode: () => 'reserved2',
    getSelfUserId: () => '9999',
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
    getSocialV2: () => ({ paused: false, conversations: new Map([['qq:group:5001', groupSt]]) }),
    bumpSessionEpoch: () => {},
    agyDailySchedule: null,
    ncmTogether: null,
    extensionManager: null,
    trpgStore: null,
    convKey: (kind, id, ch = 'qq') => `${ch}:${kind}:${id}`,
    matchesPlatformScopedList: () => false,
    modeAllowed: () => true,
    allowed: () => true,
    ignoredSender: () => false,
    isSessionAllowedInCurrentMode: () => true,
    resolveGroupMemberName: async (_g, uid) => String(uid),
    resolveReplyInfo: async () => null,
    extractMediaFromSegments: () => [],
    isQuoteTargetSelf: async () => false,
    transcribeIncomingVoiceSegments: async () => ({ transcribed: false, transcripts: [] }),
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
    saveState: () => {},
    withTimeout: (p) => p,
    sendToQQ: async () => true,
    lastSendSucceeded: () => true,
    recordSentMessagesV2: () => {},
    pendingFactCheckByKey: pendingFc,
    pendingFactCheckPrevCooldown: new Map(),
    factCheckAutoCooldown: new Map(),
    factCheckStore: { lookupCache: () => null },
    repeatChain: { observe: () => ({ shouldRepeat: false }) },
    silenceJudge: { evaluateAsync: async () => ({ blocked: false, score: 0, reason: 'direct' }) },
    appendSocialV2Message: () => {},
    resolveSessionWakeOverrideV2: () => ({ preset: 'at_only' }),
    readThroughSeqV2: () => 1,
    acknowledgeMessagesV2: () => {},
    evaluateWakeTriggerV2: (_key, _st, ev) => {
      const hasAt = Array.isArray(ev?.message) && ev.message.some((s) => s?.type === 'at' && String(s.data?.qq) === '9999');
      return hasAt ? 'atMention' : null;
    },
    isDirectedWakeReason: (r) => r === 'atMention' || r === 'fact_check',
    extendPendingMessageMergeV2: () => {},
    feedSlangWindow: () => {},
    sanitizeDisplayName: (s) => String(s || ''),
    sanitizeUntrustedText: (s) => String(s || ''),
    isGroupMutedNow: () => false,
    hasAtAllWithoutExplicitSelf: () => false,
    getSocialV2State: () => groupSt,
    scheduleWakeV2: (key, reason) => { scheduledWakes.push({ key, reason }); },
    saveSocialV2State: () => {},
    appendActivity: () => {},
    log: () => {},
  });

  const fcTestCfg = {
    ownerQQ: '10001',
    socialV2: {
      enabled: true,
      factCheck: { enabled: true, autoSniff: true },
    },
  };

  // 3a) 群友在 at_only 群随口说“真的假的”（未 @ 机器人） -> 0 次唤醒
  await handler.handleIncoming('group', '5001', {
    post_type: 'message',
    message_type: 'group',
    group_id: 5001,
    user_id: 20002,
    self_id: 9999,
    message_id: 'm1',
    sender: { nickname: '路人甲' },
    message: [{ type: 'text', data: { text: '听说下周全城停水，真的假的' } }],
  }, fcTestCfg);
  assert.equal(scheduledWakes.length, 0);
  assert.equal(pendingFc.has('qq:group:5001'), false);

  // 3b) 群友显式 @ 机器人问“真的假的” -> 正常触发 fact_check 唤醒
  await handler.handleIncoming('group', '5001', {
    post_type: 'message',
    message_type: 'group',
    group_id: 5001,
    user_id: 20002,
    self_id: 9999,
    message_id: 'm2',
    sender: { nickname: '路人甲' },
    message: [
      { type: 'at', data: { qq: '9999' } },
      { type: 'text', data: { text: ' 听说下周全城停水，真的假的' } },
    ],
  }, fcTestCfg);
  assert.equal(scheduledWakes.length, 1);
  assert.equal(scheduledWakes[0].reason, 'fact_check');

  // 3c) 群友未 @ 但使用显式前缀“基米求真 ...” -> 正常触发 fact_check 唤醒
  pendingFc.clear();
  await handler.handleIncoming('group', '5001', {
    post_type: 'message',
    message_type: 'group',
    group_id: 5001,
    user_id: 20002,
    self_id: 9999,
    message_id: 'm3',
    sender: { nickname: '路人甲' },
    message: [{ type: 'text', data: { text: '基米求真 听说下周全城停水' } }],
  }, fcTestCfg);
  assert.equal(scheduledWakes.length, 2);
  assert.equal(scheduledWakes[1].reason, 'fact_check');
});
