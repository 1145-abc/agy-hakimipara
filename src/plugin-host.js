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

function listCandidateExtensionFiles(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true })
      .filter((e) => {
        if (!e.isFile()) return false;
        const fn = e.name;
        if (fn.startsWith('_') || fn.startsWith('.') || /\.example\./i.test(fn)) return false;
        return /\.(?:mjs|js)$/i.test(fn);
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

const CHILD_RUNNER_CODE = `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const VALID_SETTING_TYPES = new Set(['boolean', 'text', 'password', 'number', 'textarea', 'select']);
const plugins = new Map(); // id -> { meta, mod, commands, hooks, actions, onConfigChange }

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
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
      out[id] = {
        id,
        label: String(rawSpec.label || id).trim().slice(0, 48),
        description: String(rawSpec.description || '').trim().slice(0, 160),
        run: rawSpec.run,
      };
    }
  }
  return out;
}

function normalizeLoadedModule(rawMod, fileName) {
  const def = rawMod && typeof rawMod.default === 'object' ? rawMod.default : rawMod;
  if (!def || typeof def !== 'object') return null;
  const fallbackId = fileName.replace(/\\.(?:mjs|js|cjs)$/i, '');
  const id = String(def.id || fallbackId).trim().replace(/[^\\w.-]/g, '_');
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

  return {
    id,
    name: String(def.name || id).trim().slice(0, 60),
    version: String(def.version || '1.0.0').trim().slice(0, 24),
    description: String(def.description || '').trim().slice(0, 200),
    fileName,
    commands,
    hooks,
    settings,
    defaultConfig,
    actions,
    onConfigChange,
  };
}

async function loadFromDir(dirPath, disabledList = []) {
  plugins.clear();
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const disabledSet = new Set(Array.isArray(disabledList) ? disabledList.map((x) => String(x || '').trim()) : []);
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    .filter((e) => {
      if (!e.isFile()) return false;
      const fn = e.name;
      if (fn.startsWith('_') || fn.startsWith('.') || /\\.example\\./i.test(fn)) return false;
      return /\\.(?:mjs|js)$/i.test(fn);
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const loaded = [];
  for (const entry of entries) {
    const fn = entry.name;
    const fileStemId = fn.replace(/\\.(?:mjs|js)$/i, '');
    const full = path.join(dirPath, fn);
    if (disabledSet.has(fileStemId)) {
      loaded.push({
        id: fileStemId,
        name: fileStemId,
        version: '-',
        description: '已停用（未加载）',
        fileName: fn,
        filePath: full,
        commands: [],
        hooks: [],
        settings: [],
        defaultConfig: {},
        actions: [],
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
        fileName: fn,
        filePath: full,
        commands: norm.commands.map((c) => ({ trigger: c.trigger, description: c.description })),
        commandTriggers: norm.commands.map((c) => c.trigger),
        hooks: Object.keys(norm.hooks),
        settings: norm.settings,
        defaultConfig: norm.defaultConfig,
        actions: Object.values(norm.actions).map((a) => ({ id: a.id, label: a.label, description: a.description })),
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
        fileName: fn,
        filePath: full,
        commands: [],
        commandTriggers: [],
        hooks: [],
        settings: [],
        defaultConfig: {},
        actions: [],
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

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = String(line || '').trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }
  const { id, method, params } = req || {};
  const reply = (payload) => {
    process.stdout.write(JSON.stringify({ id, ...payload }) + '\\n');
  };

  try {
    if (method === 'ping') {
      reply({ ok: true, result: { pid: process.pid, envKeys: Object.keys(process.env) } });
      return;
    }
    if (method === 'load') {
      const list = await loadFromDir(params?.extensionsDir, params?.disabledIds);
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
        if (disabled.has(pid)) continue;
        for (const cmd of item.norm.commands) {
          if (!cmd.trigger || typeof cmd.handler !== 'function') continue;
          if (text === cmd.trigger || text.startsWith(cmd.trigger + ' ')) {
            const argsText = text.slice(cmd.trigger.length).trim();
            const cfg = configs[pid] || {};
            try {
              const out = await cmd.handler({
                ...(params?.ctx || {}),
                text,
                rawText: text,
                command: cmd.trigger,
                argsText,
                args: cmd.isArrayStyle ? (argsText ? argsText.split(/\\s+/) : []) : argsText,
                argsList: argsText ? argsText.split(/\\s+/) : [],
                config: cfg,
                getConfig: () => ({ ...cfg }),
                log: sandboxLog,
              });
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
        const res = await cmd.handler({
          ...(params?.ctx || {}),
          text: raw,
          rawText: raw,
          command: cmdToken,
          argsText,
          args: cmd.isArrayStyle ? (argsText ? argsText.split(/\\s+/) : []) : argsText,
          argsList: argsText ? argsText.split(/\\s+/) : [],
          config: cfg,
          getConfig: () => ({ ...cfg }),
          log: sandboxLog,
        });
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
        const out = await action.run({ config: cfg, payload, log: sandboxLog });
        reply({ ok: true, result: { ok: true, id: pid, action: actKey, result: out === undefined ? null : out } });
      } catch (err) {
        reply({
          ok: true,
          result: { ok: false, status: 500, id: pid, action: actKey, error: String(err?.message || err).slice(0, 200) },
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
        await item.norm.onConfigChange({ config: { ...cfg }, log: sandboxLog });
        reply({ ok: true, result: { ok: true } });
      } catch (err) {
        reply({ ok: true, result: { ok: false, error: String(err?.message || err).slice(0, 200) } });
      }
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
        if (disabled.has(pid)) continue;
        const fn = item.norm.hooks?.[hookName];
        if (typeof fn !== 'function') continue;
        const cfg = configs[pid] || {};
        try {
          const out = await fn({
            ...(params?.ctx || {}),
            config: cfg,
            getConfig: () => ({ ...cfg }),
            log: sandboxLog,
          });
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
  let lastExitPromise = Promise.resolve();
  const pending = new Map();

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

  function killChild(reason = 'sandbox terminated') {
    const proc = child;
    child = null;
    stdoutBuf = '';
    const err = new Error(reason);
    for (const [, entry] of pending.entries()) {
      clearTimeout(entry.timer);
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
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const waiter = pending.get(msg?.id);
        if (!waiter) continue;
        pending.delete(msg.id);
        clearTimeout(waiter.timer);
        syncChildRefState(proc);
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

  function callRpc(method, params = {}, timeoutMs = callTimeoutMs) {
    if (closed) return Promise.reject(new Error('plugin host is closed'));
    const proc = ensureChild();
    const id = ++rpcSeq;
    const budget = Math.max(200, Number(timeoutMs) || callTimeoutMs);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        log(`[plugin-host] 🛡️ 扩展沙箱调用 "${method}" 超时 (${budget}ms)，已熔断重启无密钥子进程`);
        killChild(`plugin rpc "${method}" timed out (${budget}ms)`);
        reject(new Error(`plugin rpc "${method}" timed out (${budget}ms)`));
      }, budget);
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

  async function reload({ disabledIds = [] } = {}) {
    if (closed) return [];
    await killChild('hot reload');
    const entries = listCandidateExtensionFiles(targetDir);
    if (entries.length === 0) {
      cachedManifests = [];
      return [];
    }
    const disabledSet = new Set(Array.isArray(disabledIds) ? disabledIds.map((x) => String(x || '').trim()) : []);
    const hasLoadable = entries.some((e) => !disabledSet.has(e.name.replace(/\.(?:mjs|js)$/i, '')));
    if (!hasLoadable) {
      cachedManifests = entries.map((e) => {
        const stem = e.name.replace(/\.(?:mjs|js)$/i, '');
        return {
          id: stem,
          name: stem,
          version: '-',
          description: '已停用（未加载）',
          fileName: e.name,
          filePath: path.join(targetDir, e.name),
          commands: [],
          commandTriggers: [],
          hooks: [],
          settings: [],
          defaultConfig: {},
          actions: [],
          hasOnConfigChange: false,
          skippedDisabled: true,
          loadFailed: false,
        };
      });
      return cachedManifests;
    }
    cachedManifests = await callRpc('load', { extensionsDir: targetDir, disabledIds: [...disabledSet] });
    return cachedManifests;
  }

  async function init(opts = {}) {
    return reload(opts);
  }

  function startWatch({ debounceMs = 250 } = {}) {
    if (watcher || !targetDir || !fs.existsSync(targetDir)) return;
    try {
      watcher = fs.watch(targetDir, (_eventType, filename) => {
        if (filename && !/\.m?js$/i.test(String(filename))) return;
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
    ping: () => callRpc('ping'),
    list: () => [...cachedManifests],
    isChildAlive: () => Boolean(child && child.exitCode === null && !child.killed),
    getChildPid: () => (child && child.exitCode === null && !child.killed ? child.pid : 0),
    runCommand: (text, { ctx = {}, configs = {}, disabledIds = [], timeoutMs = callTimeoutMs } = {}) =>
      callRpc('runCommand', { text, ctx, configs, disabledIds }, timeoutMs),
    testCommand: (id, text, { ctx = {}, config = {}, timeoutMs = callTimeoutMs } = {}) =>
      callRpc('testCommand', { id, text, ctx, config }, timeoutMs),
    runAction: (id, actionId, { config = {}, payload = {}, timeoutMs = 10_000 } = {}) =>
      callRpc('runAction', { id, actionId, config, payload }, timeoutMs),
    runConfigChange: (id, { config = {}, timeoutMs = callTimeoutMs } = {}) =>
      callRpc('runConfigChange', { id, config }, timeoutMs),
    runHook: (hookName, { ctx = {}, configs = {}, disabledIds = [], timeoutMs = callTimeoutMs } = {}) =>
      callRpc('runHook', { hookName, ctx, configs, disabledIds }, timeoutMs),
    startWatch,
    stopWatch,
    close,
    pathToFileURL,
  };
}
