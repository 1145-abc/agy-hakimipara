import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

function sanitizeZipEntryPath(rawName) {
  const normalized = String(rawName || '').replace(/\\/g, '/');
  if (!normalized || normalized.includes('\0') || normalized.startsWith('/')) {
    throw new Error(`ZIP 条目路径非法: ${rawName}`);
  }
  if (/^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`ZIP 条目包含盘符: ${rawName}`);
  }
  const parts = normalized.split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..')) {
    throw new Error(`ZIP 条目禁止目录穿越: ${rawName}`);
  }
  return {
    relParts: parts,
    isDir: normalized.endsWith('/'),
  };
}

/**
 * Extract a standard ZIP archive safely into destDir (pure Node, no child_process).
 */
export function extractZipBuffer(zipBuffer, destDir) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  if (buf.length < 22) {
    throw new Error('无效 ZIP 文件（体积过小）');
  }

  let eocdOff = -1;
  const minOff = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOff; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff < 0) {
    throw new Error('找不到 ZIP 中央目录结束标记');
  }

  const totalEntries = buf.readUInt16LE(eocdOff + 10);
  const cdSize = buf.readUInt32LE(eocdOff + 12);
  const cdOffset = buf.readUInt32LE(eocdOff + 16);
  if (cdOffset + cdSize > eocdOff) {
    throw new Error('ZIP 中央目录偏移越界');
  }

  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });
  const extracted = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOffset + cdSize || buf.readUInt32LE(cursor) !== CEN_SIG) {
      throw new Error('ZIP 中央目录条目损坏');
    }
    const flags = buf.readUInt16LE(cursor + 8);
    if (flags & 0x0001) {
      throw new Error('不支持加密的 ZIP 压缩包');
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compSize = buf.readUInt32LE(cursor + 20);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOff = buf.readUInt32LE(cursor + 42);
    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    const { relParts, isDir } = sanitizeZipEntryPath(rawName);
    if (!relParts.length) continue;

    const targetPath = path.resolve(resolvedDest, ...relParts);
    const relCheck = path.relative(resolvedDest, targetPath);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error(`ZIP 解压路径越界: ${rawName}`);
    }

    if (isDir) {
      fs.mkdirSync(targetPath, { recursive: true });
      continue;
    }

    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== LOC_SIG) {
      throw new Error(`ZIP 本地文件头损坏: ${rawName}`);
    }
    const locNameLen = buf.readUInt16LE(localOff + 26);
    const locExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + locNameLen + locExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) {
      throw new Error(`ZIP 条目数据越界: ${rawName}`);
    }
    const compSlice = buf.subarray(dataStart, dataEnd);
    let content;
    if (method === 0) {
      content = compSlice;
    } else if (method === 8) {
      content = zlib.inflateRawSync(compSlice);
    } else {
      throw new Error(`不支持的 ZIP 压缩算法 (${method}): ${rawName}`);
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content);
    extracted.push(relParts.join('/'));
  }

  return extracted;
}
