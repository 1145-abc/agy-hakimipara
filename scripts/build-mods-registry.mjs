/**
 * 确定性插件市场打包与 `mods-registry` 静态目录构建器 (scripts/build-mods-registry.mjs)
 *
 * 纯 Node fs/crypto/zlib 零子进程实现：
 * - 自动剔除所有 `test-*` 仅测试用占位包与 `placeholder: true` 条目
 * - 支持 `--import-dir <dir>` 导入外部扩展目录（如 `fluidsynth-composer`）并规范化四大模块字段
 * - 调用 `market-check.mjs` 执行静态安全与能力审计
 * - 按跨平台字节级确定性 ZIP 打包生成 `market-catalog/packages/*.zip` 与 `market-catalog/index.json`
 * - 支持 `--out-registry <dir>` 输出完整的独立 `mods-registry` 分支目录（`index.json`、`packages/*.zip`、`extensions/*`、`README.md`）
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeCapabilities, normalizeExtensionModule } from '../src/extension-modules.js';
import { MARKET_SCHEMA_VERSION, createZipBuffer } from '../src/extension-market.js';
import { checkAllExtensionPackages } from './market-check.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

export const DEFAULT_REGISTRY_ASSETS_BASE = 'https://raw.githubusercontent.com/LeisureLake/agy-hakimipara/mods-registry/';
export const DEFAULT_PUBLISHED_AT = '2026-12-13';
export const DEFAULT_GENERATED_AT = '2026-12-13T16:30:00.000Z';

const SKIP_PACKAGE_NAMES = new Set(['node_modules', '.git', '.hakimi-cache', '.trash', '.DS_Store', 'Thumbs.db']);

export function isTestPlaceholderId(id, manifest = null) {
  const clean = String(id || '').trim().toLowerCase();
  if (!clean || clean.startsWith('test-') || clean.startsWith('_') || clean.startsWith('.')) {
    return true;
  }
  if (manifest && manifest.placeholder === true) {
    return true;
  }
  return false;
}

function collectDeterministicFiles(rootDir, currentDir = rootDir, out = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true })
    .filter((ent) => !SKIP_PACKAGE_NAMES.has(ent.name) && !ent.name.endsWith('.tmp') && !ent.name.endsWith('.bak'))
    .sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));

  for (const ent of entries) {
    const abs = path.join(currentDir, ent.name);
    if (ent.isSymbolicLink()) {
      throw new Error(`插件目录不允许包含符号链接：${abs}`);
    }
    if (ent.isDirectory()) {
      collectDeterministicFiles(rootDir, abs, out);
    } else if (ent.isFile()) {
      const rel = path.relative(rootDir, abs).split(path.sep).join('/');
      out.push([rel, fs.readFileSync(abs)]);
    }
  }
  return out;
}

function copyCleanExtensionTree(srcDir, dstDir) {
  fs.rmSync(dstDir, { recursive: true, force: true });
  fs.mkdirSync(dstDir, { recursive: true });
  for (const [rel, buf] of collectDeterministicFiles(srcDir)) {
    const target = path.join(dstDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buf);
  }
  const manifestPath = path.join(dstDir, 'extension.json');
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
    const norm = normalizeExtensionModule(manifest.module);
    if (manifest.module !== norm.module) {
      manifest.module = norm.module;
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    }
  }
}

export function importCuratedExtensionsFromDir(importRoot, destSrcRoot) {
  const resolved = path.resolve(importRoot);
  if (!fs.existsSync(resolved)) {
    throw new Error(`导入源目录不存在：${resolved}`);
  }
  const candidatesRoot = fs.existsSync(path.join(resolved, 'extensions'))
    ? path.join(resolved, 'extensions')
    : (fs.existsSync(path.join(resolved, 'src')) ? path.join(resolved, 'src') : resolved);

  const singleExtJson = path.join(candidatesRoot, 'extension.json');
  const candidateDirs = fs.existsSync(singleExtJson)
    ? [candidatesRoot]
    : fs.readdirSync(candidatesRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => path.join(candidatesRoot, e.name));

  fs.mkdirSync(destSrcRoot, { recursive: true });
  const imported = [];
  const skipped = [];

  for (const dir of candidateDirs.sort((a, b) => path.basename(a).localeCompare(path.basename(b)))) {
    const dirName = path.basename(dir);
    const mfPath = path.join(dir, 'extension.json');
    if (!fs.existsSync(mfPath)) continue;
    let mf = null;
    try {
      mf = JSON.parse(fs.readFileSync(mfPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      skipped.push({ id: dirName, reason: 'invalid-json' });
      continue;
    }
    const id = String(mf?.id || dirName).trim();
    if (isTestPlaceholderId(id, mf) || isTestPlaceholderId(dirName, mf)) {
      skipped.push({ id, reason: 'test-placeholder' });
      continue;
    }
    copyCleanExtensionTree(dir, path.join(destSrcRoot, id));
    imported.push(id);
  }

  return { imported, skipped };
}

function buildRegistryReadme(remoteIndex) {
  const rows = remoteIndex.modules.map((m) => (
    `| \`${m.id}\` | ${m.name} | \`${m.version}\` | \`${m.module}\` (${m.capsuleLabel}) | \`${m.capabilities.join(', ') || 'none'}\` | \`${m.sizeBytes} B\` |`
  ));
  return [
    '# AGY哈基米控制台 · 官方插件市场索引分支 (`mods-registry`)',
    '',
    '> 本分支为独立 orphan 分支，托管 `LeisureLake/agy-hakimipara` 插件商店的精选扩展包与 `index.json` 索引。',
    '> 所有 `test-*` 仅测试用占位包均已剔除；每个扩展包均通过 `scripts/market-check.mjs` 静态安全与能力审计。',
    '',
    `- 索引地址：\`${remoteIndex.assetsBase}index.json\``,
    `- 收录插件数：**${remoteIndex.modules.length}**`,
    '',
    '| 插件 ID | 名称 | 版本 | 归属模块 / 胶囊 | 权限声明 | 包体积 |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

export function writeRegistryOutputDir(outDir, buildResult) {
  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });
  for (const sub of ['packages', 'extensions']) {
    fs.rmSync(path.join(resolvedOut, sub), { recursive: true, force: true });
    fs.mkdirSync(path.join(resolvedOut, sub), { recursive: true });
  }
  fs.writeFileSync(path.join(resolvedOut, 'README.md'), buildRegistryReadme(buildResult.remoteIndex), 'utf8');
  fs.writeFileSync(
    path.join(resolvedOut, 'index.json'),
    `${JSON.stringify(buildResult.remoteIndex, null, 2)}\n`,
    'utf8',
  );
  for (const [zipName, zipBuf] of buildResult.zipBuffers.entries()) {
    fs.writeFileSync(path.join(resolvedOut, 'packages', zipName), zipBuf);
  }
  for (const [extId, extFiles] of buildResult.sourceFilesByExt.entries()) {
    for (const [rel, buf] of extFiles) {
      const dst = path.join(resolvedOut, 'extensions', extId, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, buf);
    }
  }
  return resolvedOut;
}

export async function buildModsRegistry({
  catalogDir = path.join(ROOT, 'market-catalog'),
  importDirs = [],
  outRegistryDir = '',
  assetsBase = DEFAULT_REGISTRY_ASSETS_BASE,
  generatedAt = '',
  publishedAt = DEFAULT_PUBLISHED_AT,
} = {}) {
  const resolvedCatalog = path.resolve(catalogDir);
  const srcRoot = path.join(resolvedCatalog, 'src');
  const pkgRoot = path.join(resolvedCatalog, 'packages');
  fs.mkdirSync(srcRoot, { recursive: true });
  fs.mkdirSync(pkgRoot, { recursive: true });

  const importedIds = [];
  const skippedPlaceholders = [];
  for (const dir of importDirs) {
    if (!dir) continue;
    const res = importCuratedExtensionsFromDir(dir, srcRoot);
    importedIds.push(...res.imported);
    skippedPlaceholders.push(...res.skipped);
  }

  for (const ent of fs.readdirSync(srcRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    if (isTestPlaceholderId(ent.name)) {
      fs.rmSync(path.join(srcRoot, ent.name), { recursive: true, force: true });
      skippedPlaceholders.push({ id: ent.name, reason: 'pruned-from-src' });
    }
  }

  const auditResults = await checkAllExtensionPackages(srcRoot);
  const failed = auditResults.filter((r) => !r.ok);
  if (failed.length > 0) {
    const detail = failed.map((f) => `${f.id}: ${f.errors.join('; ')}`).join(' | ');
    throw new Error(`插件静态检查未通过：${detail}`);
  }

  let prevIndex = null;
  const localIndexFile = path.join(resolvedCatalog, 'index.json');
  if (fs.existsSync(localIndexFile)) {
    try {
      prevIndex = JSON.parse(fs.readFileSync(localIndexFile, 'utf8').replace(/^\uFEFF/, ''));
    } catch {}
  }
  const prevById = new Map(
    (Array.isArray(prevIndex?.modules) ? prevIndex.modules : [])
      .filter((m) => m && m.id)
      .map((m) => [m.id, m]),
  );

  const extDirs = fs.readdirSync(srcRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !isTestPlaceholderId(e.name))
    .sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)))
    .map((e) => path.join(srcRoot, e.name));

  const expectedZipNames = new Set();
  const modules = [];
  const zipBuffers = new Map();
  const sourceFilesByExt = new Map();

  for (const dir of extDirs) {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'extension.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (isTestPlaceholderId(manifest.id, manifest)) continue;
    const modNorm = normalizeExtensionModule(manifest.module);
    const caps = normalizeCapabilities(manifest.capabilities);
    const files = collectDeterministicFiles(dir);
    const zipBuf = createZipBuffer(files);
    const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');
    const zipFileName = `${manifest.id}-v${manifest.version}.zip`;
    const zipRelPath = `packages/${zipFileName}`;

    expectedZipNames.add(zipFileName);
    fs.writeFileSync(path.join(pkgRoot, zipFileName), zipBuf);
    zipBuffers.set(zipFileName, zipBuf);
    sourceFilesByExt.set(manifest.id, files);

    const prevEntry = prevById.get(manifest.id);
    modules.push({
      id: manifest.id,
      name: String(manifest.name || manifest.id),
      version: String(manifest.version || '1.0.0'),
      description: String(manifest.description || ''),
      module: modNorm.module,
      capsuleId: String(manifest.capsuleId || prevEntry?.capsuleId || manifest.id),
      capsuleLabel: String(manifest.capsuleLabel || prevEntry?.capsuleLabel || manifest.name || manifest.id),
      tags: Array.isArray(manifest.tags) ? manifest.tags.slice(0, 10) : [],
      author: String(manifest.author || ''),
      license: String(manifest.license || 'MIT'),
      homepage: String(manifest.homepage || ''),
      api: Number(manifest.api ?? 1) || 1,
      minPluginVersion: String(manifest.minPluginVersion || '3.1.5'),
      requires: Array.isArray(manifest.requires) ? manifest.requires : [],
      capabilities: caps,
      path: zipRelPath,
      sha256,
      sizeBytes: zipBuf.length,
      publishedAt: String(manifest.publishedAt || prevEntry?.publishedAt || publishedAt),
    });
  }

  for (const ent of fs.readdirSync(pkgRoot, { withFileTypes: true })) {
    if (ent.isFile() && !expectedZipNames.has(ent.name)) {
      fs.rmSync(path.join(pkgRoot, ent.name), { force: true });
    }
  }

  const effectiveGeneratedAt = generatedAt || prevIndex?.generatedAt || DEFAULT_GENERATED_AT;
  const revoked = Array.isArray(prevIndex?.revoked) ? prevIndex.revoked : [];

  const localIndex = {
    schema: MARKET_SCHEMA_VERSION,
    generatedAt: effectiveGeneratedAt,
    assetsBase: '',
    modules,
    revoked,
  };
  const remoteIndex = {
    schema: MARKET_SCHEMA_VERSION,
    generatedAt: effectiveGeneratedAt,
    assetsBase,
    modules,
    revoked,
  };

  fs.writeFileSync(localIndexFile, `${JSON.stringify(localIndex, null, 2)}\n`, 'utf8');

  const result = {
    localIndex,
    remoteIndex,
    modules,
    zipBuffers,
    sourceFilesByExt,
    importedIds,
    skippedPlaceholders,
  };

  if (outRegistryDir) {
    writeRegistryOutputDir(outRegistryDir, result);
  }
  return result;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const args = process.argv.slice(2);
  const importDirs = [];
  let outRegistryDir = '';
  let assetsBase = DEFAULT_REGISTRY_ASSETS_BASE;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--import-dir' && args[i + 1]) importDirs.push(path.resolve(args[++i]));
    else if (a === '--out-registry' && args[i + 1]) outRegistryDir = path.resolve(args[++i]);
    else if (a === '--assets-base' && args[i + 1]) assetsBase = args[++i];
  }

  const res = await buildModsRegistry({
    catalogDir: path.join(ROOT, 'market-catalog'),
    importDirs,
    outRegistryDir,
    assetsBase,
  });

  console.log(`[mods-registry] 已构建插件市场包（精选扩展 ${res.modules.length} 个，剔除测试占位包 ${res.skippedPlaceholders.length} 个）：`);
  for (const m of res.modules) {
    console.log(`  - ${m.id}@${m.version} -> [${m.module}] ${m.capsuleLabel} (${m.sizeBytes} B, sha256=${m.sha256.slice(0, 12)}…)`);
  }
  if (outRegistryDir) {
    console.log(`[mods-registry] 已输出独立分支目录：${outRegistryDir}`);
  }
}
