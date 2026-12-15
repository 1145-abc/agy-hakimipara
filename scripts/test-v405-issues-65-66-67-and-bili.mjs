/**
 * Regression suite for v4.0.5 batch:
 * - Issue #65 & #67 (Part 2): Standalone plugin-host-worker.mjs fixing Windows spawn ENAMETOOLONG (33,973 > 32,767)
 * - Issue #67 (Part 1): Antigravity 2.41.1+ cache-hashed /main.js?v=... APP_DOCUMENT probe & weaveCdpMjs
 * - Bilibili Read-Only Decoupling: bili_read_video / bili_search_videos independent of bilibili.enabled + bvid/url/query aliases
 * - Issue #66: fluidsynth-composer v1.3.0 turn-bound owner auth, controlled qq_compose_music channel, structured diagnostics & pre-truncation [HAKIMI_SCORE] stripping
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';

import { PLUGIN_HOST_SPAWN_ARGS, PLUGIN_HOST_WORKER_PATH } from '../src/plugin-host.js';
import { createExtensionManager } from '../src/extensions-loader.js';
import { APP_DOCUMENT } from '../sidecars/pet/lib/cdp.mjs';
import { weaveCdpMjs } from '../sidecars/pet/lib/interop-weaver.mjs';
import { resolveMcpToolRegistrationPolicy } from '../src/mcp-onebot-safe.js';
import { registerBiliAndDouyinMcpTools } from '../src/onebot-mcp/read-and-history-tools.js';
import { createBilibiliRoutes } from '../src/routes/bilibili.js';
import { normalizeBiliConfig } from '../src/bili-client.js';
import { buildDefaultExternalChatToolset, sniffExternalToolIntents } from '../src/external-chat-tools.js';
import {
  extractAndStripHakimiScoreBlocks,
  extractStreamableFastReplyPrefix,
  resolveTurnComposerOwnerContext,
  sniffWakePromptIntents,
} from '../src/v2-hybrid-speedup.js';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import composerExtension from '../market-catalog/src/fluidsynth-composer/index.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function cleanupDirSafe(dirPath) {
  if (!dirPath) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  } catch {}
}

function makeValidScore(title = '星空八音盒', noteCount = 4) {
  const pitches = ['C4', 'E4', 'G4', 'C5', 'D5', 'E5'];
  const notes = [];
  for (let i = 0; i < noteCount; i += 1) {
    notes.push([pitches[i % pitches.length], i * 0.5, 0.5, 86]);
  }
  return {
    title,
    tempo: 96,
    timeSignature: [4, 4],
    tracks: [
      {
        name: 'Music Box',
        instrument: 'music_box',
        volume: 100,
        notes,
      },
    ],
  };
}

async function invokeRoute(handler, { method = 'GET', urlPath = '/', headers = {}, body = null } = {}) {
  const url = new URL(urlPath, 'http://127.0.0.1:38199');
  const req = {
    method,
    url: url.pathname + url.search,
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    socket: { remoteAddress: '127.0.0.1' },
  };
  let statusCode = 200;
  let payload = null;
  const handled = await handler(req, {}, url, {
    readBody: async () => (body && typeof body === 'object' ? body : {}),
    sendJson: (data, code = 200) => {
      statusCode = code;
      payload = data;
    },
  });
  return { handled, statusCode, payload };
}

describe('Issues #65 & #67 (Part 2): Windows spawn ENAMETOOLONG plugin-host-worker extraction', () => {
  test('PLUGIN_HOST_WORKER_PATH spawns a short file-based worker (< 400 chars vs 32,767 Windows limit) and is import-safe', async () => {
    assert.ok(fs.existsSync(PLUGIN_HOST_WORKER_PATH), 'plugin-host-worker.mjs must exist on disk');
    assert.equal(PLUGIN_HOST_SPAWN_ARGS.length, 1);
    assert.equal(PLUGIN_HOST_SPAWN_ARGS[0], PLUGIN_HOST_WORKER_PATH);

    const simulatedWindowsCmdLine = `"${process.execPath}" "${PLUGIN_HOST_SPAWN_ARGS.join('" "')}"`;
    assert.ok(
      simulatedWindowsCmdLine.length < 400,
      `Expected worker command line < 400 UTF-16 code units, got ${simulatedWindowsCmdLine.length}`,
    );

    const hostSrc = fs.readFileSync(path.join(ROOT, 'src', 'plugin-host.js'), 'utf8');
    assert.ok(!hostSrc.includes('CHILD_RUNNER_CODE'), 'src/plugin-host.js must not inline CHILD_RUNNER_CODE');
    assert.ok(!hostSrc.includes("'--input-type=module'"), 'src/plugin-host.js must not spawn node -e inline ESM');

    const workerMod = await import('../src/plugin-host-worker.mjs');
    assert.equal(typeof workerMod.runObservation, 'function');
    assert.equal(typeof workerMod.startPluginHostWorker, 'function');
  });

  test('Sandboxed ExtensionManager executes commands, hidden actions, hooks, and official asset RPC via plugin-host-worker.mjs', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-worker-65-'));
    const extDir = path.join(tmpRoot, 'extensions');
    const stateFile = path.join(tmpRoot, 'extensions-state.json');
    const samplePluginDir = path.join(extDir, 'worker-probe');
    fs.mkdirSync(samplePluginDir, { recursive: true });

    fs.writeFileSync(
      path.join(samplePluginDir, 'extension.json'),
      JSON.stringify({ id: 'worker-probe', name: 'Worker Probe', version: '1.0.0', entry: 'index.mjs' }, null, 2),
    );
    fs.writeFileSync(
      path.join(samplePluginDir, 'index.mjs'),
      `
export default {
  id: 'worker-probe',
  name: 'Worker Probe',
  version: '1.0.0',
  commands: [
    { trigger: '/probe65', description: 'probe', handler: ({ argsText }) => ({ handled: true, reply: 'pong:' + argsText }) },
  ],
  actions: {
    visibleAct: {
      label: 'Visible Action',
      run: async ({ payload }) => ({ echoed: payload?.value ?? null }),
    },
    hiddenBridgeAct: {
      label: 'Hidden Action',
      hidden: true,
      run: async ({ payload }) => ({ secretEcho: (payload?.n || 0) + 42 }),
    },
  },
};
`,
    );

    const mgr = createExtensionManager({
      extensionsDir: extDir,
      stateDir: tmpRoot,
      sandbox: true,
      sandboxHomeDir: tmpRoot,
      log: () => {},
    });

    try {
      await mgr.reload('test-issue-65');
      const list = mgr.list();
      assert.equal(list.length, 1);
      assert.equal(list[0].id, 'worker-probe');
      assert.equal(list[0].loadFailed, false);

      const visMeta = list[0].actions.find((a) => a.id === 'visibleAct');
      const hidMeta = list[0].actions.find((a) => a.id === 'hiddenBridgeAct');
      assert.ok(visMeta && !visMeta.hidden, 'visibleAct should not be marked hidden');
      assert.ok(hidMeta && hidMeta.hidden === true, 'hiddenBridgeAct must preserve hidden: true metadata');

      const cmdRes = await mgr.runCommand('/probe65 win32-ok', { sessionKey: 'group:123456' });
      assert.equal(cmdRes.handled, true);
      assert.equal(cmdRes.reply, 'pong:win32-ok');

      const actRes = await mgr.runAction('worker-probe', 'hiddenBridgeAct', { n: 8 });
      assert.equal(actRes.ok, true);
      assert.deepEqual(actRes.result, { secretEcho: 50 });
    } finally {
      await mgr.close();
      cleanupDirSafe(tmpRoot);
    }
  });
});

describe('Issue #67 (Part 1): Antigravity 2.41.1+ desktop pet APP_DOCUMENT cache-hash compatibility', () => {
  function evalAppDocumentProbe({ hasAppConfig = true, scriptSrcs = [] } = {}) {
    const querySelector = (selectorGroup) => {
      const selectors = selectorGroup.split(',').map((s) => s.trim());
      for (const src of scriptSrcs) {
        for (const sel of selectors) {
          const exact = /^script\[src="([^"]+)"\]$/.exec(sel);
          if (exact && src === exact[1]) return { src };
          const prefix = /^script\[src\^="([^"]+)"\]$/.exec(sel);
          if (prefix && src.startsWith(prefix[1])) return { src };
        }
      }
      return null;
    };
    const fn = new Function('window', 'document', `return (${APP_DOCUMENT});`);
    return fn(hasAppConfig ? { __APP_CONFIG__: { version: '2.41.1' } } : {}, { querySelector });
  }

  test('APP_DOCUMENT matches /main.js and /main.js?... while rejecting non-app documents', () => {
    assert.equal(evalAppDocumentProbe({ hasAppConfig: true, scriptSrcs: ['/main.js'] }), true);
    assert.equal(evalAppDocumentProbe({ hasAppConfig: true, scriptSrcs: ['/main.js?v=2.41.1-9f3a1c'] }), true);
    assert.equal(evalAppDocumentProbe({ hasAppConfig: true, scriptSrcs: ['/main.js?t=1765800000'] }), true);
    assert.equal(evalAppDocumentProbe({ hasAppConfig: true, scriptSrcs: ['/main.js.map'] }), false);
    assert.equal(evalAppDocumentProbe({ hasAppConfig: true, scriptSrcs: ['/assets/main.js?v=2.41.1'] }), false);
    assert.equal(evalAppDocumentProbe({ hasAppConfig: false, scriptSrcs: ['/main.js?v=2.41.1'] }), false);
  });

  test('weaveCdpMjs upgrades legacy APP_DOCUMENT and remains idempotent', () => {
    const legacy = 'const APP_DOCUMENT = `!!(window.__APP_CONFIG__ && document.querySelector(\'script[src="/main.js"]\'))`;';
    const wovenOnce = weaveCdpMjs(legacy);
    assert.ok(wovenOnce.includes('script[src="/main.js"], script[src^="/main.js?"]'));
    assert.equal(weaveCdpMjs(wovenOnce), wovenOnce);

    const liveCdpSrc = fs.readFileSync(path.join(ROOT, 'sidecars', 'pet', 'lib', 'cdp.mjs'), 'utf8');
    assert.equal(weaveCdpMjs(liveCdpSrc), liveCdpSrc);
  });
});

describe('Bilibili Read-Only Decoupling & bvid/url/query Parameter Aliases', () => {
  test('resolveMcpToolRegistrationPolicy allows bili_read_video & bili_search_videos when bilibili.enabled is false', () => {
    const baseOpts = {
      selfKey: '',
      mcpProfile: 'client_ls_slim',
      biliEnabled: false,
      biliAuthActive: false,
      disabledTools: [],
    };
    assert.equal(resolveMcpToolRegistrationPolicy('bili_read_video', baseOpts).allowed, true);
    assert.equal(resolveMcpToolRegistrationPolicy('bili_search_videos', baseOpts).allowed, true);

    for (const authTool of ['bili_status', 'bili_get_inbox', 'bili_get_dm_messages', 'bili_send_dm', 'bili_reply_comment']) {
      const decision = resolveMcpToolRegistrationPolicy(authTool, baseOpts);
      assert.equal(decision.allowed, false, `${authTool} must remain gated when bilibili.enabled=false`);
      assert.equal(decision.reason, 'clientLsSlimBiliOff');
    }

    // Even when bilibili.enabled=true but cookie not logged in (biliAuthActive=false), read-only video/search stay allowed
    const unauthedOpts = { ...baseOpts, biliEnabled: true, biliAuthActive: false };
    assert.equal(resolveMcpToolRegistrationPolicy('bili_read_video', unauthedOpts).allowed, true);
    assert.equal(resolveMcpToolRegistrationPolicy('bili_search_videos', unauthedOpts).allowed, true);
    assert.equal(resolveMcpToolRegistrationPolicy('bili_send_dm', unauthedOpts).reason, 'clientLsSlimBiliUnauthed');

    // In group_readonly profile with allowedCategories='none', read-only Bilibili video/search remain accessible while action tools like qq_compose_music are category-gated
    const groupReadOnly = {
      selfKey: 'group:123456',
      mcpProfile: 'group_readonly',
      allowedCategories: 'none',
      biliEnabled: false,
      biliAuthActive: false,
      composerActive: true,
    };
    assert.equal(resolveMcpToolRegistrationPolicy('bili_read_video', groupReadOnly).allowed, true);
    assert.equal(resolveMcpToolRegistrationPolicy('bili_search_videos', groupReadOnly).allowed, true);
    assert.equal(resolveMcpToolRegistrationPolicy('qq_compose_music', groupReadOnly).allowed, false);
    assert.equal(resolveMcpToolRegistrationPolicy('qq_compose_music', groupReadOnly).reason, 'scopedCategory:music');
    assert.equal(resolveMcpToolRegistrationPolicy('qq_compose_music', { ...groupReadOnly, allowedCategories: 'music' }).allowed, true);
  });

  test('HTTP /api/bili/agent/video and /search work with bilibili.enabled=false, accept bvid/url/query aliases, and respect tool toggles', async () => {
    const cfg = {
      bilibili: { enabled: false, roamEnabled: false },
      socialV2: { tools: { biliReadVideo: true, biliSearchVideos: true } },
    };
    const calls = [];
    const handleBili = createBilibiliRoutes({
      getCfg: () => cfg,
      ROOT,
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      normalizeBiliConfig,
      biliRuntime: { running: false, lastPollAt: 0, lastError: '' },
      resolveAgentTokenIdentity: (tok) => (
        tok === 'tok-valid'
          ? { valid: true, kind: 'qq-group', key: 'group:888888', mid: '' }
          : { valid: false, kind: 'invalid', key: '', mid: '' }
      ),
      biliClient: {
        readVideo: async (target, opts) => {
          calls.push({ fn: 'readVideo', target, opts });
          return { ok: true, bvid: 'BV1xx411c7mD', title: '测试猫咪视频', targetSeen: target };
        },
        searchVideos: async (kw, opts) => {
          calls.push({ fn: 'searchVideos', kw, opts });
          return { keyword: kw, items: [{ bvid: 'BV1xx411c7mD', title: '哈基米合集' }] };
        },
        getStatus: async () => ({ loggedIn: false }),
      },
    });

    const headers = { 'x-agent-token': 'tok-valid' };

    const byBvid = await invokeRoute(handleBili, {
      urlPath: '/api/bili/agent/video?bvid=BV1xx411c7mD&visual=none',
      headers,
    });
    assert.equal(byBvid.statusCode, 200);
    assert.equal(byBvid.payload?.ok, true);
    assert.equal(byBvid.payload?.targetSeen, 'BV1xx411c7mD');

    const byUrl = await invokeRoute(handleBili, {
      urlPath: `/api/bili/agent/video?url=${encodeURIComponent('https://www.bilibili.com/video/BV1xx411c7mD?p=2')}`,
      headers,
    });
    assert.equal(byUrl.statusCode, 200);
    assert.equal(byUrl.payload?.targetSeen, 'https://www.bilibili.com/video/BV1xx411c7mD?p=2');

    const byQuery = await invokeRoute(handleBili, {
      urlPath: `/api/bili/agent/search?query=${encodeURIComponent('曼波音乐')}&limit=5`,
      headers,
    });
    assert.equal(byQuery.statusCode, 200);
    assert.equal(byQuery.payload?.keyword, '曼波音乐');

    // DM / status endpoints must still reject when bilibili.enabled === false
    const statusRes = await invokeRoute(handleBili, {
      urlPath: '/api/bili/agent/status',
      headers,
    });
    assert.equal(statusRes.statusCode, 403);
    assert.match(String(statusRes.payload?.error || ''), /B 站联动功能未启用/);

    // Disabling socialV2.tools.biliReadVideo blocks /api/bili/agent/video
    cfg.socialV2.tools.biliReadVideo = false;
    const disabledRes = await invokeRoute(handleBili, {
      urlPath: '/api/bili/agent/video?bvid=BV1xx411c7mD',
      headers,
    });
    assert.equal(disabledRes.statusCode, 403);
    assert.match(String(disabledRes.payload?.error || ''), /biliReadVideo/);
  });

  test('MCP bili_read_video & bili_search_videos schemas expose bvid/url/query aliases and guard conflicting targets', async () => {
    const registered = new Map();
    const apiRequests = [];
    registerBiliAndDouyinMcpTools({
      server: {
        tool: (name, description, schema, handler) => {
          registered.set(name, { description, schema, handler });
        },
      },
      agentApi: async (apiPath) => {
        apiRequests.push(apiPath);
        return { ok: true, bvid: 'BV1xx411c7mD', title: 'Mock Video', items: [] };
      },
      serializeModelData: (d) => JSON.stringify(d),
      buildToolImageContentBlock: () => null,
      canonicalKey: (k) => String(k || '').trim(),
      SELF_KEY: '',
      IS_GROUP_SELF: false,
      rejectIfGroupToolNotPermitted: () => null,
    });

    const readTool = registered.get('bili_read_video');
    assert.ok(readTool, 'bili_read_video must be registered');
    assert.ok(readTool.schema.target && readTool.schema.bvid && readTool.schema.url);

    const okBvid = await readTool.handler({ bvid: 'BV1xx411c7mD', visual: 'none' });
    assert.ok(!okBvid.isError);
    assert.ok(apiRequests.at(-1).includes('target=BV1xx411c7mD'));

    const okUrl = await readTool.handler({ url: 'https://b23.tv/abc1234', visual: 'none' });
    assert.ok(!okUrl.isError);
    assert.ok(apiRequests.at(-1).includes(encodeURIComponent('https://b23.tv/abc1234')));

    const missingTarget = await readTool.handler({});
    assert.equal(missingTarget.isError, true);
    assert.match(missingTarget.content[0].text, /target、bvid 或 url/);

    const conflictTarget = await readTool.handler({
      bvid: 'BV1xx411c7mD',
      url: 'https://www.bilibili.com/video/BV1999999999',
    });
    assert.equal(conflictTarget.isError, true);
    assert.match(conflictTarget.content[0].text, /不一致/);

    const searchTool = registered.get('bili_search_videos');
    assert.ok(searchTool.schema.keyword && searchTool.schema.query);
    const okSearch = await searchTool.handler({ query: '哈基米编曲' });
    assert.ok(!okSearch.isError);
    assert.ok(apiRequests.at(-1).includes(`keyword=${encodeURIComponent('哈基米编曲')}`));
  });

  test('External OpenAI/Gemini chat toolset sniffs Bilibili & compose intents and forwards bvid/url aliases', async () => {
    const biliSniff = sniffExternalToolIntents('帮我看看这个视频 BV1xx411c7mD 讲了什么', { hasBridgeSessionAuth: true });
    assert.ok(biliSniff.matchedTools.has('bili_read_video'));
    assert.ok(biliSniff.matchedTools.has('bili_search_videos'));

    const composeSniff = sniffExternalToolIntents('猫猫帮我编一首八音盒旋律吧', { hasBridgeSessionAuth: true });
    assert.ok(composeSniff.matchedTools.has('qq_compose_music'));

    const seenUrls = [];
    const toolset = buildDefaultExternalChatToolset({
      bridgeControlUrl: 'http://127.0.0.1:38199',
      sessionKey: 'group:123456',
      boundToken: 'tok-ext',
      intentFilter: biliSniff.matchedTools,
      fetchImpl: async (input) => {
        const u = String(input);
        seenUrls.push(u);
        return new Response(JSON.stringify({ ok: true, echoedUrl: u }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    assert.ok(toolset.tools.some((t) => t.name === 'bili_read_video'));
    const res = await toolset.executeToolCall('bili_read_video', { bvid: 'BV1xx411c7mD' });
    assert.equal(res.ok, true);
    assert.ok(seenUrls.some((u) => u.includes('/api/bili/agent/video?') && u.includes('target=BV1xx411c7mD')));
  });
});

describe('Issue #66: fluidsynth-composer v1.3.0 turn-bound auth, controlled qq_compose_music & pre-truncation stripping', () => {
  test('Reproduction table: 5-scenario group onMessage -> composeScore / onAfterReply owner authorization matrix', async () => {
    const tmpRuntime = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-composer-auth-'));
    const cfg = {
      ownerOnly: true,
      ownerQQ: '10001',
      enableAutoRenderFromReply: true,
      runtimeDir: tmpRuntime,
      outputDir: path.join(tmpRuntime, 'out'),
    };
    const sessionKey = 'group:777888';

    try {
      // Case 1: 主人单独发起编曲 -> 允许 (passes auth, reaches engine_not_ready check)
      await composerExtension.hooks.onMessage({
        sessionKey,
        kind: 'group',
        id: '777888',
        userId: '10001',
        isOwner: true,
        text: '猫猫帮我写一首钢琴曲',
        config: cfg,
      });
      const case1 = await composerExtension.actions.composeScore.run({
        config: cfg,
        payload: { sessionKey, score: makeValidScore('Case1_OwnerSolo') },
        log: () => {},
      });
      assert.equal(case1.code, 'engine_not_ready', 'Case 1 (Owner solo) must pass owner authorization');

      // Case 2: 主人发起编曲 -> 其他群成员紧接着插话 -> 仍应允许！(Fixes Issue #66 Bug Row 2)
      await composerExtension.hooks.onMessage({
        sessionKey,
        kind: 'group',
        id: '777888',
        userId: '10001',
        isOwner: true,
        text: '帮我编一首温柔的晚安八音盒旋律',
        config: cfg,
      });
      await composerExtension.hooks.onMessage({
        sessionKey,
        kind: 'group',
        id: '777888',
        userId: '20002',
        isOwner: false,
        text: '哈哈哈我也想听热闹一下',
        config: cfg,
      });
      const case2 = await composerExtension.actions.composeScore.run({
        config: cfg,
        payload: { sessionKey, score: makeValidScore('Case2_OwnerThenBystander') },
        log: () => {},
      });
      assert.equal(case2.code, 'engine_not_ready', 'Case 2 (Owner -> Bystander chime-in) must preserve owner auth');

      // Case 3: 其他群成员单独发起编曲 -> 拒绝 (forbidden_not_owner)
      await composerExtension.hooks.onMessage({
        sessionKey,
        kind: 'group',
        id: '777888',
        userId: '20002',
        isOwner: false,
        text: '猫猫给我编一首电音 BGM',
        config: cfg,
      });
      const case3 = await composerExtension.actions.composeScore.run({
        config: cfg,
        payload: { sessionKey, score: makeValidScore('Case3_NonOwnerSolo') },
        log: () => {},
      });
      assert.equal(case3.ok, false);
      assert.equal(case3.code, 'forbidden_not_owner');

      // Case 4: 其他群成员发起编曲 -> 主人随口插话（无编曲意图） -> 仍应拒绝！(Fixes Issue #66 Bug Row 4)
      await composerExtension.hooks.onMessage({
        sessionKey,
        kind: 'group',
        id: '777888',
        userId: '20002',
        isOwner: false,
        text: '猫猫给我写一首摇滚吉他伴奏',
        config: cfg,
      });
      await composerExtension.hooks.onMessage({
        sessionKey,
        kind: 'group',
        id: '777888',
        userId: '10001',
        isOwner: true,
        text: '大家今天聊得挺嗨呀',
        config: cfg,
      });
      const case4 = await composerExtension.actions.composeScore.run({
        config: cfg,
        payload: { sessionKey, score: makeValidScore('Case4_NonOwnerThenOwnerCasual') },
        log: () => {},
      });
      assert.equal(case4.ok, false);
      assert.equal(case4.code, 'forbidden_not_owner', 'Case 4 (Non-owner -> Owner casual remark) must NOT grant owner auth');

      // Case 5: 其他成员日常闲聊 -> 主人明确提出编曲请求 -> 允许
      await composerExtension.hooks.onMessage({
        sessionKey,
        kind: 'group',
        id: '777888',
        userId: '20002',
        isOwner: false,
        text: '今晚吃什么好呢',
        config: cfg,
      });
      await composerExtension.hooks.onMessage({
        sessionKey,
        kind: 'group',
        id: '777888',
        userId: '10001',
        isOwner: true,
        text: '猫猫来编一首轻快的钢琴曲助助兴',
        config: cfg,
      });
      const case5 = await composerExtension.actions.composeScore.run({
        config: cfg,
        payload: { sessionKey, score: makeValidScore('Case5_CasualThenOwnerCompose') },
        log: () => {},
      });
      assert.equal(case5.code, 'engine_not_ready', 'Case 5 (Bystander chat -> Owner compose request) must pass owner auth');
    } finally {
      cleanupDirSafe(tmpRuntime);
    }
  });

  test('Host resolveTurnComposerOwnerContext & pre-truncation [HAKIMI_SCORE] stripping prevent chat JSON leakage and truncation', () => {
    const hostCfg = { ownerQQ: '10001' };

    const ownerThenBystander = resolveTurnComposerOwnerContext({
      key: 'group:777888',
      cfg: hostCfg,
      st: {
        unread: [
          { userId: '10001', plain: '帮我编一首钢琴曲吧' },
          { userId: '20002', plain: '前排围观！' },
        ],
      },
    });
    assert.equal(ownerThenBystander.isOwner, true);
    assert.equal(ownerThenBystander.source, 'compose_intent_owner');

    const nonOwnerThenOwnerCasual = resolveTurnComposerOwnerContext({
      key: 'group:777888',
      cfg: hostCfg,
      st: {
        unread: [
          { userId: '20002', plain: '猫猫给我写一首曲子' },
          { userId: '10001', plain: '路过冒泡' },
        ],
      },
    });
    assert.equal(nonOwnerThenOwnerCasual.isOwner, false);
    assert.equal(nonOwnerThenOwnerCasual.source, 'compose_intent_non_owner');

    // Long > 2,400-char [HAKIMI_SCORE] payload would previously get sliced by 500-char maxMessageChars truncation
    const bigScore = makeValidScore('Long_Symphony_No_Truncation', 80);
    const rawFastReply = `好呀，这就给你弹一首长长的夜曲～\n[HAKIMI_SCORE]\n${JSON.stringify(bigScore, null, 2)}\n[/HAKIMI_SCORE]`;
    assert.ok(rawFastReply.length > 2400, 'Test score payload must exceed typical 500..2000 char message limit');

    const extracted = extractAndStripHakimiScoreBlocks(rawFastReply);
    assert.equal(extracted.cleanText, '好呀，这就给你弹一首长长的夜曲～');
    assert.equal(extracted.scoreBlocks.length, 1);
    assert.deepEqual(JSON.parse(extracted.scoreBlocks[0]).title, 'Long_Symphony_No_Truncation');

    // Streaming prefix extractor must halt progressive streaming when [HAKIMI_SCORE] appears
    const streamCheck = extractStreamableFastReplyPrefix(
      '<hakimi_reply>马上写好啦！\n[HAKIMI_SCORE]{"title":"test"',
    );
    assert.equal(streamCheck.matched, false);
    assert.deepEqual(streamCheck.completedBubbles, []);

    const sniff = sniffWakePromptIntents({
      unreadMessages: [{ plain: '猫猫给我编一首八音盒曲子吧' }],
      wakeReason: 'groupMention',
    });
    assert.equal(sniff.needsCompose, true);
    assert.equal(sniff.needsMusic, true);
  });

  test('MCP policy gates qq_compose_music on composerActive to preserve default client_ls_slim tool budget', () => {
    const offDecision = resolveMcpToolRegistrationPolicy('qq_compose_music', {
      selfKey: '',
      mcpProfile: 'client_ls_slim',
      composerActive: false,
    });
    assert.equal(offDecision.allowed, false);
    assert.equal(offDecision.reason, 'composerPhysicalOff');

    const onDecision = resolveMcpToolRegistrationPolicy('qq_compose_music', {
      selfKey: '',
      mcpProfile: 'client_ls_slim',
      composerActive: true,
    });
    assert.equal(onDecision.allowed, true);
  });

  test('POST /api/socialV2/compose-music + sandboxed fluidsynth-composer v1.3.0 return structured diagnostic codes & deliver audio', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-compose-e2e-'));
    const extRoot = path.join(tmpRoot, 'extensions');
    const dstComposer = path.join(extRoot, 'fluidsynth-composer');
    const srcComposer = path.join(ROOT, 'market-catalog', 'src', 'fluidsynth-composer');
    const stateFile = path.join(tmpRoot, 'extensions-state.json');
    const runtimeDir = path.join(tmpRoot, 'runtime');
    const outputDir = path.join(runtimeDir, 'output');
    fs.cpSync(srcComposer, dstComposer, { recursive: true });

    const onebotCalls = [];
    const onebotServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed = {};
      try { parsed = JSON.parse(raw); } catch {}
      onebotCalls.push({ url: req.url, headers: req.headers, body: parsed });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 9001 } }));
    });
    let onebotPort = 3000;
    let loopbackListenAllowed = true;
    try {
      await new Promise((resolve, reject) => {
        onebotServer.once('error', reject);
        onebotServer.listen(0, '127.0.0.1', () => {
          onebotServer.removeListener('error', reject);
          resolve();
        });
      });
      onebotPort = onebotServer.address().port;
    } catch (err) {
      if (err && err.code === 'EPERM') loopbackListenAllowed = false;
      else throw err;
    }

    const mgr = createExtensionManager({
      extensionsDir: extRoot,
      stateDir: tmpRoot,
      sandbox: true,
      sandboxHomeDir: tmpRoot,
      log: () => {},
    });

    try {
      await mgr.reload('compose-e2e');
      await mgr.updateConfig('fluidsynth-composer', {
        ownerOnly: true,
        ownerQQ: '10001',
        runtimeDir,
        outputDir,
        enableOneBotDelivery: true,
        onebotHttpUrl: `http://127.0.0.1:${onebotPort}`,
        onebotAccessToken: 'ob-secret',
        defaultDelivery: 'file',
      });

      const sessionKey = 'group:555666';
      const sentBubbles = [];
      let ackedSeq = 0;
      const st = {
        agentToken: 'tok-compose',
        unread: [{ seq: 12, userId: '10001', plain: '帮我编一首曲子' }],
        recentMessages: [],
        lastWakeOwnerCtx: { isOwner: true, triggerUserId: '10001', source: 'compose_intent_owner', at: Date.now() },
        wakeConfig: { noActionCount: 1 },
      };

      const mediaHandler = createSocialV2MediaRoutes({
        cfg: { ownerQQ: '10001', socialV2: { send: { maxMessageChars: 500 } } },
        currentMode: 'reserved2',
        agentTokenOk: (k, tok) => k === sessionKey && tok === 'tok-compose',
        v2SessionAllowed: (k) => k === sessionKey,
        v2ToolEnabled: (flag) => flag === 'composeMusic',
        modeAllowed: () => true,
        extensionManager: mgr,
        getSocialV2State: (k) => (k === sessionKey ? st : null),
        isOwnerChatSessionKey: () => false,
        shouldAuditKey: () => true,
        hasKnownTokenFragment: () => false,
        sendMessagesV2: async (k, msgs) => {
          sentBubbles.push({ k, msgs });
          return msgs.map((m, idx) => ({ seq: 100 + idx, text: m }));
        },
        recordSentMessagesV2: () => {},
        acknowledgeMessagesV2: (_st, seq) => {
          ackedSeq = seq;
          return 1;
        },
        saveSocialV2State: () => {},
        appendActivity: () => {},
      });

      // 1) Empty score -> 400 no_score
      const noScoreRes = await invokeRoute(mediaHandler, {
        method: 'POST',
        urlPath: '/api/socialV2/compose-music',
        headers: { 'x-agent-token': 'tok-compose' },
        body: { key: sessionKey, score: '   ' },
      });
      assert.equal(noScoreRes.statusCode, 400);
      assert.equal(noScoreRes.payload?.code, 'no_score');

      // 2) Non-owner turn -> 403 forbidden_not_owner
      st.lastWakeOwnerCtx = { isOwner: false, triggerUserId: '20002', source: 'compose_intent_non_owner', at: Date.now() };
      const nonOwnerRes = await invokeRoute(mediaHandler, {
        method: 'POST',
        urlPath: '/api/socialV2/compose-music',
        headers: { 'x-agent-token': 'tok-compose' },
        body: { key: sessionKey, score: makeValidScore('Blocked_Track') },
      });
      assert.equal(nonOwnerRes.statusCode, 403);
      assert.equal(nonOwnerRes.payload?.code, 'forbidden_not_owner');

      // Restore owner turn context
      st.lastWakeOwnerCtx = { isOwner: true, triggerUserId: '10001', source: 'compose_intent_owner', at: Date.now() };

      // 3) Invalid score structure -> 400 invalid_score
      const badScoreRes = await invokeRoute(mediaHandler, {
        method: 'POST',
        urlPath: '/api/socialV2/compose-music',
        headers: { 'x-agent-token': 'tok-compose' },
        body: { key: sessionKey, score: { title: 'EmptyTracks', tempo: 100, tracks: [] } },
      });
      assert.equal(badScoreRes.statusCode, 400);
      assert.equal(badScoreRes.payload?.code, 'invalid_score');

      // 4) Engine / SoundFont missing -> 503 engine_not_ready
      const noEngineRes = await invokeRoute(mediaHandler, {
        method: 'POST',
        urlPath: '/api/socialV2/compose-music',
        headers: { 'x-agent-token': 'tok-compose' },
        body: { key: sessionKey, score: makeValidScore('NoEngine_Track') },
      });
      assert.equal(noEngineRes.statusCode, 503);
      assert.equal(noEngineRes.payload?.code, 'engine_not_ready');

      // 5) On POSIX, provision a mock FluidSynth executable + SoundFont and verify full render + OneBot delivery!
      if (process.platform !== 'win32' && loopbackListenAllowed) {
        const binDir = path.join(runtimeDir, 'bin', 'fluidsynth');
        const sfDir = path.join(runtimeDir, 'soundfonts');
        fs.mkdirSync(binDir, { recursive: true });
        fs.mkdirSync(sfDir, { recursive: true });
        fs.writeFileSync(path.join(sfDir, 'MuseScore_General.sf3'), Buffer.alloc(128, 0x53));

        const mockFsBin = path.join(binDir, 'fluidsynth');
        fs.writeFileSync(
          mockFsBin,
          `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const fIdx = args.indexOf('-F');
const outWav = fIdx >= 0 ? args[fIdx + 1] : '';
if (!outWav) process.exit(2);
const buf = Buffer.alloc(256, 0);
buf.write('RIFF', 0);
buf.writeUInt32LE(248, 4);
buf.write('WAVEfmt ', 8);
fs.writeFileSync(outWav, buf);
`,
          { mode: 0o755 },
        );

        const okRes = await invokeRoute(mediaHandler, {
          method: 'POST',
          urlPath: '/api/socialV2/compose-music',
          headers: { 'x-agent-token': 'tok-compose' },
          body: {
            key: sessionKey,
            score: makeValidScore('Delivered_Starlight_Box'),
            replyText: '给你编好啦，听听看喜不喜欢～',
            throughSeq: 12,
          },
        });
        assert.equal(okRes.statusCode, 200);
        assert.equal(okRes.payload?.ok, true);
        assert.equal(okRes.payload?.code, 'delivered');
        assert.equal(okRes.payload?.delivered, true);
        assert.equal(okRes.payload?.replySent, true);
        assert.equal(okRes.payload?.markedRead, true);
        assert.equal(ackedSeq, 12);
        assert.equal(sentBubbles.length, 1);
        assert.deepEqual(sentBubbles[0].msgs, ['给你编好啦，听听看喜不喜欢～']);
        assert.ok(
          onebotCalls.some((c) => c.url === '/upload_group_file' && c.headers.authorization === 'Bearer ob-secret'),
          'Expected OneBot upload_group_file call with configured Bearer token inside sandbox',
        );
      }
    } finally {
      await mgr.close();
      if (onebotServer.listening) await new Promise((resolve) => onebotServer.close(resolve));
      cleanupDirSafe(tmpRoot);
    }
  });
});
