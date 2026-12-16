/**
 * 海豹核心（SealDice）进阶跑团规则池、卡内变量/武器宏展开、D&D 5e 战斗资源与 0-Token 口癖文案
 * (src/trpg-dice-pools-and-copy.js)
 *
 * 包含：
 * 1. 多规则体系 0-Token 骰池：FATE (4dF)、无限恐怖/WoD (.ww XaY)、双重十字 (.dx XcY)、暗影狂奔 (.rsr X)
 * 2. 角色卡变量与武器伤害宏（.st &手枪=1d10+db、.r 1d3+db、.r {手枪}+2，含 4 层递归防环保护与自动 DB 推导）
 * 3. D&D 5e 战斗与休整资源：.buff（临时生命护盾 thp 优先抵伤 & 技能临时加值）、.ss/.cast（1~9 环法术位）、.长休/.短休
 * 4. 0-Token 本地口癖文案模板（standard / neko / keeper + 自定义覆写）
 */

import { randomInt } from 'node:crypto';

function rollDie(sides) {
  return randomInt(1, sides + 1);
}

// ── 1. 多体系 0-Token 专用骰池 ──────────────────────────────────────────────

/**
 * 投掷 FATE / Fudge 骰（每颗等概率 -1 / 0 / +1，符号记为 -, 0, +）。
 */
export function rollFateDiceTerm(count = 4) {
  const n = Number(count || 4);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new Error('FATE 骰颗数必须在 1~100 之间');
  }
  const symbols = [];
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const v = randomInt(-1, 2); // -1, 0, 1
    sum += v;
    symbols.push(v > 0 ? '+' : (v < 0 ? '-' : '0'));
  }
  return {
    sum,
    symbols,
    detail: `[${symbols.join(' ')}]`,
  };
}

/**
 * 无限恐怖 / 新黑暗世界 (WoD) 骰池：`.ww XaY[>=D]`（默认 a10 加骰线、>=8 成功线）。
 */
export function rollWodPool(rawRest = '', who = '调查员') {
  const s = String(rawRest || '').trim();
  const m = /^(\d+)(?:a(\d+))?(?:(?:>=|m)(\d+))?(?:\s+(.*))?$/i.exec(s);
  if (!m) {
    return {
      handled: true,
      publicReply: '⚠️ 用法：.ww <骰池数>[a加骰线][>=成功线] [原因]，例如 `.ww 8`（默认 10 加骰/8 成功）或 `.ww 10a8 射击`',
      critEvent: null,
    };
  }
  const pool = Number(m[1]);
  const againAt = m[2] !== undefined ? Number(m[2]) : 10;
  const diffAt = m[3] !== undefined ? Number(m[3]) : 8;
  const reason = String(m[4] || '').trim();

  if (pool < 1 || pool > 100) {
    return { handled: true, publicReply: '⚠️ .ww 骰池颗数需在 1~100 之间', critEvent: null };
  }
  if (againAt < 5 || againAt > 11) {
    return { handled: true, publicReply: '⚠️ .ww 加骰阈值 a 需在 5~11 之间（a11 表示不加骰）', critEvent: null };
  }
  if (diffAt < 2 || diffAt > 10) {
    return { handled: true, publicReply: '⚠️ .ww 成功阈值需在 2~10 之间', critEvent: null };
  }

  let curCount = pool;
  let successes = 0;
  const waves = [];
  for (let wave = 0; wave < 20 && curCount > 0; wave += 1) {
    const rolls = [];
    let nextCount = 0;
    for (let i = 0; i < curCount; i += 1) {
      const r = rollDie(10);
      rolls.push(r);
      if (r >= diffAt) successes += 1;
      if (againAt <= 10 && r >= againAt) nextCount += 1;
    }
    waves.push(`[${rolls.join(',')}]`);
    curCount = Math.min(100, nextCount);
  }

  return {
    handled: true,
    publicReply: `🎲 ${who}${reason ? `（${reason}）` : ''} 投掷无限/WoD骰池 (${pool}a${againAt}>=${diffAt})：\n${waves.join(' + ')} → 成功数：${successes}`,
    critEvent: null,
  };
}

/**
 * 双重十字 (Double Cross / DX3) 暴击波次骰：`.dx XcY[+-M] [原因]`（默认 c10）。
 */
export function rollDoubleCrossPool(rawRest = '', who = '调查员') {
  const s = String(rawRest || '').trim();
  const m = /^(\d+)(?:c(\d+))?([+-]\d+)?(?:\s+(.*))?$/i.exec(s);
  if (!m) {
    return {
      handled: true,
      publicReply: '⚠️ 用法：.dx <骰数>[c暴击值][+-修正] [原因]，例如 `.dx 8c8+2` 或 `.dx 6`',
      critEvent: null,
    };
  }
  const pool = Number(m[1]);
  const critAt = m[2] !== undefined ? Number(m[2]) : 10;
  const mod = m[3] ? Number(m[3]) : 0;
  const reason = String(m[4] || '').trim();

  if (pool < 1 || pool > 100) {
    return { handled: true, publicReply: '⚠️ .dx 骰数需在 1~100 之间', critEvent: null };
  }
  if (critAt < 2 || critAt > 11) {
    return { handled: true, publicReply: '⚠️ .dx 暴击值 c 需在 2~11 之间（≥2 防无限死循环）', critEvent: null };
  }

  let curCount = pool;
  const waves = [];
  let waveBonus = 0;
  let lastMax = 0;
  let isFumble = false;

  for (let wave = 0; wave < 20 && curCount > 0; wave += 1) {
    const rolls = [];
    for (let i = 0; i < curCount; i += 1) rolls.push(rollDie(10));
    if (wave === 0 && rolls.every((r) => r === 1)) {
      isFumble = true;
      waves.push(`[${rolls.join(',')}]`);
      break;
    }
    const crits = critAt <= 10 ? rolls.filter((r) => r >= critAt).length : 0;
    waves.push(`[${rolls.join(',')}]`);
    if (crits > 0 && wave < 19) {
      waveBonus += 10;
      curCount = crits;
    } else {
      lastMax = Math.max(...rolls);
      curCount = 0;
    }
  }

  if (isFumble) {
    return {
      handled: true,
      publicReply: `🎲 ${who}${reason ? `（${reason}）` : ''} 双重十字 (${pool}c${critAt}${mod ? (mod > 0 ? `+${mod}` : mod) : ''})：${waves[0]} → 💀 大失败（达成值 0）！`,
      critEvent: { type: 'dx_fumble', who, roll: 1 },
    };
  }

  const total = waveBonus + lastMax + mod;
  const modStr = mod ? (mod > 0 ? ` + ${mod}` : ` - ${Math.abs(mod)}`) : '';
  return {
    handled: true,
    publicReply: `🎲 ${who}${reason ? `（${reason}）` : ''} 双重十字 (${pool}c${critAt}${mod ? (mod > 0 ? `+${mod}` : mod) : ''})：\n${waves.join(' → ')} (${waveBonus + lastMax}${modStr}) = 达成值 ${total}`,
    critEvent: null,
  };
}

/**
 * 暗影狂奔 (Shadowrun 5e/6e) 骰池：`.rsr X [原因]`（d6 >= 5 计 Hit，1 占半数及以上触发失误 Glitch）。
 */
export function rollShadowrunPool(rawRest = '', who = '调查员') {
  const s = String(rawRest || '').trim();
  const m = /^(\d+)(?:\s+(.*))?$/.exec(s);
  if (!m) {
    return {
      handled: true,
      publicReply: '⚠️ 用法：.rsr <d6颗数> [原因]，例如 `.rsr 10 黑客入侵`',
      critEvent: null,
    };
  }
  const pool = Number(m[1]);
  const reason = String(m[2] || '').trim();
  if (pool < 1 || pool > 100) {
    return { handled: true, publicReply: '⚠️ .rsr 骰池颗数需在 1~100 之间', critEvent: null };
  }
  const rolls = [];
  let hits = 0;
  let ones = 0;
  for (let i = 0; i < pool; i += 1) {
    const r = rollDie(6);
    rolls.push(r);
    if (r >= 5) hits += 1;
    if (r === 1) ones += 1;
  }
  const isGlitch = ones >= Math.ceil(pool / 2);
  const glitchNote = isGlitch
    ? (hits === 0 ? ' 💀 严重失误 (Critical Glitch)！' : ' ⚠️ 失误 (Glitch)！')
    : '';
  return {
    handled: true,
    publicReply: `🎲 ${who}${reason ? `（${reason}）` : ''} 暗影狂奔 (${pool}d6)：[${rolls.join(', ')}] → 成功数(Hits)：${hits}${glitchNote}`,
    critEvent: (isGlitch && hits === 0) ? { type: 'sr_glitch', who, roll: 1 } : null,
  };
}

// ── 2. 角色卡变量与 `&武器宏` 展开器（4 层防死循环 + 自动推导 CoC7 DB） ──────

export function deriveSheetDbExpr(attrs = {}) {
  if (attrs.db !== undefined && attrs.db !== null && String(attrs.db).trim() !== '') {
    return String(attrs.db).trim();
  }
  const str = Number(attrs.str);
  const siz = Number(attrs.siz);
  if (!Number.isFinite(str) || !Number.isFinite(siz) || str <= 0 || siz <= 0) {
    return '0';
  }
  const sum = str + siz;
  if (sum <= 64) return '-2';
  if (sum <= 84) return '-1';
  if (sum <= 124) return '0';
  if (sum <= 164) return '+1d4';
  if (sum <= 204) return '+1d6';
  return '+2d6';
}

/**
 * 从 `.st` 参数体中提取 `&宏名=表达式` 赋值（如 `.st &手枪=1d10+2 &重拳=1d3+db`），返回宏与剩余常规属性串。
 */
export function extractStMacros(rawBody = '') {
  const macros = {};
  const restParts = [];
  const tokens = String(rawBody || '').trim().split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    const m = /^&([^=:+\s]{1,24})\s*[:=]\s*(.+)$/.exec(tok);
    if (m) {
      const name = m[1].trim();
      const expr = m[2].trim().slice(0, 64);
      if (name && expr) {
        macros[name] = expr;
        continue;
      }
    }
    restParts.push(tok);
  }
  return {
    macros,
    remainingBody: restParts.join(' ').trim(),
  };
}

/**
 * 将 `.r` 的原始输入拆分为（表达式, 原因）并按人物卡 `macros` / `attrs` / 自动 `db` 展开为纯骰子表达式。
 * - 严格保留 `.r 侦查` -> `expr=1d100, reason=侦查` 的经典习惯（裸属性名仅在 `&宏`、`{属性}` 或紧跟 `+/-` 如 `1d3+db` 时替换）
 * - 最大展开深度 4 层，环引用立即报错阻断
 */
export function resolveRollExprWithSheet(rawRest = '', {
  sheet = null,
  defaultExpr = '1d100',
  normalizeAttrName = (x) => x,
} = {}) {
  const s = String(rawRest || '').trim();
  if (!s) return { expr: defaultExpr, rawExpr: defaultExpr, reason: '', expanded: false };

  const attrs = sheet?.attrs || {};
  const macros = sheet?.macros || {};

  const lookupToken = (rawKey, visited) => {
    const cleanKey = String(rawKey || '').trim().replace(/^[$&]/, '');
    if (!cleanKey) return null;
    if (visited.has(cleanKey.toLowerCase())) {
      throw new Error(`宏「${cleanKey}」存在循环引用`);
    }
    if (Object.prototype.hasOwnProperty.call(macros, cleanKey)) {
      return { kind: 'macro', key: cleanKey, val: String(macros[cleanKey]) };
    }
    const hitMacroKey = Object.keys(macros).find((k) => k.toLowerCase() === cleanKey.toLowerCase());
    if (hitMacroKey) {
      return { kind: 'macro', key: hitMacroKey, val: String(macros[hitMacroKey]) };
    }
    const norm = normalizeAttrName(cleanKey);
    if (norm === 'db') {
      return { kind: 'db', key: 'db', val: deriveSheetDbExpr(attrs) };
    }
    if (attrs[norm] !== undefined) {
      return { kind: 'attr', key: norm, val: String(attrs[norm]) };
    }
    if (attrs[cleanKey] !== undefined) {
      return { kind: 'attr', key: cleanKey, val: String(attrs[cleanKey]) };
    }
    return null;
  };

  // 切分首段候选表达式与尾随原因
  let repeatPrefix = '';
  let body = s;
  const repM = /^(\d+\s*#\s*)(.+)$/s.exec(body);
  if (repM) {
    repeatPrefix = repM[1].replace(/\s+/g, '');
    body = repM[2].trim();
  }

  // 支持带空格的加减连接，如 `1d3 + db 挥拳` 或 `{手枪} + 2 射击`，但遇到非运算符后的普通文字即切为 reason
  const exprScanner = /^((?:[+-]?\s*(?:\{[^{}\s]{1,24}\}|&[^\s+-]{1,24}|\d*d(?:\d+|f)(?:(?:kh|kl|k)\d+)?|[bp]\d*(?=\s|$|[^\x00-\x7f])|db(?=\s|$|[+-])|d(?=[\s+\-#]|$)|[^\s+-]{1,24}))(?:\s*[+-]\s*(?:\{[^{}\s]{1,24}\}|&[^\s+-]{1,24}|\d*d(?:\d+|f)(?:(?:kh|kl|k)\d+)?|db|\d+|[^\s+-]{1,24}))*)\s*(.*)$/is;
  const m = exprScanner.exec(body);
  if (!m || !m[1]) {
    return { expr: defaultExpr, rawExpr: defaultExpr, reason: s, expanded: false };
  }

  const candidate = m[1].trim();
  const tailReason = String(m[2] || '').trim();

  // 判断 candidate 是否真是骰子/宏表达式（绝不能把纯理由 `.r 侦查` 当成骰子！）
  const hasExplicitDiceOrBrace = /(?:\d*d(?:\d+|f)|\bd(?=[+\-\s]|$)|^[bp]\d*$|[{&]|\bdb\b)/i.test(candidate);
  const singleMacroHit = !hasExplicitDiceOrBrace && !/[+-]/.test(candidate)
    ? (Object.prototype.hasOwnProperty.call(macros, candidate)
      || Object.keys(macros).some((k) => k.toLowerCase() === candidate.toLowerCase()))
    : false;
  const compoundWithDice = !hasExplicitDiceOrBrace && /[+-]/.test(candidate) && /\d/.test(candidate);

  if (!hasExplicitDiceOrBrace && !singleMacroHit && !compoundWithDice) {
    return { expr: defaultExpr, rawExpr: defaultExpr, reason: s, expanded: false };
  }

  let expandedFlag = false;
  const expandRecursive = (exprStr, depth, visited) => {
    if (depth > 4) {
      throw new Error('角色卡宏嵌套层数超过上限（最多 4 层）');
    }
    // 1. 先替换 `{变量}` 与 `&宏名`
    let step = exprStr.replace(/\{([^{}\s]{1,24})\}|&([^\s+-]{1,24})/g, (_full, braceKey, ampKey) => {
      const key = braceKey || ampKey;
      const found = lookupToken(key, visited);
      if (!found) {
        throw new Error(`人物卡中未找到变量或宏「${key}」（可用 .st &${key}=1d6 或 .st ${key}50 录入）`);
      }
      expandedFlag = true;
      const nextVisited = new Set(visited);
      nextVisited.add(key.toLowerCase());
      return expandRecursive(found.val, depth + 1, nextVisited);
    });

    // 2. 替换裸项（如 `db` 或已注册的武器宏名，保留合法骰子项如 `1d6`, `4df`, `2d20kh1`, `b1`, 纯数字）
    const compact = step.replace(/\s+/g, '');
    if (/^[bp]\d*$/i.test(compact) || /^d$/i.test(compact)) return compact;

    const signed = /^[+-]/.test(compact) ? compact : `+${compact}`;
    const terms = signed.match(/[+-][^+-]+/g);
    if (!terms || terms.join('') !== signed) return compact;

    const rebuilt = terms.map((term) => {
      const sign = term[0];
      const atom = term.slice(1);
      if (/^\d+$/.test(atom) || /^\d*d(?:\d+|f)(?:(?:kh|kl|k)\d+)?$/i.test(atom)) {
        return `${sign}${atom}`;
      }
      const found = lookupToken(atom, visited);
      if (!found) return `${sign}${atom}`;
      expandedFlag = true;
      const nextVisited = new Set(visited);
      nextVisited.add(atom.toLowerCase());
      const sub = expandRecursive(found.val, depth + 1, nextVisited).replace(/\s+/g, '');
      // 处理符号合并（如 `+` 遇 `-2` -> `-2`；`-` 遇 `-2` -> `+2`；`+` 遇 `+1d4` -> `+1d4`）
      const subSigned = /^[+-]/.test(sub) ? sub : `+${sub}`;
      if (sign === '+') return subSigned;
      return subSigned.replace(/[+-]/g, (ch) => (ch === '+' ? '-' : '+'));
    }).join('');

    return rebuilt.replace(/^\+/, '') || '0';
  };

  const finalBody = expandRecursive(candidate, 0, new Set());
  return {
    expr: `${repeatPrefix}${finalBody}`,
    rawExpr: `${repeatPrefix}${candidate.replace(/\s+/g, '')}`,
    reason: tailReason,
    expanded: expandedFlag,
  };
}

// ── 3. D&D 5e 战斗资源（.buff / .ss / .cast / .longrest / .shortrest） ──────

function renderSlotPips(cur, max) {
  const c = Math.max(0, Math.min(20, Number(cur) || 0));
  const m = Math.max(c, Math.min(20, Number(max) || 0));
  if (m <= 9) {
    return `${'●'.repeat(c)}${'○'.repeat(m - c)} (${c}/${m})`;
  }
  return `${c}/${m}`;
}

export function formatSpellSlotsSummary(slots = {}) {
  const entries = Object.entries(slots || {})
    .filter(([lvl, rec]) => Number(lvl) >= 1 && Number(lvl) <= 9 && rec && Number(rec.max) > 0)
    .sort((a, b) => Number(a[0]) - Number(b[0]));
  if (!entries.length) return '';
  return entries.map(([lvl, rec]) => `${lvl}环:${renderSlotPips(rec.cur, rec.max)}`).join('  ');
}

export function handleBuffCommand({ rest = '', sessionKey = '', effUid = '', effWho = '', proxyTag = '', store, normalizeAttrName }) {
  const s = String(rest || '').trim();
  const sheet = store?.getSheet?.(sessionKey, effUid);
  const curThp = Number(sheet?.attrs?.thp || 0);
  const curBuffs = sheet?.buffs || {};

  if (!s || /^(?:show|list)$/i.test(s)) {
    const buffPairs = Object.entries(curBuffs).map(([k, v]) => `${k}${v >= 0 ? `+${v}` : v}`);
    if (!curThp && !buffPairs.length) {
      return {
        handled: true,
        publicReply: `✨ ${effWho} 当前无生效中的 BUFF 或临时生命（用法：\`.buff hp+10\` 添加临时生命护盾，\`.buff 侦查+10\` 添加临时检定修正，\`.buff clr\` 清空）。`,
        critEvent: null,
      };
    }
    const parts = [];
    if (curThp > 0) parts.push(`🛡️临时生命(THP): ${curThp}`);
    if (buffPairs.length) parts.push(`检定修正: ${buffPairs.join(' ')}`);
    return {
      handled: true,
      publicReply: `✨ ${effWho} 当前生效 BUFF：${parts.join(' ｜ ')}`,
      critEvent: null,
    };
  }

  if (/^(?:clr|clear|off|reset)$/i.test(s)) {
    store?.clearBuffs?.(sessionKey, effUid);
    if (curThp > 0) store?.deleteAttr?.(sessionKey, effUid, 'thp');
    return {
      handled: true,
      publicReply: `✨ 已清空 ${proxyTag}${effWho} 的全部临时生命护盾与临时检定 BUFF。`,
      critEvent: null,
    };
  }

  const delM = /^(?:del|rm)\s+(.+)$/i.exec(s);
  if (delM) {
    const key = normalizeAttrName(delM[1].trim());
    if (key === 'hp' || key === 'thp' || delM[1].includes('临时生命')) {
      store?.deleteAttr?.(sessionKey, effUid, 'thp');
      return { handled: true, publicReply: `✨ 已移除 ${effWho} 的临时生命护盾。`, critEvent: null };
    }
    store?.removeBuff?.(sessionKey, effUid, key);
    return { handled: true, publicReply: `✨ 已移除 ${effWho} 的「${key}」临时检定 BUFF。`, critEvent: null };
  }

  // 解析 `hp+10`, `thp10`, `临时生命10`, `侦查+15`, `运动-2`
  const ops = [...s.matchAll(/([^\d\s+=:-]+)\s*([+=:-]?)\s*([+-]?\d+)/g)];
  if (!ops.length) {
    return {
      handled: true,
      publicReply: '⚠️ 用法：`.buff hp+10`（添加临时生命护盾，扣血时优先抵消；`.st hp-6 --over` 可穿透护盾）或 `.buff 运动+2` / `.buff clr`',
      critEvent: null,
    };
  }

  const notes = [];
  for (const m of ops) {
    const rawKey = m[1].trim();
    const op = m[2];
    const num = Number(m[3]);
    const signedVal = op === '-' ? -Math.abs(num) : num;
    const norm = normalizeAttrName(rawKey);
    if (norm === 'hp' || rawKey.toLowerCase() === 'thp' || rawKey === '临时生命' || rawKey === '护盾') {
      const nextThp = Math.max(0, (op === '=' || op === ':' || rawKey.toLowerCase() === 'thp') ? Math.abs(num) : Math.max(curThp, 0) + signedVal);
      if (nextThp === 0) store?.deleteAttr?.(sessionKey, effUid, 'thp');
      else store?.setAttrs?.(sessionKey, effUid, { thp: nextThp }, { name: effWho });
      notes.push(`🛡️临时生命 → ${nextThp}`);
    } else {
      store?.setBuff?.(sessionKey, effUid, norm, signedVal);
      notes.push(`${norm} ${signedVal >= 0 ? `+${signedVal}` : signedVal}`);
    }
  }

  return {
    handled: true,
    publicReply: `✨ ${proxyTag}${effWho} BUFF 更新：${notes.join('，')}（\`.st hp-X\` 将优先抵扣临时生命）`,
    critEvent: null,
  };
}

export function handleSpellSlotsCommand({ cmd, rest = '', sessionKey = '', effUid = '', effWho = '', proxyTag = '', store }) {
  const s = String(rest || '').trim();
  const slots = store?.getSpellSlots?.(sessionKey, effUid) || {};

  if (cmd === 'cast') {
    const m = /^([1-9])(?:环)?(?:\s+(.*))?$/.exec(s);
    if (!m) {
      return {
        handled: true,
        publicReply: '⚠️ 用法：`.cast <1~9环> [法术名]`（或 `.施法 3 火球术`），将自动扣减对应环阶法术位！',
        critEvent: null,
      };
    }
    const lvl = m[1];
    const spellName = String(m[2] || '').trim();
    const rec = slots[lvl];
    if (!rec || Number(rec.max) <= 0) {
      return {
        handled: true,
        publicReply: `⚠️ ${effWho} 尚未配置 ${lvl} 环法术位（请先用 \`.ss ${lvl}=4\` 或 \`.法术位 1=4 2=3 3=2\` 录入）！`,
        critEvent: null,
      };
    }
    if (Number(rec.cur) <= 0) {
      return {
        handled: true,
        publicReply: `⚠️ ${effWho} 的 ${lvl} 环法术位已耗尽 ${renderSlotPips(0, rec.max)}！（完成 \`.长休\` 可全部恢复）`,
        critEvent: null,
      };
    }
    const nextCur = rec.cur - 1;
    store?.setSpellSlotLevel?.(sessionKey, effUid, lvl, nextCur, rec.max);
    return {
      handled: true,
      publicReply: `🪄 ${proxyTag}${effWho} 施展 ${lvl} 环法术${spellName ? `【${spellName}】` : ''}！剩余 ${lvl} 环法术位：${renderSlotPips(nextCur, rec.max)}`,
      critEvent: null,
    };
  }

  // .ss / .法术位
  if (!s || /^(?:show|list)$/i.test(s)) {
    const summary = formatSpellSlotsSummary(slots);
    if (!summary) {
      return {
        handled: true,
        publicReply: `🪄 ${effWho} 尚未录入法术位（用法：\`.ss 1=4 2=3 3=2\` 录入各环上限，\`.cast 3 火球术\` 消耗，\`.长休\` 一键回满）。`,
        critEvent: null,
      };
    }
    return {
      handled: true,
      publicReply: `🪄 ${effWho} 当前法术位：\n${summary}`,
      critEvent: null,
    };
  }

  if (/^(?:clr|clear)$/i.test(s)) {
    store?.clearSpellSlots?.(sessionKey, effUid);
    return { handled: true, publicReply: `🪄 已清空 ${effWho} 的法术位配置。`, critEvent: null };
  }

  if (/^(?:full|restore|reset|恢复)$/i.test(s)) {
    const restored = store?.restoreAllSpellSlots?.(sessionKey, effUid) || {};
    return {
      handled: true,
      publicReply: `🪄 已恢复 ${effWho} 的全部法术位：\n${formatSpellSlotsSummary(restored) || '（尚未设置法术位）'}`,
      critEvent: null,
    };
  }

  // 支持 `1=4 2=3 3=2/3`、`1环4 2环3`、`3-1`、`2+1`
  let matched = 0;
  for (const tok of s.split(/[\s,，]+/).filter(Boolean)) {
    const setM = /^([1-9])(?:环)?[:=](\d{1,2})(?:\/(\d{1,2}))?$/.exec(tok) || /^([1-9])环(\d{1,2})$/.exec(tok);
    if (setM) {
      const lvl = setM[1];
      const v1 = Number(setM[2]);
      const v2 = setM[3] !== undefined ? Number(setM[3]) : v1;
      store?.setSpellSlotLevel?.(sessionKey, effUid, lvl, Math.min(v1, v2), v2);
      matched += 1;
      continue;
    }
    const deltaM = /^([1-9])(?:环)?([+-]\d{1,2})$/.exec(tok);
    if (deltaM) {
      const lvl = deltaM[1];
      const delta = Number(deltaM[2]);
      const curRec = store?.getSpellSlots?.(sessionKey, effUid)?.[lvl];
      if (curRec) {
        const nextCur = Math.max(0, Math.min(curRec.max, curRec.cur + delta));
        store?.setSpellSlotLevel?.(sessionKey, effUid, lvl, nextCur, curRec.max);
        matched += 1;
      }
    }
  }

  if (!matched) {
    return {
      handled: true,
      publicReply: '⚠️ 未识别到法术位格式，示例：`.ss 1=4 2=3 3=2`（设置上限）、`.ss 1-1`（扣减）或 `.cast 1 护盾术`',
      critEvent: null,
    };
  }

  const updatedSummary = formatSpellSlotsSummary(store?.getSpellSlots?.(sessionKey, effUid));
  return {
    handled: true,
    publicReply: `🪄 ${proxyTag}${effWho} 法术位已更新：\n${updatedSummary}`,
    critEvent: null,
  };
}

export function handleRestCommand({
  cmd,
  rest = '',
  sessionKey = '',
  effUid = '',
  effWho = '',
  proxyTag = '',
  store,
  rollDiceExpression,
}) {
  const sheet = store?.getSheet?.(sessionKey, effUid);
  const attrs = sheet?.attrs || {};

  if (cmd === 'shortrest') {
    const expr = String(rest || '').trim();
    if (!expr) {
      return {
        handled: true,
        publicReply: `⛺ ${proxyTag}${effWho} 进行了短休（如需投生命骰回血，可发 \`.短休 1d8+2\` 自动计入 HP 上限并刷新名片）。`,
        critEvent: null,
      };
    }
    try {
      const rolled = rollDiceExpression(expr);
      const heal = Math.max(0, Number(rolled.total) || 0);
      const curHp = Number(attrs.hp ?? 0);
      const maxHp = Number(attrs.maxhp);
      const nextHp = Number.isFinite(maxHp) && maxHp > 0 ? Math.min(maxHp, curHp + heal) : curHp + heal;
      store?.setAttrs?.(sessionKey, effUid, { hp: nextHp }, { name: effWho });
      const groupCardUpdate = store?.buildGroupCardUpdate?.(sessionKey, effUid, effWho);
      return {
        handled: true,
        publicReply: `⛺ ${proxyTag}${effWho} 短休消耗生命骰 (${expr} = ${rolled.results?.[0]?.detail || heal}) → 恢复 ${nextHp - curHp} 点生命，HP：${curHp} → ${nextHp}${Number.isFinite(maxHp) && maxHp > 0 ? `/${maxHp}` : ''}`,
        critEvent: null,
        groupCardUpdate,
      };
    } catch (err) {
      return { handled: true, publicReply: `⚠️ 短休生命骰表达式有误：${err?.message ?? err}`, critEvent: null };
    }
  }

  // .longrest / .长休
  const changes = [];
  if (attrs.maxhp !== undefined && Number(attrs.maxhp) > 0) {
    const prevHp = Number(attrs.hp ?? 0);
    const maxHp = Number(attrs.maxhp);
    store?.setAttrs?.(sessionKey, effUid, { hp: maxHp }, { name: effWho });
    changes.push(`HP ${prevHp} → ${maxHp}/${maxHp}`);
  }
  if (Number(attrs.thp) > 0) {
    store?.deleteAttr?.(sessionKey, effUid, 'thp');
    changes.push('临时生命清零');
  }
  if (attrs.ds_succ !== undefined || attrs.ds_fail !== undefined) {
    store?.deleteAttr?.(sessionKey, effUid, 'ds_succ');
    store?.deleteAttr?.(sessionKey, effUid, 'ds_fail');
    changes.push('死亡豁免清零');
  }
  const prevBuffs = sheet?.buffs && Object.keys(sheet.buffs).length;
  if (prevBuffs) {
    store?.clearBuffs?.(sessionKey, effUid);
    changes.push('临时BUFF已散去');
  }
  const restoredSlots = store?.restoreAllSpellSlots?.(sessionKey, effUid) || {};
  const slotSummary = formatSpellSlotsSummary(restoredSlots);
  if (slotSummary) {
    changes.push(`法术位全部恢复 [${slotSummary}]`);
  }
  const groupCardUpdate = store?.buildGroupCardUpdate?.(sessionKey, effUid, effWho);
  return {
    handled: true,
    publicReply: `🌙 ${proxyTag}${effWho} 完成了一次长休！${changes.length ? `\n• ${changes.join('\n• ')}` : '精神焕发，整装待发！'}`,
    critEvent: null,
    groupCardUpdate,
  };
}

// ── 4. 0-Token 本地口癖文案预设（SealDice 自定义文案零延迟零 Token 风格化） ──

export const TRPG_COPY_PRESETS = Object.freeze(['standard', 'neko', 'keeper']);

const COPY_TEMPLATES = Object.freeze({
  standard: {
    label: '海豹标准（简洁清爽）',
    tails: {},
  },
  neko: {
    label: '双子星猫（傲娇猫娘骰姬）',
    tails: {
      crit_success: ' 🐾「喵呜！天选出目，猫猫给你盖个金闪闪的大成功爪印～」',
      extreme: ' ✨「好耶，眼神超犀利喵！」',
      hard: ' 🐾「稳稳拿下困难检定喵～」',
      regular: ' ♪「过啦过啦，常规操作喵。」',
      fail: ' 💦「唔…差一点点，要不要考虑孤注一掷或者燃点幸运喵？」',
      fumble: ' 💥「呜哇——骰子滚到沙发底下去了喵！自求多福吧调查员…」',
      bot_on: '「本喵带着骰子袋坐好啦，随时开团喵！」',
      bot_off: '「那猫猫先把骰子收起来打个盹喵～」',
      jrrp_high: '「今天摸猫必出大成功喵！」',
      jrrp_low: '「今天出门小心脚下触手喵…」',
    },
  },
  keeper: {
    label: '诡秘守密人（克苏鲁低语）',
    tails: {
      crit_success: ' 🕯️「群星的轨迹在此刻眷顾了凡人的微光。」',
      extreme: ' 🕯️「你在迷雾深处瞥见了常人难以企及的真相。」',
      hard: ' 🕯️「紧绷的神经助你涉险过关。」',
      regular: ' 🕯️「命运的天平暂未倾斜。」',
      fail: ' 🌑「黑暗中似乎有什么东西嘲弄了你的徒劳。」',
      fumble: ' 🐙「深渊的注视已悄然落向你的肩头……代价即将揭晓。」',
      bot_on: '「古旧的黄铜骰盅已置于桌面，帷幕缓缓拉开。」',
      bot_off: '「烛火暂熄，低语隐入帷幕之后。」',
      jrrp_high: '「旧日印记今日格外温暖。」',
      jrrp_low: '「今夜不宜直视深海与古籍……」',
    },
  },
});

export function decorateTrpgReplyWithCopy(replyText, slotKey, {
  preset = 'standard',
  customCopy = null,
} = {}) {
  const base = String(replyText || '');
  if (!base || !slotKey) return base;
  const customLine = customCopy && typeof customCopy === 'object' && typeof customCopy[slotKey] === 'string'
    ? customCopy[slotKey].trim()
    : '';
  if (customLine) {
    return `${base} ${customLine}`;
  }
  const p = COPY_TEMPLATES[preset] ? preset : 'standard';
  const tail = COPY_TEMPLATES[p]?.tails?.[slotKey] || '';
  return tail ? `${base}${tail}` : base;
}

export function getCopyPresetMeta(preset = 'standard') {
  const p = COPY_TEMPLATES[preset] ? preset : 'standard';
  return { id: p, label: COPY_TEMPLATES[p].label };
}
