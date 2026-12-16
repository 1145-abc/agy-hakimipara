/**
 * 本地 SVG -> PNG 光栅化渲染器 (src/render/png-renderer.mjs)
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { readSystemMood } from '../companion-bridge.mjs';
import { buildFarmPosterSvg } from './poster-svg.mjs';

const require = createRequire(import.meta.url);
let cachedResvgClass;

/**
 * 延迟加载 @resvg/resvg-js，保证无 node_modules 的 MOD 商店安装包也能通过导入检查并降级工作。
 */
export function loadResvgClass() {
  if (cachedResvgClass !== undefined) return cachedResvgClass;
  try {
    const mod = require('@resvg/resvg-js');
    cachedResvgClass = typeof mod?.Resvg === 'function' ? mod.Resvg : null;
  } catch {
    cachedResvgClass = null;
  }
  return cachedResvgClass;
}

export function isResvgAvailable() {
  return Boolean(loadResvgClass());
}

const CANDIDATE_FONT_FILES = [
  { path: 'C:\\Windows\\Fonts\\simhei.ttf', family: 'SimHei' },
  { path: 'C:\\Windows\\Fonts\\msyhbd.ttc', family: 'Microsoft YaHei' },
  { path: 'C:\\Windows\\Fonts\\msyh.ttc', family: 'Microsoft YaHei' },
  { path: 'C:\\Windows\\Fonts\\Dengb.ttf', family: 'DengXian' },
  { path: '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc', family: 'Noto Sans CJK SC' },
  { path: '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', family: 'Noto Sans CJK SC' },
  { path: '/System/Library/Fonts/PingFang.ttc', family: 'PingFang SC' },
];

let cachedFontSpec = null;

export function detectCjkFontSpec() {
  if (cachedFontSpec) return cachedFontSpec;
  for (const item of CANDIDATE_FONT_FILES) {
    try {
      if (fs.existsSync(item.path)) {
        cachedFontSpec = { fontFiles: [item.path], family: item.family, loadSystemFonts: false };
        return cachedFontSpec;
      }
    } catch {}
  }
  cachedFontSpec = { fontFiles: [], family: 'sans-serif', loadSystemFonts: true };
  return cachedFontSpec;
}

export function renderFarmPosterPng(state, config = {}, nowMs = Date.now(), { saveToDir = '', systemMood = null, allowSvgFallback = false } = {}) {
  const fontSpec = detectCjkFontSpec();
  const moodSnap = systemMood || readSystemMood({ nowMs });
  const svg = buildFarmPosterSvg(state, config, nowMs, fontSpec.family, moodSnap);
  const Resvg = loadResvgClass();
  if (!Resvg) {
    if (allowSvgFallback) {
      return {
        pngBuffer: null,
        svg,
        savedPath: '',
        width: 960,
        height: 760,
        fallbackSvg: true,
      };
    }
    const err = new Error('本地 PNG 渲染依赖 @resvg/resvg-js 未安装，请在插件目录执行 npm install 后重试');
    err.code = 'RESVG_MISSING';
    throw err;
  }

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: 960 },
    font: {
      fontFiles: fontSpec.fontFiles,
      loadSystemFonts: fontSpec.loadSystemFonts,
      defaultFontFamily: fontSpec.family,
    },
  });
  const pngBuffer = resvg.render().asPng();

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
  };
}
