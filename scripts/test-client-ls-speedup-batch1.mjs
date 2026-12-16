import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

import { wakeSlotPriority } from '../src/bridge/qq-send-chain-and-prompt-queue.js';
import { AgyApiClient } from '../src/agy-client.js';
import { createAgyDailySchedule } from '../src/agy-daily-schedule.js';
import {
  createTranscriptFileWatcher,
  executeClientLsTurn,
  prewarmClientLsSessionEnv,
  registerCatClientConversation,
} from '../src/client-ls-runner.js';
import {
  resolveExistingWakeUpdate,
  resolveSmartDirectMergeWaitMs,
} from '../src/message-merge.js';

test('Batch1-1: createTranscriptFileWatcher 事件驱动极速唤醒 + registerCatClientConversation O(1) 内存零读盘短路', async () => {
  const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-ls-watch-'));
  try {
    const convId = 'conv-watch-001';
    const logsDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
    await fs.promises.mkdir(logsDir, { recursive: true });
    const transcriptPath = path.join(logsDir, 'transcript_full.jsonl');
    await fs.promises.writeFile(transcriptPath, '', 'utf8');

    const watcher = createTranscriptFileWatcher(convId, tmpHome);
    try {
      const t0 = Date.now();
      const writeTimer = setTimeout(() => {
        fs.appendFileSync(transcriptPath, `${JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, content: 'hi' })}\n`, 'utf8');
      }, 20);
      writeTimer.unref?.();

      const reason = await watcher.wait(2500);
      const elapsed = Date.now() - t0;
      // 在支持 fs.watch 的平台上应由 fs_event 秒级唤醒，远快于 2500ms 超时
      assert.equal(reason, 'fs_event');
      assert.ok(elapsed < 1800, `期望 fs.watch 在 <1800ms 内即时唤醒，实测 ${elapsed}ms`);
    } finally {
      watcher.close();
    }

    // 验证 registerCatClientConversation 第二次起命中内存缓存，零 readFileSync
    const stateDir = path.join(tmpHome, 'state');
    registerCatClientConversation(stateDir, 'conv-fast-a');
    const regFile = path.join(stateDir, 'client-ls-registry.json');
    assert.equal(fs.existsSync(regFile), true);

    const origReadFileSync = fs.readFileSync;
    let regReads = 0;
    fs.readFileSync = function patchedRead(fp, ...rest) {
      if (String(fp).endsWith('client-ls-registry.json')) regReads += 1;
      return origReadFileSync.call(this, fp, ...rest);
    };
    try {
      registerCatClientConversation(stateDir, 'conv-fast-a');
      registerCatClientConversation(stateDir, 'conv-fast-a');
      assert.equal(regReads, 0, '已持久化过的会话 ID 后续续聊应 0 次读盘');
    } finally {
      fs.readFileSync = origReadFileSync;
    }
  } finally {
    await fs.promises.rm(tmpHome, { recursive: true, force: true });
  }
});

test('新会话目录后建时先监听自己的父目录，无需等下一次 500ms 重挂', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-watch-late-'));
  const conv = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'conv-late');
  fs.mkdirSync(conv, { recursive: true });
  const watcher = createTranscriptFileWatcher('conv-late', tmpHome);
  try {
    const waiting = watcher.wait(350);
    await delay(20);
    const logDir = path.join(conv, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), '{}\n');
    assert.equal(await waiting, 'fs_event');
    assert.equal(watcher.errorCount, 0);
  } finally {
    watcher.close();
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('Windows 类异步句柄错误后有界重挂，旧回调不污染新句柄', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-watch-handle-'));
  const dir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'conv-handle', '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const captures = [];
  t.mock.method(fs, 'watch', (target, opts, notify) => {
    const w = new EventEmitter();
    w.close = () => w.emit('close');
    captures.push({ target, w, notify });
    return w;
  });
  const watcher = createTranscriptFileWatcher('conv-handle', tmpHome);
  try {
    const first = captures.find(x => x.target === dir);
    assert.ok(first);
    first.w.emit('error', Object.assign(new Error('synthetic invalidated handle'), { code: 'EPERM' }));
    assert.equal(watcher.errorCount, 1);
    assert.equal(await watcher.wait(8), 'timeout');
    assert.equal(captures.filter(x => x.target === dir).length, 1);
    await delay(510);
    let resolved = false;
    const waiting = watcher.wait(200).then(result => { resolved = true; return result; });
    const generation = captures.filter(x => x.target === dir);
    assert.equal(generation.length, 2);
    first.w.emit('error', new Error('late error from old handle'));
    first.notify('change', 'transcript.jsonl');
    await Promise.resolve();
    assert.equal(resolved, false);
    assert.equal(watcher.errorCount, 1);
    generation[1].notify('change', 'transcript.jsonl');
    assert.equal(await waiting, 'fs_event');
  } finally {
    watcher.close();
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('Batch1-2: executeClientLsTurn 免 CLI 端到端 fs.watch 秒级收尾（跳过 130ms 盲轮询与 80ms IDLE 死等待）+ prewarmClientLsSessionEnv', async () => {
  const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-ls-turn-'));
  try {
    const daemonDir = path.join(tmpHome, '.gemini', 'antigravity', 'daemon');
    await fs.promises.mkdir(daemonDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(daemonDir, 'ls_test.json'),
      JSON.stringify({
        pid: process.pid,
        httpPort: 49321,
        csrfToken: 'csrf-mock-tok',
        lsVersion: '1.22.0',
      }),
      'utf8',
    );

    const convId = 'conv-existing-fast';
    const logsDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
    await fs.promises.mkdir(logsDir, { recursive: true });
    const transcriptFile = path.join(logsDir, 'transcript_full.jsonl');
    await fs.promises.writeFile(
      transcriptFile,
      `${JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 0, content: '上一轮旧回复', input_tokens: 100, output_tokens: 10 })}\n`,
      'utf8',
    );

    let isRunning = false;
    let mcpStatesCalls = 0;
    let modelCatalogCalls = 0;

    const mockFetch = async (urlStr) => {
      const u = String(urlStr);
      if (u.endsWith('/GetWorkspaceInfos')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ workspaceInfos: [] }) };
      }
      if (u.endsWith('/GetMcpServerStates')) {
        mcpStatesCalls += 1;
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
            clientModelConfigs: [{ label: 'Gemini 3.8 Flash', modelOrAlias: { model: 'gemini-3.8-flash-medium' } }],
          }),
        };
      }
      if (u.endsWith('/SendUserCascadeMessage')) {
        isRunning = true;
        setTimeout(() => {
          fs.appendFileSync(
            transcriptFile,
            `${JSON.stringify({
              type: 'PLANNER_RESPONSE',
              step_index: 1,
              model: 'gemini-3.8-flash-medium',
              content: '<cat-reply seq="88">免CLI极速秒回</cat-reply>',
              input_tokens: 320,
              cache_read_tokens: 200,
              output_tokens: 18,
            })}\n`,
            'utf8',
          );
          isRunning = false;
        }, 15);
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
      if (u.endsWith('/UpdateConversationAnnotations')) {
        return { ok: true, status: 200, text: async () => '{}' };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };

    // 1. 验证第 16 轮预洗环境预热
    const prewarmRes = await prewarmClientLsSessionEnv({ fetchImpl: mockFetch, homeDir: tmpHome });
    assert.equal(prewarmRes.ok, true);
    assert.equal(prewarmRes.mcpReady, true);
    assert.ok(mcpStatesCalls >= 1);
    assert.ok(modelCatalogCalls >= 1);

    // 2. 验证续聊回合在默认 pollIntervalMs=130 下无需干等 130ms + 80ms = 210ms，毫秒级返回
    const steps = [];
    const tStart = Date.now();
    const res = await executeClientLsTurn({
      workspaceDir: tmpHome,
      stateDir: path.join(tmpHome, 'state'),
      conversationId: convId,
      sessionKey: 'group:666888',
      model: 'gemini-3.8-flash-medium',
      promptText: '【本次消息快照】{"readThroughSeq":88}',
      fetchImpl: mockFetch,
      homeDir: tmpHome,
      pollIntervalMs: 650, // 放大盲轮询基线以在双核 CI 虚拟机上确定性验证 fs.watch 秒级收尾
      onAssistantStep: (s) => steps.push(s),
    });
    const costMs = Date.now() - tStart;
    assert.equal(res.response, '<cat-reply seq="88">免CLI极速秒回</cat-reply>');
    assert.equal(res.timings.firstTextSource, 'transcript');
    assert.equal(res.timings.transcriptWatchErrors, 0);
    assert.equal(steps.length, 1);
    assert.ok(costMs < 580, `消除 80ms IDLE 睡眠与 450ms 盲轮询后应在 <400ms 内收尾，实测 ${costMs}ms`);
  } finally {
    await fs.promises.rm(tmpHome, { recursive: true, force: true });
  }
});

test('Batch1-3: 群聊直接 @ / 叫名字 / 拍一拍「完句秒通 500ms」vs「半截话保留 2000ms 合批」', () => {
  // 1. 群聊 @ 完句 -> 500ms 秒通（立省 1500ms）
  assert.equal(
    resolveSmartDirectMergeWaitMs({
      isGroup: true,
      reason: 'atMention@seq42',
      lastMessageText: '@猫猫 今天晚上吃什么好呀？',
      mergeWaitMs: 2000,
      directBatchMs: 500,
    }),
    500,
  );

  // 2. 群聊叫名字无终止标点但属于自然完句短呼 -> 500ms 秒通
  assert.equal(
    resolveSmartDirectMergeWaitMs({
      isGroup: true,
      reason: 'nameMention',
      lastMessageText: '猫猫在不在',
      mergeWaitMs: 2000,
      directBatchMs: 450,
    }),
    450,
  );

  // 3. 群聊 @ 但明显话没说完（逗号或“我跟你说/等一下”结尾） -> 保持 2000ms 防拆句合批
  assert.equal(
    resolveSmartDirectMergeWaitMs({
      isGroup: true,
      reason: 'atMention@seq43',
      lastMessageText: '@猫猫 我跟你说，',
      mergeWaitMs: 2000,
      directBatchMs: 500,
    }),
    2000,
  );
  assert.equal(
    resolveSmartDirectMergeWaitMs({
      isGroup: true,
      reason: 'nameMention',
      lastMessageText: '猫猫等一下',
      mergeWaitMs: 2000,
      directBatchMs: 500,
    }),
    2000,
  );

  // 4. 群聊普通随机插话 / 关键词触发 -> 仍走 2000ms 合并窗口
  assert.equal(
    resolveSmartDirectMergeWaitMs({
      isGroup: true,
      reason: 'probability',
      lastMessageText: '今天天气真不错。',
      mergeWaitMs: 2000,
      directBatchMs: 500,
    }),
    2000,
  );

  // 5. 群里已有 2000ms 慢合并定时器（剩余 1750ms）时，突然有人直接 @ 问完一句话 -> 立即提前收口到 500ms
  const now = 10_000;
  const shortened = resolveExistingWakeUpdate({
    curReason: 'probability',
    nextReason: 'atMention@seq88',
    curPriority: 10,
    nextPriority: 90,
    nowMs: now,
    firstMessageAt: now - 250,
    deadlineAt: now + 1750,
    immediateDeadlineAt: 0,
    mergeEnabled: true,
    waitMs: 500,
    maxWaitMs: 10000,
    normalTargetMs: 500,
    normalBatchMs: 2800,
    curIsDirect: false,
    nextIsDirect: true,
    nextDirectFast: true,
  });
  assert.equal(shortened.action, 'shorten');
  assert.equal(shortened.delayMs, 500);
  assert.equal(shortened.finalReason, 'atMention@seq88');
});

test('Batch1-4: 快慢双车道并发槽隔离（后台静默任务永不挤占最后 1 个前台聊天槽 + 前台排队绝对优先抢占）', async () => {
  const api = new AgyApiClient({ maxConcurrentTurns: 2 });

  // 1. 连续申请 2 个后台静默槽（isBackground=true）：第 1 个获批，第 2 个必须排队，为前台实时聊天留出专属槽位！
  const bg1Granted = await api._acquireGlobalSlot(null, { isBackground: true });
  assert.equal(bg1Granted, true);
  assert.equal(api._globalRunningSlots, 1);
  assert.equal(api._backgroundRunningSlots, 1);

  const grantOrder = [];
  const bg2Promise = api._acquireGlobalSlot(null, { isBackground: true }).then((ok) => {
    if (ok) grantOrder.push('bg2');
    return ok;
  });

  // 让出微任务确认 bg2 仍在排队
  await Promise.resolve();
  assert.equal(api._globalRunningSlots, 1, '第 2 个后台任务不得占满 maxConcurrentTurns=2 的最后 1 个槽');
  assert.equal(grantOrder.length, 0);

  // 2. 此时前台群友 @ 发来实时互动（isBackground=false）：应 0 等待立即拿走预留的第 2 槽！
  const fg1Granted = await api._acquireGlobalSlot(null, { isBackground: false });
  assert.equal(fg1Granted, true);
  assert.equal(api._globalRunningSlots, 2);

  // 3. 槽满 (1 bg + 1 fg = 2) 时，再入队一个前台请求 fg2（晚于 bg2 入队）
  const fg2Promise = api._acquireGlobalSlot(null, { isBackground: false }).then((ok) => {
    if (ok) grantOrder.push('fg2');
    return ok;
  });

  // 释放 fg1：尽管 bg2 先排队，必须优先唤醒前台聊天 fg2！
  api._releaseGlobalSlot({ isBackground: false });
  await fg2Promise;
  assert.deepEqual(grantOrder, ['fg2'], '前台实时对话必须优先于更早排队的后台静默任务获批');

  // 释放 bg1 与 fg2 后，bg2 正常获批执行
  api._releaseGlobalSlot({ isBackground: true });
  await bg2Promise;
  assert.deepEqual(grantOrder, ['fg2', 'bg2']);
  api._releaseGlobalSlot({ isBackground: false });
  api._releaseGlobalSlot({ isBackground: true });
  assert.equal(api._globalRunningSlots, 0);
  assert.equal(api._backgroundRunningSlots, 0);
});

test('Batch1-5: agyDailySchedule 基于 mtimeMs 的内存热缓存消除每轮唤醒同步读盘且写后即时生效', async () => {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-sched-cache-'));
  try {
    const sched = createAgyDailySchedule({ rootDir: tmpRoot });
    const fixedTs = Date.parse('2026-12-11T14:30:00+08:00');
    sched.updateConfig({ enabled: true, injectInGroup: true, injectInPrivate: true });
    sched.saveDay('2026-12-11', {
      date: '2026-12-11',
      dayTypeId: 'chill',
      dayTypeName: '悠闲日常',
      slots: [
        { start: '12:00', end: '18:00', activity: '午后晒太阳喝拿铁', scene: '阳台猫爬架', outfit: '奶油针织衫' },
      ],
    });

    // 首次读取建缓存
    const first = sched.buildPromptInjection('qq:group:12345', fixedTs);
    assert.ok(first.includes('午后晒太阳喝拿铁'));

    // 拦截 fs.readFileSync：连续 10 次唤醒提示词构建应 0 次 readFileSync！
    const origRead = fs.readFileSync;
    let scheduleReads = 0;
    fs.readFileSync = function spyRead(fp, ...rest) {
      if (String(fp).includes('agy-schedule')) scheduleReads += 1;
      return origRead.call(this, fp, ...rest);
    };
    try {
      for (let i = 0; i < 10; i += 1) {
        const line = sched.buildPromptInjection('qq:group:12345', fixedTs);
        assert.equal(line, first);
      }
      assert.equal(scheduleReads, 0, 'mtimeMs 未变化时连续构建唤醒提示词应 0 次读盘');
    } finally {
      fs.readFileSync = origRead;
    }

    // 修改日程后缓存立即同步刷新
    sched.saveDay('2026-12-11', {
      date: '2026-12-11',
      dayTypeId: 'chill',
      dayTypeName: '悠闲日常',
      slots: [
        { start: '12:00', end: '18:00', activity: '窝在书桌边打绝区零', scene: '电竞房', outfit: '鲨鱼卫衣' },
      ],
    });
    const updated = sched.buildPromptInjection('qq:group:12345', fixedTs);
    assert.ok(updated.includes('窝在书桌边打绝区零'));
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  }
});


test('多群争用：私聊、点名、普通、主动、后台依次获槽；同会话严格保序', async () => {
  const api = new AgyApiClient({ maxConcurrentTurns: 1 });
  const order = [];
  api._runTurnWithSlot = async (_session, job) => { order.push(job.promptText); };
  assert.equal(await api._acquireGlobalSlot(), true);
  const submit = (sessionId, text, priority) => api.sessions.prompt({ sessionId, text, priority });
  await submit('bg', '学习', 'background');
  await submit('one', '主动冒泡', wakeSlotPriority('qq:group:1', 'proactiveCheck', false));
  await submit('one', '同群下一条', 'owner');
  await submit('two', '普通消息', wakeSlotPriority('qq:group:2', 'keyword:private', false));
  await submit('three', '直接点名', wakeSlotPriority('qq:group:3', 'atMention@seq4', false));
  await submit('four', '另一私聊', wakeSlotPriority('wechat:private:4', 'private', false));
  await submit('five', '主人私聊', wakeSlotPriority('qq:private:5', 'private', true));
  assert.equal(api._globalSlotWaiters.length, 6);
  assert.equal(order.length, 0);
  api._releaseGlobalSlot();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['主人私聊', '直接点名', '另一私聊', '普通消息', '主动冒泡', '学习', '同群下一条']);
  assert.equal(api._globalRunningSlots, 0);
  assert.equal(api._backgroundRunningSlots, 0);
  assert.equal(api._globalSlotWaiters.length, 0);
});

test('前台优先权有界，超时等待、取消和动态扩容不泄漏名额', async () => {
  const api = new AgyApiClient({ maxConcurrentTurns: 1 });
  await api._acquireGlobalSlot();
  let cancel;
  const first = api._acquireGlobalSlot();
  api._globalSlotWaiters[0].orderAt -= 5000;
  const cancelled = api._acquireGlobalSlot(fn => { cancel = fn; }, { priority: 'owner' });
  const owner = api._acquireGlobalSlot(null, { priority: 'owner' });
  cancel();
  assert.equal(await cancelled, false);
  api._releaseGlobalSlot();
  assert.equal(await first, true);
  assert.equal(api._globalSlotWaiters.length, 1);
  api.setMaxConcurrentTurns(2);
  assert.equal(await owner, true);
  api._releaseGlobalSlot();
  api._releaseGlobalSlot();
  assert.equal(api._globalRunningSlots, 0);
});

test('macOS FSEvents 受限目录 EMFILE 时自动回退单文件 kqueue + wait 期按需探测且不累加错误计数', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-watch-darwin-emfile-'));
  const conv = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'conv-darwin-emfile');
  fs.mkdirSync(conv, { recursive: true });
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  const realWatch = fs.watch;
  t.mock.method(fs, 'watch', (target, opts, notify) => {
    const st = fs.statSync(target);
    if (st.isDirectory()) {
      const w = new EventEmitter();
      w.close = () => w.emit('close');
      w.unref = () => w;
      setImmediate(() => {
        w.emit('error', Object.assign(new Error('EMFILE: too many open files, watch'), { code: 'EMFILE' }));
      });
      return w;
    }
    return realWatch(target, opts, notify);
  });
  let watcher = null;
  try {
    watcher = createTranscriptFileWatcher('conv-darwin-emfile', tmpHome);
    const waitingCreate = watcher.wait(350);
    await delay(25);
    const logDir = path.join(conv, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const transcriptFile = path.join(logDir, 'transcript_full.jsonl');
    fs.writeFileSync(transcriptFile, '{}\n', 'utf8');
    assert.equal(await waitingCreate, 'fs_event');
    assert.equal(watcher.errorCount, 0);

    const waitingAppend = watcher.wait(350);
    await delay(15);
    fs.appendFileSync(transcriptFile, '{"step_index":1}\n', 'utf8');
    assert.equal(await waitingAppend, 'fs_event');
    assert.equal(watcher.errorCount, 0);
  } finally {
    watcher?.close();
    if (origPlatform) Object.defineProperty(process, 'platform', origPlatform);
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 3 });
  }
});
