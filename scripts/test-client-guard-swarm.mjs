import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('../hooks/client-guard.mjs', import.meta.url));
const swarmTools = ['swarm', 'read_board', 'post_message', 'swarm_wait'];

function fixture(t, policy) {
  const dir = mkdtempSync(path.join(tmpdir(), 'client-guard-swarm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ security: { normalSessionPolicy: policy } }));
  mkdirSync(path.join(dir, 'state'));
  writeFileSync(path.join(dir, 'state', 'client-ls-registry.json'), JSON.stringify({ conversationIds: ['swarm-test-cat'] }));
  return (name, fields = {}) => {
    const result = spawnSync(process.execPath, [guard], {
      cwd: dir,
      env: { ...process.env, QQ_CAT_DATA_DIR: dir },
      input: JSON.stringify({ toolCall: { name }, ...fields }),
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).decision;
  };
}

test('ordinary permissive sessions allow only the named Swarm tools, not arbitrary operations', (t) => {
  const decision = fixture(t, 'permissive');
  for (const name of swarmTools) assert.equal(decision(name), 'allow', name);
  for (const name of ['swarm_unknown', 'read_board_extra', 'run_command', 'delete_file']) {
    assert.equal(decision(name), 'ask', name);
  }
});

test('ordinary conservative sessions still ask before running Swarm tools', (t) => {
  const decision = fixture(t, 'conservative');
  for (const name of swarmTools) assert.equal(decision(name), 'ask', name);
});

test('marked or registered cat sessions still deny all Swarm tools', (t) => {
  const decision = fixture(t, 'permissive');
  for (const name of swarmTools) {
    assert.equal(decision(name, { lastUserInput: '<!-- qq-cat-sandbox -->' }), 'deny', name);
    assert.equal(decision(name, { conversationId: 'swarm-test-cat' }), 'deny', name);
  }
});
