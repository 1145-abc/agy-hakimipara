/**
 * 纯 Node 零依赖 JPEG 解码器 (src/wallpaper/jpeg-decoder.js)
 *
 * 用于 Wallpaper Engine scene.pkg 中内嵌 JPEG 格式 .tex 图层的多图层 RGBA 合成，
 * 完整支持：
 * - Baseline Sequential DCT (SOF0)、Extended Sequential (SOF1) 与 Progressive DCT (SOF2)；
 * - 1 通道灰度、3 通道 YCbCr / RGB、4 通道 CMYK / YCCK（识别 Adobe APP14 色彩变换标志）；
 * - 常见色度子采样（4:4:4 / 4:2:2 / 4:2:0 / 4:4:0）、DRI 重启间隔与 RST0..RST7 标记。
 */

const DCT_ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

// 预计算 8x8 反离散余弦变换基矩阵 C[u * 8 + x] = alpha(u) * cos((2x + 1) * u * pi / 16)
const IDCT_COS = (() => {
  const table = new Float64Array(64);
  const invSqrt2 = 1 / Math.SQRT2;
  for (let u = 0; u < 8; u += 1) {
    const scale = u === 0 ? invSqrt2 * 0.5 : 0.5;
    for (let x = 0; x < 8; x += 1) {
      table[u * 8 + x] = scale * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }
  return table;
})();

function clampByte(v) {
  return v <= 0 ? 0 : (v >= 255 ? 255 : (v + 0.5) | 0);
}

function buildHuffmanTable(codeLengths, values) {
  let k = 0;
  const maxCode = new Int32Array(17);
  const minCode = new Int32Array(17);
  const valPtr = new Int32Array(17);
  let code = 0;
  for (let bits = 1; bits <= 16; bits += 1) {
    const count = codeLengths[bits - 1];
    if (count > 0) {
      valPtr[bits] = k;
      minCode[bits] = code;
      code += count;
      maxCode[bits] = code - 1;
      k += count;
    } else {
      maxCode[bits] = -1;
    }
    code <<= 1;
  }
  // 8-bit 快速查表（覆盖 ~95% 符号）
  const fastSym = new Int16Array(256).fill(-1);
  const fastLen = new Uint8Array(256);
  for (let bits = 1; bits <= 8; bits += 1) {
    if (maxCode[bits] < 0) continue;
    const shift = 8 - bits;
    for (let c = minCode[bits]; c <= maxCode[bits]; c += 1) {
      const sym = values[valPtr[bits] + (c - minCode[bits])];
      const base = c << shift;
      const span = 1 << shift;
      for (let i = 0; i < span; i += 1) {
        fastSym[base + i] = sym;
        fastLen[base + i] = bits;
      }
    }
  }
  return { maxCode, minCode, valPtr, values, fastSym, fastLen };
}

// AAN / 分离式 1D+1D 8x8 反量化 + IDCT，输出 64 字节 [0..255]
function idct8x8(zzCoeffs, qt, outBlock, scratch) {
  // 1) 行方向 1D IDCT（先反量化）
  for (let y = 0; y < 8; y += 1) {
    const rowOff = y * 8;
    const c0 = zzCoeffs[rowOff] * qt[rowOff];
    const c1 = zzCoeffs[rowOff + 1] * qt[rowOff + 1];
    const c2 = zzCoeffs[rowOff + 2] * qt[rowOff + 2];
    const c3 = zzCoeffs[rowOff + 3] * qt[rowOff + 3];
    const c4 = zzCoeffs[rowOff + 4] * qt[rowOff + 4];
    const c5 = zzCoeffs[rowOff + 5] * qt[rowOff + 5];
    const c6 = zzCoeffs[rowOff + 6] * qt[rowOff + 6];
    const c7 = zzCoeffs[rowOff + 7] * qt[rowOff + 7];

    if ((c1 | c2 | c3 | c4 | c5 | c6 | c7) === 0) {
      const dc = c0 * IDCT_COS[0];
      scratch[rowOff] = dc;
      scratch[rowOff + 1] = dc;
      scratch[rowOff + 2] = dc;
      scratch[rowOff + 3] = dc;
      scratch[rowOff + 4] = dc;
      scratch[rowOff + 5] = dc;
      scratch[rowOff + 6] = dc;
      scratch[rowOff + 7] = dc;
      continue;
    }

    for (let x = 0; x < 8; x += 1) {
      scratch[rowOff + x] =
        c0 * IDCT_COS[x]
        + c1 * IDCT_COS[8 + x]
        + c2 * IDCT_COS[16 + x]
        + c3 * IDCT_COS[24 + x]
        + c4 * IDCT_COS[32 + x]
        + c5 * IDCT_COS[40 + x]
        + c6 * IDCT_COS[48 + x]
        + c7 * IDCT_COS[56 + x];
    }
  }

  // 2) 列方向 1D IDCT + +128 偏置钳制
  for (let x = 0; x < 8; x += 1) {
    const s0 = scratch[x];
    const s1 = scratch[8 + x];
    const s2 = scratch[16 + x];
    const s3 = scratch[24 + x];
    const s4 = scratch[32 + x];
    const s5 = scratch[40 + x];
    const s6 = scratch[48 + x];
    const s7 = scratch[56 + x];

    for (let y = 0; y < 8; y += 1) {
      const val =
        s0 * IDCT_COS[y]
        + s1 * IDCT_COS[8 + y]
        + s2 * IDCT_COS[16 + y]
        + s3 * IDCT_COS[24 + y]
        + s4 * IDCT_COS[32 + y]
        + s5 * IDCT_COS[40 + y]
        + s6 * IDCT_COS[48 + y]
        + s7 * IDCT_COS[56 + y];
      outBlock[y * 8 + x] = clampByte(val + 128);
    }
  }
}

function decodeScan(data, offset, frame, scanComponents, spectralStart, spectralEnd, successivePrev, successive, restartInterval, dcTables, acTables) {
  let pos = offset;
  let bitBuf = 0;
  let bitCount = 0;
  let eobrun = 0;

  function nextByte() {
    if (pos >= data.length) return 0;
    const b = data[pos++];
    if (b === 0xff) {
      while (pos < data.length && data[pos] === 0xff) pos += 1;
      if (pos >= data.length) return 0;
      const next = data[pos++];
      if (next === 0x00) return 0xff;
      // 遇到非字节填充标记（如 RST 或下个段）：退回标记供外层处理
      pos -= 2;
      return -1;
    }
    return b;
  }

  function fillBits(minBits) {
    while (bitCount < minBits) {
      const b = nextByte();
      if (b < 0) {
        bitBuf = (bitBuf << 8);
        bitCount += 8;
        break;
      }
      bitBuf = (bitBuf << 8) | b;
      bitCount += 8;
    }
  }

  function readBit() {
    if (bitCount === 0) fillBits(1);
    bitCount -= 1;
    return (bitBuf >>> bitCount) & 1;
  }

  function receive(length) {
    if (length === 0) return 0;
    if (bitCount < length) fillBits(length);
    bitCount -= length;
    return (bitBuf >>> bitCount) & ((1 << length) - 1);
  }

  function receiveAndExtend(length) {
    if (length === 0) return 0;
    const n = receive(length);
    return n >= (1 << (length - 1)) ? n : n + ((-1 << length) + 1);
  }

  function decodeHuff(table) {
    if (!table) throw new Error('Missing Huffman table');
    if (bitCount < 8) fillBits(8);
    if (bitCount >= 8) {
      const peek = (bitBuf >>> (bitCount - 8)) & 0xff;
      const sym = table.fastSym[peek];
      if (sym >= 0) {
        bitCount -= table.fastLen[peek];
        return sym;
      }
    }
    let code = 0;
    for (let bits = 1; bits <= 16; bits += 1) {
      code = (code << 1) | readBit();
      if (table.maxCode[bits] >= 0 && code <= table.maxCode[bits]) {
        return table.values[table.valPtr[bits] + (code - table.minCode[bits])];
      }
    }
    return 0;
  }

  function decodeBaselineBlock(comp, coeffs) {
    const dcLen = decodeHuff(dcTables[comp.dcTableId]);
    const diff = receiveAndExtend(dcLen);
    comp.pred += diff;
    coeffs[0] = comp.pred;

    const acTable = acTables[comp.acTableId];
    let k = 1;
    while (k < 64) {
      const rs = decodeHuff(acTable);
      const s = rs & 0x0f;
      const r = rs >>> 4;
      if (s === 0) {
        if (r < 15) break;
        k += 16;
      } else {
        k += r;
        if (k >= 64) break;
        coeffs[DCT_ZIGZAG[k]] = receiveAndExtend(s);
        k += 1;
      }
    }
  }

  function decodeDcFirst(comp, coeffs) {
    const dcLen = decodeHuff(dcTables[comp.dcTableId]);
    const diff = receiveAndExtend(dcLen);
    comp.pred += diff;
    coeffs[0] = comp.pred << successive;
  }

  function decodeDcRefine(_comp, coeffs) {
    coeffs[0] |= readBit() << successive;
  }

  function decodeAcFirst(comp, coeffs) {
    if (eobrun > 0) {
      eobrun -= 1;
      return;
    }
    const acTable = acTables[comp.acTableId];
    let k = spectralStart;
    while (k <= spectralEnd) {
      const rs = decodeHuff(acTable);
      const s = rs & 0x0f;
      const r = rs >>> 4;
      if (s === 0) {
        if (r < 15) {
          eobrun = (1 << r) + receive(r) - 1;
          break;
        }
        k += 16;
      } else {
        k += r;
        if (k > spectralEnd) break;
        coeffs[DCT_ZIGZAG[k]] = receiveAndExtend(s) << successive;
        k += 1;
      }
    }
  }

  function decodeAcRefine(comp, coeffs) {
    const bit = 1 << successive;
    const acTable = acTables[comp.acTableId];
    let k = spectralStart;
    if (eobrun === 0) {
      while (k <= spectralEnd) {
        const rs = decodeHuff(acTable);
        const s = rs & 0x0f;
        let r = rs >>> 4;
        let newVal = 0;
        if (s !== 0) {
          newVal = readBit() ? bit : -bit;
        } else if (r !== 15) {
          eobrun = (1 << r) + receive(r);
          break;
        }
        while (k <= spectralEnd) {
          const z = DCT_ZIGZAG[k];
          if (coeffs[z] !== 0) {
            if (readBit()) {
              if ((coeffs[z] & bit) === 0) {
                coeffs[z] += coeffs[z] > 0 ? bit : -bit;
              }
            }
          } else {
            if (r === 0) {
              if (s !== 0) coeffs[z] = newVal;
              k += 1;
              break;
            }
            r -= 1;
          }
          k += 1;
        }
      }
    }
    if (eobrun > 0) {
      while (k <= spectralEnd) {
        const z = DCT_ZIGZAG[k];
        if (coeffs[z] !== 0) {
          if (readBit()) {
            if ((coeffs[z] & bit) === 0) {
              coeffs[z] += coeffs[z] > 0 ? bit : -bit;
            }
          }
        }
        k += 1;
      }
      eobrun -= 1;
    }
  }

  const isProgressive = frame.progressive;
  let decodeBlockFn;
  if (!isProgressive) {
    decodeBlockFn = decodeBaselineBlock;
  } else if (spectralStart === 0) {
    decodeBlockFn = successivePrev === 0 ? decodeDcFirst : decodeDcRefine;
  } else {
    decodeBlockFn = successivePrev === 0 ? decodeAcFirst : decodeAcRefine;
  }

  for (const c of scanComponents) c.pred = 0;

  let mcuDone = 0;
  let mcuExpected;
  const interleaved = scanComponents.length > 1;

  if (interleaved) {
    mcuExpected = frame.mcusPerLine * frame.mcusPerColumn;
  } else {
    const c = scanComponents[0];
    mcuExpected = c.blocksPerLine * c.blocksPerColumn;
  }

  const handleRestart = () => {
    if (restartInterval <= 0 || mcuDone >= mcuExpected || (mcuDone % restartInterval) !== 0) return;
    bitBuf = 0;
    bitCount = 0;
    eobrun = 0;
    for (const c of scanComponents) c.pred = 0;
    // 跳过可能存在的 0xFF 填充与 RSTn 标记 (0xD0..0xD7)
    while (pos < data.length && data[pos] !== 0xff) pos += 1;
    while (pos + 1 < data.length && data[pos] === 0xff && data[pos + 1] === 0xff) pos += 1;
    if (pos + 1 < data.length && data[pos] === 0xff && data[pos + 1] >= 0xd0 && data[pos + 1] <= 0xd7) {
      pos += 2;
    }
  };

  if (interleaved) {
    for (let mcuRow = 0; mcuRow < frame.mcusPerColumn; mcuRow += 1) {
      for (let mcuCol = 0; mcuCol < frame.mcusPerLine; mcuCol += 1) {
        for (const comp of scanComponents) {
          for (let v = 0; v < comp.v; v += 1) {
            const by = mcuRow * comp.v + v;
            for (let h = 0; h < comp.h; h += 1) {
              const bx = mcuCol * comp.h + h;
              const blockIdx = by * comp.blocksPerLineForMcu + bx;
              const coeffs = comp.blocks[blockIdx];
              if (coeffs) decodeBlockFn(comp, coeffs);
            }
          }
        }
        mcuDone += 1;
        handleRestart();
      }
    }
  } else {
    const comp = scanComponents[0];
    for (let by = 0; by < comp.blocksPerColumn; by += 1) {
      for (let bx = 0; bx < comp.blocksPerLine; bx += 1) {
        const blockIdx = by * comp.blocksPerLineForMcu + bx;
        const coeffs = comp.blocks[blockIdx];
        if (coeffs) decodeBlockFn(comp, coeffs);
        mcuDone += 1;
        handleRestart();
      }
    }
  }

  // 将游标推进到下一个段标记（0xFF 后跟非 0x00）
  while (pos + 1 < data.length) {
    if (data[pos] === 0xff) {
      const next = data[pos + 1];
      if (next !== 0x00 && next !== 0xff) break;
      pos += next === 0x00 ? 2 : 1;
    } else {
      pos += 1;
    }
  }
  return pos;
}

/**
 * 纯 JS 解码 JPEG Buffer 为紧密 RGBA Buffer（width * height * 4）。
 * 若非有效 JPEG、超限尺寸或不受支持的编码模式（如算术编码 / 12-bit），返回 null。
 */
export function decodeJpegToRgba(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;

  const quantTables = new Array(4).fill(null);
  const dcTables = new Array(4).fill(null);
  const acTables = new Array(4).fill(null);
  let restartInterval = 0;
  let adobeTransform = -1;
  let frame = null;

  let pos = 2;
  try {
    while (pos + 1 < buf.length) {
      while (pos < buf.length && buf[pos] !== 0xff) pos += 1;
      while (pos < buf.length && buf[pos] === 0xff) pos += 1;
      if (pos >= buf.length) break;
      const marker = buf[pos++];

      if (marker === 0xd9) break; // EOI
      if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;

      if (pos + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(pos);
      if (segLen < 2 || pos + segLen > buf.length) return null;
      const segEnd = pos + segLen;
      pos += 2;

      if (marker === 0xee && segLen >= 14) {
        // Adobe APP14
        if (
          buf[pos] === 0x41 && buf[pos + 1] === 0x64 && buf[pos + 2] === 0x6f
          && buf[pos + 3] === 0x62 && buf[pos + 4] === 0x65
        ) {
          adobeTransform = buf[pos + 11];
        }
      } else if (marker === 0xdb) {
        // DQT
        let qPos = pos;
        while (qPos < segEnd) {
          const pqTq = buf[qPos++];
          const precision = pqTq >>> 4;
          const tableId = pqTq & 0x0f;
          if (tableId > 3) return null;
          const qt = new Int32Array(64);
          if (precision === 0) {
            if (qPos + 64 > segEnd) return null;
            for (let i = 0; i < 64; i += 1) qt[DCT_ZIGZAG[i]] = buf[qPos++];
          } else if (precision === 1) {
            if (qPos + 128 > segEnd) return null;
            for (let i = 0; i < 64; i += 1) {
              qt[DCT_ZIGZAG[i]] = buf.readUInt16BE(qPos);
              qPos += 2;
            }
          } else {
            return null;
          }
          quantTables[tableId] = qt;
        }
      } else if (marker === 0xc4) {
        // DHT
        let hPos = pos;
        while (hPos < segEnd) {
          const tcTh = buf[hPos++];
          const tableClass = tcTh >>> 4; // 0=DC, 1=AC
          const tableId = tcTh & 0x0f;
          if (tableId > 3 || hPos + 16 > segEnd) return null;
          const lengths = buf.subarray(hPos, hPos + 16);
          hPos += 16;
          let totalSyms = 0;
          for (let i = 0; i < 16; i += 1) totalSyms += lengths[i];
          if (hPos + totalSyms > segEnd) return null;
          const vals = buf.subarray(hPos, hPos + totalSyms);
          hPos += totalSyms;
          const table = buildHuffmanTable(lengths, vals);
          if (tableClass === 0) dcTables[tableId] = table;
          else acTables[tableId] = table;
        }
      } else if (marker === 0xdd) {
        // DRI
        if (segLen >= 4) restartInterval = buf.readUInt16BE(pos);
      } else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        // SOF0 / SOF1 / SOF2
        const precision = buf[pos];
        if (precision !== 8) return null;
        const height = buf.readUInt16BE(pos + 1);
        const width = buf.readUInt16BE(pos + 3);
        const compCount = buf[pos + 5];
        if (width <= 0 || height <= 0 || width > 8192 || height > 8192) return null;
        if (compCount !== 1 && compCount !== 3 && compCount !== 4) return null;
        if (pos + 6 + compCount * 3 > segEnd) return null;

        let maxH = 1;
        let maxV = 1;
        const components = [];
        const compById = new Map();
        for (let i = 0; i < compCount; i += 1) {
          const id = buf[pos + 6 + i * 3];
          const hv = buf[pos + 7 + i * 3];
          const h = hv >>> 4;
          const v = hv & 0x0f;
          const qId = buf[pos + 8 + i * 3];
          if (h < 1 || h > 4 || v < 1 || v > 4 || qId > 3) return null;
          if (h > maxH) maxH = h;
          if (v > maxV) maxV = v;
          const comp = {
            id,
            h,
            v,
            qId,
            dcTableId: 0,
            acTableId: 0,
            pred: 0,
            blocksPerLine: 0,
            blocksPerColumn: 0,
            blocksPerLineForMcu: 0,
            blocks: null,
          };
          components.push(comp);
          compById.set(id, comp);
        }

        const mcusPerLine = Math.ceil(width / (8 * maxH));
        const mcusPerColumn = Math.ceil(height / (8 * maxV));
        // 保护内存：拒绝总像素 > 64MP 的恶意图像
        if (width * height > 67_108_864) return null;

        for (const comp of components) {
          comp.blocksPerLine = Math.ceil((Math.ceil(width / 8) * comp.h) / maxH);
          comp.blocksPerColumn = Math.ceil((Math.ceil(height / 8) * comp.v) / maxV);
          comp.blocksPerLineForMcu = mcusPerLine * comp.h;
          const totalBlocks = mcusPerColumn * comp.v * comp.blocksPerLineForMcu;
          comp.blocks = new Array(totalBlocks);
          for (let b = 0; b < totalBlocks; b += 1) {
            comp.blocks[b] = new Int16Array(64);
          }
        }

        frame = {
          progressive: marker === 0xc2,
          width,
          height,
          maxH,
          maxV,
          mcusPerLine,
          mcusPerColumn,
          components,
          compById,
        };
      } else if (marker === 0xda) {
        // SOS
        if (!frame) return null;
        const scanCompCount = buf[pos];
        if (scanCompCount < 1 || scanCompCount > frame.components.length) return null;
        if (pos + 1 + scanCompCount * 2 + 3 > segEnd) return null;
        const scanComponents = [];
        for (let i = 0; i < scanCompCount; i += 1) {
          const cid = buf[pos + 1 + i * 2];
          const tdTa = buf[pos + 2 + i * 2];
          const comp = frame.compById.get(cid);
          if (!comp) return null;
          comp.dcTableId = tdTa >>> 4;
          comp.acTableId = tdTa & 0x0f;
          scanComponents.push(comp);
        }
        const spectralStart = buf[pos + 1 + scanCompCount * 2];
        const spectralEnd = buf[pos + 2 + scanCompCount * 2];
        const ahAl = buf[pos + 3 + scanCompCount * 2];
        const successivePrev = ahAl >>> 4;
        const successive = ahAl & 0x0f;

        pos = decodeScan(
          buf,
          segEnd,
          frame,
          scanComponents,
          spectralStart,
          spectralEnd,
          successivePrev,
          successive,
          restartInterval,
          dcTables,
          acTables,
        );
        continue;
      } else if (marker >= 0xc3 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        // 不支持的 SOF 类型（无损/差分/算术编码）
        return null;
      }

      pos = segEnd;
    }
  } catch {
    return null;
  }

  if (!frame) return null;

  // 对每个分量执行 8x8 IDCT，展开为平面采样缓冲区
  const planes = [];
  const scratch = new Float64Array(64);
  const blockOut = new Uint8Array(64);
  for (const comp of frame.components) {
    const qt = quantTables[comp.qId];
    if (!qt) return null;
    const planeW = comp.blocksPerLine * 8;
    const planeH = comp.blocksPerColumn * 8;
    const plane = new Uint8Array(planeW * planeH);
    for (let by = 0; by < comp.blocksPerColumn; by += 1) {
      for (let bx = 0; bx < comp.blocksPerLine; bx += 1) {
        const coeffs = comp.blocks[by * comp.blocksPerLineForMcu + bx];
        idct8x8(coeffs, qt, blockOut, scratch);
        const baseY = by * 8;
        const baseX = bx * 8;
        for (let py = 0; py < 8; py += 1) {
          const dstOff = (baseY + py) * planeW + baseX;
          plane.set(blockOut.subarray(py * 8, py * 8 + 8), dstOff);
        }
      }
    }
    planes.push({
      data: plane,
      width: planeW,
      height: planeH,
      scaleX: comp.h / frame.maxH,
      scaleY: comp.v / frame.maxV,
    });
    // 尽早释放系数块数组以降低大分辨率峰值内存
    comp.blocks = null;
  }

  const { width, height } = frame;
  const rgba = Buffer.allocUnsafe(width * height * 4);
  const nComp = planes.length;

  if (nComp === 1) {
    const p0 = planes[0];
    for (let y = 0; y < height; y += 1) {
      const rowOff = y * p0.width;
      let d = y * width * 4;
      for (let x = 0; x < width; x += 1) {
        const g = p0.data[rowOff + x];
        rgba[d] = g;
        rgba[d + 1] = g;
        rgba[d + 2] = g;
        rgba[d + 3] = 255;
        d += 4;
      }
    }
  } else if (nComp === 3) {
    const p0 = planes[0];
    const p1 = planes[1];
    const p2 = planes[2];
    const isRgb = adobeTransform === 0
      || (frame.components[0].id === 82 && frame.components[1].id === 71 && frame.components[2].id === 66);
    const sameSampling = p0.scaleX === 1 && p0.scaleY === 1 && p1.scaleX === 1 && p1.scaleY === 1 && p2.scaleX === 1 && p2.scaleY === 1;

    for (let y = 0; y < height; y += 1) {
      const y0 = sameSampling ? y : Math.min(p0.height - 1, (y * p0.scaleY) | 0);
      const y1 = sameSampling ? y : Math.min(p1.height - 1, (y * p1.scaleY) | 0);
      const y2 = sameSampling ? y : Math.min(p2.height - 1, (y * p2.scaleY) | 0);
      const r0 = y0 * p0.width;
      const r1 = y1 * p1.width;
      const r2 = y2 * p2.width;
      let d = y * width * 4;
      for (let x = 0; x < width; x += 1) {
        const c0 = p0.data[r0 + (sameSampling ? x : Math.min(p0.width - 1, (x * p0.scaleX) | 0))];
        const c1 = p1.data[r1 + (sameSampling ? x : Math.min(p1.width - 1, (x * p1.scaleX) | 0))];
        const c2 = p2.data[r2 + (sameSampling ? x : Math.min(p2.width - 1, (x * p2.scaleX) | 0))];
        if (isRgb) {
          rgba[d] = c0;
          rgba[d + 1] = c1;
          rgba[d + 2] = c2;
        } else {
          const cb = c1 - 128;
          const cr = c2 - 128;
          rgba[d] = clampByte(c0 + 1.402 * cr);
          rgba[d + 1] = clampByte(c0 - 0.344136 * cb - 0.714136 * cr);
          rgba[d + 2] = clampByte(c0 + 1.772 * cb);
        }
        rgba[d + 3] = 255;
        d += 4;
      }
    }
  } else {
    // 4 通道 CMYK / YCCK
    const p0 = planes[0];
    const p1 = planes[1];
    const p2 = planes[2];
    const p3 = planes[3];
    const isYcck = adobeTransform === 2;
    for (let y = 0; y < height; y += 1) {
      const r0 = Math.min(p0.height - 1, (y * p0.scaleY) | 0) * p0.width;
      const r1 = Math.min(p1.height - 1, (y * p1.scaleY) | 0) * p1.width;
      const r2 = Math.min(p2.height - 1, (y * p2.scaleY) | 0) * p2.width;
      const r3 = Math.min(p3.height - 1, (y * p3.scaleY) | 0) * p3.width;
      let d = y * width * 4;
      for (let x = 0; x < width; x += 1) {
        let c = p0.data[r0 + Math.min(p0.width - 1, (x * p0.scaleX) | 0)];
        let m = p1.data[r1 + Math.min(p1.width - 1, (x * p1.scaleX) | 0)];
        let yy = p2.data[r2 + Math.min(p2.width - 1, (x * p2.scaleX) | 0)];
        const k = p3.data[r3 + Math.min(p3.width - 1, (x * p3.scaleX) | 0)];
        if (isYcck) {
          const cb = m - 128;
          const cr = yy - 128;
          const rVal = clampByte(c + 1.402 * cr);
          const gVal = clampByte(c - 0.344136 * cb - 0.714136 * cr);
          const bVal = clampByte(c + 1.772 * cb);
          c = 255 - rVal;
          m = 255 - gVal;
          yy = 255 - bVal;
        }
        rgba[d] = clampByte((c * k) / 255);
        rgba[d + 1] = clampByte((m * k) / 255);
        rgba[d + 2] = clampByte((yy * k) / 255);
        rgba[d + 3] = 255;
        d += 4;
      }
    }
  }

  return { width, height, rgba };
}
