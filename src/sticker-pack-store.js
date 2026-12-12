/**
 * 官方扩展表情包按需下载商店与 PAX UTF-8 归档引擎 (src/sticker-pack-store.js)
 *
 * 设计目标：
 * 1. 插件主分支仅保留轻量核心「哈基米 (hakimi)」内置表情（64 张，~7.5MB），彻底告别 56MB+ 巨型更新包；
 * 2. 其他官方表情包（如 Gemini猫娘 54 张、Gemini Flash 88 张）独立托管在仓库 `sticker-packs` 分支；
 * 3. 用户在控制台一键按需下载后，直接解压至独立数据目录 `USER_STICKERS_DIR/<packId>/`：
 *    - 跨版本热更新永久保留，不重复下载；
 *    - 自动加载包内 `pack-meta.json` 的精修描述、情绪标签与用法提示；
 *    - 作为用户扩展包（`builtin: false`），支持单张物理删除、编辑或整包一键卸载。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { CODE_ROOT } from './runtime-paths.js';
import { proxyAwareFetch } from './system-proxy.js';
import {
  compareVersions,
  copyTreeSafeSync,
  DEFAULT_GITHUB_REPO,
  extractTarGzBufferSync,
  findReparsePointInPath,
  isSafeGitBranchName,
  readResponseBytesWithIdleTimeout,
  resolveRepoSlug,
} from './self-updater.js';

export const STICKER_PACKS_BRANCH = 'sticker-packs';
const SAFE_PACK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,38}$/;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;
const ALLOWED_META_FILES = new Set(['pack-meta.json', 'LICENSE']);

/**
 * 内置官方扩展表情包目录清单（离线秒开兜底 + SHA-256 完整性锚点）
 */
export const OFFICIAL_STICKER_PACKS = [
  {
    id: 'gemini-neko',
    name: 'Gemini猫娘',
    version: '2.2.0',
    count: 54,
    description: '紫发异瞳「Gemini猫娘」Q版与玩梗表情贴图（54 张，覆盖编程开发、日常互动与丰富的猫系情绪）',
    tags: ['猫娘', '编程日常', '高画质插画', '玩梗'],
    license: 'MIT',
    attribution: 'Copyright (c) 2026 jiangnanquan (agy-meme)',
    archivePath: 'packs/gemini-neko.tar.gz',
    archiveBytes: 17787339,
    sha256: '121c4e3029aa9ad21694178592f3bd028543f66555b30f2bd920aeb8da624166',
  },
  {
    id: 'gemini-flash',
    name: 'Gemini Flash 配字包',
    version: '1.0.0',
    count: 88,
    description: '高频群聊中文配字日常互动与玩梗表情包（88 张，含打招呼、吐槽、疑问、省略号与口头禅短句）',
    tags: ['中文配字', '高频接话', '群聊斗图', '日常短句'],
    license: 'PolyForm-Noncommercial-1.0.0',
    attribution: 'AGY哈基米控制台官方扩展表情包',
    archivePath: 'packs/gemini-flash.tar.gz',
    archiveBytes: 30873458,
    sha256: 'b19a2a6fbd8d7aea6772067fb84e7f980e78cc9a0b874c99bc494b2e94693a38',
  },
];

export function isValidStickerImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return true;
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return true;
  }
  // GIF87a / GIF89a
  const gifHdr = buf.subarray(0, 6).toString('ascii');
  if (gifHdr === 'GIF87a' || gifHdr === 'GIF89a') {
    return true;
  }
  // WEBP: RIFF....WEBP
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return true;
  }
  return false;
}

function formatPaxRecord(key, value) {
  const payload = `${key}=${value}\n`;
  let digits = String(Buffer.byteLength(payload, 'utf8') + 3).length;
  while (true) {
    const candidate = `${digits} ${payload}`; // placeholder length check
    const totalBytes = digits + 1 + Buffer.byteLength(payload, 'utf8');
    const actualDigits = String(totalBytes).length;
    if (actualDigits === digits) {
      return Buffer.from(`${totalBytes} ${payload}`, 'utf8');
    }
    digits = actualDigits;
    void candidate;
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
  hdr.fill(0x20, 148, 156); // checksum placeholder spaces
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
  if (rem === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(512 - rem, 0)]);
}

/**
 * 将本地表情包目录打包为确定性 POSIX PAX UTF-8 `.tar.gz` Buffer（100% 兼容 `extractTarGzBufferSync`）。
 */
export function buildStickerPackTarGzSync(srcDir, packId) {
  const cleanPackId = String(packId || '').trim().toLowerCase();
  if (!SAFE_PACK_ID_RE.test(cleanPackId)) {
    throw new Error(`非法的表情包 ID: ${packId}`);
  }
  const absSrc = path.resolve(srcDir);
  if (!fs.existsSync(absSrc) || !fs.statSync(absSrc).isDirectory()) {
    throw new Error(`表情包源目录不存在: ${absSrc}`);
  }

  const dirents = fs.readdirSync(absSrc, { withFileTypes: true })
    .filter((d) => d.isFile())
    .sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));

  const blocks = [];
  let imageCount = 0;
  let rawBytes = 0;

  for (let idx = 0; idx < dirents.length; idx += 1) {
    const d = dirents[idx];
    const isMeta = ALLOWED_META_FILES.has(d.name);
    const isImg = IMAGE_EXT_RE.test(d.name);
    if (!isMeta && !isImg) continue;

    const fullPath = path.join(absSrc, d.name);
    const body = fs.readFileSync(fullPath);
    if (isImg) {
      if (!isValidStickerImageMagic(body)) {
        throw new Error(`文件 ${d.name} 不是有效的图片二进制格式`);
      }
      imageCount += 1;
    } else if (d.name === 'pack-meta.json') {
      const parsed = JSON.parse(body.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('pack-meta.json 顶层必须是 JSON 对象');
      }
    }

    rawBytes += body.length;
    const entryPath = `${cleanPackId}/${d.name}`;
    const paxPayload = Buffer.concat([
      formatPaxRecord('path', entryPath),
      formatPaxRecord('size', String(body.length)),
    ]);
    const paxHdr = buildUstarHeader({
      name: `PaxHeader/${cleanPackId}_${idx}`,
      size: paxPayload.length,
      typeFlag: 'x',
      mode: 0o644,
      mtime: 0,
    });
    const fileHdr = buildUstarHeader({
      name: `${cleanPackId}/file_${String(idx).padStart(4, '0')}`,
      size: body.length,
      typeFlag: '0',
      mode: 0o644,
      mtime: 0,
    });
    blocks.push(paxHdr, padTo512(paxPayload), fileHdr, padTo512(body));
  }

  if (imageCount === 0) {
    throw new Error(`表情包目录 ${absSrc} 内未找到有效表情图片`);
  }

  blocks.push(Buffer.alloc(1024, 0));
  const tarBuf = Buffer.concat(blocks);
  const gzBuf = zlib.gzipSync(tarBuf, { level: 9 });
  const sha256 = crypto.createHash('sha256').update(gzBuf).digest('hex');

  return {
    buffer: gzBuf,
    imageCount,
    rawBytes,
    archiveBytes: gzBuf.length,
    sha256,
  };
}

function normalizeCatalogPackItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim().toLowerCase();
  if (!SAFE_PACK_ID_RE.test(id) || id === 'hakimi') return null;
  const archivePath = String(raw.archivePath || `packs/${id}.tar.gz`).trim().replace(/^\/+/, '');
  if (!/^packs\/[a-z0-9][a-z0-9_-]{0,38}\.tar\.gz$/.test(archivePath)) return null;
  const sha256 = String(raw.sha256 || '').trim().toLowerCase();
  return {
    id,
    name: String(raw.name || id).trim().slice(0, 60) || id,
    version: String(raw.version || '1.0.0').trim().slice(0, 32) || '1.0.0',
    count: Math.max(0, Number(raw.count) || 0),
    description: String(raw.description || '').trim().slice(0, 240),
    tags: Array.isArray(raw.tags)
      ? raw.tags.map((t) => String(t || '').trim().slice(0, 24)).filter(Boolean).slice(0, 8)
      : [],
    license: String(raw.license || '').trim().slice(0, 64),
    attribution: String(raw.attribution || '').trim().slice(0, 160),
    archivePath,
    archiveBytes: Math.max(0, Number(raw.archiveBytes) || 0),
    sha256: /^[0-9a-f]{64}$/.test(sha256) ? sha256 : '',
  };
}

function inspectInstalledPackOnDisk(userStickersDir, packId) {
  if (!userStickersDir) {
    return { installed: false, installedCount: 0, bytesOnDisk: 0, installedVersion: '' };
  }
  const rootAbs = path.resolve(userStickersDir);
  const packDir = path.resolve(rootAbs, packId);
  const rel = path.relative(rootAbs, packDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { installed: false, installedCount: 0, bytesOnDisk: 0, installedVersion: '' };
  }
  if (!fs.existsSync(packDir)) {
    return { installed: false, installedCount: 0, bytesOnDisk: 0, installedVersion: '' };
  }
  let st = null;
  try { st = fs.lstatSync(packDir); } catch {}
  if (!st || !st.isDirectory() || st.isSymbolicLink()) {
    return { installed: false, installedCount: 0, bytesOnDisk: 0, installedVersion: '' };
  }

  let installedCount = 0;
  let bytesOnDisk = 0;
  let installedVersion = '';
  try {
    for (const d of fs.readdirSync(packDir, { withFileTypes: true })) {
      if (!d.isFile()) continue;
      const fp = path.join(packDir, d.name);
      let fst = null;
      try { fst = fs.lstatSync(fp); } catch {}
      if (!fst || fst.isSymbolicLink() || !fst.isFile()) continue;
      bytesOnDisk += fst.size;
      if (IMAGE_EXT_RE.test(d.name)) {
        installedCount += 1;
      } else if (d.name === 'pack-meta.json') {
        try {
          const meta = JSON.parse(fs.readFileSync(fp, 'utf8'));
          if (meta?.version) installedVersion = String(meta.version).trim();
        } catch {}
      }
    }
  } catch {}

  return {
    installed: installedCount > 0,
    installedCount,
    bytesOnDisk,
    installedVersion,
  };
}

let remoteCatalogCache = { at: 0, slug: '', branch: '', packs: null };
const REMOTE_CATALOG_TTL_MS = 5 * 60 * 1000;

export function clearOfficialStickerCatalogCache() {
  remoteCatalogCache = { at: 0, slug: '', branch: '', packs: null };
}

async function resolveCatalogPacks({
  codeRoot = CODE_ROOT,
  repo = '',
  branch = STICKER_PACKS_BRANCH,
  refreshRemote = false,
  fetchImpl = proxyAwareFetch,
} = {}) {
  const slug = resolveRepoSlug(codeRoot, repo || DEFAULT_GITHUB_REPO);
  const safeBranch = isSafeGitBranchName(branch) ? branch : STICKER_PACKS_BRANCH;
  const builtinMap = new Map();
  for (const item of OFFICIAL_STICKER_PACKS) {
    const norm = normalizeCatalogPackItem(item);
    if (norm) builtinMap.set(norm.id, norm);
  }

  if (!refreshRemote) {
    if (
      remoteCatalogCache.packs
      && remoteCatalogCache.slug === slug
      && remoteCatalogCache.branch === safeBranch
      && (Date.now() - remoteCatalogCache.at) < REMOTE_CATALOG_TTL_MS
    ) {
      for (const p of remoteCatalogCache.packs) builtinMap.set(p.id, p);
    }
    return { slug, branch: safeBranch, packs: [...builtinMap.values()], remoteSynced: false };
  }

  const catalogUrls = [
    `https://raw.githubusercontent.com/${slug}/${encodeURIComponent(safeBranch)}/catalog.json`,
    `https://api.github.com/repos/${slug}/contents/catalog.json?ref=${encodeURIComponent(safeBranch)}`,
  ];
  let remoteSynced = false;
  for (const u of catalogUrls) {
    try {
      const res = await fetchImpl(u, {
        headers: {
          'User-Agent': 'agy-hakimipara-sticker-store',
          Accept: u.includes('api.github.com') ? 'application/vnd.github+json' : 'application/json',
          'Cache-Control': 'no-cache',
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res || !res.ok) continue;
      let parsed = await res.json();
      if (parsed && parsed.encoding === 'base64' && typeof parsed.content === 'string') {
        parsed = JSON.parse(Buffer.from(parsed.content.replace(/\s+/g, ''), 'base64').toString('utf8'));
      }
      const remoteList = Array.isArray(parsed?.packs) ? parsed.packs : [];
      const normalizedRemote = remoteList.map(normalizeCatalogPackItem).filter(Boolean);
      if (normalizedRemote.length > 0) {
        for (const p of normalizedRemote) {
          const prev = builtinMap.get(p.id);
          builtinMap.set(p.id, {
            ...(prev || {}),
            ...p,
            tags: p.tags.length > 0 ? p.tags : (prev?.tags || []),
          });
        }
        remoteCatalogCache = {
          at: Date.now(),
          slug,
          branch: safeBranch,
          packs: [...builtinMap.values()],
        };
        remoteSynced = true;
        break;
      }
    } catch {}
  }

  return { slug, branch: safeBranch, packs: [...builtinMap.values()], remoteSynced };
}

/**
 * 列出官方扩展表情包目录与本机独立数据目录中的实时安装状态。
 */
export async function listOfficialStickerPacks({
  userStickersDir = '',
  disabledPacks = [],
  codeRoot = CODE_ROOT,
  repo = '',
  branch = STICKER_PACKS_BRANCH,
  refreshRemote = false,
  fetchImpl = proxyAwareFetch,
} = {}) {
  const disabledSet = new Set(
    (Array.isArray(disabledPacks) ? disabledPacks : [])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const { slug, branch: safeBranch, packs, remoteSynced } = await resolveCatalogPacks({
    codeRoot,
    repo,
    branch,
    refreshRemote,
    fetchImpl,
  });

  const enriched = packs.map((pack) => {
    const disk = inspectInstalledPackOnDisk(userStickersDir, pack.id);
    const hasUpdate = Boolean(
      disk.installed
      && disk.installedVersion
      && pack.version
      && compareVersions(pack.version, disk.installedVersion) > 0,
    );
    return {
      ...pack,
      installed: disk.installed,
      installedCount: disk.installedCount,
      installedVersion: disk.installedVersion || (disk.installed ? pack.version : ''),
      bytesOnDisk: disk.bytesOnDisk,
      hasUpdate,
      packDisabled: disabledSet.has(pack.id),
    };
  });

  return {
    ok: true,
    repo: slug,
    branch: safeBranch,
    remoteSynced,
    userStickersDir: userStickersDir ? path.resolve(userStickersDir) : '',
    packs: enriched,
  };
}

function validateExtractedStickerPackDirSync(stagePackDir) {
  const entries = fs.readdirSync(stagePackDir, { withFileTypes: true });
  let validImages = 0;
  let hasPackMeta = false;
  for (const d of entries) {
    const fp = path.join(stagePackDir, d.name);
    const st = fs.lstatSync(fp);
    if (st.isSymbolicLink() || st.isDirectory() || !st.isFile()) {
      throw new Error(`扩展表情包内含非法目录或符号链接项: ${d.name}`);
    }
    if (ALLOWED_META_FILES.has(d.name)) {
      if (d.name === 'pack-meta.json') {
        if (st.size > 2 * 1024 * 1024) {
          throw new Error('pack-meta.json 体积异常超限');
        }
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('pack-meta.json 格式无效');
        }
        hasPackMeta = true;
      }
      continue;
    }
    if (!IMAGE_EXT_RE.test(d.name)) {
      throw new Error(`扩展表情包内含不允许的文件类型: ${d.name}`);
    }
    if (st.size === 0 || st.size > 15 * 1024 * 1024) {
      throw new Error(`表情图片体积异常: ${d.name}`);
    }
    const buf = fs.readFileSync(fp);
    if (!isValidStickerImageMagic(buf)) {
      throw new Error(`表情文件魔数校验未通过: ${d.name}`);
    }
    validImages += 1;
  }
  if (validImages === 0) {
    throw new Error('下载的表情包压缩包内没有有效的表情图片');
  }
  return { validImages, hasPackMeta };
}

/**
 * 从 GitHub `sticker-packs` 分支按需下载并原子安装指定官方扩展表情包到 `userStickersDir/<packId>`。
 */
export async function installOfficialStickerPack({
  packId = '',
  userStickersDir = '',
  codeRoot = CODE_ROOT,
  repo = '',
  branch = STICKER_PACKS_BRANCH,
  fetchImpl = proxyAwareFetch,
  idleTimeoutMs = 35_000,
  maxTotalMs = 600_000,
} = {}) {
  const cleanId = String(packId || '').trim().toLowerCase();
  if (!SAFE_PACK_ID_RE.test(cleanId) || cleanId === 'hakimi') {
    const err = new Error(`不支持的官方扩展表情包 ID: ${packId || '(空)'}`);
    err.statusCode = 400;
    throw err;
  }
  if (!userStickersDir) {
    const err = new Error('用户本地表情目录未初始化');
    err.statusCode = 503;
    throw err;
  }

  const { slug, branch: safeBranch, packs } = await resolveCatalogPacks({
    codeRoot,
    repo,
    branch,
    refreshRemote: false,
    fetchImpl,
  });
  let targetPack = packs.find((p) => p.id === cleanId) || null;
  if (!targetPack) {
    const refreshed = await resolveCatalogPacks({
      codeRoot,
      repo,
      branch,
      refreshRemote: true,
      fetchImpl,
    });
    targetPack = refreshed.packs.find((p) => p.id === cleanId) || null;
  }
  if (!targetPack) {
    const err = new Error(`未找到官方扩展表情包「${cleanId}」`);
    err.statusCode = 404;
    throw err;
  }

  const rootAbs = path.resolve(userStickersDir);
  fs.mkdirSync(rootAbs, { recursive: true });
  const dstPackDir = path.resolve(rootAbs, cleanId);
  const relCheck = path.relative(rootAbs, dstPackDir);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error('非法的表情包目标安装路径');
  }
  if (findReparsePointInPath(rootAbs, dstPackDir)) {
    throw new Error(`拒绝覆盖符号链接或重解析点目录: ${dstPackDir}`);
  }

  const candidateUrls = [
    `https://raw.githubusercontent.com/${slug}/${encodeURIComponent(safeBranch)}/${targetPack.archivePath}`,
    `https://github.com/${slug}/raw/refs/heads/${encodeURIComponent(safeBranch)}/${targetPack.archivePath}`,
  ];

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
            'User-Agent': 'agy-hakimipara-sticker-store',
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
            ? `远端仓库 ${slug} 分支 ${safeBranch} 尚未发布表情包 ${targetPack.archivePath} (HTTP 404)`
            : `下载官方表情包「${targetPack.name}」失败 (HTTP ${status || 'ERR'})`,
        );
        continue;
      }
      const readRes = await readResponseBytesWithIdleTimeout(res, {
        idleTimeoutMs,
        maxTotalMs,
        maxBytes: 96 * 1024 * 1024,
        abortController: ac,
        label: `官方表情包「${targetPack.name}」`,
      });
      gzBuf = readRes.buffer;
      break;
    } catch (err) {
      clearTimeout(hdrTimer);
      lastDlErr = ac.signal.aborted && !String(err?.message || '').includes('未收到新数据')
        ? new Error(`连接 GitHub 下载表情包「${targetPack.name}」超时，请检查网络或代理节点`)
        : err;
    }
  }

  if (!gzBuf || gzBuf.length === 0) {
    throw lastDlErr || new Error(`下载官方表情包「${targetPack.name}」失败`);
  }

  const actualSha256 = crypto.createHash('sha256').update(gzBuf).digest('hex');
  if (targetPack.sha256 && actualSha256 !== targetPack.sha256.toLowerCase()) {
    // 若本地内置哈希与远端不一致，尝试刷新一次远端 catalog.json 看是否官方更新了表情包版本
    const refreshed = await resolveCatalogPacks({
      codeRoot,
      repo,
      branch: safeBranch,
      refreshRemote: true,
      fetchImpl,
    });
    const latestPack = refreshed.packs.find((p) => p.id === cleanId);
    const expectedLatest = latestPack?.sha256 ? latestPack.sha256.toLowerCase() : targetPack.sha256.toLowerCase();
    if (expectedLatest && actualSha256 !== expectedLatest) {
      throw new Error(
        `表情包「${targetPack.name}」SHA-256 完整性校验未通过（可能下载被截断或代理缓存损坏，期望 ${expectedLatest.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）`,
      );
    }
    if (latestPack) targetPack = latestPack;
  }

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), `hakimi-sticker-pack-${cleanId}-`));
  const stageExtractDir = path.join(tmpBase, 'extracted');
  const backupDir = path.join(rootAbs, `.${cleanId}.bak-${process.pid}-${Date.now()}`);
  let movedOldToBackup = false;

  try {
    extractTarGzBufferSync(gzBuf, stageExtractDir, { stripComponents: 1 });
    const verified = validateExtractedStickerPackDirSync(stageExtractDir);

    if (fs.existsSync(dstPackDir)) {
      fs.renameSync(dstPackDir, backupDir);
      movedOldToBackup = true;
    }
    fs.mkdirSync(dstPackDir, { recursive: true });
    copyTreeSafeSync(stageExtractDir, dstPackDir, { guardRoot: rootAbs });

    if (movedOldToBackup) {
      try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
    }

    const diskAfter = inspectInstalledPackOnDisk(rootAbs, cleanId);
    return {
      ok: true,
      packId: cleanId,
      name: targetPack.name,
      version: diskAfter.installedVersion || targetPack.version,
      installedCount: diskAfter.installedCount || verified.validImages,
      bytesOnDisk: diskAfter.bytesOnDisk,
      hasPackMeta: verified.hasPackMeta,
      sha256: actualSha256,
    };
  } catch (err) {
    if (movedOldToBackup && fs.existsSync(backupDir)) {
      try {
        if (fs.existsSync(dstPackDir)) {
          fs.rmSync(dstPackDir, { recursive: true, force: true });
        }
        fs.renameSync(backupDir, dstPackDir);
      } catch {}
    }
    throw err;
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
}

/**
 * 从本机独立数据目录 `userStickersDir/<packId>` 安全卸载已安装的官方扩展表情包。
 */
export function uninstallOfficialStickerPack({
  packId = '',
  userStickersDir = '',
} = {}) {
  const cleanId = String(packId || '').trim().toLowerCase();
  if (!SAFE_PACK_ID_RE.test(cleanId) || cleanId === 'hakimi') {
    const err = new Error(`不支持卸载该表情包 ID: ${packId || '(空)'}`);
    err.statusCode = 400;
    throw err;
  }
  const knownOfficial = OFFICIAL_STICKER_PACKS.some((p) => p.id === cleanId)
    || Boolean(remoteCatalogCache.packs?.some((p) => p.id === cleanId));
  if (!knownOfficial) {
    const err = new Error(`「${cleanId}」不是受托管的官方扩展表情包`);
    err.statusCode = 400;
    throw err;
  }
  if (!userStickersDir) {
    const err = new Error('用户本地表情目录未初始化');
    err.statusCode = 503;
    throw err;
  }

  const rootAbs = path.resolve(userStickersDir);
  const dstPackDir = path.resolve(rootAbs, cleanId);
  const relCheck = path.relative(rootAbs, dstPackDir);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error('非法的表情包目录路径');
  }
  if (findReparsePointInPath(rootAbs, dstPackDir)) {
    throw new Error(`拒绝删除符号链接或重解析点目录: ${dstPackDir}`);
  }

  const before = inspectInstalledPackOnDisk(rootAbs, cleanId);
  if (fs.existsSync(dstPackDir)) {
    fs.rmSync(dstPackDir, { recursive: true, force: true });
  }
  return {
    ok: true,
    packId: cleanId,
    wasInstalled: before.installed,
    removedCount: before.installedCount,
    freedBytes: before.bytesOnDisk,
  };
}
