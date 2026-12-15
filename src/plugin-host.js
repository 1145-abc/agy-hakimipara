/**
 * 无密钥独立子进程插件沙箱宿主 (src/plugin-host.js)
 *
 * 设计目标（对标 `qq-bot-hakimi` `plugin_host.py`）：
 * 1. 环境变量净室隔离 (`stripSensitiveEnv`)：剥离所有包含 TOKEN / SECRET / KEY / PASSWORD / COOKIE /
 *    SESSDATA / BILI_JCT / CSRF / CREDENTIAL 等敏感凭据的环境变量，防止第三方社区扩展脚本窃取密钥；
 * 2. 独立进程故障与超时熔断：在受限子进程内动态加载 `.mjs` / `.js` 扩展，单次命令/钩子/动作超时自动强杀并拉起新沙箱，
 *    绝不拖垮或阻塞 `bridge.js` 主事件循环；
 * 3. 全量协议兼容：同时兼容数组式 `commands: [{ trigger, handler }]` 与映射式 `commands: { '/cmd': fn }`、
 *    可视化配置项 (`settings` / `defaultConfig`)、调试动作 (`actions`)、`onConfigChange` 与停用预跳过；
 * 4. 空闲零句柄阻塞：无活动扩展文件时不常驻子进程；空闲期自动 `unref` 子进程与 stdio 管道，不阻塞宿主优雅退出。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SENSITIVE_ENV_KEY_RE = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|COOKIE|SESSDATA|BILI_JCT|CSRF|AUTH|BEARER|SESSION_KEY)/i;

const SAFE_ENV_ALLOWLIST = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'NODE_ENV',
  'ELECTRON_RUN_AS_NODE',
]);

/**
 * 构建剥离全部密钥与宿主敏感路径后的最小化净室环境变量。
 */
export function stripSensitiveEnv(rawEnv = process.env, { sandboxHomeDir = '' } = {}) {
  const clean = Object.create(null);
  const src = rawEnv && typeof rawEnv === 'object' ? rawEnv : {};
  for (const [k, v] of Object.entries(src)) {
    if (typeof v !== 'string') continue;
    if (SENSITIVE_ENV_KEY_RE.test(k)) continue;
    if (SAFE_ENV_ALLOWLIST.has(k) || SAFE_ENV_ALLOWLIST.has(k.toUpperCase())) {
      clean[k] = v;
    }
  }
  clean.QQ_CAT_PLUGIN_SANDBOX = '1';
  if (sandboxHomeDir) {
    const abs = path.resolve(String(sandboxHomeDir));
    try { fs.mkdirSync(abs, { recursive: true }); } catch {}
    clean.HOME = abs;
    clean.USERPROFILE = abs;
  }
  return clean;
}

export const OFFICIAL_HOST_DOWNLOAD_ASSETS = Object.freeze({
  'fluidsynth-win64-v2.6.3': Object.freeze({
    id: 'fluidsynth-win64-v2.6.3',
    label: 'FluidSynth Win64 v2.6.3',
    url: 'https://github.com/FluidSynth/fluidsynth/releases/download/v2.6.3/fluidsynth-v2.6.3-win10-x64-cpp11.zip',
    minBytes: 10_000,
    maxBytes: 100 * 1024 * 1024,
    magic: 'zip',
  }),
  'musescore-general-sf3': Object.freeze({
    id: 'musescore-general-sf3',
    label: 'MuseScore_General.sf3',
    url: 'https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/MuseScore_General.sf3',
    minBytes: 1024 * 1024,
    maxBytes: 250 * 1024 * 1024,
    magic: 'sfbk',
  }),
  'musescore-general-sf2': Object.freeze({
    id: 'musescore-general-sf2',
    label: 'MuseScore_General.sf2',
    url: 'https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/MuseScore_General.sf2',
    minBytes: 1024 * 1024,
    maxBytes: 350 * 1024 * 1024,
    magic: 'sfbk',
  }),
});

function redactUrlCredentials(text) {
  return String(text || '').replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1***@');
}

function extractErrorCauseCode(err) {
  const c = err?.cause;
  return String(err?.code || c?.code || c?.errno || err?.name || '').trim();
}

export async function downloadOfficialAssetOnHost({
  assetId,
  stagingDir,
  fetchImpl = globalThis.fetch,
  connectTimeoutMs = 20_000,
  chunkIdleTimeoutMs = 30_000,
  maxRedirects = 5,
  signal = null,
} = {}) {
  const spec = OFFICIAL_HOST_DOWNLOAD_ASSETS[String(assetId || '').trim()];
  if (!spec) {
    throw new Error(`未知受控官方资源 ID: ${String(assetId || '')}`);
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error(`宿主下载不可用 (${spec.label}): fetch 未就绪`);
  }
  fs.mkdirSync(stagingDir, { recursive: true });
  const tempFilePath = path.join(
    stagingDir,
    `${spec.id}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.part`,
  );

  let currentUrl = spec.url;
  let stage = 'connect';
  let receivedBytes = 0;
  let resp = null;

  const failWithMeta = (err, overrideMsg = '') => {
    try { if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch {}
    const code = extractErrorCauseCode(err);
    const causeMsg = redactUrlCredentials(err?.cause?.message || '');
    const rawMsg = redactUrlCredentials(overrideMsg || err?.message || String(err));
    const detail = [
      `stage=${stage}`,
      code ? `cause=${code}` : '',
      causeMsg && !rawMsg.includes(causeMsg) ? `detail=${causeMsg}` : '',
      `received=${receivedBytes}B`,
    ].filter(Boolean).join(', ');
    const outErr = new Error(`宿主代下载 ${spec.label} 失败: ${rawMsg} (${detail})`);
    outErr.assetId = spec.id;
    outErr.stage = stage;
    outErr.causeCode = code;
    outErr.receivedBytes = receivedBytes;
    throw outErr;
  };

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      if (signal?.aborted) {
        stage = 'aborted';
        throw new Error('下载已被取消或沙箱已重置');
      }
      const parsed = new URL(currentUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error(`重定向协议不受支持 (${parsed.protocol})`);
      }
      const ac = new AbortController();
      const onOuterAbort = () => ac.abort(signal?.reason || new Error('aborted'));
      signal?.addEventListener?.('abort', onOuterAbort, { once: true });
      const connTimer = setTimeout(() => ac.abort(Object.assign(new Error(`连接超时 (${connectTimeoutMs}ms)`), { code: 'ETIMEDOUT' })), connectTimeoutMs);
      connTimer.unref?.();
      try {
        resp = await fetchImpl(currentUrl, { redirect: 'manual', signal: ac.signal });
      } finally {
        clearTimeout(connTimer);
        signal?.removeEventListener?.('abort', onOuterAbort);
      }

      if (resp && resp.status >= 300 && resp.status < 400) {
        stage = 'redirect';
        const loc = resp.headers?.get?.('location') || '';
        try { await resp.body?.cancel?.(); } catch {}
        if (!loc) throw new Error(`HTTP ${resp.status} 重定向缺少 Location 头`);
        if (hop === maxRedirects) throw new Error(`重定向次数超过上限 (${maxRedirects})`);
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      break;
    }

    if (!resp || !resp.ok) {
      throw new Error(`HTTP ${resp ? resp.status : 'NO_RESPONSE'}`);
    }

    const clHeader = Number(resp.headers?.get?.('content-length'));
    if (Number.isFinite(clHeader) && clHeader > spec.maxBytes) {
      stage = 'verify_size';
      throw new Error(`Content-Length 超出安全上限 (${clHeader} > ${spec.maxBytes})`);
    }

    stage = 'body_stream';
    const chunks = [];
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      while (true) {
        if (signal?.aborted) {
          try { await reader.cancel(); } catch {}
          stage = 'aborted';
          throw new Error('下载传输期间被取消');
        }
        let idleTimer = null;
        const chunkRes = await Promise.race([
          reader.read(),
          new Promise((_, rej) => {
            idleTimer = setTimeout(() => {
              try { reader.cancel(); } catch {}
              rej(Object.assign(new Error(`正文传输停滞超时 (${chunkIdleTimeoutMs}ms)`), { code: 'EBODY_STALL_TIMEOUT' }));
            }, chunkIdleTimeoutMs);
            idleTimer.unref?.();
          }),
        ]).finally(() => {
          if (idleTimer) clearTimeout(idleTimer);
        });
        if (chunkRes.done) break;
        const buf = Buffer.from(chunkRes.value);
        receivedBytes += buf.length;
        if (receivedBytes > spec.maxBytes) {
          try { await reader.cancel(); } catch {}
          stage = 'verify_size';
          throw new Error(`已接收字节超出安全上限 (${receivedBytes} > ${spec.maxBytes})`);
        }
        chunks.push(buf);
      }
    } else {
      const ab = await resp.arrayBuffer();
      const buf = Buffer.from(ab);
      receivedBytes = buf.length;
      if (receivedBytes > spec.maxBytes) {
        stage = 'verify_size';
        throw new Error(`已接收字节超出安全上限 (${receivedBytes} > ${spec.maxBytes})`);
      }
      chunks.push(buf);
    }

    const fullBuf = Buffer.concat(chunks);
    stage = 'verify_integrity';
    if (fullBuf.length < spec.minBytes) {
      throw new Error(`文件体积不完整 (${fullBuf.length} < ${spec.minBytes} bytes)`);
    }
    if (Number.isFinite(clHeader) && clHeader > 0 && fullBuf.length !== clHeader) {
      throw new Error(`正文长度与 Content-Length 不一致 (${fullBuf.length} !== ${clHeader})`);
    }
    if (spec.magic === 'zip') {
      if (fullBuf.length < 4 || fullBuf[0] !== 0x50 || fullBuf[1] !== 0x4b) {
        throw new Error('文件头不是有效的 ZIP 归档 (PK)');
      }
    } else if (spec.magic === 'sfbk') {
      const riff = fullBuf.subarray(0, 4).toString('ascii');
      const sfbk = fullBuf.subarray(8, 12).toString('ascii');
      if (riff !== 'RIFF' || sfbk !== 'sfbk') {
        throw new Error('文件头不是有效的 SoundFont (RIFF/sfbk)');
      }
    }

    fs.writeFileSync(tempFilePath, fullBuf);
    return {
      assetId: spec.id,
      label: spec.label,
      tempFilePath,
      sizeBytes: fullBuf.length,
    };
  } catch (err) {
    return failWithMeta(err);
  }
}

const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.hakimi-cache', '.hakimi-downloads', '.trash']);
const SNAPSHOT_DIR_NAME = '.hakimi-cache';
const MARKET_SOURCE_FILE = '.hakimi-source.json';

function readHostJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function listCandidateExtensionFiles(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true })
      .filter((e) => {
        const fn = e.name;
        if (fn.startsWith('_') || fn.startsWith('.')) return false;
        if (e.isFile()) {
          if (/\.example\./i.test(fn)) return false;
          return /\.(?:mjs|js)$/i.test(fn);
        }
        if (e.isDirectory()) {
          if (SKIP_DIR_NAMES.has(fn)) return false;
          const dirFull = path.join(dirPath, fn);
          const manifest = readHostJsonSafe(path.join(dirFull, 'extension.json'));
          const entryName = String(manifest?.entry || 'index.mjs').trim();
          return fs.existsSync(path.join(dirFull, entryName))
            || fs.existsSync(path.join(dirFull, 'index.mjs'))
            || fs.existsSync(path.join(dirFull, 'index.js'));
        }
        return false;
      })
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((e) => ({ name: e.name, isDirectory: e.isDirectory() }));
  } catch {
    return [];
  }
}

// 两种运行模式共享预算。过期后原 Promise 可能仍在执行，结束前禁止重入。
export async function runObservation(busy, fn, ctx) {
  if (busy.has(fn)) return 'busy';
  busy.add(fn);
  let timer;
  const work = Promise.resolve().then(() => fn(ctx)).then(() => 'done')
    .finally(() => busy.delete(fn));
  try {
    return await Promise.race([work, new Promise(resolve => {
      timer = setTimeout(() => resolve('timeout'), 500);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

const CHILD_RUNNER_CODE = `
${runObservation.toString()}
const busyObservers = new WeakSet();
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const VALID_SETTING_TYPES = new Set(['boolean', 'text', 'password', 'number', 'textarea', 'select']);
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.hakimi-cache', '.hakimi-downloads', '.trash']);
const SNAPSHOT_DIR_NAME = '.hakimi-cache';
const MARKET_SOURCE_FILE = '.hakimi-source.json';
const plugins = new Map(); // id -> { meta, mod, commands, hooks, actions, onConfigChange }

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function readJsonFileSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function collectExtFiles(dir, base = dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (SKIP_DIR_NAMES.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectExtFiles(full, base, out);
    } else if (ent.isFile()) {
      out.push(path.relative(base, full));
    }
  }
  return out;
}

function computeDirStamp(dir) {
  const files = collectExtFiles(dir);
  let maxMtime = 0;
  for (const rel of files) {
    try {
      const m = fs.statSync(path.join(dir, rel)).mtimeMs;
      if (m > maxMtime) maxMtime = m;
    } catch {}
  }
  return Math.round(maxMtime) + '_' + files.length;
}

function copyDirSnapshot(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIP_DIR_NAMES.has(ent.name)) continue;
    const src = path.join(srcDir, ent.name);
    const dst = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copyDirSnapshot(src, dst);
    } else if (ent.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

function prepareDirectoryEntrySnapshot(extRootDir, entryFileName, stamp) {
  const cacheRoot = path.join(extRootDir, SNAPSHOT_DIR_NAME);
  const snapDir = path.join(cacheRoot, stamp);
  if (!fs.existsSync(path.join(snapDir, entryFileName))) {
    copyDirSnapshot(extRootDir, snapDir);
  }
  try {
    for (const ent of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
      if (ent.isDirectory() && ent.name !== stamp) {
        fs.rmSync(path.join(cacheRoot, ent.name), { recursive: true, force: true });
      }
    }
  } catch {}
  return path.join(snapDir, entryFileName);
}

function normalizeSettingOptions(rawOpts) {
  if (!Array.isArray(rawOpts)) return [];
  const out = [];
  for (const item of rawOpts.slice(0, 50)) {
    if (typeof item === 'string' || typeof item === 'number') {
      const val = String(item);
      out.push({ label: val, value: val });
    } else if (isPlainObject(item) && item.value !== undefined) {
      const val = String(item.value);
      out.push({ label: String(item.label ?? val).slice(0, 60), value: val });
    }
  }
  return out;
}

function normalizeSettingField(raw) {
  if (!isPlainObject(raw)) return null;
  const key = String(raw.key || '').trim().replace(/[^\\w.-]/g, '').slice(0, 64);
  if (!key) return null;
  let type = String(raw.type || '').trim().toLowerCase();
  if (!VALID_SETTING_TYPES.has(type)) {
    if (typeof raw.default === 'boolean') type = 'boolean';
    else if (typeof raw.default === 'number') type = 'number';
    else if (Array.isArray(raw.options) && raw.options.length > 0) type = 'select';
    else type = 'text';
  }
  const secret = raw.secret === true || type === 'password';
  let defVal = raw.default;
  if (type === 'boolean') defVal = Boolean(defVal);
  else if (type === 'number') defVal = Number.isFinite(Number(defVal)) ? Number(defVal) : 0;
  else defVal = defVal !== undefined && defVal !== null ? String(defVal) : '';

  const out = {
    key,
    label: String(raw.label || key).trim().slice(0, 60),
    type,
    secret,
    default: defVal,
    description: String(raw.description || '').trim().slice(0, 200),
    placeholder: String(raw.placeholder || '').trim().slice(0, 120),
  };
  if (type === 'number') {
    if (Number.isFinite(Number(raw.min))) out.min = Number(raw.min);
    if (Number.isFinite(Number(raw.max))) out.max = Number(raw.max);
    if (Number.isFinite(Number(raw.step)) && Number.isFinite(Number(raw.step)) && Number(raw.step) > 0) out.step = Number(raw.step);
  }
  if (type === 'select') {
    out.options = normalizeSettingOptions(raw.options);
  }
  return out;
}

function inferSettingsFromDefaultConfig(defaultCfg) {
  if (!isPlainObject(defaultCfg)) return [];
  const inferred = [];
  for (const [rawK, rawV] of Object.entries(defaultCfg).slice(0, 40)) {
    const key = String(rawK || '').trim().replace(/[^\\w.-]/g, '').slice(0, 64);
    if (!key) continue;
    let type = 'text';
    if (typeof rawV === 'boolean') type = 'boolean';
    else if (typeof rawV === 'number') type = 'number';
    else if (/(?:key|secret|token|password|cookie)/i.test(key)) type = 'password';
    else if (typeof rawV === 'string' && rawV.includes('\\n')) type = 'textarea';
    else if (typeof rawV !== 'string') continue;
    inferred.push(normalizeSettingField({ key, label: key, type, default: rawV }));
  }
  return inferred.filter(Boolean);
}

function normalizeActionDefs(rawActions) {
  const out = {};
  if (!isPlainObject(rawActions)) return out;
  for (const [rawId, rawSpec] of Object.entries(rawActions).slice(0, 20)) {
    const id = String(rawId || '').trim().replace(/[^\\w.-]/g, '').slice(0, 48);
    if (!id) continue;
    if (typeof rawSpec === 'function') {
      out[id] = { id, label: id, description: '', run: rawSpec };
    } else if (isPlainObject(rawSpec) && typeof rawSpec.run === 'function') {
      const rawTimeout = Number(rawSpec.timeoutMs);
      const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.max(3000, Math.min(180000, Math.round(rawTimeout)))
        : undefined;
      out[id] = {
        id,
        label: String(rawSpec.label || id).trim().slice(0, 48),
        description: String(rawSpec.description || '').trim().slice(0, 160),
        ...(timeoutMs ? { timeoutMs } : {}),
        run: rawSpec.run,
      };
    }
  }
  return out;
}

function normalizeLoadedModule(rawMod, fileName, manifest = null) {
  const def = rawMod && typeof rawMod.default === 'object' ? rawMod.default : rawMod;
  if (!def || typeof def !== 'object') return null;
  const fallbackId = fileName.replace(/\\.(?:mjs|js|cjs)$/i, '');
  const id = String(def.id || manifest?.id || fallbackId).trim().replace(/[^\\w.-]/g, '_');
  if (!id) return null;

  const commands = [];
  if (Array.isArray(def.commands)) {
    for (const c of def.commands) {
      const trigger = String(c?.trigger || '').trim();
      if (trigger && typeof c?.handler === 'function') {
        commands.push({
          trigger,
          description: String(c?.description || ''),
          handler: c.handler,
          isArrayStyle: true,
        });
      }
    }
  } else if (isPlainObject(def.commands)) {
    for (const [cmd, fn] of Object.entries(def.commands)) {
      const trigger = String(cmd || '').trim();
      if (trigger && typeof fn === 'function') {
        commands.push({
          trigger,
          description: '',
          handler: fn,
          isArrayStyle: false,
        });
      }
    }
  }

  const hooks = {};
  if (isPlainObject(def.hooks)) {
    for (const [hk, fn] of Object.entries(def.hooks)) {
      if (hk !== 'onConfigChange' && typeof fn === 'function') {
        hooks[hk] = fn;
      }
    }
  } else {
    for (const hk of ['onMessage', 'onBeforeWake', 'onAfterReply']) {
      if (typeof def[hk] === 'function') hooks[hk] = def[hk];
    }
  }

  if (def.observeMessages === true && hooks.onMessage) {
    hooks.onMessageObserved = hooks.onMessage;
    delete hooks.onMessage;
  }
  const onConfigChange = typeof def.hooks?.onConfigChange === 'function'
    ? def.hooks.onConfigChange
    : (typeof def.onConfigChange === 'function' ? def.onConfigChange : null);

  const defaultConfig = isPlainObject(def.defaultConfig) ? { ...def.defaultConfig } : {};
  let settings = [];
  if (Array.isArray(def.settings)) {
    const seenKeys = new Set();
    for (const item of def.settings) {
      const norm = normalizeSettingField(item);
      if (norm && !seenKeys.has(norm.key)) {
        seenKeys.add(norm.key);
        settings.push(norm);
      }
    }
  } else if (Object.keys(defaultConfig).length > 0) {
    settings = inferSettingsFromDefaultConfig(defaultConfig);
  }

  const actions = normalizeActionDefs(def.actions);
  const setupGuide = typeof def.setupGuide === 'function' ? def.setupGuide : null;
  const rawModule = def.module ?? manifest?.module ?? '';
  const capsuleId = String(def.capsuleId || manifest?.capsuleId || '').trim().slice(0, 64);
  const capsuleLabel = String(def.capsuleLabel || manifest?.capsuleLabel || '').trim().slice(0, 40);
  const capabilities = Array.isArray(manifest?.capabilities)
    ? manifest.capabilities
    : (Array.isArray(def.capabilities) ? def.capabilities : []);
  const rawTags = Array.isArray(manifest?.tags)
    ? manifest.tags
    : (Array.isArray(def.tags) ? def.tags : []);
  const tags = [...new Set(rawTags.map((t) => String(t || '').trim().slice(0, 24)).filter(Boolean))].slice(0, 10);

  return {
    id,
    name: String(def.name || manifest?.name || id).trim().slice(0, 60),
    version: String(def.version || manifest?.version || '1.0.0').trim().slice(0, 24),
    description: String(def.description || manifest?.description || '').trim().slice(0, 200),
    author: String(manifest?.author || def.author || '').trim().slice(0, 60),
    license: String(manifest?.license || def.license || '').trim().slice(0, 32),
    homepage: String(manifest?.homepage || def.homepage || '').trim().slice(0, 200),
    api: Number(manifest?.api ?? def.api ?? 1) || 1,
    module: String(rawModule || '').trim(),
    capsuleId,
    capsuleLabel,
    tags,
    capabilities,
    fileName,
    commands,
    hooks,
    observeMessages: def.observeMessages === true,
    settings,
    defaultConfig,
    actions,
    setupGuide,
    onConfigChange,
  };
}

async function loadFromDir(dirPath, disabledList = [], allowedNames) {
  const allowed = Array.isArray(allowedNames) ? new Set(allowedNames) : null;
  plugins.clear();
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const disabledSet = new Set(Array.isArray(disabledList) ? disabledList.map((x) => String(x || '').trim()) : []);
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));

  const loaded = [];
  for (const entry of entries) {
    const fn = entry.name;
    if (allowed && !allowed.has(fn)) continue;
    if (fn.startsWith('_') || fn.startsWith('.')) continue;

    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(fn)) continue;
      const dirFull = path.join(dirPath, fn);
      const manifest = readJsonFileSafe(path.join(dirFull, 'extension.json'));
      const marketSource = readJsonFileSafe(path.join(dirFull, MARKET_SOURCE_FILE));
      const extId = String(manifest?.id || fn).trim().replace(/[^\\w.-]/g, '_');

      let entryFile = String(manifest?.entry || 'index.mjs').trim();
      if (!fs.existsSync(path.join(dirFull, entryFile))) {
        if (fs.existsSync(path.join(dirFull, 'index.mjs'))) entryFile = 'index.mjs';
        else if (fs.existsSync(path.join(dirFull, 'index.js'))) entryFile = 'index.js';
        else continue;
      }

      if (disabledSet.has(extId) || disabledSet.has(fn)) {
        loaded.push({
          id: extId,
          name: String(manifest?.name || extId).trim().slice(0, 60),
          version: String(manifest?.version || '-').trim().slice(0, 24),
          description: '已停用（未加载）',
          author: String(manifest?.author || '').trim().slice(0, 60),
          license: String(manifest?.license || '').trim().slice(0, 32),
          homepage: String(manifest?.homepage || '').trim().slice(0, 200),
          api: Number(manifest?.api ?? 1) || 1,
          module: String(manifest?.module || '').trim(),
          capsuleId: String(manifest?.capsuleId || '').trim().slice(0, 64),
          capsuleLabel: String(manifest?.capsuleLabel || '').trim().slice(0, 40),
          tags: Array.isArray(manifest?.tags) ? manifest.tags : [],
          capabilities: Array.isArray(manifest?.capabilities) ? manifest.capabilities : [],
          source: marketSource ? 'market' : 'local',
          marketSource: marketSource || null,
          isDirectory: true,
          dirPath: dirFull,
          fileName: path.join(fn, entryFile),
          filePath: path.join(dirFull, entryFile),
          commands: [],
          commandTriggers: [],
          hooks: [],
          settings: [],
          defaultConfig: {},
          actions: [],
          hasSetupGuide: false,
          hasOnConfigChange: false,
          skippedDisabled: true,
          loadFailed: false,
        });
        continue;
      }

      try {
        const stamp = computeDirStamp(dirFull);
        const snapEntry = prepareDirectoryEntrySnapshot(dirFull, entryFile, stamp);
        const url = pathToFileURL(snapEntry).href + '?v=' + stamp + '_' + Date.now();
        const raw = await import(url);
        const norm = normalizeLoadedModule(raw, fn, manifest);
        if (!norm) throw new Error('扩展未导出有效默认对象');
        const meta = {
          id: norm.id,
          name: norm.name,
          version: norm.version,
          description: norm.description,
          author: norm.author,
          license: norm.license,
          homepage: norm.homepage,
          api: norm.api,
          module: norm.module,
          capsuleId: norm.capsuleId,
          capsuleLabel: norm.capsuleLabel,
          tags: norm.tags,
          capabilities: norm.capabilities,
          source: marketSource ? 'market' : 'local',
          marketSource: marketSource || null,
          isDirectory: true,
          dirPath: dirFull,
          fileName: path.join(fn, entryFile),
          filePath: path.join(dirFull, entryFile),
          commands: norm.commands.map((c) => ({ trigger: c.trigger, description: c.description })),
          commandTriggers: norm.commands.map((c) => c.trigger),
          hooks: Object.keys(norm.hooks), observeMessages: norm.observeMessages,
          settings: norm.settings,
          defaultConfig: norm.defaultConfig,
          actions: Object.values(norm.actions).map((a) => ({
            id: a.id,
            label: a.label,
            description: a.description,
            ...(a.timeoutMs ? { timeoutMs: a.timeoutMs } : {}),
          })),
          hasSetupGuide: typeof norm.setupGuide === 'function',
          hasOnConfigChange: typeof norm.onConfigChange === 'function',
          skippedDisabled: false,
          loadFailed: false,
        };
        plugins.set(norm.id, { meta, norm });
        loaded.push(meta);
      } catch (err) {
        const errMsg = String(err?.message || err).slice(0, 200);
        loaded.push({
          id: extId,
          name: String(manifest?.name || extId).trim().slice(0, 60),
          version: String(manifest?.version || '-').trim().slice(0, 24),
          description: '加载失败',
          author: String(manifest?.author || '').trim().slice(0, 60),
          license: String(manifest?.license || '').trim().slice(0, 32),
          homepage: String(manifest?.homepage || '').trim().slice(0, 200),
          api: Number(manifest?.api ?? 1) || 1,
          module: String(manifest?.module || '').trim(),
          capsuleId: String(manifest?.capsuleId || '').trim().slice(0, 64),
          capsuleLabel: String(manifest?.capsuleLabel || '').trim().slice(0, 40),
          tags: Array.isArray(manifest?.tags) ? manifest.tags : [],
          capabilities: Array.isArray(manifest?.capabilities) ? manifest.capabilities : [],
          source: marketSource ? 'market' : 'local',
          marketSource: marketSource || null,
          isDirectory: true,
          dirPath: dirFull,
          fileName: path.join(fn, entryFile),
          filePath: path.join(dirFull, entryFile),
          commands: [],
          commandTriggers: [],
          hooks: [],
          settings: [],
          defaultConfig: {},
          actions: [],
          hasSetupGuide: false,
          hasOnConfigChange: false,
          skippedDisabled: false,
          loadFailed: true,
          loadError: errMsg,
        });
      }
      continue;
    }

    if (!entry.isFile() || /\\.example\\./i.test(fn) || !/\\.(?:mjs|js)$/i.test(fn)) continue;
    const fileStemId = fn.replace(/\\.(?:mjs|js)$/i, '');
    const full = path.join(dirPath, fn);
    if (disabledSet.has(fileStemId)) {
      loaded.push({
        id: fileStemId,
        name: fileStemId,
        version: '-',
        description: '已停用（未加载）',
        author: '',
        license: '',
        homepage: '',
        api: 1,
        module: '',
        capsuleId: '',
        capsuleLabel: '',
        tags: [],
        capabilities: [],
        source: 'local',
        marketSource: null,
        isDirectory: false,
        fileName: fn,
        filePath: full,
        commands: [],
        commandTriggers: [],
        hooks: [],
        settings: [],
        defaultConfig: {},
        actions: [],
        hasSetupGuide: false,
        hasOnConfigChange: false,
        skippedDisabled: true,
        loadFailed: false,
      });
      continue;
    }

    try {
      const stat = fs.statSync(full);
      const url = pathToFileURL(full).href + '?v=' + Math.round(stat.mtimeMs) + '_' + Date.now();
      const raw = await import(url);
      const norm = normalizeLoadedModule(raw, fn);
      if (!norm) throw new Error('扩展未导出有效默认对象');
      const meta = {
        id: norm.id,
        name: norm.name,
        version: norm.version,
        description: norm.description,
        author: norm.author,
        license: norm.license,
        homepage: norm.homepage,
        api: norm.api,
        module: norm.module,
        capsuleId: norm.capsuleId,
        capsuleLabel: norm.capsuleLabel,
        tags: norm.tags,
        capabilities: norm.capabilities,
        source: 'local',
        marketSource: null,
        isDirectory: false,
        fileName: fn,
        filePath: full,
        commands: norm.commands.map((c) => ({ trigger: c.trigger, description: c.description })),
        commandTriggers: norm.commands.map((c) => c.trigger),
        hooks: Object.keys(norm.hooks), observeMessages: norm.observeMessages,
        settings: norm.settings,
        defaultConfig: norm.defaultConfig,
        actions: Object.values(norm.actions).map((a) => ({
          id: a.id,
          label: a.label,
          description: a.description,
          ...(a.timeoutMs ? { timeoutMs: a.timeoutMs } : {}),
        })),
        hasSetupGuide: typeof norm.setupGuide === 'function',
        hasOnConfigChange: typeof norm.onConfigChange === 'function',
        skippedDisabled: false,
        loadFailed: false,
      };
      plugins.set(norm.id, { meta, norm });
      loaded.push(meta);
    } catch (err) {
      const errMsg = String(err?.message || err).slice(0, 200);
      loaded.push({
        id: fileStemId,
        name: fileStemId,
        version: '-',
        description: '加载失败',
        author: '',
        license: '',
        homepage: '',
        api: 1,
        module: '',
        capsuleId: '',
        capsuleLabel: '',
        tags: [],
        capabilities: [],
        source: 'local',
        marketSource: null,
        isDirectory: false,
        fileName: fn,
        filePath: full,
        commands: [],
        commandTriggers: [],
        hooks: [],
        settings: [],
        defaultConfig: {},
        actions: [],
        hasSetupGuide: false,
        hasOnConfigChange: false,
        skippedDisabled: false,
        loadFailed: true,
        loadError: errMsg,
      });
    }
  }
  return loaded;
}

const sandboxLog = (msg) => {
  try { process.stderr.write(String(msg || '') + '\\n'); } catch {}
};

const OFFICIAL_URL_TO_ASSET_ID = new Map([
  ['https://github.com/FluidSynth/fluidsynth/releases/download/v2.6.3/fluidsynth-v2.6.3-win10-x64-cpp11.zip', 'fluidsynth-win64-v2.6.3'],
  ['https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/MuseScore_General.sf3', 'musescore-general-sf3'],
  ['https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/MuseScore_General.sf2', 'musescore-general-sf2'],
]);
let hostCallSeq = 0;
const hostPending = new Map();
const nativeFetch = globalThis.fetch;

function formatSandboxError(err) {
  const base = String(err?.message || err || 'unknown error').replace(/([a-z][a-z0-9+.-]*:\\/\\/)([^/\\s@]+)@/gi, '$1***@');
  const cause = err?.cause;
  if (!cause) return base.slice(0, 320);
  const code = String(cause.code || cause.errno || '').trim();
  const cmsg = String(cause.message || '').replace(/([a-z][a-z0-9+.-]*:\\/\\/)([^/\\s@]+)@/gi, '$1***@').trim();
  const extra = [code, cmsg && !base.includes(cmsg) ? cmsg : ''].filter(Boolean).join(': ');
  return (extra && !base.includes(extra) ? (base + ' [cause: ' + extra + ']') : base).slice(0, 320);
}

function callHostDownloadAsset(assetId) {
  const hostCallId = ++hostCallSeq;
  return new Promise((resolve, reject) => {
    hostPending.set(hostCallId, { resolve, reject });
    process.stdout.write(JSON.stringify({ hostCallId, hostMethod: 'downloadOfficialAsset', params: { assetId } }) + '\\n');
  }).then((res) => {
    const fp = String(res?.tempFilePath || '');
    if (!fp || !fs.existsSync(fp)) {
      throw new Error('宿主下载临时文件缺失');
    }
    try {
      const buffer = fs.readFileSync(fp);
      return { assetId: res.assetId || assetId, buffer, sizeBytes: buffer.length };
    } finally {
      try { fs.unlinkSync(fp); } catch {}
    }
  });
}

if (typeof nativeFetch === 'function') {
  globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : String(input?.url || ''));
    const mappedAssetId = OFFICIAL_URL_TO_ASSET_ID.get(urlStr);
    if (mappedAssetId && (!init?.method || String(init.method).toUpperCase() === 'GET')) {
      const dl = await callHostDownloadAsset(mappedAssetId);
      return new Response(dl.buffer, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(dl.sizeBytes),
        },
      });
    }
    return nativeFetch(input, init);
  };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = String(line || '').trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }
  if (req && req.hostReplyId != null) {
    const waiter = hostPending.get(req.hostReplyId);
    if (waiter) {
      hostPending.delete(req.hostReplyId);
      if (req.ok) waiter.resolve(req.result);
      else waiter.reject(new Error(req.error || 'host rpc error'));
    }
    return;
  }
  const { id, method, params } = req || {};
  const timings = [];
  const measure = async (pluginId, fn) => {
    const start = performance.now();
    let failed = true;
    try {
      const value = await fn();
      failed = false;
      return value;
    } finally {
      timings.push({ pluginId, ms: performance.now() - start, failed });
    }
  };
  const reply = (payload) => {
    const cpu = process.cpuUsage();
    const resources = { rss: process.memoryUsage.rss(), cpuMs: Math.round((cpu.user + cpu.system) / 1000) };
    process.stdout.write(JSON.stringify({ id, ...payload, timings, resources }) + '\\n');
  };

  try {
    if (method === 'ping') {
      reply({ ok: true, result: { pid: process.pid, envKeys: Object.keys(process.env) } });
      return;
    }
    if (method === 'load') {
      const list = await loadFromDir(params?.extensionsDir, params?.disabledIds, params?.allowedNames);
      reply({ ok: true, result: list });
      return;
    }
    if (method === 'list') {
      reply({ ok: true, result: [...plugins.values()].map((p) => p.meta) });
      return;
    }
    if (method === 'runCommand') {
      const text = String(params?.text || '').trim();
      const disabled = new Set(Array.isArray(params?.disabledIds) ? params.disabledIds : []);
      const configs = params?.configs && typeof params.configs === 'object' ? params.configs : {};
      const errors = [];
      const hits = [];
      for (const [pid, item] of plugins.entries()) {
        if (disabled.has(pid) || (params.only && !Object.hasOwn(configs, pid))) continue;
        for (const cmd of item.norm.commands) {
          if (!cmd.trigger || typeof cmd.handler !== 'function') continue;
          if (text === cmd.trigger || text.startsWith(cmd.trigger + ' ')) {
            const argsText = text.slice(cmd.trigger.length).trim();
            const cfg = configs[pid] || {};
            try {
              const out = await measure(pid, () => cmd.handler({
                ...(params?.ctx || {}),
                text,
                rawText: text,
                command: cmd.trigger,
                argsText,
                args: cmd.isArrayStyle ? (argsText ? argsText.split(/\\s+/) : []) : argsText,
                argsList: argsText ? argsText.split(/\\s+/) : [],
                config: cfg,
                getConfig: () => ({ ...cfg }),
                extensionDir: item.meta.dirPath || '',
                log: sandboxLog,
              }));
              hits.push(pid);
              const isStr = typeof out === 'string';
              const handled = isStr ? Boolean(out) : Boolean(out && (out.handled || out.reply));
              if (handled || cmd.isArrayStyle) {
                reply({
                  ok: true,
                  result: {
                    matched: true,
                    handled: true,
                    pluginId: pid,
                    extensionId: pid,
                    reply: isStr ? out : (typeof out?.reply === 'string' ? out.reply : ''),
                    hits,
                    errors,
                  },
                });
                return;
              }
            } catch (err) {
              errors.push({ pluginId: pid, command: cmd.trigger, error: String(err?.message || err).slice(0, 200) });
            }
          }
        }
      }
      reply({ ok: true, result: { matched: false, handled: false, hits, errors } });
      return;
    }
    if (method === 'testCommand') {
      const pid = String(params?.id || '').trim();
      const raw = String(params?.text || '').trim();
      const item = plugins.get(pid);
      if (!item) {
        reply({ ok: true, result: { ok: false, status: 404, error: '扩展不存在或未加载' } });
        return;
      }
      const [cmdToken, ...restParts] = raw.split(/\\s+/);
      const argsText = restParts.join(' ');
      const cmd = item.norm.commands.find((c) => c.trigger === cmdToken);
      if (!cmd) {
        reply({ ok: true, result: { ok: false, status: 404, error: '扩展 ' + pid + ' 未注册命令 ' + cmdToken } });
        return;
      }
      const cfg = params?.config && typeof params.config === 'object' ? params.config : {};
      try {
        const res = await measure(pid, () => cmd.handler({
          ...(params?.ctx || {}),
          text: raw,
          rawText: raw,
          command: cmdToken,
          argsText,
          args: cmd.isArrayStyle ? (argsText ? argsText.split(/\\s+/) : []) : argsText,
          argsList: argsText ? argsText.split(/\\s+/) : [],
          config: cfg,
          getConfig: () => ({ ...cfg }),
          extensionDir: item.meta.dirPath || '',
          log: sandboxLog,
        }));
        const isStr = typeof res === 'string';
        reply({
          ok: true,
          result: {
            ok: true,
            extensionId: pid,
            command: cmdToken,
            handled: isStr ? Boolean(res) : Boolean(res && (res.handled || res.reply)),
            reply: isStr ? res : (typeof res?.reply === 'string' ? res.reply : ''),
            rawResult: res ?? null,
          },
        });
      } catch (err) {
        reply({
          ok: true,
          result: {
            ok: false,
            status: 500,
            extensionId: pid,
            command: cmdToken,
            handled: false,
            error: String(err?.message || err).slice(0, 200),
          },
        });
      }
      return;
    }
    if (method === 'runAction') {
      const pid = String(params?.id || '').trim();
      const actKey = String(params?.actionId || '').trim();
      const item = plugins.get(pid);
      if (!item) {
        reply({ ok: true, result: { ok: false, status: 404, error: '扩展不存在或未加载' } });
        return;
      }
      const action = item.norm.actions?.[actKey];
      if (!action || typeof action.run !== 'function') {
        reply({ ok: true, result: { ok: false, status: 404, error: '未知调试动作: ' + actKey } });
        return;
      }
      const cfg = params?.config && typeof params.config === 'object' ? params.config : {};
      const payload = isPlainObject(params?.payload) ? params.payload : {};
      try {
        const out = await measure(pid, () => action.run({
          config: cfg,
          payload,
          extensionDir: item.meta.dirPath || '',
          log: sandboxLog,
          downloadOfficialAsset: callHostDownloadAsset,
        }));
        reply({ ok: true, result: { ok: true, id: pid, action: actKey, result: out === undefined ? null : out } });
      } catch (err) {
        reply({
          ok: true,
          result: { ok: false, status: 500, id: pid, action: actKey, error: formatSandboxError(err) },
        });
      }
      return;
    }
    if (method === 'getSetupGuide') {
      const pid = String(params?.id || '').trim();
      const item = plugins.get(pid);
      if (!item) {
        reply({ ok: true, result: { ok: false, status: 404, error: '扩展不存在或未加载' } });
        return;
      }
      const guideFn = item.norm.setupGuide;
      if (typeof guideFn !== 'function') {
        reply({ ok: true, result: { ok: true, id: pid, hasSetupGuide: false, guide: null } });
        return;
      }
      const cfg = params?.config && typeof params.config === 'object' ? params.config : {};
      try {
        const out = await measure(pid, () => guideFn({ config: cfg, extensionDir: item.meta.dirPath || '', log: sandboxLog }));
        reply({ ok: true, result: { ok: true, id: pid, hasSetupGuide: true, guide: out === undefined ? null : out } });
      } catch (err) {
        reply({
          ok: true,
          result: { ok: false, status: 500, id: pid, error: String(err?.message || err).slice(0, 200) },
        });
      }
      return;
    }
    if (method === 'runConfigChange') {
      const pid = String(params?.id || '').trim();
      const item = plugins.get(pid);
      if (!item || typeof item.norm.onConfigChange !== 'function') {
        reply({ ok: true, result: { ok: true, skipped: true } });
        return;
      }
      const cfg = params?.config && typeof params.config === 'object' ? params.config : {};
      try {
        await measure(pid, () => item.norm.onConfigChange({ config: { ...cfg }, extensionDir: item.meta.dirPath || '', log: sandboxLog }));
        reply({ ok: true, result: { ok: true } });
      } catch (err) {
        reply({ ok: true, result: { ok: false, error: String(err?.message || err).slice(0, 200) } });
      }
      return;
    }
    if (method === 'observeMessage') {
      const pid = params.id;
      const fn = plugins.get(pid)?.norm.hooks?.onMessageObserved;
      if (typeof fn !== 'function' || busyObservers.has(fn)) {
        reply({ ok: true, result: 'busy' });
        return;
      }
      const config = params.config || {};
      const status = await measure(pid, () => runObservation(busyObservers, fn, {
        ...params.ctx, config, getConfig: () => ({ ...config }), log: sandboxLog,
      }));
      reply({ ok: true, result: status });
      return;
    }
    if (method === 'runHook') {
      const hookName = String(params?.hookName || '').trim();
      const disabled = new Set(Array.isArray(params?.disabledIds) ? params.disabledIds : []);
      const configs = params?.configs && typeof params.configs === 'object' ? params.configs : {};
      const results = [];
      const errors = [];
      const hits = [];
      for (const [pid, item] of plugins.entries()) {
        if (disabled.has(pid) || (params.only && !Object.hasOwn(configs, pid))) continue;
        const fn = item.norm.hooks?.[hookName];
        if (typeof fn !== 'function') continue;
        const cfg = configs[pid] || {};
        try {
          const out = await measure(pid, () => fn({
            ...(params?.ctx || {}),
            config: cfg,
            getConfig: () => ({ ...cfg }),
            log: sandboxLog,
          }));
          hits.push(pid);
          results.push({ pluginId: pid, output: out ?? null });
        } catch (err) {
          errors.push({ pluginId: pid, error: String(err?.message || err).slice(0, 200) });
        }
      }
      reply({ ok: true, result: { hookName, results, hits, errors } });
      return;
    }
    reply({ ok: false, error: 'Unknown method: ' + String(method) });
  } catch (err) {
    reply({ ok: false, error: err?.message || String(err) });
  }
});
`;

export function createSandboxedPluginHost({
  extensionsDir = '',
  sandboxHomeDir = '',
  callTimeoutMs = 5000,
  nodeExecPath = process.execPath,
  baseEnv = process.env,
  fetchImpl = globalThis.fetch,
  downloadConnectTimeoutMs = 20_000,
  downloadChunkIdleTimeoutMs = 30_000,
  log = () => {},
} = {}) {
  const targetDir = extensionsDir ? path.resolve(String(extensionsDir)) : '';
  let child = null;
  let closed = false;
  let rpcSeq = 0;
  let stdoutBuf = '';
  let watcher = null;
  let reloadTimer = null;
  let cachedManifests = [];
  let loadPlan = null;
  let resources = null;
  let restoring = null;
  let retryAt = 0;
  let recoveries = 0;
  let timeouts = 0;
  let failures = 0;
  const samples = new Map();

  function recordTimings(rows) {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (!row || typeof row.pluginId !== 'string' || !Number.isFinite(row.ms) || row.ms < 0) continue;
      const series = samples.get(row.pluginId) || [];
      if (series.length >= 128) series.shift();
      series.push({ ms: row.ms, failed: row.failed === true });
      samples.set(row.pluginId, series);
    }
  }

  function diagnostics() {
    const state = closed ? 'closed' : restoring ? 'recovering' : retryAt > Date.now() ? 'backoff'
      : !loadPlan ? 'idle' : child ? 'ready' : 'offline';
    const plugins = [];
    for (const [id, rows] of samples) {
      const values = rows.map(r => r.ms).sort((a, b) => a - b);
      const percentile = p => Math.round(values[Math.ceil(values.length * p) - 1] * 100) / 100;
      plugins.push({ id, count: rows.length, errors: rows.filter(r => r.failed).length,
        p50: percentile(0.5), p95: percentile(0.95) });
    }
    return { state, recoveries, timeouts, failures, pending: pending.size, plugins, resources: resources && { ...resources } };
  }
  let lastExitPromise = Promise.resolve();
  const pending = new Map();
  const activeHostDownloads = new Set();

  function syncChildRefState(proc = child) {
    if (!proc) return;
    if (pending.size > 0) {
      proc.ref?.();
      proc.stdout?.ref?.();
    } else {
      proc.unref?.();
      proc.stdin?.unref?.();
      proc.stdout?.unref?.();
      proc.stderr?.unref?.();
    }
  }

  function killChild(reason = 'sandbox terminated', errMeta = null) {
    const proc = child;
    child = null;
    resources = null;
    stdoutBuf = '';
    for (const ac of activeHostDownloads) {
      try { ac.abort(new Error(reason)); } catch {}
    }
    activeHostDownloads.clear();
    for (const [, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      const err = new Error(reason);
      if (errMeta && typeof errMeta === 'object') Object.assign(err, errMeta);
      entry.reject(err);
    }
    pending.clear();
    if (proc) {
      const waitExit = proc.exitCode !== null
        ? Promise.resolve()
        : new Promise((resolve) => {
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              clearTimeout(guard);
              resolve();
            };
            const guard = setTimeout(finish, 1500);
            proc.once('exit', finish);
            proc.once('close', finish);
            proc.once('error', finish);
          });
      try { proc.stdin?.destroy(); } catch {}
      try { proc.stdout?.destroy(); } catch {}
      try { proc.stderr?.destroy(); } catch {}
      try { proc.kill('SIGKILL'); } catch {
        try { proc.kill(); } catch {}
      }
      lastExitPromise = waitExit;
    }
    return lastExitPromise;
  }

  function ensureChild() {
    if (child && child.exitCode === null && !child.killed) return child;
    const cleanEnv = stripSensitiveEnv(baseEnv, { sandboxHomeDir });
    // 使用系统临时目录作为子进程工作目录，避免 Windows 下锁定临时 sandboxHomeDir 导致 rmSync EPERM
    const safeCwd = os.tmpdir();
    const proc = spawn(nodeExecPath, ['--input-type=module', '-e', CHILD_RUNNER_CODE], {
      cwd: safeCwd,
      env: cleanEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    proc.unref?.();
    proc.stdin?.unref?.();
    proc.stdout?.unref?.();
    proc.stderr?.unref?.();

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      if (child !== proc) return;
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg && msg.hostCallId != null && msg.hostMethod === 'downloadOfficialAsset') {
          const callId = msg.hostCallId;
          const reqAssetId = String(msg.params?.assetId || '').trim();
          const resolvedHome = sandboxHomeDir ? path.resolve(String(sandboxHomeDir)) : '';
          const dlBase = resolvedHome && resolvedHome !== targetDir
            ? path.join(resolvedHome, '.hakimi-downloads')
            : path.join(os.tmpdir(), 'hakimi-plugin-downloads');
          const ac = new AbortController();
          activeHostDownloads.add(ac);
          void downloadOfficialAssetOnHost({
            assetId: reqAssetId,
            stagingDir: dlBase,
            fetchImpl,
            connectTimeoutMs: downloadConnectTimeoutMs,
            chunkIdleTimeoutMs: downloadChunkIdleTimeoutMs,
            signal: ac.signal,
          }).then((dlRes) => {
            if (child === proc && !proc.killed && proc.exitCode === null) {
              try {
                proc.stdin.write(`${JSON.stringify({ hostReplyId: callId, ok: true, result: dlRes })}\n`, 'utf8');
              } catch {}
            } else if (dlRes?.tempFilePath) {
              try { fs.unlinkSync(dlRes.tempFilePath); } catch {}
            }
          }).catch((dlErr) => {
            if (child === proc && !proc.killed && proc.exitCode === null) {
              try {
                proc.stdin.write(`${JSON.stringify({ hostReplyId: callId, ok: false, error: dlErr?.message || String(dlErr) })}\n`, 'utf8');
              } catch {}
            }
          }).finally(() => {
            activeHostDownloads.delete(ac);
          });
          continue;
        }
        const waiter = pending.get(msg?.id);
        if (!waiter) continue;
        pending.delete(msg.id);
        clearTimeout(waiter.timer);
        syncChildRefState(proc);
        if (Number.isFinite(msg.resources?.rss) && Number.isFinite(msg.resources?.cpuMs)) {
          resources = { rss: msg.resources.rss, cpuMs: msg.resources.cpuMs, sampledAt: Date.now() };
        }
        recordTimings(msg.timings);
        if (msg.ok) waiter.resolve(msg.result);
        else waiter.reject(new Error(msg.error || 'plugin rpc error'));
      }
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      const text = String(chunk || '').trim();
      if (text) log(`[plugin-host] stderr: ${text.slice(0, 300)}`);
    });

    proc.on('exit', (code) => {
      if (child === proc) {
        killChild(`plugin sandbox exited (${code ?? 'signal'})`);
      }
    });
    proc.on('error', (err) => {
      if (child === proc) {
        killChild(`plugin sandbox error: ${err?.message ?? err}`);
      }
    });

    child = proc;
    return proc;
  }

  async function restore(plan) {
    await lastExitPromise;
    if (closed || plan !== loadPlan) throw new Error('插件加载计划已变更');
    try {
      const loaded = await dispatch('load', plan);
      if (closed || plan !== loadPlan) throw new Error('插件加载计划已变更');
      const ids = list => list.filter(m => !m.loadFailed && !m.skippedDisabled)
        .map(m => JSON.stringify([m.id, m.version, m.marketSource?.sha256])).sort();
      if (JSON.stringify(ids(loaded)) !== JSON.stringify(ids(cachedManifests))) {
        throw new Error('插件恢复清单不一致，请手动重载');
      }
      recoveries++;
      retryAt = 0;
    } catch (err) {
      if (!closed && plan === loadPlan) {
        failures++;
        retryAt = Date.now() + 3000;
        killChild('plugin recovery failed');
      }
      throw err;
    }
  }

  async function callRpc(method, params, timeoutMs) {
    const plan = loadPlan;
    if (plan && (restoring || !child || child.killed || child.exitCode !== null)) {
      if (closed || Date.now() < retryAt) throw new Error('插件宿主暂不可用');
      if (!restoring) {
        const task = restore(plan).finally(() => { if (restoring === task) restoring = null; });
        restoring = task;
      }
      await restoring;
      if (!child || plan !== loadPlan) throw new Error('插件宿主已切换');
    }
    return dispatch(method, params, timeoutMs);
  }

  function dispatch(method, params = {}, timeoutMs = callTimeoutMs) {
    if (closed) return Promise.reject(new Error('plugin host is closed'));
    const proc = ensureChild();
    const id = ++rpcSeq;
    const budget = Math.max(200, Number(timeoutMs) || callTimeoutMs);
    return new Promise((resolve, reject) => {
      const label = method === 'runAction' && params?.actionId ? `${method}:${params.actionId}` : method;
      const timer = setTimeout(() => {
        pending.delete(id);
        timeouts++;
        log(`[plugin-host] 🛡️ 扩展沙箱调用 "${label}" 超时 (${budget}ms)，已终止子进程，下次调用时尝试恢复`);
        killChild(
          `plugin sandbox interrupted because sibling rpc "${label}" timed out (${budget}ms)`,
          { code: 'EPLUGIN_SIBLING_ABORT', abortedByRpc: label },
        );
        const selfErr = new Error(`plugin rpc "${method}" timed out (${budget}ms)`);
        selfErr.code = 'EPLUGIN_RPC_TIMEOUT';
        reject(selfErr);
      }, budget);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      syncChildRefState(proc);
      try {
        proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`, 'utf8');
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        killChild(err?.message || 'stdin write failed');
        reject(err);
      }
    });
  }

  async function reload({ disabledIds = [], candidates } = {}) {
    if (closed) return [];
    loadPlan = null;
    restoring = null;
    retryAt = 0;
    await killChild('hot reload');
    if (closed) return [];
    const entries = candidates ?? listCandidateExtensionFiles(targetDir);
    if (entries.length === 0) {
      samples.clear();
      cachedManifests = [];
      return [];
    }
    const disabledSet = new Set(Array.isArray(disabledIds) ? disabledIds.map((x) => String(x || '').trim()) : []);
    const hasLoadable = entries.some((e) => {
      if (e.isDirectory) {
        const manifest = readHostJsonSafe(path.join(targetDir, e.name, 'extension.json'));
        const eid = String(manifest?.id || e.name).trim();
        return !disabledSet.has(eid) && !disabledSet.has(e.name);
      }
      return !disabledSet.has(e.name.replace(/\.(?:mjs|js)$/i, ''));
    });
    if (!hasLoadable) {
      samples.clear();
      cachedManifests = entries.map((e) => {
        if (e.isDirectory) {
          const dirFull = path.join(targetDir, e.name);
          const manifest = readHostJsonSafe(path.join(dirFull, 'extension.json'));
          const marketSource = readHostJsonSafe(path.join(dirFull, MARKET_SOURCE_FILE));
          const eid = String(manifest?.id || e.name).trim();
          const entryName = String(manifest?.entry || 'index.mjs').trim();
          return {
            id: eid,
            name: String(manifest?.name || eid).trim(),
            version: String(manifest?.version || '-').trim(),
            description: '已停用（未加载）',
            author: String(manifest?.author || '').trim(),
            license: String(manifest?.license || '').trim(),
            homepage: String(manifest?.homepage || '').trim(),
            api: Number(manifest?.api ?? 1) || 1,
            module: String(manifest?.module || '').trim(),
            capsuleId: String(manifest?.capsuleId || '').trim().slice(0, 64),
            capsuleLabel: String(manifest?.capsuleLabel || '').trim().slice(0, 40),
            tags: Array.isArray(manifest?.tags) ? manifest.tags : [],
            capabilities: Array.isArray(manifest?.capabilities) ? manifest.capabilities : [],
            source: marketSource ? 'market' : 'local',
            marketSource: marketSource || null,
            isDirectory: true,
            dirPath: dirFull,
            fileName: path.join(e.name, entryName),
            filePath: path.join(dirFull, entryName),
            commands: [],
            commandTriggers: [],
            hooks: [],
            settings: [],
            defaultConfig: {},
            actions: [],
            hasSetupGuide: false,
            hasOnConfigChange: false,
            skippedDisabled: true,
            loadFailed: false,
          };
        }
        const stem = e.name.replace(/\.(?:mjs|js)$/i, '');
        return {
          id: stem,
          name: stem,
          version: '-',
          description: '已停用（未加载）',
          author: '',
          license: '',
          homepage: '',
          api: 1,
          module: '',
          capsuleId: '',
          capsuleLabel: '',
          tags: [],
          capabilities: [],
          source: 'local',
          marketSource: null,
          isDirectory: false,
          fileName: e.name,
          filePath: path.join(targetDir, e.name),
          commands: [],
          commandTriggers: [],
          hooks: [],
          settings: [],
          defaultConfig: {},
          actions: [],
          hasSetupGuide: false,
          hasOnConfigChange: false,
          skippedDisabled: true,
          loadFailed: false,
        };
      });
      return cachedManifests;
    }
    const plan = { extensionsDir: targetDir, disabledIds: [...disabledSet], allowedNames: entries.map(e => e.name) };
    cachedManifests = await dispatch('load', plan);
    loadPlan = plan;
    const ids = new Set(cachedManifests.map(m => m.id));
    for (const id of samples.keys()) if (!ids.has(id)) samples.delete(id);
    return cachedManifests;
  }

  async function init(opts = {}) {
    return reload(opts);
  }

  function startWatch({ debounceMs = 250 } = {}) {
    if (watcher || !targetDir || !fs.existsSync(targetDir)) return;
    try {
      watcher = fs.watch(targetDir, (_eventType, filename) => {
        const fn = String(filename || '');
        if (fn && (fn.startsWith('_') || fn.startsWith('.'))) return;
        if (reloadTimer) clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
          reloadTimer = null;
          void reload().catch((err) => log(`[plugin-host] 热重载失败: ${err?.message ?? err}`));
        }, debounceMs);
        reloadTimer.unref?.();
      });
      watcher.unref?.();
    } catch {}
  }

  function stopWatch() {
    if (reloadTimer) {
      clearTimeout(reloadTimer);
      reloadTimer = null;
    }
    if (watcher) {
      try { watcher.close(); } catch {}
      watcher = null;
    }
  }

  function close() {
    closed = true;
    stopWatch();
    return killChild('plugin host closed');
  }

  return {
    init,
    reload,
    diagnostics,
    ping: () => callRpc('ping'),
    list: () => [...cachedManifests],
    isChildAlive: () => Boolean(child && child.exitCode === null && !child.killed),
    getChildPid: () => (child && child.exitCode === null && !child.killed ? child.pid : 0),
    runCommand: (text, { ctx = {}, configs = {}, disabledIds = [], only = false, timeoutMs = callTimeoutMs } = {}) =>
      callRpc('runCommand', { text, ctx, configs, disabledIds, only }, timeoutMs),
    testCommand: (id, text, { ctx = {}, config = {}, timeoutMs = callTimeoutMs } = {}) =>
      callRpc('testCommand', { id, text, ctx, config }, timeoutMs),
    runAction: (id, actionId, { config = {}, payload = {}, timeoutMs = 10_000 } = {}) =>
      callRpc('runAction', { id, actionId, config, payload }, timeoutMs),
    getSetupGuide: (id, { config = {}, timeoutMs = callTimeoutMs } = {}) =>
      callRpc('getSetupGuide', { id, config }, timeoutMs),
    runConfigChange: (id, { config = {}, timeoutMs = callTimeoutMs } = {}) =>
      callRpc('runConfigChange', { id, config }, timeoutMs),
    observeMessage: (id, ctx, config) => callRpc('observeMessage', { id, ctx, config }),
    runHook: (hookName, { ctx = {}, configs = {}, disabledIds = [], only = false, timeoutMs = callTimeoutMs } = {}) =>
      callRpc('runHook', { hookName, ctx, configs, disabledIds, only }, timeoutMs),
    startWatch,
    stopWatch,
    close,
    pathToFileURL,
  };
}
