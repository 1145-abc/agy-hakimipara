/**
 * 纯 Node 零依赖 Wallpaper Engine 2D Scene 多图层 RGBA 画家算法合成器 (src/wallpaper/scene-compositor.js)
 *
 * 根治 Issue #55：当 scene.pkg 包含多图层（如纯色底/天空底图 + 中景建筑/云层 + 半透明前景人物立绘）时，
 * 旧逻辑仅能挑选单张 .tex 纹理落盘，导致画面缺失人物或仅剩局部碎片。
 * 本模块基于 scene.json 的图层栈、正交投影坐标系、缩放/偏移/透明度/染色及混合模式（normal/translucent/additive），
 * 在纯 JS 中完成 PNG + TEX(RGBA8888/DXT1/DXT3/DXT5) 解码与底到顶 Alpha 合成。
 */

import zlib from 'node:zlib';
import { decodeJpegToRgba } from './jpeg-decoder.js';

export { decodeJpegToRgba };

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * 纯 JS 解码标准无隔行 PNG（支持 8/16-bit Grayscale、RGB、Indexed PLTE+tRNS、Gray+Alpha、RGBA）为紧密 RGBA Buffer。
 * 若格式不受支持或数据损坏，返回 null 以便上层安全降级。
 */
export function decodePngToRgba(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) return null;
  for (let i = 0; i < 8; i += 1) {
    if (buf[i] !== PNG_SIG[i]) return null;
  }

  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  const compression = buf[26];
  const filterMethod = buf[27];
  const interlace = buf[28];

  if (width <= 0 || height <= 0 || width > 8192 || height > 8192) return null;
  if (compression !== 0 || filterMethod !== 0 || interlace !== 0) return null;
  if (bitDepth !== 8 && bitDepth !== 16) return null;
  if (colorType === 3 && bitDepth !== 8) return null;

  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  if (!channels) return null;

  const bytesPerSample = bitDepth === 16 ? 2 : 1;
  const bpp = channels * bytesPerSample;
  const stride = width * bpp;
  const expectedRaw = (stride + 1) * height;
  if (expectedRaw > 160 * 1024 * 1024) return null;

  let plte = null;
  let trns = null;
  const idatParts = [];
  let off = 8;
  while (off + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(off);
    const chunkType = buf.subarray(off + 4, off + 8).toString('ascii');
    const dataStart = off + 8;
    const dataEnd = dataStart + chunkLen;
    if (dataEnd + 4 > buf.length) break;
    if (chunkType === 'PLTE') {
      plte = buf.subarray(dataStart, dataEnd);
    } else if (chunkType === 'tRNS') {
      trns = buf.subarray(dataStart, dataEnd);
    } else if (chunkType === 'IDAT') {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (chunkType === 'IEND') {
      break;
    }
    off = dataEnd + 4;
  }

  if (!idatParts.length) return null;
  if (colorType === 3 && (!plte || plte.length < 3)) return null;

  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatParts));
  } catch {
    return null;
  }
  if (!raw || raw.length < expectedRaw) return null;

  const out = Buffer.allocUnsafe(width * height * 4);
  let prevRow = new Uint8Array(stride);
  let curRow = new Uint8Array(stride);

  const trnsGray = (colorType === 0 && trns && trns.length >= 2)
    ? (bitDepth === 16 ? trns.readUInt16BE(0) : (trns.readUInt16BE(0) & 0xff))
    : -1;
  const trnsRgb = (colorType === 2 && trns && trns.length >= 6)
    ? [
      bitDepth === 16 ? trns.readUInt16BE(0) : (trns.readUInt16BE(0) & 0xff),
      bitDepth === 16 ? trns.readUInt16BE(2) : (trns.readUInt16BE(2) & 0xff),
      bitDepth === 16 ? trns.readUInt16BE(4) : (trns.readUInt16BE(4) & 0xff),
    ]
    : null;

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
        curRow[i] = (raw[srcStart + i] + paeth(left, up, upLeft)) & 0xff;
      }
    } else {
      return null;
    }

    const dstRowOff = y * width * 4;
    if (colorType === 6 && bitDepth === 8) {
      out.set(curRow, dstRowOff);
    } else if (colorType === 2 && bitDepth === 8) {
      for (let x = 0; x < width; x += 1) {
        const s = x * 3;
        const d = dstRowOff + x * 4;
        const r = curRow[s];
        const g = curRow[s + 1];
        const b = curRow[s + 2];
        out[d] = r;
        out[d + 1] = g;
        out[d + 2] = b;
        out[d + 3] = (trnsRgb && r === trnsRgb[0] && g === trnsRgb[1] && b === trnsRgb[2]) ? 0 : 255;
      }
    } else if (colorType === 4 && bitDepth === 8) {
      for (let x = 0; x < width; x += 1) {
        const g = curRow[x * 2];
        const a = curRow[x * 2 + 1];
        const d = dstRowOff + x * 4;
        out[d] = g;
        out[d + 1] = g;
        out[d + 2] = g;
        out[d + 3] = a;
      }
    } else if (colorType === 0 && bitDepth === 8) {
      for (let x = 0; x < width; x += 1) {
        const g = curRow[x];
        const d = dstRowOff + x * 4;
        out[d] = g;
        out[d + 1] = g;
        out[d + 2] = g;
        out[d + 3] = (trnsGray >= 0 && g === trnsGray) ? 0 : 255;
      }
    } else if (colorType === 3) {
      const palCount = Math.floor(plte.length / 3);
      for (let x = 0; x < width; x += 1) {
        const idx = curRow[x];
        const d = dstRowOff + x * 4;
        if (idx < palCount) {
          out[d] = plte[idx * 3];
          out[d + 1] = plte[idx * 3 + 1];
          out[d + 2] = plte[idx * 3 + 2];
          out[d + 3] = (trns && idx < trns.length) ? trns[idx] : 255;
        } else {
          out[d] = 0;
          out[d + 1] = 0;
          out[d + 2] = 0;
          out[d + 3] = 0;
        }
      }
    } else if (bitDepth === 16) {
      // 16-bit big-endian 采样高字节降采样至 8-bit
      for (let x = 0; x < width; x += 1) {
        const s = x * bpp;
        const d = dstRowOff + x * 4;
        if (colorType === 6) {
          out[d] = curRow[s];
          out[d + 1] = curRow[s + 2];
          out[d + 2] = curRow[s + 4];
          out[d + 3] = curRow[s + 6];
        } else if (colorType === 2) {
          const r16 = (curRow[s] << 8) | curRow[s + 1];
          const g16 = (curRow[s + 2] << 8) | curRow[s + 3];
          const b16 = (curRow[s + 4] << 8) | curRow[s + 5];
          out[d] = curRow[s];
          out[d + 1] = curRow[s + 2];
          out[d + 2] = curRow[s + 4];
          out[d + 3] = (trnsRgb && r16 === trnsRgb[0] && g16 === trnsRgb[1] && b16 === trnsRgb[2]) ? 0 : 255;
        } else if (colorType === 4) {
          out[d] = curRow[s];
          out[d + 1] = curRow[s];
          out[d + 2] = curRow[s];
          out[d + 3] = curRow[s + 2];
        } else {
          const g16 = (curRow[s] << 8) | curRow[s + 1];
          out[d] = curRow[s];
          out[d + 1] = curRow[s];
          out[d + 2] = curRow[s];
          out[d + 3] = (trnsGray >= 0 && g16 === trnsGray) ? 0 : 255;
        }
      }
    }

    const tmp = prevRow;
    prevRow = curRow;
    curRow = tmp;
  }

  return { width, height, rgba: out };
}

function parseVecFloats(raw, defaults) {
  if (raw && typeof raw === 'object' && 'value' in raw) {
    return parseVecFloats(raw.value, defaults);
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return defaults.map((_, idx) => (idx === 0 ? raw : defaults[idx]));
  }
  if (typeof raw !== 'string') return defaults.slice();
  const parts = raw.trim().split(/[\s,]+/).map(Number);
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return defaults.slice();
  return defaults.map((d, i) => (i < parts.length ? parts[i] : d));
}

function parseScalarNumber(raw, fallback) {
  if (raw && typeof raw === 'object' && 'value' in raw) {
    return parseScalarNumber(raw.value, fallback);
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function parseColorTriplet01(raw, fallback = [1, 1, 1]) {
  const v = parseVecFloats(raw, fallback);
  const isByteScale = v.some((x) => x > 1.001);
  return [
    Math.max(0, Math.min(1, isByteScale ? v[0] / 255 : v[0])),
    Math.max(0, Math.min(1, isByteScale ? v[1] / 255 : v[1])),
    Math.max(0, Math.min(1, isByteScale ? v[2] / 255 : v[2])),
  ];
}

function normalizePkgPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

function parseJsonEntry(ent) {
  if (!ent) return null;
  try {
    const raw = ent.slice().toString('utf8').replace(/^\uFEFF/, '').replace(/,\s*([}\]])/g, '$1').trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function blendSolidRect(canvas, canvasW, canvasH, rect, color01, alpha, blending = 'normal') {
  const a = Math.max(0, Math.min(1, alpha));
  if (a <= 0.002) return;
  const x0 = Math.max(0, Math.round(rect.left));
  const y0 = Math.max(0, Math.round(rect.top));
  const x1 = Math.min(canvasW, Math.round(rect.left + rect.width));
  const y1 = Math.min(canvasH, Math.round(rect.top + rect.height));
  if (x1 <= x0 || y1 <= y0) return;

  const sr = Math.round(color01[0] * 255);
  const sg = Math.round(color01[1] * 255);
  const sb = Math.round(color01[2] * 255);
  const isAdd = blending === 'additive';

  for (let y = y0; y < y1; y += 1) {
    let idx = (y * canvasW + x0) * 4;
    for (let x = x0; x < x1; x += 1) {
      if (isAdd) {
        canvas[idx] = Math.min(255, canvas[idx] + Math.round(sr * a));
        canvas[idx + 1] = Math.min(255, canvas[idx + 1] + Math.round(sg * a));
        canvas[idx + 2] = Math.min(255, canvas[idx + 2] + Math.round(sb * a));
      } else if (a >= 0.999) {
        canvas[idx] = sr;
        canvas[idx + 1] = sg;
        canvas[idx + 2] = sb;
        canvas[idx + 3] = 255;
      } else {
        const inv = 1 - a;
        canvas[idx] = Math.round(sr * a + canvas[idx] * inv);
        canvas[idx + 1] = Math.round(sg * a + canvas[idx + 1] * inv);
        canvas[idx + 2] = Math.round(sb * a + canvas[idx + 2] * inv);
        canvas[idx + 3] = 255;
      }
      idx += 4;
    }
  }
}

function resolveAlignmentPivot(alignment) {
  const a = String(alignment || 'center').trim().toLowerCase().replace(/[\s_-]+/g, '');
  let px = 0.5;
  let py = 0.5;
  if (a.includes('left')) px = 0;
  else if (a.includes('right')) px = 1;
  if (a.includes('top')) py = 0;
  else if (a.includes('bottom')) py = 1;
  return [px, py];
}

function resolveBooleanProp(raw, wireProps) {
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
    if ('value' in raw) return resolveBooleanProp(raw.value, wireProps);
  }
  return true;
}

function blendPixel(canvas, dstIdx, sr, sg, sb, effA, isAdd) {
  if (isAdd) {
    canvas[dstIdx] = Math.min(255, canvas[dstIdx] + Math.round(sr * effA));
    canvas[dstIdx + 1] = Math.min(255, canvas[dstIdx + 1] + Math.round(sg * effA));
    canvas[dstIdx + 2] = Math.min(255, canvas[dstIdx + 2] + Math.round(sb * effA));
  } else if (effA >= 0.999) {
    canvas[dstIdx] = sr;
    canvas[dstIdx + 1] = sg;
    canvas[dstIdx + 2] = sb;
    canvas[dstIdx + 3] = 255;
  } else {
    const inv = 1 - effA;
    canvas[dstIdx] = Math.round(sr * effA + canvas[dstIdx] * inv);
    canvas[dstIdx + 1] = Math.round(sg * effA + canvas[dstIdx + 1] * inv);
    canvas[dstIdx + 2] = Math.round(sb * effA + canvas[dstIdx + 2] * inv);
    canvas[dstIdx + 3] = 255;
  }
}

function blitLayerRgba(canvas, canvasW, canvasH, src, rect, {
  alpha = 1,
  tint = [1, 1, 1],
  blending = 'translucent',
  flipX = false,
  flipY = false,
  angle = 0,
  pivotCenterX = null,
  pivotCenterY = null,
  pivotX = 0.5,
  pivotY = 0.5,
} = {}) {
  const layerAlpha = Math.max(0, Math.min(1, alpha));
  if (layerAlpha <= 0.002 || rect.width < 0.5 || rect.height < 0.5) return;

  const srcRgba = src.rgba;
  const srcW = src.width;
  const srcH = src.height;
  const invW = srcW / rect.width;
  const invH = srcH / rect.height;
  const tr = tint[0];
  const tg = tint[1];
  const tb = tint[2];
  const hasTint = tr < 0.999 || tg < 0.999 || tb < 0.999;
  const isAdd = blending === 'additive';
  const isOpaquePass = blending === 'opaque';

  if (Math.abs(angle) >= 1e-4) {
    const cx = pivotCenterX !== null ? pivotCenterX : (rect.left + rect.width * pivotX);
    const cy = pivotCenterY !== null ? pivotCenterY : (rect.top + rect.height * pivotY);
    const minLx = -rect.width * pivotX;
    const maxLx = rect.width * (1 - pivotX);
    // Wallpaper Engine Y-up: top of layer sits at +dh*pivotY, bottom at -dh*(1-pivotY)
    const maxLy = rect.height * pivotY;
    const minLy = -rect.height * (1 - pivotY);
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    let minSx = Infinity;
    let maxSx = -Infinity;
    let minSy = Infinity;
    let maxSy = -Infinity;
    for (const [lx, ly] of [[minLx, minLy], [maxLx, minLy], [maxLx, maxLy], [minLx, maxLy]]) {
      const rx = lx * cosA - ly * sinA;
      const ry = lx * sinA + ly * cosA;
      const sx = cx + rx;
      const sy = cy - ry;
      if (sx < minSx) minSx = sx;
      if (sx > maxSx) maxSx = sx;
      if (sy < minSy) minSy = sy;
      if (sy > maxSy) maxSy = sy;
    }
    const x0 = Math.max(0, Math.floor(minSx));
    const y0 = Math.max(0, Math.floor(minSy));
    const x1 = Math.min(canvasW, Math.ceil(maxSx));
    const y1 = Math.min(canvasH, Math.ceil(maxSy));
    if (x1 <= x0 || y1 <= y0) return;

    const pivotOffX = rect.width * pivotX;
    const pivotOffY = rect.height * pivotY;

    for (let y = y0; y < y1; y += 1) {
      const dyWe = cy - (y + 0.5);
      let dstIdx = (y * canvasW + x0) * 4;
      for (let x = x0; x < x1; x += 1) {
        const dxWe = (x + 0.5) - cx;
        // 逆旋转 (-angle) 回到图层局部坐标
        const lx = dxWe * cosA + dyWe * sinA;
        const ly = -dxWe * sinA + dyWe * cosA;
        const uDst = lx + pivotOffX;
        const vDst = pivotOffY - ly;
        if (uDst < 0 || uDst >= rect.width || vDst < 0 || vDst >= rect.height) {
          dstIdx += 4;
          continue;
        }
        let u = uDst * invW - 0.5;
        let v = vDst * invH - 0.5;
        if (flipX) u = (srcW - 1) - u;
        if (flipY) v = (srcH - 1) - v;
        if (u < 0) u = 0;
        else if (u > srcW - 1) u = srcW - 1;
        if (v < 0) v = 0;
        else if (v > srcH - 1) v = srcH - 1;

        const ix0 = u | 0;
        const iy0 = v | 0;
        const ix1 = ix0 + 1 < srcW ? ix0 + 1 : ix0;
        const iy1 = iy0 + 1 < srcH ? iy0 + 1 : iy0;
        const fx = u - ix0;
        const fy = v - iy0;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;

        const i00 = (iy0 * srcW + ix0) * 4;
        const i10 = (iy0 * srcW + ix1) * 4;
        const i01 = (iy1 * srcW + ix0) * 4;
        const i11 = (iy1 * srcW + ix1) * 4;

        const a00 = isOpaquePass ? 255 : srcRgba[i00 + 3];
        const a10 = isOpaquePass ? 255 : srcRgba[i10 + 3];
        const a01 = isOpaquePass ? 255 : srcRgba[i01 + 3];
        const a11 = isOpaquePass ? 255 : srcRgba[i11 + 3];
        const rawA = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;
        if (rawA < 0.5) {
          dstIdx += 4;
          continue;
        }
        let sr;
        let sg;
        let sb;
        if (isOpaquePass || (a00 === 255 && a10 === 255 && a01 === 255 && a11 === 255)) {
          sr = srcRgba[i00] * w00 + srcRgba[i10] * w10 + srcRgba[i01] * w01 + srcRgba[i11] * w11;
          sg = srcRgba[i00 + 1] * w00 + srcRgba[i10 + 1] * w10 + srcRgba[i01 + 1] * w01 + srcRgba[i11 + 1] * w11;
          sb = srcRgba[i00 + 2] * w00 + srcRgba[i10 + 2] * w10 + srcRgba[i01 + 2] * w01 + srcRgba[i11 + 2] * w11;
        } else {
          // 预乘 Alpha 双线性插值，消除旋转边缘暗边
          const pw00 = w00 * a00;
          const pw10 = w10 * a10;
          const pw01 = w01 * a01;
          const pw11 = w11 * a11;
          const invA = 1 / rawA;
          sr = (srcRgba[i00] * pw00 + srcRgba[i10] * pw10 + srcRgba[i01] * pw01 + srcRgba[i11] * pw11) * invA;
          sg = (srcRgba[i00 + 1] * pw00 + srcRgba[i10 + 1] * pw10 + srcRgba[i01 + 1] * pw01 + srcRgba[i11 + 1] * pw11) * invA;
          sb = (srcRgba[i00 + 2] * pw00 + srcRgba[i10 + 2] * pw10 + srcRgba[i01 + 2] * pw01 + srcRgba[i11 + 2] * pw11) * invA;
        }
        if (hasTint) {
          sr *= tr;
          sg *= tg;
          sb *= tb;
        }
        blendPixel(canvas, dstIdx, Math.round(sr), Math.round(sg), Math.round(sb), (rawA / 255) * layerAlpha, isAdd);
        dstIdx += 4;
      }
    }
    return;
  }

  const x0 = Math.max(0, Math.floor(rect.left));
  const y0 = Math.max(0, Math.floor(rect.top));
  const x1 = Math.min(canvasW, Math.ceil(rect.left + rect.width));
  const y1 = Math.min(canvasH, Math.ceil(rect.top + rect.height));
  if (x1 <= x0 || y1 <= y0) return;

  for (let y = y0; y < y1; y += 1) {
    let sy = Math.floor((y + 0.5 - rect.top) * invH);
    if (sy < 0) sy = 0;
    else if (sy >= srcH) sy = srcH - 1;
    if (flipY) sy = srcH - 1 - sy;
    const srcRowBase = sy * srcW * 4;
    let dstIdx = (y * canvasW + x0) * 4;

    for (let x = x0; x < x1; x += 1) {
      let sx = Math.floor((x + 0.5 - rect.left) * invW);
      if (sx < 0) sx = 0;
      else if (sx >= srcW) sx = srcW - 1;
      if (flipX) sx = srcW - 1 - sx;

      const sIdx = srcRowBase + sx * 4;
      const rawA = isOpaquePass ? 255 : srcRgba[sIdx + 3];
      if (rawA === 0) {
        dstIdx += 4;
        continue;
      }

      const sr = hasTint ? Math.round(srcRgba[sIdx] * tr) : srcRgba[sIdx];
      const sg = hasTint ? Math.round(srcRgba[sIdx + 1] * tg) : srcRgba[sIdx + 1];
      const sb = hasTint ? Math.round(srcRgba[sIdx + 2] * tb) : srcRgba[sIdx + 2];
      blendPixel(canvas, dstIdx, sr, sg, sb, (rawA / 255) * layerAlpha, isAdd);
      dstIdx += 4;
    }
  }
}

/**
 * 尝试对 scene.pkg 的多图层场景进行底到顶 RGBA 合成。
 * 返回：
 * - `{ kind: 'video', buffer, mime: 'video/mp4', ext: '.mp4' }` 若包内某可见主图层是视频纹理；
 * - `{ kind: 'composited', pngBuffer, width, height, layerCount }` 若成功合成多图层（或无预览图时的单前景+纯色底）；
 * - `null` 若非多图层 scene、缺少 scene.json、仅单张图片、或关键底图依赖未解码的 JPEG/WebP（交回上层单图/预览图逻辑）。
 */
export function compositeScenePkgEntries(entries, {
  decodeTexBuffer,
  encodeRgbaToPng,
  isLikelyMaskOrHelperPath,
  hasPreviewFallback = false,
  maxCanvasDim = 2560,
  wireProps = null,
} = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  if (typeof decodeTexBuffer !== 'function' || typeof encodeRgbaToPng !== 'function') return null;

  const entryMap = new Map();
  for (const ent of entries) {
    entryMap.set(normalizePkgPath(ent.path), ent);
  }
  const sceneEnt = entryMap.get('scene.json');
  if (!sceneEnt) return null;

  const sceneJson = parseJsonEntry(sceneEnt);
  const objects = Array.isArray(sceneJson?.objects) ? sceneJson.objects : [];
  if (objects.length < 2) return null;

  // 建立 id -> object 索引，用于解析父节点可见性与层级变换（位移/缩放/旋转/透明度）
  const objById = new Map();
  for (const obj of objects) {
    if (obj && typeof obj === 'object' && obj.id !== undefined && obj.id !== null) {
      objById.set(obj.id, obj);
    }
  }

  function isObjectVisible(obj) {
    let cur = obj;
    const seen = new Set();
    while (cur && typeof cur === 'object') {
      if (!resolveBooleanProp(cur.visible, wireProps)) return false;
      if (cur.parent === undefined || cur.parent === null || seen.has(cur.parent)) break;
      seen.add(cur.parent);
      cur = objById.get(cur.parent);
    }
    return true;
  }

  function resolveWorldTransform(obj, defaultX, defaultY) {
    const chain = [];
    let cur = obj;
    const seen = new Set();
    while (cur && typeof cur === 'object') {
      chain.push(cur);
      if (cur.parent === undefined || cur.parent === null || seen.has(cur.parent)) break;
      seen.add(cur.parent);
      cur = objById.get(cur.parent);
    }
    chain.reverse(); // 从根节点到目标节点依次合成 2D 仿射变换

    let wx = 0;
    let wy = 0;
    let wsx = 1;
    let wsy = 1;
    let wAngle = 0;

    for (let i = 0; i < chain.length; i += 1) {
      const node = chain[i];
      const isRoot = i === 0;
      const isLeaf = i === chain.length - 1;
      const fallbackX = (isRoot && isLeaf) ? defaultX : 0;
      const fallbackY = (isRoot && isLeaf) ? defaultY : 0;
      const locOrigin = node.origin !== undefined && node.origin !== null
        ? parseVecFloats(node.origin, [fallbackX, fallbackY, 0])
        : [fallbackX, fallbackY, 0];
      const locScale = parseVecFloats(node.scale, [1, 1, 1]);
      const locAngles = parseVecFloats(node.angles, [0, 0, 0]);

      if (isRoot) {
        wx = locOrigin[0];
        wy = locOrigin[1];
      } else {
        const sxOff = locOrigin[0] * wsx;
        const syOff = locOrigin[1] * wsy;
        const cosP = Math.cos(wAngle);
        const sinP = Math.sin(wAngle);
        wx += sxOff * cosP - syOff * sinP;
        wy += sxOff * sinP + syOff * cosP;
      }

      wsx *= (locScale[0] === 0 ? 1 : locScale[0]);
      wsy *= (locScale[1] === 0 ? 1 : locScale[1]);
      wAngle += locAngles[2] || 0;
    }

    // Wallpaper Engine 场景中父节点仅继承空间变换与可见性，不向子节点传播 alpha
    // （作者常将五官/饰品挂载到 alpha=0 的纯色占位符父节点下作为动画锚点）
    const selfAlpha = Math.max(0, Math.min(1, parseScalarNumber(obj.alpha, 1)));

    return {
      x: wx,
      y: wy,
      scaleX: wsx,
      scaleY: wsy,
      angleZ: wAngle,
      alpha: selfAlpha,
    };
  }

  const ortho = sceneJson?.general?.orthogonalprojection;
  const visibleModelCount = objects.filter(
    (o) => o && typeof o === 'object' && isObjectVisible(o) && typeof o.model === 'string' && o.model.trim().length > 0,
  ).length;
  // 3D 透视场景（无 orthogonalprojection 且含可见 3D model 网格）无法用 2D 图层合成还原，直接交由上层回退高清 preview 成品图
  if (!ortho && visibleModelCount > 0) {
    return { kind: 'unsupported_3d', visibleModelCount };
  }

  const texCache = new Map();
  function loadTexRgba(texPath) {
    if (texCache.has(texPath)) return texCache.get(texPath);
    const ent = entryMap.get(texPath);
    if (!ent) {
      texCache.set(texPath, null);
      return null;
    }
    let decoded;
    try {
      decoded = decodeTexBuffer(ent.slice());
    } catch {
      texCache.set(texPath, null);
      return null;
    }
    if (decoded.kind === 'video') {
      texCache.set(texPath, decoded);
      return decoded;
    }
    if (decoded.kind === 'rgba' && decoded.rgba) {
      const res = {
        kind: 'rgba',
        width: decoded.width,
        height: decoded.height,
        rgba: decoded.rgba,
        opaqueRatio: decoded.opaqueRatio,
      };
      texCache.set(texPath, res);
      return res;
    }
    if (decoded.kind === 'encoded' && decoded.ext === '.png' && decoded.buffer) {
      const pngDec = decodePngToRgba(decoded.buffer);
      if (pngDec) {
        const res = {
          kind: 'rgba',
          width: pngDec.width,
          height: pngDec.height,
          rgba: pngDec.rgba,
          opaqueRatio: decoded.opaqueRatio,
        };
        texCache.set(texPath, res);
        return res;
      }
    }
    if (decoded.kind === 'encoded' && (decoded.ext === '.jpg' || decoded.ext === '.jpeg') && decoded.buffer) {
      const jpgDec = decodeJpegToRgba(decoded.buffer);
      if (jpgDec) {
        const res = {
          kind: 'rgba',
          width: jpgDec.width,
          height: jpgDec.height,
          rgba: jpgDec.rgba,
          opaqueRatio: 1,
        };
        texCache.set(texPath, res);
        return res;
      }
    }
    const unsupported = {
      kind: 'unsupported_encoded',
      width: decoded.width || 0,
      height: decoded.height || 0,
      opaqueRatio: decoded.opaqueRatio ?? 1,
    };
    texCache.set(texPath, unsupported);
    return unsupported;
  }

  const drawPlan = [];
  let imageLayerCount = 0;
  let solidLayerCount = 0;
  let largestW = 0;
  let largestH = 0;

  for (const obj of objects) {
    if (!obj || typeof obj !== 'object') continue;
    if (!isObjectVisible(obj)) continue;
    const imgModelRef = typeof obj.image === 'string' ? normalizePkgPath(obj.image) : '';
    if (!imgModelRef) continue;

    const alpha = parseScalarNumber(obj.alpha, 1);
    if (alpha <= 0.002) continue;
    const color01 = parseColorTriplet01(obj.color, [1, 1, 1]);
    const scaleVec = parseVecFloats(obj.scale, [1, 1, 1]);

    if (imgModelRef.includes('solidlayer')) {
      const hasExplicitSolid = obj.color !== undefined || obj.size !== undefined || sceneJson?.general?.clearcolor !== undefined;
      drawPlan.push({
        type: 'solid',
        obj,
        alpha,
        color01,
        scaleVec,
        sizeVec: obj.size !== undefined ? parseVecFloats(obj.size, [0, 0]) : null,
        hasExplicitSolid,
      });
      solidLayerCount += 1;
      continue;
    }

    const modelEnt = entryMap.get(imgModelRef);
    const modelJson = parseJsonEntry(modelEnt);
    if (!modelJson || modelJson.nopadding === true && modelJson.fullscreen === false && !modelJson.material) {
      continue;
    }
    const matRef = typeof modelJson.material === 'string' ? normalizePkgPath(modelJson.material) : '';
    const matJson = matRef ? parseJsonEntry(entryMap.get(matRef)) : null;
    const firstPass = Array.isArray(matJson?.passes) ? matJson.passes[0] : null;
    const rawTex = Array.isArray(firstPass?.textures)
      ? firstPass.textures.find((t) => typeof t === 'string' && t.trim())
      : '';
    if (!rawTex) continue;

    const cleanTex = normalizePkgPath(rawTex).replace(/\.tex$/i, '');
    const texPath = entryMap.has(`materials/${cleanTex}.tex`)
      ? `materials/${cleanTex}.tex`
      : (entryMap.has(`${cleanTex}.tex`) ? `${cleanTex}.tex` : '');
    if (!texPath) continue;
    if (typeof isLikelyMaskOrHelperPath === 'function' && isLikelyMaskOrHelperPath(texPath)) {
      continue;
    }

    const texData = loadTexRgba(texPath);
    if (!texData) continue;
    if (texData.kind === 'video') {
      return texData;
    }
    if (texData.kind === 'unsupported_encoded') {
      // 若底层主背景是纯 JS 无法解码的 JPEG/WebP，放弃半成品局部合成，回退到上层完整底图提取
      if (imageLayerCount === 0 || (texData.width * texData.height >= 512 * 512)) {
        return null;
      }
      continue;
    }

    const declaredSize = obj.size !== undefined
      ? parseVecFloats(obj.size, [texData.width, texData.height])
      : (Number(modelJson.width) > 0 && Number(modelJson.height) > 0
        ? [Number(modelJson.width), Number(modelJson.height)]
        : [texData.width, texData.height]);
    const baseW = declaredSize[0] > 0 ? declaredSize[0] : texData.width;
    const baseH = declaredSize[1] > 0 ? declaredSize[1] : texData.height;
    if (baseW * baseH > largestW * largestH) {
      largestW = baseW;
      largestH = baseH;
    }

    const rawBlending = String(firstPass?.blending || 'translucent').trim().toLowerCase();
    const blending = rawBlending === 'additive'
      ? 'additive'
      : ((rawBlending === 'opaque' || rawBlending === 'normal') && modelJson.fullscreen === true ? 'opaque' : 'translucent');

    drawPlan.push({
      type: 'image',
      obj,
      texData,
      baseW,
      baseH,
      alpha,
      color01,
      scaleVec,
      blending,
      fullscreen: modelJson.fullscreen === true,
    });
    imageLayerCount += 1;
  }

  // 触发条件：
  // 1) 至少有 2 个可见图像层（典型的背景 + 人物 / 多层景深立绘 Scene 壁纸）；或
  // 2) 有 1 个图像层 + 显式纯色底/clearcolor，且工程目录不存在 preview.jpg 回退图
  const hasExplicitClearColor = typeof sceneJson?.general?.clearcolor === 'string' && sceneJson.general.clearcolor.trim().length > 0;
  const hasExplicitSolidBase = drawPlan.some((d) => d.type === 'solid' && d.hasExplicitSolid) || hasExplicitClearColor;
  const clear01Check = parseColorTriplet01(sceneJson?.general?.clearcolor, [0, 0, 0]);
  const hasNonBlackBg = (clear01Check[0] + clear01Check[1] + clear01Check[2]) > 0.03
    || drawPlan.some((d) => d.type === 'solid' && (d.color01[0] + d.color01[1] + d.color01[2]) > 0.03 && d.alpha > 0.05);
  const maxImgOpaqueRatio = drawPlan.reduce(
    (mx, d) => (d.type === 'image' ? Math.max(mx, Number(d.texData?.opaqueRatio) || 0) : mx),
    0,
  );
  // 若有完整 preview 回退图且所有可见 2D 图像层均为低不透明度 HUD/粒子叠加层（且无非黑实心底），拒绝输出纯黑半成品
  if (hasPreviewFallback && !hasNonBlackBg && maxImgOpaqueRatio < 0.25) {
    return null;
  }
  const shouldComposite = imageLayerCount >= 2
    || (imageLayerCount === 1 && (solidLayerCount > 0 || hasExplicitClearColor) && !hasPreviewFallback && (solidLayerCount > 0 || hasExplicitSolidBase));
  if (!shouldComposite) return null;

  const projW = (!ortho?.auto && Number(ortho?.width) > 0) ? Number(ortho.width) : (largestW > 0 ? largestW : 1920);
  const projH = (!ortho?.auto && Number(ortho?.height) > 0) ? Number(ortho.height) : (largestH > 0 ? largestH : 1080);
  if (projW <= 0 || projH <= 0) return null;

  const capDim = Math.max(64, Math.min(4096, Number(maxCanvasDim) || 2560));
  const renderScale = Math.min(1, capDim / Math.max(projW, projH));
  const canvasW = Math.max(1, Math.round(projW * renderScale));
  const canvasH = Math.max(1, Math.round(projH * renderScale));

  const clear01 = parseColorTriplet01(sceneJson?.general?.clearcolor, [0, 0, 0]);
  const clearR = Math.round(clear01[0] * 255);
  const clearG = Math.round(clear01[1] * 255);
  const clearB = Math.round(clear01[2] * 255);
  const canvas = Buffer.allocUnsafe(canvasW * canvasH * 4);
  for (let i = 0; i < canvas.length; i += 4) {
    canvas[i] = clearR;
    canvas[i + 1] = clearG;
    canvas[i + 2] = clearB;
    canvas[i + 3] = 255;
  }

  for (const step of drawPlan) {
    const tf = resolveWorldTransform(step.obj, projW / 2, projH / 2);
    const centerX = (tf.x / projW) * canvasW;
    // Wallpaper Engine 2D 正交投影坐标原点 (0,0) 在左下角，Y 轴向上；屏幕/PNG 图像原点在左上角，Y 轴向下
    const centerY = canvasH - (tf.y / projH) * canvasH;
    const sx = tf.scaleX === 0 ? 1 : tf.scaleX;
    const sy = tf.scaleY === 0 ? 1 : tf.scaleY;
    const effAlpha = tf.alpha;
    const [pivotX, pivotY] = resolveAlignmentPivot(step.obj.alignment);

    if (step.type === 'solid') {
      const sw = (step.sizeVec && step.sizeVec[0] > 0 ? step.sizeVec[0] : projW) * Math.abs(sx) * renderScale;
      const sh = (step.sizeVec && step.sizeVec[1] > 0 ? step.sizeVec[1] : projH) * Math.abs(sy) * renderScale;
      const rect = (step.obj.origin === undefined && step.sizeVec === null)
        ? { left: 0, top: 0, width: canvasW, height: canvasH }
        : { left: centerX - sw * pivotX, top: centerY - sh * pivotY, width: sw, height: sh };
      blendSolidRect(canvas, canvasW, canvasH, rect, step.color01, effAlpha, 'normal');
    } else if (step.type === 'image') {
      const rect = step.fullscreen
        ? { left: 0, top: 0, width: canvasW, height: canvasH }
        : (() => {
          const dw = step.baseW * Math.abs(sx) * renderScale;
          const dh = step.baseH * Math.abs(sy) * renderScale;
          return { left: centerX - dw * pivotX, top: centerY - dh * pivotY, width: dw, height: dh };
        })();
      blitLayerRgba(canvas, canvasW, canvasH, step.texData, rect, {
        alpha: effAlpha,
        tint: step.color01,
        blending: step.blending,
        flipX: sx < 0,
        flipY: sy < 0,
        angle: step.fullscreen ? 0 : tf.angleZ,
        pivotCenterX: centerX,
        pivotCenterY: centerY,
        pivotX,
        pivotY,
      });
    }
  }

  return {
    kind: 'composited',
    pngBuffer: encodeRgbaToPng(canvas, canvasW, canvasH),
    width: canvasW,
    height: canvasH,
    layerCount: imageLayerCount + solidLayerCount,
  };
}
