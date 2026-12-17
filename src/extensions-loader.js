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
import { runObservation } from './plugin-host.js';
import { createPluginHosts, hostForEntry } from './plugin-hosts.js';
import { normalizeExtensionModule } from './extension-modules.js';
import { EXAMPLE_EXTENSION_SOURCE, buildExtensionScaffoldFiles } from './extension-scaffold-templates.js';
import {
  EXT_ID_RE,
  MARKET_SOURCE_FILE,
  coerceSettingValue,
  createDirPollFallbackWatcher,
  isPlainObject,
  reloadExtensionsInProcess,
  reloadExtensionsSandboxed,
  sanitizeSetupGuide,
  snapshotExtensionDirEntries,
  withTimeout,
} from './extensions/loader-helpers.js';

export { MARKET_SOURCE_FILE };

const HOOK_TIMEOUT_MS = 3000;
const ACTION_TIMEOUT_MS = 10_000;
const MAX_HOOK_EXTRA_PROMPT_CHARS = 500;
const MAX_TOTAL_HOOK_EXTRA_PROMPT_CHARS = 1200;

function sanitizeHookExtraPrompt(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (!cleaned) return '';
  return cleaned.slice(0, MAX_HOOK_EXTRA_PROMPT_CHARS);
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
  watchImpl = fs.watch,
  watchRetryBaseMs = 200,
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
  let watchDesired = false;
  let watchRetryCount = 0;
  let watchRetryTimer = null;
  let reloadTimer = null;
  const pausedEntries = [];
  const watchedChanges = new Map();
  const pendingReloads = new Map();

  function waitForPlugin(id) {
    const rec = registry.get(String(id || '').trim());
    if (!rec || !useSandbox || !pendingReloads.size) return reloadChain;
    const scope = hostForEntry(rec.fileName);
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
      const read = (p) => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(2));
      stages.push({ name, count: rows.length, p50: read(0.5), p95: read(0.95) });
    }
    return { ...observation, stages };
  }

  const watchCooldownUntil = new Map();
  const matchesWatchEntry = (entry, rawFn) => {
    if (!entry) return true;
    if (!rawFn) return false;
    if (entry === rawFn) return true;
    const top = rawFn.split(/[\\/]/)[0];
    return top === entry || top.replace(/\.(?:mjs|js)$/i, '') === entry;
  };

  function pauseWatch(entry = '') {
    if (entry) watchCooldownUntil.delete(entry);
    pausedEntries.push(entry);
    if (reloadTimer) {
      clearTimeout(reloadTimer);
      reloadTimer = null;
    }
  }

  function resumeWatch() {
    const popped = pausedEntries.pop();
    if (popped) {
      watchCooldownUntil.set(popped, Date.now() + 320);
    }
    if (!pausedEntries.length && watchedChanges.size) scheduleWatchReload();
  }

  function scheduleWatchReload() {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      const changedEntry = watchedChanges.size === 1 ? watchedChanges.values().next().value : null;
      watchedChanges.clear();
      void reload({ changedEntry }).catch((err) => log('[extensions] 自动重载失败 ' + err.message));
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
      ? await reloadExtensionsSandboxed({
          sandboxHost,
          prevStats,
          scope,
          warm,
          validate,
          disabledIds,
          registry,
          log,
        })
      : await reloadExtensionsInProcess({
          extDir,
          prevStats,
          disabledIds,
          log,
        });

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
    const barrier = reloadChain;
    pendingReloads.set(barrier, scope);
    try { return await job; }
    finally { pendingReloads.delete(barrier); }
  }

  async function init() {
    return reload();
  }

  function scheduleWatcherRecovery(err) {
    if (watcher) {
      try { watcher.close(); } catch {}
      watcher = null;
    }
    if (closed || !watchDesired || watchRetryTimer) return;
    if (watchRetryCount >= 6) {
      watchDesired = false;
      log('[extensions] 热监听连续重试达上限，已降级关闭: ' + (err?.message ?? err));
      return;
    }
    watchRetryCount += 1;
    const baseMs = Math.max(20, Number(watchRetryBaseMs) || 200);
    const delayMs = Math.min(3200, baseMs * (2 ** (watchRetryCount - 1)));
    log('[extensions] 热监听遇瞬时句柄异常 (' + (err?.code || err?.message || err) + ')，将在 ' + delayMs + 'ms 后自愈重挂 (#' + watchRetryCount + ')');
    watchRetryTimer = setTimeout(() => {
      watchRetryTimer = null;
      if (closed || !watchDesired) return;
      if (attachWatcher({ isRecovery: true })) {
        watchedChanges.set('*', '');
        if (!pausedEntries.length) scheduleWatchReload();
      }
    }, delayMs);
    watchRetryTimer.unref?.();
  }

  let darwinFsEventsUnavailable = false;
  const onWatchedFsEvent = (_eventType, fileName) => {
    const fn = String(fileName || '');
    if (pausedEntries.some((entry) => matchesWatchEntry(entry, fn))) return;
    if (fn && watchCooldownUntil.size > 0) {
      const nowMs = Date.now();
      for (const [entry, untilMs] of watchCooldownUntil) {
        if (untilMs <= nowMs) watchCooldownUntil.delete(entry);
        else if (matchesWatchEntry(entry, fn)) return;
      }
    }
    if (fn && (fn.startsWith('_') || fn.startsWith('.') || /\.example\./i.test(fn))) return;
    watchedChanges.set(fn ? hostForEntry(fn) : '*', fn);
    if (!pausedEntries.length) scheduleWatchReload();
  };

  function attachWatcher({ isRecovery = false } = {}) {
    if (watcher || closed || !watchDesired) return Boolean(watcher);
    ensureDirAndTemplate();
    const canFallbackDarwinPoll = process.platform === 'darwin' && watchImpl === fs.watch;
    if (canFallbackDarwinPoll && darwinFsEventsUnavailable) {
      watcher = createDirPollFallbackWatcher(extDir, snapshotExtensionDirEntries(extDir), onWatchedFsEvent);
      watchRetryCount = 0;
      return true;
    }
    const baselineSnap = canFallbackDarwinPoll ? snapshotExtensionDirEntries(extDir) : null;
    try {
      const handle = watchImpl(extDir, onWatchedFsEvent);
      watcher = handle;
      watchRetryCount = 0;
      handle.on?.('error', (err) => {
        if (watcher !== handle) return;
        if (canFallbackDarwinPoll && err?.code === 'EMFILE') {
          darwinFsEventsUnavailable = true;
          try { handle.close?.(); } catch {}
          if (!closed && watchDesired) {
            watcher = createDirPollFallbackWatcher(extDir, baselineSnap, onWatchedFsEvent);
          } else {
            watcher = null;
          }
          return;
        }
        scheduleWatcherRecovery(err);
      });
      handle.unref?.();
      if (isRecovery) log('[extensions] ✨ 扩展目录热监听已自愈恢复');
      return true;
    } catch (err) {
      if (canFallbackDarwinPoll && err?.code === 'EMFILE') {
        darwinFsEventsUnavailable = true;
        watcher = createDirPollFallbackWatcher(extDir, baselineSnap, onWatchedFsEvent);
        watchRetryCount = 0;
        return true;
      }
      scheduleWatcherRecovery(err);
      return false;
    }
  }

  function startWatch() {
    if (closed) return;
    watchDesired = true;
    if (watcher || watchRetryTimer) return;
    watchRetryCount = 0;
    attachWatcher({ isRecovery: false });
  }

  function stopWatch() {
    watchDesired = false;
    watchRetryCount = 0;
    if (watchRetryTimer) {
      clearTimeout(watchRetryTimer);
      watchRetryTimer = null;
    }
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
        ...(a.hidden ? { hidden: true } : {}), ...(a.timeoutMs ? { timeoutMs: a.timeoutMs } : {}),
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
    const { manifest, indexSource, readmeSource, mitLicense } = buildExtensionScaffoldFiles({
      cleanId, cleanName, cleanDesc, cleanAuthor, modNorm,
    });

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
    const extraPrompts = [];
    let extraPromptChars = 0;
    const collectExtraPrompt = (extensionId, rawExtra) => {
      if (hookName !== 'onBeforeWake' || extraPromptChars >= MAX_TOTAL_HOOK_EXTRA_PROMPT_CHARS) return;
      const text = sanitizeHookExtraPrompt(rawExtra);
      if (!text) return;
      const remaining = MAX_TOTAL_HOOK_EXTRA_PROMPT_CHARS - extraPromptChars;
      if (remaining <= 0) return;
      const clipped = text.length > remaining ? text.slice(0, remaining) : text;
      if (!clipped) return;
      extraPrompts.push({ extensionId, text: clipped });
      extraPromptChars += clipped.length;
    };
    if (!hasActiveHook(hookName)) {
      return hookName === 'onBeforeWake' ? { blocked, skip, replies, extraPrompts } : { blocked, skip, replies };
    }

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
            collectExtraPrompt(item.pluginId, out.extraPrompt);
          }
        }
      } catch (err) {
        log(`[extensions] 沙箱钩子 ${hookName} 调用异常: ${err?.message ?? err}`);
      }
      return hookName === 'onBeforeWake' ? { blocked, skip, replies, extraPrompts } : { blocked, skip, replies };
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
          collectExtraPrompt(rec.id, res.extraPrompt);
        }
      } catch (err) {
        rec.errorCount = (rec.errorCount || 0) + 1;
        rec.lastError = String(err?.message || err).slice(0, 200);
        log(`[extensions] 钩子 ${hookName} 执行异常 (${rec.id}): ${rec.lastError}`);
      }
    }
    return hookName === 'onBeforeWake' ? { blocked, skip, replies, extraPrompts } : { blocked, skip, replies };
  }

  function getStats() {
    const items = list();
    return {
      extensionsDir: extDir,
      total: items.length,
      enabledCount: items.filter((x) => x.enabled).length,
      errorTotal: items.reduce((acc, x) => acc + (Number(x.errorCount) || 0), 0),
      sandboxed: useSandbox,
      watchActive: Boolean(watcher),
      watchRecovering: Boolean(watchRetryTimer),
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
