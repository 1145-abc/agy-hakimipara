/**
 * 纯 Node 零依赖 Wallpaper Engine (431960) & agy-wallpaper-prism 联动壁纸引擎 (src/wallpaper-engine.js)
 *
 * 兼容协议与能力说明（参考 MIT 开源项目 azwosile/agy-wallpaper-prism 的跨平台目录与二进制格式约定独立实现）：
 * 1. 自动探测本机 agy-wallpaper-prism 插件数据目录、存活状态与当前激活壁纸，支持一键跟随同步与内嵌宿主透明透出；
 * 2. 原生解析 Valve libraryfolders.vdf（v1 / v2）并扫描 Steam Wallpaper Engine 创意工坊 (431960)、默认工程与用户自定义目录；
 * 3. 全格式支持：image（静态/动图）、video（MP4/WebM 等）、slideshow（多图自然排序轮播）、
 *    scene（纯 Node 解包 PKGV 容器 + LZ4 + TEXB0001..0004 内嵌图与 RGBA8888/DXT1/DXT3/DXT5 转 PNG，自动过滤半透明遮罩层）、
 *    web（目录围栏沙盒化单文件 HTML 打包 + Wallpaper Engine 属性与音频频谱兼容 Shim）。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { compositeScenePkgEntries, decodePngToRgba, decodeJpegToRgba } from './wallpaper/scene-compositor.js';

export { compositeScenePkgEntries, decodePngToRgba, decodeJpegToRgba };

export const WALLPAPER_MODES = Object.freeze(['none', 'upload', 'item', 'prism_sync']);
export const WALLPAPER_KINDS = Object.freeze(['image', 'video', 'slideshow', 'scene', 'web']);

export const IMAGE_EXT_MIMES = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
});

export const VIDEO_EXT_MIMES = Object.freeze({
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
});

export const WEB_ASSET_MIMES = Object.freeze({
  ...IMAGE_EXT_MIMES,
  ...VIDEO_EXT_MIMES,
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.lrc': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.glsl': 'text/plain; charset=utf-8',
  '.vert': 'text/plain; charset=utf-8',
  '.frag': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
  '.wasm': 'application/wasm',
});

export const DEFAULT_WALLPAPER_PREFS = Object.freeze({
  mode: 'none',
  itemId: '',
  muted: true,
  volume: 0.4,
  playbackRate: 1.0,
  pauseOnHidden: true,
  slideIntervalSec: 30,
  interactiveWeb: false,
  prismHostPassThrough: true,
  customFolders: Object.freeze([]),
});

const MASK_OR_HELPER_TOKENS = [
  '/masks/', '_mask', 'mask', 'flow', 'wave', 'noise', 'lut', 'distort', 'warp',
  'vortex', 'glow', 'neon', 'strip', 'bulb', 'led', 'combined', 'isometric',
  'lens', 'flare', 'prism', 'diffract', 'black', 'overlay', 'waterripple',
  'waterflow', 'phase', 'normal', 'foliagesway', 'cursorripple', 'particle',
];

const SCENE_COMPOSITE_MASK_TOKENS = [
  '/masks/', 'effects/', '_mask.tex', 'models/util/', 'materials/util/',
  '/util/', 'flowmap', 'waterripple', 'waterflow', 'cursorripple',
  'foliagesway', 'opacitymask', 'blendmask',
];

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function normalizeWallpaperPrefs(raw = {}, fallback = DEFAULT_WALLPAPER_PREFS) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const fb = fallback && typeof fallback === 'object' && !Array.isArray(fallback) ? fallback : DEFAULT_WALLPAPER_PREFS;
  const mode = WALLPAPER_MODES.includes(src.mode) ? src.mode : (WALLPAPER_MODES.includes(fb.mode) ? fb.mode : 'none');
  const itemId = typeof src.itemId === 'string'
    ? src.itemId.trim().slice(0, 180)
    : (typeof fb.itemId === 'string' ? fb.itemId.trim().slice(0, 180) : '');
  const muted = typeof src.muted === 'boolean' ? src.muted : (typeof fb.muted === 'boolean' ? fb.muted : true);
  const volNum = Number(src.volume);
  const volume = Number.isFinite(volNum)
    ? Math.round(Math.max(0, Math.min(1, volNum)) * 100) / 100
    : (Number.isFinite(Number(fb.volume)) ? Math.round(Math.max(0, Math.min(1, Number(fb.volume))) * 100) / 100 : 0.4);
  const rateNum = Number(src.playbackRate);
  const playbackRate = Number.isFinite(rateNum)
    ? Math.round(Math.max(0.5, Math.min(2.0, rateNum)) * 100) / 100
    : (Number.isFinite(Number(fb.playbackRate)) ? Math.round(Math.max(0.5, Math.min(2.0, Number(fb.playbackRate))) * 100) / 100 : 1.0);
  const pauseOnHidden = typeof src.pauseOnHidden === 'boolean'
    ? src.pauseOnHidden
    : (typeof fb.pauseOnHidden === 'boolean' ? fb.pauseOnHidden : true);
  const slideNum = Number(src.slideIntervalSec);
  const slideIntervalSec = Number.isFinite(slideNum)
    ? Math.max(5, Math.min(1800, Math.round(slideNum)))
    : (Number.isFinite(Number(fb.slideIntervalSec)) ? Math.max(5, Math.min(1800, Math.round(Number(fb.slideIntervalSec)))) : 30);
  const interactiveWeb = typeof src.interactiveWeb === 'boolean'
    ? src.interactiveWeb
    : (typeof fb.interactiveWeb === 'boolean' ? fb.interactiveWeb : false);
  const prismHostPassThrough = typeof src.prismHostPassThrough === 'boolean'
    ? src.prismHostPassThrough
    : (typeof fb.prismHostPassThrough === 'boolean' ? fb.prismHostPassThrough : true);

  const rawFolders = Array.isArray(src.customFolders)
    ? src.customFolders
    : (Array.isArray(fb.customFolders) ? fb.customFolders : []);
  const seen = new Set();
  const customFolders = [];
  for (const entry of rawFolders) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim().replace(/[\u0000-\u001f\u007f]+/g, '');
    if (!trimmed || trimmed.length > 512) continue;
    const dedupKey = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    customFolders.push(trimmed);
    if (customFolders.length >= 16) break;
  }

  return {
    mode,
    itemId,
    muted,
    volume,
    playbackRate,
    pauseOnHidden,
    slideIntervalSec,
    interactiveWeb,
    prismHostPassThrough,
    customFolders,
  };
}

export function parseLenientJson(rawText) {
  if (typeof rawText !== 'string') return null;
  const cleaned = rawText
    .replace(/^\uFEFF/, '')
    .replace(/,\s*([}\]])/g, '$1')
    .trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

function readJsonFileLenient(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 8 * 1024 * 1024) return null;
    return parseLenientJson(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function resolveFencedPath(baseDir, relPath) {
  if (!baseDir || typeof relPath !== 'string') return null;
  const cleanRel = relPath.replace(/\\/g, '/').trim().replace(/^\/+/, '');
  if (!cleanRel || cleanRel.includes('\0')) return null;
  if (path.isAbsolute(relPath) || /^[A-Za-z]:/.test(cleanRel)) return null;
  const parts = cleanRel.split('/');
  if (parts.some((p) => p === '..')) return null;
  try {
    const baseReal = fs.realpathSync(baseDir);
    const candidate = path.resolve(baseReal, ...parts);
    const relCheck = path.relative(baseReal, candidate);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) return null;
    if (!fs.existsSync(candidate)) return null;
    const targetReal = fs.realpathSync(candidate);
    const realRel = path.relative(baseReal, targetReal);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return null;
    return targetReal;
  } catch {
    return null;
  }
}

export function validateCustomWallpaperFolder(folderPath, { disallowDirs = [] } = {}) {
  const raw = String(folderPath || '').trim().replace(/[\u0000-\u001f\u007f]+/g, '');
  if (!raw) return { ok: false, error: '目录路径不能为空' };
  let real;
  try {
    if (!fs.existsSync(raw)) return { ok: false, error: '指定的目录不存在' };
    const st = fs.statSync(raw);
    if (!st.isDirectory()) return { ok: false, error: '指定路径不是文件夹' };
    real = fs.realpathSync(raw);
  } catch {
    return { ok: false, error: '无法读取该目录，请检查权限' };
  }
  const parsed = path.parse(real);
  if (real === parsed.root) {
    return { ok: false, error: '禁止直接添加磁盘根目录，请选择具体的壁纸子文件夹' };
  }
  const lower = real.replace(/\\/g, '/').toLowerCase();
  const forbiddenSegments = ['/.ssh', '/.gnupg', '/.aws', '/etc', '/private/etc', '/system', 'c:/windows'];
  if (forbiddenSegments.some((seg) => lower === seg || lower.startsWith(`${seg}/`))) {
    return { ok: false, error: '出于安全保护，禁止添加系统或凭据敏感目录' };
  }
  for (const blocked of disallowDirs) {
    if (!blocked) continue;
    try {
      const bReal = fs.existsSync(blocked) ? fs.realpathSync(blocked) : path.resolve(blocked);
      const rel = path.relative(bReal, real);
      if (!rel || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
        return { ok: false, error: '禁止添加控制台内部运行状态目录' };
      }
    } catch {}
  }
  return { ok: true, path: real };
}

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function discoverPrismStatus({ explicitDataDir = '', homeDir = os.homedir() } = {}) {
  const candidates = [];
  if (explicitDataDir) candidates.push(path.resolve(explicitDataDir));
  if (process.env.AGY_PRISM_DATA_DIR) candidates.push(path.resolve(process.env.AGY_PRISM_DATA_DIR));
  const appDataRoot = process.env.ANTIGRAVITY_APP_DATA_DIR
    ? path.resolve(process.env.ANTIGRAVITY_APP_DATA_DIR)
    : path.join(homeDir, '.gemini', 'antigravity');
  candidates.push(path.join(appDataRoot, 'sidecar_data', 'agy-wallpaper-prism', 'prism_studio', 'data'));
  candidates.push(path.join(homeDir, '.agy-wallpaper-prism'));

  const pluginDir = path.join(homeDir, '.gemini', 'config', 'plugins', 'agy-wallpaper-prism');
  const pluginDirExists = fs.existsSync(pluginDir);

  let dataDir = '';
  let configObj = null;
  for (const dir of candidates) {
    const cfg = readJsonFileLenient(path.join(dir, 'config.json'));
    if (cfg && typeof cfg === 'object') {
      dataDir = dir;
      configObj = cfg;
      break;
    }
    if (!dataDir && fs.existsSync(dir)) {
      dataDir = dir;
    }
  }

  const serverInfo = dataDir ? readJsonFileLenient(path.join(dataDir, 'server_info.json')) : null;
  const pid = Number(serverInfo?.pid) || 0;
  const port = Number(serverInfo?.port) || 0;
  const running = Boolean(pid > 0 && port > 0 && isProcessAlive(pid));
  const installed = Boolean(pluginDirExists || configObj || running);
  const activeWallpaperId = String(configObj?.activeWallpaperId || configObj?.wallpaperId || '').trim();
  const uploadDir = configObj?.uploadDir && fs.existsSync(String(configObj.uploadDir))
    ? String(configObj.uploadDir)
    : (dataDir ? path.join(dataDir, 'uploads') : '');
  const customFolders = Array.isArray(configObj?.customFolders)
    ? configObj.customFolders.filter((f) => typeof f === 'string' && f.trim())
    : [];

  return {
    installed,
    running,
    dataDir,
    port: running ? port : 0,
    skinEnabled: configObj ? configObj.skinEnabled !== false : false,
    activeWallpaperId,
    kind: String(configObj?.kind || ''),
    muted: configObj ? configObj.muted !== false : true,
    volume: Number.isFinite(Number(configObj?.volume)) ? Number(configObj.volume) : 0.5,
    fit: configObj?.fit === 'contain' ? 'contain' : 'cover',
    mediaBlur: Number.isFinite(Number(configObj?.mediaBlur)) ? Number(configObj.mediaBlur) : 0,
    scrimOpacity: Number.isFinite(Number(configObj?.scrimOpacity)) ? Number(configObj.scrimOpacity) : 0.28,
    slideIntervalSec: Number(configObj?.pictureSlideSeconds) > 0 ? Number(configObj.pictureSlideSeconds) : 0,
    uploadDir: uploadDir && fs.existsSync(uploadDir) ? uploadDir : '',
    customFolders,
  };
}

export function parseLibraryFoldersVdf(vdfContent) {
  const text = String(vdfContent || '');
  if (!text.trim()) return [];
  const out = [];
  const seen = new Set();
  const addPath = (raw) => {
    const unescaped = String(raw || '').replace(/\\\\/g, '\\').trim();
    if (!unescaped) return;
    const resolved = path.resolve(unescaped);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(resolved);
  };

  let m;
  const v2Re = /"path"\s+"([^"]+)"/gi;
  while ((m = v2Re.exec(text)) !== null) {
    addPath(m[1]);
  }
  const v1Re = /^\s*"\d+"\s+"([A-Za-z]:\\[^"]+|\/[^"]+)"\s*$/gm;
  while ((m = v1Re.exec(text)) !== null) {
    addPath(m[1]);
  }
  return out;
}

function queryWindowsSteamRegistryPath() {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = /SteamPath\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

export function discoverSteamWallpaperDirs({ explicitSteamRoots = null, homeDir = os.homedir() } = {}) {
  const roots = [];
  if (Array.isArray(explicitSteamRoots)) {
    for (const r of explicitSteamRoots) {
      if (typeof r === 'string' && r.trim()) roots.push(path.resolve(r.trim()));
    }
  } else {
    for (const envVal of [process.env.AGY_PRISM_STEAM_ROOT, process.env.DSH_WE_STEAM_ROOT]) {
      if (envVal && envVal.trim()) roots.push(path.resolve(envVal.trim()));
    }
    if (process.platform === 'darwin') {
      roots.push(path.join(homeDir, 'Library', 'Application Support', 'Steam'));
    } else if (process.platform === 'win32') {
      const regPath = queryWindowsSteamRegistryPath();
      if (regPath) roots.push(path.resolve(regPath));
      for (const drive of ['C:', 'D:', 'E:', 'F:', 'G:']) {
        roots.push(`${drive}\\Program Files (x86)\\Steam`);
        roots.push(`${drive}\\Program Files\\Steam`);
        roots.push(`${drive}\\Steam`);
        roots.push(`${drive}\\SteamLibrary`);
      }
    } else {
      roots.push(path.join(homeDir, '.steam', 'steam'));
      roots.push(path.join(homeDir, '.local', 'share', 'Steam'));
      roots.push(path.join(homeDir, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam'));
    }
  }

  const libraryRoots = [];
  const seenLib = new Set();
  const pushLib = (dir) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seenLib.has(key)) return;
    if (!fs.existsSync(resolved)) return;
    seenLib.add(key);
    libraryRoots.push(resolved);
  };

  for (const root of roots) {
    pushLib(root);
    for (const vdfRel of [
      ['steamapps', 'libraryfolders.vdf'],
      ['config', 'libraryfolders.vdf'],
      ['libraryfolders.vdf'],
    ]) {
      const vdfFile = path.join(root, ...vdfRel);
      if (fs.existsSync(vdfFile)) {
        try {
          const parsed = parseLibraryFoldersVdf(fs.readFileSync(vdfFile, 'utf8'));
          for (const p of parsed) pushLib(p);
        } catch {}
      }
    }
  }

  const workshopDirs = [];
  const projectDirs = [];
  for (const lib of libraryRoots) {
    const ws = path.join(lib, 'steamapps', 'workshop', 'content', '431960');
    if (fs.existsSync(ws)) workshopDirs.push(ws);
    for (const sub of ['defaultprojects', 'myprojects']) {
      const pd = path.join(lib, 'steamapps', 'common', 'wallpaper_engine', 'projects', sub);
      if (fs.existsSync(pd)) projectDirs.push({ dir: pd, source: sub });
    }
  }

  return {
    detected: workshopDirs.length > 0 || projectDirs.length > 0,
    libraryRoots,
    workshopDirs,
    projectDirs,
  };
}

function weColorToHex(rawColor) {
  const s = String(rawColor || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toUpperCase();
  const parts = s.split(/[\s,]+/).map(Number).filter(Number.isFinite);
  if (parts.length >= 3) {
    const isFloat = parts.every((v) => v >= 0 && v <= 1.001) && s.includes('.');
    const toByte = (v) => Math.max(0, Math.min(255, Math.round(isFloat ? v * 255 : v)));
    return `#${[toByte(parts[0]), toByte(parts[1]), toByte(parts[2])].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  }
  return '#669DF6';
}

function mapSlideSwitchIntervalSec(rawVal) {
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n <= 0) return 30;
  const table = { 1: 10, 2: 30, 3: 60, 4: 300, 5: 1800 };
  if (table[n]) return table[n];
  return Math.max(5, Math.min(1800, Math.round(n)));
}

function findPreviewInDir(projectDir, declaredPreview = '') {
  if (declaredPreview) {
    const p = resolveFencedPath(projectDir, declaredPreview);
    if (p) return p;
  }
  for (const candidate of [
    'preview.jpg', 'preview.gif', 'preview.png', 'preview.webp', 'preview.jpeg',
    'thumb.jpg', 'thumb.png',
  ]) {
    const p = resolveFencedPath(projectDir, candidate);
    if (p) return p;
  }
  return '';
}

function collectSlidesFromDir(baseDir, subDir, maxFrames = 500) {
  const out = [];
  const visit = (dir, depth) => {
    if (depth > 3 || out.length >= maxFrames) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => naturalCollator.compare(a.name, b.name));
    for (const ent of entries) {
      if (out.length >= maxFrames) break;
      if (ent.name.startsWith('.')) continue;
      const rel = path.relative(baseDir, path.join(dir, ent.name));
      const fenced = resolveFencedPath(baseDir, rel);
      if (!fenced) continue;
      if (ent.isDirectory()) {
        visit(fenced, depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (IMAGE_EXT_MIMES[ext] && !/^preview\.|^thumb\./i.test(ent.name)) {
          out.push(fenced);
        }
      }
    }
  };
  visit(subDir, 0);
  return out;
}

export function inspectWeProjectDir(projectDir, { idPrefix = 'ws', folderId = '', source = 'workshop' } = {}) {
  const projPath = resolveFencedPath(projectDir, 'project.json');
  if (!projPath) return null;
  const proj = readJsonFileLenient(projPath);
  if (!proj || typeof proj !== 'object') return null;

  const rawType = String(proj.type || '').trim().toLowerCase();
  if (rawType === 'application' || rawType === 'wallpaper_application') return null;

  const rawFile = typeof proj.file === 'string' ? proj.file.trim() : '';
  const fileExt = rawFile ? path.extname(rawFile).toLowerCase() : '';
  const previewAbs = findPreviewInDir(projectDir, typeof proj.preview === 'string' ? proj.preview : '');

  // 解析多图幻灯片 preset
  const slidesAbs = [];
  if (proj.preset && typeof proj.preset === 'object') {
    const rawList = Array.isArray(proj.preset)
      ? proj.preset
      : (Array.isArray(proj.preset.files) ? proj.preset.files : Object.values(proj.preset));
    for (const item of rawList) {
      if (typeof item !== 'string') continue;
      const ext = path.extname(item).toLowerCase();
      if (!IMAGE_EXT_MIMES[ext]) continue;
      const resolved = resolveFencedPath(projectDir, item);
      if (resolved && !slidesAbs.includes(resolved)) slidesAbs.push(resolved);
      if (slidesAbs.length >= 500) break;
    }
    if (slidesAbs.length === 0 && typeof proj.preset.customdirectory === 'string') {
      const sub = resolveFencedPath(projectDir, proj.preset.customdirectory);
      if (sub) slidesAbs.push(...collectSlidesFromDir(projectDir, sub, 500));
    }
  }

  let kind = '';
  let primaryAbs = rawFile ? resolveFencedPath(projectDir, rawFile) : null;
  let scenePkgAbs = null;
  let webEntryRel = '';

  if (slidesAbs.length > 1) {
    kind = 'slideshow';
    primaryAbs = slidesAbs[0];
  } else if (rawType === 'video' || VIDEO_EXT_MIMES[fileExt]) {
    if (!primaryAbs) return null;
    kind = 'video';
  } else if (rawType === 'web' || fileExt === '.html' || fileExt === '.htm') {
    const entryRel = rawFile || 'index.html';
    const entryAbs = resolveFencedPath(projectDir, entryRel);
    if (!entryAbs) return null;
    kind = 'web';
    primaryAbs = entryAbs;
    webEntryRel = path.relative(fs.realpathSync(projectDir), entryAbs).replace(/\\/g, '/');
  } else if (IMAGE_EXT_MIMES[fileExt] || slidesAbs.length === 1 || ((rawType === 'image' || rawType === 'preset') && (primaryAbs || slidesAbs.length === 1))) {
    primaryAbs = slidesAbs[0] || primaryAbs;
    if (!primaryAbs) return null;
    kind = 'image';
  } else {
    // Scene 壁纸（定位 scene.pkg / gifscene.pkg 或目录内主视频/主图）
    kind = 'scene';
    for (const pkgName of ['scene.pkg', 'gifscene.pkg']) {
      const candidatePkg = resolveFencedPath(projectDir, pkgName);
      if (candidatePkg) {
        scenePkgAbs = candidatePkg;
        break;
      }
    }
    if (!scenePkgAbs && primaryAbs && path.extname(primaryAbs).toLowerCase() === '.pkg') {
      scenePkgAbs = primaryAbs;
    }
    if (!scenePkgAbs && !previewAbs && !primaryAbs) return null;
  }

  const statTarget = primaryAbs || scenePkgAbs || previewAbs || projPath;
  let fileSize = 0;
  let updatedAt = 0;
  try {
    const st = fs.statSync(statTarget);
    fileSize = st.size || 0;
    updatedAt = Math.round(st.mtimeMs || 0);
  } catch {}

  const baseId = folderId || path.basename(projectDir);
  const id = idPrefix ? `${idPrefix}-${baseId}` : baseId;
  const title = String(proj.title || baseId).trim().slice(0, 160) || baseId;
  const tags = Array.isArray(proj.tags)
    ? proj.tags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 16)
    : [];
  const rawProps = proj?.general?.properties && typeof proj.general.properties === 'object'
    ? proj.general.properties
    : {};
  const wireProps = {};
  for (const [k, v] of Object.entries(rawProps)) {
    if (v && typeof v === 'object' && 'value' in v) {
      wireProps[k] = v.value;
    }
  }
  const schemeColor = weColorToHex(rawProps?.schemecolor?.value ?? proj.schemecolor);
  const slideIntervalSec = kind === 'slideshow'
    ? mapSlideSwitchIntervalSec(proj?.preset?.imageswitchtimes ?? rawProps?.imageswitchtimes?.value)
    : 0;

  return {
    id,
    title,
    kind,
    source,
    workshopId: source === 'workshop' ? String(baseId) : '',
    tags,
    schemeColor,
    fileSize,
    slideCount: kind === 'slideshow' ? slidesAbs.length : 0,
    slideIntervalSec,
    hasPreview: Boolean(previewAbs || (kind === 'image' && primaryAbs) || (kind === 'slideshow' && slidesAbs[0])),
    updatedAt,
    wireProps,
    _fs: {
      projectDir: fs.realpathSync(projectDir),
      primaryAbs,
      previewAbs: previewAbs || (kind === 'image' ? primaryAbs : (kind === 'slideshow' ? slidesAbs[0] : '')),
      slidesAbs,
      scenePkgAbs,
      webEntryRel,
    },
  };
}

function makeHashId(prefix, absPath) {
  const h = crypto.createHash('sha1').update(absPath).digest('hex').slice(0, 12);
  return `${prefix}-${h}`;
}

export function scanCustomFolderItems(folderPath, { source = 'local', maxItems = 400 } = {}) {
  const items = [];
  if (!folderPath || !fs.existsSync(folderPath)) return items;
  let rootReal;
  try {
    rootReal = fs.realpathSync(folderPath);
  } catch {
    return items;
  }

  // 若该目录本身就是一个 WE 工程目录
  if (fs.existsSync(path.join(rootReal, 'project.json'))) {
    const single = inspectWeProjectDir(rootReal, {
      idPrefix: source,
      folderId: crypto.createHash('sha1').update(rootReal).digest('hex').slice(0, 10),
      source,
    });
    if (single) items.push(single);
    return items;
  }

  const visit = (dir, depth) => {
    if (depth > 3 || items.length >= maxItems) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => naturalCollator.compare(a.name, b.name));

    for (const ent of entries) {
      if (items.length >= maxItems) break;
      if (ent.name.startsWith('.') || ent.name.endsWith('.meta.json')) continue;
      const rel = path.relative(rootReal, path.join(dir, ent.name));
      const fenced = resolveFencedPath(rootReal, rel);
      if (!fenced) continue;

      if (ent.isDirectory()) {
        if (fs.existsSync(path.join(fenced, 'project.json'))) {
          const projItem = inspectWeProjectDir(fenced, {
            idPrefix: source,
            folderId: crypto.createHash('sha1').update(fenced).digest('hex').slice(0, 10),
            source,
          });
          if (projItem) items.push(projItem);
        } else {
          // 若子文件夹是纯图片相册（无子目录、无视频、且含 >=2 张图片），自动聚合成多图轮播壁纸
          let subEntries = [];
          try { subEntries = fs.readdirSync(fenced, { withFileTypes: true }); } catch {}
          let hasSubDirOrVideo = false;
          const albumImgs = [];
          for (const se of subEntries) {
            if (se.name.startsWith('.') || se.name.endsWith('.meta.json')) continue;
            if (se.isDirectory()) {
              hasSubDirOrVideo = true;
              break;
            }
            if (se.isFile()) {
              const sExt = path.extname(se.name).toLowerCase();
              if (VIDEO_EXT_MIMES[sExt]) {
                hasSubDirOrVideo = true;
                break;
              }
              if (IMAGE_EXT_MIMES[sExt]) {
                const subRel = path.relative(rootReal, path.join(fenced, se.name));
                const imgAbs = resolveFencedPath(rootReal, subRel);
                if (imgAbs) albumImgs.push({ name: se.name, abs: imgAbs });
              }
            }
          }
          if (!hasSubDirOrVideo && albumImgs.length >= 2) {
            albumImgs.sort((a, b) => naturalCollator.compare(a.name, b.name));
            const slidesAbs = albumImgs.slice(0, 500).map((x) => x.abs);
            let totalBytes = 0;
            let latestMtime = 0;
            for (const sAbs of slidesAbs) {
              try {
                const st = fs.statSync(sAbs);
                totalBytes += st.size || 0;
                if (st.mtimeMs > latestMtime) latestMtime = st.mtimeMs;
              } catch {}
            }
            items.push({
              id: makeHashId(source, fenced),
              title: ent.name.slice(0, 160),
              kind: 'slideshow',
              source,
              workshopId: '',
              tags: [],
              schemeColor: '#669DF6',
              fileSize: totalBytes,
              slideCount: slidesAbs.length,
              slideIntervalSec: 30,
              hasPreview: true,
              updatedAt: Math.round(latestMtime),
              wireProps: {},
              _fs: {
                projectDir: fenced,
                primaryAbs: slidesAbs[0],
                previewAbs: slidesAbs[0],
                slidesAbs,
                scenePkgAbs: null,
                webEntryRel: '',
              },
            });
          } else {
            visit(fenced, depth + 1);
          }
        }
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        const isImg = Boolean(IMAGE_EXT_MIMES[ext]);
        const isVid = Boolean(VIDEO_EXT_MIMES[ext]);
        if (!isImg && !isVid) continue;
        let st;
        try { st = fs.statSync(fenced); } catch { continue; }
        let title = path.basename(ent.name, ext);
        let customId = makeHashId(source, fenced);
        const sidecarMeta = readJsonFileLenient(`${fenced}.meta.json`);
        if (sidecarMeta && typeof sidecarMeta === 'object') {
          if (typeof sidecarMeta.title === 'string' && sidecarMeta.title.trim()) {
            title = sidecarMeta.title.trim().slice(0, 160);
          }
          if (typeof sidecarMeta.id === 'string' && /^[A-Za-z0-9_-]{3,120}$/.test(sidecarMeta.id.trim())) {
            customId = sidecarMeta.id.trim();
          }
        }
        items.push({
          id: customId,
          title,
          kind: isVid ? 'video' : 'image',
          source,
          workshopId: '',
          tags: [],
          schemeColor: '#669DF6',
          fileSize: st.size || 0,
          slideCount: 0,
          slideIntervalSec: 0,
          hasPreview: isImg,
          updatedAt: Math.round(st.mtimeMs || 0),
          wireProps: {},
          _fs: {
            projectDir: path.dirname(fenced),
            primaryAbs: fenced,
            previewAbs: isImg ? fenced : '',
            slidesAbs: [],
            scenePkgAbs: null,
            webEntryRel: '',
          },
        });
      }
    }
  };

  visit(rootReal, 0);
  return items;
}

// ── 纯 Node PKGV + LZ4 + TEXB0001..0004 解包与 DXT1/3/5 -> PNG 转换器 ──────

class BinaryReader {
  constructor(buf, offset = 0) {
    this.buf = buf;
    this.pos = offset;
  }

  rem() {
    return this.buf.length - this.pos;
  }

  i32() {
    if (this.rem() < 4) throw new Error('EOF i32');
    const v = this.buf.readInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  u32() {
    if (this.rem() < 4) throw new Error('EOF u32');
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  sizedString(maxLen = 2048) {
    const len = this.i32();
    if (len < 0 || len > maxLen || this.rem() < len) throw new Error(`Invalid sizedString len=${len}`);
    const s = this.buf.subarray(this.pos, this.pos + len).toString('utf8');
    this.pos += len;
    return s;
  }

  nstring(maxLen = 32) {
    const endLimit = Math.min(this.buf.length, this.pos + maxLen);
    let nul = -1;
    for (let i = this.pos; i < endLimit; i += 1) {
      if (this.buf[i] === 0) {
        nul = i;
        break;
      }
    }
    if (nul < 0) throw new Error('Unterminated nstring');
    const s = this.buf.subarray(this.pos, nul).toString('ascii');
    this.pos = nul + 1;
    return s;
  }

  bytes(n) {
    if (n < 0 || this.rem() < n) throw new Error(`EOF bytes(${n})`);
    const slice = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return slice;
  }
}

export function parsePkgArchive(pkgBuf) {
  if (!Buffer.isBuffer(pkgBuf) || pkgBuf.length < 16) {
    throw new Error('无效的 PKGV 容器数据');
  }
  const r = new BinaryReader(pkgBuf, 0);
  const magic = r.sizedString(32);
  if (!magic.startsWith('PKGV')) {
    throw new Error(`未知的 PKG 魔数: ${magic.slice(0, 12)}`);
  }
  const count = r.i32();
  if (count < 0 || count > 100_000) {
    throw new Error(`PKGV 条目数量异常: ${count}`);
  }
  const rawEntries = [];
  for (let i = 0; i < count; i += 1) {
    const entryPath = r.sizedString(2048).replace(/\\/g, '/').replace(/^\/+/, '');
    const relOffset = r.u32();
    const length = r.u32();
    rawEntries.push({ path: entryPath, relOffset, length });
  }
  const dataBase = r.pos;
  const entries = [];
  for (const ent of rawEntries) {
    const absStart = dataBase + ent.relOffset;
    const absEnd = absStart + ent.length;
    if (ent.length > 0 && absStart >= dataBase && absEnd <= pkgBuf.length && ent.length <= 256 * 1024 * 1024) {
      entries.push({
        path: ent.path,
        offset: absStart,
        length: ent.length,
        slice: () => pkgBuf.subarray(absStart, absEnd),
      });
    }
  }
  return { magic, entries };
}

export function lz4DecompressBlock(src, uncompressedLen) {
  if (uncompressedLen < 0 || uncompressedLen > 128 * 1024 * 1024) {
    throw new Error(`LZ4 目标体积超限: ${uncompressedLen}`);
  }
  const dst = Buffer.allocUnsafe(uncompressedLen);
  let sPos = 0;
  let dPos = 0;
  while (sPos < src.length) {
    const token = src[sPos++];
    let litLen = token >>> 4;
    if (litLen === 15) {
      let b;
      do {
        if (sPos >= src.length) throw new Error('LZ4 literal length EOF');
        b = src[sPos++];
        litLen += b;
      } while (b === 255);
    }
    if (sPos + litLen > src.length || dPos + litLen > dst.length) {
      throw new Error('LZ4 literal copy overflow');
    }
    src.copy(dst, dPos, sPos, sPos + litLen);
    sPos += litLen;
    dPos += litLen;
    if (sPos >= src.length) break;

    if (sPos + 2 > src.length) throw new Error('LZ4 offset EOF');
    const offset = src.readUInt16LE(sPos);
    sPos += 2;
    if (offset === 0 || offset > dPos) throw new Error('LZ4 invalid match offset');

    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      let b;
      do {
        if (sPos >= src.length) throw new Error('LZ4 match length EOF');
        b = src[sPos++];
        matchLen += b;
      } while (b === 255);
    }
    if (dPos + matchLen > dst.length) throw new Error('LZ4 match copy overflow');
    let mPos = dPos - offset;
    for (let i = 0; i < matchLen; i += 1) {
      dst[dPos++] = dst[mPos++];
    }
  }
  if (dPos !== uncompressedLen) {
    return dst.subarray(0, dPos);
  }
  return dst;
}

function sniffEncodedImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    const width = buf.length >= 24 ? buf.readUInt32BE(16) : 0;
    const height = buf.length >= 24 ? buf.readUInt32BE(20) : 0;
    return { mime: 'image/png', ext: '.png', width, height };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg', width: 0, height: 0 };
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mime: 'image/webp', ext: '.webp', width: 0, height: 0 };
  }
  return null;
}

function sniffMp4Magic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return false;
  return buf.subarray(4, 8).toString('ascii') === 'ftyp';
}

function unpackRgb565(c) {
  const r5 = (c >>> 11) & 0x1f;
  const g6 = (c >>> 5) & 0x3f;
  const b5 = c & 0x1f;
  return [
    (r5 << 3) | (r5 >>> 2),
    (g6 << 2) | (g6 >>> 4),
    (b5 << 3) | (b5 >>> 2),
  ];
}

function decodeDxt1(src, width, height) {
  const out = Buffer.alloc(width * height * 4);
  const blocksX = Math.ceil(width / 4);
  const blocksY = Math.ceil(height / 4);
  let off = 0;
  for (let by = 0; by < blocksY; by += 1) {
    for (let bx = 0; bx < blocksX; bx += 1) {
      if (off + 8 > src.length) return out;
      const c0 = src.readUInt16LE(off);
      const c1 = src.readUInt16LE(off + 2);
      const bits = src.readUInt32LE(off + 4);
      off += 8;
      const [r0, g0, b0] = unpackRgb565(c0);
      const [r1, g1, b1] = unpackRgb565(c1);
      const palette = [
        [r0, g0, b0, 255],
        [r1, g1, b1, 255],
        c0 > c1
          ? [Math.round((2 * r0 + r1) / 3), Math.round((2 * g0 + g1) / 3), Math.round((2 * b0 + b1) / 3), 255]
          : [Math.round((r0 + r1) / 2), Math.round((g0 + g1) / 2), Math.round((b0 + b1) / 2), 255],
        c0 > c1
          ? [Math.round((r0 + 2 * r1) / 3), Math.round((g0 + 2 * g1) / 3), Math.round((b0 + 2 * b1) / 3), 255]
          : [0, 0, 0, 0],
      ];
      for (let py = 0; py < 4; py += 1) {
        const y = by * 4 + py;
        if (y >= height) continue;
        for (let px = 0; px < 4; px += 1) {
          const x = bx * 4 + px;
          if (x >= width) continue;
          const idx = (bits >>> (2 * (py * 4 + px))) & 0x03;
          const dstIdx = (y * width + x) * 4;
          const col = palette[idx];
          out[dstIdx] = col[0];
          out[dstIdx + 1] = col[1];
          out[dstIdx + 2] = col[2];
          out[dstIdx + 3] = col[3];
        }
      }
    }
  }
  return out;
}

function decodeDxt3(src, width, height) {
  const out = Buffer.alloc(width * height * 4);
  const blocksX = Math.ceil(width / 4);
  const blocksY = Math.ceil(height / 4);
  let off = 0;
  for (let by = 0; by < blocksY; by += 1) {
    for (let bx = 0; bx < blocksX; bx += 1) {
      if (off + 16 > src.length) return out;
      const alphaLo = src.readUInt32LE(off);
      const alphaHi = src.readUInt32LE(off + 4);
      const c0 = src.readUInt16LE(off + 8);
      const c1 = src.readUInt16LE(off + 10);
      const bits = src.readUInt32LE(off + 12);
      off += 16;
      const [r0, g0, b0] = unpackRgb565(c0);
      const [r1, g1, b1] = unpackRgb565(c1);
      const palette = [
        [r0, g0, b0],
        [r1, g1, b1],
        [Math.round((2 * r0 + r1) / 3), Math.round((2 * g0 + g1) / 3), Math.round((2 * b0 + b1) / 3)],
        [Math.round((r0 + 2 * r1) / 3), Math.round((g0 + 2 * g1) / 3), Math.round((b0 + 2 * b1) / 3)],
      ];
      for (let py = 0; py < 4; py += 1) {
        const y = by * 4 + py;
        if (y >= height) continue;
        for (let px = 0; px < 4; px += 1) {
          const x = bx * 4 + px;
          if (x >= width) continue;
          const pIdx = py * 4 + px;
          const a4 = pIdx < 8
            ? ((alphaLo >>> (pIdx * 4)) & 0x0f)
            : ((alphaHi >>> ((pIdx - 8) * 4)) & 0x0f);
          const cIdx = (bits >>> (2 * pIdx)) & 0x03;
          const dstIdx = (y * width + x) * 4;
          out[dstIdx] = palette[cIdx][0];
          out[dstIdx + 1] = palette[cIdx][1];
          out[dstIdx + 2] = palette[cIdx][2];
          out[dstIdx + 3] = (a4 << 4) | a4;
        }
      }
    }
  }
  return out;
}

function decodeDxt5(src, width, height) {
  const out = Buffer.alloc(width * height * 4);
  const blocksX = Math.ceil(width / 4);
  const blocksY = Math.ceil(height / 4);
  let off = 0;
  for (let by = 0; by < blocksY; by += 1) {
    for (let bx = 0; bx < blocksX; bx += 1) {
      if (off + 16 > src.length) return out;
      const a0 = src[off];
      const a1 = src[off + 1];
      const alphaBits = BigInt(src.readUInt16LE(off + 2))
        | (BigInt(src.readUInt32LE(off + 4)) << 16n);
      const alphas = new Uint8Array(8);
      alphas[0] = a0;
      alphas[1] = a1;
      if (a0 > a1) {
        for (let i = 1; i <= 6; i += 1) alphas[i + 1] = Math.round(((7 - i) * a0 + i * a1) / 7);
      } else {
        for (let i = 1; i <= 4; i += 1) alphas[i + 1] = Math.round(((5 - i) * a0 + i * a1) / 5);
        alphas[6] = 0;
        alphas[7] = 255;
      }
      const c0 = src.readUInt16LE(off + 8);
      const c1 = src.readUInt16LE(off + 10);
      const bits = src.readUInt32LE(off + 12);
      off += 16;
      const [r0, g0, b0] = unpackRgb565(c0);
      const [r1, g1, b1] = unpackRgb565(c1);
      const palette = [
        [r0, g0, b0],
        [r1, g1, b1],
        [Math.round((2 * r0 + r1) / 3), Math.round((2 * g0 + g1) / 3), Math.round((2 * b0 + b1) / 3)],
        [Math.round((r0 + 2 * r1) / 3), Math.round((g0 + 2 * g1) / 3), Math.round((b0 + 2 * b1) / 3)],
      ];
      for (let py = 0; py < 4; py += 1) {
        const y = by * 4 + py;
        if (y >= height) continue;
        for (let px = 0; px < 4; px += 1) {
          const x = bx * 4 + px;
          if (x >= width) continue;
          const pIdx = py * 4 + px;
          const aIdx = Number((alphaBits >> BigInt(3 * pIdx)) & 0x07n);
          const cIdx = (bits >>> (2 * pIdx)) & 0x03;
          const dstIdx = (y * width + x) * 4;
          out[dstIdx] = palette[cIdx][0];
          out[dstIdx + 1] = palette[cIdx][1];
          out[dstIdx + 2] = palette[cIdx][2];
          out[dstIdx + 3] = alphas[aIdx];
        }
      }
    }
  }
  return out;
}

function cropRgba(rgba, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return rgba;
  const w = Math.min(srcW, dstW);
  const h = Math.min(srcH, dstH);
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    const srcStart = y * srcW * 4;
    rgba.copy(out, y * w * 4, srcStart, srcStart + w * 4);
  }
  return out;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * 采样估算标准 PNG（RGBA / Gray+Alpha）的真实不透明像素占比，修复内嵌透明前景 PNG 被误判为 1.0 的问题（Issue #55 Bug A）。
 */
export function estimatePngOpaqueRatio(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) return 1;
  if (
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47
    || buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a
  ) {
    return 1;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  const interlace = buf[28];
  if (width <= 0 || height <= 0 || width > 8192 || height > 8192) return 1;
  // 仅带 Alpha 通道（4=Gray+Alpha, 6=RGBA）可能含透明前景；其余格式视为不透明
  if (colorType !== 4 && colorType !== 6) return 1;
  if (bitDepth !== 8 || interlace !== 0) return 1;

  const bpp = colorType === 6 ? 4 : 2;
  const stride = width * bpp;
  const expectedRaw = (stride + 1) * height;
  if (expectedRaw > 140 * 1024 * 1024) return 1;

  const idatParts = [];
  let off = 8;
  while (off + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(off);
    const chunkType = buf.subarray(off + 4, off + 8).toString('ascii');
    const dataStart = off + 8;
    const dataEnd = dataStart + chunkLen;
    if (dataEnd + 4 > buf.length) break;
    if (chunkType === 'IDAT') {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (chunkType === 'IEND') {
      break;
    }
    off = dataEnd + 4;
  }
  if (!idatParts.length) return 1;

  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatParts));
  } catch {
    return 1;
  }
  if (!raw || raw.length < expectedRaw) return 1;

  const stepX = Math.max(1, Math.floor(width / 64));
  const stepY = Math.max(1, Math.floor(height / 64));
  let prevRow = new Uint8Array(stride);
  let curRow = new Uint8Array(stride);
  let total = 0;
  let opaque = 0;
  const alphaOff = bpp - 1;

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const srcStart = rowStart + 1;
    if (filter === 0) {
      curRow.set(raw.subarray(srcStart, srcStart + stride));
    } else if (filter === 1) {
      for (let i = 0; i < stride; i += 1) {
        const left = i >= bpp ? curRow[i - bpp] : 0;
        curRow[i] = (raw[srcStart + i] + left) & 0xff;
      }
    } else if (filter === 2) {
      for (let i = 0; i < stride; i += 1) {
        curRow[i] = (raw[srcStart + i] + prevRow[i]) & 0xff;
      }
    } else if (filter === 3) {
      for (let i = 0; i < stride; i += 1) {
        const left = i >= bpp ? curRow[i - bpp] : 0;
        const up = prevRow[i];
        curRow[i] = (raw[srcStart + i] + ((left + up) >>> 1)) & 0xff;
      }
    } else if (filter === 4) {
      for (let i = 0; i < stride; i += 1) {
        const left = i >= bpp ? curRow[i - bpp] : 0;
        const up = prevRow[i];
        const upLeft = i >= bpp ? prevRow[i - bpp] : 0;
        curRow[i] = (raw[srcStart + i] + paethPredictor(left, up, upLeft)) & 0xff;
      }
    } else {
      return 1;
    }

    if (y % stepY === 0) {
      for (let x = 0; x < width; x += stepX) {
        total += 1;
        if (curRow[x * bpp + alphaOff] >= 128) opaque += 1;
      }
    }
    const tmp = prevRow;
    prevRow = curRow;
    curRow = tmp;
  }
  return total > 0 ? opaque / total : 1;
}

function estimateRgbaOpaqueRatio(rgba, width, height) {
  if (!rgba || width <= 0 || height <= 0) return 1;
  const stepX = Math.max(1, Math.floor(width / 64));
  const stepY = Math.max(1, Math.floor(height / 64));
  let total = 0;
  let opaque = 0;
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      total += 1;
      if (rgba[(y * width + x) * 4 + 3] >= 128) opaque += 1;
    }
  }
  return total > 0 ? opaque / total : 1;
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeAscii, dataBuf) {
  const typeBuf = Buffer.from(typeAscii, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, dataBuf])), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

export function encodeRgbaToPng(rgba, width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const rawScanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const dstOff = y * (stride + 1);
    rawScanlines[dstOff] = 0; // filter: None
    rgba.copy(rawScanlines, dstOff + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(rawScanlines, { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function decodeTexBuffer(texBuf) {
  const r = new BinaryReader(texBuf, 0);
  const texv = r.nstring(16);
  if (!texv.startsWith('TEXV')) throw new Error('Invalid TEXV header');
  const texi = r.nstring(16);
  if (!texi.startsWith('TEXI')) throw new Error('Invalid TEXI header');

  const format = r.i32();
  const flags = r.i32();
  const texWidth = r.i32();
  const texHeight = r.i32();
  const imgWidth = r.i32() || texWidth;
  const imgHeight = r.i32() || texHeight;
  r.u32(); // unk

  const texb = r.nstring(16);
  if (!texb.startsWith('TEXB')) throw new Error('Invalid TEXB header');
  const containerVer = Number(texb.slice(4)) || 1;
  const imageCount = r.i32();
  if (imageCount < 1) throw new Error('Empty TEXB');
  if (containerVer >= 3) {
    r.i32(); // freeImageFormat
  }
  let isVideoMp4 = false;
  if (containerVer >= 4) {
    isVideoMp4 = r.i32() === 1;
  }
  const mipCount = r.i32();
  if (mipCount < 1 || mipCount > 64) throw new Error(`Invalid mipCount=${mipCount}`);

  const mipW = r.i32();
  const mipH = r.i32();
  let lz4Flag = 0;
  let decompressedSize = 0;
  if (containerVer >= 2) {
    lz4Flag = r.i32();
    decompressedSize = r.i32();
  }
  const byteCount = r.i32();
  if (byteCount <= 0 || byteCount > 128 * 1024 * 1024) throw new Error('Invalid TEX mip byteCount');
  let payload = r.bytes(byteCount);
  if (lz4Flag === 1 && decompressedSize > 0) {
    payload = lz4DecompressBlock(payload, decompressedSize);
  }

  if (isVideoMp4 || (flags & 0x20) !== 0 || sniffMp4Magic(payload)) {
    if (sniffMp4Magic(payload)) {
      return { kind: 'video', mime: 'video/mp4', ext: '.mp4', buffer: Buffer.from(payload), width: imgWidth, height: imgHeight, opaqueRatio: 1 };
    }
    throw new Error('Unsupported video texture payload');
  }

  const encoded = sniffEncodedImage(payload);
  if (encoded) {
    const buf = Buffer.from(payload);
    const opaqueRatio = encoded.ext === '.png' ? estimatePngOpaqueRatio(buf) : 1;
    return {
      kind: 'encoded',
      mime: encoded.mime,
      ext: encoded.ext,
      buffer: buf,
      width: encoded.width || imgWidth || mipW,
      height: encoded.height || imgHeight || mipH,
      opaqueRatio,
    };
  }

  if (mipW <= 0 || mipH <= 0 || mipW > 8192 || mipH > 8192) {
    throw new Error(`Invalid mip dimensions ${mipW}x${mipH}`);
  }

  let rgba;
  if (format === 0) {
    if (payload.length < mipW * mipH * 4) throw new Error('Short RGBA8888 payload');
    rgba = payload.subarray(0, mipW * mipH * 4);
  } else if (format === 7) {
    rgba = decodeDxt1(payload, mipW, mipH);
  } else if (format === 6) {
    rgba = decodeDxt3(payload, mipW, mipH);
  } else if (format === 4) {
    rgba = decodeDxt5(payload, mipW, mipH);
  } else if (format === 8) {
    if (payload.length < mipW * mipH * 2) throw new Error('Short RG88 payload');
    rgba = Buffer.allocUnsafe(mipW * mipH * 4);
    for (let i = 0, p = 0; i < mipW * mipH; i += 1, p += 2) {
      const luma = payload[p];
      const alpha = payload[p + 1];
      const o = i * 4;
      rgba[o] = luma;
      rgba[o + 1] = luma;
      rgba[o + 2] = luma;
      rgba[o + 3] = alpha;
    }
  } else if (format === 9) {
    if (payload.length < mipW * mipH) throw new Error('Short R8 payload');
    rgba = Buffer.allocUnsafe(mipW * mipH * 4);
    for (let i = 0; i < mipW * mipH; i += 1) {
      const luma = payload[i];
      const o = i * 4;
      rgba[o] = luma;
      rgba[o + 1] = luma;
      rgba[o + 2] = luma;
      rgba[o + 3] = 255;
    }
  } else {
    throw new Error(`Unsupported TEX pixel format=${format}`);
  }

  const targetW = Math.min(mipW, Math.max(1, imgWidth));
  const targetH = Math.min(mipH, Math.max(1, imgHeight));
  const cropped = cropRgba(rgba, mipW, mipH, targetW, targetH);
  const opaqueRatio = estimateRgbaOpaqueRatio(cropped, targetW, targetH);

  return {
    kind: 'rgba',
    mime: 'image/png',
    ext: '.png',
    rgba: cropped,
    width: targetW,
    height: targetH,
    opaqueRatio,
    materialize: () => encodeRgbaToPng(cropped, targetW, targetH),
  };
}

function isLikelyMaskOrHelperPath(entryPath) {
  const lower = String(entryPath || '').toLowerCase();
  return MASK_OR_HELPER_TOKENS.some((tok) => lower.includes(tok));
}

function isSceneCompositeMaskPath(entryPath) {
  const lower = String(entryPath || '').toLowerCase();
  return SCENE_COMPOSITE_MASK_TOKENS.some((tok) => lower.includes(tok));
}

function resolveSceneObjectVisible(raw, wireProps) {
  if (raw === false) return false;
  if (raw === true || raw === undefined || raw === null) return true;
  if (typeof raw === 'object') {
    if (typeof raw.user === 'string' && wireProps && Object.prototype.hasOwnProperty.call(wireProps, raw.user)) {
      const userVal = wireProps[raw.user];
      if (typeof userVal === 'boolean') return userVal;
      if (typeof userVal === 'number') return userVal !== 0;
      if (typeof userVal === 'string') {
        const lv = userVal.trim().toLowerCase();
        if (lv === 'false' || lv === '0') return false;
        if (lv === 'true' || lv === '1') return true;
      }
    }
    if ('value' in raw) return resolveSceneObjectVisible(raw.value, wireProps);
  }
  return true;
}

function normalizePkgRelPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

/**
 * 解析 scene.pkg 中的 scene.json 与 materials/*.json，提取每个纹理的图层顺序与可见性元数据（Issue #55 Bug B）。
 */
function buildSceneTextureHints(entries, wireProps = null) {
  const hints = {
    orderByTex: new Map(),
    hiddenTex: new Set(),
    hasSolidBaseLayer: false,
    visibleImageLayerCount: 0,
  };
  try {
    const entryMap = new Map();
    for (const ent of entries) {
      entryMap.set(normalizePkgRelPath(ent.path), ent);
    }
    const sceneEnt = entryMap.get('scene.json');
    if (!sceneEnt) return hints;
    const sceneJson = JSON.parse(sceneEnt.slice().toString('utf8'));
    const objects = Array.isArray(sceneJson?.objects) ? sceneJson.objects : [];
    let layerRank = 0;

    for (const obj of objects) {
      if (!obj || typeof obj !== 'object') continue;
      const isVisible = resolveSceneObjectVisible(obj.visible, wireProps);
      const imgModelRef = typeof obj.image === 'string' ? normalizePkgRelPath(obj.image) : '';
      if (!imgModelRef) continue;

      if (imgModelRef.includes('solidlayer')) {
        if (isVisible && layerRank === 0) hints.hasSolidBaseLayer = true;
        layerRank += 1;
        continue;
      }

      const modelEnt = entryMap.get(imgModelRef);
      if (!modelEnt) {
        layerRank += 1;
        continue;
      }
      let modelJson = null;
      try { modelJson = JSON.parse(modelEnt.slice().toString('utf8')); } catch {}
      const matRef = typeof modelJson?.material === 'string' ? normalizePkgRelPath(modelJson.material) : '';
      const matEnt = matRef ? entryMap.get(matRef) : null;
      if (!matEnt) {
        layerRank += 1;
        continue;
      }
      let matJson = null;
      try { matJson = JSON.parse(matEnt.slice().toString('utf8')); } catch {}
      const passes = Array.isArray(matJson?.passes) ? matJson.passes : [];
      const texRefs = [];
      for (const pass of passes) {
        if (Array.isArray(pass?.textures)) {
          for (const t of pass.textures) {
            if (typeof t === 'string' && t.trim()) texRefs.push(t.trim());
          }
        }
      }
      if (isVisible && texRefs.length > 0) hints.visibleImageLayerCount += 1;
      for (const rawTex of texRefs) {
        const clean = normalizePkgRelPath(rawTex).replace(/\.tex$/i, '');
        const candidates = [
          `materials/${clean}.tex`,
          `${clean}.tex`,
        ];
        for (const c of candidates) {
          if (!isVisible) {
            hints.hiddenTex.add(c);
          } else if (!hints.orderByTex.has(c)) {
            hints.orderByTex.set(c, layerRank);
          }
        }
      }
      layerRank += 1;
    }
  } catch {}
  return hints;
}

const sceneResolutionMemo = new Map();
const SCENE_MEMO_MAX_ENTRIES = 128;

function rememberSceneResolution(memoKey, result) {
  if (!memoKey) return result;
  if (sceneResolutionMemo.has(memoKey)) sceneResolutionMemo.delete(memoKey);
  sceneResolutionMemo.set(memoKey, result);
  while (sceneResolutionMemo.size > SCENE_MEMO_MAX_ENTRIES) {
    const oldest = sceneResolutionMemo.keys().next().value;
    if (oldest === undefined) break;
    sceneResolutionMemo.delete(oldest);
  }
  return result;
}

export function pruneWallpaperCacheDir(cacheDir, {
  keepPath = '',
  maxFiles = 24,
  maxTotalBytes = 256 * 1024 * 1024,
} = {}) {
  if (!cacheDir || !fs.existsSync(cacheDir)) return { removed: 0, remaining: 0, totalBytes: 0 };
  const keepResolved = keepPath ? path.resolve(keepPath) : '';
  let entries = [];
  try {
    for (const name of fs.readdirSync(cacheDir)) {
      if (!name.startsWith('scene_')) continue;
      const full = path.join(cacheDir, name);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        entries.push({ full: path.resolve(full), size: st.size, mtimeMs: st.mtimeMs });
      } catch {}
    }
  } catch {
    return { removed: 0, remaining: 0, totalBytes: 0 };
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
  let removed = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const remaining = entries.length - removed;
    if (remaining <= maxFiles && totalBytes <= maxTotalBytes) break;
    const ent = entries[i];
    if (keepResolved && ent.full === keepResolved) continue;
    try {
      fs.unlinkSync(ent.full);
      totalBytes = Math.max(0, totalBytes - ent.size);
      removed += 1;
    } catch {}
  }
  return { removed, remaining: entries.length - removed, totalBytes };
}

export function resolveScenePrimaryMedia(item, cacheDir) {
  if (!item || !item._fs) return null;
  const { projectDir, primaryAbs, previewAbs, scenePkgAbs } = item._fs;
  if (primaryAbs && fs.existsSync(primaryAbs)) {
    const ext = path.extname(primaryAbs).toLowerCase();
    if (VIDEO_EXT_MIMES[ext]) return { filePath: primaryAbs, mime: VIDEO_EXT_MIMES[ext], mediaKind: 'video' };
    if (IMAGE_EXT_MIMES[ext]) return { filePath: primaryAbs, mime: IMAGE_EXT_MIMES[ext], mediaKind: 'image' };
  }

  let memoKey = '';
  if (scenePkgAbs && fs.existsSync(scenePkgAbs) && cacheDir) {
    fs.mkdirSync(cacheDir, { recursive: true });
    let pkgStat;
    try { pkgStat = fs.statSync(scenePkgAbs); } catch { pkgStat = null; }
    if (pkgStat && pkgStat.size <= 384 * 1024 * 1024) {
      let prevStat = null;
      if (previewAbs && fs.existsSync(previewAbs)) {
        try { prevStat = fs.statSync(previewAbs); } catch { prevStat = null; }
      }
      // v5 缓存键：支持内嵌 JPEG .tex 多层合成、RG88/R8 纹理、图层旋转/对齐/父子层级与精准遮罩过滤，自动淘汰旧 v4 缺层缓存
      const cacheKey = crypto.createHash('sha1').update(`v5:${scenePkgAbs}:${pkgStat.size}:${pkgStat.mtimeMs}`).digest('hex').slice(0, 16);
      memoKey = `v5:${cacheDir}:${cacheKey}:${previewAbs || ''}:${prevStat?.mtimeMs || 0}`;
      if (sceneResolutionMemo.has(memoKey)) {
        const memoHit = sceneResolutionMemo.get(memoKey);
        if (!memoHit || (memoHit.filePath && fs.existsSync(memoHit.filePath))) {
          return memoHit;
        }
        sceneResolutionMemo.delete(memoKey);
      }
      for (const [ext, mime, mediaKind] of [
        ['.mp4', 'video/mp4', 'video'],
        ['.webm', 'video/webm', 'video'],
        ['.png', 'image/png', 'image'],
        ['.jpg', 'image/jpeg', 'image'],
        ['.webp', 'image/webp', 'image'],
      ]) {
        const cached = path.join(cacheDir, `scene_${cacheKey}${ext}`);
        if (fs.existsSync(cached)) return rememberSceneResolution(memoKey, { filePath: cached, mime, mediaKind });
      }

      const writeAndCache = (ext, buf, mime, mediaKind) => {
        const outPath = path.join(cacheDir, `scene_${cacheKey}${ext}`);
        fs.writeFileSync(outPath, buf);
        pruneWallpaperCacheDir(cacheDir, { keepPath: outPath });
        return rememberSceneResolution(memoKey, { filePath: outPath, mime, mediaKind });
      };

      try {
        const pkgBuf = fs.readFileSync(scenePkgAbs);
        const { entries } = parsePkgArchive(pkgBuf);

        // 1. 优先检查包内直接视频文件
        for (const ent of entries) {
          const ext = path.extname(ent.path).toLowerCase();
          if (ext === '.mp4' || ext === '.webm') {
            return writeAndCache(ext, ent.slice(), VIDEO_EXT_MIMES[ext], 'video');
          }
        }

        // 1.5 多图层 Scene 画家算法 RGBA Alpha 合成（含 JPEG .tex、旋转/对齐/父子层级与 3D 场景识别）
        const hasPreview = Boolean(prevStat);
        const composited = compositeScenePkgEntries(entries, {
          decodeTexBuffer,
          encodeRgbaToPng,
          isLikelyMaskOrHelperPath: isSceneCompositeMaskPath,
          hasPreviewFallback: hasPreview,
          wireProps: item.wireProps || null,
        });
        if (composited?.kind === 'video' && composited.buffer) {
          return writeAndCache('.mp4', composited.buffer, 'video/mp4', 'video');
        }
        if (composited?.kind === 'composited' && composited.pngBuffer) {
          return writeAndCache('.png', composited.pngBuffer, 'image/png', 'image');
        }
        // 3D 透视场景在存在高清 preview 时直接跳过原始 3D UV 贴图提取，直接回退完整成品预览图
        const skipRawTexFor3d = composited?.kind === 'unsupported_3d' && hasPreview;

        const sceneHints = skipRawTexFor3d ? null : buildSceneTextureHints(entries, item.wireProps || null);

        // 2. 扫描 .tex 纹理：结合真实不透明占比、scene.json 底层顺序与压缩体积（信息熵）综合选出主背景
        let bestOpaque = null;
        let bestTransparentFallback = null;
        if (!skipRawTexFor3d) {
          for (const ent of entries) {
            const relLower = normalizePkgRelPath(ent.path);
            if (!relLower.endsWith('.tex')) continue;
            if (isLikelyMaskOrHelperPath(relLower)) continue;
            if (sceneHints.hiddenTex.has(relLower) && !sceneHints.orderByTex.has(relLower)) continue;
            let decoded;
            try {
              decoded = decodeTexBuffer(ent.slice());
            } catch {
              continue;
            }
            if (decoded.kind === 'video') {
              return writeAndCache('.mp4', decoded.buffer, 'video/mp4', 'video');
            }
            const w = decoded.width || 256;
            const h = decoded.height || 256;
            const aspect = Math.max(w / Math.max(1, h), h / Math.max(1, w));
            const baseScore = w * h * ((w >= 512 || h >= 512) ? 2 : 1) * (aspect > 4 ? 0.25 : 1);
            const payloadBytes = decoded.kind === 'encoded' ? (decoded.buffer?.length || 0) : (ent.length || 0);
            const layerRank = sceneHints.orderByTex.has(relLower) ? sceneHints.orderByTex.get(relLower) : 9999;

            if (decoded.opaqueRatio < 0.25) {
              if (!bestTransparentFallback || baseScore > bestTransparentFallback.score) {
                bestTransparentFallback = { decoded, score: baseScore, payloadBytes, layerRank };
              }
              continue;
            }

            const opacityMult = decoded.opaqueRatio >= 0.9
              ? 1.0
              : (decoded.opaqueRatio >= 0.72 ? 0.55 : (decoded.opaqueRatio >= 0.5 ? 0.22 : 0.06));
            // 底层优先加权（scene.json 中越靠前的背景图层权重略高）
            const layerMult = layerRank === 0 ? 1.18 : (layerRank <= 2 ? 1.08 : 1.0);
            // 信息量/体积微权（在同分辨率同不透明度平局时，数 MB 真背景稳定胜过几十 KB 局部遮挡层）
            const bytesBonus = 1 + Math.min(0.28, Math.log10(Math.max(1, payloadBytes / 1024)) * 0.08);
            const score = baseScore * opacityMult * layerMult * bytesBonus;

            if (!bestOpaque) {
              bestOpaque = { decoded, score, payloadBytes, layerRank };
            } else {
              const relDiff = Math.abs(score - bestOpaque.score) / Math.max(1, bestOpaque.score);
              const isBetter = score > bestOpaque.score * 1.005
                || (relDiff <= 0.005 && (
                  layerRank < bestOpaque.layerRank
                  || (layerRank === bestOpaque.layerRank && payloadBytes > bestOpaque.payloadBytes)
                ));
              if (isBetter) {
                bestOpaque = { decoded, score, payloadBytes, layerRank };
              }
            }
          }
        }

        // 若 scene.json 为纯色底 + 多部件拆分场景且没有任何一张高不透明主底图，优先回退到完整成品预览图避免只显示碎片
        const shouldPreferPreview = Boolean(
          !skipRawTexFor3d
          && hasPreview
          && bestOpaque
          && bestOpaque.decoded.opaqueRatio < 0.72
          && (sceneHints.hasSolidBaseLayer || sceneHints.visibleImageLayerCount >= 3)
        );
        const chosen = (skipRawTexFor3d || shouldPreferPreview)
          ? null
          : (bestOpaque || (!previewAbs ? bestTransparentFallback : null));
        if (chosen) {
          const buf = chosen.decoded.kind === 'rgba' ? chosen.decoded.materialize() : chosen.decoded.buffer;
          return writeAndCache(chosen.decoded.ext, buf, chosen.decoded.mime, 'image');
        }
      } catch {}
    }
  }

  // 3. 回退工程目录内散落视频或高清预览图
  if (projectDir && fs.existsSync(projectDir)) {
    try {
      for (const name of fs.readdirSync(projectDir)) {
        const ext = path.extname(name).toLowerCase();
        if (VIDEO_EXT_MIMES[ext]) {
          const fenced = resolveFencedPath(projectDir, name);
          if (fenced) return rememberSceneResolution(memoKey, { filePath: fenced, mime: VIDEO_EXT_MIMES[ext], mediaKind: 'video' });
        }
      }
    } catch {}
  }
  if (previewAbs && fs.existsSync(previewAbs)) {
    const ext = path.extname(previewAbs).toLowerCase();
    return rememberSceneResolution(memoKey, { filePath: previewAbs, mime: IMAGE_EXT_MIMES[ext] || 'image/jpeg', mediaKind: 'image' });
  }
  return rememberSceneResolution(memoKey, null);
}

// ── Web 交互壁纸 Shim 注入与目录围栏打包器（HTTP 能力静态托管 + MCP srcdoc 回退） ──

function normalizeWebRelAssetKey(raw) {
  const s = String(raw || '').trim().split('#')[0].split('?')[0].replace(/\\/g, '/');
  if (!s) return '';
  const stripped = s.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
  return stripped.toLowerCase();
}

export function buildWebWallpaperShimHtml(item, { srcdocProxy = false, inlineAssets = null } = {}) {
  const wireJson = JSON.stringify(item?.wireProps || {}).replace(/</g, '\\u003c');
  const assetsMapJson = (srcdocProxy && inlineAssets && typeof inlineAssets === 'object')
    ? JSON.stringify(inlineAssets).replace(/</g, '\\u003c').replace(/<\/script/gi, '<\\/script')
    : 'null';

  const storagePolyfillJs = `
  try { void window.localStorage; } catch (e) {
    var makeMemStore = function(){
      var map = Object.create(null);
      return {
        get length(){ return Object.keys(map).length; },
        key: function(i){ var ks = Object.keys(map); return (i >= 0 && i < ks.length) ? ks[i] : null; },
        getItem: function(k){ var sk = String(k); return Object.prototype.hasOwnProperty.call(map, sk) ? map[sk] : null; },
        setItem: function(k, v){ map[String(k)] = String(v); },
        removeItem: function(k){ delete map[String(k)]; },
        clear: function(){ map = Object.create(null); }
      };
    };
    try { Object.defineProperty(window, 'localStorage', { value: makeMemStore(), configurable: true }); } catch (e2) {}
    try { Object.defineProperty(window, 'sessionStorage', { value: makeMemStore(), configurable: true }); } catch (e3) {}
  }`;

  const corsImageHelperJs = !srcdocProxy ? `
  function isLocalSiteAssetRef(u){
    if (typeof u !== 'string') return false;
    var s = u.trim();
    if (!s) return false;
    if (s.indexOf('/api/ui-prefs/wallpaper/web-site/') === 0) return true;
    return !/^(?:data:|blob:|https?:|\\/\\/|javascript:|about:)/i.test(s);
  }
  try {
    var imgSrcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
    if (imgSrcDesc && imgSrcDesc.set && imgSrcDesc.configurable) {
      Object.defineProperty(HTMLImageElement.prototype, 'src', {
        configurable: true,
        enumerable: imgSrcDesc.enumerable,
        get: function(){ return imgSrcDesc.get.call(this); },
        set: function(v){
          if (isLocalSiteAssetRef(v) && !this.getAttribute('crossorigin')) {
            try { this.crossOrigin = 'anonymous'; } catch (e) {}
          }
          return imgSrcDesc.set.call(this, v);
        }
      });
    }
    var origSetAttrCors = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(name, val){
      if (this && this.tagName === 'IMG' && String(name || '').toLowerCase() === 'src' && isLocalSiteAssetRef(val) && !this.getAttribute('crossorigin')) {
        try { this.crossOrigin = 'anonymous'; } catch (e) {}
      }
      return origSetAttrCors.call(this, name, val);
    };
  } catch (e) {}` : '';

  const srcdocAssetProxyJs = srcdocProxy ? `
  var preInlinedAssets = ${assetsMapJson} || {};
  var assetCache = Object.create(null);
  var assetPending = Object.create(null);
  var assetReqSeq = 0;
  function normRelPath(raw){
    var s = String(raw || '').trim().split('#')[0].split('?')[0].replace(/\\\\/g, '/');
    if (!s || /^(?:data:|blob:|https?:|\\/\\/|javascript:|about:)/i.test(s)) return '';
    return s.replace(/^(?:\\.\\/)+/, '').replace(/^\\/+/, '');
  }
  function lookupSyncAsset(raw){
    var clean = normRelPath(raw);
    if (!clean) return '';
    var key = clean.toLowerCase();
    if (assetCache[key]) return assetCache[key];
    if (preInlinedAssets[key]) {
      assetCache[key] = preInlinedAssets[key];
      return assetCache[key];
    }
    try {
      var decKey = decodeURIComponent(clean).toLowerCase();
      if (assetCache[decKey]) return assetCache[decKey];
      if (preInlinedAssets[decKey]) {
        assetCache[decKey] = preInlinedAssets[decKey];
        return assetCache[decKey];
      }
    } catch (e) {}
    return '';
  }
  function requestParentAsset(raw){
    var clean = normRelPath(raw);
    if (!clean) return Promise.resolve('');
    var syncHit = lookupSyncAsset(clean);
    if (syncHit) return Promise.resolve(syncHit);
    var key = clean.toLowerCase();
    if (assetPending[key]) return assetPending[key];
    var p = new Promise(function(resolve){
      var reqId = 'wpa_' + (++assetReqSeq);
      var done = false;
      var timer = setTimeout(function(){
        if (done) return;
        done = true;
        delete assetPending[key];
        resolve('');
      }, 15000);
      function onMsg(ev){
        var d = ev && ev.data;
        if (!d || d.type !== 'hakimi-wp-asset-res' || d.reqId !== reqId) return;
        window.removeEventListener('message', onMsg);
        clearTimeout(timer);
        if (done) return;
        done = true;
        delete assetPending[key];
        if (d.ok && typeof d.url === 'string' && d.url) {
          assetCache[key] = d.url;
          resolve(d.url);
        } else {
          resolve('');
        }
      }
      window.addEventListener('message', onMsg);
      try {
        window.parent.postMessage({ type: 'hakimi-wp-asset-req', reqId: reqId, path: clean }, '*');
      } catch (e) {
        window.removeEventListener('message', onMsg);
        clearTimeout(timer);
        done = true;
        delete assetPending[key];
        resolve('');
      }
    });
    assetPending[key] = p;
    return p;
  }
  function patchMediaSrcProp(Proto){
    try {
      var desc = Object.getOwnPropertyDescriptor(Proto, 'src');
      if (!desc || !desc.set || !desc.configurable) return;
      Object.defineProperty(Proto, 'src', {
        configurable: true,
        enumerable: desc.enumerable,
        get: function(){ return desc.get.call(this); },
        set: function(v){
          var clean = normRelPath(v);
          if (!clean) return desc.set.call(this, v);
          var hit = lookupSyncAsset(clean);
          if (hit) return desc.set.call(this, hit);
          var el = this;
          el.__hakimiPendingSrc = clean;
          requestParentAsset(clean).then(function(resolved){
            if (resolved && el.__hakimiPendingSrc === clean) {
              try { desc.set.call(el, resolved); } catch (e) {}
            }
          });
        }
      });
    } catch (e) {}
  }
  patchMediaSrcProp(HTMLImageElement.prototype);
  patchMediaSrcProp(HTMLMediaElement.prototype);
  try {
    var origSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(name, val){
      var lname = String(name || '').toLowerCase();
      if (lname === 'src' && (this.tagName === 'IMG' || this.tagName === 'VIDEO' || this.tagName === 'AUDIO' || this.tagName === 'SOURCE')) {
        var clean = normRelPath(val);
        if (clean) {
          var hit = lookupSyncAsset(clean);
          if (hit) return origSetAttr.call(this, name, hit);
          var el = this;
          el.__hakimiPendingSrc = clean;
          requestParentAsset(clean).then(function(resolved){
            if (resolved && el.__hakimiPendingSrc === clean) {
              try { origSetAttr.call(el, name, resolved); } catch (e) {}
            }
          });
          return;
        }
      }
      return origSetAttr.call(this, name, val);
    };
  } catch (e) {}
  try {
    var cssBgDesc = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'backgroundImage');
    if (cssBgDesc && cssBgDesc.set && cssBgDesc.configurable) {
      Object.defineProperty(CSSStyleDeclaration.prototype, 'backgroundImage', {
        configurable: true,
        enumerable: cssBgDesc.enumerable,
        get: function(){ return cssBgDesc.get.call(this); },
        set: function(v){
          var str = String(v || '');
          var m = /url\\(\\s*(['"]?)([^'")]+)\\1\\s*\\)/i.exec(str);
          if (!m) return cssBgDesc.set.call(this, v);
          var clean = normRelPath(m[2]);
          if (!clean) return cssBgDesc.set.call(this, v);
          var hit = lookupSyncAsset(clean);
          if (hit) return cssBgDesc.set.call(this, str.replace(m[0], 'url("' + hit + '")'));
          var styleObj = this;
          requestParentAsset(clean).then(function(resolved){
            if (resolved) {
              try { cssBgDesc.set.call(styleObj, str.replace(m[0], 'url("' + resolved + '")')); } catch (e) {}
            }
          });
        }
      });
    }
  } catch (e) {}
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function(input, init){
      var rawUrl = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '');
      var clean = normRelPath(rawUrl);
      if (!clean) return origFetch(input, init);
      return requestParentAsset(clean).then(function(resolved){
        if (!resolved) return origFetch(input, init);
        return origFetch(resolved, init);
      });
    };
  }` : '';

  // 注意：background:#0b0f19 仅写在 html 上，绝不覆盖 body，避免 body 背景遮盖 z-index:-1/-999 的壁纸背景图层
  return `<style>html{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#0b0f19}body{margin:0;padding:0;width:100%;height:100%;overflow:hidden}</style>
<script>
(function(){
  var initProps = ${wireJson};
  var wrappedProps = {};
  Object.keys(initProps).forEach(function(k){ wrappedProps[k] = { value: initProps[k] }; });${storagePolyfillJs}${corsImageHelperJs}${srcdocAssetProxyJs}
  var audioCbs = [];
  var trackedAudios = [];
  var wpState = { muted: true, volume: 0.4, paused: false };
  var propListenerRef = null;
  var lastAppliedListener = null;
  function deliverUserProperties(listener){
    if (!listener || typeof listener.applyUserProperties !== 'function') return;
    if (lastAppliedListener === listener) return;
    lastAppliedListener = listener;
    try { listener.applyUserProperties(wrappedProps); } catch (e) {}
  }
  try {
    Object.defineProperty(window, 'wallpaperPropertyListener', {
      configurable: true,
      enumerable: true,
      get: function(){ return propListenerRef; },
      set: function(next){
        propListenerRef = next;
        lastAppliedListener = null;
        if (next && typeof next.applyUserProperties === 'function' && document.readyState !== 'loading') {
          setTimeout(function(){ deliverUserProperties(propListenerRef); }, 0);
        }
      }
    });
  } catch (e) {}
  function applyToMedia(el){
    if (!el) return;
    try {
      el.muted = wpState.muted;
      el.volume = wpState.volume;
      if (wpState.paused) { try { el.pause(); } catch (e) {} }
    } catch (e) {}
  }
  if (typeof window.Audio === 'function') {
    var NativeAudio = window.Audio;
    window.Audio = function(src){
      var inst = src === undefined ? new NativeAudio() : new NativeAudio(src);
      applyToMedia(inst);
      if (trackedAudios.length < 32) trackedAudios.push(inst);
      return inst;
    };
    window.Audio.prototype = NativeAudio.prototype;
  }
  function syncMediaNodes(){
    try {
      var nodes = document.querySelectorAll('audio,video');
      for (var i = 0; i < nodes.length; i++) applyToMedia(nodes[i]);
      for (var j = 0; j < trackedAudios.length; j++) applyToMedia(trackedAudios[j]);
    } catch (e) {}
  }
  window.addEventListener('message', function(ev){
    var d = ev && ev.data;
    if (!d || d.type !== 'hakimi-wp-control') return;
    if (typeof d.muted === 'boolean') wpState.muted = d.muted;
    if (typeof d.volume === 'number' && isFinite(d.volume)) wpState.volume = Math.max(0, Math.min(1, d.volume));
    var prevPaused = wpState.paused;
    if (typeof d.paused === 'boolean') wpState.paused = d.paused;
    syncMediaNodes();
    if (prevPaused !== wpState.paused && window.wallpaperPropertyListener && typeof window.wallpaperPropertyListener.setPaused === 'function') {
      try { window.wallpaperPropertyListener.setPaused(wpState.paused); } catch (e) {}
    }
  });
  document.addEventListener('play', function(ev){
    var el = ev && ev.target;
    if (!el || (el.tagName !== 'AUDIO' && el.tagName !== 'VIDEO')) return;
    el.muted = wpState.muted;
    el.volume = wpState.volume;
  }, true);
  window.wallpaperRegisterAudioListener = function(cb){
    if (typeof cb === 'function') audioCbs.push(cb);
  };
  window.wallpaperRegisterMediaStatusListener = function(){};
  window.wallpaperRegisterMediaPropertiesListener = function(){};
  window.wallpaperRegisterMediaThumbnailListener = function(){};
  window.wallpaperRegisterMediaTimelineListener = function(){};
  window.wallpaperRegisterMediaPlaybackListener = function(){};
  window.wallpaperRequestRandomFileForProperty = function(){};
  setInterval(function(){
    if (!audioCbs.length || document.hidden || wpState.paused) return;
    var t = Date.now() / 650;
    var arr = new Array(128);
    for (var i = 0; i < 128; i++) {
      var phase = (i % 64) / 64;
      arr[i] = Math.max(0.01, 0.06 + 0.04 * Math.sin(t + phase * 6.283));
    }
    for (var j = 0; j < audioCbs.length; j++) {
      try { audioCbs[j](arr); } catch (e) {}
    }
  }, 66);
  window.addEventListener('DOMContentLoaded', function(){
    syncMediaNodes();
    deliverUserProperties(window.wallpaperPropertyListener);
  });
})();
</script>`;
}

export function injectWebWallpaperShimIntoHtml(rawHtml, item, { srcdocProxy = false, inlineAssets = null } = {}) {
  let html = String(rawHtml || '').replace(/^\uFEFF/, '');
  // 移除可能阻断本机能力地址或内联脚本的旧版 meta CSP
  html = html.replace(/<meta[^>]+http-equiv\s*=\s*(['"]?)content-security-policy\1[^>]*>/gi, '');
  const weShim = buildWebWallpaperShimHtml(item, { srcdocProxy, inlineAssets });
  if (/<head\b[^>]*>/i.test(html)) {
    html = html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${weShim}`);
  } else {
    html = `${weShim}\n${html}`;
  }
  return html;
}

export function bundleWebWallpaperHtml(item, { maxTotalBytes = 18 * 1024 * 1024 } = {}) {
  if (!item || item.kind !== 'web' || !item._fs?.primaryAbs) {
    throw new Error('该条目不是有效的 Web 网页壁纸');
  }
  const projectDir = item._fs.projectDir && fs.existsSync(item._fs.projectDir)
    ? fs.realpathSync(item._fs.projectDir)
    : item._fs.projectDir;
  const entryAbs = fs.existsSync(item._fs.primaryAbs)
    ? fs.realpathSync(item._fs.primaryAbs)
    : item._fs.primaryAbs;
  const entryDir = path.dirname(entryAbs);
  let html = fs.readFileSync(entryAbs, 'utf8').replace(/^\uFEFF/, '');
  let usedBytes = Buffer.byteLength(html, 'utf8');

  const inlineAssetAsDataUri = (baseDir, rawRef, { asDataUri = true } = {}) => {
    const cleanRef = String(rawRef || '').trim().split('#')[0].split('?')[0];
    if (!cleanRef || /^(?:data:|blob:|https?:|\/\/|javascript:)/i.test(cleanRef)) return null;
    const candidates = [cleanRef];
    try {
      const decoded = decodeURIComponent(cleanRef);
      if (decoded && decoded !== cleanRef) candidates.push(decoded);
    } catch {}
    let fenced = null;
    for (const refCandidate of candidates) {
      const relToProject = path.relative(projectDir, path.resolve(baseDir, refCandidate));
      const resolved = resolveFencedPath(projectDir, relToProject);
      if (resolved) {
        fenced = resolved;
        break;
      }
    }
    if (!fenced) return null;
    const ext = path.extname(fenced).toLowerCase();
    const mime = WEB_ASSET_MIMES[ext] || 'application/octet-stream';
    let st;
    try { st = fs.statSync(fenced); } catch { return null; }
    const estimatedBytes = asDataUri ? (Math.ceil((st.size * 4) / 3) + mime.length + 16) : st.size;
    if (!st.isFile() || st.size <= 0 || usedBytes + estimatedBytes > maxTotalBytes) return null;
    const buf = fs.readFileSync(fenced);
    usedBytes += estimatedBytes;
    return {
      fenced,
      mime,
      buf,
      dataUri: asDataUri ? `data:${mime};base64,${buf.toString('base64')}` : '',
    };
  };

  const rewriteCssUrls = (cssText, cssDir) => cssText.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (full, quote, ref) => {
    const inlined = inlineAssetAsDataUri(cssDir, ref, { asDataUri: true });
    return inlined ? `url("${inlined.dataUri}")` : full;
  });

  // 移除可能阻断内联 data: 资源的旧版 meta CSP
  html = html.replace(/<meta[^>]+http-equiv\s*=\s*(['"]?)content-security-policy\1[^>]*>/gi, '');

  // 内联本地 <link rel="stylesheet" href="...">
  html = html.replace(/<link\b([^>]*?)>/gi, (full, attrs) => {
    if (!/\brel\s*=\s*(['"]?)stylesheet\1/i.test(attrs)) return full;
    const hrefMatch = /\bhref\s*=\s*(['"])([^'"]+)\1/i.exec(attrs);
    if (!hrefMatch) return full;
    const inlined = inlineAssetAsDataUri(entryDir, hrefMatch[2], { asDataUri: false });
    if (!inlined) return full;
    const cssText = rewriteCssUrls(inlined.buf.toString('utf8'), path.dirname(inlined.fenced))
      .replace(/<\/style/gi, '<\\/style');
    return `<style>\n${cssText}\n</style>`;
  });

  // 内联页面内 <style> 中的 url(...)
  html = html.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (_m, attrs, body) => (
    `<style${attrs}>${rewriteCssUrls(body, entryDir)}</style>`
  ));

  // 内联本地 <script src="...">
  const collectedScripts = [];
  html = html.replace(/<script\b([^>]*?)\bsrc\s*=\s*(['"])([^'"]+)\2([^>]*)>\s*<\/script>/gi, (full, pre, _q, srcRef, post) => {
    const inlined = inlineAssetAsDataUri(entryDir, srcRef, { asDataUri: false });
    if (!inlined) return full;
    const typeMatch = `${pre} ${post}`;
    const isModule = /\btype\s*=\s*(['"]?)module\1/i.test(typeMatch);
    const jsText = inlined.buf.toString('utf8').replace(/<\/script/gi, '<\\/script');
    collectedScripts.push(jsText);
    return `<script${isModule ? ' type="module"' : ''}>\n${jsText}\n</script>`;
  });

  // 收集原始内联 <script> 中的相对资源字面量，便于 MCP srcdoc 环境下无闪屏直接命中
  const inlineScriptRe = /<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;
  let sm;
  while ((sm = inlineScriptRe.exec(html)) !== null) {
    if (sm[1]) collectedScripts.push(sm[1]);
  }

  // 内联本地 <img src="..."> / <video src="..."> / <source src="...">
  html = html.replace(/(<(?:img|video|audio|source)\b[^>]*?\bsrc\s*=\s*(['"]))([^'"]+)(\2)/gi, (full, prefix, _q, srcRef, suffix) => {
    const inlined = inlineAssetAsDataUri(entryDir, srcRef, { asDataUri: true });
    return inlined ? `${prefix}${inlined.dataUri}${suffix}` : full;
  });

  // 预内联 JS 中显式引用的静态相对资源（剩余动态拼接资源交由 srcdocProxy 按需拉取）
  const inlineAssets = {};
  let preInlineCount = 0;
  const jsAssetLitRe = /(['"`])([^'"`\r\n]{1,180}\.(?:png|jpe?g|webp|gif|svg|avif|bmp|mp4|webm|json|mp3|ogg|wav|flac|lrc|woff2|woff|ttf))\1/gi;
  for (const scriptBody of collectedScripts) {
    if (preInlineCount >= 64 || usedBytes >= maxTotalBytes) break;
    jsAssetLitRe.lastIndex = 0;
    let m;
    while ((m = jsAssetLitRe.exec(scriptBody)) !== null) {
      if (preInlineCount >= 64 || usedBytes >= maxTotalBytes) break;
      const rawRef = m[2];
      const normKey = normalizeWebRelAssetKey(rawRef);
      if (!normKey || inlineAssets[normKey]) continue;
      const inlined = inlineAssetAsDataUri(entryDir, rawRef, { asDataUri: true });
      if (inlined && inlined.dataUri) {
        inlineAssets[normKey] = inlined.dataUri;
        preInlineCount += 1;
      }
    }
  }

  return injectWebWallpaperShimIntoHtml(html, item, {
    srcdocProxy: true,
    inlineAssets: preInlineCount > 0 ? inlineAssets : null,
  });
}

// ── 内存索引与多源聚合库管理器 ─────────────────────────────────────────────

export function createWallpaperCatalogManager({
  stateDir,
  explicitSteamRoots = null,
  explicitPrismDataDir = '',
  homeDir = os.homedir(),
} = {}) {
  const cacheDir = path.join(stateDir, 'wallpaper-cache');
  let cachedItems = [];
  let itemMap = new Map();
  let lastScanAt = 0;
  let lastSteamInfo = { detected: false, libraryRoots: [], workshopDirs: [], projectDirs: [] };
  let lastPrismInfo = null;
  let lastFoldersSig = '';

  function matchesPrismWallpaperId(item, rawPrismId) {
    if (!item || !rawPrismId) return false;
    const targetId = String(rawPrismId).trim();
    if (!targetId) return false;
    if (item.id === targetId) return true;
    const strippedWs = targetId.replace(/^(?:ws-|workshop:)/i, '');
    if (item.workshopId && item.workshopId === strippedWs) return true;
    if (item.id === `ws-${strippedWs}`) return true;
    if (item.source === 'prism') {
      const strippedUp = targetId.replace(/^(?:upload:|up-)/i, '');
      const primaryBase = item._fs?.primaryAbs ? path.basename(item._fs.primaryAbs) : '';
      const primaryStem = primaryBase ? path.basename(primaryBase, path.extname(primaryBase)) : '';
      if (
        (primaryBase && (primaryBase === targetId || primaryBase === strippedUp))
        || (primaryStem && (primaryStem === targetId || primaryStem === strippedUp))
      ) {
        return true;
      }
    }
    return false;
  }

  function serializePublicItem(item, prismActiveId = '') {
    if (!item) return null;
    const isPrismActive = matchesPrismWallpaperId(item, prismActiveId);
    return {
      id: item.id,
      title: item.title,
      kind: item.kind,
      source: item.source,
      workshopId: item.workshopId || '',
      tags: item.tags || [],
      schemeColor: item.schemeColor || '#669DF6',
      fileSize: item.fileSize || 0,
      slideCount: item.slideCount || 0,
      slideIntervalSec: item.slideIntervalSec || 0,
      hasPreview: Boolean(item.hasPreview),
      updatedAt: item.updatedAt || 0,
      isPrismActive,
    };
  }

  function resolvePrismActiveItem(prismInfo, mapRef = itemMap, listRef = cachedItems) {
    const targetId = String(prismInfo?.activeWallpaperId || '').trim();
    if (!targetId) return null;
    if (mapRef.has(targetId)) return mapRef.get(targetId);
    const strippedWs = targetId.replace(/^(?:ws-|workshop:)/i, '');
    if (mapRef.has(`ws-${strippedWs}`)) return mapRef.get(`ws-${strippedWs}`);
    return listRef.find((it) => matchesPrismWallpaperId(it, targetId)) || null;
  }

  function scan({ customFolders = [], force = false } = {}) {
    const prismInfo = discoverPrismStatus({ explicitDataDir: explicitPrismDataDir, homeDir });
    const mergedFolders = [...new Set([...customFolders, ...(prismInfo.customFolders || [])])];
    const foldersSig = mergedFolders.join('|');
    const now = Date.now();
    if (!force && lastScanAt > 0 && (now - lastScanAt) < 15_000 && foldersSig === lastFoldersSig) {
      lastPrismInfo = prismInfo;
      return { items: cachedItems, steam: lastSteamInfo, prism: prismInfo };
    }

    const steam = discoverSteamWallpaperDirs({ explicitSteamRoots, homeDir });
    const nextItems = [];
    const nextMap = new Map();
    const addItem = (it) => {
      if (!it || !it.id || nextMap.has(it.id)) return;
      nextMap.set(it.id, it);
      nextItems.push(it);
    };

    // 1. Prism 上传目录（保证 Prism 当前自定义上传壁纸也能一键同步）
    if (prismInfo.uploadDir) {
      for (const it of scanCustomFolderItems(prismInfo.uploadDir, { source: 'prism', maxItems: 300 })) {
        addItem(it);
      }
    }

    // 2. Steam 创意工坊 431960
    for (const wsDir of steam.workshopDirs) {
      let entries;
      try { entries = fs.readdirSync(wsDir, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const projDir = path.join(wsDir, ent.name);
        const it = inspectWeProjectDir(projDir, { idPrefix: 'ws', folderId: ent.name, source: 'workshop' });
        if (it) addItem(it);
        if (nextItems.length >= 2500) break;
      }
    }

    // 3. Wallpaper Engine 默认与自建工程
    for (const pd of steam.projectDirs) {
      let entries;
      try { entries = fs.readdirSync(pd.dir, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const projDir = path.join(pd.dir, ent.name);
        const it = inspectWeProjectDir(projDir, { idPrefix: pd.source, folderId: ent.name, source: pd.source });
        if (it) addItem(it);
        if (nextItems.length >= 2800) break;
      }
    }

    // 4. 用户自定义本地目录与 Prism 自定义目录
    for (const folder of mergedFolders) {
      const check = validateCustomWallpaperFolder(folder, { disallowDirs: [stateDir] });
      if (!check.ok) continue;
      for (const it of scanCustomFolderItems(check.path, { source: 'local', maxItems: 400 })) {
        addItem(it);
        if (nextItems.length >= 3000) break;
      }
    }

    nextItems.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    cachedItems = nextItems;
    itemMap = nextMap;
    lastScanAt = now;
    lastSteamInfo = steam;
    lastPrismInfo = prismInfo;
    lastFoldersSig = foldersSig;
    return { items: cachedItems, steam, prism: prismInfo };
  }

  function getItemById(id, { customFolders = [] } = {}) {
    const cleanId = String(id || '').trim();
    if (!cleanId) return null;
    if (!lastScanAt) {
      scan({ customFolders });
    } else if (!itemMap.has(cleanId)) {
      scan({ customFolders, force: false });
      if (!itemMap.has(cleanId) && customFolders.length > 0) {
        const prismInfo = discoverPrismStatus({ explicitDataDir: explicitPrismDataDir, homeDir });
        const nextSig = [...new Set([...customFolders, ...(prismInfo.customFolders || [])])].join('|');
        if (nextSig !== lastFoldersSig) scan({ customFolders, force: true });
      }
    }
    return itemMap.get(cleanId) || null;
  }

  function resolveMediaTarget(item, { slot = 'primary', slideIndex = 0 } = {}) {
    if (!item || !item._fs) return null;
    if (slot === 'preview') {
      if (item._fs.previewAbs && fs.existsSync(item._fs.previewAbs)) {
        const ext = path.extname(item._fs.previewAbs).toLowerCase();
        return { filePath: item._fs.previewAbs, mime: IMAGE_EXT_MIMES[ext] || 'image/jpeg', mediaKind: 'image' };
      }
      if (item.kind === 'scene') {
        const resolved = resolveScenePrimaryMedia(item, cacheDir);
        if (resolved && resolved.mediaKind === 'image') return resolved;
      }
      return null;
    }

    if (slot === 'slide' || item.kind === 'slideshow') {
      const list = item._fs.slidesAbs || [];
      if (!list.length) return null;
      const idx = ((Number(slideIndex) || 0) % list.length + list.length) % list.length;
      const fp = list[idx];
      const ext = path.extname(fp).toLowerCase();
      return { filePath: fp, mime: IMAGE_EXT_MIMES[ext] || 'image/jpeg', mediaKind: 'image', slideIndex: idx, slideCount: list.length };
    }

    if (item.kind === 'image') {
      const fp = item._fs.primaryAbs;
      if (!fp || !fs.existsSync(fp)) return null;
      const ext = path.extname(fp).toLowerCase();
      return { filePath: fp, mime: IMAGE_EXT_MIMES[ext] || 'image/jpeg', mediaKind: 'image' };
    }

    if (item.kind === 'video') {
      const fp = item._fs.primaryAbs;
      if (!fp || !fs.existsSync(fp)) return null;
      const ext = path.extname(fp).toLowerCase();
      return { filePath: fp, mime: VIDEO_EXT_MIMES[ext] || 'video/mp4', mediaKind: 'video' };
    }

    if (item.kind === 'scene') {
      return resolveScenePrimaryMedia(item, cacheDir);
    }

    return null;
  }

  return {
    cacheDir,
    scan,
    getItemById,
    resolvePrismActiveItem,
    serializePublicItem,
    resolveMediaTarget,
  };
}
