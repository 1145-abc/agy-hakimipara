/**
 * 会话级运行态统一注册表与有界 LRU 字典治理 (src/bridge/session-registry.js)
 *
 * 解决痛点：
 * 1. 收拢 bridge.js 顶层及子运行时（mux-and-notice-runtime / v2-media-and-voice-actions）按 sessionKey / sessionId 维护的 Map、Set 与定时器字典；
 * 2. 提供一键 cleanupSession({ key, sessionId }) 与 registerCleanupHooks()，根治 /reset 或自动换新时漏删
 *    activeTurnReadOnlyLeases、pendingWakeLeaseTimers、activeWaits、forwardMediaRefs、fastStreamStates、selfSentMessageIds 等内存与定时器泄漏；
 * 3. 提供 O(1) 有界 LRU 写入与定时 sweepBoundedStores()，防止长周期大群挂机键无限膨胀。
 */

export function setBoundedMapEntry(map, key, value, maxEntries = 2000) {
  if (!(map instanceof Map)) return value;
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  const cap = Math.max(16, Number(maxEntries) || 2000);
  while (map.size > cap) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  return value;
}

export function addBoundedSetEntry(set, item, maxEntries = 8000) {
  if (!(set instanceof Set)) return item;
  if (set.has(item)) set.delete(item);
  set.add(item);
  const cap = Math.max(32, Number(maxEntries) || 8000);
  while (set.size > cap) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  return item;
}

export function trimMapToCap(map, maxEntries = 2000) {
  if (!(map instanceof Map)) return 0;
  const cap = Math.max(16, Number(maxEntries) || 2000);
  let evicted = 0;
  while (map.size > cap) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
    evicted += 1;
  }
  return evicted;
}

export function trimSetToCap(set, maxEntries = 8000) {
  if (!(set instanceof Set)) return 0;
  const cap = Math.max(32, Number(maxEntries) || 8000);
  let evicted = 0;
  while (set.size > cap) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
    evicted += 1;
  }
  return evicted;
}

function clearStoredTimersOrWaiters(rawVal, { isTimerMap = false, isWaitMap = false } = {}) {
  if (!rawVal) return;
  if (isTimerMap) {
    try { clearTimeout(rawVal); } catch {}
    if (typeof rawVal === 'object' && rawVal.timer) {
      try { clearTimeout(rawVal.timer); } catch {}
    }
    return;
  }
  if (isWaitMap) {
    const items = Array.isArray(rawVal)
      ? rawVal
      : (rawVal instanceof Set ? [...rawVal] : [rawVal]);
    for (const item of items) {
      if (!item) continue;
      try { if (item.timer) clearTimeout(item.timer); } catch {}
      try { if (item.quietTimer) clearTimeout(item.quietTimer); } catch {}
      try { if (typeof item.cancel === 'function') item.cancel('session_cleanup'); } catch {}
    }
  }
}

export function createSessionRegistry({
  byKeyMaps = [],
  byKeySets = [],
  bySessionIdMaps = [],
  bySessionIdSets = [],
  boundedStores = [],
  onCleanupKey = [],
  onCleanupSessionId = [],
} = {}) {
  const keyHooks = Array.isArray(onCleanupKey) ? [...onCleanupKey].filter((fn) => typeof fn === 'function') : [];
  const sessionIdHooks = Array.isArray(onCleanupSessionId) ? [...onCleanupSessionId].filter((fn) => typeof fn === 'function') : [];

  function registerCleanupHooks({ onCleanupKey: fnKey = null, onCleanupSessionId: fnSid = null } = {}) {
    if (typeof fnKey === 'function' && !keyHooks.includes(fnKey)) keyHooks.push(fnKey);
    if (typeof fnSid === 'function' && !sessionIdHooks.includes(fnSid)) sessionIdHooks.push(fnSid);
  }

  function cleanupSession({ key = '', sessionId = '', preserveTransport = false } = {}) {
    let removed = 0;
    if (key) {
      for (const entry of byKeyMaps) {
        const m = entry?.store || entry;
        const isTransport = entry?.isTransport === true;
        if (preserveTransport && isTransport) continue;
        if (m && typeof m.delete === 'function') {
          if ((entry?.isTimerMap || entry?.isWaitMap) && typeof m.get === 'function' && m.has?.(key)) {
            clearStoredTimersOrWaiters(m.get(key), entry);
          }
          if (m.delete(key)) removed += 1;
        }
      }
      for (const entry of byKeySets) {
        const s = entry?.store || entry;
        if (s && typeof s.delete === 'function' && s.delete(key)) removed += 1;
      }
      for (const hook of keyHooks) {
        try {
          const n = Number(hook(key, { sessionId, preserveTransport }));
          if (Number.isFinite(n) && n > 0) removed += n;
        } catch {}
      }
    }
    if (sessionId) {
      for (const entry of bySessionIdMaps) {
        const m = entry?.store || entry;
        if (m && typeof m.delete === 'function' && m.delete(sessionId)) removed += 1;
      }
      for (const entry of bySessionIdSets) {
        const s = entry?.store || entry;
        if (s && typeof s.delete === 'function' && s.delete(sessionId)) removed += 1;
      }
      for (const hook of sessionIdHooks) {
        try {
          const n = Number(hook(sessionId, { key, preserveTransport }));
          if (Number.isFinite(n) && n > 0) removed += n;
        } catch {}
      }
    }
    return removed;
  }

  function sweepBoundedStores() {
    let totalEvicted = 0;
    for (const item of boundedStores) {
      if (!item || !item.store) continue;
      const cap = Number(item.maxEntries) || 2000;
      if (item.store instanceof Map) {
        totalEvicted += trimMapToCap(item.store, cap);
      } else if (item.store instanceof Set) {
        totalEvicted += trimSetToCap(item.store, cap);
      }
    }
    return totalEvicted;
  }

  function getStats() {
    return {
      byKeyMapCount: byKeyMaps.length,
      byKeySetCount: byKeySets.length,
      bySessionIdMapCount: bySessionIdMaps.length,
      bySessionIdSetCount: bySessionIdSets.length,
      keyHookCount: keyHooks.length,
      sessionIdHookCount: sessionIdHooks.length,
      boundedStoreSizes: boundedStores.map((item, idx) => ({
        name: item.name || `store_${idx}`,
        size: item.store?.size ?? 0,
        maxEntries: item.maxEntries || 2000,
      })),
    };
  }

  return {
    registerCleanupHooks,
    cleanupSession,
    sweepBoundedStores,
    getStats,
  };
}
