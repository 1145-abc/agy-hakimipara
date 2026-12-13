/**
 * 10 分钟轻量后台静默自愈守护器 (src/auto-heal-watchdog.js)
 *
 * 设计目标（弥补桌面宿主 7×24 长期驻留自愈短板）：
 * 1. 客户端 OneBot MCP 掉线静默热恢复：定期检查 `GetMcpServerStates`，发现 `onebot` MCP 掉出 `READY`
 *    （或 `tools.length === 0`）时，自动调用 `RefreshMcpServers` 静默重连，并设冷却防抖防止异常循环狂刷；
 * 2. 滞留慢任务自动回收：自动把卡在 `running` 超过阈值的 `runtime.db` 慢任务重置回 `pending` 并触发消费；
 * 3. 记忆死信队列 (DLQ) 静默补偿重放：当存在 `pending` 死信且语义辅助层可用时，后台小批量静默重放，零人工干预。
 */

const DEFAULT_INTERVAL_MS = 10 * 60 * 1000; // 默认 10 分钟
const DEFAULT_MCP_REFRESH_COOLDOWN_MS = 5 * 60 * 1000; // MCP 刷新最小冷却 5 分钟防抖

export function createAutoHealWatchdog({
  enabled = true,
  intervalMs = DEFAULT_INTERVAL_MS,
  mcpRefreshCooldownMs = DEFAULT_MCP_REFRESH_COOLDOWN_MS,
  discoverLsFn = null,
  callLsRpcFn = null,
  runtimeDb = null,
  drainSlowQueueFn = null,
  sqliteMemory = null,
  replayDlqFn = null,
  onHealed = null,
  log = () => {},
} = {}) {
  const safeIntervalMs = Math.max(30_000, Number(intervalMs) || DEFAULT_INTERVAL_MS);
  const safeCooldownMs = Math.max(10_000, Number(mcpRefreshCooldownMs) || DEFAULT_MCP_REFRESH_COOLDOWN_MS);

  let timer = null;
  let warmupTimer = null;
  let running = false;
  let stopped = false;

  const stats = {
    enabled: Boolean(enabled),
    intervalMs: safeIntervalMs,
    totalRuns: 0,
    lastRunAt: 0,
    lastHealedAt: 0,
    lastMcpRefreshAt: 0,
    healedCounts: {
      mcpRefreshes: 0,
      tasksRecovered: 0,
      dlqReplayed: 0,
    },
    lastSummary: '尚未执行首次后台巡检',
  };

  async function runCheckOnce({ nowMs = Date.now(), forceMcpCheck = false } = {}) {
    if (!enabled || running || stopped) {
      return { ok: true, skipped: true, healed: [] };
    }
    running = true;
    stats.totalRuns += 1;
    stats.lastRunAt = nowMs;
    const healed = [];

    try {
      // 1. 探测客户端 OneBot MCP 是否掉出 READY
      if (typeof discoverLsFn === 'function' && typeof callLsRpcFn === 'function') {
        const cooldownPassed = forceMcpCheck || (nowMs - stats.lastMcpRefreshAt >= safeCooldownMs);
        if (cooldownPassed) {
          try {
            const ep = await discoverLsFn({ force: false });
            if (ep) {
              const statesRes = await callLsRpcFn(
                ep,
                'exa.language_server_pb.LanguageServerService/GetMcpServerStates',
                {},
                3500,
              );
              const list = Array.isArray(statesRes?.states) ? statesRes.states : [];
              const onebotMcp = list.find(
                (s) => String(s?.spec?.originalServerName || '').toLowerCase() === 'onebot'
                  || /(?:^|[_:/-])onebot$/i.test(String(s?.spec?.serverName || '')),
              );
              const toolCnt = Array.isArray(onebotMcp?.tools) ? onebotMcp.tools.length : 0;
              const isReady = Boolean(onebotMcp && onebotMcp.status === 'MCP_SERVER_STATUS_READY' && toolCnt > 0);
              const consoleMcp = list.find(
                (s) => String(s?.spec?.originalServerName || '').toLowerCase() === 'console'
                  || /(?:^|[_:/-])console$/i.test(String(s?.spec?.serverName || '')),
              );
              const consoleDead = Boolean(consoleMcp && consoleMcp.status && consoleMcp.status !== 'MCP_SERVER_STATUS_READY');
              if (!isReady || consoleDead) {
                stats.lastMcpRefreshAt = nowMs;
                const toRefresh = [];
                if (!isReady) {
                  toRefresh.push('agy-hakimipara_onebot', 'agy-hakimipara_onebot-host', 'agy-hakimipara_web-search-safe');
                }
                if (consoleDead) {
                  toRefresh.push(String(consoleMcp?.spec?.serverName || 'agy-hakimipara_console'));
                }
                await Promise.allSettled(toRefresh.map((serverName) => callLsRpcFn(
                  ep,
                  'exa.language_server_pb.LanguageServerService/RefreshMcpServers',
                  { serverName },
                  3500,
                )));
                stats.healedCounts.mcpRefreshes += 1;
                if (!isReady) healed.push(`检测到 OneBot MCP 未就绪(${onebotMcp?.status || 'missing'})，已自动热刷新`);
                if (consoleDead) healed.push(`检测到 Console MCP 掉线(${consoleMcp?.status})，已自动拉起`);
              }
            }
          } catch {}
        }
      }

      // 2. 恢复卡死在 running 的慢通道任务并触发消费
      if (runtimeDb && typeof runtimeDb.recoverStaleRunningTasks === 'function') {
        try {
          const recovered = runtimeDb.recoverStaleRunningTasks({ staleAfterMs: 180_000, nowMs });
          if (recovered > 0) {
            stats.healedCounts.tasksRecovered += recovered;
            healed.push(`自动回收了 ${recovered} 个超时滞留慢任务`);
          }
          const qStats = runtimeDb.getQueueStats?.();
          if ((recovered > 0 || (Number(qStats?.slow?.pending) || 0) > 0) && typeof drainSlowQueueFn === 'function') {
            await drainSlowQueueFn();
          }
        } catch {}
      }

      // 3. 静默补偿重放待处理记忆 DLQ
      if (sqliteMemory && typeof sqliteMemory.getDlqStats === 'function' && typeof replayDlqFn === 'function') {
        try {
          const pendingDlq = Number(sqliteMemory.getDlqStats()?.pending) || 0;
          if (pendingDlq > 0) {
            const rep = await replayDlqFn();
            const count = Number(rep?.replayed) || 0;
            if (count > 0) {
              stats.healedCounts.dlqReplayed += count;
              healed.push(`后台静默恢复了 ${count} 条记忆死信`);
            }
          }
        } catch {}
      }

      if (healed.length > 0) {
        stats.lastHealedAt = nowMs;
        stats.lastSummary = healed.join('；');
        log(`[auto-heal] 🛡️ 后台静默自愈完成：${stats.lastSummary}`);
        if (typeof onHealed === 'function') {
          try { onHealed(healed, { ...stats }); } catch {}
        }
      } else {
        stats.lastSummary = '最近一次巡检全链路正常';
      }
    } finally {
      running = false;
    }

    return {
      ok: true,
      skipped: false,
      healed,
      stats: getStatus(),
    };
  }

  function start({ initialDelayMs = 45_000 } = {}) {
    if (!enabled || stopped || timer) return;
    if (initialDelayMs > 0) {
      warmupTimer = setTimeout(() => {
        warmupTimer = null;
        void runCheckOnce().catch(() => {});
      }, initialDelayMs);
      warmupTimer.unref?.();
    }
    timer = setInterval(() => {
      void runCheckOnce().catch(() => {});
    }, safeIntervalMs);
    timer.unref?.();
  }

  function stop() {
    stopped = true;
    if (warmupTimer) {
      clearTimeout(warmupTimer);
      warmupTimer = null;
    }
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function getStatus() {
    return {
      enabled: stats.enabled && !stopped,
      intervalMs: stats.intervalMs,
      totalRuns: stats.totalRuns,
      lastRunAt: stats.lastRunAt,
      lastHealedAt: stats.lastHealedAt,
      healedCounts: { ...stats.healedCounts },
      lastSummary: stats.lastSummary,
    };
  }

  return {
    start,
    stop,
    runCheckOnce,
    getStatus,
  };
}
