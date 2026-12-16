import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import {
  ExternalConversationStore,
  executeExternalChatTurn,
} from '../src/external-chat-backend.js';
import { AgyApiClient } from '../src/agy-client.js';
import { createTurnCollector, unwrap } from '../src/turn-collector.js';
import { DEFAULT_PRICE_TABLE, normalizeUsage, priceUsage } from '../src/model-prices.js';
import { negotiateGzipPayload } from '../src/bridge/console-server-runtime.js';
import {
  compactCssPreservingStrings,
  compactJsPreservingTemplates,
} from '../src/mcp-console-compactor.js';
import { buildMcpConsoleHtml } from '../src/mcp-console-app.js';
import {
  registerExtendedMediaTools,
  registerScheduleNcmAndAdminTools,
} from '../src/onebot-mcp/extended-agent-tools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beta86-round2-'));

const PROTO_SEC = ['https:', '//'].join('');
const LOOPBACK_ORIGIN = ['http:', '//127.0.0.1:3120'].join('');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS: ${name}`);
}

function makeJsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function makeSseResponse(chunks, status = 200) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

function countLines(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath)).toString('utf8').split(/\r?\n/).length;
}

try {
  console.log('Running v3.5.0-beta.86 Round-2 full optimizations test suite...');

  await test('1. [P0] 猫的记忆 SQLite busy_timeout=5000 / 页缓存 PRAGMA 与 prepareCached 预编译语句池', async () => {
    const memStateDir = path.join(tmpDir, 'mem-state');
    fs.mkdirSync(memStateDir, { recursive: true });
    const store = createSqliteMemoryEngine({ stateDir: memStateDir });
    try {
      const f1 = store.addFact({
        scope: 'group:88001',
        category: '饮食喜好',
        factKey: 'owner_favorite_food',
        content: '阿喵主人最喜欢吃挪威三文鱼刺身和宇治抹茶千层蛋糕',
        importance: 5,
        visibility: 'public',
      });
      assert.equal(f1.ok, true);
      const f2 = store.addFact({
        scope: 'private:10001',
        category: '私密备注',
        factKey: 'dm_secret_note',
        content: '私聊三文鱼专属暗号绝不可泄露到任何群聊',
        importance: 5,
        visibility: 'dm',
      });
      assert.equal(f2.ok, true);

      const snap = store.getSqlitePragmaSnapshot();
      assert.equal(snap.busyTimeoutMs, 5000);
      assert.equal(String(snap.journalMode).toLowerCase(), 'wal');
      assert.equal(snap.cacheSize, -16000);
      assert.ok(snap.preparedPoolSize > 0, 'Expected prepareCached LRU pool to cache active SQL statements');
    } finally {
      store.close();
    }
  });

  await test('2. [P0] OpenAI 兼容后端多轮 SSE Function Calling (猫的记忆隔离检索 + 会话贴纸桥接 + HTTP 400 无损降级)', async () => {
    const memStateDir = path.join(tmpDir, 'mem-state');
    const stateFile = path.join(memStateDir, 'agy-sessions.json');
    const bridgeCalls = [];
    let chatRound = 0;

    const mockFetch = async (url, init = {}) => {
      const u = new URL(String(url));
      if (u.origin === LOOPBACK_ORIGIN) {
        const reqBody = init.body ? JSON.parse(String(init.body)) : null;
        bridgeCalls.push({
          path: u.pathname,
          tokenHeader: init.headers?.['x-agent-token'] || '',
          body: reqBody,
        });
        return makeJsonResponse({ ok: true, sent: true, stickerId: reqBody?.stickerId || '' });
      }

      if (u.pathname === '/v1/chat/completions') {
        const body = JSON.parse(String(init.body || '{}'));
        chatRound += 1;
        if (chatRound === 1) {
          assert.ok(Array.isArray(body.tools) && body.tools.length === 3, 'Expected intent-gated memory + sticker tools mounted');
          const toolNames = body.tools.map((t) => t.function?.name);
          assert.ok(toolNames.includes('cat_memory_lookup'));
          assert.ok(toolNames.includes('qq_list_stickers'));
          assert.ok(toolNames.includes('qq_send_sticker'));

          return makeSseResponse([
            `data: ${JSON.stringify({
              model: 'deepseek-chat',
              choices: [{
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_mem_1', type: 'function', function: { name: 'cat_memory_', arguments: '{"que' } },
                    { index: 1, id: 'call_stk_2', type: 'function', function: { name: 'qq_send_sticker', arguments: '{"stickerId":"stk_' } },
                  ],
                },
              }],
            })}\n\n`,
            `data: ${JSON.stringify({
              model: 'deepseek-chat',
              choices: [{
                delta: {
                  tool_calls: [
                    { index: 0, function: { name: 'lookup', arguments: 'ry":"三文鱼"}' } },
                    { index: 1, function: { arguments: 'happy_01"}' } },
                  ],
                },
              }],
            })}\n\n`,
            `data: ${JSON.stringify({
              model: 'deepseek-chat',
              choices: [],
              usage: { prompt_tokens: 150, completion_tokens: 25, total_tokens: 175 },
            })}\n\n`,
            'data: [DONE]\n\n',
          ]);
        }

        const toolMsgs = body.messages.filter((m) => m.role === 'tool');
        assert.equal(toolMsgs.length, 2, 'Expected two tool result messages in round 2');
        const memToolRes = JSON.parse(toolMsgs[0].content);
        assert.equal(memToolRes.ok, true);
        assert.equal(memToolRes.facts.length, 1, 'Group lookup must see public fact and isolate DM fact');
        assert.ok(memToolRes.facts[0].content.includes('三文鱼刺身'));
        assert.equal(memToolRes.facts.some((f) => f.content.includes('私聊三文鱼专属暗号')), false);

        return makeSseResponse([
          `data: ${JSON.stringify({
            model: 'deepseek-chat',
            choices: [{ delta: { content: '<cat-reply seq="15">记住啦主人最爱三文鱼刺身喵～</cat-reply>' } }],
          })}\n\n`,
          `data: ${JSON.stringify({
            model: 'deepseek-chat',
            choices: [],
            usage: { prompt_tokens: 240, completion_tokens: 18, total_tokens: 258 },
          })}\n\n`,
          'data: [DONE]\n\n',
        ]);
      }

      return makeJsonResponse({ error: 'not found' }, 404);
    };

    const shortKey = 'k-oai-1';
    const client = new AgyApiClient({
      backendMode: 'openai-compat',
      workspaceDir: path.join(ROOT, 'cat-workspace'),
      stateFile,
      externalApi: {
        openaiBaseUrl: `${PROTO_SEC}oai-test.invalid`,
        openaiApiKey: shortKey,
        openaiModel: 'deepseek-chat',
      },
      fetchImpl: mockFetch,
      resolveKey: () => 'group:88001',
      resolveSessionToken: () => 'tok-session-88001',
    });

    const sid = 'sess-group-88001';
    unwrap(await client.sessions.create({ sessionId: sid }), 'create session');
    client.events.follow(sid);

    const liveEvents = [];
    const unsubLive = client.subscribeLive((ev) => liveEvents.push(ev));

    const collector = createTurnCollector();
    const sessionEvents = [];
    const ac = new AbortController();
    const waitDone = (async () => {
      for await (const env of client.events.mux({}, ac.signal)) {
        if (env.payload?.sessionId === sid && env.payload?.type === 'session/event') {
          sessionEvents.push(env.payload.event);
          const ended = collector.push(env.payload.event);
          if (ended) {
            ac.abort();
            return ended;
          }
        }
      }
    })();

    unwrap(await client.sessions.prompt({
      sessionId: sid,
      content: [{ type: 'text', text: '【目标会话】group:88001\n【本次消息快照】{"readThroughSeq":15}\n还记得我最爱吃什么吗？发个开心表情包' }],
    }), 'prompt');

    const ended = await waitDone;
    unsubLive();

    assert.equal(ended.reason.kind, 'completed');
    assert.equal(ended.text, '<cat-reply seq="15">记住啦主人最爱三文鱼刺身喵～</cat-reply>');
    assert.equal(bridgeCalls.length, 1);
    assert.equal(bridgeCalls[0].path, '/api/socialV2/send-sticker');
    assert.equal(bridgeCalls[0].tokenHeader, 'tok-session-88001');
    assert.equal(bridgeCalls[0].body.stickerId, 'stk_happy_01');

    const toolCallEvents = sessionEvents.filter((e) => e.type === 'tool/call');
    const toolResultEvents = sessionEvents.filter((e) => e.type === 'tool/result');
    assert.equal(toolCallEvents.length, 2);
    assert.equal(toolResultEvents.length, 2);
    assert.ok(liveEvents.some((e) => e.type === 'tool_call' && e.toolName === 'cat_memory_lookup'));
    assert.ok(liveEvents.some((e) => e.type === 'tool_result' && e.toolName === 'qq_send_sticker'));

    const turnEndLive = liveEvents.find((e) => e.type === 'turn_end');
    assert.equal(turnEndLive?.usage?.inputTokens, 150 + 240);
    assert.equal(turnEndLive?.usage?.outputTokens, 25 + 18);

    // Verify HTTP 400 unsupported tools graceful fallback when full tools are forced on
    let attempts400 = 0;
    const fallbackRes = await executeExternalChatTurn({
      provider: 'openai-compat',
      extCfg: {
        openaiBaseUrl: `${PROTO_SEC}no-tools.invalid`,
        openaiApiKey: shortKey,
        openaiModel: 'legacy-chat',
        enableBuiltinTools: true,
      },
      sessionKey: 'group:88002',
      promptText: '【目标会话】group:88002\n【本次消息快照】{"readThroughSeq":3}\n测试不支持tools自动降级',
      fetchImpl: async (_url, init = {}) => {
        attempts400 += 1;
        const b = JSON.parse(String(init.body || '{}'));
        if (b.tools) {
          return makeJsonResponse({ error: { message: 'tools is not supported by legacy-chat' } }, 400);
        }
        return makeJsonResponse({
          model: 'legacy-chat',
          choices: [{ message: { content: '<cat-reply seq="3">无工具降级成功喵</cat-reply>' } }],
          usage: { prompt_tokens: 60, completion_tokens: 10, total_tokens: 70 },
        });
      },
    });
    assert.equal(attempts400, 2);
    assert.equal(fallbackRes.response, '<cat-reply seq="3">无工具降级成功喵</cat-reply>');
  });

  await test('3. [P0] Google Gemini v1beta 原生多轮 functionCall / functionResponse 与 thoughtSignature 无损透传', async () => {
    const gemBodies = [];
    let gemRound = 0;
    const shortGemKey = 'k-gem-1';

    const gemRes = await executeExternalChatTurn({
      provider: 'gemini-api',
      extCfg: {
        geminiBaseUrl: `${PROTO_SEC}gemini-test.invalid`,
        geminiApiKey: shortGemKey,
        geminiModel: 'gemini-2.5-flash',
      },
      conversationStore: new ExternalConversationStore(),
      sessionKey: 'group:99001',
      promptText: '【目标会话】group:99001\n【本次消息快照】{"readThroughSeq":21}\n现在几点啦？',
      fetchImpl: async (_url, init = {}) => {
        gemRound += 1;
        const body = JSON.parse(String(init.body || '{}'));
        gemBodies.push(body);
        if (gemRound === 1) {
          assert.ok(Array.isArray(body.tools?.[0]?.functionDeclarations));
          return makeSseResponse([
            `data: ${JSON.stringify({
              candidates: [{
                content: {
                  role: 'model',
                  parts: [
                    { text: '先调工具看下北京时间', thought: true },
                    {
                      functionCall: { id: 'gem_fc_time', name: 'get_current_time', args: {} },
                      thoughtSignature: 'opaque_sig_25_xyz',
                    },
                  ],
                },
              }],
              usageMetadata: { promptTokenCount: 110, candidatesTokenCount: 14, thoughtsTokenCount: 9, totalTokenCount: 133 },
            })}\n\n`,
          ]);
        }
        return makeSseResponse([
          `data: ${JSON.stringify({
            candidates: [{
              content: {
                role: 'model',
                parts: [{ text: '<cat-reply seq="21">刚看了表，现在是北京时间喵～</cat-reply>' }],
              },
            }],
            usageMetadata: { promptTokenCount: 165, candidatesTokenCount: 16, thoughtsTokenCount: 4, totalTokenCount: 185 },
          })}\n\n`,
        ]);
      },
    });

    assert.equal(gemRound, 2);
    assert.equal(gemRes.toolRoundsUsed, 1);
    assert.equal(gemRes.response, '<cat-reply seq="21">刚看了表，现在是北京时间喵～</cat-reply>');
    assert.equal(gemRes.usage.input_tokens, 110 + 165);
    assert.equal(gemRes.lastStepPromptTokens, 165);

    const secondContents = gemBodies[1].contents;
    assert.equal(secondContents.length, 3);
    assert.equal(secondContents[1].role, 'model');
    const fcPart = secondContents[1].parts.find((p) => p.functionCall);
    assert.equal(fcPart?.thoughtSignature, 'opaque_sig_25_xyz', 'Must preserve Gemini 2.5+ thoughtSignature verbatim');
    assert.equal(secondContents[2].role, 'user');
    assert.equal(secondContents[2].parts[0]?.functionResponse?.name, 'get_current_time');
    assert.equal(secondContents[2].parts[0]?.functionResponse?.response?.ok, true);
    assert.ok(String(secondContents[2].parts[0]?.functionResponse?.response?.beijingDateTime || '').includes('星期'));
  });

  await test('4. [P1] 双币种价目表混合计费对齐：CNY 外部模型精确命中且 24h 平价 (noPeak=true 不受峰时 2x 虚增)', async () => {
    const peakMondayMorningUtc = Date.UTC(2026, 11, 14, 2, 0, 0);   // 周一 10:00 北京时间（09~12 峰时窗口）
    const offPeakMondayNightUtc = Date.UTC(2026, 11, 14, 14, 0, 0); // 周一 22:00 北京时间（谷时窗口）

    const buckets = normalizeUsage({
      inputTokens: 100_000,
      cacheReadTokens: 20_000,
      outputTokens: 10_000,
      thinkingTokens: 0,
    });

    for (const extModel of ['gpt-4o', 'gpt-4o-mini', 'gemini-2.5-flash', 'claude-3-7-sonnet-latest', 'deepseek-chat']) {
      const peakEst = priceUsage(buckets, {
        model: extModel,
        at: peakMondayMorningUtc,
        table: DEFAULT_PRICE_TABLE,
      });
      const offEst = priceUsage(buckets, {
        model: extModel,
        at: offPeakMondayNightUtc,
        table: DEFAULT_PRICE_TABLE,
      });
      assert.equal(peakEst.rates.estimated, false, `Expected CNY exact price entry for ${extModel}`);
      assert.equal(peakEst.rates.currency, 'CNY');
      assert.equal(peakEst.rates.tier, 'off', `${extModel} has 24h flat pricing and must not trigger 2x peak multiplier`);
      assert.equal(peakEst.rates.tierLabel, '统一价');
      assert.equal(peakEst.cost.total, offEst.cost.total, `${extModel} CNY cost must stay identical across peak/off-peak hours`);
      assert.ok(peakEst.cost.total > 0);
    }

    // Peak-tiered DSH model (deepseek-flash) still applies 2x peak multiplier during 09:00~12:00 BJ time
    const dshPeak = priceUsage(buckets, {
      model: 'deepseek-flash',
      at: peakMondayMorningUtc,
      table: DEFAULT_PRICE_TABLE,
    });
    const dshOff = priceUsage(buckets, {
      model: 'deepseek-flash',
      at: offPeakMondayNightUtc,
      table: DEFAULT_PRICE_TABLE,
    });
    assert.equal(dshPeak.rates.tier, 'peak');
    assert.equal(dshOff.rates.tier, 'off');
    assert.ok(dshPeak.cost.total > dshOff.cost.total);
  });

  await test('5. [P1] HTTP Gzip 协商压缩往返一致性 & MCP 单文件词法级安全瘦身（保留模板字面量与正则）', async () => {
    const bigPayload = Buffer.from('{"hello":"猫的记忆控制台压缩测试"}'.repeat(160), 'utf8');
    const mockReqGzip = { headers: { 'accept-encoding': 'br, gzip, deflate' } };
    const mockReqPlain = { headers: { 'accept-encoding': 'identity' } };

    const gzHit = negotiateGzipPayload(mockReqGzip, bigPayload);
    assert.equal(gzHit.gzipped, true);
    assert.ok(gzHit.body.length < bigPayload.length * 0.25, 'Expected >75% compression on repetitive JSON');
    assert.equal(zlib.gunzipSync(gzHit.body).toString('utf8'), bigPayload.toString('utf8'));

    const plainHit = negotiateGzipPayload(mockReqPlain, bigPayload);
    assert.equal(plainHit.gzipped, false);

    const tinyHit = negotiateGzipPayload(mockReqGzip, Buffer.from('{"ok":true}', 'utf8'));
    assert.equal(tinyHit.gzipped, false, 'Payloads < 1536 bytes must skip gzip overhead');

    const trickyJs = [
      '  // 顶层行注释应被剥离',
      '  /* 顶层块注释应被剥离 */',
      '  const tpl = `第一行保留缩进',
      '    // 模板字面量内的伪注释与空格绝不可改动',
      '    /* 模板内块注释样式文本也必须原样保留 */`;',
      '  const re = /foo\\/*bar*\\/baz/gi; // 尾部注释剥离',
      '  return { tpl, ok: re.test("foo/barrr/baz") };',
    ].join('\n');
    const compactedJs = compactJsPreservingTemplates(trickyJs);
    assert.equal(compactedJs.includes('顶层行注释应被剥离'), false);
    assert.equal(compactedJs.includes('顶层块注释应被剥离'), false);
    assert.ok(compactedJs.includes('    // 模板字面量内的伪注释与空格绝不可改动'));
    const evalFn = new Function(compactedJs);
    const evalOut = evalFn();
    assert.equal(evalOut.ok, true);

    const trickyCss = '  /* 注释 */  .card {\n    content: "/* 字符串内保留 */";\n    color: #fff;\n  }\n';
    const compactedCss = compactCssPreservingStrings(trickyCss);
    assert.equal(compactedCss.includes('/* 注释 */'), false);
    assert.ok(compactedCss.includes('"/* 字符串内保留 */"'));

    const mcpHtml = buildMcpConsoleHtml();
    const mcpKb = Buffer.byteLength(mcpHtml, 'utf8') / 1024;
    assert.ok(mcpKb < 4200, `Expected compacted MCP single-file bundle < 4200 KB, got ${mcpKb.toFixed(1)} KB`);
    const scriptBlocks = [...mcpHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptBlocks.length >= 3);
    for (const [, code] of scriptBlocks) {
      if (code.trim()) new vm.Script(code);
    }
  });

  await test('6. [P1] 前端背景轮询合并与 document.hidden / 路由感知节流护栏校验', async () => {
    const biliSrc = fs.readFileSync(path.join(ROOT, 'public/views/bilibili.js'), 'utf8');
    assert.ok(biliSrc.includes('runUnifiedPeriodicTick'), 'Expected merged periodic tick in bilibili.js');
    assert.ok(biliSrc.includes('__catPeriodicConsolePollBusy'), 'Expected single-flight lock in bilibili.js');
    assert.equal(/let\s+usagePollTimer\b/.test(biliSrc), false, 'Duplicate usagePollTimer must be removed');

    for (const viewRel of [
      'public/views/bilibili.js',
      'public/views/live.js',
      'public/views/social-v2.js',
      'public/views/persona.js',
      'public/views/ncm.js',
    ]) {
      const src = fs.readFileSync(path.join(ROOT, viewRel), 'utf8');
      assert.ok(src.includes('document.hidden'), `Expected document.hidden visibility guard in ${viewRel}`);
    }
  });

  await test('7. [P2] 全仓大文件行数护栏与 OneBot MCP 抽离扩展工具完整性验证', async () => {
    const bridgeLines = countLines('src/bridge.js');
    const extLoaderLines = countLines('src/extensions-loader.js');
    const cssLines = countLines('public/styles/liquid-glass.css');
    const mcpSafeLines = countLines('src/mcp-onebot-safe.js');
    const agyLines = countLines('src/agy-client.js');
    const memLines = countLines('src/memory-sqlite.js');

    assert.ok(bridgeLines < 2000, `src/bridge.js must be < 2000 lines (got ${bridgeLines})`);
    assert.ok(extLoaderLines < 2000, `src/extensions-loader.js must be < 2000 lines (got ${extLoaderLines})`);
    assert.ok(cssLines < 7000, `public/styles/liquid-glass.css expected < 7000 lines after compaction (got ${cssLines})`);
    assert.ok(mcpSafeLines < 3600, `src/mcp-onebot-safe.js expected < 3600 lines after extraction (got ${mcpSafeLines})`);
    assert.ok(agyLines < 4400, `src/agy-client.js expected < 4400 lines (got ${agyLines})`);
    assert.ok(memLines < 7300, `src/memory-sqlite.js expected < 7300 lines (got ${memLines})`);

    const registered = new Map();
    const fakeServer = {
      tool(name, ...rest) {
        registered.set(name, rest);
      },
      registerTool(name, ...rest) {
        registered.set(name, rest);
      },
    };
    const stubCfg = {
      socialV2: { tools: {} },
      groupAdmin: { enabled: true },
      qzone: { enabled: true },
      ncmTogether: { enabled: true },
    };
    const stubDeps = {
      server: fakeServer,
      cfg: stubCfg,
      getConfig: () => stubCfg,
      agentApi: async () => ({ ok: true }),
      agentApiLongPoll: async () => ({ ok: true }),
      errorText: (e) => String(e),
      serializeModelData: (v) => JSON.stringify(v),
      RAW_SELF_KEY_ENV: 'qq:private:10001',
      SELF_KEY: 'qq:private:10001',
      SELF_KEY_DENIAL: 'denied',
      canonicalKey: (k) => String(k || ''),
      resolveBoundKey: (k) => ({ ok: true, key: String(k || 'qq:group:1') }),
      isOwnerChatSelfKeyForMcp: () => true,
      detectDefaultGroupAdminActive: () => true,
    };
    registerExtendedMediaTools(stubDeps);
    registerScheduleNcmAndAdminTools(stubDeps);

    assert.ok(registered.size >= 20, `Expected >= 20 extracted OneBot MCP tools, got ${registered.size}`);
    for (const expectedTool of [
      'qq_send_web_image',
      'qq_codex_generate_image',
      'qq_get_forward_msg',
      'wechat_pat',
      'wechat_send_file',
      'qq_reminder_add',
      'qq_reminder_list',
      'qq_reminder_remove',
      'ncm_room_join',
      'qq_group_admin',
      'qq_qzone',
    ]) {
      assert.equal(registered.has(expectedTool), true, `Missing extracted MCP tool: ${expectedTool}`);
    }
  });

  console.log(`\nAll ${passed} v3.5.0-beta.86 Round-2 optimization tests passed!`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
