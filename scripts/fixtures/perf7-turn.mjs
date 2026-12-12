import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { executeClientLsTurn } from '../../src/client-ls-runner.js';
import { AgyApiClient } from '../../src/agy-client.js';

export function createSlots(maxConcurrentTurns) {
  return Object.assign(Object.create(AgyApiClient.prototype), {
    maxConcurrentTurns, backendMode: 'client-ls',
    _globalRunningSlots: 0, _backgroundRunningSlots: 0, _globalSlotWaiters: [],
  });
}

// Only the transport is simulated. Run the real follow-up executor and queue a second foreground job.
export async function replay(scenario, perf = {}, { backgroundWaiter = false } = {}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf7-'));
  const conversationId = path.basename(homeDir);
  const dir = path.join(homeDir, ['.', 'ge', 'mini'].join(''), 'antigravity', 'brain',
    conversationId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'transcript_full.jsonl');
  const reply = '<cat-reply seq="1">收到。</cat-reply>';
  const append = row => fs.appendFileSync(file, JSON.stringify(row) + '\n');
  append({ type: 'PLANNER_RESPONSE', step_index: 0, content: 'old' });
  const slots = createSlots(1);
  await slots._acquireGlobalSlot();
  let sent, next, ack, first, idle, timer, writes = 0, sends = 0;
  const callbacks = [], updates = [], turnState = {};
  const ok = (data = {}) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
  const fetchImpl = async (url, options) => {
    const rpc = String(url).split('/').pop();
    if (rpc === 'SendUserCascadeMessage') {
      sends++;
      sent = Date.now();
      next = slots._acquireGlobalSlot(null, { isBackground: backgroundWaiter }).then(() => Date.now() - sent);
      timer = setTimeout(() => {
        append({ type: 'USER_INPUT', step_index: 1, content: JSON.parse(options.body).items[0].text });
        append({ type: 'PLANNER_RESPONSE', step_index: 2, content: reply });
        idle = true;
      }, 120);
      if (scenario === 'submit') await sleep(600);
      if (scenario === 'fail' || scenario === 'cancel') {
        await sleep(220);
        if (scenario === 'fail') throw new Error('submission failed');
        turnState.aborted = true;
      }
      ack = Date.now();
    }
    if (rpc.startsWith('UpdateConversation')) {
      writes++;
      const update = (async () => {
        if (scenario === 'archive' || scenario === 'retry') await sleep(scenario === 'archive' ? 600 : 80);
        if (scenario === 'retry' && writes <= 2) throw new Error('transient annotation failure');
        return ok({ updated: true });
      })();
      updates.push(update);
      return update;
    }
    if (rpc === 'GetConversation') return ok({ state: { runState: idle ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING' } });
    if (rpc === 'GetCascadeTrajectory') {
      const steps = [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'DONE', plannerResponse: { response: 'old' } }];
      if (sent) steps.push({ type: 'CORTEX_STEP_TYPE_USER_INPUT' });
      if (Date.now() - sent >= 50) steps.push({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: idle ? 'DONE' : 'GENERATING', plannerResponse: { response: reply } });
      return ok({ status: idle ? 'CASCADE_RUN_STATUS_IDLE' : 'CASCADE_RUN_STATUS_RUNNING', trajectory: { steps } });
    }
    return ok();
  };
  const timeline = {};
  try {
    const result = await executeClientLsTurn({
      endpointOverride: { address: 'local.invalid' }, fetchImpl, homeDir, workspaceDir: homeDir,
      stateDir: path.join(homeDir, 'state'), conversationId, sessionKey: 'qq:group:8801',
      model: 'flash', promptText: 'fixture', turnState, perf, timeline,
      hasForegroundWaiter: () => slots._globalSlotWaiters.some(w => !w.isBackground && !w.settled),
      onTextDelta(delta) { first ??= Date.now(); callbacks.push(delta); },
      onToolCall() { callbacks.push('tool'); },
    });
    const returned = Date.now() - sent;
    slots._releaseGlobalSlot();
    const queued = await next;
    slots._releaseGlobalSlot({ isBackground: backgroundWaiter });
    // The background retry can start after both primary transports settle.
    // Capture it before taking the immutable allSettled snapshot.
    if (scenario === 'retry') {
      const deadline = Date.now() + 1500;
      while (updates.length < 3 && Date.now() < deadline) await sleep(10);
    }
    const settled = await Promise.allSettled(updates);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled.filter(u => u.status === 'rejected').length, scenario === 'retry' ? 2 : 0);
    assert.equal(sends, 1);
    assert.deepEqual(callbacks, scenario === 'cancel' ? [] : [reply]);
    assert.ok(!first || first >= ack);
    return { first: first - sent, returned, queued, writes, timeline, timings: result.timings };
  } finally {
    clearTimeout(timer);
    fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 3 });
    if (scenario === 'fail' || scenario === 'cancel') {
      assert.equal(sends, 1);
      assert.deepEqual(callbacks, []);
      assert.equal(timeline.observedLeadMs, undefined);
    }
  }
}
