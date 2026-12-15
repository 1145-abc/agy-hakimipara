// 发布前隐私与敏感信息扫描（离线、只读、不联网）。
//
// 用法：
//   node scripts/privacy-scan.mjs                # 扫描当前工作树（git ls-files + 未忽略新文件）
//   node scripts/privacy-scan.mjs --tracked-only # 只扫 git 已跟踪文件
//   node scripts/privacy-scan.mjs --history      # 追加扫描全部 git 历史（发布前必跑）
//   node scripts/privacy-scan.mjs --json         # 机读输出

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RULES_FILE = path.join(__dirname, 'privacy-rules.json');
const args = process.argv.slice(2);
const trackedOnly = args.includes('--tracked-only');
const withHistory = args.includes('--history');
const asJson = args.includes('--json');

const DEFAULT_RULES = {
  comment: '默认隐私扫描规则。个人附加规则请写入 scripts/privacy-rules.json（已被 .gitignore 忽略）。',
  deny: [
    { name: '本机绝对路径（Windows 用户目录）', pattern: '[A-Za-z]:\\\\Users\\\\[^\\\\"\'`<>]{2,}', flags: 'i', reject: rejectUserDirPath },
    { name: '本机绝对路径（非系统盘的顶层目录）', pattern: '(?<![A-Za-z0-9])(?!C:)[A-Za-z]:\\\\[^\\\\"\'`|<>]{2,}\\\\', flags: 'i', reject: rejectWindowsPathShape },
    { name: 'QQ 号/群号（9-10 位连续数字）', pattern: '(?<![0-9])[1-9][0-9]{8,9}(?![0-9])', flags: '' },
    { name: '疑似令牌/密钥（高熵串）', pattern: '(?<![0-9a-zA-Z])[0-9a-zA-Z_-]{32,}(?![0-9a-zA-Z])', flags: '', requireNonHex: true },
    { name: '疑似凭据赋值（有实际值）', pattern: '(?:access[_-]?token|api[_-]?key|password|passwd|secret)["\']?\\s*[:=]\\s*["\']?[A-Za-z0-9_\\-./+=]{12,}', flags: 'i' },
    { name: '私钥头', pattern: '-----BEGIN [A-Z ]*PRIVATE KEY-----', flags: '' },
    { name: '带凭据的 URL', pattern: 'https?://[^/\\s:@]+:[^/\\s:@]+@', flags: 'i' },
  ],
  denyFiles: ['config.json', 'state/', 'audio/', '*.log', '*.bak', '*.bak-*', 'roles/*.md.bak*', '*credentials*.json'],
  allowPaths: [
    'scripts/privacy-',
    'config.example.json',
    'package-lock.json',
    'src/sensitive.js',
    'docs/guides/PRIVACY.md',
    'assets/logo.svg',
  ],
  // 精细化「文件 + 规则」豁免：不再整文件放行源码或测试文件，
  // 确保任何文件（包括 scripts/test-*）一旦混入真实 QQ 号、本机路径或高熵密钥都会立即报警！
  allowFileRules: [
    { path: 'src/bridge.js', rules: ['疑似凭据赋值（有实际值）'] },
    { path: 'src/onebot-client.js', rules: ['疑似凭据赋值（有实际值）'] },
    { path: 'src/agy-client.js', rules: ['疑似凭据赋值（有实际值）'] },
    { path: 'src/external-chat-backend.js', rules: ['疑似凭据赋值（有实际值）'] },
    { path: 'src/web-search.js', rules: ['疑似凭据赋值（有实际值）'] },
    { path: 'src/bili-client.js', rules: ['疑似凭据赋值（有实际值）'] },
    { path: 'src/ncm-together.js', rules: ['疑似令牌/密钥（高熵串）'] },
    { path: 'public/console.html', rules: ['疑似凭据赋值（有实际值）'] },
    { path: 'public/views/onboarding.js', rules: ['疑似凭据赋值（有实际值）'] },
    { path: 'scripts/test-onebot-client.mjs', rules: ['疑似凭据赋值（有实际值）'] },
    { path: 'scripts/test-agy-client.mjs', rules: ['疑似凭据赋值（有实际值）'] },
    { path: 'scripts/test-issue-30-openai-gemini-backend.mjs', rules: ['疑似凭据赋值（有实际值）'] },
    { path: 'scripts/test-qq-model-view.mjs', rules: ['疑似凭据赋值（有实际值）'] },
    { path: 'scripts/test-bili-client.mjs', rules: ['疑似凭据赋值（有实际值）'] },
    { path: 'scripts/test-shared-memory.mjs', rules: ['疑似凭据赋值（有实际值）'] },
    { path: 'market-catalog/src/fluidsynth-composer/index.mjs', rules: ['疑似凭据赋值（有实际值）'] },
  ],
};

function rejectWindowsPathShape(value) {
  return (/[<>…]|\.\.\./.test(value)
    || /^[A-Za-z]:\\\//.test(value)
    || /[\\/](?:path|xxx|example|custom)[\\/]/i.test(value)
    || /[*?|]/.test(value)
    || /^[dDsSwW]:\\\+/.test(value)
    || /\\[sSdDwWnNtT][([*+?\\/]/.test(value)
    || /\\[nrt]\s/.test(value));
}

function rejectUserDirPath(value) {
  return (rejectWindowsPathShape(value)
    || /[\\/](?:someone|x|user|username|example|名字|用户名)(?:[\\/]|$)/i.test(value));
}

function loadRules() {
  if (!fs.existsSync(RULES_FILE)) return { ...DEFAULT_RULES, fromFile: false };
  try {
    const raw = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8').replace(/^\uFEFF/, ''));
    return {
      ...DEFAULT_RULES,
      ...raw,
      deny: [...(raw.deny ?? []), ...DEFAULT_RULES.deny],
      denyFiles: [...(raw.denyFiles ?? []), ...DEFAULT_RULES.denyFiles],
      allowPaths: [...(raw.allowPaths ?? []), ...DEFAULT_RULES.allowPaths],
      allowFileRules: [...(raw.allowFileRules ?? []), ...DEFAULT_RULES.allowFileRules],
      fromFile: true,
    };
  } catch (error) {
    console.error(`[privacy-scan] 无法解析 ${RULES_FILE}：${error?.message ?? error}`);
    process.exit(2);
  }
}

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.npm-cache', '.cache', 'dist', 'build', 'coverage',
  'state', 'audio', 'assets/vendor',
]);

function readGitignorePatterns() {
  let text = '';
  try { text = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8'); } catch { return []; }
  const out = [];
  for (let line of text.split('\n')) {
    line = line.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const p = line.replace(/^\//, '').replace(/\/$/, '');
    if (!p) continue;
    const hasSlash = p.includes('/');
    const base = hasSlash ? p : path.basename(p);
    const baseRe = globToRe(hasSlash ? p : base).source;
    try {
      out.push(hasSlash
        ? new RegExp(`(?:^|/)${baseRe}(?:/|$)`)
        : new RegExp(`(?:^|/)${baseRe}$`));
    } catch {}
  }
  return out;
}

function listFiles() {
  const git = (a) => {
    const res = spawnSync('git', a, { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    if (res.error || res.status !== 0) return null;
    return (res.stdout ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
  };
  const tracked = git(['ls-files']);
  if (tracked) {
    if (trackedOnly) return { files: tracked, via: 'git ls-files' };
    const others = git(['ls-files', '--others', '--exclude-standard']) ?? [];
    const combined = [...new Set([...tracked, ...others])];
    if (combined.length > 0) return { files: combined, via: 'git ls-files' };
  }
  const ignores = readGitignorePatterns();
  const out = [];
  const seen = new Set();
  const MAX_DEPTH = 24;
  const MAX_FILE_BYTES = 8 * 1024 * 1024;
  const walk = (dir, rel, depth) => {
    if (depth > MAX_DEPTH) return;
    let real;
    try { real = fs.realpathSync(dir); } catch { return; }
    if (seen.has(real)) return;
    seen.add(real);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (SKIP_DIRS.has(e.name) || SKIP_DIRS.has(childRel)) continue;
      if (ignores.some((re) => re.test(childRel) || re.test(`${childRel}/`))) continue;
      const abs = path.join(dir, e.name);
      let st = null;
      try { st = fs.lstatSync(abs); } catch { continue; }
      if (st.isSymbolicLink() || (st.attributes !== undefined && (st.attributes & 0x400) !== 0)) continue;
      if (st.isDirectory()) walk(abs, childRel, depth + 1);
      else if (st.isFile() && st.size <= MAX_FILE_BYTES) out.push(childRel);
    }
  };
  walk(ROOT, '', 0);
  return { files: out, via: `目录遍历（跳过 ${seen.size} 个真实目录）` };
}

const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.webm', '.wav', '.mp3', '.ico', '.zip', '.tgz', '.exe', '.dll', '.node', '.woff', '.woff2', '.ttf', '.zstd']);

function looksBinary(buf) {
  const n = Math.min(buf.length, 4096);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function mask(snippet) {
  const s = String(snippet).replace(/[\r\n]+/g, ' ').trim();
  if (s.length <= 12) return s.replace(/./g, '*');
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

function globToRe(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*');
  return new RegExp(`^${esc}$`);
}

function isNoise(value, rule) {
  if (rule.requireNonHex && /^[0-9a-f]+$/i.test(value)) return true;
  if (/^[A-Z0-9_-]+$/.test(value)) return true;
  if (/^[a-z0-9._-]+$/.test(value)) return true;
  // camelCase / PascalCase 代码标识符（不含数字的纯字母长标识符，或以 V1/V2 结尾的函数名）
  if (/^[A-Za-z_]+(?:V[12])?$/.test(value)) return true;
  // 纯时间戳/常见端口/示例占位号与公开官方交流反馈群号 (1139415109)
  if (rule.name?.includes('QQ 号') && /^(?:1000000\d{2}|123456789\d?|987654321\d?|10{8,9}|2147483647|1000000000|3600000000|1139415109)$/.test(value)) return true;
  if (/^[A-Za-z0-9]+$/.test(value) && !(/[a-z]/.test(value) && /[A-Z]/.test(value) && /[0-9]/.test(value))) return true;
  return false;
}

const rules = loadRules();
const listed = listFiles();
const files = listed.files;
if (!files.length) {
  console.error('[privacy-scan] 没有拿到任何文件（目录遍历失败或仓库为空）');
  process.exit(2);
}

const allowRe = rules.allowPaths.map((p) => (p.includes('*') ? globToRe(p) : new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&')}`)));
const denyFileRes = rules.denyFiles.map((p) => ({ glob: p, re: globToRe(p) }));

function isRuleAllowedForFile(normalizedPath, ruleName) {
  for (const item of rules.allowFileRules || []) {
    if (normalizedPath === item.path || normalizedPath.startsWith(`${item.path}/`)) {
      if (Array.isArray(item.rules) && item.rules.includes(ruleName)) return true;
    }
  }
  return false;
}

const ALLOWED_BUILTIN_ROLES = new Set([
  'roles/README.md',
  'roles/AI娘篝火双子.md',
  'roles/傲娇助手.md',
  'roles/双子星猫.md',
  'roles/宝宝.md',
  'roles/小猫.md',
  'roles/星空猫娘.md',
  'roles/极其星芒猫.md',
  'roles/正常群友.md',
  'roles/贴吧老哥.md',
]);

const findings = [];
for (const rel of files) {
  const normalized = rel.split(path.sep).join('/');
  if (normalized.startsWith('roles/') && !ALLOWED_BUILTIN_ROLES.has(normalized)) {
    findings.push({ kind: 'file', rule: '非公开内置角色卡禁止入库（私人人格卡保护）', file: normalized, masked: '' });
  }
  for (const { glob, re } of denyFileRes) {
    if (re.test(normalized)) findings.push({ kind: 'file', rule: `不应入库的文件（${glob}）`, file: normalized, masked: '' });
  }
  if (allowRe.some((re) => re.test(normalized))) continue;
  if (BINARY_EXT.has(path.extname(normalized).toLowerCase())) continue;
  const abs = path.join(ROOT, rel);
  let buf;
  try { buf = fs.readFileSync(abs); } catch { continue; }
  if (looksBinary(buf)) continue;
  const text = buf.toString('utf8');
  for (const rule of rules.deny) {
    if (isRuleAllowedForFile(normalized, rule.name)) continue;
    let re;
    const flags = new Set((rule.flags ?? '').split(''));
    flags.add('g');
    try { re = new RegExp(rule.pattern, [...flags].join('')); }
    catch (error) { console.error(`[privacy-scan] 规则「${rule.name}」正则非法：${error.message}`); continue; }
    re.lastIndex = 0;
    let m;
    let hits = 0;
    let attempts = 0;
    const started = Date.now();
    while ((m = re.exec(text)) !== null && hits < 3 && attempts < 10000 && Date.now() - started < 5000) {
      attempts += 1;
      const value = m[0];
      if (m.index === re.lastIndex) re.lastIndex += 1;
      if (rule.reject && rule.reject(value)) continue;
      if (isNoise(value, rule)) continue;
      hits += 1;
      const line = text.slice(0, m.index).split('\n').length;
      findings.push({ kind: 'content', rule: rule.name, file: normalized, line, masked: mask(value) });
    }
    if (attempts >= 10000 || Date.now() - started >= 5000) {
      console.error(`[privacy-scan] ❌ ${normalized} 的「${rule.name}」匹配过多/过慢，已提前结束该规则`);
      findings.push({ kind: 'scan', rule: `扫描未完成（${rule.name}）`, file: normalized, masked: '' });
    }
  }
}

const HISTORY_RULES = [
  { name: '本机绝对路径（Windows 用户目录）', check: /(?<![A-Za-z0-9_])[A-Za-z]:\\Users\\[^\\"'`<>]{2,}/, reject: rejectUserDirPath },
  { name: '本机绝对路径（非系统盘）', check: /(?<![A-Za-z0-9_])[A-Za-z]:\\[^\\"'`|<>]+\\[^\\"'`|<>]+\\/, reject: (v) => (/^[Cc]:/.test(v) || rejectWindowsPathShape(v)) },
  { name: '私钥头', check: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  {
    name: '带凭据的 URL',
    check: /https?:\/\/[^/\s:@]+:[^/\s:@]+@/,
    reject: (v) => (/[<>…]/.test(v) || /:(?:pass|password|placeholder|test|demo)@/i.test(v) || /@(?:host|localhost|example)(?:[:/]|$)/i.test(v)),
  },
  {
    name: '已知密钥前缀',
    check: /(?:sk-|ghp_|gho_|ghs_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{16,}/,
    reject: (v) => (/(?:test|fake|dummy|example|fixture|sample)/i.test(v) || /^[a-z0-9_-]+$/.test(v)),
  },
];

function scanHistory() {
  const revs = spawnSync('git', ['-c', 'core.quotepath=false', 'rev-list', '--all', '--objects'],
    { cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 128 * 1024 * 1024 });
  if (revs.error || revs.status !== 0 || !(revs.stdout ?? '').trim()) {
    console.error('[privacy-scan] ❌ 历史扫描失败：拿不到 git 对象列表');
    findings.push({ kind: 'history', rule: '历史扫描没有执行', file: '(git rev-list)', masked: '' });
    return;
  }
  const typed = spawnSync('git', ['cat-file', '--batch-check=%(objectname) %(objecttype) %(rest)'],
    { cwd: ROOT, encoding: 'utf8', input: revs.stdout, timeout: 120000, maxBuffer: 128 * 1024 * 1024 });
  if (typed.error || typed.status !== 0) return;
  const blobs = new Map();
  for (const line of (typed.stdout ?? '').split('\n')) {
    const i = line.indexOf(' ');
    if (i < 0) continue;
    const oid = line.slice(0, i);
    const rest = line.slice(i + 1);
    const j = rest.indexOf(' ');
    if (j < 0 || rest.slice(0, j) !== 'blob') continue;
    const p = rest.slice(j + 1);
    if (!p || BINARY_EXT.has(path.extname(p).toLowerCase())) continue;
    if (allowRe.some((re) => re.test(p))) continue;
    if (!blobs.has(oid)) blobs.set(oid, p);
  }
  if (!blobs.size) return;
  const batch = spawnSync('git', ['cat-file', '--batch'],
    { cwd: ROOT, input: `${[...blobs.keys()].join('\n')}\n`, timeout: 300000, maxBuffer: 256 * 1024 * 1024 });
  if (batch.error || batch.status !== 0 || !batch.stdout) return;

  let pos = 0;
  while (pos < batch.stdout.length) {
    const nl = batch.stdout.indexOf(0x0a, pos);
    if (nl < 0) break;
    const header = batch.stdout.toString('utf8', pos, nl);
    pos = nl + 1;
    const [oid, type, sizeText] = header.split(' ');
    const size = Number(sizeText);
    if (!Number.isFinite(size)) break;
    const content = batch.stdout.subarray(pos, pos + size);
    pos += size + 1;
    if (type !== 'blob' || looksBinary(content)) continue;
    const file = blobs.get(oid) ?? '(unknown)';
    const lines = content.toString('utf8').split('\n');
    for (const rule of HISTORY_RULES) {
      const re = new RegExp(rule.check.source, 'g');
      for (let ln = 0; ln < lines.length; ln += 1) {
        let m;
        while ((m = re.exec(lines[ln])) !== null) {
          if (rule.reject && rule.reject(m[0])) continue;
          findings.push({ kind: 'history', rule: rule.name, file, line: ln + 1, masked: mask(m[0]) });
        }
      }
    }
  }
}

if (withHistory) scanHistory();

if (asJson) {
  console.log(JSON.stringify({ rulesFromFile: rules.fromFile, source: listed.via, scanned: files.length, historyScanned: withHistory, findings }, null, 2));
} else {
  console.log(`[privacy-scan] 规则来源：${rules.fromFile ? 'scripts/privacy-rules.json + 内置默认' : '内置默认规则'}`);
  console.log(`[privacy-scan] 扫描文件数：${files.length}（来源：${listed.via}${withHistory ? '；含 git 历史' : ''}）`);
  if (!findings.length) {
    console.log('[privacy-scan] ✅ 未发现敏感信息。');
  } else {
    console.log(`[privacy-scan] ❌ 发现 ${findings.length} 处问题：`);
    for (const f of findings) {
      console.log(`   - [${f.kind}] ${f.rule} → ${f.file}${f.line ? `:${f.line}` : ''}${f.masked ? `  （命中片段：${f.masked}）` : ''}`);
    }
  }
}
process.exitCode = findings.length ? 1 : 0;
