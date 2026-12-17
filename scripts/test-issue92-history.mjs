import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';

const key = 'qq:private:112233';
const otherKey = 'qq:private:445566';
const token = 'test-bound-session-112233';
const name = 'qq_get_history_context';

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hakimi-history-'));
  const requests = [];
  const lookups = [];
  const stateReads = [];
  const state = { recentMessages: [
    { messageId: 123, plain: 'before', scopeId: 'current' },
    { messageId: '-200', plain: 'anchor', scopeId: 'current', media: [{ path: 'must-not-export' }] },
    { messageId: -201, plain: 'do not return recalled', scopeId: 'current', recalled: true },
    { messageId: -300, plain: 'do not cross owner scope', scopeId: 'another' },
    { messageId: 456, plain: 'after', scopeId: 'current' },
  ] };
  const route = createSocialV2CoreRoutes({
    agentTokenOk: (id, supplied) => id === key && supplied === token,
    v2SessionAllowed: (id) => id === key,
    v2ToolEnabled: (tool) => tool === 'getRecent',
    getSocialV2State: (id) => {
      stateReads.push(id);
      assert.equal(id, key);
      return state;
    },
    ownerContext: {
      isTargetKey: (id) => id === key,
      filterMessagesForScope: (_id, messages) => messages.filter((m) => m.scopeId === 'current'),
    },
    sqliteMemory: {
      getHistoryContext: (options) => { lookups.push(options); return { ok: true, anchorId: options.eventId, items: [{ text: 'disk' }] }; },
      listHistoryPage: (options) => { lookups.push(options); return { ok: true, items: [{ text: 'page' }] }; },
    },
  });
  const server = createServer(async (req, res) => {
    const sendJson = (data, code = 200) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    try {
      const url = new URL(req.url, 'http://localhost');
      requests.push({ params: url.searchParams, token: req.headers['x-agent-token'] });
      if (!await route(req, res, url, { sendJson })) sendJson({ ok: false }, 404);
    } catch (err) { sendJson({ ok: false, error: err.message }, 500); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  mkdirSync(join(dir, 'state'));
  writeFileSync(join(dir, 'state', 'mode.json'), '{"mode":"reserved2"}');
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ consolePort: port, socialV2: { enabled: true } }));
  const client = new Client({ name: 'issue-92-history-test', version: '1' }, { capabilities: {} });
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/mcp-onebot-safe.js', import.meta.url))],
    env: {
      QQ_CAT_DATA_DIR: dir, QQ_MCP_PROFILE: 'client_ls_slim',
      QQ_BRIDGE_SELF_KEY: key, QQ_BRIDGE_AGENT_TOKEN: token, QQ_MCP_ALLOWED_CATEGORIES: 'read',
    },
    stderr: 'ignore',
  }));
  async function call(args) {
    const result = await client.callTool({ name, arguments: { key, ...args } });
    if (result.isError) return result;
    return JSON.parse(result.content[0].text);
  }
  return { client, call, requests, lookups, stateReads, port };
}

test('actual client-ls MCP tool locates QQ snapshot messageId before eventId, and preserves session/owner scope', async (t) => {
  const f = await fixture(t);
  const tool = (await f.client.listTools()).tools.find((candidate) => candidate.name === name);
  assert.ok(tool?.inputSchema?.properties?.messageId, 'messageId advertised by real slim profile');
  assert.ok(!JSON.stringify(tool).includes(token), 'schema must not expose the session token');

  const result = await f.call({ messageId: '-200', eventId: 22, before: 1, after: 1 });
  assert.equal(result.source, 'recent');
  assert.equal(result.anchorMessageId, '-200');
  assert.deepEqual(result.items.map((i) => i.text), ['before', 'anchor', 'after']);
  assert.ok(!JSON.stringify(result).includes('must-not-export'));
  assert.equal(f.requests.at(-1).token, token);
  assert.equal(f.requests.at(-1).params.get('messageId'), '-200');
  assert.equal(f.lookups.length, 0);
  assert.equal((await f.call({ messageId: -200, before: 0, after: 0 })).items.length, 1);

  for (const id of [-300, -201, -999]) {
    const nf = await f.call({ messageId: id });
    assert.equal(nf.isError, true);
    assert.match(nf.content[0].text, /message_not_found_in_scope/);
  }
  assert.equal(f.lookups.length, 0, 'not found must not broaden to unanchored history pagination');
  const beforeWrongScope = f.stateReads.length;
  assert.equal((await f.call({ key: otherKey, messageId: '-200' })).isError, true);
  assert.equal(f.stateReads.length, beforeWrongScope);
  assert.equal((await f.call({ token: 'wrong', messageId: '-200' })).isError, true);
  assert.equal(f.stateReads.length, beforeWrongScope);
});

test('messageId validates safely, existing database eventId and paging remain compatible', async (t) => {
  const f = await fixture(t);
  for (const invalid of ['0x7', '1e3', '9007199254740992', 1.5, null]) {
    const response = await f.call({ messageId: invalid });
    assert.equal(response.isError, true);
  }
  assert.equal(f.stateReads.length, 0);
  const unauthorized = await fetch(`http://127.0.0.1:${f.port}/api/socialV2/history-context?key=${encodeURIComponent(otherKey)}&messageId=-200`, { headers: { 'x-agent-token': token } });
  assert.equal(unauthorized.status, 403);
  const invalidRoute = await fetch(`http://127.0.0.1:${f.port}/api/socialV2/history-context?key=${encodeURIComponent(key)}&messageId=1e3`, { headers: { 'x-agent-token': token } });
  assert.equal(invalidRoute.status, 400);
  assert.equal(f.stateReads.length, 0);

  const byEvent = await f.call({ messageId: -999, eventId: 33, before: 1 });
  assert.deepEqual({ anchorId: byEvent.anchorId, items: byEvent.items }, { anchorId: 33, items: [{ text: 'disk' }] });
  assert.deepEqual(f.lookups.at(-1), { scope: key, eventId: 33, before: 1, after: 6 });
  assert.equal((await f.call({ eventId: 22 })).anchorId, 22);
  assert.deepEqual((await f.call({ beforeId: 12, limit: 3 })).items, [{ text: 'page' }]);
  assert.deepEqual(f.lookups.at(-1), { scope: key, beforeId: 12, beforeTs: 0, limit: 3 });
});
