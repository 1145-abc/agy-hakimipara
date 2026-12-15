/**
 * 前端视图模块显式命名空间注册表 (public/views/view-registry.js)
 *
 * 治理多文件共享隐式 window.* 全局作用域导致的符号污染与热重载覆盖隐患：
 * - 各视图模块通过 `window.HakimiViews.register('namespace', { ... })` 显式声明公开契约；
 * - 未显式传入 `{ allowOverride: true }` 时自动捕获并记录重复命名空间冲突；
 * - 支持 MCP App 单文件 IIFE 热重载幂等复用。
 */
(function initHakimiViewRegistry(globalObj) {
  if (!globalObj) return;
  const prev = globalObj.HakimiViews;
  const modules = (prev && prev._modules instanceof Map) ? prev._modules : new Map();
  const collisions = (prev && Array.isArray(prev._collisions)) ? prev._collisions : [];

  function normalizeNamespace(ns) {
    const clean = String(ns ?? '').trim();
    if (!clean || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(clean)) {
      throw new Error(`Invalid HakimiViews namespace: "${ns}"`);
    }
    return clean;
  }

  function register(namespace, exportsObj, options = {}) {
    const key = normalizeNamespace(namespace);
    if (!exportsObj || typeof exportsObj !== 'object') {
      throw new Error(`HakimiViews.register("${key}") requires an object payload`);
    }
    const allowOverride = Boolean(options && options.allowOverride);
    if (modules.has(key) && !allowOverride) {
      const collision = { namespace: key, at: Date.now() };
      collisions.push(collision);
      if (collisions.length > 50) collisions.shift();
      try {
        console.warn(`[HakimiViews] Duplicate view namespace registration blocked: "${key}"`);
      } catch (_) {}
      return modules.get(key);
    }
    const frozen = Object.freeze({ ...exportsObj });
    modules.set(key, frozen);
    return frozen;
  }

  function get(namespace) {
    return modules.get(String(namespace ?? '').trim()) || null;
  }

  function requireView(namespace) {
    const hit = get(namespace);
    if (!hit) throw new Error(`Required HakimiViews namespace not loaded: "${namespace}"`);
    return hit;
  }

  function has(namespace) {
    return modules.has(String(namespace ?? '').trim());
  }

  function list() {
    return Array.from(modules.keys());
  }

  function getCollisions() {
    return collisions.slice();
  }

  function resetForReload() {
    modules.clear();
    collisions.length = 0;
  }

  globalObj.HakimiViews = {
    register,
    get,
    require: requireView,
    has,
    list,
    getCollisions,
    resetForReload,
    _modules: modules,
    _collisions: collisions,
  };
})(typeof window !== 'undefined' ? window : globalThis);
