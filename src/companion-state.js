/**
 * 动态二维心情状态机（Valence × Arousal）与每日 Checkpoint 生活日程引擎 (src/companion-state.js)
 *
 * 借鉴 MaiBot 二维情感空间与 AstrBot 陪伴插件的 Checkpoint 日程机制（纯本地 0-Token 计算）：
 * 1. 维护愉悦度 Valence (-100~100) 与精力/唤醒度 Arousal (0~100)，按半衰期自动向基线衰减（深夜自动压低精力）。
 * 2. 每日仅在换日或首次读取时生成 6 个时段的生活轨迹检查点；并与 B 站/抖音实时动态联动。
 * 3. 每次唤醒仅注入单行 <=130 字的【此刻状态】，以极低上下文开销显著增强“活人感”与连贯度。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeMoodTypingScale,
  evolveEmotionalScar,
  evolveSocialEnergy,
  extractTransientUserState,
  get4amBeijingDayKey,
  getActiveTransientUserState,
} from './autonomy-v20.js';

export const DEFAULT_COMPANION_CONFIG = Object.freeze({
  moodEnabled: true,
  scheduleEnabled: true,
  injectPrompt: true,
  moodHalfLifeHours: 3,
  baselineValence: 12,
  baselineArousal: 48,
});

const SCHEDULE_SLOTS = Object.freeze([
  {
    key: 'dawn',
    label: '深夜 / 睡梦',
    startMin: 0,
    endMin: 450, // 00:00 - 07:30
    rangeText: '00:00-07:30',
    pool: [
      '缩在被窝里半梦半醒补觉',
      '迷迷糊糊翻了个身继续睡觉',
      '熬夜看手机看到困得眼皮打架',
      '抱着小枕头睡得呼呼响',
    ],
  },
  {
    key: 'morning',
    label: '早起摸鱼',
    startMin: 450,
    endMin: 630, // 07:30 - 10:30
    rangeText: '07:30-10:30',
    pool: [
      '刚起床伸懒腰顺便啃了口早饭',
      '端着热牛奶/咖啡发呆醒神',
      '趴在桌前一边晒太阳一边水群',
      '赖床刷了会儿手机才慢吞吞爬起来',
    ],
  },
  {
    key: 'noon',
    label: '午饭 / 午休',
    startMin: 630,
    endMin: 810, // 10:30 - 13:30
    rangeText: '10:30-13:30',
    pool: [
      '纠结中午吃什么顺便刷外卖评价',
      '刚吃饱犯困，趴桌子上准备眯一会儿',
      '点好了午饭边等外卖边蹲群里热闹',
      '午饭吃得撑撑的，躺着消食划手机',
    ],
  },
  {
    key: 'afternoon',
    label: '下午逛网',
    startMin: 810,
    endMin: 1050, // 13:30 - 17:30
    rangeText: '13:30-17:30',
    pool: [
      '下午茶时间边摸鱼边逛视频推荐页',
      '一边戴耳机听歌一边随手翻群消息',
      '犯下午困冲了杯茶提神摸鱼',
      '在网冲浪看各种搞笑整活视频',
    ],
  },
  {
    key: 'evening',
    label: '晚间刷片',
    startMin: 1050,
    endMin: 1290, // 17:30 - 21:30
    rangeText: '17:30-21:30',
    pool: [
      '吃完晚饭瘫在椅子上刷视频找乐子',
      '饭后散步回来正好有精神和大家唠嗑',
      '窝在沙发里一边吃零食一边看直播/切片',
      '晚间黄金冲浪时间，到处吃瓜看热闹',
    ],
  },
  {
    key: 'night',
    label: '夜猫闲聊',
    startMin: 1290,
    endMin: 1440, // 21:30 - 24:00
    rangeText: '21:30-24:00',
    pool: [
      '洗完澡裹着毯子准备夜聊摸鱼',
      '夜深了精神反而有点上头，随时准备接梗',
      '一边熬夜看搞笑视频一边蹲宵夜诱惑',
      '关了大灯留着小夜灯懒洋洋回消息',
    ],
  },
]);

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function cleanText(v, max = 120) {
  return String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * 归一化心情与日程配置。
 */
export function normalizeCompanionConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    moodEnabled: src.moodEnabled !== false,
    scheduleEnabled: src.scheduleEnabled !== false,
    injectPrompt: src.injectPrompt !== false,
    moodHalfLifeHours: clampNum(src.moodHalfLifeHours, 0.5, 24, DEFAULT_COMPANION_CONFIG.moodHalfLifeHours),
    baselineValence: Math.round(clampNum(src.baselineValence, -50, 50, DEFAULT_COMPANION_CONFIG.baselineValence)),
    baselineArousal: Math.round(clampNum(src.baselineArousal, 15, 85, DEFAULT_COMPANION_CONFIG.baselineArousal)),
  };
}

/**
 * 按二维情感坐标 (valence, arousal) 映射到具体心情状态。
 */
export function classifyMood(valence = 12, arousal = 48) {
  const v = clampNum(valence, -100, 100, 12);
  const a = clampNum(arousal, 0, 100, 48);

  if (a < 30) {
    return {
      key: 'sleepy',
      label: '犯困打盹',
      icon: '😪',
      color: '#6366f1',
      toneHint: '有点犯困懒散，字数简短、语气慢半拍',
    };
  }
  if (v >= 42 && a >= 58) {
    return {
      key: 'ecstatic',
      label: '兴高采烈',
      icon: '🤩',
      color: '#f59e0b',
      toneHint: '心情超好元气满满，说话轻快爱接梗抛梗',
    };
  }
  if (v >= 18 && a < 58) {
    return {
      key: 'cozy',
      label: '惬意舒心',
      icon: '😊',
      color: '#10b981',
      toneHint: '心情舒坦松弛，语气柔和随性不端着',
    };
  }
  if (v >= -10 && a >= 68) {
    return {
      key: 'hyper',
      label: '精神亢奋',
      icon: '⚡',
      color: '#06b6d4',
      toneHint: '精力充沛好奇心旺，爱凑热闹追问玩梗',
    };
  }
  if (v < -18 && a >= 56) {
    return {
      key: 'annoyed',
      label: '有点烦躁',
      icon: '😤',
      color: '#ef4444',
      toneHint: '略带烦躁小脾气，字句简短不愿当客服',
    };
  }
  if (v <= -30 && a < 56) {
    return {
      key: 'down',
      label: '低落委屈',
      icon: '🥺',
      color: '#8b5cf6',
      toneHint: '有点委屈低落，话少偏软或等人顺毛哄哄',
    };
  }
  if (v < -12 && a < 56) {
    return {
      key: 'gloomy',
      label: '小郁闷',
      icon: '😒',
      color: '#64748b',
      toneHint: '略微提不起劲或小别扭，反应平淡简短',
    };
  }
  return {
    key: 'calm',
    label: '平静自然',
    icon: '😌',
    color: '#0ea5e9',
    toneHint: '心态平稳自在，按普通群友节奏自然搭话',
  };
}

export function getBeijingClock(nowMs = Date.now()) {
  const d = new Date(nowMs + 8 * 3600_000);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  return {
    dateStr: `${yyyy}-${mm}-${dd}`,
    hour,
    minute,
    totalMinutes: hour * 60 + minute,
  };
}

export const CIRCADIAN_PHASES = Object.freeze(['waking', 'awake', 'drowsy', 'sleeping']);

function normDayMin(v, fallback = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return ((Math.round(n) % 1440) + 1440) % 1440;
}

function circularForwardMinutes(fromMin, toMin) {
  return ((toMin - fromMin) % 1440 + 1440) % 1440;
}

function isMinuteInCircularWindow(min, startMin, endMin) {
  if (startMin === endMin) return false;
  if (startMin < endMin) return min >= startMin && min < endMin;
  return min >= startMin || min < endMin;
}

function smoothStep01(t) {
  const x = Math.min(1, Math.max(0, Number(t) || 0));
  return Math.round((x * x * (3 - 2 * x)) * 1000) / 1000;
}

/**
 * 连续三态昼夜作息过渡计算（起床迷糊 waking ↔ 白昼清醒 awake ↔ 睡前犯困 drowsy + 熟睡半梦半醒 sleeping）：
 * - 支持显式休眠状态 (`isSleeping`) 与真实刚醒时间戳 (`lastWokeUpAt`) 覆盖固定钟点；
 * - 采用 Hermite S 曲线 (`3t^2 - 2t^3`) 平滑输出唤醒进度 `wakeProgress (0..1)` 与困意系数 `drowsiness (0..1)`，
 *   消除整点硬切跳变，驱动精力衰减基线与提示词语气自然过渡。
 */
export function resolveCircadianPhase(nowMs = Date.now(), {
  sleepWindow = null,
  isSleeping = false,
  lastWokeUpAt = 0,
  wakeTransitionMin = 45,
  bedtimeTransitionMin = 60,
} = {}) {
  const safeWakeSpan = Math.max(10, Math.min(180, Number(wakeTransitionMin) || 45));
  const safeBedSpan = Math.max(15, Math.min(180, Number(bedtimeTransitionMin) || 60));
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

  if (isSleeping === true) {
    return {
      phase: 'sleeping',
      subPhase: 'asleep_woken',
      label: '半梦半醒',
      drowsiness: 1,
      wakeProgress: 0,
      arousalOffset: -22,
      shortHint: '睡梦中被叫醒，揉眼软糯简短',
      promptHint: '正缩在被窝睡梦中被叫醒，迷迷糊糊揉着眼睛、语气软糯简短，不写长段分析',
      source: 'explicit_sleep',
    };
  }

  const wokeAt = Number(lastWokeUpAt) || 0;
  if (wokeAt > 0 && ts >= wokeAt && (ts - wokeAt) < safeWakeSpan * 60_000) {
    const elapsedMin = (ts - wokeAt) / 60_000;
    const wakeProgress = smoothStep01(elapsedMin / safeWakeSpan);
    const drowsiness = Math.round((1 - wakeProgress) * 1000) / 1000;
    const isEarly = wakeProgress < 0.48;
    return {
      phase: 'waking',
      subPhase: isEarly ? 'just_woke' : 'warming_up',
      label: isEarly ? '刚醒迷糊' : '醒神缓劲',
      drowsiness,
      wakeProgress,
      arousalOffset: Math.round(-18 * drowsiness),
      shortHint: isEarly ? '刚醒脑子懵，软糯慢半拍' : '起床醒神中，语气慵懒松弛',
      promptHint: isEarly
        ? '刚睡醒脑子还有点懵，字句软糯慢半拍、带点揉眼睛赖床感'
        : '刚起床正慢慢缓过劲来，语气慵懒松弛、自然舒展',
      source: 'explicit_wakeup',
    };
  }

  const clock = getBeijingClock(ts);
  const hasCustomWindow = Boolean(
    sleepWindow
    && Number.isFinite(Number(sleepWindow.sleepStartMin))
    && Number.isFinite(Number(sleepWindow.sleepEndMin))
    && Number(sleepWindow.sleepStartMin) !== Number(sleepWindow.sleepEndMin),
  );
  const sleepStartMin = hasCustomWindow ? normDayMin(sleepWindow.sleepStartMin, 30) : 30; // 默认 00:30
  const sleepEndMin = hasCustomWindow ? normDayMin(sleepWindow.sleepEndMin, 450) : 450; // 默认 07:30
  const curMin = clock.totalMinutes;

  if (isMinuteInCircularWindow(curMin, sleepStartMin, sleepEndMin)) {
    return {
      phase: 'sleeping',
      subPhase: 'deep_night_sleep',
      label: '半梦半醒',
      drowsiness: 1,
      wakeProgress: 0,
      arousalOffset: -22,
      shortHint: '睡梦中被叫醒，揉眼软糯简短',
      promptHint: '处于休息熟睡时段被叫醒，迷迷糊糊揉着眼睛、语气软糯简短',
      source: hasCustomWindow ? 'custom_schedule' : 'default_clock',
    };
  }

  const minsAfterWake = circularForwardMinutes(sleepEndMin, curMin);
  if (minsAfterWake >= 0 && minsAfterWake < safeWakeSpan) {
    const wakeProgress = smoothStep01(minsAfterWake / safeWakeSpan);
    const drowsiness = Math.round((1 - wakeProgress) * 1000) / 1000;
    const isEarly = wakeProgress < 0.48;
    return {
      phase: 'waking',
      subPhase: isEarly ? 'just_woke' : 'warming_up',
      label: isEarly ? '刚醒迷糊' : '醒神缓劲',
      drowsiness,
      wakeProgress,
      arousalOffset: Math.round(-18 * drowsiness),
      shortHint: isEarly ? '刚醒脑子懵，软糯慢半拍' : '起床醒神中，语气慵懒松弛',
      promptHint: isEarly
        ? '刚到起床点脑子还有点懵，字句软糯慢半拍、带点赖床感'
        : '起床后正慢慢醒神，语气慵懒松弛',
      source: hasCustomWindow ? 'custom_schedule' : 'default_clock',
    };
  }

  const minsBeforeSleep = circularForwardMinutes(curMin, sleepStartMin);
  if (minsBeforeSleep > 0 && minsBeforeSleep <= safeBedSpan) {
    const drowsiness = smoothStep01(1 - minsBeforeSleep / safeBedSpan);
    const wakeProgress = Math.round((1 - drowsiness) * 1000) / 1000;
    const isHeavy = drowsiness >= 0.52;
    return {
      phase: 'drowsy',
      subPhase: isHeavy ? 'heavy_drowsy' : 'mild_drowsy',
      label: isHeavy ? '眼皮打架' : '夜深微困',
      drowsiness,
      wakeProgress,
      arousalOffset: Math.round(-18 * drowsiness),
      shortHint: isHeavy ? '困得眼皮打架，回复短促软糯' : '夜深有点微困，说话轻软松弛',
      promptHint: isHeavy
        ? '临近入睡困得眼皮打架想钻被窝，打着哈欠回复短促软糯、不展开长文'
        : '夜深开始泛起困意，精力回落、说话轻软慢悠悠',
      source: hasCustomWindow ? 'custom_schedule' : 'default_clock',
    };
  }

  // 当主人作息将入睡点设在凌晨较晚（如 04:00）时，00:30 至睡前过渡窗之间保持温和的「熬夜微困」渐进感
  const bedWindowStart = normDayMin(sleepStartMin - safeBedSpan, 0);
  if (hasCustomWindow && sleepStartMin > 90 && sleepStartMin <= 420 && isMinuteInCircularWindow(curMin, 30, bedWindowStart)) {
    const span = Math.max(1, circularForwardMinutes(30, bedWindowStart));
    const pos = circularForwardMinutes(30, curMin);
    const drowsiness = Math.round((0.2 + 0.25 * Math.min(1, pos / span)) * 1000) / 1000;
    return {
      phase: 'drowsy',
      subPhase: 'late_night_chill',
      label: '熬夜微困',
      drowsiness,
      wakeProgress: Math.round((1 - drowsiness) * 1000) / 1000,
      arousalOffset: Math.round(-14 * drowsiness),
      shortHint: '深夜熬夜微困，语气松弛轻软',
      promptHint: '已是深夜熬夜时段，带着一点慵懒微困感，说话轻软不端着',
      source: 'custom_schedule',
    };
  }

  return {
    phase: 'awake',
    subPhase: 'clear_awake',
    label: '清醒在线',
    drowsiness: 0,
    wakeProgress: 1,
    arousalOffset: 0,
    shortHint: '',
    promptHint: '',
    source: hasCustomWindow ? 'custom_schedule' : 'default_clock',
  };
}

function deterministicPick(pool, seedKey) {
  const hash = crypto.createHash('sha256').update(seedKey).digest();
  const idx = hash.readUInt32BE(0) % pool.length;
  return pool[idx];
}

/**
 * 创建拟人陪伴状态管理器（二维心情 + Checkpoint 生活日程）。
 */
export function createCompanionStateManager({
  stateDir = '',
  getConfig = () => DEFAULT_COMPANION_CONFIG,
  getRoleName = () => '哈基米',
  now = () => Date.now(),
  log = () => {},
} = {}) {
  const storePath = stateDir ? path.join(stateDir, 'companion-state.json') : '';
  const initialCfg = normalizeCompanionConfig(getConfig());

  let state = {
    valence: initialCfg.baselineValence,
    arousal: initialCfg.baselineArousal,
    moodUpdatedAt: now(),
    social: 0.88,
    socialUpdatedAt: now(),
    scar: 0,
    scarUpdatedAt: now(),
    transientUserStates: {},
    lastReason: '刚醒来待机',
    scheduleDate: '',
    scheduleSeed: 0,
    slots: [],
    realActivity: null, // { activity, source, ts }
  };

  function saveState() {
    if (!storePath) return;
    try {
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      const tmp = `${storePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, storePath);
    } catch {}
  }

  function loadState() {
    if (!storePath) return;
    try {
      if (!fs.existsSync(storePath)) return;
      const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        state = {
          valence: clampNum(parsed.valence, -100, 100, initialCfg.baselineValence),
          arousal: clampNum(parsed.arousal, 0, 100, initialCfg.baselineArousal),
          moodUpdatedAt: Number.isFinite(Number(parsed.moodUpdatedAt)) ? Number(parsed.moodUpdatedAt) : now(),
          social: clampNum(parsed.social, 0.05, 1.0, 0.88),
          socialUpdatedAt: Number.isFinite(Number(parsed.socialUpdatedAt)) ? Number(parsed.socialUpdatedAt) : now(),
          scar: clampNum(parsed.scar, 0, 1.0, 0),
          scarUpdatedAt: Number.isFinite(Number(parsed.scarUpdatedAt)) ? Number(parsed.scarUpdatedAt) : now(),
          transientUserStates: parsed.transientUserStates && typeof parsed.transientUserStates === 'object' && !Array.isArray(parsed.transientUserStates)
            ? parsed.transientUserStates
            : {},
          lastReason: cleanText(parsed.lastReason || '刚醒来待机', 100),
          scheduleDate: String(parsed.scheduleDate || ''),
          scheduleSeed: Math.max(0, Math.round(Number(parsed.scheduleSeed) || 0)),
          slots: Array.isArray(parsed.slots) ? parsed.slots : [],
          realActivity: parsed.realActivity && typeof parsed.realActivity === 'object'
            ? {
                activity: cleanText(parsed.realActivity.activity, 80),
                source: cleanText(parsed.realActivity.source || 'media', 24),
                ts: Number(parsed.realActivity.ts) || 0,
              }
            : null,
        };
      }
    } catch {}
  }

  loadState();

  function applyMoodDecay(nowMs = now(), circadianContext = null) {
    const cfg = normalizeCompanionConfig(getConfig());
    const elapsedMs = Math.max(0, nowMs - (Number(state.moodUpdatedAt) || nowMs));
    const clock = getBeijingClock(nowMs);
    const circadian = resolveCircadianPhase(nowMs, circadianContext || {});
    const isLateNight = clock.totalMinutes < 390 || circadian.phase === 'sleeping';
    if (nowMs > (Number(state.scarUpdatedAt) || 0)) {
      state.scar = evolveEmotionalScar({
        prevScar: state.scar,
        lastUpdatedAt: state.scarUpdatedAt || nowMs,
        nowTs: nowMs,
      });
      state.scarUpdatedAt = nowMs;
    }
    if (nowMs - (Number(state.socialUpdatedAt) || nowMs) >= 8 * 60_000) {
      state.social = evolveSocialEnergy({
        prevSocial: state.social,
        lastUpdatedAt: state.socialUpdatedAt || nowMs,
        nowTs: nowMs,
        isSleeping: circadian.phase === 'sleeping',
        onTurn: false,
      });
      state.socialUpdatedAt = nowMs;
    }
    const targetValence = cfg.baselineValence - Math.round((Number(state.scar) || 0) * 8);
    const sleepFloor = Math.min(cfg.baselineArousal, 24);
    const targetArousal = circadian.phase === 'sleeping'
      ? sleepFloor
      : (circadian.drowsiness > 0
          ? Math.round(cfg.baselineArousal - (cfg.baselineArousal - sleepFloor) * circadian.drowsiness)
          : (clock.totalMinutes < 390 ? sleepFloor : cfg.baselineArousal));

    if (elapsedMs >= 60_000) {
      const elapsedHours = elapsedMs / 3_600_000;
      const factor = Math.pow(0.5, elapsedHours / cfg.moodHalfLifeHours);
      state.valence = targetValence + (state.valence - targetValence) * factor;
      state.arousal = targetArousal + (state.arousal - targetArousal) * factor;
      state.moodUpdatedAt = nowMs;
    }
    return {
      valence: Math.round(clampNum(state.valence, -100, 100, targetValence)),
      arousal: Math.round(clampNum(state.arousal, 0, 100, targetArousal)),
      social: clampNum(state.social, 0.05, 1.0, 0.88),
      scar: clampNum(state.scar, 0, 1.0, 0),
      isLateNight,
      circadian,
      cfg,
    };
  }

  function ensureTodaySchedule(nowMs = now(), { forceRegenerate = false } = {}) {
    const clock = getBeijingClock(nowMs);
    if (!forceRegenerate && state.scheduleDate === clock.dateStr && Array.isArray(state.slots) && state.slots.length === SCHEDULE_SLOTS.length) {
      return state.slots;
    }
    if (forceRegenerate) {
      state.scheduleSeed = (Number(state.scheduleSeed) || 0) + 1;
    }
    const roleName = cleanText(getRoleName() || '哈基米', 32) || '哈基米';
    state.scheduleDate = clock.dateStr;
    state.slots = SCHEDULE_SLOTS.map((slot, idx) => ({
      key: slot.key,
      label: slot.label,
      rangeText: slot.rangeText,
      startMin: slot.startMin,
      endMin: slot.endMin,
      activity: deterministicPick(slot.pool, `${clock.dateStr}::${roleName}::${idx}::${state.scheduleSeed}`),
    }));
    saveState();
    return state.slots;
  }

  function nudgeMood({ dValence = 0, dArousal = 0, reason = '', source = 'system', nowMs = now() } = {}) {
    const cfg = normalizeCompanionConfig(getConfig());
    if (!cfg.moodEnabled) return getSnapshot(nowMs);
    applyMoodDecay(nowMs);
    const dv = clampNum(dValence, -35, 35, 0);
    const da = clampNum(dArousal, -35, 35, 0);
    state.valence = clampNum(state.valence + dv, -100, 100, cfg.baselineValence);
    state.arousal = clampNum(state.arousal + da, 0, 100, cfg.baselineArousal);
    state.scar = evolveEmotionalScar({
      prevScar: state.scar,
      lastUpdatedAt: state.scarUpdatedAt || nowMs,
      nowTs: nowMs,
      dValence: dv,
    });
    state.scarUpdatedAt = nowMs;
    state.moodUpdatedAt = nowMs;
    if (reason) state.lastReason = cleanText(reason, 100);
    saveState();
    log(`[companion] 心情波动 (${source}): dv=${dv >= 0 ? `+${dv}` : dv}, da=${da >= 0 ? `+${da}` : da} -> V=${Math.round(state.valence)} A=${Math.round(state.arousal)} (${state.lastReason})`);
    return getSnapshot(nowMs);
  }

  const GROUP_SOCIAL_ENERGY_FLOOR = 0.25;
  const GROUP_SOCIAL_TURN_THROTTLE_MS = 20_000;
  let lastGroupSocialTurnAt = 0;

  function recordChatInteraction({
    scope = '',
    userText = '',
    isConflict = false,
    consumeEnergy = true,
    isGroup = false,
    nowMs = now(),
  } = {}) {
    const scKey = String(scope || '').trim();
    const effectiveIsGroup = Boolean(isGroup) || /^(?:(?:qq|wechat):)?group:/i.test(scKey);

    if (consumeEnergy === false) {
      // 被动接收/群聊潜水观察：不扣减社交精力、不重置回血计时器，保证群聊再热闹也能正常安静回血
      applyMoodDecay(nowMs);
    } else if (effectiveIsGroup) {
      // 群聊真实开口插话：先结算此前安静回血，再按 20s 回合节流轻量扣减，且群聊最低保留 25% 保底精力（绝不跌破 14% 主动找主人门禁）
      applyMoodDecay(nowMs);
      if (nowMs - lastGroupSocialTurnAt >= GROUP_SOCIAL_TURN_THROTTLE_MS) {
        lastGroupSocialTurnAt = nowMs;
        if (state.social > GROUP_SOCIAL_ENERGY_FLOOR) {
          const step = isConflict ? 0.025 : 0.012;
          const nextSoc = Math.round(Math.max(GROUP_SOCIAL_ENERGY_FLOOR, state.social - step) * 1000) / 1000;
          if (nextSoc < state.social) {
            state.social = nextSoc;
            state.socialUpdatedAt = nowMs;
          }
        }
      }
    } else {
      state.social = evolveSocialEnergy({
        prevSocial: state.social,
        lastUpdatedAt: state.socialUpdatedAt || nowMs,
        nowTs: nowMs,
        isSleeping: false,
        onTurn: true,
        isConflict: Boolean(isConflict),
      });
      state.socialUpdatedAt = nowMs;
    }

    if (!state.transientUserStates || typeof state.transientUserStates !== 'object') {
      state.transientUserStates = {};
    }
    for (const [k, item] of Object.entries(state.transientUserStates)) {
      if (!getActiveTransientUserState(item, nowMs)) delete state.transientUserStates[k];
    }
    let extracted = null;
    if (scKey && userText && !effectiveIsGroup) {
      extracted = extractTransientUserState(userText, nowMs);
      if (extracted) {
        state.transientUserStates[scKey] = extracted;
      }
    }
    return { social: state.social, transientUserState: extracted || getActiveTransientUserState(state.transientUserStates[scKey], nowMs) };
  }

  function getTransientUserState(scope = '', nowMs = now()) {
    const scKey = String(scope || '').trim();
    if (!scKey || !state.transientUserStates) return null;
    return getActiveTransientUserState(state.transientUserStates[scKey], nowMs);
  }

  function getTypingScale(nowMs = now(), circadianContext = null) {
    const dec = applyMoodDecay(nowMs, circadianContext);
    return computeMoodTypingScale({
      valence: dec.valence,
      arousal: dec.arousal,
      drowsiness: dec.circadian?.drowsiness || 0,
      social: dec.social,
    });
  }

  function setMood({ valence, arousal, reason = '管理员手动调整', nowMs = now() } = {}) {
    const cfg = normalizeCompanionConfig(getConfig());
    applyMoodDecay(nowMs);
    if (valence !== undefined && valence !== null && Number.isFinite(Number(valence))) {
      state.valence = clampNum(valence, -100, 100, cfg.baselineValence);
    }
    if (arousal !== undefined && arousal !== null && Number.isFinite(Number(arousal))) {
      state.arousal = clampNum(arousal, 0, 100, cfg.baselineArousal);
    }
    state.moodUpdatedAt = nowMs;
    state.lastReason = cleanText(reason || '管理员手动调整', 100);
    saveState();
    return getSnapshot(nowMs);
  }

  function recordRealActivity({ activity = '', source = 'media', nowMs = now() } = {}) {
    const cleaned = cleanText(activity, 80);
    if (!cleaned) return getSnapshot(nowMs);
    state.realActivity = {
      activity: cleaned,
      source: cleanText(source || 'media', 24),
      ts: nowMs,
    };
    saveState();
    return getSnapshot(nowMs);
  }

  function regenerateSchedule(nowMs = now()) {
    ensureTodaySchedule(nowMs, { forceRegenerate: true });
    return getSnapshot(nowMs);
  }

  function getCurrentSlotInfo(nowMs = now()) {
    const clock = getBeijingClock(nowMs);
    const slots = ensureTodaySchedule(nowMs);
    const idx = Math.max(0, slots.findIndex((s) => clock.totalMinutes >= s.startMin && clock.totalMinutes < s.endMin));
    const slot = slots[idx] || slots[0];
    const realAct = state.realActivity && state.realActivity.activity && (nowMs - Number(state.realActivity.ts || 0) <= 2 * 3600_000)
      ? state.realActivity
      : null;
    return { clock, slots, currentSlotIndex: idx, slot, realAct };
  }

  function buildPromptLine(nowMs = now(), { compact = false, circadianContext = null } = {}) {
    const cfg = normalizeCompanionConfig(getConfig());
    if (!cfg.injectPrompt || (!cfg.moodEnabled && !cfg.scheduleEnabled)) return '';
    const dec = applyMoodDecay(nowMs, circadianContext);
    const circ = dec.circadian;
    if (compact) {
      if (!cfg.moodEnabled) return '';
      const effArousal = clampNum(dec.arousal + (circ.arousalOffset || 0), 0, 100, dec.arousal);
      const mood = classifyMood(dec.valence, effArousal);
      const vStr = dec.valence >= 0 ? `+${dec.valence}` : `${dec.valence}`;
      if (circ.phase !== 'awake') {
        return `【心情】${mood.label}·${circ.label}(${vStr})·${circ.shortHint || mood.toneHint}`.slice(0, 56);
      }
      return `【心情】${mood.label}(${vStr})·${mood.toneHint}`.slice(0, 56);
    }
    const bits = [];
    if (cfg.moodEnabled) {
      const effArousal = clampNum(dec.arousal + (circ.arousalOffset || 0), 0, 100, dec.arousal);
      const mood = classifyMood(dec.valence, effArousal);
      bits.push(`心情:${mood.label}(愉悦${dec.valence >= 0 ? `+${dec.valence}` : dec.valence}/精力${effArousal})·${mood.toneHint}`);
    }
    if (cfg.scheduleEnabled) {
      const { slot, realAct } = getCurrentSlotInfo(nowMs);
      const act = realAct ? realAct.activity : (slot?.activity || '');
      if (act) bits.push(`日常:${act}`);
    }
    if (circ.phase !== 'awake' && circ.shortHint) {
      const pct = circ.phase === 'waking'
        ? `清醒${Math.round(circ.wakeProgress * 100)}%`
        : (circ.phase === 'drowsy' ? `困意${Math.round(circ.drowsiness * 100)}%` : '');
      bits.push(`作息:${circ.label}${pct ? `(${pct})` : ''}·${circ.shortHint}`);
    }
    if (!bits.length) return '';
    return `【心情与日常】${bits.join('｜')}`.slice(0, 130);
  }

  function getSnapshot(nowMs = now(), circadianContext = null) {
    const cfg = normalizeCompanionConfig(getConfig());
    const dec = applyMoodDecay(nowMs, circadianContext);
    const moodMeta = classifyMood(dec.valence, dec.arousal);
    const { clock, slots, currentSlotIndex, slot, realAct } = getCurrentSlotInfo(nowMs);
    const typingScale = computeMoodTypingScale({
      valence: dec.valence,
      arousal: dec.arousal,
      drowsiness: dec.circadian?.drowsiness || 0,
      social: dec.social,
    });
    return {
      config: cfg,
      mood: {
        valence: dec.valence,
        arousal: dec.arousal,
        social: dec.social,
        scar: dec.scar,
        typingScale,
        ...moodMeta,
        isLateNight: dec.isLateNight,
        updatedAt: state.moodUpdatedAt,
        lastReason: state.lastReason,
      },
      circadian: dec.circadian,
      schedule: {
        dateStr: clock.dateStr,
        logicalDayKey: get4amBeijingDayKey(nowMs),
        currentSlotIndex,
        currentSlot: slot,
        slots,
        realActivity: state.realActivity,
        realActivityActive: Boolean(realAct),
      },
      promptPreview: buildPromptLine(nowMs, { circadianContext }),
    };
  }

  function getState(nowMs = now(), circadianContext = null) {
    return getSnapshot(nowMs, circadianContext).mood;
  }

  return {
    nudgeMood,
    setMood,
    recordRealActivity,
    recordChatInteraction,
    getTransientUserState,
    getTypingScale,
    getState,
    regenerateSchedule,
    resolveCircadianPhase: (ts = now(), ctx = null) => resolveCircadianPhase(ts, ctx || {}),
    buildPromptLine,
    getSnapshot,
  };
}
