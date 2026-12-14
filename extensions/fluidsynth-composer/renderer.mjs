/**
 * FluidSynth + FFmpeg 音频渲染与用户显式授权 OneBot HTTP 投递模块 (renderer.mjs)
 *
 * 安全边界：
 * - 不修改或绕过控制台守卫；仅在用户显式开启授权开关后调用本机回环 OneBot HTTP 接口
 * - 投递文件路径严格校验位于 outputDir 目录内，限制后缀与体积（<= 20MB）
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const ALLOWED_AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.flac']);
const ALLOWED_MIDI_EXTS = new Set(['.mid', '.midi']);

function isInsideDir(baseDir, targetPath) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export async function renderMidiToAudio({
  midiPath,
  soundfontPath,
  fluidSynthBin,
  ffmpegBin = '',
  outputDir,
  baseName,
  exportMp3 = true,
}) {
  if (!fluidSynthBin || !fs.existsSync(fluidSynthBin)) {
    throw new Error('未找到 FluidSynth 可执行文件，请先在安装引导中下载 FluidSynth 引擎');
  }
  if (!soundfontPath || !fs.existsSync(soundfontPath)) {
    throw new Error('未找到 SoundFont 音色库 (.sf2 / .sf3)，请先下载开源音色库');
  }
  if (!midiPath || !fs.existsSync(midiPath)) {
    throw new Error(`MIDI 文件不存在: ${midiPath}`);
  }

  fs.mkdirSync(outputDir, { recursive: true });
  const rawWavPath = path.join(outputDir, `.raw_${baseName}_${Date.now()}.wav`);
  const finalWavPath = path.join(outputDir, `${baseName}.wav`);
  const finalMp3Path = path.join(outputDir, `${baseName}.mp3`);

  const fsArgs = [
    '-n',
    '-i',
    '-q',
    '-T', 'wav',
    '-F', rawWavPath,
    '-r', '44100',
    '-g', '0.65',
    '-o', 'synth.reverb.active=1',
    '-o', 'synth.reverb.room-size=0.72',
    '-o', 'synth.reverb.damp=0.45',
    '-o', 'synth.reverb.width=0.8',
    '-o', 'synth.reverb.level=0.55',
    '-o', 'synth.chorus.active=1',
    '-o', 'synth.chorus.level=0.35',
    soundfontPath,
    midiPath,
  ];

  try {
    await execFileAsync(fluidSynthBin, fsArgs, {
      cwd: path.dirname(fluidSynthBin),
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (err) {
    try { fs.rmSync(rawWavPath, { force: true }); } catch {}
    const detail = String(err?.stderr || err?.message || err).slice(0, 240);
    throw new Error(`FluidSynth 渲染失败: ${detail}`);
  }

  if (!fs.existsSync(rawWavPath) || fs.statSync(rawWavPath).size < 44) {
    try { fs.rmSync(rawWavPath, { force: true }); } catch {}
    throw new Error('FluidSynth 未输出有效 WAV 音频');
  }

  if (exportMp3 && ffmpegBin && fs.existsSync(ffmpegBin)) {
    try {
      await execFileAsync(
        ffmpegBin,
        [
          '-y',
          '-i', rawWavPath,
          '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11',
          '-c:a', 'libmp3lame',
          '-b:a', '192k',
          finalMp3Path,
        ],
        {
          timeout: 45_000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        },
      );
      if (fs.existsSync(finalMp3Path) && fs.statSync(finalMp3Path).size > 256) {
        try { fs.rmSync(rawWavPath, { force: true }); } catch {}
        return {
          audioPath: finalMp3Path,
          format: 'mp3',
          sizeBytes: fs.statSync(finalMp3Path).size,
        };
      }
    } catch {
      // FFmpeg 转码失败时自动保留 WAV 兜底，不中断出曲
    }
  }

  if (fs.existsSync(finalWavPath)) {
    try { fs.rmSync(finalWavPath, { force: true }); } catch {}
  }
  fs.renameSync(rawWavPath, finalWavPath);
  return {
    audioPath: finalWavPath,
    format: 'wav',
    sizeBytes: fs.statSync(finalWavPath).size,
  };
}

export function isAllowedOneBotUrl(rawUrl, allowNonLoopback = false) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (allowNonLoopback) return true;
    const host = u.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function parseSessionTarget(sessionKey) {
  const raw = String(sessionKey || '').trim();
  const groupMatch = /^(?:qq:)?group:(\d{4,20})$/i.exec(raw);
  if (groupMatch) return { kind: 'group', id: groupMatch[1] };
  const privMatch = /^(?:qq:)?private:(\d{4,20})$/i.exec(raw);
  if (privMatch) return { kind: 'private', id: privMatch[1] };
  return null;
}

export async function callOneBotApi({
  onebotHttpUrl,
  accessToken = '',
  action,
  body = {},
  allowNonLoopback = false,
  timeoutMs = 20_000,
}) {
  if (!isAllowedOneBotUrl(onebotHttpUrl, allowNonLoopback)) {
    throw new Error('OneBot HTTP 地址无效或不是本机回环地址 (127.0.0.1 / localhost)');
  }
  const cleanAction = String(action || '').replace(/^\/+/, '');
  const endpoint = new URL(cleanAction, onebotHttpUrl.endsWith('/') ? onebotHttpUrl : `${onebotHttpUrl}/`).href;
  const headers = { 'content-type': 'application/json' };
  const tok = String(accessToken || '').trim();
  if (tok) headers.authorization = `Bearer ${tok}`;

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await resp.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  if (!resp.ok) {
    throw new Error(`OneBot HTTP ${resp.status}: ${String(parsed?.message || text).slice(0, 160)}`);
  }
  if (parsed && typeof parsed.retcode === 'number' && parsed.retcode !== 0) {
    throw new Error(`OneBot ${cleanAction} 失败 (retcode=${parsed.retcode}): ${String(parsed.wording || parsed.msg || parsed.message || '').slice(0, 160)}`);
  }
  return parsed || { status: 'ok', retcode: 0 };
}

export async function testOneBotLogin({ onebotHttpUrl, accessToken = '', allowNonLoopback = false }) {
  const res = await callOneBotApi({
    onebotHttpUrl,
    accessToken,
    action: 'get_login_info',
    body: {},
    allowNonLoopback,
    timeoutMs: 8_000,
  });
  return {
    userId: res?.data?.user_id ?? '',
    nickname: res?.data?.nickname ?? '',
  };
}

export async function sendOneBotText({
  onebotHttpUrl,
  accessToken = '',
  sessionKey,
  text,
  allowNonLoopback = false,
}) {
  const target = parseSessionTarget(sessionKey);
  if (!target) throw new Error(`不支持的会话目标: ${sessionKey}`);
  const msg = String(text || '').trim();
  if (!msg) return null;
  if (target.kind === 'group') {
    return callOneBotApi({
      onebotHttpUrl,
      accessToken,
      action: 'send_group_msg',
      body: { group_id: Number(target.id), message: msg },
      allowNonLoopback,
    });
  }
  return callOneBotApi({
    onebotHttpUrl,
    accessToken,
    action: 'send_private_msg',
    body: { user_id: Number(target.id), message: msg },
    allowNonLoopback,
  });
}

export async function deliverAudioViaOneBot({
  onebotHttpUrl,
  accessToken = '',
  sessionKey,
  filePath,
  outputDir,
  displayName = '',
  delivery = 'file',
  fallbackToVoice = true,
  allowNonLoopback = false,
}) {
  const target = parseSessionTarget(sessionKey);
  if (!target) throw new Error(`无法解析 QQ 发送目标: ${sessionKey}`);

  const resolvedFile = path.resolve(filePath);
  if (!isInsideDir(outputDir, resolvedFile)) {
    throw new Error('拒绝发送产物目录之外的文件');
  }
  if (!fs.existsSync(resolvedFile)) {
    throw new Error(`待发送音频文件不存在: ${resolvedFile}`);
  }
  const ext = path.extname(resolvedFile).toLowerCase();
  const isAudio = ALLOWED_AUDIO_EXTS.has(ext);
  const isMidi = ALLOWED_MIDI_EXTS.has(ext);
  if (!isAudio && !isMidi) {
    throw new Error(`不支持发送的文件类型: ${ext}`);
  }
  const stat = fs.statSync(resolvedFile);
  if (stat.size <= 0 || stat.size > MAX_UPLOAD_BYTES) {
    throw new Error(`文件体积超出限制 (${stat.size} bytes)`);
  }

  const fileName = String(displayName || path.basename(resolvedFile)).replace(/[\\/:*?"<>|]/g, '_');
  const sendAsVoice = async () => {
    if (!isAudio) throw new Error('MIDI 工程文件不支持作为语音条发送');
    const b64 = fs.readFileSync(resolvedFile).toString('base64');
    const seg = [{ type: 'record', data: { file: `base64://${b64}` } }];
    if (target.kind === 'group') {
      await callOneBotApi({
        onebotHttpUrl,
        accessToken,
        action: 'send_group_msg',
        body: { group_id: Number(target.id), message: seg },
        allowNonLoopback,
        timeoutMs: 30_000,
      });
    } else {
      await callOneBotApi({
        onebotHttpUrl,
        accessToken,
        action: 'send_private_msg',
        body: { user_id: Number(target.id), message: seg },
        allowNonLoopback,
        timeoutMs: 30_000,
      });
    }
    return { method: 'voice', fileName, sizeBytes: stat.size };
  };

  if (delivery === 'voice' && isAudio) {
    return sendAsVoice();
  }

  try {
    if (target.kind === 'group') {
      await callOneBotApi({
        onebotHttpUrl,
        accessToken,
        action: 'upload_group_file',
        body: { group_id: Number(target.id), file: resolvedFile, name: fileName },
        allowNonLoopback,
        timeoutMs: 30_000,
      });
    } else {
      await callOneBotApi({
        onebotHttpUrl,
        accessToken,
        action: 'upload_private_file',
        body: { user_id: Number(target.id), file: resolvedFile, name: fileName },
        allowNonLoopback,
        timeoutMs: 30_000,
      });
    }
    return { method: 'file', fileName, sizeBytes: stat.size };
  } catch (fileErr) {
    if (fallbackToVoice && isAudio) {
      const voiceRes = await sendAsVoice();
      return { ...voiceRes, fallbackFrom: String(fileErr?.message || fileErr) };
    }
    throw fileErr;
  }
}
