import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compileScoreToMidiFile,
  extractScoreBlock,
  getBuiltInPresetScore,
  parseScorePayload,
  sanitizeTrackSlug,
  SCORE_PROMPT_RULE_SNIPPET,
} from './midi-engine.mjs';
import {
  deliverAudioViaOneBot,
  isAllowedOneBotUrl,
  parseSessionTarget,
  renderMidiToAudio,
  sendOneBotText,
  testOneBotLogin,
} from './renderer.mjs';
import { extractZipBuffer } from './unzip.mjs';

const AUDIO_EXTS = ['.mp3', '.wav', '.ogg', '.flac'];
const MIDI_EXTS = ['.mid', '.midi'];

const OFFICIAL_URLS = {
  fluidsynthWin64Zip: 'https://github.com/FluidSynth/fluidsynth/releases/download/v2.6.3/fluidsynth-v2.6.3-win10-x64-cpp11.zip',
  fluidsynthReleases: 'https://github.com/FluidSynth/fluidsynth/releases',
  museScoreSf3: 'https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/MuseScore_General.sf3',
  museScoreSf2: 'https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/MuseScore_General.sf2',
  uvDocs: 'https://docs.astral.sh/uv/getting-started/installation/',
  ffmpegDocs: 'https://ffmpeg.org/download.html',
};

const sessionContextCache = new Map(); // sessionKey -> { isOwner, kind, id, userId, at }
const sessionTurnWindows = new Map(); // sessionKey -> Array<{ isOwner, userId, text, hasComposeIntent, at }>
const COMPOSE_INTENT_RE = /(?:编曲|作曲|写(?:一)?首(?:曲|歌|BGM|旋律|钢琴|音乐)|编(?:一)?首|弹(?:一)?首|配乐|伴奏|八音盒|和弦|\bmidi\b|\blofi\b|hakimi_score)/i;
const processedScoreHashes = new Map(); // sha256 -> timestamp
const deliveryTimestamps = [];
let renderQueue = Promise.resolve();

function enqueueBackgroundTask(fn) {
  const next = renderQueue.then(fn, fn);
  renderQueue = next.catch(() => {});
  return next;
}

function canDeliverUnderRateLimit(maxPerHour) {
  const limit = Math.max(1, Math.min(30, Number(maxPerHour) || 6));
  const cutoff = Date.now() - 3600_000;
  while (deliveryTimestamps.length > 0 && deliveryTimestamps[0] < cutoff) {
    deliveryTimestamps.shift();
  }
  return deliveryTimestamps.length < limit;
}

function recordDeliveryTimestamp() {
  deliveryTimestamps.push(Date.now());
}

function expandHomeDir(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return path.resolve(value);
}

function resolveRuntimeDir(config) {
  const custom = expandHomeDir(config?.runtimeDir);
  if (custom) return custom;
  const legacyDir = path.join(os.homedir(), '.gemini', 'antigravity', 'scratch', 'fluidsynth-mcp');
  if (fs.existsSync(legacyDir)) return legacyDir;
  return path.join(os.homedir(), '.gemini', 'agy-hakimipara', 'fluidsynth-runtime');
}

function resolveOutputDir(config) {
  const custom = expandHomeDir(config?.outputDir);
  if (custom) return custom;
  return path.join(resolveRuntimeDir(config), 'output');
}

function resolveBundledMcpDir(extensionDir = '') {
  if (extensionDir) {
    const candidate = path.join(extensionDir, 'mcp');
    if (fs.existsSync(path.join(candidate, 'server.py'))) return candidate;
  }
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const cleanDir = moduleDir.replace(/[\\/]\.hakimi-cache[\\/][^\\/]+$/, '');
  const candidate = path.join(cleanDir, 'mcp');
  if (fs.existsSync(path.join(candidate, 'server.py'))) return candidate;
  return path.join(moduleDir, 'mcp');
}

function findExecutableOnPath(names, extraDirs = []) {
  const dirs = [];
  for (const d of extraDirs) {
    if (d) dirs.push(d);
  }
  const envPath = String(process.env.PATH || '');
  for (const part of envPath.split(path.delimiter)) {
    const trimmed = part.trim();
    if (trimmed) dirs.push(trimmed);
  }
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return '';
}

function findFileRecursive(rootDir, targetNames, maxDepth = 4) {
  if (!rootDir || !fs.existsSync(rootDir) || maxDepth < 0) return '';
  const want = new Set(targetNames.map((n) => n.toLowerCase()));
  let entries = [];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return '';
  }
  for (const ent of entries) {
    if (ent.isFile() && want.has(ent.name.toLowerCase())) {
      return path.join(rootDir, ent.name);
    }
  }
  if (maxDepth > 0) {
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const hit = findFileRecursive(path.join(rootDir, ent.name), targetNames, maxDepth - 1);
      if (hit) return hit;
    }
  }
  return '';
}

function findSoundfonts(sfDir) {
  if (!sfDir || !fs.existsSync(sfDir)) return [];
  const out = [];
  for (const name of fs.readdirSync(sfDir)) {
    const ext = path.extname(name).toLowerCase();
    if (ext !== '.sf2' && ext !== '.sf3') continue;
    const full = path.join(sfDir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile() && st.size > 0) {
        out.push({ name, ext, sizeBytes: st.size, path: full });
      }
    } catch {}
  }
  return out;
}

function resolveUvBinary(config) {
  const explicit = expandHomeDir(config?.uvExecutablePath);
  if (explicit && fs.existsSync(explicit)) return explicit;
  return findExecutableOnPath(
    process.platform === 'win32' ? ['uv.exe', 'uv'] : ['uv'],
    [
      path.join(os.homedir(), '.local', 'bin'),
      path.join(os.homedir(), '.cargo', 'bin'),
    ],
  );
}

function buildDesktopMcpSnippet(env) {
  return {
    mcpServers: {
      fluidsynth: {
        command: env.uvBin || 'uv',
        args: ['--directory', path.join(env.runtimeDir, 'mcp'), 'run', 'server.py'],
        env: {
          FLUIDSYNTH_BIN_DIR: env.binDir,
          FLUIDSYNTH_SOUNDFONTS_DIR: env.sfDir,
          FLUIDSYNTH_OUTPUT_DIR: env.outputDir,
        },
      },
    },
  };
}

function inspectHostMcpConfig(config) {
  const allowWrite = Boolean(config?.allowWriteHostMcpConfig);
  const rawPath = String(config?.hostMcpConfigPath || '').trim();
  const cfgPath = rawPath ? expandHomeDir(rawPath) : '';
  if (!cfgPath) {
    return { allowWrite, cfgPath: '', configured: false };
  }
  if (!fs.existsSync(cfgPath)) {
    return { allowWrite, cfgPath, configured: false };
  }
  try {
    const raw = fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return { allowWrite, cfgPath, configured: false };
    const parsed = JSON.parse(raw);
    return { allowWrite, cfgPath, configured: Boolean(parsed?.mcpServers?.fluidsynth) };
  } catch {
    return { allowWrite, cfgPath, configured: false };
  }
}

function inspectEnvironment({ config, extensionDir = '' }) {
  const runtimeDir = resolveRuntimeDir(config);
  const binDir = path.join(runtimeDir, 'bin', 'fluidsynth');
  const sfDir = path.join(runtimeDir, 'soundfonts');
  const outDir = resolveOutputDir(config);
  const bundledMcpDir = resolveBundledMcpDir(extensionDir);

  const uvBin = resolveUvBinary(config);
  const localFluidSynth = findFileRecursive(binDir, ['fluidsynth.exe', 'fluidsynth'], 4);
  const fluidSynthBin = localFluidSynth || findExecutableOnPath(
    process.platform === 'win32' ? ['fluidsynth.exe', 'fluidsynth'] : ['fluidsynth'],
  );
  const soundfonts = findSoundfonts(sfDir);
  const ffmpegBin = findExecutableOnPath(
    process.platform === 'win32' ? ['ffmpeg.exe', 'ffmpeg'] : ['ffmpeg'],
  );
  const mcpInfo = inspectHostMcpConfig(config);
  const bundledReady = fs.existsSync(path.join(bundledMcpDir, 'server.py'));

  const onebotEnabled = Boolean(config?.enableOneBotDelivery);
  const onebotUrl = String(config?.onebotHttpUrl || '').trim();
  const onebotValid = onebotEnabled && isAllowedOneBotUrl(onebotUrl, false);
  const autoRenderEnabled = Boolean(config?.enableAutoRenderFromReply);

  return {
    runtimeDir,
    binDir,
    sfDir,
    outputDir: outDir,
    bundledMcpDir,
    bundledReady,
    uvBin,
    fluidSynthBin,
    soundfonts,
    ffmpegBin,
    mcpAllowWrite: mcpInfo.allowWrite,
    mcpConfigPath: mcpInfo.cfgPath,
    mcpConfigured: mcpInfo.configured,
    onebotEnabled,
    onebotUrl,
    onebotValid,
    autoRenderEnabled,
    coreRenderReady: Boolean(fluidSynthBin && soundfonts.length > 0),
    qqFlowReady: Boolean(fluidSynthBin && soundfonts.length > 0 && onebotValid),
  };
}

function listRenderedTracks(outputDir, limit = 10) {
  if (!outputDir || !fs.existsSync(outputDir)) return [];
  const allowed = new Set([...AUDIO_EXTS, ...MIDI_EXTS]);
  const entries = [];
  for (const name of fs.readdirSync(outputDir)) {
    const ext = path.extname(name).toLowerCase();
    if (!allowed.has(ext)) continue;
    const fullPath = path.join(outputDir, name);
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      entries.push({
        name,
        ext,
        filePath: fullPath,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
      });
    } catch {}
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries.slice(0, Math.max(1, Number(limit) || 10));
}

function isConfiguredOwnerUserId(userId, config) {
  const uid = String(userId || '').trim();
  const configuredOwner = String(config?.ownerQQ || '').trim();
  return Boolean(uid && configuredOwner && uid === configuredOwner);
}

function resolveTurnOwnerAuthorization({ sessionKey, config, triggerIsOwner, consumeWindow = false } = {}) {
  const key = String(sessionKey || '').trim();
  const now = Date.now();
  const rawWindow = key ? (sessionTurnWindows.get(key) || []) : [];
  const validWindow = rawWindow.filter((item) => item && (now - item.at) < 1800_000);
  if (key) {
    if (consumeWindow) sessionTurnWindows.delete(key);
    else if (validWindow.length !== rawWindow.length) sessionTurnWindows.set(key, validWindow);
  }

  if (config?.ownerOnly === false) {
    return { allowed: true, reason: 'owner_only_disabled' };
  }
  if (typeof triggerIsOwner === 'boolean') {
    return { allowed: triggerIsOwner, reason: triggerIsOwner ? 'host_turn_owner' : 'host_turn_non_owner' };
  }
  const target = parseSessionTarget(key);
  const configuredOwner = String(config?.ownerQQ || '').trim();
  if (target?.kind === 'private' && configuredOwner && target.id === configuredOwner) {
    return { allowed: true, reason: 'private_configured_owner' };
  }
  if (validWindow.length > 0) {
    const intentEntries = validWindow.filter((m) => m.hasComposeIntent);
    if (intentEntries.length > 0) {
      const ownerAsked = intentEntries.some((m) => m.isOwner || isConfiguredOwnerUserId(m.userId, config));
      return { allowed: ownerAsked, reason: ownerAsked ? 'turn_intent_owner' : 'turn_intent_non_owner' };
    }
    const first = validWindow[0];
    const initiatorOwner = Boolean(first.isOwner || isConfiguredOwnerUserId(first.userId, config));
    return { allowed: initiatorOwner, reason: initiatorOwner ? 'turn_initiator_owner' : 'turn_initiator_non_owner' };
  }
  const cached = key ? sessionContextCache.get(key) : null;
  if (target?.kind === 'private' && cached && (now - cached.at) < 3600_000 && cached.isOwner) {
    return { allowed: true, reason: 'private_cached_owner' };
  }
  return { allowed: false, reason: 'no_owner_trigger' };
}

function isSessionOwnerAllowed(sessionKey, config) {
  return resolveTurnOwnerAuthorization({ sessionKey, config, consumeWindow: false }).allowed;
}

function taggedStageError(diagCode, message, extra = {}) {
  const err = new Error(message);
  err.diagCode = diagCode;
  Object.assign(err, extra);
  return err;
}

async function compileRenderAndDeliver({ score, sessionKey, config, extensionDir = '', log }) {
  const env = inspectEnvironment({ config, extensionDir });
  if (!env.fluidSynthBin) {
    throw taggedStageError('engine_not_ready', '未找到 FluidSynth 引擎，请先在插件引导中下载 Win64 引擎');
  }
  if (!env.soundfonts.length) {
    throw taggedStageError('engine_not_ready', '未找到 SoundFont 音色库，请先下载 MuseScore_General.sf3');
  }

  fs.mkdirSync(env.outputDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const baseName = `${sanitizeTrackSlug(score.title)}_${stamp}`;
  const midiPath = path.join(env.outputDir, `${baseName}.mid`);

  let rendered;
  try {
    compileScoreToMidiFile(score, midiPath);
    rendered = await renderMidiToAudio({
      midiPath,
      soundfontPath: env.soundfonts[0].path,
      fluidSynthBin: env.fluidSynthBin,
      ffmpegBin: env.ffmpegBin,
      outputDir: env.outputDir,
      baseName,
      exportMp3: true,
    });
  } catch (renderErr) {
    throw taggedStageError('render_failed', `渲染失败: ${renderErr?.message || renderErr}`);
  }

  if (sessionKey && config?.enableOneBotDelivery && isAllowedOneBotUrl(config?.onebotHttpUrl, false)) {
    if (!canDeliverUnderRateLimit(config?.maxPerHour)) {
      log?.(`[fluidsynth-composer] 已达每小时发曲上限 (${config?.maxPerHour || 6})，跳过发送: ${baseName}`);
      return { ...rendered, midiPath, delivered: false, reason: 'rate_limit' };
    }
    const deliveryMode = String(config?.defaultDelivery || 'file') === 'voice' ? 'voice' : 'file';
    let sendRes;
    try {
      sendRes = await deliverAudioViaOneBot({
        onebotHttpUrl: config.onebotHttpUrl,
        accessToken: config.onebotAccessToken || '',
        sessionKey,
        filePath: rendered.audioPath,
        outputDir: env.outputDir,
        displayName: path.basename(rendered.audioPath),
        delivery: deliveryMode,
        fallbackToVoice: config?.fallbackToVoice !== false,
      });
    } catch (deliverErr) {
      throw taggedStageError('delivery_failed', `音频已渲染但投递失败: ${deliverErr?.message || deliverErr}`, {
        rendered: true,
        audioPath: rendered.audioPath,
        midiPath,
      });
    }
    if (config?.sendMidi) {
      await deliverAudioViaOneBot({
        onebotHttpUrl: config.onebotHttpUrl,
        accessToken: config.onebotAccessToken || '',
        sessionKey,
        filePath: midiPath,
        outputDir: env.outputDir,
        displayName: path.basename(midiPath),
        delivery: 'file',
        fallbackToVoice: false,
      }).catch(() => {});
    }
    recordDeliveryTimestamp();
    return { ...rendered, midiPath, delivered: true, sendRes };
  }

  return { ...rendered, midiPath, delivered: false, reason: 'onebot_disabled' };
}

export default {
  id: 'fluidsynth-composer',
  name: 'FluidSynth · AI 编曲工坊',
  version: '1.3.0',
  description: '零控制台改码自包含编曲引擎：监听 [HAKIMI_SCORE] 乐谱自动渲染并经用户显式授权通过 OneBot HTTP 发回 QQ，支持 /编曲 与 /发曲 指令。',
  module: 'daily',
  capabilities: ['process', 'filesystem', 'network', 'onebot'],
  settings: [
    {
      key: 'enableAutoRenderFromReply',
      label: '自动渲染猫猫回复中的乐谱',
      type: 'boolean',
      default: false,
      description: '显式开启后，插件将监听猫猫纯文本回复中的 [HAKIMI_SCORE] 乐谱并后台渲染音频（无需让猫猫访问外部 MCP）。',
    },
    {
      key: 'enableOneBotDelivery',
      label: '授权插件直连本机 OneBot 发曲',
      type: 'boolean',
      default: false,
      description: '显式同意后，渲染完成的音频将通过下方配置的本机 OneBot HTTP 接口发送回对应的 QQ 群或私聊。',
    },
    {
      key: 'onebotHttpUrl',
      label: '本机 OneBot 正向 HTTP 地址',
      type: 'text',
      default: '',
      placeholder: '例如 http://127.0.0.1:3000',
      description: '仅允许本机回环地址 (127.0.0.1 / localhost)，填入 NapCat / OpenQQ / SnowLuma 的 HTTP 地址。',
    },
    {
      key: 'onebotAccessToken',
      label: 'OneBot HTTP Access Token',
      type: 'password',
      default: '',
      placeholder: '本机无令牌可留空',
      description: '对应本机 OneBot HTTP 的鉴权令牌，按密文存储并在界面自动脱敏。',
    },
    {
      key: 'defaultDelivery',
      label: '默认发送方式',
      type: 'select',
      default: 'file',
      options: [
        { value: 'file', label: '群文件 / 私聊文件（推荐，失败自动转语音）' },
        { value: 'voice', label: '直接作为 QQ 语音条发送' },
      ],
      description: '群文件或私聊文件能保留立体声与高音质；选 file 时若群端不支持文件也会自动降级语音。',
    },
    {
      key: 'fallbackToVoice',
      label: '文件发送失败时降级为语音',
      type: 'boolean',
      default: true,
      description: '当 upload_group_file / upload_private_file 失败时，自动改用 QQ 语音条发送音频。',
    },
    {
      key: 'sendMidi',
      label: '允许同时发送 MIDI 工程',
      type: 'boolean',
      default: false,
      description: '开启后允许把 .mid 工程文件也通过发曲通道送到聊天里。',
    },
    {
      key: 'ownerOnly',
      label: '仅限主人触发编曲与发曲',
      type: 'boolean',
      default: true,
      description: '默认开启。开启后只有主人 QQ 会话可使用编曲渲染与发曲功能。',
    },
    {
      key: 'ownerQQ',
      label: '主人 QQ 号（兜底识别）',
      type: 'text',
      default: '',
      placeholder: '可选，用于沙箱重启后快速核对主人私聊',
      description: '可选：填写主人 QQ 号，便于在插件重加载后的首条私聊即通过 ownerOnly 校验。',
    },
    {
      key: 'maxPerHour',
      label: '每小时发曲上限',
      type: 'number',
      default: 6,
      min: 1,
      max: 30,
      description: '单小时最多发送成品曲目数（1-30），防止高频刷屏或误触发。',
    },
    {
      key: 'runtimeDir',
      label: '编曲运行工作区',
      type: 'text',
      default: '',
      placeholder: '留空默认使用沙箱内 fluidsynth-runtime',
      description: '存放解压后的 FluidSynth、开源音色库与部署的 MCP 脚本。',
    },
    {
      key: 'outputDir',
      label: '编曲产物目录',
      type: 'text',
      default: '',
      placeholder: '留空默认 <runtimeDir>/output',
      description: '音频与 MIDI 输出目录，发曲时仅允许读取此目录内的成品。',
    },
    {
      key: 'allowWriteHostMcpConfig',
      label: '授权写入桌面端 mcp_config.json（可选）',
      type: 'boolean',
      default: false,
      description: '仅当你也希望在桌面 Antigravity 对话里调 fluidsynth MCP 时开启，并需在下方手动填写真实路径。',
    },
    {
      key: 'hostMcpConfigPath',
      label: '桌面端 mcp_config.json 路径（可选）',
      type: 'text',
      default: '',
      placeholder: '例如 C:\\Users\\你的用户名\\.gemini\\config\\mcp_config.json',
      description: '由于插件运行在隔离沙箱，不会自动探测宿主路径；需用户主动填入真实路径并开启上方授权。',
    },
    {
      key: 'uvExecutablePath',
      label: 'uv 可执行文件路径（可选）',
      type: 'text',
      default: '',
      placeholder: '例如 C:\\Users\\你的用户名\\.local\\bin\\uv.exe',
      description: '仅桌面端注册 fluidsynth MCP 时需要；QQ 端自带纯 JS 编曲渲染不需要 uv。',
    },
  ],

  hooks: {
    async onMessage({ sessionKey, kind, id, userId, isOwner, text, rawText, config }) {
      if (sessionKey) {
        const now = Date.now();
        const ownerFlag = Boolean(isOwner || isConfiguredOwnerUserId(userId, config));
        sessionContextCache.set(sessionKey, {
          isOwner: ownerFlag,
          kind: kind || '',
          id: id || '',
          userId: userId || '',
          at: now,
        });
        const msgText = String(text ?? rawText ?? '');
        const list = (sessionTurnWindows.get(sessionKey) || []).filter((item) => item && (now - item.at) < 1800_000);
        list.push({
          isOwner: ownerFlag,
          userId: String(userId || ''),
          text: msgText.slice(0, 500),
          hasComposeIntent: COMPOSE_INTENT_RE.test(msgText),
          at: now,
        });
        if (list.length > 32) list.splice(0, list.length - 32);
        sessionTurnWindows.set(sessionKey, list);
      }
      return { block: false };
    },

    async onAfterReply({ sessionKey, messages, rawScoreBlocks, triggerIsOwner, config, log }) {
      const hasMessages = Array.isArray(messages) && messages.length > 0;
      const hasRawScores = Array.isArray(rawScoreBlocks) && rawScoreBlocks.length > 0;
      if (!sessionKey || (!hasMessages && !hasRawScores)) return;
      const auth = resolveTurnOwnerAuthorization({
        sessionKey,
        config,
        triggerIsOwner,
        consumeWindow: true,
      });
      if (!config?.enableAutoRenderFromReply) return;
      if (!auth.allowed) return;

      let scoreRaw = '';
      if (hasRawScores) {
        scoreRaw = String(rawScoreBlocks[0] || '').trim();
      }
      if (!scoreRaw && hasMessages) {
        const joined = messages.map((m) => (typeof m === 'string' ? m : String(m?.text || m?.content || ''))).join('\n');
        scoreRaw = extractScoreBlock(joined);
      }
      if (!scoreRaw) return;

      const scoreHash = crypto.createHash('sha256').update(scoreRaw).digest('hex');
      const prevAt = processedScoreHashes.get(scoreHash) || 0;
      if (Date.now() - prevAt < 60_000) return;
      processedScoreHashes.set(scoreHash, Date.now());
      if (processedScoreHashes.size > 100) {
        const oldest = processedScoreHashes.keys().next().value;
        if (oldest) processedScoreHashes.delete(oldest);
      }

      let score;
      try {
        score = parseScorePayload(scoreRaw);
      } catch (err) {
        log?.(`[fluidsynth-composer] 乐谱解析失败: ${err?.message || err}`);
        return;
      }

      enqueueBackgroundTask(async () => {
        try {
          const res = await compileRenderAndDeliver({ score, sessionKey, config, log });
          log?.(`[fluidsynth-composer] 自动渲染完成: ${path.basename(res.audioPath)} (delivered=${res.delivered})`);
        } catch (err) {
          log?.(`[fluidsynth-composer] 自动渲染/发送异常: ${err?.message || err}`);
          if (config?.enableOneBotDelivery && isAllowedOneBotUrl(config?.onebotHttpUrl, false)) {
            await sendOneBotText({
              onebotHttpUrl: config.onebotHttpUrl,
              accessToken: config.onebotAccessToken || '',
              sessionKey,
              text: `⚠️ 编曲渲染或发送失败：${String(err?.message || err).slice(0, 120)}`,
            }).catch(() => {});
          }
        }
      });
    },
  },

  setupGuide({ config, extensionDir }) {
    const env = inspectEnvironment({ config, extensionDir });
    const win64 = process.platform === 'win32' && process.arch === 'x64';
    return {
      title: 'FluidSynth 编曲运行环境与用户授权引导 (v1.3.0)',
      summary: env.qqFlowReady
        ? 'QQ 编曲渲染与 OneBot 发曲通道已就绪！请把「乐谱提示词」添加到基米角色卡，或直接发送 /编曲 体验。'
        : '本版已内置纯 JS MIDI 编译器与 FluidSynth 渲染器，无需改动控制台代码：下载引擎与音色库后，在下方设置同意并填写本机 OneBot HTTP 地址即可跑通。',
      notice: '安全边界说明：本插件遵守控制台无密钥隔离与 QQ 零信任沙箱规则。仅当你在插件设置中显式开启授权开关后，才会在后台触发渲染并向本机回环 OneBot HTTP 发曲；桌面端 MCP 注册同样需显式授权与填路径。',
      checks: [
        {
          id: 'fluidsynth',
          label: 'FluidSynth 合成器 (LGPL-2.1)',
          status: env.fluidSynthBin ? 'ok' : 'missing',
          detail: env.fluidSynthBin || '尚未安装（点击右侧从 GitHub 官方 Release 拉取）',
          actionId: env.fluidSynthBin ? '' : (win64 ? 'installFluidSynth' : ''),
          actionLabel: '一键下载 Win64 引擎',
        },
        {
          id: 'soundfont',
          label: 'SoundFont 音色库 (.sf2 / .sf3)',
          status: env.soundfonts.length > 0 ? 'ok' : 'missing',
          detail: env.soundfonts.length > 0
            ? env.soundfonts.map((s) => `${s.name} (${(s.sizeBytes / 1024 / 1024).toFixed(1)} MB)`).join('、')
            : `目录 ${env.sfDir} 暂无音色库，点击安装 MuseScore_General.sf3 (~38MB)`,
          actionId: env.soundfonts.length > 0 ? '' : 'installSoundfont',
          actionLabel: '下载开源音色库 (.sf3)',
        },
        {
          id: 'onebot',
          label: 'OneBot HTTP 发曲通道（用户显式授权）',
          status: env.onebotValid ? 'ok' : 'missing',
          detail: env.onebotValid
            ? `已授权指向 ${env.onebotUrl} · 自动监听乐谱=${env.autoRenderEnabled ? '开启' : '未开启'}`
            : '请在插件设置开启「授权插件直连本机 OneBot 发曲」并填入 http://127.0.0.1:3000',
          actionId: env.onebotValid ? 'testOneBotConnection' : '',
          actionLabel: '测试 OneBot 连通性',
        },
        {
          id: 'ffmpeg',
          label: 'FFmpeg（可选 · 导出 MP3）',
          status: env.ffmpegBin ? 'ok' : 'warn',
          detail: env.ffmpegBin || '未检测到（无 FFmpeg 时自动导出 .wav，可选安装）',
        },
        {
          id: 'mcp',
          label: '桌面端 MCP 注册（可选 · 需显式授权）',
          status: env.mcpConfigured ? 'ok' : 'info',
          detail: env.mcpConfigured
            ? `已写入 ${env.mcpConfigPath}`
            : 'QQ 端编曲无需此项；如需桌面端使用，点击右侧生成配置或授权写入',
          actionId: 'registerMcp',
          actionLabel: env.mcpAllowWrite ? '写入桌面端 mcp_config' : '生成桌面 MCP 配置片段',
        },
      ],
      steps: [
        {
          title: '第 1 步：下载 FluidSynth 合成器与 MIT 音色库',
          detail: win64
            ? '依次点击上方按钮下载 Win64 FluidSynth 引擎与 MuseScore_General.sf3 音色库（已显示绿色即可跳过）。'
            : '非 Windows x64 环境请使用系统包管理器安装：macOS `brew install fluid-synth`；Linux `sudo apt install fluidsynth`。',
          actionId: env.fluidSynthBin ? '' : (win64 ? 'installFluidSynth' : ''),
          actionLabel: '下载 FluidSynth (Win64)',
          url: OFFICIAL_URLS.fluidsynthReleases,
          urlLabel: 'FluidSynth 官方 Releases',
        },
        {
          title: '第 2 步：在插件设置中显式授权 OneBot 发曲与自动渲染',
          detail: '打开本插件设置，开启「自动渲染猫猫回复中的乐谱」与「授权插件直连本机 OneBot 发曲」，填入本机 OneBot HTTP 地址（如 http://127.0.0.1:3000）与 Token 后保存，再点下方测试连通性。',
          actionId: 'testOneBotConnection',
          actionLabel: '测试 OneBot 连通性',
        },
        {
          title: '第 3 步：复制乐谱协议提示词到基米角色卡（推荐）',
          detail: '基米在 QQ 沙箱中只输出纯文本。点击下方按钮获取标准提示词片段，粘贴到你当前使用的角色卡或群聊提示词末尾，基米就会输出 [HAKIMI_SCORE] 乐谱并由插件自动渲染发曲。',
          actionId: 'getScorePromptRule',
          actionLabel: '查看可复制的角色卡提示词',
        },
        {
          title: '第 4 步（可选）：在插件内试渲染一首示例曲',
          detail: '无需连 QQ 也可点下方按钮在后台用 FluidSynth 渲染一首测试音频到产物目录，验证本机渲染链路。',
          actionId: 'renderSample',
          actionLabel: '试渲染一首示例曲',
        },
      ],
      links: [
        { label: 'FluidSynth 官方仓库', url: OFFICIAL_URLS.fluidsynthReleases, license: 'LGPL-2.1' },
        { label: 'MuseScore General 音色库 (.sf3)', url: OFFICIAL_URLS.museScoreSf3, license: 'MIT' },
        { label: 'uv 官方文档（仅桌面 MCP 可选）', url: OFFICIAL_URLS.uvDocs, license: 'MIT / Apache-2.0' },
        { label: 'FFmpeg 官方下载', url: OFFICIAL_URLS.ffmpegDocs, license: 'LGPL / GPL' },
      ],
    };
  },

  commands: {
    '/编曲帮助': async ({ config, extensionDir }) => {
      const env = inspectEnvironment({ config, extensionDir });
      const delivery = String(config?.defaultDelivery || 'file') === 'voice' ? '语音条' : '文件直传';
      return {
        handled: true,
        reply: [
          '🎼 FluidSynth · AI 编曲工坊 (v1.3.0)',
          `• 引擎与音色：${env.coreRenderReady ? '已就绪' : '未就绪（请先在控制台引导页下载）'}`,
          `• OneBot 发曲授权：${env.onebotValid ? '已授权' : '未开启/未配置'}`,
          `• 回复乐谱自动渲染：${env.autoRenderEnabled ? '已开启' : '未开启'}`,
          `• 默认发送方式：「${delivery}」 · 仅主人触发=${config?.ownerOnly !== false ? '开启' : '关闭'}`,
          '可用指令：/编曲 [雨夜|八音盒|lofi|冒险]、/曲目列表、/发曲 <序号>',
        ].join('\n'),
      };
    },

    '/曲目列表': async ({ config }) => {
      const outputDir = resolveOutputDir(config);
      const tracks = listRenderedTracks(outputDir, 8);
      if (!tracks.length) {
        return {
          handled: true,
          reply: '🎵 编曲产物目录里还没有作品喵～试试发送 `/编曲 雨夜` 或 `/编曲 八音盒` 吧！',
        };
      }
      const lines = tracks.map((t, idx) => `${idx + 1}. ${t.name} (${(t.sizeBytes / 1024).toFixed(1)} KB)`);
      return {
        handled: true,
        reply: `🎼 最近渲染的曲目（发送 \`/发曲 序号\` 可重新投递）：\n${lines.join('\n')}`,
      };
    },

    '/编曲': async ({ args, sessionKey, isOwner, config, extensionDir, log }) => {
      const ownerAllowed = config?.ownerOnly === false || isOwner || isSessionOwnerAllowed(sessionKey, config);
      if (!ownerAllowed) {
        return { handled: true, reply: '🐾 当前设置了仅限主人触发编曲哦~' };
      }
      const env = inspectEnvironment({ config, extensionDir });
      if (!env.coreRenderReady) {
        return {
          handled: true,
          reply: '⚠️ 本机 FluidSynth 引擎或音色库尚未就绪，请先在控制台「AI 编曲工坊」安装引导中完成下载。',
        };
      }
      const score = getBuiltInPresetScore(args);
      enqueueBackgroundTask(async () => {
        try {
          const res = await compileRenderAndDeliver({ score, sessionKey, config, log });
          if (!res.delivered && sessionKey && env.onebotValid) {
            await sendOneBotText({
              onebotHttpUrl: config.onebotHttpUrl,
              accessToken: config.onebotAccessToken || '',
              sessionKey,
              text: `🎵 已完成渲染：${path.basename(res.audioPath)}（原因：${res.reason || '未投递'}）`,
            }).catch(() => {});
          }
        } catch (err) {
          log?.(`[fluidsynth-composer] /编曲 执行异常: ${err?.message || err}`);
          if (sessionKey && env.onebotValid) {
            await sendOneBotText({
              onebotHttpUrl: config.onebotHttpUrl,
              accessToken: config.onebotAccessToken || '',
              sessionKey,
              text: `⚠️ 编曲渲染失败：${String(err?.message || err).slice(0, 120)}`,
            }).catch(() => {});
          }
        }
      });
      const hint = env.onebotValid
        ? '渲染完成后会自动发送到当前聊天~'
        : '（提示：未授权 OneBot 发曲通道，成品将仅保存在产物目录中）';
      return {
        handled: true,
        reply: `🎼 正在为你渲染「${score.title}」(${score.tempo} BPM, ${score.estimatedSeconds}s)，${hint}`,
      };
    },

    '/发曲': async ({ args, sessionKey, isOwner, config, extensionDir, log }) => {
      const ownerAllowed = config?.ownerOnly === false || isOwner || isSessionOwnerAllowed(sessionKey, config);
      if (!ownerAllowed) {
        return { handled: true, reply: '🐾 当前设置了仅限主人发送曲目哦~' };
      }
      const env = inspectEnvironment({ config, extensionDir });
      if (!env.onebotValid) {
        return {
          handled: true,
          reply: '⚠️ 尚未在插件设置中开启「授权插件直连本机 OneBot 发曲」并填写有效的本机 HTTP 地址。',
        };
      }
      const tracks = listRenderedTracks(env.outputDir, 20).filter((t) => (
        config?.sendMidi ? true : AUDIO_EXTS.includes(t.ext)
      ));
      if (!tracks.length) {
        return { handled: true, reply: '🎵 产物目录里还没有可发送的音频文件，先试试 `/编曲` 吧！' };
      }
      const idx = Math.max(1, parseInt(String(args || '1').trim(), 10) || 1);
      const picked = tracks[idx - 1];
      if (!picked) {
        return { handled: true, reply: `⚠️ 未找到第 ${idx} 首曲目，请先用 \`/曲目列表\` 查看可用编号。` };
      }
      enqueueBackgroundTask(async () => {
        try {
          const deliveryMode = String(config?.defaultDelivery || 'file') === 'voice' ? 'voice' : 'file';
          await deliverAudioViaOneBot({
            onebotHttpUrl: config.onebotHttpUrl,
            accessToken: config.onebotAccessToken || '',
            sessionKey,
            filePath: picked.filePath,
            outputDir: env.outputDir,
            displayName: picked.name,
            delivery: deliveryMode,
            fallbackToVoice: config?.fallbackToVoice !== false,
          });
        } catch (err) {
          log?.(`[fluidsynth-composer] /发曲 失败: ${err?.message || err}`);
          await sendOneBotText({
            onebotHttpUrl: config.onebotHttpUrl,
            accessToken: config.onebotAccessToken || '',
            sessionKey,
            text: `⚠️ 发曲失败：${String(err?.message || err).slice(0, 120)}`,
          }).catch(() => {});
        }
      });
      return {
        handled: true,
        reply: `📤 正在发送曲目 #${idx}：${picked.name} (${(picked.sizeBytes / 1024).toFixed(1)} KB)...`,
      };
    },
  },

  actions: {
    checkEnv: {
      label: '检查本机渲染与授权环境',
      description: '检测 FluidSynth、音色库、FFmpeg、OneBot 授权与可选桌面 MCP 状态',
      run: async ({ config, extensionDir }) => {
        const env = inspectEnvironment({ config, extensionDir });
        const tracks = fs.existsSync(env.outputDir) ? listRenderedTracks(env.outputDir, 50) : [];
        return {
          ok: true,
          message: [
            `FluidSynth: ${env.fluidSynthBin ? '就绪' : '缺失'}`,
            `音色库: ${env.soundfonts.length} 个`,
            `FFmpeg: ${env.ffmpegBin ? '就绪' : '未装(可选)'}`,
            `OneBot 发曲授权: ${env.onebotValid ? '已就绪' : '未开启'}`,
            `自动渲染回复乐谱: ${env.autoRenderEnabled ? '开启' : '关闭'}`,
            `已有曲目: ${tracks.length} 个`,
          ].join(' · '),
          data: {
            ...env,
            trackCount: tracks.length,
          },
        };
      },
    },

    installFluidSynth: {
      label: '从官方下载 FluidSynth (Win64)',
      description: '从 FluidSynth GitHub 官方 Release 拉取 v2.6.3 win10-x64 并解压到工作区',
      timeoutMs: 180_000,
      run: async ({ config, extensionDir }) => {
        if (process.platform !== 'win32' || process.arch !== 'x64') {
          return {
            ok: false,
            error: `当前平台 (${process.platform}/${process.arch}) 暂不支持一键二进制解压，请使用系统包管理器安装 FluidSynth。`,
          };
        }
        const env = inspectEnvironment({ config, extensionDir });
        const resp = await fetch(OFFICIAL_URLS.fluidsynthWin64Zip, { redirect: 'follow' });
        if (!resp.ok) {
          throw new Error(`下载 FluidSynth 官方包失败: HTTP ${resp.status}`);
        }
        const ab = await resp.arrayBuffer();
        const zipBuf = Buffer.from(ab);
        if (zipBuf.length < 10_000 || zipBuf.length > 100 * 1024 * 1024) {
          throw new Error(`下载包体积异常 (${zipBuf.length} bytes)`);
        }
        const targetSubDir = path.join(env.binDir, 'fluidsynth-v2.6.3-win10-x64-cpp11');
        const extracted = extractZipBuffer(zipBuf, targetSubDir);
        const exePath = findFileRecursive(targetSubDir, ['fluidsynth.exe'], 4);
        if (!exePath) {
          throw new Error('解压完成但未在官方压缩包中找到 fluidsynth.exe');
        }
        return {
          ok: true,
          message: `已从官方源解压 FluidSynth v2.6.3 (${extracted.length} 个文件)`,
          exePath,
          binDir: env.binDir,
        };
      },
    },

    installSoundfont: {
      label: '下载 MuseScore_General.sf3 (MIT)',
      description: '从 MuseScore 官方 OSUOSL 镜像下载开源 MIT 音色库 (.sf3, ~38MB)',
      timeoutMs: 180_000,
      run: async ({ config, extensionDir }) => {
        const env = inspectEnvironment({ config, extensionDir });
        fs.mkdirSync(env.sfDir, { recursive: true });
        const targetPath = path.join(env.sfDir, 'MuseScore_General.sf3');
        const tempPath = `${targetPath}.part`;

        const resp = await fetch(OFFICIAL_URLS.museScoreSf3, { redirect: 'follow' });
        if (!resp.ok) {
          throw new Error(`下载 MuseScore_General.sf3 失败: HTTP ${resp.status}`);
        }
        const ab = await resp.arrayBuffer();
        const buf = Buffer.from(ab);
        if (buf.length < 1024 * 1024 || buf.length > 250 * 1024 * 1024) {
          throw new Error(`音色库文件体积异常 (${buf.length} bytes)`);
        }
        const riff = buf.subarray(0, 4).toString('ascii');
        const sfbk = buf.subarray(8, 12).toString('ascii');
        if (riff !== 'RIFF' || sfbk !== 'sfbk') {
          throw new Error('下载内容不是有效的 SoundFont (RIFF/sfbk) 文件');
        }

        fs.writeFileSync(tempPath, buf);
        fs.renameSync(tempPath, targetPath);
        return {
          ok: true,
          message: `已下载开源音色库 MuseScore_General.sf3 (${(buf.length / 1024 / 1024).toFixed(1)} MB, MIT)`,
          path: targetPath,
          sizeBytes: buf.length,
        };
      },
    },

    renderSample: {
      label: '试渲染一首示例曲',
      description: '使用内置纯 JS MIDI 编译器 + 本机 FluidSynth 渲染一首测试曲目到产物目录',
      timeoutMs: 90_000,
      run: async ({ config, extensionDir }) => {
        const env = inspectEnvironment({ config, extensionDir });
        if (!env.fluidSynthBin) throw new Error('FluidSynth 引擎尚未下载');
        if (!env.soundfonts.length) throw new Error('SoundFont 音色库尚未下载');
        const score = getBuiltInPresetScore('rainy_piano');
        fs.mkdirSync(env.outputDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const baseName = `${score.title}_${stamp}`;
        const midiPath = path.join(env.outputDir, `${baseName}.mid`);
        compileScoreToMidiFile(score, midiPath);
        const rendered = await renderMidiToAudio({
          midiPath,
          soundfontPath: env.soundfonts[0].path,
          fluidSynthBin: env.fluidSynthBin,
          ffmpegBin: env.ffmpegBin,
          outputDir: env.outputDir,
          baseName,
          exportMp3: true,
        });
        return {
          ok: true,
          message: `渲染成功：${path.basename(rendered.audioPath)} (${(rendered.sizeBytes / 1024).toFixed(1)} KB, ${rendered.format.toUpperCase()})`,
          ...rendered,
          midiPath,
        };
      },
    },

    testOneBotConnection: {
      label: '测试本机 OneBot HTTP 连通性',
      description: '使用你填写的 onebotHttpUrl 与 Token 调用 get_login_info 验证发曲通道',
      timeoutMs: 12_000,
      run: async ({ config }) => {
        if (!config?.enableOneBotDelivery) {
          return { ok: false, error: '请先在插件设置中开启「授权插件直连本机 OneBot 发曲」并保存' };
        }
        const url = String(config?.onebotHttpUrl || '').trim();
        if (!url) {
          return { ok: false, error: '请先在插件设置中填写「本机 OneBot 正向 HTTP 地址」并保存' };
        }
        const info = await testOneBotLogin({
          onebotHttpUrl: url,
          accessToken: config?.onebotAccessToken || '',
        });
        return {
          ok: true,
          message: `OneBot 连通正常：${info.nickname || 'Bot'} (${info.userId || 'OK'})`,
          ...info,
        };
      },
    },

    composeScore: {
      label: '受控结构化编曲渲染（宿主桥接专用）',
      description: '接收宿主已绑定当前会话与鉴权状态的结构化乐谱，在沙箱内编译 MIDI、渲染音频并按授权投递',
      hidden: true,
      timeoutMs: 120_000,
      run: async ({ config, payload = {}, extensionDir, log }) => {
        const sessionKey = String(payload?.sessionKey || '').trim();
        const rawScore = payload?.score;
        if (
          rawScore === undefined
          || rawScore === null
          || (typeof rawScore === 'string' && !rawScore.trim())
        ) {
          return {
            ok: false,
            code: 'no_score',
            error: '未收到乐谱内容（请通过 qq_compose_music 提交结构化 score 对象或 JSON）',
          };
        }

        const explicitOwner = typeof payload?.isOwner === 'boolean' ? payload.isOwner : undefined;
        const auth = resolveTurnOwnerAuthorization({
          sessionKey,
          config,
          triggerIsOwner: explicitOwner,
          consumeWindow: true,
        });
        if (!auth.allowed) {
          return {
            ok: false,
            code: 'forbidden_not_owner',
            reason: auth.reason,
            error: '当前插件开启了「仅限主人触发编曲与发曲」(ownerOnly=true)，非主人请求已拒绝',
          };
        }

        let normalizedRaw = '';
        if (typeof rawScore === 'object' && !Array.isArray(rawScore)) {
          normalizedRaw = JSON.stringify(rawScore);
        } else {
          const str = String(rawScore).trim();
          normalizedRaw = extractScoreBlock(str) || str;
        }

        let score;
        try {
          score = parseScorePayload(normalizedRaw);
        } catch (parseErr) {
          const errMsg = String(parseErr?.message || parseErr);
          log?.(`[fluidsynth-composer] 乐谱解析失败: ${errMsg}`);
          return {
            ok: false,
            code: 'invalid_score',
            error: `乐谱格式错误：${errMsg}`,
          };
        }

        const env = inspectEnvironment({ config, extensionDir });
        if (!env.coreRenderReady) {
          return {
            ok: false,
            code: 'engine_not_ready',
            error: !env.fluidSynthBin
              ? '未找到 FluidSynth 合成引擎，请先在控制台「AI 编曲工坊」引导页一键下载'
              : '未找到 SoundFont 音色库，请先在控制台「AI 编曲工坊」引导页下载 MuseScore_General.sf3',
          };
        }

        const scoreHash = crypto.createHash('sha256').update(`${sessionKey}:${normalizedRaw}`).digest('hex');
        const prevAt = processedScoreHashes.get(scoreHash) || 0;
        if (Date.now() - prevAt < 30_000) {
          return {
            ok: true,
            code: 'deduplicated',
            deduplicated: true,
            title: score.title,
            tempo: score.tempo,
            durationSec: score.estimatedSeconds,
            message: `曲目「${score.title}」已在 30 秒内提交渲染，跳过重复生成`,
          };
        }
        processedScoreHashes.set(scoreHash, Date.now());
        if (processedScoreHashes.size > 100) {
          const oldest = processedScoreHashes.keys().next().value;
          if (oldest) processedScoreHashes.delete(oldest);
        }

        if (payload?.waitRender === false) {
          enqueueBackgroundTask(async () => {
            try {
              const res = await compileRenderAndDeliver({ score, sessionKey, config, extensionDir, log });
              log?.(`[fluidsynth-composer] 受控通道后台渲染完成: ${path.basename(res.audioPath)} (delivered=${res.delivered})`);
            } catch (bgErr) {
              log?.(`[fluidsynth-composer] 受控通道后台渲染/投递失败 (${bgErr?.diagCode || 'unknown'}): ${bgErr?.message || bgErr}`);
            }
          });
          return {
            ok: true,
            code: 'queued',
            queued: true,
            title: score.title,
            tempo: score.tempo,
            durationSec: score.estimatedSeconds,
            deliveryEnabled: Boolean(sessionKey && env.onebotValid),
          };
        }

        try {
          const res = await enqueueBackgroundTask(() =>
            compileRenderAndDeliver({ score, sessionKey, config, extensionDir, log })
          );
          const code = res.delivered
            ? 'delivered'
            : (res.reason === 'rate_limit' ? 'rate_limited' : 'rendered_only');
          return {
            ok: true,
            code,
            rendered: true,
            delivered: Boolean(res.delivered),
            reason: res.reason || '',
            title: score.title,
            tempo: score.tempo,
            durationSec: score.estimatedSeconds,
            format: res.format,
            fileName: path.basename(res.audioPath),
            sizeBytes: res.sizeBytes,
          };
        } catch (err) {
          const diagCode = err?.diagCode || 'render_failed';
          log?.(`[fluidsynth-composer] 受控编曲执行失败 (${diagCode}): ${err?.message || err}`);
          return {
            ok: false,
            code: diagCode,
            rendered: Boolean(err?.rendered),
            error: String(err?.message || err),
          };
        }
      },
    },

    getScorePromptRule: {
      label: '获取角色卡乐谱提示词',
      description: '输出可复制到基米角色卡的 [HAKIMI_SCORE] 纯文本乐谱协议片段',
      run: async () => ({
        ok: true,
        message: '请将下方 promptSnippet 复制粘贴到你当前角色卡或群聊提示词末尾：',
        promptSnippet: SCORE_PROMPT_RULE_SNIPPET,
      }),
    },

    registerMcp: {
      label: '部署桌面 MCP（可选）',
      description: '部署内置 server.py；仅在用户显式授权且填写真实路径时写入宿主 mcp_config.json',
      timeoutMs: 15_000,
      run: async ({ config, extensionDir }) => {
        const env = inspectEnvironment({ config, extensionDir });
        const srcServer = path.join(env.bundledMcpDir, 'server.py');
        const srcPyproj = path.join(env.bundledMcpDir, 'pyproject.toml');
        if (!fs.existsSync(srcServer) || !fs.existsSync(srcPyproj)) {
          throw new Error(`插件内置 MCP 源码缺失: ${env.bundledMcpDir}`);
        }

        const mcpTargetDir = path.join(env.runtimeDir, 'mcp');
        fs.mkdirSync(mcpTargetDir, { recursive: true });
        fs.mkdirSync(env.binDir, { recursive: true });
        fs.mkdirSync(env.sfDir, { recursive: true });
        fs.mkdirSync(env.outputDir, { recursive: true });
        fs.copyFileSync(srcServer, path.join(mcpTargetDir, 'server.py'));
        fs.copyFileSync(srcPyproj, path.join(mcpTargetDir, 'pyproject.toml'));

        const snippet = buildDesktopMcpSnippet(env);
        if (!config?.allowWriteHostMcpConfig || !String(config?.hostMcpConfigPath || '').trim()) {
          return {
            ok: true,
            written: false,
            message: '已部署 server.py 到运行工作区。未开启宿主写入授权，未触碰你的 mcp_config.json；如需写入请先在设置中勾选「授权写入桌面端 mcp_config.json」并填写路径，或直接复制下方 mcpJsonSnippet。',
            mcpTargetDir,
            mcpJsonSnippet: snippet,
          };
        }

        const cfgPath = expandHomeDir(config.hostMcpConfigPath);
        if (path.basename(cfgPath).toLowerCase() !== 'mcp_config.json') {
          throw new Error('基于安全约束，目标文件名必须是 mcp_config.json');
        }
        fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
        let rootCfg = {};
        if (fs.existsSync(cfgPath)) {
          const raw = fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '').trim();
          if (raw) {
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new Error(`现有 ${cfgPath} 顶层不是 JSON 对象，已中止写入以防覆盖`);
            }
            rootCfg = parsed;
          }
        }
        const prevServers = rootCfg.mcpServers && typeof rootCfg.mcpServers === 'object' && !Array.isArray(rootCfg.mcpServers)
          ? { ...rootCfg.mcpServers }
          : {};
        prevServers.fluidsynth = snippet.mcpServers.fluidsynth;
        const nextCfg = { ...rootCfg, mcpServers: prevServers };
        const tmpCfgPath = `${cfgPath}.tmp`;
        fs.writeFileSync(tmpCfgPath, `${JSON.stringify(nextCfg, null, 2)}\n`, 'utf8');
        fs.renameSync(tmpCfgPath, cfgPath);

        return {
          ok: true,
          written: true,
          message: `已按用户授权写入 ${cfgPath}（请在 Antigravity 刷新 MCP 服务）`,
          mcpConfigPath: cfgPath,
          mcpTargetDir,
          mcpJsonSnippet: snippet,
        };
      },
    },

    listTracks: {
      label: '刷新最近曲目',
      description: '列出产物目录内最近生成的音频与 MIDI 作品',
      run: async ({ config }) => {
        const outputDir = resolveOutputDir(config);
        const tracks = listRenderedTracks(outputDir, 10);
        return {
          ok: true,
          message: tracks.length ? `已扫描到 ${tracks.length} 个最新曲目文件` : '产物目录暂无可发送曲目',
          data: {
            outputDir,
            tracks: tracks.map((t) => ({
              name: t.name,
              ext: t.ext,
              sizeBytes: t.sizeBytes,
              updatedAt: t.updatedAt,
            })),
          },
        };
      },
    },
  },
};
