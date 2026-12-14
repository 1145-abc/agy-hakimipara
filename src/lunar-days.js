/**
 * 猫的记忆 · 天文农历 (1930–2100)、传统节日、生日/纪念日与相识天数引擎 (src/lunar-days.js)
 *
 * 吸收自 v20 days.py 的零热路径设计（纯本地算法，0 LLM Token，< 0.05ms）：
 * 1. 基于东八区天文新月与中气的 1930–2100 农历编码表（含 2033 年国家标准闰十一月修正），支持公历 ⇄ 农历 O(1) 互转；
 * 2. 自动识别传统农历大节（除夕、春节、元宵、端午、七夕、中秋、重阳）与公历节日（含母亲节/父亲节）；
 * 3. 从日常对话 0-Token 自动提取公历与农历生日/纪念日（「我生日是农历三月初八」「我们在一起是2024-05-20」），自动折算闰月与大小月倒计时；
 * 4. 相识天数与周年里程碑（100/200/300/500/520/666/777/999/1000/1314 天及 N 周年，兼容闰年 2 月 29 日）。
 */

export const LUNAR_FIRST_YEAR = 1930;
// 1930-01-30 为农历 1930 年正月初一（以 UTC 零点整日索引避免主机时区漂移）
const LUNAR_BASE_EPOCH_DAY = Math.floor(Date.UTC(1930, 0, 30) / 86_400_000);

const LUNAR_HEX = (
  '6566,d4a0,ea50,16a95,5ad0,2b60,186e3,92e0,1c8d7,c950,d4a0,1d8a6,b550,56a0,1a5b4,25d0,92d0,d2b2,a'
  + '950,b557,6ca0,b550,15355,4da0,a5b0,14573,52b0,a9a8,e950,6aa0,aea6,ab50,4b60,aae4,a570,5260,f263,'
  + 'd950,5b57,56a0,96d0,4dd5,4ad0,a4d0,d4d4,d250,d558,b540,b6a0,195a6,95b0,49b0,a974,a4b0,b27a,6a50,'
  + '6d40,af46,ab60,9570,4af5,4970,64b0,74a3,ea50,6b58,5ac0,ab60,96d5,92e0,c960,d954,d4a0,da50,7552,5'
  + '6a0,abb7,25d0,92d0,cab5,a950,b4a0,baa4,ad50,55d9,4ba0,a5b0,15176,52b0,a930,7954,6aa0,ad50,5b52,4'
  + 'b60,a6e6,a4e0,d260,ea65,d530,5aa0,76a3,96d0,4afb,4ad0,a4d0,1d0b6,d250,d520,dd45,b5a0,56d0,55b2,4'
  + '9b0,a577,a4b0,aa50,1b255,6d20,ada0,14b63,9370,49f8,4970,64b0,168a6,ea50,6aa0,1a6c4,aae0,92e0,d2e'
  + '3,c960,d557,d4a0,da50,5d55,56a0,a6d0,55d4,52d0,a9b8,a950,b4a0,b6a6,ad50,55a0,aba4,a5b0,52b0,b273'
  + ',6930,7337,6aa0,ad50,14b55,4b60,a570,54e4,d160,e968,d520,daa0,16aa6,56d0,4ae0,a9d4,a2d0,d150,f25'
  + '2,d520'
);

const LUNAR_INFO = LUNAR_HEX.split(',').map((x) => parseInt(x, 16));
export const LUNAR_LAST_YEAR = LUNAR_FIRST_YEAR + LUNAR_INFO.length - 1;

const LUNAR_YEAR_START_DAYS = [];
{
  let curDay = LUNAR_BASE_EPOCH_DAY;
  for (const info of LUNAR_INFO) {
    LUNAR_YEAR_START_DAYS.push(curDay);
    let yearDays = 0;
    for (let m = 1; m <= 12; m += 1) {
      yearDays += (info & (0x10000 >> m)) ? 30 : 29;
    }
    if (info & 15) {
      yearDays += (info & 0x10000) ? 30 : 29;
    }
    curDay += yearDays;
  }
}

const LUNAR_MONTH_NAMES = ['正', '二', '三', '四', '五', '六', '七', '八', '九', '十', '冬', '腊'];
const DAY_TENS = ['初', '十', '廿', '三'];
const CN_NUM = '一二三四五六七八九十';
const CN_DIGIT_MAP = Object.fromEntries([...CN_NUM].map((ch, idx) => [ch, idx + 1]));

export const MILESTONE_DAYS = new Set([100, 200, 300, 365, 500, 520, 666, 777, 999, 1000, 1314, 1500, 2000, 3000]);

export function toBeijingYmd(nowMs = Date.now()) {
  const bj = new Date(Number(nowMs) + 8 * 3_600_000);
  const year = bj.getUTCFullYear();
  const month = bj.getUTCMonth() + 1;
  const day = bj.getUTCDate();
  const epochDay = Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
  return { year, month, day, epochDay };
}

export function epochDayToYmd(epochDay) {
  const d = new Date(Number(epochDay) * 86_400_000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    epochDay: Number(epochDay),
  };
}

export function ymdToEpochDay(year, month, day) {
  const dt = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    dt.getUTCFullYear() !== Number(year)
    || dt.getUTCMonth() + 1 !== Number(month)
    || dt.getUTCDate() !== Number(day)
  ) {
    return null;
  }
  return Math.floor(dt.getTime() / 86_400_000);
}

export function getLunarMonthsOfYear(lunarYear) {
  const idx = Number(lunarYear) - LUNAR_FIRST_YEAR;
  if (!Number.isInteger(idx) || idx < 0 || idx >= LUNAR_INFO.length) return [];
  const info = LUNAR_INFO[idx];
  const leap = info & 15;
  const out = [];
  for (let m = 1; m <= 12; m += 1) {
    out.push({ month: m, isLeap: false, days: (info & (0x10000 >> m)) ? 30 : 29 });
    if (m === leap) {
      out.push({ month: m, isLeap: true, days: (info & 0x10000) ? 30 : 29 });
    }
  }
  return out;
}

/**
 * 公历 (year, month, day) -> { year, month, day, isLeap, label }（超出 1930–2100 返回 null）
 */
export function solarToLunar(year, month, day) {
  const targetDay = ymdToEpochDay(year, month, day);
  if (targetDay === null) return null;
  // 二分定位所在农历年
  let lo = 0;
  let hi = LUNAR_YEAR_START_DAYS.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (LUNAR_YEAR_START_DAYS[mid] <= targetDay) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (idx < 0 || idx >= LUNAR_YEAR_START_DAYS.length) return null;
  const lYear = LUNAR_FIRST_YEAR + idx;
  let cur = LUNAR_YEAR_START_DAYS[idx];
  for (const m of getLunarMonthsOfYear(lYear)) {
    if (targetDay < cur + m.days) {
      const lDay = targetDay - cur + 1;
      return {
        year: lYear,
        month: m.month,
        day: lDay,
        isLeap: m.isLeap,
        label: formatLunarMonthDay(m.month, lDay, m.isLeap),
      };
    }
    cur += m.days;
  }
  return null;
}

/**
 * 农历 -> 公历 { year, month, day, epochDay }。
 * 若该年无此闰月自动按平月算；若该月仅 29 天而目标为三十则自动折算为廿九（strict=true 时返回 null）。
 */
export function lunarToSolar(lunarYear, lunarMonth, lunarDay, isLeap = false, strict = false) {
  const months = getLunarMonthsOfYear(lunarYear);
  const mNum = Number(lunarMonth);
  let dNum = Number(lunarDay);
  if (!months.length || mNum < 1 || mNum > 12 || dNum < 1 || dNum > 30) return null;
  let effLeap = Boolean(isLeap);
  if (effLeap && !months.some((x) => x.month === mNum && x.isLeap)) {
    if (strict) return null;
    effLeap = false;
  }
  let cur = LUNAR_YEAR_START_DAYS[Number(lunarYear) - LUNAR_FIRST_YEAR];
  for (const item of months) {
    if (item.month === mNum && item.isLeap === effLeap) {
      if (dNum > item.days) {
        if (strict) return null;
        dNum = item.days;
      }
      return epochDayToYmd(cur + dNum - 1);
    }
    cur += item.days;
  }
  return null;
}

export function formatLunarMonthDay(month, day, isLeap = false) {
  const m = Number(month);
  const d = Number(day);
  if (m < 1 || m > 12 || d < 1 || d > 30) return '';
  const mName = `${isLeap ? '闰' : ''}${LUNAR_MONTH_NAMES[m - 1]}月`;
  let dName = '';
  if (d === 10) dName = '初十';
  else if (d === 20) dName = '二十';
  else if (d === 30) dName = '三十';
  else dName = `${DAY_TENS[Math.floor(d / 10)]}${CN_NUM[(d % 10) - 1]}`;
  return `${mName}${dName}`;
}

// ─────────────────────────────── 传统农历与公历节日

const LUNAR_FESTIVAL_DEFS = [
  ['春节', 1, 1],
  ['元宵节', 1, 15],
  ['端午节', 5, 5],
  ['七夕', 7, 7],
  ['中秋节', 8, 15],
  ['重阳节', 9, 9],
];

const SOLAR_FESTIVALS = new Map([
  ['1-1', '元旦'],
  ['2-14', '情人节'],
  ['3-8', '妇女节'],
  ['4-1', '愚人节'],
  ['5-1', '劳动节'],
  ['5-20', '520'],
  ['6-1', '儿童节'],
  ['9-10', '教师节'],
  ['10-1', '国庆节'],
  ['10-31', '万圣夜'],
  ['11-11', '双十一'],
  ['12-24', '平安夜'],
  ['12-25', '圣诞节'],
  ['12-31', '跨年夜'],
]);

const MAJOR_FESTIVALS = new Set([
  '除夕', '春节', '元宵节', '端午节', '七夕', '中秋节',
  '元旦', '情人节', '520', '国庆节', '平安夜', '圣诞节', '跨年夜',
]);

const lunarFestivalYearCache = new Map();

function getLunarFestivalMapForSolarYear(solarYear) {
  if (lunarFestivalYearCache.has(solarYear)) return lunarFestivalYearCache.get(solarYear);
  const map = new Map();
  if (solarYear >= LUNAR_FIRST_YEAR && solarYear <= LUNAR_LAST_YEAR) {
    for (const [name, lm, ld] of LUNAR_FESTIVAL_DEFS) {
      const s = lunarToSolar(solarYear, lm, ld);
      if (s) {
        const key = `${s.month}-${s.day}`;
        const prev = map.get(key) || [];
        prev.push(name);
        map.set(key, prev);
      }
    }
    const spring = lunarToSolar(solarYear, 1, 1);
    if (spring) {
      const eve = epochDayToYmd(spring.epochDay - 1);
      const key = `${eve.month}-${eve.day}`;
      const prev = map.get(key) || [];
      prev.unshift('除夕');
      map.set(key, prev);
    }
  }
  lunarFestivalYearCache.set(solarYear, map);
  return map;
}

function getNthSundayDayOfMonth(year, month, nth) {
  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay(); // 0 = Sunday
  const firstSunday = 1 + ((7 - firstDow) % 7);
  return firstSunday + 7 * (nth - 1);
}

export function getFestivalsForYmd(year, month, day) {
  const out = [];
  const key = `${Number(month)}-${Number(day)}`;
  const lunarHits = getLunarFestivalMapForSolarYear(Number(year)).get(key);
  if (lunarHits) out.push(...lunarHits);
  const solarHit = SOLAR_FESTIVALS.get(key);
  if (solarHit) out.push(solarHit);
  if (Number(month) === 5 && Number(day) === getNthSundayDayOfMonth(Number(year), 5, 2)) {
    out.push('母亲节');
  }
  if (Number(month) === 6 && Number(day) === getNthSundayDayOfMonth(Number(year), 6, 3)) {
    out.push('父亲节');
  }
  return out;
}

export function getUpcomingMajorFestival(nowMs = Date.now(), withinDays = 2) {
  const today = toBeijingYmd(nowMs);
  const todayFests = getFestivalsForYmd(today.year, today.month, today.day);
  if (todayFests.length > 0) {
    return { daysUntil: 0, festivals: todayFests, label: `今天是${todayFests.join('、')}` };
  }
  for (let k = 1; k <= Math.max(0, withinDays); k += 1) {
    const next = epochDayToYmd(today.epochDay + k);
    const fests = getFestivalsForYmd(next.year, next.month, next.day).filter((f) => MAJOR_FESTIVALS.has(f));
    if (fests.length > 0) {
      const prefix = k === 1 ? '明天' : (k === 2 ? '后天' : `${k}天后`);
      return { daysUntil: k, festivals: fests, label: `${prefix}就是${fests.join('、')}了` };
    }
  }
  return null;
}

// ─────────────────────────────── 0-Token 对话生日 / 纪念日解析

const LUNAR_DATE_RE = /(?:农历|阴历|旧历|老历)\s*(?:(\d{4})\s*年)?\s*(闰)?\s*(十一|十二|正|冬|腊|[一二三四五六七八九十]|\d{1,2})\s*月\s*(初[一二三四五六七八九十]|二十[一二三四五六七八九]?|三十|十[一二三四五六七八九]?|廿[一二三四五六七八九]?|卅|\d{1,2})\s*[日号]?/;
const SOLAR_FULL_RE = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*[日号]?/;
const SOLAR_MD_RE = /(?<!\d)(\d{1,2})\s*(?:月\s*(\d{1,2})\s*[日号]?|[-/]\s*(\d{1,2})(?!\d))/;

function parseLunarMonthToken(tok) {
  const s = String(tok || '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '正') return 1;
  if (s === '冬' || s === '十一') return 11;
  if (s === '腊' || s === '十二') return 12;
  return CN_DIGIT_MAP[s] || 0;
}

function parseLunarDayToken(tok) {
  const s = String(tok || '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  if (s.startsWith('初')) return CN_DIGIT_MAP[s.slice(1)] || 0;
  if (s === '三十' || s === '卅') return 30;
  if (s.startsWith('二十')) return 20 + (s.length > 2 ? (CN_DIGIT_MAP[s.slice(2)] || 0) : 0);
  if (s.startsWith('廿')) return 20 + (s.length > 1 ? (CN_DIGIT_MAP[s.slice(1)] || 0) : 0);
  if (s.startsWith('十')) return 10 + (s.length > 1 ? (CN_DIGIT_MAP[s.slice(1)] || 0) : 0);
  return 0;
}

export function parseLunarDateFromText(text = '') {
  const m = LUNAR_DATE_RE.exec(String(text || ''));
  if (!m) return null;
  const year = m[1] ? Number(m[1]) : 0;
  const isLeap = Boolean(m[2]);
  const month = parseLunarMonthToken(m[3]);
  const day = parseLunarDayToken(m[4]);
  if (month < 1 || month > 12 || day < 1 || day > 30) return null;
  if (year && (year < LUNAR_FIRST_YEAR || year > LUNAR_LAST_YEAR)) return null;
  return { calendar: 'lunar', year, month, day, isLeap };
}

export function parseSolarDateFromText(text = '') {
  const s = String(text || '');
  const full = SOLAR_FULL_RE.exec(s);
  if (full) {
    const year = Number(full[1]);
    const month = Number(full[2]);
    const day = Number(full[3]);
    if (year < 1920 || year > 2100) return null;
    if (ymdToEpochDay(year, month, day) === null) return null;
    return { calendar: 'solar', year, month, day, isLeap: false };
  }
  const md = SOLAR_MD_RE.exec(s);
  if (md) {
    const month = Number(md[1]);
    const day = Number(md[2] || md[3]);
    if (ymdToEpochDay(2024, month, day) === null) return null; // 2024 闰年兼容 2月29日
    return { calendar: 'solar', year: 0, month, day, isLeap: false };
  }
  return null;
}

const SPECIAL_DAY_CUE_RE = /(生日|生辰|纪念日|在一起|恋爱|结婚|领证|周年)/;
const QUESTION_IGNORE_RE = /(?:几月几[号日]|哪一天|什么时候|什么日子|记得.*吗|是哪天|[?？]$)/;

/**
 * 从用户单条聊天发言中 0-Token 提取明确陈述的生日或纪念日。
 * 例如：「我生日是农历三月初八」「我的生日是1999年5月20日」「我们在一起纪念日是2024-05-20」
 */
export function extractSpecialDaysFromText(text = '', { speakerName = '对方' } = {}) {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!raw || raw.length < 4 || raw.length > 120) return [];
  if (!SPECIAL_DAY_CUE_RE.test(raw)) return [];
  const out = [];
  const clauses = raw.split(/[，,。！？!?\n；;]+/).map((s) => s.trim()).filter(Boolean);
  for (const clause of clauses) {
    if (!SPECIAL_DAY_CUE_RE.test(clause)) continue;
    if (QUESTION_IGNORE_RE.test(clause) || /^(?:你|猫猫|基米).{0,6}生日/.test(clause)) continue;
    const dateInfo = parseLunarDateFromText(clause) || parseSolarDateFromText(clause);
    if (!dateInfo) continue;

    let kind = '纪念日';
    let title = '';
    if (/生日|生辰/.test(clause)) {
      kind = '生日';
      const relMatch = /(妈妈|爸爸|老妈|老爸|老婆|老公|女朋友|男朋友|对象|闺蜜|女儿|儿子|猫猫|主子)的?(?:生日|生辰)/.exec(clause);
      if (relMatch) {
        title = `${speakerName}${relMatch[1]}的生日`;
      } else {
        title = `${speakerName}的生日`;
      }
    } else {
      const annivMatch = /(我们(?:在一起|恋爱|认识|结婚|领证)|结婚|领证|在一起|恋爱)(?:的)?(?:纪念日|日子|周年)?/.exec(clause);
      title = annivMatch ? `${annivMatch[1].replace(/^我们/, '和' + speakerName)}纪念日` : `${speakerName}的纪念日`;
    }

    out.push({
      title: title.slice(0, 40),
      kind,
      calendar: dateInfo.calendar,
      year: dateInfo.year,
      month: dateInfo.month,
      day: dateInfo.day,
      isLeap: Boolean(dateInfo.isLeap),
    });
  }
  return out;
}

export function computeNextSpecialDayOccurrence(entry, nowMs = Date.now()) {
  if (!entry || !entry.month || !entry.day) return null;
  const today = toBeijingYmd(nowMs);
  const m = Number(entry.month);
  const d = Number(entry.day);
  if (entry.calendar === 'lunar') {
    const curLunar = solarToLunar(today.year, today.month, today.day);
    if (!curLunar) return null;
    for (const ly of [curLunar.year - 1, curLunar.year, curLunar.year + 1]) {
      const occ = lunarToSolar(ly, m, d, Boolean(entry.isLeap));
      if (occ && occ.epochDay >= today.epochDay) {
        const nth = entry.year > 0 ? Math.max(0, ly - Number(entry.year)) : 0;
        return {
          daysUntil: occ.epochDay - today.epochDay,
          solarDate: occ,
          nth,
        };
      }
    }
    return null;
  }
  const trySolarYear = (yr) => {
    const ep = ymdToEpochDay(yr, m, d) ?? (m === 2 && d === 29 ? ymdToEpochDay(yr, 2, 28) : null);
    return ep !== null ? epochDayToYmd(ep) : null;
  };
  let occ = trySolarYear(today.year);
  if (!occ || occ.epochDay < today.epochDay) {
    occ = trySolarYear(today.year + 1);
  }
  if (!occ) return null;
  const nth = entry.year > 0 ? Math.max(0, occ.year - Number(entry.year)) : 0;
  return {
    daysUntil: occ.epochDay - today.epochDay,
    solarDate: occ,
    nth,
  };
}

export function describeSpecialDayCountdown(entry, occurrence) {
  if (!entry || !occurrence) return '';
  const { daysUntil, solarDate, nth } = occurrence;
  const lunarSuffix = entry.calendar === 'lunar'
    ? `（农历${formatLunarMonthDay(entry.month, entry.day, entry.isLeap)}）`
    : '';
  let nthText = '';
  if (nth > 0 && nth < 120) {
    nthText = entry.kind === '生日' ? `（${nth}岁）` : `（${nth}周年）`;
  }
  if (daysUntil === 0) {
    return `今天是${entry.title}${nthText}${lunarSuffix}！记得自然真诚地祝贺一句`;
  }
  const when = daysUntil === 1 ? '明天' : (daysUntil === 2 ? '后天' : `${daysUntil}天后(${solarDate.month}月${solarDate.day}日)`);
  return `${when}是${entry.title}${nthText}${lunarSuffix}`;
}

/**
 * 计算与某人的相识天数与周年里程碑提醒（仅在 100/200/520/1000 等里程碑日或满 N 周年当天返回文本，平时返回空串 0 Token）。
 */
export function computeMetMilestoneLine(firstMetMs, nowMs = Date.now(), whoLabel = '对方') {
  const metTs = Number(firstMetMs);
  if (!Number.isFinite(metTs) || metTs <= 0 || nowMs < metTs) return '';
  const d0 = toBeijingYmd(metTs);
  const d1 = toBeijingYmd(nowMs);
  const days = d1.epochDay - d0.epochDay + 1; // 相识当天算第 1 天
  if (days <= 1) return '';
  const years = d1.year - d0.year;
  const isLeapYear = (y) => (y % 4 === 0 && y % 100 !== 0) || (y % 400 === 0);
  const targetMonth = d0.month;
  const targetDay = (d0.month === 2 && d0.day === 29 && !isLeapYear(d1.year)) ? 28 : d0.day;
  if (years >= 1 && d1.month === targetMonth && d1.day === targetDay) {
    return `今天是你和${whoLabel}认识满 ${years} 周年的日子（第 ${days} 天）`;
  }
  if (MILESTONE_DAYS.has(days)) {
    return `今天是你和${whoLabel}认识的第 ${days} 天`;
  }
  return '';
}
