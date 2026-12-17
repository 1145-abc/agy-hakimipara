#!/usr/bin/env node
/**
 * GitHub `mods-registry` 自动化安全审计、确定性打包上架与 `[MOD投稿]` Issue `.zip` 入库构建器
 * (scripts/mods-registry-build.mjs)
 *
 * 用法：
 * 1. PR 纯源码静态安全与语法审计：
 *    node scripts/mods-registry-build.mjs --audit --registry-dir <dir> [--changed-ids a,b] [--report-file audit.md]
 * 2. 合并后自动构建 packages/<id>-v<ver>.zip + 更新 index.json & README.md：
 *    node scripts/mods-registry-build.mjs --build --registry-dir <dir> [--repo LeisureLake/agy-hakimipara] [--branch mods-registry]
 * 3. `[MOD投稿]` Issue 拖拽 `.zip` 附件自动体检 / 维护者 `/publish` 一键解包入库上架：
 *    node scripts/mods-registry-build.mjs --from-issue-body <issueBody.txt> --registry-dir <dir> [--apply] [--report-file issue-audit.md]
 *    node scripts/mods-registry-build.mjs --import-zip <zipPathOrHttpsUrl> --registry-dir <dir> [--apply] [--report-file zip-audit.md]
 */
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_MOD_BRANCH,
  DEFAULT_MOD_REPO,
  SEMVER_RE,
  auditExtensionFileEntries,
  buildModsRegistryReadme,
  normalizeLocalExtensionInput,
} from '../src/extension-publisher.js';
import {
  MARKET_SCHEMA_VERSION,
  compareVersions,
  createZipBuffer,
} from '../src/extension-market.js';
import {
  normalizeCapabilities,
  normalizeExtensionModule,
} from '../src/extension-modules.js';
import { resolveRemoteExtensionInput } from '../src/market-remote-import.js';

const SKIP_DIRS = new Set(['.git', '.DS_Store', 'node_modules', '.trash']);

function parseCliArgs(argv) {
  const out = {
    audit: false,
    build: false,
    apply: false,
    registryDir: '',
    changedIds: [],
    reportFile: '',
    fromIssueBody: '',
    importZip: '',
    repo: process.env.GITHUB_REPOSITORY || DEFAULT_MOD_REPO,
    branch: DEFAULT_MOD_BRANCH,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--audit') out.audit = true;
    else if (arg === '--build') out.build = true;
    else if (arg === '--apply') out.apply = true;
    else if (arg === '--registry-dir') out.registryDir = String(argv[++i] || '');
    else if (arg === '--changed-ids') {
      out.changedIds = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg === '--report-file') out.reportFile = String(argv[++i] || '');
    else if (arg === '--from-issue-body') out.fromIssueBody = String(argv[++i] || '');
    else if (arg === '--import-zip') out.importZip = String(argv[++i] || '');
    else if (arg === '--repo') out.repo = String(argv[++i] || out.repo);
    else if (arg === '--branch') out.branch = String(argv[++i] || out.branch);
  }
  return out;
}

function collectExtensionFiles(extRootDir) {
  const out = [];
  const walk = (curDir, relPrefix) => {
    const entries = fs.readdirSync(curDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name) || ent.name.endsWith('.tmp') || ent.name.endsWith('.bak')) continue;
      const abs = path.join(curDir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const lst = fs.lstatSync(abs);
      if (lst.isSymbolicLink()) throw new Error(`检测到不允许的符号链接：${rel}`);
      if (lst.isDirectory()) walk(abs, rel);
      else if (lst.isFile()) out.push([rel, fs.readFileSync(abs)]);
    }
  };
  walk(extRootDir, '');
  return out.sort(([a], [b]) => (a < b ? -1 : (a > b ? 1 : 0)));
}

function checkJsSyntaxInDir(extRootDir, fileEntries) {
  const errors = [];
  for (const [rel] of fileEntries) {
    if (!/\.(?:mjs|js|cjs)$/i.test(rel)) continue;
    const abs = path.join(extRootDir, ...rel.split('/'));
    const r = spawnSync(process.execPath, ['--check', abs], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (r.status !== 0) {
      const detail = String(r.stderr || r.stdout || '语法解析失败').trim().split('\n').slice(0, 3).join(' ');
      errors.push(`JS 语法校验未通过 (${rel}): ${detail}`);
    }
  }
  return errors;
}

export function extractZipUrlFromIssueBody(markdown = '') {
  const text = String(markdown || '');
  const patterns = [
    /https:\/\/github\.com\/[^\s)"'<>]+\/files\/\d+\/[^\s)"'<>]+\.zip(?:\?[^\s)"'<>]*)?/i,
    /https:\/\/github\.com\/user-attachments\/files\/[^\s)"'<>]+(?:\.zip)?(?:\?[^\s)"'<>]*)?/i,
    /https:\/\/[^\s)"'<>]+\.zip(?:\?[^\s)"'<>]*)?/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) return m[0];
  }
  return '';
}

export function auditAndBuildRegistryDir(registryDir, {
  repo = DEFAULT_MOD_REPO,
  branch = DEFAULT_MOD_BRANCH,
  onlyAudit = false,
  targetIds = [],
} = {}) {
  const absRoot = path.resolve(registryDir);
  const extBaseDir = path.join(absRoot, 'extensions');
  const pkgBaseDir = path.join(absRoot, 'packages');
  const indexPath = path.join(absRoot, 'index.json');
  const readmePath = path.join(absRoot, 'README.md');

  let prevIndex = {
    schema: MARKET_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    assetsBase: `https://raw.githubusercontent.com/${repo}/${branch}/`,
    modules: [],
    revoked: [],
  };
  if (fs.existsSync(indexPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object') prevIndex = parsed;
    } catch {}
  }
  const prevById = new Map(
    (Array.isArray(prevIndex.modules) ? prevIndex.modules : [])
      .filter((m) => m && typeof m.id === 'string')
      .map((m) => [m.id, m]),
  );

  const allDirs = fs.existsSync(extBaseDir)
    ? fs.readdirSync(extBaseDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name)
        .sort()
    : [];

  const auditTargets = targetIds.length > 0
    ? allDirs.filter((id) => targetIds.includes(id))
    : allDirs;

  const reports = [];
  let allOk = true;
  const builtModules = [];
  const keepZipNames = new Set();
  const today = new Date().toISOString().slice(0, 10);

  const scanSet = onlyAudit ? auditTargets : allDirs;
  for (const extId of scanSet) {
    const dir = path.join(extBaseDir, extId);
    const entries = collectExtensionFiles(dir);
    const audit = auditExtensionFileEntries(extId, entries, { rejectTestPlaceholder: true });
    const syntaxErrs = checkJsSyntaxInDir(dir, entries);
    if (syntaxErrs.length > 0) {
      audit.ok = false;
      audit.errors.push(...syntaxErrs);
    }

    const manifest = audit.manifest || {};
    const ver = SEMVER_RE.test(String(manifest.version || '')) ? String(manifest.version) : '1.0.0';
    const zipFileName = `${extId}-v${ver}.zip`;
    const zipBuf = createZipBuffer(entries);
    const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');
    const prev = prevById.get(extId);

    const revokedHit = (Array.isArray(prevIndex.revoked) ? prevIndex.revoked : []).find(
      (r) => r && r.id === extId && Array.isArray(r.versions) && r.versions.includes(ver),
    );
    if (revokedHit) {
      audit.ok = false;
      audit.errors.push(`版本 v${ver} 在撤回名单中：${revokedHit.reason || '已撤回'}`);
    }

    if (!audit.ok) allOk = false;

    const modNorm = normalizeExtensionModule(manifest.module || prev?.module || 'ops');
    const unchanged = Boolean(prev && prev.version === ver && prev.sha256 === sha256);
    const entry = {
      id: extId,
      name: String(manifest.name || prev?.name || extId),
      version: ver,
      description: String(manifest.description || prev?.description || ''),
      module: modNorm.module,
      capsuleId: String(manifest.capsuleId || prev?.capsuleId || extId),
      capsuleLabel: String(manifest.capsuleLabel || prev?.capsuleLabel || manifest.name || extId),
      tags: Array.isArray(manifest.tags) ? manifest.tags.slice(0, 10) : [],
      author: String(manifest.author || prev?.author || 'HAKIMI☆PARA Community'),
      license: String(manifest.license || prev?.license || 'MIT'),
      homepage: String(manifest.homepage || prev?.homepage || ''),
      api: Number(manifest.api ?? 1) || 1,
      minPluginVersion: String(manifest.minPluginVersion || '3.1.5'),
      requires: Array.isArray(manifest.requires) ? manifest.requires : [],
      capabilities: normalizeCapabilities(manifest.capabilities),
      path: `packages/${zipFileName}`,
      sha256,
      sizeBytes: zipBuf.length,
      publishedAt: String(prev?.publishedAt || manifest.publishedAt || today),
      updatedAt: unchanged ? String(prev?.updatedAt || today) : today,
    };

    builtModules.push({ entry, zipBuf, zipFileName });
    keepZipNames.add(zipFileName);
    if (!targetIds.length || targetIds.includes(extId)) {
      reports.push({ id: extId, entry, audit, fileCount: entries.length });
    }
  }

  if (!onlyAudit && allOk) {
    fs.mkdirSync(pkgBaseDir, { recursive: true });
    for (const item of builtModules) {
      fs.writeFileSync(path.join(pkgBaseDir, item.zipFileName), item.zipBuf);
    }
    for (const f of fs.readdirSync(pkgBaseDir)) {
      if (f.endsWith('.zip') && !keepZipNames.has(f)) {
        fs.unlinkSync(path.join(pkgBaseDir, f));
      }
    }
    const sortedEntries = builtModules
      .map((x) => x.entry)
      .sort((a, b) => (a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)));
    const prevSorted = [...prevById.values()].sort((a, b) => (a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)));
    const modulesUnchanged = JSON.stringify(sortedEntries) === JSON.stringify(prevSorted);
    const nextIndex = {
      schema: MARKET_SCHEMA_VERSION,
      generatedAt: modulesUnchanged && prevIndex.generatedAt ? prevIndex.generatedAt : new Date().toISOString(),
      assetsBase: String(prevIndex.assetsBase || `https://raw.githubusercontent.com/${repo}/${branch}/`),
      modules: sortedEntries,
      revoked: Array.isArray(prevIndex.revoked) ? prevIndex.revoked : [],
    };
    fs.writeFileSync(indexPath, `${JSON.stringify(nextIndex, null, 2)}\n`, 'utf8');
    fs.writeFileSync(readmePath, buildModsRegistryReadme(nextIndex, repo), 'utf8');
  }

  return { ok: allOk, reports, moduleCount: builtModules.length };
}

export async function importZipIntoRegistry(zipSource, registryDir, {
  apply = false,
  repo = DEFAULT_MOD_REPO,
  branch = DEFAULT_MOD_BRANCH,
  githubToken = process.env.GITHUB_TOKEN || '',
  fetcher = undefined,
} = {}) {
  let rawInput;
  if (/^https:\/\//i.test(zipSource)) {
    rawInput = await resolveRemoteExtensionInput(zipSource, {
      ...(fetcher ? { fetcher } : {}),
      defaultRepo: repo,
      githubToken,
    });
  } else {
    const absZip = path.resolve(zipSource);
    rawInput = {
      zipBase64: fs.readFileSync(absZip).toString('base64'),
      fileName: path.basename(absZip),
    };
  }

  const normalized = normalizeLocalExtensionInput(rawInput);
  const sortedEntries = [...normalized.files.entries()].sort(([a], [b]) => (a < b ? -1 : (a > b ? 1 : 0)));
  const audit = auditExtensionFileEntries(normalized.id, sortedEntries, { rejectTestPlaceholder: true });

  // 在临时目录做一次 Node --check 语法校验
  const tmpCheckDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-mod-zip-audit-'));
  try {
    for (const [rel, buf] of sortedEntries) {
      const dst = path.join(tmpCheckDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, buf);
    }
    const syntaxErrs = checkJsSyntaxInDir(tmpCheckDir, sortedEntries);
    if (syntaxErrs.length > 0) {
      audit.ok = false;
      audit.errors.push(...syntaxErrs);
    }
  } finally {
    fs.rmSync(tmpCheckDir, { recursive: true, force: true });
  }

  const indexPath = path.join(path.resolve(registryDir), 'index.json');
  if (fs.existsSync(indexPath)) {
    try {
      const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      const prev = (Array.isArray(idx?.modules) ? idx.modules : []).find((m) => m?.id === normalized.id);
      if (prev && compareVersions(normalized.manifest.version, prev.version) <= 0) {
        audit.ok = false;
        audit.errors.push(`仓库已存在 ${normalized.id} v${prev.version}，新投稿版本 (v${normalized.manifest.version}) 必须大于已上架版本`);
      }
    } catch {}
  }

  let built = null;
  if (apply && audit.ok) {
    const targetExtDir = path.join(path.resolve(registryDir), 'extensions', normalized.id);
    fs.rmSync(targetExtDir, { recursive: true, force: true });
    fs.mkdirSync(targetExtDir, { recursive: true });
    for (const [rel, buf] of sortedEntries) {
      const dst = path.join(targetExtDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, buf);
    }
    built = auditAndBuildRegistryDir(registryDir, { repo, branch, onlyAudit: false });
  }

  return {
    ok: audit.ok && (!apply || Boolean(built?.ok)),
    id: normalized.id,
    version: normalized.manifest.version,
    name: normalized.manifest.name,
    capabilities: normalized.capabilities,
    fileCount: sortedEntries.length,
    audit,
    applied: Boolean(apply && audit.ok && built?.ok),
  };
}

function formatAuditReportMarkdown(reports, { heading = '🧩 AGY哈基米插件商店自动化安全与规范审查报告' } = {}) {
  const lines = [`### ${heading}`, ''];
  if (!reports.length) {
    lines.push('未检测到变更的 `extensions/<id>/` 插件目录。');
    return `${lines.join('\n')}\n`;
  }
  for (const r of reports) {
    const e = r.entry;
    const statusText = r.audit.ok ? '✅ 通过（合并后将由 Actions 自动打包 `.zip` 并更新 `index.json` 上架）' : '❌ 未通过（请根据下方错误项修正后重新推送）';
    lines.push(
      `#### \`${e.id}\` · ${e.name} (\`v${e.version}\`)`,
      '',
      '| 检查项 | 结果 |',
      '|---|---|',
      `| **审查状态** | ${statusText} |`,
      `| **归属模块 / 胶囊** | \`${e.module}\` / \`${e.capsuleLabel}\` |`,
      `| **权限声明** | ${e.capabilities?.length ? e.capabilities.map((c) => `\`${c}\``).join(', ') : '无敏感权限'} |`,
      `| **源码文件数 / 包体积** | ${r.fileCount} 个文件 · \`${e.sizeBytes} B\` |`,
      `| **确定性 SHA-256** | \`${e.sha256}\` |`,
      '',
    );
    if (r.audit.errors?.length) {
      lines.push('**❌ 阻断错误：**', ...r.audit.errors.map((err) => `- ${err}`), '');
    }
    if (r.audit.warnings?.length) {
      lines.push('**⚠️ 提示建议：**', ...r.audit.warnings.map((w) => `- ${w}`), '');
    }
  }
  return `${lines.join('\n')}\n`;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.registryDir) {
    console.error('缺少 --registry-dir <dir> 参数');
    process.exit(2);
  }

  if (args.fromIssueBody || args.importZip) {
    let zipSource = args.importZip;
    if (args.fromIssueBody) {
      const bodyText = fs.readFileSync(path.resolve(args.fromIssueBody), 'utf8');
      zipSource = extractZipUrlFromIssueBody(bodyText);
      if (!zipSource) {
        const msg = '### ⚠️ 未在 Issue 正文中检测到 `.zip` 插件附件链接\n\n请将控制台「导出标准 `.zip` 包」生成的文件直接拖入本 Issue 正文或编辑补充后重试。\n';
        if (args.reportFile) fs.writeFileSync(args.reportFile, msg, 'utf8');
        console.error(msg);
        process.exit(1);
      }
    }
    const res = await importZipIntoRegistry(zipSource, args.registryDir, {
      apply: args.apply,
      repo: args.repo,
      branch: args.branch,
    });
    const reportMd = formatAuditReportMarkdown([{
      id: res.id,
      fileCount: res.fileCount,
      audit: res.audit,
      entry: {
        id: res.id,
        name: res.name,
        version: res.version,
        module: res.audit.manifest?.module || 'ops',
        capsuleLabel: res.audit.manifest?.capsuleLabel || res.name,
        capabilities: res.capabilities,
        sizeBytes: 0,
        sha256: res.applied ? '已打包写入 mods-registry' : '预检通过（维护者回复 /publish 即可自动入库上架）',
      },
    }], {
      heading: res.applied
        ? `🎉 插件 ${res.name} (${res.id}@v${res.version}) 已自动打包上架至插件商店`
        : '🧩 Issue 附件插件包自动化安全预检报告',
    });
    if (args.reportFile) fs.writeFileSync(args.reportFile, reportMd, 'utf8');
    process.stdout.write(reportMd);
    if (!res.ok) process.exit(1);
    return;
  }

  const onlyAudit = args.audit && !args.build;
  const result = auditAndBuildRegistryDir(args.registryDir, {
    repo: args.repo,
    branch: args.branch,
    onlyAudit,
    targetIds: args.changedIds,
  });
  const md = formatAuditReportMarkdown(result.reports);
  if (args.reportFile) fs.writeFileSync(args.reportFile, md, 'utf8');
  process.stdout.write(md);
  if (!result.ok) process.exit(1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  main().catch((err) => {
    console.error(`[mods-registry-build] 执行失败: ${err?.message || err}`);
    process.exit(1);
  });
}
