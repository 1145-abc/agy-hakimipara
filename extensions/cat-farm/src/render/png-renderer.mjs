/**
 * 本地 SVG -> PNG 光栅化渲染器 (src/render/png-renderer.mjs)
 * 优先使用本地 @resvg/resvg-js 原生绑定，缺失时自动回退至插件内置跨平台 @resvg/resvg-wasm。
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSystemMood } from '../companion-bridge.mjs';
import { Resvg as WasmResvg, initWasmSync } from '../vendor/resvg-wasm/index.mjs';
import { buildFarmPosterSvg } from './poster-svg.mjs';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BUNDLED_WASM_PATH = path.resolve(__dirname, '..', 'vendor', 'resvg-wasm', 'index_bg.wasm');

let cachedNativeResvgClass;
let cachedWasmReady;

function tryLoadNativeResvgClass() {
  if (cachedNativeResvgClass !== undefined) return cachedNativeResvgClass;
  try {
    const mod = require('@resvg/resvg-js');
    cachedNativeResvgClass = typeof mod?.Resvg === 'function' ? mod.Resvg : null;
  } catch {
    cachedNativeResvgClass = null;
  }
  return cachedNativeResvgClass;
}

function tryLoadWasmResvgClass() {
  if (cachedWasmReady === false) return null;
  if (cachedWasmReady === true) return WasmResvg;
  try {
    if (!fs.existsSync(BUNDLED_WASM_PATH)) {
      cachedWasmReady = false;
      return null;
    }
    const wasmBytes = fs.readFileSync(BUNDLED_WASM_PATH);
    initWasmSync(wasmBytes);
    cachedWasmReady = true;
    return WasmResvg;
  } catch {
    cachedWasmReady = false;
    return null;
  }
}

export function loadResvgBackend({ preferBackend = 'auto' } = {}) {
  if (preferBackend === 'wasm') {
    const WasmCls = tryLoadWasmResvgClass();
    if (WasmCls) return { mode: 'wasm', ResvgClass: WasmCls };
    return { mode: 'none', ResvgClass: null };
  }
  if (preferBackend === 'native') {
    const NativeCls = tryLoadNativeResvgClass();
    if (NativeCls) return { mode: 'native', ResvgClass: NativeCls };
    return { mode: 'none', ResvgClass: null };
  }
  const NativeCls = tryLoadNativeResvgClass();
  if (NativeCls) return { mode: 'native', ResvgClass: NativeCls };
  const WasmCls = tryLoadWasmResvgClass();
  if (WasmCls) return { mode: 'wasm', ResvgClass: WasmCls };
  return { mode: 'none', ResvgClass: null };
}

export function getResvgBackendMode() {
  if (tryLoadNativeResvgClass()) return 'native';
  if (fs.existsSync(BUNDLED_WASM_PATH) && cachedWasmReady !== false) return 'wasm';
  return 'none';
}

export function loadResvgClass({ preferBackend = 'auto' } = {}) {
  return loadResvgBackend({ preferBackend }).ResvgClass;
}

export function isResvgAvailable() {
  return getResvgBackendMode() !== 'none';
}

const CANDIDATE_FONT_FILES = [
  { path: 'C:\\Windows\\Fonts\\simhei.ttf', family: 'SimHei' },
  { path: 'C:\\Windows\\Fonts\\msyhbd.ttc', family: 'Microsoft YaHei' },
  { path: 'C:\\Windows\\Fonts\\msyh.ttc', family: 'Microsoft YaHei' },
  { path: 'C:\\Windows\\Fonts\\Dengb.ttf', family: 'DengXian' },
  { path: '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc', family: 'Noto Sans CJK SC' },
  { path: '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', family: 'Noto Sans CJK SC' },
  { path: '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc', family: 'Noto Sans CJK SC' },
  { path: '/usr/share/fonts/wqy-zenhei/wqy-zenhei.ttc', family: 'WenQuanYi Zen Hei' },
  { path: '/System/Library/Fonts/PingFang.ttc', family: 'PingFang SC' },
];

let cachedFontSpec = null;
let cachedFontBuffers = null;

export function detectCjkFontSpec() {
  if (cachedFontSpec) return cachedFontSpec;
  let matchedPath = '';
  let family = 'sans-serif';
  let loadSystemFonts = true;

  for (const item of CANDIDATE_FONT_FILES) {
    try {
      if (fs.existsSync(item.path)) {
        matchedPath = item.path;
        family = item.family;
        loadSystemFonts = false;
        break;
      }
    } catch {}
  }

  const getFontBuffers = () => {
    if (cachedFontBuffers !== null) return cachedFontBuffers;
    if (!matchedPath) {
      cachedFontBuffers = [];
      return cachedFontBuffers;
    }
    try {
      const raw = fs.readFileSync(matchedPath);
      cachedFontBuffers = [new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)];
    } catch {
      cachedFontBuffers = [];
    }
    return cachedFontBuffers;
  };

  cachedFontSpec = {
    fontFiles: matchedPath ? [matchedPath] : [],
    family,
    loadSystemFonts,
    getFontBuffers,
  };
  return cachedFontSpec;
}

export function renderFarmPosterPng(state, config = {}, nowMs = Date.now(), {
  saveToDir = '',
  systemMood = null,
  allowSvgFallback = false,
  preferBackend = 'auto',
} = {}) {
  const fontSpec = detectCjkFontSpec();
  const moodSnap = systemMood || readSystemMood({ nowMs });
  const svg = buildFarmPosterSvg(state, config, nowMs, fontSpec.family, moodSnap);
  const backend = loadResvgBackend({ preferBackend });
  if (!backend.ResvgClass) {
    if (allowSvgFallback) {
      return {
        pngBuffer: null,
        svg,
        savedPath: '',
        width: 960,
        height: 760,
        fallbackSvg: true,
        backend: 'none',
      };
    }
    const err = new Error('本地 PNG 渲染引擎不可用（@resvg/resvg-js 与内置 WASM 均未加载）');
    err.code = 'RESVG_MISSING';
    throw err;
  }

  const fontOpts = backend.mode === 'wasm'
    ? {
        fontBuffers: fontSpec.getFontBuffers(),
        loadSystemFonts: false,
        defaultFontFamily: fontSpec.family,
      }
    : {
        fontFiles: fontSpec.fontFiles,
        loadSystemFonts: fontSpec.loadSystemFonts,
        defaultFontFamily: fontSpec.family,
      };

  const resvg = new backend.ResvgClass(svg, {
    fitTo: { mode: 'width', value: 960 },
    font: fontOpts,
  });
  const renderedPng = resvg.render().asPng();
  const pngBuffer = Buffer.isBuffer(renderedPng) ? renderedPng : Buffer.from(renderedPng);

  let savedPath = '';
  if (saveToDir) {
    fs.mkdirSync(saveToDir, { recursive: true });
    savedPath = path.join(saveToDir, 'latest.png');
    const tmpPath = path.join(saveToDir, `.latest_${process.pid}_${Date.now()}.tmp`);
    fs.writeFileSync(tmpPath, pngBuffer);
    fs.renameSync(tmpPath, savedPath);

    const archivePath = path.join(saveToDir, `farm_${nowMs}.png`);
    fs.writeFileSync(archivePath, pngBuffer);
    try {
      const archives = fs.readdirSync(saveToDir)
        .filter((f) => /^farm_\d+\.png$/.test(f))
        .sort();
      while (archives.length > 10) {
        const oldest = archives.shift();
        if (oldest) fs.rmSync(path.join(saveToDir, oldest), { force: true });
      }
    } catch {}
  }

  return {
    pngBuffer,
    svg,
    savedPath,
    width: 960,
    height: 760,
    fallbackSvg: false,
    backend: backend.mode,
  };
}
