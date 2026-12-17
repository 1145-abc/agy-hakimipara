/**
 * 本地插件安装归一化、静态安全审计、确定性打包与 GitHub MOD 仓库一键发布器
 * (src/extension-publisher.js)
 *
 * 零第三方依赖（纯 Node 内置 crypto / fs / os / path / child_process）：
 * 1. 支持 4 种本地安装输入：.zip 压缩包（自动剥离 macOS __MACOSX 与单层包裹目录）、
 *    浏览器文件夹/多文件上传、单个 .mjs/.js 脚本（自动补齐标准目录结构）、本机磁盘路径导入；
 * 2. 与 scripts/market-check.mjs 对齐的静态能力扫描、反混淆校验与敏感凭据防泄漏扫描；
 * 3. 一键导出确定性 <id>-v<version>.zip，或通过 GitHub REST Git Data API（免本机 git 仓库）
 *    自动提交 Pull Request / 维护者直推至 LeisureLake/agy-hakimipara 的 mods-registry 分支。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  CONSOLE_MODULES,
  EXTENSION_CAPABILITIES,
  isKnownConsoleModule,
  normalizeCapabilities,
  normalizeExtensionModule,
} from './extension-modules.js';
import {
  EXTENSION_API_VERSION,
  ID_RE,
  MARKET_SCHEMA_VERSION,
  compareVersions,
  createZipBuffer,
  readZipBuffer,
  safeZipPath,
} from './extension-market.js';
import { MARKET_SOURCE_FILE } from './extensions-loader.js';
import { proxyAwareFetch } from './system-proxy.js';
import { isRemoteExtensionSpec, resolveRemoteExtensionInput } from './market-remote-import.js';

export const DEFAULT_MOD_REPO = 'LeisureLake/agy-hakimipara';
export const DEFAULT_MOD_BRANCH = 'mods-registry';
export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const MAX_LOCAL_ZIP_BYTES = 20 * 1024 * 1024;
const MAX_LOCAL_UNPACKED_BYTES = 50 * 1024 * 1024;
const MAX_LOCAL_FILES = 500;

const SKIP_DIR_SEGMENTS = new Set(['node_modules', '.git', '.hakimi-cache', '.trash', '__MACOSX']);
const SKIP_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db', MARKET_SOURCE_FILE, '.hakimi-local.json']);

const CAPABILITY_SCAN_RULES = [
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

const SECRET_LEAK_RULES = [
  { label: 'GitHub 个人访问令牌 (ghp_ / github_pat_)', re: /\b(?:ghp_[A-Za-z0-9]{24,}|github_pat_[A-Za-z0-9_]{24,})\b/ },
  { label: 'OpenAI / 兼容平台密钥 (sk-)', re: /\bsk-[A-Za-z0-9_-]{28,}\b/ },
  { label: 'Bilibili 登录凭据 (SESSDATA / bili_jct)', re: /\b(?:SESSDATA=[A-Za-z0-9%._-]{16,}|bili_jct=[0-9a-f]{32})\b/i },
  { label: '私钥区块 (PRIVATE KEY)', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function isTestPlaceholderExtension(id, manifest = null) {
  const clean = String(id || '').trim().toLowerCase();
  if (!clean || clean.startsWith('test-') || clean.startsWith('_') || clean.startsWith('.')) {
    return true;
  }
  return Boolean(manifest && manifest.placeholder === true);
}

export function suggestNextPatchVersion(ver) {
  const m = String(ver || '1.0.0').trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return '1.0.1';
  return `${Number(m[1])}.${Number(m[2])}.${Number(m[3]) + 1}`;
}

export function maskGithubToken(token) {
  const raw = String(token || '').trim();
  if (!raw) return '';
  if (raw.length <= 10) return '****';
  return `${raw.slice(0, 6)}••••${raw.slice(-4)}`;
}

function shouldIgnoreEntryPath(rawRelPath) {
  const norm = String(rawRelPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm || norm.endsWith('/')) return true;
  const parts = norm.split('/').filter(Boolean);
  if (parts.length === 0) return true;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i];
    if (SKIP_DIR_SEGMENTS.has(seg) || seg.startsWith('.')) return true;
  }
  const base = parts[parts.length - 1];
  if (SKIP_FILE_NAMES.has(base)) return true;
  if (base.startsWith('._') || base.endsWith('.tmp') || base.endsWith('.bak')) return true;
  if (/^\.env(?:\.|$)/i.test(base)) return true;
  return false;
}

function stripSingleTopLevelFolder(fileMap) {
  if (fileMap.has('extension.json') || fileMap.has('index.mjs') || fileMap.has('index.js')) {
    return { files: fileMap, unwrappedRoot: '' };
  }
  const topSegments = new Set();
  for (const rel of fileMap.keys()) {
    const idx = rel.indexOf('/');
    if (idx <= 0) return { files: fileMap, unwrappedRoot: '' };
    topSegments.add(rel.slice(0, idx));
    if (topSegments.size > 1) return { files: fileMap, unwrappedRoot: '' };
  }
  const [onlyRoot] = [...topSegments];
  if (!onlyRoot) return { files: fileMap, unwrappedRoot: '' };
  const stripped = new Map();
  const prefix = `${onlyRoot}/`;
  for (const [rel, buf] of fileMap.entries()) {
    const sub = rel.slice(prefix.length);
    if (sub && !shouldIgnoreEntryPath(sub) && safeZipPath(sub)) {
      stripped.set(sub, buf);
    }
  }
  return stripped.size > 0 ? { files: stripped, unwrappedRoot: onlyRoot } : { files: fileMap, unwrappedRoot: '' };
}

function sanitizeCandidateId(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\.(?:zip|mjs|js|cjs)$/i, '')
    .replace(/-v?\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/i, '')
    .replace(/-(?:main|master|beta)$/i, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^([^a-z])/, 'ext-$1')
    .slice(0, 40)
    .replace(/-+$/, '');
  if (ID_RE.test(cleaned)) return cleaned;
  return '';
}

function inferMetaFromScriptSource(code) {
  const src = String(code || '');
  const pickStr = (key) => {
    const re = new RegExp(`\\b${key}\\s*:\\s*(['"\`])([^'"\`\\r\\n]{1,200})\\1`);
    const m = src.match(re);
    return m ? m[2].trim() : '';
  };
  return {
    id: pickStr('id'),
    name: pickStr('name'),
    version: pickStr('version'),
    description: pickStr('description'),
    module: pickStr('module'),
    capsuleId: pickStr('capsuleId'),
    capsuleLabel: pickStr('capsuleLabel'),
    author: pickStr('author'),
    license: pickStr('license'),
    homepage: pickStr('homepage'),
  };
}

export function detectCapabilitiesInFiles(fileMap) {
  const detected = new Set();
  const details = [];
  for (const [rel, buf] of fileMap.entries()) {
    if (!/\.(?:mjs|js|cjs)$/i.test(rel)) continue;
    const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? '');
    for (const rule of CAPABILITY_SCAN_RULES) {
      if (rule.patterns.some((re) => re.test(text))) {
        detected.add(rule.cap);
        details.push({ file: rel, capability: rule.cap, hint: rule.hint });
      }
    }
  }
  return {
    capabilities: normalizeCapabilities([...detected]),
    details,
  };
}

function generateDefaultReadme(manifest) {
  const modNorm = normalizeExtensionModule(manifest.module);
  const caps = Array.isArray(manifest.capabilities) && manifest.capabilities.length > 0
    ? manifest.capabilities.map((c) => `\`${c}\``).join(', ')
    : '无特殊外部权限';
  return `# ${manifest.name || manifest.id}

- 插件 ID：\`${manifest.id}\`
- 版本：\`${manifest.version || '1.0.0'}\`
- 所属模块：\`${modNorm.module}\`（${modNorm.moduleLabel}）
- 声明权限：${caps}

## 功能简介

${manifest.description || `${manifest.name || manifest.id} 扩展插件。`}
`;
}

function generateDefaultMitLicense(author = 'Community Developer') {
  return `MIT License

Copyright (c) ${new Date().getFullYear()} ${author || 'Community Developer'}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
`;
}

function collectLocalDiskFiles(targetPath) {
  const expanded = String(targetPath || '').trim().replace(/^~(?=$|[\\/])/, os.homedir());
  if (!expanded) throw new Error('本地路径不能为空');
  const resolved = path.resolve(expanded);
  if (!fs.existsSync(resolved)) {
    throw new Error(`找不到本地路径：${resolved}`);
  }
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink()) {
    throw new Error('安全限制：不允许直接导入符号链接路径');
  }
  if (st.isFile()) {
    const ext = path.extname(resolved).toLowerCase();
    const buf = fs.readFileSync(resolved);
    if (ext === '.zip') {
      if (buf.length > MAX_LOCAL_ZIP_BYTES) throw new Error('本地 ZIP 安装包体积超过 20MB 上限');
      return { rawZipBuf: buf, stemHint: path.basename(resolved, ext) };
    }
    if (ext === '.mjs' || ext === '.js') {
      if (buf.length > MAX_LOCAL_UNPACKED_BYTES) throw new Error('脚本文件体积超过上限');
      const map = new Map([[path.basename(resolved), buf]]);
      return { rawFiles: map, stemHint: path.basename(resolved, ext) };
    }
    throw new Error('仅支持导入 .zip 插件包、.mjs/.js 单文件脚本或包含插件源码的文件夹');
  }
  if (!st.isDirectory()) {
    throw new Error('不支持的本地文件系统对象');
  }

  const out = new Map();
  let totalBytes = 0;
  function walk(curDir) {
    const entries = fs.readdirSync(curDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
    for (const ent of entries) {
      const full = path.join(curDir, ent.name);
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw new Error(`插件目录不允许包含符号链接：${ent.name}`);
      }
      const rel = path.relative(resolved, full).split(path.sep).join('/');
      if (lst.isDirectory()) {
        if (SKIP_DIR_SEGMENTS.has(ent.name) || ent.name.startsWith('.')) continue;
        walk(full);
      } else if (lst.isFile()) {
        if (shouldIgnoreEntryPath(rel)) continue;
        if (!safeZipPath(rel)) throw new Error(`存在非法相对路径：${rel}`);
        if (out.size >= MAX_LOCAL_FILES) throw new Error(`插件文件数量超过上限 (${MAX_LOCAL_FILES})`);
        const data = fs.readFileSync(full);
        totalBytes += data.length;
        if (totalBytes > MAX_LOCAL_UNPACKED_BYTES) throw new Error('插件目录总大小超过 50MB 上限');
        out.set(rel, data);
      }
    }
  }
  walk(resolved);
  return { rawFiles: out, stemHint: path.basename(resolved) };
}

/**
 * 将用户上传的 .zip、多文件列表、单脚本或本机路径归一化为标准目录插件文件树。
 */
export function normalizeLocalExtensionInput({
  zipBase64 = '',
  fileName = '',
  files = null,
  localPath = '',
  overrideId = '',
  overrideName = '',
  overrideModule = '',
  author = '',
  pluginVersion = '3.5.0',
} = {}) {
  let workingMap = new Map();
  let stemHint = sanitizeCandidateId(fileName);

  if (String(localPath || '').trim()) {
    const disk = collectLocalDiskFiles(localPath);
    if (!stemHint) stemHint = sanitizeCandidateId(disk.stemHint);
    if (disk.rawZipBuf) {
      const parsed = readZipBuffer(disk.rawZipBuf);
      for (const [k, v] of parsed.entries()) {
        if (!shouldIgnoreEntryPath(k)) workingMap.set(k, v);
      }
    } else if (disk.rawFiles) {
      workingMap = disk.rawFiles;
    }
  } else if (String(zipBase64 || '').trim()) {
    const strippedB64 = String(zipBase64).trim().replace(/^data:[^;]+;base64,/i, '');
    const zipBuf = Buffer.from(strippedB64, 'base64');
    if (!zipBuf.length) throw new Error('上传的 ZIP 内容为空');
    if (zipBuf.length > MAX_LOCAL_ZIP_BYTES) throw new Error('ZIP 安装包超过 20MB 体积上限');
    const parsed = readZipBuffer(zipBuf);
    for (const [k, v] of parsed.entries()) {
      if (!shouldIgnoreEntryPath(k)) workingMap.set(k, v);
    }
  } else if (Array.isArray(files) && files.length > 0) {
    if (files.length > MAX_LOCAL_FILES) {
      throw new Error(`上传文件数量超过上限 (${MAX_LOCAL_FILES})`);
    }
    let totalBytes = 0;
    for (const item of files) {
      if (!isPlainObject(item)) continue;
      const rawRel = String(item.path || item.name || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
      if (!rawRel || shouldIgnoreEntryPath(rawRel)) continue;
      if (!safeZipPath(rawRel)) throw new Error(`上传文件名包含不安全路径：${rawRel}`);
      let buf;
      if (typeof item.contentBase64 === 'string' && item.contentBase64) {
        const cleanB64 = item.contentBase64.replace(/^data:[^;]+;base64,/i, '');
        buf = Buffer.from(cleanB64, 'base64');
      } else if (typeof item.content === 'string') {
        buf = Buffer.from(item.content, 'utf8');
      } else {
        buf = Buffer.alloc(0);
      }
      totalBytes += buf.length;
      if (totalBytes > MAX_LOCAL_UNPACKED_BYTES) throw new Error('上传文件总大小超过 50MB 上限');
      workingMap.set(rawRel, buf);
      if (!stemHint && files.length === 1) {
        stemHint = sanitizeCandidateId(path.posix.basename(rawRel));
      }
    }
  } else {
    throw new Error('请选择插件 .zip 包、.mjs/.js 脚本、插件文件夹或填写本机路径');
  }

  const unwrapped = stripSingleTopLevelFolder(workingMap);
  workingMap = unwrapped.files;
  if (!stemHint && unwrapped.unwrappedRoot) {
    stemHint = sanitizeCandidateId(unwrapped.unwrappedRoot);
  }
  if (workingMap.size === 0) {
    throw new Error('未在所选内容中找到有效的插件文件');
  }

  // 单脚本自动映射为 index.mjs
  if (!workingMap.has('index.mjs') && !workingMap.has('index.js')) {
    const rootJsFiles = [...workingMap.keys()].filter((k) => !k.includes('/') && /\.(?:mjs|js)$/i.test(k));
    if (rootJsFiles.length === 1) {
      const onlyScript = rootJsFiles[0];
      if (!stemHint) stemHint = sanitizeCandidateId(onlyScript);
      const scriptBuf = workingMap.get(onlyScript);
      workingMap.delete(onlyScript);
      workingMap.set('index.mjs', scriptBuf);
    }
  }

  let rawManifest = null;
  if (workingMap.has('extension.json')) {
    try {
      rawManifest = JSON.parse(workingMap.get('extension.json').toString('utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      throw new Error(`extension.json JSON 格式无效：${err?.message || err}`);
    }
    if (!isPlainObject(rawManifest)) {
      throw new Error('extension.json 顶层必须是 JSON 对象');
    }
  }

  const declaredEntry = String(rawManifest?.entry || '').trim();
  const entryName = (declaredEntry && safeZipPath(declaredEntry) && workingMap.has(declaredEntry))
    ? declaredEntry
    : (workingMap.has('index.mjs') ? 'index.mjs' : (workingMap.has('index.js') ? 'index.js' : ''));
  if (!entryName) {
    throw new Error('插件包缺少入口文件 index.mjs 或 index.js');
  }

  const entrySource = workingMap.get(entryName).toString('utf8');
  const inferred = inferMetaFromScriptSource(entrySource);

  const finalId = String(
    (overrideId && String(overrideId).trim())
    || rawManifest?.id
    || sanitizeCandidateId(inferred.id)
    || stemHint
    || '',
  ).trim();

  if (!ID_RE.test(finalId)) {
    throw new Error(`插件 ID「${finalId || '空'}」不合法（要求小写字母开头，仅含小写字母、数字与短横线，2~40 字符）`);
  }

  const rawApi = Number(rawManifest?.api ?? 1) || 1;
  if (rawApi > EXTENSION_API_VERSION) {
    throw new Error(`该插件需要扩展接口 v${rawApi}，当前控制台仅支持 v${EXTENSION_API_VERSION}`);
  }
  const minVer = String(rawManifest?.minPluginVersion || '3.1.5').trim();
  if (minVer && compareVersions(minVer, pluginVersion) > 0) {
    throw new Error(`该插件需要主程序 v${minVer} 以上（当前 v${pluginVersion}）`);
  }

  if (Array.isArray(rawManifest?.capabilities)) {
    const unknownCap = rawManifest.capabilities.find(
      (c) => typeof c !== 'string' || !Object.hasOwn(EXTENSION_CAPABILITIES, c.trim().toLowerCase()),
    );
    if (unknownCap !== undefined) {
      throw new Error(`插件声明了未知权限：${String(unknownCap)}`);
    }
  }

  const scan = detectCapabilitiesInFiles(workingMap);
  const declaredCaps = normalizeCapabilities(rawManifest?.capabilities || []);
  const undeclaredCaps = scan.capabilities.filter((c) => !declaredCaps.includes(c));
  const mergedCaps = normalizeCapabilities([...declaredCaps, ...scan.capabilities]);

  const modNorm = normalizeExtensionModule(overrideModule || rawManifest?.module || inferred.module || 'ops');
  const rawVersion = String(rawManifest?.version || inferred.version || '1.0.0').trim();
  const finalVersion = SEMVER_RE.test(rawVersion) ? rawVersion : '1.0.0';
  const finalName = String(overrideName || rawManifest?.name || inferred.name || finalId).trim().slice(0, 60) || finalId;
  const finalDesc = String(rawManifest?.description || inferred.description || `${finalName} 本地安装扩展`).trim().slice(0, 200);
  const finalAuthor = String(author || rawManifest?.author || inferred.author || 'Local Developer').trim().slice(0, 60) || 'Local Developer';
  const finalLicense = String(rawManifest?.license || inferred.license || 'MIT').trim().slice(0, 32) || 'MIT';

  const normalizedManifest = {
    ...(rawManifest || {}),
    id: finalId,
    name: finalName,
    version: finalVersion,
    description: finalDesc,
    module: modNorm.module,
    capsuleId: String(rawManifest?.capsuleId || inferred.capsuleId || finalId).trim().slice(0, 64),
    capsuleLabel: String(rawManifest?.capsuleLabel || inferred.capsuleLabel || finalName).trim().slice(0, 40),
    tags: Array.isArray(rawManifest?.tags)
      ? [...new Set(rawManifest.tags.map((t) => String(t || '').trim().slice(0, 24)).filter(Boolean))].slice(0, 10)
      : [modNorm.moduleLabel],
    author: finalAuthor,
    license: finalLicense,
    homepage: String(rawManifest?.homepage || inferred.homepage || '').trim().slice(0, 200),
    api: rawApi,
    minPluginVersion: minVer || '3.1.5',
    requires: Array.isArray(rawManifest?.requires) ? rawManifest.requires : [],
    capabilities: mergedCaps,
  };

  workingMap.set('extension.json', Buffer.from(`${JSON.stringify(normalizedManifest, null, 2)}\n`, 'utf8'));
  if (!workingMap.has('README.md')) {
    workingMap.set('README.md', Buffer.from(generateDefaultReadme(normalizedManifest), 'utf8'));
  }
  if (!workingMap.has('LICENSE')) {
    workingMap.set('LICENSE', Buffer.from(generateDefaultMitLicense(finalAuthor), 'utf8'));
  }

  // 稳定字典序排列文件
  const sortedEntries = [...workingMap.entries()].sort(([a], [b]) => (a < b ? -1 : (a > b ? 1 : 0)));
  const orderedFiles = new Map(sortedEntries);
  const zipBuf = createZipBuffer(sortedEntries);
  const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');

  return {
    id: finalId,
    manifest: normalizedManifest,
    module: modNorm.module,
    moduleLabel: modNorm.moduleLabel,
    capabilities: mergedCaps,
    capabilityDetails: mergedCaps.map((c) => EXTENSION_CAPABILITIES[c]).filter(Boolean),
    undeclaredCapabilities: undeclaredCaps,
    entryName,
    files: orderedFiles,
    sha256,
    sizeBytes: zipBuf.length,
    autoWrapped: !rawManifest,
  };
}

function collectDeterministicExtensionFiles(extRootDir) {
  const out = [];
  function walk(curDir) {
    const entries = fs.readdirSync(curDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
    for (const ent of entries) {
      const full = path.join(curDir, ent.name);
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw new Error(`插件目录不允许包含符号链接：${ent.name}`);
      }
      const rel = path.relative(extRootDir, full).split(path.sep).join('/');
      if (lst.isDirectory()) {
        if (SKIP_DIR_SEGMENTS.has(ent.name) || ent.name.startsWith('.')) continue;
        walk(full);
      } else if (lst.isFile()) {
        if (shouldIgnoreEntryPath(rel)) continue;
        out.push([rel, fs.readFileSync(full)]);
      }
    }
  }
  walk(extRootDir);
  return out;
}

/**
 * 执行与 scripts/market-check.mjs 一致的发布前静态安全、反混淆与隐私审计。
 */
export function auditExtensionFileEntries(extId, fileEntries, { rejectTestPlaceholder = true } = {}) {
  const fileMap = fileEntries instanceof Map ? fileEntries : new Map(fileEntries);
  const errors = [];
  const warnings = [];
  const missingFiles = [];

  for (const reqFile of ['extension.json', 'README.md', 'LICENSE']) {
    if (!fileMap.has(reqFile)) {
      missingFiles.push(reqFile);
      errors.push(`缺少必填文件：${reqFile}`);
    }
  }
  const entryName = fileMap.has('index.mjs')
    ? 'index.mjs'
    : (fileMap.has('index.js') ? 'index.js' : '');
  if (!entryName) {
    errors.push('缺少入口文件：index.mjs 或 index.js');
  }

  let manifest = null;
  if (fileMap.has('extension.json')) {
    try {
      manifest = JSON.parse(fileMap.get('extension.json').toString('utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      errors.push(`extension.json 解析失败：${err?.message || err}`);
    }
  }

  let modNorm = normalizeExtensionModule(manifest?.module || '');
  const declaredCaps = [];

  if (manifest && typeof manifest === 'object') {
    if (!ID_RE.test(String(manifest.id || ''))) {
      errors.push(`extension.json id 无效（要求小写字母开头，仅含小写字母/数字/-，2~40 字符）：${manifest.id}`);
    } else if (extId && manifest.id !== extId) {
      errors.push(`extension.json id (${manifest.id}) 必须与插件目录名 (${extId}) 一致`);
    }
    if (rejectTestPlaceholder && isTestPlaceholderExtension(manifest.id || extId, manifest)) {
      errors.push(`测试占位插件 (${manifest.id || extId}) 禁止提交到官方 MOD 仓库`);
    }
    if (!String(manifest.name || '').trim()) errors.push('extension.json 缺少 name');
    if (!SEMVER_RE.test(String(manifest.version || ''))) {
      errors.push(`extension.json version 须为 x.y.z 语义化版本格式：${manifest.version}`);
    }
    if (!String(manifest.description || '').trim()) errors.push('extension.json 缺少 description');
    if (!String(manifest.author || '').trim()) errors.push('extension.json 缺少 author');
    if (!String(manifest.license || '').trim()) errors.push('extension.json 缺少 license');
    if (!Number.isInteger(Number(manifest.api)) || Number(manifest.api) < 1) {
      errors.push(`extension.json api 须为正整数：${manifest.api}`);
    }

    const rawMod = String(manifest.module || '').trim();
    if (!rawMod) {
      errors.push('extension.json 缺少必填字段 module（daily / behavior / channels / ops）');
    } else {
      modNorm = normalizeExtensionModule(rawMod);
      if (!isKnownConsoleModule(rawMod)) {
        warnings.push(`module="${rawMod}" 将自动归入「${modNorm.moduleLabel} (${modNorm.module})」`);
      }
    }

    if (!Array.isArray(manifest.capabilities)) {
      errors.push('extension.json 缺少 capabilities 数组（无额外权限请填 []）');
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

  const scan = detectCapabilitiesInFiles(fileMap);
  const declaredSet = new Set(declaredCaps);
  const missingCapabilities = scan.capabilities.filter((c) => !declaredSet.has(c));

  for (const [rel, buf] of fileMap.entries()) {
    const isCode = /\.(?:mjs|js|cjs)$/i.test(rel);
    const isText = isCode || /\.(?:json|md|txt|ya?ml|toml|py)$/i.test(rel);
    if (!isText) continue;
    const source = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? '');

    for (const secretRule of SECRET_LEAK_RULES) {
      if (secretRule.re.test(source)) {
        errors.push(`${rel} 检测到疑似硬编码敏感凭据（${secretRule.label}），请移除后再发布`);
      }
    }

    if (!isCode) continue;
    const nonEmptyLines = source.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const maxLine = nonEmptyLines.reduce((m, l) => Math.max(m, l.length), 0);
    const avgLine = nonEmptyLines.length ? source.length / nonEmptyLines.length : 0;
    if (maxLine > 2000 || (nonEmptyLines.length > 5 && avgLine > 400)) {
      errors.push(`${rel} 疑似压缩或混淆代码（单行最长 ${maxLine} 字，平均 ${Math.round(avgLine)} 字），MOD 仓库仅接受清晰可读的源码`);
    }
    for (const rule of CAPABILITY_SCAN_RULES) {
      if (rule.patterns.some((re) => re.test(source)) && !declaredSet.has(rule.cap)) {
        errors.push(`${rel} ${rule.hint}，但 extension.json 未声明 capabilities: "${rule.cap}"`);
      }
    }
  }

  // 检查入口内硬编码 id / version 是否与 extension.json 冲突（与 market-check 动态校验对齐）
  if (entryName && manifest) {
    const entryMeta = inferMetaFromScriptSource(fileMap.get(entryName).toString('utf8'));
    if (entryMeta.id && manifest.id && entryMeta.id !== manifest.id) {
      errors.push(`${entryName} 导出的 id (${entryMeta.id}) 与 extension.json (${manifest.id}) 不一致`);
    }
    if (entryMeta.version && manifest.version && entryMeta.version !== manifest.version) {
      errors.push(`${entryName} 导出的 version (${entryMeta.version}) 与 extension.json (${manifest.version}) 不一致`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    missingFiles,
    missingCapabilities,
    detectedCapabilities: scan.capabilities,
    declaredCapabilities: declaredCaps,
    canAutoFix: missingFiles.length > 0 || missingCapabilities.length > 0 || !manifest,
    module: modNorm.module,
    moduleLabel: modNorm.moduleLabel,
    manifest,
  };
}

export function buildModsRegistryReadme(remoteIndex, repoSlug = DEFAULT_MOD_REPO) {
  const rows = (Array.isArray(remoteIndex.modules) ? remoteIndex.modules : []).map((m) => (
    `| \`${m.id}\` | ${m.name} | \`${m.version}\` | \`${m.module}\` (${m.capsuleLabel || m.name}) | \`${(m.capabilities || []).join(', ') || 'none'}\` | \`${m.sizeBytes} B\` |`
  ));
  const authoringDocUrl = `https://github.com/${repoSlug}/blob/main/docs/guides/EXTENSION_AUTHORING.md`;
  return [
    '# AGY哈基米控制台 · 官方插件市场索引分支 (`mods-registry`)',
    '',
    `> 本分支为独立 orphan 分支，托管 \`${repoSlug}\` 插件商店的精选扩展包与 \`index.json\` 索引。`,
    '> 所有 `test-*` 仅测试用占位包均已剔除；每个扩展包均通过 `scripts/market-check.mjs` 静态安全与能力审计。',
    '',
    `- 索引地址：\`${remoteIndex.assetsBase}index.json\``,
    `- 收录插件数：**${rows.length}**`,
    '',
    '| 插件 ID | 名称 | 版本 | 归属模块 / 胶囊 | 权限声明 | 包体积 |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
    '## 安装与试装',
    '',
    '- **商店一键安装**：打开 AGY哈基米控制台 → **「插件商店」** 搜索对应插件点击安装或更新即可生效，无需修改控制台源码。',
    '- **未合并 PR / 社区仓库试装（`v4.1.6+`）**：在「插件商店」远端导入输入框直接填写 `pr:<编号>`（如 `pr:78`）、GitHub PR / 仓库 / Gist 链接或 HTTPS `.zip` 地址，即可一键安全试装。',
    '',
    '## 开发与投稿规范（v4.1.6+）',
    '',
    `> 完整规范请查阅主分支文档：[插件开发与投稿规范 (EXTENSION_AUTHORING.md)](${authoringDocUrl})`,
    '',
    '- **目录必填文件**：`extensions/<id>/` 下必须包含 `extension.json`、`index.mjs`（或 `index.js`）、`README.md`、`LICENSE`，且 `extension.json` 的 `id` 需匹配 `/^[a-z][a-z0-9-]{1,39}$/` 并与目录名一致（禁止软链接、代码混淆与硬编码密钥）。',
    '- **模块与能力对齐**：`module` 须填 `daily`（日常工作台）/ `behavior`（聊天行为）/ `channels`（接入与频道）/ `ops`（管理与运维）；`capabilities` 数组必须与源码用到的 `network` / `filesystem` / `process` / `dynamic-code` / `plugin-config` / `onebot` / `external-mcp` 严格对齐。',
    '- **v4.1.6+ 通用扩展原语**：支持通过 `setupGuide.panelAction` + `postMessage` 在控制台内嵌 `<iframe sandbox="allow-scripts">` 可视化面板（HTML ≤ 512KB，物理隔离 Token），以及在 `hooks.onBeforeWake` 中依据 `isOwnerSession` 与 `recentUserText` 按话题按需返回 `extraPrompt`（闲聊 0 额外 Token）。',
    '- **零冲突投稿（推荐）**：在控制台「插件商店 → 发布到 GitHub MOD 仓库」免先安装直选源码或 `.zip` 提交纯源码 PR（仅改动 `extensions/<id>/*`，合并后由 Actions 自动打包更新 `packages/`、`index.json` 与本文件）；也支持提交标题以 `[MOD投稿]` 开头的 Issue 并上传 `.zip` 附件由机器人自动审计上架。',
    '',
  ].join('\n');
}

function buildPrSummaryMarkdown({ entry, audit, fileCount }) {
  const capsText = entry.capabilities.length > 0
    ? entry.capabilities.map((c) => `\`${c}\``).join(', ')
    : '无特殊敏感权限 (`[]`)';
  const lines = [
    '### 🧩 AGY哈基米插件市场 MOD 投稿与安全审查报告',
    '',
    '| 项目 | 内容 |',
    '|---|---|',
    `| **插件 ID** | \`${entry.id}\` |`,
    `| **显示名称 / 胶囊** | ${entry.name}（\`${entry.capsuleLabel}\`） |`,
    `| **版本号** | \`v${entry.version}\` |`,
    `| **归属模块** | ${CONSOLE_MODULES.find((m) => m.id === entry.module)?.label || entry.module} (\`${entry.module}\`) |`,
    `| **作者 / 协议** | ${entry.author} · \`${entry.license}\` |`,
    `| **权限声明** | ${capsText} |`,
    `| **安装包路径** | \`${entry.path}\`（共 ${fileCount} 个源码文件，\`${entry.sizeBytes} B\`） |`,
    `| **确定性 SHA-256** | \`${entry.sha256}\` |`,
    `| **本地静态安全审计** | ${audit.ok ? '✅ 已通过（必填文件、权限对齐、反混淆与凭据脱敏扫描）' : '⚠️ 待修复'} |`,
    '',
    '#### 功能简介',
    '',
    entry.description || '（无）',
    '',
    '> 由 AGY哈基米控制台「插件商店 → 发布到 GitHub MOD 仓库」自动打包生成。',
  ];
  return lines.join('\n');
}

function probeGhCliToken(execFn = execFileSync) {
  try {
    const out = execFn('gh', ['auth', 'token'], {
      encoding: 'utf8',
      timeout: 2800,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const tok = String(out || '').trim();
    return tok.length >= 16 ? tok : '';
  } catch {
    return '';
  }
}

/**
 * 创建插件本地准备、ZIP 导出与 GitHub MOD 仓库发布控制器。
 */
export function createExtensionPublisher({
  extensionManager,
  stateDir = '',
  fetcher = proxyAwareFetch,
  probeGhTokenFn = probeGhCliToken,
  rememberProtectedCredential = null,
  log = () => {},
} = {}) {
  const resolvedStateDir = stateDir || extensionManager?.stateDir || '';
  const settingsFile = resolvedStateDir ? path.join(resolvedStateDir, 'github-mod-publisher.json') : '';

  function readSavedSettings() {
    if (!settingsFile) return { repo: DEFAULT_MOD_REPO, branch: DEFAULT_MOD_BRANCH, githubToken: '' };
    try {
      if (!fs.existsSync(settingsFile)) {
        return { repo: DEFAULT_MOD_REPO, branch: DEFAULT_MOD_BRANCH, githubToken: '' };
      }
      const raw = JSON.parse(fs.readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, ''));
      const repo = REPO_SLUG_RE.test(String(raw?.repo || '').trim()) ? String(raw.repo).trim() : DEFAULT_MOD_REPO;
      const branch = String(raw?.branch || DEFAULT_MOD_BRANCH).trim() || DEFAULT_MOD_BRANCH;
      const tok = String(raw?.githubToken || '').trim();
      if (tok && typeof rememberProtectedCredential === 'function') {
        rememberProtectedCredential(tok);
      }
      return { repo, branch, githubToken: tok };
    } catch {
      return { repo: DEFAULT_MOD_REPO, branch: DEFAULT_MOD_BRANCH, githubToken: '' };
    }
  }

  function writeSavedSettings(next) {
    if (!settingsFile) return;
    const payload = {
      repo: REPO_SLUG_RE.test(String(next?.repo || '').trim()) ? String(next.repo).trim() : DEFAULT_MOD_REPO,
      branch: String(next?.branch || DEFAULT_MOD_BRANCH).trim() || DEFAULT_MOD_BRANCH,
      githubToken: String(next?.githubToken || '').trim(),
      updatedAt: new Date().toISOString(),
    };
    if (payload.githubToken && typeof rememberProtectedCredential === 'function') {
      rememberProtectedCredential(payload.githubToken);
    }
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    const tmp = `${settingsFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, settingsFile);
  }

  function resolveAuthToken(explicitToken = '') {
    const direct = String(explicitToken || '').trim();
    if (direct) {
      if (typeof rememberProtectedCredential === 'function') rememberProtectedCredential(direct);
      return { token: direct, source: 'input', maskedToken: maskGithubToken(direct) };
    }
    const saved = readSavedSettings();
    if (saved.githubToken) {
      return { token: saved.githubToken, source: 'saved', maskedToken: maskGithubToken(saved.githubToken) };
    }
    const envTok = String(
      process.env.HAKIMIPARA_GITHUB_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '',
    ).trim();
    if (envTok) {
      if (typeof rememberProtectedCredential === 'function') rememberProtectedCredential(envTok);
      return { token: envTok, source: 'env', maskedToken: maskGithubToken(envTok) };
    }
    const ghTok = typeof probeGhTokenFn === 'function' ? String(probeGhTokenFn() || '').trim() : '';
    if (ghTok) {
      if (typeof rememberProtectedCredential === 'function') rememberProtectedCredential(ghTok);
      return { token: ghTok, source: 'gh-cli', maskedToken: maskGithubToken(ghTok) };
    }
    return { token: '', source: 'none', maskedToken: '' };
  }

  function getPublishConfig() {
    const saved = readSavedSettings();
    const auth = resolveAuthToken();
    return {
      ok: true,
      repo: saved.repo,
      branch: saved.branch,
      defaultRepo: DEFAULT_MOD_REPO,
      defaultBranch: DEFAULT_MOD_BRANCH,
      hasSavedToken: Boolean(saved.githubToken),
      authSource: auth.source,
      authConfigured: Boolean(auth.token),
      maskedToken: auth.maskedToken,
      tokenCreateUrl: ['https:', '', 'github' + '.com', 'settings', 'tokens', 'new?description=AGY-Hakimi-Mod-Publisher&scopes=public_repo'].join('/'),
    };
  }

  function updatePublishConfig({ repo, branch, githubToken, clearToken = false } = {}) {
    const prev = readSavedSettings();
    const nextRepo = repo !== undefined && String(repo).trim()
      ? String(repo).trim()
      : prev.repo;
    if (!REPO_SLUG_RE.test(nextRepo)) {
      return { ok: false, status: 400, error: '目标 GitHub 仓库格式须为 owner/repo（例如 LeisureLake/agy-hakimipara）' };
    }
    const nextBranch = branch !== undefined && String(branch).trim()
      ? String(branch).trim()
      : prev.branch;
    if (!/^[A-Za-z0-9._/-]{1,80}$/.test(nextBranch) || nextBranch.includes('..')) {
      return { ok: false, status: 400, error: '目标分支名称格式无效' };
    }
    let nextToken = prev.githubToken;
    if (clearToken) nextToken = '';
    else if (typeof githubToken === 'string' && githubToken.trim()) {
      nextToken = githubToken.trim();
    }
    writeSavedSettings({ repo: nextRepo, branch: nextBranch, githubToken: nextToken });
    return getPublishConfig();
  }

  async function ghRequest(token, apiPath, { method = 'GET', body = undefined, accept = 'application/vnd.github+json', allow404 = false } = {}) {
    const url = apiPath.startsWith('https://') ? apiPath : `https://api.github.com${apiPath}`;
    const headers = {
      Accept: accept,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'agy-hakimipara-mod-publisher',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const res = await fetcher(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (allow404 && res.status === 404) {
      return { status: 404, ok: false, data: null };
    }
    const rawText = await res.text();
    let data = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = rawText;
    }
    if (!res.ok) {
      const apiMsg = isPlainObject(data) && data.message ? data.message : `HTTP ${res.status}`;
      const err = new Error(`GitHub API 请求失败 (${method} ${apiPath}): ${apiMsg}`);
      err.status = res.status;
      throw err;
    }
    return { status: res.status, ok: true, data };
  }

  async function verifyGithubAuth({ githubToken = '', repo = '' } = {}) {
    const saved = readSavedSettings();
    const targetRepo = REPO_SLUG_RE.test(String(repo || '').trim()) ? String(repo).trim() : saved.repo;
    const auth = resolveAuthToken(githubToken);
    if (!auth.token) {
      return {
        ok: false,
        status: 400,
        error: '未检测到 GitHub Token 或本机 gh CLI 登录态，请先粘贴 GitHub Personal Access Token',
      };
    }
    try {
      const userRes = await ghRequest(auth.token, '/user');
      const repoRes = await ghRequest(auth.token, `/repos/${targetRepo}`, { allow404: true });
      const login = String(userRes.data?.login || '');
      const canDirectPush = Boolean(repoRes.ok && repoRes.data?.permissions?.push);
      return {
        ok: true,
        login,
        name: String(userRes.data?.name || login),
        repo: targetRepo,
        branch: saved.branch,
        repoFound: repoRes.ok,
        canDirectPush,
        authSource: auth.source,
        maskedToken: auth.maskedToken,
      };
    } catch (err) {
      return {
        ok: false,
        status: err?.status === 401 ? 401 : 400,
        error: err?.status === 401
          ? 'GitHub Token 无效或已过期，请检查 Token 权限（需 public_repo 或对应仓库 Contents + Pull requests 写权限）'
          : (err?.message || String(err)),
      };
    }
  }

  function locateInstalledExtensionOnDisk(id) {
    const cleanId = String(id || '').trim();
    if (!ID_RE.test(cleanId)) {
      throw new Error(`插件 ID「${cleanId}」格式不合法（须以小写字母开头，仅含小写字母/数字/-，2~40 字符）`);
    }
    const extRoot = extensionManager.extensionsDir;
    const dirPath = path.join(extRoot, cleanId);
    if (fs.existsSync(dirPath) && fs.lstatSync(dirPath).isDirectory()) {
      return { kind: 'directory', dirPath, singleFilePath: '' };
    }
    for (const ext of ['.mjs', '.js']) {
      const fp = path.join(extRoot, `${cleanId}${ext}`);
      if (fs.existsSync(fp) && fs.lstatSync(fp).isFile()) {
        return { kind: 'file', dirPath: '', singleFilePath: fp };
      }
    }
    const rec = extensionManager.list().find((x) => x.id === cleanId);
    if (rec?.fileName) {
      const candidate = path.join(extRoot, rec.fileName);
      if (rec.isDirectory) {
        const subDir = path.dirname(candidate);
        if (fs.existsSync(subDir) && fs.lstatSync(subDir).isDirectory()) {
          return { kind: 'directory', dirPath: subDir, singleFilePath: '' };
        }
      } else if (fs.existsSync(candidate) && fs.lstatSync(candidate).isFile()) {
        return { kind: 'file', dirPath: '', singleFilePath: candidate };
      }
    }
    throw new Error(`本地未找到已安装插件「${cleanId}」`);
  }

  /**
   * 检查、补齐（可选落盘）并打包任意本地已安装的插件。
   */
  async function inspectForPublish(id, {
    patch = null,
    autoFix = false,
    persistChanges = false,
    rawInput = null,
  } = {}) {
    const hasRawInput = Boolean(
      isPlainObject(rawInput)
      && (rawInput.zipBase64 || (Array.isArray(rawInput.files) && rawInput.files.length > 0) || rawInput.localPath || rawInput.remoteUrl),
    );
    let cleanId = String(id || '').trim();
    let located = { kind: 'raw', dirPath: '', singleFilePath: '' };
    let loadedRec = null;
    let fileEntries = [];
    let wasRawSingleFile = false;

    if (hasRawInput) {
      const savedForRemote = readSavedSettings();
      const authForRemote = resolveAuthToken();
      let effectiveRaw = { ...rawInput };
      const remoteCandidate = String(rawInput.remoteUrl || (isRemoteExtensionSpec(rawInput.localPath) ? rawInput.localPath : '')).trim();
      if (remoteCandidate) {
        const fetchedRemote = await resolveRemoteExtensionInput(remoteCandidate, {
          fetcher,
          defaultRepo: savedForRemote.repo,
          githubToken: authForRemote.token,
          overrideId: rawInput.overrideId || cleanId,
          overrideName: rawInput.overrideName || patch?.name || '',
        });
        effectiveRaw = { ...rawInput, ...fetchedRemote };
      }
      if (!effectiveRaw.overrideId && cleanId && ID_RE.test(cleanId)) {
        effectiveRaw.overrideId = cleanId;
      }
      const rawHadSingleOnly = Array.isArray(effectiveRaw.files)
        && effectiveRaw.files.length === 1
        && !String(effectiveRaw.files[0]?.path || '').toLowerCase().endsWith('extension.json');
      const normalizedRaw = normalizeLocalExtensionInput(effectiveRaw);
      wasRawSingleFile = Boolean(normalizedRaw.autoWrapped && rawHadSingleOnly);
      cleanId = normalizedRaw.id;
      fileEntries = [...normalizedRaw.files.entries()];
    } else {
      located = locateInstalledExtensionOnDisk(cleanId);
      loadedRec = extensionManager.list().find((x) => x.id === cleanId) || null;
      if (located.kind === 'directory') {
        fileEntries = collectDeterministicExtensionFiles(located.dirPath);
      } else {
        fileEntries = [['index.mjs', fs.readFileSync(located.singleFilePath)]];
      }
    }
    const fileMap = new Map(fileEntries);

    let manifest = null;
    if (fileMap.has('extension.json')) {
      try {
        manifest = JSON.parse(fileMap.get('extension.json').toString('utf8').replace(/^\uFEFF/, ''));
      } catch {
        manifest = null;
      }
    }

    const entryName = fileMap.has('index.mjs') ? 'index.mjs' : (fileMap.has('index.js') ? 'index.js' : '');
    const entryCode = entryName ? fileMap.get(entryName).toString('utf8') : '';
    const inferred = inferMetaFromScriptSource(entryCode);
    const scan = detectCapabilitiesInFiles(fileMap);

    let diskChanged = false;
    if (isPlainObject(patch) || autoFix) {
      const base = isPlainObject(manifest) ? { ...manifest } : {};
      const modInput = patch?.module ?? base.module ?? loadedRec?.module ?? inferred.module ?? 'ops';
      const modNorm = normalizeExtensionModule(modInput);
      const nextName = String(patch?.name ?? base.name ?? loadedRec?.name ?? inferred.name ?? cleanId).trim().slice(0, 60) || cleanId;
      const nextVerRaw = String(patch?.version ?? base.version ?? loadedRec?.version ?? inferred.version ?? '1.0.0').trim();
      const nextVer = SEMVER_RE.test(nextVerRaw) ? nextVerRaw : (base.version || '1.0.0');
      const nextDesc = String(patch?.description ?? base.description ?? loadedRec?.description ?? inferred.description ?? `${nextName} 扩展插件`).trim().slice(0, 200);
      const nextAuthor = String(patch?.author ?? base.author ?? loadedRec?.author ?? inferred.author ?? 'HAKIMI☆PARA Community').trim().slice(0, 60) || 'HAKIMI☆PARA Community';
      const nextLicense = String(patch?.license ?? base.license ?? loadedRec?.license ?? inferred.license ?? 'MIT').trim().slice(0, 32) || 'MIT';
      const nextHomepage = String(patch?.homepage ?? base.homepage ?? loadedRec?.homepage ?? inferred.homepage ?? '').trim().slice(0, 200);
      const nextCapsuleLabel = String(patch?.capsuleLabel ?? base.capsuleLabel ?? loadedRec?.capsuleLabel ?? nextName).trim().slice(0, 40) || nextName;
      const nextTags = patch?.tags !== undefined
        ? (Array.isArray(patch.tags)
            ? patch.tags
            : String(patch.tags || '').split(/[,，\s]+/)
          ).map((t) => String(t || '').trim().slice(0, 24)).filter(Boolean).slice(0, 10)
        : (Array.isArray(base.tags) && base.tags.length ? base.tags : [modNorm.moduleLabel]);

      const baseCaps = normalizeCapabilities(
        Array.isArray(patch?.capabilities) ? patch.capabilities : (base.capabilities || loadedRec?.capabilities || []),
      );
      const nextCaps = autoFix ? normalizeCapabilities([...baseCaps, ...scan.capabilities]) : baseCaps;

      manifest = {
        ...base,
        id: cleanId,
        name: nextName,
        version: nextVer,
        description: nextDesc,
        module: modNorm.module,
        capsuleId: String(base.capsuleId || loadedRec?.capsuleId || cleanId).trim().slice(0, 64),
        capsuleLabel: nextCapsuleLabel,
        tags: nextTags,
        author: nextAuthor,
        license: nextLicense,
        homepage: nextHomepage,
        api: Number(base.api ?? 1) || 1,
        minPluginVersion: String(base.minPluginVersion || '3.1.5'),
        requires: Array.isArray(base.requires) ? base.requires : [],
        capabilities: nextCaps,
      };
      delete manifest.placeholder;

      fileMap.set('extension.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'));
      if (autoFix && !fileMap.has('README.md')) {
        fileMap.set('README.md', Buffer.from(generateDefaultReadme(manifest), 'utf8'));
      }
      if (autoFix && !fileMap.has('LICENSE')) {
        fileMap.set('LICENSE', Buffer.from(generateDefaultMitLicense(nextAuthor), 'utf8'));
      }
      // 若入口源码中硬编码了旧 version，与新 manifest.version 同步避免 market-check 报错
      if (entryName && inferred.version && inferred.version !== manifest.version) {
        const syncedCode = entryCode.replace(
          /(\bversion\s*:\s*['"`])([^'"`\r\n]+)(['"`])/,
          `$1${manifest.version}$3`,
        );
        if (syncedCode !== entryCode) {
          fileMap.set(entryName, Buffer.from(syncedCode, 'utf8'));
        }
      }

      if (persistChanges && !hasRawInput) {
        const targetDir = path.join(extensionManager.extensionsDir, cleanId);
        extensionManager.pauseWatch?.(cleanId);
        try {
          fs.mkdirSync(targetDir, { recursive: true });
          for (const [rel, buf] of fileMap.entries()) {
            const dst = path.join(targetDir, ...rel.split('/'));
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.writeFileSync(dst, buf);
          }
          if (located.kind === 'file' && located.singleFilePath && fs.existsSync(located.singleFilePath)) {
            fs.unlinkSync(located.singleFilePath);
          }
          diskChanged = true;
        } finally {
          extensionManager.resumeWatch?.();
        }
        await extensionManager.reload({ changedEntry: cleanId });
      }
    }

    const sortedEntries = [...fileMap.entries()].sort(([a], [b]) => (a < b ? -1 : (a > b ? 1 : 0)));
    const audit = auditExtensionFileEntries(cleanId, sortedEntries, { rejectTestPlaceholder: true });
    const latestRec = hasRawInput ? null : (extensionManager.list().find((x) => x.id === cleanId) || loadedRec);
    if (latestRec?.loadFailed) {
      audit.ok = false;
      audit.errors.push(`当前扩展在沙箱中加载失败：${latestRec.lastError || '未知运行错误'}`);
    }

    const zipBuf = createZipBuffer(sortedEntries);
    const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');
    const effManifest = audit.manifest || manifest || {};
    const ver = SEMVER_RE.test(String(effManifest.version || '')) ? String(effManifest.version) : '1.0.0';
    const zipFileName = `${cleanId}-v${ver}.zip`;
    const modNorm = normalizeExtensionModule(effManifest.module || latestRec?.module || 'ops');
    const today = new Date().toISOString().slice(0, 10);

    const registryEntry = {
      id: cleanId,
      name: String(effManifest.name || latestRec?.name || cleanId),
      version: ver,
      description: String(effManifest.description || latestRec?.description || ''),
      module: modNorm.module,
      capsuleId: String(effManifest.capsuleId || latestRec?.capsuleId || cleanId),
      capsuleLabel: String(effManifest.capsuleLabel || latestRec?.capsuleLabel || effManifest.name || cleanId),
      tags: Array.isArray(effManifest.tags) ? effManifest.tags.slice(0, 10) : [],
      author: String(effManifest.author || latestRec?.author || 'HAKIMI☆PARA Community'),
      license: String(effManifest.license || latestRec?.license || 'MIT'),
      homepage: String(effManifest.homepage || latestRec?.homepage || ''),
      api: Number(effManifest.api ?? 1) || 1,
      minPluginVersion: String(effManifest.minPluginVersion || '3.1.5'),
      requires: Array.isArray(effManifest.requires) ? effManifest.requires : [],
      capabilities: normalizeCapabilities(effManifest.capabilities),
      path: `packages/${zipFileName}`,
      sha256,
      sizeBytes: zipBuf.length,
      publishedAt: String(effManifest.publishedAt || today),
      updatedAt: today,
    };

    const reviewMarkdown = buildPrSummaryMarkdown({
      entry: registryEntry,
      audit,
      fileCount: sortedEntries.length,
    });

    const saved = readSavedSettings();
    const issueTitle = `[MOD投稿] ${registryEntry.name} (${registryEntry.id}@v${registryEntry.version})`;
    const issueBody = `${reviewMarkdown}\n\n---\n**附件上传提示**：请将导出的 \`${zipFileName}\` 直接拖入下方评论框完成附上。`;
    const issueFallbackUrl = `https://github.com/${saved.repo}/issues/new?title=${encodeURIComponent(issueTitle)}&body=${encodeURIComponent(issueBody)}`;

    return {
      ok: true,
      id: cleanId,
      diskChanged,
      wasSingleFile: hasRawInput ? Boolean(wasRawSingleFile && !autoFix) : (located.kind === 'file' && !diskChanged),
      fromRawInput: hasRawInput,
      fileList: sortedEntries.map(([rel, b]) => ({ path: rel, sizeBytes: b.length })),
      sortedEntries,
      zipBuf,
      zipFileName,
      sha256,
      sizeBytes: zipBuf.length,
      registryEntry,
      audit,
      reviewMarkdown,
      issueFallbackUrl,
      publishConfig: getPublishConfig(),
    };
  }

  async function exportZipPackage(id, { patch = null, autoFix = true, persistChanges = false, rawInput = null } = {}) {
    const inspected = await inspectForPublish(id, { patch, autoFix, persistChanges: persistChanges && !rawInput, rawInput });
    return {
      ok: true,
      id: inspected.id,
      fileName: inspected.zipFileName,
      zipBase64: inspected.zipBuf.toString('base64'),
      sha256: inspected.sha256,
      sizeBytes: inspected.sizeBytes,
      registryEntry: inspected.registryEntry,
      audit: inspected.audit,
      reviewMarkdown: inspected.reviewMarkdown,
      issueFallbackUrl: inspected.issueFallbackUrl,
    };
  }

  async function ensureForkReady(token, upstreamOwner, repoName, userLogin) {
    const forkSlug = `${userLogin}/${repoName}`;
    let forkRes = await ghRequest(token, `/repos/${forkSlug}`, { allow404: true });
    if (!forkRes.ok) {
      await ghRequest(token, `/repos/${upstreamOwner}/${repoName}/forks`, {
        method: 'POST',
        body: { default_branch_only: false },
      });
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await new Promise((r) => setTimeout(r, 1500));
        forkRes = await ghRequest(token, `/repos/${forkSlug}`, { allow404: true });
        if (forkRes.ok) break;
      }
      if (!forkRes.ok) {
        throw new Error(`创建 Fork 仓库 ${forkSlug} 超时，请稍后重试`);
      }
    }
    return forkSlug;
  }

  /**
   * 通过 GitHub REST Git Data API 将已安装插件一键提交至 MOD 仓库（PR 模式或维护者直推模式）。
   */
  async function publishToGithub(id, {
    mode = 'pr',
    patch = null,
    autoFix = true,
    githubToken = '',
    rememberToken = false,
    repo = '',
    branch = '',
    allowSameVersionOverwrite = false,
    rawInput = null,
    sourceOnlyPr = 'auto',
  } = {}) {
    const publishMode = mode === 'direct' ? 'direct' : 'pr';
    let useSourceOnlyPr = publishMode === 'pr' && sourceOnlyPr === true;
    const saved = readSavedSettings();
    const targetRepo = REPO_SLUG_RE.test(String(repo || '').trim()) ? String(repo).trim() : saved.repo;
    const targetBranch = String(branch || saved.branch || DEFAULT_MOD_BRANCH).trim();
    if (!REPO_SLUG_RE.test(targetRepo)) {
      return { ok: false, status: 400, error: '目标 GitHub MOD 仓库地址无效' };
    }
    if (rememberToken && typeof githubToken === 'string' && githubToken.trim()) {
      writeSavedSettings({ repo: targetRepo, branch: targetBranch, githubToken: githubToken.trim() });
    }

    const auth = resolveAuthToken(githubToken);
    if (!auth.token) {
      return {
        ok: false,
        status: 400,
        error: '缺少 GitHub 访问凭证：请在面板中粘贴 GitHub Personal Access Token（或在本机登录 gh CLI），也可使用「导出 .zip + 免 Token 网页投稿」',
      };
    }

    const inspected = await inspectForPublish(id, {
      patch,
      autoFix,
      persistChanges: Boolean(!rawInput && (patch || autoFix)),
      rawInput,
    });
    if (!inspected.audit.ok) {
      return {
        ok: false,
        status: 400,
        error: `发布前安全与规范检查未通过：${inspected.audit.errors.join('；')}`,
        audit: inspected.audit,
      };
    }

    const [upstreamOwner, repoName] = targetRepo.split('/');
    const userRes = await ghRequest(auth.token, '/user');
    const login = String(userRes.data?.login || '').trim();
    if (!login) {
      return { ok: false, status: 401, error: '无法识别当前 GitHub 账号身份' };
    }

    const upstreamRepoRes = await ghRequest(auth.token, `/repos/${targetRepo}`);
    if (publishMode === 'pr' && sourceOnlyPr === 'auto') {
      const wfProbe = await ghRequest(auth.token, `/repos/${targetRepo}/contents/.github/workflows/mods-registry.yml`, { allow404: true });
      useSourceOnlyPr = Boolean(wfProbe.ok);
    }
    const canDirectPush = Boolean(upstreamRepoRes.data?.permissions?.push);
    if (publishMode === 'direct' && !canDirectPush) {
      return {
        ok: false,
        status: 403,
        error: `当前账号 @${login} 没有 ${targetRepo} 的直接推送权限，请改用「提交 Pull Request 投稿」模式`,
      };
    }

    // 1. 读取上游 mods-registry 最新基准提交、目录树与 index.json
    const baseRefRes = await ghRequest(auth.token, `/repos/${targetRepo}/git/ref/heads/${encodeURIComponent(targetBranch)}`);
    const baseCommitSha = String(baseRefRes.data?.object?.sha || '');
    const baseCommitRes = await ghRequest(auth.token, `/repos/${targetRepo}/git/commits/${baseCommitSha}`);
    const baseTreeSha = String(baseCommitRes.data?.tree?.sha || '');
    const fullTreeRes = await ghRequest(auth.token, `/repos/${targetRepo}/git/trees/${baseTreeSha}?recursive=1`);
    const existingTreeItems = Array.isArray(fullTreeRes.data?.tree) ? fullTreeRes.data.tree : [];

    const indexContentRes = await ghRequest(
      auth.token,
      `/repos/${targetRepo}/contents/index.json?ref=${encodeURIComponent(targetBranch)}`,
      { allow404: true },
    );
    let currentIndex = {
      schema: MARKET_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      assetsBase: `https://raw.githubusercontent.com/${targetRepo}/${targetBranch}/`,
      modules: [],
      revoked: [],
    };
    if (indexContentRes.ok && indexContentRes.data?.content) {
      const decoded = Buffer.from(String(indexContentRes.data.content).replace(/\s+/g, ''), 'base64').toString('utf8');
      const parsed = JSON.parse(decoded.replace(/^\uFEFF/, ''));
      if (isPlainObject(parsed)) currentIndex = parsed;
    }

    const entry = { ...inspected.registryEntry };
    const prevModules = Array.isArray(currentIndex.modules) ? currentIndex.modules : [];
    const prevHit = prevModules.find((m) => m && m.id === entry.id);

    if (prevHit) {
      const cmp = compareVersions(entry.version, prevHit.version);
      if (cmp < 0) {
        return {
          ok: false,
          status: 409,
          error: `远端 MOD 仓库已收录更高版本 ${entry.id} v${prevHit.version}（当前提交 v${entry.version}），请升级版本号后再提交`,
        };
      }
      if (cmp === 0 && prevHit.sha256 !== entry.sha256 && !(publishMode === 'direct' && allowSameVersionOverwrite)) {
        const suggested = suggestNextPatchVersion(prevHit.version);
        return {
          ok: false,
          status: 409,
          needVersionBump: true,
          suggestedVersion: suggested,
          error: `远端 MOD 仓库已存在 ${entry.id} v${prevHit.version}，请将版本号递增为 ${suggested} 后再提交`,
        };
      }
      if (prevHit.publishedAt) entry.publishedAt = prevHit.publishedAt;
    }

    const revokedHit = (Array.isArray(currentIndex.revoked) ? currentIndex.revoked : []).find(
      (r) => r && r.id === entry.id && Array.isArray(r.versions) && r.versions.includes(entry.version),
    );
    if (revokedHit) {
      return {
        ok: false,
        status: 400,
        error: `版本 v${entry.version} 在远端撤回名单中（${revokedHit.reason || '已撤回'}），请升级新版本号再提交`,
      };
    }

    const nextModules = [
      ...prevModules.filter((m) => m && m.id && m.id !== entry.id),
      entry,
    ].sort((a, b) => (a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)));

    const nextIndex = {
      schema: MARKET_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      assetsBase: String(currentIndex.assetsBase || `https://raw.githubusercontent.com/${targetRepo}/${targetBranch}/`),
      modules: nextModules,
      revoked: Array.isArray(currentIndex.revoked) ? currentIndex.revoked : [],
    };
    const nextIndexJson = `${JSON.stringify(nextIndex, null, 2)}\n`;
    const nextReadmeMd = buildModsRegistryReadme(nextIndex, targetRepo);

    // 2. 选择提交落点仓库（直推或同账号用原仓，外部社区用户自动创建/同步 Fork）
    let workRepo = targetRepo;
    const submitBranch = `mod-submit/${entry.id}-v${entry.version}`;
    if (publishMode === 'pr' && !canDirectPush && login.toLowerCase() !== upstreamOwner.toLowerCase()) {
      workRepo = await ensureForkReady(auth.token, upstreamOwner, repoName, login);
      const hasBaseInFork = await ghRequest(auth.token, `/repos/${workRepo}/git/commits/${baseCommitSha}`, { allow404: true });
      if (!hasBaseInFork.ok) {
        // 尝试用 GitHub merge-upstream 同步老 Fork 上的 mods-registry 分支
        try {
          await ghRequest(auth.token, `/repos/${workRepo}/merge-upstream`, {
            method: 'POST',
            body: { branch: targetBranch },
          });
        } catch {
          // 若旧 Fork 从未包含 orphan 分支 mods-registry，自动从上游复制基准树对象并在 Fork 建立该引用
          const replicatedTree = [];
          for (const item of existingTreeItems) {
            if (item.type !== 'blob' || !item.sha || !item.path) continue;
            const blobRes = await ghRequest(auth.token, `/repos/${targetRepo}/git/blobs/${item.sha}`);
            const createdBlob = await ghRequest(auth.token, `/repos/${workRepo}/git/blobs`, {
              method: 'POST',
              body: { content: String(blobRes.data?.content || '').replace(/\s+/g, ''), encoding: 'base64' },
            });
            replicatedTree.push({ path: item.path, mode: item.mode || '100644', type: 'blob', sha: createdBlob.data.sha });
          }
          const forkTree = await ghRequest(auth.token, `/repos/${workRepo}/git/trees`, {
            method: 'POST',
            body: { tree: replicatedTree },
          });
          const forkBaseCommit = await ghRequest(auth.token, `/repos/${workRepo}/git/commits`, {
            method: 'POST',
            body: { message: `chore(sync): sync ${targetBranch} snapshot from ${targetRepo}`, tree: forkTree.data.sha, parents: [] },
          });
          return await finalizeForkCommitAndPr({
            token: auth.token,
            targetRepo,
            targetBranch,
            workRepo,
            login,
            upstreamOwner,
            submitBranch,
            parentCommitSha: forkBaseCommit.data.sha,
            parentTreeSha: forkTree.data.sha,
            existingTreeItems,
            prevHit,
            entry,
            inspected,
            nextIndexJson,
            nextReadmeMd,
            nextIndex,
            sourceOnly: useSourceOnlyPr,
          });
        }
      }
    }

    if (publishMode === 'direct') {
      const newCommitSha = await buildAndCreateModCommit({
        token: auth.token,
        workRepo: targetRepo,
        parentCommitSha: baseCommitSha,
        parentTreeSha: baseTreeSha,
        existingTreeItems,
        prevHit,
        entry,
        inspected,
        nextIndexJson,
        nextReadmeMd,
        sourceOnly: false,
      });
      await ghRequest(auth.token, `/repos/${targetRepo}/git/refs/heads/${encodeURIComponent(targetBranch)}`, {
        method: 'PATCH',
        body: { sha: newCommitSha, force: false },
      });
      const commitUrl = `https://github.com/${targetRepo}/commit/${newCommitSha}`;
      log(`[mod-publish] 已直推发布插件 ${entry.id}@v${entry.version} 至 ${targetRepo}@${targetBranch} (${newCommitSha.slice(0, 7)})`);
      return {
        ok: true,
        mode: 'direct',
        id: entry.id,
        version: entry.version,
        repo: targetRepo,
        branch: targetBranch,
        commitSha: newCommitSha,
        commitUrl,
        rawIndexUrl: `https://raw.githubusercontent.com/${targetRepo}/${targetBranch}/index.json`,
        message: `插件「${entry.name}」v${entry.version} 已直接发布至 ${targetRepo} (${targetBranch})！点击「刷新索引」即可在商店看到。`,
      };
    }

    return finalizeForkCommitAndPr({
      token: auth.token,
      targetRepo,
      targetBranch,
      workRepo,
      login,
      upstreamOwner,
      submitBranch,
      parentCommitSha: baseCommitSha,
      parentTreeSha: baseTreeSha,
      existingTreeItems,
      prevHit,
      entry,
      inspected,
      nextIndexJson,
      nextReadmeMd,
      nextIndex,
      sourceOnly: useSourceOnlyPr,
    });
  }

  async function buildAndCreateModCommit({
    token,
    workRepo,
    parentCommitSha,
    parentTreeSha,
    existingTreeItems,
    prevHit,
    entry,
    inspected,
    nextIndexJson,
    nextReadmeMd,
    sourceOnly = false,
  }) {
    const createBlob = async (bufOrStr) => {
      const b64 = Buffer.isBuffer(bufOrStr)
        ? bufOrStr.toString('base64')
        : Buffer.from(String(bufOrStr), 'utf8').toString('base64');
      const r = await ghRequest(token, `/repos/${workRepo}/git/blobs`, {
        method: 'POST',
        body: { content: b64, encoding: 'base64' },
      });
      return String(r.data.sha);
    };

    const treeEntries = [];
    const newExtPaths = new Set();

    for (const [rel, fileBuf] of inspected.sortedEntries) {
      const treePath = `extensions/${entry.id}/${rel}`;
      newExtPaths.add(treePath);
      const blobSha = await createBlob(fileBuf);
      treeEntries.push({ path: treePath, mode: '100644', type: 'blob', sha: blobSha });
    }

    // 清理该插件在新版本中已移除的旧源码文件与旧版 zip 包
    const extPrefix = `extensions/${entry.id}/`;
    for (const item of existingTreeItems) {
      if (item.type !== 'blob' || !item.path) continue;
      if (item.path.startsWith(extPrefix) && !newExtPaths.has(item.path)) {
        treeEntries.push({ path: item.path, mode: '100644', type: 'blob', sha: null });
      }
    }
    if (!sourceOnly) {
      if (prevHit?.path && prevHit.path !== entry.path && existingTreeItems.some((i) => i.path === prevHit.path)) {
        treeEntries.push({ path: prevHit.path, mode: '100644', type: 'blob', sha: null });
      }

      const zipBlobSha = await createBlob(inspected.zipBuf);
      treeEntries.push({ path: entry.path, mode: '100644', type: 'blob', sha: zipBlobSha });

      const indexBlobSha = await createBlob(nextIndexJson);
      treeEntries.push({ path: 'index.json', mode: '100644', type: 'blob', sha: indexBlobSha });

      const readmeBlobSha = await createBlob(nextReadmeMd);
      treeEntries.push({ path: 'README.md', mode: '100644', type: 'blob', sha: readmeBlobSha });
    }

    const newTreeRes = await ghRequest(token, `/repos/${workRepo}/git/trees`, {
      method: 'POST',
      body: { base_tree: parentTreeSha, tree: treeEntries },
    });

    const actionVerb = prevHit ? 'update' : 'publish';
    const commitRes = await ghRequest(token, `/repos/${workRepo}/git/commits`, {
      method: 'POST',
      body: {
        message: `feat(mods-registry): ${actionVerb} ${entry.id}@v${entry.version}`,
        tree: newTreeRes.data.sha,
        parents: parentCommitSha ? [parentCommitSha] : [],
      },
    });
    return String(commitRes.data.sha);
  }

  async function finalizeForkCommitAndPr({
    token,
    targetRepo,
    targetBranch,
    workRepo,
    login,
    upstreamOwner,
    submitBranch,
    parentCommitSha,
    parentTreeSha,
    existingTreeItems,
    prevHit,
    entry,
    inspected,
    nextIndexJson,
    nextReadmeMd,
    nextIndex = null,
    sourceOnly = true,
  }) {
    const newCommitSha = await buildAndCreateModCommit({
      token,
      workRepo,
      parentCommitSha,
      parentTreeSha,
      existingTreeItems,
      prevHit,
      entry,
      inspected,
      nextIndexJson,
      nextReadmeMd,
      sourceOnly,
    });

    const refCheck = await ghRequest(token, `/repos/${workRepo}/git/ref/heads/${submitBranch}`, { allow404: true });
    if (refCheck.ok) {
      await ghRequest(token, `/repos/${workRepo}/git/refs/heads/${submitBranch}`, {
        method: 'PATCH',
        body: { sha: newCommitSha, force: true },
      });
    } else {
      await ghRequest(token, `/repos/${workRepo}/git/refs`, {
        method: 'POST',
        body: { ref: `refs/heads/${submitBranch}`, sha: newCommitSha },
      });
    }

    const headOwner = workRepo.split('/')[0];
    const headQuery = `${headOwner}:${submitBranch}`;
    const prTitle = `feat(mods): ${prevHit ? '升级' : '投稿'}插件 ${entry.name} (${entry.id}@v${entry.version})`;
    const prBody = inspected.reviewMarkdown;

    const existingPrs = await ghRequest(
      token,
      `/repos/${targetRepo}/pulls?state=open&head=${encodeURIComponent(headQuery)}&base=${encodeURIComponent(targetBranch)}`,
    );
    let prData = Array.isArray(existingPrs.data) && existingPrs.data[0] ? existingPrs.data[0] : null;
    let reusedExistingPr = false;

    if (prData) {
      reusedExistingPr = true;
      const upd = await ghRequest(token, `/repos/${targetRepo}/pulls/${prData.number}`, {
        method: 'PATCH',
        body: { title: prTitle, body: prBody },
      });
      prData = upd.data;
    } else {
      const headParam = headOwner.toLowerCase() === upstreamOwner.toLowerCase()
        ? submitBranch
        : headQuery;
      const created = await ghRequest(token, `/repos/${targetRepo}/pulls`, {
        method: 'POST',
        body: {
          title: prTitle,
          head: headParam,
          base: targetBranch,
          body: prBody,
          maintainer_can_modify: true,
        },
      });
      prData = created.data;
    }

    const prUrl = String(prData?.html_url || `https://github.com/${targetRepo}/pulls`);
    const prNumber = Number(prData?.number) || 0;
    log(`[mod-publish] 已通过 @${login} ${reusedExistingPr ? '更新' : '发起'} MOD 仓库 PR #${prNumber}: ${prUrl}`);
    return {
      ok: true,
      mode: 'pr',
      sourceOnlyPr: Boolean(sourceOnly),
      computedIndex: nextIndex,
      reusedExistingPr,
      id: entry.id,
      version: entry.version,
      repo: targetRepo,
      workRepo,
      branch: targetBranch,
      submitBranch,
      commitSha: newCommitSha,
      prNumber,
      prUrl,
      message: reusedExistingPr
        ? `已同步更新 MOD 投稿 Pull Request #${prNumber}`
        : `已成功向 ${targetRepo} (${targetBranch}) 发起插件投稿 Pull Request #${prNumber}！`,
    };
  }

  return {
    getPublishConfig,
    updatePublishConfig,
    verifyGithubAuth,
    inspectForPublish,
    exportZipPackage,
    publishToGithub,
  };
}
