import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { createConsoleAdminTransportsAndRolesRoutes } from '../src/routes/console-admin-transports-and-roles.js';
import { createConfigAndTokenGuard } from '../src/bridge/config-and-token-guard.js';
import { createIdentityResolver } from '../src/identity-links.js';

test('WeChat status does no contact work; paged contact lookup resolves owner once', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-pagination-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const mapping = path.join(root, 'wechat-id-map.json');
  const entries = {};
  for (let i = 1; i <= 5000; i++) {
    const key = 'synthetic_' + String(i).padStart(4, '0');
    entries['p:' + key] = { id: i, wxid: key, name: i === 4999 ? 'ZZ Contact at tail' : key };
  }
  entries['g:synthetic_group'] = { id: 5001, wxid: 'synthetic_group', name: 'Synthetic Group', is_group: true };
  entries['p:system'] = { id: 5002, name: '微信团队' };
  fs.writeFileSync(mapping, JSON.stringify({ entries }));
  const cfg = {
    ownerQQ: '1', wechat: { enabled: false, ownerWechatId: 'synthetic_0002' },
    allow: { private: ['wechat:private:3', 'qq:private:4'], groups: ['wechat:group:5001'] },
    deny: { private: ['wechat:private:2'] },
  };
  let diskOwnerLoads = 0;
  let resolverCalls = 0;
  let permissionCalls = 0;
  const identity = createIdentityResolver({
    getCfg: () => cfg,
    getWechatIdMap: () => {
      diskOwnerLoads++;
      return JSON.parse(fs.readFileSync(mapping, 'utf8')).entries;
    },
  });
  const guard = createConfigAndTokenGuard({ ROOT: root, log() {}, resolveOwnerWechatUid: identity.resolveOwnerWechatUid });
  const handler = createConsoleAdminTransportsAndRolesRoutes({
    ROOT: root, STATE_DIR: root, cfg,
    resolveOwnerWechatUid: snapshot => { resolverCalls++; return identity.resolveOwnerWechatUid(snapshot); },
    allowed: (...args) => { permissionCalls++; return guard.allowed(...args); },
    readConfigObject: () => ({}),
    atomicWriteJson: (file, data) => fs.writeFileSync(file, JSON.stringify(data)),
    log() {},
  });
  const server = http.createServer(async (req, res) => {
    const handled = await handler(req, res, new URL(req.url, 'http://localhost'), {
      async readBody() {
        let data = '';
        for await (const chunk of req) data += chunk;
        return JSON.parse(data);
      },
      sendJson(payload, status = 200) { res.statusCode = status; res.end(JSON.stringify(payload)); },
    });
    if (!handled) { res.statusCode = 404; res.end(); }
  });
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const api = (endpoint, opts) => fetch(`http://127.0.0.1:${server.address().port}${endpoint}`, opts);
  const json = async (...args) => (await api(...args)).json();

  const startStatus = performance.now();
  const status = await json('/api/wechat/status');
  t.diagnostic(`5,001 synthetic chats: lightweight status ${(performance.now() - startStatus).toFixed(1)} ms including HTTP`);
  assert.equal(status.config.enabled, false);
  assert.deepEqual(status.discoveredChats, []);
  assert.equal(resolverCalls, 0);
  assert.equal(diskOwnerLoads, 0);
  assert.equal(permissionCalls, 0);

  const startPage = performance.now();
  const first = await json('/api/wechat/discovered-chats');
  t.diagnostic(`5,001 synthetic chats: paged contacts ${(performance.now() - startPage).toFixed(1)} ms including HTTP`);
  assert.equal(first.total, 5001);
  assert.equal(first.pageSize, 50);
  assert.equal(first.discoveredChats.length, 50);
  assert.equal(first.discoveredChats[0].id, '5001');
  assert.equal(first.discoveredChats[0].whitelisted, true);
  assert.equal(first.discoveredChats.find(x => x.id === '1').whitelisted, false, 'QQ identity cannot authorize WeChat');
  assert.equal(first.discoveredChats.find(x => x.id === '2').whitelisted, false, 'deny overrides WeChat owner');
  assert.equal(first.discoveredChats.find(x => x.id === '3').whitelisted, true);
  assert.equal(first.discoveredChats.find(x => x.id === '4').whitelisted, false, 'QQ platform entries do not apply');
  assert.equal(resolverCalls, 1);
  assert.equal(diskOwnerLoads, 0);
  assert.equal(permissionCalls, 50);
  for (const headers of [{ 'x-agent-token': 'test' }, { 'x-agent-call': '1' }]) {
    assert.equal((await api('/api/wechat/discovered-chats', { headers })).status, 403);
  }
  const outOfRange = await json('/api/wechat/discovered-chats?page=9999999');
  assert.equal(outOfRange.page, 101);
  assert.equal(outOfRange.discoveredChats.length, 1);
  const found = await json('/api/wechat/discovered-chats?q=ZZ%20Contact');
  assert.deepEqual(found.discoveredChats.map(x => x.id), ['4999']);
  assert.ok(!('wxid' in found.discoveredChats[0]));

  const cfgResult = await json('/api/wechat/config', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ config: { enabled: false, ownerWechatId: 'synthetic_4999' } }),
  });
  assert.deepEqual(cfgResult.discoveredChats, []);
  const updatedOwner = await json('/api/wechat/discovered-chats?q=ZZ%20Contact');
  assert.equal(updatedOwner.discoveredChats[0].isOwner, true);
  entries['p:synthetic_4999'].id = 6000;
  fs.writeFileSync(mapping, JSON.stringify({ entries }));
  const fresh = await json('/api/wechat/discovered-chats?q=ZZ%20Contact');
  assert.equal(fresh.discoveredChats[0].id, '6000');
  assert.equal(fresh.discoveredChats[0].isOwner, true, 'fresh map, not a stale permission snapshot');

  const legacy = await json('/api/wechat/status?includeContacts=1');
  assert.equal(legacy.discoveredChats.length, 5001);
  assert.equal(diskOwnerLoads, 0, 'not even legacy status rereads the map per contact');
});
