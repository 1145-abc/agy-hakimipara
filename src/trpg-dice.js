/**
 * TRPG 跑团骰娘引擎 & 海豹核心（SealDice dice.weizaima.com）全量兼容底座 (src/trpg-dice.js)
 *
 * - 零 Token 加密真随机指令：
 *   • 基础与检定：.r (含 FATE 4dF / 卡内变量 {属性} / 1d3+db / &武器宏) / .rb/.rp/.rh/.ra/.rc/.rah/.rab/.rap/.rav/.rcv/.sc/.ti/.li/.en/.ri/.init/.coc/.dnd/.ds/.d20/.jrrp
 *   • 多规则体系骰池：.ww (无限恐怖/WoD) / .dx (双重十字) / .rsr (暗影狂奔)
 *   • D&D 5e 战斗资源与休整：.buff (临时生命护盾与检定加值) / .ss (.法术位) / .cast (.施法) / .longrest (.长休) / .shortrest (.短休)
 *   • 海豹角色卡与名片：.st (支持 &武器宏 与 --over 穿盾) / .nn / .pc (跨群多角色卡) / .sn (自动群名片)
 *   • 规则速查、小队与多骰共存：.find / .help <词条> (BM25 规则词典) / .team (小队状态面板与全队检定) / .name & .namednd (随机起名) / .botlist (同群多骰避让)
 *   • 海豹牌堆、日志与口癖文案：.draw (JSON/YAML 牌堆) / .log (跑团日志与染色导出) / .set / .setcoc / .setcopy / .bot
 * - 使用 node:crypto randomInt 保证真随机，严禁 Math.random
 */

import { createHash, randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createTrpgDeckManager } from './trpg-deck.js';
import { createTrpgLogManager } from './trpg-log.js';
import { createTrpgHelpDocManager } from './trpg-helpdoc.js';
import {
  handleBotListCommand,
  handleNameGeneratorCommand,
  handleTeamCommand,
  shouldSilenceTrpgForBotCollision,
  unwrapLeadingAtSelfCommand,
} from './trpg-team-and-names.js';
import {
  TRPG_COPY_PRESETS,
  decorateTrpgReplyWithCopy,
  extractStMacros,
  formatSpellSlotsSummary,
  getCopyPresetMeta,
  handleBuffCommand,
  handleRestCommand,
  handleSpellSlotsCommand,
  resolveRollExprWithSheet,
  rollDoubleCrossPool,
  rollFateDiceTerm,
  rollShadowrunPool,
  rollWodPool,
} from './trpg-dice-pools-and-copy.js';
import { createTabletopGameManager } from './tabletop-games.js';

export const TRPG_RULE_SETS = ['coc7', 'coc7-strict', 'coc7-0', 'coc7-1', 'coc7-2', 'coc7-3', 'coc7-4', 'dnd5e'];
export { TRPG_COPY_PRESETS };

export const DEFAULT_TRPG_CONFIG = Object.freeze({
  enabled: false,
  allowGroups: [],
  ruleSet: 'coc7',
  copyPreset: 'standard',
  customCopy: {},
  personaRoastOnCrit: true,
  allowAiTools: true,
});

const ATTR_ALIASES = new Map([
  ['hp', 'hp'], ['生命', 'hp'], ['体力', 'hp'], ['生命值', 'hp'],
  ['maxhp', 'maxhp'], ['hpmax', 'maxhp'], ['生命上限', 'maxhp'], ['最大生命', 'maxhp'], ['最大体力', 'maxhp'],
  ['thp', 'thp'], ['临时生命', 'thp'], ['护盾', 'thp'],
  ['mp', 'mp'], ['魔法', 'mp'], ['魔法值', 'mp'], ['魔力', 'mp'],
  ['maxmp', 'maxmp'], ['mpmax', 'maxmp'], ['魔法上限', 'maxmp'],
  ['san', 'san'], ['理智', 'san'], ['理智值', 'san'], ['san值', 'san'],
  ['maxsan', 'maxsan'], ['sanmax', 'maxsan'], ['理智上限', 'maxsan'],
  ['luck', 'luck'], ['lck', 'luck'], ['幸运', 'luck'], ['运气', 'luck'],
  ['str', 'str'], ['力量', 'str'],
  ['con', 'con'], ['体质', 'con'],
  ['siz', 'siz'], ['体型', 'siz'],
  ['dex', 'dex'], ['敏捷', 'dex'],
  ['app', 'app'], ['外貌', 'app'],
  ['int', 'int'], ['智力', 'int'], ['灵感', 'int'],
  ['pow', 'pow'], ['意志', 'pow'],
  ['wis', 'wis'], ['感知', 'wis'],
  ['cha', 'cha'], ['魅力', 'cha'],
  ['edu', 'edu'], ['教育', 'edu'],
  ['ac', 'ac'], ['护甲', 'ac'], ['护甲等级', 'ac'],
  ['dc', 'dc'], ['法术豁免', 'dc'], ['难度等级', 'dc'],
  ['pp', 'pp'], ['被动察觉', 'pp'], ['被动感知', 'pp'],
  ['prof', 'prof'], ['熟练', 'prof'], ['熟练加值', 'prof'],
  ['db', 'db'], ['体格', 'build'], ['build', 'build'],
  ['mov', 'mov'], ['移动', 'mov'], ['移动力', 'mov'],
  ['cm', '克苏鲁神话'], ['克苏鲁神话', '克苏鲁神话'], ['克苏鲁', '克苏鲁神话'],
  ['侦查', '侦查'], ['聆听', '聆听'], ['心理学', '心理学'],
  ['图书馆', '图书馆'], ['图书馆使用', '图书馆'],
  ['话术', '话术'], ['说服', '说服'], ['魅惑', '魅惑'], ['恐吓', '恐吓'],
  ['潜行', '潜行'], ['闪避', '闪避'], ['斗殴', '斗殴'], ['格斗', '斗殴'], ['射击', '射击'],
  ['手枪', '手枪'], ['步枪', '步枪'],
  ['急救', '急救'], ['医学', '医学'], ['精神分析', '精神分析'],
  ['信用', '信用评级'], ['信誉', '信用评级'], ['信用评级', '信用评级'],
  ['计算机', '计算机使用'], ['电脑', '计算机使用'], ['计算机使用', '计算机使用'],
  ['机械维修', '机械维修'], ['电器维修', '电器维修'], ['汽车驾驶', '驾驶'], ['驾驶', '驾驶'],
  ['开锁', '锁匠'], ['撬锁', '锁匠'], ['锁匠', '锁匠'], ['妙手', '妙手'], ['巧手', '巧手'],
  ['乔装', '乔装'], ['导航', '导航'], ['博物学', '博物学'], ['神秘学', '神秘学'],
  ['追踪', '追踪'], ['投掷', '投掷'], ['攀爬', '攀爬'], ['跳跃', '跳跃'], ['游泳', '游泳'],
  ['估价', '估价'], ['会计', '会计'], ['历史', '历史'], ['法律', '法律'],
  ['考古学', '考古学'], ['人类学', '人类学'], ['生存', '生存'], ['领航', '导航'],
  // D&D 5e 常用技能
  ['运动', '运动'], ['体操', '体操'], ['特技', '体操'], ['隐匿', '隐匿'],
  ['奥秘', '奥秘'], ['调查', '调查'], ['自然', '自然'], ['宗教', '宗教'],
  ['驯兽', '驯兽'], ['洞悉', '洞悉'], ['医药', '医药'], ['察觉', '察觉'],
  ['求生', '求生'], ['欺瞒', '欺瞒'], ['威吓', '威吓'], ['表演', '表演'], ['游说', '游说'],
]);

const DND_ABILITY_KEYS = new Set(['str', 'dex', 'con', 'int', 'wis', 'cha', 'pow', 'app']);

const DND_SKILL_TO_ABILITY = Object.freeze({
  运动: 'str',
  体操: 'dex', 隐匿: 'dex', 潜行: 'dex', 巧手: 'dex', 妙手: 'dex',
  奥秘: 'int', 历史: 'int', 调查: 'int', 自然: 'int', 宗教: 'int',
  驯兽: 'wis', 洞悉: 'wis', 心理学: 'wis', 医药: 'wis', 医学: 'wis', 察觉: 'wis', 侦查: 'wis', 求生: 'wis', 生存: 'wis',
  欺瞒: 'cha', 话术: 'cha', 威吓: 'cha', 恐吓: 'cha', 表演: 'cha', 游说: 'cha', 说服: 'cha',
});

const COC7_HOUSE_RULES = Object.freeze({
  '0': {
    id: 'coc7-strict',
    name: '0 - CoC 7 官方严格规则',
    desc: '出目 1 为大成功；目标值 < 50 时 96~100 为大失败，否则仅 100 为大失败',
  },
  '1': {
    id: 'coc7',
    name: '1 - 默认常用村规',
    desc: '出目 1~5 且 ≤ 目标值为大成功；目标值 < 50 时 96~100 为大失败，否则仅 100 为大失败',
  },
  '2': {
    id: 'coc7-2',
    name: '2 - 严格惩罚村规',
    desc: '出目 1~5 且 ≤ 目标值为大成功；无论目标值大小，96~100 均判定为大失败',
  },
  '3': {
    id: 'coc7-3',
    name: '3 - 宽松爽团村规',
    desc: '出目 1~5 无条件大成功（即使技能不足 5）；96~100 无条件大失败',
  },
  '4': {
    id: 'coc7-4',
    name: '4 - 极严村规',
    desc: '仅出目 1 为大成功；96~100 均判定为大失败',
  },
});

const COC_TIER_RANK = Object.freeze({
  crit_success: 5,
  extreme: 4,
  hard: 3,
  regular: 2,
  fail: 0,
  fumble: -1,
});

const TI_SYMPTOMS = Object.freeze([
  '失忆：调查员回想不起离开安全地点后的任何事件，只记得自己身处此刻（持续 1d10 轮）',
  '假性残疾：调查员陷入心理性失明、失聪或某条肢体失去知觉（持续 1d10 轮）',
  '暴力倾向：陷入红眼狂暴状态，对周围所有人（无论敌友）无差别发起攻击（持续 1d10 轮）',
  '偏执：调查员对所有人充满猜忌，坚信周围正有人密谋加害自己（持续 1d10 轮）',
  '人际依赖：对某位在场角色或关键物品产生病态依恋，不愿离开其半步（持续 1d10 轮）',
  '昏厥：调查员当场昏厥倒地，失去意识直至清醒（持续 1d10 轮）',
  '逃避行为：强烈恐慌驱使调查员不顾一切逃离当前位置（持续 1d10 轮）',
  '歇斯底里：失控大笑、痛哭或尖叫胡言乱语，无法正常沟通（持续 1d10 轮）',
  '恐惧症：陷入特定恐惧发作（如黑暗/幽闭/血液/尖锐物等）并本能躲避（持续 1d10 轮）',
  '躁狂症：陷入强迫性亢奋行为（如反复计数/擦拭/大声念诵）难以自控（持续 1d10 轮）',
]);

const LI_SYMPTOMS = Object.freeze([
  '失忆：醒来后身处陌生之处，完全忘记了近一段时间里自己的身份与经历（持续 1d10 小时）',
  '被窃：清醒后发现身上贵重物品遗失，但毫无被盗过程记忆（持续 1d10 小时）',
  '遍体鳞伤：HP 降至一半或满身淤痕，却无法回忆伤势从何而来（持续 1d10 小时）',
  '暴力倾向：醒来时身边物品狼藉甚至有人受伤，手中握着凶器却无印象（持续 1d10 小时）',
  '极端信念：对某一事物或执念产生极端狂热或虚无偏执的信仰（持续 1d10 小时）',
  '重要之人：不顾当前危险一心试图寻找或保护心目中的重要之人（持续 1d10 小时）',
  '被收容：在警局拘留室、精神病院或病房的约束床上醒来，记忆支离破碎（持续 1d10 小时）',
  '逃避现实：发现自己已经身处远离案发现场的车站、旅馆或公路上（持续 1d10 小时）',
  '恐惧症：留下强烈的恐惧症后遗症，遇到相关刺激即极度失态（持续 1d10 小时）',
  '躁狂症：留下明显的强迫性躁狂表现，伴随短暂的失控期（持续 1d10 小时）',
]);

export function normalizeAttrName(rawName = '') {
  const s = String(rawName || '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  return ATTR_ALIASES.get(low) || ATTR_ALIASES.get(s) || s.slice(0, 24);
}

const ALLOWED_COPY_SLOTS = new Set([
  'crit_success', 'extreme', 'hard', 'regular', 'fail', 'fumble',
  'bot_on', 'bot_off', 'jrrp_high', 'jrrp_low',
]);

export function normalizeTrpgConfig(raw = {}, existing = DEFAULT_TRPG_CONFIG) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const prev = existing && typeof existing === 'object' ? existing : DEFAULT_TRPG_CONFIG;

  const parseGroups = (val) => {
    const arr = Array.isArray(val)
      ? val
      : (typeof val === 'string' ? val.split(/[\s,，、;；]+/).filter(Boolean) : []);
    const parsed = [...new Set(
      arr.map((x) => String(x || '').trim().replace(/^(?:(?:qq|wechat):)?group:/i, ''))
        .filter((x) => /^\d{4,20}$/.test(x))
    )].slice(0, 100);
    if (arr.length > 0 && parsed.length === 0) return ['__invalid_none__'];
    return parsed;
  };

  const ruleRaw = String(src.ruleSet !== undefined ? src.ruleSet : (prev.ruleSet || 'coc7')).trim().toLowerCase();
  const ruleSet = TRPG_RULE_SETS.includes(ruleRaw) ? ruleRaw : 'coc7';

  const copyRaw = String(src.copyPreset !== undefined ? src.copyPreset : (prev.copyPreset || 'standard')).trim().toLowerCase();
  const copyPreset = TRPG_COPY_PRESETS.includes(copyRaw) ? copyRaw : 'standard';

  const rawCustomCopy = src.customCopy !== undefined ? src.customCopy : prev.customCopy;
  const customCopy = {};
  if (rawCustomCopy && typeof rawCustomCopy === 'object' && !Array.isArray(rawCustomCopy)) {
    for (const [k, v] of Object.entries(rawCustomCopy)) {
      if (ALLOWED_COPY_SLOTS.has(k) && typeof v === 'string' && v.trim()) {
        customCopy[k] = v.trim().slice(0, 120);
      }
    }
  }

  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : Boolean(prev.enabled),
    allowGroups: src.allowGroups !== undefined ? parseGroups(src.allowGroups) : parseGroups(prev.allowGroups),
    ruleSet,
    copyPreset,
    customCopy,
    personaRoastOnCrit: src.personaRoastOnCrit !== undefined
      ? Boolean(src.personaRoastOnCrit)
      : (prev.personaRoastOnCrit !== false),
    allowAiTools: src.allowAiTools !== undefined
      ? Boolean(src.allowAiTools)
      : (prev.allowAiTools !== false),
  };
}

export function isTrpgSessionAllowed(sessionKey, config = DEFAULT_TRPG_CONFIG) {
  const cfg = normalizeTrpgConfig(config);
  if (!cfg.enabled) return false;
  const k = String(sessionKey || '').trim();
  if (!k) return false;
  if (!cfg.allowGroups.length) return true;
  const m = /^(?:(?:qq|wechat):)?group:(\d+)$/i.exec(k);
  if (m) {
    const gid = m[1];
    return cfg.allowGroups.includes(gid) || cfg.allowGroups.includes(k);
  }
  return false;
}

function rollSingleDie(sides) {
  return randomInt(1, sides + 1);
}

/**
 * 投掷一次 CoC 7 奖惩骰（b/b1~b5 奖励骰，p/p1~p5 惩罚骰）。
 */
function rollBonusOrPenaltyDie(kind, count = 1) {
  const cnt = Math.max(1, Math.min(5, Math.round(Number(count) || 1)));
  const units = randomInt(0, 10);
  const tensRolls = [];
  for (let i = 0; i < cnt + 1; i += 1) {
    tensRolls.push(randomInt(0, 10) * 10);
  }
  const candidates = tensRolls.map((t) => (t === 0 && units === 0 ? 100 : t + units));
  const total = kind === 'b' ? Math.min(...candidates) : Math.max(...candidates);
  const label = kind === 'b' ? `奖励骰(${cnt})` : `惩罚骰(${cnt})`;
  return {
    total,
    candidates,
    detail: `${label}[${candidates.join(', ')}] → ${total}`,
  };
}

/**
 * 解析并投掷一次表达式（不含 `#` 重复前缀）：支持 `d100`, `d`, `3d6+2`, `2d20kh1`, `4d6k3`, `2d20kl1`, `4df`, `b1`, `p2`。
 */
function rollOnceExpression(singleExpr) {
  let clean = String(singleExpr || '').replace(/\s+/g, '').toLowerCase();
  if (!clean) throw new Error('骰子表达式不能为空');
  if (clean === 'd') clean = '1d100';

  const bpMatch = /^([bp])(\d*)$/.exec(clean);
  if (bpMatch) {
    const kind = bpMatch[1];
    const cnt = bpMatch[2] ? Number(bpMatch[2]) : 1;
    if (!Number.isInteger(cnt) || cnt < 1 || cnt > 5) {
      throw new Error('奖惩骰数量需在 1~5 之间');
    }
    const bp = rollBonusOrPenaltyDie(kind, cnt);
    return {
      expr: clean,
      total: bp.total,
      detail: bp.detail,
    };
  }

  const norm = /^[+-]/.test(clean) ? clean : `+${clean}`;
  const tokens = norm.match(/[+-][^+-]+/g);
  if (!tokens || tokens.join('') !== norm) {
    throw new Error(`无法解析骰子表达式：${singleExpr}`);
  }
  if (tokens.length > 16) {
    throw new Error('表达式段数过多（最多 16 段）');
  }

  let total = 0;
  const detailParts = [];
  let hasDice = false;

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    const sign = tok[0] === '-' ? -1 : 1;
    const body = tok.slice(1);
    const signPrefix = idx === 0 ? (sign < 0 ? '-' : '') : (sign < 0 ? ' - ' : ' + ');

    if (/^\d+$/.test(body)) {
      const val = Number(body);
      if (val > 1_000_000) throw new Error('常数过大');
      total += sign * val;
      detailParts.push(`${signPrefix}${val}`);
      continue;
    }

    const fateMatch = /^(\d*)df$/.exec(body);
    if (fateMatch) {
      hasDice = true;
      const fCount = fateMatch[1] ? Number(fateMatch[1]) : 4;
      const fRes = rollFateDiceTerm(fCount);
      total += sign * fRes.sum;
      detailParts.push(`${signPrefix}${fRes.detail}`);
      continue;
    }

    const dm = /^(\d*)d(\d+)(?:(kh|kl|k)(\d+))?$/.exec(body);
    if (!dm) {
      throw new Error(`非法骰子项：${body}`);
    }
    hasDice = true;
    const count = dm[1] ? Number(dm[1]) : 1;
    const sides = Number(dm[2]);
    const keepMode = dm[3] === 'k' ? 'kh' : (dm[3] || '');
    const keepCount = dm[4] ? Number(dm[4]) : 0;

    if (!Number.isInteger(count) || count < 1 || count > 100) {
      throw new Error('单组骰子颗数必须在 1~100 之间');
    }
    if (!Number.isInteger(sides) || sides < 1 || sides > 10000) {
      throw new Error('骰子面数必须在 1~10000 之间');
    }

    const rolls = [];
    for (let i = 0; i < count; i += 1) {
      rolls.push(rollSingleDie(sides));
    }

    let kept = rolls;
    if (keepMode) {
      if (!Number.isInteger(keepCount) || keepCount < 1 || keepCount > count) {
        throw new Error(`保留颗数 ${keepCount} 超出总颗数 ${count}`);
      }
      const indexed = rolls.map((v, i) => ({ v, i }));
      indexed.sort((a, b) => (keepMode === 'kh' ? b.v - a.v : a.v - b.v));
      const pickedSet = new Set(indexed.slice(0, keepCount).map((x) => x.i));
      kept = rolls.filter((_v, i) => pickedSet.has(i));
    }

    const sum = kept.reduce((a, b) => a + b, 0);
    total += sign * sum;
    if (count === 1 && !keepMode) {
      detailParts.push(`${signPrefix}${sum}`);
    } else if (keepMode) {
      detailParts.push(`${signPrefix}[${rolls.join(',')}]取(${kept.join(',')})=${sum}`);
    } else {
      detailParts.push(`${signPrefix}[${rolls.join('+')}]`);
    }
  }

  if (!hasDice && tokens.length === 1) {
    throw new Error(`未包含骰子（例如 1d100 或 2d6+3）：${singleExpr}`);
  }

  return {
    expr: clean,
    total,
    detail: detailParts.join(''),
  };
}

/**
 * 投掷完整骰子表达式，支持 `3#2d6+1` 重复投掷。
 */
export function rollDiceExpression(rawExpr = '1d100') {
  const input = String(rawExpr || '1d100').trim();
  const repMatch = /^(\d+)\s*#\s*(.+)$/.exec(input);
  let repeat = 1;
  let body = input;
  if (repMatch) {
    repeat = Number(repMatch[1]);
    body = repMatch[2].trim();
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) {
      throw new Error('重复次数必须在 1~10 之间');
    }
  }

  const results = [];
  for (let i = 0; i < repeat; i += 1) {
    results.push(rollOnceExpression(body));
  }

  return {
    expr: input,
    repeat,
    results,
    total: results.length === 1 ? results[0].total : results.map((r) => r.total),
  };
}

/**
 * 归一化房规 ID（支持 0~4 / strict / coc7 / dnd5e）。
 */
export function resolveCoc7RuleId(ruleSet = 'coc7') {
  const raw = String(ruleSet || 'coc7').trim().toLowerCase();
  if (raw === 'dnd' || raw === 'dnd5e' || raw === '20' || raw === 'd20') return 'dnd5e';
  if (raw === '0' || raw === 'strict' || raw === 'coc7-0' || raw === 'coc7-strict') return 'coc7-strict';
  if (raw === '1' || raw === 'coc7-1' || raw === 'coc7' || raw === 'coc' || raw === '100' || raw === 'default') return 'coc7';
  if (raw === '2' || raw === 'coc7-2') return 'coc7-2';
  if (raw === '3' || raw === 'coc7-3') return 'coc7-3';
  if (raw === '4' || raw === 'coc7-4') return 'coc7-4';
  return 'coc7';
}

/**
 * CoC 7 版成功率判定（含通用规则与 0~4 房规）。
 */
export function judgeCoc7(roll, target, ruleSet = 'coc7') {
  const r = Number(roll);
  const t = Math.max(0, Math.min(999, Math.round(Number(target) || 0)));
  const rule = resolveCoc7RuleId(ruleSet);

  let isCritSuccess = false;
  if (rule === 'coc7-strict' || rule === 'coc7-4') {
    isCritSuccess = r === 1;
  } else if (rule === 'coc7-3') {
    isCritSuccess = r >= 1 && r <= 5;
  } else {
    isCritSuccess = r === 1 || (r <= 5 && t >= 5 && r <= t);
  }
  if (isCritSuccess) {
    return { tier: 'crit_success', label: '🌟 大成功', success: true, isCrit: true };
  }

  let isFumble = false;
  if (rule === 'coc7-2' || rule === 'coc7-3' || rule === 'coc7-4') {
    isFumble = r >= 96;
  } else {
    isFumble = r === 100 || (t < 50 && r >= 96);
  }
  if (isFumble) {
    return { tier: 'fumble', label: '💀 大失败', success: false, isCrit: true };
  }

  if (r <= Math.floor(t / 5) && r <= t) {
    return { tier: 'extreme', label: '✨ 极难成功', success: true, isCrit: false };
  }
  if (r <= Math.floor(t / 2) && r <= t) {
    return { tier: 'hard', label: '👍 困难成功', success: true, isCrit: false };
  }
  if (r <= t) {
    return { tier: 'regular', label: '✅ 成功', success: true, isCrit: false };
  }
  return { tier: 'fail', label: '❌ 失败', success: false, isCrit: false };
}

function calcCocDbAndBuild(str, siz) {
  const sum = str + siz;
  if (sum <= 64) return { db: '-2', build: -2 };
  if (sum <= 84) return { db: '-1', build: -1 };
  if (sum <= 124) return { db: '0', build: 0 };
  if (sum <= 164) return { db: '+1d4', build: 1 };
  if (sum <= 204) return { db: '+1d6', build: 2 };
  return { db: '+2d6', build: 3 };
}

function calcCocMov(str, dex, siz) {
  if (dex < siz && str < siz) return 7;
  if (dex > siz && str > siz) return 9;
  return 8;
}

function formatCocAttributeRoll() {
  const r3 = () => (rollSingleDie(6) + rollSingleDie(6) + rollSingleDie(6)) * 5;
  const r2p6 = () => (rollSingleDie(6) + rollSingleDie(6) + 6) * 5;
  const str = r3();
  const con = r3();
  const siz = r2p6();
  const dex = r3();
  const app = r3();
  const intVal = r2p6();
  const pow = r3();
  const edu = r2p6();
  const luck = r3();
  const hp = Math.floor((con + siz) / 10);
  const mp = Math.floor(pow / 5);
  const san = pow;
  const { db, build } = calcCocDbAndBuild(str, siz);
  const mov = calcCocMov(str, dex, siz);
  const sumNoLuck = str + con + siz + dex + app + intVal + pow + edu;
  return {
    attrs: { str, con, siz, dex, app, int: intVal, pow, edu, luck, hp, mp, san, db, build, mov },
    total: sumNoLuck,
    totalWithLuck: sumNoLuck + luck,
  };
}

function formatDndArray() {
  const arr = [];
  for (let i = 0; i < 6; i += 1) {
    const r = [rollSingleDie(6), rollSingleDie(6), rollSingleDie(6), rollSingleDie(6)];
    r.sort((a, b) => a - b);
    arr.push(r[1] + r[2] + r[3]);
  }
  return { values: arr, sum: arr.reduce((a, b) => a + b, 0) };
}

export function extractQqGroupIdFromSessionKey(sessionKey = '') {
  const m = /^(?:qq:)?group:(\d{4,20})$/i.exec(String(sessionKey || '').trim());
  return m ? m[1] : '';
}

function cleanCardName(raw = '') {
  return String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 32);
}

function expandSlashMaxVitals(body = '') {
  return String(body || '')
    .replace(/(hp|生命值?|体力)\s*[:=]?\s*(\d+)\s*\/\s*(\d+)/gi, 'hp=$2 maxhp=$3')
    .replace(/(san|理智值?)\s*[:=]?\s*(\d+)\s*\/\s*(\d+)/gi, 'san=$2 maxsan=$3')
    .replace(/(mp|魔法值?|魔力)\s*[:=]?\s*(\d+)\s*\/\s*(\d+)/gi, 'mp=$2 maxmp=$3');
}

function parseStAssignments(rawBody) {
  const body = expandSlashMaxVitals(rawBody);
  const attrs = {};
  const deltaOps = [];
  const re = /([^\d\s+=:：-]+)\s*([+=:-]?)\s*([+-]?\d+(?:d\d+)?)/gi;
  let m;
  while ((m = re.exec(body)) !== null) {
    const name = m[1].trim();
    const op = m[2];
    const valStr = m[3].trim();
    if (!name) continue;
    if ((op === '' || op === '=' || op === ':') && !/^[+-]/.test(valStr) && /^\d+$/.test(valStr)) {
      attrs[name] = Number(valStr);
    } else {
      deltaOps.push({ name, expr: op === '-' ? `-${valStr.replace(/^[+-]/, '')}` : valStr });
    }
  }
  return { attrs, deltaOps };
}

/**
 * 持久化 TRPG 人物卡、武器宏、法术位、BUFF、小队、多骰避让、跨群 .pc 卡、.sn 名片、先攻表、房规、词典、牌堆与日志。
 */
export function createTrpgStore(stateDir) {
  const file = path.join(stateDir, 'trpg-state.json');
  let data = {
    sheets: {},
    initiatives: {},
    initiativeCursors: {},
    roomRules: {},
    copyPresets: {}, // sessionKey -> 'standard'|'neko'|'keeper'
    pcCards: {}, // userId -> { [cardName]: { name, attrs, macros, buffs, spellSlots, updatedAt } }
    pcBindings: {}, // "sessionKey::userId" -> cardName
    snModes: {}, // "sessionKey::userId" -> { mode: 'coc'|'dnd'|'custom', template: '' }
    botMutedSessions: {}, // sessionKey -> true
    teams: {}, // sessionKey -> [{ userId, name, joinedAt }]
    botLists: {}, // sessionKey -> [{ userId, name, addedAt }]
  };

  const load = () => {
    if (!fs.existsSync(file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        data = {
          sheets: parsed.sheets && typeof parsed.sheets === 'object' ? parsed.sheets : {},
          initiatives: parsed.initiatives && typeof parsed.initiatives === 'object' ? parsed.initiatives : {},
          initiativeCursors: parsed.initiativeCursors && typeof parsed.initiativeCursors === 'object' ? parsed.initiativeCursors : {},
          roomRules: parsed.roomRules && typeof parsed.roomRules === 'object' ? parsed.roomRules : {},
          copyPresets: parsed.copyPresets && typeof parsed.copyPresets === 'object' ? parsed.copyPresets : {},
          pcCards: parsed.pcCards && typeof parsed.pcCards === 'object' ? parsed.pcCards : {},
          pcBindings: parsed.pcBindings && typeof parsed.pcBindings === 'object' ? parsed.pcBindings : {},
          snModes: parsed.snModes && typeof parsed.snModes === 'object' ? parsed.snModes : {},
          botMutedSessions: parsed.botMutedSessions && typeof parsed.botMutedSessions === 'object' ? parsed.botMutedSessions : {},
          teams: parsed.teams && typeof parsed.teams === 'object' ? parsed.teams : {},
          botLists: parsed.botLists && typeof parsed.botLists === 'object' ? parsed.botLists : {},
        };
      }
    } catch {}
  };
  load();

  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  };

  const sheetKey = (sessionKey, userId) => `${String(sessionKey || '').trim()}::${String(userId || '').trim()}`;

  function resolveBoundPcRecord(sessionKey, userId) {
    const uid = String(userId || '').trim();
    const sk = sheetKey(sessionKey, uid);
    const boundName = data.pcBindings?.[sk];
    if (!boundName) return null;
    const bucket = data.pcCards?.[uid];
    const card = bucket && bucket[boundName];
    if (!card) {
      delete data.pcBindings[sk];
      return null;
    }
    return { boundName, card };
  }

  function ensureLocalSheetRecord(sessionKey, userId, fallbackName = '') {
    const uid = String(userId || '').trim();
    const sk = sheetKey(sessionKey, uid);
    if (!data.sheets[sk]) {
      data.sheets[sk] = {
        sessionKey: String(sessionKey),
        userId: uid,
        name: String(fallbackName || uid),
        attrs: {},
        macros: {},
        buffs: {},
        spellSlots: {},
        updatedAt: Date.now(),
      };
    }
    const rec = data.sheets[sk];
    if (!rec.attrs || typeof rec.attrs !== 'object') rec.attrs = {};
    if (!rec.macros || typeof rec.macros !== 'object') rec.macros = {};
    if (!rec.buffs || typeof rec.buffs !== 'object') rec.buffs = {};
    if (!rec.spellSlots || typeof rec.spellSlots !== 'object') rec.spellSlots = {};
    return rec;
  }

  function resolveMutableCardTarget(sessionKey, userId, fallbackName = '') {
    const bound = resolveBoundPcRecord(sessionKey, userId);
    if (bound) {
      if (!bound.card.attrs || typeof bound.card.attrs !== 'object') bound.card.attrs = {};
      if (!bound.card.macros || typeof bound.card.macros !== 'object') bound.card.macros = {};
      if (!bound.card.buffs || typeof bound.card.buffs !== 'object') bound.card.buffs = {};
      if (!bound.card.spellSlots || typeof bound.card.spellSlots !== 'object') bound.card.spellSlots = {};
      return bound.card;
    }
    return ensureLocalSheetRecord(sessionKey, userId, fallbackName);
  }

  function cloneSlots(slots = {}) {
    const out = {};
    for (const [k, v] of Object.entries(slots || {})) {
      if (v && typeof v === 'object') out[k] = { cur: Number(v.cur) || 0, max: Number(v.max) || 0 };
    }
    return out;
  }

  function getBoundPcName(sessionKey, userId) {
    return resolveBoundPcRecord(sessionKey, userId)?.boundName || '';
  }

  function getSheet(sessionKey, userId) {
    const uid = String(userId || '').trim();
    const sk = sheetKey(sessionKey, uid);
    const bound = resolveBoundPcRecord(sessionKey, uid);
    if (bound) {
      return {
        sessionKey: String(sessionKey),
        userId: uid,
        name: bound.card.name,
        customName: bound.card.name,
        boundPcName: bound.boundName,
        attrs: { ...(bound.card.attrs || {}) },
        macros: { ...(bound.card.macros || {}) },
        buffs: { ...(bound.card.buffs || {}) },
        spellSlots: cloneSlots(bound.card.spellSlots),
        updatedAt: bound.card.updatedAt || 0,
      };
    }
    const s = data.sheets[sk];
    return s
      ? {
          ...s,
          attrs: { ...(s.attrs || {}) },
          macros: { ...(s.macros || {}) },
          buffs: { ...(s.buffs || {}) },
          spellSlots: cloneSlots(s.spellSlots),
        }
      : null;
  }

  function setSheetName(sessionKey, userId, customName = '') {
    const uid = String(userId || '').trim();
    const clean = cleanCardName(customName);
    const rec = ensureLocalSheetRecord(sessionKey, uid, uid);
    rec.customName = clean;
    rec.name = clean || rec.name || uid;
    rec.updatedAt = Date.now();
    save();
    return getSheet(sessionKey, uid);
  }

  function setAttrs(sessionKey, userId, attrsObj, { name = '' } = {}) {
    const uid = String(userId || '').trim();
    const bound = resolveBoundPcRecord(sessionKey, uid);
    const target = resolveMutableCardTarget(sessionKey, uid, name);

    for (const [k, v] of Object.entries(attrsObj || {})) {
      const norm = normalizeAttrName(k);
      const n = Number(v);
      if (!norm || !Number.isFinite(n)) continue;
      target.attrs[norm] = Math.round(n);
    }
    if (!bound && !target.customName && name) {
      target.name = String(name);
    }
    target.updatedAt = Date.now();
    save();
    return getSheet(sessionKey, uid);
  }

  function setMacros(sessionKey, userId, macrosObj, { name = '' } = {}) {
    const uid = String(userId || '').trim();
    const target = resolveMutableCardTarget(sessionKey, uid, name);
    for (const [k, v] of Object.entries(macrosObj || {})) {
      const cleanK = String(k || '').trim().replace(/^&/, '').slice(0, 24);
      const cleanV = String(v || '').trim().slice(0, 64);
      if (!cleanK || !cleanV) continue;
      target.macros[cleanK] = cleanV;
    }
    target.updatedAt = Date.now();
    save();
    return getSheet(sessionKey, uid);
  }

  function deleteMacro(sessionKey, userId, rawMacroName) {
    const cleanK = String(rawMacroName || '').trim().replace(/^&/, '');
    if (!cleanK) return false;
    const sheet = getSheet(sessionKey, userId);
    if (!sheet) return false;
    const target = resolveMutableCardTarget(sessionKey, userId);
    const hitKey = Object.keys(target.macros || {}).find((k) => k.toLowerCase() === cleanK.toLowerCase());
    if (!hitKey) return false;
    delete target.macros[hitKey];
    target.updatedAt = Date.now();
    save();
    return true;
  }

  function setBuff(sessionKey, userId, attrRaw, val) {
    const norm = normalizeAttrName(attrRaw);
    if (!norm) return null;
    const target = resolveMutableCardTarget(sessionKey, userId);
    const n = Math.round(Number(val) || 0);
    if (n === 0) delete target.buffs[norm];
    else target.buffs[norm] = n;
    target.updatedAt = Date.now();
    save();
    return { ...target.buffs };
  }

  function removeBuff(sessionKey, userId, attrRaw) {
    const norm = normalizeAttrName(attrRaw);
    const sheet = getSheet(sessionKey, userId);
    if (!norm || !sheet?.buffs || sheet.buffs[norm] === undefined) return false;
    const target = resolveMutableCardTarget(sessionKey, userId);
    delete target.buffs[norm];
    target.updatedAt = Date.now();
    save();
    return true;
  }

  function clearBuffs(sessionKey, userId) {
    const sheet = getSheet(sessionKey, userId);
    if (!sheet) return;
    const target = resolveMutableCardTarget(sessionKey, userId);
    target.buffs = {};
    target.updatedAt = Date.now();
    save();
  }

  function getSpellSlots(sessionKey, userId) {
    return getSheet(sessionKey, userId)?.spellSlots || {};
  }

  function setSpellSlotLevel(sessionKey, userId, level, cur, max) {
    const lvl = String(Math.max(1, Math.min(9, Number(level) || 1)));
    const m = Math.max(0, Math.min(20, Math.round(Number(max) || 0)));
    const c = Math.max(0, Math.min(m, Math.round(Number(cur) || 0)));
    const target = resolveMutableCardTarget(sessionKey, userId);
    if (m === 0) delete target.spellSlots[lvl];
    else target.spellSlots[lvl] = { cur: c, max: m };
    target.updatedAt = Date.now();
    save();
    return cloneSlots(target.spellSlots);
  }

  function restoreAllSpellSlots(sessionKey, userId) {
    const sheet = getSheet(sessionKey, userId);
    if (!sheet || !Object.keys(sheet.spellSlots || {}).length) return {};
    const target = resolveMutableCardTarget(sessionKey, userId);
    for (const rec of Object.values(target.spellSlots)) {
      if (rec && typeof rec === 'object' && Number(rec.max) > 0) {
        rec.cur = Number(rec.max);
      }
    }
    target.updatedAt = Date.now();
    save();
    return cloneSlots(target.spellSlots);
  }

  function clearSpellSlots(sessionKey, userId) {
    const sheet = getSheet(sessionKey, userId);
    if (!sheet) return;
    const target = resolveMutableCardTarget(sessionKey, userId);
    target.spellSlots = {};
    target.updatedAt = Date.now();
    save();
  }

  function deleteAttr(sessionKey, userId, attrRaw) {
    const attr = normalizeAttrName(attrRaw);
    if (!attr) return false;
    const uid = String(userId || '').trim();
    const bound = resolveBoundPcRecord(sessionKey, uid);
    if (bound) {
      if (!bound.card.attrs || !Object.prototype.hasOwnProperty.call(bound.card.attrs, attr)) return false;
      delete bound.card.attrs[attr];
      bound.card.updatedAt = Date.now();
      save();
      return true;
    }
    const sk = sheetKey(sessionKey, uid);
    const cur = data.sheets[sk];
    if (!cur || !cur.attrs || !Object.prototype.hasOwnProperty.call(cur.attrs, attr)) {
      return false;
    }
    delete cur.attrs[attr];
    cur.updatedAt = Date.now();
    save();
    return true;
  }

  function adjustAttr(sessionKey, userId, attrRaw, deltaExpr, { name = '', bypassTempHp = false } = {}) {
    const attr = normalizeAttrName(attrRaw);
    if (!attr) throw new Error('属性名不能为空');
    const sheet = getSheet(sessionKey, userId);
    const curVal = Number(sheet?.attrs?.[attr] ?? 0);
    const curThp = Number(sheet?.attrs?.thp ?? 0);
    const rawStr = String(deltaExpr || '').trim();
    let delta = 0;
    let rollDetail = '';
    if (/^[+-]?\d+$/.test(rawStr)) {
      delta = Number(rawStr);
    } else {
      const rolled = rollDiceExpression(rawStr);
      delta = Number(rolled.total) || 0;
      rollDetail = rolled.results?.[0]?.detail || '';
    }

    if (attr === 'hp' && delta < 0 && !bypassTempHp && curThp > 0) {
      const loss = Math.abs(delta);
      const absorbed = Math.min(curThp, loss);
      const remLoss = loss - absorbed;
      const nextThp = curThp - absorbed;
      const nextHp = Math.max(0, curVal - remLoss);
      setAttrs(sessionKey, userId, { hp: nextHp }, { name });
      if (nextThp > 0) setAttrs(sessionKey, userId, { thp: nextThp }, { name });
      else deleteAttr(sessionKey, userId, 'thp');
      return {
        attr,
        before: curVal,
        delta,
        after: nextHp,
        absorbed,
        thpBefore: curThp,
        thpAfter: nextThp,
        rollDetail,
        sheet: getSheet(sessionKey, userId),
      };
    }

    let nextVal = Math.max(0, curVal + delta);
    if (attr === 'hp' && delta > 0 && sheet?.attrs?.maxhp !== undefined && Number(sheet.attrs.maxhp) > 0) {
      nextVal = Math.min(Number(sheet.attrs.maxhp), nextVal);
    }
    const updated = setAttrs(sessionKey, userId, { [attr]: nextVal }, { name });
    return { attr, before: curVal, delta, after: nextVal, absorbed: 0, rollDetail, sheet: updated };
  }

  function importSheetText(sessionKey, userId, rawContent, { playerName = '', asPcCard = false } = {}) {
    const uid = String(userId || '').trim();
    const sess = String(sessionKey || '').trim();
    if (!uid) throw new Error('userId 不能为空');
    if (!asPcCard && !sess) throw new Error('sessionKey 不能为空');

    const raw = String(rawContent || '').trim();
    if (!raw) throw new Error('导入人物卡内容不能为空');

    let attrs = {};
    let macros = {};
    let cardName = cleanCardName(playerName);

    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('JSON 人物卡必须是对象格式');
      }
      if (parsed.name && !cardName) cardName = cleanCardName(parsed.name);
      const attrSrc = (parsed.attrs && typeof parsed.attrs === 'object') ? parsed.attrs : parsed;
      for (const [k, v] of Object.entries(attrSrc)) {
        if (['name', 'userId', 'sessionKey', 'macros', 'buffs', 'spellSlots', 'updatedAt'].includes(k)) continue;
        if (typeof v === 'string' && k.startsWith('&')) {
          macros[k.slice(1)] = v;
          continue;
        }
        const n = Number(v);
        if (Number.isFinite(n)) attrs[normalizeAttrName(k)] = Math.round(n);
      }
      if (parsed.macros && typeof parsed.macros === 'object') {
        for (const [mk, mv] of Object.entries(parsed.macros)) {
          if (mk && mv) macros[String(mk).replace(/^&/, '')] = String(mv);
        }
      }
    } else {
      const body = raw.replace(/^[.。]\s*st\b\s*/i, '').trim();
      const extracted = extractStMacros(body);
      macros = extracted.macros;
      const parsedSt = parseStAssignments(extracted.remainingBody);
      for (const [k, v] of Object.entries(parsedSt.attrs)) {
        attrs[normalizeAttrName(k)] = v;
      }
    }

    const attrCount = Object.keys(attrs).length;
    const macroCount = Object.keys(macros).length;
    if (!attrCount && !macroCount) {
      throw new Error('未能从文本中解析出任何属性或武器宏（支持粘贴 `.st 力量60 侦查75 &手枪=1d10` 或 JSON 对象）');
    }

    if (asPcCard) {
      const targetPcName = cardName || `角色_${uid.slice(-4)}`;
      createOrUpdatePcCard(uid, targetPcName, attrs, { bindSessionKey: sess, replaceAttrs: false, macros });
      return {
        mode: 'pc',
        sheet: sess ? getSheet(sess, uid) : getPcCard(uid, targetPcName),
        importedAttrCount: attrCount,
        importedMacroCount: macroCount,
      };
    }

    if (cardName) setSheetName(sess, uid, cardName);
    if (attrCount) setAttrs(sess, uid, attrs, { name: cardName || uid });
    if (macroCount) setMacros(sess, uid, macros, { name: cardName || uid });
    return {
      mode: 'sheet',
      sheet: getSheet(sess, uid),
      importedAttrCount: attrCount,
      importedMacroCount: macroCount,
    };
  }

  function deleteSheet(sessionKey, userId) {
    const uid = String(userId || '').trim();
    const sk = sheetKey(sessionKey, uid);
    let existed = Boolean(data.sheets[sk]);
    delete data.sheets[sk];
    if (data.pcBindings?.[sk]) {
      delete data.pcBindings[sk];
      existed = true;
    }
    if (existed) save();
    return existed;
  }

  function listSheets(sessionKey = '') {
    const targetSession = String(sessionKey || '').trim();
    const prefix = targetSession ? `${targetSession}::` : '';
    const outMap = new Map();

    for (const [sk, s] of Object.entries(data.sheets)) {
      if (prefix && !sk.startsWith(prefix)) continue;
      outMap.set(sk, {
        ...s,
        attrs: { ...(s.attrs || {}) },
        macros: { ...(s.macros || {}) },
        buffs: { ...(s.buffs || {}) },
        spellSlots: cloneSlots(s.spellSlots),
      });
    }
    for (const [sk, cardName] of Object.entries(data.pcBindings || {})) {
      if (prefix && !sk.startsWith(prefix)) continue;
      const sepIdx = sk.lastIndexOf('::');
      if (sepIdx <= 0) continue;
      const sess = sk.slice(0, sepIdx);
      const uid = sk.slice(sepIdx + 2);
      const card = data.pcCards?.[uid]?.[cardName];
      if (!card) continue;
      outMap.set(sk, {
        sessionKey: sess,
        userId: uid,
        name: card.name,
        customName: card.name,
        boundPcName: card.name,
        attrs: { ...(card.attrs || {}) },
        macros: { ...(card.macros || {}) },
        buffs: { ...(card.buffs || {}) },
        spellSlots: cloneSlots(card.spellSlots),
        updatedAt: card.updatedAt || 0,
      });
    }
    return [...outMap.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  // ── 海豹 .pc 跨群个人多角色卡管理 ──────────────────────────────────────────

  function createOrUpdatePcCard(userId, rawCardName, attrsObj = {}, { bindSessionKey = '', replaceAttrs = false, macros = null } = {}) {
    const uid = String(userId || '').trim();
    const cardName = cleanCardName(rawCardName);
    if (!uid || !cardName) throw new Error('角色卡名称不能为空');
    if (!data.pcCards[uid] || typeof data.pcCards[uid] !== 'object') {
      data.pcCards[uid] = {};
    }
    const existing = data.pcCards[uid][cardName];
    const nextAttrs = replaceAttrs ? {} : { ...(existing?.attrs || {}) };
    for (const [k, v] of Object.entries(attrsObj || {})) {
      const norm = normalizeAttrName(k);
      const n = Number(v);
      if (norm && Number.isFinite(n)) nextAttrs[norm] = Math.round(n);
    }
    const nextMacros = replaceAttrs ? {} : { ...(existing?.macros || {}) };
    if (macros && typeof macros === 'object') {
      for (const [mk, mv] of Object.entries(macros)) {
        if (mk && mv) nextMacros[String(mk).replace(/^&/, '').slice(0, 24)] = String(mv).slice(0, 64);
      }
    }
    data.pcCards[uid][cardName] = {
      userId: uid,
      name: cardName,
      attrs: nextAttrs,
      macros: nextMacros,
      buffs: replaceAttrs ? {} : { ...(existing?.buffs || {}) },
      spellSlots: replaceAttrs ? {} : cloneSlots(existing?.spellSlots),
      updatedAt: Date.now(),
    };
    if (bindSessionKey) {
      data.pcBindings[sheetKey(bindSessionKey, uid)] = cardName;
    }
    save();
    return {
      ...data.pcCards[uid][cardName],
      attrs: { ...nextAttrs },
      macros: { ...nextMacros },
    };
  }

  function getPcCard(userId, rawCardName) {
    const uid = String(userId || '').trim();
    const cardName = cleanCardName(rawCardName);
    const bucket = data.pcCards?.[uid];
    if (!bucket) return null;
    const hit = bucket[cardName] || Object.values(bucket).find((c) => c?.name?.toLowerCase() === cardName.toLowerCase());
    return hit
      ? {
          ...hit,
          attrs: { ...(hit.attrs || {}) },
          macros: { ...(hit.macros || {}) },
          buffs: { ...(hit.buffs || {}) },
          spellSlots: cloneSlots(hit.spellSlots),
        }
      : null;
  }

  function bindPcCard(sessionKey, userId, rawCardName) {
    const uid = String(userId || '').trim();
    const card = getPcCard(uid, rawCardName);
    if (!card) return null;
    data.pcBindings[sheetKey(sessionKey, uid)] = card.name;
    save();
    return card;
  }

  function unbindPcCard(sessionKey, userId) {
    const sk = sheetKey(sessionKey, userId);
    const prev = data.pcBindings?.[sk] || '';
    if (prev) {
      delete data.pcBindings[sk];
      save();
    }
    return prev;
  }

  function listPcCards(userId = '', sessionKey = '') {
    const uidFilter = String(userId || '').trim();
    const boundHere = uidFilter && sessionKey ? getBoundPcName(sessionKey, uidFilter) : '';
    const out = [];
    for (const [uid, bucket] of Object.entries(data.pcCards || {})) {
      if (uidFilter && uid !== uidFilter) continue;
      for (const card of Object.values(bucket || {})) {
        if (!card || !card.name) continue;
        const boundSessions = Object.entries(data.pcBindings || {})
          .filter(([sk, cname]) => sk.endsWith(`::${uid}`) && cname === card.name)
          .map(([sk]) => sk.slice(0, sk.lastIndexOf('::')));
        out.push({
          userId: uid,
          name: card.name,
          attrs: { ...(card.attrs || {}) },
          macros: { ...(card.macros || {}) },
          updatedAt: card.updatedAt || 0,
          isBoundCurrent: boundHere === card.name,
          boundSessions,
        });
      }
    }
    return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function deletePcCard(userId, rawCardName) {
    const uid = String(userId || '').trim();
    const card = getPcCard(uid, rawCardName);
    if (!card) return false;
    delete data.pcCards[uid][card.name];
    if (Object.keys(data.pcCards[uid]).length === 0) delete data.pcCards[uid];
    for (const [sk, cname] of Object.entries(data.pcBindings || {})) {
      if (sk.endsWith(`::${uid}`) && cname === card.name) {
        delete data.pcBindings[sk];
      }
    }
    save();
    return true;
  }

  // ── 海豹 .sn 自动群名片模板与构建 ──────────────────────────────────────────

  function setSnMode(sessionKey, userId, modeInput = 'coc') {
    const sk = sheetKey(sessionKey, userId);
    const raw = String(modeInput || '').trim();
    const low = raw.toLowerCase();
    if (!raw || low === 'none' || low === 'off' || low === 'clr' || low === 'clear') {
      const had = Boolean(data.snModes?.[sk]);
      if (had) {
        delete data.snModes[sk];
        save();
      }
      return { mode: 'none', template: '', cleared: had };
    }
    let rec;
    if (low === 'coc' || low === 'coc7' || low === 'cocl') {
      rec = { mode: 'coc', lower: low === 'cocl', template: '' };
    } else if (low === 'dnd' || low === 'dnd5e') {
      rec = { mode: 'dnd', lower: false, template: '' };
    } else {
      rec = { mode: 'custom', lower: false, template: raw.slice(0, 60) };
    }
    data.snModes[sk] = rec;
    save();
    return { ...rec };
  }

  function getSnMode(sessionKey, userId) {
    const sk = sheetKey(sessionKey, userId);
    return data.snModes?.[sk] ? { ...data.snModes[sk] } : null;
  }

  function formatSnCard(sessionKey, userId, fallbackName = '') {
    const sn = getSnMode(sessionKey, userId);
    if (!sn || sn.mode === 'none') return '';
    const sheet = getSheet(sessionKey, userId);
    const attrs = sheet?.attrs || {};
    const charName = cleanCardName(sheet?.customName || sheet?.name || fallbackName || userId || '调查员');

    if (sn.mode === 'coc') {
      const parts = [charName];
      if (attrs.hp !== undefined) {
        const hpTag = sn.lower ? 'hp' : 'HP';
        parts.push(attrs.maxhp !== undefined ? `${hpTag}${attrs.hp}/${attrs.maxhp}` : `${hpTag}${attrs.hp}`);
      }
      if (attrs.san !== undefined) {
        parts.push(`${sn.lower ? 'san' : 'SAN'}${attrs.san}`);
      }
      if (attrs.dex !== undefined) {
        parts.push(`${sn.lower ? 'dex' : 'DEX'}${attrs.dex}`);
      }
      return parts.join(' ').slice(0, 60);
    }

    if (sn.mode === 'dnd') {
      const parts = [charName];
      if (attrs.hp !== undefined) {
        const thpTag = Number(attrs.thp) > 0 ? `+${attrs.thp}` : '';
        parts.push(attrs.maxhp !== undefined ? `HP${attrs.hp}${thpTag}/${attrs.maxhp}` : `HP${attrs.hp}${thpTag}`);
      }
      if (attrs.ac !== undefined) parts.push(`AC${attrs.ac}`);
      if (attrs.dc !== undefined) parts.push(`DC${attrs.dc}`);
      if (attrs.pp !== undefined) parts.push(`PP${attrs.pp}`);
      return parts.join(' ').slice(0, 60);
    }

    const tpl = String(sn.template || '{name} HP{hp} SAN{san}');
    const rendered = tpl.replace(/\{([^{}\r\n]{1,32})\}/g, (_m, tokenRaw) => {
      const tok = String(tokenRaw || '').trim();
      if (/^(?:name|nick|\$t角色名|\$t玩家)$/i.test(tok)) return charName;
      const norm = normalizeAttrName(tok);
      if (attrs[norm] !== undefined) return String(attrs[norm]);
      if (attrs[tok] !== undefined) return String(attrs[tok]);
      return '';
    }).replace(/\s{2,}/g, ' ').trim();
    return (rendered || charName).slice(0, 60);
  }

  function buildGroupCardUpdate(sessionKey, userId, fallbackName = '') {
    const groupId = extractQqGroupIdFromSessionKey(sessionKey);
    if (!groupId || !/^\d{4,20}$/.test(String(userId || '').trim())) return null;
    const card = formatSnCard(sessionKey, userId, fallbackName);
    if (!card) return null;
    return { groupId, userId: String(userId).trim(), card };
  }

  // ── 小队 (.team)、同群机器人名单 (.botlist) 与会话口癖预设 ─────────────────

  function addTeamMember(sessionKey, { userId, name = '' }) {
    const sk = String(sessionKey || '').trim();
    const uid = String(userId || '').trim();
    if (!sk || !uid) return [];
    if (!Array.isArray(data.teams[sk])) data.teams[sk] = [];
    const existing = data.teams[sk].find((m) => m.userId === uid);
    if (existing) {
      if (name) existing.name = String(name).slice(0, 32);
    } else {
      data.teams[sk].push({ userId: uid, name: String(name || uid).slice(0, 32), joinedAt: Date.now() });
    }
    save();
    return [...data.teams[sk]];
  }

  function removeTeamMember(sessionKey, userId) {
    const sk = String(sessionKey || '').trim();
    const uid = String(userId || '').trim();
    const list = data.teams?.[sk];
    if (!Array.isArray(list)) return null;
    const idx = list.findIndex((m) => m.userId === uid);
    if (idx < 0) return null;
    const [removed] = list.splice(idx, 1);
    if (!list.length) delete data.teams[sk];
    save();
    return removed;
  }

  function listTeamMembers(sessionKey) {
    const sk = String(sessionKey || '').trim();
    return Array.isArray(data.teams?.[sk]) ? data.teams[sk].map((m) => ({ ...m })) : [];
  }

  function clearTeam(sessionKey) {
    const sk = String(sessionKey || '').trim();
    if (data.teams?.[sk]) {
      delete data.teams[sk];
      save();
    }
  }

  function addBotListEntry(sessionKey, botUserId, name = '') {
    const sk = String(sessionKey || '').trim();
    const uid = String(botUserId || '').trim();
    if (!sk || !uid) return [];
    if (!Array.isArray(data.botLists[sk])) data.botLists[sk] = [];
    const existing = data.botLists[sk].find((b) => b.userId === uid);
    if (existing) {
      if (name) existing.name = String(name).slice(0, 32);
    } else {
      data.botLists[sk].push({ userId: uid, name: String(name || '').slice(0, 32), addedAt: Date.now() });
    }
    save();
    return [...data.botLists[sk]];
  }

  function removeBotListEntry(sessionKey, botUserId) {
    const sk = String(sessionKey || '').trim();
    const uid = String(botUserId || '').trim();
    const list = data.botLists?.[sk];
    if (!Array.isArray(list)) return false;
    const idx = list.findIndex((b) => b.userId === uid);
    if (idx < 0) return false;
    list.splice(idx, 1);
    if (!list.length) delete data.botLists[sk];
    save();
    return true;
  }

  function listBotList(sessionKey) {
    const sk = String(sessionKey || '').trim();
    return Array.isArray(data.botLists?.[sk]) ? data.botLists[sk].map((b) => ({ ...b })) : [];
  }

  function isBotListed(sessionKey, userId) {
    const sk = String(sessionKey || '').trim();
    const uid = String(userId || '').trim();
    if (!sk || !uid) return false;
    const list = data.botLists?.[sk];
    return Array.isArray(list) && list.some((b) => b.userId === uid);
  }

  function clearBotList(sessionKey) {
    const sk = String(sessionKey || '').trim();
    if (data.botLists?.[sk]) {
      delete data.botLists[sk];
      save();
    }
  }

  function getSessionCopyPreset(sessionKey) {
    const sk = String(sessionKey || '').trim();
    return sk && data.copyPresets?.[sk] ? String(data.copyPresets[sk]) : '';
  }

  function setSessionCopyPreset(sessionKey, preset = '') {
    const sk = String(sessionKey || '').trim();
    if (!sk) return '';
    if (!preset) {
      delete data.copyPresets[sk];
    } else if (TRPG_COPY_PRESETS.includes(preset)) {
      data.copyPresets[sk] = preset;
    }
    save();
    return getSessionCopyPreset(sk);
  }

  // ── 先攻、房规与分群 .bot on/off ───────────────────────────────────────────

  function setInitiative(sessionKey, actorName, score) {
    const sk = String(sessionKey || '').trim();
    if (!data.initiatives[sk]) data.initiatives[sk] = [];
    const list = data.initiatives[sk].filter((x) => x.name !== actorName);
    list.push({ name: String(actorName), score: Number(score) || 0, updatedAt: Date.now() });
    list.sort((a, b) => b.score - a.score);
    data.initiatives[sk] = list;
    save();
    return [...list];
  }

  function listInitiative(sessionKey) {
    const sk = String(sessionKey || '').trim();
    return [...(data.initiatives[sk] || [])].sort((a, b) => b.score - a.score);
  }

  function getInitiativeCursor(sessionKey) {
    const sk = String(sessionKey || '').trim();
    const list = listInitiative(sk);
    if (!list.length) return null;
    const raw = data.initiativeCursors?.[sk];
    if (!raw || typeof raw !== 'object') return null;
    const idx = Math.max(0, Math.min(list.length - 1, Number(raw.index) || 0));
    const round = Math.max(1, Number(raw.round) || 1);
    return {
      index: idx,
      round,
      current: list[idx],
      next: list.length > 1 ? list[(idx + 1) % list.length] : null,
      total: list.length,
    };
  }

  function advanceInitiative(sessionKey) {
    const sk = String(sessionKey || '').trim();
    const list = listInitiative(sk);
    if (!list.length) return null;
    if (!data.initiativeCursors || typeof data.initiativeCursors !== 'object') {
      data.initiativeCursors = {};
    }
    const prev = data.initiativeCursors[sk];
    let nextIdx = 0;
    let round = 1;
    if (prev && typeof prev === 'object') {
      const curIdx = Number(prev.index) || 0;
      round = Math.max(1, Number(prev.round) || 1);
      nextIdx = curIdx + 1;
      if (nextIdx >= list.length) {
        nextIdx = 0;
        round += 1;
      }
    }
    data.initiativeCursors[sk] = { index: nextIdx, round };
    save();
    return {
      index: nextIdx,
      round,
      current: list[nextIdx],
      next: list.length > 1 ? list[(nextIdx + 1) % list.length] : null,
      initiatives: list,
    };
  }

  function clearInitiative(sessionKey) {
    const sk = String(sessionKey || '').trim();
    delete data.initiatives[sk];
    if (data.initiativeCursors) delete data.initiativeCursors[sk];
    save();
    return [];
  }

  function getRoomRule(sessionKey) {
    const sk = String(sessionKey || '').trim();
    return sk && data.roomRules?.[sk] ? String(data.roomRules[sk]) : '';
  }

  function setRoomRule(sessionKey, ruleKey) {
    const sk = String(sessionKey || '').trim();
    if (!sk) return '';
    if (!data.roomRules || typeof data.roomRules !== 'object') data.roomRules = {};
    if (!ruleKey) {
      delete data.roomRules[sk];
    } else {
      data.roomRules[sk] = String(ruleKey);
    }
    save();
    return getRoomRule(sk);
  }

  function isSessionBotMuted(sessionKey) {
    const sk = String(sessionKey || '').trim();
    return Boolean(sk && data.botMutedSessions?.[sk]);
  }

  function setSessionBotMuted(sessionKey, muted = false) {
    const sk = String(sessionKey || '').trim();
    if (!sk) return false;
    if (!data.botMutedSessions || typeof data.botMutedSessions !== 'object') {
      data.botMutedSessions = {};
    }
    if (muted) data.botMutedSessions[sk] = true;
    else delete data.botMutedSessions[sk];
    save();
    return isSessionBotMuted(sk);
  }

  const decks = createTrpgDeckManager(stateDir, { rollDiceExpression });
  const logs = createTrpgLogManager(stateDir);
  const docs = createTrpgHelpDocManager(stateDir);
  const tabletop = createTabletopGameManager(stateDir);

  return {
    decks,
    logs,
    docs,
    tabletop,
    getSheet,
    setSheetName,
    setAttrs,
    setMacros,
    deleteMacro,
    setBuff,
    removeBuff,
    clearBuffs,
    getSpellSlots,
    setSpellSlotLevel,
    restoreAllSpellSlots,
    clearSpellSlots,
    deleteAttr,
    adjustAttr,
    importSheetText,
    deleteSheet,
    listSheets,
    getBoundPcName,
    createOrUpdatePcCard,
    getPcCard,
    bindPcCard,
    unbindPcCard,
    listPcCards,
    deletePcCard,
    setSnMode,
    getSnMode,
    formatSnCard,
    buildGroupCardUpdate,
    addTeamMember,
    removeTeamMember,
    listTeamMembers,
    clearTeam,
    addBotListEntry,
    removeBotListEntry,
    listBotList,
    isBotListed,
    clearBotList,
    getSessionCopyPreset,
    setSessionCopyPreset,
    setInitiative,
    listInitiative,
    getInitiativeCursor,
    advanceInitiative,
    clearInitiative,
    getRoomRule,
    setRoomRule,
    isSessionBotMuted,
    setSessionBotMuted,
  };
}

// 指令列表按长度降序排列，用于无空格连写时的最长前缀切分
const KNOWN_TRPG_COMMANDS = [
  'shortrest', 'longrest', 'namednd', 'botlist', 'setcopy',
  'setcoc', '法术位', 'trpg', 'dice', 'help', 'find', 'team', 'buff', 'cast', 'jrrp', 'init', 'coc7', 'name', 'draw',
  '长休', '短休', '施法', '查询', '词条',
  'coc', 'dnd', 'd20', 'rav', 'rcv', 'rah', 'rch', 'rab', 'rap', 'rcb', 'rcp', 'rsr', 'log', 'bot', 'set',
  'ra', 'rc', 'rb', 'rp', 'rh', 'rd', 'sc', 'st', 'ti', 'li', 'en', 'ri', 'nn', 'pc', 'sn', 'ds', 'ss', 'ww', 'dx', 'r',
];

const CMD_CANONICAL_MAP = Object.freeze({
  rd: 'r',
  coc7: 'coc',
  法术位: 'ss',
  施法: 'cast',
  长休: 'longrest',
  短休: 'shortrest',
  查询: 'find',
  词条: 'find',
});

const ASCII_SKILL_PREFIX_RE = /^(?:str|con|siz|dex|app|int|pow|wis|cha|edu|luck|lck|hp|mp|san|ac|dc|pp|db|build|mov|cm)(?=$|[^a-zA-Z])/i;

/**
 * 词法切分跑团指令与参数，支持无空格连写并严防误伤普通英文单词（如 .com / .readme / .login / .finding / .ssl / .www）。
 */
function parseTrpgCommandPrefix(body) {
  const lower = body.toLowerCase();
  for (const c of KNOWN_TRPG_COMMANDS) {
    if (!lower.startsWith(c)) continue;
    const after = body.slice(c.length);
    const canonical = CMD_CANONICAL_MAP[c] || c;
    if (after === '' || /^\s/.test(after)) {
      return { cmd: canonical, rest: c === 'rd' ? `d${after}`.trim() : after.trim() };
    }
    // 中文指令别名允许直接连写任意参数（如 `.查询火球术`、`.施法3`、`.短休1d8`）
    if (/^[^\x00-\x7f]/.test(c)) {
      return { cmd: canonical, rest: after.trim() };
    }
    if (c === 'rd') {
      if (/^(?:\d|#|f\b|[^\x00-\x7f])/i.test(after)) {
        return { cmd: 'r', rest: `d${after}`.trim() };
      }
      continue;
    }
    if (c === 'r') {
      if (/^(?:\d+#|\d*d(?:\d+|f)|d(?:\d|f\b|$|\s|[^\x00-\x7f])|[bp]\d*(?:$|\s|[^\x00-\x7f])|[{&]|[^\x00-\x7f])/i.test(after)) {
        return { cmd: 'r', rest: after.trim() };
      }
      continue;
    }
    if (c === 'rh' || c === 'rb' || c === 'rp') {
      if (/^(?:\d|\s|[^\x00-\x7f])/.test(after) || (c === 'rh' && /^\d*d\d+/i.test(after))) {
        return { cmd: c, rest: after.trim() };
      }
      continue;
    }
    if (['ra', 'rc', 'rav', 'rcv', 'rah', 'rch', 'rab', 'rap', 'rcb', 'rcp', 'en', 'st', 'd20', 'buff'].includes(c)) {
      if (/^(?:[^\x00-\x7f]|\d|[+-:&]|#)/.test(after) || ASCII_SKILL_PREFIX_RE.test(after)) {
        return { cmd: canonical, rest: after.trim() };
      }
      continue;
    }
    if (c === 'ww') {
      if (/^\d+a\d+/i.test(after)) return { cmd: 'ww', rest: after.trim() };
      continue;
    }
    if (c === 'dx') {
      if (/^\d+c\d+/i.test(after)) return { cmd: 'dx', rest: after.trim() };
      continue;
    }
    if (c === 'rsr') {
      if (/^\d+(?:\s|$|[^\x00-\x7f])/.test(after)) return { cmd: 'rsr', rest: after.trim() };
      continue;
    }
    if (c === 'ss' || c === 'cast') {
      if (/^(?:[1-9](?:$|\s|[=:+-\u73af])|[^\x00-\x7f])/.test(after)) {
        return { cmd: canonical, rest: after.trim() };
      }
      continue;
    }
    if (c === 'draw') {
      if (/^(?:\d+#|[^\x00-\x7f])/.test(after)) {
        return { cmd: 'draw', rest: after.trim() };
      }
      continue;
    }
    if ([
      'log', 'bot', 'botlist', 'set', 'setcopy', 'pc', 'sn', 'ds',
      'find', 'help', 'team', 'longrest', 'shortrest', 'namednd',
    ].includes(c)) {
      // 严禁在后接 ASCII 字母时误触 .login / .botnet / .settings / .finding / .helper / .teamwork
      if (/^[^\x00-\x7f]/.test(after)) {
        return { cmd: canonical, rest: after.trim() };
      }
      continue;
    }
    if (c === 'name') {
      if (/^(?:\d|[^\x00-\x7f])/.test(after)) {
        return { cmd: 'name', rest: after.trim() };
      }
      continue;
    }
    if (c === 'sc') {
      if (/^(?:\d|d\d+|[^\x00-\x7f])/i.test(after)) {
        return { cmd: 'sc', rest: after.trim() };
      }
      continue;
    }
    if (c === 'coc7' || c === 'coc' || c === 'dnd') {
      if (/^(?:\d|[^\x00-\x7f])/.test(after)) {
        return { cmd: canonical, rest: after.trim() };
      }
      continue;
    }
    if (c === 'ri' || c === 'setcoc' || c === 'nn') {
      if (/^(?:[+-]|\d|[^\x00-\x7f])/.test(after)) {
        return { cmd: c, rest: after.trim() };
      }
      continue;
    }
    if (/^(?:[^\x00-\x7f]|\d)/.test(after)) {
      return { cmd: canonical, rest: after.trim() };
    }
  }
  return null;
}

/**
 * 从命令参数文本与事件 mentions 中提取目标玩家列表，并从参数串中安全剥离 `@昵称` / `[CQ:at,qq=...]` / `@QQ号`。
 */
function extractMentionsFromRest(restRaw = '', externalMentions = []) {
  let clean = String(restRaw || '');
  const targets = [];
  const pushTarget = (userId, name = '') => {
    const uid = String(userId || '').trim();
    if (!uid || uid.toLowerCase() === 'all') return;
    targets.push({ userId: uid, name: String(name || '').trim() });
  };

  clean = clean.replace(/\[CQ:at,qq=(\d+)(?:,name=([^\],]+))?[^\]]*\]/gi, (_m, qq, nm) => {
    pushTarget(qq, nm || '');
    return ' ';
  });

  if (Array.isArray(externalMentions) && externalMentions.length > 0) {
    for (const em of externalMentions) {
      const uid = String(em?.userId ?? em?.qq ?? '').trim();
      const nm = String(em?.name ?? '').trim();
      if (!uid) continue;
      if (!targets.some((t) => t.userId === uid && targets.length > externalMentions.length)) {
        pushTarget(uid, nm);
      }
      if (nm) {
        const escaped = nm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        clean = clean.replace(new RegExp(`@${escaped}(?=\\s|$)`, 'i'), ' ');
      }
      clean = clean.replace(new RegExp(`@${uid}(?=\\s|$)`), ' ');
    }
  }

  clean = clean.replace(/@(\d{4,20})(?=\s|$)/g, (_m, qq) => {
    if (!targets.some((t) => t.userId === qq)) pushTarget(qq, '');
    return ' ';
  });

  return {
    cleanedRest: clean.replace(/\s{2,}/g, ' ').trim(),
    targets,
  };
}

function parseRaCommandArgs(cmd, rest) {
  let s = String(rest || '').trim();
  if (!s) return null;

  const isHidden = cmd === 'rah' || cmd === 'rch';
  let bpKind = '';
  let bpCount = 0;
  if (cmd === 'rab' || cmd === 'rcb') bpKind = 'b';
  if (cmd === 'rap' || cmd === 'rcp') bpKind = 'p';

  let repeat = 1;
  const repM = /^(\d+)\s*#\s*(.+)$/s.exec(s);
  if (repM) {
    repeat = Number(repM[1]);
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) {
      return { error: '重复检定次数必须在 1~10 之间' };
    }
    s = repM[2].trim();
  }

  if (bpKind) {
    const bpNum = /^(\d+)\s*(.+)$/s.exec(s);
    if (bpNum) {
      bpCount = Number(bpNum[1]);
      s = bpNum[2].trim();
    } else {
      bpCount = 1;
    }
  } else {
    const prefBp = /^([bp])(\d*)(?:\s+|(?=\d|[^\x00-\x7f]))(.+)$/is.exec(s);
    if (prefBp) {
      bpKind = prefBp[1].toLowerCase();
      bpCount = prefBp[2] ? Number(prefBp[2]) : 1;
      s = prefBp[3].trim();
    }
  }

  const commaBpM = /^([^,\s]+),([bp])(\d*)(\s+.*|$)/is.exec(s);
  if (commaBpM && !bpKind) {
    bpKind = commaBpM[2].toLowerCase();
    bpCount = commaBpM[3] ? Number(commaBpM[3]) : 1;
    s = `${commaBpM[1]}${commaBpM[4] || ''}`.trim();
  }

  if (bpKind && (!Number.isInteger(bpCount) || bpCount < 1 || bpCount > 5)) {
    return { error: '奖惩骰数量需在 1~5 之间' };
  }

  let difficulty = '';
  const diffM = /^(困难|极难|常规|普通)\s*(.+)$/s.exec(s);
  if (diffM) {
    difficulty = diffM[1];
    s = diffM[2].trim();
  }

  const skillM = /^([^\d\s+=,-]+)(?:\s*([+-]\d+))?(?:\s*(\d+))?(?:\s*(.+))?$/s.exec(s);
  if (!skillM) return null;

  return {
    isHidden,
    bpKind,
    bpCount,
    repeat,
    difficulty,
    skillRaw: skillM[1].trim(),
    modDelta: skillM[2] ? Number(skillM[2]) : 0,
    explicitTarget: skillM[3] !== undefined ? Number(skillM[3]) : null,
    reason: String(skillM[4] || '').trim(),
  };
}

function formatEffectiveJudge(rolled, rawTarget, difficulty, ruleSet) {
  let effectiveTarget = rawTarget;
  let targetLabel = `${rawTarget}`;
  if (difficulty === '困难') {
    effectiveTarget = Math.floor(rawTarget / 2);
    targetLabel = `${effectiveTarget}(困难,原${rawTarget})`;
  } else if (difficulty === '极难') {
    effectiveTarget = Math.floor(rawTarget / 5);
    targetLabel = `${effectiveTarget}(极难,原${rawTarget})`;
  }
  const j = judgeCoc7(rolled, effectiveTarget, ruleSet);
  return { j, effectiveTarget, targetLabel };
}

function parseSingleOpposedSkillSpec(tokenRaw) {
  let s = String(tokenRaw || '').trim();
  if (!s) return null;
  let bpKind = '';
  let bpCount = 0;

  const commaBp = /,([bp])(\d*)$/i.exec(s);
  if (commaBp) {
    bpKind = commaBp[1].toLowerCase();
    bpCount = commaBp[2] ? Number(commaBp[2]) : 1;
    s = s.slice(0, commaBp.index).trim();
  } else {
    const leadBp = /^([bp])(\d*)(?=\d|[^\x00-\x7f])/i.exec(s);
    if (leadBp) {
      bpKind = leadBp[1].toLowerCase();
      bpCount = leadBp[2] ? Number(leadBp[2]) : 1;
      s = s.slice(leadBp[0].length).trim();
    }
  }
  if (bpKind && (!Number.isInteger(bpCount) || bpCount < 1 || bpCount > 5)) {
    return { error: '对抗检定奖惩骰数量需在 1~5 之间' };
  }

  let difficulty = '';
  const diffM = /^(困难|极难|常规|普通)(.+)$/.exec(s);
  if (diffM) {
    difficulty = diffM[1];
    s = diffM[2].trim();
  }

  const m = /^([^\d\s+=,-]+)(?:([+-]\d+))?(?:(\d+))?$/.exec(s);
  if (!m) return null;
  return {
    skillRaw: m[1].trim(),
    modDelta: m[2] ? Number(m[2]) : 0,
    explicitTarget: m[3] !== undefined ? Number(m[3]) : null,
    difficulty,
    bpKind,
    bpCount,
  };
}

function rollOneOpposedSide({ actor, spec, sessionKey, store, ruleSet }) {
  const sheet = actor.userId ? store?.getSheet?.(sessionKey, actor.userId) : null;
  const displayName = String(sheet?.customName || sheet?.name || actor.name || actor.userId || '调查员').trim();
  const normSkill = normalizeAttrName(spec.skillRaw);
  const baseVal = spec.explicitTarget !== null
    ? spec.explicitTarget
    : Number(sheet?.attrs?.[normSkill] ?? sheet?.attrs?.[spec.skillRaw]);
  if (!Number.isFinite(baseVal) || baseVal <= 0) {
    return {
      error: `未找到「${displayName}」的「${spec.skillRaw}」数值（可先录卡或写如 ${spec.skillRaw}60）`,
    };
  }
  const buffBonus = Number(sheet?.buffs?.[normSkill] || 0);
  const totalDelta = spec.modDelta + buffBonus;
  const rawTarget = Math.max(1, baseVal + totalDelta);
  let rolled;
  let bpText = '';
  if (spec.bpKind) {
    const bp = rollBonusOrPenaltyDie(spec.bpKind, spec.bpCount);
    rolled = bp.total;
    bpText = `[${bp.detail}] `;
  } else {
    rolled = rollSingleDie(100);
  }
  const { j, effectiveTarget, targetLabel } = formatEffectiveJudge(rolled, rawTarget, spec.difficulty, ruleSet);
  const modDesc = totalDelta ? `(${baseVal}${totalDelta > 0 ? `+${totalDelta}` : totalDelta})` : '';
  return {
    displayName,
    skillRaw: spec.skillRaw,
    rolled,
    bpText,
    rawTarget,
    effectiveTarget,
    targetLabel,
    modDesc,
    j,
    rank: COC_TIER_RANK[j.tier] ?? 0,
  };
}

export function resolveOpposedOutcome(sideA, sideB) {
  if (sideA.rank <= 0 && sideB.rank <= 0) {
    if (sideA.rank !== sideB.rank) {
      const worse = sideA.rank < sideB.rank ? sideA.displayName : sideB.displayName;
      return { winner: null, summary: `双方均未成功（${worse} 触发大失败）！` };
    }
    return { winner: null, summary: '双方均未成功（平局）！' };
  }
  if (sideA.rank !== sideB.rank) {
    const win = sideA.rank > sideB.rank ? sideA : sideB;
    return { winner: win, summary: `🏆 ${win.displayName} 胜出！（成功等级更高）` };
  }
  if (sideA.rawTarget !== sideB.rawTarget) {
    const win = sideA.rawTarget > sideB.rawTarget ? sideA : sideB;
    return { winner: win, summary: `🏆 ${win.displayName} 胜出！（同等级下技能值 ${win.rawTarget} 更高）` };
  }
  if (sideA.rolled !== sideB.rolled) {
    const win = sideA.rolled < sideB.rolled ? sideA : sideB;
    return { winner: win, summary: `🏆 ${win.displayName} 险胜！（同等级同技能下出目更优）` };
  }
  return { winner: null, summary: '🤝 旗鼓相当，完全平局！' };
}

function handleDnd5eSkillCheck({ rest, who, sheet, isHidden = false, copyOpts = null }) {
  let s = String(rest || '').trim();
  if (!s) {
    return { handled: true, publicReply: '⚠️ 用法：.rc [优势|劣势] <属性或技能>[+-修正] [DC目标]，例如 .rc 力量、.rc 优势 运动+2 DC15', critEvent: null };
  }
  let repeat = 1;
  const repM = /^(\d+)\s*#\s*(.+)$/s.exec(s);
  if (repM) {
    repeat = Number(repM[1]);
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) {
      return { handled: true, publicReply: '⚠️ 重复检定次数需在 1~10 之间', critEvent: null };
    }
    s = repM[2].trim();
  }

  let advMode = '';
  const advM = /^(优势|劣势|adv|dis)(?:\s+|(?=[^\x00-\x7f]))(.+)$/is.exec(s);
  if (advM) {
    const tok = advM[1].toLowerCase();
    advMode = (tok === '优势' || tok === 'adv') ? 'adv' : 'dis';
    s = advM[2].trim();
  }

  let dcTarget = null;
  const dcM = /\s+(?:dc\s*)?(\d+)$/i.exec(s);
  if (dcM) {
    dcTarget = Number(dcM[1]);
    s = s.slice(0, dcM.index).trim();
  }

  const exprM = /^([^\d\s+=-]+)?\s*([+-]\d+)?$/s.exec(s);
  if (!exprM || (!exprM[1] && !exprM[2])) {
    return { handled: true, publicReply: '⚠️ 无法解析 D&D 5e 检定参数，示例：.rc 敏捷、.rc 优势 察觉+3 DC15', critEvent: null };
  }

  const skillRaw = (exprM[1] || 'd20').trim();
  const extraMod = exprM[2] ? Number(exprM[2]) : 0;
  const normSkill = normalizeAttrName(skillRaw);
  const attrs = sheet?.attrs || {};
  const buffMod = Number(sheet?.buffs?.[normSkill] || 0);

  let sheetBonus = 0;
  let bonusNote = '';
  if (attrs[normSkill] !== undefined) {
    const rawVal = Number(attrs[normSkill]);
    if (DND_ABILITY_KEYS.has(normSkill) && rawVal >= 1 && rawVal <= 30) {
      sheetBonus = Math.floor((rawVal - 10) / 2);
      bonusNote = `(属性${rawVal}调整${sheetBonus >= 0 ? `+${sheetBonus}` : sheetBonus})`;
    } else {
      sheetBonus = rawVal;
    }
  } else if (DND_SKILL_TO_ABILITY[normSkill] && attrs[DND_SKILL_TO_ABILITY[normSkill]] !== undefined) {
    const abKey = DND_SKILL_TO_ABILITY[normSkill];
    const abVal = Number(attrs[abKey]);
    sheetBonus = Math.floor((abVal - 10) / 2);
    bonusNote = `(${abKey.toUpperCase()}${abVal}调整)`;
  }
  if (buffMod !== 0) {
    bonusNote += `[BUFF${buffMod > 0 ? `+${buffMod}` : buffMod}]`;
  }

  const totalMod = sheetBonus + extraMod + buffMod;
  const modStr = totalMod === 0 ? '' : (totalMod > 0 ? ` + ${totalMod}` : ` - ${Math.abs(totalMod)}`);

  const lines = [];
  let critEvent = null;
  let copySlot = '';
  for (let i = 0; i < repeat; i += 1) {
    const d1 = rollSingleDie(20);
    const d2 = advMode ? rollSingleDie(20) : d1;
    const nat = advMode === 'adv' ? Math.max(d1, d2) : (advMode === 'dis' ? Math.min(d1, d2) : d1);
    const finalTotal = nat + totalMod;
    const diceDesc = advMode
      ? `2d20${advMode === 'adv' ? '优势' : '劣势'}[${d1},${d2}]→${nat}`
      : `1d20(${nat})`;
    const natTag = nat === 20 ? ' 🌟自然20！' : (nat === 1 ? ' 💀自然1！' : '');
    const passed = nat === 20 || (nat !== 1 && (dcTarget === null || finalTotal >= dcTarget));
    const dcTag = dcTarget !== null
      ? ` / DC${dcTarget} → ${passed ? '✅成功' : '❌失败'}`
      : '';
    lines.push(`${diceDesc}${modStr}${bonusNote} = ${finalTotal}${natTag}${dcTag}`);
    if (nat === 20) copySlot = 'crit_success';
    else if (nat === 1) copySlot = 'fumble';
    else if (dcTarget !== null && !copySlot) copySlot = passed ? 'regular' : 'fail';
    if ((nat === 20 || nat === 1) && !critEvent) {
      critEvent = { type: 'dnd_check', skill: skillRaw, roll: nat, total: finalTotal, label: nat === 20 ? '🌟 自然20' : '💀 自然1', who };
    }
  }

  const body = repeat === 1 ? lines[0] : '\n' + lines.map((l, i) => `#${i + 1}: ${l}`).join('\n');
  if (isHidden) {
    return {
      handled: true,
      publicReply: `🤫 ${who} 进行了 D&D「${skillRaw}」暗检定，结果已私聊发送。`,
      privateReply: `🤫 ${who} 的 D&D「${skillRaw}」暗检定：${body}`,
      critEvent: null,
    };
  }
  const baseReply = `⚔️ ${who} 进行 D&D「${skillRaw}」检定：${body}`;
  return {
    handled: true,
    publicReply: copyOpts && copySlot ? decorateTrpgReplyWithCopy(baseReply, copySlot, copyOpts) : baseReply,
    critEvent,
  };
}

function buildTrpgHelpText() {
  return [
    '🎲 海豹（SealDice）全量兼容跑团骰娘指令速查（0-Token 真随机）：',
    '• .r [表达式][原因] / .rb / .rp / .rh：掷骰、FATE(.r 4df)、卡内变量与武器宏（如 .r 1d3+db、.r {手枪}+2）',
    '• .ww 10a8 / .dx 8c8+2 / .rsr 8：无限恐怖(WoD)、双重十字(DX3)、暗影狂奔多体系骰池',
    '• .ra/.rc <技能>[+-修正][目标] [@代骰] / .rav <技能1> [技能2] @对手：技能检定与双人对抗检定',
    '• .sc <成功>/<失败> / .ti / .li / .en <技能>：理智检定、疯狂症状与技能成长',
    '• .st <属性数值> | &武器=1d10 | hp-5 [--over] | show | export | del | clr：录卡、武器宏与扣血扣理智',
    '• .buff hp+10 | .ss 1=4 2=3 | .cast 3 火球术 | .长休 | .短休 1d8+2 | .ds：D&D 5e 护盾、法术位、休整与死亡豁免',
    '• .pc new/tag/save/list/show/del/unbind & .sn coc|dnd|off|<模板>：跨群多角色卡同步与自动 QQ 群名片',
    '• .find <词条>（或 .help <词条>）：内置 55+ 条 CoC7 / D&D5e 规则法术状态词典检索（支持自定义词包）',
    '• .team join/add/list/draw/call/ra & .name [cn|en|jp] / .namednd [种族]：小队状态面板与随机 NPC 姓名',
    '• .draw <牌组> / .log new|on|off|end|stat / .botlist add @其他骰 / .setcopy standard|neko|keeper / .bot on|off',
  ].join('\n');
}

/**
 * 解析并处理来自群聊或私聊的骰娘命令。
 */
export function handleTrpgCommand({
  text = '',
  sessionKey = '',
  userId = '',
  senderName = '',
  store,
  config = DEFAULT_TRPG_CONFIG,
  mentions = [],
  explicitAtSelf = false,
  isOwner = false,
  now = new Date(),
}) {
  const cfg = normalizeTrpgConfig(config);
  if (!isTrpgSessionAllowed(sessionKey, cfg)) {
    return { handled: false };
  }

  // 同群多骰防环：若发送者在当前群 .botlist 机器人名单中，直接 0-Token 静默忽略
  if (userId && store?.isBotListed?.(sessionKey, userId)) {
    return { handled: false };
  }
  // 若消息开头 @了其他账号且未 @本骰（如 `@海豹2号 .bot on`），直接静默避让
  if (!explicitAtSelf && /^(?:@[^\s]+|\[CQ:at,qq=\d+[^\]]*\])\s*[.。]/i.test(String(text || '').trim())) {
    return { handled: false };
  }

  const raw = unwrapLeadingAtSelfCommand(text, explicitAtSelf);
  if (!raw || (raw[0] !== '.' && raw[0] !== '。')) {
    return { handled: false };
  }
  const body = raw.slice(1).trim();
  if (!body || body[0] === '.' || body[0] === '。') {
    return { handled: false };
  }

  const parsedCmd = parseTrpgCommandPrefix(body);
  if (!parsedCmd) return { handled: false };
  const cmd = parsedCmd.cmd;
  const rawRest = parsedCmd.rest;

  if (shouldSilenceTrpgForBotCollision({
    rawText: text,
    cmd,
    senderUserId: userId,
    sessionKey,
    mentions,
    explicitAtSelf,
    store,
  })) {
    return { handled: false };
  }

  const uid = String(userId || senderName || '调查员').trim();
  const activeRuleSet = store?.getRoomRule?.(sessionKey) || cfg.ruleSet || 'coc7';
  const activeCopyPreset = store?.getSessionCopyPreset?.(sessionKey) || cfg.copyPreset || 'standard';
  const copyOpts = { preset: activeCopyPreset, customCopy: cfg.customCopy };

  // .botlist 在静默状态下也允许配置，方便多骰群先设避让再开机
  if (cmd === 'botlist') {
    const { cleanedRest, targets } = extractMentionsFromRest(rawRest, mentions);
    const blRes = handleBotListCommand({ cleanedRest, targets, sessionKey, isOwner, store });
    return { ...blRes, critEvent: null };
  }

  // .bot on / off / status 始终优先响应
  if (cmd === 'bot') {
    const low = rawRest.toLowerCase();
    if (low === 'off' || low === 'bye' || low === 'mute') {
      store?.setSessionBotMuted?.(sessionKey, true);
      const baseOff = '⏸ 已在本会话静默骰娘指令（其他群不受影响；发送 .bot on 重新开启）。';
      return {
        handled: true,
        publicReply: decorateTrpgReplyWithCopy(baseOff, 'bot_off', copyOpts),
        critEvent: null,
      };
    }
    if (low === 'on' || low === 'start') {
      store?.setSessionBotMuted?.(sessionKey, false);
      const baseOn = `🟢 已在本会话启用骰娘指令（当前规则：${activeRuleSet}）。`;
      return {
        handled: true,
        publicReply: decorateTrpgReplyWithCopy(baseOn, 'bot_on', copyOpts),
        critEvent: null,
      };
    }
    const muted = Boolean(store?.isSessionBotMuted?.(sessionKey));
    const deckCount = store?.decks?.listDecks?.()?.length ?? 0;
    const docPacks = store?.docs?.listPacks?.() || [];
    const docTotal = docPacks.reduce((acc, p) => acc + (p.entryCount || 0), 0);
    const activeLog = store?.logs?.getActiveLog?.(sessionKey);
    const copyMeta = getCopyPresetMeta(activeCopyPreset);
    return {
      handled: true,
      publicReply: `🎲 HAKIMI 海豹兼容骰点核心 [${muted ? '本群已静默 (.bot on 开启)' : '运行中'}]\n• 当前规则：${activeRuleSet} | 口癖风格：${copyMeta.label}\n• 已装载牌堆：${deckCount} 个 | 规则词条：${docTotal} 条 | 跑团日志：${activeLog ? `录制中（${activeLog.name}，${activeLog.lineCount} 行）` : '未录制'}`,
      critEvent: null,
    };
  }

  if (store?.isSessionBotMuted?.(sessionKey)) {
    return { handled: false };
  }

  const sheetForSender = store?.getSheet?.(sessionKey, uid);
  const who = String(sheetForSender?.customName || senderName || userId || '调查员').trim();

  // .help 无参数给指令速查；.help <词条> 或 .find <词条> 走规则书词典检索
  if (cmd === 'dice' || cmd === 'trpg') {
    return { handled: true, publicReply: buildTrpgHelpText(), critEvent: null };
  }
  if (cmd === 'help') {
    if (!rawRest || /^(?:all|cmd|commands|dice|trpg)$/i.test(rawRest)) {
      return { handled: true, publicReply: buildTrpgHelpText(), critEvent: null };
    }
    if (store?.docs) {
      const findRes = store.docs.handleFindCommand(rawRest, { sessionKey, defaultGroup: activeRuleSet, isOwner });
      return { ...findRes, critEvent: null };
    }
    return { handled: true, publicReply: buildTrpgHelpText(), critEvent: null };
  }
  if (cmd === 'find') {
    if (!store?.docs) {
      return { handled: true, publicReply: '⚠️ 规则词典尚未初始化。', critEvent: null };
    }
    const findRes = store.docs.handleFindCommand(rawRest, { sessionKey, defaultGroup: activeRuleSet, isOwner });
    return { ...findRes, critEvent: null };
  }

  // .setcopy 0-Token 口癖文案切换
  if (cmd === 'setcopy') {
    const low = rawRest.toLowerCase();
    if (!low || low === 'list' || low === 'help') {
      const curMeta = getCopyPresetMeta(activeCopyPreset);
      return {
        handled: true,
        publicReply: `💬 当前 0-Token 骰娘文案风格：${curMeta.label} (${curMeta.id})\n可选预设：\n• .setcopy standard — 海豹标准简洁播报\n• .setcopy neko — 双子星猫（傲娇猫娘骰姬口癖）\n• .setcopy keeper — 诡秘守密人（克苏鲁低语氛围）`,
        critEvent: null,
      };
    }
    if (low === 'reset' || low === 'default' || low === 'off') {
      store?.setSessionCopyPreset?.(sessionKey, '');
      return { handled: true, publicReply: `💬 已恢复本群文案风格为全局默认（${cfg.copyPreset}）。`, critEvent: null };
    }
    const aliasMap = {
      standard: 'standard', std: 'standard', 标准: 'standard', 海豹: 'standard',
      neko: 'neko', cat: 'neko', 猫娘: 'neko', 双子星猫: 'neko', 猫猫: 'neko',
      keeper: 'keeper', kp: 'keeper', 守密人: 'keeper', 克苏鲁: 'keeper',
    };
    const picked = aliasMap[low];
    if (!picked) {
      return { handled: true, publicReply: '⚠️ 未知文案预设，可用：.setcopy standard | neko | keeper', critEvent: null };
    }
    store?.setSessionCopyPreset?.(sessionKey, picked);
    const meta = getCopyPresetMeta(picked);
    return {
      handled: true,
      publicReply: `💬 已将本群 0-Token 骰娘文案切换为：【${meta.label}】！`,
      critEvent: null,
    };
  }

  // ── 海豹 .name / .namednd 随机姓名生成 ─────────────────────────────────────
  if (cmd === 'name' || cmd === 'namednd') {
    const nmRes = handleNameGeneratorCommand(cmd, rawRest);
    return { ...nmRes, critEvent: null };
  }

  // ── 海豹 .team 小队状态面板与集体检定 ──────────────────────────────────────
  if (cmd === 'team') {
    const { cleanedRest, targets } = extractMentionsFromRest(rawRest, mentions);
    const teamRes = handleTeamCommand({
      cleanedRest,
      targets,
      sessionKey,
      userId: uid,
      senderName: who,
      store,
      activeRuleSet,
      batchCheckFn: ({ member, displayName, skillExpr, activeRuleSet: rule }) => {
        const sheet = store?.getSheet?.(sessionKey, member.userId);
        if (rule === 'dnd5e') {
          const dndRes = handleDnd5eSkillCheck({ rest: skillExpr, who: displayName, sheet });
          return dndRes.publicReply.replace(/^⚔️\s*/, '');
        }
        const parsedRa = parseRaCommandArgs('ra', skillExpr);
        if (!parsedRa || parsedRa.error) return `${displayName}：参数无法解析`;
        const normSkill = normalizeAttrName(parsedRa.skillRaw);
        const baseTarget = parsedRa.explicitTarget !== null
          ? parsedRa.explicitTarget
          : Number(sheet?.attrs?.[normSkill] ?? sheet?.attrs?.[parsedRa.skillRaw]);
        if (!Number.isFinite(baseTarget) || baseTarget <= 0) {
          return `${displayName}：未录入「${parsedRa.skillRaw}」`;
        }
        const buffDelta = Number(sheet?.buffs?.[normSkill] || 0);
        const rawTarget = Math.max(1, baseTarget + parsedRa.modDelta + buffDelta);
        const rolled = rollSingleDie(100);
        const { j, targetLabel } = formatEffectiveJudge(rolled, rawTarget, parsedRa.difficulty, rule);
        return `${displayName}：1d100=${rolled} / ${targetLabel} → ${j.label}`;
      },
    });
    return { ...teamRes, critEvent: null };
  }

  // ── 多规则体系 0-Token 骰池 (.ww / .dx / .rsr) ─────────────────────────────
  if (cmd === 'ww') {
    return rollWodPool(rawRest, who);
  }
  if (cmd === 'dx') {
    return rollDoubleCrossPool(rawRest, who);
  }
  if (cmd === 'rsr') {
    return rollShadowrunPool(rawRest, who);
  }

  // ── 海豹 .draw 牌堆抽取 ────────────────────────────────────────────────────
  if (cmd === 'draw') {
    if (!store?.decks) {
      return { handled: true, publicReply: '⚠️ 牌堆管理器尚未初始化。', critEvent: null };
    }
    const drawRes = store.decks.handleDrawCommand(rawRest, { playerName: who, isOwner });
    return { ...drawRes, critEvent: null };
  }

  // ── 海豹 .log 跑团日志录制 ──────────────────────────────────────────────────
  if (cmd === 'log') {
    if (!store?.logs) {
      return { handled: true, publicReply: '⚠️ 跑团日志管理器尚未初始化。', critEvent: null };
    }
    const logRes = store.logs.handleLogCommand(rawRest, { sessionKey, nowMs: now.getTime() });
    return { ...logRes, critEvent: null };
  }

  // ── 海豹 .set 规则体系切换（coc / dnd） ────────────────────────────────────
  if (cmd === 'set') {
    const low = rawRest.toLowerCase();
    if (low === 'dnd' || low === 'dnd5e' || low === '20' || low === 'd20') {
      store?.setRoomRule?.(sessionKey, 'dnd5e');
      return {
        handled: true,
        publicReply: '⚔️ 已将当前会话默认跑团规则切换为：D&D 5e（默认 20 面骰，.rc / .ra 将按 d20 + 属性调整值与优劣势检定）。',
        critEvent: null,
      };
    }
    if (low === 'coc' || low === 'coc7' || low === '100' || low === 'd100') {
      store?.setRoomRule?.(sessionKey, 'coc7');
      return {
        handled: true,
        publicReply: '🐙 已将当前会话默认跑团规则切换为：CoC 7 版（默认百分骰 d100，可用 .setcoc 0~4 微调大成功村规）。',
        critEvent: null,
      };
    }
    return {
      handled: true,
      publicReply: `⚖️ 当前会话生效规则：${activeRuleSet}\n用法：发送 .set coc 切换克苏鲁 7 版，发送 .set dnd 切换龙与地下城 5E，发送 .setcoc 0~4 切换 CoC 房规。`,
      critEvent: null,
    };
  }

  // ── 海豹 .pc 跨群个人多角色卡管理 ──────────────────────────────────────────
  if (cmd === 'pc') {
    const [subRaw, ...tailParts] = rawRest.split(/\s+/);
    const sub = String(subRaw || '').toLowerCase();
    const argStr = tailParts.join(' ').trim();

    if (!sub || sub === 'help') {
      const curBound = store?.getBoundPcName?.(sessionKey, uid);
      return {
        handled: true,
        publicReply: [
          `📇 跨群角色卡管理（当前会话绑定：${curBound ? `「${curBound}」` : '独立本群卡'}）：`,
          '• .pc new <角色名> [属性数值...]：新建跨群角色卡并绑定到本群（如 .pc new 林默 侦查75 hp12 san65）',
          '• .pc tag <角色名>（或 .pc load <角色名>）：将已有角色卡绑定到本群（多群实时同步血量/SAN/法术位）',
          '• .pc unbind（或 .pc tag clr）：解除本群角色卡绑定，切回本群独立卡',
          '• .pc save [角色名]：将本群当前独立卡保存为跨群个人角色卡并绑定',
          '• .pc list / .pc show [角色名] / .pc del <角色名>：列出、查看或删除跨群角色卡',
        ].join('\n'),
        critEvent: null,
      };
    }

    if (sub === 'list') {
      const cards = store?.listPcCards?.(uid, sessionKey) || [];
      if (!cards.length) {
        return { handled: true, publicReply: '📇 你还没有保存任何跨群角色卡，发送 .pc new <角色名> 或 .pc save <角色名> 即可创建。', critEvent: null };
      }
      const rows = cards.map((c, i) => {
        const tag = c.isBoundCurrent ? ' 👉[当前绑定]' : (c.boundSessions.length ? ` (已绑 ${c.boundSessions.length} 群)` : '');
        const a = c.attrs || {};
        const vitals = [
          a.hp !== undefined ? `HP:${a.hp}` : '',
          a.san !== undefined ? `SAN:${a.san}` : '',
          a.ac !== undefined ? `AC:${a.ac}` : '',
        ].filter(Boolean).join(' ');
        return `${i + 1}. 「${c.name}」${vitals ? ` [${vitals}]` : ''}${tag}`;
      });
      return {
        handled: true,
        publicReply: `📇 你保存的跨群角色卡（共 ${cards.length} 张）：\n${rows.join('\n')}`,
        critEvent: null,
      };
    }

    if (sub === 'new') {
      if (!argStr) {
        return { handled: true, publicReply: '⚠️ 用法：.pc new <角色名> [属性...]，例如 .pc new 调查员林默 侦查75 hp12 san60', critEvent: null };
      }
      const [nameTok, ...attrTokens] = argStr.split(/\s+/);
      const inlineAttrBody = attrTokens.join(' ').trim();
      const { macros, remainingBody } = inlineAttrBody ? extractStMacros(inlineAttrBody) : { macros: {}, remainingBody: '' };
      const { attrs } = remainingBody ? parseStAssignments(remainingBody) : { attrs: {} };
      const card = store?.createOrUpdatePcCard?.(uid, nameTok, attrs, { bindSessionKey: sessionKey, replaceAttrs: true, macros });
      const groupCardUpdate = store?.buildGroupCardUpdate?.(sessionKey, uid, card?.name);
      const totalItems = Object.keys(attrs).length + Object.keys(macros).length;
      const attrNote = totalItems ? `（已录入 ${totalItems} 项属性/宏）` : '（可用 .st 录入属性）';
      return {
        handled: true,
        publicReply: `📇 已新建跨群角色卡「${card?.name}」并绑定至当前会话${attrNote}！`,
        critEvent: null,
        groupCardUpdate,
      };
    }

    if (sub === 'save') {
      const curSheet = store?.getSheet?.(sessionKey, uid);
      const targetName = cleanCardName(argStr || curSheet?.customName || curSheet?.name || senderName || '');
      if (!targetName) {
        return { handled: true, publicReply: '⚠️ 用法：.pc save <角色名>（将当前会话属性保存为跨群角色卡）', critEvent: null };
      }
      const saved = store?.createOrUpdatePcCard?.(uid, targetName, curSheet?.attrs || {}, {
        bindSessionKey: sessionKey,
        replaceAttrs: true,
        macros: curSheet?.macros || {},
      });
      const groupCardUpdate = store?.buildGroupCardUpdate?.(sessionKey, uid, saved?.name);
      return {
        handled: true,
        publicReply: `📇 已将当前人物卡保存为跨群角色卡「${saved?.name}」并绑定到本会话（共 ${Object.keys(saved?.attrs || {}).length} 项属性）。`,
        critEvent: null,
        groupCardUpdate,
      };
    }

    if (sub === 'unbind') {
      const prev = store?.unbindPcCard?.(sessionKey, uid);
      return {
        handled: true,
        publicReply: prev ? `🔓 已解除本会话与跨群角色卡「${prev}」的绑定，切回本群独立卡。` : 'ℹ️ 当前会话未绑定跨群角色卡。',
        critEvent: null,
      };
    }

    if (sub === 'tag' || sub === 'load' || sub === 'bind') {
      if (!argStr || /^(?:clr|clear|none|off)$/i.test(argStr)) {
        const prev = store?.unbindPcCard?.(sessionKey, uid);
        return {
          handled: true,
          publicReply: prev ? `🔓 已解除本会话与跨群角色卡「${prev}」的绑定。` : 'ℹ️ 当前会话未绑定跨群角色卡（发送 .pc tag <角色名> 即可绑定）。',
          critEvent: null,
        };
      }
      const card = store?.bindPcCard?.(sessionKey, uid, argStr);
      if (!card) {
        return { handled: true, publicReply: `⚠️ 未找到跨群角色卡「${argStr}」，发送 .pc list 查看已有角色卡。`, critEvent: null };
      }
      const groupCardUpdate = store?.buildGroupCardUpdate?.(sessionKey, uid, card.name);
      return {
        handled: true,
        publicReply: `📇 已在本会话切换绑定角色卡：「${card.name}」（与其他绑定群实时同步属性）！`,
        critEvent: null,
        groupCardUpdate,
      };
    }

    if (sub === 'show') {
      const targetName = argStr || store?.getBoundPcName?.(sessionKey, uid);
      if (!targetName) {
        return { handled: true, publicReply: '⚠️ 请指定要查看的角色名（.pc show <角色名>），或先绑定一张卡。', critEvent: null };
      }
      const card = store?.getPcCard?.(uid, targetName);
      if (!card) {
        return { handled: true, publicReply: `⚠️ 未找到角色卡「${targetName}」。`, critEvent: null };
      }
      const pairs = Object.entries(card.attrs || {}).map(([k, v]) => `${k}:${v}`);
      const macroPairs = Object.entries(card.macros || {}).map(([k, v]) => `&${k}=${v}`);
      return {
        handled: true,
        publicReply: `📇 跨群角色卡「${card.name}」：\n${[...pairs, ...macroPairs].join('  ') || '（尚未录入属性）'}`,
        critEvent: null,
      };
    }

    if (sub === 'del' || sub === 'rm' || sub === 'delete') {
      if (!argStr) {
        return { handled: true, publicReply: '⚠️ 用法：.pc del <角色名>', critEvent: null };
      }
      const ok = store?.deletePcCard?.(uid, argStr);
      return {
        handled: true,
        publicReply: ok ? `🗑️ 已删除跨群角色卡「${argStr}」。` : `⚠️ 未找到角色卡「${argStr}」。`,
        critEvent: null,
      };
    }

    return { handled: true, publicReply: '⚠️ 未知 .pc 子命令，发送 .pc help 查看用法。', critEvent: null };
  }

  // ── 海豹 .sn 自动群名片同步 ────────────────────────────────────────────────
  if (cmd === 'sn') {
    const arg = rawRest.trim();
    if (!arg || arg.toLowerCase() === 'help') {
      const curSn = store?.getSnMode?.(sessionKey, uid);
      return {
        handled: true,
        publicReply: [
          `🏷️ 自动群名片同步（当前状态：${curSn ? curSn.mode : '未开启'}）：`,
          '• .sn coc（或 .sn auto）：按克苏鲁格式自动同步名片（角色名 HP12 SAN60 DEX70）',
          '• .sn dnd：按 D&D 5e 格式自动同步名片（角色名 HP28 AC16 DC14 PP13）',
          '• .sn <自定义模板>：支持 {name} 与任意 {属性}（如 .sn {name} [HP:{hp} SAN:{san}]）',
          '• .sn off（或 .sn none）：关闭当前会话自动改名片',
        ].join('\n'),
        critEvent: null,
      };
    }
    const effModeArg = arg.toLowerCase() === 'auto'
      ? (activeRuleSet === 'dnd5e' ? 'dnd' : 'coc')
      : arg;
    const snState = store?.setSnMode?.(sessionKey, uid, effModeArg);
    if (!snState || snState.mode === 'none') {
      return {
        handled: true,
        publicReply: '🏷️ 已关闭你在本群的自动群名片更新。',
        critEvent: null,
      };
    }
    const preview = store?.formatSnCard?.(sessionKey, uid, who) || who;
    const groupCardUpdate = store?.buildGroupCardUpdate?.(sessionKey, uid, who);
    return {
      handled: true,
      publicReply: `🏷️ 已开启自动群名片同步（模式：${snState.mode}）→ 预览：「${preview}」\n（后续通过 .st / .sc / .pc / .长休 / AI 扣血扣理智时将自动刷新群名片）`,
      critEvent: null,
      groupCardUpdate,
    };
  }

  // ── D&D 5e .ds 死亡豁免检定 ───────────────────────────────────────────────
  if (cmd === 'ds') {
    const low = rawRest.toLowerCase();
    if (low === 'clr' || low === 'clear' || low === 'reset') {
      store?.deleteAttr?.(sessionKey, uid, 'ds_succ');
      store?.deleteAttr?.(sessionKey, uid, 'ds_fail');
      return { handled: true, publicReply: `⚕️ 已重置 ${who} 的死亡豁免计数。`, critEvent: null };
    }
    const sheet = store?.getSheet?.(sessionKey, uid);
    let succ = Number(sheet?.attrs?.ds_succ || 0);
    let fail = Number(sheet?.attrs?.ds_fail || 0);
    const d20 = rollSingleDie(20);
    let note = '';
    let groupCardUpdate = null;

    if (d20 === 20) {
      succ = 0;
      fail = 0;
      const nextHp = Math.max(1, Number(sheet?.attrs?.hp || 0) + 1);
      store?.setAttrs?.(sessionKey, uid, { hp: nextHp }, { name: who });
      store?.deleteAttr?.(sessionKey, uid, 'ds_succ');
      store?.deleteAttr?.(sessionKey, uid, 'ds_fail');
      groupCardUpdate = store?.buildGroupCardUpdate?.(sessionKey, uid, who);
      note = `🌟 自然 20！${who} 奇迹般苏醒，恢复 1 点生命（HP → ${nextHp}），死亡豁免清零！`;
    } else {
      if (d20 === 1) {
        fail += 2;
        note = '💀 自然 1（计 2 次失败）';
      } else if (d20 >= 10) {
        succ += 1;
        note = '✅ 豁免成功';
      } else {
        fail += 1;
        note = '❌ 豁免失败';
      }
      if (succ >= 3) {
        store?.deleteAttr?.(sessionKey, uid, 'ds_succ');
        store?.deleteAttr?.(sessionKey, uid, 'ds_fail');
        note += ` → ⚕️ 累计 ${succ} 次成功，${who} 伤势已稳定！`;
      } else if (fail >= 3) {
        store?.deleteAttr?.(sessionKey, uid, 'ds_succ');
        store?.deleteAttr?.(sessionKey, uid, 'ds_fail');
        note += ` → 🪦 累计 ${fail} 次失败，${who} 不幸陨落…`;
      } else {
        store?.setAttrs?.(sessionKey, uid, { ds_succ: succ, ds_fail: fail }, { name: who });
        note += `（当前进度：成功 ${succ}/3 · 失败 ${fail}/3）`;
      }
    }
    return {
      handled: true,
      publicReply: `⚕️ ${who} 死亡豁免：1d20 = ${d20} → ${note}`,
      critEvent: (d20 === 20 || d20 === 1) ? { type: 'death_save', roll: d20, who } : null,
      groupCardUpdate,
    };
  }

  if (cmd === 'nn') {
    if (!rawRest || rawRest.toLowerCase() === 'show') {
      const curName = sheetForSender?.customName || who;
      return { handled: true, publicReply: `🎭 当前调查员名称为：${curName}`, critEvent: null };
    }
    if (rawRest.toLowerCase() === 'clr' || rawRest.toLowerCase() === 'clear') {
      store?.setSheetName?.(sessionKey, uid, '');
      const fallback = String(senderName || userId || '调查员').trim();
      const groupCardUpdate = store?.buildGroupCardUpdate?.(sessionKey, uid, fallback);
      return { handled: true, publicReply: `🎭 已清除自定义角色名，恢复默认称呼：${fallback}`, critEvent: null, groupCardUpdate };
    }
    const newName = rawRest.slice(0, 32);
    store?.setSheetName?.(sessionKey, uid, newName);
    const groupCardUpdate = store?.buildGroupCardUpdate?.(sessionKey, uid, newName);
    return { handled: true, publicReply: `🎭 已将当前调查员名称设为：${newName}`, critEvent: null, groupCardUpdate };
  }

  if (cmd === 'setcoc') {
    const low = rawRest.toLowerCase();
    if (!low || low === 'details' || low === 'detail' || low === 'list') {
      const curId = resolveCoc7RuleId(activeRuleSet);
      const rows = Object.values(COC7_HOUSE_RULES).map((r) => `${r.id === curId ? '👉 ' : '• '}${r.name}：${r.desc}`);
      return {
        handled: true,
        publicReply: `⚖️ CoC 7 房规说明（当前生效：${curId}）：\n${rows.join('\n')}\n发送 .setcoc 0~4 即可切换本群房规。`,
        critEvent: null,
      };
    }
    const matchedEntry = COC7_HOUSE_RULES[low]
      || Object.values(COC7_HOUSE_RULES).find((r) => r.id === low)
      || (low === 'strict' ? COC7_HOUSE_RULES['0'] : (low === 'coc7' ? COC7_HOUSE_RULES['1'] : null));
    if (!matchedEntry) {
      return { handled: true, publicReply: '⚠️ 未知房规编号，请发送 .setcoc details 查看 0~4 规则说明', critEvent: null };
    }
    store?.setRoomRule?.(sessionKey, matchedEntry.id);
    return {
      handled: true,
      publicReply: `⚖️ 已将当前会话 CoC 7 房规切换为：${matchedEntry.name}\n（${matchedEntry.desc}）`,
      critEvent: null,
    };
  }

  // ── 海豹 .rav / .rcv 双人对抗检定 ──────────────────────────────────────────
  if (cmd === 'rav' || cmd === 'rcv') {
    const { cleanedRest, targets } = extractMentionsFromRest(rawRest, mentions);
    const tokens = cleanedRest.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
      return {
        handled: true,
        publicReply: '⚠️ 用法：.rav <技能1> [技能2] @对手（或 @玩家A @玩家B），例如 .rav 斗殴 @阿良、.rav 潜行,b 侦查 @阿良',
        critEvent: null,
      };
    }
    const spec1 = parseSingleOpposedSkillSpec(tokens[0]);
    const spec2 = tokens[1] ? parseSingleOpposedSkillSpec(tokens[1]) : null;
    if (!spec1 || spec1.error || (tokens[1] && (!spec2 || spec2.error))) {
      const errMsg = spec1?.error || spec2?.error || '无法解析对抗技能表达式（示例：.rav 侦查+10 @对手 或 .rav 潜行,b 侦查 @对手）';
      return { handled: true, publicReply: `⚠️ ${errMsg}`, critEvent: null };
    }

    let actorA;
    let actorB;
    if (targets.length >= 2) {
      actorA = targets[0];
      actorB = targets[1];
    } else if (targets.length === 1) {
      actorA = { userId: uid, name: who };
      actorB = targets[0];
    } else if (spec2 && spec2.explicitTarget !== null) {
      actorA = { userId: uid, name: who };
      actorB = { userId: '', name: '对手' };
    } else {
      return {
        handled: true,
        publicReply: '⚠️ 对抗检定请 @ 一位对手（如 .rav 斗殴 @阿良），或直接写出双方数值（如 .rav 斗殴65 闪避50）。',
        critEvent: null,
      };
    }

    const ruleForOpposed = cmd === 'rcv' ? 'coc7-strict' : (activeRuleSet === 'dnd5e' ? 'coc7' : activeRuleSet);
    const sideA = rollOneOpposedSide({ actor: actorA, spec: spec1, sessionKey, store, ruleSet: ruleForOpposed });
    if (sideA.error) return { handled: true, publicReply: `⚠️ ${sideA.error}`, critEvent: null };
    const sideB = rollOneOpposedSide({ actor: actorB, spec: spec2 || spec1, sessionKey, store, ruleSet: ruleForOpposed });
    if (sideB.error) return { handled: true, publicReply: `⚠️ ${sideB.error}`, critEvent: null };

    const outcome = resolveOpposedOutcome(sideA, sideB);
    let critEvent = null;
    if (sideA.j.isCrit) {
      critEvent = { type: 'coc_opposed', skill: sideA.skillRaw, roll: sideA.rolled, target: sideA.rawTarget, label: sideA.j.label, who: sideA.displayName };
    } else if (sideB.j.isCrit) {
      critEvent = { type: 'coc_opposed', skill: sideB.skillRaw, roll: sideB.rolled, target: sideB.rawTarget, label: sideB.j.label, who: sideB.displayName };
    }

    return {
      handled: true,
      publicReply: [
        `⚔️ 对抗检定（${cmd === 'rcv' ? '规则书严格' : resolveCoc7RuleId(ruleForOpposed)}）：`,
        `• ${sideA.displayName}「${sideA.skillRaw}」：${sideA.bpText}1d100=${sideA.rolled} / ${sideA.targetLabel}${sideA.modDesc} → ${sideA.j.label}`,
        `• ${sideB.displayName}「${sideB.skillRaw}」：${sideB.bpText}1d100=${sideB.rolled} / ${sideB.targetLabel}${sideA.modDesc ? '' : ''}${sideB.modDesc} → ${sideB.j.label}`,
        `👉 ${outcome.summary}`,
      ].join('\n'),
      critEvent,
    };
  }

  // 解析单目标 `@群友` 代骰上下文（供 .ra / .rc / .sc / .st / .en / .buff / .ss / .cast / .长休 / .短休 共享）
  const { cleanedRest: rest, targets: mentionTargets } = extractMentionsFromRest(rawRest, mentions);
  const proxyTarget = mentionTargets.length === 1 && mentionTargets[0].userId !== uid ? mentionTargets[0] : null;
  const effUid = proxyTarget ? proxyTarget.userId : uid;
  const sheetForWho = store?.getSheet?.(sessionKey, effUid);
  const effWho = proxyTarget
    ? String(sheetForWho?.customName || sheetForWho?.name || proxyTarget.name || proxyTarget.userId).trim()
    : who;
  const proxyTag = proxyTarget ? `[由 ${who} 代骰] ` : '';

  // ── D&D 5e .buff / .ss (.法术位) / .cast (.施法) / .longrest (.长休) / .shortrest (.短休)
  if (cmd === 'buff') {
    const resBuff = handleBuffCommand({ rest, sessionKey, effUid, effWho, proxyTag, store, normalizeAttrName });
    const groupCardUpdate = store?.buildGroupCardUpdate?.(sessionKey, effUid, effWho);
    return { ...resBuff, ...(groupCardUpdate ? { groupCardUpdate } : {}) };
  }
  if (cmd === 'ss' || cmd === 'cast') {
    return handleSpellSlotsCommand({ cmd, rest, sessionKey, effUid, effWho, proxyTag, store });
  }
  if (cmd === 'longrest' || cmd === 'shortrest') {
    return handleRestCommand({ cmd, rest, sessionKey, effUid, effWho, proxyTag, store, rollDiceExpression });
  }

  if (cmd === 'ti' || cmd === 'li') {
    const table = cmd === 'ti' ? TI_SYMPTOMS : LI_SYMPTOMS;
    const rollIdx = randomInt(0, table.length);
    const dur = rollSingleDie(10);
    const title = cmd === 'ti' ? '🌀 即时疯狂发作 (TI)' : '🌀 总结性疯狂症状 (LI)';
    const unit = cmd === 'ti' ? '轮' : '小时';
    const symptom = table[rollIdx].replace('1d10', `${dur}`);
    return {
      handled: true,
      publicReply: `${title} [${effWho}]（条目 #${rollIdx + 1}，随机持续 ${dur} ${unit}）：\n${symptom}`,
      critEvent: null,
    };
  }

  if (cmd === 'en') {
    const enM = /^([^\d\s]+)(?:\s*(\d+))?/.exec(rest);
    if (!enM) {
      return { handled: true, publicReply: '⚠️ 用法：.en <技能名> [当前值]，例如 .en侦查 或 .en 图书馆 50', critEvent: null };
    }
    const skillRaw = enM[1].trim();
    const normSkill = normalizeAttrName(skillRaw);
    const curVal = enM[2] !== undefined
      ? Number(enM[2])
      : Number(sheetForWho?.attrs?.[normSkill] ?? sheetForWho?.attrs?.[skillRaw]);
    if (!Number.isFinite(curVal) || curVal < 0) {
      return { handled: true, publicReply: `⚠️ 未找到「${skillRaw}」的数值，请先用 .st ${skillRaw}50 录卡，或直接写 .en ${skillRaw} 50`, critEvent: null };
    }
    const rolled = rollSingleDie(100);
    const succeeded = rolled > curVal || rolled > 95;
    if (!succeeded) {
      return {
        handled: true,
        publicReply: `📘 ${proxyTag}${effWho} 进行「${skillRaw}」成长检定：1d100=${rolled} / 当前 ${curVal} → ❌ 未能成功成长（需 > ${curVal} 或 ≥ 96）`,
        critEvent: null,
      };
    }
    const gain = rollSingleDie(10);
    const nextVal = curVal + gain;
    let persistedNote = '';
    let groupCardUpdate = null;
    if (store?.setAttrs && sheetForWho) {
      store.setAttrs(sessionKey, effUid, { [normSkill]: nextVal }, { name: effWho });
      persistedNote = '（已自动写入人物卡）';
      groupCardUpdate = store?.buildGroupCardUpdate?.(sessionKey, effUid, effWho);
    }
    return {
      handled: true,
      publicReply: `📘 ${proxyTag}${effWho} 进行「${skillRaw}」成长检定：1d100=${rolled} / 当前 ${curVal} → 🌟 成长成功！+1d10(${gain})，${curVal} → ${nextVal}${persistedNote}`,
      critEvent: null,
      groupCardUpdate,
    };
  }

  if (cmd === 'jrrp') {
    const dayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const digest = createHash('sha256').update(`${dayStr}:${uid}`).digest();
    const score = (digest.readUInt32BE(0) % 100) + 1;
    const comment = score >= 95 ? '天选大成功体质！'
      : (score >= 80 ? '运势很旺，适合大胆过检定～'
        : (score >= 50 ? '平平稳稳的一天。'
          : (score >= 20 ? '小心大失败，建议多带点幸运。' : '建议今天先别过重要理智检定…')));
    const baseJrrp = `🍀 ${who} 今天的人品值是：${score}/100（${comment}）`;
    const slotKey = score >= 80 ? 'jrrp_high' : (score <= 25 ? 'jrrp_low' : '');
    return {
      handled: true,
      publicReply: slotKey ? decorateTrpgReplyWithCopy(baseJrrp, slotKey, copyOpts) : baseJrrp,
      critEvent: score === 100 || score === 1 ? { type: 'jrrp', who, result: score } : null,
    };
  }

  if (cmd === 'coc') {
    const count = Math.min(5, Math.max(1, Number(rest) || 1));
    const lines = [`📜 ${who} 的 CoC 7 调查员属性车卡：`];
    for (let i = 0; i < count; i += 1) {
      const c = formatCocAttributeRoll();
      const a = c.attrs;
      lines.push(
        `#${i + 1} 力量:${a.str} 体质:${a.con} 体型:${a.siz} 敏捷:${a.dex} 外貌:${a.app} 智力:${a.int} 意志:${a.pow} 教育:${a.edu} 幸运:${a.luck} | HP:${a.hp} MP:${a.mp} SAN:${a.san} DB:${a.db} 体格:${a.build} MOV:${a.mov}（不含运:${c.total} / 含运:${c.totalWithLuck}）`
      );
    }
    return { handled: true, publicReply: lines.join('\n'), critEvent: null };
  }

  if (cmd === 'dnd') {
    const count = Math.min(5, Math.max(1, Number(rest) || 1));
    const lines = [`⚔️ ${who} 的 D&D 5e 属性车卡（4d6k3）：`];
    for (let i = 0; i < count; i += 1) {
      const d = formatDndArray();
      lines.push(`#${i + 1} [${d.values.join(', ')}]（总和: ${d.sum}）`);
    }
    return { handled: true, publicReply: lines.join('\n'), critEvent: null };
  }

  if (cmd === 'st') {
    if (!rest || rest.toLowerCase() === 'show') {
      const sheet = store?.getSheet?.(sessionKey, effUid);
      const hasAttrs = sheet && Object.keys(sheet.attrs || {}).length > 0;
      const hasMacros = sheet && Object.keys(sheet.macros || {}).length > 0;
      if (!hasAttrs && !hasMacros) {
        return { handled: true, publicReply: `📇 ${effWho} 还没有录入人物卡，发送示例：.st 侦查70 力量55 hp12 san60 &手枪=1d10`, critEvent: null };
      }
      const boundBadge = sheet.boundPcName ? ` [跨群卡:${sheet.boundPcName}]` : '';
      const pairs = Object.entries(sheet.attrs || {}).map(([k, v]) => `${k}:${v}`);
      const macroPairs = Object.entries(sheet.macros || {}).map(([k, v]) => `&${k}=${v}`);
      const slotSummary = formatSpellSlotsSummary(sheet.spellSlots);
      const extraLines = [];
      if (macroPairs.length) extraLines.push(`武器/公式宏：${macroPairs.join('  ')}`);
      if (slotSummary) extraLines.push(`法术位：${slotSummary}`);
      return {
        handled: true,
        publicReply: `📇 ${sheet.name || effWho}${boundBadge} 的人物卡：\n${pairs.join('  ')}${extraLines.length ? `\n${extraLines.join('\n')}` : ''}`,
        critEvent: null,
      };
    }
    if (/^(?:export|exp|导出)$/i.test(rest)) {
      const sheet = store?.getSheet?.(sessionKey, effUid);
      const hasAttrs = sheet && Object.keys(sheet.attrs || {}).length > 0;
      const hasMacros = sheet && Object.keys(sheet.macros || {}).length > 0;
      if (!hasAttrs && !hasMacros) {
        return { handled: true, publicReply: `📇 ${effWho} 还没有录入人物卡，无法导出备份串。`, critEvent: null };
      }
      const tokens = [
        ...Object.entries(sheet.attrs || {}).map(([k, v]) => `${k}${v}`),
        ...Object.entries(sheet.macros || {}).map(([k, v]) => `&${k}=${v}`),
      ];
      return {
        handled: true,
        publicReply: `📤 ${sheet.name || effWho} 的海豹兼容导卡备份串（可直接复制跨群/跨骰录入）：\n.st ${tokens.join(' ')}`,
        critEvent: null,
      };
    }
    if (rest.toLowerCase() === 'clr' || rest.toLowerCase() === 'clear') {
      store?.deleteSheet?.(sessionKey, effUid);
      return { handled: true, publicReply: `🗑️ 已清空 ${effWho} 在当前会话的人物卡。`, critEvent: null };
    }
    const delMatch = /^(?:del|rm|delete)\s+(.+)$/i.exec(rest);
    if (delMatch) {
      const targets = delMatch[1].split(/[\s,，、]+/).filter(Boolean);
      const removed = [];
      for (const t of targets) {
        if (t.startsWith('&')) {
          if (store?.deleteMacro?.(sessionKey, effUid, t)) removed.push(t);
        } else if (store?.deleteAttr?.(sessionKey, effUid, t)) {
          removed.push(normalizeAttrName(t));
        }
      }
      const groupCardUpdate = removed.length ? store?.buildGroupCardUpdate?.(sessionKey, effUid, effWho) : null;
      return {
        handled: true,
        publicReply: removed.length
          ? `🗑️ 已从 ${effWho} 的人物卡移除：${removed.join('、')}`
          : `⚠️ 未在 ${effWho} 的人物卡中找到待删除的属性或宏。`,
        critEvent: null,
        groupCardUpdate,
      };
    }

    const bypassTempHp = /(?:^|\s)--over(?:\s|$)/i.test(rest);
    const cleanedForSt = rest.replace(/(?:^|\s)--over(?=\s|$)/gi, ' ').trim();
    const { macros, remainingBody } = extractStMacros(cleanedForSt);

    let attrs = {};
    let deltaOps = [];
    if (remainingBody) {
      try {
        ({ attrs, deltaOps } = parseStAssignments(remainingBody));
      } catch (err) {
        return { handled: true, publicReply: `⚠️ 录卡表达式有误：${err?.message ?? String(err)}`, critEvent: null };
      }
    }
    if (!Object.keys(attrs).length && !deltaOps.length && !Object.keys(macros).length) {
      return { handled: true, publicReply: '⚠️ 未识别到属性修改，示例：.st 侦查70 hp12 &手枪=1d10 或 .st hp-3', critEvent: null };
    }
    const msgs = [];
    if (Object.keys(attrs).length) {
      store?.setAttrs?.(sessionKey, effUid, attrs, { name: effWho });
      msgs.push(`录入 ${Object.entries(attrs).map(([k, v]) => `${k}=${v}`).join(' ')}`);
    }
    if (Object.keys(macros).length) {
      store?.setMacros?.(sessionKey, effUid, macros, { name: effWho });
      msgs.push(`武器/公式宏 ${Object.entries(macros).map(([k, v]) => `&${k}=${v}`).join(' ')}`);
    }
    for (const op of deltaOps) {
      try {
        const adj = store?.adjustAttr?.(sessionKey, effUid, op.name, op.expr, { name: effWho, bypassTempHp });
        if (adj) {
          if (adj.absorbed > 0) {
            msgs.push(`🛡️护盾抵消 ${adj.absorbed} 点(临时HP ${adj.thpBefore}→${adj.thpAfter})，${adj.attr} ${adj.before} → ${adj.after}`);
          } else {
            msgs.push(`${adj.attr} ${adj.before} → ${adj.after}${bypassTempHp && adj.attr === 'hp' ? ' (穿盾)' : ''}`);
          }
        }
      } catch (err) {
        return { handled: true, publicReply: `⚠️ 调整属性 ${op.name} 失败：${err?.message ?? String(err)}`, critEvent: null };
      }
    }
    const groupCardUpdate = store?.buildGroupCardUpdate?.(sessionKey, effUid, effWho);
    return {
      handled: true,
      publicReply: `📇 ${proxyTag}${effWho} 人物卡更新：${msgs.join('；')}`,
      critEvent: null,
      groupCardUpdate,
    };
  }

  if (cmd === 'ri' || cmd === 'init') {
    if (rest.toLowerCase() === 'clr' || rest.toLowerCase() === 'clear') {
      store?.clearInitiative?.(sessionKey);
      return { handled: true, publicReply: '⚔️ 已清空当前先攻顺序表。', critEvent: null };
    }
    if (/^(?:next|n|ed|end|下一位|结束回合)$/i.test(rest)) {
      const adv = store?.advanceInitiative?.(sessionKey);
      if (!adv) {
        return { handled: true, publicReply: '⚔️ 当前先攻表为空，请先使用 .ri [加值] 投掷先攻。', critEvent: null };
      }
      const nextHint = adv.next ? `（下一顺位：${adv.next.name}）` : '';
      return {
        handled: true,
        publicReply: `⚔️【战斗轮推进 · 第 ${adv.round} 轮】当前轮到 👉 ${adv.current.name} (先攻 ${adv.current.score}) 行动！${nextHint}`,
        critEvent: null,
      };
    }
    if (cmd === 'init' && !rest) {
      const list = store?.listInitiative?.(sessionKey) || [];
      if (!list.length) return { handled: true, publicReply: '⚔️ 当前先攻表为空，使用 .ri [加值] 加入。', critEvent: null };
      const cursor = store?.getInitiativeCursor?.(sessionKey);
      const rows = list.map((it, idx) => {
        const activeMark = cursor && cursor.index === idx ? `👉 ` : '   ';
        const suffix = cursor && cursor.index === idx ? ` [当前行动 · 第 ${cursor.round} 轮]` : '';
        return `${activeMark}${idx + 1}. ${it.name} (${it.score})${suffix}`;
      });
      return { handled: true, publicReply: `⚔️ 当前先攻顺序（发 .init next 推进回合）：\n${rows.join('\n')}`, critEvent: null };
    }
    let mod = 0;
    let actor = effWho;
    const riMatch = /^([+-]?\d+)\s*(.+)?$/.exec(rest);
    if (riMatch) {
      mod = Number(riMatch[1]) || 0;
      if (riMatch[2]) actor = riMatch[2].trim();
    } else if (rest) {
      actor = rest;
    }
    const d20 = rollSingleDie(20);
    const total = d20 + mod;
    const list = store?.setInitiative?.(sessionKey, actor, total) || [{ name: actor, score: total }];
    const rows = list.map((it, idx) => `${idx + 1}. ${it.name} (${it.score})`);
    return {
      handled: true,
      publicReply: `⚔️ ${actor} 先攻投掷：1d20(${d20})${mod ? (mod > 0 ? `+${mod}` : mod) : ''} = ${total}\n📋 先攻顺位：${rows.join(' → ')}`,
      critEvent: null,
    };
  }

  if (cmd === 'd20' || (activeRuleSet === 'dnd5e' && ['ra', 'rc', 'rah', 'rch'].includes(cmd))) {
    return handleDnd5eSkillCheck({
      rest,
      who: `${proxyTag}${effWho}`,
      sheet: sheetForWho,
      isHidden: cmd === 'rah' || cmd === 'rch',
      copyOpts,
    });
  }

  if (['ra', 'rc', 'rah', 'rch', 'rab', 'rap', 'rcb', 'rcp'].includes(cmd)) {
    const parsedRa = parseRaCommandArgs(cmd, rest);
    if (!parsedRa) {
      return { handled: true, publicReply: '⚠️ 用法：.ra <技能名>[目标数值] [@代骰目标]，例如 .ra力量60、.ra侦查、.rab侦查、.ra侦查 @群友', critEvent: null };
    }
    if (parsedRa.error) {
      return { handled: true, publicReply: `⚠️ ${parsedRa.error}`, critEvent: null };
    }
    const { isHidden, bpKind, bpCount, repeat, difficulty, skillRaw, modDelta, explicitTarget, reason } = parsedRa;
    const normSkill = normalizeAttrName(skillRaw);
    const baseTarget = explicitTarget !== null
      ? explicitTarget
      : Number(sheetForWho?.attrs?.[normSkill] ?? sheetForWho?.attrs?.[skillRaw]);
    if (!Number.isFinite(baseTarget) || baseTarget <= 0) {
      return { handled: true, publicReply: `⚠️ 未找到${proxyTarget ? `「${effWho}」的` : ''}「${skillRaw}」的数值，请先用 .st ${skillRaw}60 录卡，或直接写 .ra${skillRaw}60`, critEvent: null };
    }
    const buffBonus = Number(sheetForWho?.buffs?.[normSkill] || 0);
    const totalModDelta = modDelta + buffBonus;
    const finalRawTarget = Math.max(1, baseTarget + totalModDelta);
    const modDesc = totalModDelta ? `(${baseTarget}${totalModDelta > 0 ? `+${totalModDelta}` : totalModDelta})` : '';
    const reasonText = reason ? `（${reason}）` : '';
    const ruleForCheck = (cmd === 'rc' || cmd === 'rch' || cmd === 'rcb' || cmd === 'rcp')
      ? (activeRuleSet === 'coc7' ? 'coc7' : activeRuleSet)
      : activeRuleSet;

    const rollResults = [];
    let firstCritEvent = null;
    for (let i = 0; i < repeat; i += 1) {
      let rolled;
      let bpText = '';
      if (bpKind) {
        const bp = rollBonusOrPenaltyDie(bpKind, bpCount);
        rolled = bp.total;
        bpText = `[${bp.detail}] `;
      } else {
        rolled = rollSingleDie(100);
      }
      const { j, targetLabel } = formatEffectiveJudge(rolled, finalRawTarget, difficulty, ruleForCheck);
      rollResults.push({ rolled, bpText, j, targetLabel });
      if (j.isCrit && !firstCritEvent) {
        firstCritEvent = { type: 'coc_check', skill: skillRaw, roll: rolled, target: finalRawTarget, label: j.label, who: effWho };
      }
    }

    const detailBody = repeat === 1
      ? `${rollResults[0].bpText}1d100=${rollResults[0].rolled} / ${rollResults[0].targetLabel}${modDesc} → ${rollResults[0].j.label}`
      : '\n' + rollResults.map((x, idx) => `#${idx + 1}: ${x.bpText}1d100=${x.rolled} / ${x.targetLabel} → ${x.j.label}`).join('\n');

    if (isHidden) {
      return {
        handled: true,
        publicReply: `🤫 ${proxyTag}${effWho} 进行了「${skillRaw}」暗检定${reasonText}，结果已私聊发送。`,
        privateReply: `🤫 ${effWho} 的「${skillRaw}」暗检定结果${reasonText}：${detailBody}`,
        critEvent: null,
      };
    }

    const baseCheckReply = `🎲 ${proxyTag}${effWho} 进行「${skillRaw}」检定${reasonText}：${detailBody}`;
    const primaryTier = rollResults[0]?.j?.tier || '';
    return {
      handled: true,
      publicReply: repeat === 1 ? decorateTrpgReplyWithCopy(baseCheckReply, primaryTier, copyOpts) : baseCheckReply,
      critEvent: firstCritEvent,
    };
  }

  if (cmd === 'sc') {
    const scMatch = /^([^\s/]+)\/([^\s]+)(?:\s+(\d+))?(?:\s+(.+))?$/.exec(rest);
    if (!scMatch) {
      return { handled: true, publicReply: '⚠️ 用法：.sc <成功扣>/<失败扣> [当前理智] [@代骰目标]，例如 .sc1/1d6', critEvent: null };
    }
    const succExpr = scMatch[1];
    const failExpr = scMatch[2];
    if (succExpr.includes('#') || failExpr.includes('#')) {
      return { handled: true, publicReply: '⚠️ .sc 理智检定不支持 # 多轮骰表达式，请写如 .sc 1/1d6', critEvent: null };
    }
    const curSan = scMatch[3] !== undefined ? Number(scMatch[3]) : Number(sheetForWho?.attrs?.san);
    if (!Number.isFinite(curSan) || curSan < 0) {
      return { handled: true, publicReply: `⚠️ 未找到${proxyTarget ? `「${effWho}」的` : ''}当前 SAN 值，请先 .st san60 或写 .sc 1/1d6 60`, critEvent: null };
    }
    const rolled = rollSingleDie(100);
    const j = judgeCoc7(rolled, curSan, activeRuleSet === 'dnd5e' ? 'coc7' : activeRuleSet);
    const lossExpr = j.success ? succExpr : failExpr;
    let lossVal = 0;
    let extraNote = '';

    const fumbleDice = /^(\d*)d(\d+)([+-]\d+)?$/i.exec(failExpr);
    if (j.tier === 'fumble' && fumbleDice) {
      lossVal = Math.max(0, (Number(fumbleDice[1] || 1) * Number(fumbleDice[2])) + Number(fumbleDice[3] || 0));
      extraNote = '（大失败按满值损失！）';
    } else if (/^\d+$/.test(lossExpr)) {
      lossVal = Number(lossExpr);
    } else {
      try {
        const resLoss = rollDiceExpression(lossExpr);
        lossVal = Math.max(0, Number(resLoss?.total) || 0);
      } catch (err) {
        return { handled: true, publicReply: `⚠️ 理智损失表达式无效：${err?.message ?? String(err)}`, critEvent: null };
      }
    }

    const nextSan = Math.max(0, curSan - lossVal);
    if (store?.setAttrs) {
      store.setAttrs(sessionKey, effUid, { san: nextSan }, { name: effWho });
    }
    const groupCardUpdate = store?.buildGroupCardUpdate?.(sessionKey, effUid, effWho);
    if (lossVal >= 5 && nextSan > 0) {
      extraNote += ' ⚠️ 单次损失 ≥ 5，触发临时疯狂检定（可用 .ti 查看症状）！';
    } else if (nextSan === 0) {
      extraNote += ' 💀 理智归零，陷入永久疯狂！';
    }

    return {
      handled: true,
      publicReply: `🧠 ${proxyTag}${effWho} 理智检定：1d100=${rolled} / ${curSan} → ${j.label}；损失 ${lossVal} 点，SAN：${curSan} → ${nextSan}${extraNote}`,
      critEvent: j.isCrit ? { type: 'san_check', roll: rolled, target: curSan, loss: lossVal, nextSan, label: j.label, who: effWho } : null,
      groupCardUpdate,
    };
  }

  if (cmd === 'rb' || cmd === 'rp') {
    const bpM = /^(\d*)\s*(.*)$/s.exec(rest);
    const cnt = bpM && bpM[1] ? Number(bpM[1]) : 1;
    const reason = bpM ? String(bpM[2] || '').trim() : '';
    const expr = `${cmd === 'rb' ? 'b' : 'p'}${Math.min(5, Math.max(1, cnt))}`;
    try {
      const res = rollDiceExpression(expr);
      const r = res.results[0];
      return {
        handled: true,
        publicReply: `🎲 ${who}${reason ? `（${reason}）` : ''} 投掷 ${r.detail}`,
        critEvent: null,
      };
    } catch (err) {
      return { handled: true, publicReply: `⚠️ ${err.message}`, critEvent: null };
    }
  }

  if (cmd === 'r' || cmd === 'rh') {
    const isHidden = cmd === 'rh';
    const defaultExpr = activeRuleSet === 'dnd5e' ? '1d20' : '1d100';
    try {
      const resolved = resolveRollExprWithSheet(rest, {
        sheet: sheetForWho,
        defaultExpr,
        normalizeAttrName,
      });
      const res = rollDiceExpression(resolved.expr);
      const exprLabel = resolved.expanded ? `${resolved.rawExpr}[→${res.results[0].expr}]` : res.results[0].expr;
      const resultText = res.repeat === 1
        ? `${exprLabel} = ${res.results[0].detail}${res.results[0].detail.includes('=') ? '' : ` = ${res.results[0].total}`}`
        : `${resolved.expanded ? `${resolved.rawExpr}[→${res.expr}]` : res.expr}：\n` + res.results.map((r, i) => `#${i + 1}: ${r.detail} = ${r.total}`).join('\n');

      if (isHidden) {
        return {
          handled: true,
          publicReply: `🤫 ${proxyTag}${effWho} 进行了一次暗骰${resolved.reason ? `（${resolved.reason}）` : ''}，结果已私聊发送。`,
          privateReply: `🤫 暗骰结果${resolved.reason ? `（${resolved.reason}）` : ''}：${resultText}`,
          critEvent: null,
        };
      }
      const isCritD100 = res.repeat === 1 && /d100$/i.test(res.results[0].expr) && (res.results[0].total === 1 || res.results[0].total === 100);
      return {
        handled: true,
        publicReply: `🎲 ${proxyTag}${effWho}${resolved.reason ? ` 因为「${resolved.reason}」` : ''} 投出了：${resultText}`,
        critEvent: isCritD100 ? { type: 'roll', expr: res.results[0].expr, roll: res.results[0].total, who: effWho, reason: resolved.reason } : null,
      };
    } catch (err) {
      return { handled: true, publicReply: `⚠️ 投骰失败：${err.message}`, critEvent: null };
    }
  }

  return { handled: false };
}
