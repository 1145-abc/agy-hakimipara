/**
 * 管理员私聊主动搭话 · 6 时段作息与三档事件闹钟引擎纯逻辑工具 (src/owner-proactive.js)
 *
 * 1. 24 小时 6 时段作息权重（休眠 / 低 / 中 / 高），按北京时间（UTC+8）运行，支持 Bot 自主根据主人作息微调
 * 2. 去掉本地概率抽签门卫：聊完强制冷却后，按当前时段间隔到点唤醒模型，由模型自主决定是否发言
 * 3. 模型自主休眠：晚安开启休眠并挂早安闹钟；主人说不想睡/睡不着等由模型自己决定取消休眠
 * 4. 三档权重事件催促闹钟（低档 20m / 中档 15m / 高档固定 30m 计时 + 可调追催间隔 & 最大追催次数）
 * 5. 休眠时段开口自动开启临时活跃模式 & 读空气防打扰
 * 6. 显式注入当前北京时间与上次聊天北京时间（距今时长）
 */

import { resolveCircadianPhase } from './companion-state.js';
import {
  getActiveTransientUserState,
  normalizeReceptivityHistory,
  normalizeThoughtOutbox,
} from './autonomy-v20.js';
import { getUpcomingMajorFestival, toBeijingYmd } from './lunar-days.js';

export const VALID_OWNER_PROACTIVE_TIERS = ['sleep', 'low', 'mid', 'high'];
export const VALID_ALARM_TIERS = ['low', 'mid', 'high'];
export const VALID_OWNER_PROACTIVE_PLATFORMS = ['last_active', 'qq', 'wechat'];

export const OWNER_PROACTIVE_EVENT_CATEGORIES = Object.freeze({
  busy_guard: { key: 'busy_guard', label: '忙碌免打扰护栏' },
  due_promise: { key: 'due_promise', label: '到期约定与承诺兑现' },
  special_day: { key: 'special_day', label: '生日纪念日与节令祝福' },
  follow_up: { key: 'follow_up', label: '未完话头与状态回访' },
  circadian_care: { key: 'circadian_care', label: '作息节律与三餐关怀' },
  life_share: { key: 'life_share', label: '猫猫日常与冲浪分享' },
  memory_echo: { key: 'memory_echo', label: '记忆回响与旧事惦记' },
  long_absence_miss: { key: 'long_absence_miss', label: '久别想念与粘人撒娇' },
});

export const DEFAULT_OWNER_PROACTIVE_SCHEDULE = {
  preferredPlatform: 'last_active',
  allowBotAdjustSlots: true,
  cooldownMs: 45 * 60 * 1000,
  sleepAlarmHours: 6,
  daytimeUnlockHours: 2,
  daytimeUnlockTier: 'low',
  maxUnanswered: 2,
  goodnightKeywords: ['晚安', '睡了', '睡觉了', '去睡了', '先睡了', 'good night', 'goodnight', 'gn'],
  tiers: {
    high: { label: '高档', minMs: 75 * 60 * 1000, maxMs: 120 * 60 * 1000 },
    mid: { label: '中档', minMs: 120 * 60 * 1000, maxMs: 180 * 60 * 1000 },
    low: { label: '低档', minMs: 180 * 60 * 1000, maxMs: 300 * 60 * 1000 },
    sleep: { label: '休眠', minMs: 0, maxMs: 0 },
  },
  alarms: {
    lowRepeatMin: 20,
    midRepeatMin: 15,
    highDelayMin: 30,
    highRepeatMin: 10,
    maxNagCount: 3,
  },
  slots: [
    { startHour: 0, endHour: 4, tier: 'low', name: '深夜时段' },
    { startHour: 4, endHour: 8, tier: 'sleep', name: '清晨时段' },
    { startHour: 8, endHour: 12, tier: 'low', name: '上午时段' },
    { startHour: 12, endHour: 16, tier: 'mid', name: '午后时段' },
    { startHour: 16, endHour: 20, tier: 'mid', name: '傍晚时段' },
    { startHour: 20, endHour: 24, tier: 'high', name: '晚间时段' },
  ],
};

function clampInt(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampFloat(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function upgradeLegacyFactoryOwnerSchedule(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const isLegacyV1Intervals = Number(raw.cooldownMs) === 5 * 60 * 1000
    && Number(raw.tiers?.high?.minMs) === 20 * 60 * 1000
    && Number(raw.tiers?.high?.maxMs) === 35 * 60 * 1000
    && Number(raw.tiers?.mid?.minMs) === 35 * 60 * 1000
    && Number(raw.tiers?.mid?.maxMs) === 60 * 60 * 1000
    && Number(raw.tiers?.low?.minMs) === 60 * 60 * 1000
    && Number(raw.tiers?.low?.maxMs) === 90 * 60 * 1000;
  if (!isLegacyV1Intervals) return raw;
  const upgraded = {
    ...raw,
    cooldownMs: DEFAULT_OWNER_PROACTIVE_SCHEDULE.cooldownMs,
    tiers: {
      high: { ...DEFAULT_OWNER_PROACTIVE_SCHEDULE.tiers.high },
      mid: { ...DEFAULT_OWNER_PROACTIVE_SCHEDULE.tiers.mid },
      low: { ...DEFAULT_OWNER_PROACTIVE_SCHEDULE.tiers.low },
      sleep: { ...DEFAULT_OWNER_PROACTIVE_SCHEDULE.tiers.sleep },
    },
  };
  if (Number(raw.daytimeUnlockHours) === 3 && raw.daytimeUnlockTier === 'mid') {
    upgraded.daytimeUnlockHours = DEFAULT_OWNER_PROACTIVE_SCHEDULE.daytimeUnlockHours;
    upgraded.daytimeUnlockTier = DEFAULT_OWNER_PROACTIVE_SCHEDULE.daytimeUnlockTier;
  }
  const legacyTiers = ['mid', 'sleep', 'low', 'mid', 'mid', 'high'];
  if (
    Array.isArray(raw.slots)
    && raw.slots.length === 6
    && raw.slots.every((s, idx) => Number(s?.startHour) === idx * 4 && Number(s?.endHour) === (idx + 1) * 4 && s?.tier === legacyTiers[idx])
  ) {
    upgraded.slots = DEFAULT_OWNER_PROACTIVE_SCHEDULE.slots.map((s) => ({ ...s }));
  }
  return upgraded;
}

export function normalizeOwnerProactiveSchedule(raw = {}, fallback = DEFAULT_OWNER_PROACTIVE_SCHEDULE) {
  const base = fallback && typeof fallback === 'object' ? fallback : DEFAULT_OWNER_PROACTIVE_SCHEDULE;
  const src = upgradeLegacyFactoryOwnerSchedule(raw);

  const preferredPlatform = VALID_OWNER_PROACTIVE_PLATFORMS.includes(src.preferredPlatform)
    ? src.preferredPlatform
    : (VALID_OWNER_PROACTIVE_PLATFORMS.includes(base.preferredPlatform) ? base.preferredPlatform : 'last_active');
  const allowBotAdjustSlots = src.allowBotAdjustSlots !== undefined
    ? src.allowBotAdjustSlots === true
    : (base.allowBotAdjustSlots !== false);
  const cooldownMs = clampInt(src.cooldownMs, base.cooldownMs ?? DEFAULT_OWNER_PROACTIVE_SCHEDULE.cooldownMs, 0, 6 * 60 * 60 * 1000);
  const sleepAlarmHours = clampFloat(src.sleepAlarmHours, base.sleepAlarmHours ?? 6, 0.5, 24);
  const daytimeUnlockHours = clampFloat(src.daytimeUnlockHours, base.daytimeUnlockHours ?? 2, 0.5, 12);
  const daytimeUnlockTier = ['low', 'mid', 'high'].includes(src.daytimeUnlockTier)
    ? src.daytimeUnlockTier
    : (['low', 'mid', 'high'].includes(base.daytimeUnlockTier) ? base.daytimeUnlockTier : 'low');
  const maxUnanswered = clampInt(src.maxUnanswered, base.maxUnanswered ?? 2, 1, 10);

  const rawKw = Array.isArray(src.goodnightKeywords)
    ? src.goodnightKeywords
    : (base.goodnightKeywords ?? DEFAULT_OWNER_PROACTIVE_SCHEDULE.goodnightKeywords);
  const goodnightKeywords = [...new Set(rawKw.map((s) => String(s ?? '').trim()).filter(Boolean))].slice(0, 30);

  const srcTiers = src.tiers && typeof src.tiers === 'object' ? src.tiers : {};
  const baseTiers = base.tiers && typeof base.tiers === 'object' ? base.tiers : DEFAULT_OWNER_PROACTIVE_SCHEDULE.tiers;
  const tiers = {};
  for (const key of ['high', 'mid', 'low', 'sleep']) {
    const defT = DEFAULT_OWNER_PROACTIVE_SCHEDULE.tiers[key];
    const bT = baseTiers[key] || defT;
    const sT = srcTiers[key] && typeof srcTiers[key] === 'object' ? srcTiers[key] : {};
    if (key === 'sleep') {
      tiers.sleep = { label: String(sT.label || bT.label || '休眠').slice(0, 12), minMs: 0, maxMs: 0 };
    } else {
      const minMs = clampInt(sT.minMs, bT.minMs ?? defT.minMs, 60 * 1000, 12 * 60 * 60 * 1000);
      const maxMs = Math.max(minMs, clampInt(sT.maxMs, bT.maxMs ?? defT.maxMs, minMs, 12 * 60 * 60 * 1000));
      tiers[key] = {
        label: String(sT.label || bT.label || defT.label).slice(0, 12),
        minMs,
        maxMs,
      };
    }
  }

  const srcAlarms = src.alarms && typeof src.alarms === 'object' ? src.alarms : {};
  const baseAlarms = base.alarms && typeof base.alarms === 'object' ? base.alarms : DEFAULT_OWNER_PROACTIVE_SCHEDULE.alarms;
  const alarms = {
    lowRepeatMin: clampInt(srcAlarms.lowRepeatMin, baseAlarms.lowRepeatMin ?? 20, 1, 240),
    midRepeatMin: clampInt(srcAlarms.midRepeatMin, baseAlarms.midRepeatMin ?? 15, 1, 240),
    highDelayMin: clampInt(srcAlarms.highDelayMin, baseAlarms.highDelayMin ?? 30, 1, 240),
    highRepeatMin: clampInt(srcAlarms.highRepeatMin, baseAlarms.highRepeatMin ?? 10, 1, 240),
    maxNagCount: clampInt(srcAlarms.maxNagCount, baseAlarms.maxNagCount ?? 3, 1, 20),
  };

  // 默认保证 6 个时段；若旧配置只有 5 个时段则自动补足为 6 时段默认结构
  const srcSlotsValid = Array.isArray(src.slots) && src.slots.length === 6;
  const baseSlotsValid = Array.isArray(base.slots) && base.slots.length === 6;
  const rawSlots = srcSlotsValid
    ? src.slots
    : (baseSlotsValid ? base.slots : DEFAULT_OWNER_PROACTIVE_SCHEDULE.slots);

  const slots = rawSlots.slice(0, 6).map((item, idx) => {
    const defS = DEFAULT_OWNER_PROACTIVE_SCHEDULE.slots[idx] || { startHour: idx * 4, endHour: (idx + 1) * 4, tier: 'mid', name: `时段 ${idx + 1}` };
    const startHour = clampInt(item?.startHour, defS.startHour, 0, 23);
    const endHour = clampInt(item?.endHour, defS.endHour, 0, 24);
    const tier = VALID_OWNER_PROACTIVE_TIERS.includes(item?.tier) ? item.tier : defS.tier;
    const name = String(item?.name || defS.name || '').trim().slice(0, 20) || defS.name;
    return { startHour, endHour, tier, name };
  });

  return {
    preferredPlatform,
    allowBotAdjustSlots,
    cooldownMs,
    sleepAlarmHours: Number(sleepAlarmHours.toFixed(1)),
    daytimeUnlockHours: Number(daytimeUnlockHours.toFixed(1)),
    daytimeUnlockTier,
    maxUnanswered,
    goodnightKeywords: goodnightKeywords.length ? goodnightKeywords : DEFAULT_OWNER_PROACTIVE_SCHEDULE.goodnightKeywords,
    tiers,
    alarms,
    slots,
  };
}

/** 获取北京时间 (UTC+8) 组成 */
export function getBeijingTimeParts(ts = Date.now()) {
  const bj = new Date(Number(ts) + 8 * 3600 * 1000);
  const year = bj.getUTCFullYear();
  const month = bj.getUTCMonth() + 1;
  const day = bj.getUTCDate();
  const hour = bj.getUTCHours();
  const minute = bj.getUTCMinutes();
  const second = bj.getUTCSeconds();
  const pad = (n) => String(n).padStart(2, '0');
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    hhmm: `${pad(hour)}:${pad(minute)}`,
    hhmmss: `${pad(hour)}:${pad(minute)}:${pad(second)}`,
    full: `${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}`,
  };
}

/** 友好描述距今时长 */
export function formatElapsedZh(fromTs, nowTs = Date.now()) {
  if (!fromTs || fromTs <= 0) return '暂无记录';
  const diffSec = Math.max(0, Math.floor((Number(nowTs) - Number(fromTs)) / 1000));
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  if (h < 24) return m > 0 ? `${h} 小时 ${m} 分钟前` : `${h} 小时前`;
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return remH > 0 ? `${d} 天 ${remH} 小时前` : `${d} 天前`;
}

/** 判断某小时是否落入 [startHour, endHour) 区间（支持跨零点） */
export function isHourInSlot(hour, startHour, endHour) {
  const h = ((Number(hour) % 24) + 24) % 24;
  const s = ((Number(startHour) % 24) + 24) % 24;
  const e = Number(endHour) === 24 ? 24 : (((Number(endHour) % 24) + 24) % 24);
  if (s === e) return true;
  if (e === 24) return h >= s;
  if (s < e) return h >= s && h < e;
  return h >= s || h < e;
}

/** 解析当前北京时间所处时段与档位 */
export function resolveOwnerProactiveSlot(schedule, ts = Date.now()) {
  const norm = normalizeOwnerProactiveSchedule(schedule);
  const bj = getBeijingTimeParts(ts);
  const matchedIdx = norm.slots.findIndex((s) => isHourInSlot(bj.hour, s.startHour, s.endHour));
  const matched = matchedIdx >= 0
    ? norm.slots[matchedIdx]
    : { startHour: 0, endHour: 24, tier: 'mid', name: '常规时段' };
  const tierKey = VALID_OWNER_PROACTIVE_TIERS.includes(matched.tier) ? matched.tier : 'mid';
  const tierCfg = norm.tiers[tierKey] || norm.tiers.mid;
  return {
    bj,
    slotIndex: matchedIdx,
    slot: matched,
    tierKey,
    tierCfg,
  };
}

/** 当处于休眠时段时，计算下一个非休眠时段的整点时间戳（北京时间） */
export function computeNextNonSleepStartAt(schedule, ts = Date.now()) {
  const norm = normalizeOwnerProactiveSchedule(schedule);
  const baseMs = Number(ts);
  const bjNow = getBeijingTimeParts(baseMs);
  const msToNextHour = ((59 - bjNow.minute) * 60 + (60 - bjNow.second)) * 1000;
  for (let offsetH = 0; offsetH < 24; offsetH++) {
    const candidateTs = baseMs + msToNextHour + offsetH * 3600 * 1000;
    const { tierKey } = resolveOwnerProactiveSlot(norm, candidateTs);
    if (tierKey !== 'sleep') return candidateTs;
  }
  return baseMs + 60 * 60 * 1000;
}

/** 判断文本是否包含晚安关键词 */
export function containsGoodnightKeyword(text, keywords = DEFAULT_OWNER_PROACTIVE_SCHEDULE.goodnightKeywords) {
  const raw = String(text ?? '').trim().toLowerCase();
  if (!raw) return false;
  if (raw.includes('[sleep]')) return true;
  const list = Array.isArray(keywords) && keywords.length ? keywords : DEFAULT_OWNER_PROACTIVE_SCHEDULE.goodnightKeywords;
  return list.some((kw) => {
    const k = String(kw ?? '').trim().toLowerCase();
    if (!k) return false;
    if (/^[a-z\s]+$/.test(k)) {
      const re = new RegExp(`(^|[^a-z])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z]|$)`, 'i');
      return re.test(raw);
    }
    return raw.includes(k);
  });
}

/** 剥离隐藏标记 [SLEEP] / [SKIP]，避免泄露到 QQ 聊天窗口 */
export function stripHiddenProactiveTags(text) {
  return String(text ?? '')
    .replace(/\s*\[(?:SLEEP|SKIP)\]\s*/gi, ' ')
    .replace(/\s*[\[【]\s*(?:手账|角色手账|角色日记|羁绊印象|专属称呼|diary|impression)\s*[:：]\s*[^\]】\r\n]{2,280}\s*[\]】]\s*/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** 归一化单个事件催促闹钟 */
export function normalizeOwnerEventAlarm(raw = {}, schedule = DEFAULT_OWNER_PROACTIVE_SCHEDULE) {
  const sched = normalizeOwnerProactiveSchedule(schedule);
  const tier = VALID_ALARM_TIERS.includes(raw.tier) ? raw.tier : 'low';
  const defaultRepeat = tier === 'high'
    ? sched.alarms.highRepeatMin
    : (tier === 'mid' ? sched.alarms.midRepeatMin : sched.alarms.lowRepeatMin);
  return {
    id: String(raw.id || `oa_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`),
    kind: String(raw.kind || 'event'), // 'morning' | 'event'
    tier,
    title: String(raw.title || '提醒事项').trim().slice(0, 120) || '提醒事项',
    createdAt: Number(raw.createdAt) || Date.now(),
    nextFireAt: Number(raw.nextFireAt) || 0,
    repeatMin: clampInt(raw.repeatMin, defaultRepeat, 1, 240),
    nagCount: Math.max(0, Math.round(Number(raw.nagCount) || 0)),
    maxNagCount: clampInt(raw.maxNagCount, sched.alarms.maxNagCount, 1, 20),
    status: ['active', 'done', 'cancelled'].includes(raw.status) ? raw.status : 'active',
    lastFiredAt: Number(raw.lastFiredAt) || 0,
  };
}

/** 从主人 6 时段作息表中提取休眠区间分钟数 { sleepStartMin, sleepEndMin }（供连续三态作息过渡使用） */
export function deriveOwnerSleepWindow(schedule = DEFAULT_OWNER_PROACTIVE_SCHEDULE) {
  const sched = normalizeOwnerProactiveSchedule(schedule);
  const sleepHours = new Array(24).fill(false);
  for (const s of sched.slots) {
    if (s.tier !== 'sleep') continue;
    for (let h = 0; h < 24; h += 1) {
      if (isHourInSlot(h, s.startHour, s.endHour)) sleepHours[h] = true;
    }
  }
  if (!sleepHours.some(Boolean) || sleepHours.every(Boolean)) return null;
  let startHour = -1;
  for (let h = 0; h < 24; h += 1) {
    const prev = sleepHours[(h + 23) % 24];
    if (sleepHours[h] && !prev) {
      startHour = h;
      break;
    }
  }
  if (startHour < 0) startHour = sleepHours.indexOf(true);
  let spanHours = 0;
  while (spanHours < 24 && sleepHours[(startHour + spanHours) % 24]) {
    spanHours += 1;
  }
  const endHour = (startHour + spanHours) % 24;
  return {
    sleepStartMin: startHour * 60,
    sleepEndMin: endHour * 60,
  };
}

/** 创建/归一化单个会话的 ownerProactive 运行态对象 */
export function normalizeOwnerProactiveState(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawAlarms = Array.isArray(src.eventAlarms) ? src.eventAlarms : [];
  const rawEvents = Array.isArray(src.recentProactiveEvents) ? src.recentProactiveEvents : [];
  return {
    lastChatTime: Number(src.lastChatTime) || 0,
    lastOwnerIncomingAt: Number(src.lastOwnerIncomingAt) || 0,
    lastFarewellAt: Number(src.lastFarewellAt) || 0,
    unansweredProactiveCount: Math.max(0, Math.round(Number(src.unansweredProactiveCount) || 0)),
    consecutiveSilentCount: Math.max(0, Math.round(Number(src.consecutiveSilentCount) || 0)),
    isSleeping: src.isSleeping === true,
    sleepEnteredAt: Number(src.sleepEnteredAt) || 0,
    lastWokeUpAt: Number(src.lastWokeUpAt) || 0,
    wakeUpAt: Number(src.wakeUpAt) || 0,
    morningAlarmSent: src.morningAlarmSent === true,
    tempActiveUntil: Number(src.tempActiveUntil) || 0,
    proactiveNextAt: Number(src.proactiveNextAt) || 0,
    ownerGoodnightAt: Number(src.ownerGoodnightAt) || 0,
    lastSpecialDayGreetTag: String(src.lastSpecialDayGreetTag || '').slice(0, 48),
    pendingSpecialDayGreetTag: '',
    lastProactiveCategory: String(src.lastProactiveCategory || '').slice(0, 32),
    recentProactiveEvents: rawEvents
      .filter((e) => e && typeof e === 'object' && e.category)
      .slice(-8)
      .map((e) => ({
        category: String(e.category).slice(0, 32),
        label: String(e.label || '').slice(0, 40),
        summary: String(e.summary || '').slice(0, 100),
        ts: Number(e.ts) || 0,
      })),
    receptivityHistory: normalizeReceptivityHistory(src.receptivityHistory),
    thoughtOutbox: normalizeThoughtOutbox(src.thoughtOutbox),
    activeOutboxId: '',
    pendingPromiseId: 0,
    transientUserState: getActiveTransientUserState(src.transientUserState) || null,
    pendingProactiveTurn: false,
    pendingProactiveTierLabel: '',
    pendingProactiveCategory: '',
    pendingProactiveEventLabel: '',
    pendingAlarmId: '',
    lastBotSlotAdjustNote: String(src.lastBotSlotAdjustNote || ''),
    eventAlarms: rawAlarms
      .filter((a) => a && typeof a === 'object' && a.status === 'active')
      .slice(-20)
      .map((a) => normalizeOwnerEventAlarm(a)),
    logs: Array.isArray(src.logs) ? src.logs.slice(-60) : [],
  };
}

/** 格式化最近聊天记录（带精确北京时间戳） */
export function formatRecentHistoryForOwnerProactive(recentMessages = [], limit = 18) {
  const list = Array.isArray(recentMessages) ? recentMessages.slice(-limit) : [];
  if (!list.length) return '（暂无最近聊天记录）';
  return list.map((m) => {
    const ts = Number(m?.time || m?.at || 0);
    const timeStr = ts > 0 ? getBeijingTimeParts(ts).full : '时间未知';
    const who = m?.isSelf ? '你' : (m?.sender || '主人');
    const txt = String(m?.plain || m?.text || '').replace(/\s+/g, ' ').trim().slice(0, 160) || '[非文本消息]';
    return `[${timeStr}] ${who}: ${txt}`;
  }).join('\n');
}

/** 构建时间信息摘要头（显式包含当前北京时间 + 上次聊天/主人开口/AI发言时间） */
export function buildOwnerTimeSummaryBlock({ nowTs = Date.now(), lastChatTime = 0, lastOwnerAt = 0, lastAiAt = 0, periodDesc = '' }) {
  const bjNow = getBeijingTimeParts(nowTs);
  const lastChatStr = lastChatTime > 0
    ? `${getBeijingTimeParts(lastChatTime).full} 北京时间（${formatElapsedZh(lastChatTime, nowTs)}）`
    : '暂无记录';
  const lastOwnerStr = lastOwnerAt > 0
    ? `${getBeijingTimeParts(lastOwnerAt).full}（${formatElapsedZh(lastOwnerAt, nowTs)}）`
    : '暂无记录';
  const lastAiStr = lastAiAt > 0
    ? `${getBeijingTimeParts(lastAiAt).full}（${formatElapsedZh(lastAiAt, nowTs)}）`
    : '暂无记录';
  return [
    `当前北京时间：${bjNow.full}${periodDesc ? `（${periodDesc}）` : ''}`,
    `上一次聊天时间：${lastChatStr}`,
    `- 主人最后开口：${lastOwnerStr}`,
    `- 你最后发消息：${lastAiStr}`,
  ].join('\n');
}

/** 给管理员私聊常驻注入的自主控制工具指引（休眠 / 三档闹钟 / 6时段作息权重） */
export function buildOwnerProactiveToolGuide(schedule, op) {
  const sched = normalizeOwnerProactiveSchedule(schedule);
  const sleepStatus = op?.isSleeping
    ? '当前处于【休眠中】——如果主人现在发消息表达「不想睡了 / 睡不着 / 失眠 / 醒了 / 来聊天」等意思，由你结合语境判断是否调用 `qq_owner_proactive_control(action="cancel_sleep")` 取消休眠；若主人只是迷糊回一句马上睡，则保持休眠。'
    : '当前未休眠——若双方互道晚安、主人真准备去睡觉，请调用 `qq_owner_proactive_control(action="enter_sleep")` 开启休眠（自动挂早安催醒闹钟）。';
  const activeAlarms = (op?.eventAlarms || []).filter((a) => a.status === 'active');
  const alarmSummary = activeAlarms.length
    ? `\n当前进行中的催促闹钟：${activeAlarms.map((a) => `[${a.id}] (${a.tier}档) ${a.title}，下次 ${getBeijingTimeParts(a.nextFireAt).hhmm}`).join('；')}。若主人已回应/完成/取消某项，可调 \`cancel_alarm\` 结束它。`
    : '';
  const slotGuide = sched.allowBotAdjustSlots
    ? `\n- 自主调整作息权重：当你从聊天中得知主人的真实作息规律变化（如早起/熬夜/换班）时，可调 \`qq_owner_proactive_control(action="adjust_slot", slotIndex=0..5, tier="sleep|low|mid|high", reason="...")\` 微调对应 6 个时段的权重档位。`
    : '';

  return `【管理员私聊主动搭话与三档事件闹钟控制（工具：qq_owner_proactive_control）】
- 工具分工（避免重复建闹钟）：**每天/工作日循环的固定闹钟**用 \`qq_reminder_add\`；**一次性催促、早安催醒、约定陪你、临时嘱咐**统一用 \`qq_owner_proactive_control\`。
- 休眠控制：${sleepStatus}
- 三档事件催促闹钟（\`action="create_alarm"\`）：当主人让你提醒/催促某事，或约定稍后来陪你时，按以下权重创建闹钟：
  1. **低档 (tier="low")**：睡觉/早安催醒、不重要的事、或**没有明确时间信息**的嘱咐（如「待会叫我买烟」「明天要上班/上学但没说几点」）。到点发 1 条后每 ${sched.alarms.lowRepeatMin} 分钟追催。
  2. **中档 (tier="mid")**：**有明确时间前置**（如「十分钟后叫我去买烟」）或**明确时间/地点的正事**（如「明早 8 点叫我起床上班/上学」「下午 3 点出门」）。到点发 1 条后每 ${sched.alarms.midRepeatMin} 分钟追催。
  3. **高档 (tier="high")**：**仅限主人约定来陪你**（如「待会陪你」「等我忙完陪你」）。固定 ${sched.alarms.highDelayMin} 分钟计时，到点后每 ${sched.alarms.highRepeatMin} 分钟追催。${slotGuide}${alarmSummary}\n\n`;
}

/** 校验 6 时段是否完整覆盖 24 小时（返回缺失或重叠的小时列表） */
export function validateOwnerScheduleCoverage(slots = []) {
  const counts = new Array(24).fill(0);
  for (const s of (Array.isArray(slots) ? slots : [])) {
    for (let h = 0; h < 24; h++) {
      if (isHourInSlot(h, s.startHour, s.endHour)) counts[h] += 1;
    }
  }
  const missingHours = [];
  const overlapHours = [];
  for (let h = 0; h < 24; h++) {
    if (counts[h] === 0) missingHours.push(h);
    else if (counts[h] > 1) overlapHours.push(h);
  }
  return { ok: missingHours.length === 0 && overlapHours.length === 0, missingHours, overlapHours };
}

const SHORT_BUSY_RE = /(?:去洗澡|洗个澡|冲个澡|去洗漱)/i;
const FOCUS_BUSY_RE = /(?:在开会|去开会|有个会|在上课|去上课|在考试|去考试|在面试|去面试|在开车|在骑车|写代码|赶工|赶ddl|改bug|加班中|还在加班|正忙|先忙|忙完找你|打把游戏|打盘游戏|开黑中|打团本)/i;
const BUSY_RESOLVED_RE = /(?:忙完了|开完会|开完了|下课了|考完了|面完了|到家了|洗完了|洗好澡|搞定了|结束了|回来了|下班了)/i;
const HEALTH_OR_MOOD_RE = /(?:头疼|头痛|胃疼|胃痛|肚子疼|感冒|发烧|嗓子疼|不舒服|好累|累死|心累|烦死|好烦|焦虑|崩溃|失眠|没睡好|熬夜了|受委屈)/i;
const ERRAND_FOLLOWUP_RE = /(?:去洗澡|洗个澡|冲个澡|去吃饭|吃个饭|点外卖|做饭|在开会|去开会|去面试|去考试|在加班|赶工|赶ddl|下班路上|回家路上|在地铁|在高铁|去拿快递|出门一趟|看医生|去医院)/i;
const UNFINISHED_PROMISE_RE = /(?:待会聊|回头跟你说|等下给你看|晚点说|下次聊|先卖个关子)/i;

/**
 * 按情境与节律对主人私聊主动关怀进行事件分类（消除每次唤醒只会重复“我想你了”的同质化模板）：
 * 覆盖 6 类事件：busy_guard（忙碌免打扰）、follow_up（未完话头/身体情绪/事项回访）、
 * circadian_care（起床迷糊/睡前犯困/三餐节律关怀）、life_share（猫猫真实冲浪/日程生活分享）、
 * memory_echo（长期记忆旧事惦记）、long_absence_miss（久别想念撒娇），并自动对近期已用类别降权轮换。
 */
export function classifyOwnerProactiveEvent({
  nowTs = Date.now(),
  schedule = DEFAULT_OWNER_PROACTIVE_SCHEDULE,
  op = null,
  lastChatTime = 0,
  lastOwnerAt = 0,
  recentMessages = [],
  circadian = null,
  companionSnapshot = null,
  dailyScheduleSlot = null,
  memoryHint = '',
  duePromises = [],
  upcomingSpecialDays = [],
  todayFestival = undefined,
  claimedThought = null,
  dormantFact = null,
  transientUserState = null,
} = {}) {
  const bjNow = getBeijingTimeParts(nowTs);
  const effLastChat = Math.max(Number(lastChatTime) || 0, Number(lastOwnerAt) || 0);
  const elapsedMin = effLastChat > 0 ? Math.max(0, (nowTs - effLastChat) / 60_000) : 720;
  const ownerMessages = (Array.isArray(recentMessages) ? recentMessages : [])
    .filter((m) => m && !m.isSelf && String(m.plain || m.text || '').trim());
  const lastOwnerMsg = ownerMessages.length ? ownerMessages[ownerMessages.length - 1] : null;
  const lastOwnerText = String(lastOwnerMsg?.plain || lastOwnerMsg?.text || '').replace(/\s+/g, ' ').trim();
  const lastOwnerMsgTs = Number(lastOwnerMsg?.time || lastOwnerMsg?.at || lastOwnerAt || effLastChat || 0);
  const ownerElapsedMin = lastOwnerMsgTs > 0 ? Math.max(0, (nowTs - lastOwnerMsgTs) / 60_000) : elapsedMin;
  const recentOwnerCorpus = ownerMessages
    .slice(-3)
    .map((m) => String(m.plain || m.text || '').replace(/\s+/g, ' ').trim())
    .join(' ｜ ');

  const circ = circadian || resolveCircadianPhase(nowTs, {
    sleepWindow: deriveOwnerSleepWindow(schedule),
    isSleeping: Boolean(op?.isSleeping),
    lastWokeUpAt: Number(op?.lastWokeUpAt) || 0,
  });

  const topPromise = Array.isArray(duePromises) && duePromises.length > 0 ? duePromises[0] : null;
  // 0) 最高优先级硬锚点：未了约定账本已到期的承诺（允许穿透忙碌静默护栏准时提醒）
  if (topPromise && topPromise.content) {
    const actorDesc = topPromise.actor === 'bot' ? '你之前答应过主人' : '主人之前立下约定';
    return {
      category: 'due_promise',
      label: OWNER_PROACTIVE_EVENT_CATEGORIES.due_promise.label,
      score: 98,
      promiseId: Number(topPromise.id) || 0,
      summary: `${actorDesc}：「${topPromise.content}」，现在已经到约定的时间点啦`,
      recommendSilence: false,
      silenceReason: '',
      angleGuide: `围绕到期的约定「${topPromise.content}」自然开口提醒或兑现承诺，像真把他的话放在心上的身边人，简短温暖不机械。`,
      secondaryGuide: '顺口问一句进展或要不要帮忙，不施压。',
      circadian: circ,
    };
  }

  const recentCats = Array.isArray(op?.recentProactiveEvents)
    ? op.recentProactiveEvents.map((e) => e?.category).filter(Boolean)
    : (op?.lastProactiveCategory ? [String(op.lastProactiveCategory)] : []);
  const lastCat = recentCats.length ? recentCats[recentCats.length - 1] : '';
  const prevCat = recentCats.length >= 2 ? recentCats[recentCats.length - 2] : '';
  const unanswered = Math.max(0, Number(op?.unansweredProactiveCount) || 0);

  // 1) 忙碌免打扰静默护栏：主人刚明确表示去洗澡(<50m)或开会/上课/开车/赶工(<125m)，且尚未回报结束
  if (lastOwnerText && !BUSY_RESOLVED_RE.test(lastOwnerText)) {
    const shortBusyHit = SHORT_BUSY_RE.exec(lastOwnerText);
    const focusBusyHit = FOCUS_BUSY_RE.exec(lastOwnerText);
    if (shortBusyHit && ownerElapsedMin < 50) {
      return {
        category: 'busy_guard',
        label: OWNER_PROACTIVE_EVENT_CATEGORIES.busy_guard.label,
        summary: `主人约 ${Math.max(1, Math.round(ownerElapsedMin))} 分钟前提到「${shortBusyHit[0]}」，大概率还没忙完`,
        recommendSilence: true,
        silenceReason: `主人刚去「${shortBusyHit[0]}」不久，建议本轮安静陪伴不打扰`,
        angleGuide: '优先直接调用 qq_mark_read 保持安静陪伴；仅在确认时间已足够充裕且有紧急提醒时才轻声问一句。',
        secondaryGuide: '克制留白是最好的体贴，等下一轮或主人忙完回来再聊。',
        circadian: circ,
      };
    }
    if (focusBusyHit && ownerElapsedMin < 125) {
      return {
        category: 'busy_guard',
        label: OWNER_PROACTIVE_EVENT_CATEGORIES.busy_guard.label,
        summary: `主人约 ${Math.max(1, Math.round(ownerElapsedMin))} 分钟前提到「${focusBusyHit[0]}」，可能仍在专注中`,
        recommendSilence: true,
        silenceReason: `主人正在「${focusBusyHit[0]}」专注时段内，建议优先调用 qq_mark_read 不打断`,
        angleGuide: '请优先调用 qq_mark_read 安静陪伴，不要在主人开会/上课/开车/赶工中途发消息打断。',
        secondaryGuide: '若从上下文判断已经结束，也只发极简半句轻声确认，绝不连环追问。',
        circadian: circ,
      };
    }
  }

  const candidates = [];
  const ymdNow = toBeijingYmd(nowTs);
  const todaySpecial = (Array.isArray(upcomingSpecialDays) ? upcomingSpecialDays : [])
    .find((d) => d && d.daysUntil === 0 && d.title);
  const effFestival = todayFestival !== undefined ? todayFestival : getUpcomingMajorFestival(nowTs, 0);
  const festToday = (effFestival && effFestival.daysUntil === 0 && Array.isArray(effFestival.festivals) && effFestival.festivals.length > 0)
    ? effFestival
    : null;
  if (todaySpecial || festToday) {
    const tagLabel = todaySpecial ? todaySpecial.title : festToday.festivals[0];
    const greetTag = `${ymdNow.year}-${ymdNow.month}-${ymdNow.day}:${tagLabel}`;
    if (op?.lastSpecialDayGreetTag !== greetTag) {
      const isPersonalDay = Boolean(todaySpecial);
      candidates.push({
        category: 'special_day',
        label: OWNER_PROACTIVE_EVENT_CATEGORIES.special_day.label,
        score: isPersonalDay ? 96 : 89,
        specialDayGreetTag: greetTag,
        summary: isPersonalDay
          ? (todaySpecial.countdownText || `今天是${todaySpecial.title}`)
          : `${festToday.label}，适合送上今日专属节令问候`,
        recommendSilence: false,
        silenceReason: '',
        angleGuide: isPersonalDay
          ? `今天是「${todaySpecial.title}」，真诚自然地送上你的专属祝福与偏爱（1~2 句话，像真把日子记在心上的身边人）。`
          : `${festToday.label}，结合节日氛围随口问候主人怎么过或吃点什么好（轻快温暖，别背群发祝福语）。`,
        secondaryGuide: '保持专属亲昵感，一句点到即止，今天只祝贺这一次。',
        circadian: circ,
      });
    }
  }
  if (claimedThought && claimedThought.title) {
    const thCat = OWNER_PROACTIVE_EVENT_CATEGORIES[claimedThought.category] ? claimedThought.category : 'life_share';
    candidates.push({
      category: thCat,
      label: OWNER_PROACTIVE_EVENT_CATEGORIES[thCat].label,
      score: Math.max(89, Number(claimedThought.priority) || 91),
      outboxId: claimedThought.id,
      promiseId: Number(claimedThought.promiseId) || 0,
      summary: `待发思绪信箱：「${claimedThought.title}」`,
      recommendSilence: false,
      silenceReason: '',
      angleGuide: claimedThought.angle || `围绕你刚攒下的这条小思绪「${claimedThought.title}」自然跟主人聊一句。`,
      secondaryGuide: '像随手发消息一样轻快自然，不用逼问回复。',
      circadian: circ,
    });
  }
  const pushCandidate = (catKey, baseScore, summary, angleGuide, secondaryGuide) => {
    let score = baseScore;
    if (catKey === lastCat) score -= 20;
    else if (catKey === prevCat) score -= 8;
    candidates.push({
      category: catKey,
      label: OWNER_PROACTIVE_EVENT_CATEGORIES[catKey]?.label || catKey,
      score,
      summary,
      recommendSilence: false,
      silenceReason: '',
      angleGuide,
      secondaryGuide,
      circadian: circ,
    });
  };

  // 2) 未完话头与状态回访 (follow_up)
  const healthHit = HEALTH_OR_MOOD_RE.exec(recentOwnerCorpus);
  const errandHit = ERRAND_FOLLOWUP_RE.exec(lastOwnerText || recentOwnerCorpus);
  const promiseHit = UNFINISHED_PROMISE_RE.exec(recentOwnerCorpus);
  if (healthHit && ownerElapsedMin >= 35 && ownerElapsedMin <= 18 * 60) {
    pushCandidate(
      'follow_up',
      94,
      `主人之前提到「${healthHit[0]}」（距今约 ${formatElapsedZh(lastOwnerMsgTs, nowTs)}），适合温柔回访身体或心情状态`,
      `围绕主人之前说的「${healthHit[0]}」自然关心一句现在好点没、有没有休息或喝热水，语气软一点、别像查户口。`,
      '顺带提一句你在旁边安静陪着他，不给回复压力。',
    );
  } else if (errandHit && ownerElapsedMin >= 50 && ownerElapsedMin <= 10 * 60) {
    pushCandidate(
      'follow_up',
      90,
      `主人之前去「${errandHit[0]}」已过去 ${formatElapsedZh(lastOwnerMsgTs, nowTs)}，时间上差不多忙完了`,
      `自然顺着上次「${errandHit[0]}」的话头轻声问一句忙完啦、顺不顺利或到家没（1 句话即可）。`,
      '如果上次他还聊到一半别的事，可以顺手接上半句。',
    );
  } else if (promiseHit && ownerElapsedMin >= 40 && ownerElapsedMin <= 14 * 60) {
    pushCandidate(
      'follow_up',
      88,
      `上次聊天留了未完话头「${promiseHit[0]}」，适合自然接续`,
      `歪头提醒或好奇追问一下上次他说「${promiseHit[0]}」那件事，像熟人记着约定一样自然开口。`,
      '若怕他还在忙，补半句“不急，空了再跟我讲”。',
    );
  }

  // 3) 作息节律与三餐/睡前过渡关怀 (circadian_care)
  const bjMin = bjNow.hour * 60 + bjNow.minute;
  const lastChatBj = effLastChat > 0 ? getBeijingTimeParts(effLastChat) : null;
  const isFirstMorningToday = !lastChatBj
    || lastChatBj.year !== bjNow.year
    || lastChatBj.month !== bjNow.month
    || lastChatBj.day !== bjNow.day
    || lastChatBj.hour < 6;
  if (circ.phase === 'waking' && elapsedMin >= 40) {
    pushCandidate(
      'circadian_care',
      86,
      `你正处于【${circ.label}】（唤醒度 ${Math.round(circ.wakeProgress * 100)}%），适合带点刚睡醒揉眼睛的迷糊感打招呼`,
      `带着「${circ.label}」的软糯赖床感跟主人冒个泡（比如刚睡醒揉眼睛、找早饭吃或问主人醒了没），字句慢半拍。`,
      '顺口提一件今天想干的小事，保持松弛。',
    );
  } else if (circ.phase === 'drowsy' && elapsedMin >= 45) {
    pushCandidate(
      'circadian_care',
      84,
      `夜深进入【${circ.label}】（困意 ${Math.round(circ.drowsiness * 100)}%），适合打着哈欠轻声夜聊或提醒早点休息`,
      `带着「${circ.label}」的困倦软糯语气冒个泡（如打哈欠、缩被窝玩手机、小声问主人睡没睡或叮嘱别熬太晚）。`,
      '字数一定要短促轻软，像困迷糊时随手发的一条消息。',
    );
  } else if (bjMin >= 450 && bjMin <= 615 && isFirstMorningToday) {
    pushCandidate(
      'circadian_care',
      82,
      `今天上午首次主动冒泡（${bjNow.hhmm}），适合开启新一天的元气早安或早餐话题`,
      '自然跟主人道个早安或问问上午忙不忙、早饭吃了什么，开启今天的第一句互动。',
      '也可以顺口吐槽一下早起或分享你刚准备干嘛。',
    );
  } else if ((bjMin >= 700 && bjMin <= 810 || bjMin >= 1060 && bjMin <= 1180) && elapsedMin >= 60) {
    const mealTag = bjMin < 900 ? '午饭/午休点' : '傍晚饭点/下班点';
    pushCandidate(
      'circadian_care',
      78,
      `当前恰逢北京时间 ${bjNow.hhmm}（${mealTag}），适合自然问候吃饭或喘口气`,
      `结合当下${mealTag}随口问问主人吃没吃、忙完手头这一阵没，或者纠结一下吃什么好。`,
      '语气像平时一起吃饭唠嗑的身边人，别像定时打卡闹钟。',
    );
  }

  // 4) 猫猫日常与冲浪见闻分享 (life_share —— 零回复压力，尤其适合上一条未回或需要换口味时)
  const realAct = companionSnapshot?.schedule?.realActivityActive
    ? String(companionSnapshot.schedule.realActivity?.activity || '').trim()
    : '';
  const dailyAct = String(dailyScheduleSlot?.activity || companionSnapshot?.schedule?.currentSlot?.activity || '').trim();
  const dailyScene = String(dailyScheduleSlot?.scene || '').trim();
  if (realAct) {
    pushCandidate(
      'life_share',
      unanswered >= 1 ? 92 : 87,
      `你刚刚有真实冲浪/听歌动态「${realAct}」，非常适合随手分享给主人`,
      `像看到好玩的东西第一时间想发给最亲的人一样，用 1~2 句话随手跟主人分享或吐槽你刚看的「${realAct}」，不用硬逼他回答问题。`,
      '带上你自己的真实小反应（好笑/好听/离谱），绝不报流水账。',
    );
  } else if (dailyAct) {
    const sceneSuffix = dailyScene ? `（在${dailyScene}）` : '';
    pushCandidate(
      'life_share',
      unanswered >= 1 ? 85 : 74,
      `你此刻正在「${dailyAct}」${sceneSuffix}，适合低压力分享生活切片`,
      `以你自己此刻正在做的「${dailyAct}」${sceneSuffix}为切入点，随手给主人发一条零压力的日常小动态或小吐槽（不用每次都用疑问句收尾）。`,
      '自然流露一点此刻的心情或偷懒小细节，禁止说“根据我的日程”。',
    );
  }

  // 5) 记忆回响与沉睡记忆拾起 (memory_echo)
  const dormantContent = dormantFact?.content ? String(dormantFact.content).trim() : '';
  const cleanMem = String(memoryHint || dormantContent || '').replace(/\s+/g, ' ').trim().slice(0, 110);
  if (cleanMem && elapsedMin >= 110) {
    const isDormant = !memoryHint && Boolean(dormantContent);
    pushCandidate(
      'memory_echo',
      isDormant ? 80 : 77,
      `结合${isDormant ? '沉睡记忆拾起' : '记忆线索'}「${cleanMem}」触发自然惦记`,
      `突然想起和主人有关的这件旧事/喜好（参考：${cleanMem}），顺嘴提一句或问个近况，像平时脑子里装着他的事一样自然。`,
      '只挑其中一个小切口随口一提，不要把整条记忆背诵出来。',
    );
  }

  const activeTransient = getActiveTransientUserState(transientUserState || op?.transientUserState, nowTs);
  if (activeTransient && elapsedMin >= 35 && !candidates.some((c) => c.category === 'follow_up')) {
    pushCandidate(
      'follow_up',
      83,
      `近 2 小时主人瞬时状态镜像为【${activeTransient.tag}】（「${activeTransient.snippet}」）`,
      `结合主人刚才【${activeTransient.tag}】的状态自然轻声问候半句（1句话即可，零压力）。`,
      '保持松弛体贴，不查户口。',
    );
  }

  // 6) 久别想念与粘人撒娇 (long_absence_miss —— 留给真正隔了挺久或晚间高好感时段，好钢用在刀刃上)
  if (elapsedMin >= 210 || (bjNow.hour >= 20 && elapsedMin >= 90)) {
    pushCandidate(
      'long_absence_miss',
      elapsedMin >= 360 ? 86 : 76,
      `距上次互动已过 ${formatElapsedZh(effLastChat, nowTs)}，适合流露想念与亲昵撒娇`,
      '自然带上角色卡里对主人的专属亲昵称呼，坦率表达突然有点想他了、过来蹭蹭冒个泡，再顺口问他在忙啥。',
      '每次换不同的撒娇细节或小动作描写，别复读上一次的原话。',
    );
  }

  if (candidates.length === 0) {
    pushCandidate(
      'long_absence_miss',
      70,
      '到达当前时段主动关怀窗口，可根据上下文自由选择亲昵问候或日常小分享',
      '带上对主人的亲昵称呼轻声冒个泡，接续上次没聊完的话头或分享一句此刻的小日常。',
      '若觉得刚聊完没多久、没有自然话头，直接调用 qq_mark_read 安静陪伴即可。',
    );
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0];
}

/** 构建主动搭话“事件分类驱动 + 连续三态节律”隐形指令 Prompt */
export function buildOwnerProactivePrompt({
  sessionKey = '',
  nowTs = Date.now(),
  slotName = '',
  tierLabel = '',
  isTempActive = false,
  lastChatTime = 0,
  lastOwnerAt = 0,
  lastAiAt = 0,
  recentMessages = [],
  proactiveEvent = null,
  schedule = DEFAULT_OWNER_PROACTIVE_SCHEDULE,
  op = null,
  companionSnapshot = null,
  dailyScheduleSlot = null,
  memoryHint = '',
  duePromises = [],
  dormantFact = null,
  transientUserState = null,
} = {}) {
  const cleanKey = String(sessionKey || '').trim();
  const keyHeaderLine = cleanKey ? `目标会话 key：${cleanKey}\n` : '';
  const periodDesc = isTempActive
    ? `${slotName || '休眠时段'} · 临时活跃（${tierLabel || '中档'}）`
    : `${slotName || '当前时段'} · ${tierLabel || '中档'}`;
  const timeBlock = buildOwnerTimeSummaryBlock({ nowTs, lastChatTime, lastOwnerAt, lastAiAt, periodDesc });
  const historyBlock = formatRecentHistoryForOwnerProactive(recentMessages, 18);
  const activeTransient = getActiveTransientUserState(transientUserState || op?.transientUserState, nowTs);
  const ev = proactiveEvent || classifyOwnerProactiveEvent({
    nowTs,
    schedule,
    op,
    lastChatTime,
    lastOwnerAt,
    recentMessages,
    companionSnapshot,
    dailyScheduleSlot,
    memoryHint,
    duePromises,
    dormantFact,
    transientUserState: activeTransient,
  });
  const circ = ev.circadian;
  const circLine = circ && circ.phase !== 'awake'
    ? `\n当前生理作息过渡态：【${circ.label}】（${circ.phase === 'waking' ? `清醒进度 ${Math.round(circ.wakeProgress * 100)}%` : `困意 ${Math.round(circ.drowsiness * 100)}%`}）—— ${circ.promptHint}`
    : '';
  const transientLine = activeTransient
    ? `\n主人近 2 小时瞬时状态镜像：【${activeTransient.tag}】（原话线索：「${activeTransient.snippet}」）`
    : '';
  const recentCats = Array.isArray(op?.recentProactiveEvents)
    ? op.recentProactiveEvents.slice(-3).map((e) => e.label || e.category).filter(Boolean)
    : [];
  const recentCatHint = recentCats.length
    ? `（近期已用切口：${recentCats.join(' → ')}，本次请换新角度避免套路化）`
    : '';
  const silenceLead = ev.recommendSilence
    ? `   - ⚠️ 【忙碌免打扰预警】${ev.silenceReason}。除非上下文明确显示他已经结束，否则请直接调用 qq_mark_read${cleanKey ? `(key="${cleanKey}")` : ''} 安静收尾！\n`
    : '';

  return `[系统指令 - 主动消息触发]
${keyHeaderLine}${timeBlock}${circLine}${transientLine}

【最近聊天记录（带北京时间）】
${historyBlock}

【本次主动关怀事件分类】${ev.label}（${ev.category}）${recentCatHint}
- 触发依据：${ev.summary}

现在已到达当前作息时段的主动检查时间，请你结合上面的时间差、事件分类、聊天记录与记忆，自主决定现在是否给主人发一条消息：

1. 先判断是否保持沉默（宁缺毋滥，克制不粘腻）：
${silenceLead}   - 如果主人最后一句说去洗澡、开会、上课、开车、打游戏、休息或正忙且时间尚短，或者距离上次互动还没什么自然话头，请直接调用 qq_mark_read${cleanKey ? `(key="${cleanKey}")` : ''} 安静陪伴结束回合。

2. 若决定开口，请围绕本次事件分类切入（避免每次千篇一律只说“我想你了”）：
   - 首选切口（${ev.label}）：${ev.angleGuide}
   - 备选补充：${ev.secondaryGuide}${circ && circ.phase !== 'awake' ? `\n   - 作息质感约束：此刻你处于「${circ.label}」，字句务必贴合${circ.shortHint}的生理状态。` : ''}

3. 严禁事项：
   - 绝对不要机械复读你上一条主动消息的原话或句式。
   - 严禁出现任何道德绑架或索取式幽怨话术（如“你是不是烦我了/怎么一直不理我/我一直在等你回消息”），保持独立轻盈的陪伴感。
   - 控制在 1~2 句话以内，像随手发${cleanKey.startsWith('wechat:') ? '微信' : ' QQ '}一样自然亲近，严禁长篇大论。
   - 决定发言则用 qq_send_message${cleanKey ? `(key="${cleanKey}", ...)` : ''} 发送（可附 throughSeq 一步收尾）；决定不打扰则仅调用 qq_mark_read${cleanKey ? `(key="${cleanKey}")` : ''} 结束回合。`;
}

/** 构建三档事件催促闹钟（含早安催醒）触发 Prompt */
export function buildOwnerAlarmPrompt({
  sessionKey = '',
  alarm,
  nowTs = Date.now(),
  lastChatTime = 0,
  lastOwnerAt = 0,
  lastAiAt = 0,
  recentMessages = [],
  circadian = null,
} = {}) {
  const cleanKey = String(sessionKey || '').trim();
  const keyHeaderLine = cleanKey ? `目标会话 key：${cleanKey}\n` : '';
  const keyArgHint = cleanKey ? `key="${cleanKey}", ` : '';
  const tierLabel = alarm.tier === 'high' ? '高档（约定陪你）' : (alarm.tier === 'mid' ? '中档（明确时间正事）' : '低档（轻提醒/早安催醒）');
  const isFirst = (alarm.nagCount || 0) <= 1;
  const timeBlock = buildOwnerTimeSummaryBlock({
    nowTs,
    lastChatTime,
    lastOwnerAt,
    lastAiAt,
    periodDesc: `事件闹钟 · ${tierLabel}`,
  });
  const historyBlock = formatRecentHistoryForOwnerProactive(recentMessages, 12);
  const nagHint = isFirst
    ? '这是本次闹钟的【首次提醒】。'
    : `这是第 ${alarm.nagCount} 次追催（上一次提醒后主人还没回复，每隔 ${alarm.repeatMin} 分钟追催一次，上限 ${alarm.maxNagCount} 次）。请结合上下文与记忆自然换一种口吻催一催，不要机械复读上一句！`;
  const circTone = (circadian && circadian.phase !== 'awake')
    ? `（你此刻自身也处于「${circadian.label}」状态：${circadian.shortHint}，可自然融入语气中）`
    : '';

  const kindGuide = alarm.kind === 'morning'
    ? (isFirst
      ? `请用符合你人设的语气，给主人发一句轻柔的早安或问醒了没（1~2 句话）${circTone}。`
      : `早安发完后主人还没回，请结合记忆或上下文轻声催醒、或者自然撒个娇/问是不是赖床了（1~2 句话，不要机械复读）${circTone}。`)
    : `提醒事项：「${alarm.title}」。请用符合你人设的熟人语气自然提醒/催促主人（1~2 句话，不要像冷冰冰的系统通知）${circTone}。`;

  return `[系统指令 - 三档事件闹钟触发]
${keyHeaderLine}${timeBlock}
闹钟 ID：${alarm.id}
闹钟权重：${tierLabel}
事项内容：${alarm.title}
提醒进度：${nagHint}

【最近聊天记录（带北京时间）】
${historyBlock}

${kindGuide}
请调用 qq_send_message(${keyArgHint}...) 发送给主人（带 throughSeq 收尾）；如果从记录里发现主人其实已经完成或取消了这件事，请调用 qq_owner_proactive_control(${keyArgHint}action="cancel_alarm", alarmId="${alarm.id}") 并 qq_mark_read(${cleanKey ? `key="${cleanKey}"` : ''}) 结束。`;
}
