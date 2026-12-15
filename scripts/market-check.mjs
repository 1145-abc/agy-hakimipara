#!/usr/bin/env node
/**
 * 插件市场 PR 静态规范与安全检查器 (scripts/market-check.mjs)
 *
 * 用法：
 *   node scripts/market-check.mjs                     # 检查 market-catalog/src 下全部插件
 *   node scripts/market-check.mjs --dir path/to/src   # 检查指定目录（含单个插件或插件父目录）
 *   node scripts/market-check.mjs --summary-md out.md # 输出 PR 审核摘要 Markdown
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CONSOLE_MODULES,
  EXTENSION_CAPABILITIES,
  isKnownConsoleModule,
  normalizeExtensionModule,
} from '../src/extension-modules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ID_RE = /^[a-z][a-z0-9-]{1,39}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SKIP_DIRS = new Set(['node_modules', '.git', '.hakimi-cache', '.trash']);

const CAPABILITY_RULES = [
  {
    cap: 'network',
    patterns: [/\bfetch\s*\(/, /['"](?:node:)?https?['"]/, /['"](?:node:)?net['"]/],
    hint: '检测到网络请求 API (fetch / http / net)',
  },
  {
    cap: 'filesystem',
    patterns: [/['"](?:node:)?fs(?:\/promises)?['"]/],
    hint: '检测到文件系统 API (node:fs)',
  },
  {
    cap: 'process',
    patterns: [/['"](?:node:)?child_process['"]/],
    hint: '检测到进程启动 API (node:child_process)',
  },
  {
    cap: 'dynamic-code',
    patterns: [/\beval\s*\(/, /\bnew\s+Function\b/, /['"](?:node:)?vm['"]/],
    hint: '检测到动态代码执行 API (eval / Function / vm)',
  },
];

function collectCodeFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) collectCodeFiles(full, out);
    else if (ent.isFile() && /\.(?:mjs|js)$/i.test(ent.name)) out.push(full);
  }
  return out;
}

export async function checkExtensionPackageDir(extDir) {
  const dirName = path.basename(extDir);
  const errors = [];
  const warnings = [];

  for (const reqFile of ['extension.json', 'README.md', 'LICENSE']) {
    if (!fs.existsSync(path.join(extDir, reqFile))) {
      errors.push(`缺少必填文件：${reqFile}`);
    }
  }
  const entryName = fs.existsSync(path.join(extDir, 'index.mjs'))
    ? 'index.mjs'
    : (fs.existsSync(path.join(extDir, 'index.js')) ? 'index.js' : '');
  if (!entryName) {
    errors.push('缺少入口文件：index.mjs 或 index.js');
  }

  let manifest = null;
  const manifestPath = path.join(extDir, 'extension.json');
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      errors.push(`extension.json 解析失败：${err?.message || err}`);
    }
  }

  let modNorm = normalizeExtensionModule('');
  let declaredCaps = [];

  if (manifest && typeof manifest === 'object') {
    if (!ID_RE.test(String(manifest.id || ''))) {
      errors.push(`extension.json id 无效（要求小写字母开头，仅含小写字母/数字/-，2~40 字符）：${manifest.id}`);
    } else if (manifest.id !== dirName) {
      errors.push(`extension.json id (${manifest.id}) 必须与文件夹名 (${dirName}) 一致`);
    }
    if (!String(manifest.name || '').trim()) errors.push('extension.json 缺少 name');
    if (!SEMVER_RE.test(String(manifest.version || ''))) {
      errors.push(`extension.json version 须为 x.y.z 格式：${manifest.version}`);
    }
    if (!String(manifest.description || '').trim()) errors.push('extension.json 缺少 description');
    if (!String(manifest.author || '').trim()) errors.push('extension.json 缺少 author');
    if (!String(manifest.license || '').trim()) errors.push('extension.json 缺少 license');
    if (!Number.isInteger(Number(manifest.api)) || Number(manifest.api) < 1) {
      errors.push(`extension.json api 须为正整数：${manifest.api}`);
    }

    const rawMod = String(manifest.module || '').trim();
    if (!rawMod) {
      errors.push('extension.json 缺少必填字段 module（须声明所属侧边栏模块：daily / behavior / channels / ops，其他未归类请填 "ops"）');
    } else {
      modNorm = normalizeExtensionModule(rawMod);
      if (!isKnownConsoleModule(rawMod)) {
        warnings.push(`module="${rawMod}" 不在当前控制台主分类中，运行时将自动归入「${modNorm.moduleLabel} (${modNorm.module})」`);
      }
    }

    if (!Array.isArray(manifest.capabilities)) {
      errors.push('extension.json 缺少 capabilities 数组（无额外能力请写 []）');
    } else {
      for (const cap of manifest.capabilities) {
        const clean = String(cap || '').trim();
        if (!Object.hasOwn(EXTENSION_CAPABILITIES, clean)) {
          errors.push(`未知能力声明 capabilities: "${clean}"`);
        } else if (!declaredCaps.includes(clean)) {
          declaredCaps.push(clean);
        }
      }
    }
  }

  // 静态源码审计：反混淆 + 能力声明匹配
  const codeFiles = collectCodeFiles(extDir);
  const declaredSet = new Set(declaredCaps);
  for (const file of codeFiles) {
    const rel = path.relative(extDir, file).replace(/\\/g, '/');
    const source = fs.readFileSync(file, 'utf8');
    const nonEmptyLines = source.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const maxLine = nonEmptyLines.reduce((m, l) => Math.max(m, l.length), 0);
    const avgLine = nonEmptyLines.length ? source.length / nonEmptyLines.length : 0;
    if (maxLine > 2000 || (nonEmptyLines.length > 5 && avgLine > 400)) {
      errors.push(`${rel} 疑似压缩或混淆代码（单行最长 ${maxLine} 字，平均 ${Math.round(avgLine)} 字），社区审核仅接受清晰可读的源码`);
    }
    for (const rule of CAPABILITY_RULES) {
      if (rule.patterns.some((re) => re.test(source)) && !declaredSet.has(rule.cap)) {
        errors.push(`${rel} ${rule.hint}，但 extension.json 未声明 capabilities: "${rule.cap}"`);
      }
    }
  }

  // 入口试加载校验
  if (entryName && errors.length === 0) {
    try {
      const entryPath = path.join(extDir, entryName);
      const imported = await import(`${pathToFileURL(entryPath).href}?check=${Date.now()}`);
      const def = imported?.default;
      if (!def || typeof def !== 'object') {
        errors.push(`${entryName} 未 export default 有效对象`);
      } else {
        if (def.id && manifest?.id && def.id !== manifest.id) {
          errors.push(`${entryName} 导出的 id (${def.id}) 与 extension.json (${manifest.id}) 不一致`);
        }
        if (def.version && manifest?.version && def.version !== manifest.version) {
          errors.push(`${entryName} 导出的 version (${def.version}) 与 extension.json (${manifest.version}) 不一致`);
        }
      }
    } catch (err) {
      errors.push(`加载入口 ${entryName} 失败：${err?.message || err}`);
    }
  }

  return {
    id: manifest?.id || dirName,
    name: manifest?.name || dirName,
    version: manifest?.version || '-',
    dir: extDir,
    module: modNorm.module,
    moduleLabel: modNorm.moduleLabel,
    capabilities: declaredCaps,
    ok: errors.length === 0,
    errors,
    warnings,
  };
}

export async function checkAllExtensionPackages(targetDir) {
  const resolved = path.resolve(targetDir);
  if (!fs.existsSync(resolved)) {
    throw new Error(`目录不存在：${resolved}`);
  }
  const dirs = fs.existsSync(path.join(resolved, 'extension.json'))
    ? [resolved]
    : fs.readdirSync(resolved, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_'))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((e) => path.join(resolved, e.name));

  const results = [];
  for (const d of dirs) {
    results.push(await checkExtensionPackageDir(d));
  }
  return results;
}

function buildSummaryMarkdown(results) {
  const lines = [
    '### 🧩 插件市场 PR 规范与安全审查报告',
    '',
    `> 可选模块列表：${CONSOLE_MODULES.map((m) => `\`${m.id}\`(${m.label})`).join('、')}；其余功能统一归入 \`ops\`(管理与运维)。`,
    '',
    '| 插件 ID | 名称 | 版本 | 归属模块 | 声明能力 | 检查结果 |',
    '|---|---|---|---|---|---|',
  ];
  for (const r of results) {
    const capsText = r.capabilities.length
      ? r.capabilities.map((c) => `\`${c}\``).join(', ')
      : '无特殊能力';
    const statusText = r.ok ? '✅ 通过' : `❌ 失败：${r.errors.join('；')}`;
    lines.push(`| \`${r.id}\` | ${r.name} | \`${r.version}\` | ${r.moduleLabel} (\`${r.module}\`) | ${capsText} | ${statusText} |`);
  }
  const warns = results.flatMap((r) => r.warnings.map((w) => `- **${r.id}**: ${w}`));
  if (warns.length) {
    lines.push('', '#### ⚠️ 提示与自动归类', ...warns);
  }
  return `${lines.join('\n')}\n`;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const args = process.argv.slice(2);
  let targetDir = path.join(ROOT, 'market-catalog', 'src');
  let summaryFile = '';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--dir' && args[i + 1]) targetDir = path.resolve(args[++i]);
    else if (args[i] === '--summary-md' && args[i + 1]) summaryFile = path.resolve(args[++i]);
  }

  const results = await checkAllExtensionPackages(targetDir);
  if (summaryFile) {
    fs.mkdirSync(path.dirname(summaryFile), { recursive: true });
    fs.writeFileSync(summaryFile, buildSummaryMarkdown(results), 'utf8');
  }
  let failed = 0;
  for (const r of results) {
    if (r.ok) {
      console.log(`✓ ${r.id}@${r.version} -> [${r.module}] ${r.moduleLabel} (caps: ${r.capabilities.join(',') || 'none'})`);
    } else {
      failed += 1;
      console.error(`✗ ${r.id}:`);
      for (const e of r.errors) console.error(`  - ${e}`);
    }
    for (const w of r.warnings) {
      console.warn(`  ! ${w}`);
    }
  }
  if (results.length === 0) {
    console.error('✗ 未找到任何待检查插件目录');
    process.exit(1);
  }
  if (failed > 0) process.exit(1);
}
