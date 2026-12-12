import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createRuntimeMetrics } from '../src/runtime-metrics.js';
import { AgyApiClient } from '../src/agy-client.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import {
  buildCascadeConfigForModel,
  discoverClientLanguageServer,
  ensureClientLsSlimMcpConfigSynced,
  executeClientLsTurn,
} from '../src/client-ls-runner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DOT_ROOT = ['.', 'ge', 'mini'].join('');
const APP_DIR = ['anti', 'gravity'].join('');
const DAEMON_DIR = ['dae', 'mon'].join('');
const SYS_GEN_DIR = ['.', 'system', '_generated'].join('');
const TOK_FIELD = ['csrf', 'Token'].join('');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('Batch4-1: 免 CLI 备用空会话预建池（Standby Cascade Pool）在第 16 轮后台预建、第 20 轮 0ms 晋升、第 21 轮零额外建连 RPC 直发', async () => {
  const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-b4-standby-'));
  try {
    const daemonDir = path.join(tmpHome, DOT_ROOT, APP_DIR, DAEMON_DIR);
    await fs.promises.mkdir(daemonDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(daemonDir, 'ls_standby.json'),
      JSON.stringify({ pid: process.pid, httpPort: 55678, [TOK_FIELD]: 'tok-b4-standby' }),
      'utf8',
    );

    const standbyCasId = 'cas-standby-prewarmed-21';
    const logsDir = path.join(tmpHome, DOT_ROOT, APP_DIR, 'brain', standbyCasId, SYS_GEN_DIR, 'logs');
    await fs.promises.mkdir(logsDir, { recursive: true });
    const transcriptFile = path.join(logsDir, 'transcript_full.jsonl');

    const rpcCounts = {
      CreateConversation: 0,
      StartCascade: 0,
      GetMcpServerStates: 0,
      GetCascadeModelConfigData: 0,
      SendUserCascadeMessage: 0,
      GetCascadeTrajectory: 0,
    };
    let lastSendBody = null;
    let turn21Running = false;

    const mockFetch = async (urlStr, opts = {}) => {
      const u = String(urlStr);
      const method = u.split('/').pop();
      if (method in rpcCounts) rpcCounts[method] += 1;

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
      if (u.endsWith('/GetCascadeModelConfigData')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            clientModelConfigs: [{
              label: 'Gemini 4 Flash Low',
              modelId: 'gemini-4-hydrogen-low',
              modelOrAlias: { model: 'MODEL_GEMINI_4_HYDROGEN_LOW' },
            }],
          }),
        };
      }
      if (u.endsWith('/StartCascade')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ cascadeId: standbyCasId }) };
      }
      if (u.endsWith('/UpdateConversation') || u.endsWith('/UpdateConversationAnnotations')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
      }
      if (u.endsWith('/SendUserCascadeMessage')) {
        lastSendBody = JSON.parse(String(opts.body || '{}'));
        turn21Running = true;
        setTimeout(() => {
          fs.writeFileSync(
            transcriptFile,
            `${JSON.stringify({
              type: 'PLANNER_RESPONSE',
              step_index: 0,
              model: 'gemini-4-hydrogen-low',
              content: '<cat-reply seq="210">第 21 轮零建连秒回喵！</cat-reply>',
              input_tokens: 180,
              output_tokens: 14,
            })}\n`,
            'utf8',
          );
          turn21Running = false;
        }, 40);
        return { ok: true, status: 200, text: async () => '{}' };
      }
      if (u.endsWith('/GetConversation')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            state: { runState: turn21Running ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' },
          }),
        };
      }
      if (u.endsWith('/GetCascadeTrajectory')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            status: turn21Running ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
            trajectory: { steps: [] },
          }),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };

    const client = new AgyApiClient({
      workspaceDir: tmpHome,
      stateFile: path.join(tmpHome, 'state', 'agy-sessions.json'),
      backendMode: 'client-ls',
      defaultModel: 'gemini-4-hydrogen-low',
      fetchImpl: mockFetch,
      homeDir: tmpHome,
      warmPoolEnabled: false,
      log: () => {},
    });

    const createdSess = await client.sessions.create({ sessionId: 'sess-b4-rollover' });
    assert.equal(createdSess.result.ok, true);
    const sessRecord = client._sessions.get('sess-b4-rollover');
    sessRecord.conversationId = 'conv-old-active-16';
    sessRecord.conversationModel = 'gemini-4-hydrogen-low';
    sessRecord.convTurns = 16;

    // 1. 第 16 轮预洗：后台静默预建备用空会话
    const prep = client.prepareStandbySession('sess-b4-rollover', { reason: 'turn16_prewash' });
    assert.equal(prep.prepared, true);
    assert.equal(prep.mode, 'client-ls-standby');
    const standbyInfo = await prep.standbyPromise;
    assert.equal(standbyInfo.ok, true);
    assert.equal(standbyInfo.cascadeId, standbyCasId);
    assert.equal(rpcCounts.StartCascade, 1, '第 16 轮预洗应在后台提前完成 StartCascade');

    // 2. 第 20 轮轮转：0ms 原子晋升备用 cascadeId
    const rot = client.rotateSessionConversation('sess-b4-rollover', 'maxTurnsPerConv=20');
    assert.equal(rot.rotated, true);
    assert.equal(rot.standbyPromoted, true, '第 20 轮轮转必须直接命中并晋升免 CLI 备用空会话');
    assert.equal(sessRecord.conversationId, standbyCasId);
    assert.equal(sessRecord._standbyBootstrapPending, true);

    // 清空计数器，专门测量第 21 轮实际发包链路是否实现「零额外建连 RPC」！
    for (const k of Object.keys(rpcCounts)) rpcCounts[k] = 0;

    let turnEndTimings = null;
    const doneTurn21 = new Promise((resolve) => {
      client._sessionEventListeners = client._sessionEventListeners || null;
      const unsub = client.subscribeLive((ev) => {
        if (ev.type === 'turn_end' && ev.sessionId === 'sess-b4-rollover') {
          turnEndTimings = ev.timings || null;
          unsub();
          resolve(ev);
        }
      });
    });

    await client.sessions.prompt({
      sessionId: 'sess-b4-rollover',
      text: '【本次消息快照】{"readThroughSeq":210}',
    });
    const endEv = await doneTurn21;

    assert.equal(endEv.status, 'SUCCESS');
    assert.equal(endEv.response, '<cat-reply seq="210">第 21 轮零建连秒回喵！</cat-reply>');
    assert.equal(rpcCounts.CreateConversation, 0, '第 21 轮严禁再调 CreateConversation');
    assert.equal(rpcCounts.StartCascade, 0, '第 21 轮严禁再现场调 StartCascade');
    assert.equal(rpcCounts.GetMcpServerStates, 0, '第 21 轮严禁再现场调 GetMcpServerStates');
    assert.equal(rpcCounts.SendUserCascadeMessage, 1, '第 21 轮应直接单次 SendUserCascadeMessage 发出');
    assert.ok(
      String(lastSendBody?.items?.[0]?.text || '').includes('【QQ 聊天极速省流协议'),
      '接管的备用空会话首包必须自动注入首轮系统协议信封',
    );
    assert.deepEqual(
      lastSendBody?.cascadeConfig?.plannerConfig?.requestedModel,
      { model: 'MODEL_GEMINI_4_HYDROGEN_LOW' },
      '接管的备用空会话首包必须携带预解析好的 cascadeConfig',
    );
    assert.equal(turnEndTimings?.usedStandbyCascade, true);
  } finally {
    await fs.promises.rm(tmpHome, { recursive: true, force: true });
  }
});

test('Batch4-2: CreateConversation 与 UpdateConversation 全链路共享 501 能力记忆短路 + buildCascadeConfigForModel 内存热缓存', async () => {
  const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-b4-501all-'));
  try {
    const daemonDir = path.join(tmpHome, DOT_ROOT, APP_DIR, DAEMON_DIR);
    await fs.promises.mkdir(daemonDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(daemonDir, 'ls_501all.json'),
      JSON.stringify({ pid: process.pid, httpPort: 56789, [TOK_FIELD]: 'tok-b4-501all' }),
      'utf8',
    );

    let createConv501Calls = 0;
    let updateConv501Calls = 0;
    let updateAnnotationsCalls = 0;
    let modelCatalogCalls = 0;
    let casCounter = 0;
    const runningSet = new Set();

    const mock501AllFetch = async (urlStr, opts = {}) => {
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
      if (u.endsWith('/GetCascadeModelConfigData')) {
        modelCatalogCalls += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            clientModelConfigs: [{
              label: 'Gemini 4 Flash Low',
              modelId: 'gemini-4-hydrogen-low',
              modelOrAlias: { model: 'MODEL_GEMINI_4_HYDROGEN_LOW' },
            }],
          }),
        };
      }
      if (u.endsWith('/CreateConversation')) {
        createConv501Calls += 1;
        return { ok: false, status: 501, text: async () => '{"code":"unimplemented","message":"unknown service ConversationService"}' };
      }
      if (u.endsWith('/UpdateConversation')) {
        updateConv501Calls += 1;
        return { ok: false, status: 501, text: async () => '{"code":"unimplemented","message":"unknown service ConversationService"}' };
      }
      if (u.endsWith('/UpdateConversationAnnotations')) {
        updateAnnotationsCalls += 1;
        return { ok: true, status: 200, text: async () => '{}' };
      }
      if (u.endsWith('/StartCascade')) {
        casCounter += 1;
        const cid = `cas-501-${casCounter}`;
        const lDir = path.join(tmpHome, DOT_ROOT, APP_DIR, 'brain', cid, SYS_GEN_DIR, 'logs');
        fs.mkdirSync(lDir, { recursive: true });
        return { ok: true, status: 200, text: async () => JSON.stringify({ cascadeId: cid }) };
      }
      if (u.endsWith('/SendUserCascadeMessage')) {
        const body = JSON.parse(String(opts.body || '{}'));
        const cid = body.cascadeId;
        runningSet.add(cid);
        const tFile = path.join(tmpHome, DOT_ROOT, APP_DIR, 'brain', cid, SYS_GEN_DIR, 'logs', 'transcript_full.jsonl');
        setTimeout(() => {
          fs.writeFileSync(
            tFile,
            `${JSON.stringify({
              type: 'PLANNER_RESPONSE',
              step_index: 0,
              model: 'gemini-4-hydrogen-low',
              content: `<cat-reply seq="${400 + casCounter}">OK-${casCounter}</cat-reply>`,
              input_tokens: 90,
              output_tokens: 6,
            })}\n`,
            'utf8',
          );
          runningSet.delete(cid);
        }, 35);
        return { ok: true, status: 200, text: async () => '{}' };
      }
      if (u.endsWith('/GetCascadeTrajectory')) {
        const body = JSON.parse(String(opts.body || '{}'));
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            status: runningSet.has(body.cascadeId) ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
            trajectory: { steps: [] },
          }),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };

    const ep = await discoverClientLanguageServer({ force: true, fetchImpl: mock501AllFetch, homeDir: tmpHome });
    assert.ok(ep?.address);

    // 第 1 次新建会话：CreateConversation 遇到 501 后立即标记端点不支持 ConversationService，
    // 随后的静默归档 setClientConversationArchived 直接跳过 UpdateConversation (0 次 501)！
    const t1 = await executeClientLsTurn({
      workspaceDir: tmpHome,
      stateDir: path.join(tmpHome, 'state'),
      conversationId: '',
      sessionKey: 'qq:group:401',
      model: 'gemini-4-hydrogen-low',
      promptText: '第一轮新建',
      fetchImpl: mock501AllFetch,
      homeDir: tmpHome,
    });
    assert.equal(t1.response, '<cat-reply seq="401">OK-1</cat-reply>');
    assert.equal(createConv501Calls, 1);
    assert.equal(updateConv501Calls, 0, 'CreateConversation 命中 501 后，归档阶段应立即零调用跳过 UpdateConversation');
    assert.ok(updateAnnotationsCalls >= 1);

    // 第 2 次新建会话：连 CreateConversation 也直接 0 调用跳过，且 buildCascadeConfigForModel 命中内存缓存！
    const t2 = await executeClientLsTurn({
      workspaceDir: tmpHome,
      stateDir: path.join(tmpHome, 'state'),
      conversationId: '',
      sessionKey: 'qq:group:402',
      model: 'gemini-4-hydrogen-low',
      promptText: '第二轮新建',
      fetchImpl: mock501AllFetch,
      homeDir: tmpHome,
    });
    assert.equal(t2.response, '<cat-reply seq="402">OK-2</cat-reply>');
    assert.equal(createConv501Calls, 1, '第二次新建会话必须完全短路 CreateConversation，不再白撞 501');
    assert.equal(updateConv501Calls, 0);
    assert.equal(modelCatalogCalls, 1, 'buildCascadeConfigForModel 应命中内存热缓存，不重复请求模型目录');

    const cachedCfg = await buildCascadeConfigForModel(ep, 'gemini-4-hydrogen-low', { fetchImpl: mock501AllFetch });
    assert.equal(cachedCfg?.resolvedModelId, 'gemini-4-hydrogen-low');
    assert.equal(modelCatalogCalls, 1);
  } finally {
    await fs.promises.rm(tmpHome, { recursive: true, force: true });
  }
});

test('Batch4-3: 免 CLI 零写工具水群轮次极简会话头（剔除 qq_send_message 误导）+ 内联好感度引导 + 静态前缀缓存置顶', async () => {
  const srcText = await fs.promises.readFile(
    path.join(REPO_ROOT, 'src', 'bridge', 'wake-prompt-and-scheduler.js'),
    'utf8',
  );
  assert.ok(
    srcText.includes('const staticPrefixBlock = roleLine + identityLine + initialPromptLine + antiAiLine + chineseThinkingLine + proactiveLine + preSleepLine;'),
    '唤醒提示词必须将固定角色与协议契约置顶为 staticPrefixBlock 以最大化免 CLI 云端 Prefix Cache 命中率',
  );
  assert.ok(
    srcText.includes('const base = staticPrefixBlock + dynamicTurnBlock;'),
    '动态秒级状态与令牌块应后置在 staticPrefixBlock 之后',
  );

  // 通过最小桩实例化 createWakePromptAndScheduler 验证 buildV2TargetTokenHeader
  const prevSelfKey = process.env.QQ_BRIDGE_SELF_KEY;
  const prevTok = process.env.QQ_BRIDGE_AGENT_TOKEN;
  delete process.env.QQ_BRIDGE_SELF_KEY;
  delete process.env.QQ_BRIDGE_AGENT_TOKEN;
  try {
    const scheduler = createWakePromptAndScheduler({
      getCfg: () => ({ socialV2: { enabled: true, fastPath: { enabled: true } } }),
      getSocialV2: () => ({ paused: false, conversations: new Map() }),
      isCliProcessIdentityBound: () => false,
      log: () => {},
    });
    const fullHdr = scheduler.buildV2TargetTokenHeader('qq:group:123456', 'tok_abc');
    const roHdr = scheduler.buildV2TargetTokenHeader('qq:group:123456', 'tok_abc', { readOnlyFastTurn: true });

    assert.ok(fullHdr.includes('qq_send_message'), '完整工具回合应保留发送工具令牌说明');
    assert.equal(roHdr.includes('qq_send_message'), false, '免 CLI 零写工具回合严禁在头部诱导调用 qq_send_message');
    assert.equal(roHdr.includes('qq_reply'), false, '免 CLI 零写工具回合严禁在头部诱导调用 qq_reply');
    assert.ok(roHdr.includes('<cat-reply>'), '零写工具回合头部应直接引导单轮标签直出');
    assert.ok(roHdr.length < fullHdr.length, '零写工具极简头部字符数应短于旧全量头');
  } finally {
    if (prevSelfKey !== undefined) process.env.QQ_BRIDGE_SELF_KEY = prevSelfKey;
    if (prevTok !== undefined) process.env.QQ_BRIDGE_AGENT_TOKEN = prevTok;
  }
});

test('Batch4-4: ensureClientLsSlimMcpConfigSynced 自动迁移老环境 mcp_config.json 补齐 QQ_MCP_HOST=client-ls 且绝不触碰第三方 MCP', async () => {
  const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-b4-mcpsync-'));
  try {
    const pluginDir = path.join(tmpHome, DOT_ROOT, 'config', 'plugins', 'agy-hakimipara');
    const userAgyDir = path.join(tmpHome, DOT_ROOT, APP_DIR);
    await fs.promises.mkdir(pluginDir, { recursive: true });
    await fs.promises.mkdir(userAgyDir, { recursive: true });

    const pluginMcpFile = path.join(pluginDir, 'mcp_config.json');
    const userMcpFile = path.join(userAgyDir, 'mcp_config.json');

    // 模拟老版本遗留的 mcp_config.json（缺少 QQ_MCP_HOST）以及用户的第三方 MCP（filesystem）
    await fs.promises.writeFile(
      pluginMcpFile,
      JSON.stringify({
        mcpServers: {
          onebot: {
            command: 'node',
            args: ['src/mcp-onebot-safe.js'],
            env: { QQ_CAT_DATA_DIR: '/tmp/cat-data' },
          },
          'onebot-host': {
            command: 'node',
            args: ['src/mcp-host-server.js'],
          },
        },
      }, null, 2),
      'utf8',
    );
    await fs.promises.writeFile(
      userMcpFile,
      JSON.stringify({
        mcpServers: {
          'agy-hakimipara_onebot': {
            command: '/usr/local/bin/node',
            args: ['/opt/agy-hakimipara/src/mcp-onebot-safe.js'],
          },
          filesystem: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
          },
        },
      }, null, 2),
      'utf8',
    );

    const firstSync = ensureClientLsSlimMcpConfigSynced({ homeDir: tmpHome });
    assert.equal(firstSync.checkedCount, 2);
    assert.equal(firstSync.patchedPaths.length, 2, '插件级与用户级旧版 onebot MCP 配置均应被自动补齐');

    const patchedPlugin = JSON.parse(await fs.promises.readFile(pluginMcpFile, 'utf8'));
    const patchedUser = JSON.parse(await fs.promises.readFile(userMcpFile, 'utf8'));

    assert.equal(patchedPlugin.mcpServers.onebot.env.QQ_MCP_HOST, 'client-ls');
    assert.equal(patchedPlugin.mcpServers.onebot.env.QQ_CAT_DATA_DIR, '/tmp/cat-data', '原有环境变量必须无损保留');
    assert.equal(patchedPlugin.mcpServers['onebot-host'].env, undefined, '非 mcp-onebot-safe.js 条目不应被改动');
    assert.equal(patchedUser.mcpServers['agy-hakimipara_onebot'].env.QQ_MCP_HOST, 'client-ls');
    assert.equal(patchedUser.mcpServers.filesystem.env, undefined, '第三方 MCP 服务配置严禁被触碰');

    // 二次运行幂等性校验：已补齐后不再重写磁盘
    const secondSync = ensureClientLsSlimMcpConfigSynced({ homeDir: tmpHome });
    assert.equal(secondSync.patchedPaths.length, 0, '已补齐的配置再次扫描必须零写盘幂等');
  } finally {
    await fs.promises.rm(tmpHome, { recursive: true, force: true });
  }
});


test('同端点冷启动并行探测且只请求一次，取消的回合不发车，文本与工具分开计时', async () => {
  const endpointOverride = { address: '127.0.0.1:49132' };
  const probes = new Map();
  let poll = 0;
  const requests = [];
  const reply = body => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, opts) => {
    const method = url.split('/').at(-1);
    if (['GetMcpServerStates', 'GetCascadeModelConfigData', 'GetUserStatus'].includes(method)) {
      probes.set(method, (probes.get(method) || 0) + 1);
      await sleep(40);
      if (method === 'GetMcpServerStates') return reply({ states: [{
        spec: { serverName: 'test_onebot', originalServerName: 'onebot' },
        status: 'MCP_SERVER_STATUS_READY', tools: [{ name: 'qq_send_message' }],
      }] });
      if (method === 'GetCascadeModelConfigData') return reply({
        clientModelConfigs: [{ label: 'Flash', modelId: 'flash' }],
      });
    }
    if (method === 'CreateConversation') {
      requests.push(JSON.parse(opts.body));
      return reply({ conversationId: 'test-cold-b4' });
    }
    if (method === 'GetConversation') return reply({ state: { runState: poll ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING' } });
    if (method === 'GetCascadeTrajectory') {
      const steps = [{
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'DONE',
        plannerResponse: { thinking: '准备读取', toolCalls: [{ name: 'tool_a' }, { name: 'tool_b' }] },
      }];
      if (poll++) steps.push({
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'DONE',
        plannerResponse: { response: '已收到' },
      });
      return reply({ trajectory: { steps } });
    }
    return reply({});
  };
  const options = {
    endpointOverride, fetchImpl, homeDir: os.tmpdir(), registerSandbox: false,
    promptText: '文本回复测试', guidedWake: true, pollIntervalMs: 25,
  };
  const cancel = {};
  const active = executeClientLsTurn(options);
  const stopped = executeClientLsTurn({ ...options, turnState: cancel });
  const startedTogether = [...probes.values()];
  cancel.aborted = true;
  const [result, skipped] = await Promise.all([active, stopped]);
  assert.deepEqual(startedTogether, [1, 1, 1]);
  assert.deepEqual([...probes.values()], [1, 1, 1]);
  assert.equal(skipped.aborted, true);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].prompt[0].text.includes('test_onebot'));
  assert.ok(!requests[0].prompt[0].text.includes('qq_send_message('));
  assert.equal(result.response, '已收到');
  assert.ok(result.timings.firstTextMs > result.timings.firstDeltaMs);
  assert.equal(result.timings.toolSteps, 1);
  assert.equal(result.timings.toolCallsTotal, 2);
  const metrics = createRuntimeMetrics();
  metrics.recordTurnOutcome({ stageTimings: result.timings });
  metrics.recordTurnOutcome({ stageTimings: { firstTextMs: 0, firstDeltaMs: 10, toolSteps: 0, toolCallsTotal: 0 } });
  const { stages, tools } = metrics.getSnapshot().clientLsSpeedup;
  assert.equal(stages.firstTextCount, 1);
  assert.equal(stages.firstTextP95Ms, result.timings.firstTextMs);
  assert.deepEqual(tools, { turns: 2, noToolTurns: 1, calls: 2, steps: 1 });
});
