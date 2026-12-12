#!/usr/bin/env node
/**
 * 统一全门禁校验脚本 (scripts/check-all.mjs)
 *
 * 顺序执行：
 * 1. 全项目 JS/MJS 语法静态校验 (`node --check`)
 * 2. 敏感信息隐私扫描 (`scripts/privacy-scan.mjs`)
 * 3. 全量单元测试 (`npm test`)
 * 4. 离线回放回归评测 (`scripts/prompt-replay-eval.mjs`)
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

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

console.log('[check-all] 1/4 全量语法检查 (node --check)...');
const syntaxTargets = [
  ...collectJsFiles(path.join(ROOT, 'src')),
  ...collectJsFiles(path.join(ROOT, 'public', 'views')),
  ...collectJsFiles(path.join(ROOT, 'scripts')),
  ...collectJsFiles(path.join(ROOT, 'hooks')),
  ...collectJsFiles(path.join(ROOT, 'sidecars')),
  ...collectJsFiles(path.join(ROOT, 'desktop')),
];
for (const file of syntaxTargets) {
  execFileSync(process.execPath, ['--check', file], { cwd: ROOT, stdio: 'inherit', windowsHide: true });
}
console.log(`[check-all]    语法检查通过（${syntaxTargets.length} 个文件）`);

const steps = [
  { label: '2/4 隐私扫描 (privacy-scan)', args: [path.join(ROOT, 'scripts', 'privacy-scan.mjs')] },
  { label: '4/4 离线回放评测 (eval:replay)', args: [path.join(ROOT, 'scripts', 'prompt-replay-eval.mjs')] },
];

console.log(`[check-all] ${steps[0].label}...`);
let res = spawnSync(process.execPath, steps[0].args, { cwd: ROOT, stdio: 'inherit', windowsHide: true });
if (res.status !== 0) process.exit(res.status || 1);

console.log('[check-all] 3/4 全量单元测试 (npm test)...');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const testCmd = String(pkg.scripts?.test || '');
const testFiles = testCmd.split('&&').map((s) => s.trim()).filter(Boolean);
for (const cmd of testFiles) {
  const parts = cmd.split(/\s+/);
  const args = parts[0] === 'node' ? parts.slice(1) : parts;
  const r = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit', windowsHide: true });
  if (r.status !== 0) process.exit(r.status || 1);
}

console.log(`[check-all] ${steps[1].label}...`);
res = spawnSync(process.execPath, steps[1].args, { cwd: ROOT, stdio: 'inherit', windowsHide: true });
if (res.status !== 0) process.exit(res.status || 1);

console.log('\n[check-all] ✅ 全部 4 阶段全门禁检查通过！');
