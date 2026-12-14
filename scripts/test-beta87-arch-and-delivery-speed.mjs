/**
 * Beta.87 架构去屎山模块化、4 项运行时隐患修复与 6 项用户收消息提速专项回归测试
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  getSoftErrorSnapshot,
  recordSoftError,
  resetSoftErrorTelemetry,
} from '../src/runtime-error-telemetry.js';
import {
  addBoundedSetEntry,
  createSessionRegistry,
  setBoundedMapEntry,
} from '../src/bridge/session-registry.js';
import { createSocialV2Persistence } from '../src/bridge/social-v2-persistence.js';
import {
  computeAdaptiveShortBubbleFactor,
  lookupLocalMessageByIdOrSeq,
  prepareOutboundV2Messages,
} from '../src/bridge/outbound-reply-pipeline.js';
import { createGroupMemberAndReplyResolver } from '../src/bridge/group-member-reply-resolver.js';
import {
  createMcpRuntimeHttp,
  readJsonFileStatCached,
  readTextFileStatCached,
} from '../src/onebot-mcp/runtime-config-and-http.js';
import {
  buildExternalSystemInstruction,
  buildExternalTurnDynamicAnchor,
} from '../src/external-chat-backend.js';
import { extractStreamableFastReplyPrefix } from '../src/v2-hybrid-speedup.js';
import { OneBotApiError, OneBotClient } from '../src/onebot-client.js';
import { createBurstAndV2Sender } from '../src/bridge/burst-and-v2-sender.js';
import { createMediaAndVoiceActions } from '../src/bridge/v2-media-and-voice-actions.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import {
  archiveClientConversationOnEndpoint,
  probeTranscriptLastPromptTokens,
  shouldRefreshMcpOnToolError,
} from '../src/client-ls-runner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('1. [隐患 1 + 提速 6] social-v2-persistence 冷启动 baseline 锚定 + 单会话 dirtyKeys 增量写库 + setImmediate 延迟落盘', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-b87-persist-'));
  try {
    const jsonFile = path.join(tmpDir, 'social-v2.json');
    const initPromptsFile = path.join(tmpDir, 'initial-prompts.json');
    const partialWrites = [];
    let fullWrites = 0;

    const fakeRuntimeDb = {
      loadAllSessionStates: () => ({
        count: 2,
        updatedAt: Date.now(),
        meta: { paused: false, quarantinedConversations: {} },
        conversations: {
          'qq:group:1001': {
            wakeConfig: { mode: 'active', triggers: {} },
            recentMessages: [{ seq: 1, text: 'hello', isSelf: false }],
            unread: [],
            lastUnreadSeq: 1,
            lastReadThroughSeq: 1,
          },
          'qq:group:1002': {
            wakeConfig: { mode: 'active', triggers: {} },
            recentMessages: [{ seq: 1, text: 'untouched', isSelf: false }],
            unread: [],
            lastUnreadSeq: 1,
            lastReadThroughSeq: 1,
          },
        },
      }),
      upsertSessionStatesBatch: (conversations, _meta, _now, opts = {}) => {
        if (opts.pruneMissing) fullWrites += 1;
        else partialWrites.push(conversations);
        return Object.keys(conversations || {}).length;
      },
    };

    const socialV2 = {
      paused: false,
      quarantinedConversations: new Map(),
      conversations: new Map(),
    };

    const persistence = createSocialV2Persistence({
      cfg: { socialV2: {} },
      socialV2,
      socialV2File: jsonFile,
      initialPromptsFile: initPromptsFile,
      runtimeDb: fakeRuntimeDb,
      slowWorkerPool: null,
      seenForwardIds: new Map(),
      sessionTransportMap: new Map(),
      qqEntityIds: { groups: new Set(['1001', '1002']), friends: new Set() },
      wechatEntityIds: { groups: new Set(), friends: new Set() },
      seedContactsCacheFromDisk: () => {},
      readJsonSafe: (_p, fb) => fb,
      atomicWriteJson: (p, data) => fs.writeFileSync(p, JSON.stringify(data), 'utf8'),
      canonicalV2Key: (k) => k,
      defaultWakeConfigV2: () => ({ mode: 'active', triggers: {} }),
      pickWakeTriggersV2: (t) => t || {},
      normalizeSpeakerIdsV2: (arr) => (Array.isArray(arr) ? arr : []),
      refreshDefaultWakeConfigV2: () => {},
      rememberAgentToken: () => {},
      ensureWakeableV2: () => {},
      scheduleProactiveCheckV2: () => {},
      log: () => {},
    });

    persistence.loadSocialV2State();
    assert.equal(socialV2.conversations.size, 2);

    // 仅修改 qq:group:1001 并走 defer: true（setImmediate 异步调度）
    const st1 = socialV2.conversations.get('qq:group:1001');
    st1.lastUnreadSeq = 2;
    st1.lastReadThroughSeq = 2;
    persistence.saveSocialV2State({ key: 'qq:group:1001', defer: true });

    // 同步时刻尚未触发写库，零阻塞首泡返回
    assert.equal(partialWrites.length, 0);
    await new Promise((r) => setTimeout(r, 430));

    assert.equal(fullWrites, 0, '单会话修改不得退化为全量重写所有会话');
    assert.equal(partialWrites.length, 1, '冷启动 baseline 生效后应精确走增量写库');
    assert.deepEqual(Object.keys(partialWrites[0]), ['qq:group:1001'], '增量补丁只应写入变更会话 qq:group:1001');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. [隐患 2 + 提速 6] runtime-config-and-http mtimeMs:size:ino 零读盘缓存与 Keep-Alive 连接池', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-b87-statcache-'));
  try {
    const cfgPath = path.join(tmpDir, 'config.json');
    const rolePath = path.join(tmpDir, 'role.md');
    fs.writeFileSync(cfgPath, JSON.stringify({ model: 'flash', version: 1 }), 'utf8');
    fs.writeFileSync(rolePath, '你是一只可爱的哈基米猫猫', 'utf8');

    let readSyncCalls = 0;
    const origReadFileSync = fs.readFileSync;
    fs.readFileSync = function patchedRead(p, ...rest) {
      if (p === cfgPath || p === rolePath) readSyncCalls += 1;
      return origReadFileSync.call(this, p, ...rest);
    };
    try {
      const c1 = readJsonFileStatCached(cfgPath);
      const c2 = readJsonFileStatCached(cfgPath);
      const t1 = readTextFileStatCached(rolePath);
      const t2 = readTextFileStatCached(rolePath);
      assert.equal(c1.version, 1);
      assert.equal(c2.version, 1);
      assert.equal(t1, t2);
      assert.equal(readSyncCalls, 2, '同一文件未变更时连续读取只应触发 1 次物理 readFileSync');

      const future = new Date(Date.now() + 2000);
      fs.writeFileSync(cfgPath, JSON.stringify({ model: 'pro', version: 2, extra: true }), 'utf8');
      fs.utimesSync(cfgPath, future, future);
      const c3 = readJsonFileStatCached(cfgPath);
      assert.equal(c3.version, 2);
      assert.equal(readSyncCalls, 3);
    } finally {
      fs.readFileSync = origReadFileSync;
    }

    const runtimeHttp = createMcpRuntimeHttp({ rootDir: tmpDir });
    assert.equal(runtimeHttp.getConfig().version, 2);
    assert.ok(runtimeHttp.getStatCacheSizes().jsonFiles >= 1);
    const httpSrc = fs.readFileSync(path.join(ROOT, 'src/onebot-mcp/runtime-config-and-http.js'), 'utf8');
    assert.ok(httpSrc.includes('keepAlive: true'), '本机 Bridge IPC 客户端应启用持久化 Keep-Alive Agent');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. [隐患 3 + 架构 1] SessionRegistry 有界 LRU 回收、一键 cleanupSession 与软错误遥测环', () => {
  const transportMap = new Map([['qq:group:1', 'napcat'], ['qq:group:2', 'llonebot']]);
  const feedbackMap = new Map([['qq:group:1', 100], ['qq:group:2', 200]]);
  const activeKeySet = new Set(['qq:group:1', 'qq:group:2']);
  const turnStartBySid = new Map([['sid-1', 111], ['sid-2', 222]]);
  const leaseSetBySid = new Set(['sid-1', 'sid-2']);
  const cooldownStore = new Map();
  for (let i = 0; i < 12; i += 1) cooldownStore.set(`k${i}`, i);

  const reg = createSessionRegistry({
    byKeyMaps: [{ store: transportMap, isTransport: true }, feedbackMap],
    byKeySets: [activeKeySet],
    bySessionIdMaps: [turnStartBySid],
    bySessionIdSets: [leaseSetBySid],
    boundedStores: [{ store: cooldownStore, maxEntries: 16 }],
  });

  // preserveTransport=true 时保留协议映射，清理其余会话级散装状态
  reg.cleanupSession({ key: 'qq:group:1', sessionId: 'sid-1', preserveTransport: true });
  assert.equal(transportMap.has('qq:group:1'), true);
  assert.equal(feedbackMap.has('qq:group:1'), false);
  assert.equal(activeKeySet.has('qq:group:1'), false);
  assert.equal(turnStartBySid.has('sid-1'), false);
  assert.equal(leaseSetBySid.has('sid-1'), false);

  // 彻底清理时连同 transportMap 一并释放
  reg.cleanupSession({ key: 'qq:group:1', preserveTransport: false });
  assert.equal(transportMap.has('qq:group:1'), false);

  // sweepBoundedStores 定时裁剪超界字典
  for (let i = 12; i < 28; i += 1) cooldownStore.set(`k${i}`, i);
  const evicted = reg.sweepBoundedStores();
  assert.ok(evicted > 0);
  assert.equal(cooldownStore.size, 16);

  const bounded = new Map();
  for (let i = 0; i < 20; i += 1) setBoundedMapEntry(bounded, `m${i}`, i, 16);
  assert.equal(bounded.size, 16);
  assert.equal(bounded.has('m0'), false);

  const bSet = new Set();
  for (let i = 0; i < 40; i += 1) addBoundedSetEntry(bSet, `s${i}`, 32);
  assert.equal(bSet.size, 32);

  resetSoftErrorTelemetry();
  recordSoftError('persistence.sqlite', new Error('SQLITE_BUSY_TEST'), { key: 'group:9' });
  const snap = getSoftErrorSnapshot();
  assert.equal(snap.totalCount, 1);
  assert.equal(snap.byDomain['persistence.sqlite']?.count, 1);
  assert.equal(snap.recent[0].message, 'SQLITE_BUSY_TEST');
  resetSoftErrorTelemetry();
});

test('4. [隐患 4 + 架构 2] OutboundReplyPipeline O(1) 引用查找、出站防泄密清洗门控与 get_msg 650ms 超时兜底', async () => {
  const st = {
    recentMessages: [
      { seq: 10, messageId: '880010', sender: '小饼干', userId: '42', text: '今天吃什么呀' },
      { seq: 11, messageId: '880011', sender: '阿猫', userId: '43', text: '吃三文鱼！' },
    ],
  };
  assert.equal(lookupLocalMessageByIdOrSeq(st, '880010').byId?.sender, '小饼干');
  assert.equal(lookupLocalMessageByIdOrSeq(st, '11').bySeq?.sender, '阿猫');

  // 追加新消息后自动增量重建会话消息哈希索引
  st.recentMessages.push({ seq: 12, messageId: '880012', sender: '团子', userId: '44', text: '加我一个' });
  assert.equal(lookupLocalMessageByIdOrSeq(st, '880012').local?.sender, '团子');

  let sleepTagTriggered = false;
  const prepped = prepareOutboundV2Messages({
    rawMessages: ['好呀好呀！[SLEEP]'],
    st,
    socialV2Cfg: { send: { burstMaxMessages: 6, maxMessageChars: 300 }, kaomoji: { enabled: false } },
    hasKnownTokenFragment: () => false,
    onRawSleepTag: () => { sleepTagTriggered = true; },
  });
  assert.equal(prepped.ok, true);
  assert.equal(sleepTagTriggered, true);
  assert.deepEqual(prepped.messages, ['好呀好呀！']);

  // 慢速 OneBot get_msg RPC 应在 ~650ms 内超时快退，绝不阻塞发消息主链路 15s
  const fakeBot = {
    _connectionEpoch: 1,
    _httpEpoch: 1,
    getMessage: () => new Promise((resolve) => setTimeout(() => resolve({ message_id: 7777777, group_id: 999 }), 5000)),
  };
  const resolver = createGroupMemberAndReplyResolver({
    getBotForKey: () => fakeBot,
    segmentsToText: () => '',
    extractMediaFromSegments: () => [],
    rememberSeenForwardIds: () => {},
  });
  const t0 = Date.now();
  const missRes = await resolver.resolveReplyTargetV2(st, 'group', '999', '7777777', 'qq', false);
  const elapsed = Date.now() - t0;
  assert.equal(missRes, null);
  assert.ok(elapsed < 1500, `远端 get_msg 超时快退耗时应 < 1500ms，实测 ${elapsed}ms`);
});

test('5. [提速 1 & 2] 外部 OpenAI/Gemini 后端 6+4 流式首泡抢发与 100% 静态 System Prompt KV Cache 稳定化', async () => {
  const muxSrc = fs.readFileSync(path.join(ROOT, 'src/bridge/mux-and-notice-runtime.js'), 'utf8');
  assert.ok(
    muxSrc.includes("['openai-compat', 'gemini-api'].includes"),
    '外部 SSE 后端应统一开启 isExternalXmlStream -> guidedWake 6+4 流式首句抢发',
  );

  // 尚未闭合 </cat-reply> 时，guidedWake=true 下满 6+4 句界即可提前抢发出第一泡（比非 guidedWake 8+6 更快）
  const partial6Plus4 = '<cat-reply seq="18">好呀，马上看！后半句呢';
  const defaultCut = extractStreamableFastReplyPrefix(partial6Plus4, { allowSentenceSplit: true, guidedWake: false });
  const guidedCut = extractStreamableFastReplyPrefix(partial6Plus4, { allowSentenceSplit: true, guidedWake: true });
  assert.equal(defaultCut.completedBubbles.length, 0, '传统 8+6 阈值在 7+4 字时尚未切泡');
  assert.deepEqual(guidedCut.completedBubbles, ['好呀，马上看！']);
  assert.equal(guidedCut.throughSeq, 18);

  // 闭合短单泡在 guidedWake=true 下放宽至 160 字即刻流式直出
  const closed90 = `<cat-reply seq="19">${'喵呜开心转圈圈'.repeat(11)}</cat-reply>`;
  const closedGuided = extractStreamableFastReplyPrefix(closed90, { allowClosedShort: true, guidedWake: true });
  assert.equal(closedGuided.splitMode, 'closed');
  assert.equal(closedGuided.completedBubbles.length, 1);

  // staticPrefix=true 下跨轮次（不同 readThroughSeq）System Prompt 字节级 100% 恒定，确保命中上游 Prefix KV Cache
  const promptTurn1 = '【会话令牌】demo\n【本次消息快照】\n{"sessionKey":"private:123456","chatType":"private","readThroughSeq":10}\n你好呀';
  const promptTurn2 = '【会话令牌】demo\n【本次消息快照】\n{"sessionKey":"private:123456","chatType":"private","readThroughSeq":88}\n再聊两句';
  const sys1 = buildExternalSystemInstruction({ workspaceDir: ROOT, promptText: promptTurn1, staticPrefix: true });
  const sys2 = buildExternalSystemInstruction({ workspaceDir: ROOT, promptText: promptTurn2, staticPrefix: true });
  assert.equal(sys1, sys2, '开启 staticPrefix 后同一会话类型跨轮 System Prompt 必须 100% 恒定');
  assert.ok(!sys1.includes('seq="10"') && !sys1.includes('seq="88"'));

  const anchor1 = buildExternalTurnDynamicAnchor(promptTurn1);
  const anchor2 = buildExternalTurnDynamicAnchor(promptTurn2);
  assert.ok(anchor1.includes('seq="10"'));
  assert.ok(anchor2.includes('seq="88"'));

  // 默认 staticPrefix=false 保持向后兼容
  const legacySys = buildExternalSystemInstruction({ workspaceDir: '', promptText: promptTurn1 });
  assert.ok(legacySys.includes('<cat-reply seq="10">'));
});

test('6. [提速 3] OneBot set_input_status 私聊「正在输入…」点亮与不支持协议端 0ms 自动熔断', async () => {
  let calls = 0;
  const okClient = new OneBotClient({ mode: 'http', httpUrl: ['http:', '//127.0.0.1:3000'].join('') });
  okClient.call = async (action, params) => {
    calls += 1;
    assert.equal(action, 'set_input_status');
    assert.equal(params.user_id, '10086');
    assert.equal(params.event_type, 1);
    return { status: 'ok' };
  };
  const r1 = await okClient.setInputStatus('10086', 1);
  assert.equal(calls, 1);
  assert.equal(r1.status, 'ok');

  // 模拟协议端不支持 set_input_status（10002 / unsupported），首次静默返回 null 并自动熔断，后续 0 RPC 调用
  let failCalls = 0;
  const unsupportedClient = new OneBotClient({ mode: 'http', httpUrl: ['http:', '//127.0.0.1:3000'].join('') });
  unsupportedClient.call = async () => {
    failCalls += 1;
    throw new OneBotApiError({ retcode: 10002, wording: 'unsupported action' }, 'set_input_status');
  };
  const f1 = await unsupportedClient.setInputStatus('10086', 1);
  const f2 = await unsupportedClient.setInputStatus('10086', 1);
  assert.equal(f1, null);
  assert.equal(f2, null);
  assert.equal(unsupportedClient._inputStatusUnsupported, true);
  assert.equal(failCalls, 1, '触发熔断后后续调用不得再发无效 RPC');
});

test('7. [提速 4 & 5] Top-48 表情包内存 base64 LRU 零重读缓存 + 短句自适应多泡轻快间隔', async () => {
  assert.equal(computeAdaptiveShortBubbleFactor('好呀'), 0.58);
  assert.equal(computeAdaptiveShortBubbleFactor('哈哈笑死我了'), 0.58);
  assert.equal(computeAdaptiveShortBubbleFactor('那我先去吃个晚饭再回来找你'), 0.82);
  assert.equal(computeAdaptiveShortBubbleFactor('这是一段超过十五个字以上的正常长句子回复内容，保持标准阅读打字停顿节奏'), 1.0);

  const sendCfg = {
    burstEnabled: true,
    fastReturnAfterFirst: true,
    burstIntervalMinMs: 350,
    burstIntervalMaxMs: 550,
    gapBaseMs: 520,
    gapPerCharMs: 20,
    longGapProbability: 0,
    maxGapMs: 5000,
    adaptiveShortGap: true,
  };
  const sender = createBurstAndV2Sender({
    getCfg: () => ({ sendDelayMs: 300, socialV2: { send: sendCfg, fastPath: { enabled: true } } }),
    getSocialV2: () => ({ conversations: new Map() }),
    getBotForKey: () => null,
    sendChainFor: () => Promise.resolve(),
    sendChainKey: (k) => k,
    rememberSendChain: () => {},
    runInActiveSendChain: (_k, fn) => fn(),
    captureSendGuard: () => () => {},
    redactKnownTokensOnly: (s) => s,
    hasKnownTokenFragment: () => false,
    escapeCqText: (s) => s,
    withTimeout: (p) => p,
    lastSendFailed: new Map(),
    trySendGroupForward: async () => false,
    rememberSelfSentMessageId: () => {},
    cancelProactiveCheckV2: () => {},
    markGroupMuted: () => {},
    getTypingScale: () => 1.0,
    sleep: async () => {},
    randInt: (min, max) => Math.round((min + max) / 2),
    log: () => {},
  });
  const shortAutoGaps = sender.computeGapsV2(['在呢', '咋啦'], 'auto', undefined, undefined, sendCfg);
  const longAutoGaps = sender.computeGapsV2(['在呢', '这是一段明显超过二十个汉字的较长第二泡回复内容测试'], 'auto', undefined, undefined, sendCfg);
  assert.ok(shortAutoGaps[0] >= 220 && shortAutoGaps[0] <= 340, `短句第二泡间隔应轻快落在 220~340ms，实测 ${shortAutoGaps[0]}ms`);
  assert.ok(longAutoGaps[0] > shortAutoGaps[0], '长句打字间隔应显著大于 2 字短句');

  let bufferReadCount = 0;
  let saveStoreCount = 0;
  const sentCalls = [];
  const sessionObj = { key: 'group:12345', chatType: 'group', targetId: '12345', recentMessages: [] };
  const stickerEntry = { id: 'stk_1', name: '探头', url: 'local://stk_1.png', localPath: '/tmp/stk_1.png', useCount: 0 };
  const mediaActions = createMediaAndVoiceActions({
    ROOT,
    CODE_ROOT: ROOT,
    STATE_DIR: os.tmpdir(),
    cfg: { stickers: { enabled: true }, socialV2: { send: {} } },
    botPermissions: { evaluate: () => ({ allowed: true }) },
    markReadCalledKeys: new Set(),
    sendToolSucceededSessions: new Set(),
    slangResearchingIds: new Set(),
    activeSendChainStore: { getStore: () => 'group:12345', run: (_k, fn) => fn() },
    getBot: () => null,
    getBotForKey: () => ({
      call: async (action, params) => {
        sentCalls.push({ action, params });
        return { message_id: 500 + sentCalls.length };
      },
    }),
    getState: () => ({}),
    getDshReady: () => false,
    getStickerEntries: () => [stickerEntry],
    setStickerEntries: () => {},
    getSlangEntries: () => [],
    getSelfDisplayName: () => '猫猫',
    getSocialV2State: () => sessionObj,
    saveSocialV2State: () => {},
    isOwnerQqSessionKey: () => false,
    onOwnerPrivateSentV2: () => {},
    onOwnerRawSleepTagV2: () => {},
    captureSendGuard: () => () => {},
    getStickerImageData: async () => stickerEntry,
    readStickerImageBuffer: async () => {
      bufferReadCount += 1;
      return { buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), mime: 'image/png' };
    },
    saveStickerStoreSafe: () => { saveStoreCount += 1; },
    sendChainKey: (k) => k,
    sendChainFor: () => Promise.resolve(),
    rememberSendChain: () => {},
    resolveSessionRole: () => ({ name: '猫猫', text: '' }),
    canonicalV2Key: (k) => k,
    randInt: (a) => a,
    appendActivity: () => {},
    log: () => {},
  });

  await mediaActions.sendStickerV2('group:12345', 'stk_1');
  await mediaActions.sendStickerV2('group:12345', 'stk_1');
  assert.equal(bufferReadCount, 1, '第二次发送同一表情包应命中内存 base64 LRU，0 次重复读盘编码');
  assert.equal(sentCalls.length, 2);
  assert.equal(saveStoreCount, 0, '表情包使用计数写盘应延迟 350ms 合并，不阻塞当前出站发送');
});

test('8. [架构 3B/3C + 门禁护栏] 拆分后的猫的记忆子域（Wiki/DLQ/水位/关系/冲突）、会话归档模块与全量文件行数预算校验', async () => {
  const tmpMemDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-b87-mem-'));
  try {
    const engine = createSqliteMemoryEngine({ stateDir: tmpMemDir, log: () => {} });
    try {
      const rel = engine.upsertRelation({ scope: 'group:7001', ownerUid: '10001', targetUid: '10002', targetName: '小橘', relation: '死党', note: '经常一起打游戏' });
      assert.equal(rel.ok, true);
      assert.equal(engine.saveGroupMemory({ scope: 'group:7001', summary: '夜猫子技术吹水群' }), true);
      const gd = engine.getGroupDetail('group:7001');
      assert.equal(gd.ok, true);
      assert.equal(gd.summary, '夜猫子技术吹水群');
      assert.equal(engine.deleteRelation(rel.id), true);

      const f1 = engine.addFact({ scope: 'group:7001', ownerUid: '10001', category: '偏好', factKey: '常用编辑器', content: '小饼干平时最喜欢用 VSCode 写前端项目', importance: 4 });
      const f2 = engine.addFact({ scope: 'group:7001', ownerUid: '10001', category: '偏好', factKey: '常用编辑器', content: '小饼干现在主力改用 Antigravity 写全栈项目', importance: 4, autoSupersede: false });
      assert.equal(f1.ok && f2.ok, true);
      const conflicts = engine.listConflicts({ status: 'pending' });
      assert.equal(conflicts.length, 1);
      const resolved = engine.resolveConflict({ id: conflicts[0].id, resolution: 'keep_right' });
      assert.equal(resolved.ok, true);

      assert.equal(engine.setWatermark('group:7001', { lastEventId: 12, lastEventTs: Date.now() }), true);
      assert.equal(engine.getWatermark('group:7001')?.lastEventId, 12);
      assert.equal(engine.listWatermarks().length, 1);

      const dlq = engine.enqueueDlq({ taskType: 'sleep_scope_llm', scope: 'group:7001', payload: { events: [] }, errorMessage: 'timeout' });
      assert.equal(dlq.ok, true);
      assert.equal(engine.getDlqStats().pending, 1);
      assert.equal(engine.discardDlqItem(dlq.id), true);
      assert.equal(engine.getDlqStats().discarded, 1);

      const builtCount = engine.rebuildWikiPages({ maxPages: 10 });
      assert.ok(builtCount >= 1);
      const pages = engine.listWikiPages({ scope: 'group:7001' });
      assert.ok(pages.length >= 1);
      assert.ok(engine.getWikiPage(pages[0].wikiKey)?.markdown.includes('夜猫子技术吹水群'));
    } finally {
      engine.close();
    }
  } finally {
    fs.rmSync(tmpMemDir, { recursive: true, force: true });
  }

  assert.equal(probeTranscriptLastPromptTokens('non-existent-cid', os.tmpdir()), 0);
  assert.equal(shouldRefreshMcpOnToolError('MCP server onebot not found'), true);
  assert.equal(shouldRefreshMcpOnToolError('标记已读失败：处于观察窗口'), false);
  const archRes = await archiveClientConversationOnEndpoint(
    { address: '127.0.0.1:59999', csrfToken: 't' },
    'cid-1',
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        text: async () => JSON.stringify({ conversation: { id: 'cid-1' } }),
      }),
    },
  );
  assert.equal(archRes.ok, true);

  const budgets = [
    ['src/bridge.js', 2000],
    ['src/extensions-loader.js', 2000],
    ['src/client-ls-runner.js', 2850],
    ['src/mcp-onebot-safe.js', 3350],
    ['src/routes/social-v2-core.js', 3350],
    ['src/memory-sqlite.js', 6350],
    ['public/styles/liquid-glass.css', 9001],
  ];
  for (const [rel, maxExclusive] of budgets) {
    const txt = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const lines = txt.endsWith('\n') ? txt.split('\n').length - 1 : txt.split('\n').length;
    assert.ok(lines < maxExclusive, `${rel} 行数 (${lines}) 必须 < ${maxExclusive}`);
  }
});
