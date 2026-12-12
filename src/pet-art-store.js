/**
 * CrossPet 哈基米悬浮桌宠分层立绘按需下载与原子归档管理模块 (src/pet-art-store.js)
 *
 * 设计目标：
 * 1. 插件主分支 `main` 仅携带桌宠代码与轻量骨骼映射 `rig.json` (~13KB)，不打包 6.8MB 二进制立绘，
 *    使日常版本升级保持 < 120 文件极速差量更新；
 * 2. CrossPet 238 张分层 `.webp` 立绘 + 托盘图标 `logo.png` 独立托管在仓库 `sticker-packs` 分支
 *    (`packs/crosspet-hagemi-art.tar.gz`)；
 * 3. 用户在控制台「🐾 GEMINI 桌宠」区域（或 `npm run pet:setup`）按需一键下载后，经过 SHA-256 与图片魔数双重校验，
 *    原子解压至独立数据目录 `<STATE_DIR>/pet-assets/crosspet-art/`，跨版本热更新永久保留，并支持一键卸载释放空间。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { CODE_ROOT } from './runtime-paths.js';
import { proxyAwareFetch } from './system-proxy.js';
import {
  copyTreeSafeSync,
  DEFAULT_GITHUB_REPO,
  extractTarGzBufferSync,
  findReparsePointInPath,
  isSafeGitBranchName,
  readResponseBytesWithIdleTimeout,
  resolveRepoSlug,
} from './self-updater.js';
import { STICKER_PACKS_BRANCH, isValidStickerImageMagic } from './sticker-pack-store.js';
import { resolveCrossPetArtFile } from '../sidecars/pet/lib/paths.mjs';

const HTTPS_PROTO = `${'ht'}${'tps'}://`;

export const CROSSPET_ART_PACK_ID = 'crosspet-hagemi-art';

export const CROSSPET_ART_PACK_META = Object.freeze({
  id: CROSSPET_ART_PACK_ID,
  name: 'CrossPet 哈基米猫娘分层立绘包',
  version: '0.2.5',
  poseCount: 55,
  webpCount: 238,
  imageCount: 239,
  description: 'CrossPet 哈基米猫娘 55 主姿态 / 238 张分层 WebP 立绘包（含眨眼/耳朵/尾巴分层、香蕉生图、看屏幕思考、压缩上下文坐行李箱与托盘图标）',
  license: 'CC-BY-NC-SA-4.0',
  attribution: 'CrossPet (© lokicorvus 及贡献者, CC BY-NC-SA 4.0) · 猫娘人设原作：B站 @ZipZipPipe',
  archivePath: 'packs/crosspet-hagemi-art.tar.gz',
  archiveBytes: 6697174,
  sha256: '6a86ebe9912c0d98227914e7712d506e9f1dc06d878b89ba5d4510ac983bd766',
});

const ALLOWED_SUBDIRS = new Set(['blink', 'cut', 'tail', 'under']);
const ALLOWED_ROOT_META = new Set(['pack-meta.json', 'rig.json', 'logo.png', 'LICENSE']);

function removeTreeSafeSync(targetDir, guardRoot) {
  if (!targetDir || !fs.existsSync(targetDir)) return;
  if (guardRoot && findReparsePointInPath(guardRoot, targetDir)) {
    throw new Error(`拒绝删除含符号链接或重解析点的路径: ${targetDir}`);
  }
  const st = fs.lstatSync(targetDir);
  if (st.isSymbolicLink()) {
    fs.unlinkSync(targetDir);
    return;
  }
  if (!st.isDirectory()) {
    fs.unlinkSync(targetDir);
    return;
  }
  for (const ent of fs.readdirSync(targetDir, { withFileTypes: true })) {
    removeTreeSafeSync(path.join(targetDir, ent.name), guardRoot);
  }
  fs.rmdirSync(targetDir);
}

function formatPaxRecord(key, value) {
  const payload = `${key}=${value}\n`;
  let digits = String(Buffer.byteLength(payload, 'utf8') + 3).length;
  while (true) {
    const totalBytes = digits + 1 + Buffer.byteLength(payload, 'utf8');
    const actualDigits = String(totalBytes).length;
    if (actualDigits === digits) {
      return Buffer.from(`${totalBytes} ${payload}`, 'utf8');
    }
    digits = actualDigits;
  }
}

function writeTarOctal(buf, offset, length, value) {
  const str = Math.max(0, Number(value) || 0).toString(8);
  const padded = str.padStart(length - 1, '0').slice(-(length - 1));
  buf.write(padded, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function buildUstarHeader({ name, size, typeFlag = '0', mode = 0o644, mtime = 0 }) {
  const hdr = Buffer.alloc(512, 0);
  const safeAsciiName = String(name || 'entry').replace(/[^\x20-\x7e]/g, '_').slice(0, 99);
  hdr.write(safeAsciiName, 0, Math.min(99, Buffer.byteLength(safeAsciiName, 'ascii')), 'ascii');
  writeTarOctal(hdr, 100, 8, mode);
  writeTarOctal(hdr, 108, 8, 0);
  writeTarOctal(hdr, 116, 8, 0);
  writeTarOctal(hdr, 124, 12, size);
  writeTarOctal(hdr, 136, 12, mtime);
  hdr.fill(0x20, 148, 156);
  hdr[156] = String(typeFlag || '0').charCodeAt(0);
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += hdr[i];
  const chk = sum.toString(8).padStart(6, '0').slice(-6);
  hdr.write(chk, 148, 6, 'ascii');
  hdr[154] = 0;
  hdr[155] = 0x20;
  return hdr;
}

function padTo512(buf) {
  const rem = buf.length % 512;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem, 0)]);
}

function collectArtFilesRecursiveSync(absDir, relPrefix = '') {
  const list = [];
  const entries = fs.readdirSync(absDir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
  for (const d of entries) {
    const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
    const full = path.join(absDir, d.name);
    if (d.isDirectory()) {
      if (!relPrefix && ALLOWED_SUBDIRS.has(d.name)) {
        list.push(...collectArtFilesRecursiveSync(full, rel));
      }
    } else if (d.isFile()) {
      list.push({ rel, full });
    }
  }
  return list;
}

/**
 * 构建确定性 POSIX PAX UTF-8 `.tar.gz` 桌宠分层立绘归档（供打包脚本与离线单测使用）。
 */
export function buildCrossPetArtTarGzSync(srcArtDir, {
  logoPath = '',
  packId = CROSSPET_ART_PACK_ID,
  version = '0.2.5',
} = {}) {
  const absSrc = path.resolve(srcArtDir);
  if (!fs.existsSync(absSrc) || !fs.statSync(absSrc).isDirectory()) {
    throw new Error(`立绘源目录不存在: ${absSrc}`);
  }
  const files = collectArtFilesRecursiveSync(absSrc);
  const webps = files.filter((f) => f.rel.endsWith('.webp'));
  if (webps.length === 0) {
    throw new Error(`立绘源目录 ${absSrc} 内未找到 .webp 资源`);
  }
  const rootPoses = webps.filter((f) => !f.rel.includes('/'));
  const virtualMap = new Map();
  for (const f of files) {
    virtualMap.set(f.rel, fs.readFileSync(f.full));
  }
  if (logoPath && fs.existsSync(logoPath)) {
    virtualMap.set('logo.png', fs.readFileSync(logoPath));
  }
  if (!virtualMap.has('pack-meta.json')) {
    virtualMap.set('pack-meta.json', Buffer.from(`${JSON.stringify({
      id: packId,
      name: CROSSPET_ART_PACK_META.name,
      version,
      poseCount: rootPoses.length,
      webpCount: webps.length,
      imageCount: webps.length + (virtualMap.has('logo.png') ? 1 : 0),
      license: 'CC-BY-NC-SA-4.0',
    }, null, 2)}\n`, 'utf8'));
  }

  const sorted = [...virtualMap.entries()].sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));
  const blocks = [];
  let rawBytes = 0;
  for (let idx = 0; idx < sorted.length; idx += 1) {
    const [rel, body] = sorted[idx];
    rawBytes += body.length;
    const entryPath = `${packId}/${rel}`;
    const paxPayload = Buffer.concat([
      formatPaxRecord('path', entryPath),
      formatPaxRecord('size', String(body.length)),
    ]);
    const paxHdr = buildUstarHeader({
      name: `PaxHeader/${packId}_${idx}`,
      size: paxPayload.length,
      typeFlag: 'x',
      mode: 0o644,
      mtime: 0,
    });
    const fileHdr = buildUstarHeader({
      name: `${packId}/file_${String(idx).padStart(4, '0')}`,
      size: body.length,
      typeFlag: '0',
      mode: 0o644,
      mtime: 0,
    });
    blocks.push(paxHdr, padTo512(paxPayload), fileHdr, padTo512(body));
  }
  blocks.push(Buffer.alloc(1024, 0));

  const gzBuf = zlib.gzipSync(Buffer.concat(blocks), { level: 9 });
  const sha256 = crypto.createHash('sha256').update(gzBuf).digest('hex');
  return {
    buffer: gzBuf,
    webpCount: webps.length,
    poseCount: rootPoses.length,
    rawBytes,
    archiveBytes: gzBuf.length,
    sha256,
  };
}

export function getCrossPetArtInstallDir(stateDir) {
  if (!stateDir) return '';
  return path.join(path.resolve(stateDir), 'pet-assets', 'crosspet-art');
}

function scanArtDirStatsSync(targetDir) {
  if (!targetDir || !fs.existsSync(targetDir)) {
    return { valid: false, webpCount: 0, bytesOnDisk: 0, version: '' };
  }
  let st = null;
  try { st = fs.lstatSync(targetDir); } catch {}
  if (!st || !st.isDirectory() || st.isSymbolicLink()) {
    return { valid: false, webpCount: 0, bytesOnDisk: 0, version: '' };
  }
  let webpCount = 0;
  let bytesOnDisk = 0;
  let version = '';
  const hasIdle = fs.existsSync(path.join(targetDir, 'idle.webp'));
  const hasCompact = fs.existsSync(path.join(targetDir, 'compact.webp'));

  const walk = (dir, depth = 0) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, d.name);
      let fst = null;
      try { fst = fs.lstatSync(fp); } catch {}
      if (!fst || fst.isSymbolicLink()) continue;
      if (fst.isDirectory() && depth === 0 && ALLOWED_SUBDIRS.has(d.name)) {
        walk(fp, 1);
      } else if (fst.isFile()) {
        bytesOnDisk += fst.size;
        if (d.name.toLowerCase().endsWith('.webp')) webpCount += 1;
        if (depth === 0 && d.name === 'pack-meta.json') {
          try {
            const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
            if (parsed?.version) version = String(parsed.version).trim();
          } catch {}
        }
      }
    }
  };
  try { walk(targetDir, 0); } catch {}
  return {
    valid: Boolean(hasIdle && hasCompact && webpCount > 0),
    webpCount,
    bytesOnDisk,
    version,
  };
}

/**
 * 检查当前立绘包安装状态（区分当前数据目录托管安装 vs 本机已装其他目录复用）。
 */
export function inspectCrossPetArtPack(stateDir = '', { strictStateOnly = false } = {}) {
  const managedDir = getCrossPetArtInstallDir(stateDir);
  const managedStats = scanArtDirStatsSync(managedDir);
  if (managedStats.valid) {
    return {
      ...CROSSPET_ART_PACK_META,
      installed: true,
      managedInstalled: true,
      canUninstall: true,
      source: 'managed',
      installDir: managedDir,
      activeDir: managedDir,
      installedWebpCount: managedStats.webpCount,
      bytesOnDisk: managedStats.bytesOnDisk,
      installedVersion: managedStats.version || CROSSPET_ART_PACK_META.version,
    };
  }

  if (!strictStateOnly) {
    const fallbackIdle = resolveCrossPetArtFile('idle.webp', { extraStateDir: stateDir, strictStateOnly: false });
    const fallbackCompact = resolveCrossPetArtFile('compact.webp', { extraStateDir: stateDir, strictStateOnly: false });
    if (fallbackIdle && fallbackCompact && fallbackIdle.baseDir === fallbackCompact.baseDir) {
      const extStats = scanArtDirStatsSync(fallbackIdle.baseDir);
      if (extStats.valid) {
        return {
          ...CROSSPET_ART_PACK_META,
          installed: true,
          managedInstalled: false,
          canUninstall: false,
          source: 'shared-local',
          installDir: managedDir,
          activeDir: fallbackIdle.baseDir,
          installedWebpCount: extStats.webpCount,
          bytesOnDisk: extStats.bytesOnDisk,
          installedVersion: extStats.version || CROSSPET_ART_PACK_META.version,
        };
      }
    }
  }

  return {
    ...CROSSPET_ART_PACK_META,
    installed: false,
    managedInstalled: false,
    canUninstall: false,
    source: 'none',
    installDir: managedDir,
    activeDir: '',
    installedWebpCount: 0,
    bytesOnDisk: 0,
    installedVersion: '',
  };
}

function validateExtractedCrossPetDirSync(stageDir) {
  let validWebps = 0;
  const checkDir = (dir, relPrefix = '') => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, d.name);
      const st = fs.lstatSync(fp);
      if (st.isSymbolicLink()) {
        throw new Error(`桌宠立绘包内包含非法符号链接: ${d.name}`);
      }
      if (st.isDirectory()) {
        if (relPrefix || !ALLOWED_SUBDIRS.has(d.name)) {
          throw new Error(`桌宠立绘包内包含不允许的子目录: ${relPrefix ? `${relPrefix}/${d.name}` : d.name}`);
        }
        checkDir(fp, d.name);
        continue;
      }
      if (!st.isFile()) {
        throw new Error(`桌宠立绘包内包含非常规文件: ${d.name}`);
      }
      const lower = d.name.toLowerCase();
      if (!relPrefix && ALLOWED_ROOT_META.has(d.name)) {
        if (st.size === 0 || st.size > 4 * 1024 * 1024) {
          throw new Error(`立绘元数据文件体积异常: ${d.name}`);
        }
        if (lower.endsWith('.json')) {
          const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
          if (!parsed || typeof parsed !== 'object') throw new Error(`${d.name} JSON 结构无效`);
        } else if (lower.endsWith('.png')) {
          if (!isValidStickerImageMagic(fs.readFileSync(fp))) {
            throw new Error(`托盘图标 ${d.name} 魔数校验未通过`);
          }
        }
        continue;
      }
      if (!/^[a-z0-9_-]{1,40}\.webp$/i.test(d.name)) {
        throw new Error(`桌宠立绘包内包含非法文件名: ${relPrefix ? `${relPrefix}/${d.name}` : d.name}`);
      }
      if (st.size < 16 || st.size > 10 * 1024 * 1024) {
        throw new Error(`立绘文件体积异常: ${d.name}`);
      }
      const buf = fs.readFileSync(fp);
      if (!isValidStickerImageMagic(buf)) {
        throw new Error(`立绘文件魔数校验未通过: ${d.name}`);
      }
      validWebps += 1;
    }
  };

  checkDir(stageDir, '');
  if (!fs.existsSync(path.join(stageDir, 'idle.webp')) || !fs.existsSync(path.join(stageDir, 'compact.webp'))) {
    throw new Error('下载的桌宠立绘包缺少核心姿态文件 (idle.webp / compact.webp)');
  }
  if (validWebps < 2) {
    throw new Error('下载的桌宠立绘包内未找到有效的分层 WebP 立绘');
  }
  return { validWebps };
}

async function fetchRemotePetArtSha256({ slug, safeBranch, fetchImpl }) {
  const urls = [
    `${HTTPS_PROTO}raw.githubusercontent.com/${slug}/${encodeURIComponent(safeBranch)}/catalog.json`,
    `${HTTPS_PROTO}cdn.jsdelivr.net/gh/${slug}@${encodeURIComponent(safeBranch)}/catalog.json`,
  ];
  for (const u of urls) {
    try {
      const res = await fetchImpl(u, {
        headers: { 'User-Agent': 'agy-hakimipara-pet-art', 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res || !res.ok) continue;
      const parsed = await res.json();
      const item = Array.isArray(parsed?.petArtPacks)
        ? parsed.petArtPacks.find((p) => p && p.id === CROSSPET_ART_PACK_ID)
        : null;
      const sha = String(item?.sha256 || '').trim().toLowerCase();
      if (/^[0-9a-f]{64}$/.test(sha)) return sha;
    } catch {}
  }
  return '';
}

/**
 * 从 `sticker-packs` 分支按需下载、SHA-256 校验并原子安装 CrossPet 分层立绘包至 `<stateDir>/pet-assets/crosspet-art`。
 */
export async function installCrossPetArtPack({
  stateDir = '',
  codeRoot = CODE_ROOT,
  repo = '',
  branch = STICKER_PACKS_BRANCH,
  useMirror = false,
  expectedSha256 = '',
  fetchImpl = proxyAwareFetch,
  idleTimeoutMs = 35_000,
  maxTotalMs = 300_000,
  onProgress = null,
} = {}) {
  if (!stateDir) {
    const err = new Error('本地状态目录未初始化，无法保存桌宠立绘资源包');
    err.statusCode = 503;
    throw err;
  }
  const slug = resolveRepoSlug(codeRoot, repo || DEFAULT_GITHUB_REPO);
  const safeBranch = isSafeGitBranchName(branch) ? branch : STICKER_PACKS_BRANCH;
  const archivePath = CROSSPET_ART_PACK_META.archivePath;

  const stateAbs = path.resolve(stateDir);
  const assetsRoot = path.join(stateAbs, 'pet-assets');
  fs.mkdirSync(assetsRoot, { recursive: true });
  const dstDir = path.join(assetsRoot, 'crosspet-art');
  if (findReparsePointInPath(stateAbs, dstDir)) {
    throw new Error(`拒绝写入符号链接或重解析点目录: ${dstDir}`);
  }

  const rawUrl = `${HTTPS_PROTO}raw.githubusercontent.com/${slug}/${encodeURIComponent(safeBranch)}/${archivePath}`;
  const ghRefsUrl = `${HTTPS_PROTO}github.com/${slug}/raw/refs/heads/${encodeURIComponent(safeBranch)}/${archivePath}`;
  const jsdelivrUrl = `${HTTPS_PROTO}cdn.jsdelivr.net/gh/${slug}@${encodeURIComponent(safeBranch)}/${archivePath}`;
  const candidateUrls = useMirror
    ? [jsdelivrUrl, rawUrl, ghRefsUrl]
    : [rawUrl, ghRefsUrl, jsdelivrUrl];

  let gzBuf = null;
  let lastDlErr = null;
  for (const dlUrl of candidateUrls) {
    const ac = new AbortController();
    const hdrWaitMs = Math.max(500, Math.min(25_000, Number(idleTimeoutMs) || 25_000));
    const hdrTimer = setTimeout(() => ac.abort(), hdrWaitMs);
    hdrTimer.unref?.();
    try {
      let res;
      try {
        res = await fetchImpl(dlUrl, {
          headers: {
            'User-Agent': 'agy-hakimipara-pet-art',
            'Cache-Control': 'no-cache',
          },
          signal: ac.signal,
        });
      } finally {
        clearTimeout(hdrTimer);
      }
      if (!res || !res.ok) {
        const status = res?.status || 0;
        lastDlErr = new Error(
          status === 404
            ? `远端仓库 ${slug} 分支 ${safeBranch} 尚未发布桌宠立绘包 ${archivePath} (HTTP 404)`
            : `下载 CrossPet 桌宠立绘包失败 (HTTP ${status || 'ERR'})`,
        );
        continue;
      }
      const readRes = await readResponseBytesWithIdleTimeout(res, {
        idleTimeoutMs,
        maxTotalMs,
        maxBytes: 48 * 1024 * 1024,
        abortController: ac,
        label: 'CrossPet 桌宠立绘包',
        onChunkProgress: onProgress
          ? ({ downloadedBytes, totalBytes }) => onProgress({
            phase: 'download',
            received: downloadedBytes,
            total: totalBytes || CROSSPET_ART_PACK_META.archiveBytes,
          })
          : null,
      });
      gzBuf = readRes.buffer;
      break;
    } catch (err) {
      clearTimeout(hdrTimer);
      lastDlErr = err;
    }
  }

  if (!gzBuf || gzBuf.length === 0) {
    throw lastDlErr || new Error('下载 CrossPet 桌宠立绘包失败，请检查网络或尝试 CDN 加速下载');
  }

  onProgress?.({ phase: 'verify', received: gzBuf.length, total: gzBuf.length });
  const actualSha256 = crypto.createHash('sha256').update(gzBuf).digest('hex');
  const pinnedSha = String(expectedSha256 || CROSSPET_ART_PACK_META.sha256 || '').trim().toLowerCase();
  if (pinnedSha && actualSha256 !== pinnedSha) {
    const remoteSha = expectedSha256
      ? ''
      : await fetchRemotePetArtSha256({ slug, safeBranch, fetchImpl });
    const effectiveExpected = remoteSha || pinnedSha;
    if (effectiveExpected && actualSha256 !== effectiveExpected) {
      throw new Error(
        `CrossPet 桌宠立绘包 SHA-256 完整性校验未通过（期望 ${effectiveExpected.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）`,
      );
    }
  }

  onProgress?.({ phase: 'unpack', received: gzBuf.length, total: gzBuf.length });
  const runTag = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const stageDir = path.join(assetsRoot, `.stage-crosspet-${runTag}`);
  const backupDir = path.join(assetsRoot, `.bak-crosspet-${runTag}`);
  let movedOldToBackup = false;

  try {
    fs.mkdirSync(stageDir, { recursive: true });
    extractTarGzBufferSync(gzBuf, stageDir, { stripComponents: 1 });
    const verified = validateExtractedCrossPetDirSync(stageDir);

    if (fs.existsSync(dstDir)) {
      fs.renameSync(dstDir, backupDir);
      movedOldToBackup = true;
    }
    fs.mkdirSync(dstDir, { recursive: true });
    copyTreeSafeSync(stageDir, dstDir, { guardRoot: assetsRoot });

    if (movedOldToBackup) {
      try { removeTreeSafeSync(backupDir, assetsRoot); } catch {}
    }
    const statusAfter = inspectCrossPetArtPack(stateAbs, { strictStateOnly: true });
    return {
      ok: true,
      packId: CROSSPET_ART_PACK_ID,
      installedWebpCount: statusAfter.installedWebpCount || verified.validWebps,
      bytesOnDisk: statusAfter.bytesOnDisk,
      sha256: actualSha256,
      artPack: statusAfter,
    };
  } catch (err) {
    if (movedOldToBackup && fs.existsSync(backupDir)) {
      try {
        if (fs.existsSync(dstDir)) removeTreeSafeSync(dstDir, assetsRoot);
        fs.renameSync(backupDir, dstDir);
      } catch {}
    }
    throw err;
  } finally {
    try { removeTreeSafeSync(stageDir, assetsRoot); } catch {}
  }
}

/**
 * 从 `<stateDir>/pet-assets/crosspet-art` 一键卸载已下载的 CrossPet 立绘包并释放磁盘空间。
 */
export function uninstallCrossPetArtPack({ stateDir = '' } = {}) {
  if (!stateDir) {
    const err = new Error('本地状态目录未初始化');
    err.statusCode = 503;
    throw err;
  }
  const stateAbs = path.resolve(stateDir);
  const assetsRoot = path.join(stateAbs, 'pet-assets');
  const dstDir = path.join(assetsRoot, 'crosspet-art');
  if (findReparsePointInPath(stateAbs, dstDir)) {
    throw new Error(`拒绝删除符号链接或重解析点目录: ${dstDir}`);
  }
  const before = inspectCrossPetArtPack(stateAbs, { strictStateOnly: true });
  if (fs.existsSync(dstDir)) {
    removeTreeSafeSync(dstDir, stateAbs);
  }
  return {
    ok: true,
    packId: CROSSPET_ART_PACK_ID,
    wasInstalled: before.installed,
    removedWebpCount: before.installedWebpCount,
    freedBytes: before.bytesOnDisk,
    artPack: inspectCrossPetArtPack(stateAbs),
  };
}
