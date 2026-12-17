/**
 * 扩展加载器辅助模块 (src/extensions/loader-helpers.js)
 *
 * 承载扩展 manifest/settings/actions/setupGuide 规范化校验、
 * 目录快照缓存计算，以及沙箱宿主与进程内双模式扩展清单加载逻辑。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { hostForEntry } from '../plugin-hosts.js';
import { normalizeCapabilities, normalizeExtensionModule } from '../extension-modules.js';

export const VALID_SETTING_TYPES = new Set(['boolean', 'text', 'password', 'number', 'textarea', 'select']);
export const EXT_ID_RE = /^[a-z][a-z0-9-]{1,39}$/;
export const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.hakimi-cache', '.trash']);
export const SNAPSHOT_DIR_NAME = '.hakimi-cache';
export const MARKET_SOURCE_FILE = '.hakimi-source.json';

export function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function withTimeout(promise, ms, label) {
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

export function normalizeSettingOptions(rawOpts) {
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

export function normalizeSettingField(raw) {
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

export function inferSettingsFromDefaultConfig(defaultCfg) {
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

export function normalizeActionDefs(rawActions) {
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
        hidden: Boolean(rawSpec.hidden),
        ...(timeoutMs ? { timeoutMs } : {}),
        run: rawSpec.run,
      };
    }
  }
  return out;
}

export function sanitizeHttpUrl(rawUrl) {
  const s = String(rawUrl || '').trim().slice(0, 500);
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.toString();
  } catch {}
  return '';
}

export function sanitizeSetupGuide(rawGuide) {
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
  const rawPanelAction = String(rawGuide.panelAction || '').trim();
  const panelAction = /^[a-zA-Z0-9_-]{1,48}$/.test(rawPanelAction) ? rawPanelAction : '';
  const panelTitle = String(rawGuide.panelTitle || '').trim().slice(0, 80);
  const rawPanelHeight = Number(rawGuide.panelHeight);
  const panelHeight = Number.isFinite(rawPanelHeight) ? Math.max(320, Math.min(1200, Math.round(rawPanelHeight))) : 740;
  return {
    title: String(rawGuide.title || '环境初始化与使用引导').trim().slice(0, 120),
    summary: String(rawGuide.summary || '').trim().slice(0, 500),
    notice: String(rawGuide.notice || '').trim().slice(0, 600),
    ...(panelAction ? { panelAction, ...(panelTitle ? { panelTitle } : {}), panelHeight } : {}),
    checks,
    steps,
    links,
  };
}

export function readJsonFileSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function collectExtFiles(dir, base = dir, out = []) {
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

export function computeDirStamp(dir) {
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

export function copyDirSnapshot(srcDir, dstDir) {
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

export function prepareDirectoryEntrySnapshot(extRootDir, entryFileName, stamp) {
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

export function normalizeExtensionDef(rawMod, fileName, manifest = null) {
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

export function coerceSettingValue(setting, rawVal, prevVal) {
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

export async function reloadExtensionsSandboxed({
  sandboxHost,
  prevStats,
  scope,
  warm,
  validate,
  disabledIds,
  registry,
  log = () => {},
}) {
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
          ...(act.hidden ? { hidden: true } : {}), ...(act.timeoutMs ? { timeoutMs: act.timeoutMs } : {}),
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

export async function reloadExtensionsInProcess({
  extDir,
  prevStats,
  disabledIds,
  log = () => {},
}) {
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

export function snapshotExtensionDirEntries(extDir) {
  const snap = new Map();
  let entries = [];
  try {
    entries = fs.readdirSync(extDir, { withFileTypes: true });
  } catch {
    return snap;
  }
  for (const entry of entries) {
    const fn = entry.name;
    if (!fn || fn.startsWith('_') || fn.startsWith('.') || /\.example\./i.test(fn)) continue;
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(fn)) continue;
      snap.set(fn, `d:${computeDirStamp(path.join(extDir, fn))}`);
    } else if (entry.isFile()) {
      try {
        const st = fs.statSync(path.join(extDir, fn));
        snap.set(fn, `f:${Math.round(st.mtimeMs)}_${st.size}`);
      } catch {}
    }
  }
  return snap;
}

export function createDirPollFallbackWatcher(extDir, baselineSnapshot, onEvent, intervalMs = 35) {
  let prev = baselineSnapshot instanceof Map ? baselineSnapshot : snapshotExtensionDirEntries(extDir);
  let closed = false;
  const pollOnce = () => {
    if (closed) return;
    const next = snapshotExtensionDirEntries(extDir);
    for (const [fn, stamp] of next.entries()) {
      if (!prev.has(fn)) onEvent('rename', fn);
      else if (prev.get(fn) !== stamp) onEvent('change', fn);
    }
    for (const fn of prev.keys()) {
      if (!next.has(fn)) onEvent('rename', fn);
    }
    prev = next;
  };
  pollOnce();
  const timer = setInterval(pollOnce, Math.max(20, Number(intervalMs) || 35));
  timer.unref?.();
  return {
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
    },
    unref() {
      timer.unref?.();
    },
  };
}
