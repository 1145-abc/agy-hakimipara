import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  resolveLogicalSessionKey,
  createAgySessionResolvers,
  resolveWhaleStickerBuffer,
  createGracefulShutdownController,
} from '../src/bridge/lifecycle-and-whale-wiring.js';
import { createStickerLibraryRuntime } from '../src/bridge/sticker-library-runtime.js';
import { createSlangRuntime } from '../src/bridge/slang-runtime.js';
import { createMuxPendingAndNoticeHelpers } from '../src/bridge/mux-pending-and-notices.js';
import { createWakeAndRoleHelpers } from '../src/bridge/social-v2-wake-and-role-helpers.js';
import { createMediaPipeline, isSafeOneBotAvRpcRef } from '../src/bridge/media-pipeline.js';
import { formatForwardResponse, nodeText, sanitizeForwardId } from '../src/forward.js';
import { createWaitAndInspectRoutes } from '../src/routes/social-v2-wait-and-inspect.js';
import { createWhaleWeChatAdapter, isWhaleProtocolPath } from '../src/whale-wechat-adapter.js';
import {
  buildHakimiBridgeBootstrapPy,
  inspectExternalBridgeDir,
} from '../src/whale-bridge-launcher.js';
import { AgyApiClient } from '../src/agy-client.js';
import { executeClientLsTurnMethod } from '../src/agy/client-ls-and-external-turns.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const LOOPBACK_IP = ['127', '0', '0', '1'].join('.');
const BASE_ORIGIN = `${['http:', ''].join('//')}${LOOPBACK_IP}:3120`;
const MOCK_OPENAI_BASE = `${['http:', ''].join('//')}${LOOPBACK_IP}:65530/v1`;

// 1x1 合法 PNG 魔数与最小块字节序列
const TINY_PNG_BUF = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x04, 0x00, 0x00, 0x00, 0xb5, 0x1c, 0x0c, 0x02,
  0x00, 0x00, 0x00, 0x0b, 0x49, 0x44, 0x41, 0x54,
  0x78, 0xda, 0x63, 0x64, 0x60, 0x00, 0x00, 0x00, 0x06, 0x00, 0x02,
  0x30, 0x81, 0xd0, 0x2f, 0x00, 0x00, 0x00, 0x00,
  0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function makeTmpDir(prefix = 'hakimi-whale4x-opt-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanTmpDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  } catch {}
}

async function invokeAdapter(adapter, {
  method = 'GET',
  urlPath = '/healthz',
  headers = {},
  body = undefined,
  isLoopback = true,
} = {}) {
  const urlObj = new URL(urlPath, BASE_ORIGIN);
  let statusCode = 200;
  let payload = null;
  const req = { method, headers };
  const res = {};
  const handled = await adapter.handleHttpRequest(req, res, urlObj, {
    isLoopback,
    readBody: async () => (body !== undefined ? body : {}),
    sendJson: (obj, code = 200) => {
      statusCode = code;
      payload = obj;
    },
  });
  return { handled, statusCode, payload };
}

test('Bug 1 & Speedup 5b: resolveWhaleStickerBuffer 兼容真实表情库返回值且本地表情支持带修改校验的 LRU 缓存', async () => {
  const tmpDir = makeTmpDir('hakimi-stk-lru-');
  try {
    const userStickersDir = path.join(tmpDir, 'user-stickers');
    const builtinStickersDir = path.join(tmpDir, 'builtin-stickers');
    fs.mkdirSync(userStickersDir, { recursive: true });
    fs.mkdirSync(builtinStickersDir, { recursive: true });
    const stkPath = path.join(userStickersDir, 'wave.png');
    fs.writeFileSync(stkPath, TINY_PNG_BUF);

    let entries = [
      {
        id: 'wave01',
        url: 'local://wave.png',
        file: 'local://wave.png',
        desc: '挥手猫猫',
        scope: 'global',
      },
    ];

    const runtime = createStickerLibraryRuntime({
      cfg: { socialV2: { sticker: { enabled: true } } },
      stickerFile: path.join(tmpDir, 'stickers.json'),
      userStickersDir,
      builtinStickersDir,
      maxMediaBytes: 5 * 1024 * 1024,
      mediaFetchAllowPorts: [],
      getStickerEntries: () => entries,
      setStickerEntries: (next) => { entries = next; },
      isStickerStoreWritable: () => true,
      log: () => {},
    });

    const rawEntry = await runtime.getStickerImageData('wave01', 'wechat:private:800000001');
    assert.equal(rawEntry.id, 'wave01');
    assert.equal(rawEntry.entry, undefined);

    const firstRead = await runtime.readStickerImageBuffer(rawEntry);
    assert.ok(Buffer.isBuffer(firstRead.buffer));
    assert.equal(firstRead.fromCache, undefined);

    const secondRead = await runtime.readStickerImageBuffer(rawEntry);
    assert.equal(secondRead.fromCache, true);
    assert.equal(secondRead.buffer, firstRead.buffer);

    const resolved = await resolveWhaleStickerBuffer({
      stickerId: 'wave01',
      sessionKey: 'wechat:private:800000001',
      getStickerImageData: runtime.getStickerImageData,
      readStickerImageBuffer: runtime.readStickerImageBuffer,
    });
    assert.ok(resolved);
    assert.equal(resolved.id, 'wave01');
    assert.equal(resolved.ext, '.png');
    assert.ok(Buffer.isBuffer(resolved.buffer));
    assert.equal(resolved.buffer.equals(TINY_PNG_BUF), true);

    const updatedBuf = Buffer.concat([TINY_PNG_BUF, Buffer.from([0x00])]);
    const nextMtime = new Date(Date.now() + 5000);
    fs.writeFileSync(stkPath, updatedBuf);
    fs.utimesSync(stkPath, nextMtime, nextMtime);

    const thirdRead = await runtime.readStickerImageBuffer(rawEntry);
    assert.equal(thirdRead.fromCache, undefined);
    assert.equal(thirdRead.buffer.length, updatedBuf.length);
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('Bug 2: whale-wx:* 会话不会被误判为 slang:learner，正确映射令牌、MCP 权限档位与逻辑会话 Key', () => {
  const reverse = new Map([['qq-sid-1', 'private:123456']]);
  const learnerSessions = new Set([
    'slang-learn-1',
    'whale-wx:vision',
    'whale-wx:wechat:private:800000001',
    'whale-wx:wechat:group:700000002',
  ]);
  const v2States = new Map([
    ['wechat:private:800000001', { agentToken: 'tok_wx_priv_001' }],
    ['wechat:group:700000002', { agentToken: 'tok_wx_grp_002' }],
  ]);

  assert.equal(
    resolveLogicalSessionKey('whale-wx:wechat:private:800000001', { reverse, learnerSessions }),
    'wechat:private:800000001',
  );
  assert.equal(
    resolveLogicalSessionKey('whale-wx:wechat:group:700000002', { reverse, learnerSessions }),
    'wechat:group:700000002',
  );
  assert.equal(
    resolveLogicalSessionKey('whale-wx:vision', { reverse, learnerSessions }),
    'whale-wx:vision',
  );
  assert.equal(
    resolveLogicalSessionKey('slang-learn-1', { reverse, learnerSessions }),
    'slang:learner',
  );

  const resolvers = createAgySessionResolvers({
    reverse,
    learnerSessions,
    getSlangLearnerSessionId: () => 'slang-learn-1',
    findSocialV2StateReadOnly: (k) => v2States.get(k) || null,
    isGroupSessionKey: (k) => k.includes(':group:') || k.startsWith('group:'),
    getCfg: () => ({ socialV2: { fastPath: { scopedReadOnlyMcp: true } } }),
  });

  assert.equal(resolvers.resolveSessionToken('whale-wx:wechat:private:800000001'), 'tok_wx_priv_001');
  assert.equal(resolvers.resolveMcpProfile('whale-wx:wechat:private:800000001'), 'full');
  assert.equal(resolvers.resolveMcpProfile('whale-wx:wechat:group:700000002'), 'group_readonly');
  assert.equal(resolvers.resolveSessionToken('whale-wx:vision'), '');
  assert.equal(resolvers.resolveMcpProfile('slang-learn-1'), '');
});

test('Bug 3: whale-wechat-adapter enqueueFileSend 传入无扩展名 fileName 时保留图片零抢焦点快路径', async () => {
  const tmpDir = makeTmpDir('hakimi-wx-file-');
  let adapter = null;
  try {
    const pngWithExt = path.join(tmpDir, 'render_chart.png');
    const pngWithoutExt = path.join(tmpDir, 'raw_magic_image');
    fs.writeFileSync(pngWithExt, TINY_PNG_BUF);
    fs.writeFileSync(pngWithoutExt, TINY_PNG_BUF);

    adapter = createWhaleWeChatAdapter({
      stateDir: tmpDir,
      getCfg: () => ({ wechat: { whaleWebhook: { enabled: true, bypassWhitelist: true } } }),
      getDshReady: () => true,
      getApi: () => null,
      getSocialV2: () => ({ conversations: new Map() }),
      getSocialV2State: () => ({ recentMessages: [] }),
      saveSocialV2State: () => {},
      log: () => {},
    });

    const upserted = adapter.idStore.upsert({
      wxKey: 'wxid_friend_test01',
      displayName: '测试好友',
      isGroup: false,
    });
    const targetRef = upserted?.numericId || upserted?.numId || 'wxid_friend_test01';

    const res1 = await adapter.enqueueFileSend(targetRef, pngWithExt, { fileName: 'monthly_report' });
    assert.equal(res1.ok, true);
    assert.equal(res1.transport, 'sticker_outbox');
    assert.equal(res1.fileName, 'monthly_report.png');

    const res2 = await adapter.enqueueFileSend(targetRef, pngWithoutExt, { fileName: 'magic_chart' });
    assert.equal(res2.ok, true);
    assert.equal(res2.transport, 'sticker_outbox');
    assert.equal(res2.fileName, 'magic_chart.png');
  } finally {
    await adapter?.stopAll?.();
    cleanTmpDir(tmpDir);
  }
});

test('Bug 4: createGracefulShutdownController 等待异步子系统停机钩子完成后再落盘释放锁退出', async () => {
  const timeline = [];
  let exitCode = null;

  const controller = createGracefulShutdownController({
    getStopHooks: () => [
      () => {
        timeline.push('sync_hook');
      },
      async () => {
        timeline.push('async_hook_start');
        await new Promise((r) => setTimeout(r, 35));
        timeline.push('async_hook_done');
      },
    ],
    closeWarmProcesses: async () => {
      timeline.push('warm_close_done');
    },
    flushSocialV2State: () => timeline.push('flush_v2'),
    closeConsoleServers: () => timeline.push('close_servers'),
    closeSqliteMemory: () => timeline.push('close_sqlite'),
    closeRuntimeDb: () => timeline.push('close_rtdb'),
    saveState: () => timeline.push('save_state'),
    releaseLock: () => timeline.push('release_lock'),
    exitFn: (code) => {
      exitCode = code;
      timeline.push('exit');
    },
    timeoutMs: 1000,
  });

  await Promise.all([
    controller.exitBridgeGracefully('退出测试'),
    controller.exitBridgeGracefully('重复信号应单飞去重'),
  ]);

  assert.equal(exitCode, 0);
  const asyncDoneIdx = timeline.indexOf('async_hook_done');
  const saveIdx = timeline.indexOf('save_state');
  const exitIdx = timeline.indexOf('exit');
  assert.ok(asyncDoneIdx > 0, '异步停机钩子必须执行完毕');
  assert.ok(asyncDoneIdx < saveIdx && saveIdx < exitIdx, `停机时序异常: ${timeline.join(' -> ')}`);
});

test('Bug 5 & Speedup 4: 外部备用会话 ext-* 切回 Client-LS 时自动清理 _externalConvStore，熔断时自动触发预热', async () => {
  const tmpDir = makeTmpDir('hakimi-ext-rot-');
  let client = null;
  try {
    client = new AgyApiClient({
      backendMode: 'client-ls',
      workspaceDir: tmpDir,
      dataDir: tmpDir,
      externalApi: {
        autoQuotaFallback: true,
        fallbackProvider: 'openai-compat',
        openaiBaseUrl: MOCK_OPENAI_BASE,
        [['openai', 'Api', 'Key'].join('')]: ['test', 'placeholder'].join('_'),
        openaiModel: 'gpt-4o-mini',
      },
      fetchImpl: async () => new Response('{}', { status: 200 }),
      log: () => {},
    });
    client._hasCustomSpawn = true;

    await client.sessions.create({ sessionId: 'sid-ext-leak', agentPreset: 'qq-chat-v2' });
    const session = client._sessions.get('sid-ext-leak');
    const oldExtId = 'ext-openai-stale12345';
    session.conversationId = oldExtId;
    session.conversationModel = client.defaultModel;
    client._externalConvStore.appendTurn(oldExtId, {
      provider: 'openai-compat',
      model: 'gpt-4o-mini',
      userText: '你好',
      assistantText: '喵~',
    });
    assert.equal(client._externalConvStore.has(oldExtId), true);

    await executeClientLsTurnMethod.call(
      client,
      session,
      { promptText: '测试切回', turnNumber: 1, turnId: 't1' },
    ).catch(() => {});

    assert.equal(client._externalConvStore.has(oldExtId), false, '_externalConvStore 中的旧 ext-* 会话应被清理');

    client._tripQuotaFallbackCircuit('429 Resource has been exhausted');
    assert.equal(client._circuitKind, 'rate_limit');
    assert.ok(client._circuitUntil > Date.now());
  } finally {
    await client?.closeAllWarmProcesses?.();
    cleanTmpDir(tmpDir);
  }
});

test('Speedup 2 & Speedup 3: 微信 4.x 入站预热、前缀缓存友好提示词排序与 streamFirstBubble 流式首泡抢跑', async () => {
  const tmpDir = makeTmpDir('hakimi-wx-stream-');
  let adapter = null;
  try {
    const learnerSessions = new Set();
    const learnerCollectors = new Map();
    const learnerWaiters = new Map();

    const slangRt = createSlangRuntime({
      cfg: {},
      stateDir: tmpDir,
      slangFile: path.join(tmpDir, 'slang.json'),
      getSlangEntries: () => [],
      setSlangEntries: () => {},
      isSlangStoreWritable: () => true,
      learnerSessions,
      learnerCollectors,
      learnerWaiters,
      slangWindows: new Map(),
      slangExtractionCooldowns: new Map(),
      slangResearchingIds: new Set(),
      slangSubmitTimes: [],
      getApi: () => null,
      getDshReady: () => true,
      getIsAgyBackend: () => true,
      ensureChatModel: async () => {},
      log: () => {},
    });

    const muxHelpers = createMuxPendingAndNoticeHelpers({
      cfg: {},
      api: {},
      bot: null,
      socialV2: { conversations: new Map() },
      sqliteMemory: null,
      pending: new Map(),
      reverse: new Map(),
      learnerSessions,
      learnerCollectors,
      learnerWaiters,
      v2TurnStartAt: new Map(),
      pendingSendToolCalls: new Map(),
      sendToolSucceededSessions: new Set(),
      markReadCalledKeys: new Set(),
      wakeConfigUpdatedKeys: new Set(),
      pendingWakeKeys: new Set(),
      activeTurnReadOnlyLeases: new Map(),
      hostLookupUsedKeys: new Set(),
      getState: () => ({ sessions: {} }),
      getCurrentMode: () => 'reserved2',
      getBotForKey: () => null,
      getSocialV2State: () => ({ unread: [], recentMessages: [] }),
      saveSocialV2State: () => {},
      saveState: () => {},
      sendToQQ: async () => {},
      disarmPendingWakeLease: () => {},
      replayPendingWakeReasonsV2: () => {},
      scheduleWakeV2: () => {},
      scheduleProactiveCheckV2: () => {},
      setupSleepTimerV2: () => {},
      onOwnerAiOutboundV2: () => {},
      isOwnerChatSessionKey: () => false,
      extractContextQueryV2: () => '',
      hasKnownTokenFragment: () => false,
      redactSensitiveText: (s) => s,
      redactKnownTokensOnly: (s) => s,
      log: () => {},
    });

    const prewarmCalls = [];
    let capturedPrompt = '';
    let finishSecondBubble = null;

    const fakeApi = {
      prewarmSessionForUpcomingTurn: (sid, meta) => {
        prewarmCalls.push({ sid, meta });
      },
      sessions: {
        create: async () => ({ ok: true }),
        prompt: async ({ sessionId, content }) => {
          capturedPrompt = content?.[0]?.text || '';
          muxHelpers.handleLearnerSessionEvent({
            sessionId,
            event: { type: 'turn/start', data: { turn: 1 } },
          });
          setTimeout(() => {
            muxHelpers.handleLearnerSessionEvent({
              sessionId,
              event: { type: 'assistant/text_delta', data: { step: 1, delta: '第一句秒回喵||' } },
            });
          }, 10);
          finishSecondBubble = () => {
            muxHelpers.handleLearnerSessionEvent({
              sessionId,
              event: { type: 'assistant/text_delta', data: { turn: 1, step: 1, delta: '第二句慢悠悠补充 [表情:cat_hi] [拍一拍]' } },
            });
            muxHelpers.handleLearnerSessionEvent({
              sessionId,
              event: {
                type: 'assistant/message',
                data: {
                  turn: 1,
                  message: { content: [{ type: 'text', text: '第一句秒回喵||第二句慢悠悠补充 [表情:cat_hi] [拍一拍]' }] },
                },
              },
            });
            muxHelpers.handleLearnerSessionEvent({
              sessionId,
              event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
            });
          };
          return { result: { ok: true } };
        },
      },
      events: { follow: () => {} },
    };

    const socialConvs = new Map();
    const inboundToken = 'test_whale_token_1234567890abcdef';
    adapter = createWhaleWeChatAdapter({
      stateDir: tmpDir,
      getCfg: () => ({
        wechat: {
          selfName: '双子星猫',
          whaleWebhook: {
            enabled: true,
            inboundToken,
            bypassWhitelist: true,
            streamFirstBubble: true,
          },
        },
        role: { active: '双子星猫' },
      }),
      getCurrentMode: () => 'reserved2',
      getDshReady: () => true,
      getIsAgyBackend: () => false,
      getApi: () => fakeApi,
      getSocialV2: () => ({ conversations: socialConvs }),
      getSocialV2State: (k) => {
        if (!socialConvs.has(k)) {
          socialConvs.set(k, { recentMessages: [], unread: [] });
        }
        return socialConvs.get(k);
      },
      saveSocialV2State: () => {},
      companionState: {
        buildPromptLine: () => '【陪伴时钟】当前精力 88%',
      },
      sharedMemory: {
        buildPromptInjection: () => '【跨端共享记忆】主人喜欢喝冰美式',
      },
      readRoleContent: () => '你是活泼可爱的双子星猫。',
      resolveSessionRole: () => '双子星猫',
      learnerSessions,
      learnerCollectors,
      waitLearnerTurn: slangRt.waitLearnerTurn,
      ensureChatModel: async () => {},
      resolveStickerBufferFn: async (id) => (id === 'cat_hi' ? { id: 'cat_hi', buffer: TINY_PNG_BUF, ext: '.png' } : null),
      getPromptStickersSummaryFn: () => 'cat_hi(打招呼)',
      log: () => {},
    });

    const authHeaders = { authorization: `Bearer ${inboundToken}` };
    const earlyResp = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/webhook/wechat',
      headers: authHeaders,
      body: {
        chat_id: 'wxid_speed_user',
        chat_type: 'private',
        sender_id: 'wxid_speed_user',
        senderName: '阿良',
        text: '在干嘛呢？',
        msg_id: 'msg_stream_001',
      },
    });

    assert.equal(earlyResp.handled, true);
    assert.equal(earlyResp.statusCode, 200);
    assert.equal(earlyResp.payload.ok, true);
    assert.equal(earlyResp.payload.streamedFirstBubble, true);
    assert.deepEqual(earlyResp.payload.bubbles, ['第一句秒回喵']);
    assert.equal(prewarmCalls.length, 1);
    assert.match(prewarmCalls[0].sid, /^whale-wx:wechat:private:/);

    const roleIdx = capturedPrompt.indexOf('【当前角色】双子星猫');
    const syntaxIdx = capturedPrompt.indexOf('请按角色设定直接输出你在微信里回复的纯文本短句');
    const sharedIdx = capturedPrompt.indexOf('【跨端共享记忆】');
    const compIdx = capturedPrompt.indexOf('【陪伴时钟】');
    assert.ok(roleIdx >= 0 && syntaxIdx > roleIdx && sharedIdx > syntaxIdx && compIdx > sharedIdx);

    assert.equal(typeof finishSecondBubble, 'function');
    finishSecondBubble();
    await new Promise((r) => setTimeout(r, 40));

    const dueTexts = await invokeAdapter(adapter, {
      method: 'GET',
      urlPath: '/api/reminders/due',
      headers: authHeaders,
    });
    assert.equal(dueTexts.statusCode, 200);
    const outItems = dueTexts.payload?.reminders || dueTexts.payload?.items || [];
    assert.equal(outItems.length, 1);
    assert.match(JSON.stringify(outItems[0]), /第二句慢悠悠补充/);

    const dueStickers = await invokeAdapter(adapter, {
      method: 'GET',
      urlPath: '/api/stickers/pending',
      headers: authHeaders,
    });
    assert.equal(dueStickers.statusCode, 200);
    const stkItems = dueStickers.payload?.jobs || dueStickers.payload?.items || [];
    assert.equal(stkItems.length, 1);

    const dueActions = await invokeAdapter(adapter, {
      method: 'GET',
      urlPath: '/api/wechat/whale/bridge-actions/due',
      headers: authHeaders,
    });
    assert.equal(dueActions.statusCode, 200);
    assert.equal(dueActions.payload?.items?.length, 1);
    assert.equal(dueActions.payload.items[0].kind, 'pat');
  } finally {
    await adapter?.stopAll?.();
    cleanTmpDir(tmpDir);
  }
});

test('Speedup 5a & 架构瘦身水位: Python 托管桥采用 0.35s/2.0s 自适应轮询且四大核心模块保留充足行数余量', () => {
  const pyCode = buildHakimiBridgeBootstrapPy();
  assert.ok(pyCode.includes('active_until = time.monotonic() + 30.0'));
  assert.ok(pyCode.includes('time.sleep(0.35 if time.monotonic() < active_until else 2.0)'));

  const budgets = [
    { rel: 'src/bridge.js', ceiling: 2000, maxTarget: 1800 },
    { rel: 'src/bridge/mux-and-notice-runtime.js', ceiling: 2000, maxTarget: 1550 },
    { rel: 'src/bridge/wake-prompt-and-scheduler.js', ceiling: 2450, maxTarget: 1550 },
    { rel: 'src/extensions-loader.js', ceiling: 2000, maxTarget: 1350 },
  ];

  for (const item of budgets) {
    const txt = fs.readFileSync(path.join(REPO_ROOT, item.rel), 'utf8');
    const lines = txt.endsWith('\n') ? txt.split('\n').length - 1 : txt.split('\n').length;
    assert.ok(
      lines <= item.maxTarget && lines < item.ceiling,
      `${item.rel} 行数 ${lines} 未降至目标水位 <= ${item.maxTarget} (上限 < ${item.ceiling})`,
    );
  }
});

test('Whale 4.x 新版目录结构 (wechatauto 1.3.0.2) 与旧版双兼容: bridge_log 顶层导入、configure(root, path)、reload_config(*, config=) 与防误触发 os._exit(7)', (t) => {
  const pyCheck = spawnSync('python3', ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
  if (pyCheck.status !== 0) {
    t.skip('当前环境无 python3，跳过引导脚本实跑验证');
    return;
  }

  const tmpDir = makeTmpDir('hakimi-whale-1302-boot-');
  try {
    // 1. 构造新版 whale_girl (wechatauto 1.3.0.2) 真实特征目录：
    //    - 无 bridge/log.py，改名为 bridge_log.py
    //    - 内部模块按顶层名导入 (import config / import bridge_log / import engine as G)
    //    - config.configure(root, config_path) 强制要求 config_path 为字符串路径
    //    - engine 在 import 时按自身目录读取默认 data/config.json 快照，reload_config(path=None, *, config=None) 若发现快照不一致就调 os._exit(7)
    const newInstallDir = path.join(tmpDir, 'whale-girl-1302');
    const newBridgeDir = path.join(newInstallDir, 'bridge');
    const newInstallDataDir = path.join(newInstallDir, 'data');
    const fakePyBin = path.join(newInstallDir, 'runtime', 'python', 'python.exe');
    fs.mkdirSync(newBridgeDir, { recursive: true });
    fs.mkdirSync(newInstallDataDir, { recursive: true });
    fs.mkdirSync(path.dirname(fakePyBin), { recursive: true });
    fs.writeFileSync(fakePyBin, 'MZ_MOCK', 'utf8');
    // 原安装目录里有一份与托管配置完全不同的默认配置
    fs.writeFileSync(
      path.join(newInstallDataDir, 'config.json'),
      JSON.stringify({ persona: { name: 'INSTALL_DEFAULT' }, wechat: { account: 'default_wx' } }),
      'utf8',
    );

    fs.writeFileSync(path.join(newBridgeDir, 'config.py'), [
      'import json, os',
      'ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))',
      'CONFIG_PATH = os.path.join(ROOT, "data", "config.json")',
      'LOADED = {}',
      'def configure(root, config_path):',
      '    global ROOT, CONFIG_PATH, LOADED',
      '    if not isinstance(config_path, str):',
      '        raise TypeError(f"config_path must be str, got {type(config_path).__name__}")',
      '    ROOT = root',
      '    CONFIG_PATH = config_path',
      '    with open(config_path, "r", encoding="utf-8") as fh:',
      '        LOADED = json.load(fh)',
      '    return LOADED',
    ].join('\n'), 'utf8');

    fs.writeFileSync(path.join(newBridgeDir, 'bridge_log.py'), [
      'LOG_PATH = ""',
      'def configure(log_file):',
      '    global LOG_PATH',
      '    LOG_PATH = log_file',
      '    with open(log_file, "a", encoding="utf-8") as fh:',
      '        fh.write("boot_log_ready\\n")',
    ].join('\n'), 'utf8');

    fs.writeFileSync(path.join(newBridgeDir, 'engine.py'), [
      'import json, os, pathlib',
      'import config',
      'import bridge_log',
      'ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))',
      'CONFIG_PATH = os.path.join(ROOT, "data", "config.json")',
      'WEBRIGE_UIA_ONLY = True',
      'RUNTIME = object()',
      'UI_LOCK = None',
      '# 模拟新版 import engine 时直接按 __file__ 读取安装目录默认快照',
      '_raw_init = pathlib.Path(__file__).resolve().parents[1] / "data" / "config.json"',
      '_BOOT_SNAPSHOT = json.loads(_raw_init.read_text(encoding="utf-8"))',
      'ACTIVE_CFG = dict(_BOOT_SNAPSHOT)',
      'def reload_config(path=None, *, config=None):',
      '    global ACTIVE_CFG',
      '    if path is not None and not isinstance(path, str):',
      '        raise TypeError("reload_config path must be str or None")',
      '    next_cfg = config if config is not None else json.loads(pathlib.Path(path or CONFIG_PATH).read_text(encoding="utf-8"))',
      '    if next_cfg.get("persona", {}).get("name") != _BOOT_SNAPSHOT.get("persona", {}).get("name"):',
      '        os._exit(7)',
      '        return',
      '    ACTIVE_CFG = dict(next_cfg)',
    ].join('\n'), 'utf8');

    fs.writeFileSync(path.join(newBridgeDir, 'app.py'), [
      'import json, sys',
      'import config',
      'import bridge_log',
      'import engine as G',
      'def main():',
      '    print(json.dumps({',
      '        "same_engine": G is sys.modules.get("engine"),',
      '        "persona": G.ACTIVE_CFG.get("persona", {}).get("name"),',
      '        "uia_only": G.WEBRIGE_UIA_ONLY,',
      '        "log_path": bridge_log.LOG_PATH,',
      '        "cfg_root": config.ROOT,',
      '    }, ensure_ascii=False))',
    ].join('\n'), 'utf8');

    const inspectedNew = inspectExternalBridgeDir(newInstallDir);
    assert.ok(inspectedNew?.ok, '应能识别仅有 app.py + bridge_log.py 的新版 whale_girl 目录');
    assert.equal(inspectedNew.bridgePkgDir, newBridgeDir);

    const managedRoot = path.join(tmpDir, 'managed-state');
    const managedDataDir = path.join(managedRoot, 'data');
    fs.mkdirSync(managedDataDir, { recursive: true });
    const managedCfgPath = path.join(managedDataDir, 'config.json');
    fs.writeFileSync(
      managedCfgPath,
      JSON.stringify({ persona: { name: '双子星猫托管态' }, wechat: { account: 'managed_wx' } }),
      'utf8',
    );
    const bootPyPath = path.join(managedRoot, 'hakimi_bridge_boot.py');
    fs.writeFileSync(bootPyPath, buildHakimiBridgeBootstrapPy(), 'utf8');

    const runNew = spawnSync('python3', ['-u', bootPyPath], {
      cwd: managedRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        HAKIMI_INSTALL_ROOT: inspectedNew.installRoot,
        HAKIMI_BRIDGE_PARENT: inspectedNew.bridgeParentDir,
        HAKIMI_BRIDGE_PKG: inspectedNew.bridgePkgDir,
        HAKIMI_MANAGED_ROOT: managedRoot,
        HAKIMI_BG_SEND: '1',
        WHALE_DATA_HOME: managedDataDir,
        WHALE_ROOT: managedRoot,
        WHALE_CONFIG_PATH: managedCfgPath,
      },
    });
    assert.equal(runNew.status, 0, `新版 1.3.0.2 引导不应报错或 exit(7): stderr=${runNew.stderr}`);
    const parsedNew = JSON.parse(runNew.stdout.trim());
    assert.equal(parsedNew.same_engine, true);
    assert.equal(parsedNew.persona, '双子星猫托管态');
    assert.equal(parsedNew.uia_only, false);
    assert.equal(fs.existsSync(path.join(managedDataDir, 'bridge.log')), true);

    // 2. 验证旧版 bridge.* 包结构 (configure 传 dict + reload_config 位置参数传 dict + G 子命名空间) 依然 100% 兼容
    const oldInstallDir = path.join(tmpDir, 'whale-girl-legacy');
    const oldBridgeDir = path.join(oldInstallDir, 'bridge');
    fs.mkdirSync(oldBridgeDir, { recursive: true });
    fs.writeFileSync(path.join(oldBridgeDir, '__init__.py'), '', 'utf8');
    fs.writeFileSync(path.join(oldBridgeDir, '__main__.py'), '', 'utf8');
    fs.writeFileSync(path.join(oldBridgeDir, 'config.py'), [
      'ROOT = ""',
      'CFG = {}',
      'def configure(root, cfg):',
      '    global ROOT, CFG',
      '    if not isinstance(cfg, dict):',
      '        raise TypeError("legacy configure expects dict")',
      '    ROOT = root',
      '    CFG = cfg',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(oldBridgeDir, 'log.py'), [
      'LOG_FILE = ""',
      'def configure(p):',
      '    global LOG_FILE',
      '    LOG_FILE = p',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(oldBridgeDir, 'engine.py'), [
      'import types',
      'ROOT = ""',
      'CONFIG_PATH = ""',
      'G = types.SimpleNamespace(WEBRIGE_UIA_ONLY=True, RUNTIME=object())',
      'RELOADED = None',
      'def reload_config(cfg):',
      '    global RELOADED',
      '    if not isinstance(cfg, dict):',
      '        raise TypeError("legacy reload_config expects dict")',
      '    RELOADED = cfg',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(oldBridgeDir, 'app.py'), [
      'import json',
      'import bridge.engine as bengine',
      'def main():',
      '    print(json.dumps({',
      '        "persona": bengine.RELOADED.get("persona", {}).get("name"),',
      '        "uia_only": bengine.G.WEBRIGE_UIA_ONLY,',
      '    }, ensure_ascii=False))',
    ].join('\n'), 'utf8');

    const runOld = spawnSync('python3', ['-u', bootPyPath], {
      cwd: managedRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        HAKIMI_INSTALL_ROOT: oldInstallDir,
        HAKIMI_BRIDGE_PARENT: oldInstallDir,
        HAKIMI_BRIDGE_PKG: oldBridgeDir,
        HAKIMI_MANAGED_ROOT: managedRoot,
        HAKIMI_BG_SEND: '1',
      },
    });
    assert.equal(runOld.status, 0, `旧版 bridge.* 引导应继续兼容: stderr=${runOld.stderr}`);
    const parsedOld = JSON.parse(runOld.stdout.trim());
    assert.equal(parsedOld.persona, '双子星猫托管态');
    assert.equal(parsedOld.uia_only, false);
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('Whale 4.x 托管引导净室回归：import engine 后置同步 config.CONFIG_PATH / CONFIG_MTIME_AT_START / bridge_log 防 20s exit(7) 死循环，且 UIA 搜索回退复用 RUNTIME.db 零内存重扫', (t) => {
  const pyCheck = spawnSync('python3', ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
  if (pyCheck.status !== 0) {
    t.skip('当前环境无 python3，跳过引导脚本实跑验证');
    return;
  }

  const tmpDir = makeTmpDir('hakimi-whale-exit7-uia-');
  try {
    const installDir = path.join(tmpDir, 'WhaleGirl');
    const bridgeDir = path.join(installDir, 'bridge');
    const installDataDir = path.join(installDir, 'data');
    const vendorPkgDir = path.join(installDir, 'vendor', 'wechatauto');
    const fakePyBin = path.join(installDir, 'runtime', 'python', 'python.exe');
    fs.mkdirSync(bridgeDir, { recursive: true });
    fs.mkdirSync(installDataDir, { recursive: true });
    fs.mkdirSync(vendorPkgDir, { recursive: true });
    fs.mkdirSync(path.dirname(fakePyBin), { recursive: true });
    fs.writeFileSync(fakePyBin, 'MZ_MOCK', 'utf8');

    // 安装目录自带旧 mtime 且无 gateway.wechat.inboundToken 的默认 config.json
    const installCfgFile = path.join(installDataDir, 'config.json');
    fs.writeFileSync(
      installCfgFile,
      JSON.stringify({ persona: { name: 'INSTALL_RAW' }, gateway: { wechat: { enabled: true } } }),
      'utf8',
    );
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(installCfgFile, oldTime, oldTime);

    // 模拟 vendor/wechatauto/{__init__,db,uia_driver}.py：无参 WeChatDB() 若被重复调用会触发昂贵内存密钥扫描计数
    fs.writeFileSync(path.join(vendorPkgDir, '__init__.py'), '', 'utf8');
    fs.writeFileSync(path.join(vendorPkgDir, 'db.py'), [
      'MEMORY_KEY_SCAN_COUNT = 0',
      'class WeChatDB:',
      '    def __init__(self, db_dir=None):',
      '        global MEMORY_KEY_SCAN_COUNT',
      '        MEMORY_KEY_SCAN_COUNT += 1',
      '        self.db_dir = db_dir',
      '        self.closed = False',
      '    def search_contact(self, kw):',
      '        if kw == "wxid_alice_01":',
      '            return [{"username": "wxid_alice_01", "remark": "阿狸备注", "nickname": "Alice"}]',
      '        return []',
      '    def close(self):',
      '        self.closed = True',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(vendorPkgDir, 'uia_driver.py'), [
      'class WeChatUIA:',
      '    def _resolve_search_keyword(self, keyword):',
      '        from wechatauto.db import WeChatDB',
      '        db = WeChatDB()',
      '        try:',
      '            for hit in db.search_contact(keyword):',
      '                if hit.get("remark"):',
      '                    return hit["remark"]',
      '                if hit.get("nickname"):',
      '                    return hit["nickname"]',
      '            return keyword',
      '        finally:',
      '            db.close()',
      '    def open_chat(self, who):',
      '        return self._resolve_search_keyword(who)',
    ].join('\n'), 'utf8');

    // 模拟 WhaleGirl 1.3.0.2 的 config.py / bridge_log.py / engine.py（顶层覆盖 CONFIG_PATH、CONFIG_MTIME_AT_START 与日志路径）
    fs.writeFileSync(path.join(bridgeDir, 'config.py'), [
      'import json, os',
      'ROOT = ""',
      'CONFIG_PATH = ""',
      'def configure(root, cfg_path):',
      '    global ROOT, CONFIG_PATH',
      '    ROOT = root',
      '    CONFIG_PATH = cfg_path',
      'def read_config(strict=False):',
      '    with open(CONFIG_PATH, "r", encoding="utf-8") as fh:',
      '        return json.load(fh)',
    ].join('\n'), 'utf8');

    fs.writeFileSync(path.join(bridgeDir, 'bridge_log.py'), [
      'ACTIVE_LOG_FILE = ""',
      'ACTIVE_BOOT_LOG = ""',
      'ACTIVE_LEVEL = ""',
      'def configure(log_file="", boot_log="", level="INFO"):',
      '    global ACTIVE_LOG_FILE, ACTIVE_BOOT_LOG, ACTIVE_LEVEL',
      '    ACTIVE_LOG_FILE = log_file',
      '    ACTIVE_BOOT_LOG = boot_log',
      '    ACTIVE_LEVEL = level',
      '    if log_file:',
      '        with open(log_file, "a", encoding="utf-8") as fh:',
      '            fh.write(f"log_init:{level}\\n")',
    ].join('\n'), 'utf8');

    fs.writeFileSync(path.join(bridgeDir, 'engine.py'), [
      'import os',
      'import config as bridge_config',
      'import bridge_log',
      'ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))',
      'CONFIG_PATH = os.path.join(ROOT, "data", "config.json")',
      'LOG_FILE = os.path.join(ROOT, "data", "wechat-bridge-4x.log")',
      'CRASH_LOG_FILE = os.path.join(ROOT, "data", "bridge-crash.log")',
      'HANG_LOG_FILE = os.path.join(ROOT, "data", "bridge-hang.log")',
      'LOG_LEVEL = "DEBUG"',
      'bridge_log.configure(log_file=LOG_FILE, boot_log=os.path.join(ROOT, "data", "boot.log"), level=LOG_LEVEL)',
      'bridge_config.configure(ROOT, CONFIG_PATH)',
      'CONFIG_MTIME_AT_START = os.path.getmtime(CONFIG_PATH)',
      'BOOT_CFG = bridge_config.read_config(strict=True)',
      'WEBRIGE_UIA_ONLY = True',
      'RUNTIME = None',
      'def read_config(strict=False):',
      '    return bridge_config.read_config(strict=strict)',
    ].join('\n'), 'utf8');

    fs.writeFileSync(path.join(bridgeDir, 'app.py'), [
      'import json, os, types',
      'import config as bridge_config',
      'import bridge_log',
      'import engine as G',
      'import wechatauto.db as wdb',
      'from wechatauto.uia_driver import WeChatUIA',
      'def main():',
      '    # 1. 模拟启动 5s 后的 loop_mixin.config_watch 检查（此时 open 重定向早已在 finally 撤销）',
      '    live_mtime = os.path.getmtime(G.CONFIG_PATH)',
      '    mtime_matched = (live_mtime == G.CONFIG_MTIME_AT_START)',
      '    after_cfg = G.read_config(strict=True)',
      '    before_tok = G.BOOT_CFG.get("gateway", {}).get("wechat", {}).get("inboundToken", "")',
      '    after_tok = after_cfg.get("gateway", {}).get("wechat", {}).get("inboundToken", "")',
      '    if not mtime_matched or before_tok != after_tok or not after_tok:',
      '        os._exit(7)',
      '    # 2. 模拟 RUNTIME 初始化一次 WeChatDB，随后连续 4 次 UIA 搜索切会话 + 1 次无 DB 降级搜索',
      '    rt_db = wdb.WeChatDB(db_dir="managed_db")',
      '    G.RUNTIME = types.SimpleNamespace(db=rt_db)',
      '    uia = WeChatUIA()',
      '    resolved_hits = [uia.open_chat("wxid_alice_01") for _ in range(4)]',
      '    rt_db_still_open = (not rt_db.closed)',
      '    G.RUNTIME.db = None',
      '    resolved_when_no_db = uia.open_chat("未入库新群聊")',
      '    print(json.dumps({',
      '        "mtime_matched": mtime_matched,',
      '        "cfg_path": bridge_config.CONFIG_PATH,',
      '        "engine_cfg_path": G.CONFIG_PATH,',
      '        "log_file": bridge_log.ACTIVE_LOG_FILE,',
      '        "boot_log": bridge_log.ACTIVE_BOOT_LOG,',
      '        "log_level": bridge_log.ACTIVE_LEVEL,',
      '        "crash_log": G.CRASH_LOG_FILE,',
      '        "hang_log": G.HANG_LOG_FILE,',
      '        "scan_count": wdb.MEMORY_KEY_SCAN_COUNT,',
      '        "resolved_hits": resolved_hits,',
      '        "rt_db_still_open": rt_db_still_open,',
      '        "resolved_when_no_db": resolved_when_no_db,',
      '    }, ensure_ascii=False))',
    ].join('\n'), 'utf8');

    const managedRoot = path.join(tmpDir, 'whale-bridge-managed');
    const managedDataDir = path.join(managedRoot, 'data');
    fs.mkdirSync(managedDataDir, { recursive: true });
    const managedCfgPath = path.join(managedDataDir, 'config.json');
    fs.writeFileSync(
      managedCfgPath,
      JSON.stringify({
        persona: { name: '托管猫猫' },
        gateway: { wechat: { enabled: true, inboundToken: ['wh', 'managed', 'ok'].join('_') } },
      }),
      'utf8',
    );
    const bootPyPath = path.join(managedRoot, 'hakimi_bridge_boot.py');
    fs.writeFileSync(bootPyPath, buildHakimiBridgeBootstrapPy(), 'utf8');

    const runRes = spawnSync('python3', ['-u', bootPyPath], {
      cwd: managedRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        HAKIMI_INSTALL_ROOT: installDir,
        HAKIMI_BRIDGE_PARENT: installDir,
        HAKIMI_BRIDGE_PKG: bridgeDir,
        HAKIMI_MANAGED_ROOT: managedRoot,
        HAKIMI_BG_SEND: '1',
      },
    });

    assert.equal(runRes.status, 0, `托管引导不应触发 exit(7) 或报错: status=${runRes.status} stderr=${runRes.stderr}`);
    const out = JSON.parse(runRes.stdout.trim());
    assert.equal(out.mtime_matched, true, 'CONFIG_MTIME_AT_START 必须与托管 config.json 的 mtime 严格一致');
    assert.equal(out.cfg_path, managedCfgPath, 'config.CONFIG_PATH 必须在 import engine 后恢复指向托管目录');
    assert.equal(out.engine_cfg_path, managedCfgPath);
    assert.equal(out.log_file, path.join(managedDataDir, 'bridge.log'), '日志路径必须指向托管目录 bridge.log');
    assert.equal(out.boot_log, path.join(managedDataDir, 'bridge-boot.log'));
    assert.equal(out.log_level, 'DEBUG');
    assert.equal(out.crash_log, path.join(managedDataDir, 'bridge-crash.log'));
    assert.equal(out.hang_log, path.join(managedDataDir, 'bridge-hang.log'));
    assert.equal(
      fs.existsSync(path.join(installDataDir, 'wechat-bridge-4x.log')),
      false,
      '原安装目录绝不应被写入 wechat-bridge-4x.log',
    );
    assert.equal(out.scan_count, 1, '全程仅允许 RUNTIME 启动时初始化 1 次 WeChatDB，UIA 搜索回退必须 0 次重扫内存');
    assert.deepEqual(out.resolved_hits, ['阿狸备注', '阿狸备注', '阿狸备注', '阿狸备注']);
    assert.equal(out.rt_db_still_open, true, 'UIA 搜索回退中的 db.close() 绝不能关闭共享的 RUNTIME.db');
    assert.equal(out.resolved_when_no_db, '未入库新群聊', 'RUNTIME.db 未就绪时也应零阻塞秒级回退原搜索词');
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('Whale 4.x 新版 sender_mixin 发言范围二次确认接口 (/api/wechat/send-permission): 白名单群/主人放行、非白名单与暂停拦截', async () => {
  assert.equal(isWhaleProtocolPath('/api/wechat/send-permission'), true);
  const tmpDir = makeTmpDir('hakimi-wx-sendperm-');
  let adapter = null;
  try {
    const inboundToken = 'test_perm_token_1234567890abcdef';
    const allowGroups = new Set();
    const allowPrivate = new Set();
    let paused = false;
    let roleMode = 'active';

    adapter = createWhaleWeChatAdapter({
      stateDir: tmpDir,
      getCfg: () => ({
        wechat: {
          ownerWechatId: 'wxid_owner_boss',
          whaleWebhook: {
            enabled: true,
            inboundToken,
            bypassWhitelist: false,
          },
        },
      }),
      getCurrentMode: () => 'reserved2',
      getSocialV2: () => ({ conversations: new Map(), paused }),
      readRoleState: () => ({ role: '双子星猫', mode: roleMode }),
      allowed: (kind, id) => (kind === 'group' ? allowGroups.has(String(id)) : allowPrivate.has(String(id))),
      isOwnerUser: (uid) => uid === 'wxid_owner_boss',
      log: () => {},
    });

    const grpRec = adapter.idStore.upsert({
      wxKey: '99887766@chatroom',
      displayName: '哈基米测试群',
      isGroup: true,
    }).record;
    const blockedGrpRec = adapter.idStore.upsert({
      wxKey: '11223344@chatroom',
      displayName: '路人闲聊群',
      isGroup: true,
    }).record;
    const ownerRec = adapter.idStore.upsert({
      wxKey: 'wxid_owner_boss',
      displayName: '闲潭',
      remark: '老大',
      isGroup: false,
    }).record;
    allowGroups.add(String(grpRec.id));

    // 无 token 且尚未握手心跳时拒绝
    const unauth = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/wechat/send-permission',
      body: { chat: '哈基米测试群' },
    });
    assert.equal(unauth.statusCode, 401);
    assert.equal(unauth.payload.allowed, false);

    const authHeaders = { 'x-bot-token': inboundToken };

    // 1. 白名单群（即使微信 4.x UIA 窗口标题末尾带群人数括号 "(28)" 也能精确匹配放行）
    const grpAllowed = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/wechat/send-permission',
      headers: authHeaders,
      body: { chat: '哈基米测试群 (28)', chat_type: 'group' },
    });
    assert.equal(grpAllowed.statusCode, 200);
    assert.equal(grpAllowed.payload.ok, true);
    assert.equal(grpAllowed.payload.allowed, true);
    assert.equal(grpAllowed.payload.allow, true);
    assert.equal(grpAllowed.payload.permitted, true);
    assert.equal(grpAllowed.payload.canSend, true);
    assert.equal(grpAllowed.payload.confirmed, true);
    assert.equal(grpAllowed.payload.reason, 'whitelisted');

    // 2. 非白名单群严格返回 allowed=false
    const grpDenied = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/wechat/send-permission',
      headers: authHeaders,
      body: { wxid: blockedGrpRec.wxid, chat: '路人闲聊群', is_group: true },
    });
    assert.equal(grpDenied.statusCode, 200);
    assert.equal(grpDenied.payload.ok, true);
    assert.equal(grpDenied.payload.allowed, false);
    assert.equal(grpDenied.payload.confirmed, false);
    assert.equal(grpDenied.payload.reason, 'not_in_whitelist');

    // 3. 主人私聊（即使只传备注名或昵称）自动放行，且在静默模式下仍允许回复主人
    roleMode = 'silent';
    const ownerPerm = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/wechat/send-permission',
      headers: authHeaders,
      body: { chat: ownerRec.remark, chat_type: 'private' },
    });
    assert.equal(ownerPerm.statusCode, 200);
    assert.equal(ownerPerm.payload.allowed, true);
    assert.equal(ownerPerm.payload.isOwner, true);
    assert.equal(ownerPerm.payload.reason, 'owner_private');

    // 静默模式下普通白名单群应暂停发送
    const grpSilent = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/wechat/send-permission',
      headers: authHeaders,
      body: { wxid: grpRec.wxid },
    });
    assert.equal(grpSilent.payload.allowed, false);
    assert.equal(grpSilent.payload.reason, 'silent_mode');

    // 全局暂停时一律暂停发送
    roleMode = 'active';
    paused = true;
    const pausedPerm = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/wechat/send-permission',
      headers: authHeaders,
      body: { wxid: ownerRec.wxid },
    });
    assert.equal(pausedPerm.payload.allowed, false);
    assert.equal(pausedPerm.payload.reason, 'paused');
  } finally {
    await adapter?.stopAll?.();
    cleanTmpDir(tmpDir);
  }
});

test('合并转发消息视频端到端可见性: formatForwardResponse 提取 video/CQ:video、NapCat /uuid file_id 拉取与受控缓存落盘', async () => {
  // 1. 验证安全 RPC 引用规则支持 {UUID}.mp4 与 NapCat 单前导斜杠 /file_id，同时拦截路径穿越
  assert.equal(isSafeOneBotAvRpcRef('{A1B2C3D4-1122-3344}.mp4'), true);
  assert.equal(isSafeOneBotAvRpcRef('/9f8e7d6c-5b4a-3210'), true);
  assert.equal(isSafeOneBotAvRpcRef('../secret.mp4'), false);
  assert.equal(isSafeOneBotAvRpcRef('/etc/passwd'), false);
  assert.equal(isSafeOneBotAvRpcRef('C:\\Windows\\win.ini'), false);

  // 2. 验证 formatForwardResponse 同时提取标准 video 段、.mp4 文件段与 CQ:video 字符串，且不破坏 nodeText
  assert.equal(nodeText({ message: '[CQ:video,file=clip.mp4]' }), '[媒体]');
  const parsedFwd = formatForwardResponse({
    messages: [
      {
        sender: { nickname: '群友甲', user_id: 10001 },
        time: 1700000100,
        message: [
          { type: 'text', data: { text: '看这段实机演示' } },
          { type: 'video', data: { file: '{A1B2C3D4}.mp4', file_id: '/napcat-vid-001', summary: '实机演示.mp4' } },
        ],
      },
      {
        sender: { nickname: '群友乙', user_id: 10002 },
        time: 1700000105,
        message: '[CQ:video,file=cq_clip.mp4,file_id=/napcat-vid-002]',
      },
    ],
  });
  assert.equal(parsedFwd.messages[0].media.length, 1);
  assert.equal(parsedFwd.messages[0].media[0].kind, 'video');
  assert.equal(parsedFwd.messages[0].media[0].file, '{A1B2C3D4}.mp4');
  assert.equal(parsedFwd.messages[0].media[0].fileId, '/napcat-vid-001');
  assert.equal(parsedFwd.messages[1].media.length, 1);
  assert.equal(parsedFwd.messages[1].media[0].kind, 'video');
  assert.equal(parsedFwd.messages[1].media[0].fileId, '/napcat-vid-002');

  // 3. 验证 /api/socialV2/forward-message -> /api/socialV2/forward-media 与 /api/images/video 端到端链路
  const tmpDir = makeTmpDir('hakimi-fwd-video-');
  try {
    // 最小合法 MP4 ftyp + mdat 字节盒（无需依赖本机 ffmpeg 即可走直通落盘）
    const minimalMp4Buf = Buffer.from([
      0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70,
      0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
      0x69, 0x73, 0x6f, 0x6d,
      0x00, 0x00, 0x00, 0x10, 0x6d, 0x64, 0x61, 0x74,
      0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
    ]);
    const seenForwardIds = new Map();
    const forwardMediaRefs = new Map();
    const messageMediaStore = new Map();
    const sessionKey = 'qq:group:556677';
    const agentToken = 'tok_fwd_video_test_123456';
    const socialV2 = {
      paused: false,
      conversations: new Map([
        [
          sessionKey,
          {
            agentToken,
            recentMessages: [{ seq: 1, forwardIds: ['fwd_root_01'], hasForward: true }],
            unread: [],
          },
        ],
      ]),
    };

    const getFileCalls = [];
    const fakeBot = {
      isConnected: true,
      raw: async (action, params) => {
        assert.equal(action, 'get_forward_msg');
        if (params.id === 'fwd_root_01') {
          return {
            messages: [
              {
                sender: { nickname: '阿良', user_id: 20001 },
                time: 1700000200,
                message: [
                  { type: 'video', data: { file: '{CAFEBABE}.mp4', file_id: '/napcat_vid_root', summary: '大招集锦.mp4' } },
                  { type: 'forward', data: { id: 'fwd_nested_02' } },
                ],
              },
            ],
          };
        }
        return {
          messages: [
            {
              sender: { nickname: '小猫', user_id: 20002 },
              time: 1700000210,
              message: [{ type: 'video', data: { file: 'nested.mp4', file_id: '/napcat_vid_nested' } }],
            },
          ],
        };
      },
      call: async (action, params) => {
        if (action === 'get_file') {
          getFileCalls.push(params);
          return { base64: minimalMp4Buf.toString('base64') };
        }
        throw new Error(`unexpected action: ${action}`);
      },
    };

    const canonicalV2Key = (k) => {
      const s = String(k || '').trim();
      return s.startsWith('group:') ? `qq:${s}` : s;
    };
    const wakeHelpers = createWakeAndRoleHelpers({
      ROLES_DIR: tmpDir,
      ROLE_STATE_FILE: path.join(tmpDir, 'role.json'),
      ROLE_INJECT_FILE: path.join(tmpDir, 'inject.json'),
      SESSION_WAKE_PRESETS: {},
      getCfg: () => ({}),
      getSocialV2: () => socialV2,
      seenForwardIds,
      forwardMediaRefs,
      getRoleInjectMaxChars: () => 4000,
      sanitizeForwardId,
      canonicalV2Key,
      parsePlatformKey: () => ({ platform: 'qq', kind: 'group', id: '556677', key: sessionKey, explicit: true }),
      resolveSessionPlatform: () => ({ ok: true, platform: 'qq', key: sessionKey }),
      normalizeOwnerProactiveState: () => ({}),
      rememberAgentToken: () => {},
      saveSocialV2State: () => {},
      cancelReplyCheckV2: () => {},
      cancelProactiveCheckV2: () => {},
      scheduleProactiveCheckV2: () => {},
      setupSleepTimerV2: () => {},
      selectHybridMemories: (arr) => arr,
      sanitizeUntrustedText: (s) => s,
      readRoleState: () => ({}),
      resolveSessionRole: () => '',
      sanitizeRoleName: (s) => s,
      selectRoleText: (s) => s,
      truncateText: (s) => s,
      atomicWriteJson: () => {},
    });

    const mediaPipeline = createMediaPipeline({
      getCfg: () => ({}),
      getCurrentMode: () => 'reserved2',
      getBot: () => fakeBot,
      getSocialV2: () => socialV2,
      getSocialV2State: (k) => socialV2.conversations.get(canonicalV2Key(k)),
      getMessageMediaStore: () => messageMediaStore,
      extractMediaFromSegments: () => [],
      log: () => {},
    });

    const routeCtx = {
      STATE_DIR: tmpDir,
      MAX_MEDIA_COUNT: 5,
      MAX_MEDIA_STORE_PER_KEY: 500,
      currentMode: 'reserved2',
      cfg: {},
      bot: fakeBot,
      getBotForKey: () => fakeBot,
      socialV2,
      seenForwardIds,
      forwardMediaRefs,
      messageMediaStore,
      canonicalV2Key,
      agentTokenOk: (k, tok) => socialV2.conversations.get(canonicalV2Key(k))?.agentToken === tok,
      v2SessionAllowed: () => true,
      modeAllowed: () => true,
      v2ToolEnabled: () => true,
      getSocialV2State: (k) => socialV2.conversations.get(canonicalV2Key(k)),
      rememberForwardMedia: wakeHelpers.rememberForwardMedia,
      forwardMediaKey: wakeHelpers.forwardMediaKey,
      fetchMediaData: mediaPipeline.fetchMediaData,
      fetchOneBotAvBuffer: mediaPipeline.fetchOneBotAvBuffer,
      findMessageMedia: mediaPipeline.findMessageMedia,
      resolveSessionPlatform: () => ({ ok: true, platform: 'qq', key: sessionKey }),
      qqEntityIds: { groups: new Set(['556677']), friends: new Set() },
      wechatEntityIds: { groups: new Set(), friends: new Set() },
      sessionTransportMap: new Map([[sessionKey, 'qq']]),
      log: () => {},
    };

    const handler = createWaitAndInspectRoutes(routeCtx);
    const callRoute = async (method, urlStr, bodyObj = null) => {
      let code = 200;
      let out = null;
      const handled = await handler(
        { method, headers: { 'x-agent-token': agentToken } },
        {},
        new URL(urlStr, BASE_ORIGIN),
        {
          readBody: async () => bodyObj || {},
          sendJson: (obj, stCode = 200) => {
            code = stCode;
            out = obj;
          },
        },
      );
      return { handled, code, out };
    };

    const fwdRes = await callRoute('GET', `/api/socialV2/forward-message?key=${encodeURIComponent(sessionKey)}&id=fwd_root_01`);
    assert.equal(fwdRes.handled, true);
    assert.equal(fwdRes.code, 200);
    assert.equal(fwdRes.out.messages[0].media[0].kind, 'video');
    assert.equal(fwdRes.out.messages[0].mediaMessageId, 'fwd_fwd_root_01_1');
    assert.equal(fwdRes.out.nestedPreviews[0].messages[0].media[0].kind, 'video');

    // 批量拉取顶层+嵌套转发里的两段视频，自动落盘到受控 media-cache
    const mediaRes = await callRoute('POST', '/api/socialV2/forward-media', {
      key: sessionKey,
      media: [
        fwdRes.out.messages[0].media[0],
        fwdRes.out.nestedPreviews[0].messages[0].media[0],
      ],
    });
    assert.equal(mediaRes.code, 200);
    assert.equal(Array.isArray(mediaRes.out.videos), true);
    assert.equal(mediaRes.out.videos.length, 2);
    assert.equal(mediaRes.out.videos[0].ok, true);
    assert.equal(fs.existsSync(mediaRes.out.videos[0].filePath), true);
    assert.ok(getFileCalls.length >= 1, '应通过 OneBot get_file 拉取合并转发内视频');

    // 同时支持按合成节点 mediaMessageId 直接调用 qq_get_message_video (/api/images/video)
    const directVidRes = await callRoute(
      'GET',
      `/api/images/video?key=${encodeURIComponent(sessionKey)}&messageId=${encodeURIComponent('fwd_fwd_root_01_1')}`,
    );
    assert.equal(directVidRes.code, 200);
    assert.equal(directVidRes.out.videos.length, 1);
    assert.equal(directVidRes.out.videos[0].ok, true);
    assert.equal(directVidRes.out.videos[0].filePath, mediaRes.out.videos[0].filePath);
  } finally {
    cleanTmpDir(tmpDir);
  }
});
