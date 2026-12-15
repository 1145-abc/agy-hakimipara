/**
 * 控制台统一可见性与页签感知轮询调度器 (public/views/poll-scheduler.js)
 */
(function initHakimiPollScheduler(globalScope) {
  if (!globalScope || globalScope.HakimiPollScheduler) return;

  const tasks = new Map();
  let totalTicks = 0;
  let skippedHidden = 0;
  let skippedPageMismatch = 0;
  let skippedInFlight = 0;

  function getActivePage() {
    if (typeof globalScope.currentConsolePage === 'string' && globalScope.currentConsolePage) {
      return globalScope.currentConsolePage;
    }
    return '';
  }

  function isDocHidden() {
    return Boolean(globalScope.document && globalScope.document.hidden);
  }

  function shouldTaskRun(task, { ignorePage = false } = {}) {
    if (!task || !task.enabled) return false;
    if (!task.allowWhenHidden && isDocHidden()) {
      skippedHidden += 1;
      return false;
    }
    if (!ignorePage && Array.isArray(task.pages) && task.pages.length > 0) {
      const cur = getActivePage();
      const extraPred = typeof task.activePredicate === 'function' && Boolean(task.activePredicate());
      if (cur && !task.pages.includes(cur) && !extraPred) {
        skippedPageMismatch += 1;
        return false;
      }
    } else if (typeof task.activePredicate === 'function' && !task.activePredicate()) {
      skippedPageMismatch += 1;
      return false;
    }
    return true;
  }

  function invokeTask(task, opts = {}) {
    if (!shouldTaskRun(task, opts)) return Promise.resolve(false);
    if (task.inFlight) {
      skippedInFlight += 1;
      return Promise.resolve(false);
    }
    task.inFlight = true;
    task.lastRunAt = Date.now();
    totalTicks += 1;
    let out;
    try {
      out = task.fn();
    } catch {
      task.inFlight = false;
      return Promise.resolve(false);
    }
    return Promise.resolve(out)
      .then(() => true, () => false)
      .finally(() => {
        task.inFlight = false;
      });
  }

  function startTimer(task) {
    if (task.timer || !task.enabled) return;
    if (!task.allowWhenHidden && isDocHidden()) return;
    task.timer = setInterval(() => {
      void invokeTask(task);
    }, task.intervalMs);
  }

  function stopTimer(task) {
    if (!task.timer) return;
    clearInterval(task.timer);
    task.timer = null;
  }

  function register(id, fn, options = {}) {
    const cleanId = String(id || '').trim();
    if (!cleanId || typeof fn !== 'function') {
      throw new Error('HakimiPollScheduler.register 需要有效的 id 与回调函数');
    }
    unregister(cleanId);
    const intervalMs = Math.max(250, Math.round(Number(options.intervalMs) || 3000));
    const pages = Array.isArray(options.pages)
      ? options.pages.map((p) => String(p || '').trim()).filter(Boolean)
      : null;
    const task = {
      id: cleanId,
      fn,
      intervalMs,
      pages,
      activePredicate: typeof options.activePredicate === 'function' ? options.activePredicate : null,
      allowWhenHidden: options.allowWhenHidden === true,
      immediateOnShow: options.immediateOnShow !== false,
      enabled: options.enabled !== false,
      inFlight: false,
      lastRunAt: 0,
      timer: null,
    };
    tasks.set(cleanId, task);
    if (task.enabled) {
      startTimer(task);
      if (options.immediate === true) {
        void invokeTask(task);
      }
    }
    return {
      stop: () => unregister(cleanId),
      pause: () => setEnabled(cleanId, false),
      resume: () => setEnabled(cleanId, true),
      triggerNow: () => invokeTask(task, { ignorePage: true }),
    };
  }

  function unregister(id) {
    const task = tasks.get(String(id || '').trim());
    if (!task) return false;
    stopTimer(task);
    tasks.delete(task.id);
    return true;
  }

  function setEnabled(id, enabled) {
    const task = tasks.get(String(id || '').trim());
    if (!task) return false;
    task.enabled = Boolean(enabled);
    if (task.enabled) startTimer(task);
    else stopTimer(task);
    return true;
  }

  function notifyVisibilityChange() {
    const hidden = isDocHidden();
    const now = Date.now();
    for (const task of tasks.values()) {
      if (!task.enabled || task.allowWhenHidden) continue;
      if (hidden) {
        stopTimer(task);
      } else {
        startTimer(task);
        if (task.immediateOnShow && now - task.lastRunAt >= Math.min(task.intervalMs, 1200)) {
          void invokeTask(task);
        }
      }
    }
  }

  function notifyPageChange(nextPage) {
    const page = String(nextPage || '').trim();
    if (!page || isDocHidden()) return;
    const now = Date.now();
    for (const task of tasks.values()) {
      if (!task.enabled) continue;
      if (Array.isArray(task.pages) && task.pages.includes(page)) {
        startTimer(task);
        if (task.immediateOnShow && now - task.lastRunAt >= Math.min(task.intervalMs, 1500)) {
          void invokeTask(task);
        }
      }
    }
  }

  function getStats() {
    return {
      registeredTasks: tasks.size,
      activeTimers: Array.from(tasks.values()).filter((t) => t.timer !== null).length,
      totalTicks,
      skippedHidden,
      skippedPageMismatch,
      skippedInFlight,
      taskIds: Array.from(tasks.keys()),
    };
  }

  if (globalScope.document && typeof globalScope.document.addEventListener === 'function') {
    globalScope.document.addEventListener('visibilitychange', notifyVisibilityChange);
  }

  const api = Object.freeze({
    register,
    unregister,
    setEnabled,
    notifyVisibilityChange,
    notifyPageChange,
    getStats,
  });

  globalScope.HakimiPollScheduler = api;
  if (globalScope.HakimiViews && typeof globalScope.HakimiViews.register === 'function') {
    try {
      globalScope.HakimiViews.register('pollScheduler', api);
    } catch {}
  }
})(typeof window !== 'undefined' ? window : globalThis);
