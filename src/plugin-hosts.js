import path from 'node:path';
import { createSandboxedPluginHost, listCandidateExtensionFiles } from './plugin-host.js';

// 专用宿主由主程序分配，插件不能自行申请无限进程。未安装或停用时不启动。
const COMPOSER = 'fluidsynth-composer';

export function hostForEntry(name) {
  return String(name).split(path.sep)[0] === COMPOSER ? COMPOSER : 'shared';
}

export function createPluginHosts(options) {
  const createHost = scope => createSandboxedPluginHost(scope === 'shared' ? options : {
    ...options,
    sandboxHomeDir: path.join(options.sandboxHomeDir, COMPOSER),
  });
  let shared = createHost('shared');
  let composer = createHost(COMPOSER);
  let closed = false;
  const staging = new Map();
  const retiring = new Map();
  const active = new Map();

  // 跨宿主钩子可能稍后才执行下一段，整个调用期间保留它引用的宿主。
  async function using(hosts, run) {
    const call = run();
    active.set(call, hosts);
    try { return await call; }
    finally { active.delete(call); }
  }

  function retire(scope, host) {
    const calls = [...active].filter(([, hosts]) => hosts.has(host)).map(([done]) => done);
    const drain = Promise.allSettled(calls).then(() => host.close()).finally(() => retiring.delete(scope));
    retiring.set(scope, { host, drain });
  }

  let routes = new Map();
  let hasComposer = false;
  let composerFailed = false;

  let snapshot;
  async function reload(params = {}) {
    const { scope, warm, validate } = params;
    if (!warm || !scope || !snapshot) return load(params);
    // 每个分组最多保留一代退出中的进程。
    await retiring.get(scope)?.drain;
    if (closed) throw new Error('插件宿主已关闭');
    const candidate = createHost(scope);
    staging.set(candidate, scope);
    try {
      return await load(params, candidate, validate);
    } catch (err) {
      await candidate.close();
      throw Object.assign(new Error(err.message, { cause: err }), { retainedHost: true });
    } finally {
      staging.delete(candidate);
    }
  }

  async function load({ disabledIds = [], scope } = {}, candidate, validate) {
    if (!snapshot) scope = null;
    const nextShared = candidate && scope === 'shared' ? candidate : shared;
    const nextComposer = candidate && scope === COMPOSER ? candidate : composer;
    const entries = listCandidateExtensionFiles(options.extensionsDir);
    const dedicated = entries.find(entry => entry.isDirectory && entry.name === COMPOSER);
    const normal = entries.filter(entry => entry !== dedicated);
    const [common, heavy] = await Promise.all([
      scope === COMPOSER ? snapshot.common : nextShared.reload({ disabledIds, candidates: normal }),
      scope === 'shared' ? snapshot.heavy : nextComposer.reload({ disabledIds, candidates: dedicated ? [dedicated] : [] })
        .catch(err => {
          if (!dedicated) throw err;
          // 编曲插件初始化失败不应导致其他插件无法注册。市场仍可据此回滚。
          return [{ id: COMPOSER, name: COMPOSER, fileName: COMPOSER, loadFailed: true,
            loadError: String(err?.message || err).slice(0, 200) }];
        }),
    ]);
    const rank = new Map(entries.map((e, i) => [e.name, i]));
    const order = m => rank.get(m.fileName.split(path.sep)[0]) ?? entries.length;
    const manifests = [...common, ...heavy].sort((a, b) => order(a) - order(b));
    const isolated = new Set(heavy);
    const next = new Map();
    for (const m of manifests) {
      const host = isolated.has(m) ? nextComposer : nextShared;
      if (next.has(m.id) && next.get(m.id) !== host) throw new Error('插件 ID 跨宿主重复：' + m.id);
      next.set(m.id, host);
    }
    if (closed) throw new Error('插件宿主已关闭');
    if (candidate) {
      const previous = scope === COMPOSER ? snapshot.heavy : snapshot.common;
      const failed = (scope === COMPOSER ? heavy : common).find(m => m.loadFailed &&
        !previous.some(old => old.id === m.id && old.loadFailed));
      if (failed) throw new Error(failed.loadError || '插件加载失败 ' + failed.id);
      validate?.(manifests);
      retire(scope, scope === COMPOSER ? composer : shared);
      shared = nextShared;
      composer = nextComposer;
    }
    routes = next;
    if (scope !== 'shared') hasComposer = Boolean(dedicated);
    snapshot = { common, heavy };
    composerFailed = heavy.some(m => m.loadFailed);
    return manifests;
  }

  function target(id) {
    const host = routes.get(id);
    if (!host) throw new Error('插件未注册：' + id);
    return host;
  }

  async function dispatch(method, input, opts) {
    if (!hasComposer) return using(new Set([shared]), () => shared[method](input, opts));
    // 配置已由加载器按注册的钩子或命令筛选。按连续宿主分段，保留 A → B → A 顺序。
    const groups = [];
    for (const [id, host] of routes) {
      if (!Object.hasOwn(opts.configs, id)) continue;
      if (groups.at(-1)?.host !== host) groups.push({ host, configs: Object.create(null) });
      groups.at(-1).configs[id] = opts.configs[id];
    }
    return using(new Set(groups.map(g => g.host)), () => deliver(groups, method, input, opts));
  }

  async function deliver(groups, method, input, opts) {
    const merged = { hits: [], errors: [], results: [] };
    const deadline = Date.now() + (opts.timeoutMs || options.callTimeoutMs || 3000);
    for (const { host, configs } of groups) {
      const timeoutMs = deadline - Date.now();
      if (timeoutMs <= 0) break;
      let result;
      try {
        result = await host[method](input, { ctx: opts.ctx, configs, only: true, timeoutMs });
      } catch (err) {
        options.log?.('[extensions] 插件宿主调用失败：' + String(err?.message || err).slice(0, 200));
        // 命令可能已产生副作用，不转交给下一个宿主重试。钩子保留已完成的决策。
        if (method === 'runCommand') break;
        continue;
      }
      merged.hits.push(...result.hits);
      merged.errors.push(...result.errors);
      if (method === 'runCommand' && (result.handled || result.matched)) return { ...result, ...merged };
      if (result.results) merged.results.push(...result.results);
    }
    return merged;
  }

  function diagnostics() {
    const hosts = (hasComposer ? [shared, composer] : [shared]).map(host => {
      const { plugins, ...stats } = host.diagnostics();
      if (host === composer && composerFailed) stats.state = 'failed';
      return { ...stats, plugins, pid: host.getChildPid(), name: host === shared ? 'shared' : COMPOSER };
    });
    const sum = field => hosts.reduce((n, h) => n + h[field], 0);
    const state = ['failed', 'backoff', 'offline', 'recovering', 'ready', 'idle', 'closed']
      .find(key => hosts.some(h => h.state === key));
    return { state, preparing: staging.size, draining: retiring.size, recoveries: sum('recoveries'), timeouts: sum('timeouts'), failures: sum('failures'),
      pending: sum('pending'), plugins: hosts.flatMap(h => h.plugins),
      hosts: hosts.map(({ plugins, ...stats }) => stats) };
  }

  function invoke(id, method, ...args) {
    const host = target(id);
    return using(new Set([host]), () => host[method](id, ...args));
  }

  return {
    reload,
    diagnostics,
    getChildPid: () => shared.getChildPid() || composer.getChildPid(),
    close: () => {
      closed = true;
      return Promise.all([shared, composer, ...staging.keys(), ...[...retiring.values()].map(r => r.host)]
        .map(host => host.close()));
    },
    runHook: (name, opts) => dispatch('runHook', name, opts),
    runCommand: (text, opts) => dispatch('runCommand', text, opts),
    runConfigChange: (id, opts) => invoke(id, 'runConfigChange', opts),
    testCommand: (id, text, opts) => invoke(id, 'testCommand', text, opts),
    runAction: (id, action, opts) => invoke(id, 'runAction', action, opts),
    getSetupGuide: (id, opts) => invoke(id, 'getSetupGuide', opts),
    observeMessage: (id, ctx, config) => invoke(id, 'observeMessage', ctx, config),
  };
}
