/**
 * 统一热插拔扩展加载器 (src/extensions-loader.js)
 *
 * 允许用户在 `<DATA_DIR>/extensions/` 放入独立 `.mjs` / `.js` 扩展插件文件，
 * 实现自动热重载、自定义 `/` 命令拦截（0-Token 秒回）、消息/唤醒/回复生命周期钩子，
 * 以及控制台可视化设置表单（settings）、自定义调试动作（actions）与指令试跑。
 *
 * 安全升级（对标 `qq-bot-hakimi` `plugin_host.py`）：
 * 默认通过 `createSandboxedPluginHost` 在剥离全部宿主密钥环境变量的独立子进程中加载并执行扩展代码，
 * 单次超时自动熔断重启沙箱，彻底阻断恶意/缺陷脚本窃取宿主 Token 或卡死 `bridge.js` 主事件循环。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runObservation } from './plugin-host.js';
import { createPluginHosts, hostForEntry } from './plugin-hosts.js';
import { normalizeCapabilities, normalizeExtensionModule } from './extension-modules.js';

const HOOK_TIMEOUT_MS = 3000;
const ACTION_TIMEOUT_MS = 10_000;
const VALID_SETTING_TYPES = new Set(['boolean', 'text', 'password', 'number', 'textarea', 'select']);
const EXT_ID_RE = /^[a-z][a-z0-9-]{1,39}$/;
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.hakimi-cache', '.trash']);
const SNAPSHOT_DIR_NAME = '.hakimi-cache';
export const MARKET_SOURCE_FILE = '.hakimi-source.json';

const EXAMPLE_EXTENSION_SOURCE = `// 示例热插拔扩展模板：将本文件重命名为 ping.mjs 即可自动在无密钥沙箱子进程中热加载生效！
export default {
  id: 'example-ping',
  name: '示例 Ping 扩展',
  version: '1.0.0',
  description: '收到 /ping 时直接 0-Token 秒回 pong，支持控制台动态修改回复文案与试跑调试。',
  settings: [
    { key: 'prefix', label: '回复前缀', type: 'text', default: 'pong!', description: '收到 /ping 时返回的开头文本' },
    { key: 'showSession', label: '附带会话标识', type: 'boolean', default: true },
  ],
  commands: {
    '/ping': async ({ sessionKey, config }) => ({
      handled: true,
      reply: \`\${config?.prefix || 'pong!'} (来自沙箱扩展\${config?.showSession !== false ? \` · \${sessionKey}\` : ''})\`,
    }),
  },
  actions: {
    preview: {
      label: '预览回复效果',
      run: async ({ config }) => ({ preview: \`\${config?.prefix || 'pong!'} (来自沙箱扩展)\` }),
    },
  },
  hooks: {
    // 仅统计的插件可在顶层设 observeMessages: true，忽略 onMessage 返回值。
    // onMessage: async ({ sessionKey, text, config }) => ({ block: false }),
    // onBeforeWake: async ({ sessionKey, reason, config }) => ({ skip: false }),
    // onAfterReply: async ({ sessionKey, text, config }) => {},
    // onConfigChange: async ({ config }) => {},
  },
};
`;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function withTimeout(promise, ms, label) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timeout (${ms}ms)`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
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
  const key = String(raw.key || '').trim().replace(/[^\w.-]/g, '').slice(0, 64);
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
    if (Number.isFinite(Number(raw.step)) && Number(raw.step) > 0) out.step = Number(raw.step);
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
    const key = String(rawK || '').trim().replace(/[^\w.-]/g, '').slice(0, 64);
    if (!key) continue;
    let type = 'text';
    if (typeof rawV === 'boolean') type = 'boolean';
    else if (typeof rawV === 'number') type = 'number';
    else if (/(?:key|secret|token|password|cookie)/i.test(key)) type = 'password';
    else if (typeof rawV === 'string' && rawV.includes('\n')) type = 'textarea';
    else if (typeof rawV !== 'string') continue;
    inferred.push(normalizeSettingField({ key, label: key, type, default: rawV }));
  }
  return inferred.filter(Boolean);
}

function normalizeActionDefs(rawActions) {
  const out = {};
  if (!isPlainObject(rawActions)) return out;
  for (const [rawId, rawSpec] of Object.entries(rawActions).slice(0, 20)) {
    const id = String(rawId || '').trim().replace(/[^\w.-]/g, '').slice(0, 48);
    if (!id) continue;
    if (typeof rawSpec === 'function') {
      out[id] = { id, label: id, description: '', run: rawSpec };
    } else if (isPlainObject(rawSpec) && typeof rawSpec.run === 'function') {
      const rawTimeout = Number(rawSpec.timeoutMs);
      const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.max(3000, Math.min(180_000, Math.round(rawTimeout)))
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

function sanitizeHttpUrl(rawUrl) {
  const s = String(rawUrl || '').trim().slice(0, 500);
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.toString();
  } catch {}
  return '';
}

function sanitizeSetupGuide(rawGuide) {
  if (!isPlainObject(rawGuide)) return null;
  const VALID_STATUSES = new Set(['ok', 'warn', 'missing', 'info']);
  const checks = Array.isArray(rawGuide.checks)
    ? rawGuide.checks.slice(0, 30).map((c) => {
        if (!isPlainObject(c)) return null;
        const statusRaw = String(c.status || 'info').trim().toLowerCase();
        return {
          id: String(c.id || '').trim().slice(0, 48),
          label: String(c.label || '').trim().slice(0, 80),
          status: VALID_STATUSES.has(statusRaw) ? statusRaw : 'info',
          detail: String(c.detail || '').trim().slice(0, 400),
          actionId: String(c.actionId || '').trim().slice(0, 48),
          actionLabel: String(c.actionLabel || '').trim().slice(0, 48),
        };
      }).filter((c) => c && c.label)
    : [];
  const steps = Array.isArray(rawGuide.steps)
    ? rawGuide.steps.slice(0, 20).map((st) => {
        if (!isPlainObject(st)) return null;
        return {
          title: String(st.title || '').trim().slice(0, 100),
          detail: String(st.detail || '').trim().slice(0, 500),
          command: String(st.command || '').trim().slice(0, 400),
          actionId: String(st.actionId || '').trim().slice(0, 48),
          actionLabel: String(st.actionLabel || '').trim().slice(0, 60),
          url: sanitizeHttpUrl(st.url),
          urlLabel: String(st.urlLabel || '').trim().slice(0, 60),
        };
      }).filter((st) => st && (st.title || st.detail))
    : [];
  const links = Array.isArray(rawGuide.links)
    ? rawGuide.links.slice(0, 20).map((lk) => {
        if (!isPlainObject(lk)) return null;
        const url = sanitizeHttpUrl(lk.url);
        if (!url) return null;
        return {
          label: String(lk.label || url).trim().slice(0, 80),
          url,
          license: String(lk.license || '').trim().slice(0, 40),
        };
      }).filter(Boolean)
    : [];
  return {
    title: String(rawGuide.title || '环境初始化与使用引导').trim().slice(0, 120),
    summary: String(rawGuide.summary || '').trim().slice(0, 500),
    notice: String(rawGuide.notice || '').trim().slice(0, 600),
    checks,
    steps,
    links,
  };
}

function readJsonFileSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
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
  return `${Math.round(maxMtime)}_${files.length}`;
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

function normalizeExtensionDef(rawMod, fileName, manifest = null) {
  const def = rawMod && typeof rawMod.default === 'object' ? rawMod.default : rawMod;
  if (!def || typeof def !== 'object') return null;
  const fallbackId = fileName.replace(/\.(?:mjs|js|cjs)$/i, '');
  const id = String(def.id || manifest?.id || fallbackId).trim().replace(/[^\w.-]/g, '_');
  if (!id) return null;

  const commands = {};
  if (Array.isArray(def.commands)) {
    for (const item of def.commands) {
      const cleanCmd = String(item?.trigger || '').trim();
      if (cleanCmd && typeof item?.handler === 'function') {
        commands[cleanCmd] = item.handler;
      }
    }
  } else if (def.commands && typeof def.commands === 'object') {
    for (const [cmd, fn] of Object.entries(def.commands)) {
      const cleanCmd = String(cmd || '').trim();
      if (cleanCmd && typeof fn === 'function') {
        commands[cleanCmd] = fn;
      }
    }
  }

  const hooks = {};
  const rawHooks = def.hooks && typeof def.hooks === 'object' ? def.hooks : def;
  for (const hookName of ['onMessage', 'onBeforeWake', 'onAfterReply']) {
    if (typeof rawHooks?.[hookName] === 'function') {
      hooks[hookName] = rawHooks[hookName];
    }
  }

  if (def.observeMessages === true && hooks.onMessage) {
    hooks.onMessageObserved = hooks.onMessage;
    delete hooks.onMessage;
  }
  const onConfigChange = typeof rawHooks?.onConfigChange === 'function'
    ? rawHooks.onConfigChange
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
  const modNorm = normalizeExtensionModule(def.module ?? manifest?.module);
  const capsuleId = String(def.capsuleId || manifest?.capsuleId || '').trim().slice(0, 64);
  const capsuleLabel = String(def.capsuleLabel || manifest?.capsuleLabel || '').trim().slice(0, 40);
  const capabilities = normalizeCapabilities(
    Array.isArray(manifest?.capabilities) ? manifest.capabilities : def.capabilities,
  );
  const rawTags = Array.isArray(manifest?.tags) ? manifest.tags : (Array.isArray(def.tags) ? def.tags : []);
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
    module: modNorm.module,
    moduleLabel: modNorm.moduleLabel,
    capsuleId,
    capsuleLabel,
    tags,
    capabilities,
    commands,
    hooks,
    settings,
    defaultConfig,
    actions,
    setupGuide,
    hasSetupGuide: Boolean(setupGuide),
    onConfigChange,
  };
}

function coerceSettingValue(setting, rawVal, prevVal) {
  if (setting.type === 'boolean') {
    if (rawVal === undefined) return Boolean(prevVal);
    if (typeof rawVal === 'string') return rawVal === 'true' || rawVal === '1';
    return Boolean(rawVal);
  }
  if (setting.type === 'number') {
    if (rawVal === undefined || rawVal === '') return Number.isFinite(Number(prevVal)) ? Number(prevVal) : setting.default;
    let n = Number(rawVal);
    if (!Number.isFinite(n)) return Number.isFinite(Number(prevVal)) ? Number(prevVal) : setting.default;
    if (setting.min !== undefined) n = Math.max(setting.min, n);
    if (setting.max !== undefined) n = Math.min(setting.max, n);
    return n;
  }
  if (setting.type === 'select') {
    if (rawVal === undefined) return prevVal !== undefined ? String(prevVal) : String(setting.default ?? '');
    const nextStr = String(rawVal);
    if (Array.isArray(setting.options) && setting.options.length > 0) {
      const allowed = new Set(setting.options.map((o) => String(o.value)));
      if (!allowed.has(nextStr)) return prevVal !== undefined ? String(prevVal) : String(setting.options[0].value);
    }
    return nextStr;
  }
  if (rawVal === undefined) return prevVal !== undefined ? String(prevVal) : String(setting.default ?? '');
  return String(rawVal ?? '').slice(0, 4000);
}

/**
 * 创建热插拔扩展管理器（默认运行于无密钥子进程沙箱）。
 * @param {object} opts
 */
export function createExtensionManager({
  extensionsDir = '',
  stateDir = '',
  sandboxHomeDir = '',
  sandbox = true,
  baseEnv = process.env,
  log = () => {},
} = {}) {
  const extDir = path.resolve(extensionsDir || path.join(stateDir || process.cwd(), 'extensions'));
  const stateFile = stateDir ? path.join(path.resolve(stateDir), 'extensions-state.json') : '';
  const configFile = stateDir ? path.join(path.resolve(stateDir), 'extensions-config.json') : '';
  const resolvedSandboxHome = sandboxHomeDir
    ? path.resolve(String(sandboxHomeDir))
    : (stateDir ? path.join(path.resolve(stateDir), 'plugin-sandbox-home') : path.join(os.tmpdir(), 'qq-cat-plugin-sandbox'));
  const useSandbox = sandbox !== false;

  const sandboxHost = useSandbox
    ? createPluginHosts({
        extensionsDir: extDir,
        sandboxHomeDir: resolvedSandboxHome,
        callTimeoutMs: HOOK_TIMEOUT_MS,
        baseEnv,
        log,
      })
    : null;

  const disabledIds = new Set();
  const configsById = new Map(); // id -> plain config object
  const registry = new Map(); // id -> record
  let watcher = null;
  let reloadTimer = null;
  const pausedEntries = [];
  const watchedChanges = new Map();
  const pendingReloads = new Map();

  function waitForPlugin(id) {
    const rec = registry.get(String(id || '').trim());
    if (!rec || !useSandbox || !pendingReloads.size) return reloadChain;
    const scope = hostForEntry(rec.fileName);
    // 全量重载、同宿主重载仍需等待。不同宿主的已注册动作可以继续。
    let barrier;
    for (const [job, affected] of pendingReloads) {
      if (!affected || affected === scope) barrier = job;
    }
    return barrier;
  }
  let reloadChain = Promise.resolve();
  let servingBarrier = reloadChain;
  let closed = false;
  const observers = new Map();
  const busyObservers = new WeakSet();
  const observation = { queued: 0, active: 0, completed: 0, dropped: 0, timeouts: 0, errors: 0 };
  const waits = new Map();

  function discardObservations(id) {
    const lane = observers.get(id);
    if (!lane) return;
    observers.delete(id);
    clearImmediate(lane.timer);
    observation.dropped += lane.queue.length;
    observation.queued -= lane.queue.length;
    lane.queue.length = 0;
  }

  function scheduleObservation(rec, lane) {
    if (lane.running || lane.timer || !lane.queue.length || observers.get(rec.id) !== lane) return;
    lane.timer = setImmediate(async () => {
      lane.timer = null;
      if (closed || registry.get(rec.id) !== rec || disabledIds.has(rec.id)) {
        discardObservations(rec.id);
        return;
      }
      const ctx = lane.queue.shift();
      observation.queued--;
      observation.active++;
      lane.running = true;
      try {
        const config = getConfig(rec.id, { maskSecrets: false });
        const status = useSandbox
          ? await sandboxHost.observeMessage(rec.id, ctx, config)
          : await runObservation(busyObservers, rec.hooks.onMessageObserved, {
              ...ctx, config, getConfig: () => ({ ...config }), log,
            });
        if (status === 'done') {
          observation.completed++;
          rec.hitCount++;
        } else if (status === 'timeout') {
          observation.timeouts++;
          rec.errorCount++;
        } else observation.dropped++;
      } catch {
        observation.errors++;
        rec.errorCount++;
      } finally {
        lane.running = false;
        observation.active--;
        scheduleObservation(rec, lane);
      }
    });
  }

  function enqueueObservations(ctx) {
    if (closed) return;
    for (const rec of registry.values()) {
      if ((useSandbox && !rec.observeMessages) || !rec.hooks?.onMessageObserved || rec.loadFailed || disabledIds.has(rec.id)) continue;
      let lane = observers.get(rec.id);
      if (!lane) {
        lane = { running: false, timer: null, queue: [] };
        observers.set(rec.id, lane);
      }
      if (lane.queue.length >= 32 || observation.queued + observation.active >= 128
        || (ctx.text?.length || 0) + (ctx.rawText?.length || 0) > 32768) {
        observation.dropped++;
        continue;
      }
      lane.queue.push({ ...ctx });
      observation.queued++;
      scheduleObservation(rec, lane);
    }
  }

  async function trackWait(stage, fn) {
    const start = performance.now();
    try { return await fn(); }
    finally {
      const rows = waits.get(stage) || [];
      if (rows.length === 128) rows.shift();
      rows.push(performance.now() - start);
      waits.set(stage, rows);
    }
  }

  function chatDiagnostics() {
    const stages = [];
    for (const [name, rows] of waits) {
      const sorted = [...rows].sort((a, b) => a - b);
      const read = p => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(2));
      stages.push({ name, count: rows.length, p50: read(0.5), p95: read(0.95) });
    }
    return { ...observation, stages };
  }

  function pauseWatch(entry = '') {
    pausedEntries.push(entry);
    if (reloadTimer) {
      clearTimeout(reloadTimer);
      reloadTimer = null;
    }
  }

  function resumeWatch() {
    pausedEntries.pop();
    if (!pausedEntries.length && watchedChanges.size) scheduleWatchReload();
  }

  function scheduleWatchReload() {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      const changedEntry = watchedChanges.size === 1 ? watchedChanges.values().next().value : null;
      watchedChanges.clear();
      void reload({ changedEntry }).catch(err => log('[extensions] 自动重载失败 ' + err.message));
    }, 200);
    reloadTimer.unref?.();
  }

  function loadDisabledState() {
    disabledIds.clear();
    if (!stateFile) return;
    try {
      if (!fs.existsSync(stateFile)) return;
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8').replace(/^\uFEFF/, ''));
      if (Array.isArray(raw?.disabled)) {
        for (const id of raw.disabled) {
          const clean = String(id || '').trim();
          if (clean) disabledIds.add(clean);
        }
      }
    } catch {}
  }

  function saveDisabledState() {
    if (!stateFile) return;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(
        stateFile,
        `${JSON.stringify({ updatedAt: Date.now(), disabled: [...disabledIds].sort() }, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
    } catch (err) {
      log(`[extensions] 保存扩展启停状态失败: ${err?.message ?? err}`);
    }
  }

  function loadConfigStore() {
    configsById.clear();
    if (!configFile) return;
    try {
      if (!fs.existsSync(configFile)) return;
      const raw = JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, ''));
      if (isPlainObject(raw?.configs)) {
        for (const [id, cfgObj] of Object.entries(raw.configs)) {
          const cleanId = String(id || '').trim();
          if (cleanId && isPlainObject(cfgObj)) {
            configsById.set(cleanId, { ...cfgObj });
          }
        }
      }
    } catch (err) {
      log(`[extensions] 读取扩展配置失败: ${err?.message ?? err}`);
    }
  }

  function saveConfigStore() {
    if (!configFile) return;
    const tmp = `${configFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      const out = Object.create(null);
      for (const [id, cfgObj] of configsById.entries()) {
        out[id] = cfgObj;
      }
      fs.writeFileSync(
        tmp,
        `${JSON.stringify({ updatedAt: Date.now(), configs: out }, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      fs.renameSync(tmp, configFile);
    } catch (err) {
      log(`[extensions] 保存扩展配置失败: ${err?.message ?? err}`);
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
    }
  }

  function getConfig(id, { maskSecrets = false } = {}) {
    const clean = String(id || '').trim();
    const rec = registry.get(clean);
    const persisted = configsById.get(clean) || {};
    const merged = { ...(rec?.defaultConfig || {}) };
    if (Array.isArray(rec?.settings)) {
      for (const s of rec.settings) {
        if (merged[s.key] === undefined) merged[s.key] = s.default;
      }
    }
    for (const [k, v] of Object.entries(persisted)) {
      merged[k] = v;
    }
    if (!maskSecrets) return merged;

    const secretSet = new Set(
      (rec?.settings || []).filter((s) => s.secret).map((s) => s.key),
    );
    const out = {};
    for (const [k, v] of Object.entries(merged)) {
      out[k] = secretSet.has(k) ? '' : v;
    }
    return out;
  }

  function getMatchingConfigs(field, name) {
    const out = Object.create(null);
    for (const [id, rec] of registry) {
      if (rec.loadFailed || disabledIds.has(id) || !rec[field]?.[name]) continue;
      out[id] = getConfig(id, { maskSecrets: false });
    }
    return out;
  }

  function getSecretConfiguredMap(id) {
    const clean = String(id || '').trim();
    const rec = registry.get(clean);
    const full = getConfig(clean, { maskSecrets: false });
    const map = {};
    for (const s of rec?.settings || []) {
      if (s.secret) {
        map[s.key] = Boolean(String(full[s.key] ?? '').trim());
      }
    }
    return map;
  }

  function ensureDirAndTemplate() {
    fs.mkdirSync(extDir, { recursive: true });
    const tplPath = path.join(extDir, '_example-ping.example.mjs');
    if (!fs.existsSync(tplPath)) {
      try {
        fs.writeFileSync(tplPath, EXAMPLE_EXTENSION_SOURCE, 'utf8');
      } catch {}
    }
  }

  async function doReloadSandboxed(prevStats, scope, warm, validate) {
    const nextMap = new Map();
    const manifests = await sandboxHost.reload({ scope, warm, validate, disabledIds: [...disabledIds] });
    for (const m of manifests) {
      if (scope && hostForEntry(m.fileName) !== scope && registry.has(m.id)) {
        nextMap.set(m.id, registry.get(m.id));
        continue;
      }
      const prev = prevStats.get(m.id);
      const modNorm = normalizeExtensionModule(m.module);
      const caps = normalizeCapabilities(m.capabilities);
      if (m.skippedDisabled) {
        nextMap.set(m.id, {
          id: m.id,
          name: prev?.name || m.name || m.id,
          version: prev?.version || m.version || '-',
          description: prev?.description || '已停用（未加载）',
          author: m.author || prev?.author || '',
          license: m.license || prev?.license || '',
          homepage: m.homepage || prev?.homepage || '',
          api: m.api || prev?.api || 1,
          module: modNorm.module,
          moduleLabel: modNorm.moduleLabel,
          capsuleId: String(m.capsuleId || prev?.capsuleId || '').trim().slice(0, 64),
          capsuleLabel: String(m.capsuleLabel || prev?.capsuleLabel || '').trim().slice(0, 40),
          tags: Array.isArray(m.tags) ? m.tags : (prev?.tags || []),
          capabilities: caps,
          source: m.source || prev?.source || 'local',
          marketSource: m.marketSource || prev?.marketSource || null,
          isDirectory: Boolean(m.isDirectory),
          dirPath: m.dirPath || '',
          fileName: m.fileName,
          filePath: m.filePath,
          commands: {},
          hooks: {},
          settings: prev?.settings || [],
          defaultConfig: prev?.defaultConfig || {},
          actions: {},
          hasSetupGuide: false,
          hasOnConfigChange: false,
          skippedDisabled: true,
          loadedAt: Date.now(),
          enabled: false,
          errorCount: prev?.errorCount || 0,
          lastError: prev?.lastError || '',
          hitCount: prev?.hitCount || 0,
          loadFailed: false,
        });
        continue;
      }
      if (m.loadFailed) {
        const msg = String(m.loadError || '扩展加载失败').slice(0, 200);
        log(`[extensions] 沙箱加载扩展 ${m.fileName} 失败: ${msg}`);
        nextMap.set(m.id, {
          id: m.id,
          name: m.name || m.id,
          version: m.version || '-',
          description: '加载失败',
          author: m.author || '',
          license: m.license || '',
          homepage: m.homepage || '',
          api: m.api || 1,
          module: modNorm.module,
          moduleLabel: modNorm.moduleLabel,
          capsuleId: String(m.capsuleId || '').trim().slice(0, 64),
          capsuleLabel: String(m.capsuleLabel || '').trim().slice(0, 40),
          tags: Array.isArray(m.tags) ? m.tags : [],
          capabilities: caps,
          source: m.source || 'local',
          marketSource: m.marketSource || null,
          isDirectory: Boolean(m.isDirectory),
          dirPath: m.dirPath || '',
          fileName: m.fileName,
          filePath: m.filePath,
          commands: {},
          hooks: {},
          settings: [],
          defaultConfig: {},
          actions: {},
          hasSetupGuide: false,
          hasOnConfigChange: false,
          skippedDisabled: false,
          loadedAt: Date.now(),
          enabled: false,
          errorCount: (prev?.errorCount || 0) + 1,
          lastError: msg,
          hitCount: prev?.hitCount || 0,
          loadFailed: true,
        });
        continue;
      }
      const isDisabled = disabledIds.has(m.id);
      const cmdMap = {};
      for (const trig of m.commandTriggers || (m.commands || []).map((c) => c.trigger)) {
        if (trig) cmdMap[trig] = true;
      }
      const hookMap = {};
      for (const hk of m.hooks || []) {
        if (hk) hookMap[hk] = true;
      }
      const actionMap = {};
      for (const act of m.actions || []) {
        if (act?.id) {
          actionMap[act.id] = {
            id: act.id,
            label: act.label || act.id,
            description: act.description || '',
            ...(act.timeoutMs ? { timeoutMs: act.timeoutMs } : {}),
          };
        }
      }
      nextMap.set(m.id, {
        id: m.id,
        name: m.name || m.id,
        version: m.version || '1.0.0',
        description: m.description || '',
        author: m.author || '',
        license: m.license || '',
        homepage: m.homepage || '',
        api: m.api || 1,
        module: modNorm.module,
        moduleLabel: modNorm.moduleLabel,
        capsuleId: String(m.capsuleId || '').trim().slice(0, 64),
        capsuleLabel: String(m.capsuleLabel || '').trim().slice(0, 40),
        tags: Array.isArray(m.tags) ? m.tags : [],
        capabilities: caps,
        source: m.source || 'local',
        marketSource: m.marketSource || null,
        isDirectory: Boolean(m.isDirectory),
        dirPath: m.dirPath || '',
        fileName: m.fileName,
        filePath: m.filePath,
        commands: isDisabled ? {} : cmdMap,
        hooks: isDisabled ? {} : hookMap,
        observeMessages: m.observeMessages === true,
        settings: Array.isArray(m.settings) ? m.settings : [],
        defaultConfig: isPlainObject(m.defaultConfig) ? m.defaultConfig : {},
        actions: isDisabled ? {} : actionMap,
        hasSetupGuide: isDisabled ? false : Boolean(m.hasSetupGuide),
        hasOnConfigChange: isDisabled ? false : Boolean(m.hasOnConfigChange),
        skippedDisabled: false,
        loadedAt: Date.now(),
        enabled: !isDisabled,
        errorCount: prev?.errorCount || 0,
        lastError: prev?.lastError || '',
        hitCount: prev?.hitCount || 0,
        loadFailed: false,
      });
    }
    return nextMap;
  }

  async function doReloadInProcess(prevStats) {
    const nextMap = new Map();
    let entries = [];
    try {
      entries = fs.readdirSync(extDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      log(`[extensions] 读取扩展目录失败: ${err?.message ?? err}`);
      return nextMap;
    }

    for (const entry of entries) {
      const fn = entry.name;
      if (fn.startsWith('_') || fn.startsWith('.')) continue;

      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(fn)) continue;
        const dirFull = path.join(extDir, fn);
        const manifest = readJsonFileSafe(path.join(dirFull, 'extension.json'));
        const marketSource = readJsonFileSafe(path.join(dirFull, MARKET_SOURCE_FILE));
        const extId = String(manifest?.id || fn).trim().replace(/[^\w.-]/g, '_');

        let entryFile = String(manifest?.entry || 'index.mjs').trim();
        if (!fs.existsSync(path.join(dirFull, entryFile))) {
          if (fs.existsSync(path.join(dirFull, 'index.mjs'))) entryFile = 'index.mjs';
          else if (fs.existsSync(path.join(dirFull, 'index.js'))) entryFile = 'index.js';
          else continue;
        }
        const fullPath = path.join(dirFull, entryFile);

        if (disabledIds.has(extId) || disabledIds.has(fn)) {
          const prev = prevStats.get(extId) || prevStats.get(fn);
          const modNorm = normalizeExtensionModule(manifest?.module);
          nextMap.set(extId, {
            id: extId,
            name: prev?.name || manifest?.name || extId,
            version: prev?.version || manifest?.version || '-',
            description: prev?.description || '已停用（未加载）',
            author: String(manifest?.author || ''),
            license: String(manifest?.license || ''),
            homepage: String(manifest?.homepage || ''),
            api: Number(manifest?.api ?? 1) || 1,
            module: modNorm.module,
            moduleLabel: modNorm.moduleLabel,
            capsuleId: String(manifest?.capsuleId || prev?.capsuleId || '').trim().slice(0, 64),
            capsuleLabel: String(manifest?.capsuleLabel || prev?.capsuleLabel || '').trim().slice(0, 40),
            tags: Array.isArray(manifest?.tags) ? manifest.tags : [],
            capabilities: normalizeCapabilities(manifest?.capabilities),
            source: marketSource ? 'market' : 'local',
            marketSource: marketSource || null,
            isDirectory: true,
            dirPath: dirFull,
            fileName: path.join(fn, entryFile),
            filePath: fullPath,
            commands: {},
            hooks: {},
            settings: prev?.settings || [],
            defaultConfig: prev?.defaultConfig || {},
            actions: {},
            setupGuide: null,
            hasSetupGuide: false,
            onConfigChange: null,
            skippedDisabled: true,
            loadedAt: Date.now(),
            enabled: false,
            errorCount: prev?.errorCount || 0,
            lastError: prev?.lastError || '',
            hitCount: prev?.hitCount || 0,
            loadFailed: false,
          });
          continue;
        }

        try {
          const stamp = computeDirStamp(dirFull);
          const snapEntry = prepareDirectoryEntrySnapshot(dirFull, entryFile, stamp);
          const href = `${pathToFileURL(snapEntry).href}?v=${encodeURIComponent(stamp)}`;
          const mod = await import(href);
          const norm = normalizeExtensionDef(mod, fn, manifest);
          if (!norm) throw new Error('扩展未导出有效默认对象');
          const prev = prevStats.get(norm.id);
          const isDisabled = disabledIds.has(norm.id);
          nextMap.set(norm.id, {
            ...norm,
            commands: isDisabled ? {} : norm.commands,
            hooks: isDisabled ? {} : norm.hooks,
            actions: isDisabled ? {} : norm.actions,
            setupGuide: isDisabled ? null : norm.setupGuide,
            hasSetupGuide: isDisabled ? false : Boolean(norm.setupGuide),
            onConfigChange: isDisabled ? null : norm.onConfigChange,
            skippedDisabled: false,
            source: marketSource ? 'market' : 'local',
            marketSource: marketSource || null,
            isDirectory: true,
            dirPath: dirFull,
            fileName: path.join(fn, entryFile),
            filePath: fullPath,
            loadedAt: Date.now(),
            enabled: !isDisabled,
            errorCount: prev?.errorCount || 0,
            lastError: prev?.lastError || '',
            hitCount: prev?.hitCount || 0,
            loadFailed: false,
          });
        } catch (err) {
          const msg = String(err?.message || err).slice(0, 200);
          log(`[extensions] 加载目录扩展 ${fn} 失败: ${msg}`);
          const modNorm = normalizeExtensionModule(manifest?.module);
          nextMap.set(extId, {
            id: extId,
            name: manifest?.name || extId,
            version: manifest?.version || '-',
            description: '加载失败',
            author: String(manifest?.author || ''),
            license: String(manifest?.license || ''),
            homepage: String(manifest?.homepage || ''),
            api: Number(manifest?.api ?? 1) || 1,
            module: modNorm.module,
            moduleLabel: modNorm.moduleLabel,
            capsuleId: String(manifest?.capsuleId || '').trim().slice(0, 64),
            capsuleLabel: String(manifest?.capsuleLabel || '').trim().slice(0, 40),
            tags: Array.isArray(manifest?.tags) ? manifest.tags : [],
            capabilities: normalizeCapabilities(manifest?.capabilities),
            source: marketSource ? 'market' : 'local',
            marketSource: marketSource || null,
            isDirectory: true,
            dirPath: dirFull,
            fileName: path.join(fn, entryFile),
            filePath: fullPath,
            commands: {},
            hooks: {},
            settings: [],
            defaultConfig: {},
            actions: {},
            setupGuide: null,
            hasSetupGuide: false,
            onConfigChange: null,
            skippedDisabled: false,
            loadedAt: Date.now(),
            enabled: false,
            errorCount: (prevStats.get(extId)?.errorCount || 0) + 1,
            lastError: msg,
            hitCount: prevStats.get(extId)?.hitCount || 0,
            loadFailed: true,
          });
        }
        continue;
      }

      if (!entry.isFile()) continue;
      if (/\.example\./i.test(fn)) continue;
      if (!/\.(?:mjs|js)$/i.test(fn)) continue;

      const fileStemId = fn.replace(/\.(?:mjs|js)$/i, '');
      const fullPath = path.join(extDir, fn);
      if (disabledIds.has(fileStemId)) {
        const prev = prevStats.get(fileStemId);
        const modNorm = normalizeExtensionModule('');
        nextMap.set(fileStemId, {
          id: fileStemId,
          name: prev?.name || fileStemId,
          version: prev?.version || '-',
          description: prev?.description || '已停用（未加载）',
          author: '',
          license: '',
          homepage: '',
          api: 1,
          module: modNorm.module,
          moduleLabel: modNorm.moduleLabel,
          capsuleId: prev?.capsuleId || '',
          capsuleLabel: prev?.capsuleLabel || '',
          tags: [],
          capabilities: [],
          source: 'local',
          marketSource: null,
          isDirectory: false,
          fileName: fn,
          filePath: fullPath,
          commands: {},
          hooks: {},
          settings: prev?.settings || [],
          defaultConfig: prev?.defaultConfig || {},
          actions: {},
          setupGuide: null,
          hasSetupGuide: false,
          onConfigChange: null,
          skippedDisabled: true,
          loadedAt: Date.now(),
          enabled: false,
          errorCount: prev?.errorCount || 0,
          lastError: prev?.lastError || '',
          hitCount: prev?.hitCount || 0,
          loadFailed: false,
        });
        continue;
      }
      let mtimeMs = Date.now();
      try {
        mtimeMs = Math.round(fs.statSync(fullPath).mtimeMs) || Date.now();
      } catch {}

      try {
        const href = `${pathToFileURL(fullPath).href}?t=${mtimeMs}`;
        const mod = await import(href);
        const norm = normalizeExtensionDef(mod, fn);
        if (!norm) throw new Error('扩展未导出有效默认对象');
        const prev = prevStats.get(norm.id);
        const isDisabled = disabledIds.has(norm.id);
        nextMap.set(norm.id, {
          ...norm,
          commands: isDisabled ? {} : norm.commands,
          hooks: isDisabled ? {} : norm.hooks,
          actions: isDisabled ? {} : norm.actions,
          setupGuide: isDisabled ? null : norm.setupGuide,
          hasSetupGuide: isDisabled ? false : Boolean(norm.setupGuide),
          onConfigChange: isDisabled ? null : norm.onConfigChange,
          skippedDisabled: false,
          source: 'local',
          marketSource: null,
          isDirectory: false,
          fileName: fn,
          filePath: fullPath,
          loadedAt: Date.now(),
          enabled: !isDisabled,
          errorCount: prev?.errorCount || 0,
          lastError: prev?.lastError || '',
          hitCount: prev?.hitCount || 0,
          loadFailed: false,
        });
      } catch (err) {
        const failId = fn.replace(/\.(?:mjs|js)$/i, '');
        const msg = String(err?.message || err).slice(0, 200);
        log(`[extensions] 加载扩展 ${fn} 失败: ${msg}`);
        const modNorm = normalizeExtensionModule('');
        nextMap.set(failId, {
          id: failId,
          name: failId,
          version: '-',
          description: '加载失败',
          author: '',
          license: '',
          homepage: '',
          api: 1,
          module: modNorm.module,
          moduleLabel: modNorm.moduleLabel,
          capsuleId: '',
          capsuleLabel: '',
          tags: [],
          capabilities: [],
          source: 'local',
          marketSource: null,
          isDirectory: false,
          fileName: fn,
          filePath: fullPath,
          commands: {},
          hooks: {},
          settings: [],
          defaultConfig: {},
          actions: {},
          setupGuide: null,
          hasSetupGuide: false,
          onConfigChange: null,
          skippedDisabled: false,
          loadedAt: Date.now(),
          enabled: false,
          errorCount: (prevStats.get(failId)?.errorCount || 0) + 1,
          lastError: msg,
          hitCount: prevStats.get(failId)?.hitCount || 0,
          loadFailed: true,
        });
      }
    }
    return nextMap;
  }

  async function doReload(scope, warm, validate) {
    if (!warm) {
      for (const [id, rec] of registry) {
        if (!scope || hostForEntry(rec.fileName) === scope) discardObservations(id);
      }
    }
    ensureDirAndTemplate();
    loadDisabledState();
    loadConfigStore();
    const prevStats = new Map();
    for (const [id, rec] of registry.entries()) {
      prevStats.set(id, {
        name: rec.name,
        version: rec.version,
        description: rec.description,
        capsuleId: rec.capsuleId || '',
        capsuleLabel: rec.capsuleLabel || '',
        settings: rec.settings,
        defaultConfig: rec.defaultConfig,
        errorCount: rec.errorCount || 0,
        lastError: rec.lastError || '',
        hitCount: rec.hitCount || 0,
      });
    }

    const nextMap = useSandbox
      ? await doReloadSandboxed(prevStats, scope, warm, validate)
      : await doReloadInProcess(prevStats);

    for (const [id, rec] of registry) {
      if (nextMap.get(id) === rec) continue;
      discardObservations(id);
      const next = nextMap.get(id);
      if (warm && next && !next.loadFailed) {
        next.hitCount = rec.hitCount;
        next.errorCount = rec.errorCount;
        next.lastError = rec.lastError;
      }
    }
    registry.clear();
    for (const [k, v] of nextMap.entries()) {
      registry.set(k, v);
    }
    return list();
  }

  let initialized = false;
  async function reload({ changedEntry, warm = true, validate } = {}) {
    const scope = useSandbox && initialized && changedEntry ? hostForEntry(changedEntry) : null;
    const rolling = Boolean(scope && warm);
    const run = async () => {
      const result = await doReload(scope, rolling, validate);
      initialized = true;
      return result;
    };
    const job = reloadChain.then(run, run);
    reloadChain = job.catch(() => {});
    if (!rolling) servingBarrier = reloadChain;
    // 只有重载发起者接收失败，等候调用继续使用保留下来的注册表。
    const barrier = reloadChain;
    pendingReloads.set(barrier, scope);
    try { return await job; }
    finally { pendingReloads.delete(barrier); }
  }

  async function init() {
    return reload();
  }

  function startWatch() {
    if (watcher) return;
    ensureDirAndTemplate();
    try {
      watcher = fs.watch(extDir, (_eventType, fileName) => {
        const fn = String(fileName || '');
        if (pausedEntries.some(entry => !entry || entry === fn)) return;
        if (fn && (fn.startsWith('_') || fn.startsWith('.') || /\.example\./i.test(fn))) return;
        watchedChanges.set(fn ? hostForEntry(fn) : '*', fn);
        if (!pausedEntries.length) scheduleWatchReload();
      });
      watcher.on('error', (err) => {
        log(`[extensions] 热监听降级关闭: ${err?.message ?? err}`);
        stopWatch();
      });
      watcher.unref?.();
    } catch (err) {
      log(`[extensions] 启动热监听失败: ${err?.message ?? err}`);
    }
  }

  function stopWatch() {
    watchedChanges.clear();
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
    for (const id of observers.keys()) discardObservations(id);
    stopWatch();
    return sandboxHost ? Promise.resolve(sandboxHost.close()) : Promise.resolve();
  }

  function list() {
    return [...registry.values()].map((r) => ({
      id: r.id,
      name: r.name,
      version: r.version,
      description: r.description,
      author: r.author || '',
      license: r.license || '',
      homepage: r.homepage || '',
      module: r.module || 'ops',
      moduleLabel: r.moduleLabel || '管理与运维',
      capsuleId: r.capsuleId || '',
      capsuleLabel: r.capsuleLabel || '',
      tags: Array.isArray(r.tags) ? r.tags : [],
      capabilities: Array.isArray(r.capabilities) ? r.capabilities : [],
      api: Number(r.api ?? 1) || 1,
      source: r.source || 'local',
      marketSource: r.marketSource || null,
      isDirectory: Boolean(r.isDirectory),
      fileName: r.fileName,
      enabled: !disabledIds.has(r.id) && !r.loadFailed,
      loadFailed: Boolean(r.loadFailed),
      sandboxed: useSandbox,
      hasSetupGuide: Boolean(r.hasSetupGuide),
      commands: Object.keys(r.commands || {}),
      hooks: Object.keys(r.hooks || {}),
      settings: Array.isArray(r.settings) ? r.settings : [],
      hasCustomSettings: Array.isArray(r.settings) && r.settings.length > 0,
      config: getConfig(r.id, { maskSecrets: true }),
      secretConfigured: getSecretConfiguredMap(r.id),
      actions: Object.values(r.actions || {}).map((a) => ({
        id: a.id,
        label: a.label,
        description: a.description,
        ...(a.timeoutMs ? { timeoutMs: a.timeoutMs } : {}),
      })),
      errorCount: r.errorCount || 0,
      lastError: r.lastError || '',
      hitCount: r.hitCount || 0,
      loadedAt: r.loadedAt || 0,
    }));
  }

  function purgeState(id) {
    const clean = String(id || '').trim();
    if (!clean) return false;
    let changed = false;
    if (disabledIds.delete(clean)) {
      saveDisabledState();
      changed = true;
    }
    if (configsById.delete(clean)) {
      saveConfigStore();
      changed = true;
    }
    return changed;
  }

  async function createScaffold({ id = '', name = '', description = '', module = 'ops', author = 'Local Developer' } = {}) {
    const cleanId = String(id || '').trim();
    if (!EXT_ID_RE.test(cleanId)) {
      return { ok: false, status: 400, error: '插件 ID 必须以小写字母开头，仅含小写字母、数字和短横线（2~40 字符）' };
    }
    const targetDir = path.join(extDir, cleanId);
    if (
      fs.existsSync(targetDir)
      || fs.existsSync(path.join(extDir, `${cleanId}.mjs`))
      || fs.existsSync(path.join(extDir, `${cleanId}.js`))
    ) {
      return { ok: false, status: 409, error: `扩展 ${cleanId} 已存在，请更换 ID` };
    }
    const cleanName = String(name || cleanId).trim().slice(0, 60) || cleanId;
    const cleanDesc = String(description || `${cleanName} 本地扩展模板`).trim().slice(0, 200);
    const cleanAuthor = String(author || 'Local Developer').trim().slice(0, 60) || 'Local Developer';
    const modNorm = normalizeExtensionModule(module);
    const cmdName = `/${cleanId}`;

    const manifest = {
      id: cleanId,
      name: cleanName,
      version: '1.0.0',
      description: cleanDesc,
      module: modNorm.module,
      capsuleId: cleanId,
      capsuleLabel: cleanName,
      tags: [modNorm.moduleLabel],
      author: cleanAuthor,
      license: 'MIT',
      api: 1,
      minPluginVersion: '3.2.0',
      capabilities: [],
    };

    const indexSource = `/**
 * ${cleanName} (${cleanId})
 * 所属模块：${modNorm.moduleLabel} (${modNorm.module})
 */
export default {
  id: ${JSON.stringify(cleanId)},
  name: ${JSON.stringify(cleanName)},
  version: '1.0.0',
  description: ${JSON.stringify(cleanDesc)},
  module: ${JSON.stringify(modNorm.module)},
  capsuleId: ${JSON.stringify(cleanId)},
  capsuleLabel: ${JSON.stringify(cleanName)},
  settings: [
    { key: 'prefix', label: '回复前缀', type: 'text', default: '[${cleanName}]', description: '命令回复前缀文本' },
  ],
  commands: {
    ${JSON.stringify(cmdName)}: async ({ args, config }) => ({
      handled: true,
      reply: \`\${config?.prefix || '[${cleanName}]'} 已收到指令\${args ? \`：\${args}\` : ''}\`,
    }),
  },
  actions: {
    preview: {
      label: '预览命令输出',
      run: async ({ config }) => ({ preview: \`\${config?.prefix || '[${cleanName}]'} 运行正常\` }),
    },
  },
};
`;

    const readmeSource = `# ${cleanName}

- 插件 ID：\`${cleanId}\`
- 所属模块：\`${modNorm.module}\`（${modNorm.moduleLabel}）
- 声明能力：无特殊外部能力

## 功能说明

${cleanDesc}

## 使用方式

在聊天中发送 \`${cmdName}\` 测试 0-Token 秒回，或在「调试与运维 → 扩展插件」中调试配置。
`;

    const mitLicense = `MIT License

Copyright (c) ${new Date().getFullYear()} ${cleanAuthor}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
`;

    pauseWatch(cleanId);
    try {
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'extension.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      fs.writeFileSync(path.join(targetDir, 'index.mjs'), indexSource, 'utf8');
      fs.writeFileSync(path.join(targetDir, 'README.md'), readmeSource, 'utf8');
      fs.writeFileSync(path.join(targetDir, 'LICENSE'), mitLicense, 'utf8');
    } finally {
      resumeWatch();
    }
    const nextList = await reload({ changedEntry: cleanId });
    return {
      ok: true,
      id: cleanId,
      dir: targetDir,
      module: modNorm.module,
      moduleLabel: modNorm.moduleLabel,
      extensions: nextList,
      stats: getStats(),
    };
  }

  function setEnabled(id, enabled) {
    const clean = String(id || '').trim();
    const rec = registry.get(clean);
    if (!rec) return { ok: false, error: '扩展不存在' };
    if (enabled) disabledIds.delete(clean);
    else {
      disabledIds.add(clean);
      discardObservations(clean);
    }
    const wasEnabled = rec.enabled;
    rec.enabled = Boolean(enabled) && !rec.loadFailed;
    saveDisabledState();
    if ((enabled && rec.skippedDisabled) || (wasEnabled !== rec.enabled && useSandbox && hostForEntry(rec.fileName) !== 'shared')) {
      void reload({ changedEntry: rec.fileName, warm: false }).catch(() => {});
    }
    return { ok: true, id: clean, enabled: rec.enabled };
  }

  async function updateConfig(id, patch = {}, { clearSecrets = [], replaceAll = false } = {}) {
    await waitForPlugin(id);
    const clean = String(id || '').trim();
    const rec = registry.get(clean);
    if (!rec) return { ok: false, status: 404, error: '扩展不存在' };
    if (!isPlainObject(patch)) return { ok: false, status: 400, error: 'config 必须是 JSON 对象' };

    const prevFull = getConfig(clean, { maskSecrets: false });
    const clearSet = new Set(Array.isArray(clearSecrets) ? clearSecrets.map((x) => String(x || '').trim()) : []);
    let nextFull;

    if (Array.isArray(rec.settings) && rec.settings.length > 0) {
      nextFull = replaceAll ? {} : { ...prevFull };
      for (const s of rec.settings) {
        const hasVal = Object.hasOwn(patch, s.key);
        if (s.secret) {
          if (clearSet.has(s.key)) {
            nextFull[s.key] = '';
          } else if (hasVal && String(patch[s.key] ?? '').trim() !== '') {
            nextFull[s.key] = String(patch[s.key]).trim().slice(0, 4000);
          } else {
            nextFull[s.key] = prevFull[s.key] ?? '';
          }
        } else {
          nextFull[s.key] = coerceSettingValue(s, hasVal ? patch[s.key] : undefined, prevFull[s.key]);
        }
      }
    } else {
      nextFull = replaceAll ? { ...patch } : { ...prevFull, ...patch };
    }

    configsById.set(clean, nextFull);
    saveConfigStore();

    let hookError = '';
    if (useSandbox && rec.hasOnConfigChange && !disabledIds.has(clean) && !rec.loadFailed) {
      try {
        const res = await sandboxHost.runConfigChange(clean, { config: { ...nextFull }, timeoutMs: HOOK_TIMEOUT_MS });
        if (res && res.ok === false) {
          hookError = String(res.error || 'onConfigChange failed').slice(0, 200);
          rec.errorCount = (rec.errorCount || 0) + 1;
          rec.lastError = hookError;
          log(`[extensions] 扩展 ${clean} onConfigChange 异常: ${hookError}`);
        }
      } catch (err) {
        hookError = String(err?.message || err).slice(0, 200);
        rec.errorCount = (rec.errorCount || 0) + 1;
        rec.lastError = hookError;
        log(`[extensions] 扩展 ${clean} onConfigChange 沙箱异常: ${hookError}`);
      }
    } else if (!useSandbox && typeof rec.onConfigChange === 'function') {
      try {
        await withTimeout(
          rec.onConfigChange({ config: { ...nextFull }, log }),
          HOOK_TIMEOUT_MS,
          `ext:${clean}:onConfigChange`,
        );
      } catch (err) {
        hookError = String(err?.message || err).slice(0, 200);
        rec.errorCount = (rec.errorCount || 0) + 1;
        rec.lastError = hookError;
        log(`[extensions] 扩展 ${clean} onConfigChange 异常: ${hookError}`);
      }
    }

    return {
      ok: true,
      id: clean,
      config: getConfig(clean, { maskSecrets: true }),
      secretConfigured: getSecretConfiguredMap(clean),
      ...(hookError ? { hookError } : {}),
    };
  }

  async function runAction(id, actionId, payload = {}) {
    await waitForPlugin(id);
    const clean = String(id || '').trim();
    const actKey = String(actionId || '').trim();
    const rec = registry.get(clean);
    if (!rec) return { ok: false, status: 404, error: '扩展不存在' };
    if (disabledIds.has(clean) || !rec.enabled) return { ok: false, status: 403, error: '扩展已停用，请先启用后再试' };
    if (rec.loadFailed) return { ok: false, status: 400, error: '扩展加载失败，无法执行调试动作' };
    const action = rec.actions?.[actKey];
    if (!action) {
      return { ok: false, status: 404, error: `未知调试动作: ${actKey}` };
    }
    const startedAt = Date.now();
    const cfg = getConfig(clean, { maskSecrets: false });
    const actionBudget = Math.max(3000, Math.min(180_000, Number(action.timeoutMs) || ACTION_TIMEOUT_MS));

    if (useSandbox) {
      try {
        const res = await sandboxHost.runAction(clean, actKey, {
          config: cfg,
          payload: isPlainObject(payload) ? payload : {},
          timeoutMs: actionBudget,
        });
        if (!res?.ok) {
          const msg = String(res?.error || '调试动作执行失败').slice(0, 200);
          if ((res?.status || 500) >= 500) {
            rec.errorCount = (rec.errorCount || 0) + 1;
            rec.lastError = msg;
          }
          return {
            ok: false,
            status: res?.status || 500,
            id: clean,
            action: actKey,
            error: msg,
            elapsedMs: Date.now() - startedAt,
          };
        }
        rec.hitCount = (rec.hitCount || 0) + 1;
        return {
          ok: true,
          id: clean,
          action: actKey,
          result: res.result === undefined ? null : res.result,
          elapsedMs: Date.now() - startedAt,
        };
      } catch (err) {
        const msg = String(err?.message || err).slice(0, 200);
        rec.errorCount = (rec.errorCount || 0) + 1;
        rec.lastError = msg;
        log(`[extensions] 沙箱动作 ${actKey} 执行异常 (${clean}): ${msg}`);
        return {
          ok: false,
          status: 500,
          id: clean,
          action: actKey,
          error: msg,
          elapsedMs: Date.now() - startedAt,
        };
      }
    }

    try {
      const result = await withTimeout(
        action.run({ config: cfg, payload: isPlainObject(payload) ? payload : {}, extensionDir: rec.dirPath || '', log }),
        actionBudget,
        `ext:${clean}:action:${actKey}`,
      );
      rec.hitCount = (rec.hitCount || 0) + 1;
      return {
        ok: true,
        id: clean,
        action: actKey,
        result: result === undefined ? null : result,
        elapsedMs: Date.now() - startedAt,
      };
    } catch (err) {
      const msg = String(err?.message || err).slice(0, 200);
      rec.errorCount = (rec.errorCount || 0) + 1;
      rec.lastError = msg;
      log(`[extensions] 动作 ${actKey} 执行异常 (${clean}): ${msg}`);
      return {
        ok: false,
        status: 500,
        id: clean,
        action: actKey,
        error: msg,
        elapsedMs: Date.now() - startedAt,
      };
    }
  }

  async function getSetupGuide(id) {
    await waitForPlugin(id);
    const clean = String(id || '').trim();
    const rec = registry.get(clean);
    if (!rec) return { ok: false, status: 404, error: '扩展不存在' };
    if (disabledIds.has(clean) || !rec.enabled) {
      return { ok: false, status: 403, error: '扩展已停用，请先启用后再查看安装引导' };
    }
    if (rec.loadFailed) {
      return { ok: false, status: 400, error: '扩展加载失败，无法获取安装引导' };
    }
    if (!rec.hasSetupGuide) {
      return { ok: true, id: clean, hasSetupGuide: false, guide: null };
    }
    const cfg = getConfig(clean, { maskSecrets: false });
    if (useSandbox) {
      try {
        const res = await sandboxHost.getSetupGuide(clean, {
          config: cfg,
          timeoutMs: ACTION_TIMEOUT_MS,
        });
        if (!res?.ok) {
          return {
            ok: false,
            status: res?.status || 500,
            id: clean,
            error: String(res?.error || '读取初始化引导失败').slice(0, 200),
          };
        }
        const guide = sanitizeSetupGuide(res.guide);
        return { ok: true, id: clean, hasSetupGuide: Boolean(guide), guide };
      } catch (err) {
        return {
          ok: false,
          status: 500,
          id: clean,
          error: String(err?.message || err).slice(0, 200),
        };
      }
    }
    try {
      const rawGuide = await withTimeout(
        rec.setupGuide({ config: cfg, extensionDir: rec.dirPath || '', log }),
        ACTION_TIMEOUT_MS,
        `ext:${clean}:setupGuide`,
      );
      const guide = sanitizeSetupGuide(rawGuide);
      return { ok: true, id: clean, hasSetupGuide: Boolean(guide), guide };
    } catch (err) {
      return {
        ok: false,
        status: 500,
        id: clean,
        error: String(err?.message || err).slice(0, 200),
      };
    }
  }

  async function testCommand(id, rawText, ctx = {}) {
    await waitForPlugin(id);
    const clean = String(id || '').trim();
    const rec = registry.get(clean);
    if (!rec) return { ok: false, status: 404, error: '扩展不存在' };
    if (disabledIds.has(clean) || !rec.enabled) return { ok: false, status: 403, error: '扩展已停用，无法试跑命令' };
    if (rec.loadFailed) return { ok: false, status: 400, error: '扩展加载失败，无法试跑命令' };
    const raw = String(rawText ?? '').trim();
    if (!raw.startsWith('/')) return { ok: false, status: 400, error: '测试指令必须以 / 开头' };
    const [cmdToken, ...restParts] = raw.split(/\s+/);
    if (!rec.commands?.[cmdToken]) {
      return { ok: false, status: 404, error: `扩展 ${clean} 未注册命令 ${cmdToken}` };
    }
    const startedAt = Date.now();
    const cfg = getConfig(clean, { maskSecrets: false });

    if (useSandbox) {
      try {
        const res = await sandboxHost.testCommand(clean, raw, {
          ctx,
          config: cfg,
          timeoutMs: HOOK_TIMEOUT_MS,
        });
        if (!res?.ok) {
          const msg = String(res?.error || '试跑失败').slice(0, 200);
          if ((res?.status || 500) >= 500) {
            rec.errorCount = (rec.errorCount || 0) + 1;
            rec.lastError = msg;
          }
          return {
            ok: false,
            status: res?.status || 500,
            extensionId: clean,
            command: cmdToken,
            handled: false,
            error: msg,
            elapsedMs: Date.now() - startedAt,
          };
        }
        rec.hitCount = (rec.hitCount || 0) + 1;
        return {
          ok: true,
          extensionId: clean,
          command: cmdToken,
          handled: Boolean(res.handled),
          reply: typeof res.reply === 'string' ? res.reply : '',
          rawResult: res.rawResult ?? null,
          elapsedMs: Date.now() - startedAt,
        };
      } catch (err) {
        const msg = String(err?.message || err).slice(0, 200);
        rec.errorCount = (rec.errorCount || 0) + 1;
        rec.lastError = msg;
        return {
          ok: false,
          status: 500,
          extensionId: clean,
          command: cmdToken,
          handled: false,
          error: msg,
          elapsedMs: Date.now() - startedAt,
        };
      }
    }

    try {
      const handler = rec.commands[cmdToken];
      const res = await withTimeout(
        handler({
          ...ctx,
          command: cmdToken,
          args: restParts.join(' '),
          rawText: raw,
          config: cfg,
          getConfig: () => getConfig(clean, { maskSecrets: false }),
        }),
        HOOK_TIMEOUT_MS,
        `ext:${clean}:${cmdToken}`,
      );
      rec.hitCount = (rec.hitCount || 0) + 1;
      return {
        ok: true,
        extensionId: clean,
        command: cmdToken,
        handled: Boolean(res && (res.handled || res.reply)),
        reply: typeof res?.reply === 'string' ? res.reply : '',
        rawResult: res ?? null,
        elapsedMs: Date.now() - startedAt,
      };
    } catch (err) {
      const msg = String(err?.message || err).slice(0, 200);
      rec.errorCount = (rec.errorCount || 0) + 1;
      rec.lastError = msg;
      return {
        ok: false,
        status: 500,
        extensionId: clean,
        command: cmdToken,
        handled: false,
        error: msg,
        elapsedMs: Date.now() - startedAt,
      };
    }
  }

  function runCommand(text, ctx = {}) {
    return trackWait('command', () => dispatchCommand(text, ctx));
  }

  async function dispatchCommand(text, ctx) {
    await servingBarrier;
    const raw = String(text ?? '').trim();
    if (!raw.startsWith('/')) return { handled: false };
    const [cmdToken, ...restParts] = raw.split(/\s+/);
    const hasActiveCandidate = () => [...registry.values()].some(
      (rec) => !rec.loadFailed && !disabledIds.has(rec.id) && Boolean(rec.commands?.[cmdToken]),
    );
    if (!hasActiveCandidate()) {
      if (!pendingReloads.size) return { handled: false };
      await reloadChain;
      if (!hasActiveCandidate()) return { handled: false };
    }

    if (useSandbox) {
      try {
        const res = await sandboxHost.runCommand(raw, {
          ctx,
          configs: getMatchingConfigs('commands', cmdToken),
          disabledIds: [...disabledIds],
          timeoutMs: HOOK_TIMEOUT_MS,
        });
        for (const pid of res?.hits || []) {
          const rec = registry.get(pid);
          if (rec) rec.hitCount = (rec.hitCount || 0) + 1;
        }
        for (const e of res?.errors || []) {
          const rec = registry.get(e.pluginId);
          if (rec) {
            rec.errorCount = (rec.errorCount || 0) + 1;
            rec.lastError = String(e.error || '').slice(0, 200);
            log(`[extensions] 命令 ${cmdToken} 执行异常 (${rec.id}): ${rec.lastError}`);
          }
        }
        if (res?.handled || res?.matched) {
          return {
            handled: true,
            extensionId: res.extensionId || res.pluginId,
            reply: typeof res.reply === 'string' ? res.reply : '',
          };
        }
      } catch (err) {
        log(`[extensions] 沙箱命令 ${cmdToken} 调用异常: ${err?.message ?? err}`);
      }
      return { handled: false };
    }

    const argsText = restParts.join(' ');
    for (const rec of registry.values()) {
      if (rec.loadFailed || disabledIds.has(rec.id)) continue;
      const handler = rec.commands?.[cmdToken];
      if (typeof handler !== 'function') continue;
      try {
        const cfg = getConfig(rec.id, { maskSecrets: false });
        const res = await withTimeout(
          handler({
            ...ctx,
            command: cmdToken,
            args: argsText,
            rawText: raw,
            config: cfg,
            getConfig: () => getConfig(rec.id, { maskSecrets: false }),
          }),
          HOOK_TIMEOUT_MS,
          `ext:${rec.id}:${cmdToken}`,
        );
        rec.hitCount = (rec.hitCount || 0) + 1;
        if (res && (res.handled || res.reply)) {
          return {
            handled: true,
            extensionId: rec.id,
            reply: typeof res.reply === 'string' ? res.reply : '',
          };
        }
      } catch (err) {
        rec.errorCount = (rec.errorCount || 0) + 1;
        rec.lastError = String(err?.message || err).slice(0, 200);
        log(`[extensions] 命令 ${cmdToken} 执行异常 (${rec.id}): ${rec.lastError}`);
      }
    }
    return { handled: false };
  }

  function hasActiveHook(hookName) {
    return [...registry.values()].some(
      (rec) => !rec.loadFailed && !disabledIds.has(rec.id) && Boolean(rec.hooks?.[hookName]),
    );
  }

  function runHook(hookName, ctx = {}) {
    const dispatch = async () => {
      await servingBarrier;
      if (hookName === 'onMessage') enqueueObservations(ctx);
      return dispatchHook(hookName, ctx);
    };
    return hookName === 'onMessage' || hookName === 'onBeforeWake'
      ? trackWait(hookName, dispatch) : dispatch();
  }

  async function dispatchHook(hookName, ctx) {
    let blocked = false;
    let skip = false;
    const replies = [];
    if (!hasActiveHook(hookName)) return { blocked, skip, replies };

    if (useSandbox) {
      try {
        const res = await sandboxHost.runHook(hookName, {
          ctx,
          configs: getMatchingConfigs('hooks', hookName),
          disabledIds: [...disabledIds],
          timeoutMs: HOOK_TIMEOUT_MS,
        });
        for (const pid of res?.hits || []) {
          const rec = registry.get(pid);
          if (rec) rec.hitCount = (rec.hitCount || 0) + 1;
        }
        for (const e of res?.errors || []) {
          const rec = registry.get(e.pluginId);
          if (rec) {
            rec.errorCount = (rec.errorCount || 0) + 1;
            rec.lastError = String(e.error || '').slice(0, 200);
            log(`[extensions] 钩子 ${hookName} 执行异常 (${rec.id}): ${rec.lastError}`);
          }
        }
        for (const item of res?.results || []) {
          const out = item?.output;
          if (out && typeof out === 'object') {
            if (out.block === true) blocked = true;
            if (out.skip === true) skip = true;
            if (typeof out.reply === 'string' && out.reply.trim()) {
              replies.push({ extensionId: item.pluginId, reply: out.reply.trim() });
            }
          }
        }
      } catch (err) {
        log(`[extensions] 沙箱钩子 ${hookName} 调用异常: ${err?.message ?? err}`);
      }
      return { blocked, skip, replies };
    }

    for (const rec of registry.values()) {
      if (rec.loadFailed || disabledIds.has(rec.id)) continue;
      const fn = rec.hooks?.[hookName];
      if (typeof fn !== 'function') continue;
      try {
        const cfg = getConfig(rec.id, { maskSecrets: false });
        const res = await withTimeout(
          fn({ ...ctx, config: cfg, getConfig: () => getConfig(rec.id, { maskSecrets: false }) }),
          HOOK_TIMEOUT_MS,
          `ext:${rec.id}:${hookName}`,
        );
        rec.hitCount = (rec.hitCount || 0) + 1;
        if (res && typeof res === 'object') {
          if (res.block === true) blocked = true;
          if (res.skip === true) skip = true;
          if (typeof res.reply === 'string' && res.reply.trim()) {
            replies.push({ extensionId: rec.id, reply: res.reply.trim() });
          }
        }
      } catch (err) {
        rec.errorCount = (rec.errorCount || 0) + 1;
        rec.lastError = String(err?.message || err).slice(0, 200);
        log(`[extensions] 钩子 ${hookName} 执行异常 (${rec.id}): ${rec.lastError}`);
      }
    }
    return { blocked, skip, replies };
  }

  function getStats() {
    const items = list();
    return {
      extensionsDir: extDir,
      total: items.length,
      enabledCount: items.filter((x) => x.enabled).length,
      errorTotal: items.reduce((acc, x) => acc + (Number(x.errorCount) || 0), 0),
      sandboxed: useSandbox,
      sandboxPid: sandboxHost?.getChildPid?.() || 0,
      diagnostics: sandboxHost?.diagnostics() ?? null,
      chatDiagnostics: chatDiagnostics(),
    };
  }

  return {
    extensionsDir: extDir,
    stateDir: stateDir ? path.resolve(stateDir) : '',
    getExtensionsDir: () => extDir,
    getStateDir: () => (stateDir ? path.resolve(stateDir) : ''),
    init,
    reload,
    pauseWatch,
    resumeWatch,
    startWatch,
    stopWatch,
    close,
    list,
    setEnabled,
    getConfig,
    updateConfig,
    purgeState,
    createScaffold,
    runAction,
    getSetupGuide,
    testCommand,
    runCommand,
    runHook,
    async hasHook(name) {
      await servingBarrier;
      return hasActiveHook(name);
    },
    getStats,
  };
}
