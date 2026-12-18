import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CODE_ROOT, ensureRuntimeInitialized } from '../src/runtime-paths.js';

const execFileAsync = promisify(execFile);
const pluginPath = path.join('cat-workspace', '.agents', 'plugins', 'qq-cat-runtime');
const lockError = (code = 'EBUSY') => Object.assign(new Error(code), { code });

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-init-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  ensureRuntimeInitialized(dataDir);
  return { dataDir, pluginDir: path.join(dataDir, pluginPath) };
}

test('unchanged guard and MCP files do not need a writable destination', (t) => {
  const { dataDir, pluginDir } = fixture(t);
  const copy = fs.copyFileSync;
  const write = fs.writeFileSync;
  const rename = fs.renameSync;
  const failIfPluginWrite = (fn, index) => (...args) => {
    if (typeof args[index] === 'string' && path.dirname(args[index]) === pluginDir) throw lockError();
    return fn(...args);
  };
  t.mock.method(fs, 'copyFileSync', failIfPluginWrite(copy, 1));
  t.mock.method(fs, 'writeFileSync', failIfPluginWrite(write, 0));
  t.mock.method(fs, 'renameSync', failIfPluginWrite(rename, 1));
  assert.doesNotThrow(() => ensureRuntimeInitialized(dataDir));
});

test('temporary Windows sharing errors retry without partially replacing guard or MCP files', (t) => {
  const { dataDir, pluginDir } = fixture(t);
  const hooks = path.join(pluginDir, 'hooks.json');
  const mcp = path.join(pluginDir, 'mcp_config.json');
  const originalMcp = fs.readFileSync(mcp);
  const previous = '{"old":true}\n';
  fs.writeFileSync(hooks, previous);
  fs.writeFileSync(mcp, previous);
  const rename = fs.renameSync;
  const counts = new Map([[hooks, 0], [mcp, 0]]);
  t.mock.method(fs, 'renameSync', (src, dst) => {
    if (counts.has(dst)) {
      const n = counts.get(dst);
      counts.set(dst, n + 1);
      assert.equal(fs.readFileSync(dst, 'utf8'), previous);
      if (n < 2) throw lockError(n === 0 ? 'EBUSY' : 'EPERM');
    }
    return rename(src, dst);
  });
  ensureRuntimeInitialized(dataDir);
  assert.deepEqual([...counts.values()], [3, 3]);
  assert.deepEqual(fs.readFileSync(hooks), fs.readFileSync(path.join(CODE_ROOT, pluginPath, 'hooks.json')));
  assert.deepEqual(fs.readFileSync(mcp), originalMcp);
  assert.ok(!fs.readdirSync(pluginDir).some(name => name.endsWith('.tmp')));
});

test('an already-completed concurrent write is accepted, but a stale locked guard is not', (t) => {
  const { dataDir, pluginDir } = fixture(t);
  const hooks = path.join(pluginDir, 'hooks.json');
  const expected = fs.readFileSync(path.join(CODE_ROOT, pluginPath, 'hooks.json'));
  const stale = '{"stale":true}\n';
  fs.writeFileSync(hooks, stale);
  const rename = fs.renameSync;
  let competingWriterFinished = false;
  let calls = 0;
  t.mock.method(fs, 'renameSync', (src, dst) => {
    if (dst !== hooks) return rename(src, dst);
    calls++;
    if (competingWriterFinished) fs.writeFileSync(dst, expected);
    throw lockError('EACCES');
  });
  assert.throws(() => ensureRuntimeInitialized(dataDir), { code: 'EACCES' });
  assert.ok(calls > 1 && calls <= 5);
  assert.equal(fs.readFileSync(hooks, 'utf8'), stale);
  assert.ok(!fs.readdirSync(pluginDir).some(name => name.endsWith('.tmp')));

  competingWriterFinished = true;
  calls = 0;
  ensureRuntimeInitialized(dataDir);
  assert.equal(calls, 1);
  assert.deepEqual(fs.readFileSync(hooks), expected);
  assert.ok(!fs.readdirSync(pluginDir).some(name => name.endsWith('.tmp')));
});

test('parallel process startup converges on complete runtime files and preserves user role cards', async (t) => {
  const { dataDir, pluginDir } = fixture(t);
  const customRole = path.join(dataDir, 'roles', 'custom-role.md');
  fs.writeFileSync(customRole, 'Keep this role card\n');
  fs.rmSync(path.join(pluginDir, 'hooks.json'));
  fs.rmSync(path.join(pluginDir, 'mcp_config.json'));
  const moduleUrl = new URL('../src/runtime-paths.js', import.meta.url).href;
  const code = `import { ensureRuntimeInitialized } from ${JSON.stringify(moduleUrl)}; ensureRuntimeInitialized(process.argv[1]);`;
  await Promise.all(Array.from({ length: 6 }, () => execFileAsync(process.execPath, ['--input-type=module', '-e', code, dataDir], { timeout: 10_000 })));
  for (const name of ['plugin.json', 'hooks.json', 'guard-hook.mjs']) {
    assert.deepEqual(fs.readFileSync(path.join(pluginDir, name)), fs.readFileSync(path.join(CODE_ROOT, pluginPath, name)));
  }
  const mcp = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
  assert.equal(mcp.mcpServers.onebot.env.QQ_CAT_DATA_DIR, dataDir);
  assert.ok(!fs.readdirSync(pluginDir).some(name => name.endsWith('.tmp')));
  assert.equal(fs.readFileSync(customRole, 'utf8'), 'Keep this role card\n');
});
