/**
 * AGY 每日日程引擎 (src/agy-daily-schedule.js)
 *
 * 为当前激活的猫猫角色卡构建并维护跨天持久化「每日全天日程」：
 * - 支持每晚按人设与工作日/周末日程类型权重生成第二天日程（含离线零模型兜底生成）；
 * - 联动 AGY 生图工作室（src/ref-image-lib.js），给每段日程搭配衣柜服饰、场景与道具；
 * - 唤醒时注入当前时刻正在做什么/在哪/穿什么与自然表达引导，支持 /life on|off 与 AI 工具临时调整计划。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_DAY_TYPES = Object.freeze([
  {
    id: 'workday',
    name: '忙碌日常',
    enabled: true,
    weight: 4,
    appliesTo: 'weekday',
    outline: '上午处理正事或上课/写东西，午休吃顿好的，下午收尾后出门散步或刷剧，晚上回家泡群摸鱼。',
  },
  {
    id: 'chill',
    name: '悠闲摸鱼日',
    enabled: true,
    weight: 3,
    appliesTo: 'all',
    outline: '睡到自然醒，喝点冰美式或奶茶，折腾感兴趣的小工具、看番刷视频，随时冒出来水群。',
  },
  {
    id: 'outing',
    name: '出门逛吃日',
    enabled: true,
    weight: 2,
    appliesTo: 'weekend',
    outline: '挑一身好看私服出门逛街、探店或喝下午茶，傍晚顺路买点小零食回来。',
  },
  {
    id: 'home',
    name: '宅家充电日',
    enabled: true,
    weight: 3,
    appliesTo: 'weekend',
    outline: '窝在家里穿舒适家居服，点外卖、逗自己、看长篇小说或打游戏，夜深了慢悠悠洗漱。',
  },
  {
    id: 'rest',
    name: '放空休息日',
    enabled: true,
    weight: 2,
    appliesTo: 'all',
    outline: '节律放慢，晒太阳发呆、整理桌面与收藏、听歌小睡，心情柔和自在。',
  },
  {
    id: 'busy',
    name: '突发加急日',
    enabled: true,
    weight: 1,
    appliesTo: 'weekday',
    outline: '临时有急事要赶进度，精力消耗略高，但忙完一段会忍不住来群里吐槽喘口气。',
  },
]);

export const DEFAULT_AGY_SCHEDULE_CONFIG = Object.freeze({
  enabled: true,
  generateHour: 22,
  linkImageStudio: true,
  fixedBackground: '',
  dayTypes: DEFAULT_DAY_TYPES,
});

const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function cleanText(raw, maxLen = 120) {
  const s = String(raw ?? '').replace(/[\0\r\n\u0001-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.slice(0, maxLen);
}

function defaultAtomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, filePath);
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {}
  }
}

function normalizeTimeStr(raw, fallback = '09:00') {
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(raw ?? '').trim());
  if (!m) return fallback;
  const hh = Math.min(23, Math.max(0, Number(m[1])));
  const mm = Math.min(59, Math.max(0, Number(m[2])));
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function toMinutes(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m) return -1;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function getBeijingParts(nowMs = Date.now(), offsetDays = 0) {
  const targetMs = nowMs + 8 * 3600_000 + (Number(offsetDays) || 0) * 86_400_000;
  const d = new Date(targetMs);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  const dow = d.getUTCDay();
  const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const timeStr = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const isWeekend = dow === 0 || dow === 6;
  return {
    dateStr,
    timeStr,
    hour,
    minute,
    dow,
    weekdayLabel: WEEKDAYS_ZH[dow] || '今天',
    isWeekend,
  };
}

function normalizeDayTypes(rawTypes) {
  if (!Array.isArray(rawTypes) || rawTypes.length === 0) {
    return DEFAULT_DAY_TYPES.map((d) => ({ ...d }));
  }
  const out = [];
  const seen = new Set();
  for (const item of rawTypes.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue;
    const id = cleanText(item.id, 32).replace(/[^\w-]/g, '_');
    const name = cleanText(item.name, 40);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const appliesTo = ['all', 'weekday', 'weekend'].includes(item.appliesTo) ? item.appliesTo : 'all';
    const weight = Math.max(0, Math.min(20, Math.round(Number(item.weight) || 0)));
    out.push({
      id,
      name,
      enabled: item.enabled !== false,
      weight,
      appliesTo,
      outline: cleanText(item.outline, 240),
    });
  }
  return out.length > 0 ? out : DEFAULT_DAY_TYPES.map((d) => ({ ...d }));
}

export function normalizeAgyScheduleConfig(raw = {}, prev = DEFAULT_AGY_SCHEDULE_CONFIG) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const base = prev && typeof prev === 'object' ? prev : DEFAULT_AGY_SCHEDULE_CONFIG;
  const genHourNum = Number(src.generateHour !== undefined ? src.generateHour : base.generateHour);
  return {
    enabled: src.enabled !== undefined ? src.enabled !== false : (base.enabled !== false),
    generateHour: Number.isFinite(genHourNum) ? Math.min(23, Math.max(0, Math.round(genHourNum))) : 22,
    linkImageStudio: src.linkImageStudio !== undefined ? src.linkImageStudio !== false : (base.linkImageStudio !== false),
    fixedBackground: cleanText(src.fixedBackground !== undefined ? src.fixedBackground : base.fixedBackground, 300),
    dayTypes: src.dayTypes !== undefined ? normalizeDayTypes(src.dayTypes) : normalizeDayTypes(base.dayTypes),
  };
}

function normalizeSlot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const start = normalizeTimeStr(raw.start, '09:00');
  const end = normalizeTimeStr(raw.end, '12:00');
  const activity = cleanText(raw.activity, 140);
  if (!activity) return null;
  return {
    start,
    end,
    activity,
    scene: cleanText(raw.scene, 60),
    outfit: cleanText(raw.outfit, 60),
    outfitNote: cleanText(raw.outfitNote, 100),
    props: cleanText(raw.props, 80),
    withWhom: cleanText(raw.withWhom, 60),
    mood: cleanText(raw.mood, 40),
    adjusted: Boolean(raw.adjusted),
  };
}

function alignStudioAssetName(rawName, studioList) {
  const clean = cleanText(rawName, 60);
  if (!clean || !Array.isArray(studioList) || studioList.length === 0) return clean;
  const lower = clean.toLowerCase();
  for (const item of studioList) {
    if (!item || item.enabled === false) continue;
    if (String(item.name || '').toLowerCase() === lower) return item.name;
    const tags = Array.isArray(item.tags) ? item.tags : [];
    if (tags.some((t) => String(t || '').toLowerCase() === lower)) return item.name;
  }
  return clean;
}

function buildFallbackDaySlots({ dayType, roleName, dateInfo, studioBuckets, specialRequest }) {
  const pickOne = (arr, idx, fallback = '') => (Array.isArray(arr) && arr.length > 0 ? arr[idx % arr.length].name : fallback);
  const outfitDay = pickOne(studioBuckets.outfit, dateInfo.dow, '日常休闲穿搭');
  const outfitHome = pickOne(studioBuckets.outfit, dateInfo.dow + 1, '宽松居家服');
  const sceneHome = pickOne(studioBuckets.scene, 0, '自己房间书桌前');
  const sceneOut = pickOne(studioBuckets.scene, dateInfo.dow, dateInfo.isWeekend ? '附近商圈与甜品店' : '街边咖啡馆');
  const propMain = pickOne(studioBuckets.prop, dateInfo.dow, '手机、冰美式');
  const friendName = pickOne(studioBuckets.otherChars, dateInfo.dow, '');
  const isOuting = dayType.id === 'outing' || (!dateInfo.isWeekend && dayType.id === 'workday');
  const reqHint = cleanText(specialRequest, 80);

  return [
    {
      start: '00:00',
      end: '08:00',
      activity: '窝在被窝里睡觉休息，偶尔半睡半醒翻个身',
      scene: sceneHome,
      outfit: outfitHome,
      outfitNote: '舒适睡衣',
      props: '小枕头、手机充着电',
      withWhom: '',
      mood: '沉睡安静',
    },
    {
      start: '08:00',
      end: '10:00',
      activity: '赖会儿床后慢悠悠洗漱、啃早点，顺手翻翻消息',
      scene: sceneHome,
      outfit: outfitHome,
      outfitNote: '刚起床有点乱翘的头发',
      props: '温水、早餐吐司',
      withWhom: '',
      mood: '刚醒迷糊',
    },
    {
      start: '10:00',
      end: '12:30',
      activity: dayType.id === 'workday' || dayType.id === 'busy'
        ? `按自己的节奏处理今天正事（${dayType.name}）`
        : '看会儿感兴趣的帖子、折腾小玩意或听歌摸鱼',
      scene: sceneHome,
      outfit: outfitDay,
      outfitNote: '',
      props: propMain,
      withWhom: '',
      mood: dayType.id === 'busy' ? '专注忙碌' : '轻松自在',
    },
    {
      start: '12:30',
      end: '14:30',
      activity: '解决午饭并午休打盹，顺便刷几条好玩的动态',
      scene: sceneHome,
      outfit: outfitDay,
      outfitNote: '',
      props: '外卖/热饭、手机',
      withWhom: '',
      mood: '慵懒惬意',
    },
    {
      start: '14:30',
      end: '18:30',
      activity: reqHint || (isOuting ? '换身清爽衣服出门逛逛、喝口热饮或找乐子' : '宅着看番打游戏，兴致来了在群里找大家聊天'),
      scene: isOuting ? sceneOut : sceneHome,
      outfit: outfitDay,
      outfitNote: isOuting ? '搭配外出的小包或外套' : '',
      props: propMain,
      withWhom: isOuting && friendName ? friendName : '',
      mood: '元气活跃',
    },
    {
      start: '18:30',
      end: '21:30',
      activity: '吃晚饭、散散步或回来冲个澡换上居家服放松',
      scene: sceneHome,
      outfit: outfitHome,
      outfitNote: '洗完澡换回宽松衣服',
      props: '热茶/饮料',
      withWhom: '',
      mood: '放松满足',
    },
    {
      start: '21:30',
      end: '23:59',
      activity: `${roleName || '猫猫'}的夜猫子冲浪时间：冒泡吐槽、看新梗，困了准备睡觉`,
      scene: sceneHome,
      outfit: outfitHome,
      outfitNote: '夜里偏舒适随意',
      props: '手机、床头夜灯',
      withWhom: '',
      mood: '夜深偏困',
    },
  ];
}

/**
 * 创建 AGY 每日日程管理器。
 */
export function createAgyDailySchedule({
  rootDir,
  getRoleText = () => '',
  getRoleName = () => '猫猫',
  getStudioItems = () => [],
  chatJsonFn = null,
  atomicWriteJson = defaultAtomicWriteJson,
  log = () => {},
} = {}) {
  if (!rootDir) throw new Error('createAgyDailySchedule 缺少 rootDir 参数');

  const scheduleDir = path.resolve(rootDir, 'state', 'agy-schedule');
  const daysDir = path.join(scheduleDir, 'days');
  const configFile = path.join(scheduleDir, 'config.json');
  const overridesFile = path.join(scheduleDir, 'session-overrides.json');

  let schedulerTimer = null;
  let schedulerBusy = false;
  let lastAutoAttemptKey = '';

  let cfgCache = { sig: '', value: null };
  let overridesCache = { sig: '', value: null };
  const dayCache = new Map(); // fp -> { sig, value }

  function fileStatSig(fp) {
    try {
      const st = fs.statSync(fp);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return '';
    }
  }

  function readConfig() {
    const sig = fileStatSig(configFile);
    if (!sig) {
      cfgCache = { sig: 'missing', value: normalizeAgyScheduleConfig({}, DEFAULT_AGY_SCHEDULE_CONFIG) };
      return cfgCache.value;
    }
    if (cfgCache.sig === sig && cfgCache.value) return cfgCache.value;
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    } catch {}
    const val = normalizeAgyScheduleConfig(raw, DEFAULT_AGY_SCHEDULE_CONFIG);
    cfgCache = { sig, value: val };
    return val;
  }

  function updateConfig(patch = {}) {
    const prev = readConfig();
    const next = normalizeAgyScheduleConfig(patch, prev);
    atomicWriteJson(configFile, next);
    cfgCache = { sig: fileStatSig(configFile), value: next };
    return next;
  }

  function readSessionOverrides() {
    const sig = fileStatSig(overridesFile);
    if (!sig) return {};
    if (overridesCache.sig === sig && overridesCache.value) return { ...overridesCache.value };
    try {
      const parsed = JSON.parse(fs.readFileSync(overridesFile, 'utf8'));
      const val = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      overridesCache = { sig, value: val };
      return { ...val };
    } catch {
      return {};
    }
  }

  function isSessionEnabled(sessionKey) {
    const key = String(sessionKey || '').trim();
    if (!key) return true;
    const map = readSessionOverrides();
    if (Object.hasOwn(map, key)) {
      return map[key] !== false;
    }
    return true;
  }

  function setSessionEnabled(sessionKey, enabled) {
    const key = String(sessionKey || '').trim();
    if (!key) return false;
    const map = readSessionOverrides();
    map[key] = Boolean(enabled);
    atomicWriteJson(overridesFile, map);
    overridesCache = { sig: fileStatSig(overridesFile), value: map };
    return map[key];
  }

  function dayFilePath(dateStr) {
    const safe = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '').trim())
      ? String(dateStr).trim()
      : getBeijingParts().dateStr;
    return path.join(daysDir, `${safe}.json`);
  }

  function getDay(dateStr) {
    const fp = dayFilePath(dateStr);
    const sig = fileStatSig(fp);
    if (!sig) {
      dayCache.delete(fp);
      return null;
    }
    const hit = dayCache.get(fp);
    if (hit && hit.sig === sig) return hit.value;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.slots)) return null;
      const slots = parsed.slots.map(normalizeSlot).filter(Boolean).sort((a, b) => toMinutes(a.start) - toMinutes(b.start));
      const dayVal = {
        date: String(parsed.date || dateStr),
        weekday: String(parsed.weekday || ''),
        dayTypeId: String(parsed.dayTypeId || 'chill'),
        dayTypeName: String(parsed.dayTypeName || '悠闲日常'),
        specialRequest: String(parsed.specialRequest || ''),
        source: String(parsed.source || 'local'),
        generatedAt: Number(parsed.generatedAt) || 0,
        slots,
      };
      dayCache.set(fp, { sig, value: dayVal });
      if (dayCache.size > 14) {
        const oldest = dayCache.keys().next().value;
        if (oldest) dayCache.delete(oldest);
      }
      return dayVal;
    } catch {
      return null;
    }
  }

  function saveDay(dateStr, dayObj) {
    const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '').trim())
      ? String(dateStr).trim()
      : getBeijingParts().dateStr;
    const slots = (Array.isArray(dayObj?.slots) ? dayObj.slots : [])
      .map(normalizeSlot)
      .filter(Boolean)
      .sort((a, b) => toMinutes(a.start) - toMinutes(b.start));
    const finalObj = {
      date: cleanDate,
      weekday: cleanText(dayObj?.weekday, 16) || getBeijingParts(Date.parse(`${cleanDate}T12:00:00+08:00`) || Date.now()).weekdayLabel,
      dayTypeId: cleanText(dayObj?.dayTypeId, 32) || 'chill',
      dayTypeName: cleanText(dayObj?.dayTypeName, 40) || '悠闲日常',
      specialRequest: cleanText(dayObj?.specialRequest, 120),
      source: cleanText(dayObj?.source, 24) || 'manual',
      generatedAt: Number(dayObj?.generatedAt) || Date.now(),
      updatedAt: Date.now(),
      slots,
    };
    const fp = dayFilePath(cleanDate);
    atomicWriteJson(fp, finalObj);
    dayCache.set(fp, { sig: fileStatSig(fp), value: finalObj });
    return finalObj;
  }

  function listRecentDays(limit = 7) {
    if (!fs.existsSync(daysDir)) return [];
    const maxN = Math.min(30, Math.max(1, Number(limit) || 7));
    try {
      return fs.readdirSync(daysDir)
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
        .sort()
        .reverse()
        .slice(0, maxN)
        .map((f) => getDay(f.replace(/\.json$/, '')))
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  function pickDayType(dateStr, preferredTypeId = '') {
    const cfg = readConfig();
    const ts = Date.parse(`${dateStr}T12:00:00+08:00`) || Date.now();
    const { isWeekend } = getBeijingParts(ts);
    const active = cfg.dayTypes.filter((d) => d.enabled !== false && (d.weight > 0 || d.id === preferredTypeId));
    if (preferredTypeId) {
      const hit = cfg.dayTypes.find((d) => d.id === preferredTypeId);
      if (hit) return hit;
    }
    const matching = active.filter((d) => d.appliesTo === 'all' || (isWeekend ? d.appliesTo === 'weekend' : d.appliesTo === 'weekday'));
    const pool = matching.length > 0 ? matching : (active.length > 0 ? active : cfg.dayTypes);
    const totalWeight = pool.reduce((sum, d) => sum + Math.max(1, Number(d.weight) || 1), 0);
    let cursor = Math.random() * totalWeight;
    for (const item of pool) {
      cursor -= Math.max(1, Number(item.weight) || 1);
      if (cursor <= 0) return item;
    }
    return pool[0] || DEFAULT_DAY_TYPES[0];
  }

  function collectStudioBuckets(enabled = true) {
    const buckets = { outfit: [], scene: [], prop: [], otherChars: [], all: [] };
    if (!enabled) return buckets;
    const rawItems = typeof getStudioItems === 'function' ? getStudioItems() : [];
    for (const item of Array.isArray(rawItems) ? rawItems : []) {
      if (!item || item.enabled === false || item.missing) continue;
      buckets.all.push(item);
      if (item.category === 'outfit') buckets.outfit.push(item);
      else if (item.category === 'scene') buckets.scene.push(item);
      else if (item.category === 'prop') buckets.prop.push(item);
      else if (item.category === 'character' && !item.isSelf) buckets.otherChars.push(item);
    }
    return buckets;
  }

  function alignDaySlotsWithStudio(slots, buckets) {
    return slots.map((s) => ({
      ...s,
      outfit: alignStudioAssetName(s.outfit, buckets.outfit),
      scene: alignStudioAssetName(s.scene, buckets.scene),
    }));
  }

  function ensureDaySync(dateStr) {
    const existing = getDay(dateStr);
    if (existing && existing.slots.length > 0) return existing;
    const cfg = readConfig();
    const ts = Date.parse(`${dateStr}T12:00:00+08:00`) || Date.now();
    const dateInfo = getBeijingParts(ts);
    const dayType = pickDayType(dateStr);
    const roleName = cleanText(typeof getRoleName === 'function' ? getRoleName() : '猫猫', 32) || '猫猫';
    const buckets = collectStudioBuckets(cfg.linkImageStudio);
    const slots = alignDaySlotsWithStudio(
      buildFallbackDaySlots({ dayType, roleName, dateInfo, studioBuckets: buckets, specialRequest: '' }),
      buckets,
    );
    return saveDay(dateStr, {
      date: dateStr,
      weekday: dateInfo.weekdayLabel,
      dayTypeId: dayType.id,
      dayTypeName: dayType.name,
      source: 'local',
      generatedAt: Date.now(),
      slots,
    });
  }

  async function generateDay({ dateStr = '', specialRequest = '', dayTypeId = '', force = false } = {}) {
    const cfg = readConfig();
    const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '').trim())
      ? String(dateStr).trim()
      : getBeijingParts().dateStr;
    if (!force) {
      const cached = getDay(cleanDate);
      if (cached && cached.slots.length > 0) return cached;
    }

    const ts = Date.parse(`${cleanDate}T12:00:00+08:00`) || Date.now();
    const dateInfo = getBeijingParts(ts);
    const dayType = pickDayType(cleanDate, dayTypeId);
    const roleName = cleanText(typeof getRoleName === 'function' ? getRoleName() : '猫猫', 32) || '猫猫';
    const roleCardText = cleanText(typeof getRoleText === 'function' ? getRoleText() : '', 1200);
    const buckets = collectStudioBuckets(cfg.linkImageStudio);

    let llmSlots = null;
    if (typeof chatJsonFn === 'function') {
      const recentDigest = listRecentDays(3)
        .filter((d) => d.date !== cleanDate)
        .map((d) => `${d.date}(${d.dayTypeName}): ${d.slots.slice(0, 4).map((s) => `${s.start}-${s.activity}`).join('；')}`)
        .join('\n');

      const studioParts = [];
      if (buckets.outfit.length) studioParts.push(`可选服饰：${buckets.outfit.map((x) => x.name).join('、')}`);
      if (buckets.scene.length) studioParts.push(`可选场景：${buckets.scene.map((x) => x.name).join('、')}`);
      if (buckets.prop.length) studioParts.push(`可选道具：${buckets.prop.map((x) => x.name).join('、')}`);
      if (buckets.otherChars.length) studioParts.push(`认识的人：${buckets.otherChars.map((x) => x.name).join('、')}`);

      const systemPrompt = [
        `你是陪伴角色「${roleName}」的日程规划引擎。请严格以她的口吻与真实人设，为 ${cleanDate}（${dateInfo.weekdayLabel}）生成一份自然生活化的全天日程。`,
        '返回严格 JSON 对象，格式：{"slots":[{"start":"00:00","end":"08:00","activity":"...","scene":"...","outfit":"...","outfitNote":"...","props":"...","withWhom":"","mood":"..."}]}。',
        '要求：6~8 段连续覆盖 00:00 到 23:59；尽量贴合她的人设、近几天不重复；如果有可选服饰/场景/道具，优先直接复用其中的精确名字；不要写空泛口号。',
      ].join('\n');

      const userPrompt = [
        roleCardText ? `【角色卡设定】\n${roleCardText}` : `【角色】${roleName}`,
        cfg.fixedBackground ? `【固定生活背景】${cfg.fixedBackground}` : '',
        `【当日日程类型】${dayType.name}：${dayType.outline}`,
        specialRequest ? `【当日特别安排】${cleanText(specialRequest, 120)}` : '',
        studioParts.length ? `【AGY 生图工作室素材库】\n${studioParts.join('\n')}` : '',
        recentDigest ? `【前几日日程参考（避免雷同）】\n${recentDigest}` : '',
      ].filter(Boolean).join('\n\n');

      try {
        const res = await chatJsonFn({ systemPrompt, userPrompt, timeoutMs: 25_000 });
        if (res && Array.isArray(res.slots) && res.slots.length >= 3) {
          const parsed = res.slots.map(normalizeSlot).filter(Boolean);
          if (parsed.length >= 3) llmSlots = parsed;
        }
      } catch (err) {
        log(`[agy-schedule] LLM 生成日程失败，平滑回退本地规划: ${err?.message ?? err}`);
      }
    }

    const finalSlots = alignDaySlotsWithStudio(
      llmSlots || buildFallbackDaySlots({ dayType, roleName, dateInfo, studioBuckets: buckets, specialRequest }),
      buckets,
    );

    const saved = saveDay(cleanDate, {
      date: cleanDate,
      weekday: dateInfo.weekdayLabel,
      dayTypeId: dayType.id,
      dayTypeName: dayType.name,
      specialRequest,
      source: llmSlots ? 'llm' : 'local',
      generatedAt: Date.now(),
      slots: finalSlots,
    });
    log(`[agy-schedule] 已生成 ${cleanDate} (${dayType.name}, source=${saved.source}, ${saved.slots.length} 段)`);
    return saved;
  }

  function getCurrentSlot(nowMs = Date.now()) {
    const cfg = readConfig();
    const nowInfo = getBeijingParts(nowMs);
    if (!cfg.enabled) {
      return { enabled: false, date: nowInfo.dateStr, timeStr: nowInfo.timeStr, weekday: nowInfo.weekdayLabel, day: getDay(nowInfo.dateStr), current: null, prev: null, upcoming: [] };
    }
    const day = ensureDaySync(nowInfo.dateStr);
    const nowMin = nowInfo.hour * 60 + nowInfo.minute;
    let curIdx = -1;
    for (let i = 0; i < day.slots.length; i += 1) {
      const s = day.slots[i];
      const stMin = toMinutes(s.start);
      const edMin = toMinutes(s.end);
      const effectiveEnd = edMin <= stMin ? 24 * 60 : edMin;
      if (nowMin >= stMin && nowMin < effectiveEnd) {
        curIdx = i;
        break;
      }
    }
    if (curIdx < 0 && day.slots.length > 0) curIdx = day.slots.length - 1;
    return {
      enabled: true,
      date: nowInfo.dateStr,
      timeStr: nowInfo.timeStr,
      weekday: nowInfo.weekdayLabel,
      day,
      current: curIdx >= 0 ? day.slots[curIdx] : null,
      prev: curIdx > 0 ? day.slots[curIdx - 1] : null,
      upcoming: curIdx >= 0 ? day.slots.slice(curIdx + 1, curIdx + 3) : [],
    };
  }

  function adjustCurrentOrUpcoming({
    dateStr = '',
    start = '',
    end = '',
    activity = '',
    scene = undefined,
    outfit = undefined,
    outfitNote = undefined,
    props = undefined,
    withWhom = undefined,
    mood = undefined,
    reason = '',
    nowMs = Date.now(),
  } = {}) {
    const cleanAct = cleanText(activity, 140);
    if (!cleanAct) throw new Error('调整日程的 activity 不能为空');
    const nowInfo = getBeijingParts(nowMs);
    const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '').trim())
      ? String(dateStr).trim()
      : nowInfo.dateStr;
    const day = ensureDaySync(targetDate);
    const cfg = readConfig();
    const buckets = collectStudioBuckets(cfg.linkImageStudio);

    const reqStart = start ? normalizeTimeStr(start, '') : '';
    const reqEnd = end ? normalizeTimeStr(end, '') : '';
    const nowMin = nowInfo.hour * 60 + nowInfo.minute;

    let targetIdx = -1;
    if (reqStart) {
      const reqMin = toMinutes(reqStart);
      targetIdx = day.slots.findIndex((s) => {
        const stMin = toMinutes(s.start);
        const edMin = toMinutes(s.end);
        const effEnd = edMin <= stMin ? 24 * 60 : edMin;
        return reqMin >= stMin && reqMin < effEnd;
      });
    } else {
      targetIdx = day.slots.findIndex((s) => {
        const stMin = toMinutes(s.start);
        const edMin = toMinutes(s.end);
        const effEnd = edMin <= stMin ? 24 * 60 : edMin;
        return nowMin >= stMin && nowMin < effEnd;
      });
    }

    const baseSlot = targetIdx >= 0 ? day.slots[targetIdx] : {
      start: reqStart || nowInfo.timeStr,
      end: reqEnd || '23:59',
      scene: '',
      outfit: '',
      outfitNote: '',
      props: '',
      withWhom: '',
      mood: '',
    };

    const updatedSlot = normalizeSlot({
      start: reqStart || baseSlot.start,
      end: reqEnd || baseSlot.end,
      activity: cleanAct,
      scene: scene !== undefined ? alignStudioAssetName(scene, buckets.scene) : baseSlot.scene,
      outfit: outfit !== undefined ? alignStudioAssetName(outfit, buckets.outfit) : baseSlot.outfit,
      outfitNote: outfitNote !== undefined ? outfitNote : baseSlot.outfitNote,
      props: props !== undefined ? props : baseSlot.props,
      withWhom: withWhom !== undefined ? withWhom : baseSlot.withWhom,
      mood: mood !== undefined ? mood : baseSlot.mood,
      adjusted: true,
    });

    const newStartMin = toMinutes(updatedSlot.start);
    const newEndRaw = toMinutes(updatedSlot.end);
    const newEndMin = newEndRaw <= newStartMin ? 24 * 60 : newEndRaw;
    const minToTime = (m) => {
      const clamped = Math.max(0, Math.min(24 * 60 - 1, m));
      return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`;
    };

    const nextSlots = [];
    for (const s of day.slots) {
      const stMin = toMinutes(s.start);
      const edRaw = toMinutes(s.end);
      const edMin = edRaw <= stMin ? 24 * 60 : edRaw;
      // 与新区间完全不重叠，直接保留
      if (edMin <= newStartMin || stMin >= newEndMin) {
        nextSlots.push(s);
        continue;
      }
      // 原槽前半截剩余 [stMin, newStartMin)
      if (stMin < newStartMin) {
        nextSlots.push(normalizeSlot({ ...s, end: updatedSlot.start }));
      }
      // 原槽后半截剩余 [newEndMin, edMin)
      if (edMin > newEndMin) {
        nextSlots.push(normalizeSlot({ ...s, start: updatedSlot.end, end: minToTime(edMin) }));
      }
    }
    nextSlots.push(updatedSlot);
    nextSlots.sort((a, b) => toMinutes(a.start) - toMinutes(b.start));

    const saved = saveDay(targetDate, {
      ...day,
      source: day.source || 'adjusted',
      slots: nextSlots,
    });
    log(`[agy-schedule] 角色已临时调整 ${targetDate} 日程 (${updatedSlot.start}-${updatedSlot.end}): ${updatedSlot.activity}${reason ? ` [${cleanText(reason, 60)}]` : ''}`);
    return { ok: true, date: targetDate, slot: updatedSlot, day: saved };
  }

  // getDay changes object identity on file edits. Recheck session permissions every time.
  let scheduleHint;
  function buildPromptInjection(sessionKey, nowMs = Date.now(), { compact = false } = {}) {
    const cfg = readConfig();
    if (!cfg.enabled) return '';
    if (sessionKey && !isSessionEnabled(sessionKey)) return '';

    const nowInfo = getBeijingParts(nowMs);
    const day = ensureDaySync(nowInfo.dateStr);
    const tmr = !compact && nowInfo.hour >= 19 ? getDay(getBeijingParts(nowMs, 1).dateStr) : null;
    const minute = Math.floor(nowMs / 60000);
    if (scheduleHint?.minute === minute && scheduleHint.day === day && scheduleHint.tmr === tmr
        && scheduleHint.compact === compact) return scheduleHint.text;
    const snap = getCurrentSlot(nowMs);
    if (!snap.current) return '';
    const text = renderScheduleHint(snap, compact, tmr);
    scheduleHint = { minute, day: snap.day, tmr, compact, text };
    return text;
  }

  function renderScheduleHint(snap, compact, tmr) {
    const c = snap.current;
    if (compact) {
      const outfitBit = c.outfit ? `（穿${c.outfit}）` : '';
      const sceneBit = c.scene ? `@${c.scene}` : '';
      return `【此刻生活】${snap.timeStr} ${c.activity}${sceneBit}${outfitBit}`;
    }

    const bits = [`${snap.date} ${snap.weekday} ${snap.timeStr}（${snap.day?.dayTypeName || '日常'}）`];
    bits.push(`此刻你在：${c.activity}`);
    if (c.scene) bits.push(`地点：${c.scene}`);
    if (c.outfit || c.outfitNote) {
      bits.push(`穿着：${[c.outfit, c.outfitNote].filter(Boolean).join('（')}${c.outfit && c.outfitNote ? '）' : ''}`);
    }
    if (c.props) bits.push(`手边：${c.props}`);
    if (c.withWhom) bits.push(`同伴：${c.withWhom}`);
    if (snap.prev) bits.push(`刚才：${snap.prev.activity}`);
    if (snap.upcoming.length > 0) {
      bits.push(`接下来：${snap.upcoming.map((u) => `${u.start} ${u.activity}`).join('；')}`);
    }
    if (tmr) {
      if (tmr.slots.length > 0) {
        const preview = tmr.slots.filter((s) => toMinutes(s.start) >= 8 * 60).slice(0, 3).map((s) => `${s.start} ${s.activity}`).join('；');
        if (preview) bits.push(`明天打算(${tmr.dayTypeName})：${preview}`);
      }
    }
    bits.push('说话方式：把这些当成你自己真正在过的生活与想做的事自然聊聊，不要说“根据我的日程表”，被约出去或临时变卦可用 qq_schedule_adjust 改计划');
    return `【此刻生活（AGY 每日日程）】${bits.join(' | ')}`;
  }

  function getActiveStudioLinkText(nowMs = Date.now()) {
    const cfg = readConfig();
    if (!cfg.enabled || !cfg.linkImageStudio) return '';
    const snap = getCurrentSlot(nowMs);
    if (!snap.current) return '';
    const c = snap.current;
    return [c.outfit, c.outfitNote, c.scene, c.props, c.withWhom].filter(Boolean).join(' ');
  }

  async function runTick(nowMs = Date.now()) {
    if (schedulerBusy) return;
    const cfg = readConfig();
    if (!cfg.enabled) return;
    schedulerBusy = true;
    try {
      const todayInfo = getBeijingParts(nowMs, 0);
      if (!getDay(todayInfo.dateStr)) {
        await generateDay({ dateStr: todayInfo.dateStr });
      }
      if (todayInfo.hour >= cfg.generateHour) {
        const tomorrowInfo = getBeijingParts(nowMs, 1);
        const attemptKey = `${tomorrowInfo.dateStr}:${cfg.generateHour}`;
        if (!getDay(tomorrowInfo.dateStr) && lastAutoAttemptKey !== attemptKey) {
          lastAutoAttemptKey = attemptKey;
          await generateDay({ dateStr: tomorrowInfo.dateStr });
        }
      }
    } catch (err) {
      log(`[agy-schedule] 定时巡检异常: ${err?.message ?? err}`);
    } finally {
      schedulerBusy = false;
    }
  }

  function startAutoScheduler() {
    if (schedulerTimer) return;
    void runTick().catch(() => {});
    schedulerTimer = setInterval(() => {
      void runTick().catch(() => {});
    }, 15 * 60_000);
    schedulerTimer.unref?.();
  }

  function stopAutoScheduler() {
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
  }

  return {
    scheduleDir,
    getConfig: readConfig,
    updateConfig,
    isSessionEnabled,
    setSessionEnabled,
    getDay,
    saveDay,
    listRecentDays,
    pickDayType,
    generateDay,
    getCurrentSlot,
    adjustCurrentOrUpcoming,
    buildPromptInjection,
    getActiveStudioLinkText,
    runTick,
    startAutoScheduler,
    stopAutoScheduler,
  };
}
