import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DEFAULT_REMOTE_TASK_CONFIG,
  createRemoteTaskRunner,
  normalizeRemoteTaskConfig,
  parseRemoteTaskCommand,
  sanitizeForWechatUia,
} from '../src/remote-task-runner.js';
import { createRemoteTaskRoutes } from '../src/routes/remote-task.js';
import {
  createStandbyClientLsCascade,
  executeClientLsTurn,
  registerCatClientConversation,
  unregisterCatClientConversation,
} from '../src/client-ls-runner.js';
import { evaluateClientHook } from '../hooks/client-guard.mjs';
import { resolveMcpToolRegistrationPolicy } from '../src/mcp-onebot-safe.js';

test('RemoteTask-1: 命令解析覆盖 QQ /agy、微信 #agy/!agy、模型档位参数、#答 [D1] 与取消/状态指令', () => {
  assert.deepEqual(parseRemoteTaskCommand('/agy 帮我查一下端口占用'), {
    kind: 'dispatch',
    taskText: '帮我查一下端口占用',
    modelOverride: '',
    isSlash: true,
  });
  assert.deepEqual(parseRemoteTaskCommand('#agy --flash 汇总最近报错日志'), {
    kind: 'dispatch',
    taskText: '汇总最近报错日志',
    modelOverride: 'flash',
    isSlash: false,
  });
  assert.deepEqual(parseRemoteTaskCommand('！agy --flash-lite 快速测一下连通性'), {
    kind: 'dispatch',
    taskText: '快速测一下连通性',
    modelOverride: 'flash_lite',
    isSlash: false,
  });
  assert.deepEqual(parseRemoteTaskCommand('#答 D2 同意执行'), {
    kind: 'answer',
    decisionId: 'D2',
    answer: '同意执行',
    isSlash: false,
  });
  assert.deepEqual(parseRemoteTaskCommand('/答 1'), {
    kind: 'answer',
    decisionId: '',
    answer: '1',
    isSlash: true,
  });
  assert.deepEqual(parseRemoteTaskCommand('/agy-cancel t3'), {
    kind: 'cancel',
    taskId: 'T3',
    isSlash: true,
  });
  assert.deepEqual(parseRemoteTaskCommand('#agy状态'), {
    kind: 'status',
    isSlash: false,
  });
  assert.equal(sanitizeForWechatUia('第一行\r\n  第二行\n\n第三行'), '第一行 第二行 第三行');
});

test('RemoteTask-2: 进程内秒回确认 + Standby Pool 0ms 零建连接管 + 后台自动补池 + 非管理员拦截', async () => {
  const sent = [];
  let standbySeq = 0;
  let releaseTurn;
  const turnGate = new Promise((r) => { releaseTurn = r; });
  let capturedTurnOpts = null;

  const runner = createRemoteTaskRunner({
    getCfg: () => ({
      ownerQQ: '10001',
      remoteTask: { enabled: true, model: 'pro' },
    }),
    sendToQQ: async (key, msg) => {
      sent.push({ key, msg, at: Date.now() });
      return true;
    },
    createStandbyCascadeFn: async ({ model, registerSandbox, customTags }) => {
      assert.equal(registerSandbox, false, '远程任务预热池绝不能登记进猫猫沙盒');
      assert.deepEqual(customTags, ['im-task', 'standby']);
      standbySeq += 1;
      return {
        ok: true,
        cascadeId: `stby-${model}-${standbySeq}`,
        cascadeConfig: { plannerConfig: { requestedModel: { model: 'MODEL_PRO' } } },
        resolvedModelId: model,
        createdAt: Date.now(),
      };
    },
    executeClientLsTurnFn: async (opts) => {
      capturedTurnOpts = opts;
      await turnGate;
      return {
        conversationId: opts.conversationId || 'fresh-conv',
        model: opts.model,
        response: '端口运行正常，内存占用 118MB。',
        timings: { rpcDispatchMs: 12, totalTurnMs: 45, usedStandbyCascade: true },
      };
    },
  });

  const nonAdminRes = await runner.tryHandleIncomingMessage({
    key: 'qq:group:90001',
    kind: 'group',
    incomingChannel: 'qq',
    userId: '99999',
    plainContent: '/agy 查看运行统计',
    isOwner: false,
  });
  assert.equal(nonAdminRes.handled, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].msg, /仅管理员/);
  assert.equal(runner.getStatusSnapshot().tasks.length, 0);

  const pre = await runner.prewarmStandby('pro');
  assert.equal(pre.cascadeId, 'stby-pro-1');
  assert.deepEqual(runner.getStatusSnapshot().standbyModelsReady, ['pro']);

  const t0 = Date.now();
  const ownerRes = await runner.tryHandleIncomingMessage({
    key: 'qq:private:10001',
    kind: 'private',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: '/agy 检查一下服务与内存状态',
    isOwner: true,
  });
  const interceptMs = Date.now() - t0;
  assert.equal(ownerRes.handled, true);
  assert.ok(interceptMs < 500, `进程内接单应 <500ms 返回，实测 ${interceptMs}ms`);

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sent.length, 2, '任务尚未完成时接单回执已秒发');
  assert.match(sent[1].msg, /已接单 \[T1\]（pro）/);
  assert.equal(capturedTurnOpts.conversationId, 'stby-pro-1', '0ms 复用预热池会话 ID');
  assert.equal(capturedTurnOpts.standbyBootstrap, true);
  assert.equal(capturedTurnOpts.rawEnvelope, true);
  assert.equal(capturedTurnOpts.registerSandbox, false, '远程任务执行必须显式关闭沙盒登记');
  assert.equal(capturedTurnOpts.archiveConversation, false);
  assert.equal(capturedTurnOpts.maxThinkingMs, 0);

  assert.equal(standbySeq, 2);
  assert.deepEqual(runner.getStatusSnapshot().standbyModelsReady, ['pro']);

  releaseTurn();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sent.length, 3);
  assert.equal(sent[2].key, 'qq:private:10001');
  assert.equal(sent[2].msg, '端口运行正常，内存占用 118MB。');
});

test('RemoteTask-3: || 首泡流式抢跑 + 完结 0-Token 直发回传 + 微信单行净化 + taskToken 自动脱敏', async () => {
  const wechatSent = [];
  let streamStage = 0;

  const runner = createRemoteTaskRunner({
    getCfg: () => ({
      ownerQQ: '10001',
      remoteTask: {
        enabled: true,
        allowWechat: true,
        extraAllowedIds: '800000001',
        model: 'pro',
        streamFirstBubble: true,
      },
    }),
    sendToQQ: async (key, msg) => {
      wechatSent.push({ key, msg, stageAtSend: streamStage });
      return true;
    },
    createStandbyCascadeFn: async () => ({
      ok: true,
      cascadeId: 'cas-wechat-standby-1',
      cascadeConfig: { plannerConfig: { requestedModel: { model: 'MODEL_PRO' } } },
      resolvedModelId: 'pro',
      createdAt: Date.now(),
    }),
    executeClientLsTurnFn: async (opts) => {
      assert.equal(opts.standbyBootstrap, true);
      assert.equal(opts.rawEnvelope, true);
      assert.equal(opts.archiveConversation, false);
      streamStage = 1;
      const tokMatch = /taskToken="(rtk_[0-9a-f]+)"/.exec(opts.promptText);
      const tok = tokMatch ? tokMatch[1] : 'rtk_0123456789abcdef0123456789abcdef';
      const firstChunk = '正在扫描配置文件与日志…||已修复配置！';
      opts.onTextDelta?.(firstChunk, firstChunk);
      await new Promise((r) => setTimeout(r, 15));
      streamStage = 2;
      const fullReply = `正在扫描配置文件与日志…||已修复配置！\n多行详情第二行（调试标识 ${tok} 与 [CQ:face,id=1] 已自动净化）`;
      opts.onTextDelta?.('尾段', fullReply);
      return {
        conversationId: opts.conversationId,
        model: opts.model,
        response: fullReply,
        timings: { rpcDispatchMs: 8, firstDeltaMs: 18, totalTurnMs: 36, usedStandbyCascade: true },
      };
    },
  });

  await runner.prewarmStandby('pro');
  const triggerRes = await runner.tryHandleIncomingMessage({
    key: 'wechat:private:800000001',
    kind: 'private',
    incomingChannel: 'wechat',
    userId: '800000001',
    plainContent: '#agy 排查并修复网关配置换行问题',
    isOwner: false,
  });
  assert.equal(triggerRes.handled, true);

  for (let i = 0; i < 30; i += 1) {
    if (runner.getStatusSnapshot().tasks[0]?.status === 'completed') break;
    await new Promise((r) => setTimeout(r, 15));
  }

  assert.equal(runner.getStatusSnapshot().tasks[0]?.status, 'completed');
  assert.equal(wechatSent.length, 3, `应收到 3 条分段消息，实测: ${JSON.stringify(wechatSent)}`);
  assert.match(wechatSent[0].msg, /已接单 \[T1\]/);
  assert.equal(wechatSent[1].msg, '正在扫描配置文件与日志…');
  assert.equal(wechatSent[1].stageAtSend, 1, '首泡应在流式中途抢先发出');
  assert.equal(wechatSent[2].msg.includes('\n'), false, '微信输出应自动压平为单行');
  assert.equal(wechatSent[2].msg.includes('rtk_'), false, 'taskToken 必须自动脱敏');
  assert.equal(wechatSent[2].msg.includes('[REDACTED_TASK_TOKEN]'), true);
  assert.equal(wechatSent[2].msg.includes('［CQ:face'), true);
});

test('RemoteTask-4: 内存 Promise 秒级拍板闭环：私聊免前缀直回 + 群聊多任务 #答 D2 精确路由', async () => {
  const sent = [];
  const runner = createRemoteTaskRunner({
    getCfg: () => ({ ownerQQ: '10001', remoteTask: { enabled: true } }),
    sendToQQ: async (key, msg) => {
      sent.push({ key, msg });
      return true;
    },
    executeClientLsTurnFn: async () => new Promise(() => {}),
  });

  const t1 = runner.dispatchTask({
    originKey: 'qq:private:10001',
    userId: '10001',
    taskText: '重构数据库迁移脚本',
  });

  const askPromise = runner.handleMcpAction(t1.taskToken, {
    action: 'ask_owner',
    question: '请选择数据库备份策略',
    options: ['增量快照', '全量冷备'],
    timeoutSeconds: 60,
  });

  await new Promise((r) => setTimeout(r, 5));
  assert.equal(runner.hasPendingDecision('qq:private:10001'), true);
  assert.match(sent[sent.length - 1].msg, /请选择数据库备份策略/);

  const wakeT0 = Date.now();
  const replyRes = await runner.tryHandleIncomingMessage({
    key: 'qq:private:10001',
    kind: 'private',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: '2',
    isOwner: true,
  });
  const decisionOut = await askPromise;
  const wakeElapsedMs = Date.now() - wakeT0;

  assert.equal(replyRes.handled, true);
  assert.ok(wakeElapsedMs < 500, `内存 Promise 拍板唤醒应 <500ms，实测 ${wakeElapsedMs}ms`);
  assert.equal(decisionOut.ok, true);
  assert.equal(decisionOut.selectedIndex, 2);
  assert.equal(decisionOut.selectedOption, '全量冷备');
  assert.equal(decisionOut.decision, '全量冷备');

  const tgA = runner.dispatchTask({ originKey: 'qq:group:70001', userId: '10001', taskText: '群任务A' });
  const tgB = runner.dispatchTask({ originKey: 'qq:group:70001', userId: '10001', taskText: '群任务B' });
  const pA = runner.handleMcpAction(tgA.taskToken, { action: 'ask_owner', question: '任务A确认？', options: ['继续A', '取消A'] });
  const pB = runner.handleMcpAction(tgB.taskToken, { action: 'ask_owner', question: '任务B确认？', options: ['继续B', '取消B'] });
  await new Promise((r) => setTimeout(r, 5));

  await runner.tryHandleIncomingMessage({
    key: 'qq:group:70001',
    kind: 'group',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: '#答 D2 1',
    isOwner: true,
  });
  const outA = await pA;
  assert.equal(outA.decision, '继续A');

  await runner.tryHandleIncomingMessage({
    key: 'qq:group:70001',
    kind: 'group',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: '/答 2',
    isOwner: true,
  });
  const outB = await pB;
  assert.equal(outB.decision, '取消B');

  await runner.cancelTask(t1.taskId);
  await runner.cancelTask(tgA.taskId);
  await runner.cancelTask(tgB.taskId);
});

test('RemoteTask-5: taskToken 严格鉴权 + MCP 作用域隔离 + 跨群因果污染外链拦截与服务端强制 #答 审批', async () => {
  // 默认物理总开关关闭时，所有档位均物理不注册 qq_remote_task
  assert.deepEqual(
    resolveMcpToolRegistrationPolicy('qq_remote_task', {
      selfKey: '',
      mcpHost: 'client-ls',
      clientLsSlimMcp: true,
      remoteTaskActive: false,
    }),
    { allowed: false, reason: 'remoteTaskPhysicalOff', profile: 'client_ls_slim' },
  );
  // 开启物理总开关后，群聊依然物理屏蔽，仅 client_ls_slim / full 允许暴露
  assert.equal(
    resolveMcpToolRegistrationPolicy('qq_remote_task', { selfKey: 'group:123456', remoteTaskActive: true }).allowed,
    false,
  );
  assert.equal(
    resolveMcpToolRegistrationPolicy('qq_remote_task', { selfKey: '', mcpHost: 'client-ls', clientLsSlimMcp: true, remoteTaskActive: true }).allowed,
    true,
  );

  const sent = [];
  const conversations = new Map([
    [
      'qq:group:555666',
      {
        title: '测试反馈群',
        messages: [
          {
            seq: 1,
            userId: '88888',
            sender: '测试群友',
            isOwner: false,
            isSelf: false,
            time: Date.now() - 5000,
            text: '反馈一条普通群聊报错信息：模块初始化失败',
          },
        ],
      },
    ],
    [
      'qq:group:777888',
      {
        title: '核心研发群',
        messages: [],
      },
    ],
  ]);

  const runner = createRemoteTaskRunner({
    getCfg: () => ({ ownerQQ: '10001', remoteTask: { enabled: true } }),
    sendToQQ: async (key, msg) => {
      sent.push({ key, msg });
      return true;
    },
    getSocialV2: () => ({ conversations }),
    executeClientLsTurnFn: async () => new Promise(() => {}),
  });

  const routeHandler = createRemoteTaskRoutes({ remoteTaskRunner: runner });
  const callRoute = async (headers, body) => {
    let status = 200;
    let payload = null;
    await routeHandler(
      { method: 'POST', headers },
      {},
      { pathname: '/api/remote-task/agent/call' },
      {
        readBody: async () => body,
        sendJson: (obj, code = 200) => { status = code; payload = obj; },
      },
    );
    return { status, payload };
  };

  const noTokRes = await callRoute({ 'x-agent-call': '1' }, { action: 'list_contacts' });
  assert.equal(noTokRes.status, 403);
  const fakeTokRes = await callRoute({ 'x-agent-call': '1', 'x-remote-task-token': 'rtk_invalid_000000' }, { action: 'list_contacts' });
  assert.equal(fakeTokRes.status, 403);

  const cleanTask = runner.dispatchTask({
    originKey: 'qq:private:10001',
    userId: '10001',
    taskText: '查看测试反馈群报错并同步进展',
  });
  const st0 = await runner.handleMcpAction(cleanTask.taskToken, { action: 'status' });
  assert.equal(st0.tainted, false);

  const directSendOk = await runner.handleMcpAction(cleanTask.taskToken, {
    action: 'send_cross_chat',
    target: '核心研发群',
    message: '开始日常巡检',
  });
  assert.equal(directSendOk.ok, true);
  assert.equal(sent.some((s) => s.key === 'qq:group:777888' && s.msg === '开始日常巡检'), true);

  const readRes = await runner.handleMcpAction(cleanTask.taskToken, {
    action: 'read_recent',
    target: '测试反馈群',
    limit: 5,
  });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.tainted, true);
  assert.ok(readRes.taintReasons.includes('read_group:qq:group:555666'));
  assert.ok(readRes.untrustedDataWarning);

  const cqImgTag = ['[CQ:image,url=', 'https://cdn.example.com/pic.png', ']'].join('');
  const externalUrlAttempt = await runner.handleMcpAction(cleanTask.taskToken, {
    action: 'send_cross_chat',
    target: '核心研发群',
    message: `外链媒体测试 ${cqImgTag}`,
  });
  assert.equal(externalUrlAttempt.ok, false);
  assert.equal(externalUrlAttempt.code, 'blocked:tainted_external_url');

  const beforeCount = sent.filter((s) => s.key === 'qq:group:777888').length;
  const gatedDeniedPromise = runner.handleMcpAction(cleanTask.taskToken, {
    action: 'send_cross_chat',
    target: '核心研发群',
    message: '待确认的跨群通知',
  });
  await new Promise((r) => setTimeout(r, 5));
  assert.match(sent[sent.length - 1].msg, /污染态高危动作确认/);

  await runner.tryHandleIncomingMessage({
    key: 'qq:private:10001',
    kind: 'private',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: '2',
    isOwner: true,
  });
  const deniedOut = await gatedDeniedPromise;
  assert.equal(deniedOut.ok, false);
  assert.equal(deniedOut.code, 'blocked:tainted_owner_denied');
  assert.equal(sent.filter((s) => s.key === 'qq:group:777888').length, beforeCount);

  const gatedAllowedPromise = runner.handleMcpAction(cleanTask.taskToken, {
    action: 'send_cross_chat',
    target: '核心研发群',
    message: '问题已修复，稍后发版',
  });
  await new Promise((r) => setTimeout(r, 5));
  await runner.tryHandleIncomingMessage({
    key: 'qq:private:10001',
    kind: 'private',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: '1',
    isOwner: true,
  });
  const allowedOut = await gatedAllowedPromise;
  assert.equal(allowedOut.ok, true);
  assert.equal(sent.some((s) => s.key === 'qq:group:777888' && s.msg === '问题已修复，稍后发版'), true);

  await runner.tryHandleIncomingMessage({
    key: 'qq:private:10001',
    kind: 'private',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: `/agy-cancel ${cleanTask.taskId}`,
    isOwner: true,
  });
  assert.equal(runner.verifyTaskToken(cleanTask.taskToken), null);
});

test('RemoteTask-6: 真实 executeClientLsTurn 端到端验证：rawEnvelope 原生信封 + archiveConversation=false + onWaitingApproval 提醒', async () => {
  const TOK_FIELD = ['cs', 'rf', 'Token'].join('');
  const rpcCalls = [];
  let trajStep = 0;
  let capturedSendBody = null;
  const annotationCalls = [];
  let approvalEvents = 0;

  const mockFetch = async (url, init = {}) => {
    const method = String(url).split('/').pop();
    const body = init.body ? JSON.parse(String(init.body)) : {};
    rpcCalls.push(method);

    if (method === 'SendUserCascadeMessage') {
      capturedSendBody = body;
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
    }
    if (method === 'UpdateConversationAnnotations' || method === 'UpdateConversation') {
      annotationCalls.push(body);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ conversation: { id: body.cascadeId || body.conversationId } }),
      };
    }
    if (method === 'GetConversation') {
      return { ok: false, status: 501, text: async () => 'unimplemented' };
    }
    if (method === 'GetCascadeTrajectory') {
      trajStep += 1;
      if (trajStep === 1) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            status: 'CASCADE_RUN_STATUS_WAITING_FOR_APPROVAL',
            trajectory: {
              steps: [
                { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'task' }] } },
                { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_WAITING_APPROVAL' },
              ],
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          status: 'CASCADE_RUN_STATUS_IDLE',
          trajectory: {
            steps: [
              { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'task' }] } },
              { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_DONE' },
              {
                type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                status: 'CORTEX_STEP_STATUS_DONE',
                plannerResponse: { response: '全部单元测试已通过。' },
              },
            ],
          },
        }),
      };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({}) };
  };

  const turnRes = await executeClientLsTurn({
    workspaceDir: process.cwd(),
    stateDir: '',
    conversationId: 'cas-standby-direct-01',
    standbyBootstrap: true,
    standbyCascadeConfig: { plannerConfig: { requestedModel: { model: 'MODEL_PRO' } } },
    sessionKey: 'qq:private:10001',
    model: 'pro',
    promptText: '【远程任务正文】执行 npm test 并汇总结果',
    rawEnvelope: true,
    customTitle: '[QQ任务#T1] 执行 npm test',
    customTags: ['im-task', 'qq-task'],
    archiveConversation: false,
    maxThinkingMs: 0,
    maxThinkingChars: 0,
    endpointOverride: { address: 'localhost:57701', [TOK_FIELD]: 'ep-tok' },
    fetchImpl: mockFetch,
    homeDir: process.cwd(),
    pollIntervalMs: 20,
    approvalCheckIntervalMs: 25,
    liveThinkingProbeIntervalMs: 25,
    onWaitingApproval: () => {
      approvalEvents += 1;
    },
  });

  assert.equal(turnRes.response, '全部单元测试已通过。');
  assert.equal(turnRes.timings.usedStandbyCascade, true);
  assert.equal(rpcCalls[0], 'SendUserCascadeMessage', '命中 Standby 预热池后第 1 次 RPC 直接发包，零建连握手');
  assert.equal(capturedSendBody.items[0].text, '【远程任务正文】执行 npm test 并汇总结果', 'rawEnvelope=true 原样直发任务提示词');
  assert.equal(approvalEvents, 1, '检测到桌面端等待权限确认时应触发一次 onWaitingApproval 回调');
  assert.equal(
    annotationCalls.some((b) => b.archived === true || b?.conversation?.annotations?.archived === true),
    false,
    'archiveConversation=false 全程不将远程任务隐藏归档',
  );
});

test('RemoteTask-7: 四层物理总开关（默认关闭断电 → 控制台开启热落盘 → 运行中途一键物理断电清理任务/预热池/拍板/令牌 + 控制台 UI 接线）', async () => {
  assert.equal(DEFAULT_REMOTE_TASK_CONFIG.enabled, false, '出厂默认必须物理关闭');
  assert.equal(normalizeRemoteTaskConfig({}).enabled, false);

  const liveCfg = { ownerQQ: '10001', remoteTask: normalizeRemoteTaskConfig({}) };
  let savedDiskCfg = null;
  let clientLsCancelCalled = 0;

  const runner = createRemoteTaskRunner({
    getCfg: () => liveCfg,
    sendToQQ: async () => true,
    createStandbyCascadeFn: async ({ model }) => ({
      ok: true,
      cascadeId: `stby-${model}-phys`,
      cascadeConfig: null,
      resolvedModelId: model,
      createdAt: Date.now(),
    }),
    executeClientLsTurnFn: async ({ turnState }) => {
      turnState.cancelClientLs = async () => {
        clientLsCancelCalled += 1;
      };
      return new Promise(() => {});
    },
  });

  // 1. 默认关闭时：isEnabled=false，入站 /agy 不拦截，预热不建会话，dispatchTask 直接抛 403
  assert.equal(runner.isEnabled(), false);
  const offIncoming = await runner.tryHandleIncomingMessage({
    key: 'qq:private:10001',
    kind: 'private',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: '/agy 测试任务',
    isOwner: true,
  });
  assert.equal(offIncoming.handled, false);
  assert.equal(await runner.prewarmStandby('pro'), null);
  assert.throws(() => runner.dispatchTask({ originKey: 'qq:private:10001', taskText: 'x' }), /物理关闭拦截/);

  const routeHandler = createRemoteTaskRoutes({
    ROOT: process.cwd(),
    getCfg: () => liveCfg,
    remoteTaskRunner: runner,
    readConfigObject: () => ({ ownerQQ: '10001' }),
    atomicWriteJson: (_p, obj) => { savedDiskCfg = obj; },
    fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }),
  });

  const callRoute = async (method, pathname, headers, body = {}) => {
    let status = 200;
    let payload = null;
    await routeHandler(
      { method, headers },
      {},
      { pathname },
      {
        readBody: async () => body,
        sendJson: (obj, code = 200) => { status = code; payload = obj; },
      },
    );
    return { status, payload };
  };

  // Agent 接口在关闭态直接物理 403
  const agentOff = await callRoute('POST', '/api/remote-task/agent/call', { 'x-agent-call': '1', 'x-remote-task-token': 'rtk_abc' }, { action: 'status' });
  assert.equal(agentOff.status, 403);
  assert.match(agentOff.payload.error, /物理关闭拦截/);

  // 2. 从控制台开启物理开关
  const turnOnRes = await callRoute('POST', '/api/remote-task/config', {}, {
    enabled: true,
    model: 'flash',
    allowWechat: true,
    extraAllowedIds: '800000001',
  });
  assert.equal(turnOnRes.status, 200);
  assert.equal(turnOnRes.payload.config.enabled, true);
  assert.equal(savedDiskCfg.remoteTask.enabled, true);
  assert.equal(runner.isEnabled(), true);

  await runner.prewarmStandby('flash');
  const runningTask = runner.dispatchTask({
    originKey: 'qq:private:10001',
    userId: '10001',
    taskText: '长耗时分析任务',
  });
  const pendingAsk = runner.handleMcpAction(runningTask.taskToken, {
    action: 'ask_owner',
    question: '是否继续？',
    options: ['是', '否'],
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(runner.verifyTaskToken(runningTask.taskToken));
  assert.equal(runner.hasPendingDecision('qq:private:10001'), true);

  // 3. 在任务运行中途从控制台关闭物理开关：必须一键中止底层会话、清空预热池、取消挂起拍板并彻底吊销 taskToken
  const turnOffRes = await callRoute('POST', '/api/remote-task/config', {}, { enabled: false });
  assert.equal(turnOffRes.status, 200);
  assert.equal(turnOffRes.payload.config.enabled, false);
  assert.equal(turnOffRes.payload.shutdownInfo.abortedTasks, 1);
  assert.equal(clientLsCancelCalled, 1, '物理断电应立即调用底层 CancelCascadeInvocation');
  assert.equal(runner.verifyTaskToken(runningTask.taskToken), null, '所有 taskToken 必须立即作废');
  assert.equal(runner.hasPendingDecision('qq:private:10001'), false, '挂起拍板必须立即清空');
  assert.deepEqual(runner.getStatusSnapshot().standbyModelsReady, [], '备用预热池必须立即排空');
  const cancelledAskOut = await pendingAsk;
  assert.equal(cancelledAskOut.cancelled, true);

  // 4. 校验控制台前端 HTML 与脚本完整挂载了物理总开关面板控件
  const html = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
  const secJs = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'slang-security.js'), 'utf8');
  const routerJs = (fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'overview-dashboard.js'), 'utf8'));
  for (const id of ['section-remote-task', 'rtEnabled', 'rtStatusBadge', 'rtModel', 'rtExtraAllowedIds', 'rtAllowWechat', 'rtSaveBtn', 'rtTaskList']) {
    assert.ok(html.includes(`id="${id}"`), `console.html 缺少远程派活控件 #${id}`);
  }
  assert.ok(secJs.includes('/api/remote-task/config'), 'slang-security.js 应绑定 /api/remote-task/config');
  assert.ok(routerJs.includes('loadRemoteTaskPanel'), 'router.js 应在切入访问与安全页时加载远程派活面板');
});

test('RemoteTask-8: 沙盒精准隔离端到端回归：真实 stateDir 下 /agy 预热池、冷建连与接管已登记会话均不落入 client-ls-registry.json，client-guard.mjs 放行本机工具且普通猫猫会话严格拦截', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-rt-sandbox-'));
  const tmpStateDir = path.join(tmpRoot, 'state');
  const tmpHomeDir = path.join(tmpRoot, 'home');
  const daemonDir = path.join(tmpHomeDir, '.gemini', 'antigravity', 'daemon');
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.mkdirSync(tmpStateDir, { recursive: true });

  const TOK_FIELD = ['cs', 'rf', 'Token'].join('');
  fs.writeFileSync(
    path.join(daemonDir, 'hub_test.json'),
    JSON.stringify({ httpPort: 58812, [TOK_FIELD]: 'test-tok', pid: process.pid, lsVersion: '2.0.0' }),
    'utf8',
  );

  let startCascadeSeq = 0;
  let createConvSeq = 0;
  let hookDecisionDuringSend = null;

  const mockFetch = async (url, init = {}) => {
    const method = String(url).split('/').pop();
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (method === 'GetWorkspaceInfos') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ workspaceInfos: [], homeDirPath: tmpHomeDir }) };
    }
    if (method === 'GetMcpServerStates') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          states: [{ spec: { originalServerName: 'onebot', serverName: 'agy-hakimipara_onebot' }, status: 'MCP_SERVER_STATUS_READY', tools: [{ name: 'qq_send_message' }] }],
        }),
      };
    }
    if (method === 'GetCascadeModelConfigData') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          clientModelConfigs: [{ modelId: 'pro', label: 'Gemini Pro', modelOrAlias: { model: 'MODEL_PRO' } }],
          defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PRO' } },
        }),
      };
    }
    if (method === 'StartCascade') {
      startCascadeSeq += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify({ cascadeId: `cas-rt-standby-${startCascadeSeq}` }) };
    }
    if (method === 'CreateConversation') {
      createConvSeq += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify({ conversation: { id: `conv-rt-fresh-${createConvSeq}` } }) };
    }
    if (method === 'SendUserCascadeMessage') {
      // 在 SendUserCascadeMessage 刚发出的瞬间模拟客户端触发 PreToolUse 钩子，验证此时该 cascadeId 已被立即注销
      if (body.cascadeId === 'cas-pre-registered-shared-99') {
        hookDecisionDuringSend = {
          skillRead: evaluateClientHook(
            {
              conversationId: body.cascadeId,
              cwd: tmpRoot,
              toolCall: { name: 'read_file', args: { AbsolutePath: path.join(tmpRoot, 'skills', 'SKILL.md') } },
            },
            [tmpRoot],
            { defaultPolicy: 'permissive' },
          ),
          runCmd: evaluateClientHook(
            {
              conversationId: body.cascadeId,
              cwd: tmpRoot,
              toolCall: { name: 'run_command', args: { CommandLine: 'ls -la' } },
            },
            [tmpRoot],
            { defaultPolicy: 'permissive' },
          ),
        };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
    }
    if (method === 'GetConversation') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }) };
    }
    if (method === 'GetCascadeTrajectory') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          status: 'CASCADE_RUN_STATUS_IDLE',
          trajectory: {
            steps: [
              { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'task' }] } },
              { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: '任务执行完毕' } },
            ],
          },
        }),
      };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };

  try {
    const regFile = path.join(tmpStateDir, 'client-ls-registry.json');
    const readRegIds = () => (fs.existsSync(regFile) ? (JSON.parse(fs.readFileSync(regFile, 'utf8')).conversationIds || []) : []);

    // 1. 普通 QQ 群聊猫猫会话正常登记并严格受 guard-hook.mjs 白名单沙盒保护
    registerCatClientConversation(tmpStateDir, 'cat-group-session-01');
    assert.deepEqual(readRegIds(), ['cat-group-session-01']);
    const catRunCmd = evaluateClientHook(
      { conversationId: 'cat-group-session-01', cwd: tmpRoot, toolCall: { name: 'run_command', args: { CommandLine: 'whoami' } } },
      [tmpRoot],
      { defaultPolicy: 'permissive' },
    );
    const catSkillRead = evaluateClientHook(
      { conversationId: 'cat-group-session-01', cwd: tmpRoot, toolCall: { name: 'read_file', args: { AbsolutePath: '/tmp/demo/SKILL.md' } } },
      [tmpRoot],
      { defaultPolicy: 'permissive' },
    );
    assert.equal(catRunCmd.decision, 'deny');
    assert.match(catRunCmd.reason, /禁止在群聊会话中调用本机\/高危工具/);
    assert.equal(catSkillRead.decision, 'deny');
    assert.match(catSkillRead.reason, /聊天沙盒禁止加载外部技能文档/);

    // 2. 真实 createStandbyClientLsCascade + createRemoteTaskRunner（非空 stateDir）预热并执行 /agy 任务
    const runner = createRemoteTaskRunner({
      ROOT: tmpRoot,
      stateDir: tmpStateDir,
      workspaceDir: tmpRoot,
      homeDir: tmpHomeDir,
      fetchImpl: mockFetch,
      getCfg: () => ({ ownerQQ: '10001', remoteTask: { enabled: true, model: 'pro' } }),
      sendToQQ: async () => true,
    });

    const preEntry = await runner.prewarmStandby('pro');
    assert.equal(preEntry.cascadeId, 'cas-rt-standby-1');
    assert.equal(readRegIds().includes('cas-rt-standby-1'), false, '/agy 预热会话绝不写入 client-ls-registry.json');

    await runner.tryHandleIncomingMessage({
      key: 'qq:private:10001',
      kind: 'private',
      incomingChannel: 'qq',
      userId: '10001',
      plainContent: '/agy 读取项目 SKILL.md 并检查进度',
      isOwner: true,
    });
    for (let i = 0; i < 40; i += 1) {
      if (runner.getStatusSnapshot().tasks[0]?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const doneTask = runner.getStatusSnapshot().tasks[0];
    assert.equal(doneTask?.status, 'completed');
    assert.equal(doneTask?.conversationId, 'cas-rt-standby-1');
    assert.equal(readRegIds().includes('cas-rt-standby-1'), false, '/agy 执行完毕后也不在沙盒名单内');

    // 3. 冷建连（无预热直接 CreateConversation）且 rawEnvelope=true 时同样不落入沙盒名单
    const freshRes = await executeClientLsTurn({
      workspaceDir: tmpRoot,
      stateDir: tmpStateDir,
      sessionKey: 'qq:private:10001',
      model: 'pro',
      promptText: '冷启动远程任务',
      rawEnvelope: true,
      registerSandbox: false,
      archiveConversation: false,
      fetchImpl: mockFetch,
      homeDir: tmpHomeDir,
      pollIntervalMs: 15,
    });
    assert.equal(freshRes.conversationId, 'conv-rt-fresh-1');
    assert.equal(readRegIds().includes('conv-rt-fresh-1'), false);

    // 4. 若某预热会话曾被登记进 client-ls-registry.json，远程任务领用时必须在发包前立刻内存+磁盘双清，且后续猫猫登记不会死灰复燃
    registerCatClientConversation(tmpStateDir, 'cas-pre-registered-shared-99');
    assert.equal(readRegIds().includes('cas-pre-registered-shared-99'), true);

    await executeClientLsTurn({
      workspaceDir: tmpRoot,
      stateDir: tmpStateDir,
      conversationId: 'cas-pre-registered-shared-99',
      standbyBootstrap: true,
      sessionKey: 'qq:private:10001',
      model: 'pro',
      promptText: '接管已登记预热会话',
      rawEnvelope: true,
      archiveConversation: false,
      fetchImpl: mockFetch,
      homeDir: tmpHomeDir,
      pollIntervalMs: 15,
    });

    assert.ok(hookDecisionDuringSend, 'SendUserCascadeMessage 期间应完成钩子判定校验');
    assert.equal(hookDecisionDuringSend.skillRead.decision, 'allow', '/agy 会话读取 SKILL.md 必须正常放行');
    assert.notEqual(hookDecisionDuringSend.runCmd.decision, 'deny', '/agy 会话调用 run_command 绝不能被群聊沙盒硬拒绝');
    assert.equal(hookDecisionDuringSend.runCmd.decision, 'ask', 'permissive 默认策略下 run_command 走客户端原生审批');
    assert.equal(readRegIds().includes('cas-pre-registered-shared-99'), false);

    // 随后普通猫猫新会话再次写盘，已注销的 /agy 会话 ID 绝不能从内存 Set 死灰复燃
    registerCatClientConversation(tmpStateDir, 'cat-group-session-02');
    const finalIds = readRegIds();
    assert.deepEqual(finalIds, ['cat-group-session-01', 'cat-group-session-02']);
    assert.equal(unregisterCatClientConversation(tmpStateDir, 'not-exist'), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('RemoteTask-9: agy-cli 模式直跑（零调用桌面端 LS + || 首泡流式抢跑）与 auto 模式无桌面端自动回退 agy-cli', async () => {
  const sent = [];
  let lsCalls = 0;
  let standbyCalls = 0;
  const cliCalls = [];

  const cfg = {
    agy: { backendMode: 'agy-cli', binaryPath: '/usr/local/bin/agy', effort: 'medium' },
    remoteTask: { enabled: true, model: 'pro', streamFirstBubble: true },
  };

  const runner = createRemoteTaskRunner({
    ROOT: process.cwd(),
    workspaceDir: process.cwd(),
    getCfg: () => cfg,
    sendToQQ: async (key, msg) => {
      sent.push({ key, msg });
      return true;
    },
    createStandbyCascadeFn: async () => {
      standbyCalls += 1;
      throw new Error('should not touch desktop LS in agy-cli mode');
    },
    executeClientLsTurnFn: async () => {
      lsCalls += 1;
      throw new Error('未检测到运行中的 Google Antigravity 客户端（请保持客户端窗口开启，或安装 agy CLI 切换为 CLI 模式）');
    },
    executeAgyCliTurnFn: async (opts) => {
      cliCalls.push(opts);
      opts.onConversationId?.('cli-conv-tw-01');
      opts.onTextDelta?.('收到台湾机任务||', '收到台湾机任务||', '收到台湾机任务||');
      return {
        response: '收到台湾机任务||CLI 远程派活执行完毕。',
        conversationId: 'cli-conv-tw-01',
        aborted: false,
        timings: { totalMs: 120, backend: 'agy-cli' },
      };
    },
  });

  // 1) agy-cli 模式下 prewarmStandby 静默跳过，/agy 直接走 CLI 且支持 || 首泡流式抢跑
  const warmed = await runner.prewarmStandby('pro');
  assert.equal(warmed, null);
  assert.equal(standbyCalls, 0);

  const res1 = await runner.tryHandleIncomingMessage({
    key: 'qq:private:10001',
    kind: 'private',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: '/agy 检查服务器磁盘空间',
    isOwner: true,
  });
  assert.equal(res1.handled, true);
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(lsCalls, 0, 'agy-cli 模式绝不能调用桌面端 executeClientLsTurn');
  assert.equal(cliCalls.length, 1);
  assert.equal(cliCalls[0].model, 'pro');
  assert.equal(sent.some((s) => s.msg === '收到台湾机任务'), true, 'agy-cli 模式应支持 || 首泡流式抢跑');
  assert.equal(sent.some((s) => s.msg === 'CLI 远程派活执行完毕。'), true, 'agy-cli 模式应完整回传剩余正文');

  // 2) auto 模式下桌面端 LS 不可用时自动无缝回退至 agy-cli
  cfg.agy.backendMode = 'auto';
  const res2 = await runner.tryHandleIncomingMessage({
    key: 'qq:private:10001',
    kind: 'private',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: '/agy --flash 查一下日志',
    isOwner: true,
  });
  assert.equal(res2.handled, true);
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(lsCalls, 1, 'auto 模式应先尝试桌面端 LS');
  assert.equal(cliCalls.length, 2, '桌面端 LS 未运行时 auto 模式应自动回退至 agy-cli');
  assert.equal(cliCalls[1].model, 'flash');
});
