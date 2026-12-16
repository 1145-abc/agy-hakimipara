/**
 * TRPG 跑团人物卡、武器宏、法术位、BUFF、跨群 .pc 卡、.sn 名片、小队、多骰避让与持久化存储模块
 * (src/trpg/store-and-sheets.js)
 */
import fs from 'node:fs';
import path from 'node:path';
import { createTrpgDeckManager } from '../trpg-deck.js';
import { createTrpgLogManager } from '../trpg-log.js';
import { createTrpgHelpDocManager } from '../trpg-helpdoc.js';
import {
  TRPG_COPY_PRESETS,
  extractStMacros,
} from '../trpg-dice-pools-and-copy.js';
import { createTabletopGameManager } from '../tabletop-games.js';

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
  ['运动', '运动'], ['体操', '体操'], ['特技', '体操'], ['隐匿', '隐匿'],
  ['奥秘', '奥秘'], ['调查', '调查'], ['自然', '自然'], ['宗教', '宗教'],
  ['驯兽', '驯兽'], ['洞悉', '洞悉'], ['医药', '医药'], ['察觉', '察觉'],
  ['求生', '求生'], ['欺瞒', '欺瞒'], ['威吓', '威吓'], ['表演', '表演'], ['游说', '游说'],
]);

export function normalizeAttrName(rawName = '') {
  const s = String(rawName || '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  return ATTR_ALIASES.get(low) || ATTR_ALIASES.get(s) || s.slice(0, 24);
}

export function extractQqGroupIdFromSessionKey(sessionKey = '') {
  const m = /^(?:qq:)?group:(\d{4,20})$/i.exec(String(sessionKey || '').trim());
  return m ? m[1] : '';
}

export function cleanCardName(raw = '') {
  return String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 32);
}

function expandSlashMaxVitals(body = '') {
  return String(body || '')
    .replace(/(hp|生命值?|体力)\s*[:=]?\s*(\d+)\s*\/\s*(\d+)/gi, 'hp=$2 maxhp=$3')
    .replace(/(san|理智值?)\s*[:=]?\s*(\d+)\s*\/\s*(\d+)/gi, 'san=$2 maxsan=$3')
    .replace(/(mp|魔法值?|魔力)\s*[:=]?\s*(\d+)\s*\/\s*(\d+)/gi, 'mp=$2 maxmp=$3');
}

export function parseStAssignments(rawBody) {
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
export function createTrpgStoreWithDeps(stateDir, { rollDiceExpression }) {
  const file = path.join(stateDir, 'trpg-state.json');
  let data = {
    sheets: {},
    initiatives: {},
    initiativeCursors: {},
    roomRules: {},
    copyPresets: {},
    pcCards: {},
    pcBindings: {},
    snModes: {},
    botMutedSessions: {},
    teams: {},
    botLists: {},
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

  // Bug 4b 优化：紧凑 JSON 原子落盘，削减约 55% 热路径序列化与写盘字节量，同时保留崩溃一致性
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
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
