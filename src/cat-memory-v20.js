/**
 * 猫的记忆 · v20 常驻自我块高价值零热路径机制扩展包 (src/cat-memory-v20.js)
 *
 * 提炼自 astrbot_plugin_self_block (v5.25.23) 的 6 项零热路径 LLM 开销机制：
 * 1. 猫猫自述一致性记忆 (SelfFacts)：0 Token 正则从猫猫自身回复中捕获长期喜好/害怕/习惯/身世，自动识别相反「改口」；
 * 2. 未了约定账本 (Promises)：轻量持久化承诺与近期计划（含中文相对时间解析与完成信号自动核销），为自驱引擎提供硬核锚点；
 * 3. 前瞻检索钩子 (Hooks) + 短句代词上下文补全 + 20 分钟同记忆防重复注入追踪器；
 * 4. 后台 Sleep 提炼确定性防幻觉核验 (groundSleepFact)：拦截原文未出现的编造数字并自动挂载原话 quote；
 * 5. 情绪极性推断与同频召回加成 (1.15x Mood-Congruent Recall)；
 * 6. 零散近期经历 (episodic) 夜间自动归纳升格为长期习惯 (habit, rolled_into 溯源保留)。
 */

import crypto from 'node:crypto';
import { tokenizeMultilingual } from './bm25-search.js';
import { SENSITIVE_RE } from './sensitive.js';

// ─────────────────────────────── 1. 猫猫自述一致性记忆 (SelfFacts)

const SELF_SKIP_SENTENCE_RE = /[?？]|(?:吗|呢|吧|么|嘛)[~～!！。.]*$|如果|要是|假如|假设|万一|假装|开玩笑|骗你的|逗你的|逗你玩|今天|现在|这会儿|这会|刚刚|刚才|正在|待会|等会|一会儿|明天|昨天|上次|作为\s*AI|语言模型|系统提示/i;

const SELF_FACT_PATTERNS = [
  {
    cat: 'like',
    re: /我(?:其实|平时|一直|一向|从小|就|都|真的|真|最|超|超级|特别|很|挺|还挺|巨|贼)*(?:喜欢|爱吃|爱喝|偏爱|钟意|迷上|爱玩|爱看)([^，,。！？!?~～；;\n]{2,18})/,
  },
  {
    cat: 'dislike',
    re: /我(?:其实|平时|一直|一向|从小|就|都|真的|真|最|超|超级|特别|很|挺|巨)*(?:讨厌吃|讨厌喝|不爱吃|不喜欢吃|讨厌|不吃|不喜欢|受不了|烦透了|吃不惯|喝不惯)([^，,。！？!?~～；;\n]{2,18})/,
  },
  {
    cat: 'fear',
    re: /我(?:其实|一直|从小|就|都|真的|真|最|超|超级|特别|很|有点|挺)*(?:害怕|怕|怵|恐惧)([^，,。！？!?~～；;\n]{1,16})/,
  },
  {
    cat: 'origin',
    re: /我(?:其实)?(?:是([^，,。！？!?~～；;\n]{2,10}?)人|老家在([^，,。！？!?~～；;\n]{2,12})|来自([^，,。！？!?~～；;\n]{2,12}))/,
    singleValued: true,
  },
  {
    cat: 'habit',
    re: /我(?:平时|每天|一贯|习惯|一般都?|老是|总爱|每次都会)([^，,。！？!?~～；;\n]{3,20})/,
  },
  {
    cat: 'past',
    re: /我(?:以前|小时候|从前|早些年)曾?经?([^，,。！？!?~～；;\n]{3,22})/,
  },
];

const SELF_BAD_OBJECT_RE = /^(?:你|您|他|她|它|主人|大家|群友|谁|什么|啥|哪|这个|那个|这样|那样|自己|本喵|本猫)/;
const SELF_OPPOSITE_CAT = Object.freeze({
  like: 'dislike',
  dislike: 'like',
});

const ASK_CAT_SELF_RE = /你(?:平时|一般|最|到底)?(?:喜欢|爱吃|爱喝|爱玩|爱看|讨厌|不吃|不喜欢|怕|害怕|习惯)(?:什么|啥|哪|吗|不)?|你是哪里人|你老家在哪|你来自哪|你以前|你小时候/;

function cleanSelfObject(raw = '') {
  return String(raw ?? '')
    .replace(/^[的了着过在去把]+/, '')
    .replace(/[的了呀啦呢哦嘛哇喵~～!！。.、，,\s]+$/g, '')
    .trim();
}

export function normalizeSelfSubjectKey(cat, val) {
  if (cat === 'origin') return 'origin:single';
  const cleaned = cleanSelfObject(val)
    .replace(/^(?:吃|喝|玩|看|听|买|用)\s*/, '')
    .toLowerCase();
  return cleaned.slice(0, 24);
}

/**
 * 0-Token 从猫猫发出的回复中提取自身长期设定陈述（排除疑问、假设、瞬时状态及人设卡已有内容）。
 */
export function extractSelfFactsFromReply(replyText = '', { roleText = '' } = {}) {
  const raw = String(replyText ?? '').trim();
  if (!raw || raw.length < 4 || SENSITIVE_RE.test(raw)) return [];
  const roleNorm = String(roleText ?? '').toLowerCase();
  const sentences = raw.split(/[。！？!?~～；;\n]+/);
  const out = [];
  const seenKey = new Set();

  for (const sent of sentences) {
    const clauses = sent.split(/[，,]+/);
    for (const clause of clauses) {
      const s = clause.trim();
      if (!s || s.length < 4 || s.length > 48) continue;
      if (SELF_SKIP_SENTENCE_RE.test(s)) continue;
      for (const spec of SELF_FACT_PATTERNS) {
        const m = spec.re.exec(s);
        if (!m) continue;
        const captured = cleanSelfObject(m[1] || m[2] || m[3] || '');
        if (!captured || captured.length < 2 || captured.length > 20) continue;
        if (SELF_BAD_OBJECT_RE.test(captured)) continue;
        if (/[?？吗呢吧]/.test(captured)) continue;
        // 若角色卡原文已包含该设定词，不重复占自述槽位
        if (roleNorm && captured.length >= 2 && roleNorm.includes(captured.toLowerCase())) continue;
        const subjectKey = normalizeSelfSubjectKey(spec.cat, captured);
        if (!subjectKey) continue;
        const dedupe = `${spec.cat}:${subjectKey}`;
        if (seenKey.has(dedupe)) continue;
        seenKey.add(dedupe);
        out.push({
          category: spec.cat,
          subjectKey,
          value: captured,
          statement: s.slice(0, 60),
          singleValued: Boolean(spec.singleValued),
        });
        break;
      }
      if (out.length >= 4) break;
    }
    if (out.length >= 4) break;
  }
  return out;
}

export function isAskingAboutCatSelf(query = '') {
  return ASK_CAT_SELF_RE.test(String(query ?? ''));
}

export function getOppositeSelfCategory(cat = '') {
  return SELF_OPPOSITE_CAT[cat] || '';
}

const SELF_CAT_LABEL = Object.freeze({
  like: '喜欢',
  dislike: '讨厌/不吃',
  fear: '害怕',
  origin: '来自',
  habit: '习惯',
  past: '过往经历',
});

export function formatSelfFactLine(row) {
  if (!row || !row.value) return '';
  const label = SELF_CAT_LABEL[row.category] || '自述';
  const changedNote = row.was_value ? `（之前曾说过${row.was_value}，后来改口）` : '';
  return `- [我自己说过的·${label}] ${row.statement || `${label}${row.value}`}${changedNote}`;
}

// ─────────────────────────────── 2. 未了约定账本 (Promises) 与相对时间解析

const CN_NUM_MAP = Object.freeze({
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 半: 0.5,
});

function parseSmallCnNumber(str = '') {
  const s = String(str || '').trim();
  if (!s) return NaN;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.startsWith('十') && s.length === 2 && CN_NUM_MAP[s[1]] !== undefined) return 10 + CN_NUM_MAP[s[1]];
  if (s.endsWith('十') && s.length === 2 && CN_NUM_MAP[s[0]] !== undefined) return CN_NUM_MAP[s[0]] * 10;
  if (s.length === 3 && s[1] === '十' && CN_NUM_MAP[s[0]] !== undefined && CN_NUM_MAP[s[2]] !== undefined) {
    return CN_NUM_MAP[s[0]] * 10 + CN_NUM_MAP[s[2]];
  }
  if (CN_NUM_MAP[s] !== undefined) return CN_NUM_MAP[s];
  return NaN;
}

/**
 * 解析中文口语相对时间（基于北京时间 UTC+8 计算自然日与钟点），返回毫秒时间戳（无明确时间返回 0）。
 */
export function parseRelativeDueAt(text = '', nowMs = Date.now()) {
  const s = String(text ?? '').trim();
  if (!s) return 0;

  const minMatch = /(\d+|[一二两三四五六七八九十半]+)\s*分钟(?:后|之后|以后)/.exec(s);
  if (minMatch) {
    const n = parseSmallCnNumber(minMatch[1]);
    if (Number.isFinite(n) && n > 0) return Math.round(nowMs + n * 60_000);
  }
  const hourMatch = /(\d+|[一二两三四五六七八九十半]+)\s*(?:个)?小时(?:后|之后|以后)/.exec(s);
  if (hourMatch) {
    const n = parseSmallCnNumber(hourMatch[1]);
    if (Number.isFinite(n) && n > 0) return Math.round(nowMs + n * 3_600_000);
  }
  if (/半小时(?:后|之后|以后)/.test(s)) {
    return nowMs + 30 * 60_000;
  }

  // 北京时间自然日偏移
  const bj = new Date(nowMs + 8 * 3_600_000);
  let dayOffset = 0;
  let hasDayCue = false;
  if (/明天|明早|明晚|明日/.test(s)) {
    dayOffset = 1;
    hasDayCue = true;
  } else if (/后天/.test(s)) {
    dayOffset = 2;
    hasDayCue = true;
  } else if (/大后天/.test(s)) {
    dayOffset = 3;
    hasDayCue = true;
  } else if (/今晚|今天晚上|今夜/.test(s)) {
    dayOffset = 0;
    hasDayCue = true;
  } else if (/这周末|本周末|周末/.test(s)) {
    const dow = bj.getUTCDay(); // 0=Sun..6=Sat
    dayOffset = dow === 6 ? 0 : (dow === 0 ? 6 : (6 - dow));
    hasDayCue = true;
  } else if (/下周([一二三四五六日天])?/.test(s)) {
    const m = /下周([一二三四五六日天])?/.exec(s);
    const dow = bj.getUTCDay() || 7;
    const targetMap = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };
    const targetDow = m?.[1] ? (targetMap[m[1]] || 1) : 1;
    dayOffset = (7 - dow) + targetDow;
    hasDayCue = true;
  }

  // 具体几点
  let hour = -1;
  let minute = 0;
  const clockMatch = /(早上|上午|中午|下午|傍晚|晚上|夜里|凌晨)?\s*(\d{1,2}|[一二两三四五六七八九十]{1,2})\s*(?:点|:|：)\s*(半|\d{1,2})?/.exec(s);
  if (clockMatch) {
    const period = clockMatch[1] || '';
    let h = parseSmallCnNumber(clockMatch[2]);
    if (Number.isFinite(h) && h >= 0 && h <= 24) {
      if ((period === '下午' || period === '傍晚' || period === '晚上') && h < 12) h += 12;
      if (period === '中午' && h < 11) h += 12;
      hour = h % 24;
      if (clockMatch[3] === '半') minute = 30;
      else if (clockMatch[3]) minute = Math.min(59, Math.max(0, Number(clockMatch[3]) || 0));
    }
  } else if (/明早|早上/.test(s)) {
    hour = 8;
    minute = 30;
  } else if (/今晚|明晚|晚上/.test(s)) {
    hour = 20;
    minute = 30;
  } else if (hasDayCue) {
    hour = 10;
    minute = 0;
  }

  if (!hasDayCue && hour < 0) return 0;

  const targetUtcMs = Date.UTC(
    bj.getUTCFullYear(),
    bj.getUTCMonth(),
    bj.getUTCDate() + dayOffset,
    hour >= 0 ? hour : 10,
    minute,
    0,
  ) - 8 * 3_600_000;
  if (!hasDayCue && targetUtcMs <= nowMs + 60_000) {
    return targetUtcMs + 24 * 3_600_000;
  }
  return targetUtcMs;
}

const PROMISE_SKIP_RE = /[?？]|(?:吗|呢|么)$|如果|要是|假如|上次|已经|昨天|前天/;
const OWNER_PROMISE_PATTERNS = [
  /(?:记得|别忘了|一定要)?提醒我([^，。！？!?~～\n]{2,28})/,
  /我(?:答应你|保证|发誓|决定|打算|准备)((?:今晚|明天|明早|明晚|后天|周末|这周末|下周)[^，。！？!?~～\n]{2,26})/,
  /((?:今晚|明天|明早|明晚|后天|周末|这周末|下周)[^，。！？!?~～\n]{0,12}(?:考完|面完|忙完|写完|弄完|看完|去完)[^，。！？!?~～\n]{0,12}(?:跟你说|告诉你|找你|给你看))/,
  /(?:我们|咱们)?(?:约好了?|说好了?)([^，。！？!?~～\n]{3,28})/,
];
const BOT_PROMISE_PATTERNS = [
  /我(?:答应你|记下了|帮你记着|到时候提醒你|明早叫你|准时叫你)([^，。！？!?~～\n]{2,28})/,
  /(?:一言为定|说好了|拉钩)[，, ]*([^，。！？!?~～\n]{3,26})/,
];

/**
 * 0-Token 从单条发言中提取明确约定或近期计划。
 */
export function extractPromisesFromText(text = '', { isSelf = false, nowMs = Date.now() } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length < 4 || raw.length > 220 || SENSITIVE_RE.test(raw)) return [];
  const out = [];
  const patterns = isSelf ? BOT_PROMISE_PATTERNS : OWNER_PROMISE_PATTERNS;
  for (const seg of raw.split(/[。！？!?~～；;\n]+/)) {
    const s = seg.trim();
    if (!s || PROMISE_SKIP_RE.test(s)) continue;
    for (const re of patterns) {
      const m = re.exec(s);
      if (!m) continue;
      const content = String(m[1] || s).trim().replace(/^[，,：:\s]+|[啦呀呢哦嘛~～\s]+$/g, '');
      if (content.length < 3 || content.length > 60) continue;
      const dueAt = parseRelativeDueAt(s, nowMs);
      out.push({
        actor: isSelf ? 'bot' : 'owner',
        content,
        dueAt,
        sourceQuote: s.slice(0, 80),
      });
      break;
    }
    if (out.length >= 2) break;
  }
  return out;
}

const COMPLETION_CUE_RE = /(?:搞定了?|弄完了?|做完了?|写完了?|交了|发了|考完了?|面完了?|吃过了?|去过了?|买好了?|办完了?|已经好了|完成了?|兑现了?|做到了?)/;

export function hasPromiseCompletionCue(text = '') {
  return COMPLETION_CUE_RE.test(String(text ?? ''));
}

/**
 * 在开放约定列表中匹配被当前发言核销完成的条目 ID。
 */
const PROMISE_GENERIC_TOKEN_RE = /^(?:明天|明早|明晚|今晚|后天|周末|这周末|本周末|下周|提醒|答应|保证|打算|准备|记得|一定|准时|小时|分钟|晚上|早上|上午|中午|下午|夜里|点半|跟你说|跟你|你说|告诉你|告诉|给你看|给你|找你|结果|一声|一下|已经)$/;

export function matchCompletedPromises(text = '', openPromises = []) {
  const s = String(text ?? '').trim();
  if (!s || !Array.isArray(openPromises) || !openPromises.length) return [];
  if (!hasPromiseCompletionCue(s) || /[?？]|(?:还没|没有|没能|没做|未能|尚未|没搞|没完成|如果|假如|等我|了吗|了没|了么)/.test(s)) return [];
  const msgTokens = new Set(tokenizeMultilingual(s).filter((t) => t.length >= 2 && !PROMISE_GENERIC_TOKEN_RE.test(t)));
  const matchedIds = [];
  for (const p of openPromises) {
    if (!p || !p.id || !p.content || p.actor === 'bot') continue;
    const pTokens = tokenizeMultilingual(p.content).filter((t) => t.length >= 2 && !PROMISE_GENERIC_TOKEN_RE.test(t));
    if (!pTokens.length) continue;
    let hits = 0;
    for (const pt of pTokens) {
      if (msgTokens.has(pt) || s.includes(pt)) hits += 1;
    }
    if (hits >= 1) matchedIds.push(Number(p.id));
  }
  return matchedIds.length === 1 ? matchedIds : [];
}

// ─────────────────────────────── 3. 前瞻检索钩子 (Hooks) + 短句指代补全 + 20m 防复读

const HEURISTIC_HOOK_RULES = [
  { re: /减肥|减脂|控糖|刷脂|节食/, hooks: ['体重', '瘦了', '轻了', '热量', '少吃'] },
  { re: /搬家|租房|买房|定居|住在/, hooks: ['新家', '通勤', '房租', '住哪', '小区'] },
  { re: /养了?.*(?:猫|布偶|银渐层|金渐层|橘猫|狸花)|宠物猫|小猫/, hooks: ['猫咪', '猫粮', '毛孩子', '主子', '铲屎'] },
  { re: /养了?.*(?:狗|柴犬|金毛|柯基|边牧|修勾)|宠物狗|小狗/, hooks: ['狗狗', '遛狗', '狗粮', '毛孩子', '修勾'] },
  { re: /发烧|感冒|胃疼|胃痛|头疼|生病|住院|手术|受伤/, hooks: ['好点没', '吃药', '退烧', '身体', '恢复'] },
  { re: /失眠|睡不着|熬夜|通宵/, hooks: ['睡得好吗', '早睡', '困不困', '补觉'] },
  { re: /跳槽|找工作|投简历|准备面试/, hooks: ['offer', '入职', '新工作', '面试结果'] },
  { re: /生日/, hooks: ['几号', '庆生', '生日礼物', '几岁'] },
];

/**
 * 写入时 0-Token 生成或合并前瞻检索钩子词（限制最多 6 个高辨识度词，避免稀释 BM25）。
 */
export function buildFactHooks(content = '', explicitHooks = null) {
  const out = [];
  const seen = new Set();
  const contentStr = String(content ?? '').trim();
  const pushHook = (raw) => {
    const w = String(raw ?? '').trim().replace(/[\s，,。！？!?；;"'“”‘’[\]()（）]+/g, '');
    if (!w || w.length < 2 || w.length > 10) return;
    const low = w.toLowerCase();
    if (seen.has(low) || contentStr.toLowerCase().includes(low)) return;
    seen.add(low);
    out.push(w);
  };

  if (Array.isArray(explicitHooks)) {
    for (const h of explicitHooks) pushHook(h);
  } else if (typeof explicitHooks === 'string' && explicitHooks.trim()) {
    for (const h of explicitHooks.split(/[\s,，、/|]+/)) pushHook(h);
  }

  for (const rule of HEURISTIC_HOOK_RULES) {
    if (rule.re.test(contentStr)) {
      for (const h of rule.hooks) {
        if (out.length >= 6) break;
        pushHook(h);
      }
    }
    if (out.length >= 6) break;
  }
  return out.slice(0, 6).join(' ');
}

const PRONOUN_OR_ELLIPSIS_RE = /(?:它|他|她|这只|那只|那个|那件事|这件事|那家|那个地方|上次说的|之前说的|后来呢|现在好点没|好点没|好些了吗|退烧了吗|怎么样了|搞定没|过了吗|成功了吗|修好了吗)/;

/**
 * 判断当前查询是否为依赖上文指代的短句（如「它现在好点没？」），若是则从前几句对话提取实体词补全检索词。
 */
export function needsContextCorefExpansion(query = '') {
  const q = String(query ?? '').trim();
  if (!q) return false;
  return PRONOUN_OR_ELLIPSIS_RE.test(q) && q.length <= 28;
}

export function expandQueryWithRecentContext(query = '', recentLines = []) {
  const q = String(query ?? '').trim();
  if (!needsContextCorefExpansion(q)) return q;
  const lines = (Array.isArray(recentLines) ? recentLines : [])
    .map((x) => String(typeof x === 'string' ? x : (x?.text || x?.plain || '')).trim())
    .filter((s) => s && s !== q)
    .slice(-3);
  if (!lines.length) return q;
  const stop = new Set(['今天', '明天', '昨天', '现在', '刚才', '怎么', '什么', '那个', '这个', '是不是', '有没有', '好点', '后来', '一下']);
  const extraTokens = [];
  for (const line of lines.reverse()) {
    for (const tok of tokenizeMultilingual(line)) {
      if (tok.length >= 2 && !stop.has(tok) && !q.includes(tok) && !extraTokens.includes(tok)) {
        extraTokens.push(tok);
        if (extraTokens.length >= 5) break;
      }
    }
    if (extraTokens.length >= 5) break;
  }
  return extraTokens.length ? `${q} ${extraTokens.join(' ')}` : q;
}

/**
 * 20 分钟同会话重复记忆注入抑制器（仅作用于实时唤醒且非 ★5 置顶事实；若事实刚被更新/升温则放行）。
 */
export function createRecentInjectionTracker({ ttlMs = 20 * 60_000, maxScopes = 120 } = {}) {
  const byScope = new Map(); // scope -> Map<factId, { injectedAt, factUpdatedAt }>

  function prune(nowMs = Date.now()) {
    for (const [sc, mp] of byScope.entries()) {
      for (const [fid, meta] of mp.entries()) {
        if (nowMs - meta.injectedAt > ttlMs) mp.delete(fid);
      }
      if (mp.size === 0) byScope.delete(sc);
    }
    while (byScope.size > maxScopes) {
      const oldest = byScope.keys().next().value;
      if (oldest === undefined) break;
      byScope.delete(oldest);
    }
  }

  function isRecentlyInjected(scope, factRow, nowMs = Date.now()) {
    if (!scope || !factRow || Number(factRow.importance) >= 5) return false;
    const mp = byScope.get(scope);
    if (!mp) return false;
    const meta = mp.get(Number(factRow.id));
    if (!meta) return false;
    if (nowMs - meta.injectedAt > ttlMs) {
      mp.delete(Number(factRow.id));
      return false;
    }
    // 若该记忆在上次注入之后刚被主动 <lookup/> 回想升温或编辑更新过，立即解除抑制
    if ((Number(factRow.updated_at) || 0) > meta.factUpdatedAt) {
      return false;
    }
    return true;
  }

  function markInjected(scope, factRows = [], nowMs = Date.now()) {
    if (!scope || !Array.isArray(factRows) || !factRows.length) return;
    prune(nowMs);
    let mp = byScope.get(scope);
    if (!mp) {
      mp = new Map();
      byScope.set(scope, mp);
    }
    for (const row of factRows) {
      if (!row || !row.id) continue;
      mp.set(Number(row.id), {
        injectedAt: nowMs,
        factUpdatedAt: Number(row.updated_at) || 0,
      });
    }
  }

  function clear(scope) {
    if (scope) byScope.delete(scope);
    else byScope.clear();
  }

  return { isRecentlyInjected, markInjected, clear };
}

// ─────────────────────────────── 4. 后台 Sleep 提炼确定性防幻觉核验 (groundSleepFact)

const CN_DIGIT_EQUIV = Object.freeze({
  '0': ['零'],
  '1': ['一', '壹', '单'],
  '2': ['二', '两', '俩', '双'],
  '3': ['三', '仨'],
  '4': ['四'],
  '5': ['五'],
  '6': ['六'],
  '7': ['七'],
  '8': ['八'],
  '9': ['九'],
  '10': ['十'],
  '11': ['十一'],
  '12': ['十二'],
  '20': ['二十'],
  '30': ['三十'],
  '50': ['五十'],
  '100': ['一百', '百'],
});

function hasNumberInSource(numStr, rawCorpus, eventTimestamps = []) {
  if (rawCorpus.includes(numStr)) return true;
  const cnAlts = CN_DIGIT_EQUIV[numStr];
  if (cnAlts && cnAlts.some((alt) => rawCorpus.includes(alt))) return true;
  // 允许来自事件真实时间戳的年份/月份/日期（如 LLM 将昨天归纳为 2026 / 12 / 14）
  const n = Number(numStr);
  for (const ts of eventTimestamps) {
    const ms = Number(ts) || 0;
    if (ms <= 0) continue;
    const d = new Date(ms + 8 * 3_600_000);
    if (n === d.getUTCFullYear() || n === (d.getUTCMonth() + 1) || n === d.getUTCDate()) {
      return true;
    }
  }
  return false;
}

function charBigramSet(str = '') {
  const clean = String(str ?? '').toLowerCase().replace(/[\s\p{P}]+/gu, '');
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i += 1) {
    set.add(clean.slice(i, i + 2));
  }
  if (clean.length === 1) set.add(clean);
  return set;
}

/**
 * 确定性校验 LLM 归纳出的事实：
 * 1) 拦截原文及事件日期中从未出现过的阿拉伯数字（根治小模型后台脑补年龄/金额/门牌号/次数）；
 * 2) 从非机器人原始发言中挑选覆盖率最高的原话片段作为 `quote` 挂载溯源。
 */
export function groundSleepFact(factContent = '', sourceEvents = []) {
  const content = String(factContent ?? '').trim();
  if (!content) return { ok: false, reason: 'empty_content', quote: '' };
  const humanEvents = (Array.isArray(sourceEvents) ? sourceEvents : [])
    .filter((e) => e && !e.isSelf && !e.is_self && !e.firewallContextOnly);
  if (!humanEvents.length) return { ok: true, quote: '' };

  const rawCorpus = humanEvents
    .map((e) => `${e.nickname || ''} ${e.userId || ''} ${e.text || e.plain || ''}`)
    .join('\n');
  const timestamps = humanEvents.map((e) => e.createdAt || e.created_at || e.ts || 0);

  const nums = content.match(/\d+(?:\.\d+)?/g) || [];
  for (const numStr of nums) {
    // 放行单数字 1（如“养了1只猫”对应原文“养了只猫”）但严格校验 >=2 或多位数字
    if (numStr === '1') continue;
    if (!hasNumberInSource(numStr, rawCorpus, timestamps)) {
      return {
        ok: false,
        reason: `ungrounded_number:${numStr}`,
        quote: '',
      };
    }
  }

  // 匹配最佳原话 quote（覆盖率 >= 0.22）
  const factBigrams = charBigramSet(content);
  let bestQuote = '';
  let bestCov = 0;
  if (factBigrams.size > 0) {
    for (const ev of humanEvents) {
      const txt = String(ev.text ?? ev.plain ?? '').replace(/\s+/g, ' ').trim();
      if (txt.length < 3) continue;
      const evBigrams = charBigramSet(txt);
      if (!evBigrams.size) continue;
      let hit = 0;
      for (const bg of factBigrams) {
        if (evBigrams.has(bg)) hit += 1;
      }
      const cov = hit / factBigrams.size;
      if (cov > bestCov) {
        bestCov = cov;
        bestQuote = txt.slice(0, 96);
      }
    }
  }

  return {
    ok: true,
    quote: bestCov >= 0.22 ? bestQuote : '',
  };
}

// ─────────────────────────────── 5. 情绪极性推断与同频召回加成 (1.15x)

const POS_VALENCE_RE = /喜欢|最爱|偏爱|开心|高兴|幸福|顺利|拿奖|上岸|升职|涨薪|夺冠|中奖|治愈|温暖|感动|庆祝|纪念|好消息|超棒|太好了/;
const NEG_VALENCE_RE = /讨厌|害怕|过敏|生病|发烧|受伤|住院|失眠|焦虑|崩溃|难过|委屈|被骂|被裁|挂科|落榜|分手|去世|压力大|头疼|胃疼|心烦/;

export function inferFactValence(content = '') {
  const s = String(content ?? '');
  if (!s) return 0;
  const pos = POS_VALENCE_RE.test(s);
  const neg = NEG_VALENCE_RE.test(s);
  if (pos && !neg) return 0.65;
  if (neg && !pos) return -0.65;
  return 0;
}

/**
 * 情绪同频召回乘子（v20 `1.15x`）：
 * 当猫猫当前心境明显偏暖（moodValence >= 20）或偏低落（moodValence <= -20），
 * 与当前情绪同极性的记忆获得 1.15x 排序权重微调（绝不篡改证据门槛 C）。
 */
export function computeMoodCongruentBoost(factValence = 0, moodValence = 0) {
  const fv = Number(factValence) || 0;
  const mv = Number(moodValence) || 0;
  if (Math.abs(fv) < 0.2 || Math.abs(mv) < 20) return 1.0;
  return (fv * mv > 0) ? 1.15 : 1.0;
}

// ─────────────────────────────── 6. 沉睡记忆拾起确定性挑选 (pickDormantFact)

export function scoreDormantCandidate(row, nowMs = Date.now(), seedPrefix = '') {
  const updatedAt = Number(row?.updated_at) || Number(row?.created_at) || 0;
  const ageDays = Math.max(0, (nowMs - updatedAt) / 86_400_000);
  const weight = Math.max(Number(row?.intrinsic_weight) || 0, Number(row?.importance) || 3);
  const emoBonus = Math.abs(Number(row?.valence) || 0) >= 0.4 ? 0.6 : 0;
  const firstEraBonus = Number(row?.first_era) === 1 ? 0.5 : 0;
  const dayBucket = new Date(nowMs + 8 * 3_600_000).toISOString().slice(0, 10);
  const hash = crypto.createHash('sha1').update(`${seedPrefix}|${dayBucket}|${row?.id || 0}`).digest();
  const jitter = (hash.readUInt16BE(0) / 65535) * 0.45;
  return weight + emoBonus + firstEraBonus + Math.min(1.5, ageDays / 30) + jitter;
}
