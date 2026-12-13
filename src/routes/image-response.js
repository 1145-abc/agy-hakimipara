import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

export const JSON_IMAGE_INLINE_MAX_BYTES = 192 * 1024;
export const JSON_IMAGE_CHUNK_BYTES = 255 * 1024; // 3 字节整数倍 (261120 % 3 === 0)，保证非末块 Base64 无 '=' 填充，拼接 100% 无损一致

function sendImageJson({ url, sendJson, id, mimeType, extraMeta = {} }, size, read) {
  const totalChunks = Math.max(1, Math.ceil(size / JSON_IMAGE_CHUNK_BYTES));
  const rawChunk = url.searchParams.get('chunk');
  if (rawChunk !== null && rawChunk !== '') {
    const trimmed = String(rawChunk).trim();
    if (!/^\d+$/.test(trimmed)) {
      sendJson({ ok: false, error: '无效的分块索引 chunk', totalChunks }, 400);
      return;
    }
    const chunkIdx = Number(trimmed);
    if (!Number.isInteger(chunkIdx) || chunkIdx < 0 || chunkIdx >= totalChunks) {
      sendJson({ ok: false, error: `分块索引越界: ${chunkIdx} (共 ${totalChunks} 块)`, totalChunks }, 400);
      return;
    }
    const start = chunkIdx * JSON_IMAGE_CHUNK_BYTES;
    return read(start, Math.min(size - start, JSON_IMAGE_CHUNK_BYTES), slice => sendJson({
      ok: true,
      ...(id !== undefined ? { id } : {}),
      mimeType,
      chunked: true,
      chunk: chunkIdx,
      totalChunks,
      bytes: size,
      data: slice.toString('base64'),
    }));
  }
  if (size <= JSON_IMAGE_INLINE_MAX_BYTES) {
    return read(0, size, buffer => sendJson({
      ok: true,
      ...(id !== undefined ? { id } : {}),
      mimeType,
      bytes: size,
      ...extraMeta,
      dataUrl: `data:${mimeType};base64,${buffer.toString('base64')}`,
    }));
  }
  sendJson({
    ok: true,
    ...(id !== undefined ? { id } : {}),
    mimeType,
    chunked: true,
    bytes: size,
    chunkBytes: JSON_IMAGE_CHUNK_BYTES,
    totalChunks,
    ...extraMeta,
  });
}

export function sendChunkableImageJson(options) {
  const { buffer } = options;
  return sendImageJson(options, buffer.length, (start, length, send) => send(buffer.subarray(start, start + length)));
}

async function readPart(file, offset, length) {
  const buffer = Buffer.allocUnsafe(length);
  for (let done = 0; done < length;) {
    const { bytesRead } = await file.read(buffer, done, length - done, offset + done);
    if (!bytesRead) throw new Error('图片内容发生变化，请刷新重试');
    done += bytesRead;
  }
  return buffer;
}

// Keep one file descriptor for metadata and data during asset replacement.
export async function sendImageFile({ req, res, path, url, sendJson, id, mimeType, cacheControl,
  asJson = false, detectMime, maxBytes, extraMeta, inline = false }) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    const size = stat.size;
    if (!stat.isFile() || (maxBytes && (!size || size > maxBytes))) throw new Error('图片文件无效或超出限制');
    if (detectMime) mimeType = detectMime(await readPart(file, 0, Math.min(12, size))) || mimeType;
    if (!mimeType) throw new Error('无法识别图片格式');
    if (asJson && inline) {
      const data = await readPart(file, 0, size);
      sendJson({ ok: true, ...extraMeta, mimeType, bytes: size, dataUrl: 'data:' + mimeType + ';base64,' + data.toString('base64') });
      return;
    }
    if (asJson) {
      await sendImageJson({ url, sendJson, id, mimeType, extraMeta }, size, async (start, length, send) => {
        send(await readPart(file, start, length));
      });
      return;
    }
    const tag = 'W/"' + createHash('sha256').update([stat.dev, stat.ino, size, stat.mtimeMs, stat.ctimeMs].join('-')).digest('hex') + '"';
    const headers = { 'cache-control': cacheControl, etag: tag, 'x-content-type-options': 'nosniff' };
    const tags = String(req.headers?.['if-none-match'] || '').split(',').map(s => s.trim());
    if (tags.includes('*') || tags.includes(tag) || tags.includes(tag.slice(2))) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, { ...headers, 'content-type': mimeType, 'content-length': size });
    if (!size || typeof res.write !== 'function') {
      res.end(await readPart(file, 0, size));
      return;
    }
    await pipeline(file.createReadStream({ start: 0, end: size - 1, autoClose: false }), res);
  } catch (err) {
    if (!res?.headersSent && !res?.destroyed) throw err;
    res.destroy?.();
  } finally {
    await file.close();
  }
}
