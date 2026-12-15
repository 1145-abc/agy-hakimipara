// 只读 HTTP(S) 安全抓取工具：供 qq-bridge / MCP 共用。
// 设计目标与 mcp-web-search-safe 一致：
// - 仅 http/https
// - 禁止 localhost / .local / 私有 IP / 环回 / 链路本地 / CGNAT 等内网地址
// - 域名先 DNS 解析并检查全部解析结果，避免 DNS rebinding
// - 手动跟随重定向，每一跳重新校验
// - 响应体限量读取，每次请求有包含响应体的总时限
import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { StringDecoder } from 'node:string_decoder';
import { detectSystemProxy, openProxyTunnel, proxyAwareFetch, shouldBypassProxy } from './system-proxy.js';

const dnsLookup = dns.promises.lookup;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function ipv4FromLast32(lower) {
  const parts = String(lower || '').split(':');
  if (parts.length < 2) return null;
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(last)) return last;
  if (/^[0-9a-f]{1,4}$/.test(secondLast) && /^[0-9a-f]{1,4}$/.test(last)) {
    const num = (parseInt(secondLast, 16) << 16) + parseInt(last, 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

function parseEmbeddedIpv4(h) {
  const lower = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower.includes(':')) return null;
  const dotted = lower.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const m = lower.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (m) {
    const num = (parseInt(m[1], 16) << 16) + parseInt(m[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  // 兼容 ::ffff:0:7f00:1、::ffff:0:c0a8:101、::c0a8:101 等非规范 IPv4-mapped/compatible 写法。
  if (lower.startsWith('::ffff:') || lower.startsWith('::')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  // NAT64 前缀（64:ff9b::/96 与 64:ff9b:1::/48）内嵌 IPv4，例如 64:ff9b::c0a8:101 -> 192.168.1.1
  if (lower.startsWith('64:ff9b')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  const nat64 = lower.match(/^64:ff9b:(?:::)?(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/i);
  if (nat64) {
    if (nat64[3]) return nat64[3];
    const num = (parseInt(nat64[1], 16) << 16) + parseInt(nat64[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

function expandIpv6Groups(rawIp) {
  let clean = String(rawIp || '').toLowerCase().replace(/^\[|\]$/g, '');
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx >= 0) clean = clean.slice(0, zoneIdx);
  if (!clean.includes(':')) return null;
  // 若末尾是 dotted IPv4，转换为最后两组 16-bit hex
  const dotted = clean.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const octets = dotted[2].split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    clean = `${dotted[1]}${hi}:${lo}`;
  }
  const halves = clean.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (full.length !== 8) return null;
  const nums = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    nums.push(parseInt(g, 16));
  }
  return nums;
}

export function isPrivateIp(ip) {
  let h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const family = net.isIP(h);
  // DNS 返回值也必须是有效 IP；不能把非法地址当成公网地址。
  if (!family || h.includes('%')) return true;
  if (family === 6) h = new URL(`http://[${h}]/`).hostname.slice(1, -1);

  if (net.isIP(h) === 4) {
    const parts = h.split('.').map(Number);
    // Azure WireServer 看起来是公网 IPv4，但在 Azure VM 内指向平台服务。
    // IPv4-mapped / NAT64 / 6to4 同样会递归到这里，不能只在 URL 字面量处拦截。
    if (h === '168.63.129.16') return true;
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    if (parts[0] === 198 && parts[1] >= 18 && parts[1] <= 19) return true;
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return true;
    if (parts[0] >= 224) return true;
    return false;
  }

  if (net.isIP(h) === 6) {
    if (h === '::' || h === '::1') return true;
    if (h.startsWith('fc') || h.startsWith('fd')) return true;
    if (/^fe[89ab]/.test(h)) return true;
    if (h.startsWith('fec') || h.startsWith('fed') || h.startsWith('fee') || h.startsWith('fef')) return true;
    // 本地 NAT64 前缀的 IPv4 位布局不等同 /96；整个本地前缀均不可供公网抓取。
    if (h.startsWith('64:ff9b:1:')) return true;
    if (h.startsWith('2001:db8')) return true;
    if (h.startsWith('2001:2:') || h.startsWith('2001:10:') || h.startsWith('2001:20:')) return true;
    if (h.startsWith('ff')) return true;

    const groups = expandIpv6Groups(h);
    if (!groups) return true;
    // RFC 6666 Discard-Only (100::/64)
    if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true;
    // Teredo 隧道 (2001::/32)：可封装任意内网地址或反射，禁止公网抓取
    if (groups[0] === 0x2001 && groups[1] === 0x0000) return true;
    // 6to4 隧道 (2002::/16)：无论是否经过 RFC 5952 零压缩，展开后精准提取内嵌 IPv4
    if (groups[0] === 0x2002) {
      const num = (groups[1] << 16) + groups[2];
      const ipv4 = `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
      if (isPrivateIp(ipv4)) return true;
    }
    // 统一展开检查 IPv4-compatible (::/96)、IPv4-mapped (::ffff:0:0/96)、
    // IPv4-translated (::ffff:0:0:0/96) 与 NAT64 well-known (64:ff9b::/96)，彻底免疫 RFC 5952 零压缩绕过
    const isIpv4Compat = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0;
    const isIpv4Mapped = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff;
    const isIpv4Trans = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0xffff && groups[5] === 0;
    const isNat64Wk = groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0;
    if (isIpv4Compat || isIpv4Mapped || isIpv4Trans || isNat64Wk) {
      const num = (groups[6] << 16) + groups[7];
      const ipv4 = `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
      return isPrivateIp(ipv4);
    }
    const embedded = parseEmbeddedIpv4(h);
    if (embedded) return isPrivateIp(embedded);
    return false;
  }

  return true;
}

/**
 * 把校验过的地址排成「尝试顺序」。
 *
 * 为什么不能只取第一个：DNS 返回顺序是**轮转/不确定**的，而本机常常只有 IPv4 出口。
 * QQ 的表情 CDN（gxh.vip.qq.com / p.qpic.cn / multimedia.nt.qq.com.cn）和
 * raw.githubusercontent.com 都同时有 AAAA/A 记录 —— 抢到第一个 AAAA 的那次请求会一路
 * 连到 20 秒超时，其余请求正常，于是表现为「**部分**表情包/图片/网页时好时坏」。
 * 这里优先 IPv4，并把两个族交替排布：v4 全部不可用时还能试 v6（v6-only 主机同理）。
 * @param {{address: string, family: number}[]} addresses
 * @returns {string[]} 地址字符串（已按尝试顺序排列）
 */
function orderAddresses(addresses) {
  const v4 = addresses.filter((item) => Number(item?.family) === 4).map((item) => item.address);
  const v6 = addresses.filter((item) => Number(item?.family) === 6).map((item) => item.address);
  const ordered = [];
  const max = Math.max(v4.length, v6.length);
  for (let i = 0; i < max; i += 1) {
    if (v4[i]) ordered.push(v4[i]);
    if (v6[i]) ordered.push(v6[i]);
  }
  return ordered;
}

const DOH_ENDPOINTS = ['https://223.5.5.5/resolve', 'https://223.6.6.6/resolve', 'https://dns.alidns.com/resolve'];
const DOH_CACHE_TTL_MS = 60_000;
const dohCache = new Map(); // hostname -> { expiresAt, addresses }

async function resolveViaDoh(hostname) {
  const now = Date.now();
  const cached = dohCache.get(hostname);
  if (cached && cached.expiresAt > now) {
    return cached.addresses;
  }
  for (const endpoint of DOH_ENDPOINTS) {
    try {
      const res = await proxyAwareFetch(`${endpoint}?name=${encodeURIComponent(hostname)}&type=A`, {
        headers: { accept: 'application/dns-json' },
        signal: AbortSignal.timeout(3500)
      });
      if (!res.ok) continue;
      const data = await res.json();
      const answers = Array.isArray(data?.Answer) ? data.Answer : [];
      const ips = [];
      for (const ans of answers) {
        if (ans?.type !== 1) continue;
        const ip = String(ans.data ?? '').trim();
        if (net.isIP(ip) === 4 && !ips.includes(ip)) ips.push(ip);
      }
      if (ips.length > 0) {
        const addresses = ips.map((address) => ({ address, family: 4 }));
        if (dohCache.size >= 500) {
          for (const [k, v] of dohCache.entries()) {
            if (v.expiresAt <= now) dohCache.delete(k);
          }
          while (dohCache.size >= 500) {
            const oldestKey = dohCache.keys().next().value;
            if (oldestKey === undefined) break;
            dohCache.delete(oldestKey);
          }
        }
        dohCache.set(hostname, { expiresAt: now + DOH_CACHE_TTL_MS, addresses });
        return addresses;
      }
    } catch {
      // 尝试下一个 DoH 端点
    }
  }
  return [];
}

/** 解析主机名并校验**全部**解析结果，返回可尝试的地址列表（IPv4 优先）。 */
export async function resolveSafeAddresses(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) throw new Error('主机名为空');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) {
    throw new Error('禁止访问内网/本机地址');
  }
  if (net.isIP(h)) {
    if (isPrivateIp(h)) throw new Error('禁止访问内网/本机地址');
    return [h];
  }
  let addresses;
  try {
    addresses = await withTimeout(dnsLookup(h, { all: true, verbatim: true }), 5000, `DNS 解析 ${h}`);
  } catch (error) {
    throw new Error(`域名解析失败：${error?.message ?? error}`);
  }
  if (!addresses.length) throw new Error('域名没有解析结果');
  if (addresses.some(({ address }) => /^198\.(?:18|19)\./.test(String(address || '')))) {
    const dohAddresses = await resolveViaDoh(h);
    if (dohAddresses.length > 0) {
      addresses = dohAddresses;
    }
  }
  for (const { address } of addresses) {
    if (isPrivateIp(address)) {
      if (/^198\.(?:18|19)\./.test(address)) {
        throw new Error('域名解析到 198.18.0.0/15 保留地址，已阻止；这可能是 Clash/mihomo 的 fake-ip。'
          + '请使用返回真实公网 IP 的 DNS（如 redir-host），或按代理的 fake-ip-filter 规则让该域名返回真实地址。'
          + '私有/保留地址不会被放行');
      }
      throw new Error('域名解析到内网/本机地址，已阻止');
    }
  }
  const ordered = orderAddresses(addresses);
  return ordered.length ? ordered : [addresses[0].address];
}

export async function resolveSafeHost(hostname) {
  const [first] = await resolveSafeAddresses(hostname);
  return first;
}

export async function validateFetchUrl(raw, opts = {}) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error('URL 无效');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅允许 http/https');
  if (url.username || url.password) throw new Error('URL 不能包含凭据');
  // 可选端口白名单：默认不限（保持既有调用方行为），走公网抓取的入口显式传入。
  //
  // 为什么需要：SSRF 防护只判定"地址是不是内网"，不判定"端口是不是该服务的端口"。
  // 一个**公网可达**的非常规端口（比如某内网服务通过端口映射暴露在 8081/9200）在
  // 地址判定看来是合法的，于是能被拿来探测。端口白名单把"能抓什么"收窄到
  // 常规 Web 端口，与地址判定互补。
  if (Array.isArray(opts.allowPorts) && opts.allowPorts.length) {
    const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
    if (!Number.isInteger(port) || !opts.allowPorts.includes(port)) {
      throw new Error(`端口 ${port} 不在允许列表（${opts.allowPorts.join('/')}）内，已阻止`);
    }
  }
  const addresses = await resolveSafeAddresses(url.hostname);
  return { url, ip: addresses[0], addresses };
}

const REQUEST_TIMEOUT_MS = 20000;
// 多地址时的单次尝试预算：够一次 TCP+TLS+首字节，又不至于让「第一个地址是坏的 IPv6」
// 把整个 20 秒总预算耗光。
const ATTEMPT_TIMEOUT_MS = 8000;
const MAX_ADDRESS_ATTEMPTS = 4;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function validateLimit(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} 必须为正整数`);
}

function buildSafeRequestHeaders(url, binary) {
  return {
    host: url.host,
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
    accept: binary ? 'image/*,*/*;q=0.8' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'zh-CN,zh;q=0.9',
  };
}

function attachSafeResponseHandler({
  limit,
  binary,
  attemptStartedAt,
  totalBudgetMs,
  armTimer,
  setResponse,
  getRequest,
  fail,
  done,
  isSettled,
}) {
  return (res) => {
    setResponse(res);
    // 收到响应头说明建连成功，改用剩余总预算完成正文下载，避免多 IP 站点在响应流阶段被 8s 建连预算重复腰斩
    const bodyBudgetMs = Math.max(1000, totalBudgetMs - (Date.now() - attemptStartedAt));
    armTimer(bodyBudgetMs);
    try { getRequest()?.setTimeout?.(bodyBudgetMs); } catch {}
    res.on('error', (error) => fail(error, true));
    res.on('aborted', () => fail(new Error('响应体读取中断'), true));
    res.on('close', () => {
      if (!res.complete) fail(new Error('响应体读取中断'), true);
    });
    if (isSettled()) { res.destroy(); return; }
    const statusCode = res.statusCode || 0;
    if (REDIRECT_STATUSES.has(statusCode)) {
      done({ statusCode, redirect: String(res.headers.location || '') });
      // 不下载重定向正文：攻击者可以发送无限正文消耗连接和带宽。
      res.destroy();
      return;
    }
    const chunks = [];
    const decoder = binary ? null : new StringDecoder('utf8');
    let size = 0;
    const appendText = (text) => {
      const points = Array.from(text);
      const remaining = limit - size;
      chunks.push(points.slice(0, remaining).join(''));
      size += Math.min(points.length, remaining);
      if (size >= limit) {
        done({ statusCode, body: chunks.join(''), truncated: true });
        res.destroy();
      }
    };
    res.on('data', (chunk) => {
      if (isSettled()) return;
      if (!binary) { appendText(decoder.write(chunk)); return; }
      size += chunk.length;
      if (size > limit) {
        fail(new Error(`图片超过大小限制（${limit} 字节）`), false);
        res.destroy();
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => {
      if (isSettled()) return;
      if (binary) done({ statusCode, buffer: Buffer.concat(chunks) });
      else {
        appendText(decoder.end());
        done({ statusCode, body: chunks.join(''), truncated: false });
      }
    });
  };
}

/**
 * 创建固定单公网 IP 的底层 `dns.lookup` 回调：
 * 确保 Node `net.Socket` / `https.request` 绝不触发二次系统 DNS 解析（彻底免疫 DNS Rebinding TOCTOU）。
 */
export function createPinnedLookup(pinnedIp) {
  const cleanIp = String(pinnedIp || '').replace(/^\[|\]$/g, '').trim();
  const family = net.isIP(cleanIp);
  if (!family || isPrivateIp(cleanIp)) {
    throw new Error(`非法或内网固定 IP，拒绝建连：${cleanIp || '<empty>'}`);
  }
  return (_hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const opts = (options && typeof options === 'object') ? options : {};
    if (opts.all) {
      cb(null, [{ address: cleanIp, family }]);
    } else {
      cb(null, cleanIp, family);
    }
  };
}

const PROXY_ENV_KEYS = [
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
  'GLOBAL_AGENT_HTTPS_PROXY',
  'GLOBAL_AGENT_HTTP_PROXY',
  'GLOBAL_AGENT_ALL_PROXY',
  'ANTIGRAVITY_PROXY',
  'PROXY_URL',
];

let lastForcedProxyDetectAt = 0;

function normalizePeerIpForMatch(rawHostOrIp) {
  let h = String(rawHostOrIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return '';
  const zoneIdx = h.indexOf('%');
  if (zoneIdx >= 0) h = h.slice(0, zoneIdx);
  const embedded = parseEmbeddedIpv4(h);
  if (embedded) return embedded;
  if (net.isIP(h) === 6) {
    try {
      return new URL(`http://[${h}]/`).hostname.slice(1, -1);
    } catch {
      return h;
    }
  }
  return h;
}

function isLoopbackHostOrIp(hostOrIp) {
  const h = normalizePeerIpForMatch(hostOrIp);
  return h === 'localhost' || h === '::1' || h.startsWith('127.');
}

function parseProxyEndpointSpecs(rawVal) {
  const text = String(rawVal || '').trim();
  if (!text) return [];
  const out = [];
  const segments = text.includes(';') ? text.split(';') : [text];
  for (let seg of segments) {
    seg = seg.trim();
    if (!seg) continue;
    const eqIdx = seg.indexOf('=');
    if (eqIdx > 0 && !seg.slice(0, eqIdx).includes('://')) {
      seg = seg.slice(eqIdx + 1).trim();
    }
    if (!seg) continue;
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(seg) ? seg : `http://${seg}`;
    try {
      const u = new URL(withScheme);
      const host = normalizePeerIpForMatch(u.hostname);
      const defaultPort = u.protocol === 'https:'
        ? 443
        : (u.protocol.startsWith('socks') ? 1080 : 80);
      const port = u.port ? Number(u.port) : defaultPort;
      if (host && Number.isInteger(port) && port >= 1 && port <= 65535) {
        out.push({ host, port });
      }
    } catch {
      // ignore malformed proxy entry
    }
  }
  return out;
}

function collectConfiguredProxyEndpoints({
  proxyUrls = null,
  detectProxy = detectSystemProxy,
  env = process.env,
  forceRefresh = false,
} = {}) {
  const rawCandidates = [];
  if (Array.isArray(proxyUrls)) {
    rawCandidates.push(...proxyUrls);
  } else {
    try {
      const sys = typeof detectProxy === 'function'
        ? detectProxy(forceRefresh ? { force: true } : undefined)
        : null;
      if (sys?.proxyUrl) rawCandidates.push(sys.proxyUrl);
    } catch {}
    if (env && typeof env === 'object') {
      for (const k of PROXY_ENV_KEYS) {
        if (env[k]) rawCandidates.push(env[k]);
      }
    }
  }
  const seen = new Set();
  const endpoints = [];
  for (const raw of rawCandidates) {
    for (const ep of parseProxyEndpointSpecs(raw)) {
      const key = `${ep.host}:${ep.port}`;
      if (!seen.has(key)) {
        seen.add(key);
        endpoints.push(ep);
      }
    }
  }
  return endpoints;
}

/**
 * 判断被外部代理注入（如 Antigravity 父进程 `--import` 代理 hook 或 `NODE_USE_ENV_PROXY`）
 * 接管的出站 Socket 对端 `(remoteAddress, remotePort)` 是否精确匹配当前已配置的本机/显式代理端点。
 *
 * 安全性前提：调用 `attemptOnce` 前 `validateFetchUrl` 与 `resolveSafeAddresses` 已对目标 URL
 * 及每一跳重定向完成公网域名/IP 校验；此处仅放行精确命中「已配置代理 Host + Port」的代理跳板连接，
 * 任何其他本机端口（如 3120/3000/6379）或未配置内网 IP 仍会被 SSRF 锁立即阻断。
 */
export function isTrustedProxyPeer(remoteAddress, remotePort, opts = {}) {
  const peerIp = normalizePeerIpForMatch(remoteAddress);
  const peerPort = Number(remotePort);
  if (!peerIp || !Number.isInteger(peerPort) || peerPort < 1 || peerPort > 65535) {
    return false;
  }
  const matchesEndpoints = (endpoints) => {
    for (const ep of endpoints) {
      if (ep.port !== peerPort) continue;
      if (isLoopbackHostOrIp(ep.host) && isLoopbackHostOrIp(peerIp)) return true;
      if (ep.host === peerIp) return true;
    }
    return false;
  };
  if (matchesEndpoints(collectConfiguredProxyEndpoints({ ...opts, forceRefresh: false }))) {
    return true;
  }
  if (!Array.isArray(opts.proxyUrls) && Date.now() - lastForcedProxyDetectAt >= 2000) {
    lastForcedProxyDetectAt = Date.now();
    if (matchesEndpoints(collectConfiguredProxyEndpoints({ ...opts, forceRefresh: true }))) {
      return true;
    }
  }
  return false;
}

/**
 * 用**一个**已校验的地址发起一次尝试，保留原始 Host/SNI（禁止重新解析 DNS），
 * 并在 Socket 建连瞬间二次校验对端 `remoteAddress`，构成「预解析校验 + Lookup 固定 + Socket 对端核验」三重防 SSRF 锁。
 * 返回 `{ok:true,result}` 或 `{ok:false,error,retryable}`；retryable 只标记网络层失败
 * （连接失败/超时/正文中断），大小与图片签名等策略性拒绝不重试。
 */
function attemptOnce(url, address, limit, binary, headerBudgetMs, totalBudgetMs = headerBudgetMs, attemptOpts = {}) {
  return new Promise((resolve) => {
    const attemptStartedAt = Date.now();
    const forceRawDirectSocket = attemptOpts?.forceRawDirectSocket === true;
    let hijackedByProxy = false;
    let settled = false;
    let req;
    let response;
    let rawSocket = null;
    let timer = null;
    const armTimer = (ms) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const error = new Error(`请求超时：${url.hostname}`);
        fail(error, true);
        req?.destroy(error);
        response?.destroy();
        try { rawSocket?.destroy(error); } catch {}
      }, Math.max(500, ms));
    };
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(outcome);
    };
    const fail = (error, retryable) => settle({ ok: false, error, retryable: retryable === true, hijackedByProxy });
    const done = (result) => settle({ ok: true, result: { ...result, pinnedIp: address } });
    armTimer(headerBudgetMs);
    const mod = url.protocol === 'https:' ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const targetPort = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    const servername = url.protocol === 'https:' && !net.isIP(hostname) ? hostname : undefined;
    let pinnedLookup;
    try {
      pinnedLookup = createPinnedLookup(address);
    } catch (pinErr) {
      fail(pinErr, false);
      return;
    }
    const onResponse = attachSafeResponseHandler({
      limit,
      binary,
      attemptStartedAt,
      totalBudgetMs,
      armTimer,
      setResponse: (res) => { response = res; },
      getRequest: () => req,
      fail,
      done,
      isSettled: () => settled,
    });
    try {
      const baseHeaders = buildSafeRequestHeaders(url, binary);
      const reqOpts = {
        hostname: address,
        port: targetPort,
        path: url.pathname + url.search,
        method: 'GET',
        headers: forceRawDirectSocket ? { ...baseHeaders, connection: 'close' } : baseHeaders,
        servername,
        rejectUnauthorized: url.protocol === 'https:',
        timeout: headerBudgetMs,
      };
      if (forceRawDirectSocket) {
        reqOpts.createConnection = () => {
          rawSocket = url.protocol === 'https:'
            ? tls.connect({
              host: address,
              port: targetPort,
              lookup: pinnedLookup,
              servername,
              rejectUnauthorized: true,
            })
            : net.connect({
              host: address,
              port: targetPort,
              lookup: pinnedLookup,
            });
          rawSocket.on('error', (err) => fail(err, true));
          return rawSocket;
        };
      } else {
        reqOpts.lookup = pinnedLookup;
        reqOpts.agent = false;
      }
      req = mod.request(reqOpts, onResponse);
      req.on('socket', (sock) => {
        const verifyPeer = () => {
          const peer = String(sock?.remoteAddress || sock?._parent?.remoteAddress || '').trim();
          const peerPort = Number(sock?.remotePort || sock?._parent?.remotePort || 0);
          if (peer && isPrivateIp(peer)) {
            if (!forceRawDirectSocket && isTrustedProxyPeer(peer, peerPort, attemptOpts?.proxyPeerOpts)) {
              hijackedByProxy = true;
              return;
            }
            const ssrfErr = new Error(`SSRF Socket 对端地址拦截：检测到非公网连接目标 ${peer}`);
            fail(ssrfErr, false);
            try { sock.destroy(ssrfErr); } catch {}
            try { req?.destroy(ssrfErr); } catch {}
          }
        };
        if (sock.remoteAddress || sock?._parent?.remoteAddress) verifyPeer();
        sock.once('connect', verifyPeer);
        sock.once('secureConnect', verifyPeer);
      });
      req.on('timeout', () => {
        const error = new Error(`请求超时：${url.hostname}`);
        fail(error, true);
        req.destroy(error);
        response?.destroy();
      });
      req.on('error', (error) => fail(error, true));
      req.end();
    } catch (error) {
      fail(error, true);
      req?.destroy();
    }
  });
}

/**
 * 在直连全部公网地址失败后（目标已通过 SSRF 校验且非内网/回环），通过系统 HTTP 代理补试一次。
 */
async function attemptViaSystemProxy(url, proxyUrl, limit, binary, headerBudgetMs, totalBudgetMs = headerBudgetMs) {
  let proxyParsed;
  try {
    proxyParsed = new URL(proxyUrl);
  } catch (err) {
    return { ok: false, error: err, retryable: false };
  }

  const attemptStartedAt = Date.now();
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const targetPort = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  let tunnelSocket = null;
  if (url.protocol === 'https:') {
    try {
      tunnelSocket = await openProxyTunnel({
        proxyUrl,
        targetHost: hostname,
        targetPort,
        timeoutMs: headerBudgetMs,
      });
    } catch (err) {
      return { ok: false, error: err, retryable: true };
    }
  }

  return new Promise((resolve) => {
    let settled = false;
    let req;
    let response;
    let tlsSocket = null;
    let timer = null;
    const armTimer = (ms) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const error = new Error(`代理请求超时：${url.hostname}`);
        fail(error, true);
        req?.destroy(error);
        response?.destroy();
        try { tlsSocket?.destroy(); } catch {}
        try { tunnelSocket?.destroy(); } catch {}
      }, Math.max(500, ms));
    };
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { tlsSocket?.destroy(); } catch {}
      try { tunnelSocket?.destroy(); } catch {}
      resolve(outcome);
    };
    const fail = (error, retryable) => settle({ ok: false, error, retryable: retryable === true });
    const done = (result) => settle({ ok: true, result });
    armTimer(Math.max(1000, totalBudgetMs - (Date.now() - attemptStartedAt)));

    const onResponse = attachSafeResponseHandler({
      limit,
      binary,
      attemptStartedAt,
      totalBudgetMs,
      armTimer,
      setResponse: (res) => { response = res; },
      getRequest: () => req,
      fail,
      done,
      isSettled: () => settled,
    });

    try {
      const headers = { ...buildSafeRequestHeaders(url, binary), connection: 'close' };
      if (url.protocol === 'https:') {
        tlsSocket = tls.connect({
          socket: tunnelSocket,
          host: hostname,
          servername: !net.isIP(hostname) ? hostname : undefined,
          rejectUnauthorized: true,
        });
        tlsSocket.on('error', (error) => fail(error, true));
        req = https.request({
          host: hostname,
          port: targetPort,
          path: url.pathname + url.search,
          method: 'GET',
          headers,
          createConnection: () => tlsSocket,
        }, onResponse);
      } else {
        if (proxyParsed.username || proxyParsed.password) {
          const auth = Buffer.from(
            `${decodeURIComponent(proxyParsed.username || '')}:${decodeURIComponent(proxyParsed.password || '')}`,
            'utf8',
          ).toString('base64');
          headers['proxy-authorization'] = `Basic ${auth}`;
        }
        const proxyMod = proxyParsed.protocol === 'https:' ? https : http;
        req = proxyMod.request({
          host: proxyParsed.hostname.replace(/^\[|\]$/g, ''),
          port: Number(proxyParsed.port) || (proxyParsed.protocol === 'https:' ? 443 : 80),
          path: url.toString(),
          method: 'GET',
          headers,
          agent: false,
        }, onResponse);
      }
      req.on('error', (error) => fail(error, true));
      req.end();
    } catch (error) {
      fail(error, true);
      try { req?.destroy(); } catch {}
      try { tlsSocket?.destroy(); } catch {}
      try { tunnelSocket?.destroy(); } catch {}
    }
  });
}

/**
 * 依次尝试已校验的地址（IPv4 优先，见 orderAddresses）。
 *
 * 单地址时沿用原来的「整个 20 秒总预算」，多地址时才启用单次尝试预算与失败切换：
 * 这样「只有一个地址、对方慢慢滴流」仍然会等满总时限（由总 deadline 兜底），
 * 而「第一个地址是坏的 IPv6」不会再白等 20 秒。
 * 所有直连地址均因网络层失败时，若系统代理开启且目标不在直连名单内，自动走系统代理补试一次。
 */
async function requestOnce(url, addresses, limit, binary = false, reqOpts = {}) {
  const list = (Array.isArray(addresses) ? addresses : [addresses]).filter(Boolean);
  if (!list.length) throw new Error(`没有可用地址：${url.hostname}`);
  const deadline = Date.now() + REQUEST_TIMEOUT_MS;
  let lastError = null;
  const attempts = Math.min(list.length, MAX_ADDRESS_ATTEMPTS);
  for (let i = 0; i < attempts; i += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 250) break;
    const headerBudget = list.length === 1
      ? remaining
      : Math.min(ATTEMPT_TIMEOUT_MS, remaining);
    let outcome = await attemptOnce(url, list[i], limit, binary, headerBudget, remaining, reqOpts);
    if (outcome.ok) return outcome.result;
    const errMsg = String(outcome.error?.message || '');
    const hijackedToDeadLocalProxy = outcome.retryable && (
      outcome.hijackedByProxy
      || isLoopbackHostOrIp(outcome.error?.address || '')
      || /(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT).*(?:127\.0\.0\.1|::1|localhost)/i.test(errMsg)
    );
    if (hijackedToDeadLocalProxy && !reqOpts?.forceRawDirectSocket) {
      const rawRemaining = deadline - Date.now();
      if (rawRemaining > 250) {
        const rawBudget = list.length === 1 ? rawRemaining : Math.min(ATTEMPT_TIMEOUT_MS, rawRemaining);
        outcome = await attemptOnce(url, list[i], limit, binary, rawBudget, rawRemaining, {
          ...reqOpts,
          forceRawDirectSocket: true,
        });
        if (outcome.ok) return outcome.result;
      }
    }
    lastError = outcome.error;
    if (!outcome.retryable) throw outcome.error;
    if (i < attempts - 1) {
      // 换地址重试：只换连接目标，Host/SNI/路径全部不变（同一个站点）。
      continue;
    }
  }
  const proxyInfo = detectSystemProxy();
  if (proxyInfo?.proxyUrl && !shouldBypassProxy(url, proxyInfo.noProxy)) {
    const proxyBudget = Math.max(ATTEMPT_TIMEOUT_MS, Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now() + ATTEMPT_TIMEOUT_MS));
    const proxyOutcome = await attemptViaSystemProxy(url, proxyInfo.proxyUrl, limit, binary, proxyBudget, proxyBudget);
    if (proxyOutcome.ok) return proxyOutcome.result;
    if (!proxyOutcome.retryable) throw proxyOutcome.error;
  }
  if (lastError && attempts > 1) {
    lastError.message = `${lastError.message}（已尝试 ${attempts} 个地址）`;
  }
  throw lastError ?? new Error(`请求失败：${url.hostname}`);
}

export async function safeFetch(urlString, maxChars = 50000, opts = {}) {
  validateLimit(maxChars, 'maxChars');
  const MAX_REDIRECTS = 5;
  let { url, addresses } = await validateFetchUrl(urlString, opts);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestOnce(url, addresses, maxChars);
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      ({ url, addresses } = await validateFetchUrl(next, opts));
      continue;
    }
    const body = result.body || '';
    return {
      url: url.toString(),
      statusCode: result.statusCode,
      pinnedIp: result.pinnedIp || addresses[0] || '',
      truncated: result.truncated,
      body,
    };
  }
  throw new Error('重定向次数过多，已停止');
}

/** 仅接受 DSH 支持的四种图片格式：PNG/JPEG/GIF/WebP。 */
export function looksLikeImageBuffer(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return true;
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true;
  return false;
}

/** 抓取媒体字节并返回 Buffer（带 SSRF 防护；默认严格校验为图片，传入 requireImage: false 可抓取音视频流）。 */
export async function safeFetchBuffer(urlString, maxBytes = 8 * 1024 * 1024, opts = {}) {
  validateLimit(maxBytes, 'maxBytes');
  const MAX_REDIRECTS = 5;
  let { url, addresses } = await validateFetchUrl(urlString, opts);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestOnce(url, addresses, maxBytes, true);
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      ({ url, addresses } = await validateFetchUrl(next, opts));
      continue;
    }
    if (result.statusCode < 200 || result.statusCode >= 300) {
      throw new Error(`${opts.requireImage === false ? '媒体抓取失败' : '图片抓取失败'}：HTTP ${result.statusCode}`);
    }
    if (opts.requireImage !== false && !looksLikeImageBuffer(result.buffer)) {
      throw new Error(`抓取内容不是有效图片（PNG/JPEG/GIF/WebP）`);
    }
    return { url: url.toString(), statusCode: result.statusCode, pinnedIp: result.pinnedIp || addresses[0] || '', buffer: result.buffer };
  }
  throw new Error('重定向次数过多，已停止');
}
