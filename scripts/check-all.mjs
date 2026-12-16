#!/usr/bin/env node
/**
 * 统一全门禁校验脚本 (scripts/check-all.mjs) — 支持多核并发语法校验与多进程测试池
 *
 * 顺序执行：
 * 1. 全项目 JS/MJS 语法静态校验（按 CPU 核数并发执行 `node --check`）
 * 2. 敏感信息隐私扫描 (`scripts/privacy-scan.mjs`)
 * 3. 全量单元测试 (`npm test`，默认按多核并发池调度，传入 `--serial` 可切回串行)
 * 4. 离线回放回归评测 (`scripts/prompt-replay-eval.mjs`)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const serialMode = argv.includes('--serial');
const syntaxOnly = argv.includes('--syntax-only');

const cpuCount = typeof os.availableParallelism === 'function'
  ? os.availableParallelism()
  : (os.cpus()?.length || 4);
const SYNTAX_CONCURRENCY = serialMode ? 1 : Math.min(12, Math.max(4, cpuCount));
const TEST_CONCURRENCY = serialMode ? 1 : Math.min(6, Math.max(2, cpuCount - 1));

function collectJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'vendor' || ent.name === 'node_modules' || ent.name === 'fixtures') continue;
      collectJsFiles(full, out);
    } else if (ent.isFile() && /\.(?:js|mjs)$/.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

function runNodeAsync(args) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('close', (code, signal) => {
      resolve({
        code: code ?? (signal ? 1 : 0),
        signal,
        elapsedMs: Math.round(performance.now() - t0),
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
    child.on('error', (err) => {
      resolve({
        code: 1,
        signal: null,
        elapsedMs: Math.round(performance.now() - t0),
        stdout: '',
        stderr: String(err?.stack || err),
      });
    });
  });
}

async function runPool(items, concurrency, workerFn) {
  let cursor = 0;
  let aborted = false;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!aborted) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) break;
      const ok = await workerFn(items[idx], idx);
      if (ok === false) {
        aborted = true;
        break;
      }
    }
  });
  await Promise.all(workers);
  return !aborted;
}

const checkStartAt = performance.now();
console.log(`[check-all] 1/4 全量语法检查 (node --check, 并发=${SYNTAX_CONCURRENCY})...`);
const syntaxTargets = [
  ...collectJsFiles(path.join(ROOT, 'src')),
  ...collectJsFiles(path.join(ROOT, 'public', 'views')),
  ...collectJsFiles(path.join(ROOT, 'scripts')),
  ...collectJsFiles(path.join(ROOT, 'hooks')),
  ...collectJsFiles(path.join(ROOT, 'sidecars')),
  ...collectJsFiles(path.join(ROOT, 'desktop')),
];

const syntaxT0 = performance.now();
const syntaxOk = await runPool(syntaxTargets, SYNTAX_CONCURRENCY, async (file) => {
  const r = await runNodeAsync(['--check', file]);
  if (r.code !== 0) {
    console.error(`\n[check-all] ❌ 语法检查失败: ${path.relative(ROOT, file)}`);
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    return false;
  }
  return true;
});
if (!syntaxOk) process.exit(1);
console.log(`[check-all]    语法检查通过（${syntaxTargets.length} 个文件，耗时 ${Math.round(performance.now() - syntaxT0)}ms）`);

const LINE_BUDGET_RULES = [
  { rel: 'src/bridge.js', maxExclusive: 2000 },
  { rel: 'src/extensions-loader.js', maxExclusive: 2000 },
  { rel: 'src/bridge/mux-and-notice-runtime.js', maxExclusive: 2000 },
  { rel: 'src/bridge/wake-prompt-and-scheduler.js', maxExclusive: 2450 },
  { rel: 'src/client-ls-runner.js', maxExclusive: 1800 },
  { rel: 'src/whale-wechat-adapter.js', maxExclusive: 2250 },
  { rel: 'src/trpg-dice.js', maxExclusive: 2200 },
  { rel: 'src/tabletop-games.js', maxExclusive: 1900 },
  { rel: 'src/external-chat-backend.js', maxExclusive: 2300 },
  { rel: 'src/mcp-onebot-safe.js', maxExclusive: 2400 },
  { rel: 'src/onebot-client.js', maxExclusive: 2150 },
  { rel: 'src/routes/social-v2-core.js', maxExclusive: 1200 },
  { rel: 'src/routes/social-v2-wake-and-wait.js', maxExclusive: 2150 },
  { rel: 'src/routes/social-v2-media.js', maxExclusive: 1750 },
  { rel: 'src/routes/console-admin.js', maxExclusive: 1900 },
  { rel: 'src/routes/slang-admin-routes.js', maxExclusive: 800 },
  { rel: 'src/slang-packs.js', maxExclusive: 800 },
  { rel: 'src/agy-client.js', maxExclusive: 2600 },
  { rel: 'src/memory-sqlite.js', maxExclusive: 3450 },
  { rel: 'public/console.html', maxExclusive: 1150 },
  { rel: 'public/views/router.js', maxExclusive: 3150 },
  { rel: 'public/views/persona.js', maxExclusive: 3950 },
  { rel: 'public/views/onboarding.js', maxExclusive: 3400 },
  { rel: 'public/views/market.js', maxExclusive: 2650 },
  { rel: 'public/views/memory.js', maxExclusive: 2500 },
  { rel: 'public/views/liquid-glass.js', maxExclusive: 2800 },
  { rel: 'public/views/social-v2.js', maxExclusive: 2500 },
  { rel: 'public/views/updater-shared.js', maxExclusive: 2200 },
  { rel: 'public/styles/liquid-glass.css', maxInclusive: 9000 },
];

for (const rule of LINE_BUDGET_RULES) {
  const full = path.join(ROOT, rule.rel);
  if (!fs.existsSync(full)) continue;
  const content = fs.readFileSync(full, 'utf8');
  const lines = content.endsWith('\n') ? content.split('\n').length - 1 : content.split('\n').length;
  const limitText = rule.maxInclusive ? `<= ${rule.maxInclusive}` : `< ${rule.maxExclusive}`;
  const violated = rule.maxInclusive ? (lines > rule.maxInclusive) : (lines >= rule.maxExclusive);
  if (violated) {
    console.error(`[check-all] ❌ 架构行数护栏超限: ${rule.rel} 当前 ${lines} 行（要求 ${limitText} 行），请按职责拆分子模块！`);
    process.exit(1);
  }
}
console.log(`[check-all]    架构行数护栏通过（${LINE_BUDGET_RULES.length} 个核心巨型文件均在预算内）`);

if (syntaxOnly) {
  process.exit(0);
}

console.log('[check-all] 2/4 隐私扫描 (privacy-scan)...');
let res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'privacy-scan.mjs')], {
  cwd: ROOT,
  stdio: 'inherit',
  windowsHide: true,
});
if (res.status !== 0) process.exit(res.status || 1);

console.log(`[check-all] 3/4 全量单元测试 (npm test, 并发=${TEST_CONCURRENCY})...`);
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const testCmd = String(pkg.scripts?.test || '');
const testFiles = testCmd.split('&&').map((s) => s.trim()).filter(Boolean);

if (serialMode) {
  for (const cmd of testFiles) {
    const parts = cmd.split(/\s+/);
    const args = parts[0] === 'node' ? parts.slice(1) : parts;
    const r = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit', windowsHide: true });
    if (r.status !== 0) process.exit(r.status || 1);
  }
} else {
  let doneCount = 0;
  const testT0 = performance.now();
  const allTestsOk = await runPool(testFiles, TEST_CONCURRENCY, async (cmd) => {
    const parts = cmd.split(/\s+/);
    const args = parts[0] === 'node' ? parts.slice(1) : parts;
    const label = args[args.length - 1] || cmd;
    const r = await runNodeAsync(args);
    doneCount += 1;
    if (r.code !== 0) {
      console.error(`\n[check-all] ❌ 测试失败 [${doneCount}/${testFiles.length}] ${label} (${r.elapsedMs}ms):`);
      if (r.stdout) process.stdout.write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      return false;
    }
    console.log(`[check-all]    ✔ [${doneCount}/${testFiles.length}] ${label} (${r.elapsedMs}ms)`);
    return true;
  });
  if (!allTestsOk) process.exit(1);
  console.log(`[check-all]    全部 ${testFiles.length} 组测试通过（总耗时 ${(Math.round((performance.now() - testT0) / 100) / 10)}s）`);
}

console.log('[check-all] 4/4 离线回放评测 (eval:replay)...');
res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'prompt-replay-eval.mjs')], {
  cwd: ROOT,
  stdio: 'inherit',
  windowsHide: true,
});
if (res.status !== 0) process.exit(res.status || 1);

console.log(`\n[check-all] ✅ 全部 4 阶段全门禁检查通过！（总耗时 ${(Math.round((performance.now() - checkStartAt) / 100) / 10)}s）`);
