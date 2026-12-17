import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { detectDefaultNcmActive, resolveMcpToolRegistrationPolicy } from '../src/mcp-onebot-safe.js';
import { sniffWakePromptIntents } from '../src/v2-hybrid-speedup.js';
import { executeExternalChatTurn } from '../src/external-chat-backend.js';

const sniff = (text, options = {}) => sniffWakePromptIntents({
  unreadMessages: [{ plain: text }], ...options,
});

test('当前闲聊不携带听歌/闹钟意图，关闭通用懒加载或历史提到过也不影响', () => {
  for (const lazyEnabled of [true, false]) {
    const casual = sniff('我刚打开网易云，今天挺开心的', {
      lazyEnabled,
      contextQuery: '猫猫 提醒我喝水',
      recentMessages: [{ text: '提醒我喝水，再帮我推荐一首好听的歌' }],
    });
    assert.equal(casual.needsSongTools, false);
    assert.equal(casual.needsReminder, false);
    assert.equal(casual.needsOwnerControl, false);
    assert.equal(sniff('给我推荐一首好听的歌吧', { lazyEnabled }).needsSongTools, true);
    assert.equal(sniff('帮我放一首晴天', { lazyEnabled }).needsSongTools, true);
    assert.equal(sniff('https://163cn.tv/demo', { lazyEnabled }).needsSongTools, true);
    assert.equal(sniff('明早八点提醒我浇花', { lazyEnabled }).needsReminder, true);
    assert.equal(sniff('取消闹钟', { lazyEnabled }).needsReminder, true);
    assert.equal(sniff('晚安', { lazyEnabled }).needsOwnerControl, true);
    assert.equal(sniff('改成8点', { lazyEnabled, recentMessages: [{ text: '提醒我浇花' }] }).needsReminder, true);
  }
});

test('网易云一起听关闭则任何 MCP 配置均不注册；缓存文件不等于登录', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ncm-catalog-'));
  try {
    const dir = path.join(root, 'state');
    fs.mkdirSync(dir);
    const state = path.join(dir, 'ncm-together.json');
    fs.writeFileSync(state, JSON.stringify({ songCards: { demo: true }, account: null }));
    assert.equal(detectDefaultNcmActive({}, root), false);
    fs.writeFileSync(state, JSON.stringify({ cookie: 'test-fixture', account: { id: 1 } }));
    assert.equal(detectDefaultNcmActive({}, root), true);
    assert.equal(detectDefaultNcmActive({ ncm: { enabled: false } }, root), false);
    for (const mcpProfile of ['full', 'client_ls_slim', 'group_scoped', 'group_readonly']) {
      const opts = { mcpProfile, selfKey: '', ncmEnabled: false, ncmActive: true };
      assert.equal(resolveMcpToolRegistrationPolicy('ncm_room_status', opts).reason, 'ncmPhysicalOff');
      assert.equal(resolveMcpToolRegistrationPolicy('music_listen', opts).allowed, true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('外部 API 实际请求不随闲聊带闹钟；明确请求时正常提供', async () => {
  async function getRequest(text, enableBuiltinTools) {
    let captured;
    const snapshot = { readThroughSeq: 8, messages: [{ plain: text }] };
    await executeExternalChatTurn({
      provider: 'openai-compat',
      extCfg: { openaiBaseUrl: 'https://example.invalid', openaiApiKey: 'fixture', openaiModel: 'test-model' },
      enableBuiltinTools,
      sessionKey: 'private:10001',
      boundToken: 'fixture-bound',
      promptText: `【目标会话】private:10001\n【本次消息快照】${JSON.stringify(snapshot)}\n本轮勿把闹钟指引当成用户输入。`,
      fetchImpl: async (_url, init) => {
        captured = JSON.parse(init.body);
        return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: '<cat-reply seq="8">好</cat-reply>' } }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    assert.ok(captured);
    return captured;
  }
  for (const mode of ['auto', true]) {
    const casual = await getRequest('现在几点了？', mode);
    assert.ok(casual.tools.some((t) => t.function.name === 'get_current_time'));
    assert.ok(!casual.tools.some((t) => t.function.name === 'qq_reminder_add'));
    assert.doesNotMatch(casual.messages[0].content, /设闹钟|qq_reminder_add/);
    const reminder = await getRequest('明早8点提醒我浇花', mode);
    assert.ok(reminder.tools.some((t) => t.function.name === 'qq_reminder_add'));
  }
});
