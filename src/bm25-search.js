/**
 * 零依赖中英文混合分词（Node 原生 Intl.Segmenter 词级切分 + CJK 二元组兜底）与 Okapi BM25 检索引擎 (src/bm25-search.js)
 *
 * 用于在跨端共享记忆账本与 SQLite 长期记忆库中：
 * 1. 基于词级边界消除「车 -> 车站」「机 -> 手机/飞机/机械」等单字伪命中；
 * 2. 提供 <0.05ms 闲聊低信息量门控（passesMemoryQueryGate）与稀有度证据饱和度（evidenceC = s / (s + K)）；
 * 3. 混合召回「📌 置顶常驻 + 🎯 过证据门槛的当前话题老记忆 (+ 可选近期记忆)」。
 */
import crypto from 'node:crypto';
import { truncateText } from './md-to-plain.js';

const ASCII_WORD_RE = /[a-z0-9_]{2,}/g;
const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g;

const ZH_WORD_SEGMENTER = (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function')
  ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
  : null;

const STOPWORDS = new Set([
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '们', '这', '那',
  '和', '与', '或', '就', '都', '也', '很', '啊', '呢', '吧', '吗', '哦',
  '哈', '呀', '啦', '呗', '嘛', '噢', '嗯', '唉', '喂', '嘿', '有', '没',
  '不', '要', '去', '来', '说', '看', '把', '被', '给', '让', '个', '人',
  '什么', '怎么', '哪个', '哪里', '为什么', '一下', '一个', '一些', '今天', '现在',
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'have', 'not', 'you',
]);

const CHITCHAT_STRIP_RE = /\[CQ:[^\]]*\]|@\S+|[\s\p{P}\p{S}~～]+/gu;
const PURE_REACTION_RE = /^(?:哈+|嘿+|嘻+|呜+|哇+|啊+|哦+|噢+|嗯+|诶+|欸+|草+|艹+|牛+|绝了|好家伙|笑死|笑哭|确实|附议|加一|\+1|6+|233+|hahaha+|haha+|lol+|lmao+|ok+|okay+|yes+|no+|hi+|hello+|hey+)+$/i;
const PURE_GREETING_OR_ACK_RE = /^(?:(?:哈+|嘿+|嘻+|哦+|噢+|嗯+|诶+|早|早安|早上好|午安|中午好|下午好|晚上好|晚安|睡了|先睡了|我睡了|去睡了|睡觉去了|困死|起床|起床了|起了|醒了|在吗|在不在|有人吗|人呢|出来聊天|冒个泡|冒泡|签到|打卡|摸鱼|吃了吗|干嘛呢|在干嘛|忙啥呢|卧槽|我靠|牛逼|太草了|好的|好滴|好嘞|好哒|收到|明白|了解|知道了|没问题|行吧|可以|算了|谢谢|多谢|感谢|辛苦|辛苦了|没事|拜拜|再见|溜了|撤了|润了)(?:大家|各位|群友|兄弟们|家人们|宝子们|猫猫|猫娘|哈基米|主人|呀|啊|啦|呢|吧|哦|噢|嘛|哈|嗯|诶|喵|呜|捏|哒|哇|吖)*)+$/i;

/**
 * 词级明细切词：
 * - 利用 Intl.Segmenter('zh-CN', { granularity: 'word' }) 提取真实多字词（如「车站」「手机」「机械」），
 *   不再对多字词拆出裸单字，彻底阻断「买了新车 -> 车站」「手机 -> 飞机/机械」单字串味；
 * - 对词典未登录专有名词（如「星穹」「吃香菜」切偏）保留相邻非全停用词二元词组（bigram）兜底；
 * - 仅当 Intl.Segmenter 判定该汉字本身是独立单字词元（且非停用词）时，才记入 singleCharTokens。
 *
 * @param {string} text
 * @returns {{
 *   tokens: string[],
 *   wordTokens: Set<string>,
 *   bigramTokens: Set<string>,
 *   singleCharTokens: Set<string>,
 * }}
 */
export function tokenizeDetailed(text) {
  const low = String(text ?? '').toLowerCase().trim();
  const tokens = [];
  const wordTokens = new Set();
  const bigramTokens = new Set();
  const singleCharTokens = new Set();
  if (!low) return { tokens, wordTokens, bigramTokens, singleCharTokens };

  const asciiMatches = low.match(ASCII_WORD_RE);
  if (asciiMatches) {
    for (const w of asciiMatches) {
      if (!STOPWORDS.has(w)) {
        tokens.push(w);
        wordTokens.add(w);
      }
    }
  }

  const cjkRuns = low.match(CJK_RUN_RE);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      const len = run.length;
      if (len === 1) {
        if (!STOPWORDS.has(run)) {
          tokens.push(run);
          singleCharTokens.add(run);
        }
        continue;
      }

      if (ZH_WORD_SEGMENTER) {
        for (const seg of ZH_WORD_SEGMENTER.segment(run)) {
          if (!seg.isWordLike) continue;
          const w = seg.segment;
          if (!w || STOPWORDS.has(w)) continue;
          if (w.length >= 2) {
            tokens.push(w);
            wordTokens.add(w);
          } else if (w.length === 1) {
            tokens.push(w);
            singleCharTokens.add(w);
          }
        }
      }

      // 滑动二元组兜底（保障「吃香菜 -> 香菜」「星穹铁道 -> 星穹」等复合词与未登录专有名词命中，绝不拆出裸单字）
      for (let i = 0; i < len - 1; i += 1) {
        const bg = run.slice(i, i + 2);
        if (STOPWORDS.has(bg)) continue;
        if (!STOPWORDS.has(bg[0]) || !STOPWORDS.has(bg[1])) {
          if (!wordTokens.has(bg)) {
            tokens.push(bg);
            bigramTokens.add(bg);
          }
        }
      }
    }
  }

  return { tokens, wordTokens, bigramTokens, singleCharTokens };
}

/**
 * 中英文混合分词（向后兼容返回 string[]）
 * @param {string} text
 * @returns {string[]}
 */
export function tokenizeMultilingual(text) {
  return tokenizeDetailed(text).tokens;
}

/**
 * 猫的记忆「低信息量闲聊门控」（<0.05ms 纯本地正则 + 词元检查）：
 * 过滤问候语（早安/晚安/早上好呀大家）、纯语气词/笑声（哈哈哈/666/草/笑死）、单字应答（好/嗯/在吗），
 * 避免日常水群无意义扫描 FTS 并塞入无关历史记忆拖慢云端首字延迟。
 *
 * @param {string} queryText
 * @returns {boolean} true = 含实质检索意图可触发长期记忆召回；false = 闲聊短句应直接短路仅保留置顶
 */
export function passesMemoryQueryGate(queryText) {
  const raw = String(queryText ?? '').trim();
  if (!raw) return false;
  const stripped = raw.replace(CHITCHAT_STRIP_RE, '').trim();
  if (!stripped) return false;
  // 纯数字（如 "666", "2333", "1"）或单字符（如 "好", "困", "草", "?"）不触发自动历史联想
  if (/^\d+$/.test(stripped)) return false;
  if ([...stripped].length <= 1) return false;
  if (PURE_REACTION_RE.test(stripped)) return false;
  if (PURE_GREETING_OR_ACK_RE.test(stripped)) return false;

  const { wordTokens, bigramTokens, singleCharTokens } = tokenizeDetailed(stripped);
  if (wordTokens.size === 0 && bigramTokens.size === 0 && singleCharTokens.size === 0) {
    return false;
  }
  return true;
}

/**
 * 稀有度证据饱和映射 C = s / (s + K) ∈ [0, 1)
 * @param {number} evidenceRaw
 * @param {number} [k=1.15]
 * @returns {number}
 */
export function computeEvidenceSaturation(evidenceRaw, k = 1.15) {
  const s = Number(evidenceRaw) || 0;
  if (s <= 0) return 0;
  const safeK = Math.max(0.1, Number(k) || 1.15);
  return Math.round((s / (s + safeK)) * 10000) / 10000;
}

// 每个会话状态至多保留一份短语料统计。权限、候选集、查询及最终摘要均不缓存。
const documentStats = new WeakMap();

function bm25Document(text, key) {
  const cacheable = key && typeof key === 'object' && typeof text === 'string' && text.length <= 2048;
  if (cacheable) {
    const hit = documentStats.get(key);
    if (hit && hit.text === text) return hit;
  } else if (key && typeof key === 'object') {
    documentStats.delete(key);
  }
  const { tokens, wordTokens } = tokenizeDetailed(text);
  const tf = new Map();
  for (const tok of tokens) tf.set(tok, (tf.get(tok) || 0) + 1);
  const stats = { length: tokens.length, wordTokens, tf };
  if (cacheable) documentStats.set(key, { ...stats, text });
  return stats;
}

/**
 * 对候选文档列表按 Okapi BM25 计算与 queryText 的相关性得分，并附带稀有度证据饱和度 evidenceC
 * @template T
 * @param {T[]} items
 * @param {string} queryText
 * @param {{
 *   getText?: (item: T) => string,
 *   getDocumentKey?: (item: T) => object,
 *   k1?: number,
 *   b?: number,
 *   minScore?: number,
 *   minEvidenceC?: number,
 *   evidenceK?: number,
 * }} [opts]
 * @returns {Array<{ item: T, score: number, index: number, evidenceRaw: number, evidenceC: number, matchedTerms: string[] }>}
 */
export function rankByBm25(items, queryText, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const getText = typeof opts.getText === 'function' ? opts.getText : (x) => String(x?.content ?? x?.text ?? x ?? '');
  const k1 = Number.isFinite(Number(opts.k1)) ? Number(opts.k1) : 1.5;
  const b = Number.isFinite(Number(opts.b)) ? Number(opts.b) : 0.75;
  const minScore = Number.isFinite(Number(opts.minScore)) ? Number(opts.minScore) : 0.05;
  const minEvidenceC = Number.isFinite(Number(opts.minEvidenceC)) ? Math.max(0, Number(opts.minEvidenceC)) : 0;
  const evidenceK = Number.isFinite(Number(opts.evidenceK)) ? Math.max(0.1, Number(opts.evidenceK)) : 1.15;

  const qDetail = tokenizeDetailed(queryText);
  if (qDetail.tokens.length === 0) return [];
  const uniqueQ = [...new Set(qDetail.tokens)].slice(0, 64);

  const nDocs = list.length;
  // 虚拟语料平滑底数：防止小记忆池（如刚开始只有 1~3 条记忆）把唯一命中的专有名词压成低 IDF
  const effectiveEvidenceN = Math.max(nDocs, 6);
  const docDetails = new Array(nDocs);
  const getDocumentKey = typeof opts.getDocumentKey === 'function' ? opts.getDocumentKey : null;
  let totalDl = 0;

  const df = new Map();
  for (const t of uniqueQ) df.set(t, 0);

  for (let i = 0; i < nDocs; i += 1) {
    const dd = bm25Document(getText(list[i]), getDocumentKey?.(list[i]));
    docDetails[i] = dd;
    totalDl += dd.length;
    const tfMap = dd.tf;
    for (const qt of uniqueQ) {
      if (tfMap.has(qt)) df.set(qt, (df.get(qt) || 0) + 1);
    }
  }

  const avgDl = Math.max(1, totalDl / nDocs);
  const idf = new Map();
  const evidenceIdf = new Map();
  for (const qt of uniqueQ) {
    const docFreq = df.get(qt) || 0;
    if (docFreq <= 0) continue;
    idf.set(qt, Math.log(1 + (nDocs - docFreq + 0.5) / (docFreq + 0.5)));
    evidenceIdf.set(qt, Math.log(1 + (effectiveEvidenceN - docFreq + 0.5) / (docFreq + 0.5)));
  }

  const norm = Math.max(1, Math.sqrt(uniqueQ.length));
  const scored = [];
  for (let i = 0; i < nDocs; i += 1) {
    const dd = docDetails[i];
    const tfMap = dd.tf;
    const dl = Math.max(1, dd.length);
    let rawScore = 0;
    let evidenceRaw = 0;
    const matchedTerms = [];

    for (const [qt, termIdf] of idf.entries()) {
      const tf = tfMap.get(qt) || 0;
      if (tf <= 0) continue;
      const denom = tf + k1 * (1 - b + b * (dl / avgDl));
      rawScore += termIdf * ((tf * (k1 + 1)) / denom);
      matchedTerms.push(qt);

      // 证据饱和度仅累计真实词级匹配权重（不被长句 query 长度稀释，单字词降权防泛动词误碰）
      const evIdf = evidenceIdf.get(qt) || termIdf;
      let granularityWeight = 0.75;
      if (qDetail.wordTokens.has(qt) || dd.wordTokens.has(qt)) {
        granularityWeight = 1.0;
      } else if ([...qt].length <= 1) {
        granularityWeight = 0.22;
      }
      evidenceRaw += evIdf * granularityWeight;
    }

    const score = Math.round((rawScore / norm) * 10000) / 10000;
    const evidenceC = computeEvidenceSaturation(evidenceRaw, evidenceK);
    if (score >= minScore && evidenceC >= minEvidenceC) {
      scored.push({
        item: list[i],
        score,
        index: i,
        evidenceRaw: Math.round(evidenceRaw * 10000) / 10000,
        evidenceC,
        matchedTerms,
      });
    }
  }

  scored.sort((a, b2) => (b2.score - a.score) || (b2.evidenceC - a.evidenceC) || (a.index - b2.index));
  return scored;
}

/**
 * 混合三路召回：置顶常驻 + BM25 当前话题高相关老记忆 + 最新近期记忆
 * 支持可选闲聊门控（chitchatGate）、证据门槛（minEvidenceC）与无证据禁凑数（skipRecencyFillOnNonEmptyQuery）。
 *
 * @template T
 * @param {T[]} allItems
 * @param {{
 *   queryText?: string,
 *   limit?: number,
 *   getText?: (item: T) => string,
 *   getDocumentKey?: (item: T) => object,
 *   isPinned?: (item: T) => boolean,
 *   getTime?: (item: T) => number,
 *   chitchatGate?: boolean,
 *   minEvidenceC?: number,
 *   skipRecencyFillOnNonEmptyQuery?: boolean,
 * }} [opts]
 * @returns {T[]}
 */
export function selectHybridMemories(allItems, opts = {}) {
  const list = Array.isArray(allItems) ? allItems : [];
  const limit = Math.max(0, Number(opts.limit) || 12);
  if (limit <= 0 || list.length === 0) return [];

  const isPinned = typeof opts.isPinned === 'function' ? opts.isPinned : (x) => Boolean(x?.pinned);
  const getTime = typeof opts.getTime === 'function' ? opts.getTime : (x) => Number(x?.updatedAt ?? x?.createdAt ?? 0) || 0;
  const getText = typeof opts.getText === 'function' ? opts.getText : (x) => String(x?.content ?? x?.text ?? '');
  const queryText = String(opts.queryText || '').trim();
  const chitchatGate = opts.chitchatGate === true;
  const minEvidenceC = Number.isFinite(Number(opts.minEvidenceC)) ? Math.max(0, Number(opts.minEvidenceC)) : 0;
  const skipRecencyFill = opts.skipRecencyFillOnNonEmptyQuery === true;
  const strictEvidenceMode = chitchatGate || minEvidenceC > 0 || skipRecencyFill;

  if (!queryText && list.length <= limit) {
    return [...list].sort((a, b) => (Number(isPinned(b)) - Number(isPinned(a))) || (getTime(b) - getTime(a)));
  }

  if (queryText && !strictEvidenceMode && list.length <= limit) {
    const ranked = rankByBm25(list, queryText, { getText, getDocumentKey: opts.getDocumentKey, minScore: 0.05 });
    const scoreMap = new Map(ranked.map((r) => [r.item, r.score]));
    return [...list].sort((a, b) => {
      const sa = scoreMap.get(a) || 0;
      const sb = scoreMap.get(b) || 0;
      if (sa !== sb) return sb - sa;
      return (Number(isPinned(b)) - Number(isPinned(a))) || (getTime(b) - getTime(a));
    });
  }

  const chosen = [];
  const chosenSet = new Set();
  const pushUnique = (item) => {
    if (!item || chosenSet.has(item) || chosen.length >= limit) return false;
    chosenSet.add(item);
    chosen.push(item);
    return true;
  };

  // 1. 置顶条目优先常驻
  const pinned = list.filter((x) => isPinned(x)).sort((a, b) => getTime(b) - getTime(a));
  for (const p of pinned) {
    if (chosen.length >= limit) break;
    pushUnique(p);
  }
  if (chosen.length >= limit) return chosen;

  // 若启用了闲聊门控且当前 query 属于低信息量闲聊，仅返回置顶常驻条目，0 噪音跳过检索与近期凑数
  if (queryText && chitchatGate && !passesMemoryQueryGate(queryText)) {
    return chosen;
  }

  const restPool = list.filter((x) => !chosenSet.has(x));
  const remainingSlots = limit - chosen.length;

  // 2. BM25 话题高相关召回
  if (queryText) {
    const bm25Quota = skipRecencyFill ? remainingSlots : Math.max(1, Math.ceil(remainingSlots * 0.65));
    const ranked = rankByBm25(restPool, queryText, {
      getText,
      getDocumentKey: opts.getDocumentKey,
      minScore: 0.08,
      minEvidenceC,
    });
    let pickedBm25 = 0;
    for (const r of ranked) {
      if (pickedBm25 >= bm25Quota || chosen.length >= limit) break;
      if (pushUnique(r.item)) pickedBm25 += 1;
    }
  }

  // 3. 其余槽位按时间倒序补充最新近期记忆（开启 skipRecencyFill 且有具体 query 时不硬凑无关旧账）
  if (chosen.length < limit && !(queryText && skipRecencyFill)) {
    const byRecent = restPool
      .filter((x) => !chosenSet.has(x))
      .sort((a, b) => getTime(b) - getTime(a));
    for (const rec of byRecent) {
      if (chosen.length >= limit) break;
      pushUnique(rec);
    }
  }

  return chosen;
}

export function compactOneLine(text, maxLen = 64) {
  const s = String(text ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? `${truncateText(s, maxLen)}…` : s;
}

function formatAgeBrief(ts, nowMs) {
  const n = Number(ts) || 0;
  if (!n || n <= 0) return '';
  const diffMin = Math.max(0, Math.round((nowMs - n) / 60000));
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 48) return `${diffHr}小时前`;
  return `${Math.round(diffHr / 24)}天前`;
}

// 主人视角的排序和展示最多都用到最后 8 条有效消息。普通群友仍需完整历史判断参与关系。
function recentForSummary(messages, owner) {
  if (!Array.isArray(messages)) return [];
  if (!owner) return messages.filter(x => x && (x.plain || x.text));
  const tail = [];
  for (let i = messages.length - 1; i >= 0 && tail.length < 8; i--) {
    const msg = messages[i];
    if (msg && (msg.plain || msg.text)) tail.push(msg);
  }
  return tail.reverse();
}

/**
 * 为二代私聊构建「跨群近期记忆摘要」，解决私聊与群聊“两个脑子不互通”的问题，
 * 同时按身份严格分级防跨群泄密：
 * - 主人私聊（isOwner=true）：可跨读所有白名单活跃群的近期对话与进行中话题；
 * - 普通好友私聊（isOwner=false）：仅允许读取该用户本人实际发过言的共同群中，
 *   猫猫对他的群内印象、他本人与猫猫的近期互动、以及相关话题，绝不泄露其他群的内容。
 */
export function buildPrivateCrossGroupMemory({
  privateKey = '',
  isOwner = false,
  ownerQQ = '',
  ownerWechatId = '',
  groupEntries = [],
  privateEntries = [],
  allowCrossPlatformForOwner = true,
  contextQuery = '',
  sanitize = (s) => String(s ?? ''),
  firstBlockOnly = false,
  maxGroups = 3,
  maxMessages = 4,
  maxChars = 900,
  nowMs = Date.now(),
} = {}) {
  const rawPrivKey = String(privateKey ?? '').trim();
  const isDesktopPetKey = /^desktop:pet$/i.test(rawPrivKey);
  let targetPlat = 'qq';
  let targetUid = '';
  if (isDesktopPetKey) {
    if (!isOwner) return '';
    targetPlat = 'desktop';
    targetUid = String(ownerQQ ?? '').trim() || 'desktop_owner';
  } else {
    const m = /^(?:(qq|wechat):)?private:(\d+)$/i.exec(rawPrivKey);
    if (!m) return '';
    targetPlat = (m[1] || 'qq').toLowerCase();
    targetUid = m[2];
  }
  const cleanOwnerQq = String(ownerQQ ?? '').trim();
  const cleanOwnerWx = String(ownerWechatId ?? '').trim().replace(/^wechat:private:/i, '');
  const ownerUidSet = new Set(
    [
      cleanOwnerQq,
      cleanOwnerWx,
      ...(isOwner && targetUid && targetPlat !== 'desktop' ? [targetUid] : []),
    ].filter(Boolean),
  );
  const resolvedOwnerUid = targetPlat === 'qq'
    ? (cleanOwnerQq || (isOwner ? targetUid : ''))
    : (targetPlat === 'wechat' ? (cleanOwnerWx || (isOwner ? targetUid : '')) : cleanOwnerQq);
  const crossPlatformOwner = Boolean(isOwner && allowCrossPlatformForOwner !== false);
  const groupLimit = Math.max(1, Math.min(8, Number(maxGroups) || 3));
  const msgLimit = Math.max(1, Math.min(8, Number(maxMessages) || 4));
  const charBudget = Math.max(200, Math.min(2500, Number(maxChars) || 900));

  const candidates = [];
  for (const entry of (Array.isArray(groupEntries) ? groupEntries : [])) {
    const key = String(entry?.key ?? '');
    const gm = /^(?:(qq|wechat):)?group:(\d+)$/i.exec(key);
    const st = entry?.state;
    if (!gm || !st || typeof st !== 'object') continue;
    const groupPlat = (gm[1] || 'qq').toLowerCase();
    if (!crossPlatformOwner && groupPlat !== targetPlat) continue;
    const groupId = gm[2];

    const recent = recentForSummary(st.recentMessages, isOwner);
    const topics = Array.isArray(st.activeTopics) ? st.activeTopics.filter((t) => t && t.text) : [];
    const impressions = st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {};

    let userMessages = [];
    let userNames = new Set();
    if (!isOwner) {
      userMessages = recent.filter((x) => !x.isSelf && String(x.userId ?? x.senderId ?? '') === targetUid);
      if (userMessages.length === 0) continue; // 强隔离：非主人只能看自己发过言的共同群
      for (const um of userMessages) {
        const nm = String(um.sender ?? '').trim();
        if (nm) userNames.add(nm);
      }
    } else if (recent.length === 0 && topics.length === 0) {
      continue;
    }

    const lastMsgTs = recent.length ? (Number(recent[recent.length - 1]?.time) || 0) : 0;
    const lastTopicTs = topics.reduce((mx, t) => Math.max(mx, Number(t.lastMentionAt) || 0), 0);
    const lastActiveAt = Math.max(lastMsgTs, lastTopicTs, Number(st.lastAiReplyAt) || 0, Number(st.lastIncomingAt) || 0);
    const searchCorpus = [
      `${groupPlat === 'wechat' ? '微信群' : '群'}${groupId}`,
      ...topics.map((t) => t.text),
      ...recent.slice(-8).map((x) => String(x.plain || x.text || '')),
    ].join(' ');

    candidates.push({
      kind: 'group',
      groupPlat,
      groupId,
      st,
      recent,
      topics,
      impressions,
      userNames,
      lastActiveAt,
      searchCorpus,
    });
  }

  // 主人跨端私聊记忆互通（QQ私聊 ↔ 微信私聊 ↔ 桌面萌宠）
  if (crossPlatformOwner && Array.isArray(privateEntries)) {
    for (const pEntry of privateEntries) {
      const pKey = String(pEntry?.key ?? '').trim();
      const st = pEntry?.state;
      if (!pKey || !st || typeof st !== 'object') continue;
      if (pKey.toLowerCase() === rawPrivKey.toLowerCase()) continue;
      let pPlat = '';
      let pUid = '';
      let channelLabel = '';
      let selfWho = '你';
      let peerFallback = '主人';
      if (/^desktop:pet$/i.test(pKey)) {
        if (isDesktopPetKey) continue;
        pPlat = 'desktop';
        pUid = cleanOwnerQq || 'desktop_owner';
        channelLabel = '桌面萌宠';
        selfWho = '你(桌宠)';
        peerFallback = '主人(桌宠)';
      } else {
        const pm = /^(?:(qq|wechat):)?private:(\d+)$/i.exec(pKey);
        if (!pm) continue;
        pPlat = (pm[1] || 'qq').toLowerCase();
        pUid = pm[2];
        if (pPlat === targetPlat && pUid === targetUid) continue;
        const verifiedOwner = pEntry.isOwner === true
          || (pPlat === 'qq' && cleanOwnerQq && pUid === cleanOwnerQq)
          || (pPlat === 'wechat' && cleanOwnerWx && pUid === cleanOwnerWx);
        if (!verifiedOwner) continue;
        channelLabel = pPlat === 'wechat' ? `微信私聊 ${pUid}` : `QQ私聊 ${pUid}`;
        selfWho = pPlat === 'wechat' ? '你(微信)' : '你(QQ)';
        peerFallback = pPlat === 'wechat' ? '主人(微信)' : '主人(QQ)';
      }
      const recent = recentForSummary(st.recentMessages, isOwner);
      const topics = Array.isArray(st.activeTopics) ? st.activeTopics.filter((t) => t && t.text) : [];
      if (recent.length === 0 && topics.length === 0) continue;
      const lastMsgTs = recent.length ? (Number(recent[recent.length - 1]?.time) || 0) : 0;
      const lastTopicTs = topics.reduce((mx, t) => Math.max(mx, Number(t.lastMentionAt) || 0), 0);
      const lastActiveAt = Math.max(lastMsgTs, lastTopicTs, Number(st.lastAiReplyAt) || 0, Number(st.lastIncomingAt) || 0);
      const searchCorpus = [
        channelLabel,
        ...topics.map((t) => t.text),
        ...recent.slice(-8).map((x) => String(x.plain || x.text || '')),
      ].join(' ');
      candidates.push({
        kind: 'owner_dm',
        groupPlat: pPlat,
        groupId: pUid,
        channelLabel,
        selfWho,
        peerFallback,
        st,
        recent,
        topics,
        impressions: {},
        userNames: new Set(),
        lastActiveAt,
        searchCorpus,
      });
    }
  }

  if (candidates.length === 0) return '';

  // 结合 BM25 话题相关度与最近活跃时间筛选出最相关的前 N 个跨端会话/群聊
  const pickedGroups = selectHybridMemories(candidates, {
    queryText: String(contextQuery || '').trim(),
    limit: groupLimit,
    getText: (g) => g.searchCorpus,
    getDocumentKey: (g) => g.st,
    isPinned: () => false,
    getTime: (g) => g.lastActiveAt,
  });

  const blocks = [];
  for (const g of pickedGroups) {
    if (firstBlockOnly && blocks.length) break;
    const age = formatAgeBrief(g.lastActiveAt, nowMs);
    const titlePrefix = g.kind === 'owner_dm'
      ? g.channelLabel
      : `${g.groupPlat === 'wechat' ? '微信群' : '群'} ${g.groupId}`;
    const subLines = [`[${titlePrefix}${age ? ` · 最近活跃 ${age}` : ''}]`];

    // 1. 话题摘要（最多 2 条）
    if (g.topics.length > 0) {
      const topTopics = selectHybridMemories(g.topics, {
        queryText: String(contextQuery || '').trim(),
        limit: 2,
        getText: (t) => `${t.text} ${t.pendingQuestion || ''}`,
        isPinned: () => false,
        getTime: (t) => Number(t.lastMentionAt) || 0,
      });
      const topicStr = topTopics
        .map((t) => compactOneLine(sanitize(t.text), 48))
        .filter(Boolean)
        .join('；');
      if (topicStr) subLines.push(`  话题：${topicStr}`);
    }

    // 2. 非主人时附加猫猫对该用户本人在该群的印象
    if (!isOwner && g.kind !== 'owner_dm') {
      const impHits = [];
      for (const [name, rec] of Object.entries(g.impressions)) {
        if (name === targetUid || g.userNames.has(name)) {
          const note = compactOneLine(sanitize(typeof rec === 'string' ? rec : (rec?.note || '')), 60);
          if (note) impHits.push(`${sanitize(name)}(${note})`);
        }
      }
      if (impHits.length > 0) {
        subLines.push(`  群内印象：${impHits.slice(0, 2).join('；')}`);
      }
    }

    // 3. 近期消息精简摘录
    let pickedMsgs = [];
    if (isOwner) {
      pickedMsgs = g.recent.slice(-msgLimit);
    } else {
      // 普通群友：只取他自己说的话，以及紧接在他之后的猫猫回复（防泄露群内其他路人对话）
      const rel = [];
      for (let i = 0; i < g.recent.length; i += 1) {
        const cur = g.recent[i];
        const isTargetUser = !cur.isSelf && String(cur.userId ?? cur.senderId ?? '') === targetUid;
        if (isTargetUser) {
          rel.push(cur);
          const next = g.recent[i + 1];
          if (next && next.isSelf) {
            rel.push(next);
            i += 1;
          }
        }
      }
      pickedMsgs = rel.slice(-msgLimit);
    }

    for (const msg of pickedMsgs) {
      let who = g.kind === 'owner_dm' ? g.selfWho : '你(群里)';
      if (!msg.isSelf) {
        if (g.kind === 'owner_dm') {
          const baseName = compactOneLine(sanitize(msg.sender || g.peerFallback), 18) || g.peerFallback;
          who = `${baseName}[主人]`;
        } else {
          const baseName = compactOneLine(sanitize(msg.sender || '群友'), 18) || '群友';
          const uid = String(msg.userId ?? msg.senderId ?? '').trim();
          const isMsgOwner = Boolean(msg.isOwner || (uid && (uid === resolvedOwnerUid || ownerUidSet.has(uid))));
          const isTargetSelf = Boolean(uid && uid === targetUid);
          let roleTag = '';
          if (isTargetSelf && isMsgOwner) roleTag = '[主人/当前私聊对象]';
          else if (isTargetSelf) roleTag = '[当前私聊对象]';
          else if (isMsgOwner) roleTag = '[主人]';
          who = uid ? `${baseName}(${uid})${roleTag}` : `${baseName}${roleTag}`;
        }
      }
      const body = compactOneLine(sanitize(msg.plain || msg.text || ''), 64);
      if (body) subLines.push(`  - ${who}：${body}`);
    }

    if (subLines.length > 1) {
      blocks.push(subLines.join('\n'));
    }
  }

  if (blocks.length === 0) return '';

  const header = isOwner
    ? '【跨端与跨群近期记忆（主人视野 · 以下是你在QQ/微信/桌宠与各群刚聊过的内容，共用同一颗猫猫脑子）】'
    : '【共同群聊记忆（你与对方在共同群里的近期互动与印象；绝不提及对方不在的其他群）】';

  const joined = `${header}\n${blocks.join('\n')}`;
  if (joined.length <= charBudget) return joined;
  return `${joined.slice(0, charBudget - 1)}…`;
}

const TRANSIENT_STATE_RE = /(?:刚吃完|刚吃过|正在吃|准备吃|饿了|好饿|困了|好困|刚醒|刚起床|准备睡|要睡了|去睡觉|在上班|在摸鱼|去洗澡|刚洗完澡|刚到家|在路上|在回家|发烧了|感冒中|刚下班|刚下课|刚才在|刚刚在)/;
const LONG_TERM_GUARD_RE = /(?:经常|每天|总是|习惯|一直|喜欢|讨厌|老家|生日|工作是|职业|住址)/;

/**
 * 识别属于短期瞬时状态（吃饭/犯困/通勤等）的记忆文本，避免长期误当永久事实召回。
 */
export function isShortTermStateFact(text = '') {
  const s = String(text ?? '').trim();
  if (!s) return false;
  if (LONG_TERM_GUARD_RE.test(s)) return false;
  return TRANSIENT_STATE_RE.test(s);
}

/**
 * 计算记忆时间衰减系数：
 * - 核心置顶（importance >= 5）永久不衰减 (= 1)
 * - 短期瞬时状态：12h 半衰期，超过 36h TTL 归零淘汰
 * - 常规记忆：45 天温和半衰期，保底 0.35
 */
export function computeMemoryDecayFactor(updatedAt, nowMs = Date.now(), { isTransient = false, importance = 3 } = {}) {
  if (Number(importance) >= 5) return 1;
  const ts = Number(updatedAt) || 0;
  if (ts <= 0) return isTransient ? 0.5 : 0.85;
  const ageHours = Math.max(0, (nowMs - ts) / 3_600_000);
  if (isTransient) {
    if (ageHours > 36) return 0;
    return Math.max(0.15, Math.pow(0.5, ageHours / 12));
  }
  return Math.max(0.35, Math.pow(0.5, ageHours / (45 * 24)));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 初遇 30 天记忆保护分段概率：
 * - [0, 10) 天：90%
 * - [10, 20) 天：55%
 * - [20, 30) 天：30%
 * - 30 天及以后：0%（回归常规衰减与淘汰）
 */
export function computeFirstEraProtectionRate(deltaDays) {
  const d = Number(deltaDays);
  if (!Number.isFinite(d) || d < -0.05 || d >= 30) return 0;
  const clamped = Math.max(0, d);
  if (clamped < 10) return 0.9;
  if (clamped < 20) return 0.55;
  return 0.3;
}

/**
 * 基于 SHA-1 的确定性初遇 30 天记忆保护裁决（零随机抖动、可重放验证）。
 */
export function evaluateFirstEraProtection({
  ownerQq = '',
  firstMeetAt = 0,
  createdAt = 0,
  seed = '',
} = {}) {
  const cleanOwner = String(ownerQq ?? '').trim();
  const anchorTs = Number(firstMeetAt) || 0;
  const factTs = Number(createdAt) || 0;
  if (!cleanOwner || anchorTs <= 0 || factTs <= 0) {
    return { eligible: false, deltaDays: 0, rate: 0, bucketRatio: 1, protected: false };
  }
  const deltaDays = (factTs - anchorTs) / DAY_MS;
  const rate = computeFirstEraProtectionRate(deltaDays);
  if (rate <= 0) {
    return {
      eligible: false,
      deltaDays: Math.round(deltaDays * 1000) / 1000,
      rate: 0,
      bucketRatio: 1,
      protected: false,
    };
  }
  const digest = crypto
    .createHash('sha1')
    .update(`first_era:${cleanOwner}:${String(seed ?? '').trim()}`)
    .digest();
  const bucketRatio = digest.readUInt32BE(0) / 0x100000000;
  return {
    eligible: true,
    deltaDays: Math.round(Math.max(0, deltaDays) * 1000) / 1000,
    rate,
    bucketRatio: Math.round(bucketRatio * 10000) / 10000,
    protected: bucketRatio < rate,
  };
}

const CLARITY_LABELS = Object.freeze({
  vivid: '鲜明',
  clear: '清晰',
  fuzzy: '模糊',
  trace: '残影',
  expired: '已淡忘',
});

/**
 * 计算猫的记忆四档清晰度（vivid / clear / fuzzy / trace）：
 * - 综合时间衰减 baseDecay、重要度权重、被回想次数 hits 强化与初遇保护保底；
 * - ★5 置顶核心记忆恒为 vivid (1.0)；
 * - 近期或高频回想记忆落在 vivid (>=0.78) / clear (>=0.58)，保持完整原文注入；
 * - 久未触达记忆自然退化为 fuzzy (0.42..0.58) 或 trace (<0.42)，经 <lookup/> 回想命中后可重新升温。
 */
export function computeMemoryClarity(fact, nowMs = Date.now()) {
  const imp = Math.min(5, Math.max(1, Math.round(Number(fact?.importance) || 3)));
  const hits = Math.max(1, Math.round(Number(fact?.hits) || 1));
  const updatedAt = Number(fact?.updated_at ?? fact?.updatedAt)
    || Number(fact?.created_at ?? fact?.createdAt)
    || 0;
  const firstEraProtected = Boolean(fact?.first_era || fact?.firstEra || fact?.firstEraProtected);
  const content = String(fact?.content ?? '').trim();
  if (imp >= 5) {
    return {
      tier: 'vivid',
      label: CLARITY_LABELS.vivid,
      retentionScore: 1,
      baseDecay: 1,
      firstEraProtected,
    };
  }
  const baseDecay = computeMemoryDecayFactor(updatedAt, nowMs, {
    isTransient: isShortTermStateFact(content),
    importance: imp,
  });
  if (baseDecay <= 0) {
    return {
      tier: 'expired',
      label: CLARITY_LABELS.expired,
      retentionScore: 0,
      baseDecay: 0,
      firstEraProtected,
    };
  }
  const impDelta = (imp - 3) * 0.08;
  const hitBonus = Math.min(0.24, Math.max(0, hits - 1) * 0.06);
  const firstEraBonus = firstEraProtected ? 0.04 : 0;
  const floor = firstEraProtected ? 0.32 : 0.15;
  const retentionScore = Math.round(
    Math.min(1, Math.max(floor, baseDecay + impDelta + hitBonus + firstEraBonus)) * 10000,
  ) / 10000;
  let tier = 'trace';
  if (retentionScore >= 0.78) tier = 'vivid';
  else if (retentionScore >= 0.58) tier = 'clear';
  else if (retentionScore >= 0.42) tier = 'fuzzy';
  return {
    tier,
    label: CLARITY_LABELS[tier],
    retentionScore,
    baseDecay: Math.round(baseDecay * 10000) / 10000,
    firstEraProtected,
  };
}

function sanitizeLookupAttrQuery(raw) {
  return String(raw ?? '')
    .replace(/[<>&"'`\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 18);
}

/**
 * 为模糊/残影记忆提取用于 `<lookup type="memory" query="..."/>` 回想的紧凑线索词。
 */
export function extractMemoryLookupHint(fact) {
  const fk = sanitizeLookupAttrQuery(fact?.fact_key ?? fact?.factKey ?? '');
  if (fk) return fk;
  const content = String(fact?.content ?? '').trim();
  if (!content) return '旧记忆';
  const detail = tokenizeDetailed(content);
  const words = [...detail.wordTokens].filter((w) => [...w].length >= 2);
  if (words.length > 0) {
    return sanitizeLookupAttrQuery(words.slice(0, 2).join(' ')) || '旧记忆';
  }
  const bigrams = [...detail.bigramTokens];
  if (bigrams.length > 0) {
    return sanitizeLookupAttrQuery(bigrams.slice(0, 2).join(' ')) || '旧记忆';
  }
  return sanitizeLookupAttrQuery([...content].slice(0, 8).join('')) || '旧记忆';
}

/**
 * 按猫的记忆清晰度档位渲染提示词注入行：
 * - vivid / clear：完整呈现原始记忆事实；
 * - fuzzy：保留前半主干印象并折叠尾部细节，提示可通过 `<lookup type="memory" .../>` 回想；
 * - trace：仅保留主题残影线索，需主动 `<lookup/>` 才能找回完整细节并升温记忆。
 */
export function formatFactByClarity(fact, clarityOrNowMs = Date.now(), { dmTag = '', ownerTag = '' } = {}) {
  const content = String(fact?.content ?? '').trim();
  if (!content) return '';
  const clarity = (clarityOrNowMs && typeof clarityOrNowMs === 'object' && clarityOrNowMs.tier)
    ? clarityOrNowMs
    : computeMemoryClarity(fact, Number.isFinite(Number(clarityOrNowMs)) ? Number(clarityOrNowMs) : Date.now());
  if (clarity.tier === 'expired') return '';
  if (clarity.tier === 'vivid' || clarity.tier === 'clear') {
    return `- ${dmTag}${ownerTag}${content}`;
  }
  const chars = [...content];
  const hint = extractMemoryLookupHint(fact);
  if (clarity.tier === 'fuzzy') {
    const keepLen = chars.length <= 8
      ? Math.max(3, Math.ceil(chars.length * 0.5))
      : Math.max(5, Math.min(18, Math.ceil(chars.length * 0.45)));
    const head = chars.slice(0, keepLen).join('').replace(/[，,、；;：:\s]+$/u, '');
    return `- ${dmTag}${ownerTag}[模糊印象·细节记不太清，若需确认可输出 <lookup type="memory" query="${hint}"/> 回想] ${head}…`;
  }
  const rawKey = sanitizeLookupAttrQuery(fact?.fact_key ?? fact?.factKey ?? '');
  const cueLen = Math.max(3, Math.min(9, Math.ceil(chars.length * 0.28)));
  const topicCue = rawKey || chars.slice(0, cueLen).join('').replace(/[，,、；;：:\s]+$/u, '') || hint;
  return `- ${dmTag}${ownerTag}[记忆残影·好像有过「${topicCue}」这回事，细节想不起来了，可输出 <lookup type="memory" query="${hint}"/> 回想]`;
}

export function computeJaccardSimilarity(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * 多路 RRF 融合 + 时间衰减滤波 + MMR 最大边际相关性去重选择。
 * @template T
 * @param {Array<{ items: T[], weight?: number }>} rankLists
 * @param {{
 *   limit?: number,
 *   rrfK?: number,
 *   mmrLambda?: number,
 *   getId?: (item: T) => string | number,
 *   getText?: (item: T) => string,
 *   getDecay?: (item: T) => number,
 * }} [opts]
 * @returns {T[]}
 */
export function fuseRrfAndMmr(rankLists = [], opts = {}) {
  const limit = Math.max(0, Number(opts.limit) || 6);
  if (limit <= 0) return [];
  const rrfK = Math.max(1, Number(opts.rrfK) || 60);
  const mmrLambda = Math.min(1, Math.max(0, Number(opts.mmrLambda ?? 0.72)));
  const getId = typeof opts.getId === 'function' ? opts.getId : (x, idx) => x?.id ?? idx;
  const getText = typeof opts.getText === 'function' ? opts.getText : (x) => String(x?.content ?? x?.text ?? '');
  const getDecay = typeof opts.getDecay === 'function' ? opts.getDecay : () => 1;

  const entryMap = new Map();
  let orderCounter = 0;
  for (const listDef of (Array.isArray(rankLists) ? rankLists : [])) {
    const arr = Array.isArray(listDef?.items) ? listDef.items : [];
    const weight = Number(listDef?.weight ?? 1) || 1;
    for (let rank = 0; rank < arr.length; rank += 1) {
      const item = arr[rank];
      if (!item) continue;
      const key = String(getId(item, orderCounter));
      orderCounter += 1;
      let rec = entryMap.get(key);
      if (!rec) {
        const decay = Number(getDecay(item));
        rec = { key, item, rrfScore: 0, decay: Number.isFinite(decay) ? decay : 1 };
        entryMap.set(key, rec);
      }
      rec.rrfScore += weight / (rrfK + rank + 1);
    }
  }

  const candidates = [];
  let maxScore = 0;
  for (const rec of entryMap.values()) {
    if (rec.decay <= 0) continue;
    const score = rec.rrfScore * rec.decay;
    if (score > maxScore) maxScore = score;
    candidates.push({
      ...rec,
      score,
      tokens: new Set(tokenizeMultilingual(getText(rec.item))),
    });
  }
  if (!candidates.length) return [];

  const denom = maxScore > 0 ? maxScore : 1;
  for (const c of candidates) {
    c.normRel = c.score / denom;
  }

  const selected = [];
  const remaining = [...candidates];
  while (selected.length < limit && remaining.length > 0) {
    let bestIdx = 0;
    let bestMmr = -Infinity;
    for (let i = 0; i < remaining.length; i += 1) {
      const cand = remaining[i];
      let maxSim = 0;
      for (const picked of selected) {
        const sim = computeJaccardSimilarity(cand.tokens, picked.tokens);
        if (sim > maxSim) maxSim = sim;
      }
      const mmrScore = selected.length === 0
        ? cand.normRel
        : (mmrLambda * cand.normRel) - ((1 - mmrLambda) * maxSim);
      if (mmrScore > bestMmr) {
        bestMmr = mmrScore;
        bestIdx = i;
      }
    }
    const [chosen] = remaining.splice(bestIdx, 1);
    selected.push(chosen);
  }

  return selected.map((x) => x.item);
}
