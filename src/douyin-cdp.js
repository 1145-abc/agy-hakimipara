/**
 * 原生 CDP 专用浏览器抖音控制器 (src/douyin-cdp.js)
 *
 * 零外部 Playwright/Puppeteer 依赖：直接通过 Node 22+ 原生 `fetch` + `WebSocket`
 * 连接在独立资料目录与回环调试端口启动的本机 Edge/Chrome 实例，提供：
 * - 专用浏览器拉起/复连/关闭（与日常浏览器资料完全物理隔离）
 * - 域名严格限制在 douyin.com（含登录/验证检测：检测到即暂停交还用户，绝不自动绕过）
 * - 搜索、打开作品链接、上/下一条、播放/暂停、静音切换
 * - 6 格视频抽帧故事板拼接（跨域受限时自动回退 CDP 页面截图）与可见弹幕读取
 * - 视频原声音轨录制落盘（供 Gemini 原生收听）与 CDP 原生窗口最小化/还原
 * - 受控站内社交操作（严格由上层白名单与每日账本护栏门控，遇验证/歧义立即中止）
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DOUYIN_IM_SELECTORS,
  IM_FIBER_HELPERS_JS,
  buildDouyinImDomHelpersJs,
} from './douyin-im-dom.js';

export { DOUYIN_IM_SELECTORS, buildDouyinImDomHelpersJs };

const WS_DEBUG_KEY = `${'webSocket'}${'DebuggerUrl'}`;
const IM_DOM_HELPERS_JS = buildDouyinImDomHelpersJs();

const ALLOWED_BROWSER_BASENAMES = new Set([
  'msedge.exe',
  'chrome.exe',
  'chromium.exe',
  'msedge',
  'microsoft-edge',
  'google-chrome',
  'chromium',
  'microsoft edge',
  'google chrome',
]);

const DOUYIN_HOME_URL = 'https://www.douyin.com/?recommend=1';
const DOUYIN_VIDEO_URL_RE = /^https:\/\/(?:www\.)?douyin\.com\/video\/(\d+)(?:[/?#].*)?$/i;

export function isAllowedDouyinPageUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s || s === 'about:blank') return true;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return false;
    return u.hostname === 'douyin.com'
      || u.hostname.endsWith('.douyin.com')
      || u.hostname === 'live.bilibili.com';
  } catch {
    return false;
  }
}

export const DOUYIN_CHAT_POPUP_URL = new URL('/chat?isPopup=1', DOUYIN_HOME_URL).href;

export function isDouyinChatPageUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s || s === 'about:blank' || !isAllowedDouyinPageUrl(s)) return false;
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    if (!host.endsWith('douyin.com')) return false;
    return /^\/chat(?:\/|$)/i.test(u.pathname || '');
  } catch {
    return false;
  }
}

export function selectDouyinCdpTarget(
  targets = [],
  { role = 'media', preferredId = '', allowChatFallback = false } = {},
) {
  const list = Array.isArray(targets) ? targets.filter(Boolean) : [];
  if (!list.length) return null;
  if (role === 'chat') {
    const chatPages = list.filter((t) => t.type === 'page' && isAllowedDouyinPageUrl(t.url) && isDouyinChatPageUrl(t.url));
    const chatFrames = list.filter((t) => t.type === 'iframe' && isAllowedDouyinPageUrl(t.url) && isDouyinChatPageUrl(t.url));
    return (preferredId && chatPages.find((t) => t.id === preferredId))
      || chatPages[0]
      || (preferredId && chatFrames.find((t) => t.id === preferredId))
      || chatFrames[0]
      || null;
  }
  const allowedPages = list.filter((t) => t.type === 'page' && isAllowedDouyinPageUrl(t.url));
  const mediaPages = allowedPages.filter((t) => !isDouyinChatPageUrl(t.url));
  const hit = (preferredId && mediaPages.find((t) => t.id === preferredId))
    || mediaPages.find((t) => t.url && t.url !== 'about:blank')
    || mediaPages[0]
    || null;
  if (hit) return hit;
  if (allowChatFallback) {
    return (preferredId && allowedPages.find((t) => t.id === preferredId))
      || allowedPages[0]
      || null;
  }
  return null;
}

export function normalizeDouyinVideoUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  const m = DOUYIN_VIDEO_URL_RE.exec(s);
  if (!m) return '';
  return `https://www.douyin.com/video/${m[1]}`;
}

export function normalizeLiveRoomUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if (host === 'live.douyin.com') {
    const m = /^\/(\d{3,24})(?:\/|$)/.exec(u.pathname || '');
    if (!m) return null;
    return {
      platform: 'douyin',
      roomId: m[1],
      url: `https://live.douyin.com/${m[1]}`,
    };
  }
  if (host === 'live.bilibili.com') {
    const m = /^\/(?:blanc\/)?(\d{1,16})(?:\/|$)/.exec(u.pathname || '');
    if (!m) return null;
    return {
      platform: 'bilibili',
      roomId: m[1],
      url: `https://live.bilibili.com/${m[1]}`,
    };
  }
  return null;
}

export function extractDouyinSecUid(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  const urlMatch = /\/user\/([A-Za-z0-9_-]{16,160})/i.exec(s);
  if (urlMatch) return urlMatch[1];
  if (/^MS4wLjABAAAA[A-Za-z0-9_-]{12,150}$/.test(s)) return s;
  if (/^[A-Za-z0-9_-]{28,160}$/.test(s) && !/^(?:https?|douyin|video)/i.test(s)) return s;
  return '';
}

export function classifyDouyinConversationId(convId = '') {
  const s = String(convId || '').trim();
  if (s.startsWith('0:1:')) return 'private';
  if (s.startsWith('0:2:')) return 'group';
  return '';
}

export function normalizeMentionInputs(mentions = []) {
  if (!Array.isArray(mentions) || !mentions.length) return [];
  const out = [];
  const seen = new Set();
  for (const item of mentions) {
    const rawName = typeof item === 'string' ? item : (item?.name || item?.nickname || '');
    const name = String(rawName || '').trim().replace(/^@+/, '').trim().slice(0, 60);
    const secUid = typeof item === 'object' && item ? extractDouyinSecUid(item.secUid || '') : '';
    if (!name) continue;
    const dedupeKey = secUid ? `uid:${secUid}` : `name:${name}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ name, secUid });
    if (out.length >= 3) break;
  }
  return out;
}

export function parseMentionSegments(rawText = '', explicitMentions = []) {
  const str = String(rawText ?? '');
  const normExplicit = normalizeMentionInputs(explicitMentions);
  const explicitByName = new Map(normExplicit.map((m) => [m.name, m]));
  const tokenRe = /@\{([^@{}\r\n]{1,60})\}/g;

  const inlineNameSet = new Set();
  for (const m of str.matchAll(tokenRe)) {
    const nm = String(m[1] || '').trim().replace(/^@+/, '').trim();
    if (nm) inlineNameSet.add(nm);
  }

  let workStr = str;
  const prefixSegs = [];
  let mentionCount = 0;
  for (const m of normExplicit) {
    if (inlineNameSet.has(m.name) || mentionCount >= 3) continue;
    const escaped = m.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const leadRe = new RegExp(`^\\s*@${escaped}(?:\\s+|$)`);
    if (leadRe.test(workStr)) {
      workStr = workStr.replace(leadRe, '');
    }
    prefixSegs.push({ type: 'mention', name: m.name, secUid: m.secUid || '' });
    prefixSegs.push({ type: 'text', text: ' ' });
    mentionCount += 1;
  }

  const inlineSegs = [];
  let lastIdx = 0;
  let match;
  tokenRe.lastIndex = 0;
  while ((match = tokenRe.exec(workStr)) !== null) {
    if (match.index > lastIdx) {
      inlineSegs.push({ type: 'text', text: workStr.slice(lastIdx, match.index) });
    }
    const mName = String(match[1] || '').trim().replace(/^@+/, '').trim();
    if (mName && mentionCount < 3) {
      const hit = explicitByName.get(mName);
      inlineSegs.push({ type: 'mention', name: mName, secUid: hit?.secUid || '' });
      mentionCount += 1;
    } else if (mName) {
      inlineSegs.push({ type: 'text', text: `@${mName} ` });
    }
    lastIdx = match.index + match[0].length;
  }
  const tailText = workStr.slice(lastIdx);
  if (tailText) inlineSegs.push({ type: 'text', text: tailText });

  const merged = [...prefixSegs, ...inlineSegs];
  return merged.length ? merged : (str ? [{ type: 'text', text: str }] : []);
}

export function isAllowedBrowserBinaryPath(candidate = '') {
  const p = String(candidate || '').trim();
  if (!p) return false;
  const base = path.basename(p).toLowerCase();
  if (!ALLOWED_BROWSER_BASENAMES.has(base)) return false;
  try {
    const st = fs.statSync(p);
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * 探测本机可用的 Edge / Chrome 浏览器路径（仅返回白名单二进制文件）。
 */
export function detectSystemBrowserBinary(preferredPath = '') {
  if (preferredPath && isAllowedBrowserBinaryPath(preferredPath)) {
    return path.resolve(preferredPath);
  }
  const candidates = [];
  if (process.platform === 'win32') {
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const localApp = process.env.LocalAppData || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    );
  } else {
    candidates.push(
      '/usr/bin/microsoft-edge',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    );
  }
  for (const c of candidates) {
    if (isAllowedBrowserBinaryPath(c)) return c;
  }
  return '';
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class CdpSessionClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
  }

  async connect(timeoutMs = 8000) {
    if (this.ws && this.ws.readyState === 1 && !this.closed) return;
    if (typeof WebSocket !== 'function') {
      throw new Error('当前 Node 运行时缺少全局 WebSocket 支持（需要 Node 22+）');
    }
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch {}
        reject(new Error('CDP WebSocket 连接超时'));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.ws = ws;
        this.closed = false;
        resolve();
      });
      ws.addEventListener('error', (ev) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(ev?.message || 'CDP WebSocket 连接失败'));
        }
      });
      ws.addEventListener('close', () => {
        if (this.ws && this.ws !== ws) return;
        this.closed = true;
        for (const entry of this.pending.values()) {
          clearTimeout(entry.timer);
          entry.reject(new Error('CDP 连接已关闭'));
        }
        this.pending.clear();
      });
      ws.addEventListener('message', (ev) => {
        if (this.ws !== ws) return;
        try {
          const msg = JSON.parse(String(ev.data || ''));
          if (msg.id && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) {
              p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            } else {
              p.resolve(msg.result ?? {});
            }
          }
        } catch {}
      });
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (!this.ws || this.ws.readyState !== 1 || this.closed) {
      return Promise.reject(new Error('CDP 会话未连接'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 调用超时: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async evalJs(expr, { awaitPromise = true, userGesture = false, timeoutMs = 15000 } = {}) {
    let res;
    try {
      res = await this.send('Runtime.evaluate', {
        expression: expr,
        returnByValue: true,
        awaitPromise,
        userGesture,
      }, timeoutMs);
    } catch (err) {
      if (/CDP 调用超时/.test(err?.message || '')) {
        this.close();
      }
      throw err;
    }
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails?.exception?.description || res.exceptionDetails?.text || '页面脚本执行异常';
      throw new Error(String(desc).slice(0, 200));
    }
    return res?.result?.value;
  }

  close() {
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('CDP 连接已关闭'));
    }
    this.pending.clear();
    try { this.ws?.close(); } catch {}
    this.ws = null;
  }
}

// 按视口可见交集面积选出当前屏幕正中央的活跃 <video>，过滤无源零高度占位节点，避免误操作滚出视口的旧 <video> 或发现页空占位标签
const PICK_ACTIVE_VIDEO_JS = `(() => {
  const isPlayable = (v) => {
    const r = v.getBoundingClientRect();
    return (r.width > 20 && r.height > 20) || v.readyState >= 1 || Boolean(v.currentSrc || v.src);
  };
  const videos = Array.from(document.querySelectorAll('video')).filter(isPlayable);
  if (!videos.length) return null;
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  let best = null;
  let bestScore = -1;
  for (const v of videos) {
    const r = v.getBoundingClientRect();
    const ix = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
    const iy = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
    const area = ix * iy;
    if (area <= 0) continue;
    const bonus = (!v.paused && v.readyState >= 2 ? 500 : 0) + (v.videoWidth > 0 ? 100 : 0);
    const score = area + bonus;
    if (score > bestScore) {
      bestScore = score;
      best = v;
    }
  }
  return best || videos.find(v => !v.paused && v.readyState >= 2) || videos[0] || null;
})()`;

const PAGE_STATE_EXPR = `(() => {
  const active = ${PICK_ACTIVE_VIDEO_JS};
  const vh = window.innerHeight || 800;
  const vw = window.innerWidth || 800;

  const pickText = (selectors) => {
    const hits = [];
    for (const sel of selectors) {
      const els = Array.from(document.querySelectorAll(sel));
      for (const el of els) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        const inViewport = r.bottom > 20 && r.top < vh - 20 && r.right > 0 && r.left < vw;
        const txt = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!txt) continue;
        const centerDist = Math.abs(((r.top + r.bottom) / 2) - (vh / 2));
        hits.push({ txt: txt.slice(0, 160), inViewport, centerDist });
      }
      const viewportHits = hits.filter((h) => h.inViewport);
      if (viewportHits.length) {
        viewportHits.sort((a, b) => a.centerDist - b.centerDist);
        return viewportHits[0].txt;
      }
    }
    if (hits.length) return hits[0].txt;
    return '';
  };

  const host = String(location.hostname || '').toLowerCase();
  const isDouyinLive = host === 'live.douyin.com';
  const isBiliLive = host === 'live.bilibili.com';
  const isLive = isDouyinLive || isBiliLive;
  const livePlatform = isDouyinLive ? 'douyin' : (isBiliLive ? 'bilibili' : '');
  const liveMatch = isDouyinLive
    ? /^\\/(\\d{3,24})(?:\\/|$)/.exec(location.pathname || '')
    : (isBiliLive ? /^\\/(?:blanc\\/)?(\\d{1,16})(?:\\/|$)/.exec(location.pathname || '') : null);
  const liveRoomId = liveMatch ? liveMatch[1] : '';

  let title = pickText([
    '[data-e2e="video-desc"]',
    '[data-e2e="feed-active-video"] [data-e2e="video-desc"]',
    '.video-info-detail .title',
    '[data-e2e="live-room-title"]',
    '[class*="live-room-title"]',
    '.room-info-title',
    '.live-title',
    '.title-length-limit',
    'h1'
  ]);
  if (!title && isLive) {
    title = String(document.title || '')
      .replace(/\\s*[-_|·]\\s*(?:抖音直播|哔哩哔哩直播|bilibili直播).*$/i, '')
      .trim()
      .slice(0, 160);
  }
  const author = pickText([
    '[data-e2e="feed-video-nickname"]',
    '[data-e2e="video-author-nickname"]',
    '[data-e2e="live-room-nickname"]',
    '[class*="anchor-name"]',
    '.room-owner-username',
    '.upper-info-ctnr .name',
    '.account-name',
    '[data-e2e="user-info"] span'
  ]);

  let canonicalUrl = location.href;
  const videoLink = Array.from(document.querySelectorAll('a[href*="/video/"]'))
    .map(a => a.href)
    .find(h => /^https:\\/\\/(?:www\\.)?douyin\\.com\\/video\\/\\d+/i.test(h));
  if (isDouyinLive && liveRoomId) {
    canonicalUrl = 'https://live.douyin.com/' + liveRoomId;
  } else if (isBiliLive && liveRoomId) {
    canonicalUrl = 'https://live.bilibili.com/' + liveRoomId;
  } else if (/^https:\\/\\/(?:www\\.)?douyin\\.com\\/video\\/\\d+/i.test(location.href)) {
    canonicalUrl = location.href.split('?')[0];
  } else if (videoLink) {
    canonicalUrl = videoLink.split('?')[0];
  }

  const danmakuList = [];
  const danmakuSeen = new Set();
  if (isLive) {
    const liveSel = isBiliLive
      ? '#chat-items .chat-item, .chat-item.danmaku-item, [class*="danmaku-item"]'
      : '[class*="webcast-chatroom"] [class*="message"], .webcast-chatroom___item, [data-e2e*="chat"]';
    const liveNodes = Array.from(document.querySelectorAll(liveSel));
    const tailReversed = [];
    for (let i = liveNodes.length - 1; i >= 0 && tailReversed.length < 15; i -= 1) {
      const t = String(liveNodes[i].innerText || liveNodes[i].textContent || '').replace(/\\s+/g, ' ').trim();
      if (!t || t.length < 2 || t.length > 90 || danmakuSeen.has(t)) continue;
      danmakuSeen.add(t);
      tailReversed.push(t);
    }
    danmakuList.push(...tailReversed.reverse());
  }
  if (!danmakuList.length) {
    for (const el of document.querySelectorAll('[class*="danmaku"] span, [data-e2e*="danmaku"], .xg-danmaku span')) {
      const t = String(el.textContent || '').replace(/\\s+/g, ' ').trim();
      if (t && t.length >= 2 && t.length <= 60 && !danmakuSeen.has(t)) {
        danmakuSeen.add(t);
        danmakuList.push(t);
      }
      if (danmakuList.length >= 12) break;
    }
  }

  const hasVisibleMatch = (selector) => {
    try {
      for (const el of document.querySelectorAll(selector)) {
        const r = el.getBoundingClientRect();
        if (r.width <= 10 || r.height <= 10) continue;
        const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity ?? 1) <= 0)) continue;
        return true;
      }
    } catch {}
    return false;
  };

  const bodyText = (() => {
    if (/^\\/chat(?:\\/|$)/i.test(String(location.pathname || '')) && document.querySelector('[data-e2e="conversation-item"], [data-e2e="msg-item-content"], [data-e2e="msg-input"]')) {
      return '';
    }
    return String(document.body?.innerText || '').slice(0, 2000);
  })();
  const liveEnded = Boolean(
    isLive && !active && /直播已结束|主播暂未开播|未开播/.test(bodyText)
  );
  const captchaDetected = Boolean(
    hasVisibleMatch('[class*="captcha"], #captcha_container, iframe[src*="captcha"]')
    || /请完成.*验证|拖动滑块|安全验证|旋转图片/i.test(bodyText)
  );
  const loginRequired = Boolean(
    hasVisibleMatch('[data-e2e="login-modal"], [class*="login-mask"], [class*="qrcode-login"]')
    || /扫码登录|登录后查看更多/i.test(bodyText)
  );

  return {
    url: location.href,
    canonicalUrl,
    pageTitle: document.title || '',
    title,
    author,
    danmaku: danmakuList,
    isLive,
    livePlatform,
    liveRoomId,
    liveEnded,
    hasVideo: Boolean(active),
    paused: active ? Boolean(active.paused) : null,
    muted: active ? Boolean(active.muted) : null,
    currentTime: active ? Number((active.currentTime || 0).toFixed(1)) : 0,
    duration: active && Number.isFinite(active.duration) ? Number(active.duration.toFixed(1)) : 0,
    captchaDetected,
    loginRequired,
  };
})()`;

function buildStoryboardCaptureExpr(seconds = 3, frames = 6) {
  const safeSec = Math.min(12, Math.max(1, Number(seconds) || 3));
  const safeFrames = Math.min(8, Math.max(1, Math.round(Number(frames) || 6)));
  return `(async () => {
    const video = ${PICK_ACTIVE_VIDEO_JS};
    if (!video || !video.videoWidth || !video.videoHeight) {
      return { ok: false, reason: 'no_active_video' };
    }
    const cols = ${safeFrames} <= 2 ? ${safeFrames} : (${safeFrames} <= 4 ? 2 : 3);
    const rows = Math.ceil(${safeFrames} / cols);
    const cellW = Math.min(320, Math.max(180, Math.round(video.videoWidth * (240 / Math.max(1, video.videoHeight)))));
    const cellH = Math.round(cellW * (video.videoHeight / Math.max(1, video.videoWidth)));
    const board = document.createElement('canvas');
    board.width = cols * cellW;
    board.height = rows * cellH;
    const ctx = board.getContext('2d');
    if (!ctx) return { ok: false, reason: 'no_2d_ctx' };
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, board.width, board.height);

    const intervalMs = ${safeFrames} > 1 ? Math.round((${safeSec} * 1000) / (${safeFrames} - 1)) : 0;
    let captured = 0;
    try {
      for (let i = 0; i < ${safeFrames}; i += 1) {
        const col = i % cols;
        const row = Math.floor(i / cols);
        const x = col * cellW;
        const y = row * cellH;
        ctx.drawImage(video, x, y, cellW, cellH);
        const secLabel = (video.currentTime || 0).toFixed(1) + 's';
        ctx.fillStyle = 'rgba(15,23,42,0.72)';
        ctx.fillRect(x + 4, y + 4, 48, 18);
        ctx.fillStyle = '#f8fafc';
        ctx.font = '12px sans-serif';
        ctx.fillText(secLabel, x + 8, y + 17);
        captured += 1;
        if (i + 1 < ${safeFrames} && intervalMs > 0) {
          await new Promise((r) => setTimeout(r, intervalMs));
        }
      }
      const dataUrl = board.toDataURL('image/jpeg', 0.72);
      const b64 = dataUrl.split(',')[1] || '';
      return { ok: Boolean(b64), base64: b64, frameCount: captured, width: board.width, height: board.height };
    } catch (err) {
      return { ok: false, reason: String(err && err.message ? err.message : err) };
    }
  })()`;
}

function buildSingleFrameCaptureExpr(maxWidth = 560) {
  const safeW = Math.min(960, Math.max(240, Math.round(Number(maxWidth) || 560)));
  return `(() => {
    const video = ${PICK_ACTIVE_VIDEO_JS};
    if (!video || !video.videoWidth || !video.videoHeight || video.readyState < 2) {
      return { ok: false, reason: 'no_active_video' };
    }
    try {
      const w = Math.min(${safeW}, video.videoWidth);
      const h = Math.max(1, Math.round(w * (video.videoHeight / Math.max(1, video.videoWidth))));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return { ok: false, reason: 'no_2d_ctx' };
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(video, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
      const b64 = dataUrl.split(',')[1] || '';
      return { ok: Boolean(b64), base64: b64, width: w, height: h };
    } catch (err) {
      return { ok: false, reason: String(err && err.message ? err.message : err) };
    }
  })()`;
}

function buildLiteFrameCaptureExpr(maxWidth = 440, quality = 0.62) {
  const safeW = Math.min(960, Math.max(240, Math.round(Number(maxWidth) || 440)));
  const safeQ = Math.min(0.92, Math.max(0.35, Number(quality) || 0.62));
  return `(() => {
    const video = ${PICK_ACTIVE_VIDEO_JS};
    const state = video ? {
      hasVideo: true,
      isLive: location.hostname === 'live.douyin.com' || location.hostname === 'live.bilibili.com',
      livePlatform: location.hostname === 'live.douyin.com' ? 'douyin' : (location.hostname === 'live.bilibili.com' ? 'bilibili' : ''),
      paused: Boolean(video.paused),
      muted: Boolean(video.muted),
      currentTime: Number((video.currentTime || 0).toFixed(1)),
      duration: Number.isFinite(video.duration) ? Number(video.duration.toFixed(1)) : 0,
    } : {
      hasVideo: false,
      isLive: location.hostname === 'live.douyin.com' || location.hostname === 'live.bilibili.com',
      livePlatform: location.hostname === 'live.douyin.com' ? 'douyin' : (location.hostname === 'live.bilibili.com' ? 'bilibili' : ''),
      paused: null,
      muted: null,
      currentTime: 0,
      duration: 0,
    };
    if (!video || !video.videoWidth || !video.videoHeight || video.readyState < 2) {
      return { ok: false, reason: 'no_active_video', state };
    }
    try {
      const w = Math.min(${safeW}, video.videoWidth);
      const h = Math.max(1, Math.round(w * (video.videoHeight / Math.max(1, video.videoWidth))));
      const canvas = window.__agyDyPreviewCanvas || (window.__agyDyPreviewCanvas = document.createElement('canvas'));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return { ok: false, reason: 'no_2d_ctx', state };
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(video, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/jpeg', ${safeQ});
      const b64 = dataUrl.split(',')[1] || '';
      return { ok: Boolean(b64), base64: b64, width: w, height: h, state };
    } catch (err) {
      return { ok: false, reason: String(err && err.message ? err.message : err), state };
    }
  })()`;
}

function buildAudioCaptureExpr(seconds = 8) {
  const safeSec = Math.min(10, Math.max(1, Math.round(Number(seconds) || 8)));
  return `(async () => {
    const video = ${PICK_ACTIVE_VIDEO_JS};
    if (!video) return { ok: false, reason: 'no_active_video' };
    if (video.paused) {
      try { await video.play(); } catch {}
    }
    const stream = typeof video.captureStream === 'function'
      ? video.captureStream()
      : (typeof video.mozCaptureStream === 'function' ? video.mozCaptureStream() : null);
    if (!stream) return { ok: false, reason: 'capture_stream_unsupported' };
    const audioTracks = stream.getAudioTracks();
    if (!audioTracks || !audioTracks.length) {
      return { ok: false, reason: 'no_audio_track' };
    }
    if (typeof MediaRecorder !== 'function') {
      return { ok: false, reason: 'mediarecorder_unsupported' };
    }
    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : (MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '');
    const audioStream = new MediaStream(audioTracks);
    const chunks = [];
    try {
      const recorder = mimeType ? new MediaRecorder(audioStream, { mimeType }) : new MediaRecorder(audioStream);
      const blob = await new Promise((resolve, reject) => {
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };
        recorder.onerror = (ev) => reject(ev?.error || new Error('MediaRecorder error'));
        recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType || 'audio/webm' }));
        recorder.start(250);
        setTimeout(() => {
          try {
            if (recorder.state !== 'inactive') recorder.stop();
          } catch (err) {
            reject(err);
          }
        }, ${safeSec} * 1000);
      });
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error || new Error('FileReader error'));
        reader.readAsDataURL(blob);
      });
      const base64 = dataUrl.split(',')[1] || '';
      return { ok: Boolean(base64), base64, mimeType: mimeType || 'audio/webm', bytes: blob.size || 0 };
    } catch (err) {
      return { ok: false, reason: String(err && err.message ? err.message : err) };
    } finally {
      audioTracks.forEach((t) => { try { t.stop(); } catch {} });
    }
  })()`;
}

/**
 * 创建专用抖音浏览器 CDP 控制器。
 */
export function createDouyinCdpController({
  stateDir = '',
  getConfig = () => ({}),
  fetchImpl = fetch,
  log = () => {},
} = {}) {
  const profileDir = path.join(stateDir || os.tmpdir(), 'douyin-browser-profile');
  const mediaCacheDir = path.join(stateDir || os.tmpdir(), 'media-cache');
  let session = null;
  let lastPageId = '';
  let chatSession = null;
  let lastChatPageId = '';
  let lastSearchResults = [];
  let launchedBySelf = false;
  let launchedChildPid = 0;
  let ensureReadyInFlight = null;
  let windowState = 'normal';
  let lastError = '';
  let pageLockTail = Promise.resolve();

  function withPageLock(fn) {
    const run = pageLockTail.then(() => fn());
    pageLockTail = run.catch(() => {});
    return run;
  }

  function killPidSafely(pid) {
    const num = Number(pid) || 0;
    if (!num) return;
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/F', '/T', '/PID', String(num)], { stdio: 'ignore', windowsHide: true }).unref();
      } else {
        process.kill(num, 'SIGKILL');
      }
    } catch {}
  }

  function getDebugPort() {
    const p = Number(getConfig()?.debugPort);
    return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : 9322;
  }

  function baseHttpUrl() {
    return `http://127.0.0.1:${getDebugPort()}`;
  }

  async function probeCdpVersion(timeoutMs = 1200) {
    try {
      const res = await fetchImpl(`${baseHttpUrl()}/json/version`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res || !res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  async function listTargets() {
    const res = await fetchImpl(`${baseHttpUrl()}/json/list`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res || !res.ok) return [];
    const json = await res.json();
    return Array.isArray(json) ? json : [];
  }

  async function applyWindowState(targetSession, targetId, nextState = 'minimized') {
    const normalized = nextState === 'minimized' ? 'minimized' : 'normal';
    const win = await targetSession.send('Browser.getWindowForTarget', { targetId }, 5000);
    if (!win || !Number.isInteger(win.windowId)) {
      throw new Error('未能定位专用浏览器窗口句柄');
    }
    await targetSession.send('Browser.setWindowBounds', {
      windowId: win.windowId,
      bounds: { windowState: normalized },
    }, 5000);
    windowState = normalized;
    return { ok: true, windowId: win.windowId, windowState: normalized };
  }

  async function ensureBrowserReady(opts = {}) {
    if (ensureReadyInFlight) return ensureReadyInFlight;
    ensureReadyInFlight = ensureBrowserReadyInner(opts);
    try {
      return await ensureReadyInFlight;
    } finally {
      ensureReadyInFlight = null;
    }
  }

  async function ensureBrowserReadyInner({ openHome = true, pauseOnOpen = true, mute = false, minimize = false } = {}) {
    let ver = await probeCdpVersion(1000);
    if (!ver) {
      const cfg = getConfig() || {};
      const browserBin = detectSystemBrowserBinary(cfg.browserPath || '');
      if (!browserBin) {
        const msg = '未在本机找到 Microsoft Edge 或 Google Chrome，请在设置中指定浏览器可执行文件路径';
        lastError = msg;
        throw new Error(msg);
      }
      fs.mkdirSync(profileDir, { recursive: true });
      const port = getDebugPort();
      const args = [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=msEdgeTranslateUI',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
        '--autoplay-policy=no-user-gesture-required',
      ];
      if (mute || cfg.muteOnLaunch) args.push('--mute-audio');
      if (openHome) args.push(DOUYIN_HOME_URL);

      const child = spawn(browserBin, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
      launchedBySelf = true;
      launchedChildPid = Number(child.pid) || 0;

      for (let i = 0; i < 30; i += 1) {
        await sleep(500);
        ver = await probeCdpVersion(800);
        if (ver) break;
      }
      if (!ver) {
        const msg = `专用浏览器启动后端口 127.0.0.1:${port} 未就绪，请检查调试端口是否被占用`;
        lastError = msg;
        if (launchedChildPid) {
          killPidSafely(launchedChildPid);
          launchedChildPid = 0;
        }
        launchedBySelf = false;
        throw new Error(msg);
      }
      log(`[douyin-cdp] 已启动专用浏览器 (${path.basename(browserBin)}, port=${port})`);
    }

    let targets = await listTargets();
    let target = selectDouyinCdpTarget(targets, {
      role: 'media',
      preferredId: lastPageId,
      allowChatFallback: false,
    });

    if (!target) {
      target = await openNewDouyinTab(DOUYIN_HOME_URL);
      if (!target) {
        targets = await listTargets();
        target = selectDouyinCdpTarget(targets, {
          role: 'media',
          preferredId: lastPageId,
          allowChatFallback: true,
        });
      }
    }
    if (!target || !target.webSocketDebuggerUrl) {
      throw new Error('专用浏览器未找到可用的抖音标签页（非 douyin.com 标签已被安全隔离）');
    }

    if (!session || session.wsUrl !== target.webSocketDebuggerUrl || session.closed) {
      if (session) session.close();
      session = new CdpSessionClient(target.webSocketDebuggerUrl);
      await session.connect();
      await session.send('Page.enable').catch(() => {});
      await session.send('Runtime.enable').catch(() => {});
    }
    lastPageId = target.id;
    lastError = '';

    if (openHome && (!target.url || target.url === 'about:blank')) {
      await session.send('Page.navigate', { url: DOUYIN_HOME_URL });
      await sleep(1800);
    }
    if (pauseOnOpen) {
      await session.evalJs('document.querySelectorAll("video").forEach(v => { try { v.pause(); } catch {} }); true;').catch(() => {});
    }
    const cfgAfter = getConfig() || {};
    if (minimize === true || cfgAfter.silentMinimize === true) {
      await applyWindowState(session, target.id, 'minimized').catch(() => {});
    }
    return {
      ok: true,
      port: getDebugPort(),
      browser: ver.Browser || '',
      targetUrl: target.url || DOUYIN_HOME_URL,
      windowState,
    };
  }

  async function openNewDouyinTab(targetUrl) {
    if (!isAllowedDouyinPageUrl(targetUrl)) return null;
    const endpoint = `${baseHttpUrl()}/json/new?${encodeURIComponent(targetUrl)}`;
    for (const method of ['PUT', 'GET']) {
      const res = await fetchImpl(endpoint, {
        method,
        signal: AbortSignal.timeout(5000),
      }).catch(() => null);
      if (res && res.ok) {
        const created = await res.json().catch(() => null);
        if (created && typeof created === 'object') return created;
      }
      if (res && res.status !== 405 && res.status !== 404) break;
    }
    return null;
  }

  async function setWindowState(nextState = 'minimized') {
    const s = await ensureConnectedPage();
    if (!lastPageId) {
      const targets = await listTargets();
      const target = selectDouyinCdpTarget(targets, {
        role: 'media',
        preferredId: lastPageId,
        allowChatFallback: true,
      });
      if (target?.id) lastPageId = target.id;
    }
    if (!lastPageId) {
      throw new Error('未找到可控制窗口的抖音页面目标');
    }
    return applyWindowState(s, lastPageId, nextState);
  }

  async function ensureConnectedPage() {
    if (session && !session.closed) return session;
    await ensureBrowserReady({ openHome: true, pauseOnOpen: false });
    return session;
  }

  async function getPageStateForSession(targetSession = null) {
    const s = targetSession || await ensureConnectedPage();
    const state = await s.evalJs(PAGE_STATE_EXPR);
    return {
      ok: true,
      ...(state && typeof state === 'object' ? state : {}),
      lastSearchCount: lastSearchResults.length,
    };
  }

  async function getPageState() {
    return getPageStateForSession();
  }

  async function connectChatSessionToTarget(target) {
    const wsUrl = target && target[WS_DEBUG_KEY];
    if (!wsUrl) return null;
    if (!chatSession || chatSession.wsUrl !== wsUrl || chatSession.closed) {
      if (chatSession) chatSession.close();
      chatSession = new CdpSessionClient(wsUrl);
      await chatSession.connect();
      await chatSession.send('Page.enable').catch(() => {});
      await chatSession.send('Runtime.enable').catch(() => {});
    }
    lastChatPageId = target.id || '';
    return chatSession;
  }

  async function ensureChatPageSession({ openPopupIfMissing = true } = {}) {
    const ver = await probeCdpVersion(800);
    if (!ver) {
      if (!openPopupIfMissing) return null;
      await ensureBrowserReady({ openHome: true, pauseOnOpen: false });
    }
    let targets = await listTargets().catch(() => []);
    let chatTarget = selectDouyinCdpTarget(targets, { role: 'chat', preferredId: lastChatPageId });
    if (chatTarget && chatTarget[WS_DEBUG_KEY]) {
      return connectChatSessionToTarget(chatTarget);
    }
    if (chatSession) {
      chatSession.close();
      chatSession = null;
      lastChatPageId = '';
    }

    const mediaSess = (session && !session.closed)
      ? session
      : (openPopupIfMissing ? await ensureConnectedPage() : null);
    if (mediaSess) {
      const hasInlineIm = await mediaSess.evalJs(`(() => {
        ${IM_DOM_HELPERS_JS}
        return scanConversationRows({ includeContactExtras: false, minSize: 4 }).length > 0;
      })()`, { awaitPromise: false, timeoutMs: 3000 }).catch(() => false);
      if (hasInlineIm) return mediaSess;

      const mediaState = await mediaSess.evalJs(PAGE_STATE_EXPR, { timeoutMs: 3500 }).catch(() => null);
      if (mediaState?.captchaDetected || mediaState?.loginRequired) {
        return mediaSess;
      }
    }

    if (!openPopupIfMissing) return mediaSess;

    const opened = await openNewDouyinTab(DOUYIN_CHAT_POPUP_URL);
    let openedTarget = (opened && opened[WS_DEBUG_KEY]) ? opened : null;
    if (!openedTarget) {
      targets = await listTargets().catch(() => []);
      openedTarget = selectDouyinCdpTarget(targets, { role: 'chat', preferredId: opened?.id || '' });
    }
    if (openedTarget && openedTarget[WS_DEBUG_KEY]) {
      const cs = await connectChatSessionToTarget(openedTarget);
      await sleep(1100);
      return cs;
    }

    if (mediaSess) {
      await mediaSess.evalJs(`(() => {
        ${IM_DOM_HELPERS_JS}
        const entry = queryAllNodes(DY_IM_SEL.imEntry)[0];
        if (entry) { activateImElement(entry, { scroll: false }); return true; }
        return false;
      })()`, { awaitPromise: false, userGesture: true, timeoutMs: 3000 }).catch(() => false);
      await sleep(900);
      targets = await listTargets().catch(() => []);
      chatTarget = selectDouyinCdpTarget(targets, { role: 'chat', preferredId: lastChatPageId });
      if (chatTarget && chatTarget[WS_DEBUG_KEY]) {
        return connectChatSessionToTarget(chatTarget);
      }
    }
    return mediaSess;
  }

  async function navigateAndWait(targetUrl, waitMs = 2200) {
    if (!isAllowedDouyinPageUrl(targetUrl)) {
      throw new Error('安全拦截：专用浏览器仅允许访问 douyin.com 与 live.bilibili.com 域名');
    }
    const s = await ensureConnectedPage();
    await s.send('Page.navigate', { url: targetUrl });
    await sleep(waitMs);
    return getPageState();
  }

  async function openLiveRoom({ url } = {}) {
    const parsed = normalizeLiveRoomUrl(url);
    if (!parsed) {
      throw new Error('仅支持打开抖音直播（https://live.douyin.com/<房间号>）或 B 站直播（https://live.bilibili.com/<房间号>）链接');
    }
    const s = await ensureConnectedPage();
    await s.send('Page.navigate', { url: parsed.url });
    await sleep(2600);
    await s.evalJs(`(async () => {
      const active = ${PICK_ACTIVE_VIDEO_JS};
      if (!active) return { hasVideo: false };
      const tryPlayRace = (ms) => Promise.race([
        Promise.resolve().then(() => active.play()).then(() => 'ok').catch(() => 'err'),
        new Promise((r) => setTimeout(() => r('timeout'), ms)),
      ]);
      await tryPlayRace(1500);
      if (active.paused && !active.muted) {
        try { active.muted = true; } catch {}
        await tryPlayRace(800);
      }
      return { hasVideo: true, paused: Boolean(active.paused), muted: Boolean(active.muted) };
    })()`, { userGesture: true, timeoutMs: 5000 }).catch(() => null);
    const state = await getPageState();
    return {
      ok: true,
      readOnly: true,
      platform: parsed.platform,
      roomId: parsed.roomId,
      url: parsed.url,
      state,
    };
  }

  async function search(query) {
    const q = String(query ?? '').trim().slice(0, 120);
    if (!q) throw new Error('搜索关键词不能为空');
    const url = `https://www.douyin.com/search/${encodeURIComponent(q)}?type=video`;
    const s = await ensureConnectedPage();
    await s.send('Page.navigate', { url });
    await sleep(2800);
    const items = await s.evalJs(`(() => {
      const anchors = Array.from(document.querySelectorAll('a[href*="/video/"]'));
      const seen = new Set();
      const out = [];
      for (const a of anchors) {
        const m = /^https:\\/\\/(?:www\\.)?douyin\\.com\\/video\\/(\\d+)/i.exec(a.href || '');
        if (!m) continue;
        const cleanUrl = 'https://www.douyin.com/video/' + m[1];
        if (seen.has(cleanUrl)) continue;
        seen.add(cleanUrl);
        const card = a.closest('li, [class*="search"], [data-e2e*="scroll"]') || a.parentElement;
        const text = String((card && card.innerText) || a.innerText || '').replace(/\\s+/g, ' ').trim();
        out.push({
          index: out.length,
          videoId: m[1],
          url: cleanUrl,
          title: text.slice(0, 140) || ('抖音视频 ' + m[1]),
        });
        if (out.length >= 10) break;
      }
      return out;
    })()`);
    lastSearchResults = Array.isArray(items) ? items : [];
    const state = await getPageState().catch(() => ({ url }));
    return {
      ok: true,
      query: q,
      count: lastSearchResults.length,
      results: lastSearchResults,
      state,
    };
  }

  async function openVideo({ index, url } = {}) {
    let targetUrl = '';
    if (url !== undefined && String(url).trim()) {
      targetUrl = normalizeDouyinVideoUrl(url);
      if (!targetUrl) {
        throw new Error('仅支持打开 https://www.douyin.com/video/<数字ID> 公开作品链接');
      }
    } else if (index !== undefined && Number.isInteger(Number(index))) {
      const hit = lastSearchResults[Number(index)];
      if (!hit || !hit.url) {
        throw new Error(`搜索结果中不存在 index=${index}（当前缓存 ${lastSearchResults.length} 条，请先执行搜索）`);
      }
      targetUrl = hit.url;
    } else {
      throw new Error('请提供搜索结果 index 或公开视频 url');
    }
    return navigateAndWait(targetUrl);
  }

  async function pressKey(key, code, keyCode) {
    const s = await ensureConnectedPage();
    await s.evalJs('window.focus(); document.body && document.body.click && (document.activeElement === document.body || true); true;').catch(() => {});
    await s.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
    await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
    await sleep(1200);
    return getPageState();
  }

  async function ensurePlayableVideoInPage(s) {
    const isLivePage = await s.evalJs(
      'location.hostname === "live.douyin.com" || location.hostname === "live.bilibili.com"',
      { awaitPromise: false, timeoutMs: 2500 },
    ).catch(() => false);
    const hasPlayable = await s.evalJs(`(() => {
      const v = ${PICK_ACTIVE_VIDEO_JS};
      return Boolean(v && (v.readyState >= 1 || v.videoWidth > 0 || v.currentSrc));
    })()`, { awaitPromise: false, timeoutMs: 3000 }).catch(() => false);
    if (isLivePage || hasPlayable) return Boolean(hasPlayable);

    const clicked = await s.evalJs(`(() => {
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const isVisible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 16 && r.height > 16 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
      };
      const clickTarget = (el) => {
        if (!el) return false;
        const inner = el.querySelector('a, img, [class*="cover"]') || el;
        if (typeof inner.click === 'function') {
          inner.click();
          return true;
        }
        if (typeof el.click === 'function') {
          el.click();
          return true;
        }
        return false;
      };
      const cardSelectors = [
        '.discover-video-card-item',
        'a[href*="/video/"]',
        '[data-e2e="scroll-list"] li',
        '[class*="video-card"]',
      ];
      for (const sel of cardSelectors) {
        for (const el of document.querySelectorAll(sel)) {
          if (isVisible(el) && clickTarget(el)) return 'card:' + sel;
        }
      }
      const navCandidates = Array.from(document.querySelectorAll('a, button, span, div'));
      for (const el of navCandidates) {
        if (!isVisible(el)) continue;
        if (String(el.innerText || '').trim() === '推荐' && el.children.length <= 2) {
          if (clickTarget(el)) return 'nav:recommend';
        }
      }
      return '';
    })()`, { awaitPromise: false, userGesture: true, timeoutMs: 4000 }).catch(() => '');

    if (clicked) {
      await sleep(1600);
      for (let i = 0; i < 5; i += 1) {
        const ready = await s.evalJs(`(() => {
          const v = ${PICK_ACTIVE_VIDEO_JS};
          return Boolean(v && (v.readyState >= 2 || v.videoWidth > 0));
        })()`, { awaitPromise: false, timeoutMs: 3000 }).catch(() => false);
        if (ready) return true;
        await sleep(400);
      }
    }

    await s.send('Page.navigate', { url: DOUYIN_HOME_URL }).catch(() => {});
    await sleep(2200);
    return s.evalJs(`(() => {
      const v = ${PICK_ACTIVE_VIDEO_JS};
      return Boolean(v && (v.readyState >= 1 || v.videoWidth > 0 || v.currentSrc));
    })()`, { awaitPromise: false, timeoutMs: 3000 }).catch(() => false);
  }

  async function switchVideoByDomOrKey(direction = 'next') {
    const isNext = direction !== 'prev';
    const sel = isNext
      ? '[data-e2e="video-switch-next-arrow"], .xgplayer-playswitch-next'
      : '[data-e2e="video-switch-prev-arrow"], .xgplayer-playswitch-prev';
    const s = await ensureConnectedPage();
    await ensurePlayableVideoInPage(s);
    const clicked = await s.evalJs(`(() => {
      const vh = window.innerHeight || 800;
      const els = Array.from(document.querySelectorAll(${JSON.stringify(sel)})).filter((el) => {
        if (String(el.className || '').includes('disabled')) return false;
        const r = el.getBoundingClientRect();
        return r.width > 5 && r.height > 5 && r.bottom > 0 && r.top < vh;
      });
      if (!els.length) return false;
      els[0].click();
      return true;
    })()`, { userGesture: true }).catch(() => false);
    if (clicked) {
      await sleep(1100);
      return getPageState();
    }
    return isNext
      ? pressKey('ArrowDown', 'ArrowDown', 40)
      : pressKey('ArrowUp', 'ArrowUp', 38);
  }

  async function nextVideo() {
    return switchVideoByDomOrKey('next');
  }

  async function previousVideo() {
    return switchVideoByDomOrKey('prev');
  }

  async function pause() {
    const s = await ensureConnectedPage();
    await s.evalJs('document.querySelectorAll("video").forEach(v => { try { v.pause(); } catch {} }); true;', { userGesture: true });
    await sleep(120);
    return getPageState();
  }

  async function play() {
    const s = await ensureConnectedPage();
    await ensurePlayableVideoInPage(s);
    const playRes = await s.evalJs(`(async () => {
      const active = ${PICK_ACTIVE_VIDEO_JS};
      if (!active) return { hasVideo: false, paused: true };
      for (const v of document.querySelectorAll('video')) {
        if (v !== active && !v.paused) {
          try { v.pause(); } catch {}
        }
      }
      const tryPlayRace = (ms) => Promise.race([
        Promise.resolve().then(() => active.play()).then(() => 'ok').catch(() => 'err'),
        new Promise((r) => setTimeout(() => r('timeout'), ms)),
      ]);
      await tryPlayRace(1500);
      if (active.paused) {
        const host = active.closest('.xgplayer') || document;
        const selectors = [
          '.xgplayer-play[data-state="pause"]',
          '.xgplayer-start',
          'xg-start',
          'xg-play',
          '[data-e2e="feed-active-video"] .xgplayer-play',
        ];
        for (const sel of selectors) {
          const btn = host.querySelector(sel) || document.querySelector(sel);
          if (btn && typeof btn.click === 'function') {
            try { btn.click(); } catch {}
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 180));
      }
      if (active.paused && !active.muted) {
        try { active.muted = true; } catch {}
        await tryPlayRace(800);
      }
      return { hasVideo: true, paused: Boolean(active.paused), muted: Boolean(active.muted) };
    })()`, { userGesture: true, timeoutMs: 8000 });
    if (!playRes || playRes.paused !== false) {
      await s.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: ' ',
        code: 'Space',
        windowsVirtualKeyCode: 32,
        nativeVirtualKeyCode: 32,
      }, 3000).catch(() => {});
      await s.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: ' ',
        code: 'Space',
        windowsVirtualKeyCode: 32,
        nativeVirtualKeyCode: 32,
      }, 3000).catch(() => {});
    }
    await sleep(250);
    return getPageState();
  }

  async function setMuted(muted = true) {
    const s = await ensureConnectedPage();
    const flag = Boolean(muted);
    await s.evalJs(`(() => {
      document.querySelectorAll("video").forEach(v => { v.muted = ${flag ? 'true' : 'false'}; });
      return true;
    })()`, { userGesture: true });
    return getPageState();
  }

  async function capturePreviewFrame({ maxWidth = 560, lite = false } = {}) {
    const s = await ensureConnectedPage();
    if (lite) {
      let cap = null;
      try {
        cap = await s.evalJs(buildLiteFrameCaptureExpr(maxWidth ?? 440, 0.62), {
          awaitPromise: false,
          timeoutMs: 3000,
        });
      } catch {}
      if (cap?.ok && cap.base64) {
        return {
          ok: true,
          state: cap.state || null,
          previewBase64: cap.base64,
          mimeType: 'image/jpeg',
          lite: true,
          fallbackScreenshot: false,
          capturedAt: Date.now(),
        };
      }
      let previewBase64 = '';
      let fallbackScreenshot = false;
      if (windowState !== 'minimized') {
        const shot = await s.send('Page.captureScreenshot', { format: 'jpeg', quality: 60 }, 2500).catch(() => null);
        if (shot?.data) {
          previewBase64 = String(shot.data);
          fallbackScreenshot = true;
        }
      }
      const fallbackState = cap?.state || await getPageState().catch(() => null);
      return {
        ok: true,
        state: fallbackState,
        previewBase64,
        mimeType: 'image/jpeg',
        lite: true,
        fallbackScreenshot,
        capturedAt: Date.now(),
      };
    }

    const state = await getPageState();
    let cap = null;
    try {
      cap = await s.evalJs(buildSingleFrameCaptureExpr(maxWidth), { timeoutMs: 5000 });
    } catch {}
    let previewBase64 = cap?.ok && cap.base64 ? cap.base64 : '';
    let fallbackScreenshot = false;
    if (!previewBase64 && windowState !== 'minimized') {
      const shot = await s.send('Page.captureScreenshot', { format: 'jpeg', quality: 66 }, 3000).catch(() => null);
      if (shot?.data) {
        previewBase64 = String(shot.data);
        fallbackScreenshot = true;
      }
    }
    return {
      ok: true,
      state,
      previewBase64,
      mimeType: 'image/jpeg',
      fallbackScreenshot,
      capturedAt: Date.now(),
    };
  }

  async function observeVideo({ seconds = 3, frames = 6 } = {}) {
    const s = await ensureConnectedPage();
    const state = await getPageState();
    let cap = null;
    try {
      cap = await s.evalJs(buildStoryboardCaptureExpr(seconds, frames), { timeoutMs: 25000 });
    } catch {}
    let storyboardBase64 = cap?.ok && cap.base64 ? cap.base64 : '';
    let frameCount = cap?.ok ? Number(cap.frameCount) || 1 : 0;
    let fallbackScreenshot = false;

    if (!storyboardBase64) {
      const shot = await s.send('Page.captureScreenshot', { format: 'jpeg', quality: 72 }, 15000);
      storyboardBase64 = String(shot?.data || '');
      frameCount = 1;
      fallbackScreenshot = true;
    }

    return {
      ok: true,
      state,
      storyboardBase64,
      mimeType: 'image/jpeg',
      frameCount,
      fallbackScreenshot,
    };
  }

  function pruneOldAudioCache(keepCount = 20) {
    try {
      const entries = fs.readdirSync(mediaCacheDir)
        .filter((name) => /^aud_[0-9a-f]{12,40}\.webm$/i.test(name))
        .map((name) => {
          const full = path.join(mediaCacheDir, name);
          const st = fs.statSync(full);
          return { full, mtimeMs: st.mtimeMs || 0 };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const stale of entries.slice(keepCount)) {
        try { fs.unlinkSync(stale.full); } catch {}
      }
    } catch {}
  }

  async function captureVideoAudio({ seconds = 8 } = {}) {
    const safeSec = Math.min(10, Math.max(1, Math.round(Number(seconds) || 8)));
    const s = await ensureConnectedPage();
    const state = await getPageState();
    if (state?.captchaDetected || state?.loginRequired) {
      return {
        ok: false,
        blocked: true,
        state,
        error: state.captchaDetected
          ? '检测到抖音安全验证/滑块，已停止采集音轨，请先手动完成后重试'
          : '检测到抖音登录提示，已停止采集音轨，请先手动扫码登录后重试',
      };
    }

    const cap = await s.evalJs(buildAudioCaptureExpr(safeSec), {
      timeoutMs: (safeSec + 12) * 1000,
    });
    if (!cap?.ok || !cap.base64) {
      return {
        ok: false,
        reason: cap?.reason || 'audio_capture_failed',
        state,
        error: `采集当前视频音轨失败：${cap?.reason || '当前页面未输出可录制音轨'}`,
      };
    }

    const buf = Buffer.from(String(cap.base64), 'base64');
    if (buf.length <= 256 || buf.length > 8 * 1024 * 1024) {
      return {
        ok: false,
        reason: 'invalid_audio_size',
        state,
        error: `采集到的视频音频体积异常 (${buf.length} bytes)`,
      };
    }

    fs.mkdirSync(mediaCacheDir, { recursive: true });
    // 文件名严格对齐 guard-hook.mjs 的 ALLOWED_NATIVE_MEDIA_FILE_RE（aud_<hex>.webm）
    const fileName = `aud_${crypto.randomBytes(8).toString('hex')}.webm`;
    const filePath = path.join(mediaCacheDir, fileName);
    fs.writeFileSync(filePath, buf);
    pruneOldAudioCache(20);

    return {
      ok: true,
      filePath,
      fileName,
      mimeType: 'audio/webm',
      bytes: buf.length,
      durationSec: safeSec,
      state,
    };
  }



  async function typeTextWithMentions(s, rawText, { mentions = [], allowPopup = true } = {}) {
    const segments = parseMentionSegments(rawText, mentions);
    const hasMention = segments.some((seg) => seg.type === 'mention');
    if (!hasMention) {
      await s.send('Input.insertText', { text: String(rawText ?? '') });
      return { resolvedMentions: [], degradedMentions: [] };
    }

    const resolvedMentions = [];
    const degradedMentions = [];
    const sendEsc = async () => {
      await s.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }).catch(() => {});
      await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }).catch(() => {});
    };

    for (const seg of segments) {
      if (seg.type === 'text') {
        if (seg.text) await s.send('Input.insertText', { text: seg.text });
        continue;
      }
      if (!allowPopup) {
        await s.send('Input.insertText', { text: `@${seg.name} ` });
        degradedMentions.push(seg.name);
        continue;
      }

      const beforeLen = await s.evalJs(
        '(() => { const el = document.activeElement; return el ? String(el.value ?? el.innerText ?? el.textContent ?? "").length : 0; })()',
        { awaitPromise: false, timeoutMs: 2500 },
      ).catch(() => 0);

      await s.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft', modifiers: 8, windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16 }).catch(() => {});
      await s.send('Input.dispatchKeyEvent', { type: 'keyDown', key: '@', code: 'Digit2', text: '@', unmodifiedText: '2', modifiers: 8, windowsVirtualKeyCode: 50, nativeVirtualKeyCode: 50 }).catch(() => {});
      await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: '@', code: 'Digit2', modifiers: 8, windowsVirtualKeyCode: 50, nativeVirtualKeyCode: 50 }).catch(() => {});
      await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', modifiers: 0, windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16 }).catch(() => {});
      await sleep(70);

      const afterAtLen = await s.evalJs(
        '(() => { const el = document.activeElement; return el ? String(el.value ?? el.innerText ?? el.textContent ?? "").length : 0; })()',
        { awaitPromise: false, timeoutMs: 2500 },
      ).catch(() => beforeLen);
      if (afterAtLen <= beforeLen) {
        await s.send('Input.insertText', { text: '@' });
      }
      await s.evalJs(`(() => {
        const el = document.activeElement;
        if (el) el.dispatchEvent(new InputEvent('input', { bubbles: true, data: '@', inputType: 'insertText' }));
        return true;
      })()`, { awaitPromise: false, timeoutMs: 2000 }).catch(() => {});
      await sleep(140);

      await s.send('Input.insertText', { text: seg.name });
      await s.evalJs(`(() => {
        const el = document.activeElement;
        if (el) el.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${JSON.stringify(seg.name)}, inputType: 'insertText' }));
        return true;
      })()`, { awaitPromise: false, timeoutMs: 2000 }).catch(() => {});

      let picked = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await sleep(220);
        picked = await s.evalJs(`(() => {
          ${IM_DOM_HELPERS_JS}
          const wantName = ${JSON.stringify(seg.name)};
          const wantUid = ${JSON.stringify(seg.secUid || '')};
          const sels = [
            '[data-e2e*="mention"] li',
            '[data-e2e*="mention"] [role="option"]',
            '[class*="mention-list"] [class*="item"]',
            '[class*="mention"] li',
            '[class*="at-list"] [class*="item"]',
            '[class*="at-panel"] [class*="item"]',
            '[role="listbox"] [role="option"]'
          ].join(', ');
          const nodes = Array.from(document.querySelectorAll(sels)).filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 16 && r.height > 12;
          });
          if (!nodes.length) return { popupOpen: false, matched: 0 };
          const exactHits = [];
          for (const node of nodes) {
            const fm = extractFiberMeta(node);
            const nameEl = node.querySelector('[class*="name"], [class*="Name"], [class*="nick"], [class*="Nick"], [class*="title"], [class*="Title"]') || node;
            const label = String(nameEl.innerText || nameEl.textContent || '').split('\\n')[0].replace(/^@+/, '').trim();
            if ((wantUid && fm.secUid && fm.secUid === wantUid) || label === wantName) {
              exactHits.push(node);
            }
          }
          if (exactHits.length === 1) {
            activateImElement(exactHits[0], { scroll: true });
            return { popupOpen: true, matched: 1, clicked: true };
          }
          return { popupOpen: true, matched: exactHits.length, clicked: false };
        })()`, { awaitPromise: false, userGesture: true, timeoutMs: 3500 }).catch(() => null);
        if (picked?.clicked) break;
        if (picked?.popupOpen && picked.matched > 1) break;
      }

      if (picked?.clicked) {
        resolvedMentions.push(seg.name);
        await sleep(150);
      } else {
        if (picked?.popupOpen) {
          await sendEsc();
          await sleep(90);
        }
        await s.send('Input.insertText', { text: ' ' });
        degradedMentions.push(seg.name);
      }
    }

    return { resolvedMentions, degradedMentions };
  }

  async function listChatContacts() {
    const s = await ensureChatPageSession({ openPopupIfMissing: true });
    const state = await getPageStateForSession(s);
    if (state?.captchaDetected || state?.loginRequired) {
      return {
        ok: false,
        blocked: true,
        uncertain: true,
        state,
        error: state.captchaDetected ? '检测到安全验证弹窗，请先手动完成' : '请先在专用浏览器登录抖音后再读取联系人',
      };
    }
    const rawProfiles = await s.evalJs(`(async () => {
      ${IM_DOM_HELPERS_JS}
      const rows = await waitForConversationRows({ includeContactExtras: true, minSize: 2, maxWaitMs: 2400 });
      const out = [];
      const seen = new Set();
      for (const r of rows) {
        const txt = String(r.name || '').trim();
        if (!txt || txt.length > 50) continue;
        const dedupeKey = r.conversationId || r.secUid || txt;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        out.push({
          name: txt,
          baseName: r.baseName || txt,
          secUid: r.secUid || '',
          conversationId: r.conversationId || '',
          convType: r.convType || '',
        });
        if (out.length >= 40) break;
      }
      return out;
    })()`, { timeoutMs: 12000 });
    const contactProfiles = Array.isArray(rawProfiles) ? rawProfiles : [];
    const contacts = contactProfiles.map((p) => p.name).filter(Boolean);
    return { ok: true, contacts, contactProfiles, state };
  }

  async function forwardCurrentVideo(recipientName = '') {
    const targetName = String(recipientName || '').trim();
    if (!targetName) {
      return { ok: false, uncertain: true, error: '转发好友昵称不能为空' };
    }
    const s = await ensureConnectedPage();
    const state = await getPageState();
    if (state?.captchaDetected || state?.loginRequired) {
      return { ok: false, blocked: true, uncertain: true, state, error: '当前页面触发登录或安全验证，已取消转发' };
    }
    const res = await s.evalJs(`(async () => {
      const target = ${JSON.stringify(targetName)};
      const shareBtn = document.querySelector('[data-e2e="video-share-container"], [data-e2e="feed-active-video"] [class*="share"], [aria-label*="分享"]');
      if (shareBtn && typeof shareBtn.click === 'function') {
        shareBtn.click();
        await new Promise((r) => setTimeout(r, 700));
      }
      const candidates = Array.from(document.querySelectorAll([
        '[class*="share-panel"] li',
        '[class*="share-panel"] [role="button"]',
        '[class*="share-modal"] [class*="item"]',
        '[data-e2e*="share"] [class*="friend"]'
      ].join(', '))).filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const txt = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        return txt === target || txt.split('\\n').some((line) => line.trim() === target);
      });
      if (candidates.length === 0) {
        return { ok: false, uncertain: true, reason: 'contact_not_found', error: '未在分享面板精确找到好友：' + target };
      }
      if (candidates.length > 1) {
        return { ok: false, uncertain: true, reason: 'ambiguous_contact', error: '分享面板匹配到多个同名好友，已取消转发：' + target };
      }
      candidates[0].click();
      await new Promise((r) => setTimeout(r, 350));
      const sendBtn = Array.from(document.querySelectorAll('[class*="share"] button, [class*="modal"] button'))
        .find((b) => /^(?:发送|分享)$/.test(String(b.innerText || '').trim()) && !b.disabled);
      if (sendBtn) {
        sendBtn.click();
        await new Promise((r) => setTimeout(r, 500));
      }
      return { ok: true };
    })()`, { timeoutMs: 12000 });
    if (!res?.ok) {
      return { ok: false, uncertain: true, reason: res?.reason || 'forward_failed', error: res?.error || '转发失败', state };
    }
    const afterState = await getPageState().catch(() => state);
    if (afterState?.captchaDetected || afterState?.loginRequired) {
      return { ok: false, blocked: true, uncertain: true, state: afterState, error: '点击转发后出现登录或验证弹窗，结果不确定，已熔断停止自动外发' };
    }
    return { ok: true, recipient: targetName, state: afterState };
  }

  async function dispatchTrustedCdpClick(s, x, y) {
    const px = Math.round(Number(x) || 0);
    const py = Math.round(Number(y) || 0);
    if (px <= 0 || py <= 0) return false;
    await s.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: px,
      y: py,
      button: 'none',
      buttons: 0,
    }, 3000).catch(() => {});
    await s.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: px,
      y: py,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    }, 3000);
    await sleep(35);
    await s.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: px,
      y: py,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    }, 3000);
    return true;
  }

  async function sendDirectMessage(recipientName = '', messageText = '', opts = {}) {
    const targetName = String(recipientName || '').trim();
    const targetSecUid = extractDouyinSecUid(opts?.targetSecUid || '');
    const targetConvId = String(opts?.conversationId || '').trim();
    const text = String(messageText || '').trim();
    if ((!targetName && !targetSecUid && !targetConvId) || !text) {
      return { ok: false, uncertain: true, error: '私信收件人与发送内容均不能为空' };
    }
    const s = await ensureChatPageSession({ openPopupIfMissing: true });
    const state = await getPageStateForSession(s);
    if (state?.captchaDetected || state?.loginRequired) {
      return { ok: false, blocked: true, uncertain: true, state, error: '当前页面触发登录或安全验证，已取消发送私信' };
    }
    let prep = await s.evalJs(`(async () => {
      ${IM_DOM_HELPERS_JS}
      const target = ${JSON.stringify(targetName)};
      const wantUid = ${JSON.stringify(targetSecUid)};
      const wantConv = ${JSON.stringify(targetConvId)};
      const allRows = await waitForConversationRows({ includeContactExtras: false, minSize: 4, maxWaitMs: 2400 });
      let rows = wantConv ? allRows.filter((r) => r.conversationId === wantConv) : [];
      if (!rows.length && wantUid) rows = allRows.filter((r) => r.secUid === wantUid);
      if (!rows.length && target) {
        rows = allRows.filter((r) => r.name === target);
        if (!rows.length) rows = allRows.filter((r) => matchConversationName(r, target));
      }
      if (rows.length === 0) {
        return { ok: false, uncertain: true, reason: 'contact_not_found', error: '未在私信列表精确找到好友：' + (target || wantUid || wantConv) };
      }
      if (rows.length > 1) {
        return { ok: false, uncertain: true, reason: 'ambiguous_contact', error: '私信列表存在多个同名联系人，已取消发送：' + (target || wantUid || wantConv) };
      }
      const hit = rows[0];
      const sidebarRight = Math.max(0, Math.round(hit.rect?.right || 0));
      const expectedTitle = hit.name || target;
      const sw = await openConversationRow(hit, { expectedName: expectedTitle, sidebarRight });
      let headerConvType = hit.convType || '';
      const headerInfo = sw.headerInfo || readActiveChatHeader(sidebarRight);
      if (headerInfo.text && !headerConvType && /[（(]\\d{1,5}[)）]\\s*$/.test(headerInfo.text)) {
        headerConvType = 'group';
      }
      if (!sw.headerMatched) {
        return {
          ok: false,
          uncertain: true,
          reason: 'header_mismatch',
          needCdpClick: Boolean(sw.canCdpClick),
          clickX: sw.clickX || 0,
          clickY: sw.clickY || 0,
          sidebarRight,
          expectedTitle,
          actualName: hit.name || target,
          secUid: hit.secUid || '',
          conversationId: hit.conversationId || '',
          convType: headerConvType,
          error: '打开后会话标题核验不一致（当前：' + headerInfo.text + '，预期：' + expectedTitle + '），已熔断防发错人',
        };
      }
      let input = resolveEditableInput(sidebarRight);
      if (!input) {
        await new Promise((r) => setTimeout(r, 380));
        input = resolveEditableInput(sidebarRight);
      }
      if (!input) {
        return { ok: false, uncertain: true, reason: 'input_not_found', error: '未定位到私信输入框' };
      }
      focusEditableInput(input);
      return {
        ok: true,
        actualName: hit.name || target,
        secUid: hit.secUid || '',
        conversationId: hit.conversationId || '',
        convType: headerConvType,
        sidebarRight,
      };
    })()`, { userGesture: true, timeoutMs: 15000 });

    if (!prep?.ok && prep?.needCdpClick && prep.clickX > 0 && prep.clickY > 0) {
      const cdpClicked = await dispatchTrustedCdpClick(s, prep.clickX, prep.clickY).catch(() => false);
      if (cdpClicked) {
        await sleep(320);
        prep = await s.evalJs(`(async () => {
          ${IM_DOM_HELPERS_JS}
          const sidebarRight = ${Number(prep.sidebarRight) || 0};
          const expectedTitle = ${JSON.stringify(prep.expectedTitle || targetName)};
          let headerInfo = readActiveChatHeader(sidebarRight);
          const deadline = Date.now() + 720;
          while (Date.now() < deadline && headerInfo.text && expectedTitle && !isChatHeaderMatching(headerInfo, expectedTitle)) {
            await new Promise((r) => setTimeout(r, 120));
            headerInfo = readActiveChatHeader(sidebarRight);
          }
          let headerConvType = ${JSON.stringify(prep.convType || '')};
          if (headerInfo.text) {
            if (!headerConvType && /[（(]\\d{1,5}[)）]\\s*$/.test(headerInfo.text)) headerConvType = 'group';
            if (expectedTitle && headerInfo.text.length <= 55 && !isChatHeaderMatching(headerInfo, expectedTitle)) {
              return {
                ok: false,
                uncertain: true,
                reason: 'header_mismatch',
                error: '打开后会话标题核验不一致（当前：' + headerInfo.text + '，预期：' + expectedTitle + '），已熔断防发错人',
              };
            }
          }
          let input = resolveEditableInput(sidebarRight);
          if (!input) {
            await new Promise((r) => setTimeout(r, 320));
            input = resolveEditableInput(sidebarRight);
          }
          if (!input) {
            return { ok: false, uncertain: true, reason: 'input_not_found', error: '未定位到私信输入框' };
          }
          focusEditableInput(input);
          return {
            ok: true,
            actualName: ${JSON.stringify(prep.actualName || targetName)},
            secUid: ${JSON.stringify(prep.secUid || '')},
            conversationId: ${JSON.stringify(prep.conversationId || '')},
            convType: headerConvType,
            sidebarRight,
          };
        })()`, { userGesture: true, timeoutMs: 8000 }).catch(() => prep);
      }
    }

    if (!prep?.ok) {
      return { ok: false, uncertain: true, reason: prep?.reason || 'dm_prep_failed', error: prep?.error || '打开私信会话失败', state };
    }
    const effectiveConvType = classifyDouyinConversationId(prep.conversationId || targetConvId)
      || prep.convType
      || String(opts?.convType || '');
    const sidebarRight = Number(prep.sidebarRight) || 0;
    await sleep(350 + Math.floor(Math.random() * 401));
    const mentionRes = await typeTextWithMentions(s, text, {
      mentions: opts?.mentions,
      allowPopup: effectiveConvType !== 'private',
    });
    await sleep(240);
    const probeSnippet = text
      .replace(/@\{([^@{}\r\n]{1,60})\}/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 12);
    const hasResidualDraft = (draftText) => {
      const rem = String(draftText || '').replace(/\s+/g, ' ').trim();
      if (!rem) return false;
      if (!probeSnippet) return true;
      return rem.includes(probeSnippet) || probeSnippet.includes(rem);
    };
    const clickAttempt = await s.evalJs(`(async () => {
      ${IM_DOM_HELPERS_JS}
      const clicked = clickMsgSendButton(${sidebarRight});
      if (clicked) {
        await new Promise((r) => setTimeout(r, 280));
      }
      const draft = readEditableInputDraft(resolveEditableInput(${sidebarRight}));
      return { clicked, draft };
    })()`, { userGesture: true, timeoutMs: 6000 }).catch(() => ({ clicked: false, draft: '' }));
    if (!clickAttempt?.clicked || hasResidualDraft(clickAttempt?.draft)) {
      await s.evalJs(`(() => {
        ${IM_DOM_HELPERS_JS}
        const input = resolveEditableInput(${sidebarRight});
        if (input) focusEditableInput(input);
        return Boolean(input);
      })()`, { awaitPromise: false, userGesture: true, timeoutMs: 3000 }).catch(() => false);
      await s.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        text: '\r',
        unmodifiedText: '\r',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
      await s.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
      await sleep(360);
      const draftAfterEnter = await s.evalJs(`(() => {
        ${IM_DOM_HELPERS_JS}
        return readEditableInputDraft(resolveEditableInput(${sidebarRight}));
      })()`, { awaitPromise: false, timeoutMs: 3000 }).catch(() => '');
      if (hasResidualDraft(draftAfterEnter)) {
        const failState = await getPageStateForSession(s).catch(() => state);
        return {
          ok: false,
          uncertain: true,
          reason: 'send_not_cleared',
          error: '私信发送后输入框内容仍未清空，可能未成功发出，已中止防止误报成功',
          state: failState,
        };
      }
    }
    await sleep(500);
    const afterState = await getPageStateForSession(s).catch(() => state);
    if (afterState?.captchaDetected || afterState?.loginRequired) {
      return { ok: false, blocked: true, uncertain: true, state: afterState, error: '发送私信后出现登录或验证弹窗，结果不确定，已熔断停止' };
    }
    return {
      ok: true,
      recipient: prep.actualName || targetName,
      secUid: prep.secUid || '',
      conversationId: prep.conversationId || targetConvId,
      convType: effectiveConvType,
      resolvedMentions: mentionRes.resolvedMentions,
      degradedMentions: mentionRes.degradedMentions,
      state: afterState,
    };
  }

  async function readUnreadDirectMessages({
    allowedNames = [],
    allowedSecUids = [],
    selfName = '',
    maxOpen = 2,
  } = {}) {
    const cleanAllowed = Array.isArray(allowedNames)
      ? [...new Set(allowedNames.map((x) => String(x || '').trim()).filter(Boolean))]
      : [];
    const cleanSecUids = Array.isArray(allowedSecUids)
      ? [...new Set(allowedSecUids.map((x) => extractDouyinSecUid(x)).filter(Boolean))]
      : [];
    if ((!session || session.closed) && (!chatSession || chatSession.closed)) {
      const ver = await probeCdpVersion(800);
      if (!ver) {
        return { ok: true, connected: false, items: [] };
      }
    }
    if (!cleanAllowed.length && !cleanSecUids.length) {
      const activeSess = (chatSession && !chatSession.closed) ? chatSession : session;
      const state = activeSess
        ? await getPageStateForSession(activeSess).catch(() => null)
        : await getPageState().catch(() => null);
      return { ok: true, connected: true, items: [], state };
    }
    const s = await ensureChatPageSession({ openPopupIfMissing: true });
    const state = await getPageStateForSession(s);
    if (state?.captchaDetected || state?.loginRequired) {
      return {
        ok: false,
        blocked: true,
        connected: true,
        state,
        items: [],
        error: state.captchaDetected ? '检测到安全验证弹窗，已暂停巡检私信' : '专用浏览器尚未登录抖音，无法巡检私信',
      };
    }

    const safeMaxOpen = Math.min(5, Math.max(1, Math.round(Number(maxOpen) || 2)));
    const safeSelfName = String(selfName || '').trim().slice(0, 40);
    const unreadTargets = await s.evalJs(`(async () => {
      ${IM_DOM_HELPERS_JS}
      const allowedList = ${JSON.stringify(cleanAllowed)};
      const allowedSet = new Set(allowedList);
      const allowedBaseSet = new Set(allowedList.map((n) => cleanConversationBaseName(n)).filter(Boolean));
      const allowedUidSet = new Set(${JSON.stringify(cleanSecUids)});
      const selfNick = ${JSON.stringify(safeSelfName)};
      const rows = await waitForConversationRows({ includeContactExtras: false, minSize: 10, selfNick, maxWaitMs: 2200 });
      if (!rows.length) return [];

      const targets = [];
      for (const rowInfo of rows) {
        const name = rowInfo.name;
        const baseName = rowInfo.baseName;
        const isAllowed = (name && allowedSet.has(name))
          || (baseName && allowedBaseSet.has(baseName))
          || (rowInfo.secUid && allowedUidSet.has(rowInfo.secUid));
        if (!isAllowed) continue;
        const { hasUnread, unreadCount } = detectRowUnread(rowInfo.el, rowInfo);
        if (!hasUnread) continue;
        const rowText = String(rowInfo.el.innerText || rowInfo.el.textContent || '');
        const previewMentionsSelf = Boolean(rowInfo.mentionsSelf || /\\[有人@你\\]|\\[@我\\]/.test(rowText));
        const timeNode = rowInfo.el.querySelector('[class*="time"], [class*="Time"], [data-e2e*="time"]');
        const timeText = timeNode ? String(timeNode.innerText || timeNode.textContent || '').trim().slice(0, 30) : '';
        targets.push({
          name: name || rowInfo.secUid,
          rawName: name || '',
          secUid: rowInfo.secUid || '',
          conversationId: rowInfo.conversationId || '',
          convType: rowInfo.convType || '',
          previewMentionsSelf,
          unreadCount,
          timeText,
          sidebarRight: Math.max(0, Math.round(rowInfo.rect?.right || 0)),
        });
        if (targets.length >= ${safeMaxOpen}) break;
      }
      return targets;
    })()`, { timeoutMs: 10000 }).catch(() => []);

    const rawItems = [];
    for (const t of (Array.isArray(unreadTargets) ? unreadTargets : [])) {
      let stepRes = await s.evalJs(`(async () => {
        ${IM_DOM_HELPERS_JS}
        const targetSpec = ${JSON.stringify(t)};
        const selfNick = ${JSON.stringify(safeSelfName)};
        const rows = scanConversationRows({ includeContactExtras: false, minSize: 10, selfNick });
        let hit = targetSpec.conversationId ? rows.find((r) => r.conversationId === targetSpec.conversationId) : null;
        if (!hit && targetSpec.secUid) hit = rows.find((r) => r.secUid === targetSpec.secUid);
        if (!hit && targetSpec.rawName) {
          hit = rows.find((r) => r.name === targetSpec.rawName) || rows.find((r) => matchConversationName(r, targetSpec.rawName));
        }
        if (!hit) return { ok: false, reason: 'row_disappeared' };
        const sidebarRight = Math.max(0, Math.round(hit.rect?.right || targetSpec.sidebarRight || 0));
        const expectedTitle = hit.name || targetSpec.rawName || '';
        const sw = await openConversationRow(hit, { expectedName: expectedTitle, sidebarRight });
        if (!sw.headerMatched) {
          return {
            ok: false,
            headerMismatch: true,
            needCdpClick: Boolean(sw.canCdpClick),
            clickX: sw.clickX || 0,
            clickY: sw.clickY || 0,
            sidebarRight,
            expectedTitle,
            currentHeader: sw.headerInfo?.text || '',
          };
        }
        let convType = targetSpec.convType || hit.convType || '';
        const headerInfo = sw.headerInfo || readActiveChatHeader(sidebarRight);
        if (!convType && /[（(]\\d{1,5}[)）]\\s*$/.test(headerInfo.text)) convType = 'group';
        const msgs = scanActiveChatMessages({ sidebarRight, selfNick });
        return { ok: true, convType, msgs };
      })()`, { userGesture: true, timeoutMs: 8000 }).catch(() => null);

      if (!stepRes?.ok && stepRes?.headerMismatch && stepRes.needCdpClick && stepRes.clickX > 0 && stepRes.clickY > 0) {
        const cdpClicked = await dispatchTrustedCdpClick(s, stepRes.clickX, stepRes.clickY).catch(() => false);
        if (cdpClicked) {
          await sleep(320);
          stepRes = await s.evalJs(`(async () => {
            ${IM_DOM_HELPERS_JS}
            const sidebarRight = ${Number(stepRes.sidebarRight) || 0};
            const expectedTitle = ${JSON.stringify(stepRes.expectedTitle || t.rawName || '')};
            const selfNick = ${JSON.stringify(safeSelfName)};
            let headerInfo = readActiveChatHeader(sidebarRight);
            const deadline = Date.now() + 720;
            while (Date.now() < deadline && headerInfo.text && expectedTitle && !isChatHeaderMatching(headerInfo, expectedTitle)) {
              await new Promise((r) => setTimeout(r, 120));
              headerInfo = readActiveChatHeader(sidebarRight);
            }
            if (expectedTitle && headerInfo.text && headerInfo.text.length <= 55 && !isChatHeaderMatching(headerInfo, expectedTitle)) {
              return { ok: false, headerMismatch: true, currentHeader: headerInfo.text };
            }
            let convType = ${JSON.stringify(t.convType || '')};
            if (!convType && /[（(]\\d{1,5}[)）]\\s*$/.test(headerInfo.text)) convType = 'group';
            const msgs = scanActiveChatMessages({ sidebarRight, selfNick });
            return { ok: true, convType, msgs };
          })()`, { userGesture: true, timeoutMs: 6000 }).catch(() => stepRes);
        }
      }

      if (!stepRes?.ok) {
        if (stepRes?.headerMismatch) {
          log(`[douyin-cdp] 巡检私信切换会话标题不一致（当前: ${stepRes.currentHeader || '未知'}, 目标: ${t.name}），已跳过防止串读`);
        }
        continue;
      }
      const msgs = Array.isArray(stepRes.msgs) ? stepRes.msgs : [];
      const recent = msgs.slice(-6);
      const lastMsg = recent[recent.length - 1];
      if (!lastMsg || lastMsg.fromMe) continue;
      let incomingMentionsSelf = Boolean(t.previewMentionsSelf || lastMsg.mentionsSelf);
      let latestSharedVideoId = lastMsg.sharedVideoId || '';
      for (let i = recent.length - 1; i >= 0; i -= 1) {
        if (recent[i].fromMe) break;
        if (recent[i].mentionsSelf) incomingMentionsSelf = true;
        if (!latestSharedVideoId && recent[i].sharedVideoId) latestSharedVideoId = recent[i].sharedVideoId;
      }
      const convType = stepRes.convType || (t.conversationId.startsWith('0:2:') ? 'group' : (t.conversationId.startsWith('0:1:') ? 'private' : ''));
      rawItems.push({
        recipientName: t.name,
        secUid: t.secUid,
        conversationId: t.conversationId,
        convType,
        senderName: lastMsg.senderName || (convType === 'group' ? '' : t.name),
        senderSecUid: lastMsg.secUid || (convType === 'group' ? '' : t.secUid),
        mentionsSelf: incomingMentionsSelf,
        sharedVideoId: latestSharedVideoId,
        unreadCount: t.unreadCount,
        timeText: t.timeText,
        latestMessage: lastMsg.text,
        recentMessages: recent,
      });
    }

    const items = (Array.isArray(rawItems) ? rawItems : []).map((it) => {
      const idAnchor = it.conversationId || it.secUid || it.recipientName;
      const fingerprint = crypto
        .createHash('sha1')
        .update(`${idAnchor}::${it.latestMessage}::${it.sharedVideoId || ''}::${it.timeText || ''}`)
        .digest('hex')
        .slice(0, 16);
      return { ...it, fingerprint };
    });
    return { ok: true, connected: true, items, state };
  }

  async function postVideoComment(commentText = '', opts = {}) {
    const text = String(commentText || '').trim();
    if (!text) {
      return { ok: false, uncertain: true, error: '评论内容不能为空' };
    }
    const s = await ensureConnectedPage();
    const state = await getPageState();
    if (state?.captchaDetected || state?.loginRequired) {
      return { ok: false, blocked: true, uncertain: true, state, error: '当前页面触发登录或安全验证，已取消发评论' };
    }
    const prep = await s.evalJs(`(async () => {
      const findInput = () => {
        const selectors = [
          '[data-e2e="comment-input"] [contenteditable="true"]',
          '.comment-input-inner-container [contenteditable="true"]',
          '[placeholder*="评论"]',
          '[data-e2e="comment-input"] textarea'
        ];
        for (const sel of selectors) {
          for (const el of document.querySelectorAll(sel)) {
            const r = el.getBoundingClientRect();
            if (r.width > 20 && r.height > 10) return el;
          }
        }
        return null;
      };
      let input = findInput();
      if (!input) {
        const icon = document.querySelector('[data-e2e="feed-comment-icon"], [aria-label*="评论"]');
        if (icon && typeof icon.click === 'function') {
          icon.click();
          await new Promise((r) => setTimeout(r, 800));
          input = findInput();
        }
      }
      if (!input) {
        return { ok: false, uncertain: true, reason: 'comment_input_not_found', error: '未找到公开评论输入框' };
      }
      input.focus();
      if (typeof input.click === 'function') input.click();
      return { ok: true };
    })()`, { timeoutMs: 10000 });
    if (!prep?.ok) {
      return { ok: false, uncertain: true, reason: prep?.reason || 'comment_prep_failed', error: prep?.error || '打开评论框失败', state };
    }
    const mentionRes = await typeTextWithMentions(s, text, {
      mentions: opts?.mentions,
      allowPopup: true,
    });
    await sleep(250);
    const clicked = await s.evalJs(`(() => {
      const btn = document.querySelector('[data-e2e="comment-submit"], .comment-submit-btn')
        || Array.from(document.querySelectorAll('[class*="comment"] button'))
          .find((b) => /^(?:发送|评论|发布)$/.test(String(b.innerText || '').trim()) && !b.disabled);
      if (btn && typeof btn.click === 'function') {
        btn.click();
        return true;
      }
      return false;
    })()`, { timeoutMs: 5000 }).catch(() => false);
    if (!clicked) {
      await s.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    }
    await sleep(800);
    const afterState = await getPageState().catch(() => state);
    if (afterState?.captchaDetected || afterState?.loginRequired) {
      return { ok: false, blocked: true, uncertain: true, state: afterState, error: '发送评论后触发登录或验证弹窗，结果不确定，已熔断停止' };
    }
    return {
      ok: true,
      resolvedMentions: mentionRes.resolvedMentions,
      degradedMentions: mentionRes.degradedMentions,
      state: afterState,
    };
  }

  async function getRuntimeStatus() {
    const ver = await probeCdpVersion(600);
    const connected = Boolean(ver);
    let state = null;
    if (connected) {
      try {
        const targets = await listTargets();
        const target = selectDouyinCdpTarget(targets, {
          role: 'media',
          preferredId: lastPageId,
          allowChatFallback: false,
        });
        if (target && target.webSocketDebuggerUrl) {
          if (!session || session.wsUrl !== target.webSocketDebuggerUrl || session.closed) {
            if (session) session.close();
            session = new CdpSessionClient(target.webSocketDebuggerUrl);
            await session.connect(3000);
            lastPageId = target.id;
          }
          state = await session.evalJs(PAGE_STATE_EXPR, { timeoutMs: 3000 }).catch(() => null);
        } else {
          const chatTarget = selectDouyinCdpTarget(targets, { role: 'chat', preferredId: lastChatPageId });
          const cs = chatTarget ? await connectChatSessionToTarget(chatTarget) : null;
          if (cs) {
            state = await cs.evalJs(PAGE_STATE_EXPR, { timeoutMs: 3000 }).catch(() => null);
          }
        }
      } catch {}
    } else {
      if (session) {
        session.close();
        session = null;
      }
      if (chatSession) {
        chatSession.close();
        chatSession = null;
      }
      lastPageId = '';
      lastChatPageId = '';
    }
    const browserBin = detectSystemBrowserBinary(getConfig()?.browserPath || '');
    return {
      connected,
      launchedBySelf,
      debugPort: getDebugPort(),
      browserAvailable: Boolean(browserBin),
      browserName: browserBin ? path.basename(browserBin) : '',
      profileDir,
      windowState,
      lastError,
      state,
    };
  }

  async function closeBrowser() {
    try {
      const activeCloseSess = (session && !session.closed)
        ? session
        : ((chatSession && !chatSession.closed) ? chatSession : null);
      if (activeCloseSess) {
        await activeCloseSess.send('Browser.close', {}, 3000).catch(() => {});
      } else {
        const ver = await probeCdpVersion(800);
        if (ver?.webSocketDebuggerUrl) {
          const tmp = new CdpSessionClient(ver.webSocketDebuggerUrl);
          await tmp.connect(3000);
          await tmp.send('Browser.close', {}, 3000).catch(() => {});
          tmp.close();
        }
      }
    } catch {}
    if (session) {
      session.close();
      session = null;
    }
    if (chatSession) {
      chatSession.close();
      chatSession = null;
    }
    lastPageId = '';
    lastChatPageId = '';
    if (launchedChildPid) {
      killPidSafely(launchedChildPid);
      launchedChildPid = 0;
    }
    launchedBySelf = false;
    windowState = 'normal';
    return { ok: true };
  }

  return {
    ensureBrowserReady,
    setWindowState,
    getRuntimeStatus,
    getPageState: (...a) => withPageLock(() => getPageState(...a)),
    search: (...a) => withPageLock(() => search(...a)),
    openVideo: (...a) => withPageLock(() => openVideo(...a)),
    openLiveRoom: (...a) => withPageLock(() => openLiveRoom(...a)),
    nextVideo: (...a) => withPageLock(() => nextVideo(...a)),
    previousVideo: (...a) => withPageLock(() => previousVideo(...a)),
    pause: (...a) => withPageLock(() => pause(...a)),
    play: (...a) => withPageLock(() => play(...a)),
    setMuted: (...a) => withPageLock(() => setMuted(...a)),
    capturePreviewFrame: (...a) => withPageLock(() => capturePreviewFrame(...a)),
    observeVideo: (...a) => withPageLock(() => observeVideo(...a)),
    captureVideoAudio: (...a) => withPageLock(() => captureVideoAudio(...a)),
    listChatContacts: (...a) => withPageLock(() => listChatContacts(...a)),
    forwardCurrentVideo: (...a) => withPageLock(() => forwardCurrentVideo(...a)),
    sendDirectMessage: (...a) => withPageLock(() => sendDirectMessage(...a)),
    readUnreadDirectMessages: (...a) => withPageLock(() => readUnreadDirectMessages(...a)),
    postVideoComment: (...a) => withPageLock(() => postVideoComment(...a)),
    closeBrowser,
  };
}
