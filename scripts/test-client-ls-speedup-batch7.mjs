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
  const result = await replay('retry', { archiveMerge: true });
  assert.equal(result.writes, 3);
  assert.equal(result.timeline.archiveFailures, 1);
  assert.equal(result.timeline.archiveWrites, 2);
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
  const clock = { receivedAt: 20, enqueuedAt: 50, slotRequestedAt: 60, slotAt: 85, sentAt: 100,
    confirmedAt: 130, textAt: 160, readyAt: 170, ackAt: 190, completedAt: 210, active: 2,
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
