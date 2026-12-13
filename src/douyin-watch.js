/**
 * 抖音有限自主观看、兴趣沉淀与观看日报引擎 (src/douyin-watch.js)
 *
 * 参考 dsh-douyin-agent 有限自主观看与严格安全护栏设计：
 * - 北京时间每日允许时段限制（防半夜刷屏失控）
 * - 单轮严格定时上限（默认 10 分钟，到点强制暂停视频并生成日报）
 * - 遇到登录框或验证码/滑块立即安全停机并提示用户手动操作，绝不绕过
 * - 兴趣与观看记录仅基于实际观察过的视频，可同步趣事到跨端共享记忆（QQ 群自然提及）
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  classifyDouyinConversationId,
  extractDouyinSecUid,
  isAllowedBrowserBinaryPath,
  normalizeMentionInputs,
} from './douyin-cdp.js';
import { SENSITIVE_RE } from './sensitive.js';
import { evaluateReplyGuard } from './v2-hybrid-speedup.js';

export const DEFAULT_DOUYIN_CONFIG = Object.freeze({
  enabled: true,
  debugPort: 9322,
  browserPath: '',
  muteOnLaunch: true,
  silentMinimize: false,
  audioEnabled: true,
  allowedStartHour: 8,
  allowedEndHour: 23,
  sessionMinutes: 10,
  stepIntervalSec: 18,
  syncToSharedMemory: true,
  autoShareToGroup: false,
  allowedFriends: [],
  ownerSecUid: '',
  groupAtOnly: true,
  autoWatchSharedVideo: true,
  allowForwardVideo: false,
  dailyForwardLimit: 3,
  allowSparkGreeting: false,
  dailySparkLimit: 2,
  allowAutoReply: false,
  dailyReplyLimit: 20,
  replyPollIntervalSec: 25,
  allowPublicComment: false,
  dailyCommentLimit: 5,
});

function normalizeFriendList(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : String(raw ?? '').split(/[,，\n\r]+/);
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const cleaned = cleanShortText(item, 40);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= 10) break;
  }
  return out;
}

export function normalizeDouyinConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const clampInt = (v, def, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
  };
  const rawBrowserPath = String(src.browserPath ?? '').trim().slice(0, 300);
  // 若指定了浏览器路径，必须符合白名单文件名或为空
  const safeBrowserPath = !rawBrowserPath || isAllowedBrowserBinaryPath(rawBrowserPath)
    ? rawBrowserPath
    : '';

  return {
    enabled: src.enabled !== false,
    debugPort: clampInt(src.debugPort, DEFAULT_DOUYIN_CONFIG.debugPort, 1024, 65535),
    browserPath: safeBrowserPath,
    muteOnLaunch: src.muteOnLaunch !== false,
    silentMinimize: src.silentMinimize === true,
    audioEnabled: src.audioEnabled !== false,
    allowedStartHour: clampInt(src.allowedStartHour, DEFAULT_DOUYIN_CONFIG.allowedStartHour, 0, 23),
    allowedEndHour: clampInt(src.allowedEndHour, DEFAULT_DOUYIN_CONFIG.allowedEndHour, 0, 23),
    sessionMinutes: clampInt(src.sessionMinutes, DEFAULT_DOUYIN_CONFIG.sessionMinutes, 1, 60),
    stepIntervalSec: clampInt(src.stepIntervalSec, DEFAULT_DOUYIN_CONFIG.stepIntervalSec, 8, 120),
    syncToSharedMemory: src.syncToSharedMemory !== false,
    autoShareToGroup: src.autoShareToGroup === true,
    allowedFriends: normalizeFriendList(src.allowedFriends),
    ownerSecUid: extractDouyinSecUid(src.ownerSecUid),
    groupAtOnly: src.groupAtOnly !== false,
    autoWatchSharedVideo: src.autoWatchSharedVideo !== false,
    allowForwardVideo: src.allowForwardVideo === true,
    dailyForwardLimit: clampInt(src.dailyForwardLimit, DEFAULT_DOUYIN_CONFIG.dailyForwardLimit, 1, 20),
    allowSparkGreeting: src.allowSparkGreeting === true,
    dailySparkLimit: clampInt(src.dailySparkLimit, DEFAULT_DOUYIN_CONFIG.dailySparkLimit, 1, 10),
    allowAutoReply: src.allowAutoReply === true,
    dailyReplyLimit: clampInt(src.dailyReplyLimit, DEFAULT_DOUYIN_CONFIG.dailyReplyLimit, 1, 100),
    replyPollIntervalSec: clampInt(src.replyPollIntervalSec, DEFAULT_DOUYIN_CONFIG.replyPollIntervalSec, 15, 180),
    allowPublicComment: src.allowPublicComment === true,
    dailyCommentLimit: clampInt(src.dailyCommentLimit, DEFAULT_DOUYIN_CONFIG.dailyCommentLimit, 1, 30),
  };
}

export function extractDouyinVideoId(urlOrId = '') {
  const s = String(urlOrId || '').trim();
  if (!s) return '';
  if (/^\d{6,30}$/.test(s)) return s;
  const m = /\/video\/(\d{6,30})/i.exec(s) || /[?&]modal_id=(\d{6,30})/i.exec(s);
  return m ? m[1] : '';
}

/**
 * 获取当前北京时间的年-月-日及小时数。
 */
export function getBeijingDateParts(nowMs = Date.now()) {
  const shifted = new Date(Number(nowMs) + 8 * 3600_000);
  const yyyy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  return {
    dateStr: `${yyyy}-${mm}-${dd}`,
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  };
}

/**
 * 校验当前北京时间是否处于允许刷抖音的时段窗口内（支持跨午夜，如 22 ~ 2）。
 */
export function isWithinBeijingWindow(cfg = DEFAULT_DOUYIN_CONFIG, nowMs = Date.now()) {
  const start = clampHour(cfg?.allowedStartHour, 8);
  const end = clampHour(cfg?.allowedEndHour, 23);
  const { hour } = getBeijingDateParts(nowMs);
  if (start === end) return true;
  if (start < end) return hour >= start && hour <= end;
  return hour >= start || hour <= end;
}

function clampHour(v, def) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(23, Math.max(0, Math.round(n))) : def;
}

function cleanShortText(val, max = 140) {
  return String(val ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * 创建抖音自主观看、兴趣沉淀与观看日报管理器。
 */
export function createDouyinWatchManager({
  stateDir = '',
  cdp,
  getConfig = () => DEFAULT_DOUYIN_CONFIG,
  getRoleName = () => '哈基米',
  decideFn = null,
  onShareToMemory = null,
  onIncomingChat = null,
  hasKnownTokenFragment = null,
  log = () => {},
} = {}) {
  const storePath = path.join(stateDir, 'douyin-state.json');
  const reportsDir = path.join(stateDir, 'douyin-reports');

  function createEmptyLedger(dateStr = getBeijingDateParts().dateStr) {
    return {
      dateStr,
      forwards: 0,
      sparks: 0,
      sparkedFriends: [],
      replies: 0,
      comments: 0,
      commentedVideoIds: [],
      pausedReason: '',
      records: [],
    };
  }

  let state = {
    history: [],     // { id, ts, dateStr, url, title, author, topic, signal, comment, danmaku }
    interests: [],   // { topic, score, count, lastSeenAt }
    lastReportDate: '',
    lastReportPath: '',
    repliedFingerprints: [],
    friendBindings: {}, // { [whitelistKey]: { secUid, currentName, conversationId, convType, updatedAt } }
    imMouseDownFixMigrated: true,
    ledger: createEmptyLedger(),
  };

  function normalizeFriendBindings(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw).slice(0, 40)) {
      const key = cleanShortText(k, 60);
      if (!key || !v || typeof v !== 'object') continue;
      out[key] = {
        secUid: extractDouyinSecUid(v.secUid),
        currentName: cleanShortText(v.currentName, 40),
        conversationId: cleanShortText(v.conversationId, 80),
        convType: classifyDouyinConversationId(v.conversationId) || (v.convType === 'group' ? 'group' : (v.convType === 'private' ? 'private' : '')),
        updatedAt: Number(v.updatedAt) || 0,
      };
    }
    return out;
  }

  function normalizeLedger(rawLedger) {
    const def = createEmptyLedger();
    if (!rawLedger || typeof rawLedger !== 'object') return def;
    return {
      dateStr: String(rawLedger.dateStr || def.dateStr),
      forwards: Math.max(0, Math.round(Number(rawLedger.forwards) || 0)),
      sparks: Math.max(0, Math.round(Number(rawLedger.sparks) || 0)),
      sparkedFriends: Array.isArray(rawLedger.sparkedFriends)
        ? rawLedger.sparkedFriends.map((x) => cleanShortText(x, 40)).filter(Boolean).slice(0, 50)
        : [],
      replies: Math.max(0, Math.round(Number(rawLedger.replies) || 0)),
      comments: Math.max(0, Math.round(Number(rawLedger.comments) || 0)),
      commentedVideoIds: Array.isArray(rawLedger.commentedVideoIds)
        ? rawLedger.commentedVideoIds.map((x) => String(x || '').trim()).filter(Boolean).slice(-500)
        : [],
      pausedReason: cleanShortText(rawLedger.pausedReason, 200),
      records: Array.isArray(rawLedger.records) ? rawLedger.records.slice(0, 60) : [],
    };
  }

  function loadState() {
    try {
      if (fs.existsSync(storePath)) {
        const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          const hadMouseDownMigration = Boolean(parsed.imMouseDownFixMigrated);
          state = {
            history: Array.isArray(parsed.history) ? parsed.history.slice(0, 300) : [],
            interests: Array.isArray(parsed.interests) ? parsed.interests.slice(0, 80) : [],
            lastReportDate: String(parsed.lastReportDate || ''),
            lastReportPath: String(parsed.lastReportPath || ''),
            repliedFingerprints: Array.isArray(parsed.repliedFingerprints)
              ? parsed.repliedFingerprints.map((x) => String(x || '').trim()).filter(Boolean).slice(-300)
              : [],
            friendBindings: normalizeFriendBindings(parsed.friendBindings),
            imMouseDownFixMigrated: true,
            ledger: normalizeLedger(parsed.ledger),
          };
          if (!hadMouseDownMigration && /^打开后会话标题核验不一致/.test(state.ledger.pausedReason || '')) {
            state.ledger.pausedReason = '';
            saveState();
          }
        }
      }
    } catch {}
  }

  function ensureLedgerToday(nowMs = Date.now()) {
    const { dateStr } = getBeijingDateParts(nowMs);
    if (!state.ledger || typeof state.ledger !== 'object') {
      state.ledger = createEmptyLedger(dateStr);
    }
    if (state.ledger.dateStr !== dateStr) {
      const keepVideoIds = Array.isArray(state.ledger.commentedVideoIds)
        ? state.ledger.commentedVideoIds.slice(-500)
        : [];
      const keepPaused = cleanShortText(state.ledger.pausedReason, 200);
      const keepRecords = Array.isArray(state.ledger.records) ? state.ledger.records.slice(0, 60) : [];
      state.ledger = {
        ...createEmptyLedger(dateStr),
        commentedVideoIds: keepVideoIds,
        pausedReason: keepPaused,
        records: keepRecords,
      };
      saveState();
    }
    return state.ledger;
  }

  function pushLedgerRecord(entry) {
    state.ledger.records.unshift({ ts: Date.now(), ...entry });
    if (state.ledger.records.length > 60) {
      state.ledger.records = state.ledger.records.slice(0, 60);
    }
  }

  function getLedgerSummary(nowMs = Date.now()) {
    const l = ensureLedgerToday(nowMs);
    return {
      dateStr: l.dateStr,
      forwards: l.forwards,
      sparks: l.sparks,
      sparkedFriends: [...l.sparkedFriends],
      replies: l.replies,
      comments: l.comments,
      commentedCount: l.commentedVideoIds.length,
      pausedReason: l.pausedReason,
      records: l.records.slice(0, 20),
    };
  }

  function saveState() {
    const tmp = `${storePath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, storePath);
    } catch {
      // 保留上次成功持久化文件，不向上抛出
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
    }
  }

  loadState();

  const runtime = {
    running: false,
    startedAt: 0,
    expiresAt: 0,
    lastStepAt: 0,
    stepsDone: 0,
    stopReason: '',
    lastError: '',
    lastDecision: null,
    lastStoryboardBase64: '',
    lastAudio: null,
    lastState: null,
  };
  let loopTimer = null;
  let stepBusy = false;
  let startingPromise = null;
  const chatPoller = {
    running: false,
    busy: false,
    lastPollAt: 0,
    lastReplyAt: 0,
    lastReplyTo: '',
    lastError: '',
    unreadHits: 0,
    handledCount: 0,
  };
  let chatPollTimer = null;
  let chatPollEpoch = 0;

  function recordObservation({
    url = '',
    title = '',
    author = '',
    danmaku = [],
    topic = '',
    signal = 'neutral',
    comment = '',
    nowMs = Date.now(),
  } = {}) {
    const cleanUrl = cleanShortText(url, 300);
    const cleanTitle = cleanShortText(title, 160);
    const cleanAuthor = cleanShortText(author, 60);
    const cleanTopic = cleanShortText(topic, 40);
    const cleanComment = cleanShortText(comment, 180);
    const validSignal = ['like', 'dislike', 'neutral'].includes(signal) ? signal : 'neutral';
    if (!cleanUrl && !cleanTitle) return null;

    const { dateStr } = getBeijingDateParts(nowMs);
    const entry = {
      id: `dy_${nowMs}_${Math.random().toString(36).slice(2, 6)}`,
      ts: nowMs,
      dateStr,
      url: cleanUrl,
      title: cleanTitle || '(无标题视频)',
      author: cleanAuthor,
      topic: cleanTopic,
      signal: validSignal,
      comment: cleanComment,
      danmaku: Array.isArray(danmaku) ? danmaku.slice(0, 6).map((d) => cleanShortText(d, 50)).filter(Boolean) : [],
    };
    state.history.unshift(entry);
    if (state.history.length > 300) state.history = state.history.slice(0, 300);

    if (cleanTopic && !SENSITIVE_RE.test(cleanTopic)) {
      const idx = state.interests.findIndex((it) => it.topic.toLowerCase() === cleanTopic.toLowerCase());
      const delta = validSignal === 'like' ? 2 : (validSignal === 'dislike' ? -1 : 1);
      if (idx >= 0) {
        state.interests[idx] = {
          ...state.interests[idx],
          score: Math.max(-5, Math.min(50, (Number(state.interests[idx].score) || 0) + delta)),
          count: (Number(state.interests[idx].count) || 0) + 1,
          lastSeenAt: nowMs,
        };
      } else {
        state.interests.push({
          topic: cleanTopic,
          score: Math.max(0, delta),
          count: 1,
          lastSeenAt: nowMs,
        });
      }
      state.interests.sort((a, b) => (b.score - a.score) || (b.lastSeenAt - a.lastSeenAt));
      if (state.interests.length > 60) state.interests = state.interests.slice(0, 60);
    }

    saveState();
    return entry;
  }

  function generateDailyReport(targetDate = '', nowMs = Date.now(), options = {}) {
    const rawDate = String(targetDate || '').trim();
    if (rawDate && !/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
      const err = new Error('日期格式无效，必须为 YYYY-MM-DD');
      err.statusCode = 400;
      throw err;
    }
    const dateStr = rawDate || getBeijingDateParts(nowMs).dateStr;
    const rows = state.history.filter((h) => h.dateStr === dateStr).reverse();
    const lines = [
      `# ${getRoleName()} 刷抖音观看日报 (${dateStr})`,
      '',
      `- 实际记录观看：${rows.length} 条`,
      `- 当前累计兴趣标签：${state.interests.slice(0, 10).map((i) => `${i.topic}(${i.score})`).join('、') || '暂无'}`,
      '',
      '## 今日观看清单',
      '',
    ];
    if (!rows.length) {
      lines.push('今天还没有在专用浏览器里看过完整的抖音视频记录。');
    } else {
      rows.forEach((r, idx) => {
        const sigLabel = r.signal === 'like' ? '喜欢' : (r.signal === 'dislike' ? '划走' : '路过');
        const tStr = new Date(r.ts).toLocaleTimeString('zh-CN', { hour12: false });
        lines.push(`${idx + 1}. **[${sigLabel}] ${r.title}**${r.author ? ` · 作者：${r.author}` : ''} (${tStr})`);
        if (r.url) lines.push(`   - 链接：${r.url}`);
        if (r.comment) lines.push(`   - 感想：${r.comment}`);
        if (r.danmaku?.length) lines.push(`   - 热评/弹幕：${r.danmaku.slice(0, 3).join(' / ')}`);
      });
    }
    const markdown = lines.join('\n');
    const persist = options?.persist !== false;
    let filePath = '';
    if (persist) {
      const baseReportsDir = path.resolve(reportsDir);
      filePath = path.resolve(baseReportsDir, `${path.basename(dateStr)}.md`);
      if (!filePath.startsWith(baseReportsDir + path.sep)) {
        const err = new Error('日报保存路径非法');
        err.statusCode = 400;
        throw err;
      }
      fs.mkdirSync(baseReportsDir, { recursive: true });
      fs.writeFileSync(filePath, markdown, 'utf8');
      state.lastReportDate = dateStr;
      state.lastReportPath = filePath;
      saveState();
    }
    return {
      ok: true,
      date: dateStr,
      count: rows.length,
      path: filePath,
      markdown,
    };
  }

  async function runOneWatchStep(nowMs = Date.now()) {
    if (!runtime.running) return;
    if (nowMs >= runtime.expiresAt) {
      await stopAutonomousWatch('本轮限时已到（自动暂停视频）', { pauseBrowser: true });
      return;
    }
    const cfg = normalizeDouyinConfig(getConfig());
    if (!isWithinBeijingWindow(cfg, nowMs)) {
      await stopAutonomousWatch(`已超出每日允许刷抖音时段 (${cfg.allowedStartHour}:00~${cfg.allowedEndHour}:59)`, { pauseBrowser: true });
      return;
    }
    if (stepBusy) return;

    stepBusy = true;
    try {
      const obs = await cdp.observeVideo({ seconds: 3, frames: 6 });
      if (!runtime.running) return;
      runtime.lastStepAt = Date.now();
      runtime.lastState = obs?.state || null;
      if (obs?.storyboardBase64) {
        runtime.lastStoryboardBase64 = obs.storyboardBase64;
      }

      if (obs?.state?.captchaDetected || obs?.state?.loginRequired) {
        const reason = obs.state.captchaDetected
          ? '检测到抖音安全验证/滑块，已安全暂停，请在专用浏览器手动完成后再继续'
          : '检测到抖音登录弹窗，已安全暂停，请先在专用浏览器扫码登录';
        await stopAutonomousWatch(reason, { pauseBrowser: true });
        return;
      }

      let decision = {
        action: 'next',
        query: '',
        topic: '',
        signal: 'neutral',
        comment: '',
        worthSharing: false,
      };

      if (typeof decideFn === 'function') {
        try {
          const topTopics = state.interests.slice(0, 6).map((i) => i.topic).join('、') || '暂无';
          const llmOut = await decideFn({
            roleName: getRoleName(),
            topTopics,
            state: obs.state || {},
            storyboardBase64: obs.storyboardBase64 || '',
          });
          if (!runtime.running) return;
          if (llmOut && typeof llmOut === 'object') {
            const act = ['next', 'continue', 'search', 'stop'].includes(llmOut.action) ? llmOut.action : 'next';
            decision = {
              action: act,
              query: cleanShortText(llmOut.query, 60),
              topic: cleanShortText(llmOut.topic, 30),
              signal: ['like', 'dislike', 'neutral'].includes(llmOut.signal) ? llmOut.signal : 'neutral',
              comment: cleanShortText(llmOut.comment, 140),
              worthSharing: Boolean(llmOut.worthSharing),
            };
          }
        } catch (err) {
          log(`[douyin-watch] 轻量决策失败，回退默认切下一条: ${err?.message ?? err}`);
        }
      }

      if (!runtime.running) return;
      runtime.lastDecision = decision;
      runtime.stepsDone += 1;

      const recorded = recordObservation({
        url: obs?.state?.canonicalUrl || obs?.state?.url || '',
        title: obs?.state?.title || obs?.state?.pageTitle || '',
        author: obs?.state?.author || '',
        danmaku: obs?.state?.danmaku || [],
        topic: decision.topic,
        signal: decision.signal,
        comment: decision.comment,
      });

      if (
        decision.worthSharing
        && cfg.syncToSharedMemory
        && typeof onShareToMemory === 'function'
        && recorded
        && !SENSITIVE_RE.test(recorded.title)
        && !SENSITIVE_RE.test(recorded.comment)
      ) {
        const summary = `刷抖音看到「${recorded.title.slice(0, 48)}」${recorded.author ? `(${recorded.author})` : ''}：${recorded.comment || '挺有意思的'}`;
        try {
          await onShareToMemory(summary, recorded);
        } catch {}
      }

      if (decision.action === 'stop') {
        await stopAutonomousWatch('模型判断本轮观看已够，主动结束观看', { pauseBrowser: true });
      } else if (decision.action === 'search' && decision.query) {
        const sr = await cdp.search(decision.query);
        if (sr?.results?.length > 0) {
          await cdp.openVideo({ index: 0 });
        }
      } else if (decision.action === 'continue') {
        await cdp.play().catch(() => {});
      } else {
        await cdp.nextVideo();
      }
    } catch (err) {
      runtime.lastError = String(err?.message ?? err).slice(0, 180);
      log(`[douyin-watch] 观看步骤异常: ${runtime.lastError}`);
      if (/未找到|无法连接|标签页/.test(runtime.lastError)) {
        await stopAutonomousWatch(`浏览器连接中断：${runtime.lastError}`, { pauseBrowser: false });
      }
    } finally {
      stepBusy = false;
    }
  }

  async function startAutonomousWatch(nowMs = Date.now()) {
    const cfg = normalizeDouyinConfig(getConfig());
    if (!cfg.enabled) {
      throw new Error('刷抖音功能已在设置中关闭');
    }
    if (!isWithinBeijingWindow(cfg, nowMs)) {
      throw new Error(`当前不在每日允许刷抖音时段内（北京时间 ${cfg.allowedStartHour}:00 ~ ${cfg.allowedEndHour}:59）`);
    }
    if (runtime.running) {
      return getWatchSnapshot();
    }
    if (startingPromise) {
      return startingPromise;
    }

    startingPromise = (async () => {
      await cdp.ensureBrowserReady({
        openHome: true,
        pauseOnOpen: false,
        mute: cfg.muteOnLaunch,
        minimize: cfg.silentMinimize,
      });
      await cdp.play().catch(() => {});

      if (loopTimer) {
        clearInterval(loopTimer);
        loopTimer = null;
      }
      runtime.running = true;
      runtime.startedAt = nowMs;
      runtime.expiresAt = nowMs + cfg.sessionMinutes * 60_000;
      runtime.stepsDone = 0;
      runtime.stopReason = '';
      runtime.lastError = '';

      const intervalMs = Math.max(8000, cfg.stepIntervalSec * 1000);
      loopTimer = setInterval(() => {
        void runOneWatchStep();
      }, intervalMs);
      loopTimer.unref?.();

      log(`[douyin-watch] 已开始有限自主刷抖音（单轮上限 ${cfg.sessionMinutes} 分钟，间隔 ${cfg.stepIntervalSec} 秒）`);
      void runOneWatchStep(nowMs);
      return getWatchSnapshot();
    })();

    try {
      return await startingPromise;
    } finally {
      startingPromise = null;
    }
  }

  async function stopAutonomousWatch(reason = '管理员手动停止', { pauseBrowser = true } = {}) {
    if (loopTimer) {
      clearInterval(loopTimer);
      loopTimer = null;
    }
    const wasRunning = runtime.running;
    runtime.running = false;
    runtime.stopReason = String(reason || '');
    if (pauseBrowser && cdp) {
      try { await cdp.pause(); } catch {}
    }
    if (wasRunning && state.history.length > 0) {
      try { generateDailyReport(); } catch {}
    }
    if (wasRunning) {
      log(`[douyin-watch] 已停止自主刷抖音: ${runtime.stopReason}`);
    }
    return getWatchSnapshot();
  }

  async function listenCurrentVideo({ seconds = 8 } = {}) {
    const cfg = normalizeDouyinConfig(getConfig());
    if (!cfg.enabled) {
      throw new Error('刷抖音功能已在设置中关闭');
    }
    if (!cfg.audioEnabled) {
      throw new Error('听视频对白采集已在设置中关闭');
    }
    const cap = await cdp.captureVideoAudio({ seconds });
    if (cap?.state) runtime.lastState = cap.state;
    if (!cap?.ok) return cap;
    runtime.lastAudio = {
      filePath: cap.filePath,
      fileName: cap.fileName,
      mimeType: cap.mimeType,
      bytes: cap.bytes,
      durationSec: cap.durationSec,
      capturedAt: Date.now(),
    };
    return cap;
  }

  async function forwardVideoToFriend({ recipientName = '' } = {}, nowMs = Date.now()) {
    const cfg = normalizeDouyinConfig(getConfig());
    const ledger = ensureLedgerToday(nowMs);
    if (!cfg.enabled) return { ok: false, reason: 'disabled', error: '刷抖音功能已在设置中关闭' };
    if (!cfg.allowForwardVideo) return { ok: false, reason: 'switch_off', error: '站内转发视频开关未开启（默认关闭）' };
    if (ledger.pausedReason) {
      return { ok: false, paused: true, reason: 'circuit_breaker', pausedReason: ledger.pausedReason, error: `站内外发已熔断暂停：${ledger.pausedReason}` };
    }
    const target = cleanShortText(recipientName, 40);
    if (!target || !cfg.allowedFriends.includes(target)) {
      return { ok: false, reason: 'not_whitelisted', error: `好友「${target || '(空)'}」不在许可好友白名单内` };
    }
    if (ledger.forwards >= cfg.dailyForwardLimit) {
      return { ok: false, reason: 'daily_limit', error: `今日站内转发已达上限 (${ledger.forwards}/${cfg.dailyForwardLimit})` };
    }
    const curLiveState = typeof cdp?.getPageState === 'function'
      ? await cdp.getPageState().catch(() => runtime.lastState)
      : runtime.lastState;
    if (curLiveState) runtime.lastState = curLiveState;
    if (curLiveState?.isLive) {
      return { ok: false, blocked: true, reason: 'live_readonly', error: '当前处于只读看直播模式，已禁止自动发直播弹幕、评论或转发' };
    }
    const res = await cdp.forwardCurrentVideo(target);
    if (res?.state) runtime.lastState = res.state;
    if (!res?.ok) {
      if (res?.uncertain) {
        ledger.pausedReason = cleanShortText(res.error || '转发结果不确定，已自动熔断停止', 200);
        saveState();
      }
      return {
        ok: false,
        uncertain: Boolean(res?.uncertain),
        blocked: Boolean(res?.blocked),
        paused: Boolean(ledger.pausedReason),
        pausedReason: ledger.pausedReason,
        reason: res?.reason || 'forward_failed',
        error: res?.error || '转发失败',
        ledger: getLedgerSummary(nowMs),
      };
    }
    ledger.forwards += 1;
    pushLedgerRecord({
      type: 'forward',
      recipient: target,
      url: res?.state?.canonicalUrl || res?.state?.url || '',
    });
    saveState();
    return {
      ok: true,
      recipient: target,
      ledger: getLedgerSummary(nowMs),
      state: res?.state || null,
    };
  }

  async function sendSparkGreeting({ recipientName = '', customText = '' } = {}, nowMs = Date.now()) {
    const cfg = normalizeDouyinConfig(getConfig());
    const ledger = ensureLedgerToday(nowMs);
    if (!cfg.enabled) return { ok: false, reason: 'disabled', error: '刷抖音功能已在设置中关闭' };
    if (!cfg.allowSparkGreeting) return { ok: false, reason: 'switch_off', error: '自动续火花问候开关未开启（默认关闭）' };
    if (ledger.pausedReason) {
      return { ok: false, paused: true, reason: 'circuit_breaker', pausedReason: ledger.pausedReason, error: `站内外发已熔断暂停：${ledger.pausedReason}` };
    }
    const target = cleanShortText(recipientName, 40);
    if (!target || !cfg.allowedFriends.includes(target)) {
      return { ok: false, reason: 'not_whitelisted', error: `好友「${target || '(空)'}」不在许可好友白名单内` };
    }
    if (ledger.sparkedFriends.includes(target)) {
      return { ok: false, reason: 'duplicate_daily_spark', error: `今日已向「${target}」发送过续火花问候，禁止同日重复` };
    }
    if (ledger.sparks >= cfg.dailySparkLimit) {
      return { ok: false, reason: 'daily_limit', error: `今日续火花问候已达上限 (${ledger.sparks}/${cfg.dailySparkLimit})` };
    }
    const text = cleanShortText(customText || `${getRoleName()}来续今日份小火花啦~`, 100);
    const sparkGuard = text ? evaluateReplyGuard(text, { shouldAudit: true, hasKnownTokenFragment }) : { allowed: false, reason: 'empty_reply' };
    if (!text || !sparkGuard.allowed || SENSITIVE_RE.test(text)) {
      return { ok: false, reason: 'sensitive_content', error: `问候语为空或命中安全护栏（${sparkGuard.reason || 'sensitive_pattern'}），已拦截` };
    }
    const res = await cdp.sendDirectMessage(target, text);
    if (res?.state) runtime.lastState = res.state;
    if (!res?.ok) {
      if (res?.uncertain) {
        ledger.pausedReason = cleanShortText(res.error || '私信发送结果不确定，已自动熔断停止', 200);
        saveState();
      }
      return {
        ok: false,
        uncertain: Boolean(res?.uncertain),
        blocked: Boolean(res?.blocked),
        paused: Boolean(ledger.pausedReason),
        pausedReason: ledger.pausedReason,
        reason: res?.reason || 'spark_failed',
        error: res?.error || '发送续火花失败',
        ledger: getLedgerSummary(nowMs),
      };
    }
    ledger.sparks += 1;
    ledger.sparkedFriends.push(target);
    pushLedgerRecord({ type: 'spark', recipient: target, text });
    saveState();
    return {
      ok: true,
      recipient: target,
      text,
      ledger: getLedgerSummary(nowMs),
      state: res?.state || null,
    };
  }

  function collectActiveAllowedSecUids(cfg) {
    const set = new Set();
    if (cfg.ownerSecUid) set.add(cfg.ownerSecUid);
    const bindings = state.friendBindings || {};
    for (const friendKey of cfg.allowedFriends) {
      const directUid = extractDouyinSecUid(friendKey);
      if (directUid) set.add(directUid);
      const b = bindings[friendKey];
      if (b?.secUid) set.add(b.secUid);
    }
    if (bindings.__owner__?.secUid && bindings.__owner__.secUid === cfg.ownerSecUid) {
      set.add(bindings.__owner__.secUid);
    }
    return [...set];
  }

  function learnFriendBinding({ whitelistKey = '', currentName = '', secUid = '', conversationId = '', convType = '' } = {}, nowMs = Date.now()) {
    const key = cleanShortText(whitelistKey, 60);
    const cleanUid = extractDouyinSecUid(secUid);
    const cleanConv = cleanShortText(conversationId, 80);
    const cleanCur = cleanShortText(currentName, 40);
    if (!key || (!cleanUid && !cleanConv && !cleanCur)) return;
    if (!state.friendBindings || typeof state.friendBindings !== 'object') state.friendBindings = {};
    const prev = state.friendBindings[key] || {};
    state.friendBindings[key] = {
      secUid: cleanUid || prev.secUid || '',
      currentName: cleanCur || prev.currentName || key,
      conversationId: cleanConv || prev.conversationId || '',
      convType: classifyDouyinConversationId(cleanConv) || convType || prev.convType || '',
      updatedAt: nowMs,
    };
  }

  function learnFromContactProfiles(profiles = [], nowMs = Date.now()) {
    if (!Array.isArray(profiles) || !profiles.length) return;
    const cfg = normalizeDouyinConfig(getConfig());
    let changed = false;
    for (const p of profiles) {
      if (!p || typeof p !== 'object') continue;
      const pName = cleanShortText(p.name, 40);
      const pUid = extractDouyinSecUid(p.secUid);
      if (cfg.ownerSecUid && pUid && pUid === cfg.ownerSecUid) {
        learnFriendBinding({ whitelistKey: '__owner__', currentName: pName, secUid: pUid, conversationId: p.conversationId, convType: p.convType }, nowMs);
        changed = true;
      }
      if (pName && cfg.allowedFriends.includes(pName) && (pUid || p.conversationId)) {
        learnFriendBinding({ whitelistKey: pName, currentName: pName, secUid: pUid, conversationId: p.conversationId, convType: p.convType }, nowMs);
        changed = true;
      }
    }
    if (changed) saveState();
  }

  function resolveWhitelistedTarget(cfg, { recipientName = '', secUid = '', conversationId = '' } = {}) {
    const target = cleanShortText(recipientName, 40);
    const cleanUid = extractDouyinSecUid(secUid) || extractDouyinSecUid(recipientName);
    const cleanConv = cleanShortText(conversationId, 80);
    const bindings = state.friendBindings || {};

    if (target && cfg.allowedFriends.includes(target)) {
      const b = bindings[target];
      return {
        allowed: true,
        whitelistKey: target,
        targetName: b?.currentName || target,
        secUid: cleanUid || b?.secUid || '',
        conversationId: cleanConv || b?.conversationId || '',
        convType: classifyDouyinConversationId(cleanConv || b?.conversationId) || b?.convType || '',
      };
    }
    if (cfg.ownerSecUid) {
      const ob = bindings.__owner__;
      const matchesOwner = (cleanUid && cleanUid === cfg.ownerSecUid)
        || (target && ob?.currentName === target && ob?.secUid === cfg.ownerSecUid)
        || (cleanConv && ob?.conversationId === cleanConv && ob?.secUid === cfg.ownerSecUid);
      if (matchesOwner) {
        return {
          allowed: true,
          whitelistKey: '__owner__',
          targetName: target || ob?.currentName || '',
          secUid: cfg.ownerSecUid,
          conversationId: cleanConv || ob?.conversationId || '',
          convType: classifyDouyinConversationId(cleanConv || ob?.conversationId) || ob?.convType || '',
        };
      }
    }
    for (const friendKey of cfg.allowedFriends) {
      const keyUid = extractDouyinSecUid(friendKey);
      if (keyUid && cleanUid && keyUid === cleanUid) {
        return { allowed: true, whitelistKey: friendKey, targetName: target || '', secUid: keyUid, conversationId: cleanConv, convType: classifyDouyinConversationId(cleanConv) };
      }
      const b = bindings[friendKey];
      if (!b) continue;
      if ((cleanUid && b.secUid && cleanUid === b.secUid)
        || (target && b.currentName && target === b.currentName)
        || (cleanConv && b.conversationId && cleanConv === b.conversationId)) {
        return {
          allowed: true,
          whitelistKey: friendKey,
          targetName: target || b.currentName || friendKey,
          secUid: cleanUid || b.secUid || '',
          conversationId: cleanConv || b.conversationId || '',
          convType: classifyDouyinConversationId(cleanConv || b.conversationId) || b.convType || '',
        };
      }
    }
    return { allowed: false, whitelistKey: '', targetName: target, secUid: cleanUid, conversationId: cleanConv, convType: '' };
  }

  async function commentCurrentVideo({ text = '', videoId = '', mentions = [] } = {}, nowMs = Date.now()) {
    const cfg = normalizeDouyinConfig(getConfig());
    const ledger = ensureLedgerToday(nowMs);
    if (!cfg.enabled) return { ok: false, reason: 'disabled', error: '刷抖音功能已在设置中关闭' };
    if (!cfg.allowPublicComment) return { ok: false, reason: 'switch_off', error: '公开视频评论开关未开启（默认关闭）' };
    if (ledger.pausedReason) {
      return { ok: false, paused: true, reason: 'circuit_breaker', pausedReason: ledger.pausedReason, error: `站内外发已熔断暂停：${ledger.pausedReason}` };
    }
    const cleanComment = cleanShortText(text, 120);
    if (!cleanComment) return { ok: false, reason: 'empty_comment', error: '评论内容不能为空' };
    const cleanMentions = normalizeMentionInputs(mentions);
    for (const m of cleanMentions) {
      const mg = evaluateReplyGuard(m.name, { shouldAudit: true, hasKnownTokenFragment });
      if (!mg.allowed || SENSITIVE_RE.test(m.name)) {
        return { ok: false, reason: 'sensitive_content', error: '提及昵称命中安全护栏，已拦截' };
      }
    }
    const commentGuard = evaluateReplyGuard(cleanComment, { shouldAudit: true, hasKnownTokenFragment });
    if (!commentGuard.allowed || SENSITIVE_RE.test(cleanComment)) {
      return { ok: false, reason: 'sensitive_content', error: `评论内容命中安全护栏（${commentGuard.reason || 'sensitive_pattern'}），已拦截` };
    }
    if (ledger.comments >= cfg.dailyCommentLimit) {
      return { ok: false, reason: 'daily_limit', error: `今日公开评论已达上限 (${ledger.comments}/${cfg.dailyCommentLimit})` };
    }
    const liveState = typeof cdp?.getPageState === 'function'
      ? await cdp.getPageState().catch(() => runtime.lastState)
      : runtime.lastState;
    if (liveState) runtime.lastState = liveState;
    if (liveState?.isLive) {
      return { ok: false, blocked: true, reason: 'live_readonly', error: '当前处于只读看直播模式，已禁止自动发直播弹幕、评论或转发' };
    }
    let vid = extractDouyinVideoId(videoId);
    if (!vid) {
      vid = extractDouyinVideoId(runtime.lastState?.canonicalUrl || runtime.lastState?.url || '');
    }
    if (!vid && typeof cdp?.getPageState === 'function') {
      const curState = await cdp.getPageState().catch(() => null);
      if (curState) runtime.lastState = curState;
      vid = extractDouyinVideoId(curState?.canonicalUrl || curState?.url || '');
    }
    if (!vid) {
      return { ok: false, reason: 'missing_video_id', error: '未能识别当前视频 videoId，为防止重复评论已取消发送' };
    }
    if (ledger.commentedVideoIds.includes(vid)) {
      return { ok: false, reason: 'duplicate_video_comment', error: `视频 ${vid} 已评论过，按护栏每条视频永久仅可评论一次` };
    }
    const res = cleanMentions.length
      ? await cdp.postVideoComment(cleanComment, { mentions: cleanMentions })
      : await cdp.postVideoComment(cleanComment);
    if (res?.state) runtime.lastState = res.state;
    if (!res?.ok) {
      if (res?.uncertain) {
        ledger.pausedReason = cleanShortText(res.error || '发送评论结果不确定，已自动熔断停止', 200);
        saveState();
      }
      return {
        ok: false,
        uncertain: Boolean(res?.uncertain),
        blocked: Boolean(res?.blocked),
        paused: Boolean(ledger.pausedReason),
        pausedReason: ledger.pausedReason,
        reason: res?.reason || 'comment_failed',
        error: res?.error || '发表评论失败',
        ledger: getLedgerSummary(nowMs),
      };
    }
    ledger.comments += 1;
    ledger.commentedVideoIds.push(vid);
    if (ledger.commentedVideoIds.length > 500) {
      ledger.commentedVideoIds = ledger.commentedVideoIds.slice(-500);
    }
    pushLedgerRecord({ type: 'comment', videoId: vid, text: cleanComment });
    saveState();
    return {
      ok: true,
      videoId: vid,
      text: cleanComment,
      ...(Array.isArray(res?.resolvedMentions) ? { resolvedMentions: res.resolvedMentions } : {}),
      ...(Array.isArray(res?.degradedMentions) ? { degradedMentions: res.degradedMentions } : {}),
      ledger: getLedgerSummary(nowMs),
      state: res?.state || null,
    };
  }

  function clearOutboundPause() {
    const ledger = ensureLedgerToday();
    ledger.pausedReason = '';
    saveState();
    syncChatPoller();
    return { ok: true, ledger: getLedgerSummary() };
  }

  function stopChatPoller() {
    if (chatPollTimer) {
      clearTimeout(chatPollTimer);
      chatPollTimer = null;
    }
    chatPoller.running = false;
    return { running: false };
  }

  async function replyDirectMessage({
    recipientName = '',
    text = '',
    mentions = [],
    secUid = '',
    conversationId = '',
    convType = '',
  } = {}, nowMs = Date.now()) {
    const cfg = normalizeDouyinConfig(getConfig());
    const ledger = ensureLedgerToday(nowMs);
    if (!cfg.enabled) return { ok: false, reason: 'disabled', error: '刷抖音功能已在设置中关闭' };
    if (!cfg.allowAutoReply) return { ok: false, reason: 'switch_off', error: '私信自动回复开关未开启（默认关闭）' };
    if (ledger.pausedReason) {
      return { ok: false, paused: true, reason: 'circuit_breaker', pausedReason: ledger.pausedReason, error: `站内外发已熔断暂停：${ledger.pausedReason}` };
    }
    const resolved = resolveWhitelistedTarget(cfg, { recipientName, secUid, conversationId });
    if (!resolved.allowed) {
      const rawLabel = cleanShortText(recipientName, 40) || '(空)';
      return { ok: false, reason: 'not_whitelisted', error: `好友「${rawLabel}」不在许可好友白名单内` };
    }
    if (ledger.replies >= cfg.dailyReplyLimit) {
      return { ok: false, reason: 'daily_limit', error: `今日私信自动回复已达上限 (${ledger.replies}/${cfg.dailyReplyLimit})` };
    }
    const cleanText = cleanShortText(text, 180);
    const cleanMentions = normalizeMentionInputs(mentions);
    for (const m of cleanMentions) {
      const mg = evaluateReplyGuard(m.name, { shouldAudit: true, hasKnownTokenFragment });
      if (!mg.allowed || SENSITIVE_RE.test(m.name)) {
        return { ok: false, reason: 'sensitive_content', error: '提及昵称命中安全护栏，已拦截' };
      }
    }
    const replyGuard = cleanText ? evaluateReplyGuard(cleanText, { shouldAudit: true, hasKnownTokenFragment }) : { allowed: false, reason: 'empty_reply' };
    if (!cleanText || !replyGuard.allowed || SENSITIVE_RE.test(cleanText)) {
      return { ok: false, reason: 'sensitive_content', error: `回复内容为空或命中安全护栏（${replyGuard.reason || 'sensitive_pattern'}），已拦截` };
    }
    const target = resolved.targetName || cleanShortText(recipientName, 40);
    const extraOpts = {};
    if (cleanMentions.length) extraOpts.mentions = cleanMentions;
    if (resolved.secUid) extraOpts.targetSecUid = resolved.secUid;
    if (resolved.conversationId) extraOpts.conversationId = resolved.conversationId;
    if (convType || resolved.convType) extraOpts.convType = convType || resolved.convType;
    const res = Object.keys(extraOpts).length
      ? await cdp.sendDirectMessage(target, cleanText, extraOpts)
      : await cdp.sendDirectMessage(target, cleanText);
    if (res?.state) runtime.lastState = res.state;
    if (!res?.ok) {
      if (res?.uncertain) {
        ledger.pausedReason = cleanShortText(res.error || '私信回复结果不确定，已自动熔断停止', 200);
        saveState();
        stopChatPoller();
      }
      return {
        ok: false,
        uncertain: Boolean(res?.uncertain),
        blocked: Boolean(res?.blocked),
        paused: Boolean(ledger.pausedReason),
        pausedReason: ledger.pausedReason,
        reason: res?.reason || 'reply_failed',
        error: res?.error || '发送私信回复失败',
        ledger: getLedgerSummary(nowMs),
      };
    }
    if (resolved.whitelistKey && (res?.secUid || res?.conversationId)) {
      learnFriendBinding({
        whitelistKey: resolved.whitelistKey,
        currentName: res.recipient || target,
        secUid: res.secUid || resolved.secUid,
        conversationId: res.conversationId || resolved.conversationId,
        convType: res.convType || resolved.convType,
      }, nowMs);
    }
    const finalRecipient = res?.recipient || target;
    ledger.replies += 1;
    chatPoller.lastReplyAt = nowMs;
    chatPoller.lastReplyTo = finalRecipient;
    pushLedgerRecord({ type: 'reply', recipient: finalRecipient, text: cleanText });
    saveState();
    return {
      ok: true,
      recipient: finalRecipient,
      text: cleanText,
      ...(Array.isArray(res?.resolvedMentions) ? { resolvedMentions: res.resolvedMentions } : {}),
      ...(Array.isArray(res?.degradedMentions) ? { degradedMentions: res.degradedMentions } : {}),
      ledger: getLedgerSummary(nowMs),
      state: res?.state || null,
    };
  }

  async function pollChatOnce({ force = false } = {}, nowMs = Date.now()) {
    if (chatPoller.busy) {
      return { ok: true, skipped: true, reason: 'busy', handled: 0, items: [] };
    }
    const cfg = normalizeDouyinConfig(getConfig());
    const ledger = ensureLedgerToday(nowMs);
    const hasWhitelist = cfg.allowedFriends.length > 0 || Boolean(cfg.ownerSecUid);
    if (!force) {
      if (!cfg.enabled || !cfg.allowAutoReply) {
        return { ok: true, skipped: true, reason: 'switch_off', handled: 0, items: [] };
      }
      if (!hasWhitelist) {
        return { ok: true, skipped: true, reason: 'no_whitelisted_friends', handled: 0, items: [] };
      }
      if (ledger.pausedReason) {
        return { ok: false, paused: true, reason: 'circuit_breaker', pausedReason: ledger.pausedReason, handled: 0, items: [] };
      }
    } else if (!hasWhitelist) {
      return { ok: false, reason: 'no_whitelisted_friends', error: '请先在许可好友白名单或主人永久 sec_uid 中填写需要监听的好友/群聊', handled: 0, items: [] };
    }

    if (!cdp || typeof cdp.readUnreadDirectMessages !== 'function') {
      return { ok: true, skipped: true, reason: 'cdp_unavailable', handled: 0, items: [] };
    }

    chatPoller.busy = true;
    chatPoller.lastPollAt = nowMs;
    try {
      const allowedSecUids = collectActiveAllowedSecUids(cfg);
      const res = await cdp.readUnreadDirectMessages({
        allowedNames: cfg.allowedFriends,
        ...(allowedSecUids.length ? { allowedSecUids } : {}),
        selfName: getRoleName(),
        maxOpen: 2,
      });
      if (res?.state) runtime.lastState = res.state;
      if (res?.blocked) {
        ledger.pausedReason = cleanShortText(res.error || '私信巡检遇到登录或验证弹窗，已自动熔断停止', 200);
        chatPoller.lastError = ledger.pausedReason;
        saveState();
        stopChatPoller();
        return {
          ok: false,
          blocked: true,
          paused: true,
          pausedReason: ledger.pausedReason,
          error: ledger.pausedReason,
          handled: 0,
          items: [],
        };
      }
      if (res?.connected === false) {
        chatPoller.lastError = '';
        return { ok: true, connected: false, handled: 0, items: [] };
      }
      const items = Array.isArray(res?.items) ? res.items : [];
      chatPoller.unreadHits += items.length;
      const fpSet = new Set(Array.isArray(state.repliedFingerprints) ? state.repliedFingerprints : []);
      const freshItems = items.filter((it) => it && it.fingerprint && !fpSet.has(it.fingerprint));
      let handled = 0;
      for (const item of freshItems) {
        fpSet.add(item.fingerprint);
        if (!Array.isArray(state.repliedFingerprints)) state.repliedFingerprints = [];
        state.repliedFingerprints.push(item.fingerprint);
        if (state.repliedFingerprints.length > 300) {
          state.repliedFingerprints = state.repliedFingerprints.slice(-300);
        }
        const matchedTarget = resolveWhitelistedTarget(cfg, {
          recipientName: item.recipientName,
          secUid: item.secUid,
          conversationId: item.conversationId,
        });
        if (matchedTarget.allowed && matchedTarget.whitelistKey && (item.secUid || item.conversationId)) {
          learnFriendBinding({
            whitelistKey: matchedTarget.whitelistKey,
            currentName: item.recipientName,
            secUid: item.secUid,
            conversationId: item.conversationId,
            convType: item.convType,
          }, nowMs);
        }
        saveState();
        if (!matchedTarget.allowed) continue;

        const itemConvType = classifyDouyinConversationId(item.conversationId) || item.convType || '';
        if (itemConvType === 'group' && cfg.groupAtOnly !== false && !item.mentionsSelf) {
          chatPoller.skippedGroupNoAt = (Number(chatPoller.skippedGroupNoAt) || 0) + 1;
          continue;
        }

        if (item.sharedVideoId && /^\d{15,24}$/.test(String(item.sharedVideoId)) && cfg.autoWatchSharedVideo !== false) {
          if (typeof cdp.openVideo === 'function' && typeof cdp.observeVideo === 'function') {
            try {
              const shareUrl = `https://www.douyin.com/video/${item.sharedVideoId}`;
              await cdp.openVideo({ url: shareUrl });
              const obs = await cdp.observeVideo({ seconds: 2, frames: 4 });
              if (obs?.state && !obs.state.captchaDetected && !obs.state.loginRequired) {
                runtime.lastState = obs.state;
                item.watchedSharedVideo = {
                  videoId: String(item.sharedVideoId),
                  url: shareUrl,
                  title: cleanShortText(obs.state.title || obs.state.pageTitle || '', 140),
                  author: cleanShortText(obs.state.author || '', 50),
                  danmaku: Array.isArray(obs.state.danmaku) ? obs.state.danmaku.slice(0, 6) : [],
                };
                recordObservation({
                  url: shareUrl,
                  title: item.watchedSharedVideo.title,
                  author: item.watchedSharedVideo.author,
                  danmaku: item.watchedSharedVideo.danmaku,
                  topic: '好友分享',
                  signal: 'like',
                });
              }
            } catch (watchErr) {
              log(`[douyin-chat] 自动观看好友分享视频 (${item.sharedVideoId}) 跳过: ${watchErr?.message ?? watchErr}`);
            }
          }
        }

        if (typeof onIncomingChat === 'function') {
          await onIncomingChat({ ...item, convType: itemConvType }, { cfg, roleName: getRoleName() });
        }
        chatPoller.handledCount += 1;
        handled += 1;
      }
      chatPoller.lastError = '';
      return {
        ok: true,
        connected: true,
        scanned: items.length,
        handled,
        items: freshItems,
        state: res?.state || null,
      };
    } catch (err) {
      chatPoller.lastError = cleanShortText(err?.message ?? err, 180);
      log(`[douyin-chat] 巡检未读私信异常: ${chatPoller.lastError}`);
      return { ok: false, error: chatPoller.lastError, handled: 0, items: [] };
    } finally {
      chatPoller.busy = false;
    }
  }

  function syncChatPoller() {
    const myEpoch = ++chatPollEpoch;
    if (chatPollTimer) {
      clearTimeout(chatPollTimer);
      chatPollTimer = null;
    }
    const cfg = normalizeDouyinConfig(getConfig());
    const ledger = ensureLedgerToday();
    const hasWhitelist = cfg.allowedFriends.length > 0 || Boolean(cfg.ownerSecUid);
    if (!cfg.enabled || !cfg.allowAutoReply || !hasWhitelist || ledger.pausedReason) {
      chatPoller.running = false;
      return { running: false };
    }
    chatPoller.running = true;
    const scheduleNext = () => {
      if (myEpoch !== chatPollEpoch || !chatPoller.running) return;
      const latest = normalizeDouyinConfig(getConfig());
      const delayMs = Math.max(15, latest.replyPollIntervalSec || 25) * 1000;
      chatPollTimer = setTimeout(async () => {
        chatPollTimer = null;
        if (myEpoch !== chatPollEpoch || !chatPoller.running) return;
        await pollChatOnce({ force: false }).catch(() => {});
        if (myEpoch !== chatPollEpoch) return;
        const curCfg = normalizeDouyinConfig(getConfig());
        const curLedger = ensureLedgerToday();
        const curHasWhitelist = curCfg.allowedFriends.length > 0 || Boolean(curCfg.ownerSecUid);
        if (chatPoller.running && curCfg.enabled && curCfg.allowAutoReply && curHasWhitelist && !curLedger.pausedReason) {
          scheduleNext();
        } else {
          chatPoller.running = false;
        }
      }, delayMs);
      chatPollTimer.unref?.();
    };
    scheduleNext();
    return { running: true, intervalSec: cfg.replyPollIntervalSec };
  }

  function getWatchSnapshot(nowMs = Date.now()) {
    const cfg = normalizeDouyinConfig(getConfig());
    const remainSec = runtime.running ? Math.max(0, Math.round((runtime.expiresAt - nowMs) / 1000)) : 0;
    return {
      running: runtime.running,
      startedAt: runtime.startedAt,
      expiresAt: runtime.expiresAt,
      remainSec,
      stepsDone: runtime.stepsDone,
      stopReason: runtime.stopReason,
      lastError: runtime.lastError,
      lastStepAt: runtime.lastStepAt,
      lastDecision: runtime.lastDecision,
      lastStoryboardBase64: runtime.lastStoryboardBase64,
      lastAudio: runtime.lastAudio,
      lastState: runtime.lastState,
      withinBeijingWindow: isWithinBeijingWindow(cfg, nowMs),
      beijingTime: getBeijingDateParts(nowMs),
      interests: state.interests.slice(0, 20),
      history: state.history.slice(0, 30),
      friendBindings: { ...(state.friendBindings || {}) },
      ledger: getLedgerSummary(nowMs),
      chatPoller: { ...chatPoller },
      lastReportDate: state.lastReportDate,
      lastReportPath: state.lastReportPath,
    };
  }

  return {
    recordObservation,
    generateDailyReport,
    startAutonomousWatch,
    stopAutonomousWatch,
    runOneWatchStep,
    listenCurrentVideo,
    forwardVideoToFriend,
    sendSparkGreeting,
    commentCurrentVideo,
    replyDirectMessage,
    learnFromContactProfiles,
    pollChatOnce,
    syncChatPoller,
    stopChatPoller,
    clearOutboundPause,
    getWatchSnapshot,
  };
}
