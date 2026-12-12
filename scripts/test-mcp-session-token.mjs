import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import { createSnapshotAndNoticesRuntime } from '../src/bridge/social-v2-snapshot-and-notices.js';

const key = 'qq:group:123456';
const token = 'test-session-only-123456';
const reaction = { key, messageId: '-101', emojiId: '66' };
const mark = { key, throughSeq: 7 };

// Real SDK, stdio and two bridge routes. Only the local test server and a fake OneBot receive calls.
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hakimi-mcp-session-'));
  const requests = [];
  const likes = [];
  const state = {
    unread: [{ seq: 7 }, { seq: 8 }], modelSeenSeqs: new Set([7]), lastUnreadSeq: 8,
    lastReadThroughSeq: 6, wakeConfig: { infinite: true }, recentMessages: [],
  };
  const ctx = {
    ...createSnapshotAndNoticesRuntime({}),
    cfg: { socialV2: { send: { maxSendPerMinute: 8, maxSendPerHour: 60 } } },
    currentMode: 'reserved2', socialV2: { paused: false }, markReadCalledKeys: new Set(),
    agentTokenOk: (k, tok) => k === key && tok === token,
    v2SessionAllowed: k => k === key, v2ToolEnabled: () => true, modeAllowed: () => true,
    getSocialV2State: () => state, isSleepingConfigV2: () => false,
    computeWakeSafetyV2: () => ({ guaranteed: true }), ensureWakeableV2() {}, cancelReplyCheckV2() {},
    shouldBlockSilentReply: () => false, captureSendGuard: () => () => {},
    botPermissions: { evaluate: () => ({ allowed: true }) },
    bot: { setMsgEmojiLike: async (...args) => likes.push(args) }, withTimeout: p => p,
    log() {}, appendActivity() {}, saveSocialV2State() {},
  };
  const route = createSocialV2CoreRoutes(ctx);
  const server = createServer(async (req, res) => {
    const sendJson = (data, code = 200) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    try {
      const url = new URL(req.url, 'http://localhost');
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}');
      requests.push({ headers: req.headers, body, path: url.pathname, search: url.search });
      if (['/api/socialV2/react-emoji', '/api/socialV2/mark-read'].includes(url.pathname)) {
        await route(req, res, url, { readBody: async () => body, sendJson });
      } else {
        const ok = req.headers['x-agent-token'] === token;
        sendJson({ ok }, ok ? 200 : 403);
      }
    } catch (error) { sendJson({ ok: false, error: error.message }, 400); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const config = join(dir, 'config.json');
  const permissions = join(dir, 'state', 'bot-permissions.json');
  mkdirSync(join(dir, 'state'));
  writeFileSync(permissions, JSON.stringify({ global: { setGroupCard: true } }));
  writeFileSync(config, JSON.stringify({
    consolePort: server.address().port, mode: 'reserved2',
    socialV2: { enabled: true, tools: { sendVoice: true, reactEmoji: true, markRead: true } },
  }));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    unlinkSync(config);
    unlinkSync(permissions);
    rmdirSync(join(dir, 'state'));
    rmdirSync(dir);
  });
  async function connect(profile, self = key, binding = token) {
    const client = new Client({ name: 'session-binding-test', version: '1' }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath, args: [fileURLToPath(new URL('../src/mcp-onebot-safe.js', import.meta.url))],
      env: { QQ_CAT_DATA_DIR: dir, QQ_MCP_PROFILE: profile, QQ_BRIDGE_SELF_KEY: self,
        QQ_BRIDGE_AGENT_TOKEN: binding, QQ_MCP_ALLOWED_CATEGORIES: 'reactionOrRecall,voice' },
      stderr: 'ignore',
    });
    await client.connect(transport);
    t.after(() => client.close());
    const list = await client.listTools();
    assert.ok(!JSON.stringify(list).includes(token), 'tools/list must not disclose the binding');
    const tools = new Map(list.tools.map(tool => [tool.name, tool.inputSchema]));
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!JSON.stringify(result).includes(token));
      return result;
    };
    return { tools, call };
  }
  return { connect, requests, state, ctx, likes };
}

for (const profile of ['group_scoped', 'group_readonly', 'client_ls_slim']) {
  test(`bound ${profile}: reactions and read receipts use only the matching session`, async t => {
    const { connect, requests, state, ctx, likes } = await fixture(t);
    const { tools, call } = await connect(profile);
    const result = await call('qq_react_emoji', reaction);
    assert.ok(!result.isError, JSON.stringify(result.content));
    assert.ok(!(await call('qq_mark_read', mark)).isError);
    assert.deepEqual(likes, [['-101', '66', true]]);
    assert.deepEqual(state.unread, [{ seq: 8 }]);
    assert.ok(ctx.markReadCalledKeys.has(key));
    assert.equal(requests.length, 2);
    for (const { headers, body } of requests) {
      assert.equal(headers['x-agent-call'], '1');
      assert.equal(headers['x-agent-self-key'], key);
      assert.equal(headers['x-agent-token'], token);
      assert.equal(headers['x-desktop-token'], undefined);
      assert.equal(body.token, undefined);
    }
    for (const name of ['qq_react_emoji', 'qq_mark_read', 'qq_get_unread_messages']) {
      assert.ok(tools.has(name) && !tools.get(name).required?.includes('token'), name);
    }
    if (profile === 'group_readonly') assert.ok(!tools.has('qq_send_message'));
    assert.ok(!(await call('qq_mark_read', { target: 'group:123456', seq: 7, token: ' ' })).isError);
    assert.ok(!(await call('qq_react_emoji', { ...reaction, token })).isError);
    assert.ok((await call('qq_react_emoji', { ...reaction, token: 'stale' })).isError);
    assert.equal(requests.at(-1).headers['x-agent-token'], 'stale');
    assert.equal(likes.length, 2);
    const n = requests.length;
    for (const other of ['qq:group:654321', 'qq:private:123456', 'wechat:group:123456', 'invalid']) {
      assert.ok((await call('qq_react_emoji', { ...reaction, key: other })).isError);
    }
    assert.ok((await call('qq_mark_read', { ...mark, target: 'group:654321' })).isError);
    assert.ok((await call('qq_mark_read', { ...mark, extraField: true })).isError);
    assert.ok((await call('qq_mark_read', { ...mark, token: 42 })).isError);
    assert.ok((await call('qq_mark_read', { throughSeq: 7 })).isError);
    assert.equal(requests.length, n);
    ctx.v2ToolEnabled = () => false;
    assert.ok((await call('qq_react_emoji', reaction)).isError);
    assert.equal(likes.length, 2);
  });
}

test('required session tokens stay required without a complete binding', async t => {
  const { connect, requests } = await fixture(t);
  for (const [self, binding] of [[key, ''], ['', token], ['', ''], ['bili-dm:123456', token]]) {
    const { tools, call } = await connect('full', self, binding);
    assert.ok(tools.get('qq_mark_read').required.includes('token'));
    const n = requests.length;
    for (const value of [undefined, '', ' ']) assert.ok((await call('qq_mark_read', { ...mark, token: value })).isError);
    assert.equal(requests.length, n);
    const explicit = await call('qq_mark_read', { ...mark, token });
    assert.equal(!!explicit.isError, self.startsWith('bili-dm:'));
  }
});

test('bili-dm binding allows omitting token on shared-memory tools while keeping QQ tools blocked', async t => {
  const { connect, requests } = await fixture(t);
  const { tools, call } = await connect('client_ls_slim', 'bili-dm:123456', token);
  for (const name of ['qq_shared_memory_list', 'qq_shared_memory_add']) {
    assert.ok(tools.has(name) && !tools.get(name).required?.includes('token'), name);
  }
  assert.ok(tools.get('qq_mark_read').required.includes('token'));
  assert.ok(!(await call('qq_shared_memory_list', { key: 'bili-dm:123456' })).isError);
  assert.equal(requests.at(-1).headers['x-agent-token'], token);
  assert.ok(!(await call('qq_shared_memory_add', { key: 'bili-dm:123456', content: '跨端约定测试' })).isError);
  assert.equal(requests.at(-1).body.key, 'bili-dm:123456');
  const n = requests.length;
  assert.ok((await call('qq_shared_memory_list', { key: 'bili-dm:654321' })).isError);
  assert.ok((await call('qq_shared_memory_add', { key: 'qq:group:123456', content: '越权测试' })).isError);
  assert.equal(requests.length, n);
});

test('scoped text tools share the fix, preserving group IDs and aliases', async t => {
  const { connect, requests } = await fixture(t);
  const { tools, call } = await connect('group_scoped');
  for (const name of ['qq_send_message', 'qq_send_burst', 'qq_speak', 'qq_memory_append']) {
    assert.ok(tools.has(name) && !tools.get(name).required?.includes('token'), name);
  }
  assert.ok(!(await call('qq_send_message', { target: 'group:123456', text: 'test' })).isError);
  assert.equal(requests.at(-1).body.key, key);
  assert.ok(!(await call('qq_send_burst', { groupId: 123456, messages: ['test'] })).isError);
  assert.ok((await call('qq_send_burst', { groupId: 654321, messages: ['test'] })).isError);
  assert.equal(requests.length, 2);
});

test('private binding cannot be reused for a group or an unscoped admin tool', async t => {
  const { connect, requests } = await fixture(t);
  const { tools, call } = await connect('full', 'qq:private:123456');
  assert.ok(tools.get('qq_group_admin').required.includes('token'));
  assert.ok(tools.get('qq_send_burst').required.includes('token'));
  assert.ok(!(await call('qq_send_message', { key: 'private:123456', messages: ['test'] })).isError);
  assert.equal(requests.at(-1).body.key, 'qq:private:123456');
  assert.ok((await call('qq_mark_read', mark)).isError);
  assert.equal(requests.length, 1);
});
