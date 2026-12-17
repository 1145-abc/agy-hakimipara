import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgyApiClient } from '../src/agy-client.js';
import { executeClientLsTurn } from '../src/client-ls-runner.js';

const planner = (name, args = {}) => ({
  type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
  status: 'DONE',
  plannerResponse: { toolCalls: [{ name, args }] },
});
const tool = (status) => ({ type: 'CORTEX_STEP_TYPE_MCP_TOOL', status });
const finalStep = { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'DONE', plannerResponse: { response: '测试完成' } };
const input = { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'DONE' };

async function fixture(t, scenario, { disk = false, timeout = 80, slowTimeout = 240, viaAgyClient = false } = {}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-tool-stall-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 3 }));
  const conversationId = 'test-tool-stall';
  const transcript = path.join(homeDir, ['.', 'gemini'].join(''), 'antigravity', 'brain', conversationId,
    ['.', 'system', '_generated'].join(''), 'logs', 'transcript_full.jsonl');
  const calls = [], results = [];
  let canceled = 0;
  let submitted = false;
  let nextPoll = 0;
  let tick = 0;
  let clock = Date.now();
  const originalNow = Date.now;
  t.mock.method(Date, 'now', () => clock);
  const turnState = {};
  const fetchImpl = async (url, init) => {
    const method = String(url).split('/').pop();
    let result = {};
    if (method === 'GetWorkspaceInfos') result = { workspaceInfos: [] };
    else if (method === 'CreateConversation') {
      submitted = true;
      result = { conversationId };
    }
    else if (method === 'StartCascade') result = { cascadeId: conversationId };
    else if (method === 'SendUserCascadeMessage') {
      submitted = true;
      if (disk) {
        fs.mkdirSync(path.dirname(transcript), { recursive: true });
        fs.writeFileSync(transcript, JSON.stringify({
          type: 'PLANNER_RESPONSE', step_index: 1, tool_calls: [{ name: 'search_web', args: {} }],
        }) + '\n');
      }
    } else if (method === 'GetConversation') {
      tick = nextPoll++;
      clock += 30;
      result = { state: { runState: scenario(tick).idle ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING' } };
    } else if (method === 'GetCascadeTrajectory' && submitted) {
      const status = scenario(tick);
      result = { status: status.approval ? 'WAITING_FOR_APPROVAL' : status.idle ? 'IDLE' : 'RUNNING',
        trajectory: { steps: [input, ...status.steps] } };
    } else if (method === 'CancelCascadeInvocation') {
      assert.equal(JSON.parse(init.body).cascadeId, conversationId);
      canceled += 1;
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(result) };
  };
  try {
    if (viaAgyClient) {
      const daemonDir = path.join(homeDir, ['.', 'gemini'].join(''), 'antigravity', 'daemon');
      fs.mkdirSync(daemonDir, { recursive: true });
      fs.writeFileSync(path.join(daemonDir, 'ls_56693.json'), JSON.stringify({
        pid: process.pid, httpPort: 56693, [['csrf', 'Token'].join('')]: 'mock-ls',
      }));
      const client = new AgyApiClient({
        homeDir, dataDir: homeDir, workspaceDir: homeDir, backendMode: 'client-ls',
        fetchImpl, warmPoolEnabled: false, toolStallTimeoutMs: timeout, toolStallSlowTimeoutMs: slowTimeout,
      });
      let fallbackChecks = 0;
      let circuitTrips = 0;
      let liveStatus;
      t.mock.method(client, '_canSeamlessFallbackToExternal', () => { fallbackChecks++; return ''; });
      t.mock.method(client, '_tripCircuitIfMatched', () => { circuitTrips++; });
      client.subscribeLive(ev => { if (ev.type === 'turn_error') liveStatus = ev.status; });
      const sessionId = 'tool-stall-integration';
      await client.sessions.create({ sessionId });
      const end = new Promise(resolve => {
        const original = client._emitSessionEvent.bind(client);
        t.mock.method(client, '_emitSessionEvent', (sid, type, data) => {
          original(sid, type, data);
          if (sid === sessionId && type === 'turn/end') resolve(data);
        });
      });
      await client.sessions.prompt({ sessionId, text: 'mock' });
      const event = await end;
      return { event, canceled, fallbackChecks, circuitTrips, liveStatus };
    }
    const result = await executeClientLsTurn({
      homeDir, stateDir: '', conversationId, sessionKey: 'qq:group:42',
      endpointOverride: { address: '127.0.0.1:56692' },
      promptText: 'mock', archiveConversation: false, turnState, fetchImpl,
      timeoutMs: 15_000, pollIntervalMs: 10, approvalCheckIntervalMs: 0,
      toolStallTimeoutMs: timeout, toolStallSlowTimeoutMs: slowTimeout,
      onToolCall: (...a) => calls.push(a),
      onToolResult: (...a) => results.push(a),
    });
    return { result, calls, results, canceled };
  } catch (error) {
    return { error, calls, results, canceled };
  } finally {
    Date.now = originalNow;
  }
}

test('normal stalled tool cancels only the active conversation and reports a failed result', async t => {
  const r = await fixture(t, (i) => i >= 8
    ? { idle: true, steps: [planner('search_web'), tool('DONE'), finalStep] }
    : { steps: [planner('search_web'), tool('RUNNING')] });
  assert.equal(r.error?.toolStallTripped, true);
  assert.equal(r.error?.timedOut, undefined);
  assert.equal(r.canceled, 1);
  assert.equal(r.calls.length, 1);
  assert.equal(r.results.length, 1);
  assert.equal(r.results[0][3], true);
});

test('stalled tool also works when the planner call was read from disk transcript', async t => {
  const r = await fixture(t, i => i >= 8
    ? { idle: true, steps: [] }
    : { steps: [planner('search_web'), tool('RUNNING')] }, { disk: true });
  assert.equal(r.error?.toolStallTripped, true);
  assert.equal(r.canceled, 1);
});

test('result, slow image tool, and human approval do not trigger a premature cancellation', async t => {
  const imaging = planner('call_mcp_tool', { ToolName: 'mcp__onebot__qq_codex_generate_image' });
  const r = await fixture(t, i => i >= 11
    ? { idle: true, steps: [imaging, tool('DONE'), finalStep] }
    : { steps: [imaging, tool(i < 7 ? 'WAITING_FOR_APPROVAL' : 'RUNNING')], approval: i < 7 });
  assert.ifError(r.error);
  assert.equal(r.canceled, 0);
  assert.equal(r.result.response, '测试完成');
  assert.equal(r.results[0][3], false);
});

test('expiry can be disabled, preserving the existing turn behavior', async t => {
  const r = await fixture(t, i => i >= 9
    ? { idle: true, steps: [planner('search_web'), tool('DONE'), finalStep] }
    : { steps: [planner('search_web'), tool('RUNNING')] }, { timeout: 0 });
  assert.ifError(r.error);
  assert.equal(r.canceled, 0);
  assert.equal(r.result.response, '测试完成');
});

test('Agy client emits TOOL_STALL to the session without external fallback or a quota breaker', { timeout: 5000 }, async t => {
  const r = await fixture(t, i => i >= 8
    ? { idle: true, steps: [planner('search_web'), tool('DONE'), finalStep] }
    : { steps: [planner('search_web'), tool('RUNNING')] }, { viaAgyClient: true });
  assert.ifError(r.error);
  assert.equal(r.canceled, 1, JSON.stringify(r));
  assert.equal(r.liveStatus, 'TOOL_STALL');
  assert.equal(r.event.reason.toolStallTripped, true);
  assert.equal(r.event.reason.error.toolStallTripped, true);
  assert.equal(r.fallbackChecks, 0);
  assert.equal(r.circuitTrips, 0);
});
