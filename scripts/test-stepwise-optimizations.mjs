import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import zlib from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { AgyApiClient, buildAgyCliEnv } from '../src/agy-client.js';
import { createDouyinWatchManager } from '../src/douyin-watch.js';
import { resolveMcpToolRegistrationPolicy } from '../src/mcp-onebot-safe.js';
import {
  MEMORY_SCHEMA_VERSION,
  buildCjkFtsTerms,
  createSqliteMemoryEngine,
} from '../src/memory-sqlite.js';
import {
  computeImageDHash,
  computeImageDHashAsync,
  importStickerBatchAsync,
} from '../src/sticker-ops.js';
import { createTurnCollector, unwrap } from '../src/turn-collector.js';

function makeTinyPngBuffer(seed = 1) {
  const width = 9;
  const height = 8;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c ^= buf[i];
      for (let k = 0; k < 8; k += 1) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
    }
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(type, data) {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (1 + width * 3);
    raw[rowOff] = 0;
    for (let x = 0; x < width; x += 1) {
      const val = ((x * 29 + y * 17 + seed * 43) & 0xff);
      raw[rowOff + 1 + x * 3] = val;
      raw[rowOff + 1 + x * 3 + 1] = val;
      raw[rowOff + 1 + x * 3 + 2] = val;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

function createFakeCliChild(args, env) {
  const child = new EventEmitter();
  child.pid = Math.floor(10000 + Math.random() * 80000);
  child.args = args;
  child.env = env;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    if (child.exitCode === null) {
      child.exitCode = 0;
      queueMicrotask(() => child.emit('close', 0));
    }
    return true;
  };
  let inBuf = '';
  child.stdin.on('data', (chunk) => {
    inBuf += chunk.toString('utf8');
    let idx;
    while ((idx = inBuf.indexOf('\n')) !== -1) {
      const line = inBuf.slice(0, idx).trim();
      inBuf = inBuf.slice(idx + 1);
      if (!line) continue;
      let parsed = null;
      try { parsed = JSON.parse(line); } catch {}
      if (parsed) {
        const convArgIdx = args.indexOf('--conversation');
        const convId = convArgIdx !== -1 ? args[convArgIdx + 1] : `conv-${child.pid}`;
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: convId, init: { model: 'gemini-3.8-flash-medium', cwd: process.cwd(), tools: [] } })}\n`);
          child.stdout.write(`${JSON.stringify({
            event: 'step_update',
            step_update: {
              conversation_id: convId,
              step_index: 1,
              state: 'ACTIVE',
              step_type: 'agent_response',
              text_delta: '<cat-reply>收到啦</cat-reply>',
            },
          })}\n`);
          child.stdout.write(`${JSON.stringify({
            event: 'step_update',
            step_update: {
              conversation_id: convId,
              step_index: 1,
              state: 'DONE',
              step_type: 'agent_response',
              usage: { input_tokens: 120, output_tokens: 20, total_tokens: 140 },
            },
          })}\n`);
          child.stdout.write(`${JSON.stringify({
            event: 'result',
            conversation_id: convId,
            result: {
              conversation_id: convId,
              status: 'DONE',
              response: '<cat-reply>收到啦</cat-reply>',
            },
          })}\n`);
        });
      }
    }
  });
  return child;
}

test('Step 1A: MCP 协议层按 QQ_MCP_PROFILE 与群聊作用域动态裁剪 tools/list Schema', async () => {
  // 1. 纯函数策略矩阵校验
  assert.equal(resolveMcpToolRegistrationPolicy('qq_send_private_message', { selfKey: '', mcpProfile: '' }).allowed, true);
  assert.equal(resolveMcpToolRegistrationPolicy('qq_send_private_message', { selfKey: 'group:10001', mcpProfile: 'group_scoped' }).allowed, false);
  assert.equal(resolveMcpToolRegistrationPolicy('qq_send_message', { selfKey: 'group:10001', mcpProfile: 'group_scoped' }).allowed, true);
  assert.equal(resolveMcpToolRegistrationPolicy('qq_send_message', { selfKey: 'group:10001', mcpProfile: 'group_readonly' }).allowed, false);
  assert.equal(
    resolveMcpToolRegistrationPolicy('qq_speak', {
      selfKey: 'group:10001',
      mcpProfile: 'group_readonly',
      allowedCategories: 'none',
    }).allowed,
    false,
  );
  assert.equal(
    resolveMcpToolRegistrationPolicy('qq_speak', {
      selfKey: 'group:10001',
      mcpProfile: 'group_readonly',
      allowedCategories: 'voice,imageGen',
    }).allowed,
    true,
  );
  assert.equal(
    resolveMcpToolRegistrationPolicy('qq_share_music', {
      selfKey: 'group:10001',
      mcpProfile: 'group_readonly',
      allowedCategories: 'voice,imageGen',
    }).allowed,
    false,
  );

  // 2. 真实 MCP Stdio 协议握手校验（隔离目录仅含 4 个最小依赖文件，确保零耦合）
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-mcp-scope-'));
  try {
    await fs.promises.mkdir(path.join(tmpRoot, 'src'), { recursive: true });
    await fs.promises.mkdir(path.join(tmpRoot, 'state'), { recursive: true });
    await fs.promises.writeFile(path.join(tmpRoot, 'package.json'), JSON.stringify({ type: 'module' }));
    await fs.promises.symlink(path.join(process.cwd(), 'node_modules'), path.join(tmpRoot, 'node_modules'), 'junction');
    await fs.promises.mkdir(path.join(tmpRoot, 'src', 'onebot-mcp'), { recursive: true });
    for (const fn of [
      'mcp-onebot-safe.js',
      'qq-model-view.js',
      'sensitive.js',
      'runtime-paths.js',
      path.join('onebot-mcp', 'extended-agent-tools.js'),
      path.join('onebot-mcp', 'read-and-history-tools.js'),
      path.join('onebot-mcp', 'runtime-config-and-http.js'),
    ]) {
      await fs.promises.copyFile(path.join(process.cwd(), 'src', fn), path.join(tmpRoot, 'src', fn));
    }
    await fs.promises.writeFile(path.join(tmpRoot, 'config.json'), JSON.stringify({ consolePort: 39120, ownerQQ: '999999' }));
    await fs.promises.writeFile(path.join(tmpRoot, 'state', 'mode.json'), JSON.stringify({ mode: 'reserved2' }));

    async function listToolsWithEnv(extraEnv) {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [path.join(tmpRoot, 'src', 'mcp-onebot-safe.js')],
        cwd: tmpRoot,
        env: { ...process.env, QQ_CAT_DATA_DIR: tmpRoot, ...extraEnv },
        stderr: 'pipe',
      });
      const client = new Client({ name: 'scope-test', version: '1.0.0' });
      await client.connect(transport);
      try {
        const res = await client.listTools();
        return res.tools;
      } finally {
        await client.close().catch(() => {});
      }
    }

    const fullTools = await listToolsWithEnv({ QQ_BRIDGE_SELF_KEY: '', QQ_MCP_PROFILE: '' });
    const readonlyTools = await listToolsWithEnv({
      QQ_BRIDGE_SELF_KEY: 'group:888123',
      QQ_BRIDGE_AGENT_TOKEN: 'tok_group_888123_secret',
      QQ_MCP_PROFILE: 'group_readonly',
      QQ_MCP_ALLOWED_CATEGORIES: 'none',
    });

    const fullNames = new Set(fullTools.map((t) => t.name));
    const readonlyNames = new Set(readonlyTools.map((t) => t.name));
    assert.ok(fullNames.has('qq_send_message'));
    assert.ok(fullNames.has('qq_send_private_message'));

    assert.equal(readonlyNames.has('qq_send_message'), false, 'group_readonly 必须从协议层移除 qq_send_message');
    assert.equal(readonlyNames.has('qq_send_burst'), false);
    assert.equal(readonlyNames.has('qq_send_private_message'), false);
    assert.equal(readonlyNames.has('qq_speak'), false);
    assert.equal(readonlyNames.has('douyin_status'), false);
    assert.equal(readonlyNames.has('desktop_hakimi_memory_list'), false);
    assert.equal(readonlyNames.has('qq_get_unread_messages'), true, '只读消息工具应保留');
    assert.equal(readonlyNames.has('qq_search_history'), true, '历史检索工具应保留');
    assert.equal(readonlyNames.has('qq_send_sticker'), true, '表情包工具应保留');

    const fullBytes = Buffer.byteLength(JSON.stringify(fullTools), 'utf8');
    const readonlyBytes = Buffer.byteLength(JSON.stringify(readonlyTools), 'utf8');
    assert.ok(readonlyBytes < fullBytes * 0.55, `期望群聊只读 Schema 体积缩减 >45%，实测 ${readonlyBytes} / ${fullBytes}`);
  } finally {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('Step 1B: 全渠道出站统一接入 evaluateReplyGuard 拦截内部协议标记与会话令牌泄露', async () => {
  const tmpState = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-guard-'));
  try {
    let sentDmCount = 0;
    let sentCommentCount = 0;
    const liveSecretToken = 'agytok_9f8e7d6c5b4a3210secret';
    const mgr = createDouyinWatchManager({
      stateDir: tmpState,
      cdp: {
        sendDirectMessage: async () => {
          sentDmCount += 1;
          return { ok: true };
        },
        postVideoComment: async () => {
          sentCommentCount += 1;
          return { ok: true };
        },
        getPageState: async () => ({ videoId: 'vid_12345', title: '测试视频' }),
      },
      getConfig: () => ({
        enabled: true,
        allowSparkGreeting: true,
        allowAutoReply: true,
        allowPublicComment: true,
        allowedFriends: ['测试好友'],
        dailySparkLimit: 5,
        dailyReplyLimit: 5,
        dailyCommentLimit: 5,
      }),
      hasKnownTokenFragment: (txt) => String(txt || '').includes(liveSecretToken),
    });

    const leakTagSpark = await mgr.sendSparkGreeting({ recipientName: '测试好友', customText: '<cat-reply>哈喽</cat-reply>' });
    assert.equal(leakTagSpark.ok, false);
    assert.equal(leakTagSpark.reason, 'sensitive_content');
    assert.equal(sentDmCount, 0);

    const leakTokenReply = await mgr.replyDirectMessage({ recipientName: '测试好友', text: `顺便发你 ${liveSecretToken}` });
    assert.equal(leakTokenReply.ok, false);
    assert.equal(leakTokenReply.reason, 'sensitive_content');
    assert.equal(sentDmCount, 0);

    const leakPromptComment = await mgr.commentCurrentVideo({ text: '哈哈 <lookup action="history" query="机密"/> 不小心漏了' });
    assert.equal(leakPromptComment.ok, false);
    assert.equal(leakPromptComment.reason, 'sensitive_content');
    assert.equal(sentCommentCount, 0);

    const cleanReply = await mgr.replyDirectMessage({ recipientName: '测试好友', text: '今天这个猫咪视频太逗啦！' });
    assert.equal(cleanReply.ok, true);
    assert.equal(sentDmCount, 1);

    // 源码级接线校验：确保全部 6 条旁路出站均已引入并调用 evaluateReplyGuard
    for (const rel of [
      'src/bridge/v2-media-and-voice-actions.js',
      'src/routes/social-v2-media.js',
      'src/routes/console-admin.js',
      'src/routes/music.js',
      'src/routes/bilibili.js',
      'src/douyin-watch.js',
    ]) {
      const code = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
      assert.ok(code.includes('evaluateReplyGuard('), `${rel} 必须统一调用 evaluateReplyGuard`);
    }
  } finally {
    await fs.promises.rm(tmpState, { recursive: true, force: true });
  }
});

test('Step 2A: 第 16 轮预洗触发 prepareStandbySession 预热，第 20 轮轮转原子晋升消除第 21 轮冷启动', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-standby-'));
  const spawnedChildren = [];
  try {
    const envBuilt = buildAgyCliEnv({
      dataDir: tmpDir,
      boundKey: 'group:777',
      boundToken: 'tok_777',
      mcpProfile: 'group_readonly',
      mcpAllowedCategories: 'voice',
      injectSystemProxy: false,
    });
    assert.equal(envBuilt.QQ_MCP_PROFILE, 'group_readonly');
    assert.equal(envBuilt.QQ_MCP_ALLOWED_CATEGORIES, 'voice');

    const client = new AgyApiClient({
      backendMode: 'agy-cli',
      binaryPath: process.execPath,
      dataDir: tmpDir,
      workspaceDir: tmpDir,
      stateFile: path.join(tmpDir, 'state', 'agy-sessions.json'),
      warmPoolEnabled: true,
      maxWarmProcesses: 4,
      resolveKey: () => 'group:777',
      resolveSessionToken: () => 'tok_777',
      resolveMcpProfile: () => 'group_readonly',
      spawnImpl: (_bin, args, opts) => {
        const child = createFakeCliChild(args, opts?.env || {});
        spawnedChildren.push(child);
        return child;
      },
    });

    const ws = unwrap(await client.workspace.create({ path: path.join(tmpDir, 'agents') }), 'workspace.create');
    const created = unwrap(await client.sessions.create({
      workspaceId: ws.workspace.workspaceId,
      agentPreset: 'qq-chat-v2',
      sessionId: 'qq-group-777',
    }), 'sessions.create');
    const sessionId = created.sessionId;
    client.events.follow(sessionId);

    async function runOnePrompt(text) {
      const abortCtrl = new AbortController();
      const collector = createTurnCollector();
      let ended = null;
      const muxLoop = (async () => {
        for await (const env of client.events.mux({}, abortCtrl.signal)) {
          if (env.payload?.type === 'session/event' && env.payload.sessionId === sessionId) {
            const res = collector.push(env.payload.event);
            if (res) {
              ended = res;
              abortCtrl.abort();
              break;
            }
          }
        }
      })();
      unwrap(await client.sessions.prompt({
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }), 'sessions.prompt');
      await muxLoop;
      return ended;
    }

    // 第 1 轮：孵化首个主热进程
    const turn1 = await runOnePrompt('第一轮测试');
    assert.ok(turn1?.text?.includes('收到啦'));
    assert.equal(spawnedChildren.length, 1);
    assert.equal(spawnedChildren[0].env.QQ_MCP_PROFILE, 'group_readonly');

    // 模拟推进到第 16 轮预洗记忆阶段：后台提前孵化干净备用热进程（不带 --conversation）
    const prep1 = client.prepareStandbySession(sessionId, { reason: 'turn16_prewash' });
    assert.equal(prep1.prepared, true);
    assert.equal(prep1.reused, false);
    assert.equal(prep1.mode, 'warm-cli');
    assert.equal(spawnedChildren.length, 2);
    const standbyChild = spawnedChildren[1];
    assert.equal(standbyChild.args.includes('--conversation'), false, '备用热进程必须是全新无旧上下文句柄');

    // 重复调用幂等复用，绝不重复孵化进程
    const prep2 = client.prepareStandbySession(sessionId, { reason: 'turn17_dup' });
    assert.equal(prep2.prepared, true);
    assert.equal(prep2.reused, true);
    assert.equal(spawnedChildren.length, 2);

    // 第 20 轮：执行 rotateSessionConversation 归档旧会话，直接原子晋升备用热进程
    const rot = client.rotateSessionConversation(sessionId, 'turn20_elastic_rollover');
    assert.equal(rot.rotated, true);
    assert.equal(rot.standbyPromoted, true);

    // 第 21 轮：发消息应直接命中刚晋升的热进程，0 次新 spawn！
    const spawnCountBeforeTurn21 = spawnedChildren.length;
    const turn21 = await runOnePrompt('第二十一轮无缝衔接');
    assert.ok(turn21?.text?.includes('收到啦'));
    assert.equal(spawnedChildren.length, spawnCountBeforeTurn21, '第 21 轮必须直接复用已预热备用进程，零冷启动 spawn');

    client.closeAllWarmProcesses();
  } finally {
    for (const c of spawnedChildren) c.kill();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Step 2B: 表情包 computeImageDHashAsync 与 importStickerBatchAsync 异步非阻塞解码与去重', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-sticker-async-'));
  try {
    // 1. PNG 内存快速解码与同步版 100% 一致
    const png1 = makeTinyPngBuffer(1);
    const png2 = makeTinyPngBuffer(99);
    const syncHash = computeImageDHash(png1);
    const asyncHash = await computeImageDHashAsync(png1);
    assert.equal(asyncHash, syncHash);
    assert.match(asyncHash, /^[0-9a-f]{16}$/);

    // 2. 非 PNG 图片（伪 GIF 头）走异步 execFile(ffmpegPath) 解码，期间不阻塞主事件循环定时器
    const mockFfmpeg = path.join(tmpDir, process.platform === 'win32' ? 'mock-ffmpeg.cmd' : 'mock-ffmpeg.sh');
    const helperJs = path.join(tmpDir, 'emit-gray.mjs');
    await fs.promises.writeFile(
      helperJs,
      `import fs from 'node:fs';
       const outFile = process.argv[process.argv.length - 1];
       await new Promise((r) => setTimeout(r, 60));
       const buf = Buffer.alloc(72);
       for (let i = 0; i < 72; i += 1) buf[i] = (i * 11) & 0xff;
       fs.writeFileSync(outFile, buf);`,
      'utf8',
    );
    if (process.platform === 'win32') {
      await fs.promises.writeFile(mockFfmpeg, `@echo off\r\n"${process.execPath}" "${helperJs}" %*\r\n`, 'utf8');
    } else {
      await fs.promises.writeFile(mockFfmpeg, `#!/bin/sh\nexec "${process.execPath}" "${helperJs}" "$@"\n`, { mode: 0o755 });
    }

    const fakeGif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(32, 0x42)]);
    let timerTicks = 0;
    const ticker = setInterval(() => { timerTicks += 1; }, 12);
    let gifHash = '';
    try {
      gifHash = await computeImageDHashAsync(fakeGif, { ffmpegPath: mockFfmpeg });
    } finally {
      clearInterval(ticker);
    }
    assert.match(gifHash, /^[0-9a-f]{16}$/);
    assert.ok(timerTicks >= 2, `异步 FFmpeg 解码期间主事件循环必须保持响应（ticks=${timerTicks}）`);

    // 3. importStickerBatchAsync 批量入库与感知哈希去重
    const stickersDir = path.join(tmpDir, 'stickers');
    const batch = await importStickerBatchAsync({
      files: [
        { name: 'cat_happy.png', buffer: png1 },
        { name: 'cat_happy_dup.png', buffer: png1 },
        { name: 'cat_shock.png', buffer: png2 },
      ],
      pack: 'collected',
      userStickersDir: stickersDir,
      existingEntries: [],
    });
    assert.equal(batch.importedCount, 2);
    assert.equal(batch.skippedCount, 1);
    assert.equal(batch.skipped[0].reason, 'duplicate');
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Step 3: SQLite user_version=2 自动热备份、无损 CJK 二元 FTS5 超长历史深层召回与 Node 22/24 CI 矩阵', async () => {
  const tmpState = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-sqlite-v2-'));
  try {
    // 1. 构造一个模拟旧版 (user_version = 0) 含历史数据的数据库，验证升级前自动 VACUUM INTO 热备份与回填
    const dbPath = path.join(tmpState, 'memory-v2.sqlite');
    {
      const legacyDb = new DatabaseSync(dbPath);
      legacyDb.exec(`
        CREATE TABLE raw_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope TEXT NOT NULL,
          group_id TEXT NOT NULL DEFAULT '',
          user_id TEXT NOT NULL DEFAULT '',
          nickname TEXT NOT NULL DEFAULT '',
          text TEXT NOT NULL,
          is_self INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE memory_facts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'fact',
          content TEXT NOT NULL,
          importance INTEGER NOT NULL DEFAULT 3,
          hits INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      const now0 = Date.now() - 180 * 86400_000;
      legacyDb.prepare(
        `INSERT INTO raw_events(scope, group_id, user_id, nickname, text, is_self, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)`,
      ).run('group:555666', '555666', '10086', '老群友阿伟', '半年前我们约定一起去秋名山看星穹铁道演唱会', now0);
      legacyDb.prepare(
        `INSERT INTO memory_facts(scope, kind, content, importance, hits, created_at, updated_at) VALUES (?, 'fact', ?, 2, 1, ?, ?)`,
      ).run('group:555666', '阿伟最喜欢的保留节目是秋名山星穹铁道演唱会夜宵局', now0, now0);
      assert.equal(Number(legacyDb.prepare('PRAGMA user_version').get()?.user_version) || 0, 0);
      legacyDb.close();
    }

    // 2. 启动新版引擎：应自动生成热备份、迁移至 MEMORY_SCHEMA_VERSION=2 并回填 CJK 分词 FTS5
    const mem = createSqliteMemoryEngine({ stateDir: tmpState });
    try {
      assert.equal(mem.getSchemaVersion(), MEMORY_SCHEMA_VERSION);
      assert.equal(mem.getOverview().schemaVersion, MEMORY_SCHEMA_VERSION);

      const backupsDir = path.join(tmpState, 'backups');
      const backups = fs.readdirSync(backupsDir).filter((f) => f.endsWith('.bak.sqlite'));
      assert.equal(backups.length, 1, '从旧版 user_version=0 升级时必须自动生成热备份');
      assert.ok(backups[0].includes('v0-'));

      // 3. 连续塞入 220 条较新的无关中文消息与事实（彻底冲破旧版 LIMIT 60 / LIMIT 160 的近邻窗口）
      const baseTs = Date.now() - 10_000_000;
      for (let i = 1; i <= 220; i += 1) {
        mem.recordEvent({
          scope: 'group:555666',
          groupId: '555666',
          userId: String(20000 + (i % 15)),
          nickname: `水群群友${i % 15}`,
          text: `今天中午第${i}顿吃番茄炒蛋配米饭顺便聊聊天气和显卡行情`,
          ts: baseTs + i * 1000,
        });
        if (i <= 90) {
          mem.addFact({
            scope: 'group:555666',
            content: `群聊日常记录条目编号第${i}号大家今天讨论了午餐番茄炒蛋与下午茶奶茶`,
            importance: 3,
            nowMs: baseTs + i * 1000,
          });
        }
      }

      const segTerms = buildCjkFtsTerms('星穹铁道演唱会');
      assert.ok(segTerms.includes('星穹') && segTerms.includes('铁道') && segTerms.includes('演唱'));

      // 4. 验证无空格连续中文长词跨 220+ 条噪声依然通过 FTS5 倒排索引精准命中第 1 条古老记录！
      const histRes = mem.searchHistory({
        scope: 'group:555666',
        query: '星穹铁道演唱会',
        limit: 5,
      });
      assert.equal(histRes.ok, true);
      assert.ok(histRes.items.length >= 1, '深层历史聊天必须通过 raw_events_seg_fts 命中');
      assert.ok(histRes.items[0].text.includes('星穹铁道演唱会'));

      const recalled = mem.recall({
        scope: 'group:555666',
        query: '星穹铁道演唱会',
        limit: 5,
      });
      assert.ok(recalled.some((r) => r.content.includes('星穹铁道演唱会')), '超过 60 条新事实后老中文事实仍须通过 memory_facts_seg_fts 命中');

      // 5. 验证 updateFact 与 deleteFact 同步维护 memory_facts_seg_fts
      const added = mem.addFact({
        scope: 'group:555666',
        content: '群友小凛每周五晚上固定打绝区零深渊满星',
        importance: 4,
      });
      assert.equal(added.ok, true);
      assert.ok(mem.recall({ scope: 'group:555666', query: '绝区零深渊', limit: 5 }).some((r) => r.id === added.id));

      mem.updateFact({ id: added.id, content: '群友小凛每周六下午改玩鸣潮全息战略挑战' });
      assert.ok(mem.recall({ scope: 'group:555666', query: '鸣潮全息战略', limit: 5 }).some((r) => r.id === added.id));

      mem.deleteFact(added.id);
      assert.equal(mem.recall({ scope: 'group:555666', query: '鸣潮全息战略', limit: 5 }).some((r) => r.id === added.id), false);
    } finally {
      mem.close();
    }

    // 6. 验证 CI 工作流跨平台测试与隐私扫描门禁（兼容单版本 '22.x' 与 22.x/24.x 矩阵配置）
    const ciYml = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8');
    assert.match(ciYml, /ubuntu-latest/);
    assert.match(ciYml, /windows-latest/);
    assert.match(ciYml, /node-version:\s*(?:'22\.x'|\['22\.x',\s*'24\.x'\])/);
    assert.match(ciYml, /npm test/);
    assert.match(ciYml, /npm run privacy-scan:history/);
  } finally {
    await fs.promises.rm(tmpState, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
