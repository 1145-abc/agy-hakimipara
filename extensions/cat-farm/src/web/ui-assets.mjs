/**
 * 猫猫农场 2.5D 手绘贴图资源加载器 (src/web/ui-assets.mjs)
 * 负责读取 assets/farm-ui/*.webp，供独立 Web UI HTTP 服务与控制台扩展 uiAssets 动作分发。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FARM_UI_ASSETS_DIR = path.resolve(__dirname, '../../assets/farm-ui');
const SAFE_WEBP_NAME_RE = /^[a-z0-9-]+\.webp$/;

let cachedMap = null;
const cachedBuffers = new Map();

/**
 * 读取单个安全白名单 WebP 贴图二进制缓冲。
 * @param {string} fileName
 * @returns {Buffer|null}
 */
export function getFarmUiAssetBuffer(fileName) {
  const clean = String(fileName || '').trim().toLowerCase();
  if (!SAFE_WEBP_NAME_RE.test(clean)) return null;
  if (cachedBuffers.has(clean)) return cachedBuffers.get(clean);
  const fullPath = path.join(FARM_UI_ASSETS_DIR, clean);
  if (!fs.existsSync(fullPath)) return null;
  const buf = fs.readFileSync(fullPath);
  cachedBuffers.set(clean, buf);
  return buf;
}

/**
 * 返回所有 2.5D 手绘贴图的 data URL 映射（键为去后缀文件名）。
 * @param {{ refresh?: boolean }} [opts]
 * @returns {Record<string, string>}
 */
export function getFarmUiAssetsMap({ refresh = false } = {}) {
  if (cachedMap && !refresh) return cachedMap;
  const out = {};
  if (!fs.existsSync(FARM_UI_ASSETS_DIR)) {
    cachedMap = out;
    return out;
  }
  for (const ent of fs.readdirSync(FARM_UI_ASSETS_DIR, { withFileTypes: true })) {
    if (!ent.isFile() || !SAFE_WEBP_NAME_RE.test(ent.name)) continue;
    const buf = getFarmUiAssetBuffer(ent.name);
    if (!buf) continue;
    const key = ent.name.slice(0, -5);
    out[key] = `data:image/webp;base64,${buf.toString('base64')}`;
  }
  cachedMap = out;
  return out;
}

export { FARM_UI_ASSETS_DIR };
