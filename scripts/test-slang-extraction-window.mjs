import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as immediate } from 'node:timers/promises';
import { createSlangRuntime } from '../src/bridge/slang-runtime.js';
import { normalizeSlangExtractMinMessages } from '../src/slang-learner.js';

function fixture(extractMinMessages, { enabled = true, autoExtract = true } = {}) {
  const cfg = { agentPreset: 'safe', slang: { enabled, autoExtract, extractMinMessages, extractCooldownMs: 7_200_000 } };
  const slangWindows = new Map();
  const slangExtractionCooldowns = new Map();
  const learnerWaiters = new Map();
  const learnerSessions = new Set();
  const entries = [];
  const prompts = [];
  const key = 'group:123456';
  const sessionId = 'test-learner';
  const complete = async (output = '[]') => {
    for (let i = 0; i < 20 && !learnerWaiters.get(sessionId)?.length; i += 1) await immediate();
    const waiter = learnerWaiters.get(sessionId)?.[0];
    assert.ok(waiter, 'learner must reach model wait');
    clearTimeout(waiter.timer);
    learnerWaiters.delete(sessionId);
    waiter.resolve(output);
  };
  const rt = createSlangRuntime({
    getCfg: () => cfg, getDshReady: () => true, getIsAgyBackend: () => false,
    getSlangLearnerSessionId: () => sessionId,
    readJsonSafe: () => ({ preset: 'safe', scope: key }),
    getSlangEntries: () => entries, getSlangStoreWritable: () => false,
    getApi: () => ({
      events: { follow() {} },
      sessions: { async prompt(args) { prompts.push(args.content[0].text); return { result: { ok: true } }; } },
    }),
    resolvePresetName: () => 'safe', learnerSessions, learnerWaiters,
    slangWindows, slangExtractionCooldowns, canonicalV2Key: s => s,
    maybeQueueSlangResearch() {}, log() {},
  });
  return { cfg, rt, key, slangWindows, slangExtractionCooldowns, entries, prompts, complete };
}

test('150-message threshold starts at 150 and keeps arrivals while extraction is running', async () => {
  const f = fixture(150);
  for (let i = 1; i <= 149; i += 1) f.rt.feedSlangWindow(f.key, 'sender', '消息 ' + i);
  assert.equal(f.slangWindows.get(f.key).length, 149);
  assert.equal(f.slangExtractionCooldowns.has(f.key), false);
  assert.equal(f.prompts.length, 0);

  f.rt.feedSlangWindow(f.key, 'sender', '消息 150 冰阔落');
  await immediate();
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0], /source_id="1" speaker="sender">消息 1</);
  assert.match(f.prompts[0], /source_id="150" speaker="sender">消息 150 冰阔落</);
  for (let i = 151; i <= 153; i += 1) f.rt.feedSlangWindow(f.key, 'sender', '消息 ' + i);
  await f.complete('[{"content":"冰阔落","source_id":"150"}]');
  await f.rt.queueSlangTask(() => {});
  assert.deepEqual(f.slangWindows.get(f.key).map(m => m.text), ['消息 151', '消息 152', '消息 153']);
  assert.equal(f.entries[0]?.evidence?.[0]?.text, '消息 150 冰阔落');
  assert.equal(f.prompts.length, 1, 'cooldown remains active');
});

test('configured window stays bounded, and disables still block automatic extraction', () => {
  assert.equal(normalizeSlangExtractMinMessages(undefined), 30);
  assert.equal(normalizeSlangExtractMinMessages('not-a-number'), 30);
  assert.equal(normalizeSlangExtractMinMessages(10_000), 200);
  const f = fixture(10_000, { autoExtract: false });
  for (let i = 0; i < 250; i += 1) f.rt.feedSlangWindow(f.key, 'sender', '消息 ' + i);
  assert.equal(f.slangWindows.get(f.key).length, 200);
  assert.equal(f.slangExtractionCooldowns.has(f.key), false);
  const off = fixture(150, { enabled: false });
  off.rt.feedSlangWindow(off.key, 'sender', '消息');
  assert.equal(off.slangWindows.has(off.key), false);
});
