import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { createAgyDailySchedule } from '../src/agy-daily-schedule.js';
import { createCompanionStateManager } from '../src/companion-state.js';
import {
  executeClientLsTurn,
  refreshClientLsOnebotMcp,
} from '../src/client-ls-runner.js';
import { resolveMcpToolRegistrationPolicy } from '../src/mcp-onebot-safe.js';
import { createMuxAndNoticeRuntime } from '../src/bridge/mux-and-notice-runtime.js';
import { extractStreamableFastReplyPrefix } from '../src/v2-hybrid-speedup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MCP_SERVER_PATH = path.join(REPO_ROOT, 'src', 'mcp-onebot-safe.js');

async function measureRealMcpToolsList(envOverrides = {}) {
  const tmpDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-mcp-b2-'));
  await fs.promises.mkdir(path.join(tmpDataDir, 'state'), { recursive: true });
  await fs.promises.writeFile(
    path.join(tmpDataDir, 'config.json'),
    JSON.stringify({
      ownerQQ: '10001',
      consolePort: 3120,
      socialV2: { enabled: true },
    }),
    'utf8',
  );

  const childEnv = { ...process.env };
  delete childEnv.QQ_BRIDGE_SELF_KEY;
  delete childEnv.QQ_BRIDGE_AGENT_TOKEN;
  delete childEnv.QQ_MCP_PROFILE;
  delete childEnv.QQ_MCP_ALLOWED_CATEGORIES;
  delete childEnv.QQ_MCP_HOST;
  Object.assign(childEnv, { QQ_CAT_DATA_DIR: tmpDataDir }, envOverrides);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_SERVER_PATH],
    cwd: REPO_ROOT,
    env: childEnv,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'batch2-mcp-bench', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const tools = Array.isArray(listed?.tools) ? listed.tools : [];
    const bytes = Buffer.byteLength(JSON.stringify(tools), 'utf8');
    return {
      count: tools.length,
      bytes,
      kb: Number((bytes / 1024).toFixed(2)),
      names: new Set(tools.map((t) => t.name)),
    };
  } finally {
    try { await client.close(); } catch {}
    await fs.promises.rm(tmpDataDir, { recursive: true, force: true });
  }
}

test('Batch2-1: 免 CLI 单例 MCP client_ls_slim 真实协议层 Schema 砍半 + 按需动态解锁 + RefreshMcpServers 热重载', async () => {
  const rootMcpCfg = JSON.parse(await fs.promises.readFile(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
  assert.equal(
    rootMcpCfg?.mcpServers?.onebot?.env?.QQ_MCP_HOST,
    'client-ls',
    '根目录插件 mcp_config.json 应声明 QQ_MCP_HOST=client-ls 以默认激活免 CLI 极速裁剪档',
  );

  const [fullRes, slimRes] = await Promise.all([
    measureRealMcpToolsList({ QQ_MCP_PROFILE: 'full' }),
    measureRealMcpToolsList({ QQ_MCP_HOST: 'client-ls' }),
  ]);

  const savedPct = Number((((fullRes.bytes - slimRes.bytes) / fullRes.bytes) * 100).toFixed(1));
  console.log(
    `[Batch2 MCP Benchmark] full=${fullRes.count} tools (${fullRes.kb} KB) -> client_ls_slim=${slimRes.count} tools (${slimRes.kb} KB, -${savedPct}%)`,
  );

  assert.ok(slimRes.count <= 45, `client_ls_slim 工具数应压至 <=45 个，实测 ${slimRes.count}`);
  assert.ok(slimRes.bytes < fullRes.bytes * 0.45, `client_ls_slim Schema 字节数应下降 >55%，实测节省 ${savedPct}%`);

  // 核心群聊/私聊/多模态/生图/语音/记忆工具 100% 保留
  for (const mustKeep of [
    'qq_get_prompt',
    'qq_send_message',
    'qq_mark_read',
    'qq_set_wake_config',
    'qq_get_unread_messages',
    'qq_get_recent_messages',
    'qq_search_history',
    'qq_get_message_images',
    'qq_get_message_video',
    'qq_get_message_audio',
    'qq_speak',
    'qq_send_generated_image',
    'qq_codex_generate_image',
    'qq_list_stickers',
    'qq_send_sticker',
    'bili_read_video',
    'music_listen',
    'qq_share_music',
    'desktop_hakimi_memory_list',
  ]) {
    assert.equal(slimRes.names.has(mustKeep), true, `核心工具 ${mustKeep} 在 client_ls_slim 下必须保留`);
  }

  // 冗余旧工具与默认闲置重型子系统物理剔除
  for (const mustPrune of [
    'qq_send_group_message',
    'qq_send_private_message',
    'qq_reply',
    'qq_send_burst',
    'qq_send_voice',
    'qq_memory_append',
    'qq_wait_for_messages',
    'qq_roll_dice',
    'douyin_open',
    'bili_send_dm',
    'ncm_room_join',
  ]) {
    assert.equal(slimRes.names.has(mustPrune), false, `冗余/闲置工具 ${mustPrune} 在默认 client_ls_slim 下应物理剔除`);
  }

  // 当用户开启跑团 / 抖音 / B站登录 / 睡前观察时，对应工具自动放行
  assert.equal(
    resolveMcpToolRegistrationPolicy('qq_roll_dice', { mcpHost: 'client-ls', selfKey: '', trpgEnabled: true }).allowed,
    true,
  );
  assert.equal(
    resolveMcpToolRegistrationPolicy('douyin_observe', { mcpHost: 'client-ls', selfKey: '', douyinActive: true }).allowed,
    true,
  );
  assert.equal(
    resolveMcpToolRegistrationPolicy('bili_send_dm', { mcpHost: 'client-ls', selfKey: '', biliEnabled: true, biliAuthActive: true }).allowed,
    true,
  );
  assert.equal(
    resolveMcpToolRegistrationPolicy('qq_wait_for_messages', { mcpHost: 'client-ls', selfKey: '', preSleepWaitEnabled: true }).allowed,
    true,
  );

  // 验证配置保存触发的 refreshClientLsOnebotMcp 自动调用 RefreshMcpServers
  const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-ls-refresh-'));
  try {
    const daemonDir = path.join(tmpHome, '.gemini', 'antigravity', 'daemon');
    await fs.promises.mkdir(daemonDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(daemonDir, 'hub_ls.json'),
      JSON.stringify({ pid: process.pid, httpPort: 51234, csrfToken: 'tok-refresh' }),
      'utf8',
    );
    let refreshRpcCount = 0;
    const mockFetch = async (urlStr) => {
      const u = String(urlStr);
      if (u.endsWith('/GetWorkspaceInfos')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ workspaceInfos: [] }) };
      }
      if (u.endsWith('/GetMcpServerStates')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            states: [{
              spec: { serverName: 'agy-hakimipara_onebot', originalServerName: 'onebot' },
              status: 'MCP_SERVER_STATUS_READY',
              tools: [{ name: 'qq_send_message' }],
            }],
          }),
        };
      }
      if (u.endsWith('/RefreshMcpServers')) {
        refreshRpcCount += 1;
        return { ok: true, status: 200, text: async () => '{}' };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };
    const r = await refreshClientLsOnebotMcp({ fetchImpl: mockFetch, homeDir: tmpHome });
    assert.equal(r.ok, true);
    assert.equal(r.refreshed, true);
    assert.equal(refreshRpcCount, 1);
  } finally {
    await fs.promises.rm(tmpHome, { recursive: true, force: true });
  }
});

test('Batch2-2: extractStreamableFastReplyPrefix 流式 <cat-reply> 半成品前缀气泡提取与边界防护', () => {
  // 1. 只有首句但尚未出现 `||` -> 不提前抢发（留给 turn/end 完整校验）
  const p0 = extractStreamableFastReplyPrefix('<cat-reply seq="120" reply="991">第一句还没写完');
  assert.equal(p0.matched, true);
  assert.deepEqual(p0.completedBubbles, []);

  // 2. 出现首个 `||` -> 立即提取出已闭合的第 1 气泡，末尾半截留在缓冲区
  const p1 = extractStreamableFastReplyPrefix('<cat-reply seq="120" reply="991" sticker="st_cat">第一句写完啦！||第二句还在吐字');
  assert.equal(p1.matched, true);
  assert.deepEqual(p1.completedBubbles, ['第一句写完啦！']);
  assert.equal(p1.throughSeq, 120);
  assert.equal(p1.replyToMessageId, '991');
  assert.equal(p1.stickerId, 'st_cat');

  // 3. 出现第二个 `||` -> 递增提取前 2 个气泡
  const p2 = extractStreamableFastReplyPrefix('```xml\n<cat-reply seq="120">第一句写完啦！ || 第二句也好了 || 第三句收尾中');
  assert.equal(p2.matched, true);
  assert.deepEqual(p2.completedBubbles, ['第一句写完啦！', '第二句也好了']);

  // 4. 反引号包裹的示例或非标签普通文本严禁误判
  assert.equal(extractStreamableFastReplyPrefix('`<cat-reply>示例1||示例2</cat-reply>`').matched, false);
  assert.equal(extractStreamableFastReplyPrefix('普通分析文本 || 不含标签').matched, false);
});

test('Batch2-3: executeClientLsTurn 在免思考/低思考模式下从内存 GetCascadeTrajectory 实时流式推送 onTextDelta', async () => {
  const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-ls-stream-'));
  try {
    const daemonDir = path.join(tmpHome, '.gemini', 'antigravity', 'daemon');
    await fs.promises.mkdir(daemonDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(daemonDir, 'hub_stream.json'),
      JSON.stringify({ pid: process.pid, httpPort: 52345, csrfToken: 'csrf-stream' }),
      'utf8',
    );

    const convId = 'conv-stream-live';
    const logsDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
    await fs.promises.mkdir(logsDir, { recursive: true });
    const transcriptFile = path.join(logsDir, 'transcript_full.jsonl');
    await fs.promises.writeFile(
      transcriptFile,
      `${JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 0, content: '旧回合', input_tokens: 50, output_tokens: 5 })}\n`,
      'utf8',
    );

    let isRunning = false;
    let inFlightResponse = '';
    let turnSentAt = 0;

    const mockFetch = async (urlStr) => {
      const u = String(urlStr);
      if (u.endsWith('/GetWorkspaceInfos')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ workspaceInfos: [] }) };
      }
      if (u.endsWith('/SendUserCascadeMessage')) {
        isRunning = true;
        turnSentAt = Date.now();
        inFlightResponse = '<cat-reply seq="202">先抢发头一个气泡||';
        setTimeout(() => {
          inFlightResponse = '<cat-reply seq="202">先抢发头一个气泡||再慢悠悠写完第二个长气泡</cat-reply>';
          fs.appendFileSync(
            transcriptFile,
            `${JSON.stringify({
              type: 'PLANNER_RESPONSE',
              step_index: 1,
              model: 'gemini-4-hydrogen-low',
              content: inFlightResponse,
              input_tokens: 200,
              output_tokens: 24,
            })}\n`,
            'utf8',
          );
          isRunning = false;
        }, 520);
        return { ok: true, status: 200, text: async () => '{}' };
      }
      if (u.endsWith('/GetConversation')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            state: { runState: isRunning ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' },
            annotations: { archived: true },
          }),
        };
      }
      if (u.endsWith('/GetCascadeTrajectory')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            status: isRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
            trajectory: {
              steps: [
                { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: '旧回合' } },
                {
                  type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                  status: isRunning ? 'CORTEX_STEP_STATUS_GENERATING' : 'CORTEX_STEP_STATUS_DONE',
                  plannerResponse: {
                    thinking: '', // 免思考 / low 档位无 thinking，仍须提取 liveResponse！
                    response: inFlightResponse,
                  },
                },
              ],
            },
          }),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };

    const deltas = [];
    const res = await executeClientLsTurn({
      workspaceDir: tmpHome,
      stateDir: path.join(tmpHome, 'state'),
      conversationId: convId,
      sessionKey: 'qq:group:888999',
      model: 'gemini-4-hydrogen-low',
      promptText: '【本次消息快照】{"readThroughSeq":202}',
      fetchImpl: mockFetch,
      homeDir: tmpHome,
      onTextDelta: (delta, stepIdx, fullText) => {
        deltas.push({ delta, stepIdx, fullText, relMs: Date.now() - turnSentAt });
      },
    });

    assert.equal(res.response, '<cat-reply seq="202">先抢发头一个气泡||再慢悠悠写完第二个长气泡</cat-reply>');
    assert.equal(res.timings.firstTextSource, 'trajectory');
    assert.ok(deltas.length >= 2, `期望至少收到 2 段增量流，实测 ${deltas.length}`);
    assert.equal(deltas[0].delta, '<cat-reply seq="202">先抢发头一个气泡||');
    assert.ok(deltas[0].relMs < 460, `首段流式前缀应在模型结束(520ms)前提前到达，实测 ${deltas[0].relMs}ms`);
    assert.equal(deltas.map((d) => d.delta).join(''), res.response, '增量拼接结果必须与最终回复严丝合缝且零重复');
  } finally {
    await fs.promises.rm(tmpHome, { recursive: true, force: true });
  }
});

test('Batch2-4: createMuxAndNoticeRuntime 端到端流式首气泡抢发 + 尾气泡无重发收尾 + 敏感流式气泡硬拦截', async () => {
  const sentBatches = [];
  const affectionCalls = [];
  let acknowledgedSeq = 0;

  const convMap = new Map();
  const makeConvState = () => ({
    unread: [{ seq: 77, userId: '223344', sender: '阿杰', text: '猫猫早上好呀！', isSelf: false }],
    recentMessages: [],
    sendTimes: [],
    wakeConfig: { mode: 'diving', infinite: true, noActionCount: 0, triggers: { atMention: true } },
    lastActionAt: 0,
    lastAiReplyAt: 0,
  });
  convMap.set('qq:group:777000', makeConvState());
  convMap.set('qq:group:777001', makeConvState());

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
        throw new Error('stop_test_mux');
      },
    },
    getSessionContextStats: () => ({ exists: false }),
  };

  const emitEv = (sessionId, type, data) => {
    eventQueue.push({
      rpcId: `ev-${Date.now()}`,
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
    ['sess-stream-ok', 'qq:group:777000'],
    ['sess-stream-bad', 'qq:group:777001'],
  ]);
  const stateObj = {
    sessions: {
      'qq:group:777000': 'sess-stream-ok',
      'qq:group:777001': 'sess-stream-bad',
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
    pendingWakeKeys: new Set(['qq:group:777000', 'qq:group:777001']),
    activeTurnReadOnlyLeases: new Map(),
    hostLookupUsedKeys: new Set(),
    activeWaits: new Map(),
    sqliteMemory: {
      applyAffectionDelta: (payload) => {
        affectionCalls.push(payload);
        return { ok: true, appliedDelta: payload.delta };
      },
    },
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
    v2ToolEnabled: () => true,
    shouldBlockSilentReply: () => false,
    shouldAuditKey: () => true,
    hasKnownTokenFragment: (txt) => String(txt || '').includes('SECRET_SESSION_TOKEN_12345'),
    isSleepingConfigV2: () => true,
    preSleepWaitBlockedV2: () => false,
    readThroughSeqV2: () => 77,
    requestedReadThroughSeqV2: (_st, { throughSeq }) => Number(throughSeq) || 77,
    acknowledgeMessagesV2: (_st, seq) => { acknowledgedSeq = seq; return 1; },
    ensureWakeableV2: () => {},
    cancelReplyCheckV2: () => {},
    scheduleReplyCheckV2: () => {},
    resolveReplyTargetV2: async () => ({ messageId: '88001' }),
    sendStickerV2: async () => ({ messageId: '99001' }),
    computeGapsV2: (msgs) => msgs.slice(1).map(() => 10),
    sendMessagesV2: async (key, bubbles, _delays, replyId) => {
      sentBatches.push({ key, bubbles: [...bubbles], replyId, at: Date.now() });
      const res = [...bubbles];
      res.messageIds = bubbles.map((_, i) => `m_${sentBatches.length}_${i}`);
      return res;
    },
    recordSentMessagesV2: () => {},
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
      throw new Error('stop_test_pump');
    },
    appendActivity: () => {},
    log: () => {},
  });

  const pumpPromise = runtime.pumpMux().catch(() => {});

  // Case A: 正常流式双气泡 + 内联好感度加分
  const fullXml = '<cat-reply seq="77" reply="88001" affection="+2" target="阿杰" reason="早安问候">阿杰早安喵！||今天精神满满哦～</cat-reply>';
  emitEv('sess-stream-ok', 'turn/start', { turn: 1 });
  emitEv('sess-stream-ok', 'assistant/text_delta', {
    turn: 1,
    step: 1,
    delta: '<cat-reply seq="77" reply="88001" affection="+2" target="阿杰" reason="早安问候">阿杰早安喵！||',
    fullText: '<cat-reply seq="77" reply="88001" affection="+2" target="阿杰" reason="早安问候">阿杰早安喵！||',
  });

  const waitForCond = async (pred, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 12));
    }
  };

  // 在 turn/end 发出前等待首泡到达：确认第 1 条气泡已经被流式提前抢发！
  await waitForCond(() => sentBatches.filter((b) => b.key === 'qq:group:777000').length >= 1);
  const okBatchesBeforeEnd = sentBatches.filter((b) => b.key === 'qq:group:777000');
  assert.equal(okBatchesBeforeEnd.length, 1, 'turn/end 到达前第 1 条气泡必须已经抢发到 OneBot');
  assert.deepEqual(okBatchesBeforeEnd[0].bubbles, ['阿杰早安喵！']);
  assert.equal(okBatchesBeforeEnd[0].replyId, '88001', '首气泡应携带引用回复 ID');

  // 随后模型完成生成并发出 assistant/message + turn/end
  emitEv('sess-stream-ok', 'assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: fullXml }] },
  });
  emitEv('sess-stream-ok', 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  await waitForCond(() => sentBatches.filter((b) => b.key === 'qq:group:777000').length >= 2 && acknowledgedSeq === 77);

  const okBatchesAfterEnd = sentBatches.filter((b) => b.key === 'qq:group:777000');
  assert.equal(okBatchesAfterEnd.length, 2, 'turn/end 时仅补发剩余尾气泡，严禁重发首气泡');
  assert.deepEqual(okBatchesAfterEnd.flatMap((b) => b.bubbles), ['阿杰早安喵！', '今天精神满满哦～']);
  assert.equal(okBatchesAfterEnd[1].replyId, null, '尾气泡不应重复挂载引用条');
  assert.equal(acknowledgedSeq, 77);
  assert.equal(affectionCalls.length, 1);
  assert.equal(affectionCalls[0].userId, '223344');
  assert.equal(affectionCalls[0].delta, 2);

  // Case B: 流式首气泡包含敏感会话令牌 -> 流式阶段与 turn/end 阶段双双硬拦截，0 条消息外泄
  const leakedXml = '<cat-reply seq="77">我的令牌是 SECRET_SESSION_TOKEN_12345||第二句</cat-reply>';
  emitEv('sess-stream-bad', 'turn/start', { turn: 1 });
  emitEv('sess-stream-bad', 'assistant/text_delta', {
    turn: 1,
    step: 1,
    delta: '<cat-reply seq="77">我的令牌是 SECRET_SESSION_TOKEN_12345||',
    fullText: '<cat-reply seq="77">我的令牌是 SECRET_SESSION_TOKEN_12345||',
  });
  await new Promise((r) => setTimeout(r, 30));
  emitEv('sess-stream-bad', 'assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: leakedXml }] },
  });
  emitEv('sess-stream-bad', 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  await new Promise((r) => setTimeout(r, 40));

  const badBatches = sentBatches.filter((b) => b.key === 'qq:group:777001');
  assert.equal(badBatches.length, 0, '命中 replyGuard 的流式气泡必须 0 外发');

  stopPumpErr = true;
  if (pushEnvelope) pushEnvelope();
  await pumpPromise;
});

test('Batch2-5: 普通水群日程与陪伴心情按需单行折叠（compact=true 省去 >65% 提示词字符，私聊/问穿搭保持完整）', async () => {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-compact-life-'));
  try {
    const fixedTs = Date.parse('2026-12-11T15:20:00+08:00');
    const sched = createAgyDailySchedule({ rootDir: tmpRoot });
    sched.updateConfig({ enabled: true, injectInGroup: true, injectInPrivate: true });
    sched.saveDay('2026-12-11', {
      date: '2026-12-11',
      dayTypeId: 'chill',
      dayTypeName: '悠闲周五',
      moodTone: '懒洋洋晒太阳',
      slots: [
        {
          start: '14:00',
          end: '17:30',
          activity: '趴在飘窗软垫上看漫画喝冰拿铁',
          scene: '客厅阳光飘窗',
          outfit: '奶白色猫耳连帽针织衫',
          outfitNote: '袖口沾了一点咖啡香，脚上踩着毛茸茸肉垫拖鞋',
          props: '冰拿铁、漫画书、尾巴抱枕',
        },
        {
          start: '17:30',
          end: '19:30',
          activity: '出门觅食吃寿喜烧',
          scene: '街角日料店',
          outfit: '焦糖色牛角扣大衣',
        },
      ],
    });

    const comp = createCompanionStateManager({ stateDir: path.join(tmpRoot, 'state') });
    comp.nudgeMood({ dValence: 18, dArousal: 8, reason: '喝到好喝的拿铁', source: 'test' });

    const fullSched = sched.buildPromptInjection('qq:group:999888', fixedTs, { compact: false });
    const compactSched = sched.buildPromptInjection('qq:group:999888', fixedTs, { compact: true });

    const fullComp = comp.buildPromptLine(fixedTs, { compact: false });
    const compactComp = comp.buildPromptLine(fixedTs, { compact: true });

    const fullTotal = fullSched.length + fullComp.length;
    const compactTotal = compactSched.length + compactComp.length;
    const savedChars = fullTotal - compactTotal;
    const savedRatio = savedChars / fullTotal;

    console.log(
      `[Batch2 Life Prompt] full=${fullTotal} chars -> compact=${compactTotal} chars (saved ${savedChars} chars / ${(savedRatio * 100).toFixed(1)}%)`,
    );

    assert.equal(compactSched.includes('\n'), false, 'compact 日程必须为极简无换行单行');
    assert.ok(compactSched.startsWith('【此刻生活】'), `期望【此刻生活】前缀，实际: ${compactSched}`);
    assert.ok(compactSched.includes('趴在飘窗软垫上看漫画喝冰拿铁') && compactSched.includes('奶白色猫耳连帽针织衫'));

    assert.equal(compactComp.includes('\n'), false, 'compact 心情必须为单行');
    assert.ok(compactComp.startsWith('【心情】') && compactComp.length <= 56, `compact 心情应 <=56 字，实际 ${compactComp.length} 字: ${compactComp}`);

    assert.ok(savedChars >= 180 && savedRatio >= 0.65, `期望折叠节省 >=65% 且 >=180 字，实测省 ${savedChars} 字 (${(savedRatio * 100).toFixed(1)}%)`);
    assert.ok(fullSched.includes('接下来：17:30') && fullSched.includes('冰拿铁、漫画书'), '非折叠模式（私聊/问日程穿搭）仍完整保留道具与下一时段预告');
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  }
});
