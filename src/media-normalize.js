// 媒体归一化：把「QQ 给我们的原始图片」压成「DSH 与模型真能吃下的形状」。
//
// ── 为什么需要这一层（2026-10-18 审计结论，见 docs/audits/AUDIT_2026-10-18_MEDIA_AND_WATERMARK.md）
//
// ① 体积悬崖：DSH 的 MCP 图片入口会用正则校验 base64
//    （dsh-mcp-client 的 CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:…)?$/）。
//    这条正则在长输入上会压爆 V8 的 regexp 回溯栈，实测：
//        base64 ≥ 4,474,880 字符（原始字节 ≥ 3.20 MiB）→ RangeError: Maximum call stack size exceeded
//    而 DSH 把这个异常原样降级成 `[image unavailable: image/gif; Maximum call stack size exceeded; …]`
//    —— 模型只看到一行错误，图一个字节都没进上下文。
//    桥接侧的抓取上限（socialV2.media.maxBytes，默认 8 MiB）远在这条线之上，
//    于是「3.2–8 MiB 的图」就成了「桥接认为合法、DSH 必然拒绝」的死区。
//
// ② 动图变单帧：DSH 的 canPassThroughNormalization() 显式排除 image/gif，
//    一律交给 sharp 归一化，而 sharp 默认只解 page 0 —— 一张 48 帧、4.8 MB 的动图，
//    模型最终只看到「第 1 帧压成的 12 KB 静态 JPEG」，而且上下文里没有任何「这是动图」的提示。
//    模型于是只能瞎猜（实测会话里它连着两次给出的解释都是错的）。
//
// ── 本模块的取舍
//
// · **只动喂给模型的那一份**。收集表情（add_custom_face）必须用原始字节，
//   所以归一化只接在 fetchMediaData / resolveMediaList / sticker-image 这些「给模型看」的出口，
//   不去改 fetchOneBotImage / fetchFaceMedia 的返回值。
// · **动图抽帧拼图**而不是发多张图：一条消息 5 张图 = 5 次 DSH admission + 5 份 token，
//   而 3×2 拼图信息密度更高、只算一张图（实测 4.83 MB / 200 帧 → 92 KB / 269 ms）。
// · **能不动就不动**：小图（≤ maxModelBytes 且长边够小）原样放行，零延迟。
// · **ffmpeg 缺失也不硬塞**：超线又压不动的，宁可回一句「太大，看不了」，也不发注定被 DSH 丢掉
//   的字节（那样模型只会看到一行看不懂的错误）。
//
// 依赖：只用 node 内置 + voice-core 的 resolveFfmpeg（ffmpeg 定位的唯一实现）。
// 子进程一律 `stdio: 'ignore'` + 写文件：受限沙箱里 pipe 会 EPERM（见 voice-core.js 开头的说明）。

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { resolveFfmpeg } from './voice-core.js';

/** 默认值集中一处，bridge.js 只做 config 覆盖（见 modelMediaLimits）。 */
export const MEDIA_DEFAULTS = Object.freeze({
  // 交给 DSH 的单张图片原始字节上限。DSH 的炸栈线是 ≈3.20 MiB，
  // 这里取 1 MiB：留 3 倍余量，顺带把 token 成本压一个数量级（1 MiB 图 ≈ 1.33 MB base64）。
  maxModelBytes: 1024 * 1024,
  // 长边上限：手机直出 4000×3000 缩到 1280 后约 150–250 KB，肉眼描述完全够用。
  maxLongEdge: 1280,
  // 动图抽几帧：6 帧正好 3×2，超过 9 帧拼图会小到看不清单帧。
  gifFrames: 6,
  // 每一格的目标宽度（px）：240 一格，3×2 拼图约 736×492，实测 92 KB。
  gifTile: 240,
  // 单张 ffmpeg 调用的硬超时。实测 200 帧 GIF 拼图 269 ms、4K 重编码 < 1 s，25 s 是兜底。
  timeoutMs: 25000
});

/** 硬上限：不管 config 怎么写，都不允许超过 DSH 的实测炸栈线下沿。 */
const HARD_MAX_MODEL_BYTES = Math.floor(3.0 * 1024 * 1024);

// ── 格式探测（纯函数，可单测） ────────────────────────────────────────────

const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};

/** GIF 子块链跳过：每个子块首字节是长度，0 结束。返回新游标（越界返回 -1）。 */
function skipGifSubBlocks(buf, pos) {
  let p = pos;
  let guard = 0;
  while (p < buf.length) {
    const size = buf[p];
    p += 1;
    if (size === 0) return p;
    p += size;
    if (++guard > 1_000_000) return -1;
  }
  return -1;
}

/**
 * 解析 GIF 的帧数与总时长（以及是否有透明帧）。
 *
 * 为什么不直接问 ffprobe：a) ffmpeg 可能没装，而「这是动图，N 帧」这句话就算没 ffmpeg
 * 也要能告诉模型；b) 每次看图都 spawn 一次 ffprobe 是白花的时间（这里纯内存解析）。
 * GIF 的块结构很实在：0x2C = 图像描述符（一帧），0x21 0xF9 = 图形控制扩展（带 delay）。
 */
function parseGif(buf) {
  if (buf.length < 13) return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  const packed = buf[10];
  let pos = 13;
  if (packed & 0x80) pos += 3 * (2 << (packed & 0x07)); // 全局颜色表
  let frames = 0;
  let durationCs = 0;
  let alpha = false;
  let delayCs = 0;
  let guard = 0;
  while (pos >= 0 && pos < buf.length) {
    if (++guard > 5_000_000) break;
    const block = buf[pos];
    pos += 1;
    if (block === 0x3b) break; // trailer
    if (block === 0x21) {
      if (pos >= buf.length) break;
      const label = buf[pos];
      pos += 1;
      if (label === 0xf9 && pos + 4 <= buf.length) {
        // 块长(1) 打包位(1) delay(2) 透明色索引(1) 终结符(1)
        const size = buf[pos];
        if (size >= 4 && pos + 4 < buf.length) {
          const gcePacked = buf[pos + 1];
          delayCs = buf.readUInt16LE(pos + 2);
          if (gcePacked & 0x01) alpha = true;
        }
      }
      pos = skipGifSubBlocks(buf, pos);
      continue;
    }
    if (block === 0x2c) {
      if (pos + 9 > buf.length) break;
      const descPacked = buf[pos + 8];
      pos += 9;
      if (descPacked & 0x80) pos += 3 * (2 << (descPacked & 0x07)); // 局部颜色表
      pos += 1; // LZW 最小码长
      pos = skipGifSubBlocks(buf, pos);
      frames += 1;
      durationCs += delayCs || 0;
      delayCs = 0;
      continue;
    }
    break; // 解析不了就别硬猜
  }
  return {
    width,
    height,
    frames: Math.max(1, frames),
    durationMs: durationCs > 0 ? durationCs * 10 : 0,
    alpha
  };
}

/** WebP：解析尺寸，并识别动图（ANIM 块 / ANMF 帧块）。 */
function parseWebp(buf) {
  if (buf.length < 30) return null;
  const fourcc = buf.toString('ascii', 12, 16);
  let width = 0;
  let height = 0;
  if (fourcc === 'VP8X') {
    width = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
    height = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
  } else if (fourcc === 'VP8L') {
    const b = [buf[21], buf[22], buf[23], buf[24]];
    width = 1 + (((b[1] & 0x3f) << 8) | b[0]);
    height = 1 + (((b[3] & 0x0f) << 10) | (b[2] << 2) | ((b[1] & 0xc0) >> 6));
  } else if (fourcc === 'VP8 ') {
    width = buf.readUInt16LE(26) & 0x3fff;
    height = buf.readUInt16LE(28) & 0x3fff;
  } else {
    return null;
  }
  // 动图：RIFF 里出现 ANIM（动画头）与若干个 ANMF（帧）。只数块头，不解析负载。
  let frames = 0;
  let pos = 12;
  let guard = 0;
  while (pos + 8 <= buf.length && ++guard < 1_000_000) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (id === 'ANMF') frames += 1;
    pos += 8 + size + (size & 1);
  }
  const alpha = fourcc === 'VP8X' ? (buf[20] & 0x10) !== 0 : true;
  return { width, height, frames: Math.max(1, frames), durationMs: 0, alpha };
}

function parsePng(buf) {
  if (buf.length < 26) return null;
  const colorType = buf[25];
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    frames: 1,
    durationMs: 0,
    alpha: colorType === 4 || colorType === 6
  };
}

function parseJpeg(buf) {
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) { offset += 1; continue; }
    const marker = buf[offset + 1];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
    const len = buf.readUInt16BE(offset + 2);
    if (len < 2) return null;
    // SOF0–SOF15（排除 DHT C4 / JPG C8 / DAC CC）
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5), frames: 1, durationMs: 0, alpha: false };
    }
    offset += 2 + len;
  }
  return null;
}

/**
 * 从字节里认出格式/尺寸/帧数。
 *
 * @returns null（认不出）或
 *   { format:'gif'|'png'|'jpeg'|'webp', width, height, frames, durationMs, animated, alpha }
 */
export function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  let format = null;
  let parsed = null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    format = 'png'; parsed = parsePng(buf);
  } else if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    format = 'jpeg'; parsed = parseJpeg(buf);
  } else if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
    format = 'gif'; parsed = parseGif(buf);
  } else if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    format = 'webp'; parsed = parseWebp(buf);
  }
  if (!parsed || !parsed.width || !parsed.height) return null;
  return {
    format,
    width: parsed.width,
    height: parsed.height,
    frames: Math.max(1, parsed.frames || 1),
    durationMs: parsed.durationMs || 0,
    animated: (parsed.frames || 1) > 1,
    alpha: !!parsed.alpha
  };
}

// ── 决策（纯函数，可单测） ────────────────────────────────────────────────

/**
 * 要不要动这张图？返回 null = 原样放行。
 *
 * @param info sniffImage() 的结果（null 表示认不出 → 一律放行，交给下游）
 * @param bytes 原始字节数
 * @param limits 归一化上限
 */
export function planNormalization(info, bytes, limits = {}) {
  const maxBytes = clampInt(limits.maxModelBytes, 16 * 1024, HARD_MAX_MODEL_BYTES, MEDIA_DEFAULTS.maxModelBytes);
  const maxLongEdge = clampInt(limits.maxLongEdge, 192, 2048, MEDIA_DEFAULTS.maxLongEdge);
  if (!info) {
    // 认不出的格式：能放就放（下游 mimeFromBuffer 会兜底），太大就拒绝——绝不硬塞。
    return bytes > maxBytes ? { action: 'reject', reason: `未知图片格式且 ${bytes} 字节超过上限` } : null;
  }
  if (info.animated) {
    return { action: 'animate', maxBytes, maxLongEdge };
  }
  // 单帧静态 GIF 亦需统一转为 PNG：agy-cli 等内置多模态通道不接受原生 image/gif，原样放行会导致看图失败。
  if (info.format === 'gif') {
    return { action: 'gif-static', maxBytes, maxLongEdge };
  }
  const longEdge = Math.max(info.width, info.height);
  if (bytes <= maxBytes && longEdge <= maxLongEdge) return null;
  return { action: 'shrink', maxBytes, maxLongEdge, bytes, longEdge };
}

/** 动图拼图布局：帧数 → { cols, rows, fps, sampleFrames }。纯函数。 */
export function planAnimation(info, limits = {}) {
  const wanted = clampInt(limits.gifFrames, 2, 12, MEDIA_DEFAULTS.gifFrames);
  const frames = Math.max(1, info?.frames || 1);
  // 帧比想要的多才有意思抽帧；帧本来就少就全用上（不重复填充没信息量的格子）。
  const sample = Math.min(wanted, frames);
  // 布局偏好：6→3×2、9→3×3、8→4×2（都填满），其余按接近正方形算。
  const layout = { 2: [2, 1], 3: [3, 1], 4: [2, 2], 5: [3, 2], 6: [3, 2], 7: [4, 2], 8: [4, 2], 9: [3, 3], 10: [5, 2], 11: [4, 3], 12: [4, 3] }[sample]
    ?? [Math.ceil(Math.sqrt(sample)), Math.ceil(sample / Math.ceil(Math.sqrt(sample)))];
  const [cols, rows] = layout;
  // fps 必须让 ffmpeg 恰好产出 sample 帧；时长未知时按每帧 100 ms 估（QQ 表情的常见默认）。
  const durationMs = info?.durationMs > 0 ? info.durationMs : frames * 100;
  const seconds = Math.max(0.05, durationMs / 1000);
  const fps = Math.min(30, Math.max(0.05, Number((sample / seconds).toFixed(4))));
  return { cols, rows, fps, sampleFrames: sample, totalFrames: frames, durationMs };
}

// ── ffmpeg 调用 ──────────────────────────────────────────────────────────

// ── 纯 Node 零依赖 GIF 首帧 LZW 解码 → PNG 兜底编码（无 ffmpeg 环境下识别 GIF 动图与单帧 GIF） ──

const PNG_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function pngCrc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = PNG_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeAscii, dataBuf) {
  const len = dataBuf.length;
  const out = Buffer.allocUnsafe(12 + len);
  out.writeUInt32BE(len, 0);
  out.write(typeAscii, 4, 4, 'ascii');
  if (len > 0) dataBuf.copy(out, 8);
  out.writeUInt32BE(pngCrc32(out.subarray(4, 8 + len)), 8 + len);
  return out;
}

function encodeRgbaToPng(rgba, width, height) {
  const stride = width * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 0; // filter: None
    rgba.copy(raw, rowOff + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function downscaleRgba(src, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return src;
  const dst = Buffer.allocUnsafe(dstW * dstH * 4);
  for (let y = 0; y < dstH; y += 1) {
    const sy = Math.min(srcH - 1, Math.floor((y + 0.5) * srcH / dstH));
    for (let x = 0; x < dstW; x += 1) {
      const sx = Math.min(srcW - 1, Math.floor((x + 0.5) * srcW / dstW));
      const si = (sy * srcW + sx) * 4;
      const di = (y * dstW + x) * 4;
      dst[di] = src[si];
      dst[di + 1] = src[si + 1];
      dst[di + 2] = src[si + 2];
      dst[di + 3] = src[si + 3];
    }
  }
  return dst;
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
 * 纯内存零依赖 PNG (8-bit RGB/RGBA/Grayscale/Palette) 解码与降采样（无 ffmpeg 环境多图防溢出兜底）。
 */
export function shrinkPngInPureNode(buf, { maxLongEdge = 640, maxBytes = 64 * 1024 } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) return null;
  if (!(buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)) return null;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let plte = null;
  let trns = null;
  const idats = [];
  let pos = 8;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) break;
    const chunk = buf.subarray(dataStart, dataEnd);
    if (type === 'IHDR' && len >= 13) {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      interlace = chunk[12];
    } else if (type === 'PLTE') {
      plte = chunk;
    } else if (type === 'tRNS') {
      trns = chunk;
    } else if (type === 'IDAT') {
      idats.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
    pos = dataEnd + 4;
  }
  if (!width || !height || bitDepth !== 8 || interlace !== 0 || !idats.length) return null;
  if (width * height > 16_000_000) return null;
  const bpp = colorType === 6 ? 4 : (colorType === 2 ? 3 : (colorType === 4 ? 2 : (colorType === 0 || colorType === 3 ? 1 : 0)));
  if (!bpp || (colorType === 3 && !plte)) return null;
  let inflated;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idats));
  } catch {
    return null;
  }
  const stride = width * bpp;
  if (inflated.length < height * (stride + 1)) return null;
  const recon = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const srcOff = y * (stride + 1);
    const filter = inflated[srcOff];
    const dstOff = y * stride;
    const prevOff = (y - 1) * stride;
    for (let x = 0; x < stride; x += 1) {
      const rawByte = inflated[srcOff + 1 + x];
      const left = x >= bpp ? recon[dstOff + x - bpp] : 0;
      const up = y > 0 ? recon[prevOff + x] : 0;
      const upLeft = (y > 0 && x >= bpp) ? recon[prevOff + x - bpp] : 0;
      let val = rawByte;
      if (filter === 1) val = (rawByte + left) & 0xff;
      else if (filter === 2) val = (rawByte + up) & 0xff;
      else if (filter === 3) val = (rawByte + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (rawByte + paethPredictor(left, up, upLeft)) & 0xff;
      else if (filter !== 0) return null;
      recon[dstOff + x] = val;
    }
  }
  const rgba = Buffer.allocUnsafe(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const di = i * 4;
    if (colorType === 6) {
      recon.copy(rgba, di, i * 4, i * 4 + 4);
    } else if (colorType === 2) {
      const si = i * 3;
      rgba[di] = recon[si]; rgba[di + 1] = recon[si + 1]; rgba[di + 2] = recon[si + 2]; rgba[di + 3] = 255;
    } else if (colorType === 4) {
      const g = recon[i * 2];
      rgba[di] = g; rgba[di + 1] = g; rgba[di + 2] = g; rgba[di + 3] = recon[i * 2 + 1];
    } else if (colorType === 0) {
      const g = recon[i];
      rgba[di] = g; rgba[di + 1] = g; rgba[di + 2] = g; rgba[di + 3] = 255;
    } else {
      const idx = recon[i];
      const pi = idx * 3;
      rgba[di] = plte[pi] ?? 0; rgba[di + 1] = plte[pi + 1] ?? 0; rgba[di + 2] = plte[pi + 2] ?? 0;
      rgba[di + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  let edge = clampInt(maxLongEdge, 96, 2048, 640);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const scale = Math.min(1, edge / Math.max(width, height));
    const outW = Math.max(1, Math.round(width * scale));
    const outH = Math.max(1, Math.round(height * scale));
    const scaled = downscaleRgba(rgba, width, height, outW, outH);
    const png = encodeRgbaToPng(scaled, outW, outH);
    if (png.length <= maxBytes || edge <= 96) {
      return png.length <= maxBytes ? { buffer: png, width: outW, height: outH } : null;
    }
    edge = Math.max(96, Math.round(edge * 0.68));
  }
  return null;
}

function lzwDecodeGifIndices(minCodeSize, data, pixelCount) {
  if (minCodeSize < 2 || minCodeSize > 11 || pixelCount <= 0) return null;
  const MAX_CODES = 4096;
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const prefix = new Int32Array(MAX_CODES);
  const suffix = new Uint8Array(MAX_CODES);
  const stack = new Uint8Array(MAX_CODES + 1);
  const out = new Uint8Array(pixelCount);

  let codeSize = minCodeSize + 1;
  let codeMask = (1 << codeSize) - 1;
  let avail = clearCode + 2;
  let oldCode = -1;
  let firstChar = 0;
  for (let i = 0; i < clearCode; i += 1) {
    prefix[i] = -1;
    suffix[i] = i & 0xff;
  }

  let bitBuf = 0;
  let bitCnt = 0;
  let bytePos = 0;
  let outPos = 0;

  while (outPos < pixelCount) {
    while (bitCnt < codeSize && bytePos < data.length) {
      bitBuf |= data[bytePos] << bitCnt;
      bitCnt += 8;
      bytePos += 1;
    }
    if (bitCnt < codeSize) break;
    const code = bitBuf & codeMask;
    bitBuf >>>= codeSize;
    bitCnt -= codeSize;

    if (code === clearCode) {
      codeSize = minCodeSize + 1;
      codeMask = (1 << codeSize) - 1;
      avail = clearCode + 2;
      oldCode = -1;
      continue;
    }
    if (code === eoiCode) break;

    if (oldCode === -1) {
      if (code >= clearCode) return null;
      out[outPos++] = suffix[code];
      oldCode = code;
      firstChar = code;
      continue;
    }

    let inCode = code;
    let sp = 0;
    if (code >= avail) {
      if (code > avail) break;
      stack[sp++] = firstChar;
      inCode = oldCode;
    }
    while (inCode >= clearCode) {
      if (sp >= MAX_CODES || inCode < 0 || inCode >= MAX_CODES) return null;
      stack[sp++] = suffix[inCode];
      inCode = prefix[inCode];
    }
    if (inCode < 0 || inCode >= clearCode) return null;
    firstChar = suffix[inCode];
    stack[sp++] = firstChar;

    while (sp > 0 && outPos < pixelCount) {
      out[outPos++] = stack[--sp];
    }

    if (avail < MAX_CODES) {
      prefix[avail] = oldCode;
      suffix[avail] = firstChar;
      avail += 1;
      if ((avail & codeMask) === 0 && avail < MAX_CODES) {
        codeSize += 1;
        codeMask = (1 << codeSize) - 1;
      }
    }
    oldCode = code;
  }
  return outPos > 0 ? out : null;
}

/**
 * 纯内存解码 GIF 第 1 帧并编码为 PNG（零外部依赖，兼容任意体积 GIF 动图与透明帧）。
 */
export function decodeGifFirstFrameToPng(buf, { maxLongEdge = MEDIA_DEFAULTS.maxLongEdge, maxBytes = MEDIA_DEFAULTS.maxModelBytes } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 14) return null;
  const hdr = buf.toString('ascii', 0, 6);
  if (hdr !== 'GIF87a' && hdr !== 'GIF89a') return null;
  const screenW = buf.readUInt16LE(6);
  const screenH = buf.readUInt16LE(8);
  if (!screenW || !screenH || screenW > 8192 || screenH > 8192 || screenW * screenH > 16_000_000) return null;

  const packed = buf[10];
  let pos = 13;
  let gct = null;
  if (packed & 0x80) {
    const gctBytes = 3 * (2 << (packed & 0x07));
    if (pos + gctBytes > buf.length) return null;
    gct = buf.subarray(pos, pos + gctBytes);
    pos += gctBytes;
  }

  let transIdx = -1;
  let guard = 0;
  while (pos >= 0 && pos < buf.length && ++guard < 100_000) {
    const block = buf[pos++];
    if (block === 0x3b) break;
    if (block === 0x21) {
      if (pos >= buf.length) break;
      const label = buf[pos++];
      if (label === 0xf9 && pos + 5 <= buf.length && buf[pos] === 4) {
        const gcePacked = buf[pos + 1];
        transIdx = (gcePacked & 0x01) ? buf[pos + 4] : -1;
      }
      pos = skipGifSubBlocks(buf, pos);
      continue;
    }
    if (block === 0x2c) {
      if (pos + 9 > buf.length) return null;
      const left = buf.readUInt16LE(pos);
      const top = buf.readUInt16LE(pos + 2);
      const fw = buf.readUInt16LE(pos + 4);
      const fh = buf.readUInt16LE(pos + 6);
      const ip = buf[pos + 8];
      pos += 9;
      if (!fw || !fh || fw * fh > 16_000_000) return null;
      let palette = gct;
      if (ip & 0x80) {
        const lctBytes = 3 * (2 << (ip & 0x07));
        if (pos + lctBytes > buf.length) return null;
        palette = buf.subarray(pos, pos + lctBytes);
        pos += lctBytes;
      }
      if (!palette || pos >= buf.length) return null;

      const minCodeSize = buf[pos++];
      const chunks = [];
      while (pos < buf.length) {
        const sz = buf[pos++];
        if (sz === 0) break;
        if (pos + sz > buf.length) return null;
        chunks.push(buf.subarray(pos, pos + sz));
        pos += sz;
      }
      const indices = lzwDecodeGifIndices(minCodeSize, Buffer.concat(chunks), fw * fh);
      if (!indices) return null;

      const interlaced = Boolean(ip & 0x40);
      const canvasW = Math.max(screenW, Math.min(8192, left + fw));
      const canvasH = Math.max(screenH, Math.min(8192, top + fh));
      const rgba = Buffer.alloc(canvasW * canvasH * 4, 0);
      const rowMap = new Int32Array(fh);
      if (interlaced) {
        let srcRow = 0;
        for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) {
          for (let y = start; y < fh; y += step) rowMap[srcRow++] = y;
        }
      } else {
        for (let y = 0; y < fh; y += 1) rowMap[y] = y;
      }

      const palCount = Math.floor(palette.length / 3);
      for (let sy = 0; sy < fh; sy += 1) {
        const dy = top + rowMap[sy];
        if (dy < 0 || dy >= canvasH) continue;
        for (let sx = 0; sx < fw; sx += 1) {
          const dx = left + sx;
          if (dx < 0 || dx >= canvasW) continue;
          const idx = indices[sy * fw + sx];
          if (idx === transIdx || idx >= palCount) continue;
          const di = (dy * canvasW + dx) * 4;
          const pi = idx * 3;
          rgba[di] = palette[pi];
          rgba[di + 1] = palette[pi + 1];
          rgba[di + 2] = palette[pi + 2];
          rgba[di + 3] = 255;
        }
      }

      let edge = clampInt(maxLongEdge, 128, 2048, MEDIA_DEFAULTS.maxLongEdge);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const scale = Math.min(1, edge / Math.max(canvasW, canvasH));
        const outW = Math.max(1, Math.round(canvasW * scale));
        const outH = Math.max(1, Math.round(canvasH * scale));
        const scaled = downscaleRgba(rgba, canvasW, canvasH, outW, outH);
        const png = encodeRgbaToPng(scaled, outW, outH);
        if (png.length <= maxBytes || edge <= 160) {
          return { buffer: png, width: outW, height: outH };
        }
        edge = Math.max(160, Math.round(edge * 0.68));
      }
      return null;
    }
    break;
  }
  return null;
}

/**
 * 跑一次 ffmpeg：输入/输出都走文件，不用管道（受限沙箱里 `spawn` + stdio:'pipe' 会 EPERM）。
 * 若传入临时 errFile，则通过文件描述符重定向 stderr，在失败时提取末尾具体报错原因。
 */
function runFfmpeg(ffmpeg, args, { timeoutMs = MEDIA_DEFAULTS.timeoutMs, errFile = null } = {}) {
  return new Promise((resolve) => {
    let errFd = null;
    if (errFile) {
      try { errFd = fs.openSync(errFile, 'w'); } catch { errFd = null; }
    }
    const closeErrFd = () => {
      if (errFd !== null) {
        try { fs.closeSync(errFd); } catch {}
        errFd = null;
      }
    };
    const readErrTail = () => {
      if (!errFile) return '';
      try {
        const raw = fs.readFileSync(errFile, 'utf8').trim();
        if (!raw) return '';
        const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        return lines.slice(-2).join(' | ').slice(0, 180);
      } catch {
        return '';
      }
    };
    let child;
    try {
      child = spawn(ffmpeg, args, {
        windowsHide: true,
        stdio: errFd !== null ? ['ignore', 'ignore', errFd] : 'ignore',
      });
    } catch (error) {
      closeErrFd();
      resolve({ ok: false, error: `ffmpeg 启动失败：${error?.message ?? error}` });
      return;
    }
    let settled = false;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeErrFd();
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      settle({ ok: false, error: `ffmpeg 超时（${Math.round(timeoutMs / 1000)}s）` });
    }, timeoutMs);
    child.on('error', (error) => settle({
      ok: false,
      error: error?.code === 'ENOENT'
        ? '找不到 ffmpeg（设置 FFMPEG_PATH 或 config.json 的 socialV2.voice.ffmpegPath）'
        : `ffmpeg 不可用：${error?.message ?? error}`,
    }));
    child.on('close', (code) => {
      if (code === 0) {
        settle({ ok: true });
        return;
      }
      closeErrFd();
      const detail = readErrTail();
      settle({ ok: false, error: detail ? `ffmpeg 退出码 ${code}：${detail}` : `ffmpeg 退出码 ${code}` });
    });
  });
}

function makeTempWorkspace(tmpDir) {
  const base = tmpDir ? path.resolve(tmpDir) : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'qqb-media-'));
}

function cleanupWorkspace(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

/** 按扩展名挑输出容器：有 alpha 用 PNG（保透明），否则 JPEG（体积小得多）。 */
function pickOutputExt(info) {
  return info?.alpha ? '.png' : '.jpg';
}

function readIfExists(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0) return null;
    return fs.readFileSync(file);
  } catch { return null; }
}

// ── 主入口 ──────────────────────────────────────────────────────────────

/**
 * 把一张图整理成「可以安全交给 DSH / 模型」的形态。
 *
 * @param buf       原始字节
 * @param mimeType  调用方已知的 MIME（可能与实际不符，以字节探测为准）
 * @param opts      { maxModelBytes, maxLongEdge, gifFrames, gifTile, enabled, ffmpegPath, tmpDir, label, timeoutMs }
 * @returns {Promise<{ok:boolean, buffer?:Buffer, mimeType?:string, note?:string, error?:string, skipped?:boolean}>}
 *   ok=false 只在「超大且压不动」时出现；调用方应把它变成一句可读的失败原因，而不是发空图。
 */
export async function normalizeImageForModel(buf, mimeType, opts = {}) {
  const bytes = Buffer.isBuffer(buf) ? buf.length : 0;
  if (!bytes) return { ok: false, error: '图片字节为空' };
  if (opts.enabled === false) return { ok: true, buffer: buf, mimeType, note: '' };

  const info = sniffImage(buf);
  const plan = planNormalization(info, bytes, opts);
  if (!plan) {
    // 原样放行：这是绝大多数情况（小图），零额外延迟。
    return { ok: true, buffer: buf, mimeType: mimeType || (info ? `image/${info.format === 'jpeg' ? 'jpeg' : info.format}` : 'image/jpeg'), note: '' };
  }
  if (plan.action === 'reject') {
    return { ok: false, error: plan.reason, skipped: true };
  }

  const maxBytes = plan.maxBytes;
  const maxLongEdge = plan.maxLongEdge;

  // 单帧静态 GIF：优先走纯内存零依赖首帧 PNG 转换（零子进程开销，彻底避免向模型原样透传 image/gif）
  if (plan.action === 'gif-static') {
    const decoded = decodeGifFirstFrameToPng(buf, { maxLongEdge, maxBytes });
    if (decoded && decoded.buffer.length <= maxBytes) {
      return {
        ok: true,
        buffer: decoded.buffer,
        mimeType: 'image/png',
        note: '',
      };
    }
  }

  const ffmpeg = resolveFfmpeg({ ffmpegPath: opts.ffmpegPath ?? null });

  const dir = makeTempWorkspace(opts.tmpDir);
  try {
    const errFile = path.join(dir, 'ffmpeg-err.log');
    const inExt = info.format === 'jpeg' ? '.jpg' : `.${info.format}`;
    const inFile = path.join(dir, `in${inExt}`);
    fs.writeFileSync(inFile, buf);

    if (plan.action === 'animate') {
      const layout = planAnimation(info, opts);
      const baseTile = clampInt(opts.gifTile, 64, 400, MEDIA_DEFAULTS.gifTile);
      const tileTiers = maxBytes <= 96 * 1024
        ? [{ tile: Math.min(baseTile, maxBytes <= 48 * 1024 ? 140 : 180), q: '6' }, { tile: 112, q: '10' }]
        : [{ tile: baseTile, q: '4' }, { tile: Math.max(96, Math.round(baseTile * 0.68)), q: '7' }];
      let run = { ok: false, error: '' };
      for (let tIdx = 0; tIdx < tileTiers.length; tIdx += 1) {
        const tier = tileTiers[tIdx];
        const outFile = path.join(dir, `strip-${tIdx}.jpg`);
        const vf = `fps=${layout.fps},scale=${tier.tile}:-1:flags=lanczos,` +
          `tile=${layout.cols}x${layout.rows}:padding=4:margin=4:color=white`;
        run = await runFfmpeg(ffmpeg, [
          '-v', 'error', '-y', '-i', inFile,
          '-filter_complex', `[0:v]${vf}[out]`, '-map', '[out]',
          '-frames:v', '1', '-q:v', tier.q, outFile
        ], { timeoutMs: opts.timeoutMs, errFile });
        const out = run.ok ? readIfExists(outFile) : null;
        if (out && out.length <= maxBytes) {
          const seconds = (layout.durationMs / 1000).toFixed(1);
          return {
            ok: true,
            buffer: out,
            mimeType: 'image/jpeg',
            // 这段文字会原样出现在工具结果里（外面还会再包一层括号），所以**不要用嵌套括号**。
            note: `动图 ${layout.totalFrames} 帧/${seconds}s，已抽 ${layout.sampleFrames} 帧拼成 ${layout.cols}×${layout.rows} 网格，行优先 左上→右下；原图 ${(bytes / 1024 / 1024).toFixed(2)}MB`
          };
        }
        if (!run.ok) break;
      }
      const failReason = (run.ok ? '输出仍超限' : run.error).replace(/[()（）]/g, ' ');
      // 无 ffmpeg 或抽帧失败（含 >1MB 大动图）：优先使用纯 Node 内置 GIF 解码器提取首帧 PNG，避免透传原生 image/gif 或直接拒发。
      if (info.format === 'gif') {
        const firstFrame = decodeGifFirstFrameToPng(buf, {
          maxLongEdge: Math.min(maxLongEdge, maxBytes <= 96 * 1024 ? 360 : 720),
          maxBytes,
        });
        if (firstFrame && firstFrame.buffer.length <= maxBytes) {
          return {
            ok: true,
            buffer: firstFrame.buffer,
            mimeType: 'image/png',
            note: `动图 ${layout.totalFrames} 帧，抽帧拼图未生效：${failReason}，已由内置解码器提取首帧 PNG ${firstFrame.width}×${firstFrame.height}`,
          };
        }
      }
      if (bytes <= maxBytes && info.format !== 'gif') {
        return {
          ok: true,
          buffer: buf,
          mimeType: mimeType || `image/${info.format}`,
          note: `动图 ${layout.totalFrames} 帧，抽帧拼图未生效：${failReason}，按原图提供`,
        };
      }
      return { ok: false, error: `动图 ${(bytes / 1024 / 1024).toFixed(2)}MB 无法压缩（${run.ok ? '输出仍超限' : run.error}）` };
    }

    // action === 'shrink' 或 gif-static 兜底：静态图降采样 + 重编码，最多试五轮（多图紧凑预算下自动回退白底高压缩 JPEG）。
    const baseOutExt = info.format === 'gif' ? '.png' : pickOutputExt(info);
    let edge = maxLongEdge;
    let lastError = '';
    const isTightMultiBudget = maxBytes <= 48 * 1024;
    const minEdgeFloor = isTightMultiBudget ? 160 : (maxBytes <= 96 * 1024 ? 192 : 320);
    const maxAttempts = isTightMultiBudget ? 5 : 4;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const forceTightJpeg = baseOutExt === '.png' && info.format !== 'gif' && maxBytes <= 96 * 1024 && attempt >= 1;
      const outExt = forceTightJpeg ? '.jpg' : baseOutExt;
      const scale = Math.min(1, edge / Math.max(info.width, info.height));
      const width = Math.max(2, Math.round(info.width * scale) & ~1);
      const height = Math.max(2, Math.round(info.height * scale) & ~1);
      const outFile = path.join(dir, `out-${attempt}${outExt}`);
      const jpegQ = String((isTightMultiBudget ? 5 : 3) + attempt * 3);
      const args = forceTightJpeg
        ? [
            '-v', 'error', '-y', '-i', inFile,
            '-filter_complex', `color=white:s=${width}x${height}:d=1[bg];[0:v]scale=${width}:${height}:flags=lanczos[fg];[bg][fg]overlay=format=auto,format=yuv420p[out]`,
            '-map', '[out]', '-frames:v', '1', '-q:v', String((isTightMultiBudget ? 6 : 4) + attempt * 3), outFile,
          ]
        : [
            '-v', 'error', '-y', '-i', inFile,
            '-vf', `scale=${width}:${height}:flags=lanczos`,
            ...(outExt === '.jpg' ? ['-q:v', jpegQ] : []),
            outFile,
          ];
      const run = await runFfmpeg(ffmpeg, args, { timeoutMs: opts.timeoutMs, errFile });
      if (!run.ok) {
        lastError = run.error;
        break;
      }
      const out = readIfExists(outFile);
      if (out && out.length <= maxBytes) {
        return {
          ok: true,
          buffer: out,
          mimeType: outExt === '.jpg' ? 'image/jpeg' : 'image/png',
          note: `原图 ${info.width}×${info.height} ${(bytes / 1024).toFixed(0)}KB → ${width}×${height} ${(out.length / 1024).toFixed(0)}KB`
        };
      }
      lastError = '压缩后仍超限';
      edge = Math.max(minEdgeFloor, Math.round(edge * 0.68));
    }
    // 压不动或无 ffmpeg：GIF 走内置首帧解码；PNG 走内置纯 Node 降采样；macOS JPEG/WebP 走系统原生 sips 兜底。
    if (info.format === 'gif') {
      const fallbackPng = decodeGifFirstFrameToPng(buf, { maxLongEdge: minEdgeFloor, maxBytes });
      if (fallbackPng && fallbackPng.buffer.length <= maxBytes) {
        return {
          ok: true,
          buffer: fallbackPng.buffer,
          mimeType: 'image/png',
          note: `GIF 转码未生效：${(lastError || '缺少 ffmpeg').replace(/[()（）]/g, ' ')}，已由内置解码器提取首帧 PNG ${fallbackPng.width}×${fallbackPng.height}`,
        };
      }
      return { ok: false, error: `GIF 动图无法转换为 PNG（${lastError || '内置解码器不支持该 GIF 结构，建议安装 ffmpeg'}）` };
    }
    if (info.format === 'png') {
      const purePng = shrinkPngInPureNode(buf, { maxLongEdge: Math.min(maxLongEdge, 640), maxBytes });
      if (purePng && purePng.buffer.length <= maxBytes) {
        return {
          ok: true,
          buffer: purePng.buffer,
          mimeType: 'image/png',
          note: `原图 ${info.width}×${info.height} ${(bytes / 1024).toFixed(0)}KB → ${purePng.width}×${purePng.height} ${(purePng.buffer.length / 1024).toFixed(0)}KB`,
        };
      }
    }
    if (!opts.ffmpegPath && process.platform === 'darwin' && fs.existsSync('/usr/bin/sips')) {
      let sipsEdge = Math.min(maxLongEdge, isTightMultiBudget ? 560 : 800);
      for (let sAttempt = 0; sAttempt < 4; sAttempt += 1) {
        const sipsOut = path.join(dir, `sips-${sAttempt}.jpg`);
        const sipsQ = String(Math.max(25, (isTightMultiBudget ? 58 : 72) - sAttempt * 12));
        const sRun = await runFfmpeg('/usr/bin/sips', [
          '-Z', String(sipsEdge), '-s', 'format', 'jpeg', '-s', 'formatOptions', sipsQ, inFile, '--out', sipsOut,
        ], { timeoutMs: opts.timeoutMs });
        if (!sRun.ok) break;
        const sOut = readIfExists(sipsOut);
        if (sOut && sOut.length <= maxBytes) {
          const sInfo = sniffImage(sOut);
          return {
            ok: true,
            buffer: sOut,
            mimeType: 'image/jpeg',
            note: `原图 ${info.width}×${info.height} ${(bytes / 1024).toFixed(0)}KB → ${sInfo?.width || sipsEdge}×${sInfo?.height || sipsEdge} ${(sOut.length / 1024).toFixed(0)}KB`,
          };
        }
        sipsEdge = Math.max(minEdgeFloor, Math.round(sipsEdge * 0.68));
      }
    }
    const sha8 = createHash('sha256').update(buf).digest('hex').slice(0, 8);
    if (bytes <= maxBytes) return { ok: true, buffer: buf, mimeType, note: `压缩失败（${lastError}），按原图提供#${sha8}` };
    return { ok: false, error: `${(bytes / 1024 / 1024).toFixed(2)}MB 压不到 ${(maxBytes / 1024).toFixed(0)}KB 以内（${lastError}）` };
  } finally {
    cleanupWorkspace(dir);
  }
}

/**
 * 专门把图片或动态 GIF 压缩到适合 QQ 表情/本地表情库的大小（保持动画，不拼静图）。
 *
 * @param buf 原始图片字节
 * @param opts { maxBytes = 900 * 1024, maxEdge = 512, gifMaxEdge = 360, force = false, ffmpegPath = null, tmpDir = null, timeoutMs = 25000 }
 */
export async function compressImageForSticker(buf, opts = {}) {
  const bytes = Buffer.isBuffer(buf) ? buf.length : 0;
  if (!bytes) return { ok: false, error: '图片字节为空' };
  const info = sniffImage(buf);
  if (!info) return { ok: false, error: '不支持的图片格式（仅支持 PNG/JPEG/GIF/WebP）' };

  const maxBytes = clampInt(opts.maxBytes, 64 * 1024, 5 * 1024 * 1024, 900 * 1024);
  const maxEdge = clampInt(opts.maxEdge, 128, 1280, 512);
  const gifMaxEdge = clampInt(opts.gifMaxEdge, 128, 720, 360);
  const force = Boolean(opts.force);
  const extFromFmt = info.format === 'jpeg' ? '.jpg' : `.${info.format}`;
  const mimeFromFmt = info.format === 'jpeg' ? 'image/jpeg' : `image/${info.format}`;
  const longEdge = Math.max(info.width, info.height);
  const edgeLimit = info.animated ? Math.round(gifMaxEdge * 1.5) : Math.round(maxEdge * 1.5);

  if (!force && bytes <= maxBytes && longEdge <= edgeLimit) {
    return {
      ok: true,
      buffer: buf,
      mimeType: mimeFromFmt,
      ext: extFromFmt,
      compressed: false,
      originalBytes: bytes,
      finalBytes: bytes,
      note: '',
    };
  }

  const ffmpeg = resolveFfmpeg({ ffmpegPath: opts.ffmpegPath ?? null });
  const dir = makeTempWorkspace(opts.tmpDir);
  try {
    const inFile = path.join(dir, `in${extFromFmt}`);
    fs.writeFileSync(inFile, buf);

    if (info.animated) {
      const tiers = [
        { edge: Math.min(gifMaxEdge, 360), fps: 12, colors: 128 },
        { edge: Math.min(gifMaxEdge, 280), fps: 10, colors: 96 },
        { edge: Math.min(gifMaxEdge, 220), fps: 8, colors: 64 },
      ];
      let smallestBuf = null;
      let lastError = '';
      for (let i = 0; i < tiers.length; i += 1) {
        const tier = tiers[i];
        const outFile = path.join(dir, `out-${i}.gif`);
        const vf = `fps=${tier.fps},scale='min(${tier.edge},iw)':-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=${tier.colors}:reserve_transparent=1[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5`;
        const run = await runFfmpeg(ffmpeg, ['-v', 'error', '-y', '-i', inFile, '-vf', vf, outFile], { timeoutMs: opts.timeoutMs });
        if (!run.ok) {
          lastError = run.error;
          continue;
        }
        const out = readIfExists(outFile);
        if (!out) {
          lastError = '输出为空';
          continue;
        }
        if (!smallestBuf || out.length < smallestBuf.length) smallestBuf = out;
        if (out.length <= maxBytes) {
          return {
            ok: true,
            buffer: out,
            mimeType: 'image/gif',
            ext: '.gif',
            compressed: true,
            originalBytes: bytes,
            finalBytes: out.length,
            note: `动图已压缩 ${(bytes / 1024).toFixed(0)}KB → ${(out.length / 1024).toFixed(0)}KB（${tier.edge}px / ${tier.fps}fps）`,
          };
        }
      }
      if (smallestBuf && smallestBuf.length < bytes && smallestBuf.length <= 4.5 * 1024 * 1024) {
        return {
          ok: true,
          buffer: smallestBuf,
          mimeType: 'image/gif',
          ext: '.gif',
          compressed: true,
          originalBytes: bytes,
          finalBytes: smallestBuf.length,
          note: `动图已尽最大压缩 ${(bytes / 1024).toFixed(0)}KB → ${(smallestBuf.length / 1024).toFixed(0)}KB（将存入本地库）`,
        };
      }
      if (bytes <= 5 * 1024 * 1024) {
        return {
          ok: true,
          buffer: buf,
          mimeType: mimeFromFmt,
          ext: extFromFmt,
          compressed: false,
          originalBytes: bytes,
          finalBytes: bytes,
          note: `未压缩，按原图保留（${lastError || 'ffmpeg 不可用'}）`,
        };
      }
      return { ok: false, error: `动图 ${(bytes / 1024 / 1024).toFixed(2)}MB 压缩失败（${lastError || '仍超过上限'}）` };
    }

    // 静态图按是否透明选用 PNG 或 JPEG，最多三轮阶梯缩放
    const outExt = pickOutputExt(info);
    const outMime = outExt === '.jpg' ? 'image/jpeg' : 'image/png';
    let edge = maxEdge;
    let smallestBuf = null;
    let smallestDim = '';
    let lastError = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const scale = Math.min(1, edge / Math.max(info.width, info.height));
      const width = Math.max(2, Math.round(info.width * scale) & ~1);
      const height = Math.max(2, Math.round(info.height * scale) & ~1);
      const outFile = path.join(dir, `out-${attempt}${outExt}`);
      const args = ['-v', 'error', '-y', '-i', inFile, '-vf', `scale=${width}:${height}:flags=lanczos`];
      if (outExt === '.jpg') args.push('-q:v', String(4 + attempt * 3));
      args.push(outFile);
      const run = await runFfmpeg(ffmpeg, args, { timeoutMs: opts.timeoutMs });
      if (!run.ok) {
        lastError = run.error;
      } else {
        const out = readIfExists(outFile);
        if (out) {
          if (!smallestBuf || out.length < smallestBuf.length) {
            smallestBuf = out;
            smallestDim = `${width}×${height}`;
          }
          if (out.length <= maxBytes) {
            return {
              ok: true,
              buffer: out,
              mimeType: outMime,
              ext: outExt,
              compressed: true,
              originalBytes: bytes,
              finalBytes: out.length,
              note: `已压缩 ${info.width}×${info.height} ${(bytes / 1024).toFixed(0)}KB → ${width}×${height} ${(out.length / 1024).toFixed(0)}KB`,
            };
          }
        }
        lastError = '压缩后仍超限';
      }
      edge = Math.max(192, Math.round(edge * 0.72));
    }
    if (smallestBuf && smallestBuf.length < bytes && smallestBuf.length <= 4.5 * 1024 * 1024) {
      return {
        ok: true,
        buffer: smallestBuf,
        mimeType: outMime,
        ext: outExt,
        compressed: true,
        originalBytes: bytes,
        finalBytes: smallestBuf.length,
        note: `已尽量压缩至 ${smallestDim} ${(smallestBuf.length / 1024).toFixed(0)}KB（将存入本地库）`,
      };
    }
    if (bytes <= 5 * 1024 * 1024) {
      return {
        ok: true,
        buffer: buf,
        mimeType: mimeFromFmt,
        ext: extFromFmt,
        compressed: false,
        originalBytes: bytes,
        finalBytes: bytes,
        note: `未压缩，按原图保留（${lastError || 'ffmpeg 不可用'}）`,
      };
    }
    return { ok: false, error: `图片 ${(bytes / 1024 / 1024).toFixed(2)}MB 压缩失败（${lastError || '仍超过上限'}）` };
  } finally {
    cleanupWorkspace(dir);
  }
}

/** 供日志/提示用的一句话摘要（不含 base64）。 */
export function describeImage(buf) {
  const info = sniffImage(buf);
  if (!info) return `未知格式 ${buf?.length ?? 0}B`;
  const parts = [`${info.format} ${info.width}×${info.height}`, `${(buf.length / 1024).toFixed(0)}KB`];
  if (info.animated) parts.push(`动图 ${info.frames} 帧${info.durationMs ? `/${(info.durationMs / 1000).toFixed(1)}s` : ''}`);
  return parts.join(' ');
}
