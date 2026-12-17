import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import { readBridgeSourceTree } from './helpers/read-bridge-source.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { hagemiPaths, resolveCrossPetArtFile } from '../sidecars/pet/lib/paths.mjs';
import {
  discoverBridgeEndpoint,
  readBridgeConversationIds,
  readLocalBridgePersona,
} from '../sidecars/pet/lib/bridge-interop.mjs';
import { DEFAULTS as PET_DEFAULTS, SettingsStore } from '../sidecars/pet/lib/settings.mjs';
import { Monitor } from '../sidecars/pet/lib/monitor.mjs';
import { buildPrompt, cleanRoleCardForDesktopPet } from '../sidecars/pet/lib/persona.mjs';
import { Chat, flatten, systemPrompt } from '../sidecars/pet/lib/chat.mjs';

import {
  buildSlangContext,
  createSlangEntry,
  extractSlangQueryTerms,
  scoreSlangContextMatch,
  selectConfirmedSlangForPrompt,
  slangScopeVisible,
  SLANG_STATUS,
} from '../src/slang-learner.js';
import { createSlangRuntime } from '../src/bridge/slang-runtime.js';
import { createWakeAndRoleHelpers } from '../src/bridge/social-v2-wake-and-role-helpers.js';
import { canonicalPlatformSessionKey as canonicalV2Key, parsePlatformKey } from '../src/platform-key.js';
import { selectRoleText } from '../src/role-card.js';
import { buildOwnerRecentCrossChannelDialog, DESKTOP_PET_SESSION_KEY } from '../src/desktop-pet.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import { createSessionsAndLiveRoutes } from '../src/routes/sessions-and-live.js';
import { createDesktopPetRoutes } from '../src/routes/desktop-pet.js';
import { createMusicRoutes } from '../src/routes/music.js';
import { evaluateScopedMcpAccess, executeHostLookup, sniffWakePromptIntents } from '../src/v2-hybrid-speedup.js';

const MOCK_ORIGIN = `${'ht'}${'tp'}://example.invalid`;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function invokeRoute(handler, { method = 'GET', urlPath = '/', headers = {}, body = null, remoteAddress = `${'127.0'}.0.1`, isLoopback = undefined } = {}) {
  const url = new URL(`${MOCK_ORIGIN}${urlPath}`);
  let statusCode = 200;
  let jsonPayload = null;
  const req = { method, headers, socket: { remoteAddress } };
  const res = {
    writeHead(code) { statusCode = code; },
    end(raw) {
      if (raw && jsonPayload === null) {
        try { jsonPayload = JSON.parse(String(raw)); } catch {}
      }
    },
  };
  const handled = await handler(req, res, url, {
    readBody: async () => (body ?? {}),
    sendJson: (payload, code = 200) => {
      statusCode = code;
      jsonPayload = payload;
    },
    ...(typeof isLoopback === 'boolean' ? { isLoopback } : {}),
  });
  return { handled, statusCode, body: jsonPayload };
}

test('Fix 1: sidecars/pet/lib/paths.mjs honors agy-hakimipara-datadir.json pointer (UTF-8 BOM & sidecar mode)', (t) => {
  const tmpRoot = makeTempDir('hakimi-pet-datadir-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const fakeHome = path.join(tmpRoot, 'home');
  const dotGemDir = path.join(fakeHome, ['.', 'gemini'].join(''));
  const customDataDir = path.join(tmpRoot, 'external-drive', 'hakimipara-data');
  const customStateDir = path.join(customDataDir, 'state');
  const customArtDir = path.join(customStateDir, 'pet-assets', 'crosspet-art');

  fs.mkdirSync(dotGemDir, { recursive: true });
  fs.mkdirSync(customArtDir, { recursive: true });

  const pointerFile = path.join(dotGemDir, 'agy-hakimipara-datadir.json');
  fs.writeFileSync(pointerFile, `\uFEFF${JSON.stringify({ dataDir: customDataDir })}\n`, 'utf8');
  fs.writeFileSync(path.join(customArtDir, 'idle.webp'), Buffer.from('RIFFxxxxWEBPVP8 ', 'utf8'));
  fs.writeFileSync(
    path.join(customStateDir, 'pet-host.json'),
    JSON.stringify({ port: 39123, petUrl: `${MOCK_ORIGIN}:39123/pet?token=demo123` }),
    'utf8',
  );

  const paths = hagemiPaths({ QQ_CAT_SIDECAR_MODE: '1' }, fakeHome);

  assert.equal(paths.qqCatDataDir, path.resolve(customDataDir));
  assert.equal(paths.bridgeStateDirs[0], path.resolve(customStateDir));
  assert.equal(paths.artInstallDir, path.resolve(customArtDir));

  const resolvedArt = resolveCrossPetArtFile('idle.webp', { env: { QQ_CAT_SIDECAR_MODE: '1' }, home: fakeHome });
  assert.ok(resolvedArt);
  assert.equal(resolvedArt.filePath, path.join(path.resolve(customArtDir), 'idle.webp'));

  const endpoint = discoverBridgeEndpoint(paths.bridgeStateDirs);
  assert.deepEqual(endpoint, {
    port: 39123,
    token: 'demo123',
    stateDir: path.resolve(customStateDir),
  });
});

test('Fix 2: /api/socialV2/slang/query searches across all confirmed manual entries beyond injectMax (8)', async (t) => {
  const tmpDir = makeTempDir('hakimi-slang-query-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const entries = [];
  for (let i = 1; i <= 15; i += 1) {
    const entry = createSlangEntry({
      content: `猫猫黑话${String(i).padStart(2, '0')}`,
      meaning: i === 14 ? '指深夜偷偷吃冻干被发现' : `第 ${i} 条群内梗含义`,
      usage: '日常调侃',
      example: `他又在猫猫黑话${String(i).padStart(2, '0')}了`,
      scope: 'global',
      status: SLANG_STATUS.CONFIRMED,
      source: 'manual',
    });
    entry.count = 1;
    entry.updatedAt = new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString();
    entries.push(entry);
  }

  let slangList = entries;
  const cfg = { slang: { enabled: true, injectMax: 8 } };
  const slangRt = createSlangRuntime({
    STATE_DIR: tmpDir,
    SLANG_FILE: path.join(tmpDir, 'slang.json'),
    SLANG_SESSION_FILE: path.join(tmpDir, 'slang-session.json'),
    getCfg: () => cfg,
    getApi: () => ({}),
    getIsAgyBackend: () => true,
    getDshReady: () => false,
    getCurrentMode: () => 'reserved2',
    getSlangEntries: () => slangList,
    setSlangEntries: (next) => { slangList = next; },
    getSlangStoreWritable: () => true,
    getSlangLearnerSessionId: () => '',
    setSlangLearnerSessionId: () => {},
    slangWindows: new Map(),
    slangExtractionCooldowns: new Map(),
    slangSubmitTimes: new Map(),
    learnerSessions: new Set(),
    learnerCollectors: new Map(),
    canonicalV2Key,
    readJsonSafe: () => null,
    atomicWriteJson: () => {},
    log: () => {},
  });

  const wakeInjected = slangRt.confirmedSlangListV2('qq:group:888888');
  assert.equal(wakeInjected.length, 8);
  assert.equal(wakeInjected[0].content, '猫猫黑话15');

  const mediaHandler = createSocialV2MediaRoutes({
    cfg,
    canonicalV2Key,
    confirmedSlangListV2: slangRt.confirmedSlangListV2,
    agentTokenOk: () => true,
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
  });

  const byTerm = await invokeRoute(mediaHandler, {
    method: 'GET',
    urlPath: `/api/socialV2/slang/query?key=qq:group:888888&q=${encodeURIComponent('黑话14')}`,
  });
  assert.equal(byTerm.statusCode, 200);
  assert.equal(byTerm.body.ok, true);
  assert.equal(byTerm.body.total, 1);
  assert.equal(byTerm.body.entries[0].content, '猫猫黑话14');
  assert.match(byTerm.body.block, /猫猫黑话14/);

  const byMeaning = await invokeRoute(mediaHandler, {
    method: 'GET',
    urlPath: `/api/socialV2/slang/query?key=qq:group:888888&q=${encodeURIComponent('吃冻干')}`,
  });
  assert.equal(byMeaning.body.total, 1);
  assert.equal(byMeaning.body.entries[0].content, '猫猫黑话14');

  const allRes = await invokeRoute(mediaHandler, {
    method: 'GET',
    urlPath: '/api/socialV2/slang/query?key=qq:group:888888',
  });
  assert.equal(allRes.body.total, 15);
  assert.match(allRes.body.block, /猫猫黑话01/);
  assert.match(allRes.body.block, /猫猫黑话15/);
});

test('Fix 3 (Issue #47): bare group:<id> resolves qq:group:<id> read-only state safely & live/inject aligns CLI bound prompt', async (t) => {
  const tmpDir = makeTempDir('hakimi-issue47-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const socialV2 = {
    conversations: new Map([
      ['qq:group:981533881', { agentToken: 't_qq_981', wakeConfig: { mode: 'active' } }],
      ['qq:group:10001', { agentToken: 't_qq_dup' }],
      ['wechat:group:10001', { agentToken: 't_wx_dup' }],
      ['wechat:group:20002', { agentToken: 't_wx_only' }],
    ]),
  };

  const resolveSessionPlatform = (rawKey) => {
    const p = parsePlatformKey(rawKey);
    if (!p) return { ok: false };
    if (p.explicit) return { ok: true, platform: p.platform, kind: p.kind, id: p.id, key: `${p.platform}:${p.kind}:${p.id}` };
    if (p.id === '10001') return { ok: false, ambiguous: true };
    return { ok: false };
  };

  const helpers = createWakeAndRoleHelpers({
    ROLES_DIR: path.join(tmpDir, 'roles'),
    ROLE_STATE_FILE: path.join(tmpDir, 'current-role.json'),
    ROLE_INJECT_FILE: path.join(tmpDir, 'role-inject.json'),
    SESSION_WAKE_PRESETS: {},
    getCfg: () => ({}),
    getSocialV2: () => socialV2,
    seenForwardIds: new Set(),
    forwardMediaRefs: new Map(),
    getRoleInjectMaxChars: () => 2000,
    sanitizeForwardId: (x) => String(x || ''),
    canonicalV2Key,
    parsePlatformKey,
    resolveSessionPlatform,
    normalizeOwnerProactiveState: (x) => x,
    rememberAgentToken: () => {},
    saveSocialV2State: () => {},
    cancelReplyCheckV2: () => {},
    cancelProactiveCheckV2: () => {},
    scheduleProactiveCheckV2: () => {},
    setupSleepTimerV2: () => {},
    selectHybridMemories: () => [],
    sanitizeUntrustedText: (s) => String(s ?? ''),
    readRoleState: () => ({ role: null }),
    resolveSessionRole: () => null,
    sanitizeRoleName: (s) => String(s ?? ''),
    selectRoleText,
    truncateText: (s) => String(s ?? ''),
    atomicWriteJson: () => {},
  });

  const beforeSize = socialV2.conversations.size;
  const hitQq = helpers.findSocialV2StateReadOnly('group:981533881');
  assert.equal(hitQq?.agentToken, 't_qq_981');
  assert.equal(socialV2.conversations.size, beforeSize);

  assert.equal(helpers.findSocialV2StateReadOnly('group:10001'), null);
  assert.equal(helpers.findSocialV2StateReadOnly('qq:group:10001')?.agentToken, 't_qq_dup');
  assert.equal(helpers.findSocialV2StateReadOnly('wechat:group:10001')?.agentToken, 't_wx_dup');

  assert.equal(helpers.findSocialV2StateReadOnly('group:20002'), null);
  assert.equal(helpers.findSocialV2StateReadOnly('wechat:group:20002')?.agentToken, 't_wx_only');

  const delivered = [];
  const state = {
    sessions: {
      'group:981533881': 'sid-legacy-981533881',
    },
  };
  const liveHandler = createSessionsAndLiveRoutes({
    cfg: { allow: { groups: ['981533881'], private: [] }, wechat: { enabled: false } },
    state,
    currentMode: 'reserved2',
    dshReady: true,
    isAgyBackend: true,
    api: {},
    qqEntityIds: { groups: new Set(['981533881']), friends: new Set() },
    wechatEntityIds: { groups: new Set(), friends: new Set() },
    resolveSessionPlatform: (k) => (k === 'group:981533881' ? { ok: true, platform: 'qq', kind: 'group', id: '981533881', key: 'qq:group:981533881' } : resolveSessionPlatform(k)),
    sessionTransportMap: new Map(),
    socialV2,
    social: { silentTurns: new Map() },
    modeAllowed: () => true,
    allowed: () => true,
    resolveSessionRole: () => null,
    readRoleState: () => ({ role: null }),
    roleForWake: () => ({ full: false, text: '' }),
    selfIdentityTextV2: () => '',
    getSocialV2State: (k) => helpers.getSocialV2State(k),
    isCliProcessIdentityBound: () => true,
    buildV2TargetTokenHeader: (k) => `【目标会话】${k}\n\n`,
    deliverPrompt: async (deliverKey, promptText) => {
      delivered.push({ deliverKey, promptText });
      return { ok: true };
    },
    ensureSession: async (deliverKey) => state.sessions[deliverKey] || `new-${deliverKey}`,
    log: () => {},
    appendActivity: () => {},
  });

  const injectRes = await invokeRoute(liveHandler, {
    method: 'POST',
    urlPath: '/api/live/inject',
    body: { key: 'group:981533881', text: '跟大家打个招呼' },
  });
  assert.equal(injectRes.statusCode, 200);
  assert.equal(injectRes.body.ok, true);
  assert.equal(injectRes.body.key, 'qq:group:981533881');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].deliverKey, 'group:981533881');
  assert.match(delivered[0].promptText, /【目标会话】qq:group:981533881/);
  assert.match(delivered[0].promptText, /参数 key="qq:group:981533881"，可省略 token/);
  assert.doesNotMatch(delivered[0].promptText, /并带上会话令牌/);

  const mcpSrc = fs.readFileSync(new URL('../src/mcp-onebot-safe.js', import.meta.url), 'utf8');
  const slangBlock = mcpSrc.slice(mcpSrc.indexOf("'qq_slang_query'"), mcpSrc.indexOf("'qq_slang_query'") + 450);
  assert.match(slangBlock, /token:\s*z\.string\(\)\.describe\(/);
  assert.doesNotMatch(slangBlock, /token:\s*z\.string\(\)\.min\(1\)/);
});

test('Fix 4A (Issue #46): pet defaults contextLevel to minimal, migrates v2 settings, and ignores bridge client-ls trajectories', async (t) => {
  const tmpDir = makeTempDir('hakimi-issue46-privacy-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  assert.equal(PET_DEFAULTS.ai.contextLevel, 'minimal');

  const v2File = path.join(tmpDir, 'settings-v2.json');
  fs.writeFileSync(v2File, JSON.stringify({ version: 2, ai: { contextLevel: 'snippets' } }), 'utf8');
  const migratedStore = new SettingsStore(v2File);
  assert.equal(migratedStore.value.ai.contextLevel, 'minimal');

  const v3File = path.join(tmpDir, 'settings-v3.json');
  fs.writeFileSync(v3File, JSON.stringify({ version: 3, ai: { contextLevel: 'snippets' } }), 'utf8');
  const optInStore = new SettingsStore(v3File);
  assert.equal(optInStore.value.ai.contextLevel, 'snippets');

  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, 'client-ls-registry.json'),
    JSON.stringify({ conversationIds: ['cat-reg-conv-1'] }),
    'utf8',
  );
  const regSet = readBridgeConversationIds([stateDir]);
  assert.equal(regSet.has('cat-reg-conv-1'), true);

  let currentLevel = 'minimal';
  const emittedEvents = [];
  let latestFacts = null;

  const mockTrajectories = {
    'cat-reg-conv-1': {
      status: 'CASCADE_RUN_STATUS_RUNNING',
      stepCount: 3,
      lastModifiedTime: '2026-12-13T04:00:00Z',
      annotations: { title: 'Untitled' },
    },
    'cat-title-conv-2': {
      status: 'CASCADE_RUN_STATUS_RUNNING',
      stepCount: 4,
      lastModifiedTime: '2026-12-13T04:00:01Z',
      annotations: { title: '[QQ猫猫] qq:group:123456' },
    },
    'cat-prompt-conv-3': {
      status: 'CASCADE_RUN_STATUS_RUNNING',
      stepCount: 2,
      lastModifiedTime: '2026-12-13T04:00:02Z',
      annotations: { title: 'New Conversation' },
    },
    'user-ide-conv-4': {
      status: 'CASCADE_RUN_STATUS_RUNNING',
      stepCount: 2,
      lastModifiedTime: '2026-12-13T04:00:03Z',
      annotations: { title: 'Demo Coding Task' },
    },
  };

  const mockSteps = {
    'cat-prompt-conv-3': [
      {
        type: 'CORTEX_STEP_TYPE_USER_INPUT',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: { createdAt: '2026-12-13T04:00:02Z' },
        userInput: { userResponse: '【目标会话】qq:private:359179515' },
      },
    ],
    'user-ide-conv-4': [
      {
        type: 'CORTEX_STEP_TYPE_USER_INPUT',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: { createdAt: '2026-12-13T04:00:03Z' },
        userInput: { userResponse: '请帮我优化这段布局样式' },
      },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: { createdAt: '2026-12-13T04:00:04Z' },
        plannerResponse: {
          response: '好的，正在检查组件文件。',
          toolCalls: [{ name: 'view_file' }],
        },
      },
    ],
  };

  const ls = {
    async call(method, params) {
      if (method === 'GetAllCascadeTrajectories') return { trajectorySummaries: mockTrajectories };
      if (method === 'GetCascadeTrajectorySteps') return { steps: mockSteps[params.cascadeId] || [] };
      throw new Error(`unexpected method ${method}`);
    },
  };

  const monitor = new Monitor({
    ls,
    onEvent: (ev) => emittedEvents.push(ev),
    onFacts: (f) => { latestFacts = f; },
    getIgnoredIds: () => readBridgeConversationIds([stateDir]),
    getContextLevel: () => currentLevel,
  });

  await monitor.poll();
  assert.equal(latestFacts.running, 1);
  assert.equal(latestFacts.focus?.id, 'user-ide-conv-4');
  assert.equal(latestFacts.lastTool, 'view_file');
  assert.equal(latestFacts.title, '');
  assert.equal(latestFacts.userText, '');
  assert.equal(latestFacts.agentText, '');
  assert.equal(emittedEvents.some((e) => e.id?.startsWith('cat-')), false);

  mockTrajectories['user-ide-conv-4'] = {
    ...mockTrajectories['user-ide-conv-4'],
    status: 'CASCADE_RUN_STATUS_IDLE',
  };
  await monitor.poll();
  const turnEnd = emittedEvents.find((e) => e.type === 'turn_end' && e.id === 'user-ide-conv-4');
  assert.ok(turnEnd);
  assert.equal(turnEnd.title, '');
  assert.equal(turnEnd.userText, '');
  assert.equal(turnEnd.agentText, '');

  currentLevel = 'titles';
  mockTrajectories['user-ide-conv-4'].status = 'CASCADE_RUN_STATUS_RUNNING';
  mockTrajectories['user-ide-conv-4'].stepCount = 3;
  await monitor.poll();
  assert.equal(latestFacts.title, 'Demo Coding Task');
  assert.equal(latestFacts.userText, '');
  assert.equal(latestFacts.agentText, '');
});

test('Fix 4B & 4C (Issue #46): desktop pet inherits active Console role card & shares zero-keyword short-term context bidirectionally', async (t) => {
  const tmpDir = makeTempDir('hakimi-issue46-persona-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const stateDir = path.join(tmpDir, 'state');
  const rolesDir = path.join(tmpDir, 'roles');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(rolesDir, { recursive: true });

  const roleMarkdown = [
    '# 雪奈',
    '你是冷静温柔的银发少女「雪奈」，称呼用户为“老师”，说话简洁克制，句尾绝不带“喵”。',
    '',
    '## 分条方式 〔一代〕',
    '用空格分隔多条消息，不说话时输出 [SILENT]。',
    '',
    '## 表情包体系 〔二代〕',
    '发言请调用 qq_send_message 并传入 readThroughSeq。',
  ].join('\n');

  fs.writeFileSync(path.join(stateDir, 'current-role.json'), JSON.stringify({ role: '雪奈' }), 'utf8');
  fs.writeFileSync(path.join(rolesDir, '雪奈.md'), roleMarkdown, 'utf8');

  const localPersona = readLocalBridgePersona([stateDir]);
  assert.ok(localPersona);
  assert.equal(localPersona.roleName, '雪奈');
  assert.equal(localPersona.displayName, '雪奈');
  assert.match(localPersona.roleCard, /银发少女「雪奈」/);
  assert.match(localPersona.roleCard, /称呼用户为“老师”/);
  assert.doesNotMatch(localPersona.roleCard, /qq_send_message|\[SILENT\]|空格分隔/);

  const sys = systemPrompt({
    language: 'zhs',
    facts: ['[近期跨端·QQ私聊] 主人：今晚十点提醒我烤曲奇'],
    bridgePersona: localPersona,
  });
  assert.match(sys, /【当前角色】雪奈/);
  assert.match(sys, /称呼用户为“老师”/);
  assert.doesNotMatch(sys, /你是「哈基米」/);
  assert.doesNotMatch(sys, /保持哈基米的人设，称呼用户为“大号猫猫”/);

  const flat = flatten(sys, [{ role: 'user', text: '刚才我跟你说几点来着？' }], 'zhs', localPersona);
  assert.match(flat, /主人: 刚才我跟你说几点来着？\n雪奈:$/);
  assert.doesNotMatch(flat, /大号猫猫:/);

  const bubblePrompt = buildPrompt({
    language: 'zhs',
    situation: '一个大任务刚刚完成',
    facts: ['现在: 周六 21:30'],
    bridgePersona: localPersona,
  });
  assert.match(bubblePrompt, /【当前角色】雪奈/);
  assert.doesNotMatch(bubblePrompt, /称呼用户一律用“大号猫猫”/);

  const defaultSys = systemPrompt({ language: 'zhs', facts: [], bridgePersona: null });
  assert.match(defaultSys, /你是「哈基米」/);

  const nowMs = Date.now();
  const socialV2 = {
    conversations: new Map([
      ['qq:private:359179515', {
        recentMessages: [
          { sender: '闲潭', userId: '359179515', plain: '今晚十点提醒我烤曲奇', isSelf: false, ts: nowMs - 30_000 },
          { sender: '雪奈', userId: '999', plain: '记下了，老师，十点准时提醒你。', isSelf: true, ts: nowMs - 25_000 },
        ],
      }],
      ['wechat:private:wxid_owner_01', {
        recentMessages: [
          { sender: '闲潭', userId: 'wxid_owner_01', plain: '顺便明早八点叫我起床', isSelf: false, ts: nowMs - 15_000 },
        ],
      }],
      [DESKTOP_PET_SESSION_KEY, {
        recentMessages: [
          { sender: '主人', userId: '359179515', plain: '备用书签夹在第三页了', isSelf: false, ts: nowMs - 5_000 },
        ],
      }],
    ]),
  };

  const petRoute = createDesktopPetRoutes({
    STATE_DIR: stateDir,
    cfg: {
      ownerQQ: '359179515',
      wechat: { ownerWechatId: 'wxid_owner_01' },
      socialV2: { memoryV2: { enabled: true } },
    },
    socialV2,
    isOwnerPrivateSessionKey: (k) => k === 'qq:private:359179515' || k === 'wechat:private:wxid_owner_01' || k === DESKTOP_PET_SESSION_KEY,
    resolveSessionRole: () => '雪奈',
    readRoleState: () => ({ role: '雪奈' }),
    currentRoleHintV2: () => cleanRoleCardForDesktopPet(roleMarkdown),
    sharedMemory: {
      buildPromptInjection: () => '【共享记忆（主人私密层）】\n- 老师不喝加糖美式',
    },
    sqliteMemory: {
      recall: () => [{ category: '偏好', content: '老师喜欢抹茶曲奇' }],
    },
    desktopPetRuntime: {
      readConfig: () => ({ syncMemoryWithChat: true, petName: '哈基米' }),
      getStatus: () => ({
        workStatus: 'idle',
        interop: { ownerQq: '359179515', ownerWechatId: 'wxid_owner_01' },
      }),
    },
  });

  const recallRes = await invokeRoute(petRoute, {
    method: 'POST',
    urlPath: '/api/pet/interop/recall',
    body: { query: '刚才那边聊的事你记住了吗' },
  });
  assert.equal(recallRes.statusCode, 200);
  assert.equal(recallRes.body.ok, true);
  assert.equal(recallRes.body.persona?.roleName, '雪奈');
  const joinedRecall = recallRes.body.lines.join('\n');
  assert.match(joinedRecall, /\[近期跨端·QQ私聊\] 主人：今晚十点提醒我烤曲奇/);
  assert.match(joinedRecall, /\[近期跨端·微信私聊\] 主人：顺便明早八点叫我起床/);
  assert.match(joinedRecall, /\[共享记忆\] 老师不喝加糖美式/);
  assert.match(joinedRecall, /\[猫的记忆·偏好\] 老师喜欢抹茶曲奇/);

  const forQqWake = buildOwnerRecentCrossChannelDialog({
    socialV2,
    currentKey: 'qq:private:359179515',
    ownerQq: '359179515',
    ownerWechatId: 'wxid_owner_01',
    nowMs,
  });
  assert.match(forQqWake.block, /\[桌面桌宠\] 主人：备用书签夹在第三页了/);
  assert.match(forQqWake.block, /\[微信私聊\] 主人：顺便明早八点叫我起床/);
  assert.doesNotMatch(forQqWake.block, /\[QQ私聊\]/);

  let capturedPrompt = '';
  const chat = new Chat({
    ls: {
      async call(method, params) {
        if (method === 'GetModelResponse') {
          capturedPrompt = params.prompt;
          return { response: 'happy|老师，十点烤曲奇和明早八点起床我都记着呢。' };
        }
        throw new Error(`unexpected ${method}`);
      },
    },
    models: {
      configs: [{ label: 'Gemini 4 Hydrogen (Low)', id: 'MODEL_H2', remaining: 0.9 }],
      async refresh() { return this.configs; },
      resolve() { return this.configs[0]; },
    },
    getSettings: () => PET_DEFAULTS,
    getLanguage: () => 'zhs',
    getFacts: () => [],
    getExtraFacts: async () => ({ lines: recallRes.body.lines, persona: recallRes.body.persona }),
    tmpDir,
  });
  const replyMsg = await chat.send({ text: '刚才那边说的两件事你都记住了吗？' });
  assert.equal(replyMsg.role, 'model');
  assert.equal(chat.state().roleName, '雪奈');
  assert.match(capturedPrompt, /【当前角色】雪奈/);
  assert.match(capturedPrompt, /今晚十点提醒我烤曲奇/);
  assert.match(capturedPrompt, /主人: 刚才那边说的两件事你都记住了吗？\n雪奈:$/);
});

test('Fix 5: /api/music/agent/* gateway allowlist, isLoopback propagation & qq_share_music target/allowed signatures', async () => {
  const gatewaySrc = fs.readFileSync(new URL('../src/bridge/console-server-runtime.js', import.meta.url), 'utf8');
  assert.match(gatewaySrc, /url\.pathname\.startsWith\('\/api\/music\/agent\/'\)/, 'gateway agentAllowed must permit /api/music/agent/');
  assert.match(gatewaySrc, /bridgeRouter\(req,\s*res,\s*url,\s*\{\s*readBody,\s*sendJson,\s*closedAgentMedia,\s*isLoopback\s*\}\)/, 'gateway must forward isLoopback to bridgeRouter');

  const bridgeSrc = readBridgeSourceTree();
  assert.match(bridgeSrc, /'\/api\/music\/agent\/listen'/);
  assert.match(bridgeSrc, /'\/api\/music\/agent\/search'/);

  const allowedCalls = [];
  const sharedCards = [];
  const cfgObj = { allow: { groups: ['888888'], private: [] }, socialV2: { tools: { music: true } } };
  const musicRoute = createMusicRoutes({
    cfg: cfgObj,
    canonicalV2Key,
    v2ToolEnabled: (name) => name === 'music',
    agentTokenOk: (k, tok) => k === 'qq:group:888888' && tok === 't_music_888',
    resolveSessionPlatform: (k) => (k === 'group:888888' ? { ok: true, platform: 'qq', kind: 'group', id: '888888', key: 'qq:group:888888' } : { ok: false }),
    allowed: (kind, id, cfgArg, plat) => {
      allowedCalls.push({ kind, id: String(id), hasCfg: cfgArg === cfgObj, plat });
      return cfgArg === cfgObj && kind === 'group' && String(id) === '888888' && plat === 'qq';
    },
    botPermissions: {
      evaluate: () => ({ allowed: true }),
    },
    hasKnownTokenFragment: () => false,
    shouldAuditKey: () => true,
    musicClient: {
      listenMusic: async (target) => ({
        ok: true,
        song: { platformName: '网易云音乐', title: target, artists: '周杰伦' },
        audio: { available: true, status: 'ready' },
      }),
      searchMusic: async (query, opts) => ({
        ok: true,
        query,
        platform: opts.platform,
        items: [{ id: '186016', title: '晴天' }],
      }),
    },
    shareMusicCardV2: async (resolvedKey, target, opts) => {
      sharedCards.push({ resolvedKey, target, opts });
      return { ok: true, key: resolvedKey, target, platform: opts.platform };
    },
    log: () => {},
    appendActivity: () => {},
  });

  // 1) music_listen works over loopback (even when helpers.isLoopback is omitted, falling back to req.socket.remoteAddress)
  const listenRes = await invokeRoute(musicRoute, {
    method: 'GET',
    urlPath: `/api/music/agent/listen?target=${encodeURIComponent('晴天')}`,
    headers: { 'x-agent-token': 't_music_888', 'x-agent-call': '1' },
  });
  assert.equal(listenRes.statusCode, 200);
  assert.equal(listenRes.body.ok, true);
  assert.equal(listenRes.body.song.title, '晴天');

  // 2) music_search works over loopback and blocks non-loopback
  const searchRes = await invokeRoute(musicRoute, {
    method: 'GET',
    urlPath: `/api/music/agent/search?query=${encodeURIComponent('晴天')}&platform=netease`,
    headers: { 'x-agent-token': 't_music_888', 'x-agent-call': '1' },
    isLoopback: true,
  });
  assert.equal(searchRes.statusCode, 200);
  assert.equal(searchRes.body.items[0].title, '晴天');

  const nonLoopbackRes = await invokeRoute(musicRoute, {
    method: 'GET',
    urlPath: '/api/music/agent/search?query=test',
    remoteAddress: '192.168.1.55',
  });
  assert.equal(nonLoopbackRes.statusCode, 403);

  // 3) qq_share_music accepts music service platform='netease' (not mistaken for IM platform!), validates bare/explicit key, and passes 4-arg ctx.allowed(kind, id, ctx.cfg, platform)
  const shareRes = await invokeRoute(musicRoute, {
    method: 'POST',
    urlPath: '/api/music/agent/share',
    headers: { 'x-agent-token': 't_music_888', 'x-agent-call': '1' },
    isLoopback: true,
    body: {
      key: 'group:888888',
      target: '晴天 周杰伦',
      platform: 'netease',
      comment: '这首前奏一响就回去了',
      throughSeq: 42,
    },
  });
  assert.equal(shareRes.statusCode, 200);
  assert.equal(shareRes.body.ok, true);
  assert.equal(allowedCalls.length, 1);
  assert.deepEqual(allowedCalls[0], { kind: 'group', id: '888888', hasCfg: true, plat: 'qq' });
  assert.equal(sharedCards.length, 1);
  assert.equal(sharedCards[0].resolvedKey, 'qq:group:888888');
  assert.equal(sharedCards[0].opts.platform, 'netease');

  // 4) Agent headers cannot access console-only /api/music/config
  const adminBlocked = await invokeRoute(musicRoute, {
    method: 'POST',
    urlPath: '/api/music/config',
    headers: { 'x-agent-token': 't_music_888' },
    isLoopback: true,
    body: { enabled: false },
  });
  assert.equal(adminBlocked.statusCode, 403);

  // 5) Scoped MCP intent gate recognizes /api/music/agent/share and broader song recommendation phrases
  const sniff = sniffWakePromptIntents({ unreadMessages: [{ text: '猫猫给我推荐一首好听的歌吧' }] });
  assert.equal(sniff.needsMusic, true);
  const gated = evaluateScopedMcpAccess({
    boundKey: 'qq:group:888888',
    requestedKey: 'qq:group:888888',
    toolName: '/api/music/agent/share',
    turnPolicy: { enforceActionGate: true, allowedCategories: [] },
  });
  assert.equal(gated.allowed, false);
  const unlocked = evaluateScopedMcpAccess({
    boundKey: 'qq:group:888888',
    requestedKey: 'qq:group:888888',
    toolName: '/api/music/agent/share',
    turnPolicy: { enforceActionGate: true, allowedCategories: ['music'] },
  });
  assert.equal(unlocked.allowed, true);
});

const ISSUE48_DECOY_SONGS = [
  { id: 19869614, name: '22', ar: [{ name: 'Taylor Swift' }], al: { name: 'Red' }, dt: 232000, fee: 0 },
  { id: 150565, name: '二十二', ar: [{ name: '陶喆' }], al: { name: '黑色柳丁' }, dt: 262000, fee: 0 },
  { id: 441491828, name: 'Barricades', ar: [{ name: 'Hiroyuki Sawano' }, { name: 'mpi' }], al: { name: 'Attack on Titan' }, dt: 258000, fee: 0 },
];

function makeIssue48JsonResp(obj, status = 200) {
  const txt = typeof obj === 'string' ? obj : JSON.stringify(obj);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(),
    text: async () => txt,
    json: async () => JSON.parse(txt),
  };
}

test('Issue #48 (1): 反爬蜜罐歌单识别与关键词相关性评分严格拦截无关歌曲，保留真实搜歌需求', async () => {
  const {
    filterAndRankMusicCandidates,
    isNeteaseDecoySongList,
    scoreMusicCandidateRelevance,
  } = await import('../src/ncm-together.js');

  assert.equal(isNeteaseDecoySongList(ISSUE48_DECOY_SONGS, '夏夜晚风 伍佰'), true);
  assert.equal(isNeteaseDecoySongList(ISSUE48_DECOY_SONGS, 'Plastic Love 竹内玛莉亚'), true);
  assert.equal(isNeteaseDecoySongList(ISSUE48_DECOY_SONGS, '二十二 陶喆'), false);
  assert.equal(isNeteaseDecoySongList(ISSUE48_DECOY_SONGS, '22 Taylor Swift'), false);

  assert.equal(scoreMusicCandidateRelevance({ title: '22', artists: 'Taylor Swift' }, '夏夜晚风 伍佰'), 0);
  assert.equal(scoreMusicCandidateRelevance({ title: '二十二', artists: '陶喆' }, '夏夜晚风 伍佰'), 0);

  const ranked = filterAndRankMusicCandidates([
    { id: '1', title: '夏夜晚风 (DJ版)', artists: '某主播', isVip: false },
    { id: '2', title: '夏夜晚风', artists: '伍佰 & China Blue', isVip: true },
    { id: '150565', title: '二十二', artists: '陶喆', isVip: false },
  ], '夏夜晚风 伍佰', 5);
  assert.equal(ranked.length, 2, '无关的陶喆《二十二》必须被彻底剔除');
  assert.equal(ranked[0].id, '2', '原唱 VIP《夏夜晚风 - 伍佰 & China Blue》必须排在非 VIP DJ 翻唱之前');
});

test('Issue #48 (2): weapiPost 兼容空响应体 ACK、瞬时断连自动重试，且路由层绝不抛出 Unexpected end of JSON input', async (t) => {
  const { createNcmTogetherManager } = await import('../src/ncm-together.js');
  const { createNcmTogetherRoutes } = await import('../src/routes/ncm-together.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ncm-48-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const stateFile = path.join(tmpDir, 'ncm-together.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    cookie: 'MUSIC_U=mock_u_tok; __csrf=mock_csrf_1',
    account: { userId: '88001', nickname: '测试听歌小号', vipType: 11 },
    room: {
      roomId: 'room_48_test',
      active: true,
      songId: '1001',
      name: '旧曲目',
      artist: '歌手A',
      queueIds: ['1001', '1002'],
      playMode: 'ORDER_LOOP',
      playing: true,
    },
  }), 'utf8');

  let transientTriggered = false;
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('/weapi/listen/together/sync/list/command/report')) {
      if (!transientTriggered) {
        transientTriggered = true;
        throw new TypeError('fetch failed');
      }
      return makeIssue48JsonResp('', 200);
    }
    if (u.includes('/weapi/listen/together/play/command/report')) {
      return makeIssue48JsonResp('', 200);
    }
    if (u.includes('/weapi/v3/song/detail')) {
      return makeIssue48JsonResp({
        code: 200,
        songs: [{ id: 25706282, name: '夏夜晚风', ar: [{ name: '伍佰 & China Blue' }], al: { name: '白鸽' }, dt: 215000, fee: 1 }],
      });
    }
    return makeIssue48JsonResp({ code: 200 });
  };

  const mgr = createNcmTogetherManager({
    stateFile,
    cacheDir: path.join(tmpDir, 'cache'),
    getConfig: () => ({ enabled: false, processHookEnabled: false }),
    fetchImpl: mockFetch,
  });
  t.after(() => mgr.stopProcessHook());

  const routeConfig = { ncm: { enabled: false }, socialV2: {} };
  const route = createNcmTogetherRoutes({
    ncmTogether: mgr,
    cfg: routeConfig,
    ROOT: tmpDir,
    agentTokenOk: () => true,
    log: () => {},
  });

  const queueRequest = {
    method: 'POST',
    urlPath: '/api/ncm/agent/queue',
    body: { action: 'next', songId: '25706282' },
  };
  const blocked = await invokeRoute(route, queueRequest);
  assert.equal(blocked.handled, true);
  assert.equal(blocked.statusCode, 403, '关闭一起听后旧 MCP 调用不得触发切歌');
  assert.equal(transientTriggered, false);
  assert.equal(mgr.getState().room.songId, '1001');

  // 只启用 HTTP 路由场景；模拟管理器继续关后台心跳，避免干扰故障重试断言。
  routeConfig.ncm.enabled = true;
  const res = await invokeRoute(route, queueRequest);
  assert.equal(res.handled, true);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body?.ok, true, `空响应体切歌必须成功，实际: ${JSON.stringify(res.body)}`);
  assert.equal(res.body?.songId, '25706282');
  assert.equal(res.body?.song?.name, '夏夜晚风');
  assert.equal(transientTriggered, true, '瞬时 fetch failed 应触发自动重试恢复');
  assert.equal(mgr.getState().room.songId, '25706282');
});

test('Issue #48 (3): 无参 next 自动切房间队列下一首、兼容 LIST_LOOP/SINGLE_LOOP 模式与多级跨语种搜歌回退', async (t) => {
  const { createNcmTogetherManager } = await import('../src/ncm-together.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ncm-next-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const stateFile = path.join(tmpDir, 'ncm-together.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    cookie: 'MUSIC_U=mock_u_tok; __csrf=mock_csrf_2',
    room: {
      roomId: 'room_next_test',
      active: true,
      songId: '5001',
      queueIds: [],
      playMode: 'ORDER_LOOP',
      playing: true,
    },
  }), 'utf8');

  let cloudsearchCalls = 0;
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('/weapi/listen/together/sync/playlist/get')) {
      return makeIssue48JsonResp({
        code: 200,
        data: {
          playlist: { playMode: 'ORDER_LOOP', displayList: { result: [5001, 5002, 5003] } },
          playCommand: { targetSongId: 5001, playStatus: 'PLAY', progress: 12000 },
        },
      });
    }
    if (u.includes('/weapi/listen/together/play/command/report') || u.includes('/weapi/listen/together/sync/list/command/report')) {
      return makeIssue48JsonResp({ code: 200 });
    }
    if (u.includes('/weapi/v3/song/detail')) {
      return makeIssue48JsonResp({
        code: 200,
        songs: [{ id: 5002, name: 'Plastic Love', ar: [{ name: '竹内まりや' }], al: { name: 'VARIETY' }, dt: 296000 }],
      });
    }
    if (u.includes('/weapi/cloudsearch/get/web')) {
      cloudsearchCalls += 1;
      if (cloudsearchCalls === 1) return makeIssue48JsonResp({ code: -460, message: 'Cheating' });
      return makeIssue48JsonResp({ code: 200, result: { songs: [] } });
    }
    if (u.includes('/weapi/search/get')) {
      if (cloudsearchCalls <= 2) {
        return makeIssue48JsonResp({ code: 200, result: { songs: ISSUE48_DECOY_SONGS } });
      }
      return makeIssue48JsonResp({
        code: 200,
        result: {
          songs: [
            { id: 22707008, name: 'Plastic Love', artists: [{ name: '竹内まりや', alias: ['竹内玛莉亚'] }], album: { name: 'VARIETY' }, duration: 296000 },
            { id: 990001, name: 'Plastic Love (伴奏)', artists: [{ name: '群星' }], album: { name: '伴奏合集' }, duration: 296000 },
          ],
        },
      });
    }
    return makeIssue48JsonResp({ code: 200 });
  };

  const mgr = createNcmTogetherManager({
    stateFile,
    cacheDir: path.join(tmpDir, 'cache'),
    getConfig: () => ({ enabled: false, processHookEnabled: false }),
    fetchImpl: mockFetch,
  });
  t.after(() => mgr.stopProcessHook());

  const nextRes = await mgr.controlQueue({ action: 'next' });
  assert.equal(nextRes.ok, true, `无参 next 应直接切到队列下一首: ${JSON.stringify(nextRes)}`);
  assert.equal(nextRes.songId, '5002');
  assert.equal(mgr.getState().room.songId, '5002');

  const modeList = await mgr.controlQueue({ action: 'mode', playMode: 'LIST_LOOP' });
  assert.equal(modeList.ok, true);
  assert.equal(modeList.playMode, 'ORDER_LOOP');
  const modeSingle = await mgr.controlQueue({ action: 'mode', playMode: 'SINGLE_LOOP' });
  assert.equal(modeSingle.ok, true);
  assert.equal(modeSingle.playMode, 'SINGLE_LOOP');

  const searchRes = await mgr.controlQueue({ action: 'search', query: 'Plastic Love 竹内玛莉亚' });
  assert.equal(searchRes.ok, true);
  assert.ok(searchRes.items.length >= 1);
  assert.equal(searchRes.items[0].songId, '22707008');
  assert.equal(searchRes.items[0].name, 'Plastic Love');
});

test('Issue #48 (4): 通用音乐搜索 createMusicClient 升级 weapi 并彻底过滤网易云反爬蜜罐歌单', async (t) => {
  const { createMusicClient } = await import('../src/music-client.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-music-48-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('music.163.com')) {
      return makeIssue48JsonResp({ code: 200, result: { songs: ISSUE48_DECOY_SONGS } });
    }
    if (u.includes('u.y.qq.com/cgi-bin/musicu.fcg')) {
      return makeIssue48JsonResp({
        req: {
          data: {
            body: {
              song: {
                list: [{
                  id: 1023456,
                  mid: '003wXiaYeWanFeng',
                  name: '夏夜晚风',
                  singer: [{ name: '伍佰 & China Blue' }],
                  album: { mid: '001Alb', name: '白鸽' },
                  interval: 215,
                  pay: { pay_play: 1 },
                }],
              },
            },
          },
        },
      });
    }
    return makeIssue48JsonResp({});
  };

  const client = createMusicClient({
    dataDir: tmpDir,
    fetchImpl: mockFetch,
    validateUrlImpl: async (raw) => ({ url: new URL(raw) }),
  });

  const neOnly = await client.searchMusic('夏夜晚风 伍佰', { platform: 'netease', limit: 5 });
  assert.equal(neOnly.ok, true);
  assert.deepEqual(neOnly.items, []);

  const autoRes = await client.searchMusic('夏夜晚风 伍佰', { platform: 'auto', limit: 5 });
  assert.equal(autoRes.ok, true);
  assert.equal(autoRes.items.length, 1);
  assert.equal(autoRes.items[0].title, '夏夜晚风');
  assert.match(autoRes.items[0].artists, /伍佰/);
});

test('Issue #51: <cat-reply> 极速标签与流式首气泡支持自动转语音判定、默认关闭 sendVoice 工具兼容及失败无重发兜底', async () => {
  const { createMuxAndNoticeRuntime } = await import('../src/bridge/mux-and-notice-runtime.js');

  const sentBatches = [];
  const recordedBatches = [];
  const spokenCalls = [];
  let speakBehavior = 'voice_ok';
  const ackedByKey = new Map();

  const makeConvState = () => ({
    unread: [{ seq: 77, userId: '223344', sender: '阿杰', text: '猫猫早上好呀！', isSelf: false }],
    recentMessages: [],
    sendTimes: [],
    wakeConfig: { mode: 'diving', infinite: true, noActionCount: 0, triggers: { atMention: true } },
    lastActionAt: 0,
    lastAiReplyAt: 0,
  });
  const convMap = new Map([
    ['qq:group:510001', makeConvState()],
    ['qq:group:510002', makeConvState()],
    ['qq:group:510003', makeConvState()],
  ]);

  let pushEnvelope = null;
  const eventQueue = [];
  let stopPumpErr = false;

  const mockApi = {
    events: {
      follow() {},
      async *mux() {
        while (!stopPumpErr) {
          if (eventQueue.length > 0) {
            yield eventQueue.shift();
          } else {
            await new Promise((resolve) => { pushEnvelope = resolve; });
          }
        }
        throw new Error('stop_issue51_mux');
      },
    },
    getSessionContextStats: () => ({ exists: false }),
  };

  const emitEv = (sessionId, type, data) => {
    eventQueue.push({
      rpcId: `ev51-${Date.now()}-${eventQueue.length}`,
      payload: {
        type: 'session/event',
        sessionId,
        event: { seq: eventQueue.length + 1, time: Date.now(), type, data },
      },
    });
    if (pushEnvelope) {
      const fn = pushEnvelope;
      pushEnvelope = null;
      fn();
    }
  };

  const reverse = new Map([
    ['sess-51-ok', 'qq:group:510001'],
    ['sess-51-fb', 'qq:group:510002'],
    ['sess-51-err', 'qq:group:510003'],
  ]);
  const stateObj = {
    sessions: {
      'qq:group:510001': 'sess-51-ok',
      'qq:group:510002': 'sess-51-fb',
      'qq:group:510003': 'sess-51-err',
    },
  };

  const runtime = createMuxAndNoticeRuntime({
    APPROVE_WORDS: new Set(['通过']),
    REJECT_WORDS: new Set(['拒绝']),
    DSH_CONTROL_TIMEOUT_MS: 2000,
    SILENT_TURN_TIMEOUT_MS: 60000,
    SILENT_MARKER: '[SILENT]',
    getCfg: () => ({
      questionTimeoutMs: 30000,
      socialV2: {
        fastPath: { enabled: true, streamFirstBubble: true },
        send: { burstEnabled: true, burstMaxMessages: 5, maxMessageChars: 300, fastReturnAfterFirst: true },
        voice: { enabled: true, tts: { enabled: true } },
        smartChime: { groupAutoVoiceProb: 1, privateAutoVoiceProb: 1, autoVoiceMaxChars: 42 },
        sticker: { enabled: false },
        kaomoji: { enabled: false },
        wake: { preSleepWaitEnabled: false },
      },
    }),
    getState: () => stateObj,
    getApi: () => mockApi,
    getIsAgyBackend: () => true,
    getCurrentMode: () => 'reserved2',
    getSocial: () => ({ silentTurns: new Map(), exitingSessions: new Set() }),
    getSocialV2: () => ({ paused: false, conversations: convMap }),
    getSlangEntries: () => [],
    reverse,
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
    markReadCalledKeys: new Set(),
    wakeConfigUpdatedKeys: new Set(),
    wakeConfigMissCount: new Map(),
    pendingWakeKeys: new Set(['qq:group:510001', 'qq:group:510002', 'qq:group:510003']),
    activeTurnReadOnlyLeases: new Map(),
    hostLookupUsedKeys: new Set(),
    activeWaits: new Map(),
    sqliteMemory: {},
    elasticRollover: null,
    botPermissions: {
      evaluate: () => ({ allowed: true }),
      resetTurnCounters: () => {},
    },
    runtimeMetrics: { recordTurnOutcome: () => {} },
    withTimeout: (p) => p,
    convKey: (kind, id) => `qq:${kind}:${id}`,
    canonicalV2Key: (k) => k,
    saveSocialV2State: () => {},
    getSocialV2State: (k) => convMap.get(k),
    sendToQQ: async () => {},
    sendBurstToQQ: async () => {},
    planSocialTimeline: (t) => ({ main: [t] }),
    lastSendSucceeded: () => true,
    markTurnStarted: () => {},
    markTurnDelivered: () => {},
    refreshMode: async () => {},
    refreshPresetList: async () => {},
    reconcileSessionPolicies: () => {},
    handleSessionSnapshot: async () => {},
    recordSessionUsage: () => {},
    isCurrentSession: (k, sid) => stateObj.sessions[k] === sid,
    isSendToolName: () => false,
    sanitizeToolArgs: (x) => x,
    appendToolLog: () => {},
    v2SessionAllowed: () => true,
    // 默认配置下 socialV2.tools.sendVoice 为 false，极速标签自动转语音仍须与 qq_send_message 一致正常生效
    v2ToolEnabled: (toolName) => toolName !== 'sendVoice',
    shouldBlockSilentReply: () => false,
    shouldAuditKey: () => true,
    hasKnownTokenFragment: () => false,
    isSleepingConfigV2: () => true,
    preSleepWaitBlockedV2: () => false,
    readThroughSeqV2: () => 77,
    requestedReadThroughSeqV2: (_st, { throughSeq }) => Number(throughSeq) || 77,
    acknowledgeMessagesV2: (st, seq) => {
      for (const [k, v] of convMap.entries()) {
        if (v === st) ackedByKey.set(k, seq);
      }
      return 1;
    },
    ensureWakeableV2: () => {},
    cancelReplyCheckV2: () => {},
    scheduleReplyCheckV2: () => {},
    resolveReplyTargetV2: async () => ({ messageId: '88001' }),
    sendStickerV2: async () => ({ messageId: '99001' }),
    speakVoiceV2: async (key, text) => {
      spokenCalls.push({ key, text, mode: speakBehavior });
      if (speakBehavior === 'voice_ok') {
        return { ok: true, fallbackText: false, cleanText: text };
      }
      if (speakBehavior === 'internal_fallback') {
        // 模拟 speakVoiceV2 内部已降级发送文字并记录
        return { ok: true, fallbackText: true, cleanText: text };
      }
      throw new Error('TTS engine offline');
    },
    autoVoiceRng: () => 0.1,
    computeGapsV2: (msgs) => msgs.slice(1).map(() => 10),
    sendMessagesV2: async (key, bubbles) => {
      sentBatches.push({ key, bubbles: [...bubbles] });
      const res = [...bubbles];
      res.messageIds = bubbles.map((_, i) => `m51_${sentBatches.length}_${i}`);
      return res;
    },
    recordSentMessagesV2: (key, msgs) => {
      recordedBatches.push({ key, msgs: [...msgs] });
    },
    armPendingWakeLease: () => {},
    disarmPendingWakeLease: () => {},
    clearAllPendingWakeLeases: () => {},
    deliverPrompt: async () => ({ ok: true }),
    buildWakeReminderPromptV2: () => '',
    defaultWakeConfigV2: () => ({ mode: 'diving', infinite: true }),
    replayPendingWakeReasonsV2: () => {},
    onOwnerProactiveTurnEndedV2: () => {},
    onOwnerRawSleepTagV2: () => {},
    isSilentMarker: () => false,
    isSocialEnabled: () => false,
    socialState: () => ({ phase: 'idle' }),
    isTimerWakeReason: () => false,
    reportTurnFailure: async () => {},
    cleanupOrphanLearnerSession: () => {},
    resetThinkingGuardWakeConfig: () => {},
    isInternalSummaryOutput: () => false,
    onStreamFinally: () => {},
    sleep: async () => {
      stopPumpErr = true;
      throw new Error('stop_issue51_pump');
    },
    appendActivity: () => {},
    log: () => {},
  });

  const pumpPromise = runtime.pumpMux().catch(() => {});
  const waitForCond = async (pred, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 12));
    }
  };

  // Case 1: 开启自动转语音时，流式阶段不提前抢发文字气泡，turn/end 命中自动转语音仅调用 speakVoiceV2
  const xml1 = '<cat-reply seq="77">早安喵呜</cat-reply>';
  emitEv('sess-51-ok', 'turn/start', { turn: 1, guidedWake: true });
  emitEv('sess-51-ok', 'assistant/text_delta', {
    turn: 1,
    step: 1,
    delta: xml1,
    fullText: xml1,
  });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(sentBatches.filter((b) => b.key === 'qq:group:510001').length, 0, '自动转语音会话严禁在流式阶段抢发文字');

  emitEv('sess-51-ok', 'assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: xml1 }] },
  });
  emitEv('sess-51-ok', 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  await waitForCond(() => ackedByKey.get('qq:group:510001') === 77);

  assert.equal(spokenCalls.filter((c) => c.key === 'qq:group:510001').length, 1);
  assert.equal(spokenCalls[0].text, '早安喵呜');
  assert.equal(sentBatches.filter((b) => b.key === 'qq:group:510001').length, 0, '语音发送成功后不应再发文字气泡');

  // Case 2: speakVoiceV2 内部已降级发送文字 ({ ok: true, fallbackText: true }) 时，外层绝不二次调用 sendMessagesV2 或 recordSentMessagesV2
  speakBehavior = 'internal_fallback';
  emitEv('sess-51-fb', 'turn/start', { turn: 1 });
  emitEv('sess-51-fb', 'assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: xml1 }] },
  });
  emitEv('sess-51-fb', 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  await waitForCond(() => ackedByKey.get('qq:group:510002') === 77);

  assert.equal(spokenCalls.filter((c) => c.key === 'qq:group:510002').length, 1);
  assert.equal(sentBatches.filter((b) => b.key === 'qq:group:510002').length, 0, 'speakVoiceV2 内部降级文字后外层严禁双发');
  assert.equal(recordedBatches.filter((b) => b.key === 'qq:group:510002').length, 0, 'speakVoiceV2 内部已记录文字，外层严禁重复记录');

  // Case 3: speakVoiceV2 抛异常时自动回退到外层 sendMessagesV2 发送一次文字
  speakBehavior = 'throw_err';
  emitEv('sess-51-err', 'turn/start', { turn: 1 });
  emitEv('sess-51-err', 'assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: xml1 }] },
  });
  emitEv('sess-51-err', 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  await waitForCond(() => ackedByKey.get('qq:group:510003') === 77);

  const errTextBatches = sentBatches.filter((b) => b.key === 'qq:group:510003');
  assert.equal(errTextBatches.length, 1, 'speakVoiceV2 抛错时应安全回退一次文字发送');
  assert.deepEqual(errTextBatches[0].bubbles, ['早安喵呜']);

  stopPumpErr = true;
  if (pushEnvelope) pushEnvelope();
  await pumpPromise;
});

test('Issue #50: Windows 下 botAgyHome 引导终端 -EncodedCommand 免引号拆词与 .pbtxt 凭据识别同步', async (t) => {
  const {
    buildIsolatedAgyLoginCommand,
    buildWindowsDetachedLoginSpawnSpec,
    inspectBotAgyHomeCredentials,
    syncBotAgyHomeCredentials,
  } = await import('../src/agy-client.js');

  const winLoginCmd = buildIsolatedAgyLoginCommand({
    binaryPath: 'C:\\Users\\Alice Smith\\AppData\\Local\\agy\\bin\\agy.exe',
    botAgyHome: 'D:\\Hakimi Data\\bot-agy-home',
    platform: 'win32',
  });
  const spec = buildWindowsDetachedLoginSpawnSpec(winLoginCmd);
  assert.equal(spec.command, 'cmd.exe');
  assert.equal(spec.options.windowsVerbatimArguments, true);
  assert.deepEqual(spec.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.doesNotMatch(spec.args[3], /Isolated/, 'cmd start 窗口标题必须为空字符串 ""，严禁出现未转义空格标题导致找不到文件 Isolated');
  assert.match(spec.args[3], /^"start "" powershell\.exe -NoExit -NoProfile -EncodedCommand [A-Za-z0-9+/=]+"$/);

  const decodedCmd = Buffer.from(spec.encodedCommand, 'base64').toString('utf16le');
  assert.equal(decodedCmd, winLoginCmd, 'UTF-16LE Base64 解码结果必须与带空格路径的 PowerShell 登录命令逐字一致');

  const tmpDir = makeTempDir('hakimi-win32-creds-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const fakeDesktopHome = path.join(tmpDir, 'desktop-home');
  const fakeBotHome = path.join(tmpDir, 'data-root', 'bot-agy-home');
  const agyStateDir = path.join(fakeDesktopHome, '.gemini', 'antigravity');
  fs.mkdirSync(agyStateDir, { recursive: true });
  fs.writeFileSync(path.join(agyStateDir, 'jetski_state.pbtxt'), 'user_logged_in: true\naccount_tier: "ultra"\n', 'utf8');
  fs.writeFileSync(path.join(agyStateDir, 'antigravity_state.pbtxt'), 'onboarding_completed: true\n', 'utf8');

  // 非 Windows 平台仅凭 pbtxt 不视为独立 OAuth 文件，但在 win32 平台（凭据存于 Windows Credential Manager）必须识别为已就绪
  const posixInspect = inspectBotAgyHomeCredentials(fakeDesktopHome, { platform: 'darwin' });
  assert.equal(posixInspect.hasCredentials, false);

  const winDesktopInspect = inspectBotAgyHomeCredentials(fakeDesktopHome, { platform: 'win32' });
  assert.equal(winDesktopInspect.hasCredentials, true);
  assert.ok(winDesktopInspect.credentialFiles.some((f) => f.endsWith('jetski_state.pbtxt')));

  const syncRes = syncBotAgyHomeCredentials({
    sourceHomeDir: fakeDesktopHome,
    targetHomeDir: fakeBotHome,
    dataDir: path.join(tmpDir, 'data-root'),
    platform: 'win32',
  });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.desktopHasCredentials, true);
  assert.equal(syncRes.hasCredentials, true);
  assert.ok(fs.existsSync(path.join(fakeBotHome, '.gemini', 'antigravity', 'jetski_state.pbtxt')));
  assert.ok(fs.existsSync(path.join(fakeBotHome, '.gemini', 'antigravity', 'antigravity_state.pbtxt')));
});

test('Issue #49: 桌宠双向写入跨端共享记忆（标签隐藏提取 + 显式口令兜底 + 私密层隔离）及聊天沙箱禁调 desktop_* 指引', async (t) => {
  const { parseChatReply } = await import('../sidecars/pet/lib/chat.mjs');
  const { createSharedMemoryStore } = await import('../src/shared-memory.js');
  const { decide } = await import('../cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs');

  // 1) parseChatReply 提取 [记住: ...] / [remember: ...] 并从桌宠可见气泡文本中干净剥离
  const parsedZhs = parseChatReply('happy|好呀主人，我已经记下来啦！[记住: 主人周三出差且不吃香菜]', 'zhs');
  assert.equal(parsedZhs.mood, 'happy');
  assert.equal(parsedZhs.text, '好呀主人，我已经记下来啦！');
  assert.deepEqual(parsedZhs.memories, ['主人周三出差且不吃香菜']);

  const parsedEn = parseChatReply('love|Got it, big cat! [remember: Owner prefers iced Americano without sugar]', 'en');
  assert.equal(parsedEn.mood, 'love');
  assert.equal(parsedEn.text, 'Got it, big cat!');
  assert.deepEqual(parsedEn.memories, ['Owner prefers iced Americano without sugar']);

  // 2) POST /api/pet/interop/record 同时支持显式 memories 数组与用户“记住…”口令兜底，写入 owner 私密层与 sqliteMemory
  const tmpDir = makeTempDir('hakimi-issue49-mem-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const sharedMemory = createSharedMemoryStore({
    filePath: path.join(tmpDir, 'shared-memory.json'),
  });
  const sqliteFacts = [];
  const bubbles = [];
  const petConvState = { lastUnreadSeq: 0, recentMessages: [] };

  const petRoute = createDesktopPetRoutes({
    STATE_DIR: tmpDir,
    cfg: {
      ownerQQ: '10001',
      socialV2: { memoryV2: { enabled: true } },
    },
    sharedMemory,
    sqliteMemory: {
      addFact: (fact) => sqliteFacts.push(fact),
      recordEvent: () => {},
    },
    getSocialV2State: () => petConvState,
    saveSocialV2State: () => {},
    desktopPetRuntime: {
      readConfig: () => ({ syncMemoryWithChat: true, petName: '哈基米' }),
      pushBubble: (b) => bubbles.push(b),
      getStatus: () => ({ workStatus: 'idle', interop: { ownerQq: '10001' } }),
    },
  });

  const rec1 = await invokeRoute(petRoute, {
    method: 'POST',
    urlPath: '/api/pet/interop/record',
    body: {
      userText: '下周五我要去上海看展，帮我记一下',
      replyText: '好呀，记在小本本上啦！',
      memories: ['主人下周五要去上海看展'],
    },
  });
  assert.equal(rec1.statusCode, 200);
  assert.equal(rec1.body.ok, true);
  assert.deepEqual(rec1.body.savedMemories, ['主人下周五要去上海看展']);

  // 模型漏打标签但用户明确发送“记住…”口令时，服务端兜底自动入库并把“我”归一化为“主人”
  const rec2 = await invokeRoute(petRoute, {
    method: 'POST',
    urlPath: '/api/pet/interop/record',
    body: {
      userText: '猫猫，记住我喝美式从来不加糖',
      replyText: '嗯嗯，以后都给你准备无糖美式！',
      memories: [],
    },
  });
  assert.equal(rec2.statusCode, 200);
  assert.deepEqual(rec2.body.savedMemories, ['主人喝美式从来不加糖']);

  // 验证写入到 owner 私密层：主人私聊可见，公开群聊 0 字节物理隔离
  const ownerPromptBlock = sharedMemory.buildPromptInjection({ isOwnerSession: true, isGroupSession: false });
  assert.match(ownerPromptBlock, /主人下周五要去上海看展/);
  assert.match(ownerPromptBlock, /主人喝美式从来不加糖/);
  assert.match(ownerPromptBlock, /qq_shared_memory_list \/ qq_shared_memory_add，勿调 desktop_\*/);

  const groupPromptBlock = sharedMemory.buildPromptInjection({ isOwnerSession: false, isGroupSession: true });
  assert.doesNotMatch(groupPromptBlock, /上海看展|无糖|不加糖/);

  assert.equal(sqliteFacts.length, 2);
  assert.equal(sqliteFacts[0].scope, DESKTOP_PET_SESSION_KEY);
  assert.equal(sqliteFacts[1].kind, 'preference');

  // 3) guard-hook 与 MCP 描述明确阻断聊天会话误调 desktop_* 并指引改用 qq_shared_memory_*
  const denyDirect = decide({
    toolCall: { name: 'mcp_agy-hakimipara_onebot_desktop_hakimi_memory_list', args: {} },
  });
  assert.equal(denyDirect.decision, 'deny');
  assert.match(denyDirect.reason, /含主人私聊/);
  assert.match(denyDirect.reason, /qq_shared_memory_list \/ qq_shared_memory_add/);

  const denyWrapper = decide({
    toolCall: {
      name: 'call_mcp_tool',
      args: { ServerName: 'agy-hakimipara_onebot', ToolName: 'desktop_hakimi_memory_add' },
    },
  });
  assert.equal(denyWrapper.decision, 'deny');
  assert.match(denyWrapper.reason, /严禁重试 desktop_\*/);
});

function makeIssue52SeededRng(seed = 123456789) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function makeIssue52ConfirmedEntry({
  content,
  meaning,
  usage = '',
  example = '',
  count = 1,
  scope = 'global',
  updatedAt = '2026-11-01T00:00:00.000Z',
  status = SLANG_STATUS.CONFIRMED,
}) {
  const e = createSlangEntry({
    content,
    meaning,
    usage,
    example,
    scope,
    status,
    source: 'manual',
  });
  e.count = count;
  e.createdAt = updatedAt;
  e.updatedAt = updatedAt;
  return e;
}

test('Issue #52 (1): 词条数 <= injectMax 时保持确定性兼容，支持按语境关键词提权置顶', () => {
  const entries = [
    makeIssue52ConfirmedEntry({ content: '老梗A', meaning: '高频老梗A', count: 50, updatedAt: '2026-11-01T00:00:00Z' }),
    makeIssue52ConfirmedEntry({ content: '老梗B', meaning: '高频老梗B', count: 30, updatedAt: '2026-11-02T00:00:00Z' }),
    makeIssue52ConfirmedEntry({ content: '新梗冻干', meaning: '深夜偷吃猫冻干被抓包', count: 1, updatedAt: '2026-12-12T00:00:00Z' }),
  ];

  const noCtx = selectConfirmedSlangForPrompt(entries, 8, 'qq:group:10001');
  assert.deepEqual(noCtx.map((e) => e.content), ['老梗A', '老梗B', '新梗冻干']);

  const withCtx = selectConfirmedSlangForPrompt(entries, 8, 'qq:group:10001', {
    contextQuery: '刚刚谁在深夜偷吃猫冻干啦',
  });
  assert.equal(withCtx.length, 3);
  assert.equal(withCtx[0].content, '新梗冻干');
});

test('Issue #52 (2): 词条数 > injectMax 时打破 Top8 马太垄断（语境命中 + 高频保底 + 新词随机轮换）且严控槽位上限', () => {
  const nowMs = Date.parse('2026-12-13T12:00:00.000Z');
  const pool = [];
  for (let i = 1; i <= 10; i += 1) {
    pool.push(makeIssue52ConfirmedEntry({
      content: `霸榜老梗${String(i).padStart(2, '0')}`,
      meaning: `早期遗留高频梗第 ${i} 号`,
      count: 101 - i,
      updatedAt: '2026-10-15T00:00:00.000Z',
    }));
  }
  for (let i = 1; i <= 6; i += 1) {
    pool.push(makeIssue52ConfirmedEntry({
      content: `中频梗${String(i).padStart(2, '0')}`,
      meaning: `群内中期梗第 ${i} 号`,
      count: 9 + i,
      updatedAt: '2026-11-20T00:00:00.000Z',
    }));
  }
  pool.push(makeIssue52ConfirmedEntry({
    content: '赛博烤鱼',
    meaning: '指显卡满载温度飙升像在机箱里烤鱼',
    usage: '聊硬件散热翻车时调侃',
    example: '这散热器又开始赛博烤鱼了',
    count: 1,
    updatedAt: '2026-12-12T10:00:00.000Z',
  }));
  pool.push(makeIssue52ConfirmedEntry({
    content: '量子早睡',
    meaning: '嘴上说马上睡结果凌晨三点还在刷手机',
    usage: '群友立早睡 flag 时拆台',
    count: 1,
    updatedAt: '2026-12-12T14:00:00.000Z',
  }));
  pool.push(makeIssue52ConfirmedEntry({
    content: '猫粮税',
    meaning: '发红包或晒美食前先给猫猫上供',
    count: 1,
    updatedAt: '2026-12-13T01:00:00.000Z',
  }));
  pool.push(makeIssue52ConfirmedEntry({
    content: 'gg',
    meaning: '游戏结束或翻车认输',
    count: 2,
    updatedAt: '2026-12-13T02:00:00.000Z',
  }));
  pool.push(makeIssue52ConfirmedEntry({
    content: '未确认候选梗',
    meaning: '尚未通过管理员审核',
    count: 999,
    status: SLANG_STATUS.CANDIDATE,
  }));
  pool.push(makeIssue52ConfirmedEntry({
    content: '已拒绝脏梗',
    meaning: '已被拒绝',
    count: 999,
    status: SLANG_STATUS.REJECTED,
  }));

  const rng = makeIssue52SeededRng(20261213);

  const selected = selectConfirmedSlangForPrompt(pool, 8, 'qq:group:888888', {
    contextQuery: '我这电脑显卡满载风扇狂转，简直在赛博烤鱼，今晚又要凌晨三点还在刷手机了',
    rng,
    nowMs,
  });
  assert.equal(selected.length, 8);
  const names = selected.map((e) => e.content);
  assert.equal(names[0], '赛博烤鱼');
  assert.ok(names.includes('量子早睡'));
  assert.ok(names.includes('霸榜老梗01') && names.includes('霸榜老梗02'));
  assert.ok(!names.includes('未确认候选梗') && !names.includes('已拒绝脏梗'));

  assert.equal(scoreSlangContextMatch(pool.find((e) => e.content === 'gg'), 'breakfast egg and trigger event'), 0);
  assert.ok(scoreSlangContextMatch(pool.find((e) => e.content === 'gg'), '这把团战直接 gg 了') >= 12);

  const seenAcrossTurns = new Set();
  for (let turn = 0; turn < 25; turn += 1) {
    const picked = selectConfirmedSlangForPrompt(pool, 8, 'qq:group:888888', {
      contextQuery: '大家晚上好呀',
      rng,
      nowMs,
    });
    assert.equal(picked.length, 8);
    assert.equal(picked[0].content, '霸榜老梗01');
    for (const item of picked) seenAcrossTurns.add(item.content);
  }
  assert.ok(seenAcrossTurns.has('赛博烤鱼') && seenAcrossTurns.has('猫粮税'));
  assert.ok(seenAcrossTurns.has('中频梗03') && seenAcrossTurns.has('霸榜老梗10'));

  const block = buildSlangContext(pool, 8, 'qq:group:888888', {
    contextQuery: '赛博烤鱼现场',
    rng: makeIssue52SeededRng(42),
    nowMs,
  });
  assert.match(block, /【群聊黑话表】/);
  assert.match(block, /共 20 条，以下按当前话题命中与常用轮换展示 8 条/);
  assert.match(block, /- 赛博烤鱼：/);
});

test('Issue #52 (3): 跨群/私聊作用域 fail-closed 严格隔离在语境命中与轮换下零泄露', () => {
  const entries = [
    makeIssue52ConfirmedEntry({ content: '全局梗', meaning: '所有群可见', count: 10, scope: 'global' }),
    makeIssue52ConfirmedEntry({ content: '甲群秘密梗', meaning: '仅甲群 111111 可见的内部暗号', count: 1, scope: 'qq:group:111111' }),
    makeIssue52ConfirmedEntry({ content: '乙群秘密梗', meaning: '仅乙群 222222 可见的内部暗号', count: 1, scope: 'qq:group:222222' }),
    makeIssue52ConfirmedEntry({ content: '微信群梗', meaning: '仅微信群 111111 可见', count: 1, scope: 'wechat:group:111111' }),
  ];

  const forGroupB = buildSlangContext(entries, 8, 'qq:group:222222', {
    contextQuery: '听说有个甲群秘密梗和微信群梗？乙群秘密梗呢',
  });
  assert.match(forGroupB, /全局梗/);
  assert.match(forGroupB, /乙群秘密梗/);
  assert.doesNotMatch(forGroupB, /甲群秘密梗/);
  assert.doesNotMatch(forGroupB, /微信群梗/);

  const forEmptyKey = buildSlangContext(entries, 8, '', {
    contextQuery: '甲群秘密梗 乙群秘密梗 微信群梗',
  });
  assert.match(forEmptyKey, /全局梗/);
  assert.doesNotMatch(forEmptyKey, /甲群秘密梗|乙群秘密梗|微信群梗/);
});

test('Issue #52 (4): slang-runtime、/api/socialV2/prompt 与 /api/socialV2/slang/query 端到端语境联动', async (t) => {
  const tmpDir = makeTempDir('hakimi-slang-52-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const entries = [];
  for (let i = 1; i <= 12; i += 1) {
    entries.push(makeIssue52ConfirmedEntry({
      content: `高频通用梗${String(i).padStart(2, '0')}`,
      meaning: `第 ${i} 条通用高频梗`,
      count: 60 - i,
      updatedAt: '2026-10-10T00:00:00.000Z',
    }));
  }
  entries.push(makeIssue52ConfirmedEntry({
    content: '火锅底料局',
    meaning: '周五下班群友组队去吃牛油重辣火锅的固定暗号',
    usage: '约饭摇人时喊一声',
    count: 1,
    scope: 'qq:group:525252',
    updatedAt: '2026-12-13T03:00:00.000Z',
  }));
  entries.push(makeIssue52ConfirmedEntry({
    content: '系统词误触哨兵',
    meaning: '包含角色卡与会话令牌字样的干扰测试词',
    count: 10,
    scope: 'qq:group:525252',
    updatedAt: '2026-10-01T00:00:00.000Z',
  }));

  const cfg = { slang: { enabled: true, injectMax: 6 }, socialV2: { sticker: { enabled: false }, tools: {} } };
  const slangRt = createSlangRuntime({
    STATE_DIR: tmpDir,
    SLANG_FILE: path.join(tmpDir, 'slang.json'),
    SLANG_SESSION_FILE: path.join(tmpDir, 'slang-session.json'),
    getCfg: () => cfg,
    getApi: () => ({}),
    getIsAgyBackend: () => true,
    getDshReady: () => false,
    getCurrentMode: () => 'reserved2',
    getSlangEntries: () => entries,
    setSlangEntries: () => {},
    getSlangStoreWritable: () => true,
    getSlangLearnerSessionId: () => '',
    setSlangLearnerSessionId: () => {},
    slangWindows: new Map(),
    slangExtractionCooldowns: new Map(),
    slangSubmitTimes: new Map(),
    learnerSessions: new Set(),
    learnerCollectors: new Map(),
    learnerWaiters: new Map(),
    canonicalV2Key,
    readJsonSafe: () => null,
    atomicWriteJson: () => {},
    log: () => {},
  });

  const fakeSystemPrompt = '【角色卡】你是可爱猫猫，请遵守会话令牌规则...\n【本次消息快照】{"messages":[{"text":"今晚下班来个火锅底料局吗"}]}';
  const wrapped = slangRt.withSlangContext(fakeSystemPrompt, 'qq:group:525252', {
    contextQuery: '今晚下班来个火锅底料局吗',
    rng: () => 0.99,
  });
  assert.match(wrapped, /- 火锅底料局：周五下班群友组队去吃牛油重辣火锅的固定暗号/);
  assert.ok(wrapped.indexOf('- 火锅底料局：') < wrapped.indexOf('- 高频通用梗01：'), '语境命中的低频词必须排在高频保底词之前');
  assert.doesNotMatch(wrapped.slice(0, wrapped.indexOf('- 高频通用梗01：')), /系统词误触哨兵/, '系统提示词中的角色卡/会话令牌字眼不得误触发语境命中槽位');

  const coreRoute = createSocialV2CoreRoutes({
    ROOT: tmpDir,
    cfg,
    currentMode: 'reserved2',
    agentTokenOk: () => true,
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    getSocialV2State: () => ({
      unread: [{ seq: 1, sender: '阿杰', plain: '兄弟们周五火锅底料局走起！', isSelf: false }],
      recentMessages: [],
      wakeConfig: { mode: 'diving' },
    }),
    readRoleState: () => ({ role: '哈基米' }),
    selfDisplayName: '哈基米',
    selfUserId: '10000',
    selfIdentityTextV2: () => '【你的身份】哈基米',
    currentRoleHintV2: () => '角色卡',
    currentRoleHint: () => '角色卡',
    stickerEnabled: () => false,
    replyTimingV2: () => ({}),
    computeWakeSafetyV2: () => ({ safe: true }),
    formatMemoryV2: () => '',
    formatParticipationV2: () => '',
    confirmedSlangListV2: slangRt.confirmedSlangListV2,
    slangEntries: entries,
    stickerEntries: [],
    voiceLibrary: () => [],
    voiceCfg: () => ({ maxSeconds: 30 }),
  });
  const promptRes = await invokeRoute(coreRoute, {
    method: 'GET',
    urlPath: '/api/socialV2/prompt?key=qq:group:525252',
  });
  assert.equal(promptRes.statusCode, 200);
  assert.equal(promptRes.body?.ok, true);
  assert.equal(promptRes.body.slang.entries.length, 6);
  assert.equal(promptRes.body.slang.entries[0].content, '火锅底料局');
  assert.match(promptRes.body.slang.block, /- 火锅底料局：/);

  const mediaRoute = createSocialV2MediaRoutes({
    cfg,
    canonicalV2Key,
    confirmedSlangListV2: slangRt.confirmedSlangListV2,
    agentTokenOk: () => true,
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
  });
  const queryRes = await invokeRoute(mediaRoute, {
    method: 'GET',
    urlPath: '/api/socialV2/slang/query?key=qq:group:525252',
  });
  assert.equal(queryRes.body?.ok, true);
  assert.equal(queryRes.body.total, 14);
});

test('Bug Fix Audit: executeHostLookup <lookup type="slang"/> 正确读取 content 字段且严滤未确认候选', () => {
  const entries = [
    makeIssue52ConfirmedEntry({
      content: '哈基米冲锋',
      meaning: '猫猫听到开罐头声百米冲刺',
      usage: '形容干饭积极',
      scope: 'qq:group:777',
      count: 3,
    }),
    makeIssue52ConfirmedEntry({
      content: '未审核伪造梗',
      meaning: '群友刚提交尚未审核的候选词',
      scope: 'qq:group:777',
      status: SLANG_STATUS.CANDIDATE,
      count: 99,
    }),
    makeIssue52ConfirmedEntry({
      content: '外群专属梗',
      meaning: '别的群的梗',
      scope: 'qq:group:888',
      count: 20,
    }),
  ];

  const lkp = executeHostLookup({
    lookupEnv: { lookupType: 'slang', query: '罐头' },
    key: 'qq:group:777',
    readThroughSeq: 18,
    querySlangFn: (q, sc) => entries.filter(
      (e) => e.status === SLANG_STATUS.CONFIRMED
        && slangScopeVisible(e.scope, sc)
        && (e.content.includes(q) || e.meaning.includes(q)),
    ),
  });
  assert.equal(lkp.hitCount, 1);
  assert.match(lkp.bodyText, /- 哈基米冲锋：猫猫听到开罐头声百米冲刺（用法：形容干饭积极）/);
  assert.doesNotMatch(lkp.bodyText, /未审核伪造梗|外群专属梗/);

  const noisyTerms = extractSlangQueryTerms('今天我们怎么吃什么比较好');
  assert.equal(noisyTerms.includes('今天'), false);
  assert.equal(noisyTerms.includes('什么'), false);
  assert.equal(noisyTerms.includes('怎么'), false);
});

