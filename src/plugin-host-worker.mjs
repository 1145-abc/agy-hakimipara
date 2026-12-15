/**
 * 隔离插件沙箱子进程静态执行器 (src/plugin-host-worker.mjs)
 *
 * 独立静态 ESM 入口：消除 Windows CreateProcessW 32,767 字符命令行长度上限导致的
 * `Error: spawn ENAMETOOLONG` (Issue #65 / #67)，并保证作为模块被导入时不触发顶层副作用。
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

let workerStarted = false;
export function startPluginHostWorker() {
  if (workerStarted) return;
  workerStarted = true;
  const busyObservers = new WeakSet();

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
          ? Math.max(3000, Math.min(180000, Math.round(rawTimeout)))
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

  function normalizeLoadedModule(rawMod, fileName, manifest = null) {
    const def = rawMod && typeof rawMod.default === 'object' ? rawMod.default : rawMod;
    if (!def || typeof def !== 'object') return null;
    const fallbackId = fileName.replace(/\.(?:mjs|js|cjs)$/i, '');
    const id = String(def.id || manifest?.id || fallbackId).trim().replace(/[^\w.-]/g, '_');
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
        const extId = String(manifest?.id || fn).trim().replace(/[^\w.-]/g, '_');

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
              ...(a.hidden ? { hidden: true } : {}), ...(a.timeoutMs ? { timeoutMs: a.timeoutMs } : {}),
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

      if (!entry.isFile() || /\.example\./i.test(fn) || !/\.(?:mjs|js)$/i.test(fn)) continue;
      const fileStemId = fn.replace(/\.(?:mjs|js)$/i, '');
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
            ...(a.hidden ? { hidden: true } : {}), ...(a.timeoutMs ? { timeoutMs: a.timeoutMs } : {}),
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
    try { process.stderr.write(String(msg || '') + '\n'); } catch {}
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
    const base = String(err?.message || err || 'unknown error').replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1***@');
    const cause = err?.cause;
    if (!cause) return base.slice(0, 320);
    const code = String(cause.code || cause.errno || '').trim();
    const cmsg = String(cause.message || '').replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1***@').trim();
    const extra = [code, cmsg && !base.includes(cmsg) ? cmsg : ''].filter(Boolean).join(': ');
    return (extra && !base.includes(extra) ? (base + ' [cause: ' + extra + ']') : base).slice(0, 320);
  }

  function callHostDownloadAsset(assetId) {
    const hostCallId = ++hostCallSeq;
    return new Promise((resolve, reject) => {
      hostPending.set(hostCallId, { resolve, reject });
      process.stdout.write(JSON.stringify({ hostCallId, hostMethod: 'downloadOfficialAsset', params: { assetId } }) + '\n');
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
      process.stdout.write(JSON.stringify({ id, ...payload, timings, resources }) + '\n');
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
                  args: cmd.isArrayStyle ? (argsText ? argsText.split(/\s+/) : []) : argsText,
                  argsList: argsText ? argsText.split(/\s+/) : [],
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
        const [cmdToken, ...restParts] = raw.split(/\s+/);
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
            args: cmd.isArrayStyle ? (argsText ? argsText.split(/\s+/) : []) : argsText,
            argsList: argsText ? argsText.split(/\s+/) : [],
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
}

function isDirectWorkerEntry() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const selfPath = fileURLToPath(import.meta.url);
    if (path.resolve(argv1) === path.resolve(selfPath)) return true;
    return fs.realpathSync(argv1) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
}

if (isDirectWorkerEntry()) {
  startPluginHostWorker();
}
