import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgyApiClient } from '../src/agy-client.js';
import { createSessionsAndLiveRoutes } from '../src/routes/sessions-and-live.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-per-sess-test-'));

async function callRoute(handler, method, pathname, body = null, headers = {}) {
  let status = 200;
  let payload = null;
  const req = { method, headers };
  const res = {};
  const url = new URL(`http://127.0.0.1:3120${pathname}`);
  const handled = await handler(req, res, url, {
    readBody: async () => body || {},
    sendJson: (data, code = 200) => {
      status = code;
      payload = data;
    },
  });
  return { handled, status, payload };
}

try {
  // 1. AgyApiClient.setDefaultModel skips overridden session IDs
  const client = new AgyApiClient({
    stateDir: tmpDir,
    defaultModel: 'gemini-4-hydrogen',
    defaultEffort: 'low',
    log: () => {},
  });
  await client.sessions.create({ sessionId: 's-global' });
  await client.sessions.create({ sessionId: 's-custom' });
  await client.sessions.selectModel({
    sessionId: 's-custom',
    provider: 'antigravity',
    model: 'claude-opus-5-5',
    reasoningEffort: 'high',
  });
  client._sessions.get('s-global').conversationId = 'conv-global-1';
  client._sessions.get('s-custom').conversationId = 'conv-custom-1';

  client.setDefaultModel({
    model: 'gemini-4-neon',
    effort: 'medium',
    skipSessionIds: new Set(['s-custom']),
  });

  assert.equal(client._sessions.get('s-global').model, 'gemini-4-neon');
  assert.equal(client._sessions.get('s-global').effort, 'medium');
  assert.equal(client._sessions.get('s-custom').model, 'claude-opus-5-5');
  assert.equal(client._sessions.get('s-custom').effort, 'high');
  assert.equal(client._sessions.get('s-custom').conversationId, 'conv-custom-1');

  // 2. Route tests with synthetic IDs
  const cfgPath = path.join(tmpDir, 'config.json');
  const initialCfg = {
    backend: 'agy-cli',
    agy: { model: 'gemini-4-hydrogen', effort: 'low', sessionModelOverrides: {} },
    dsh: { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low' },
    allow: { groups: ['100001'], private: ['200002'] },
    ownerQQ: '200002',
    socialV2: { wake: { maxWakePerHour: 15, recommendedProbability: 0.05, sessionWakeOverrides: {} } },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(initialCfg, null, 2));

  const ctx = {
    cfg: structuredClone(initialCfg),
    state: {
      sessions: {
        'qq:group:100001': 's-custom',
        'qq:private:200002': 's-global',
      },
    },
    currentMode: 'reserved2',
    isAgyBackend: true,
    api: client,
    ROOT: tmpDir,
    readConfigObject: (p) => JSON.parse(fs.readFileSync(p, 'utf8')),
    atomicWriteJson: (p, obj) => fs.writeFileSync(p, JSON.stringify(obj, null, 2)),
    log: () => {},
    appendActivity: () => {},
    withTimeout: (p) => p,
    unwrap: (v) => v,
    DSH_CONTROL_TIMEOUT_MS: 5000,
    agyEffortOptions: () => ['low', 'medium', 'high', 'xhigh', 'max'],
    normalizeReasoningEffort: (v) => String(v || '').trim().toLowerCase(),
    modelSelectionEpoch: 1,
    modelAppliedSessions: new Map(),
    memContactsCache: {
      friendMap: new Map([['200002', { nickname: '测试好友B' }]]),
      groupMap: new Map([['100001', '测试群A']]),
    },
    seedContactsCacheFromDisk: () => {},
    getMemContactsCached: async () => ({
      friendMap: new Map([['200002', { nickname: '测试好友B' }]]),
      groupMap: new Map([['100001', '测试群A']]),
      friendPlatformMap: new Map([['qq:200002', { nickname: '测试好友B' }]]),
      groupPlatformMap: new Map([['qq:100001', '测试群A']]),
    }),
    ensureMissingGroupNames: async () => {},
    resolveSessionDisplayMeta: (key) => {
      if (key === 'qq:group:100001') return { displayName: '测试群A', groupName: '测试群A' };
      if (key === 'qq:private:200002') return { displayName: '测试好友B' };
      return {};
    },
    canonicalV2Key: (k) => (k.startsWith('qq:') || k.startsWith('wechat:') ? k : `qq:${k}`),
    socialV2: {
      conversations: new Map([
        ['qq:group:100001', { wakeConfig: { mode: 'diving', triggers: { atMention: true, probability: 0.08 } }, unread: [], recentMessages: [], wakeTimes: [] }],
        ['qq:private:200002', { wakeConfig: { mode: 'diving', triggers: { atMention: true } }, unread: [], recentMessages: [], wakeTimes: [] }],
      ]),
    },
  };
  ctx.api.fetchAvailableModels = async () => ({
    models: [
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    ],
    source: 'client-ls',
    probed: true,
  });

  const handleSessionsLive = createSessionsAndLiveRoutes(ctx);
  const handleSocialV2 = createSocialV2CoreRoutes(ctx);

  // Reject agent token calls
  const agentReject = await callRoute(
    handleSessionsLive,
    'POST',
    '/api/engine/session-model',
    { key: 'qq:group:100001', model: 'claude-opus-5-5', reasoningEffort: 'high' },
    { 'x-agent-token': 'dummy' }
  );
  assert.equal(agentReject.status, 403);

  // Set custom override for group 100001
  const setRes = await callRoute(handleSessionsLive, 'POST', '/api/engine/session-model', {
    key: 'qq:group:100001',
    model: 'claude-opus-5-5',
    reasoningEffort: 'high',
  });
  assert.equal(setRes.status, 200);
  assert.equal(setRes.payload.ok, true);
  assert.equal(setRes.payload.inherit, false);
  assert.deepEqual(setRes.payload.sessionModelOverrides['qq:group:100001'], {
    model: 'claude-opus-5-5',
    effort: 'high',
  });
  assert.equal(client._sessions.get('s-custom').model, 'claude-opus-5-5');

  const persistedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.deepEqual(persistedCfg.agy.sessionModelOverrides['qq:group:100001'], {
    model: 'claude-opus-5-5',
    effort: 'high',
  });

  // GET /api/engine/model returns sessionTargets & sessionModelOverrides
  const engRes = await callRoute(handleSessionsLive, 'GET', '/api/engine/model');
  assert.equal(engRes.status, 200);
  const grpTarget = engRes.payload.sessionTargets.find((t) => t.key === 'qq:group:100001');
  assert.ok(grpTarget);
  assert.equal(grpTarget.displayName, '测试群A');
  assert.equal(grpTarget.effectiveModel, 'claude-opus-5-5');
  assert.equal(grpTarget.effectiveEffort, 'high');

  // GET /api/socialV2/states returns modelOverride, globalModel, sessionModelOverrides
  const v2Res = await callRoute(handleSocialV2, 'GET', '/api/socialV2/states');
  assert.equal(v2Res.status, 200);
  assert.deepEqual(v2Res.payload.globalModel, { model: 'gemini-4-hydrogen', effort: 'low' });
  const v2Grp = v2Res.payload.conversations.find((c) => c.key === 'qq:group:100001');
  assert.deepEqual(v2Grp.modelOverride, { model: 'claude-opus-5-5', effort: 'high' });
  const v2Priv = v2Res.payload.conversations.find((c) => c.key === 'qq:private:200002');
  assert.equal(v2Priv.modelOverride, null);

  // Global change keeps overridden session intact
  const globRes = await callRoute(handleSessionsLive, 'POST', '/api/engine/model', {
    model: 'gemini-4-neon',
    reasoningEffort: 'medium',
  });
  assert.equal(globRes.status, 200);
  assert.equal(client._sessions.get('s-global').model, 'gemini-4-neon');
  assert.equal(client._sessions.get('s-custom').model, 'claude-opus-5-5');

  // Revert to inherit global
  const inhRes = await callRoute(handleSessionsLive, 'POST', '/api/engine/session-model', {
    key: 'qq:group:100001',
    inherit: true,
  });
  assert.equal(inhRes.status, 200);
  assert.equal(inhRes.payload.inherit, true);
  assert.equal(inhRes.payload.model, 'gemini-4-neon');
  assert.equal(inhRes.payload.reasoningEffort, 'medium');
  assert.equal(client._sessions.get('s-custom').model, 'gemini-4-neon');

  const clearedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(clearedCfg.agy.sessionModelOverrides['qq:group:100001'], undefined);

  console.log('PASS: per-session model override tests passed!');
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
}
