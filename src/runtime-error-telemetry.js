/**
 * 轻量级非致命异常遥测环（替代核心热路径静默空 catch {}）
 * 零外部依赖、O(1) 有界环形缓冲，供系统自检与排障读取而绝不撑爆内存。
 */

const MAX_RECENT_ERRORS = 80;
const MAX_DOMAINS = 64;

let totalSoftErrors = 0;
const domainStats = new Map();
const recentRing = [];

export function recordSoftError(domain, error, detail = '') {
  const dom = String(domain || 'unknown').slice(0, 48);
  const msg = String(error?.message ?? error ?? 'unknown error').slice(0, 240);
  const now = Date.now();
  totalSoftErrors += 1;

  let prev = domainStats.get(dom);
  if (prev) {
    domainStats.delete(dom);
    prev.count += 1;
    prev.lastMessage = msg;
    prev.lastAt = now;
    domainStats.set(dom, prev);
  } else {
    if (domainStats.size >= MAX_DOMAINS) {
      const oldestKey = domainStats.keys().next().value;
      if (oldestKey !== undefined) domainStats.delete(oldestKey);
    }
    domainStats.set(dom, { count: 1, lastMessage: msg, lastAt: now });
  }

  recentRing.push({
    domain: dom,
    message: msg,
    ...(detail ? { detail: String(detail).slice(0, 120) } : {}),
    at: now,
  });
  if (recentRing.length > MAX_RECENT_ERRORS) {
    recentRing.splice(0, recentRing.length - MAX_RECENT_ERRORS);
  }
}

export function getSoftErrorSnapshot() {
  const byDomain = {};
  for (const [k, v] of domainStats) {
    byDomain[k] = { ...v };
  }
  return {
    totalCount: totalSoftErrors,
    byDomain,
    recent: recentRing.slice(-20),
  };
}

export function resetSoftErrorTelemetry() {
  totalSoftErrors = 0;
  domainStats.clear();
  recentRing.length = 0;
}
