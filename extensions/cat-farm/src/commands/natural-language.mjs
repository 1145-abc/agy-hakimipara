/**
 * QQ 主人私聊自然语言指令解析器 (src/commands/natural-language.mjs)
 *
 * 允许主人不用输入 `/` 斜杠命令，直接用自然语言指挥猫猫拍照、巡园、浇水、收菜、看商店与直购（0 Token）。
 * 闲聊式提问或需推荐/多件代购的请求返回 null，交还给大模型角色卡自然回应（并在回复后通过 onAfterReply 落地购买）。
 */
import { CROPS, FACILITIES, POTS } from '../constants.mjs';
import { parseZhOrNumCount } from '../engine/actions.mjs';

function extractCoordToken(text) {
  const cn = /(\d+\s*行\s*\d+\s*列)/.exec(text);
  if (cn) return cn[1].replace(/\s+/g, '');
  const xy = /\b([1-5]\s*[,，]\s*[1-4])\b/.exec(text);
  if (xy) return xy[1].replace(/[，\s]+/g, ',');
  return '';
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSortedAliasEntries(table) {
  const entries = [];
  for (const item of Object.values(table)) {
    const names = new Set([item.name, item.id, ...(Array.isArray(item.aliases) ? item.aliases : [])]);
    for (const rawAlias of names) {
      const alias = String(rawAlias || '').trim();
      if (!alias) continue;
      entries.push({ alias, lower: alias.toLowerCase(), item });
    }
  }
  entries.sort((a, b) => b.alias.length - a.alias.length);
  return entries;
}

const CROP_ALIASES = buildSortedAliasEntries(CROPS);
const POT_ALIASES = buildSortedAliasEntries(POTS);
const FACILITY_ALIASES = buildSortedAliasEntries(FACILITIES);

const FARM_SHOP_ANCHOR_RE = /(?:农场|菜园|花园|菜地|田地|农田|小菜园|货摊|商店|猫币)/;
const EXCLUSIVE_POT_RE = new RegExp(`(?:${POT_ALIASES.filter((e) => e.alias.length >= 2).map((e) => escapeRegExp(e.alias)).join('|')})`, 'i');
const EXCLUSIVE_FACILITY_RE = new RegExp(`(?:${FACILITY_ALIASES.filter((e) => e.alias.length >= 2).map((e) => escapeRegExp(e.alias)).join('|')})`, 'i');
const SEED_WORD_RE = /(?:种子包?|种包)/;
const SHOP_EXCLUDE_DIALOG_RE = /(?:觉得|推荐|建议|挑|选|合适|划算|好不好|哪个|哪种|还是|或者|要不要|能不能|值不值|如果|要是|够不够|吗|呢|\?|？|和|以及|顺便再买|再来一)/;

function findBestAliasInText(text, entries) {
  const lowerText = text.toLowerCase();
  for (const entry of entries) {
    if (/^[a-z0-9_]+$/i.test(entry.lower)) {
      const re = new RegExp(`\\b${escapeRegExp(entry.lower)}\\b`, 'i');
      if (re.test(text)) return entry;
    } else if (lowerText.includes(entry.lower)) {
      return entry;
    }
  }
  return null;
}

function extractCountNearAlias(text, alias) {
  const escaped = escapeRegExp(alias);
  const beforeRe = new RegExp(`([1-9]|10|[一二两俩三四五六七八九十])\\s*(?:包|份|个|只|袋|颗|棵)?\\s*(?:的)?\\s*${escaped}`, 'i');
  const m1 = beforeRe.exec(text);
  if (m1) return parseZhOrNumCount(m1[1], 1);
  const afterRe = new RegExp(`${escaped}(?:\\s*(?:加速)?(?:种子包?|种包))?\\s*(?:[×xX*]\\s*)?([1-9]|10|[一二两俩三四五六七八九十])\\s*(?:包|份|个|只|袋|颗|棵)?`, 'i');
  const m2 = afterRe.exec(text);
  if (m2) return parseZhOrNumCount(m2[1], 1);
  return 1;
}

export function parseNaturalFarmCommand(rawText = '', farmName = '') {
  const text = String(rawText || '').trim();
  if (!text || text.startsWith('/') || text.length > 80) return null;

  const cleanFarmName = String(farmName || '').trim();
  const hasFarmName = cleanFarmName.length >= 2 && new RegExp(escapeRegExp(cleanFarmName)).test(text);
  const hasAnchor = /(?:农场|菜园|花园|菜地|果篮|田地|作物|农田|小菜园)/.test(text) || hasFarmName;
  const hasCatnipFeed = /(?:喂|给.*喂|来一束|赏).*猫薄荷|喂薄荷/.test(text);
  const hasShopTrigger = FARM_SHOP_ANCHOR_RE.test(text)
    || SEED_WORD_RE.test(text)
    || EXCLUSIVE_POT_RE.test(text)
    || EXCLUSIVE_FACILITY_RE.test(text);

  if (!hasAnchor && !hasCatnipFeed && !hasShopTrigger) return null;

  // 喂薄荷
  if (hasCatnipFeed) {
    return { type: 'command', args: '喂薄荷' };
  }

  // 排除纯闲聊评价类问句（留给猫猫角色卡回答）
  if (/(?:觉得|喜欢|好看吗|怎么样|怎么看待|名字好听|聊聊|说说)/.test(text) && !/(?:拍|照|看一圈|巡|浇|水|收|肥|卖|日志|记录)/.test(text)) {
    return null;
  }

  // 0. 商店查看与单件直购（先排除推荐/选择/条件/疑问/多件连买，交由基米回复后代购）
  if (!SHOP_EXCLUDE_DIALOG_RE.test(text)) {
    const isExplicitShopView = /(?:(?:看|查|逛|打开|浏览|进)(?:一下|看)?.*(?:商店|货摊|货架)|^(?:农场|菜园|花园|猫猫)?(?:商店|货摊|货架)$)/.test(text)
      && (FARM_SHOP_ANCHOR_RE.test(text) || hasFarmName);
    if (isExplicitShopView && !/(?:买|购|下单|建)/.test(text)) {
      return { type: 'command', args: '商店' };
    }

    if (/(?:买|购入|购买|采购|建个?|建造)/.test(text)) {
      const coordForBuy = extractCoordToken(text);
      const potHit = findBestAliasInText(text, POT_ALIASES);
      if (potHit) {
        const count = extractCountNearAlias(text, potHit.alias);
        return { type: 'command', args: count > 1 ? `买盆 ${potHit.item.name} ${count}` : `买盆 ${potHit.item.name}` };
      }

      const facHit = findBestAliasInText(text, FACILITY_ALIASES);
      if (facHit) {
        return {
          type: 'command',
          args: coordForBuy ? `设施 建 ${facHit.item.name} ${coordForBuy}` : `设施 建 ${facHit.item.name}`,
        };
      }

      const cropHit = findBestAliasInText(text, CROP_ALIASES);
      if (cropHit && (FARM_SHOP_ANCHOR_RE.test(text) || hasFarmName || SEED_WORD_RE.test(text))) {
        const count = extractCountNearAlias(text, cropHit.alias);
        return { type: 'command', args: count > 1 ? `买种 ${cropHit.item.name} ${count}` : `买种 ${cropHit.item.name}` };
      }
    }
  }

  if (!hasAnchor) return null;

  // 1. 拍照 / 看照片
  if (/(?:拍.*(?:照|图)|发.*(?:照|图)|看看.*(?:照片|实拍)|来张.*(?:照|图))/.test(text)
    || /(?:农场|菜园|花园).*(?:照片|实拍|截图|海报)/.test(text)) {
    return { type: 'command', args: '拍照' };
  }

  // 2. 巡一圈 / 检查作物
  if (/(?:去?看一圈|巡一圈|巡一下|巡园|逛一圈|去看看.*(?:作物|菜)|检查一下.*(?:作物|农场|菜园|花园)|照看一下.*(?:农场|菜园|花园))/.test(text)) {
    const doCare = /(?:顺便|顺手|帮我)?(?:浇水|补水|收菜|收获|照料|打理|堆肥)/.test(text);
    return { type: 'patrol_inspect', doCare };
  }

  const coord = extractCoordToken(text);

  // 3. 浇水 / 补水
  if (/(?:浇点?水|浇一下水|浇下水|补点?水|补下水|给.*浇水)/.test(text)) {
    return { type: 'command', args: coord ? `水 ${coord}` : '水' };
  }

  // 4. 收获 / 收菜
  if (/(?:收菜|收一下菜|去收获|帮我收|把.*(?:菜|果子|成熟|熟了|作物).*收|收获)/.test(text)) {
    return { type: 'command', args: coord ? `收 ${coord}` : '收' };
  }

  // 4.5 播种 / 种菜
  if (/(?:种|播种|种植|栽)/.test(text)) {
    const coordForPlant = extractCoordToken(text);
    const cropHit = findBestAliasInText(text, CROP_ALIASES);
    if (cropHit) {
      return {
        type: 'command',
        args: coordForPlant ? `种 ${cropHit.item.name} ${coordForPlant}` : `种 ${cropHit.item.name}`,
      };
    }
  }

  // 5. 施肥（需指定坐标）
  if (/(?:施肥|施一下肥|施点肥)/.test(text) && coord) {
    return { type: 'command', args: `施肥 ${coord}` };
  }

  // 6. 卖果篮
  if (/(?:卖掉?果篮|把果篮卖|果篮全部?卖|清空果篮卖)/.test(text)) {
    return { type: 'command', args: '卖 果篮' };
  }

  // 7. 查共同日志
  if (/(?:看|查|翻|读).*(?:日志|记录|日记)/.test(text)) {
    return { type: 'command', args: '日志' };
  }

  return null;
}

const PLACEHOLDER_TOKEN_RE = /^(?:作物|花盆|设施名?|数量|坐标|名称|物品|编号|编号1|编号2|内容)$/;
const TUTORIAL_PREFIX_RE = /(?:例如|示例|格式|发送|输入|用法|标签)/;

function isPlaceholderOrTutorial(rawBody, linePrefix = '') {
  if (!rawBody || /[<>[\]【】]/.test(rawBody)) return true;
  if (TUTORIAL_PREFIX_RE.test(linePrefix)) return true;
  const parts = rawBody.split(/[\s,，]+/).filter(Boolean);
  return parts.some((p) => PLACEHOLDER_TOKEN_RE.test(p.replace(/[[\]<>]/g, '')));
}

function parseBuyLikeArgs(tokens, kind) {
  if (tokens.length === 0) return null;
  let count = 1;
  let coord = '';
  const itemParts = [];
  for (const tok of tokens) {
    const c = extractCoordToken(tok);
    if (c && itemParts.length > 0 && !coord) {
      coord = c;
      continue;
    }
    if (/^([1-9]|10|[一二两俩三四五六七八九十])\s*(?:包|份|个|只|袋|颗|棵)?$/.test(tok)) {
      count = parseZhOrNumCount(tok, count);
      continue;
    }
    itemParts.push(tok);
  }

  let item = itemParts.join(' ').trim();
  const leadNum = /^([1-9]|10|[一二两俩三四五六七八九十])\s*(?:包|份|个|只|袋|颗|棵)?\s*(.+)$/.exec(item);
  if (leadNum) {
    count = parseZhOrNumCount(leadNum[1], count);
    item = leadNum[2].trim();
  }
  const trailNum = /^(.+?)\s*[×xX*]\s*([1-9]|10)$/.exec(item);
  if (trailNum) {
    item = trailNum[1].trim();
    count = parseZhOrNumCount(trailNum[2], count);
  }

  if (!item) return null;
  return { kind, item, count, coord };
}

function extractTargetCoordOrAll(tokens) {
  for (const tok of tokens) {
    if (tok === '全部' || tok === '全' || tok.toLowerCase() === 'all') return '全部';
    const c = extractCoordToken(tok);
    if (c) return c;
  }
  return '';
}

function parseDirectiveBody(body, { defaultToBuy = false } = {}) {
  const tokens = String(body || '').trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const head = tokens[0].toLowerCase();
  const rest = tokens.slice(1);

  if (['拍照', '照相', '拍张照', 'photo', '状态', 'status', '看园'].includes(head)) {
    return { kind: 'photo' };
  }

  if (['种', '播', '播种', '种植', 'plant'].includes(head)) {
    if (rest.length === 0) return null;
    let coord = '';
    const itemParts = [];
    for (const tok of rest) {
      const c = extractCoordToken(tok);
      if (c && !coord) {
        coord = c;
      } else {
        itemParts.push(tok);
      }
    }
    const item = itemParts.join(' ').trim().replace(/(?:的)?(?:加速)?(?:种子包?|种包)$/, '').trim();
    if (!item) return null;
    return { kind: 'plant', item, coord };
  }

  if (['浇水', '水', '补水', 'water'].includes(head)) {
    return { kind: 'water', target: extractTargetCoordOrAll(rest) };
  }

  if (['收获', '收', '收菜', 'harvest'].includes(head)) {
    return { kind: 'harvest', target: extractTargetCoordOrAll(rest) };
  }

  if (['施肥', 'fertilize'].includes(head)) {
    let coord = '';
    let count = 1;
    for (const tok of rest) {
      const c = extractCoordToken(tok);
      if (c && !coord) coord = c;
      else if (/^\d+$/.test(tok) || /^[一二两俩三四五六七八九十]/.test(tok)) {
        count = parseZhOrNumCount(tok, 1);
      }
    }
    if (!coord) return null;
    return { kind: 'fertilize', coord, count };
  }

  if (['堆肥', 'compost'].includes(head)) {
    const target = rest[0] ? (extractCoordToken(rest[0]) || rest[0]) : '落叶';
    return { kind: 'compost', target };
  }

  if (['排水', '排', 'drain'].includes(head)) {
    let coord = '';
    let count = 20;
    for (const tok of rest) {
      const c = extractCoordToken(tok);
      if (c && !coord) coord = c;
      else if (/^\d+$/.test(tok)) count = Number(tok);
    }
    if (!coord) return null;
    return { kind: 'drain', coord, count };
  }

  if (['移栽', 'transplant'].includes(head)) {
    const coords = rest.map((t) => extractCoordToken(t)).filter(Boolean);
    if (coords.length < 2) return null;
    return { kind: 'transplant', from: coords[0], to: coords[1] };
  }

  if (['铲除', 'remove'].includes(head)) {
    const coord = rest.map((t) => extractCoordToken(t)).find(Boolean) || '';
    if (!coord) return null;
    return { kind: 'remove', coord };
  }

  if (['开垦', '开地', 'unlock'].includes(head)) {
    const coord = rest.map((t) => extractCoordToken(t)).find(Boolean) || '';
    if (!coord) return null;
    return { kind: 'unlock', coord };
  }

  if (['升级', '扩建', 'upgrade'].includes(head)) {
    return { kind: 'upgrade' };
  }

  if (['放盆', 'place_pot'].includes(head)) {
    let coord = '';
    const itemParts = [];
    for (const tok of rest) {
      const c = extractCoordToken(tok);
      if (c && !coord) coord = c;
      else itemParts.push(tok);
    }
    const item = itemParts.join(' ').trim();
    if (!item || !coord) return null;
    return { kind: 'place_pot', item, coord };
  }

  if (['收盆', 'remove_pot'].includes(head)) {
    const coord = rest.map((t) => extractCoordToken(t)).find(Boolean) || '';
    if (!coord) return null;
    return { kind: 'remove_pot', coord };
  }

  if (['卖', '出售', 'sell'].includes(head)) {
    return { kind: 'sell', args: rest.length > 0 ? rest : ['果篮'] };
  }

  if (['喂薄荷', 'feed'].includes(head)) {
    return { kind: 'feed' };
  }

  if (['已读', '标已读', '标记已读', '读日志', '日志已读', 'mark_read', 'read_log'].includes(head)) {
    const seqs = [];
    const wantAll = rest.length === 0
      || rest.some((t) => ['全部', '全', 'all'].includes(t.toLowerCase()));
    if (!wantAll) {
      const seen = new Set();
      for (const tok of rest) {
        const nums = String(tok || '').match(/\d+/g) || [];
        for (const numStr of nums) {
          const n = Number(numStr);
          if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
            seen.add(n);
            seqs.push(n);
          }
        }
      }
    }
    return { kind: 'mark_read', seqs };
  }

  if (['日志', '查日志', '看日志', 'log', 'logs'].includes(head)) {
    const unreadOnly = rest.some((t) => ['未读', 'unread'].includes(t.toLowerCase()));
    const numTok = rest.find((t) => /^\d+$/.test(t));
    const limit = numTok ? Math.max(1, Math.min(20, Number(numTok))) : 10;
    return { kind: 'logs', unreadOnly, limit };
  }

  if (['留言', '记一笔', 'note'].includes(head)) {
    const text = rest.join(' ').trim();
    if (!text) return null;
    return { kind: 'note', text };
  }

  if (['商店', '货摊', '货架', 'shop'].includes(head)) {
    return { kind: 'shop' };
  }

  if (head === '买种' || head === 'buy_seed') {
    return parseBuyLikeArgs(rest, 'buy_seed');
  }

  if (head === '买盆' || head === 'buy_pot') {
    return parseBuyLikeArgs(rest, 'buy_pot');
  }

  if (head === '设施' || head === 'facility') {
    if (rest.length === 0) return null;
    let act = '建';
    let facTokens = rest;
    const subAct = rest[0].toLowerCase();
    if (['建', 'build', '安放', '移', 'move', '开', 'on', '关', 'off'].includes(subAct)) {
      act = subAct === 'build' || subAct === '安放' ? '建'
        : (subAct === 'move' ? '移' : (subAct === 'on' ? '开' : (subAct === 'off' ? '关' : rest[0])));
      facTokens = rest.slice(1);
    }
    let coord = '';
    const itemParts = [];
    for (const tok of facTokens) {
      const c = extractCoordToken(tok);
      if (c && !coord) coord = c;
      else itemParts.push(tok);
    }
    const item = itemParts.join(' ').trim();
    if (!item) return null;
    return { kind: 'facility', act, item, coord };
  }

  if (head === '买' || head === '购买' || head === 'buy') {
    return parseBuyLikeArgs(rest, 'buy');
  }

  if (defaultToBuy) {
    return parseBuyLikeArgs(tokens, 'buy');
  }
  return null;
}

export function parseAiFarmDirectives(messagesOrText) {
  const fullText = Array.isArray(messagesOrText)
    ? messagesOrText.map((x) => String(x ?? '')).join('\n')
    : String(messagesOrText ?? '');
  if (!fullText.trim()) return [];

  const directives = [];
  const tagRe = /[\[【]\s*农场(操作|购买)\s*[:：]\s*([^\]】\r\n]+?)\s*[\]】]/g;

  for (const line of fullText.split(/\r?\n/)) {
    if (directives.length >= 5) break;
    tagRe.lastIndex = 0;
    let m;
    let matchedTagOnLine = false;
    while ((m = tagRe.exec(line)) !== null) {
      matchedTagOnLine = true;
      const tagKind = m[1];
      const body = String(m[2] || '').trim();
      const linePrefix = line.slice(0, m.index);
      if (isPlaceholderOrTutorial(body, linePrefix)) continue;
      const parsed = parseDirectiveBody(body, { defaultToBuy: tagKind === '购买' });
      if (parsed) {
        directives.push({ ...parsed, raw: m[0] });
        if (directives.length >= 5) break;
      }
    }
    if (matchedTagOnLine || directives.length >= 5) continue;

    const slashMatch = /^\s*(?:[-*•]\s*)?(\/(?:农场|farm|种菜)\s+(.+))$/i.exec(line);
    if (slashMatch) {
      const body = String(slashMatch[2] || '').trim();
      if (isPlaceholderOrTutorial(body, '')) continue;
      const parsed = parseDirectiveBody(body, { defaultToBuy: false });
      if (parsed) {
        directives.push({ ...parsed, raw: slashMatch[1].trim() });
      }
    }
  }

  return directives;
}

export function parseAiPurchaseDirectives(messagesOrText) {
  return parseAiFarmDirectives(messagesOrText)
    .filter((d) => ['buy_seed', 'buy_pot', 'facility', 'buy'].includes(d.kind))
    .map((d) => ({
      kind: d.kind,
      item: d.item,
      count: d.count || 1,
      coord: d.coord || '',
      raw: d.raw,
    }));
}
