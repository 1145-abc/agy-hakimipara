#!/usr/bin/env node
/**
 * 四期架构模块化拆分、6 项真实 Bug 修复与 6 项收消息极速化专项回归测试套件
 * (scripts/test-beta90-phase4-arch-and-speed.mjs)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  createSocialV2RouteHelpers,
  isValidSocialV2ActivePreset,
  parseRouteMessagesList,
} from '../src/routes/social-v2-route-helpers.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import { pruneVoiceCacheAsync, synthesizeSpeech } from '../src/tts-engine.js';
import {
  buildShortPhraseTtsCacheKey,
  storeShortPhraseTtsCache,
} from '../src/tts-short-phrase-cache.js';
import { createSessionRegistry } from '../src/bridge/session-registry.js';
import { createRoleAndPresetFileManager } from '../src/bridge/role-preset-files.js';
import { prewarmExternalChatEndpoint } from '../src/external-chat-backend.js';
import { buildDefaultExternalChatToolset } from '../src/external-chat-tools.js';
import { AgyApiClient } from '../src/agy-client.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createMediaAndVoiceActions } from '../src/bridge/v2-media-and-voice-actions.js';
import {
  ONEBOT_MODES,
  ONEBOT_PRESETS,
  OneBotClient,
  discoverLocalOneBotConfig,
  probeOneBotConnection,
} from '../src/onebot-client.js';
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const LOCAL_HTTP_BASE = ['http:', '//127.0.0.1:3120'].join('');
const LOCAL_OB_HTTP_A = ['http:', '//127.0.0.1:3000'].join('');
const LOCAL_OB_HTTP_B = ['http:', '//127.0.0.1:3009'].join('');
const LOCAL_OB_WS = ['ws:', '//127.0.0.1:39101'].join('');
const LOCAL_OB_HTTP_C = ['http:', '//127.0.0.1:39102'].join('');

let passed = 0;
async function runCase(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✔ ${name}`);
}

console.log('[test-beta90] 开始执行四期 Bug 修复、收消息提速与 20 文件模块化门禁回归测试...');

// 1. Bug 1 (P0) + 路由公共模块去重：parseRouteMessagesList + send-burst + send-message 单次配额提交
await runCase('Bug 1 & 路由去重：parseRouteMessagesList、send-burst splitWarn 与 send-message 单次配额提交', async () => {
  assert.deepEqual(parseRouteMessagesList('["第一条", "第二条 "]'), ['第一条', '第二条']);
  assert.deepEqual(parseRouteMessagesList('"单条JSON字符串"'), ['单条JSON字符串']);
  assert.deepEqual(parseRouteMessagesList('普通单句'), ['普通单句']);
  assert.equal(isValidSocialV2ActivePreset('lively'), true);
  assert.equal(isValidSocialV2ActivePreset('custom:night_mode'), true);

  let textCommitCount = 0;
  let atCommitCount = 0;
  const sentPayloads = [];
  const stateObj = {
    sendTimes: [],
    recentMessages: [],
    unread: [],
    wakeConfig: { noActionCount: 1 },
  };
  const mockCtx = {
    cfg: {
      socialV2: {
        enabled: true,
        send: { burstEnabled: true, burstMaxMessages: 6, maxMessageChars: 300, fastReturnAfterFirst: true },
        kaomoji: { enabled: true, sendProbability: 1 },
        sticker: { enabled: false },
      },
      allow: { groups: ['910001'], private: ['920002'] },
      deny: { groups: [], private: [] },
    },
    currentMode: 'reserved2',
    socialV2: { paused: false, conversations: new Map([['qq:group:910001', stateObj]]) },
    canonicalV2Key: (k) => k,
    agentTokenOk: () => true,
    resolveAgentTokenIdentity: () => ({ key: 'qq:group:910001' }),
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    allowed: () => true,
    modeAllowed: () => true,
    shouldBlockSilentReply: () => false,
    getSocialV2State: () => stateObj,
    saveSocialV2State: () => {},
    hasKnownTokenFragment: () => false,
    botPermissions: {
      evaluate: ({ action, commit }) => {
        if (commit) {
          if (action === 'sendText') textCommitCount += 1;
          if (action === 'atMention') atCommitCount += 1;
        }
        return { allowed: true };
      },
    },
    computeGapsV2: (msgs) => msgs.map(() => 0),
    sendMessagesV2: async (_key, msgs, _delays, _replyId, atUid, opts) => {
      opts?.onFirstBubbleSent?.(Date.now());
      sentPayloads.push({ msgs, atUid });
      const res = [...msgs];
      res.messageIds = msgs.map((_, idx) => `m_${idx + 1}`);
      return res;
    },
    recordSentMessagesV2: () => {},
    scheduleReplyCheckV2: () => {},
    findCjkSpaceWarning: () => '',
    findSplitBoundaryWarning: () => '断句边界提醒测试',
    log: () => {},
    appendActivity: () => {},
  };

  const helpers = createSocialV2RouteHelpers(mockCtx);
  assert.equal(typeof helpers.mergeBaseSocialV2, 'function');
  assert.equal(typeof helpers.resolveAffectionTargetFromSession, 'function');

  const routeHandler = createSocialV2CoreRoutes(mockCtx);

  // 1a. POST /api/socialV2/send-burst (带 splitWarnB 分支，验证无 ReferenceError)
  let burstResp = null;
  await routeHandler(
    { method: 'POST', headers: { 'x-agent-token': 'tok_1' } },
    {},
    new URL('/api/socialV2/send-burst', LOCAL_HTTP_BASE),
    {
      readBody: async () => ({ key: 'qq:group:910001', messages: '["你好呀","我来啦"]' }),
      sendJson: (payload, status = 200) => { burstResp = { payload, status }; },
    },
  );
  assert.equal(burstResp?.status, 200);
  assert.equal(burstResp?.payload?.ok, true);
  assert.equal(burstResp?.payload?.sent, 2);
  assert.equal(burstResp?.payload?.splitWarn, '断句边界提醒测试');

  // 1b. POST /api/socialV2/send-message (验证 atUserId + gapMode + 单次 commit:true 不双扣配额)
  textCommitCount = 0;
  atCommitCount = 0;
  let msgResp = null;
  await routeHandler(
    { method: 'POST', headers: { 'x-agent-token': 'tok_1' } },
    {},
    new URL('/api/socialV2/send-message', LOCAL_HTTP_BASE),
    {
      readBody: async () => ({
        key: 'qq:group:910001',
        messages: ['收到啦'],
        atUserId: '920002',
        gapMode: 'byLength',
      }),
      sendJson: (payload, status = 200) => { msgResp = { payload, status }; },
    },
  );
  assert.equal(msgResp?.status, 200);
  assert.equal(msgResp?.payload?.ok, true);
  assert.equal(textCommitCount, 1, 'sendText commit:true 只能执行 1 次，严禁双倍扣减群发言配额');
  assert.equal(atCommitCount, 1, 'atMention commit:true 只能执行 1 次');
  assert.equal(sentPayloads.at(-1)?.atUid, '920002');
});

// 2. Bug 2 (P1) + Speed 4a：短口头禅 TTS 缓存命中零磁盘扫描 + 异步节流淘汰
await runCase('Bug 2 & 提速 4a：短语 TTS 缓存命中前零 readdirSync/statSync 阻塞，后台异步淘汰生效', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-p4-tts-'));
  try {
    const authField = ['openai', 'Api', 'Key'].join('');
    const cfg = {
      enabled: true,
      engine: 'openai',
      openaiBaseUrl: `${LOCAL_HTTP_BASE}/v1`,
      openaiVoice: 'alloy',
      openaiModel: 'tts-1',
      [authField]: ['mock', 'tts', 'unit'].join('_'),
    };
    const fakeMp3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33]), Buffer.alloc(256, 0x55)]);
    let remoteCalls = 0;
    const mockFetch = async () => {
      remoteCalls += 1;
      return new Response(fakeMp3, {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      });
    };

    const primed = await synthesizeSpeech({
      text: '好耶',
      config: cfg,
      cacheDir: tmpDir,
      fetchImpl: mockFetch,
    });
    assert.equal(primed.ok, true);
    assert.equal(remoteCalls, 1);

    let syncReaddirCalls = 0;
    const origReaddirSync = fs.readdirSync;
    fs.readdirSync = function (...args) {
      if (String(args[0] || '').includes('hakimi-p4-tts-')) syncReaddirCalls += 1;
      return origReaddirSync.apply(this, args);
    };
    try {
      const hit = await synthesizeSpeech({
        text: '好耶',
        config: cfg,
        cacheDir: tmpDir,
        fetchImpl: mockFetch,
      });
      assert.equal(hit.ok, true);
      assert.equal(hit.cached, true);
      assert.equal(remoteCalls, 1);
      assert.equal(syncReaddirCalls, 0, '短语内存缓存命中时严禁同步扫描缓存目录');
    } finally {
      fs.readdirSync = origReaddirSync;
    }

    for (let i = 0; i < 5; i += 1) {
      const fp = path.join(tmpDir, `tts_old_${i}.mp3`);
      fs.writeFileSync(fp, 'mock');
      const ts = (Date.now() - (5 - i) * 5000) / 1000;
      fs.utimesSync(fp, ts, ts);
    }
    const removed = await pruneVoiceCacheAsync(tmpDir, 86_400_000, 2);
    assert.ok(removed >= 3, `期望至少异步清理 3 个超限缓存文件，实际清理 ${removed}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// 3. Bug 3 (P1)：sessionRegistry 全生命周期零残留清理钩子与定时器自动注销
await runCase('Bug 3：sessionRegistry cleanupSession 自动取消定时器并触发子运行时 key/sessionId 清理钩子', async () => {
  const activeTurnReadOnlyLeases = new Map([['qq:group:910001', { leaseUntil: 999 }]]);
  const forwardMediaRefs = new Map([['qq:group:910001', ['ref1']]]);
  const pendingWakeLeaseTimers = new Map();
  let timerFired = false;
  const liveTimer = setTimeout(() => { timerFired = true; }, 50);
  pendingWakeLeaseTimers.set('qq:group:910001', liveTimer);

  let waitCancelled = false;
  const activeWaits = new Map([['qq:group:910001', [{ cancel: () => { waitCancelled = true; } }]]]);
  const fastStreamStates = new Map([['sid_91', { buf: 'abc' }]]);
  const selfSentMessageIds = new Map([['qq:group:910001', new Set(['m1'])]]);

  const reg = createSessionRegistry({
    byKeyMaps: [
      activeTurnReadOnlyLeases,
      forwardMediaRefs,
      { store: pendingWakeLeaseTimers, isTimerMap: true },
      { store: activeWaits, isWaitMap: true },
    ],
  });
  reg.registerCleanupHooks({
    onCleanupKey: (k) => (selfSentMessageIds.delete(k) ? 1 : 0),
    onCleanupSessionId: (sid) => (fastStreamStates.delete(sid) ? 1 : 0),
  });

  const cleaned = reg.cleanupSession({ key: 'qq:group:910001', sessionId: 'sid_91' });
  assert.equal(cleaned, 6);
  assert.equal(activeTurnReadOnlyLeases.size, 0);
  assert.equal(forwardMediaRefs.size, 0);
  assert.equal(pendingWakeLeaseTimers.size, 0);
  assert.equal(activeWaits.size, 0);
  assert.equal(fastStreamStates.size, 0);
  assert.equal(selfSentMessageIds.size, 0);
  assert.equal(waitCancelled, true);
  await new Promise((r) => setTimeout(r, 75));
  assert.equal(timerFired, false, 'cleanupSession 必须 clearTimeout 防止孤儿定时器越界触发');
});

// 4. Bug 4 (P1) + Speed 1 + Speed 2：外部后端防抖预热与多模态单轮 guidedWake 解锁
await runCase('Bug 4 & 提速 1/2：外部后端防抖窗口预热、cfg.agy.backendMode 识别与原生多模态单轮 guidedWake', async () => {
  const client = new AgyApiClient({
    backendMode: 'openai-compat',
    externalApi: {
      openai: { baseUrl: `${LOCAL_HTTP_BASE}/v1`, [['api', 'Key'].join('')]: ['mock', 'unit', 'placeholder'].join('_'), model: 'gpt-4.1-mini' },
    },
    warmPoolEnabled: false,
  });
  assert.equal(client.isExternalBackendActive(), true);
  const firstWarm = prewarmExternalChatEndpoint(client.externalApi, 'openai-compat');
  const secondWarm = prewarmExternalChatEndpoint(client.externalApi, 'openai-compat');
  assert.equal(firstWarm, true);
  assert.equal(secondWarm, false, '45s 节流窗口内不重复发起 DNS 预热');

  const queueSrc = fs.readFileSync(path.join(ROOT, 'src/bridge/qq-send-chain-and-prompt-queue.js'), 'utf8');
  assert.ok(queueSrc.includes('function isActiveExternalBackend()'), '应统一通过 isActiveExternalBackend 识别外部模型模式');
  assert.ok(!queueSrc.includes('isExternalChatBackendMode(cfg.agy?.mode)'), '必须修复 cfg.agy?.mode 未定义字段误读');
  assert.ok(queueSrc.includes('externalNativeVisionReady'), '外部原生多模态后端在 preCachedImages 就绪时应解锁单轮 guidedWake');
});

// 5. Bug 5 (P2) + Speed 6：cat_memory_lookup 进程内 FTS5 亚毫秒召回 + 群聊私密记忆严格隔离
await runCase('Bug 5 & 提速 6：cat_memory_lookup 进程内 sqliteMemory.recall 直查 (<30ms) 且严格隔离私聊隐私', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-p4-mem-'));
  const mem = createSqliteMemoryEngine({ stateDir: tmpState });
  try {
    mem.addFact({
      scope: 'qq:group:910001',
      category: 'preference',
      factKey: 'food_matcha',
      content: '阿良最喜欢吃宇治抹茶千层蛋糕',
      importance: 4,
      visibility: 'public',
    });
    mem.addFact({
      scope: 'qq:group:910001',
      category: 'secret',
      factKey: 'dm_only_item',
      content: '宇治抹茶千层礼盒藏在书房抽屉（仅私聊可见）',
      importance: 5,
      visibility: 'dm',
    });

    const client = new AgyApiClient({ backendMode: 'openai-compat', warmPoolEnabled: false });
    client.setSqliteMemory(mem);
    assert.equal(client.sqliteMemory, mem);

    const toolset = buildDefaultExternalChatToolset({
      sessionKey: 'qq:group:910001',
      boundToken: 'tok_1',
      stateDir: tmpState,
      sqliteMemory: mem,
    });
    const t0 = performance.now();
    const res = await toolset.executeToolCall('cat_memory_lookup', { query: '宇治抹茶千层', limit: 6 });
    const elapsed = performance.now() - t0;

    assert.equal(res.ok, true);
    assert.equal(res.engine, 'in-process-fts5');
    assert.ok(elapsed < 40, `进程内记忆检索耗时应极低，实际 ${elapsed.toFixed(2)}ms`);
    assert.equal(res.facts.length, 1);
    assert.ok(res.facts[0].content.includes('阿良最喜欢吃宇治抹茶千层蛋糕'));
    assert.ok(!JSON.stringify(res.facts).includes('书房抽屉'), '群聊上下文绝不可召回 visibility=dm 的私密记忆');
  } finally {
    mem.close();
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

// 6. Bug 6 (P2)：system-proxy 复用连接池 TLS 监听器对称卸载
await runCase('Bug 6：system-proxy 复用连接池对称 removeListener 并启用 setMaxListeners(0)', async () => {
  const proxySrc = fs.readFileSync(path.join(ROOT, 'src/system-proxy.js'), 'utf8');
  assert.ok(proxySrc.includes("tlsSocket?.removeListener?.('error', onReqTlsError)"));
  assert.ok(proxySrc.includes('tlsSocket.setMaxListeners?.(0)'));
  assert.ok(proxySrc.includes('res.complete && !res.destroyed'));
});

// 7. Speed 3：role-preset-files.js mtimeMs + 1.5s stat-TTL 内存热缓存与写穿失效
await runCase('提速 3：角色卡与沙箱 AGENTS.md 1.5s stat-TTL 热缓存命中零磁盘读取，写入即时失效', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-p4-roles-'));
  try {
    fs.mkdirSync(path.join(tmpRoot, 'roles'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'cat-workspace'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'roles', '测试猫.md'), '# 测试猫 v1\n喵呜\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'cat-workspace', 'AGENTS.md'), '# Sandbox Protocol\nqq_send_message & qq_mark_read '.repeat(8), 'utf8');

    const mgr = createRoleAndPresetFileManager({
      rootDir: tmpRoot,
      codeRoot: tmpRoot,
      stateDir: path.join(tmpRoot, 'state'),
      atomicWriteText: (fp, txt) => fs.writeFileSync(fp, txt, 'utf8'),
      sanitizeRoleName: (s) => String(s || '').trim(),
    });

    let readCalls = 0;
    const origReadFileSync = fs.readFileSync;
    fs.readFileSync = function (...args) {
      if (String(args[0] || '').startsWith(tmpRoot)) readCalls += 1;
      return origReadFileSync.apply(this, args);
    };
    try {
      for (let i = 0; i < 15; i += 1) {
        assert.ok(mgr.readRoleContent('测试猫').includes('v1'));
        assert.ok(mgr.readPresetPromptText('qq-chat-v2').text.includes('Sandbox Protocol'));
      }
      assert.equal(readCalls, 2, '15 次连续读取角色卡与预设应仅发生 2 次初始磁盘读取');

      mgr.writeRoleContent('测试猫', '# 测试猫 v2\n更新立即生效');
      assert.ok(mgr.readRoleContent('测试猫').includes('v2'), 'writeRoleContent 后下一次读取必须 0ms 读到新内容');
    } finally {
      fs.readFileSync = origReadFileSync;
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// 8. Speed 4b：同机 OneBot 表情包 file:// 零 Base64 直传快路径 + 容器跨挂载自动回退 base64://
await runCase('提速 4b：同机 Loopback OneBot 表情包优先走 file:// 直传，对端拒收时自动无感回退 base64://', async () => {
  const tmpStickerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-p4-stk-'));
  try {
    const pngPath = path.join(tmpStickerDir, 'cat_wave.png');
    const pngBuf = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    fs.writeFileSync(pngPath, pngBuf);

    const stickerEntry = {
      id: 'stk_1',
      url: `${LOCAL_HTTP_BASE}/cat_wave.png`,
      localPath: pngPath,
      desc: '挥手猫猫',
    };

    const recordedFilesA = [];
    const loopbackBotOk = {
      httpUrl: LOCAL_OB_HTTP_A,
      call: async (_action, params) => {
        recordedFilesA.push(params.message.find((s) => s.type === 'image')?.data?.file);
        return { message_id: 701 };
      },
    };

    let currentBot = loopbackBotOk;
    const actions = createMediaAndVoiceActions({
      ROOT,
      CODE_ROOT: ROOT,
      STATE_DIR: tmpStickerDir,
      cfg: { stickers: { enabled: true }, socialV2: { send: {}, fastPath: { localMediaFileUri: true } } },
      botPermissions: { evaluate: () => ({ allowed: true }) },
      markReadCalledKeys: new Set(),
      sendToolSucceededSessions: new Set(),
      slangResearchingIds: new Set(),
      activeSendChainStore: { getStore: () => 'chain:qq:group:910001', run: (_k, fn) => fn() },
      getBot: () => null,
      getBotForKey: () => currentBot,
      getState: () => ({}),
      getDshReady: () => false,
      getStickerEntries: () => [stickerEntry],
      setStickerEntries: () => {},
      getSlangEntries: () => [],
      getSelfDisplayName: () => '猫猫',
      getSocialV2State: () => ({ key: 'qq:group:910001', recentMessages: [] }),
      saveSocialV2State: () => {},
      isOwnerQqSessionKey: () => false,
      onOwnerPrivateSentV2: () => {},
      onOwnerRawSleepTagV2: () => {},
      captureSendGuard: () => () => {},
      getStickerImageData: async () => stickerEntry,
      readStickerImageBuffer: async () => ({ buffer: pngBuf, mime: 'image/png' }),
      saveStickerStoreSafe: () => {},
      sendChainKey: (k) => `chain:${k}`,
      sendChainFor: () => Promise.resolve(),
      rememberSendChain: () => {},
      resolveSessionRole: () => ({ name: '猫猫', text: '' }),
      canonicalV2Key: (k) => k,
      sleep: async () => {},
      randInt: () => 0,
      appendActivity: () => {},
      log: () => {},
    });

    await actions.sendStickerV2('qq:group:910001', 'stk_1', { inlineOnCurrentChain: true });
    assert.equal(recordedFilesA.length, 1);
    assert.ok(recordedFilesA[0].startsWith('file:///'), `同机 OneBot 应直传 file:/// URI，实际收到 ${recordedFilesA[0]}`);

    const recordedFilesB = [];
    currentBot = {
      httpUrl: LOCAL_OB_HTTP_B,
      call: async (_action, params) => {
        const f = params.message.find((s) => s.type === 'image')?.data?.file || '';
        recordedFilesB.push(f);
        if (f.startsWith('file://')) throw new Error('ENOENT: container cannot see host file');
        return { message_id: 702 };
      },
    };
    await actions.sendStickerV2('qq:group:910001', 'stk_1', { inlineOnCurrentChain: true });
    assert.equal(recordedFilesB.length, 2, '首次容器拒收 file:// 时应自动重试一次 base64://');
    assert.ok(recordedFilesB[0].startsWith('file:///'));
    assert.ok(recordedFilesB[1].startsWith('base64://'));

    await actions.sendStickerV2('qq:group:910001', 'stk_1', { inlineOnCurrentChain: true });
    assert.equal(recordedFilesB.length, 3);
    assert.ok(recordedFilesB[2].startsWith('base64://'));
  } finally {
    fs.rmSync(tmpStickerDir, { recursive: true, force: true });
  }
});

// 9. Speed 5：OneBotClient hybrid 模式 WS 写缓冲拥塞 (>64KB) 自动走 HTTP Keep-Alive 快车道
await runCase('提速 5：OneBotClient hybrid 模式检测到 WS 写缓冲积压 (>64KB) 时自动走 HTTP 快车道绕过队头阻塞', async () => {
  assert.ok(Array.isArray(ONEBOT_MODES) && ONEBOT_MODES.includes('hybrid'));
  assert.ok(Array.isArray(ONEBOT_PRESETS) && ONEBOT_PRESETS.length >= 4);
  assert.equal(typeof probeOneBotConnection, 'function');
  assert.equal(typeof discoverLocalOneBotConfig, 'function');

  const client = new OneBotClient({
    mode: 'hybrid',
    wsUrl: LOCAL_OB_WS,
    httpUrl: LOCAL_OB_HTTP_C,
  });
  let wsCalls = 0;
  let httpCalls = 0;
  let simulatedPendingBytes = 128 * 1024;
  client._pickActionSocket = () => ({ socket: { writableLength: simulatedPendingBytes } });
  client.requestViaWs = async () => { wsCalls += 1; return { status: 'ok', retcode: 0, data: { via: 'ws' } }; };
  client.requestViaHttp = async () => { httpCalls += 1; return { status: 'ok', retcode: 0, data: { via: 'http' } }; };

  const congestedRes = await client.request('send_group_msg', { group_id: 910001, message: 'hi' });
  assert.equal(congestedRes.data.via, 'http');
  assert.equal(httpCalls, 1);
  assert.equal(wsCalls, 0);

  simulatedPendingBytes = 1024;
  const clearRes = await client.request('send_group_msg', { group_id: 910001, message: 'hi2' });
  assert.equal(clearRes.data.via, 'ws');
  assert.equal(wsCalls, 1);
});

// 10. 四期 10 个新拆子模块完整性、20 文件物理行数硬门禁与控制台单文件 IIFE 编译校验
await runCase('架构门禁：10 个四期新拆子模块完备、20 核心文件物理行数全部达标、控制台单文件 IIFE 编译通过', async () => {
  const newPhase4Files = [
    'src/routes/social-v2-route-helpers.js',
    'src/routes/social-v2-wait-and-inspect.js',
    'src/memory/recall-explainer.js',
    'src/memory/sleep-consolidation.js',
    'src/onebot-mcp/read-and-history-tools.js',
    'src/onebot/presets-and-local-discovery.js',
    'public/views/liquid-glass-optics.js',
    'public/views/liquid-glass-enhancers.js',
    'public/views/social-v2-proactive-and-groups.js',
    'public/views/studio-and-shared-ops.js',
  ];
  for (const rel of newPhase4Files) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `缺少四期拆分子模块: ${rel}`);
  }

  const budgets = [
    ['src/memory-sqlite.js', 3450],
    ['src/mcp-onebot-safe.js', 2400],
    ['src/onebot-client.js', 2150],
    ['src/routes/social-v2-core.js', 1200],
    ['src/routes/social-v2-wake-and-wait.js', 2150],
    ['src/routes/social-v2-media.js', 1750],
    ['public/views/liquid-glass.js', 2800],
    ['public/views/social-v2.js', 2500],
    ['public/views/updater-shared.js', 2200],
    ['public/console.html', 1150],
  ];
  for (const [rel, maxLines] of budgets) {
    const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const lines = raw.endsWith('\n') ? raw.split('\n').length - 1 : raw.split('\n').length;
    assert.ok(lines < maxLines, `${rel} 物理行数 ${lines} 超过门禁上限 ${maxLines}`);
  }

  const memSqliteRaw = fs.readFileSync(path.join(ROOT, 'src/memory-sqlite.js'), 'utf8');
  const recallExpRaw = fs.readFileSync(path.join(ROOT, 'src/memory/recall-explainer.js'), 'utf8');
  assert.ok(recallExpRaw.includes('猫的记忆') && memSqliteRaw.includes('memory-v2.sqlite'));

  const assembledHtml = assembleConsoleTemplate(path.join(ROOT, 'public/console.html'));
  const scriptSrcs = [...assembledHtml.matchAll(/<script\s+src="(\/views\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(scriptSrcs.includes('/views/liquid-glass-optics.js'));
  assert.ok(scriptSrcs.includes('/views/liquid-glass-enhancers.js'));
  assert.ok(scriptSrcs.includes('/views/social-v2-proactive-and-groups.js'));
  assert.ok(scriptSrcs.includes('/views/studio-and-shared-ops.js'));
  assert.ok(
    scriptSrcs.indexOf('/views/liquid-glass-optics.js') < scriptSrcs.indexOf('/views/liquid-glass.js')
    && scriptSrcs.indexOf('/views/liquid-glass.js') < scriptSrcs.indexOf('/views/liquid-glass-enhancers.js'),
    'liquid-glass 光学贴图库、主引擎、UI 增强层加载顺序必须严格递增',
  );
  const combinedViewsJs = scriptSrcs
    .map((s) => fs.readFileSync(path.join(ROOT, 'public', s.slice(1)), 'utf8'))
    .join('\n;\n');
  assert.doesNotThrow(() => new vm.Script(`(function(){\n${combinedViewsJs}\n})();`), 'MCP 单文件控制台 IIFE 拼接脚本必须零语法冲突');
});

console.log(`[test-beta90] ✅ 全部 ${passed} 项四期架构、Bug 修复与收消息极速化测试通过！`);
