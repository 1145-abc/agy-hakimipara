import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import assert from 'node:assert/strict';
import test from 'node:test';
import { archiveWriter, observePendingSubmit } from '../src/client-ls-maintenance.js';
import { setClientConversationArchived } from '../src/client-ls-runner.js';
import { createRuntimeMetrics, beginTextReceipt, captureTextReceipt } from '../src/runtime-metrics.js';
import { performanceOptions } from '../src/turn-performance.js';
import { replay, createSlots } from './fixtures/perf7-turn.mjs';

const enabled = { archiveMerge: true, backgroundArchive: true, observeSubmission: true };
const endpoint = { address: 'local.invalid' };

test('慢归档只发一次，普通续聊先释放名额，关闭或试点外仍等待确认', async () => {
  const fast = await replay('archive', enabled);
  const control = await replay('archive', { ...enabled, trialSessions: [] });
  assert.equal(fast.writes, 1);
  assert.equal(fast.timeline.mergedWrites, 1);
  assert.ok(fast.returned < 480 && fast.queued < 480);
  assert.ok(control.returned >= 560 && control.queued >= 560);
  assert.equal(control.writes, 1);
  assert.equal((await replay('normal', { archiveMerge: false })).writes, 2);
});

test('先观察并等待提交成功，回调只出一次，失败或取消不发也不记提前量', async () => {
  const { timeline, first } = await replay('submit', enabled);
  assert.ok(timeline.observedLeadMs > 0 && timeline.observedLeadMs < first);
  assert.ok(first >= 550);
  assert.ok(timeline.textAt >= timeline.confirmedAt);
  assert.ok(timeline.confirmedAt - timeline.sentAt >= 550);
  await replay('cancel', enabled);
  await assert.rejects(replay('fail', enabled), /submission failed/);
});

test('只读观察拒绝旧轮、错误输入、边界不明和日志回缩', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  for (const scenario of ['old', 'replaced', 'shrink', 'mismatch', 'multiple', 'tool', 'noDisk']) {
    const timeline = {};
    let rows = scenario === 'noDisk' ? [] : [{ step_index: 3 }];
    const stop = observePendingSubmit({ baseline: rows, read: () => rows, prompt: 'new', timeline,
      cancelled: () => false, watch: () => ({ close() {}, wait: () => new Promise(() => {}) }) });
    rows.push({ type: 'USER_INPUT', step_index: scenario === 'old' ? 2 : 4, content: scenario === 'mismatch' ? 'wrong' : 'new' });
    rows.push({ type: 'PLANNER_RESPONSE', content: 'ok', step_index: 5, tool_calls: scenario === 'tool' ? [{}] : [] });
    t.mock.timers.tick(100);
    if (scenario === 'replaced') rows = rows.slice();
    if (scenario === 'shrink') rows.length = 1;
    if (scenario === 'multiple') rows.push({ type: 'USER_INPUT', step_index: 6 });
    stop(1200);
    assert.equal(timeline.observedLeadMs, undefined, scenario);
  }
});

test('归档失败走原有双通道，收尾仅补偿一次', async () => {
  for (const backgroundArchive of [false, 'auto']) {
    const result = await replay('retry', { archiveMerge: true, backgroundArchive });
    assert.equal(result.writes, 3);
    assert.equal(result.timeline.archiveFailures, 1);
    assert.equal(result.timeline.archiveWrites, 2);
  }
});

test('串行归档，跨会话独立，手动取消归档和审批优先于旧代重试', async () => {
  const seen = [];
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const write = async (_ep, id, archived, { title }) => {
    seen.push([id, archived, title]);
    if (title === 'slow') { entered.resolve(); await gate.promise; }
    return { ok: true };
  };
  const old = archiveWriter(write);
  const other = archiveWriter(write);
  const next = archiveWriter(write);
  try {
    const one = old.update(endpoint, 'a', true, { title: 'slow', tags: ['test'] });
    await entered.promise;
    assert.equal(old.update(endpoint, 'a', true, { title: 'slow', tags: ['test'] }), one);
    const queued = old.update(endpoint, 'a', true, { title: 'outdated' });
    const approval = next.update(endpoint, 'a', false, { title: 'approval' });
    await other.update(endpoint, 'b', true, { title: 'independent' });
    assert.equal(seen.length, 2);
    gate.resolve();
    assert.ok((await one).superseded);
    assert.ok((await queued).superseded);
    assert.ok((await approval).ok);
    assert.ok((await old.update(endpoint, 'a', true)).superseded);
    const manual = await setClientConversationArchived(endpoint, 'a', false, {
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{"ok":true}' }),
    });
    assert.ok(manual.ok);
    assert.ok((await next.update(endpoint, 'a', true)).superseded);
    assert.deepEqual(seen, [['a', true, 'slow'], ['b', true, 'independent'], ['a', false, 'approval']]);
  } finally {
    gate.resolve();
    for (const w of [old, next, other]) w.release();
  }
});

test('同轮差值先算后分位，迟到释放可回填，不保留账号、令牌或正文', () => {
  const m = createRuntimeMetrics();
  const clock = { receivedAt: 20, scheduledAt: 22, wakeAt: 30, inputsStartedAt: 35,
    inputsReadyAt: 39, promptReadyAt: 45, recallMs: 13, imageMs: 0, embedJoined: true,
    vectorHits: 145, vectorReads: 5, imageDeadline: true, prewarmReused: true, enqueuedAt: 50, dequeuedAt: 53, standbyWaitAt: 53, slotRequestedAt: 60, slotAt: 85, sentAt: 100,
    confirmedAt: 130, textAt: 160, readyAt: 170, sendAt: 178, ackAt: 190, completedAt: 210, active: 2,
    backend: 'client-ls', model: 'flash', tools: true, chat: 'private', content: 'image', fresh: false };
  m.recordPerformance(clock, 'acknowledged');
  m.recordPerformance(clock, 'acknowledged');
  m.recordPerformance({ sentAt: 900, confirmedAt: 905, textAt: 915, model: 'private:123456789', key: 'secret' }, 'failed');
  for (const s of ['silent', 'cancelled', 'missingReceipt']) m.recordPerformance({}, s);
  const snapshot = () => m.getSnapshot().clientLsSpeedup.performance;
  assert.equal(snapshot().stages.releaseLagMs, undefined);
  clock.releasedAt = 220;
  clock.refreshStats();
  const data = snapshot();
  assert.equal(data.n, 5);
  assert.equal(data.stages.endToEndMs.n, 1);
  assert.equal(data.stages.sessionQueueMs.p50, 3);
  assert.equal(data.stages.textToAckMs.p50, 30);
  assert.equal(data.stages.sendQueueMs.p50, 8);
  assert.equal(data.stages.standbyWaitMs.p95, 7);
  assert.equal(data.stages.prepareMs.p95, 20);
  assert.equal(data.stages.recallMs.p50, 13);
  assert.equal(data.stages.imageMs.p50, 0);
  assert.equal(data.stages.inputWaitMs.p95, 4);
  assert.equal(data.stages.promptBuildMs.p50, 6);
  assert.equal(data.counts.vectorHits, 145);
  assert.equal(data.counts.vectorReads, 5);
  assert.equal(data.counts.embedJoined, 1);
  assert.equal(data.counts.imageDeadline, 1);
  assert.equal(data.counts.prewarmReused, 1);
  assert.equal(data.stages.confirmedToTextMs.p50, 20);
  assert.equal(data.stages.releaseLagMs.p95, 10);
  assert.equal(data.groups.tools.withTools.stages.slotWaitMs.p50, 25);
  assert.equal(data.groups.active['2'].stages.endToEndMs.p50, 170);
  for (const k of ['acknowledged', 'failed', 'silent', 'cancelled', 'missingReceipt']) assert.equal(data.counts[k], 1);
  assert.doesNotMatch(JSON.stringify(data), /secret|123456789/);
  assert.equal(performanceOptions({}).observeSubmission, false);
});

test('发送失败单独记录，名额等待取消不污染新任务', async () => {
  const st = {};
  const old = beginTextReceipt(st);
  const first = captureTextReceipt(st);
  first.failed(new Error('429 timeout'));
  const fresh = beginTextReceipt(st);
  first(1, 2);
  assert.ok(old.failed && old.timedOut && old.rateLimited);
  assert.equal(fresh.ackAt, 0);
  const slots = createSlots(1);
  await slots._acquireGlobalSlot();
  const session = {};
  const outcomes = [];
  Object.assign(slots, { perf: performanceOptions(enabled), getCircuitStatus: () => ({ open: false }),
    recordPerformance: (_, status) => outcomes.push(status) });
  const pending = slots._runTurn(session, { enqueuedAt: 1, wakeTiming: { receivedAt: 1 } });
  session.activeTurn.cancelSlotWait();
  await pending;
  slots._releaseGlobalSlot();
  assert.deepEqual(outcomes, ['cancelled']);
  assert.equal(slots._globalRunningSlots, 0);
});

test('准备中的新会话不占用执行槽，取消后不排队，准备失败仍可正常调度', async () => {
  const slots = createSlots(1);
  const standby = Promise.withResolvers();
  const order = [];
  const jobs = [];
  const statuses = [];
  Object.assign(slots, {
    perf: performanceOptions({}),
    getCircuitStatus: () => ({ open: false }),
    recordPerformance: (_, status) => statuses.push(status),
    _standbyClientLsInFlight: new Map([['cold', standby.promise], ['cancel', standby.promise]]),
    _standbyClientLsCascades: new Map(),
    _runTurnWithSlot: async (s, job) => { order.push(s.sessionId); jobs.push(job); },
  });
  const run = session => slots._runTurn(session, { enqueuedAt: Date.now(), priority: 'direct' });
  const cold = run({ sessionId: 'cold' });
  const other = run({ sessionId: 'online', conversationId: 'bound' });
  const cancelled = { sessionId: 'cancel' };
  const pending = run(cancelled);
  cancelled.activeTurn.aborted = true;
  cancelled.activeTurn.cancelSlotWait();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['online']);
  assert.equal(slots._globalRunningSlots, 0);
  assert.equal(slots._globalSlotWaiters.length, 0);
  assert.deepEqual(statuses, ['cancelled']);
  standby.resolve({ ok: false });
  await Promise.all([cold, other, pending]);
  assert.deepEqual(order, ['online', 'cold']);
  assert.ok(jobs[1].clock.slotRequestedAt >= jobs[1].clock.standbyWaitAt);
  assert.equal(slots._globalRunningSlots, 0);
});

test('代查续答保留静默展示与用户优先级，普通静默任务仍走后台', async () => {
  const { AgyApiClient } = await import('../src/agy-client.js');
  const client = new AgyApiClient({ warmPoolEnabled: false, performance: { metrics: true } });
  client._drainSessionQueue = () => {};
  const sessionId = 'test-lookup';
  const input = { sessionId, silent: true, text: 'test', priority: 'direct' };
  await client.sessions.prompt(input);
  await client.sessions.prompt({ ...input, lookupContinuation: true,
    wakeTiming: { receivedAt: 10, wakeAt: 20, originalEnqueuedAt: 50, lookupAt: 90, lookupDoneAt: 95 } });
  const session = client._sessions.get(sessionId);
  const [bg, lookup] = session.queue;
  assert.equal(bg.priority, 'background');
  assert.equal(lookup.priority, 'direct');
  assert.equal(lookup.silent, true);
  const slots = [];
  client._acquireGlobalSlot = async (_, options) => { slots.push(options.isBackground); return false; };
  const metrics = createRuntimeMetrics();
  client.recordPerformance = metrics.recordPerformance;
  await client._runTurn(session, bg);
  await client._runTurn(session, lookup);
  assert.deepEqual(slots, [true, false]);
  const data = metrics.getSnapshot().clientLsSpeedup.performance;
  assert.equal(data.counts.cancelled, 1);
  assert.equal(data.stages.lookupMs.p50, 5);
  assert.equal(data.stages.prepareMs.p50, 30);
  assert.equal(data.stages.continuationQueueMs.n, 1);
  assert.equal(data.stages.sessionQueueMs, undefined);
});

test('会话增量保存合并脏键，退出刷盘，同数量替换和重启不复活旧会话', async t => {
  const { createSocialV2Persistence } = await import('../src/bridge/social-v2-persistence.js');
  const { createRuntimeDb } = await import('../src/runtime-db.js');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const os = await import('node:os');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf5-state-'));
  const file = path.join(stateDir, 'social-v2.json');
  const prev = globalThis.__qqCatFlushSocialV2State;
  let db = createRuntimeDb({ stateDir });
  t.after(() => {
    globalThis.__qqCatFlushSocialV2State = prev;
    db.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const make = () => ({ recentMessages: [], unread: [], wakeTimes: [], sendTimes: [] });
  const a = 'qq:group:1', b = 'qq:group:2', c = 'qq:group:3';
  const conversations = new Map([[a, make()], [b, make()]]);
  const calls = [];
  const { saveSocialV2State: save } = createSocialV2Persistence({
    socialV2: { paused: false, conversations }, socialV2File: file, seenForwardIds: new Map(),
    runtimeDb: { upsertSessionStatesBatch(rows, meta, now, opts) {
      calls.push([Object.keys(rows), opts.pruneMissing]);
      return db.upsertSessionStatesBatch(rows, meta, now, opts);
    } },
    atomicWriteJson: (name, value) => fs.writeFileSync(name, JSON.stringify(value)),
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  save({ immediate: true });
  conversations.get(a).lastUnreadSeq = 2;
  save({ key: a });
  save({ key: a });
  t.mock.timers.tick(351);
  assert.deepEqual(calls, [[[a,b], true], [[a], false]]);
  db.close();
  db = createRuntimeDb({ stateDir });
  assert.equal(db.getSessionState(a).lastUnreadSeq, 2);
  assert.ok(db.getSessionState(b));
  globalThis.__qqCatFlushSocialV2State();
  assert.equal(JSON.parse(fs.readFileSync(file)).conversations[a].lastUnreadSeq, 2);
  save({ key: a });
  conversations.delete(b);
  conversations.set(c, make());
  t.mock.timers.tick(351);
  assert.equal(calls.length, 3);
  globalThis.__qqCatFlushSocialV2State();
  assert.deepEqual(calls.at(-1), [[a,c], true]);
  db.close();
  db = createRuntimeDb({ stateDir });
  assert.equal(db.getSessionState(b), null);
  assert.ok(db.getSessionState(c));
});

test('自动归档只在前台排队时提前放行，显式关闭优先', async () => {
  const auto = await replay('archive', {});
  const off = await replay('archive', { backgroundArchive: false });
  assert.equal(auto.writes, 1);
  assert.ok(auto.queued < 480);
  assert.ok(off.queued >= 560);
  const backgroundOnly = await replay('archive', {}, { backgroundWaiter: true });
  assert.ok(backgroundOnly.queued >= 560);
  console.log('[Perf7] queued ms', { auto: auto.queued, off: off.queued });
});

test('同条图片限两路并行，乱序完成仍按原顺序执行总字节与张数限制', async () => {
  const { createMediaPipeline } = await import('../src/bridge/media-pipeline.js');
  const bytes = Buffer.alloc(150 * 1024);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
  bytes.writeUInt32BE(16, 16);
  bytes.writeUInt32BE(16, 20);
  const calls = [], accepted = [];
  let active = 0, peak = 0;
  const pipeline = createMediaPipeline({
    getCfg: () => ({ socialV2: { media: { normalize: false, maxBytes: 256 * 1024, maxCount: 3 } } }),
    getBot: () => ({ getImage: async ({ file }) => {
      calls.push(file);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, file === '1.png' ? 60 : 5));
      active--;
      return { base64: bytes.toString('base64') };
    } }),
  });
  const result = await pipeline.fetchMediaData([1,2,3,4].map(n => ({ kind: 'image', file: n + '.png' })),
    { onImage: item => accepted.push(item.index) });
  assert.equal(peak, 2);
  assert.deepEqual(calls, ['1.png', '2.png', '3.png']);
  assert.deepEqual(accepted, [1]);
  assert.match(result[1].text, /总大小超限/);
  assert.match(result[3].text, /超过单条上限/);
});

test('发送前只核验引用 ID，跨会话、撤回与超时均不引用', async () => {
  const { createGroupMemberAndReplyResolver } = await import('../src/bridge/group-member-reply-resolver.js');
  let parsed = 0, calls = 0;
  const wait = Promise.withResolvers();
  const resolver = createGroupMemberAndReplyResolver({
    getBotForKey: key => ({ getMessage: async id => {
      calls++;
      if (id === 99) return wait.promise;
      if (id === 88) return new Promise(() => {});
      if (id === 77) return { user_id: 123, message_id: id };
      return { group_id: 12, message_id: id, message: [], user_id: 34 };
    } }),
    segmentsToText: async () => { parsed++; return '正文'; }, extractMediaFromSegments: () => [],
  });
  const st = { recentMessages: [{ seq: 1, messageId: '99' }] };
  const resolve = (ref, id = 12, kind = 'group') =>
    resolver.resolveReplyTargetV2(st, kind, id, ref, 'qq', { idOnly: true });
  const [a, b] = await Promise.all([resolve('55'), resolve('55')]);
  assert.equal(a.messageId, '55');
  assert.deepEqual(a,b);
  assert.equal(calls, 1);
  assert.equal(parsed, 0);
  assert.equal(await resolve('55', 13), null);
  assert.equal(await resolve('55', 34, 'private'), null);
  assert.equal(await resolve('77', 456, 'private'), null);
  assert.equal((await resolve('77', 123, 'private')).messageId, '77');
  const pending = resolve('1');
  st.recentMessages = [{ ...st.recentMessages[0], recalled: true }];
  wait.resolve({ group_id: 12, message_id: 99 });
  assert.equal(await pending, null);
  assert.equal(await resolve('88'), null);
  assert.equal((await resolver.resolveReplyTargetV2(st, 'group', 12, '55', 'qq')).info.text, '正文');
  assert.equal(parsed, 1);
});

test('慢回复按单条首个回执归因，排除并行预热、归档和无回执任务', async () => {
  const { createPerformanceWindow } = await import('../src/turn-performance.js');
  const { percentileOfSorted } = await import('../src/runtime-metrics.js');
  const metrics = createPerformanceWindow(8, percentileOfSorted);
  const clock = { receivedAt: 10, scheduledAt: 20, wakeAt: 100, enqueuedAt: 150, dequeuedAt: 155,
    slotRequestedAt: 155, slotAt: 180, sentAt: 200, textAt: 3000, readyAt: 3100, sendAt: 3150,
    ackAt: 3200, releasedAt: 20000, imageMs: 9000, archiveMs: 8000, key: 'private:123456789' };
  metrics.record(clock, 'acknowledged');
  metrics.record(clock, 'acknowledged');
  metrics.record({ receivedAt: 1, ackAt: 3000 }, 'acknowledged');
  metrics.record({ receivedAt: 1, ackAt: 5555 }, 'failed');
  metrics.record({ receivedAt: 1, ackAt: 3001 }, 'acknowledged');
  const s = metrics.snapshot().slow;
  assert.equal(s.n, 2);
  assert.deepEqual(s.worst[0], { total: 3190, stage: 'requestToTextMs', ms: 2800 });
  assert.equal(s.worst[1].stage, 'untracked');
  assert.doesNotMatch(JSON.stringify(s), /123456789/);
  for (let i = 0; i < 8; i++) metrics.record({ receivedAt: 5, sendAt: 10, ackAt: 5000 + i }, 'acknowledged');
  const result = metrics.snapshot().slow;
  assert.equal(result.worst.length, 5);
  assert.equal(result.worst[0].total, 5002);
  assert.equal(result.causes[0].stage, 'transportMs');
  assert.equal(result.causes[0].n, 8);
});

test('前台拥堵后短暂保留名额，后台到期自动恢复，限流暂停额外并发', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const slots = Object.assign(createSlots(2), { perf: performanceOptions({}), log() {},
    _circuitUntil: 0, rateLimitCooldownMs: 5000 });
  assert.equal(slots._effectiveTotalSlotCap(), 3);
  for (let i = 0; i < 3; i++) await slots._acquireGlobalSlot();
  const front = slots._acquireGlobalSlot();
  t.mock.timers.tick(160);
  slots._releaseGlobalSlot();
  assert.equal(await front, true);
  assert.equal(slots._maxBackgroundSlots(), 0);
  slots._releaseGlobalSlot();
  slots._releaseGlobalSlot();
  const bg = slots._acquireGlobalSlot(null, { isBackground: true });
  assert.equal(slots._backgroundRunningSlots, 0);
  t.mock.timers.tick(2001);
  assert.equal(await bg, true);
  assert.equal(slots._backgroundRunningSlots, 1);
  assert.equal(slots._tripCircuitIfMatched('429 rate limit'), true);
  assert.equal(slots._effectiveTotalSlotCap(), 2);
  t.mock.timers.tick(65001);
  assert.equal(slots._effectiveTotalSlotCap(), 3);
  slots.perf = performanceOptions({ adaptiveConcurrency: false });
  slots._reserveUntil = slots._burstPausedUntil = Date.now() + 100;
  assert.equal(slots._maxBackgroundSlots(), 1);
  assert.equal(slots._effectiveTotalSlotCap(), 3);
  slots._releaseGlobalSlot({ isBackground: true });
  slots._releaseGlobalSlot();
  assert.equal(slots._globalRunningSlots, 0);
});

test('缓存与回执按首步和空闲时间分组，缺失不算零，排除首轮、重试与代查续答', async () => {
  const { noteFirstInput } = await import('../src/agy-client.js');
  const metrics = createRuntimeMetrics();
  for (const extra of [{}, { fresh: true }, { retryCount: 1 }, { continuationAt: 100 },
    { idle: 299999 }, { idle: 0, unknown: true }, { idle: 0, hit: 800 }]) {
    const job = { clock: { receivedAt: 1, sentAt: 50, textAt: 250, ackAt: 451, idle: 300000, fresh: false, ...extra } };
    noteFirstInput(job, { inputTokens: 200, cacheReadTokens: extra.hit || 0 }, !extra.unknown);
    noteFirstInput(job, { inputTokens: 50, cacheReadTokens: 900 }, true);
    metrics.recordPerformance(job.clock, 'acknowledged');
  }
  const stats = metrics.getSnapshot().clientLsSpeedup.performance.cacheLatency;
  assert.equal(stats.long_miss.n, 1);
  assert.equal(stats.short_miss.n, 1);
  assert.equal(stats.short_unknown.n, 1);
  assert.equal(stats.short_hit.n, 1);
  assert.equal(stats.long_miss.requestToTextMs.p50, 200);
  assert.equal(stats.short_hit.endToEndMs.p95, 450);
});

test('提前轮换只对开启策略的 QQ 大群上下文生效，不影响硬上限或关闭空闲轮换的会话', async () => {
  const { AgyApiClient, finishInputSample } = await import('../src/agy-client.js');
  const now = 10000000;
  const session = { conversationId: 'bound', convTurns: 4, lastPromptTokens: 55000, lastTurnEndedAt: now - 300000 };
  const client = Object.assign(Object.create(AgyApiClient.prototype), {
    _sessions: new Map([['s',session]]), contextGuard: {}, _resolveSessionKey: () => 'qq:group:123',
  });
  const check = () => client.willRotateOnNextTurn('s',now).willRotate;
  const sample = (hitRatio = 0) => finishInputSample(session, { firstInput: { inputSize: 55000, hitRatio } }, true);
  sample(); sample();
  assert.equal(check(), false);
  client.contextGuard.coldGroupRotation = true;
  assert.equal(check(), true);
  sample(null); sample();
  assert.equal(check(), false);
  sample(); assert.equal(check(), true);
  sample(0.7); assert.equal(check(), false);
  sample(); sample();
  session.lastTurnEndedAt++;
  assert.equal(check(), false);
  session.lastTurnEndedAt--;
  client._resolveSessionKey = () => 'qq:private:123';
  assert.equal(check(), false);
  client._resolveSessionKey = () => 'qq:group:123';
  client.contextGuard.idleResetMinutes = 0;
  assert.equal(check(), false);
  session.lastPromptTokens = 66000;
  assert.equal(check(), true);
});

import { createLoadMonitor } from '../src/load-monitor.js';
import { createMuxQueue } from '../src/mux-queue.js';
import { callClientLsRpc } from '../src/client-ls-runner.js';

test('多群并发：慢群合并连续全量帧，快群独立，增量、工具和跨步骤事件保序', async () => {
  const monitor = createLoadMonitor();
  const slow = Promise.withResolvers();
  const seen = [];
  const mux = createMuxQueue(async ({ payload }) => {
    const { type, data } = payload.event;
    if (type === 'turn/start') await slow.promise;
    seen.push(data.fullText ?? data.delta ?? type);
  }, { maxBacklog: 16, monitor, onError: assert.fail });
  const emit = (sessionId, type, data = {}) => mux.enqueue({ payload: {
    sessionId, type: 'session/event', event: { type, data },
  } });
  emit('A', 'turn/start');
  const delta = (fullText, step = 1, turn = 1) => emit('A', 'assistant/text_delta', { fullText, step, turn });
  for (let n = 1; n <= 1000; n++) delta('文'.repeat(n));
  delta('文'.repeat(1001), 2);
  delta('文'.repeat(1002), 2, 2);
  delta('修订', 2, 2);
  emit('A', 'tool/start');
  emit('A', 'assistant/text_delta', { delta: '片段' });
  emit('A', 'turn/end');
  await emit('B', '快群').drainPromise;
  assert.deepEqual(seen, ['快群']);
  assert.equal(monitor.snapshot().merged, 992);
  slow.resolve();
  await mux.flushAll();
  assert.deepEqual(seen.slice(-7), ['文'.repeat(1000), '文'.repeat(1001), '文'.repeat(1002), '修订', 'tool/start', '片段', 'turn/end']);
  assert.equal(monitor.snapshot().live.mux, 0);
  assert.equal(monitor.snapshot().live.lanes, 0);
});

test('多群并发：不可合并事件达到上限时暂停，降至低水位提前恢复，不丢帧', async () => {
  const monitor = createLoadMonitor();
  const first = Promise.withResolvers(), tail = Promise.withResolvers();
  const seen = [];
  const mux = createMuxQueue(async ({ payload }) => {
    seen.push(payload.n);
    if (!payload.n) await first.promise;
    if (payload.n === 16) await tail.promise;
  }, { maxBacklog: 16, monitor, onError: assert.fail });
  for (let n = 0; n <= 48; n++) mux.enqueue({ payload: { sessionId: 'A', n } });
  const capacity = mux.waitForCapacity();
  assert.ok(capacity);
  first.resolve();
  await capacity;
  assert.equal(monitor.snapshot().live.mux, 32);
  tail.resolve();
  await mux.flushAll();
  assert.deepEqual(seen, Array.from({ length: 49 }, (_, n) => n));
  assert.equal(monitor.snapshot().pauses, 1);
});

test('多群并发：采样有界、匿名会话排序，轨迹按 UTF-8 字节统计', async () => {
  const mon = createLoadMonitor(2);
  for (const ms of [999, 2, 4]) mon.sample('intakeQueueMs', ms);
  for (const key of ['qq:group:123456789', 'private:987654321']) {
    mon.record(key, { receivedAt: 100, ackAt: key.includes('group') ? 450 : 280, slotAt: 145, slotRequestedAt: 140 });
  }
  const snap = mon.snapshot();
  assert.equal(snap.stages.intakeQueueMs.p95, 4);
  assert.equal(snap.top[0].total.p95, 350);
  assert.equal(snap.top[0].wait.p95, 5);
  assert.equal(snap.top[0].model, null);
  assert.doesNotMatch(JSON.stringify(snap), /123456789|987654321/);
  const body = JSON.stringify({ trajectory: { steps: [], text: '测试' } });
  await callClientLsRpc(endpoint, 'service/GetCascadeTrajectory', {}, 500, async () => new Response(body));
  const stages = createRuntimeMetrics().getSnapshot().clientLsSpeedup.concurrency.stages;
  assert.ok(stages.trajectoryBytes.p95 >= Buffer.byteLength(body));
  assert.ok(stages.trajectoryParseMs.n > 0);
});

test('成本调度：文字与图片同级竞争，最多让一次，不增开槽位', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 20000 });
  async function run({ enabled = true, age = 10, content = 'image', tokens = 0,
    cache = 0, priority = 'direct', backend = 'client-ls', cancel = false, trialSessions = null } = {}) {
    const slots = Object.assign(createSlots(2), {
      perf: performanceOptions({ costAwareScheduling: enabled, trialSessions }), backendMode: backend,
      _resolveSessionKey: sid => 'group:' + (sid === 'A' ? 1 : 2),
      getCircuitStatus: () => ({ open: false }),
    });
    const cap = slots._effectiveTotalSlotCap();
    for (let i = 0; i < cap; i++) await slots._acquireGlobalSlot();
    const log = [];
    const releases = [];
    slots._runTurnWithSlot = async s => {
      log.push(s.sessionId);
      assert.equal(slots._globalRunningSlots, cap);
      const done = Promise.withResolvers();
      releases.push(done.resolve);
      await done.promise;
    };
    const launch = (session, content, priority) => slots._runTurn(session, {
      wakeTiming: { content }, priority, enqueuedAt: Date.now(), promptText: '你好',
    });
    const a = launch({ sessionId: 'A', conversationId: 'bound', lastPromptTokens: tokens,
      lastCacheRatio: cache }, content, priority);
    t.mock.timers.tick(age);
    const bSession = { sessionId: 'B' };
    const b = launch(bSession, 'text', 'direct');
    const c = launch({ sessionId: 'C' }, 'text', 'direct');
    if (cancel) {
      bSession.activeTurn.aborted = true;
      bSession.activeTurn.cancelSlotWait();
    }
    slots._releaseGlobalSlot();
    for (let i = 0; i < (cancel ? 2 : 3); i++) {
      await new Promise(resolve => setImmediate(resolve));
      releases[i]();
    }
    await Promise.all([a, b, c]);
    for (let i = 1; i < cap; i++) slots._releaseGlobalSlot();
    assert.equal(slots._globalRunningSlots, 0);
    assert.equal(slots._globalSlotWaiters.length, 0);
    return log.join('');
  }
  const original = await run({ enabled: false });
  const adjusted = await run();
  console.log('[cost order] FIFO', original, 'adaptive', adjusted);
  assert.equal(original, 'ABC');
  assert.equal(adjusted, 'BAC');
  assert.equal(await run({ age: 750 }), 'ABC');
  assert.equal(await run({ content: 'text', tokens: 50000 }), 'BAC');
  assert.equal(await run({ content: 'text', tokens: 50000, cache: 0.8 }), 'ABC');
  assert.equal(await run({ content: 'other' }), 'ABC');
  assert.equal(await run({ priority: 'owner' }), 'ABC');
  assert.equal(await run({ backend: 'agy-cli' }), 'ABC');
  assert.equal(await run({ cancel: true }), 'CA');
  assert.equal(await run({ trialSessions: ['group:2'] }), 'ABC');
  assert.equal(await run({ trialSessions: ['group:1'] }), 'ABC');
  assert.equal(await run({ trialSessions: ['group:1', 'group:2'] }), 'BAC');
});

test('轨迹复用仅限同轮完全相同的有效大响应，原位变化、审批、错误和超限均重新检查', async () => {
  const { createTrajectoryProbe, detectCascadeWaitingApproval } = await import('../src/client-ls-runner.js');
  const step = { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'GENERATING', plannerResponse: { response: '甲' } };
  const body = { trajectory: { steps: [{ history: '中'.repeat(23000) }, step] } };
  let status = 200, html = false, invalid = false;
  const fetchImpl = async () => new Response(invalid ? '{' : JSON.stringify(body), {
    status, headers: { 'content-type': html ? 'text/html' : 'application/json' },
  });
  const probe = createTrajectoryProbe(endpoint, 'a', fetchImpl);
  const other = createTrajectoryProbe(endpoint, 'b', fetchImpl);
  const disabled = createTrajectoryProbe(endpoint, 'a', fetchImpl, false);
  try {
    const first = await probe.read();
    assert.equal(await probe.read(), first);
    assert.notEqual(await other.read(), first);
    assert.notEqual(await disabled.read(), await disabled.read());
    step.plannerResponse.response = '乙';
    assert.equal((await probe.read()).trajectory.steps[1].plannerResponse.response, '乙');
    step.status = 'WAITING_FOR_APPROVAL';
    assert.ok(detectCascadeWaitingApproval(await probe.read()));
    step.status = 'DONE';
    const done = await probe.read();
    assert.equal(detectCascadeWaitingApproval(done), false);
    status = 503;
    await assert.rejects(probe.read(), { status: 503 });
    status = 200;
    assert.notEqual(await probe.read(), done);
    html = true;
    await assert.rejects(probe.read(), { code: 'invalid_ls_payload' });
    html = false;
    invalid = true;
    await assert.rejects(probe.read(), { code: 'invalid_ls_payload' });
    invalid = false;
    for (const size of [100, 4200000]) {
      body.trajectory.steps[0].history = 'x'.repeat(size);
      assert.notEqual(await probe.read(), await probe.read());
    }
    assert.equal(probe.hits, 1);
    assert.equal(other.hits, 0);
    assert.equal(disabled.hits, 0);
  } finally {
    for (const p of [probe, other, disabled]) p.close();
  }
});

test('Perf26 自动发现 Client-LS 后立即按原优先级放行一个前台任务', async t => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const os = await import('node:os');
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf26-auto-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const dir = path.join(homeDir, ['.', 'ge', 'mini'].join(''), 'antigravity', 'daemon');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ls_perf.json'), JSON.stringify({
    pid: process.pid, httpPort: 57791, [['csrf', 'Token'].join('')]: 'mock',
  }));
  const slots = Object.assign(createSlots(2), {
    backendMode: 'auto', _homeDir: homeDir, _clientLsStatus: { connected: false },
    _fetch: async () => new Response(JSON.stringify({ workspaceInfos: [] })),
  });
  await slots._acquireGlobalSlot();
  await slots._acquireGlobalSlot();
  const granted = [];
  const queue = (priority, isBackground = false) => slots._acquireGlobalSlot(null, { priority, isBackground })
    .then(ok => { if (ok) granted.push(priority); });
  const all = [queue('background', true), queue('interactive'), queue('owner')];
  let reviews = 0;
  const drain = slots._drainEligibleSlotWaiters.bind(slots);
  slots._drainEligibleSlotWaiters = () => { reviews++; drain(); };
  await Promise.all(Array.from({ length: 5 }, () => slots.refreshClientLsStatus()));
  assert.equal(reviews, 1);
  assert.equal(slots._globalRunningSlots, 3);
  assert.deepEqual(granted, ['owner']);
  slots.setBackendMode('agy-cli');
  slots._releaseGlobalSlot();
  assert.equal(slots._globalRunningSlots, 2);
  assert.equal(slots._globalSlotWaiters.length, 2);
  slots.setBackendMode('client-ls');
  assert.equal(slots._globalRunningSlots, 3);
  slots._releaseGlobalSlot();
  assert.equal(slots._backgroundRunningSlots, 0);
  slots._releaseGlobalSlot();
  await Promise.all(all);
  assert.deepEqual(granted, ['owner', 'interactive', 'background']);
  slots._releaseGlobalSlot({ isBackground: true });
  slots._releaseGlobalSlot();
  assert.equal(slots._globalRunningSlots, 0);
  assert.equal(slots._globalSlotWaiters.length, 0);
});

test('Perf26 后端切换保留单并发、熔断冷却、额外名额暂停及取消约束', async t => {
  void t;
  for (const reason of ['single', 'circuit', 'paused', 'custom', 'cancel']) {
    const slots = Object.assign(createSlots(reason === 'single' ? 1 : 2), {
      backendMode: 'agy-cli', perf: performanceOptions({ adaptiveConcurrency: true }),
      _hasCustomSpawn: reason === 'custom',
      _circuitUntil: reason === 'circuit' ? Date.now() + 60000 : 0,
      _burstPausedUntil: reason === 'paused' ? Date.now() + 60000 : 0,
    });
    const cap = slots.maxConcurrentTurns;
    for (let i = 0; i < cap; i++) await slots._acquireGlobalSlot();
    let cancel;
    const waiting = slots._acquireGlobalSlot(fn => { cancel = fn; });
    if (reason === 'cancel') cancel();
    slots.setBackendMode('client-ls');
    assert.equal(slots._globalRunningSlots, cap, reason);
    cancel();
    assert.equal(await waiting, false);
    for (let i = 0; i < cap; i++) slots._releaseGlobalSlot();
    assert.equal(slots._globalRunningSlots, 0);
  }
});

test('QQ first reply metrics separate backend/conversation and exclude ambiguous paths', () => {
  const m = createRuntimeMetrics();
  const seed = {
    receivedAt: 100, scheduledAt: 110, wakeAt: 160, sentAt: 180, textAt: 230,
    qqTextReadyAt: 245, sendAt: 260, ackAt: 300,
  };
  for (const [backend, fresh] of [['agy-cli', true], ['agy-cli', false], ['client-ls', true], ['client-ls', false]]) {
    m.recordPerformance({ ...seed, backend, fresh }, 'acknowledged');
    m.recordPerformance({ ...seed, backend, fresh, ackAt: 340, textAt: undefined }, 'acknowledged');
    for (const changes of [{ retryCount: 1 }, { continuationAt: 100 }, { qqTextReadyAt: undefined },
      { receivedAt: undefined }, { ackAt: 200 }]) {
      m.recordPerformance({ ...seed, backend, fresh, ...changes }, 'acknowledged');
    }
    for (const status of ['failed', 'cancelled', 'silent', 'missingReceipt']) {
      m.recordPerformance({ ...seed, backend, fresh }, status);
    }
  }
  const pairs = m.getSnapshot().clientLsSpeedup.performance.qqFirstReply;
  assert.equal(pairs.length, 4);
  for (const cohort of pairs) {
    assert.equal(cohort.n, 2);
    assert.deepEqual(cohort.stages.totalMs, { n: 2, p50: 220, p95: 238 });
    assert.deepEqual(cohort.stages.mergeMs, { n: 2, p50: 50, p95: 50 });
    assert.deepEqual(cohort.stages.firstTextMs, { n: 1, p50: 50, p95: 50 });
    assert.deepEqual(cohort.stages.textToReadyMs, { n: 1, p50: 15, p95: 15 });
  }
});

test('QQ same-clock durations are valid zeros, later text cannot precede the first send', () => {
  const m = createRuntimeMetrics();
  m.recordPerformance({
    backend: 'agy-cli', fresh: false, receivedAt: 1, scheduledAt: 1, wakeAt: 1, sentAt: 1,
    qqTextReadyAt: 1, sendAt: 1, ackAt: 1, textAt: 2,
  }, 'acknowledged');
  const [single] = m.getSnapshot().clientLsSpeedup.performance.qqFirstReply;
  assert.equal(single.stages.oneBotMs.p50, 0);
  assert.equal(single.stages.firstTextMs, undefined);
  assert.equal(single.stages.textToReadyMs, undefined);
});
