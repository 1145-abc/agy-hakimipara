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

import { createSlangEntry, SLANG_STATUS } from '../src/slang-learner.js';
import { createSlangRuntime } from '../src/bridge/slang-runtime.js';
import { createWakeAndRoleHelpers } from '../src/bridge/social-v2-wake-and-role-helpers.js';
import { canonicalPlatformSessionKey as canonicalV2Key, parsePlatformKey } from '../src/platform-key.js';
import { selectRoleText } from '../src/role-card.js';
import { buildOwnerRecentCrossChannelDialog, DESKTOP_PET_SESSION_KEY } from '../src/desktop-pet.js';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import { createSessionsAndLiveRoutes } from '../src/routes/sessions-and-live.js';
import { createDesktopPetRoutes } from '../src/routes/desktop-pet.js';
import { createMusicRoutes } from '../src/routes/music.js';
import { evaluateScopedMcpAccess, sniffWakePromptIntents } from '../src/v2-hybrid-speedup.js';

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

  const bridgeSrc = fs.readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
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

  const route = createNcmTogetherRoutes({
    ncmTogether: mgr,
    cfg: { ncm: { enabled: false }, socialV2: {} },
    ROOT: tmpDir,
    agentTokenOk: () => true,
    log: () => {},
  });

  const res = await invokeRoute(route, {
    method: 'POST',
    urlPath: '/api/ncm/agent/queue',
    body: { action: 'next', songId: '25706282' },
  });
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
