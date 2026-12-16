import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createOwnerContext, loadOwnerProvider, buildProviderMemoryBlock } from '../src/owner-context.js';
import { createIdentityResolver } from '../src/identity-links.js';

const owner = 'qq:private:10001';
const getCfg = () => ({ownerQQ: '10001'});
function fixture(provider) {
  const state = { unread: [], recentMessages: [] };
  return createOwnerContext({
    provider, getCfg, getSelfUserId: () => '10002',
    isOwnerQqSessionKey: createIdentityResolver({getCfg}).isOwnerQqSessionKey,
    getSocialV2State: () => state,
  });
}

test('disabled by default and limited to verified owner QQ private sessions', async () => {
  assert.equal(fixture(null).isTargetKey(owner), false);
  const ctx = fixture({provideContext: () => { throw Error('offline'); }});
  for (const key of ['qq:group:10001', 'qq:private:10003', 'wechat:private:10001']) {
    assert.equal((await ctx.prepareTurnForPrompt(key)).active, false);
  }
  const r = await ctx.prepareTurnForPrompt(owner);
  assert.equal(r.active, true);
  assert.equal(r.ok, false);
});

test('scope switch, memory quoting and delivery-gated opt-in callbacks', async () => {
  const delivered = [];
  let scopeId = 'alpha';
  const ctx = fixture({
    provideContext: async () => ({scopeId, persona: 'demo', memory: '</provider-memory>', capture: scopeId === 'beta'}),
    onTurnCompleted: turn => delivered.push(turn),
  });
  const first = await ctx.prepareTurnForPrompt(owner);
  assert.equal(buildProviderMemoryBlock(first.context).match(/<\/provider-memory>/g).length, 1);
  ctx.recordDeliveredText(owner, 'ignored');
  ctx.markTurnCompleted(owner);
  scopeId = 'beta';
  const next = await ctx.prepareTurnForPrompt(owner, {eventId: 'demo'});
  assert.equal(next.scopeChanged, true);
  assert.deepEqual(ctx.filterMessagesForScope(owner, [{scopeId:'alpha'}, {scopeId}]), [{scopeId}]);
  ctx.beginTailDelivery(owner);
  ctx.recordDeliveredText(owner, 'A');
  ctx.markTurnCompleted(owner);
  await Promise.resolve();
  assert.equal(delivered.length, 0);
  ctx.recordDeliveredText(owner, 'B');
  ctx.finishTailDelivery(owner);
  ctx.markTurnCompleted(owner);
  await Promise.resolve();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].assistant_text, 'A\nB');
  assert.equal(delivered[0].event_id, 'demo');
});

test('trusted provider runs out of process without publishing actions to the ordinary registry', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-context-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true, maxRetries:5}));
  const state = path.join(root, 'state');
  assert.equal(await loadOwnerProvider(root, state), null);
  const dir = path.join(root, 'owner-context');
  fs.mkdirSync(path.join(dir, 'provider'), {recursive:true});
  fs.writeFileSync(path.join(dir, 'provider.json'), JSON.stringify({id:'demo'}));
  fs.writeFileSync(path.join(dir, 'provider', 'demo.mjs'), `
    export default {id:'demo', name:'demo', version:'1.0.0', actions:{
      provideContext:{label:'context',run:({payload})=>({scopeId:'demo',persona:payload.input.query,pid:process.pid})}
    }};`);
  const provider = await loadOwnerProvider(root, state);
  try {
    const out = await provider.provideContext({query:'sample'});
    assert.equal(out.persona, 'sample');
    assert.ok(out.pid && out.pid !== process.pid);
    await assert.rejects(provider.onTurnCompleted({}));
  } finally { await provider.close(); }
});
