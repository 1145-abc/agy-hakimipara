/**
 * 原生音视频媒体处理与受控缓存模块 (src/native-media.js)
 *
 * 为 Antigravity 客户端 `read_file` 原生看视频 / 听音频提供安全可控的本地介质准备：
 * - 魔数校验 + 固定内容哈希命名 (`vid_<sha1_16>.mp4` / `aud_<sha1_16>.mp3`)；
 * - 硬性时长 / 分辨率 / 帧率 / 体积压缩护栏（依赖 `resolveFfmpeg()`，无 ffmpeg 时对合规直传容器放行）；
 * - 可选 3×3 九宫格雪碧图提取（供 `mode="grid"` 或无原生视频能力的 CLI 场景降级）；
 * - 定期自动裁剪过期与超配额缓存文件，防止磁盘膨胀。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto, { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolveFfmpeg } from './voice-core.js';

export const NATIVE_VIDEO_DEFAULTS = Object.freeze({
  maxSeconds: 90,
  maxBytes: 8 * 1024 * 1024,
  maxHeight: 480,
  fps: 8,
  timeoutMs: 35_000,
});

export const NATIVE_AUDIO_DEFAULTS = Object.freeze({
  maxSeconds: 600,
  maxBytes: 16 * 1024 * 1024,
  timeoutMs: 45_000,
});

export function detectVideoFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  // MP4 / MOV: box size(4) + 'ftyp'
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12).toLowerCase();
    return brand.startsWith('qt') ? '.mov' : '.mp4';
  }
  // WebM / MKV: EBML header 1A 45 DF A3
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return '.webm';
  }
  // AVI: RIFF....AVI
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'AVI ') {
    return '.avi';
  }
  return '';
}

export function detectAudioFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return '';
  // MP3: 'ID3' or MPEG Audio Frame sync (FF FB / FF F3 / FF F2 / FF E3)
  if (
    buf.toString('ascii', 0, 3) === 'ID3'
    || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)
  ) {
    return '.mp3';
  }
  // WAV: RIFF....WAVE
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    return '.wav';
  }
  // OGG: OggS
  if (buf.toString('ascii', 0, 4) === 'OggS') return '.ogg';
  // FLAC: fLaC
  if (buf.toString('ascii', 0, 4) === 'fLaC') return '.flac';
  // M4A / AAC MP4: ....ftyp
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') return '.m4a';
  // AMR: #!AMR
  if (buf.length >= 5 && buf.toString('ascii', 0, 5) === '#!AMR') return '.amr';
  // Tencent QQ SILK v3: \x02#!SILK_V3 or #!SILK_V3
  if (
    (buf.length >= 9 && buf.toString('ascii', 0, 6) === '#!SILK')
    || (buf.length >= 10 && buf[0] === 0x02 && buf.toString('ascii', 1, 7) === '#!SILK')
  ) {
    return '.silk';
  }
  return '';
}

const CACHE_FILE_RE = /^(?:vid|aud)_[0-9a-f]{12,40}(?:_s\d+_t\d+)?\.(?:mp4|webm|mov|mp3|wav|m4a|ogg|aac)$/i;

/**
 * 清理受控音视频缓存目录中的过期或超总容量上限的文件。
 */
export function pruneMediaCache(
  cacheDir,
  { maxAgeMs = 2 * 3600 * 1000, maxTotalBytes = 120 * 1024 * 1024, nowMs = Date.now() } = {},
) {
  if (!cacheDir || !fs.existsSync(cacheDir)) return { removed: 0, remaining: 0, totalBytes: 0 };
  const files = [];
  for (const ent of fs.readdirSync(cacheDir, { withFileTypes: true })) {
    if (!ent.isFile() || !CACHE_FILE_RE.test(ent.name)) continue;
    const full = path.join(cacheDir, ent.name);
    try {
      const st = fs.statSync(full);
      files.push({ full, size: st.size, mtimeMs: st.mtimeMs });
    } catch {}
  }

  let removed = 0;
  const kept = [];
  for (const f of files) {
    if (maxAgeMs > 0 && nowMs - f.mtimeMs > maxAgeMs) {
      try {
        fs.unlinkSync(f.full);
        removed += 1;
      } catch {}
    } else {
      kept.push(f);
    }
  }

  kept.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let totalBytes = 0;
  let remaining = 0;
  for (const f of kept) {
    if (totalBytes + f.size <= maxTotalBytes) {
      totalBytes += f.size;
      remaining += 1;
    } else {
      try {
        fs.unlinkSync(f.full);
        removed += 1;
      } catch {}
    }
  }

  return { removed, remaining, totalBytes };
}

let activeFfmpegJobs = 0;
const ffmpegWaiters = [];

function withFfmpegSlot(taskFn) {
  return new Promise((resolve, reject) => {
    const start = () => {
      activeFfmpegJobs += 1;
      Promise.resolve()
        .then(taskFn)
        .then(resolve, reject)
        .finally(() => {
          activeFfmpegJobs = Math.max(0, activeFfmpegJobs - 1);
          const next = ffmpegWaiters.shift();
          if (next) next();
        });
    };
    if (activeFfmpegJobs < 2) start();
    else ffmpegWaiters.push(start);
  });
}

function runFfmpegAsync(ffmpegPath, args, timeoutMs) {
  return withFfmpegSlot(() => new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let proc;
    try {
      const ffStr = String(ffmpegPath || '');
      const useWinCmdShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(ffStr);
      const isJsScript = /\.(?:m?js|cjs)$/i.test(ffStr);
      proc = useWinCmdShell
        ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', ffmpegPath, ...args], {
          stdio: 'ignore',
          windowsHide: true,
        })
        : spawn(isJsScript ? process.execPath : ffmpegPath, isJsScript ? [ffmpegPath, ...args] : args, {
          stdio: 'ignore',
          windowsHide: true,
        });
    } catch {
      resolve({ status: -1 });
      return;
    }
    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ status: typeof code === 'number' ? code : -1 });
    };
    timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      finish(-1);
    }, Math.max(1000, Number(timeoutMs) || 35_000));
    timer.unref?.();
    proc.on('error', () => finish(-1));
    proc.on('close', (code) => finish(code));
  }));
}

function atomicWriteBuffer(targetPath, buffer) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, buffer, { mode: 0o600 });
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

/**
 * 准备可直接供 Antigravity `read_file` 原生观看的视频文件。
 */
export async function prepareNativeVideoFile({
  buffer,
  cacheDir,
  maxSeconds = NATIVE_VIDEO_DEFAULTS.maxSeconds,
  maxBytes = NATIVE_VIDEO_DEFAULTS.maxBytes,
  maxHeight = NATIVE_VIDEO_DEFAULTS.maxHeight,
  fps = NATIVE_VIDEO_DEFAULTS.fps,
  ffmpegPath = '',
} = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, error: '视频内容为空' };
  }
  const detectedExt = detectVideoFormat(buffer);
  if (!detectedExt) {
    return { ok: false, error: '不支持的视频容器格式（未命中 MP4/MOV/WebM/AVI 魔数）' };
  }
  if (!cacheDir) return { ok: false, error: '未指定受控缓存目录 cacheDir' };

  fs.mkdirSync(cacheDir, { recursive: true });
  pruneMediaCache(cacheDir);

  const hash = createHash('sha1').update(buffer).digest('hex').slice(0, 16);
  const directCacheExt = detectedExt === '.webm' || detectedExt === '.mov' ? detectedExt : '.mp4';
  const cachedMp4 = path.resolve(cacheDir, `vid_${hash}.mp4`);
  const cachedDirect = path.resolve(cacheDir, `vid_${hash}${directCacheExt}`);

  if (fs.existsSync(cachedMp4)) {
    const st = fs.statSync(cachedMp4);
    if (st.size > 0 && st.size <= maxBytes) {
      return { ok: true, filePath: cachedMp4, mimeType: 'video/mp4', bytes: st.size, fromCache: true, transcoded: true };
    }
  }
  if (fs.existsSync(cachedDirect)) {
    const st = fs.statSync(cachedDirect);
    if (st.size > 0 && st.size <= maxBytes) {
      return { ok: true, filePath: cachedDirect, mimeType: detectedExt === '.webm' ? 'video/webm' : 'video/mp4', bytes: st.size, fromCache: true, transcoded: false };
    }
  }

  const ff = ffmpegPath || resolveFfmpeg();
  if (ff) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-nvid-'));
    const inFile = path.join(tmpDir, `in${detectedExt}`);
    const outFile = path.join(tmpDir, 'out.mp4');
    try {
      fs.writeFileSync(inFile, buffer);
      const runPass = (h, targetFps, crf) => runFfmpegAsync(
        ff,
        [
          '-y', '-v', 'error',
          '-t', String(maxSeconds),
          '-i', inFile,
          '-vf', `scale=-2:'min(${h},ih)',fps=${targetFps}`,
          '-c:v', 'libx264',
          '-preset', 'veryfast',
          '-crf', String(crf),
          '-pix_fmt', 'yuv420p',
          '-c:a', 'aac',
          '-ac', '1',
          '-b:a', '48k',
          '-movflags', '+faststart',
          outFile,
        ],
        NATIVE_VIDEO_DEFAULTS.timeoutMs,
      );

      let res = await runPass(maxHeight, fps, 30);
      if (res.status === 0 && fs.existsSync(outFile)) {
        let outStat = fs.statSync(outFile);
        if (outStat.size > maxBytes) {
          res = await runPass(360, 4, 34);
          if (res.status === 0 && fs.existsSync(outFile)) {
            outStat = fs.statSync(outFile);
          }
        }
        if (outStat.size > 0 && outStat.size <= maxBytes) {
          atomicWriteBuffer(cachedMp4, fs.readFileSync(outFile));
          return {
            ok: true,
            filePath: cachedMp4,
            mimeType: 'video/mp4',
            bytes: outStat.size,
            fromCache: false,
            transcoded: true,
            maxSecondsApplied: maxSeconds,
          };
        }
      }
    } catch {}
    finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  // 无 ffmpeg 或转码未能缩到更小时：若原视频是浏览器原生支持的 mp4/webm/mov 且体积达标，直接落盘复用
  if ((detectedExt === '.mp4' || detectedExt === '.webm' || detectedExt === '.mov') && buffer.length <= maxBytes) {
    atomicWriteBuffer(cachedDirect, buffer);
    return {
      ok: true,
      filePath: cachedDirect,
      mimeType: detectedExt === '.webm' ? 'video/webm' : (detectedExt === '.mov' ? 'video/quicktime' : 'video/mp4'),
      bytes: buffer.length,
      fromCache: false,
      transcoded: false,
    };
  }

  return {
    ok: false,
    error: `视频体积 (${Math.round(buffer.length / 1024)}KB) 超过原生上限 (${Math.round(maxBytes / 1024)}KB) 且未能压缩成功，可尝试 mode="grid" 抽取九宫格画面`,
  };
}

/**
 * 兜底/九宫格模式：从视频抽取 9 帧拼成 3×3 JPEG 雪碧图。
 */
export async function extractVideoStoryboardGrid({ buffer, ffmpegPath = '', tileWidth = 320 } = {}) {
  const ff = ffmpegPath || resolveFfmpeg();
  if (!ff) return { ok: false, error: '未检测到 ffmpeg，无法抽取视频九宫格画面' };
  const ext = detectVideoFormat(buffer) || '.mp4';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-grid-'));
  const inFile = path.join(tmpDir, `in${ext}`);
  const outFile = path.join(tmpDir, 'grid.jpg');
  try {
    fs.writeFileSync(inFile, buffer);
    const res = await runFfmpegAsync(
      ff,
      [
        '-y', '-v', 'error',
        '-i', inFile,
        '-frames:v', '1',
        '-vf', `fps=1/3,scale=${tileWidth}:-1,tile=3x3:padding=2:color=black`,
        '-q:v', '4',
        outFile,
      ],
      NATIVE_VIDEO_DEFAULTS.timeoutMs,
    );
    if (res.status === 0 && fs.existsSync(outFile)) {
      const outBuf = fs.readFileSync(outFile);
      if (outBuf.length > 0) {
        return { ok: true, mimeType: 'image/jpeg', data: outBuf.toString('base64'), bytes: outBuf.length };
      }
    }
    return { ok: false, error: 'ffmpeg 抽帧九宫格失败' };
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * 准备可直接供 Antigravity `read_file` 原生收听的音频文件。
 */
export async function prepareNativeAudioFile({
  buffer,
  cacheDir,
  startSec = 0,
  maxSeconds = NATIVE_AUDIO_DEFAULTS.maxSeconds,
  maxBytes = NATIVE_AUDIO_DEFAULTS.maxBytes,
  ffmpegPath = '',
} = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, error: '音频内容为空' };
  }
  const detectedExt = detectAudioFormat(buffer);
  if (!detectedExt) {
    return { ok: false, error: '不支持的音频容器格式（未命中 MP3/WAV/OGG/FLAC/M4A/AMR/SILK 魔数）' };
  }
  if (!cacheDir) return { ok: false, error: '未指定受控缓存目录 cacheDir' };

  fs.mkdirSync(cacheDir, { recursive: true });
  pruneMediaCache(cacheDir);

  const cleanStartSec = Number.isFinite(Number(startSec)) && Number(startSec) > 0
    ? Math.min(3600, Math.round(Number(startSec) * 10) / 10)
    : 0;
  const parsedMaxSec = Number(maxSeconds);
  const isUnlimitedDuration = !Number.isFinite(parsedMaxSec) || parsedMaxSec <= 0;
  const effectiveMaxSec = isUnlimitedDuration ? 0 : Math.round(parsedMaxSec);
  const hash = createHash('sha1').update(buffer).digest('hex').slice(0, 16);
  const clipSuffix = (cleanStartSec > 0 || effectiveMaxSec !== NATIVE_AUDIO_DEFAULTS.maxSeconds)
    ? `_s${Math.round(cleanStartSec)}_t${effectiveMaxSec}`
    : '';
  const cachedMp3 = path.resolve(cacheDir, `aud_${hash}${clipSuffix}.mp3`);
  const directExt = ['.mp3', '.wav', '.ogg', '.m4a', '.aac'].includes(detectedExt) ? detectedExt : '';
  const cachedDirect = (directExt && cleanStartSec === 0 && (isUnlimitedDuration || effectiveMaxSec === NATIVE_AUDIO_DEFAULTS.maxSeconds))
    ? path.resolve(cacheDir, `aud_${hash}${directExt}`)
    : '';

  if (fs.existsSync(cachedMp3)) {
    const st = fs.statSync(cachedMp3);
    if (st.size > 0 && st.size <= maxBytes) {
      return {
        ok: true,
        filePath: cachedMp3,
        mimeType: 'audio/mpeg',
        bytes: st.size,
        fromCache: true,
        transcoded: true,
        startSecApplied: cleanStartSec,
        maxSecondsApplied: effectiveMaxSec,
      };
    }
  }
  if (cachedDirect && fs.existsSync(cachedDirect)) {
    const st = fs.statSync(cachedDirect);
    if (st.size > 0 && st.size <= maxBytes) {
      return { ok: true, filePath: cachedDirect, mimeType: `audio/${directExt.slice(1)}`, bytes: st.size, fromCache: true, transcoded: false };
    }
  }

  const ff = ffmpegPath || resolveFfmpeg();
  if (ff && detectedExt !== '.silk') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-naud-'));
    const inFile = path.join(tmpDir, `in${detectedExt}`);
    const outFile = path.join(tmpDir, 'out.mp3');
    try {
      fs.writeFileSync(inFile, buffer);
      let appliedStart = cleanStartSec;
      const buildFfmpegArgs = (seekSec) => [
        '-y', '-v', 'error',
        ...(seekSec > 0 ? ['-ss', String(seekSec)] : []),
        ...(effectiveMaxSec > 0 ? ['-t', String(effectiveMaxSec)] : []),
        '-i', inFile,
        '-vn',
        '-ac', '1',
        '-ar', '22050',
        '-b:a', '64k',
        outFile,
      ];
      let res = await runFfmpegAsync(ff, buildFfmpegArgs(appliedStart), NATIVE_AUDIO_DEFAULTS.timeoutMs);
      let validOut = res.status === 0 && fs.existsSync(outFile) && fs.statSync(outFile).size >= 1024;
      // 若音源是 30 秒试听片段而 startSec 超出总长，自动回退到从 0 秒截取
      if (!validOut && appliedStart > 0) {
        try { if (fs.existsSync(outFile)) fs.unlinkSync(outFile); } catch {}
        appliedStart = 0;
        res = await runFfmpegAsync(ff, buildFfmpegArgs(0), NATIVE_AUDIO_DEFAULTS.timeoutMs);
        validOut = res.status === 0 && fs.existsSync(outFile) && fs.statSync(outFile).size > 0;
      }
      if (res.status === 0 && fs.existsSync(outFile)) {
        const outStat = fs.statSync(outFile);
        if (outStat.size > 0 && outStat.size <= maxBytes) {
          atomicWriteBuffer(cachedMp3, fs.readFileSync(outFile));
          return {
            ok: true,
            filePath: cachedMp3,
            mimeType: 'audio/mpeg',
            bytes: outStat.size,
            fromCache: false,
            transcoded: true,
            startSecApplied: appliedStart,
            maxSecondsApplied: effectiveMaxSec,
          };
        }
      }
    } catch {}
    finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  if (cachedDirect && buffer.length <= maxBytes) {
    atomicWriteBuffer(cachedDirect, buffer);
    const mimeMap = {
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.ogg': 'audio/ogg',
      '.m4a': 'audio/mp4',
      '.aac': 'audio/aac',
    };
    return {
      ok: true,
      filePath: cachedDirect,
      mimeType: mimeMap[directExt] || 'audio/mpeg',
      bytes: buffer.length,
      fromCache: false,
      transcoded: false,
    };
  }

  return {
    ok: false,
    error: detectedExt === '.silk'
      ? 'QQ 返回了未解码 SILK 语音流，请在 OneBot 网关（NapCat/OpenQQ）开启 mp3 转码返回，或参考上方转写文本'
      : `音频体积 (${Math.round(buffer.length / 1024)}KB) 超过原生上限 (${Math.round(maxBytes / 1024)}KB) 且未能转码为 MP3`,
  };
}
