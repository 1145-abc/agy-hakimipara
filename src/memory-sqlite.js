/**
 * SQLite 分层长期记忆 + 群友立体画像 + 夜间 Sleep 离线整理 (src/memory-sqlite.js)
 *
 * 基于 Node 22+ 原生内置 `node:sqlite`（零外部 C++ 编译依赖）：
 * - L0 `raw_events`：实时写入群聊与私聊消息流，自动保留最近窗口并在 Sleep 时裁剪；
 * - L1 `memory_facts` + `memory_facts_fts` (FTS5)：经质量门控过滤的客观事实与偏好，支持自动去重合并；
 * - L2 `member_profiles`：结合活跃度/互动亲密度/兴趣标签与印象文本的群友立体画像；
 * - 混合召回：SQLite FTS5 初筛 + `bm25-search.js` 中文二元分词 + 时间衰减重排；
 * - 夜间 Sleep 整理 (`runSleepConsolidation`)：凌晨离线合并重复事实、清除陈旧低权重噪音并从 L0 提取高频标签充实画像。
 */
import fs from 'node:fs';
import { Worker } from 'node:worker_threads';
import { createGroupEpisodes } from './group-episodes.js';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  computeJaccardSimilarity,
  computeMemoryClarity,
  computeMemoryDecayFactor,
  evaluateFirstEraProtection,
  formatFactByClarity,
  fuseRrfAndMmr,
  isShortTermStateFact,
  passesMemoryQueryGate,
  rankByBm25,
  selectHybridMemories,
  tokenizeMultilingual,
} from './bm25-search.js';
import { SENSITIVE_RE } from './sensitive.js';
import {
  AFFECTION_STAGES,
  DEFAULT_AFFECTION_CONFIG,
  computeAntiSpamMultiplier,
  computeDampedAffectionDelta,
  computeInactivityDecay,
  computeMoodMultiplier,
  computeStreakBonus,
  formatAffectionAttitudeLine,
  formatMultiDimAffectionPrompt,
  getAffectionBeijingDate,
  normalizeAffectionConfig,
  resolveActiveEmotionImprint,
  resolveCompositeRelationshipProfile,
  resolveAffectionStage,
  roundAffectionScore,
  roundDimensionScore,
} from './affection-system.js';
import {
  buildFactHooks,
  computeMoodCongruentBoost,
  createRecentInjectionTracker,
  expandQueryWithRecentContext,
  extractPromisesFromText,
  extractSelfFactsFromReply,
  formatSelfFactLine,
  getOppositeSelfCategory,
  groundSleepFact,
  hasPromiseCompletionCue,
  inferFactValence,
  isAskingAboutCatSelf,
  matchCompletedPromises,
  needsContextCorefExpansion,
  scoreDormantCandidate,
} from './cat-memory-v20.js';
import {
  computeMetMilestoneLine,
  computeNextSpecialDayOccurrence,
  describeSpecialDayCountdown,
  extractSpecialDaysFromText,
  getUpcomingMajorFestival,
} from './lunar-days.js';
import { WordGraph } from './word-graph.js';

export const MEMORY_SCHEMA_VERSION = 3;

/**
 * 为 SQLite FTS5 unicode61 构建无损 CJK 二元分词 + 英文数字词元索引串，
 * 解决原生 unicode61 对无空格连续中文按整句切词导致深层历史检索退化的问题。
 */
export function buildCjkFtsTerms(rawText = '') {
  const clean = String(rawText ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  if (!clean) return '';
  const tokens = tokenizeMultilingual(clean);
  if (!tokens.length) return '';
  return [...new Set(tokens)].join(' ');
}

const TRIVIAL_NOISE_RE = /^(?:[哈啊哦嗯哼啧呃额呵嘿嘻呀哇草艹卧槽牛批6？?！!。.、,~～]+|好的|收到|行吧|可以|确实|谢谢|晚安|早安|哈哈+|111+|[\d\s\p{P}]+)$/iu;

/**
 * 写入质量门控：拒绝过短水词、纯标点与含敏感凭据/路径的内容。
 */
const BOT_SELF_SPECULATION_RE = /(?:\[Bot提问(?:参考|上下文)-[^\]]*\]|我猜你|本喵猜|本猫猜|本喵觉得|本猫觉得|瞎猜|八成是|多半在|口胡|哼，才不是|喵呜~)/i;

/**
 * 记忆「防反馈防火墙」（Anti-Feedback Firewall）：
 * 在将对话流送入记忆提炼器前，严格剔除 Bot 自身随口编的傲娇吐槽、口癖与主观臆测，
 * 仅保留极短提问作为对话上下文对齐（且打上禁止提炼标签），彻底阻断「把自身幻觉写回长期事实账本」的自激循环。
 */
export function filterEventsWithAntiFeedbackFirewall(events = []) {
  const list = Array.isArray(events) ? events : [];
  const filtered = [];
  let droppedBotMessages = 0;
  let taggedBotQuestions = 0;
  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    const isSelf = Boolean(ev.isSelf || ev.is_self === 1);
    const rawText = String(ev.text ?? ev.plain ?? '').trim();
    if (!rawText) continue;
    if (!isSelf) {
      filtered.push(ev);
      continue;
    }
    if (BOT_SELF_SPECULATION_RE.test(rawText) || !/[?？]/.test(rawText) || rawText.length > 72) {
      droppedBotMessages += 1;
      continue;
    }
    taggedBotQuestions += 1;
    filtered.push({
      ...ev,
      isSelf: true,
      firewallContextOnly: true,
      text: `[Bot提问参考-严禁作为群友既定事实提炼] ${rawText.slice(0, 60)}`,
    });
  }
  return {
    events: filtered,
    droppedBotMessages,
    taggedBotQuestions,
  };
}

export function passesMemoryQualityGate(text) {
  const s = String(text ?? '').trim();
  if (s.length < 4 || s.length > 500) return false;
  if (TRIVIAL_NOISE_RE.test(s)) return false;
  if (SENSITIVE_RE.test(s)) return false;
  return true;
}

/**
 * 计算两个数值向量的余弦相似度（支持任意同维数组，异常返回 0）。
 */
export function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    const a = Number(vecA[i]) || 0;
    const b = Number(vecB[i]) || 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!Number.isFinite(denom) || denom <= 0) return 0;
  return Math.max(-1, Math.min(1, dot / denom));
}

function extractBigramsAndWords(text) {
  const low = String(text ?? '').toLowerCase().trim();
  const set = new Set();
  if (!low) return set;
  const words = low.match(/[a-z0-9_]{2,}/g);
  if (words) {
    for (const w of words) set.add(w);
  }
  const cjkRuns = low.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        set.add(run);
      } else {
        for (let i = 0; i < run.length - 1; i += 1) {
          set.add(run.slice(i, i + 2));
        }
      }
    }
  }
  return set;
}

function jaccardBigram(a, b) {
  const ta = extractBigramsAndWords(a);
  const tb = extractBigramsAndWords(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const x of ta) if (tb.has(x)) inter += 1;
  return inter / (ta.size + tb.size - inter);
}

const ZH_WORD_SEGMENTER = (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function')
  ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
  : null;

const EDGE_NOISE_CHARS = new Set([...'的了着过和与跟在把被给让从往向吗呢吧啊呀哦嗯我你他她它这那谁啥哪都也还又就才再已正刚常很太真挺蛮超最是还没无有去来打看买带玩做写说聊问想觉得新老大小个只条张次天年上中下前后高低好坏']);

const STOP_TAGS = new Set([
  '你们', '我们', '他们', '咱们', '大家', '自己', '别人', '这个', '那个', '怎么', '什么',
  '这么', '那么', '是不是', '有没有', '能不能', '要不要', '为什么', '干嘛', '在哪',
  '没有', '还是', '可以', '真的', '感觉', '觉得', '已经', '现在', '时候', '今天',
  '明天', '昨天', '后天', '前天', '本周', '上周', '下周', '这周', '今年', '明年', '去年',
  '早上', '上午', '中午', '下午', '晚上', '刚才', '刚刚', '以前', '之后', '然后', '现在',
  '哈哈', '哈哈哈', '确实', '不过', '就是', '因为', '所以', '而且', '如果', '虽然', '但是',
  '一下', '一点', '一个', '一些', '一样', '一直', '一起', '这样', '那样', '知道', '看到',
  '东西', '出来', '起来', '下去', '回去', '过来', '过去', '开始', '发现', '问题', '意思',
  '应该', '可能', '大概', '估计', '其实', '反正', '居然', '竟然', '好像', '简直', '直接',
  '分析一下', '看一下', '看看', '试试', '说说', '聊聊', '问问', '搞一下', '弄一下', '等一下',
  '哈基米', '哈基', '基米', '猫猫', '猫娘', '星空猫娘', '双子星猫', '极其星芒猫', '双子', '群友', '群里', '私聊', '视频', '图片', '消息', '表情', '动画表情',
  '群主', '管理', '管理员', '红包', '撤回', '转发', '合并转发', '视屏', '截图', '小心', '注意',
  'gt', 'lt', 'amp', 'nbsp', 'quot', 'apos', 'cq', 'at', 'face', 'image', 'record', 'reply', 'json', 'xml', 'http', 'https', 'www', 'com', 'cn', 'net',
]);

const AUTO_RULE_RELATIONS = new Set([
  '私聊好友',
  '私聊常联系好友',
  '私聊认识的好友',
  '高频互动活跃群友',
  '熟识群友',
  '群里冒泡群友',
  '群聊成员',
]);

const GENERIC_HONORIFICS = new Set([
  '大哥', '二哥', '三哥', '老哥', '小哥', '表哥', '堂哥', '帅哥', '哥哥',
  '大姐', '小姐', '老姐', '学姐', '师姐', '姐姐',
  '老大', '老板', '老师', '大神', '大佬', '大爷', '大叔', '大妈', '大家', '大伙', '大师', '大夫', '大学', '大概', '大多', '大圣归来',
  '老夫', '老子', '老婆', '老公', '老铁', '老乡', '老人', '老实', '老是',
  '小弟', '小妹', '小孩', '朋友', '小心', '小时', '小说', '小红书', '小红车', '小黑盒', '小本本',
  '阿姨', '阿婆', '阿公', '阿猫', '阿狗',
]);

function stripChatMarkupForAnalysis(raw = '') {
  return String(raw ?? '')
    .replace(/&(?:gt|lt|amp|quot|nbsp|apos);/gi, ' ')
    .replace(/&#x?[0-9a-f]+;/gi, ' ')
    .replace(/\[CQ:[^\]]+\]/gi, ' ')
    .replace(/\[(?:图片|视频|语音|表情|动画表情|合并转发|文件|红包|卡片消息)\]/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/@[^\s@]{1,32}/g, ' ');
}

function isCleanTagToken(raw) {
  const w = String(raw || '').trim().toLowerCase();
  if (!w || w.length < 2) return false;
  if (STOP_TAGS.has(w)) return false;
  // 拒绝以结构助词、连词、介词或语气词开头/结尾的碎片（如「的xx」「xx的」「友和圣哥的」）
  if (/^[的和与跟在把被给让对从往向了着过吗呢吧啊呀哦嗯]/.test(w) || /[的和与跟在把被给让对从往向了着过吗呢吧啊呀哦嗯]$/.test(w)) return false;
  // 拒绝中文词内部夹带结构助词/连词导致的机械断句残片（如「圣哥的女朋」「友和圣哥的」）
  if (/^[\u4e00-\u9fff]+$/.test(w) && /[的了着过和]/.test(w)) return false;
  // 拒绝明显残缺的动词短语与带指代词的碎片（如「分析一下这」「看一下」「什么的」）
  if (/(?:一下|一下这|一下那|的是|了的|吗的|的吗|这玩意)$/.test(w)) return false;
  if (/^(?:分析|看看|怎么|为啥|啥时候|这是|那是|那个)/.test(w) && w.length <= 5) return false;
  if (/^\d+$/.test(w)) return false;
  return true;
}

function extractInterestTagsFromTexts(texts = [], limit = 6) {
  const freq = new Map();
  const countToken = (token) => {
    const w = String(token || '').trim().toLowerCase();
    if (!w || !isCleanTagToken(w)) return;
    freq.set(w, (freq.get(w) || 0) + 1);
  };
  for (const raw of texts) {
    const s = stripChatMarkupForAnalysis(raw);
    // 按标点与常见虚词切块，绝不跨「的/和/了」等边界拼词
    const chunks = s.split(/[的了着过和与跟在把被给让吗呢吧啊呀哦嗯，。！？、,.!?;；:："'“”‘’（）()【】《》<>\/\\|+\s]+/);
    for (const chunk of chunks) {
      if (!chunk) continue;
      const tokens = ZH_WORD_SEGMENTER
        ? [...ZH_WORD_SEGMENTER.segment(chunk)].filter((seg) => seg.isWordLike).map((seg) => seg.segment.trim())
        : [chunk];
      for (const t of tokens) {
        if (/^[a-zA-Z][a-zA-Z0-9_-]{1,13}$/.test(t)) countToken(t);
      }
      if (ZH_WORD_SEGMENTER) {
        // 词边界对齐短语：按分词边界拼接连续 1~4 个汉字词元，兼容未知音译名/专有名词（如「瓦罗兰特」「黑神话悟空」）
        for (let i = 0; i < tokens.length; i += 1) {
          if (!/^[\u4e00-\u9fff]+$/.test(tokens[i])) continue;
          if (EDGE_NOISE_CHARS.has(tokens[i]) || STOP_TAGS.has(tokens[i])) continue;
          let combined = '';
          for (let j = i; j < tokens.length && j < i + 4; j += 1) {
            const tk = tokens[j];
            if (!/^[\u4e00-\u9fff]+$/.test(tk)) break;
            if (STOP_TAGS.has(tk)) break;
            combined += tk;
            if (combined.length > 6) break;
            if (j > i && EDGE_NOISE_CHARS.has(tk)) continue;
            if (combined.length >= 2) countToken(combined);
          }
        }
      } else {
        const matches = chunk.match(/^[\u4e00-\u9fff]{2,5}$|^[a-zA-Z][a-zA-Z0-9_-]{1,13}$/g) || [];
        for (const m of matches) countToken(m);
      }
    }
  }
  const cands = [...freq.entries()]
    .filter(([, cnt]) => cnt >= 2)
    .sort((a, b) => (b[1] - a[1]) || (b[0].length - a[0].length));
  // 子串归并：若短碎片只是同频/高频长专有名词的子串（如「罗兰」被「瓦罗兰特」包含），只保留完整长词
  const kept = [];
  for (const [w, cnt] of cands) {
    const shadowed = cands.some(([lw, lcnt]) => lw !== w && lw.length > w.length && lw.includes(w) && cnt <= Math.ceil(lcnt * 1.1));
    if (!shadowed) kept.push(w);
    if (kept.length >= limit) break;
  }
  return kept;
}

/**
 * 从带花体边框、括号备注或修仙/等级尾巴的昵称中提取核心词根与单字根（用于上下文检索与称呼派生）。
 */
function extractNicknameRoots(nickname = '') {
  const clean = sanitizeDisplayName(nickname, 40);
  if (!clean) return { phrases: [], chars: [] };
  // 优先取花体符号或括号前的首段主昵称（如「༺圣子喵喵༻炼气五层183.9」->「圣子喵喵」）
  const bracketMatch = /[༺༻〖〗【】「」『』《》‹›«»]([\u4e00-\u9fffA-Za-z0-9_]{1,12})[༺༻〖〗【】「」『』《》‹›«»]/.exec(clean);
  const basePart = bracketMatch
    ? bracketMatch[1]
    : clean.split(/[（(【\[|｜·•—\-~～]/)[0].replace(/(?:炼气|筑基|金丹|元婴|化神|渡劫|大乘|飞升|[lvLV]\.?\d+|\d+(?:\.\d+)?).*$/, '');
  const cjkRuns = (basePart || clean).match(/[\u4e00-\u9fff]{1,8}/g) || [];
  const phrases = [];
  const chars = [];
  const COMMON_DECOR_CHARS = new Set([...'的了是一人大小老阿哥姐神爷总喵猫狗子儿仙圣魔君王皇星月风花雪雨云水火山海天']);
  for (const run of cjkRuns) {
    if (run.length >= 2 && run.length <= 6) phrases.push(run);
    if (run.length >= 3) phrases.push(run.slice(0, 2));
    for (const ch of run) {
      if (!chars.includes(ch) && !['的', '了', '是', '一', '我', '你', '他', '她'].includes(ch)) {
        chars.push(ch);
      }
    }
  }
  // 把首字排在最前（中文外号最常取首字派生，如「圣子喵喵」->「圣哥 / 大圣」）
  return {
    phrases: [...new Set(phrases)].slice(0, 4),
    chars: chars.slice(0, 4),
    decorSet: COMMON_DECOR_CHARS,
  };
}

/**
 * 从群友/机器人上下文互动与本人自述中提取该成员的常用称呼/外号（如「圣哥」「大圣」）。
 */
function extractMemberAliasesFromContext({
  nickname = '',
  ownTexts = [],
  contextEvents = [],
  limit = 6,
} = {}) {
  const cleanNick = sanitizeDisplayName(nickname, 40);
  const { phrases, chars } = extractNicknameRoots(cleanNick);
  const scores = new Map();
  const bump = (alias, weight = 1) => {
    const a = String(alias || '').trim().slice(0, 16);
    if (!a || a.length < 2 || a === cleanNick) return;
    if (GENERIC_HONORIFICS.has(a) || STOP_TAGS.has(a.toLowerCase())) return;
    if (/^(?:哈基米|猫猫|猫娘|群主|管理员|机器人)$/.test(a)) return;
    scores.set(a, (scores.get(a) || 0) + weight);
  };

  // 1. 本人明确自称
  for (const raw of ownTexts) {
    const s = stripChatMarkupForAnalysis(raw);
    const m = /(?:大家都?叫我|平时叫我|可以叫我|外号叫?|人称|自称)\s*[「“"']?([\u4e00-\u9fffA-Za-z0-9]{2,8})[」”"']?/.exec(s);
    if (m && m[1]) bump(m[1], 4);
  }

  // 2. 群友或机器人在上下文里对 TA 的称呼派生（如昵称含「圣」->「圣哥」「大圣」「老圣」「小圣」）
  if (chars.length > 0 || phrases.length > 0) {
    const candidateForms = new Set();
    for (const p of phrases) {
      if (p.length >= 2 && p !== cleanNick) candidateForms.add(p);
    }
    for (const ch of chars) {
      for (const suf of ['哥', '姐', '总', '神', '佬', '爷', '叔', '宝', '酱', '师', '老师', '老板']) {
        candidateForms.add(`${ch}${suf}`);
      }
      for (const pre of ['大', '小', '老', '阿']) {
        candidateForms.add(`${pre}${ch}`);
      }
    }
    for (const ev of contextEvents) {
      const txt = stripChatMarkupForAnalysis(ev?.text || '');
      if (!txt) continue;
      // 非机器人群友的真实称呼权重更高（2 分），机器人顺着群友喊的称呼给 1 分
      const w = ev?.isSelf ? 1 : 2;
      for (const cand of candidateForms) {
        if (GENERIC_HONORIFICS.has(cand)) continue;
        if (!txt.includes(cand)) continue;
        // 防止「朝圣」「神圣」「圣诞」「大圣归来」之类普通词汇误判为称呼「大圣」
        if (cand.length === 2 && txt.includes(`${cand}归来`)) continue;
        bump(cand, w);
      }
    }
  }

  return [...scores.entries()]
    .filter(([, sc]) => sc >= 3) // 至少被群友叫过 2 次（4分）或 1次群友+1次机器人（3分）或机器人多次确认
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name)
    .slice(0, limit);
}

export function extractMemberFactsFromTexts(texts = [], limit = 5) {
  const out = [];
  const seen = new Set();
  const pushFact = (content, category, factKey, kind = 'fact') => {
    const c = String(content || '').trim().slice(0, 120);
    if (!c || c.length < 5 || seen.has(c)) return;
    if (!passesMemoryQualityGate(c)) return;
    if (/token|password|apikey|密钥|密码/i.test(c)) return;
    seen.add(c);
    out.push({ content: c, category, factKey, kind });
  };
  for (const raw of texts) {
    const s = stripChatMarkupForAnalysis(raw).replace(/\s+/g, ' ').trim();
    if (!s || s.length > 160) continue;
    let m = s.match(/我(?:很|超|特别|蛮|比较|挺|最)?喜欢([^\n，。！？,.!?；;]{2,20})/);
    if (m && m[1] && !/^(?:你|他|她|它|这|那|什么|哪个)/.test(m[1].trim())) {
      pushFact(`喜欢 ${m[1].trim()}`, '喜好', '');
    }
    m = s.match(/我(?:最近|平时|每天|经常|一般|老是)?(?:在|常)(?:玩|看|用|学|做|写|追)([^\n，。！？,.!?；;]{2,20})/);
    if (m && m[1] && !/^(?:这|那|什么|啥)/.test(m[1].trim())) {
      pushFact(`平时常接触 ${m[1].trim()}`, '生活', '');
    }
    m = s.match(/我不?(?:太)?(?:爱|喜欢)吃([^\n，。！？,.!?；;]{1,14})/);
    if (m && m[1]) {
      const neg = m[0].includes('不');
      pushFact(`${neg ? '不太吃 ' : '爱吃 '}${m[1].trim()}`, '喜好', '');
    }
    if (/(?:我女朋友|女朋友说的|陪女朋友|跟女朋友)/.test(s)) {
      pushFact('有女朋友', '关系', '情感.状态');
    } else if (/(?:我男朋友|男朋友说的|陪男朋友|跟男朋友)/.test(s)) {
      pushFact('有男朋友', '关系', '情感.状态');
    } else if (/(?:我老婆|陪老婆|跟老婆)/.test(s)) {
      pushFact('已婚（常提到老婆）', '关系', '情感.状态');
    }
    m = s.match(/(?:我家|养了?(?:一只|两只)?|带)(宠物狗|宠物猫|猫猫|小狗|小猫|修勾|布偶|银渐层|金毛|柴犬|柯基)/);
    if (m && m[1]) {
      pushFact(`养有宠物（${m[1]}）`, '生活', '');
    }
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}

/**
 * WeFlow 风格客观行为与互动画像指标（0 Token 实时统计）。
 */
function computeMemberBehaviorStats({ ownEvents = [], contextEvents = [], uid = '' } = {}) {
  const buckets = { 凌晨: 0, 上午: 0, 下午: 0, 晚间: 0, 深夜: 0 };
  const hourCounts = new Array(24).fill(0);
  const daySet = new Set();
  let timedCount = 0;
  let totalChars = 0;
  let textMsgCount = 0;
  let mediaMsgCount = 0;
  let atBotCount = 0;

  for (const ev of ownEvents) {
    const raw = String(ev?.text || '');
    if (/\[(?:图片|视频|表情|动画表情)\]/.test(raw)) mediaMsgCount += 1;
    if (/@哈基米|哈基米/.test(raw)) atBotCount += 1;
    const stripped = stripChatMarkupForAnalysis(raw).replace(/\s+/g, ' ').trim();
    if (stripped) {
      totalChars += stripped.length;
      textMsgCount += 1;
    }
    const ts = Number(ev?.createdAt ?? ev?.ts) || 0;
    if (ts > 0) {
      const d = new Date(ts);
      const h = d.getHours();
      hourCounts[h] += 1;
      timedCount += 1;
      daySet.add(`${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`);
      if (h >= 0 && h < 6) buckets.凌晨 += 1;
      else if (h >= 6 && h < 12) buckets.上午 += 1;
      else if (h >= 12 && h < 18) buckets.下午 += 1;
      else if (h >= 18 && h < 23) buckets.晚间 += 1;
      else buckets.深夜 += 1;
    }
  }

  let peakSlot = '';
  let peakHour = null;
  if (timedCount >= 2) {
    const topSlot = Object.entries(buckets).sort((a, b) => b[1] - a[1])[0];
    if (topSlot && topSlot[1] > 0) peakSlot = topSlot[0];
    let bestH = 0;
    for (let h = 1; h < 24; h += 1) {
      if (hourCounts[h] > hourCounts[bestH]) bestH = h;
    }
    if (hourCounts[bestH] > 0) peakHour = bestH;
  }

  const totalOwn = ownEvents.length;
  const avgLength = textMsgCount > 0 ? Math.round(totalChars / textMsgCount) : 0;
  const mediaRatio = totalOwn > 0 ? Math.round((mediaMsgCount / totalOwn) * 100) : 0;
  let styleLabel = '自然交流';
  if (totalOwn > 0) {
    if (avgLength <= 10) styleLabel = mediaRatio >= 35 ? '短句斗图派' : '短句快聊派';
    else if (avgLength <= 28) styleLabel = mediaRatio >= 35 ? '图文并茂派' : '日常畅聊派';
    else styleLabel = '长句深度表达';
  }

  let mentionedByOthersCount = 0;
  for (const ev of contextEvents) {
    if (String(ev?.userId || '') !== String(uid || '') && !ev?.isSelf) {
      mentionedByOthersCount += 1;
    }
  }

  const slotPercents = {};
  for (const [k, v] of Object.entries(buckets)) {
    slotPercents[k] = timedCount > 0 ? Math.round((v / timedCount) * 100) : 0;
  }

  return {
    sampleCount: totalOwn,
    activeDays: daySet.size,
    peakSlot,
    peakHour,
    buckets,
    slotPercents,
    avgLength,
    mediaRatio,
    styleLabel,
    atBotCount,
    mentionedByOthersCount,
  };
}

function summarizeActiveTimeSlot(timestamps = []) {
  if (!Array.isArray(timestamps) || !timestamps.length) return '';
  const buckets = { 凌晨: 0, 上午: 0, 下午: 0, 晚间: 0, 深夜: 0 };
  for (const ts of timestamps) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) continue;
    const h = new Date(n).getHours();
    if (h >= 0 && h < 6) buckets.凌晨 += 1;
    else if (h >= 6 && h < 12) buckets.上午 += 1;
    else if (h >= 12 && h < 18) buckets.下午 += 1;
    else if (h >= 18 && h < 23) buckets.晚间 += 1;
    else buckets.深夜 += 1;
  }
  const top = Object.entries(buckets).sort((a, b) => b[1] - a[1])[0];
  return top && top[1] >= 2 ? top[0] : '';
}

function readProtoVarint(buf, offset) {
  let val = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length && shift < 28) {
    const b = buf[pos++];
    val |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { val, next: pos };
    shift += 7;
  }
  return null;
}

function extractNtqqProtobufCardName(buf) {
  const candidates = buf[0] === 0x0a ? [1, 0] : [0];
  for (const start of candidates) {
    const outer = readProtoVarint(buf, start);
    if (!outer || outer.val <= 0 || outer.next >= buf.length) continue;
    if (buf[outer.next] !== 0x12) continue;
    const inner = readProtoVarint(buf, outer.next + 1);
    if (!inner || inner.val <= 0) continue;
    const end = inner.next + inner.val;
    if (end > buf.length || outer.next + outer.val < end) continue;
    const decoded = buf.subarray(inner.next, end).toString('utf8');
    if (decoded && !decoded.includes('\uFFFD')) return decoded;
  }
  return '';
}

export function sanitizeDisplayName(raw = '', maxLen = 40) {
  let str = String(raw ?? '');
  if (/[\u0000-\u001F]/.test(str)) {
    const extracted = extractNtqqProtobufCardName(Buffer.from(str, 'utf8'));
    if (extracted) str = extracted;
  }
  return str
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFFD]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizeProfileGroupId(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  if (low === 'private' || low === 'qq:private' || low.startsWith('private:') || low.startsWith('qq:private:')) return 'private';
  if (low === 'wechat:private' || low.startsWith('wechat:private:')) return 'wechat:private';
  const wcMatch = /^wechat:(?:group:)?(\d+)$/i.exec(s);
  if (wcMatch) return `wechat:${wcMatch[1]}`;
  const qqMatch = /^qq:(?:group:)?(\d+)$/i.exec(s);
  if (qqMatch) return qqMatch[1];
  return s.replace(/\D/g, '');
}

export function createSqliteMemoryEngine({
  stateDir = '',
  affectionConfig = DEFAULT_AFFECTION_CONFIG,
  getOwnerQq = null,
  getOwnerWechatId = null,
  getIdentityLinks = null,
  getMoodState = null,
  getRoleText = null,
  log = () => {},
} = {}) {
  fs.mkdirSync(stateDir, { recursive: true });
  const dbPath = path.join(stateDir, 'memory-v2.sqlite');
  const db = new DatabaseSync(dbPath);
  let closed = false;
  let affCfg = normalizeAffectionConfig(affectionConfig);
  const recentInjectionTracker = createRecentInjectionTracker();
  let hasSupersededFactsCache = null;

  function resolveOwnerQq() {
    try {
      const raw = typeof getOwnerQq === 'function' ? getOwnerQq() : getOwnerQq;
      const clean = String(raw ?? '').trim().replace(/^qq:(?:private:)?/i, '').replace(/\D/g, '');
      return /^\d{5,15}$/.test(clean) ? clean : '';
    } catch {
      return '';
    }
  }

  function resolveOwnerWechatId() {
    try {
      const raw = typeof getOwnerWechatId === 'function' ? getOwnerWechatId() : getOwnerWechatId;
      const clean = String(raw ?? '').trim().replace(/^wechat:(?:private:)?/i, '').replace(/\D/g, '');
      return /^\d{5,24}$/.test(clean) ? clean : '';
    } catch {
      return '';
    }
  }

  function isNumericUserUid(uid) {
    const s = String(uid || '').trim();
    return /^\d+$/.test(s) && s !== '0';
  }

  function isWechatGroupId(gid) {
    return String(gid || '').trim().toLowerCase().startsWith('wechat:');
  }

  function isPrivateProfileGroupId(gid) {
    return gid === 'private' || gid === 'wechat:private';
  }

  function formatProfileScope(gid, uid) {
    if (gid === 'wechat:private') return `wechat:private:${uid}`;
    if (gid === 'private') return `private:${uid}`;
    if (isWechatGroupId(gid)) return `wechat:group:${String(gid).slice('wechat:'.length)}`;
    return `group:${gid}`;
  }

  function resolveActiveIdentityLinks() {
    const ownerQq = resolveOwnerQq();
    const ownerWx = resolveOwnerWechatId();
    const out = [];
    const usedQq = new Set();
    const usedWx = new Set();
    if (ownerQq && ownerWx) {
      out.push({ id: '__owner__', label: '主人', qq: ownerQq, wechat: ownerWx, isOwner: true });
      usedQq.add(ownerQq);
      usedWx.add(ownerWx);
    }
    let rawList = [];
    try {
      const v = typeof getIdentityLinks === 'function' ? getIdentityLinks() : getIdentityLinks;
      if (Array.isArray(v)) rawList = v;
    } catch {}
    for (const item of rawList) {
      if (!item || typeof item !== 'object' || item.enabled === false) continue;
      const qq = String(item.qq ?? '').trim().replace(/^qq:(?:private:)?/i, '').replace(/\D/g, '');
      const wx = String(item.wechatResolved ?? item.wechat ?? '').trim().replace(/^wechat:(?:private:)?/i, '').replace(/\D/g, '');
      if (!isNumericUserUid(qq) || !isNumericUserUid(wx)) continue;
      if (!item.isOwner && ((ownerQq && qq === ownerQq) || (ownerWx && wx === ownerWx))) continue;
      if (usedQq.has(qq) || usedWx.has(wx)) continue;
      usedQq.add(qq);
      usedWx.add(wx);
      out.push({
        id: String(item.id || `link_${qq}_${wx}`).slice(0, 64),
        label: sanitizeDisplayName(String(item.label || ''), 32),
        qq,
        wechat: wx,
        isOwner: Boolean(item.isOwner),
      });
    }
    return out;
  }

  function findIdentityLink(uid, isWechat = false) {
    const clean = String(uid || '').trim();
    if (!isNumericUserUid(clean)) return null;
    const links = resolveActiveIdentityLinks();
    return links.find((l) => (isWechat ? l.wechat === clean : l.qq === clean)) || null;
  }

  function getIdentityCluster(uid, isWechat = false) {
    const clean = String(uid || '').trim();
    const wcFlag = isWechat ? 1 : 0;
    if (!clean) return { members: [], link: null };
    const link = findIdentityLink(clean, isWechat);
    const members = [{ uid: clean, wcFlag }];
    if (link) {
      const peerUid = isWechat ? link.qq : link.wechat;
      const peerWcFlag = isWechat ? 0 : 1;
      if (peerUid && !(peerUid === clean && peerWcFlag === wcFlag)) {
        members.push({ uid: peerUid, wcFlag: peerWcFlag });
      }
    }
    return { members, link };
  }

  function buildClusterWhereSql(members, uidCol = 'user_id', gidCol = 'group_id') {
    if (!Array.isArray(members) || !members.length) return { sql: '1 = 0', args: [] };
    const clauses = [];
    const args = [];
    for (const m of members) {
      clauses.push(
        m.wcFlag === 1
          ? `(${uidCol} = ? AND LOWER(${gidCol}) LIKE 'wechat:%')`
          : `(${uidCol} = ? AND LOWER(${gidCol}) NOT LIKE 'wechat:%')`,
      );
      args.push(m.uid);
    }
    return { sql: clauses.length === 1 ? clauses[0] : `(${clauses.join(' OR ')})`, args };
  }

  function isMergedOwner(uid, isWechat = false) {
    if (affCfg.mergeOwnerAffection === false) return false;
    const clean = String(uid || '').trim();
    if (!clean) return false;
    if (isWechat) {
      const ownerWx = resolveOwnerWechatId();
      return Boolean(ownerWx && clean === ownerWx);
    }
    const ownerQq = resolveOwnerQq();
    return Boolean(ownerQq && clean === ownerQq);
  }

  function isMergedUser(uid, isWechat = false) {
    const clean = String(uid || '').trim();
    if (!isNumericUserUid(clean)) return false;
    if (affCfg.mergeAllUserAffection !== false) return true;
    if (isMergedOwner(clean, isWechat)) return true;
    return Boolean(findIdentityLink(clean, isWechat));
  }

  function getAffectionConfig() {
    return { ...affCfg };
  }

  function setAffectionConfig(nextCfg = {}) {
    affCfg = normalizeAffectionConfig(nextCfg, affCfg);
    return getAffectionConfig();
  }

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS raw_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      group_id TEXT NOT NULL DEFAULT '',
      user_id TEXT NOT NULL DEFAULT '',
      nickname TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      is_self INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_raw_scope_time ON raw_events(scope, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_raw_group_user ON raw_events(group_id, user_id, created_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS raw_events_fts USING fts5(
      text,
      nickname,
      scope UNINDEXED,
      content='raw_events',
      content_rowid='id',
      tokenize='unicode61'
    );

    CREATE TRIGGER IF NOT EXISTS trg_raw_events_ai AFTER INSERT ON raw_events BEGIN
      INSERT INTO raw_events_fts(rowid, text, nickname, scope) VALUES (new.id, new.text, new.nickname, new.scope);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_raw_events_ad AFTER DELETE ON raw_events BEGIN
      INSERT INTO raw_events_fts(raw_events_fts, rowid, text, nickname, scope) VALUES ('delete', old.id, old.text, old.nickname, old.scope);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_raw_events_au AFTER UPDATE ON raw_events BEGIN
      INSERT INTO raw_events_fts(raw_events_fts, rowid, text, nickname, scope) VALUES ('delete', old.id, old.text, old.nickname, old.scope);
      INSERT INTO raw_events_fts(rowid, text, nickname, scope) VALUES (new.id, new.text, new.nickname, new.scope);
    END;

    CREATE TABLE IF NOT EXISTS memory_facts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL DEFAULT 'global',
      kind TEXT NOT NULL DEFAULT 'fact',
      content TEXT NOT NULL,
      importance INTEGER NOT NULL DEFAULT 3,
      hits INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_facts_scope_time ON memory_facts(scope, updated_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS memory_facts_fts USING fts5(
      content,
      scope UNINDEXED,
      content='memory_facts',
      content_rowid='id',
      tokenize='unicode61'
    );

    CREATE TRIGGER IF NOT EXISTS trg_facts_ai AFTER INSERT ON memory_facts BEGIN
      INSERT INTO memory_facts_fts(rowid, content, scope) VALUES (new.id, new.content, new.scope);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_facts_ad AFTER DELETE ON memory_facts BEGIN
      INSERT INTO memory_facts_fts(memory_facts_fts, rowid, content, scope) VALUES ('delete', old.id, old.content, old.scope);
    END;
    CREATE TABLE IF NOT EXISTS member_profiles (
      group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      nickname TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      msg_count INTEGER NOT NULL DEFAULT 0,
      interaction_count INTEGER NOT NULL DEFAULT 0,
      affinity INTEGER NOT NULL DEFAULT 0,
      last_seen_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (group_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_profiles_group_aff ON member_profiles(group_id, affinity DESC, last_seen_at DESC);
    CREATE INDEX IF NOT EXISTS idx_profiles_user_group ON member_profiles(user_id, group_id);

    CREATE TABLE IF NOT EXISTS sleep_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ran_at INTEGER NOT NULL,
      merged_facts INTEGER NOT NULL DEFAULT 0,
      pruned_facts INTEGER NOT NULL DEFAULT 0,
      updated_profiles INTEGER NOT NULL DEFAULT 0,
      trimmed_events INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS group_memories (
      scope TEXT PRIMARY KEY,
      summary TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS member_relations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL DEFAULT '',
      owner_uid TEXT NOT NULL DEFAULT '',
      target_uid TEXT NOT NULL DEFAULT '',
      target_name TEXT NOT NULL DEFAULT '',
      relation TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_relations_owner ON member_relations(owner_uid, scope);

    CREATE TABLE IF NOT EXISTS memory_audits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT '',
      target_id TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audits_time ON memory_audits(created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS memory_recalls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL DEFAULT '',
      speaker_id TEXT NOT NULL DEFAULT '',
      query TEXT NOT NULL DEFAULT '',
      hit_count INTEGER NOT NULL DEFAULT 0,
      preview TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_recalls_time ON memory_recalls(created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS memory_conflicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL DEFAULT '',
      owner_uid TEXT NOT NULL DEFAULT '',
      fact_key TEXT NOT NULL DEFAULT '',
      left_fact_id INTEGER NOT NULL,
      right_fact_id INTEGER NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      resolution TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      resolved_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_conflicts_status ON memory_conflicts(status, created_at DESC);

    CREATE TABLE IF NOT EXISTS memory_embeddings (
      fact_id INTEGER PRIMARY KEY,
      model TEXT NOT NULL DEFAULT '',
      dim INTEGER NOT NULL DEFAULT 0,
      vector_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mem_emb_model ON memory_embeddings(model, updated_at DESC);

    CREATE TABLE IF NOT EXISTS member_affection_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL DEFAULT '',
      group_id TEXT NOT NULL DEFAULT '',
      user_id TEXT NOT NULL DEFAULT '',
      nickname TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'llm',
      raw_delta REAL NOT NULL DEFAULT 0,
      applied_delta REAL NOT NULL DEFAULT 0,
      before_score REAL NOT NULL DEFAULT 0,
      after_score REAL NOT NULL DEFAULT 0,
      stage_key TEXT NOT NULL DEFAULT '',
      stage_label TEXT NOT NULL DEFAULT '',
      damped INTEGER NOT NULL DEFAULT 0,
      damper_note TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      date_str TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_affection_logs_user_date ON member_affection_logs(user_id, date_str, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_affection_logs_time ON member_affection_logs(created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS memory_dlq (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_type TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT '',
      group_id TEXT NOT NULL DEFAULT '',
      user_id TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      error_message TEXT NOT NULL DEFAULT '',
      retry_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_dlq_status ON memory_dlq(status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS memory_wiki (
      wiki_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      scope TEXT NOT NULL,
      title TEXT NOT NULL,
      markdown TEXT NOT NULL,
      fact_count INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_wiki_scope ON memory_wiki(scope, kind, updated_at DESC);

    CREATE TABLE IF NOT EXISTS memory_watermarks (
      scope TEXT PRIMARY KEY,
      last_event_id INTEGER NOT NULL DEFAULT 0,
      last_event_ts INTEGER NOT NULL DEFAULT 0,
      processed_batches INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
  `);

  function ensureColumns(table, columnDefs) {
    const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
    for (const [col, def] of columnDefs) {
      if (!cols.has(col)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
      }
    }
  }

  ensureColumns('memory_facts', [
    ['category', "TEXT NOT NULL DEFAULT '其他'"],
    ['fact_key', "TEXT NOT NULL DEFAULT ''"],
    ['event_date', "TEXT NOT NULL DEFAULT ''"],
    ['owner_uid', "TEXT NOT NULL DEFAULT ''"],
    ['visibility', "TEXT NOT NULL DEFAULT 'public'"],
    ['no_inject', 'INTEGER NOT NULL DEFAULT 0'],
    ['first_era', 'INTEGER NOT NULL DEFAULT 0'],
    ['archived', 'INTEGER NOT NULL DEFAULT 0'],
    ['superseded_by', 'INTEGER NOT NULL DEFAULT 0'],
    ['hooks', "TEXT NOT NULL DEFAULT ''"],
    ['quote', "TEXT NOT NULL DEFAULT ''"],
    ['intrinsic_weight', 'INTEGER NOT NULL DEFAULT 0'],
    ['valence', 'REAL NOT NULL DEFAULT 0'],
    ['rolled_into', 'INTEGER NOT NULL DEFAULT 0'],
  ]);

  try {
    const rawTotal = Number(db.prepare(`SELECT COUNT(*) AS c FROM raw_events`).get()?.c) || 0;
    if (rawTotal > 0) {
      const ftsTotal = Number(db.prepare(`SELECT COUNT(*) AS c FROM raw_events_fts`).get()?.c) || 0;
      if (ftsTotal === 0) {
        db.exec(`INSERT INTO raw_events_fts(raw_events_fts) VALUES('rebuild');`);
      }
    }
  } catch (err) {
    log(`[memory-sqlite] 回填 raw_events_fts 失败: ${err?.message ?? err}`);
  }

  ensureColumns('member_profiles', [
    ['aliases_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['relation', "TEXT NOT NULL DEFAULT ''"],
    ['dm_nickname', "TEXT NOT NULL DEFAULT ''"],
    ['dm_relation', "TEXT NOT NULL DEFAULT ''"],
    ['dm_summary', "TEXT NOT NULL DEFAULT ''"],
    ['jokes_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['affinity_locked', 'INTEGER NOT NULL DEFAULT 0'],
    ['affinity_note', "TEXT NOT NULL DEFAULT ''"],
    ['affinity_updated_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['trust', 'REAL NOT NULL DEFAULT 0'],
    ['intimacy', 'REAL NOT NULL DEFAULT 0'],
    ['streak_days', 'INTEGER NOT NULL DEFAULT 0'],
    ['last_interaction_date', "TEXT NOT NULL DEFAULT ''"],
    ['emotion_imprint_json', "TEXT NOT NULL DEFAULT '{}'"],
    ['milestones_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['first_met_at', 'INTEGER NOT NULL DEFAULT 0'],
  ]);

  // 旧库只替换一次触发器。计数和时间戳变化无需重写 FTS，保留已有分词数据。
  const updateTrigger = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_facts_au'").get();
  if (!updateTrigger?.sql?.includes('old.content IS NOT new.content')) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_facts_au;
        CREATE TRIGGER trg_facts_au AFTER UPDATE ON memory_facts
            WHEN old.content IS NOT new.content OR old.scope IS NOT new.scope OR old.id IS NOT new.id BEGIN
          INSERT INTO memory_facts_fts(memory_facts_fts, rowid, content, scope) VALUES ('delete', old.id, old.content, old.scope);
          INSERT INTO memory_facts_fts(rowid, content, scope) VALUES (new.id, new.content, new.scope);
        END;
      `);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_kv_meta (
      meta_key TEXT PRIMARY KEY,
      meta_value TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS cat_self_facts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL DEFAULT 'global',
      category TEXT NOT NULL,
      subject_key TEXT NOT NULL,
      value TEXT NOT NULL,
      statement TEXT NOT NULL DEFAULT '',
      was_value TEXT NOT NULL DEFAULT '',
      hits INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(scope, category, subject_key)
    );
    CREATE INDEX IF NOT EXISTS idx_cat_self_facts_scope ON cat_self_facts(scope, updated_at DESC);

    CREATE TABLE IF NOT EXISTS cat_promises (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      owner_uid TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT 'owner',
      content TEXT NOT NULL,
      source_quote TEXT NOT NULL DEFAULT '',
      due_at INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open',
      notified_at INTEGER NOT NULL DEFAULT 0,
      completed_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cat_promises_open ON cat_promises(status, due_at ASC, scope);

    CREATE TABLE IF NOT EXISTS cat_special_days (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      owner_uid TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT '生日',
      calendar TEXT NOT NULL DEFAULT 'solar',
      year INTEGER NOT NULL DEFAULT 0,
      month INTEGER NOT NULL,
      day INTEGER NOT NULL,
      is_leap INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cat_special_days_scope ON cat_special_days(scope, owner_uid);

    CREATE TABLE IF NOT EXISTS cat_word_graphs (
      scope TEXT PRIMARY KEY,
      snapshot_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_facts_active_vis ON memory_facts(archived, scope, visibility, owner_uid);
    CREATE INDEX IF NOT EXISTS idx_facts_recall_date
      ON memory_facts(event_date,scope,owner_uid) WHERE archived=0 AND event_date<>'';
    CREATE INDEX IF NOT EXISTS idx_facts_recall_rank
      ON memory_facts(scope, importance DESC, updated_at DESC, visibility, owner_uid) WHERE archived = 0;
    CREATE INDEX IF NOT EXISTS idx_facts_recall_pinned
      ON memory_facts(scope, updated_at DESC, visibility, owner_uid)
      WHERE archived = 0 AND importance >= 5 AND COALESCE(no_inject, 0) = 0;
    CREATE INDEX IF NOT EXISTS idx_raw_events_scope_id ON raw_events(scope, id);
    CREATE INDEX IF NOT EXISTS idx_raw_events_group_id ON raw_events(group_id, id);

    CREATE VIRTUAL TABLE IF NOT EXISTS raw_events_seg_fts USING fts5(
      terms,
      tokenize='unicode61'
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_facts_seg_fts USING fts5(
      terms,
      tokenize='unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS trg_raw_events_seg_ad AFTER DELETE ON raw_events BEGIN
      DELETE FROM raw_events_seg_fts WHERE rowid = old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_memory_facts_seg_ad AFTER DELETE ON memory_facts BEGIN
      DELETE FROM memory_facts_seg_fts WHERE rowid = old.id;
    END;
  `);

  function getSchemaVersion() {
    if (closed) return 0;
    try {
      return Number(db.prepare('PRAGMA user_version').get()?.user_version) || 0;
    } catch {
      return 0;
    }
  }

  function createHotBackup({ reason = 'manual', maxBackups = 3 } = {}) {
    if (closed) return { ok: false, error: 'closed' };
    try {
      const backupsDir = path.join(stateDir, 'backups');
      fs.mkdirSync(backupsDir, { recursive: true });
      const curVer = getSchemaVersion();
      const safeReason = String(reason || 'manual').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 32) || 'manual';
      const fileName = `memory-v2.v${curVer}-${Date.now()}-${safeReason}.bak.sqlite`;
      const backupPath = path.join(backupsDir, fileName);
      const escapedPath = backupPath.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escapedPath}';`);
      const cap = Math.max(1, Math.min(20, Math.round(Number(maxBackups) || 3)));
      const files = fs.readdirSync(backupsDir)
        .filter((f) => /^memory-v2\..*\.bak\.sqlite$/i.test(f))
        .map((f) => {
          const full = path.join(backupsDir, f);
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(full).mtimeMs || 0; } catch {}
          return { name: f, full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
      for (const stale of files.slice(cap)) {
        try { fs.rmSync(stale.full, { force: true }); } catch {}
      }
      return { ok: true, backupPath, schemaVersion: curVer };
    } catch (err) {
      log(`[memory-sqlite] 热备份失败: ${err?.message ?? err}`);
      return { ok: false, error: err?.message ?? String(err) };
    }
  }

  try {
    const prevSchemaVer = getSchemaVersion();
    if (prevSchemaVer < MEMORY_SCHEMA_VERSION) {
      const existingDataCount = (
        (Number(db.prepare('SELECT COUNT(*) AS c FROM raw_events').get()?.c) || 0)
        + (Number(db.prepare('SELECT COUNT(*) AS c FROM memory_facts').get()?.c) || 0)
        + (Number(db.prepare('SELECT COUNT(*) AS c FROM member_profiles').get()?.c) || 0)
      );
      if (existingDataCount > 0) {
        createHotBackup({ reason: `migrate_v${prevSchemaVer}_to_v${MEMORY_SCHEMA_VERSION}` });
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec('DELETE FROM raw_events_seg_fts; DELETE FROM memory_facts_seg_fts;');
        const insRawSeg = db.prepare('INSERT INTO raw_events_seg_fts(rowid, terms) VALUES (?, ?)');
        const allEvents = db.prepare('SELECT id, nickname, text FROM raw_events').all();
        for (const ev of allEvents) {
          const terms = buildCjkFtsTerms(`${ev.nickname || ''} ${ev.text || ''}`);
          if (terms) insRawSeg.run(ev.id, terms);
        }
        const insFactSeg = db.prepare('INSERT INTO memory_facts_seg_fts(rowid, terms) VALUES (?, ?)');
        const allFacts = db.prepare('SELECT id, fact_key, hooks, content FROM memory_facts').all();
        for (const fc of allFacts) {
          const terms = buildCjkFtsTerms(`${fc.fact_key || ''} ${fc.hooks || ''} ${fc.content || ''}`);
          if (terms) insFactSeg.run(fc.id, terms);
        }
        db.exec(`PRAGMA user_version = ${MEMORY_SCHEMA_VERSION};`);
        db.exec('COMMIT');
      } catch (migErr) {
        try { db.exec('ROLLBACK'); } catch {}
        throw migErr;
      }
    }
  } catch (err) {
    log(`[memory-sqlite] Schema v${MEMORY_SCHEMA_VERSION} 迁移/CJK FTS 回填失败: ${err?.message ?? err}`);
  }

  // 清洗早期从协议端带入的 NTQQ 群名片 Protobuf 扩展字节与控制字符（如 □□□、$²、$®）
  try {
    const dirtyEvents = db.prepare(`SELECT id, group_id, user_id, nickname FROM raw_events WHERE nickname <> ''`).all();
    const stmtFixEventNick = db.prepare(`UPDATE raw_events SET nickname = ? WHERE id = ?`);
    const fixedByMember = new Map();
    for (const r of dirtyEvents) {
      if (/[\u0000-\u001F\u007F-\u009F\uFFFD]/.test(String(r.nickname || ''))) {
        const cn = sanitizeDisplayName(r.nickname, 40);
        if (cn !== r.nickname) {
          stmtFixEventNick.run(cn, r.id);
          if (cn && r.group_id && r.user_id) {
            fixedByMember.set(`${r.group_id}:${r.user_id}`, { gid: r.group_id, uid: r.user_id, nick: cn });
          }
        }
      }
    }
    const stmtSetCleanNick = db.prepare(`UPDATE member_profiles SET nickname = ? WHERE group_id = ? AND user_id = ?`);
    for (const item of fixedByMember.values()) {
      stmtSetCleanNick.run(item.nick, item.gid, item.uid);
    }
    const dirtyProfs = db.prepare(`SELECT group_id, user_id, nickname, dm_nickname FROM member_profiles`).all();
    const stmtFixNick = db.prepare(`UPDATE member_profiles SET nickname = ?, dm_nickname = ? WHERE group_id = ? AND user_id = ?`);
    for (const r of dirtyProfs) {
      const stripLegacyTail = (s) => sanitizeDisplayName(String(s || '').replace(/\$[\u00A0-\u00FF]+$/g, ''), 40);
      const cn = stripLegacyTail(r.nickname);
      const cdn = stripLegacyTail(r.dm_nickname);
      if (cn !== (r.nickname || '') || cdn !== (r.dm_nickname || '')) {
        stmtFixNick.run(cn, cdn, r.group_id, r.user_id);
      }
    }
  } catch {}

  function safeParseJsonArray(raw, maxLen = 12) {
    try {
      const parsed = JSON.parse(raw || '[]');
      return Array.isArray(parsed) ? parsed.slice(0, maxLen) : [];
    } catch {
      return [];
    }
  }

  function safeParseJsonObj(raw) {
    try {
      const parsed = JSON.parse(raw || '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function syncUserAffectionRows(uid, snapshot = {}, sourceGroupId = '') {
    const isWc = isWechatGroupId(sourceGroupId);
    if (closed || !isMergedUser(uid, isWc)) return 0;
    const cleanUid = String(uid).trim();
    const { members } = getIdentityCluster(cleanUid, isWc);
    const where = buildClusterWhereSql(members, 'user_id', 'group_id');
    const rows = db.prepare(`SELECT group_id, user_id FROM member_profiles WHERE ${where.sql}`).all(...where.args);
    if (!rows.length) return 0;
    const aff = roundAffectionScore(snapshot.affinity ?? 0);
    const tru = roundDimensionScore(snapshot.trust ?? 0);
    const intm = roundDimensionScore(snapshot.intimacy ?? 0);
    const locked = snapshot.affinity_locked ? 1 : 0;
    const note = String(snapshot.affinity_note || '').slice(0, 120);
    const updatedAt = Number(snapshot.affinity_updated_at) || 0;
    const streakDays = Math.max(0, Math.round(Number(snapshot.streak_days) || 0));
    const lastDate = String(snapshot.last_interaction_date || '').slice(0, 16);
    const impJson = typeof snapshot.emotion_imprint_json === 'string'
      ? snapshot.emotion_imprint_json
      : JSON.stringify(snapshot.emotion_imprint_json || {});
    const msJson = typeof snapshot.milestones_json === 'string'
      ? snapshot.milestones_json
      : JSON.stringify(Array.isArray(snapshot.milestones_json) ? snapshot.milestones_json : []);
    const res = db.prepare(`
      UPDATE member_profiles SET
        affinity = ?,
        trust = ?,
        intimacy = ?,
        affinity_locked = ?,
        affinity_note = ?,
        affinity_updated_at = ?,
        streak_days = ?,
        last_interaction_date = ?,
        emotion_imprint_json = ?,
        milestones_json = ?
      WHERE ${where.sql}
    `).run(aff, tru, intm, locked, note, updatedAt, streakDays, lastDate, impJson, msJson, ...where.args);
    return Number(res.changes) || 0;
  }

  function syncOwnerAffectionRows(uid, snapshot = {}, sourceGroupId = '') {
    return syncUserAffectionRows(uid, snapshot, sourceGroupId);
  }

  function mergeUserAffectionGroup(uid, isWechat = false) {
    const cleanUid = String(uid || '').trim();
    if (closed || !isNumericUserUid(cleanUid)) return { ok: true, mergedCount: 0 };
    const { members } = getIdentityCluster(cleanUid, isWechat);
    const where = buildClusterWhereSql(members, 'user_id', 'group_id');
    // 新索引按群号排列。同等条件下仍按原表 rowid 顺序选取锁定值、备注等，
    // 下方各跨群 LIMIT 1 查询也用相同的末位排序，不改变平台或身份条件。
    const rows = db.prepare(`SELECT * FROM member_profiles WHERE ${where.sql} ORDER BY rowid ASC`).all(...where.args);
    if (rows.length <= 1) return { ok: true, mergedCount: 0 };

    const lockedRows = rows.filter((r) => Boolean(r.affinity_locked));
    const authRow = lockedRows.length > 0
      ? lockedRows.sort((a, b) => (Number(b.affinity_updated_at) || 0) - (Number(a.affinity_updated_at) || 0))[0]
      : null;

    const bestAff = authRow
      ? roundAffectionScore(authRow.affinity)
      : Math.max(...rows.map((r) => roundAffectionScore(r.affinity)));
    const bestTrust = Math.max(...rows.map((r) => roundDimensionScore(r.trust)));
    const bestIntimacy = Math.max(...rows.map((r) => roundDimensionScore(r.intimacy)));
    const bestStreak = Math.max(...rows.map((r) => Number(r.streak_days) || 0));
    const dates = rows.map((r) => String(r.last_interaction_date || '')).filter(Boolean).sort();
    const bestDate = dates.length > 0 ? dates[dates.length - 1] : '';
    const latestAffTs = Math.max(...rows.map((r) => Number(r.affinity_updated_at) || 0));
    const bestNote = authRow
      ? String(authRow.affinity_note || '')
      : (rows.find((r) => String(r.affinity_note || '').trim())?.affinity_note || '');

    let latestImp = {};
    let latestImpAt = 0;
    for (const r of rows) {
      const imp = safeParseJsonObj(r.emotion_imprint_json);
      if (imp?.label && (Number(imp.createdAt) || 0) >= latestImpAt) {
        latestImp = imp;
        latestImpAt = Number(imp.createdAt) || 0;
      }
    }

    const msMap = new Map();
    for (const r of rows) {
      for (const m of safeParseJsonArray(r.milestones_json, 24)) {
        if (!m || !m.text) continue;
        const k = `${String(m.text).slice(0, 24)}:${Math.floor((Number(m.createdAt) || 0) / 60000)}`;
        if (!msMap.has(k)) msMap.set(k, m);
      }
    }
    const mergedMilestones = [...msMap.values()]
      .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
      .slice(-12);

    const changed = syncUserAffectionRows(cleanUid, {
      affinity: bestAff,
      trust: bestTrust,
      intimacy: bestIntimacy,
      affinity_locked: Boolean(authRow),
      affinity_note: bestNote,
      affinity_updated_at: latestAffTs,
      streak_days: bestStreak,
      last_interaction_date: bestDate,
      emotion_imprint_json: JSON.stringify(latestImp),
      milestones_json: JSON.stringify(mergedMilestones),
    }, isWechat ? 'wechat:merged' : '');
    return { ok: true, mergedCount: changed, affinity: bestAff, trust: bestTrust, intimacy: bestIntimacy };
  }

  function mergeOwnerAffectionNow() {
    if (closed || (affCfg.mergeOwnerAffection === false && affCfg.mergeAllUserAffection === false)) {
      return { ok: true, mergedCount: 0 };
    }
    const ownerQq = resolveOwnerQq();
    const ownerWx = resolveOwnerWechatId();
    if (ownerQq) return mergeUserAffectionGroup(ownerQq, false);
    if (ownerWx) return mergeUserAffectionGroup(ownerWx, true);
    return { ok: true, mergedCount: 0 };
  }

  function mergeAllUsersAffectionNow() {
    if (closed) return { ok: true, mergedUsers: 0, mergedCount: 0 };
    let mergedUsers = 0;
    let mergedCount = 0;
    const visitedClusters = new Set();
    for (const link of resolveActiveIdentityLinks()) {
      if (link.isOwner && affCfg.mergeOwnerAffection === false && affCfg.mergeAllUserAffection === false) continue;
      const cKey = `link:${link.qq}:${link.wechat}`;
      if (visitedClusters.has(cKey)) continue;
      visitedClusters.add(cKey);
      visitedClusters.add(`qq:${link.qq}`);
      visitedClusters.add(`wechat:${link.wechat}`);
      const r = mergeUserAffectionGroup(link.qq, false);
      if ((r.mergedCount || 0) > 0) {
        mergedUsers += 1;
        mergedCount += r.mergedCount || 0;
      }
    }
    if (affCfg.mergeAllUserAffection === false) {
      const owRes = mergeOwnerAffectionNow();
      if (mergedUsers === 0 && (owRes.mergedCount || 0) > 0) {
        mergedUsers = 1;
        mergedCount = owRes.mergedCount || 0;
      }
      return { ok: true, mergedUsers, mergedCount };
    }
    const dupUsers = db.prepare(`
      SELECT DISTINCT user_id
      FROM member_profiles
      GROUP BY user_id
      HAVING COUNT(*) > 1
    `).all();
    for (const row of dupUsers) {
      const uid = String(row?.user_id || '').trim();
      if (!isNumericUserUid(uid)) continue;
      let userSynced = 0;
      if (!visitedClusters.has(`qq:${uid}`)) {
        visitedClusters.add(`qq:${uid}`);
        userSynced += mergeUserAffectionGroup(uid, false).mergedCount || 0;
      }
      if (!visitedClusters.has(`wechat:${uid}`)) {
        visitedClusters.add(`wechat:${uid}`);
        userSynced += mergeUserAffectionGroup(uid, true).mergedCount || 0;
      }
      if (userSynced > 0) {
        mergedUsers += 1;
        mergedCount += userSynced;
      }
    }
    return { ok: true, mergedUsers, mergedCount };
  }

  function writeAudit(action, targetType, scope = '', targetId = '', detail = '', nowMs = Date.now()) {
    if (closed) return;
    try {
      db.prepare(`
        INSERT INTO memory_audits(action, target_type, scope, target_id, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        String(action || '').slice(0, 32),
        String(targetType || '').slice(0, 24),
        String(scope || '').slice(0, 64),
        String(targetId || '').slice(0, 64),
        String(detail || '').slice(0, 240),
        Number(nowMs) || Date.now(),
      );
      const cnt = Number(db.prepare(`SELECT COUNT(*) AS c FROM memory_audits`).get()?.c) || 0;
      if (cnt > 500) {
        const cut = db.prepare(`SELECT id FROM memory_audits ORDER BY id DESC LIMIT 1 OFFSET 499`).get();
        if (cut?.id) db.prepare(`DELETE FROM memory_audits WHERE id < ?`).run(cut.id);
      }
    } catch {}
  }

  const stmtInsertEvent = db.prepare(`
    INSERT INTO raw_events(scope, group_id, user_id, nickname, text, is_self, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtUpsertActivity = db.prepare(`
    INSERT INTO member_profiles(group_id, user_id, nickname, summary, tags_json, msg_count, interaction_count, affinity, last_seen_at, updated_at)
    VALUES (?, ?, ?, '', '[]', 1, ?, MIN(?, ?), ?, ?)
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      nickname = CASE WHEN excluded.nickname <> '' THEN excluded.nickname ELSE member_profiles.nickname END,
      msg_count = member_profiles.msg_count + 1,
      interaction_count = member_profiles.interaction_count + excluded.interaction_count,
      affinity = CASE
        WHEN COALESCE(member_profiles.affinity_locked, 0) = 1 THEN member_profiles.affinity
        WHEN member_profiles.affinity < 0 THEN member_profiles.affinity
        WHEN ? <= 0 OR member_profiles.affinity >= ? THEN member_profiles.affinity
        ELSE MIN(?, member_profiles.affinity + excluded.affinity)
      END,
      last_seen_at = MAX(member_profiles.last_seen_at, excluded.last_seen_at),
      updated_at = excluded.updated_at
  `);
  const stmtSelectScopeFacts = db.prepare(`
    SELECT id, scope, kind, category, fact_key, event_date, owner_uid, visibility, no_inject, COALESCE(first_era, 0) AS first_era, superseded_by, content, hooks, quote, importance, COALESCE(intrinsic_weight, 0) AS intrinsic_weight, COALESCE(valence, 0) AS valence, COALESCE(rolled_into, 0) AS rolled_into, hits, created_at, updated_at
    FROM memory_facts WHERE scope = ? AND archived = 0 ORDER BY updated_at DESC LIMIT 150
  `);
  const stmtInsertFact = db.prepare(`
    INSERT INTO memory_facts(scope, kind, category, fact_key, event_date, owner_uid, visibility, no_inject, first_era, archived, content, hooks, quote, importance, intrinsic_weight, valence, hits, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `);
  const stmtBumpFact = db.prepare(`
    UPDATE memory_facts
    SET hits = hits + 1,
        importance = MAX(importance, ?),
        intrinsic_weight = MAX(COALESCE(intrinsic_weight, 0), importance, ?),
        no_inject = MAX(COALESCE(no_inject, 0), ?),
        first_era = MAX(COALESCE(first_era, 0), ?),
        hooks = CASE WHEN COALESCE(hooks, '') = '' AND ? <> '' THEN ? ELSE hooks END,
        quote = CASE WHEN COALESCE(quote, '') = '' AND ? <> '' THEN ? ELSE quote END,
        updated_at = ?
    WHERE id = ?
  `);
  const stmtDeleteFact = db.prepare(`DELETE FROM memory_facts WHERE id = ?`);
  const stmtDelRawSegFts = db.prepare(`DELETE FROM raw_events_seg_fts WHERE rowid = ?`);
  const stmtInsRawSegFts = db.prepare(`INSERT INTO raw_events_seg_fts(rowid, terms) VALUES (?, ?)`);
  const stmtDelFactSegFts = db.prepare(`DELETE FROM memory_facts_seg_fts WHERE rowid = ?`);
  const stmtInsFactSegFts = db.prepare(`INSERT INTO memory_facts_seg_fts(rowid, terms) VALUES (?, ?)`);

  function checkHasSupersededFacts() {
    if (closed) return false;
    if (hasSupersededFactsCache !== null) return hasSupersededFactsCache;
    try {
      const row = db.prepare('SELECT 1 AS ok FROM memory_facts WHERE superseded_by > 0 LIMIT 1').get();
      hasSupersededFactsCache = Boolean(row?.ok);
    } catch {
      hasSupersededFactsCache = false;
    }
    return hasSupersededFactsCache;
  }

  function upsertRawEventSegFts(rowId, nickname, text) {
    const id = Number(rowId);
    if (!Number.isSafeInteger(id) || id <= 0) return;
    try {
      stmtDelRawSegFts.run(id);
      const terms = buildCjkFtsTerms(`${nickname || ''} ${text || ''}`);
      if (terms) stmtInsRawSegFts.run(id, terms);
    } catch {}
  }

  function upsertMemoryFactSegFts(rowId, content, factKey = '', hooks = '') {
    const id = Number(rowId);
    if (!Number.isSafeInteger(id) || id <= 0) return;
    try {
      stmtDelFactSegFts.run(id);
      const terms = buildCjkFtsTerms(`${factKey || ''} ${hooks || ''} ${content || ''}`);
      if (terms) stmtInsFactSegFts.run(id, terms);
    } catch {}
  }

  function isOwnerMemoryFact(scope, ownerUid, ownerQq, ownerWx = '') {
    const sc = String(scope || '').trim().toLowerCase();
    const cleanOwnerUid = String(ownerUid || '').trim();
    const isWcSc = sc.startsWith('wechat:');
    if (sc === 'desktop:pet' && (ownerQq || ownerWx)) return true;
    if (ownerQq) {
      if (!isWcSc && cleanOwnerUid === ownerQq) return true;
      if (sc === `private:${ownerQq}` || sc === `qq:private:${ownerQq}`) return true;
    }
    if (ownerWx) {
      if (isWcSc && cleanOwnerUid === ownerWx) return true;
      if (sc === `wechat:private:${ownerWx}`) return true;
    }
    return false;
  }

  /**
   * 单调锚定与主人（ownerQQ / ownerWechatId）的初遇时间戳（取历史已持久化锚点、raw_events 与 memory_facts 最早正整数时间），
   * 防止后期 L0 裁剪导致初遇基准向后漂移。
   */
  function resolveFirstOwnerAt(ownerQq = resolveOwnerQq(), candidateTs = 0) {
    if (closed) return 0;
    const cleanOwner = String(ownerQq || '').trim();
    const ownerWx = resolveOwnerWechatId();
    const anchorId = cleanOwner || (ownerWx ? `wx_${ownerWx}` : '');
    if (!anchorId) return 0;
    const metaKey = `first_owner_at:${anchorId}`;
    let best = 0;
    const consider = (ts) => {
      const n = Number(ts) || 0;
      if (n > 0 && (best === 0 || n < best)) best = n;
    };
    consider(candidateTs);
    let storedTs = 0;
    try {
      const metaRow = db.prepare(`SELECT meta_value FROM memory_kv_meta WHERE meta_key = ?`).get(metaKey);
      storedTs = Number(metaRow?.meta_value) || 0;
      consider(storedTs);
    } catch {}
    if (cleanOwner) {
      const privBare = `private:${cleanOwner}`;
      const privQq = `qq:private:${cleanOwner}`;
      try {
        const rawMin = db.prepare(`
          SELECT MIN(created_at) AS min_ts FROM raw_events
          WHERE created_at > 0 AND ((user_id = ? AND LOWER(scope) NOT LIKE 'wechat:%') OR scope = ? OR scope = ? OR LOWER(scope) = 'desktop:pet')
        `).get(cleanOwner, privBare, privQq);
        consider(rawMin?.min_ts);
      } catch {}
      try {
        const factMin = db.prepare(`
          SELECT MIN(created_at) AS min_ts FROM memory_facts
          WHERE created_at > 0 AND ((owner_uid = ? AND LOWER(scope) NOT LIKE 'wechat:%') OR scope = ? OR scope = ? OR LOWER(scope) = 'desktop:pet')
        `).get(cleanOwner, privBare, privQq);
        consider(factMin?.min_ts);
      } catch {}
    }
    if (ownerWx) {
      const privWx = `wechat:private:${ownerWx}`;
      try {
        const rawMinWx = db.prepare(`
          SELECT MIN(created_at) AS min_ts FROM raw_events
          WHERE created_at > 0 AND ((user_id = ? AND LOWER(scope) LIKE 'wechat:%') OR scope = ?)
        `).get(ownerWx, privWx);
        consider(rawMinWx?.min_ts);
      } catch {}
      try {
        const factMinWx = db.prepare(`
          SELECT MIN(created_at) AS min_ts FROM memory_facts
          WHERE created_at > 0 AND ((owner_uid = ? AND LOWER(scope) LIKE 'wechat:%') OR scope = ?)
        `).get(ownerWx, privWx);
        consider(factMinWx?.min_ts);
      } catch {}
    }
    if (best > 0 && (storedTs <= 0 || best < storedTs)) {
      try {
        db.prepare(`
          INSERT INTO memory_kv_meta(meta_key, meta_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(meta_key) DO UPDATE SET
            meta_value = excluded.meta_value,
            updated_at = excluded.updated_at
        `).run(metaKey, String(best), Date.now());
      } catch {}
    }
    return best;
  }

  /**
   * 在 Sleep 阶段 2 衰减/清理前同步回填主人初遇 30 天内的历史事实（兼容升级前的存量库与乱序补写记录）。
   */
  function syncOwnerFirstEraFactsInTx() {
    const ownerQq = resolveOwnerQq();
    const ownerWx = resolveOwnerWechatId();
    const seedOwner = ownerQq || ownerWx;
    if (!seedOwner) return 0;
    const firstMeetAt = resolveFirstOwnerAt(ownerQq);
    if (firstMeetAt <= 0) return 0;
    const windowEnd = firstMeetAt + 30 * 24 * 60 * 60 * 1000;
    const windowStart = Math.max(1, firstMeetAt - 3600_000);
    const conds = ["LOWER(scope) = 'desktop:pet'"];
    const condArgs = [];
    if (ownerQq) {
      conds.push("(owner_uid = ? AND LOWER(scope) NOT LIKE 'wechat:%')", 'scope = ?', 'scope = ?');
      condArgs.push(ownerQq, `private:${ownerQq}`, `qq:private:${ownerQq}`);
    }
    if (ownerWx) {
      conds.push("(owner_uid = ? AND LOWER(scope) LIKE 'wechat:%')", 'scope = ?');
      condArgs.push(ownerWx, `wechat:private:${ownerWx}`);
    }
    const rows = db.prepare(`
      SELECT id, fact_key, content, created_at
      FROM memory_facts
      WHERE COALESCE(first_era, 0) = 0
        AND created_at >= ? AND created_at < ?
        AND (${conds.join(' OR ')})
    `).all(windowStart, windowEnd, ...condArgs);
    if (!rows.length) return 0;
    const stmtSetFirstEra = db.prepare(`UPDATE memory_facts SET first_era = 1 WHERE id = ?`);
    let marked = 0;
    for (const r of rows) {
      const check = evaluateFirstEraProtection({
        ownerQq: seedOwner,
        firstMeetAt,
        createdAt: r.created_at,
        seed: `${r.fact_key || ''}|${r.content || ''}`,
      });
      if (check.protected) {
        stmtSetFirstEra.run(r.id);
        marked += 1;
      }
    }
    return marked;
  }

  let lastFirstEraSyncedOwner = '';
  function ensureOwnerFirstEraSynced() {
    if (closed) return;
    const ownerQq = resolveOwnerQq();
    const ownerWx = resolveOwnerWechatId();
    const syncKey = `${ownerQq}|${ownerWx}`;
    if ((!ownerQq && !ownerWx) || syncKey === lastFirstEraSyncedOwner) return;
    try {
      syncOwnerFirstEraFactsInTx();
      lastFirstEraSyncedOwner = syncKey;
    } catch {}
  }

  /**
   * 猫的记忆主动 `<lookup/>` 回想命中升温：
   * 仅在宿主执行主动回想检索命中时累加 hits 并刷新 updated_at，使模糊/残影记忆重新恢复鲜明，
   * 同时严格避免只读 WebUI 预览/诊断误改记忆热度。
   */
  function touchRecalledFacts(factIds = [], { nowMs = Date.now() } = {}) {
    if (closed) return { ok: false, touched: 0, ids: [] };
    const ids = [...new Set(
      (Array.isArray(factIds) ? factIds : [factIds])
        .map((x) => Number(x))
        .filter((n) => Number.isSafeInteger(n) && n > 0),
    )].slice(0, 20);
    if (ids.length === 0) return { ok: true, touched: 0, ids: [] };
    const ts = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.round(Number(nowMs)) : Date.now();
    const holders = ids.map(() => '?').join(', ');
    const res = db.prepare(`
      UPDATE memory_facts
      SET hits = COALESCE(hits, 1) + 1,
          importance = MAX(importance, MIN(COALESCE(NULLIF(intrinsic_weight, 0), importance), 4)),
          updated_at = MAX(COALESCE(updated_at, 0), ?)
      WHERE id IN (${holders}) AND archived = 0
    `).run(ts, ...ids);
    return { ok: true, touched: Number(res.changes) || 0, ids };
  }

  function trackingScope(scope) {
    return String(scope || 'global').replace(/^qq:(?=(group|private):)/i, '');
  }

  function clearRecentInjections(scope) {
    recentInjectionTracker.clear(scope ? trackingScope(scope) : undefined);
  }

  function recordSelfFactsFromReply(replyText = '', { scope = 'global', roleText = '', nowMs = Date.now() } = {}) {
    if (closed) return { ok: false, added: 0, updated: 0, items: [] };
    const sc = String(scope || 'global').trim() || 'global';
    const effRole = roleText || (typeof getRoleText === 'function' ? String(getRoleText(sc) || '') : '');
    const extracted = extractSelfFactsFromReply(replyText, { roleText: effRole });
    if (!extracted.length) return { ok: true, added: 0, updated: 0, items: [] };
    const ts = Number(nowMs) || Date.now();
    let added = 0;
    let updated = 0;
    const savedItems = [];
    for (const item of extracted) {
      let wasValue = '';
      const oppCat = getOppositeSelfCategory(item.category);
      if (oppCat) {
        const oppRow = db.prepare(`
          SELECT id, category, value, statement FROM cat_self_facts
          WHERE scope = ? AND category = ? AND subject_key = ?
        `).get(sc, oppCat, item.subjectKey);
        if (oppRow) {
          wasValue = oppRow.statement || `${oppCat === 'like' ? '喜欢' : '讨厌'}${oppRow.value}`;
          db.prepare('DELETE FROM cat_self_facts WHERE id = ?').run(oppRow.id);
        }
      }
      const curRow = db.prepare(`
        SELECT id, value, statement, was_value FROM cat_self_facts
        WHERE scope = ? AND category = ? AND subject_key = ?
      `).get(sc, item.category, item.subjectKey);
      if (curRow) {
        const nextWas = (item.singleValued && curRow.value !== item.value)
          ? (curRow.statement || curRow.value)
          : (wasValue || curRow.was_value || '');
        db.prepare(`
          UPDATE cat_self_facts
          SET value = ?, statement = ?, was_value = ?, hits = hits + 1, updated_at = ?
          WHERE id = ?
        `).run(item.value, item.statement, nextWas, ts, curRow.id);
        updated += 1;
        savedItems.push({ id: curRow.id, ...item, wasValue: nextWas });
      } else {
        const ins = db.prepare(`
          INSERT INTO cat_self_facts(scope, category, subject_key, value, statement, was_value, hits, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
        `).run(sc, item.category, item.subjectKey, item.value, item.statement, wasValue, ts, ts);
        added += 1;
        savedItems.push({ id: Number(ins.lastInsertRowid), ...item, wasValue });
      }
    }
    try {
      const cnt = Number(db.prepare('SELECT COUNT(*) AS c FROM cat_self_facts WHERE scope = ?').get(sc)?.c) || 0;
      if (cnt > 60) {
        db.prepare('DELETE FROM cat_self_facts WHERE scope = ? AND id NOT IN (SELECT id FROM cat_self_facts WHERE scope = ? ORDER BY hits DESC, updated_at DESC LIMIT 60)').run(sc, sc);
      }
    } catch {}
    return { ok: true, added, updated, items: savedItems };
  }

  function listSelfFacts({ scope = 'global', category = '', limit = 30 } = {}) {
    if (closed) return [];
    const sc = String(scope || 'global').trim() || 'global';
    const scopes = sc === 'global' ? ['global'] : [...new Set([...expandQqCompatibleScopes(sc), 'global'])];
    const holders = scopes.map(() => '?').join(', ');
    const lim = Math.min(80, Math.max(1, Math.round(Number(limit) || 30)));
    const cat = String(category || '').trim();
    if (cat) {
      return db.prepare(`
        SELECT * FROM cat_self_facts
        WHERE scope IN (${holders}) AND category = ?
        ORDER BY hits DESC, updated_at DESC LIMIT ?
      `).all(...scopes, cat, lim);
    }
    return db.prepare(`
      SELECT * FROM cat_self_facts
      WHERE scope IN (${holders})
      ORDER BY hits DESC, updated_at DESC LIMIT ?
    `).all(...scopes, lim);
  }

  function deleteSelfFact(id) {
    if (closed) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    return db.prepare('DELETE FROM cat_self_facts WHERE id = ?').run(numId).changes > 0;
  }

  function addPromise({
    scope = 'global',
    ownerUid = '',
    actor = 'owner',
    content = '',
    sourceQuote = '',
    dueAt = 0,
    nowMs = Date.now(),
  } = {}) {
    if (closed) return { ok: false, reason: 'closed' };
    const cleanContent = String(content ?? '').trim().slice(0, 140);
    if (cleanContent.length < 3 || SENSITIVE_RE.test(cleanContent)) {
      return { ok: false, reason: 'rejected_by_quality_gate' };
    }
    const sc = String(scope || 'global').trim() || 'global';
    const privM = /^(?:(?:qq|wechat):)?private:(\d+)$/i.exec(sc);
    const cleanOwner = (String(ownerUid || '').trim() || (privM ? privM[1] : '')).slice(0, 48);
    const cleanActor = actor === 'bot' ? 'bot' : 'owner';
    const cleanQuote = String(sourceQuote || '').trim().slice(0, 120);
    const cleanDue = Math.max(0, Math.round(Number(dueAt) || 0));
    const ts = Number(nowMs) || Date.now();
    const compatScopes = expandQqCompatibleScopes(sc);
    const holders = compatScopes.map(() => '?').join(', ');
    const openRows = db.prepare(`
      SELECT * FROM cat_promises
      WHERE status = 'open' AND scope IN (${holders})
      ORDER BY updated_at DESC LIMIT 30
    `).all(...compatScopes);
    for (const row of openRows) {
      if ((row.owner_uid || '') === cleanOwner && row.actor === cleanActor && (row.content === cleanContent || jaccardBigram(row.content, cleanContent) >= 0.72)) {
        const nextDue = cleanDue > 0 ? cleanDue : (Number(row.due_at) || 0);
        db.prepare('UPDATE cat_promises SET due_at = ?, updated_at = ? WHERE id = ?').run(nextDue, ts, row.id);
        return { ok: true, id: Number(row.id), merged: true, dueAt: nextDue };
      }
    }
    const res = db.prepare(`
      INSERT INTO cat_promises(scope, owner_uid, actor, content, source_quote, due_at, status, notified_at, completed_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'open', 0, 0, ?, ?)
    `).run(sc, cleanOwner, cleanActor, cleanContent, cleanQuote, cleanDue, ts, ts);
    return { ok: true, id: Number(res.lastInsertRowid), merged: false, dueAt: cleanDue };
  }

  function completePromise(id, { nowMs = Date.now() } = {}) {
    if (closed) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const ts = Number(nowMs) || Date.now();
    return db.prepare(`UPDATE cat_promises SET status = 'done', completed_at = ?, updated_at = ? WHERE id = ? AND status = 'open'`).run(ts, ts, numId).changes > 0;
  }

  function cancelPromise(id, { nowMs = Date.now() } = {}) {
    if (closed) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const ts = Number(nowMs) || Date.now();
    return db.prepare(`UPDATE cat_promises SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'open'`).run(ts, numId).changes > 0;
  }

  function markPromiseNotified(id, { nowMs = Date.now() } = {}) {
    if (closed) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const ts = Number(nowMs) || Date.now();
    return db.prepare(`UPDATE cat_promises SET notified_at = ?, updated_at = ? WHERE id = ?`).run(ts, ts, numId).changes > 0;
  }

  function listPromises({ scope = '', ownerUid = '', status = 'open', limit = 20 } = {}) {
    if (closed) return [];
    const clauses = [];
    const args = [];
    if (status && status !== 'all') {
      clauses.push('status = ?');
      args.push(String(status));
    }
    const sc = String(scope || '').trim();
    if (sc) {
      const compat = expandQqCompatibleScopes(sc);
      clauses.push(`scope IN (${compat.map(() => '?').join(', ')})`);
      args.push(...compat);
    }
    const cleanOwner = String(ownerUid || '').trim();
    if (cleanOwner) {
      clauses.push("(owner_uid = ? OR owner_uid = '')");
      args.push(cleanOwner);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const lim = Math.min(100, Math.max(1, Math.round(Number(limit) || 20)));
    return db.prepare(`
      SELECT * FROM cat_promises ${whereSql}
      ORDER BY CASE WHEN due_at > 0 THEN 0 ELSE 1 END ASC, due_at ASC, updated_at DESC
      LIMIT ?
    `).all(...args, lim);
  }

  function listDuePromises({
    scope = '',
    ownerUid = '',
    nowMs = Date.now(),
    includeUnscheduledAfterMs = 0,
    onlyUnnotified = true,
    limit = 10,
  } = {}) {
    if (closed) return [];
    const ts = Number(nowMs) || Date.now();
    const clauses = ["status = 'open'"];
    const args = [];
    if (onlyUnnotified) {
      clauses.push('COALESCE(notified_at, 0) = 0');
    }
    if (Number(includeUnscheduledAfterMs) > 0) {
      clauses.push('((due_at > 0 AND due_at <= ?) OR (due_at = 0 AND created_at <= ?))');
      args.push(ts, ts - Number(includeUnscheduledAfterMs));
    } else {
      clauses.push('(due_at > 0 AND due_at <= ?)');
      args.push(ts);
    }
    const sc = String(scope || '').trim();
    if (sc) {
      const compat = expandQqCompatibleScopes(sc);
      clauses.push(`scope IN (${compat.map(() => '?').join(', ')})`);
      args.push(...compat);
    }
    const cleanOwner = String(ownerUid || '').trim();
    if (cleanOwner) {
      clauses.push("(owner_uid = ? OR owner_uid = '')");
      args.push(cleanOwner);
    }
    const lim = Math.min(30, Math.max(1, Math.round(Number(limit) || 10)));
    return db.prepare(`
      SELECT * FROM cat_promises
      WHERE ${clauses.join(' AND ')}
      ORDER BY CASE WHEN due_at > 0 THEN due_at ELSE created_at END ASC
      LIMIT ?
    `).all(...args, lim);
  }

  // ─────────────────────────────── v20 重要日子（公历/农历生日与纪念日）+ 跨天 NPMI 关联词图
  function addSpecialDay({
    scope = 'global',
    ownerUid = '',
    title = '',
    kind = '生日',
    calendar = 'solar',
    year = 0,
    month = 0,
    day = 0,
    isLeap = false,
    nowMs = Date.now(),
  } = {}) {
    if (closed) return null;
    const cleanTitle = String(title || '').trim().slice(0, 60);
    const mNum = Math.round(Number(month) || 0);
    const dNum = Math.round(Number(day) || 0);
    const yNum = Math.max(0, Math.round(Number(year) || 0));
    if (!cleanTitle || mNum < 1 || mNum > 12 || dNum < 1 || dNum > 31) return null;
    const cal = calendar === 'lunar' ? 'lunar' : 'solar';
    const leapFlag = cal === 'lunar' && isLeap ? 1 : 0;
    const ts = Number(nowMs) || Date.now();
    const compatScopes = expandQqCompatibleScopes(String(scope || '').trim() || 'global');
    const canonScope = compatScopes[0] || 'global';
    const cleanOwner = String(ownerUid || '').trim();
    const holders = compatScopes.map(() => '?').join(', ');
    const existing = db.prepare(`
      SELECT * FROM cat_special_days
      WHERE scope IN (${holders}) AND owner_uid = ? AND title = ? AND calendar = ? AND month = ? AND day = ?
      LIMIT 1
    `).get(...compatScopes, cleanOwner, cleanTitle, cal, mNum, dNum);
    if (existing) {
      if (yNum > 0 && !existing.year) {
        db.prepare('UPDATE cat_special_days SET year = ?, is_leap = ?, updated_at = ? WHERE id = ?')
          .run(yNum, leapFlag, ts, existing.id);
      }
      return { ...existing, year: yNum || existing.year, is_leap: leapFlag };
    }
    const cleanKind = ['生日', '纪念日', '其他'].includes(kind) ? kind : '其他';
    const res = db.prepare(`
      INSERT INTO cat_special_days(scope, owner_uid, title, kind, calendar, year, month, day, is_leap, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(canonScope, cleanOwner, cleanTitle, cleanKind, cal, yNum, mNum, dNum, leapFlag, ts, ts);
    return {
      id: Number(res.lastInsertRowid),
      scope: canonScope,
      owner_uid: cleanOwner,
      title: cleanTitle,
      kind: cleanKind,
      calendar: cal,
      year: yNum,
      month: mNum,
      day: dNum,
      is_leap: leapFlag,
    };
  }

  function removeSpecialDay(id) {
    if (closed) return false;
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) return false;
    return db.prepare('DELETE FROM cat_special_days WHERE id = ?').run(numId).changes > 0;
  }

  function listSpecialDays({ scope = '', ownerUid = '', limit = 30 } = {}) {
    if (closed) return [];
    const sc = String(scope || '').trim();
    const cleanOwner = String(ownerUid || '').trim();
    const clauses = [];
    const args = [];
    if (sc) {
      const compat = expandQqCompatibleScopes(sc);
      clauses.push(`(scope IN (${compat.map(() => '?').join(', ')}) OR scope = 'global')`);
      args.push(...compat);
    }
    if (cleanOwner) {
      clauses.push("(owner_uid = ? OR owner_uid = '')");
      args.push(cleanOwner);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const lim = Math.min(50, Math.max(1, Number(limit) || 30));
    return db.prepare(`SELECT * FROM cat_special_days ${whereSql} ORDER BY id ASC LIMIT ?`).all(...args, lim);
  }

  function listUpcomingSpecialDays({ scope = '', ownerUid = '', withinDays = 3, nowMs = Date.now() } = {}) {
    const all = listSpecialDays({ scope, ownerUid, limit: 50 });
    if (!all.length) return [];
    const maxDays = Math.max(0, Number(withinDays) ?? 3);
    const out = [];
    for (const row of all) {
      const entry = {
        id: row.id,
        title: row.title,
        kind: row.kind,
        calendar: row.calendar,
        year: Number(row.year) || 0,
        month: Number(row.month) || 0,
        day: Number(row.day) || 0,
        isLeap: Boolean(row.is_leap),
      };
      const occ = computeNextSpecialDayOccurrence(entry, nowMs);
      if (occ && occ.daysUntil <= maxDays) {
        out.push({
          ...entry,
          daysUntil: occ.daysUntil,
          solarDate: occ.solarDate,
          nth: occ.nth,
          description: describeSpecialDayCountdown(entry, occ),
        });
      }
    }
    out.sort((a, b) => a.daysUntil - b.daysUntil || a.id - b.id);
    return out;
  }

  const wordGraphCache = new Map(); // canonScope -> WordGraph | null

  function getWordGraph(scope = '') {
    if (closed || !scope) return null;
    const canonScope = expandQqCompatibleScopes(String(scope).trim())[0] || String(scope).trim();
    if (wordGraphCache.has(canonScope)) return wordGraphCache.get(canonScope);
    try {
      const compat = expandQqCompatibleScopes(canonScope);
      const row = db.prepare(
        `SELECT snapshot_json FROM cat_word_graphs WHERE scope IN (${compat.map(() => '?').join(', ')}) ORDER BY updated_at DESC LIMIT 1`,
      ).get(...compat);
      if (!row?.snapshot_json) {
        wordGraphCache.set(canonScope, null);
        return null;
      }
      const g = WordGraph.fromSnapshot(JSON.parse(row.snapshot_json));
      wordGraphCache.set(canonScope, g);
      return g;
    } catch {
      wordGraphCache.set(canonScope, null);
      return null;
    }
  }

  function rebuildWordGraphForScope(scope = '', { nowMs = Date.now(), maxEvents = 360 } = {}) {
    if (closed || !scope) return null;
    const compat = expandQqCompatibleScopes(String(scope).trim());
    const canonScope = compat[0] || String(scope).trim();
    const holders = compat.map(() => '?').join(', ');
    const evRows = db.prepare(`
      SELECT id, text, created_at AS ts FROM raw_events
      WHERE scope IN (${holders}) AND is_self = 0
      ORDER BY id DESC LIMIT ?
    `).all(...compat, Math.max(20, Number(maxEvents) || 360));
    const factRows = db.prepare(`
      SELECT ('f_' || id) AS id, content AS text, updated_at AS ts FROM memory_facts
      WHERE scope IN (${holders}) AND archived = 0
      ORDER BY updated_at DESC LIMIT 160
    `).all(...compat);
    const corpus = [...evRows.reverse(), ...factRows];
    const g = new WordGraph();
    g.build(corpus);
    g.decay({ factor: 1.0, nowMs });
    const snapJson = JSON.stringify(g.toSnapshot());
    db.prepare(`
      INSERT INTO cat_word_graphs(scope, snapshot_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at
    `).run(canonScope, snapJson, Number(nowMs) || Date.now());
    wordGraphCache.set(canonScope, g);
    return g;
  }

  function pickDormantFact({
    scope = '',
    ownerUid = '',
    minIdleDays = 7,
    includeDm = false,
    ownerInterop = null,
    nowMs = Date.now(),
  } = {}) {
    if (closed) return null;
    const ts = Number(nowMs) || Date.now();
    const cutoff = ts - Math.max(1, Number(minIdleDays) || 7) * 86_400_000;
    const sc = String(scope || '').trim() || 'global';
    const isPrivate = isPrivateMemoryScope(sc);
    const allowDm = Boolean(includeDm || isPrivate);
    const cleanOwner = String(ownerUid || '').trim();
    const isWc = /^wechat:/i.test(sc);
    const plan = buildOwnerInteropPlan(sc, isPrivate, cleanOwner, isWc, ownerInterop);
    const holders = plan.scopes.map(() => '?').join(', ');
    const visSql = allowDm
      ? '1 = 1'
      : "(COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND LOWER(scope) <> 'desktop:pet')";
    const rows = db.prepare(`
      SELECT * FROM memory_facts
      WHERE archived = 0 AND COALESCE(no_inject, 0) = 0 AND updated_at <= ?
        AND (importance >= 3 OR COALESCE(intrinsic_weight, 0) >= 3 OR COALESCE(first_era, 0) = 1)
        AND ${visSql}
        AND (scope IN (${holders})${plan.crossScopeOwnerPlain})
      ORDER BY importance DESC, updated_at ASC
      LIMIT 40
    `).all(cutoff, ...plan.scopes, ...plan.crossOwnerArgs);
    if (!rows.length) return null;
    const alive = rows.filter((r) => !isShortTermStateFact(r.content));
    if (!alive.length) return null;
    let best = alive[0];
    let bestScore = -Infinity;
    for (const r of alive) {
      const s = scoreDormantCandidate(r, ts, `${sc}|${cleanOwner}`);
      if (s > bestScore) {
        bestScore = s;
        best = r;
      }
    }
    return best;
  }

  function formatHistoryRow(row) {
    const ms = Number(row?.created_at) || 0;
    let timeText = '';
    if (ms > 0) {
      try {
        const d = new Date(ms);
        const pad = (n) => String(n).padStart(2, '0');
        timeText = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      } catch {}
    }
    return {
      id: Number(row?.id) || 0,
      userId: String(row?.user_id || ''),
      nickname: sanitizeDisplayName(row?.nickname || '', 40) || String(row?.user_id || ''),
      text: String(row?.text || '').slice(0, 280),
      isSelf: Boolean(row?.is_self),
      createdAt: ms,
      timeText,
    };
  }

  function expandQqCompatibleScopes(scope = '') {
    const sc = String(scope || '').trim();
    if (!sc) return [];
    if (/^wechat:/i.test(sc)) return [sc];
    const qqPrefixed = /^qq:(group|private):(\d{1,24})$/i.exec(sc);
    if (qqPrefixed) {
      const kind = qqPrefixed[1].toLowerCase();
      const id = qqPrefixed[2];
      return [`qq:${kind}:${id}`, `${kind}:${id}`];
    }
    const bare = /^(group|private):(\d{1,24})$/i.exec(sc);
    if (bare) {
      const kind = bare[1].toLowerCase();
      const id = bare[2];
      return [`${kind}:${id}`, `qq:${kind}:${id}`];
    }
    return [sc];
  }

  function validateHistoryScope(scope = '') {
    const sc = String(scope || '').trim();
    if (/^desktop:pet$/i.test(sc)) return 'desktop:pet';
    return /^(?:(?:qq|wechat):)?(group|private):\d{1,24}$/i.test(sc) ? sc : '';
  }

  function searchHistory({
    scope = '',
    query = '',
    sender = '',
    userId = '',
    afterTs = 0,
    beforeTs = 0,
    limit = 15,
    offset = 0,
  } = {}) {
    if (closed) return { ok: false, error: 'closed', items: [] };
    const sc = validateHistoryScope(scope);
    if (!sc) return { ok: false, error: 'invalid_scope', items: [] };
    const compatScopes = expandQqCompatibleScopes(sc);
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');

    const q = String(query ?? '').trim();
    const cleanSender = String(sender ?? '').trim().slice(0, 40);
    const cleanUid = String(userId ?? '').trim().replace(/\D/g, '');
    const after = Math.max(0, Number(afterTs) || 0);
    const before = Math.max(0, Number(beforeTs) || 0);
    const lim = Math.min(50, Math.max(1, Math.round(Number(limit) || 15)));
    const off = Math.max(0, Math.round(Number(offset) || 0));

    const baseClauses = [`e.scope IN (${scopePlaceholders})`];
    const baseParams = [...compatScopes];
    if (cleanUid) {
      baseClauses.push('e.user_id = ?');
      baseParams.push(cleanUid);
    }
    if (cleanSender) {
      baseClauses.push("e.nickname LIKE ? ESCAPE '\\'");
      baseParams.push(`%${cleanSender.replace(/[\\%_]/g, '\\$&')}%`);
    }
    if (after > 0) {
      baseClauses.push('e.created_at >= ?');
      baseParams.push(after);
    }
    if (before > 0) {
      baseClauses.push('e.created_at <= ?');
      baseParams.push(before);
    }
    const baseWhere = baseClauses.join(' AND ');

    if (!q) {
      const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM raw_events e WHERE ${baseWhere}`).get(...baseParams)?.c) || 0;
      const rows = db.prepare(`
        SELECT e.* FROM raw_events e
        WHERE ${baseWhere}
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT ? OFFSET ?
      `).all(...baseParams, lim, off);
      return {
        ok: true,
        scope: sc,
        query: '',
        total,
        hasMore: off + rows.length < total,
        nextOffset: off + rows.length,
        items: rows.map(formatHistoryRow),
      };
    }

    const pool = new Map();
    const ftsTokens = [...new Set(tokenizeMultilingual(q).filter((t) => t.length >= 2))].slice(0, 8);
    if (ftsTokens.length > 0) {
      const quotedTokens = ftsTokens.slice(0, 6).map((t) => `"${t.replace(/"/g, '')}"`);
      const orExpr = quotedTokens.join(' OR ');
      if (quotedTokens.length >= 2) {
        const andExpr = quotedTokens.join(' AND ');
        try {
          const segAndRows = db.prepare(`
            SELECT e.* FROM raw_events e
            JOIN raw_events_seg_fts seg ON e.id = seg.rowid
            WHERE raw_events_seg_fts MATCH ? AND ${baseWhere}
            ORDER BY e.created_at DESC, e.id DESC
            LIMIT 160
          `).all(andExpr, ...baseParams);
          for (const r of segAndRows) pool.set(r.id, r);
        } catch {}
      }
      try {
        const segOrRows = db.prepare(`
          SELECT e.* FROM raw_events e
          JOIN raw_events_seg_fts seg ON e.id = seg.rowid
          WHERE raw_events_seg_fts MATCH ? AND ${baseWhere}
          ORDER BY e.created_at DESC, e.id DESC
          LIMIT 160
        `).all(orExpr, ...baseParams);
        for (const r of segOrRows) {
          if (!pool.has(r.id)) pool.set(r.id, r);
        }
      } catch {}
      try {
        const ftsRows = db.prepare(`
          SELECT e.* FROM raw_events e
          JOIN raw_events_fts fts ON e.id = fts.rowid
          WHERE raw_events_fts MATCH ? AND ${baseWhere}
          ORDER BY e.created_at DESC, e.id DESC
          LIMIT 160
        `).all(orExpr, ...baseParams);
        for (const r of ftsRows) {
          if (!pool.has(r.id)) pool.set(r.id, r);
        }
      } catch {}
    }

    // 针对无空格连续中文长词（unicode61 切整串可能不中），补充子串 LIKE 召回兜底
    const likeFragments = [q, ...ftsTokens.filter((t) => /[\u4e00-\u9fff]/.test(t) || t.length >= 3)].slice(0, 4);
    if (likeFragments.length > 0) {
      const likeOr = likeFragments.map(() => "e.text LIKE ? ESCAPE '\\'").join(' OR ');
      const likeArgs = likeFragments.map((f) => `%${f.replace(/[\\%_]/g, '\\$&')}%`);
      try {
        const likeRows = db.prepare(`
          SELECT e.* FROM raw_events e
          WHERE (${likeOr}) AND ${baseWhere}
          ORDER BY e.created_at DESC, e.id DESC
          LIMIT 160
        `).all(...likeArgs, ...baseParams);
        for (const r of likeRows) {
          if (!pool.has(r.id)) pool.set(r.id, r);
        }
      } catch {}
    }

    const allMatched = [...pool.values()];
    if (!allMatched.length) {
      return { ok: true, scope: sc, query: q, total: 0, hasMore: false, nextOffset: off, items: [] };
    }

    const ranked = selectHybridMemories(allMatched, {
      queryText: q,
      limit: allMatched.length,
      getText: (r) => `${r.nickname ? r.nickname + ' ' : ''}${r.text || ''}`,
      getTime: (r) => Number(r.created_at) || 0,
    });
    const sliced = ranked.slice(off, off + lim);
    return {
      ok: true,
      scope: sc,
      query: q,
      total: ranked.length,
      hasMore: off + sliced.length < ranked.length,
      nextOffset: off + sliced.length,
      items: sliced.map(formatHistoryRow),
    };
  }

  function getHistoryContext({ scope = '', eventId, before = 6, after = 6 } = {}) {
    if (closed) return { ok: false, error: 'closed', items: [] };
    const sc = validateHistoryScope(scope);
    if (!sc) return { ok: false, error: 'invalid_scope', items: [] };
    const anchorId = Number(eventId);
    if (!Number.isSafeInteger(anchorId) || anchorId <= 0) {
      return { ok: false, error: 'invalid_event_id', items: [] };
    }
    const compatScopes = expandQqCompatibleScopes(sc);
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');

    const anchor = db.prepare(`SELECT * FROM raw_events WHERE id = ? AND scope IN (${scopePlaceholders})`).get(anchorId, ...compatScopes);
    if (!anchor) {
      return { ok: false, error: 'event_not_found_in_scope', items: [] };
    }

    const rawBef = before === undefined || before === null || before === '' ? 6 : Number(before);
    const rawAft = after === undefined || after === null || after === '' ? 6 : Number(after);
    const befLim = Math.min(20, Math.max(0, Number.isFinite(rawBef) ? Math.round(rawBef) : 6));
    const aftLim = Math.min(20, Math.max(0, Number.isFinite(rawAft) ? Math.round(rawAft) : 6));
    const prevRows = befLim > 0
      ? db.prepare(`SELECT * FROM raw_events WHERE scope IN (${scopePlaceholders}) AND id < ? ORDER BY id DESC LIMIT ?`).all(...compatScopes, anchorId, befLim).reverse()
      : [];
    const nextRows = aftLim > 0
      ? db.prepare(`SELECT * FROM raw_events WHERE scope IN (${scopePlaceholders}) AND id > ? ORDER BY id ASC LIMIT ?`).all(...compatScopes, anchorId, aftLim)
      : [];

    return {
      ok: true,
      scope: sc,
      anchorId,
      items: [...prevRows, anchor, ...nextRows].map(formatHistoryRow),
    };
  }

  function listHistoryPage({ scope = '', beforeId = 0, beforeTs = 0, limit = 20 } = {}) {
    if (closed) return { ok: false, error: 'closed', items: [] };
    const sc = validateHistoryScope(scope);
    if (!sc) return { ok: false, error: 'invalid_scope', items: [] };
    const compatScopes = expandQqCompatibleScopes(sc);
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');

    const lim = Math.min(50, Math.max(1, Math.round(Number(limit) || 20)));
    const bId = Math.max(0, Math.round(Number(beforeId) || 0));
    const bTs = Math.max(0, Number(beforeTs) || 0);

    const clauses = [`scope IN (${scopePlaceholders})`];
    const params = [...compatScopes];
    if (bId > 0) {
      clauses.push('id < ?');
      params.push(bId);
    } else if (bTs > 0) {
      clauses.push('created_at < ?');
      params.push(bTs);
    }

    const rowsDesc = db.prepare(`
      SELECT * FROM raw_events
      WHERE ${clauses.join(' AND ')}
      ORDER BY id DESC
      LIMIT ?
    `).all(...params, lim + 1);

    const hasMore = rowsDesc.length > lim;
    const picked = hasMore ? rowsDesc.slice(0, lim) : rowsDesc;
    const asc = picked.reverse();
    return {
      ok: true,
      scope: sc,
      hasMore,
      oldestId: asc.length > 0 ? Number(asc[0].id) : 0,
      items: asc.map(formatHistoryRow),
    };
  }

  function recordEvent({
    scope = '',
    groupId = '',
    userId = '',
    nickname = '',
    text = '',
    isSelf = false,
    isDirectToBot = false,
    ts = Date.now(),
  } = {}) {
    if (closed) return;
    const cleanText = String(text ?? '').trim().slice(0, 600);
    if (!cleanText) return;
    const scRaw = String(scope || '').trim();
    const isDesktopPet = /^desktop:pet$/i.test(scRaw);
    const gm = /^(?:(?:qq|wechat):)?group:(\d+)/i.exec(scRaw);
    const pm = /^(?:(?:qq|wechat):)?private:(\d+)/i.exec(scRaw);
    const isWc = !isDesktopPet && (/^wechat:/i.test(scRaw) || isWechatGroupId(groupId));
    const rawGid = isDesktopPet ? '' : (String(groupId || '').replace(/\D/g, '') || (gm ? gm[1] : ''));
    let uid = String(userId || '').replace(/\D/g, '');
    const cleanName = sanitizeDisplayName(nickname, 40);
    if (!uid && cleanName) uid = `name:${cleanName}`;
    const now = Number(ts) || Date.now();
    const sc = isDesktopPet
      ? 'desktop:pet'
      : String(scope || (rawGid ? (isWc ? `wechat:group:${rawGid}` : `group:${rawGid}`) : (uid ? (isWc ? `wechat:private:${uid}` : `private:${uid}`) : 'global')));
    const profileGid = rawGid ? (isWc ? `wechat:${rawGid}` : rawGid) : (pm ? (isWc ? 'wechat:private' : 'private') : '');
    try {
      const evRes = stmtInsertEvent.run(sc, profileGid, uid, cleanName, cleanText, isSelf ? 1 : 0, now);
      upsertRawEventSegFts(evRes.lastInsertRowid, cleanName, cleanText);
      if (isSelf) {
        recordSelfFactsFromReply(cleanText, { scope: 'global', nowMs: now });
        const botPromises = extractPromisesFromText(cleanText, { isSelf: true, nowMs: now });
        for (const bp of botPromises) {
          addPromise({ scope: sc, ownerUid: uid, actor: 'bot', content: bp.content, sourceQuote: bp.sourceQuote, dueAt: bp.dueAt, nowMs: now });
        }
      } else {
        if (hasPromiseCompletionCue(cleanText)) {
          const openList = listPromises({ scope: sc, ownerUid: uid, status: 'open', limit: 15 });
          if (openList.length > 0) {
            for (const pid of matchCompletedPromises(cleanText, openList)) {
              completePromise(pid, { nowMs: now });
            }
          }
        }
        const ownerPromises = extractPromisesFromText(cleanText, { isSelf: false, nowMs: now });
        for (const opItem of ownerPromises) {
          addPromise({ scope: sc, ownerUid: uid, actor: 'owner', content: opItem.content, sourceQuote: opItem.sourceQuote, dueAt: opItem.dueAt, nowMs: now });
        }
        const specialDays = extractSpecialDaysFromText(cleanText, {
          speakerName: cleanName || (isPrivateMemoryScope(sc) ? '主人' : '对方'),
        });
        for (const sd of specialDays) {
          addSpecialDay({
            scope: sc,
            ownerUid: uid,
            title: sd.title,
            kind: sd.kind,
            calendar: sd.calendar,
            year: sd.year,
            month: sd.month,
            day: sd.day,
            isLeap: sd.isLeap,
            nowMs: now,
          });
        }
      }
      if (!isSelf && uid) {
        const curOwnerQq = resolveOwnerQq();
        const curOwnerWx = resolveOwnerWechatId();
        if ((!isWc && curOwnerQq && uid === curOwnerQq) || (isWc && curOwnerWx && uid === curOwnerWx)) {
          resolveFirstOwnerAt(curOwnerQq, now);
        }
      }
      if (!isSelf && profileGid && uid) {
        const wcFlag = isWechatGroupId(profileGid) ? 1 : 0;
        const mergedUser = isMergedUser(uid, Boolean(wcFlag));
        const clusterWhere = mergedUser
          ? buildClusterWhereSql(getIdentityCluster(uid, Boolean(wcFlag)).members, 'user_id', 'group_id')
          : null;
        const curRow = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profileGid, uid)
          || (clusterWhere
            ? db.prepare(`
                SELECT * FROM member_profiles
                WHERE ${clusterWhere.sql}
                ORDER BY affinity_locked DESC, affinity DESC, updated_at DESC, rowid ASC LIMIT 1
              `).get(...clusterWhere.args)
            : null);

        // 1. 长期未互动温和衰减（仅未锁定且启用时触发，信任度永不衰减）
        if (curRow && affCfg.enabled && !curRow.affinity_locked) {
          const dec = computeInactivityDecay({
            affinity: curRow.affinity,
            intimacy: curRow.intimacy,
            lastInteractionAt: Number(curRow.last_seen_at) || 0,
            nowMs: now,
            locked: false,
            config: affCfg,
          });
          if (dec.decayed) {
            db.prepare(`UPDATE member_profiles SET affinity = ?, intimacy = ? WHERE group_id = ? AND user_id = ?`)
              .run(dec.afterAffinity, dec.afterIntimacy, curRow.group_id, curRow.user_id);
            curRow.affinity = dec.afterAffinity;
            curRow.intimacy = dec.afterIntimacy;
            if (mergedUser) syncUserAffectionRows(uid, curRow, profileGid);
            const stDec = resolveAffectionStage(dec.afterAffinity);
            insertAffectionLog({
              scope: sc,
              groupId: profileGid,
              userId: uid,
              nickname: cleanName || uid,
              source: 'decay',
              rawDelta: dec.affinityDelta,
              appliedDelta: dec.affinityDelta,
              beforeScore: roundAffectionScore((dec.afterAffinity || 0) - (dec.affinityDelta || 0)),
              afterScore: dec.afterAffinity,
              stageKey: stDec.key,
              stageLabel: stDec.label,
              damped: false,
              damperNote: `久未互动回落(${dec.inactiveDays}天)`,
              reason: `超过 ${affCfg.decayGraceDays} 天未互动温和衰减`,
              nowMs: now,
            });
          }
        }

        const interDelta = isDirectToBot ? 1 : 0;
        const affDelta = isDirectToBot ? 3 : 1;
        const warmCap = affCfg.enabled ? affCfg.passiveWarmupCap : 0;
        stmtUpsertActivity.run(profileGid, uid, cleanName, interDelta, warmCap, affDelta, now, now, warmCap, warmCap, warmCap);

        // 2. 跨天连续陪伴天数 + 亲密度被动滋养（受 passiveWarmupCap 封顶与锁定保护，并完整继承跨群初始档案）
        const updatedCur = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profileGid, uid);
        if (updatedCur) {
          const todayDate = getAffectionBeijingDate(now);
          const prevDate = String(curRow?.last_interaction_date || updatedCur.last_interaction_date || '');
          const yesterdayDate = getAffectionBeijingDate(now - 24 * 3600_000);
          const isNewDay = Boolean(todayDate && prevDate !== todayDate);
          let nextStreak = Math.max(1, Number(curRow?.streak_days ?? updatedCur.streak_days) || 0);
          if (isNewDay) {
            nextStreak = prevDate === yesterdayDate ? nextStreak + 1 : 1;
          }
          const isLockedNow = Boolean(curRow ? curRow.affinity_locked : updatedCur.affinity_locked);
          const streakBonus = affCfg.enabled && !isLockedNow
            ? computeStreakBonus({ streakDays: nextStreak, isNewDay })
            : 0;
          const meaningfulMsg = !TRIVIAL_NOISE_RE.test(cleanText) && cleanText.length >= 6;
          let nextIntimacy = roundDimensionScore(curRow?.intimacy ?? updatedCur.intimacy ?? 0);
          if (affCfg.enabled && !isLockedNow) {
            const intGain = streakBonus + (meaningfulMsg && nextIntimacy < warmCap ? (isDirectToBot ? 0.5 : 0.2) : 0);
            if (intGain > 0) {
              const intCap = Math.max(nextIntimacy, warmCap + (streakBonus > 0 ? 15 : 0));
              nextIntimacy = roundDimensionScore(Math.min(100, Math.min(intCap, nextIntimacy + intGain)));
            }
          }
          const curAffBase = curRow ? roundAffectionScore(curRow.affinity) : 0;
          const finalAff = mergedUser && curRow && !isLockedNow
            ? (curAffBase < 0
                ? curAffBase
                : roundAffectionScore(Math.min(Math.max(curAffBase, warmCap), curAffBase + (curAffBase < warmCap ? affDelta : 0))))
            : roundAffectionScore(updatedCur.affinity);
          const effectiveAff = mergedUser && curRow
            ? (isLockedNow ? curAffBase : (curAffBase < 0 ? curAffBase : Math.max(roundAffectionScore(updatedCur.affinity), finalAff)))
            : roundAffectionScore(updatedCur.affinity);
          let nextTrust = roundDimensionScore(curRow ? curRow.trust : updatedCur.trust);
          if (affCfg.enabled && !isLockedNow && curAffBase >= 0 && warmCap > 0) {
            const trustWarmCap = Math.max(0, Math.round(warmCap * 0.65));
            const trustStreakGain = (isNewDay && nextStreak >= 2) ? (nextStreak >= 7 ? 0.6 : 0.3) : 0;
            const trustDirectGain = (meaningfulMsg && isDirectToBot && nextTrust < trustWarmCap) ? 0.15 : 0;
            const totalTrustGain = trustStreakGain + trustDirectGain;
            if (totalTrustGain > 0) {
              const trustCap = Math.max(nextTrust, trustWarmCap + (trustStreakGain > 0 ? 8 : 0));
              nextTrust = roundDimensionScore(Math.min(100, Math.min(trustCap, nextTrust + totalTrustGain)));
            }
          }
          const nextNote = curRow ? String(curRow.affinity_note || '') : String(updatedCur.affinity_note || '');
          const nextUpdatedAt = Math.max(Number(curRow?.affinity_updated_at) || 0, Number(updatedCur.affinity_updated_at) || 0);
          const nextImpJson = curRow?.emotion_imprint_json && curRow.emotion_imprint_json !== '{}'
            ? curRow.emotion_imprint_json
            : (updatedCur.emotion_imprint_json || '{}');
          const nextMsJson = curRow?.milestones_json && curRow.milestones_json !== '[]'
            ? curRow.milestones_json
            : (updatedCur.milestones_json || '[]');

          const firstMetTs = Math.min(
            Number(curRow?.first_met_at) > 0 ? Number(curRow.first_met_at) : Infinity,
            Number(updatedCur?.first_met_at) > 0 ? Number(updatedCur.first_met_at) : Infinity,
            now,
          );
          db.prepare(`
            UPDATE member_profiles
            SET affinity = ?, trust = ?, intimacy = ?, affinity_locked = ?, affinity_note = ?,
                affinity_updated_at = ?, streak_days = ?, last_interaction_date = ?,
                emotion_imprint_json = ?, milestones_json = ?, first_met_at = ?
            WHERE group_id = ? AND user_id = ?
          `).run(
            effectiveAff,
            nextTrust,
            nextIntimacy,
            isLockedNow ? 1 : 0,
            nextNote,
            nextUpdatedAt,
            nextStreak,
            todayDate,
            nextImpJson,
            nextMsJson,
            firstMetTs,
            profileGid,
            uid,
          );

          if (mergedUser) {
            const freshRow = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profileGid, uid);
            if (freshRow) syncUserAffectionRows(uid, freshRow, profileGid);
          }
        }
      }
    } catch (err) {
      log(`[memory-sqlite] 写入 L0 事件失败: ${err?.message ?? err}`);
    }
  }

  function maybeRecordConflict(newRow, candidates, nowMs = Date.now()) {
    let created = 0;
    const newOwner = String(newRow.owner_uid || '').trim();
    for (const row of candidates) {
      if (row.id === newRow.id) continue;
      if ((row.visibility || 'public') !== (newRow.visibility || 'public')) continue;
      const rowOwner = String(row.owner_uid || '').trim();
      if (newOwner !== rowOwner) continue;
      let reason = '';
      if (newRow.fact_key && row.fact_key && row.fact_key === newRow.fact_key && row.content !== newRow.content) {
        reason = `同属性键「${newRow.fact_key}」存在不同表述`;
      } else if (
        (() => {
          const sim = jaccardBigram(row.content, newRow.content);
          return sim >= 0.38 && sim < 0.78;
        })()
      ) {
        reason = '同范围内表述部分重叠，疑似状态变更或冲突';
      }
      if (!reason) continue;
      const a = Math.min(row.id, newRow.id);
      const b = Math.max(row.id, newRow.id);
      const dupConf = db.prepare(`
        SELECT 1 FROM memory_conflicts
        WHERE ((left_fact_id = ? AND right_fact_id = ?) OR (left_fact_id = ? AND right_fact_id = ?))
        LIMIT 1
      `).get(a, b, b, a);
      if (dupConf) continue;
      db.prepare(`
        INSERT INTO memory_conflicts(scope, owner_uid, fact_key, left_fact_id, right_fact_id, reason, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run(newRow.scope, newRow.owner_uid || row.owner_uid || '', newRow.fact_key || row.fact_key || '', a, b, reason, nowMs);
      created += 1;
      break;
    }
    return created;
  }

  function addFact({
    scope = 'global',
    kind = 'fact',
    category = '其他',
    factKey = '',
    eventDate = '',
    ownerUid = '',
    visibility = 'public',
    noInject = false,
    content = '',
    hooks = null,
    quote = '',
    importance = 3,
    intrinsicWeight = undefined,
    valence = undefined,
    nowMs = Date.now(),
    source = '',
    autoSupersede = undefined,
  } = {}) {
    if (closed) return { ok: false, reason: 'closed' };
    const clean = String(content ?? '').trim();
    if (source === 'bot_self' || /^\[Bot提问(?:参考|上下文)-/i.test(clean) || (kind === 'llm_sleep' && BOT_SELF_SPECULATION_RE.test(clean))) {
      return { ok: false, reason: 'rejected_by_anti_feedback_firewall' };
    }
    if (!passesMemoryQualityGate(clean)) {
      return { ok: false, reason: 'rejected_by_quality_gate' };
    }
    const scRaw = String(scope || 'global').trim() || 'global';
    const isDesktopPet = /^desktop:pet$/i.test(scRaw);
    const sc = isDesktopPet ? 'desktop:pet' : scRaw;
    const privM = /^(?:(?:qq|wechat):)?private:(\d+)$/i.exec(sc);
    const isPrivScope = isDesktopPet || Boolean(privM) || sc.startsWith('private:');
    const vis = (isPrivScope || String(visibility || 'public').trim() === 'dm') ? 'dm' : 'public';
    const noInj = noInject ? 1 : 0;
    const cleanKind = String(kind || 'fact').slice(0, 24);
    const cleanCat = String(category || '其他').trim().slice(0, 16) || '其他';
    const cleanKey = String(factKey || '').trim().slice(0, 48);
    const cleanDate = String(eventDate || '').trim().slice(0, 24);
    const rawOwner = String(ownerUid || '').trim();
    const fallbackOwner = privM ? privM[1] : (isDesktopPet ? resolveOwnerQq() : '');
    const cleanOwner = (rawOwner || fallbackOwner).slice(0, 48);
    const imp = Math.min(5, Math.max(1, Math.round(Number(importance) || 3)));
    const cleanIntrinsic = Math.min(5, Math.max(imp, Math.round(Number(intrinsicWeight) || imp)));
    const cleanHooks = buildFactHooks(clean, hooks);
    const cleanQuote = String(quote || '').trim().slice(0, 120);
    const cleanValence = (valence !== undefined && Number.isFinite(Number(valence)))
      ? Math.max(-1, Math.min(1, Number(valence)))
      : inferFactValence(clean);
    const compatScopes = expandQqCompatibleScopes(sc);
    const existingRows = compatScopes.length === 1
      ? stmtSelectScopeFacts.all(compatScopes[0])
      : db.prepare(`
          SELECT * FROM memory_facts
          WHERE scope IN (${compatScopes.map(() => '?').join(', ')}) AND archived = 0
          ORDER BY updated_at DESC LIMIT 150
        `).all(...compatScopes);
    const activeOwnerQq = resolveOwnerQq();
    const activeOwnerWx = resolveOwnerWechatId();
    const seedOwner = activeOwnerQq || activeOwnerWx;
    let firstEraFlag = 0;
    if (seedOwner && isOwnerMemoryFact(sc, cleanOwner, activeOwnerQq, activeOwnerWx)) {
      const firstMeetAt = resolveFirstOwnerAt(activeOwnerQq, nowMs);
      if (firstMeetAt > 0) {
        const eraEval = evaluateFirstEraProtection({
          ownerQq: seedOwner,
          firstMeetAt,
          createdAt: nowMs,
          seed: `${cleanKey}|${clean}`,
        });
        if (eraEval.protected) firstEraFlag = 1;
      }
    }
    const existing = existingRows.filter(
      (r) => (r.visibility || 'public') === vis && String(r.owner_uid || '').trim() === cleanOwner,
    );
    for (const row of existing) {
      if (row.content === clean || jaccardBigram(row.content, clean) >= 0.78) {
        stmtBumpFact.run(imp, cleanIntrinsic, noInj, firstEraFlag, cleanHooks, cleanHooks, cleanQuote, cleanQuote, nowMs, row.id);
        if (!row.hooks && cleanHooks) {
          upsertMemoryFactSegFts(row.id, row.content, row.fact_key || '', cleanHooks);
        }
        return {
          ok: true,
          id: row.id,
          merged: true,
          firstEraProtected: Boolean(firstEraFlag || row.first_era),
        };
      }
    }
    const res = stmtInsertFact.run(
      sc, cleanKind, cleanCat, cleanKey, cleanDate, cleanOwner, vis, noInj, firstEraFlag,
      clean, cleanHooks, cleanQuote, imp, cleanIntrinsic, cleanValence, nowMs, nowMs,
    );
    const newId = Number(res.lastInsertRowid);
    upsertMemoryFactSegFts(newId, clean, cleanKey, cleanHooks);

    // 猫的记忆同 fact_key 即时新替旧（Supersede）：Agent / Sleep / LLM 画像归纳或显式 autoSupersede=true 时当场软归档旧条
    const shouldAutoSupersede = autoSupersede === true || (
      autoSupersede === undefined && (
        source === 'agent'
        || source === 'sleep_llm'
        || source === 'member_llm'
        || source === 'auto_supersede'
        || cleanKind === 'llm_sleep'
      )
    );
    const supersededIds = [];
    if (shouldAutoSupersede && cleanKey && !noInj) {
      for (const oldRow of existing) {
        if (Number(oldRow.no_inject) === 1) continue;
        if (oldRow.fact_key === cleanKey && oldRow.content !== clean && imp >= (Number(oldRow.importance) || 3) - 1) {
          const archRes = db.prepare(`
            UPDATE memory_facts SET archived = 1, superseded_by = ?, updated_at = ?
            WHERE id = ? AND archived = 0
          `).run(newId, nowMs, oldRow.id);
          if (archRes.changes > 0) {
            hasSupersededFactsCache = true;
            supersededIds.push(oldRow.id);
            try {
              db.prepare(`
                UPDATE memory_conflicts
                SET status = 'resolved', resolution = 'auto_supersede', resolved_at = ?
                WHERE status = 'pending' AND (left_fact_id = ? OR right_fact_id = ?)
              `).run(nowMs, oldRow.id, oldRow.id);
            } catch {}
            writeAudit(
              'supersede',
              'fact',
              sc,
              String(oldRow.id),
              `同键「${cleanKey}」旧记忆 #${oldRow.id} 被新记忆 #${newId} 即时取代`,
              nowMs,
            );
          }
        }
      }
    }

    const supersededSet = new Set(supersededIds);
    const remainingForConflict = supersededSet.size > 0
      ? existing.filter((r) => !supersededSet.has(r.id))
      : existing;
    const conflictCount = maybeRecordConflict({
      id: newId,
      scope: sc,
      owner_uid: cleanOwner,
      fact_key: cleanKey,
      visibility: vis,
      content: clean,
    }, remainingForConflict, nowMs);
    writeAudit('add', 'fact', sc, String(newId), `${vis === 'dm' ? '[私聊]' : ''}[${cleanCat}] ${clean.slice(0, 80)}`, nowMs);
    return {
      ok: true,
      id: newId,
      merged: false,
      conflictCreated: conflictCount > 0,
      supersededIds,
      firstEraProtected: Boolean(firstEraFlag),
      hooks: cleanHooks,
      quote: cleanQuote,
      valence: cleanValence,
    };
  }

  function updateFact({
    id,
    content,
    category,
    kind,
    importance,
    factKey,
    eventDate,
    visibility,
    noInject,
    hooks,
    quote,
    valence,
    nowMs = Date.now(),
  } = {}) {
    if (closed) return { ok: false, reason: 'closed' };
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return { ok: false, reason: 'invalid_id' };
    const cur = db.prepare(`SELECT * FROM memory_facts WHERE id = ?`).get(numId);
    if (!cur) return { ok: false, reason: 'not_found' };
    const nextContent = content !== undefined ? String(content).trim() : cur.content;
    if (!passesMemoryQualityGate(nextContent)) return { ok: false, reason: 'rejected_by_quality_gate' };
    const nextCat = category !== undefined ? (String(category).trim().slice(0, 16) || '其他') : (cur.category || '其他');
    const nextKind = kind !== undefined ? (String(kind).trim().slice(0, 24) || 'fact') : (cur.kind || 'fact');
    const nextImp = importance !== undefined ? Math.min(5, Math.max(1, Math.round(Number(importance) || 3))) : cur.importance;
    const nextIntrinsic = importance !== undefined
      ? Math.max(nextImp, Number(cur.intrinsic_weight) || 0)
      : Math.max(Number(cur.intrinsic_weight) || 0, nextImp);
    const nextKey = factKey !== undefined ? String(factKey).trim().slice(0, 48) : (cur.fact_key || '');
    const nextDate = eventDate !== undefined ? String(eventDate).trim().slice(0, 24) : (cur.event_date || '');
    const nextHooks = hooks !== undefined
      ? buildFactHooks(nextContent, hooks)
      : (nextContent !== cur.content ? buildFactHooks(nextContent, cur.hooks) : String(cur.hooks || ''));
    const nextQuote = quote !== undefined ? String(quote || '').trim().slice(0, 120)
      : (nextContent === cur.content ? String(cur.quote || '') : '');
    const nextValence = valence !== undefined
      ? Math.max(-1, Math.min(1, Number(valence) || 0))
      : (nextContent !== cur.content ? inferFactValence(nextContent) : (Number(cur.valence) || 0));
    const isCurPriv = /^(?:(?:qq|wechat):)?private:/i.test(String(cur.scope || ''));
    const nextVis = isCurPriv
      ? 'dm'
      : (visibility !== undefined ? (String(visibility) === 'dm' ? 'dm' : 'public') : (cur.visibility || 'public'));
    const nextNoInject = noInject !== undefined ? (noInject ? 1 : 0) : (Number(cur.no_inject) ? 1 : 0);
    db.prepare(`
      UPDATE memory_facts
      SET content = ?, category = ?, kind = ?, importance = ?, intrinsic_weight = ?, fact_key = ?, event_date = ?,
          visibility = ?, no_inject = ?, hooks = ?, quote = ?, valence = ?, updated_at = ?
      WHERE id = ?
    `).run(nextContent, nextCat, nextKind, nextImp, nextIntrinsic, nextKey, nextDate, nextVis, nextNoInject, nextHooks, nextQuote, nextValence, nowMs, numId);
    if (nextContent !== cur.content || nextKey !== (cur.fact_key || '') || nextHooks !== (cur.hooks || '')) {
      upsertMemoryFactSegFts(numId, nextContent, nextKey, nextHooks);
      if (nextContent !== cur.content) {
        try { db.prepare(`DELETE FROM memory_embeddings WHERE fact_id = ?`).run(numId); } catch {}
      }
    }
    writeAudit('update', 'fact', cur.scope, String(numId), `[${nextCat}] ${nextContent.slice(0, 80)}`, nowMs);
    return { ok: true, id: numId };
  }

  function archiveFact(id, nowMs = Date.now()) {
    if (closed) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const cur = db.prepare(`SELECT scope, content FROM memory_facts WHERE id = ?`).get(numId);
    const res = db.prepare(`UPDATE memory_facts SET archived = 1, updated_at = ? WHERE id = ? AND archived = 0`).run(nowMs, numId);
    if (res.changes > 0 && cur) writeAudit('archive', 'fact', cur.scope, String(numId), cur.content.slice(0, 80), nowMs);
    return res.changes > 0;
  }

  function restoreFact(id, nowMs = Date.now()) {
    if (closed) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const cur = db.prepare(`SELECT scope, content FROM memory_facts WHERE id = ?`).get(numId);
    const res = db.prepare(`UPDATE memory_facts SET archived = 0, superseded_by = 0, updated_at = ? WHERE id = ? AND archived = 1`).run(nowMs, numId);
    if (res.changes > 0 && cur) writeAudit('restore', 'fact', cur.scope, String(numId), cur.content.slice(0, 80), nowMs);
    return res.changes > 0;
  }

  /**
   * 一键撤销「同键新替旧」：恢复被取代的旧记忆（清零 superseded_by），同时归档取代它的新记忆以防新旧冲突并存。
   */
  function undoSupersedeFact(id, nowMs = Date.now()) {
    if (closed) return { ok: false, reason: 'closed' };
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return { ok: false, reason: 'invalid_id' };
    const cur = db.prepare(`SELECT * FROM memory_facts WHERE id = ?`).get(numId);
    if (!cur) return { ok: false, reason: 'not_found' };
    const successorId = Number(cur.superseded_by) || 0;
    if (!cur.archived && successorId <= 0) {
      return { ok: false, reason: 'not_superseded' };
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE memory_facts SET archived = 0, superseded_by = 0, updated_at = ? WHERE id = ?`).run(nowMs, numId);
      let archivedSuccessor = false;
      if (successorId > 0) {
        const sRes = db.prepare(`UPDATE memory_facts SET archived = 1, updated_at = ? WHERE id = ? AND archived = 0`).run(nowMs, successorId);
        archivedSuccessor = sRes.changes > 0;
      }
      db.exec('COMMIT');
      writeAudit(
        'undo_supersede',
        'fact',
        cur.scope,
        String(numId),
        `撤销取代：恢复旧记忆 #${numId}${successorId ? `，归档新记忆 #${successorId}` : ''}`,
        nowMs,
      );
      return {
        ok: true,
        id: numId,
        restoredId: numId,
        archivedSuccessorId: successorId,
        archivedSuccessor,
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      return { ok: false, reason: err?.message ?? String(err) };
    }
  }

  function deleteFact(id) {
    if (closed) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const cur = db.prepare(`SELECT scope, content FROM memory_facts WHERE id = ?`).get(numId);
    const res = stmtDeleteFact.run(numId);
    try { db.prepare(`DELETE FROM memory_embeddings WHERE fact_id = ?`).run(numId); } catch {}
    try { db.prepare(`DELETE FROM memory_conflicts WHERE left_fact_id = ? OR right_fact_id = ?`).run(numId, numId); } catch {}
    if (res.changes > 0 && cur) writeAudit('delete', 'fact', cur.scope, String(numId), cur.content.slice(0, 80));
    return res.changes > 0;
  }

  function upsertFactEmbedding({ factId, model = '', vector = [], nowMs = Date.now() } = {}) {
    if (closed) return false;
    const fid = Number(factId);
    if (!Number.isSafeInteger(fid) || fid <= 0 || !Array.isArray(vector) || vector.length === 0) return false;
    const cleanVec = vector.map((n) => Number(Number(n).toFixed(6)) || 0);
    db.prepare(`
      INSERT INTO memory_embeddings(fact_id, model, dim, vector_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(fact_id) DO UPDATE SET
        model = excluded.model,
        dim = excluded.dim,
        vector_json = excluded.vector_json,
        updated_at = excluded.updated_at
    `).run(fid, String(model || '').slice(0, 100), cleanVec.length, JSON.stringify(cleanVec), Number(nowMs) || Date.now());
    // Timestamps may repeat when multiple updates land in the same millisecond.
    factVectors.delete(fid);
    return true;
  }

  function getEmbeddingStats(targetModel = '') {
    if (closed) return { totalFacts: 0, embeddedFacts: 0, missingFacts: 0, mismatchedFacts: 0, models: [] };
    const cleanTarget = String(targetModel || '').trim();
    const hasTarget = Boolean(cleanTarget && cleanTarget !== 'none');
    const totalFacts = Number(db.prepare(`SELECT COUNT(*) AS c FROM memory_facts WHERE archived = 0`).get()?.c) || 0;
    const embeddedFacts = Number(db.prepare(`
      SELECT COUNT(*) AS c FROM memory_embeddings e
      JOIN memory_facts f ON f.id = e.fact_id
      WHERE f.archived = 0
    `).get()?.c) || 0;
    const mismatchedFacts = hasTarget
      ? (Number(db.prepare(`
          SELECT COUNT(*) AS c FROM memory_embeddings e
          JOIN memory_facts f ON f.id = e.fact_id
          WHERE f.archived = 0 AND COALESCE(e.model, '') <> ?
        `).get(cleanTarget)?.c) || 0)
      : 0;
    const models = db.prepare(`
      SELECT e.model AS model, e.dim AS dim, COUNT(*) AS count
      FROM memory_embeddings e
      JOIN memory_facts f ON f.id = e.fact_id
      WHERE f.archived = 0
      GROUP BY e.model, e.dim
      ORDER BY count DESC
    `).all().map((r) => ({
      model: String(r.model || ''),
      dim: Number(r.dim) || 0,
      count: Number(r.count) || 0,
    }));
    return {
      totalFacts,
      embeddedFacts,
      missingFacts: Math.max(0, totalFacts - embeddedFacts),
      mismatchedFacts,
      ...(hasTarget ? { targetModel: cleanTarget, matchedFacts: Math.max(0, embeddedFacts - mismatchedFacts) } : {}),
      models,
    };
  }

  async function syncMissingEmbeddings({
    embedFn = null,
    modelName = '',
    limit = 200,
    includeMismatched = true,
    forceAll = false,
  } = {}) {
    if (closed || typeof embedFn !== 'function') {
      return { processed: 0, embedded: 0, upgraded: 0, failed: 0 };
    }
    const lim = Math.min(2000, Math.max(1, Math.round(Number(limit) || 200)));
    const cleanModel = String(modelName || '').trim();
    const checkMismatch = Boolean(includeMismatched && cleanModel && cleanModel !== 'none');
    let rows;
    if (forceAll) {
      rows = db.prepare(`
        SELECT f.id, f.content, e.model AS prev_model FROM memory_facts f
        LEFT JOIN memory_embeddings e ON f.id = e.fact_id
        WHERE f.archived = 0
        ORDER BY f.importance DESC, f.updated_at DESC
        LIMIT ?
      `).all(lim);
    } else if (checkMismatch) {
      rows = db.prepare(`
        SELECT f.id, f.content, e.model AS prev_model FROM memory_facts f
        LEFT JOIN memory_embeddings e ON f.id = e.fact_id
        WHERE f.archived = 0 AND (e.fact_id IS NULL OR COALESCE(e.model, '') <> ?)
        ORDER BY CASE WHEN e.fact_id IS NULL THEN 0 ELSE 1 END, f.importance DESC, f.updated_at DESC
        LIMIT ?
      `).all(cleanModel, lim);
    } else {
      rows = db.prepare(`
        SELECT f.id, f.content, e.model AS prev_model FROM memory_facts f
        LEFT JOIN memory_embeddings e ON f.id = e.fact_id
        WHERE f.archived = 0 AND e.fact_id IS NULL
        ORDER BY f.importance DESC, f.updated_at DESC
        LIMIT ?
      `).all(lim);
    }

    let embedded = 0;
    let upgraded = 0;
    let failed = 0;
    let lastError = '';
    for (const r of rows) {
      try {
        const vec = await embedFn(r.content);
        if (Array.isArray(vec) && vec.length > 0 && upsertFactEmbedding({ factId: r.id, model: cleanModel, vector: vec })) {
          embedded += 1;
          if (r.prev_model && r.prev_model !== cleanModel) upgraded += 1;
        } else {
          failed += 1;
          if (!lastError) lastError = 'Embedding 返回空向量';
        }
      } catch (err) {
        failed += 1;
        if (!lastError) lastError = String(err?.message ?? err).slice(0, 180);
      }
    }
    return {
      processed: rows.length,
      embedded,
      upgraded,
      failed,
      ...(lastError ? { lastError } : {}),
    };
  }

  function upsertProfile({
    groupId = '',
    userId = '',
    nickname = '',
    summary = undefined,
    tags = null,
    aliases = null,
    relation = undefined,
    dmNickname = undefined,
    dmRelation = undefined,
    dmSummary = undefined,
    jokes = null,
    affinity = undefined,
    affinityLocked = undefined,
    affinityNote = undefined,
    nowMs = Date.now(),
  } = {}) {
    if (closed) return false;
    const gid = normalizeProfileGroupId(groupId);
    const cleanName = sanitizeDisplayName(nickname, 40);
    const rawUid = String(userId || '').trim();
    let uid = rawUid.startsWith('name:')
      ? rawUid
      : (/^\d+$/.test(rawUid) ? rawUid : '');
    if (!gid) return false;
    if (!uid && cleanName) {
      const byName = db.prepare(`SELECT user_id FROM member_profiles WHERE group_id = ? AND nickname = ? LIMIT 1`).get(gid, cleanName);
      uid = byName?.user_id || `name:${cleanName}`;
    }
    if (!uid && rawUid) {
      const fallbackNick = sanitizeDisplayName(rawUid, 40);
      if (fallbackNick) {
        const byRaw = db.prepare(`SELECT user_id FROM member_profiles WHERE group_id = ? AND nickname = ? LIMIT 1`).get(gid, fallbackNick);
        uid = byRaw?.user_id || `name:${fallbackNick}`;
      }
    }
    if (!uid) return false;
    const cleanSum = String(summary ?? '').trim().slice(0, 240);
    const tagsJson = JSON.stringify(
      Array.isArray(tags) ? tags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 8) : [],
    );
    const aliasesJson = JSON.stringify(
      Array.isArray(aliases) ? aliases.map((t) => sanitizeDisplayName(t, 30)).filter(Boolean).slice(0, 8) : [],
    );
    const jokesJson = JSON.stringify(
      Array.isArray(jokes) ? jokes.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 12) : [],
    );
    const cleanRel = relation !== undefined ? String(relation || '').trim().slice(0, 60) : null;
    const cleanDmNick = dmNickname !== undefined ? sanitizeDisplayName(dmNickname, 40) : null;
    const cleanDmRel = dmRelation !== undefined ? String(dmRelation || '').trim().slice(0, 60) : null;
    const cleanDmSum = dmSummary !== undefined ? String(dmSummary || '').trim().slice(0, 240) : null;

    const cur = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(gid, uid);
    if (!cur) {
      const initAff = affinity !== undefined ? roundAffectionScore(affinity) : 0;
      const initLock = affinityLocked ? 1 : 0;
      const initNote = affinityNote !== undefined ? String(affinityNote || '').trim().slice(0, 120) : '';
      db.prepare(`
        INSERT INTO member_profiles(
          group_id, user_id, nickname, summary, tags_json,
          aliases_json, relation, dm_nickname, dm_relation, dm_summary, jokes_json,
          msg_count, interaction_count, affinity, affinity_locked, affinity_note, affinity_updated_at,
          last_seen_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?)
      `).run(
        gid, uid, cleanName, cleanSum, tagsJson,
        aliasesJson, cleanRel || '', cleanDmNick || '', cleanDmRel || '', cleanDmSum || '', jokesJson,
        initAff, initLock, initNote, affinity !== undefined ? nowMs : 0,
        nowMs, nowMs,
      );
    } else {
      const nextSum = summary !== undefined ? cleanSum : cur.summary;
      const nextTags = tags !== null ? tagsJson : cur.tags_json;
      const nextAliases = aliases !== null ? aliasesJson : (cur.aliases_json || '[]');
      const nextJokes = jokes !== null ? jokesJson : (cur.jokes_json || '[]');
      const nextRel = cleanRel !== null ? cleanRel : (cur.relation || '');
      const nextDmNick = cleanDmNick !== null ? cleanDmNick : (cur.dm_nickname || '');
      const nextDmRel = cleanDmRel !== null ? cleanDmRel : (cur.dm_relation || '');
      const nextDmSum = cleanDmSum !== null ? cleanDmSum : (cur.dm_summary || '');
      const nextAff = affinity !== undefined ? roundAffectionScore(affinity) : roundAffectionScore(cur.affinity);
      const nextLock = affinityLocked !== undefined ? (affinityLocked ? 1 : 0) : Number(cur.affinity_locked || 0);
      const nextNote = affinityNote !== undefined ? String(affinityNote || '').trim().slice(0, 120) : (cur.affinity_note || '');
      const nextAffTs = (affinity !== undefined || affinityLocked !== undefined) ? nowMs : (Number(cur.affinity_updated_at) || 0);
      db.prepare(`
        UPDATE member_profiles SET
          nickname = CASE WHEN ? <> '' THEN ? ELSE nickname END,
          summary = ?,
          tags_json = ?,
          aliases_json = ?,
          relation = ?,
          dm_nickname = ?,
          dm_relation = ?,
          dm_summary = ?,
          jokes_json = ?,
          affinity = ?,
          affinity_locked = ?,
          affinity_note = ?,
          affinity_updated_at = ?,
          updated_at = ?
        WHERE group_id = ? AND user_id = ?
      `).run(
        cleanName, cleanName, nextSum, nextTags,
        nextAliases, nextRel, nextDmNick, nextDmRel, nextDmSum, nextJokes,
        nextAff, nextLock, nextNote, nextAffTs,
        nowMs, gid, uid,
      );
    }
    // 私聊专属字段（dm_*）同步维护到对应平台的 private 权威行（QQ -> private，微信 -> wechat:private），防止跨平台串线
    const privGid = isWechatGroupId(gid) ? 'wechat:private' : 'private';
    if (gid !== privGid && (cleanDmNick !== null || cleanDmRel !== null || cleanDmSum !== null)) {
      const privCur = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(privGid, uid);
      if (!privCur) {
        if (cleanDmNick || cleanDmRel || cleanDmSum) {
          db.prepare(`
            INSERT INTO member_profiles(
              group_id, user_id, nickname, summary, tags_json,
              aliases_json, relation, dm_nickname, dm_relation, dm_summary, jokes_json,
              msg_count, interaction_count, affinity, affinity_locked, affinity_note, affinity_updated_at,
              last_seen_at, updated_at
            )
            VALUES (?, ?, ?, '', '[]', '[]', '', ?, ?, ?, '[]', 0, 0, 0, 0, '', 0, ?, ?)
          `).run(privGid, uid, cleanName, cleanDmNick || '', cleanDmRel || '', cleanDmSum || '', nowMs, nowMs);
        }
      } else {
        db.prepare(`
          UPDATE member_profiles SET
            dm_nickname = ?,
            dm_relation = ?,
            dm_summary = ?,
            updated_at = ?
          WHERE group_id = ? AND user_id = ?
        `).run(
          cleanDmNick !== null ? cleanDmNick : (privCur.dm_nickname || ''),
          cleanDmRel !== null ? cleanDmRel : (privCur.dm_relation || ''),
          cleanDmSum !== null ? cleanDmSum : (privCur.dm_summary || ''),
          nowMs,
          privGid,
          uid,
        );
      }
    }
    writeAudit('update', 'profile', formatProfileScope(gid, uid), uid, `更新画像 ${cleanName || uid}`, nowMs);
    return true;
  }

  function deleteProfile({ groupId = '', userId = '' } = {}) {
    if (closed) return false;
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const digitUid = rawUid.replace(/\D/g, '');
    const uid = rawUid.startsWith('name:') ? rawUid : (digitUid || rawUid);
    if (!gid || !uid) return false;
    const res = db.prepare(`DELETE FROM member_profiles WHERE group_id = ? AND user_id = ?`).run(gid, uid);
    return Number(res.changes) > 0;
  }

  function listMemberEvents({ groupId = '', userId = '', limit = 30 } = {}) {
    if (closed) return [];
    const lim = Math.min(100, Math.max(1, Number(limit) || 30));
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    const clauses = [];
    const params = [];
    if (gid === 'wechat:private') {
      clauses.push("(group_id = 'wechat:private' OR LOWER(scope) LIKE 'wechat:private:%')");
    } else if (gid === 'private') {
      clauses.push("(group_id = 'private' OR LOWER(scope) LIKE 'private:%' OR LOWER(scope) LIKE 'qq:private:%')");
    } else if (gid) {
      clauses.push('group_id = ?');
      params.push(gid);
    }
    if (uid) {
      clauses.push('user_id = ?');
      params.push(uid);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.prepare(`
      SELECT id, scope, group_id, user_id, nickname, text, is_self, created_at
      FROM raw_events
      ${whereSql}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(...params, lim);
    return rows.map((r) => ({
      id: r.id,
      scope: r.scope,
      groupId: r.group_id,
      userId: r.user_id,
      nickname: sanitizeDisplayName(r.nickname, 40),
      text: r.text,
      isSelf: Boolean(r.is_self),
      createdAt: r.created_at,
    }));
  }

  function listProfiles({ groupId = '', limit = 40 } = {}) {
    if (closed) return [];
    const lim = Math.min(300, Math.max(1, Number(limit) || 40));
    const gid = normalizeProfileGroupId(groupId);
    const rows = gid
      ? db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? ORDER BY affinity DESC, msg_count DESC, last_seen_at DESC LIMIT ?`).all(gid, lim)
      : db.prepare(`SELECT * FROM member_profiles ORDER BY affinity DESC, msg_count DESC, last_seen_at DESC LIMIT ?`).all(lim);
    return rows.map((r) => {
      const wcFlag = isWechatGroupId(r.group_id) ? 1 : 0;
      const dmScope = wcFlag ? `wechat:private:${r.user_id}` : `private:${r.user_id}`;
      const dmFactsRow = db.prepare(`
        SELECT COUNT(*) AS c FROM memory_facts
        WHERE archived = 0 AND visibility = 'dm' AND (owner_uid = ? OR scope = ?)
          AND ((? = 1 AND LOWER(scope) LIKE 'wechat:%') OR (? = 0 AND LOWER(scope) NOT LIKE 'wechat:%'))
      `).get(r.user_id, dmScope, wcFlag, wcFlag);
      const factCntRow = db.prepare(`
        SELECT COUNT(*) AS c FROM memory_facts
        WHERE archived = 0 AND (owner_uid = ? OR scope = ?)
          AND ((? = 1 AND LOWER(scope) LIKE 'wechat:%') OR (? = 0 AND LOWER(scope) NOT LIKE 'wechat:%'))
      `).get(r.user_id, dmScope, wcFlag, wcFlag);
      return {
        groupId: r.group_id,
        userId: r.user_id,
        nickname: sanitizeDisplayName(r.nickname, 40),
        summary: r.summary,
        tags: safeParseJsonArray(r.tags_json, 8),
        aliases: safeParseJsonArray(r.aliases_json, 8),
        relation: r.relation || '',
        dmNickname: sanitizeDisplayName(r.dm_nickname, 40),
        dmRelation: r.dm_relation || '',
        dmSummary: r.dm_summary || '',
        jokes: safeParseJsonArray(r.jokes_json, 12),
        hasDm: Boolean(r.dm_summary || r.dm_nickname || r.dm_relation || (Number(dmFactsRow?.c) || 0) > 0),
        factCount: Number(factCntRow?.c) || 0,
        msgCount: r.msg_count,
        interactionCount: r.interaction_count,
        affinity: roundAffectionScore(r.affinity),
        trust: roundDimensionScore(r.trust),
        intimacy: roundDimensionScore(r.intimacy),
        affinityLocked: Boolean(r.affinity_locked),
        affinityNote: r.affinity_note || '',
        affinityUpdatedAt: Number(r.affinity_updated_at) || 0,
        affinityStage: resolveAffectionStage(r.affinity),
        compositeProfile: resolveCompositeRelationshipProfile({
          affinity: r.affinity,
          trust: r.trust,
          intimacy: r.intimacy,
        }),
        streakDays: Number(r.streak_days) || 0,
        activeImprint: resolveActiveEmotionImprint(r.emotion_imprint_json),
        milestones: safeParseJsonArray(r.milestones_json, 12),
        isOwnerMerged: isMergedOwner(r.user_id, Boolean(wcFlag)),
        isAffectionMerged: isMergedUser(r.user_id, Boolean(wcFlag)),
        linkedIdentity: (() => {
          const lnk = findIdentityLink(r.user_id, Boolean(wcFlag));
          return lnk ? { qq: lnk.qq, wechat: lnk.wechat, label: lnk.label || '', isOwner: Boolean(lnk.isOwner) } : null;
        })(),
        lastSeenAt: r.last_seen_at,
        updatedAt: r.updated_at,
      };
    });
  }

  function resolveTargetMember({ groupId = '', userId = '', nickname = '' } = {}) {
    let gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const cleanNick = sanitizeDisplayName(nickname, 40);
    let uid = rawUid.startsWith('name:')
      ? rawUid
      : (/^\d+$/.test(rawUid) ? rawUid : '');

    if (!gid && uid) {
      const foundProf = db.prepare(`
        SELECT group_id FROM member_profiles WHERE user_id = ? ORDER BY updated_at DESC, rowid ASC LIMIT 1
      `).get(uid);
      gid = foundProf?.group_id || 'private';
    }
    if (!gid) return null;

    if (!uid && cleanNick) {
      // 1. 先按群内画像昵称（仅私聊允许匹配 dm_nickname）及 JS 精确解析 aliases_json 匹配，禁用未转义 SQL LIKE 通配符
      const profCandidates = db.prepare(`
        SELECT user_id, nickname, dm_nickname, aliases_json FROM member_profiles
        WHERE group_id = ?
        ORDER BY updated_at DESC
      `).all(gid);
      const exactMatches = profCandidates.filter((row) => {
        if (row.nickname === cleanNick) return true;
        if (isPrivateProfileGroupId(gid) && row.dm_nickname === cleanNick) return true;
        const aliasesArr = safeParseJsonArray(row.aliases_json, 12);
        return aliasesArr.includes(cleanNick);
      });
      const distinctUids = [...new Set(exactMatches.map((r) => r.user_id).filter(Boolean))];
      if (distinctUids.length === 1) {
        uid = distinctUids[0];
      } else if (distinctUids.length === 0) {
        // 2. 再从 L0 最近发言记录反查真实数字 QQ 号，兼容隐藏 QQ 号隐私模式下的昵称定位
        const byEvent = db.prepare(`
          SELECT user_id FROM raw_events
          WHERE group_id = ? AND nickname = ? AND is_self = 0 AND user_id <> ''
          ORDER BY id DESC LIMIT 1
        `).get(gid, cleanNick);
        uid = byEvent?.user_id || `name:${cleanNick}`;
      } else {
        // 同群存在多个同名/同别名不同 QQ 号成员：精确优先匹配 nickname 本名唯一者，否则拒绝盲改他人
        const nickOnly = [...new Set(exactMatches.filter((r) => r.nickname === cleanNick).map((r) => r.user_id))];
        if (nickOnly.length === 1) uid = nickOnly[0];
        else return null;
      }
    }
    if (!uid) return null;
    const cur = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(gid, uid);
    return {
      gid,
      uid,
      nickname: cleanNick || sanitizeDisplayName(cur?.nickname || '', 40) || uid,
      cur,
    };
  }

  function insertAffectionLog({
    scope = '',
    groupId = '',
    userId = '',
    nickname = '',
    source = 'llm',
    rawDelta = 0,
    appliedDelta = 0,
    beforeScore = 0,
    afterScore = 0,
    stageKey = '',
    stageLabel = '',
    damped = false,
    damperNote = '',
    reason = '',
    nowMs = Date.now(),
  } = {}) {
    if (closed) return;
    try {
      const dateStr = getAffectionBeijingDate(nowMs);
      db.prepare(`
        INSERT INTO member_affection_logs(
          scope, group_id, user_id, nickname, source,
          raw_delta, applied_delta, before_score, after_score,
          stage_key, stage_label, damped, damper_note, reason, date_str, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        String(scope || '').slice(0, 64),
        String(groupId || '').slice(0, 32),
        String(userId || '').slice(0, 48),
        sanitizeDisplayName(nickname, 40),
        String(source || 'llm').slice(0, 24),
        Number(rawDelta) || 0,
        Number(appliedDelta) || 0,
        Number(beforeScore) || 0,
        Number(afterScore) || 0,
        String(stageKey || '').slice(0, 24),
        String(stageLabel || '').slice(0, 24),
        damped ? 1 : 0,
        String(damperNote || '').slice(0, 120),
        String(reason || '').trim().slice(0, 140),
        dateStr,
        Number(nowMs) || Date.now(),
      );
      const cnt = Number(db.prepare(`SELECT COUNT(*) AS c FROM member_affection_logs`).get()?.c) || 0;
      if (cnt > 1000) {
        const cut = db.prepare(`SELECT id FROM member_affection_logs ORDER BY id DESC LIMIT 1 OFFSET 999`).get();
        if (cut?.id) db.prepare(`DELETE FROM member_affection_logs WHERE id < ?`).run(cut.id);
      }
    } catch {}
  }

  function listAffectionLogs({ groupId = '', userId = '', limit = 40 } = {}) {
    if (closed) return [];
    const lim = Math.min(200, Math.max(1, Number(limit) || 40));
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : rawUid.replace(/\D/g, '');
    const clauses = [];
    const params = [];
    const isWcGid = gid ? isWechatGroupId(gid) : false;
    const mergedLogs = Boolean(gid && uid && isMergedUser(uid, isWcGid));
    if (gid && !mergedLogs) {
      clauses.push('group_id = ?');
      params.push(gid);
    }
    if (mergedLogs) {
      const cw = buildClusterWhereSql(getIdentityCluster(uid, isWcGid).members, 'user_id', 'group_id');
      clauses.push(cw.sql);
      params.push(...cw.args);
    } else if (uid) {
      clauses.push('user_id = ?');
      params.push(uid);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return db.prepare(`
      SELECT * FROM member_affection_logs ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(...params, lim).map((r) => ({
      id: r.id,
      scope: r.scope,
      groupId: r.group_id,
      userId: r.user_id,
      nickname: sanitizeDisplayName(r.nickname, 40),
      source: r.source,
      rawDelta: Number(r.raw_delta) || 0,
      appliedDelta: Number(r.applied_delta) || 0,
      beforeScore: roundAffectionScore(r.before_score),
      afterScore: roundAffectionScore(r.after_score),
      stageKey: r.stage_key,
      stageLabel: r.stage_label,
      damped: Boolean(r.damped),
      damperNote: r.damper_note || '',
      reason: r.reason || '',
      dateStr: r.date_str || '',
      createdAt: Number(r.created_at) || 0,
    }));
  }

  /**
   * 管理员手动设置好感度分值与锁定状态（WebUI 专用，绕过自动阻尼，立即生效并记入审计账本）。
   */
  function setMemberAffection({
    groupId = '',
    userId = '',
    nickname = '',
    affinity = undefined,
    trust = undefined,
    intimacy = undefined,
    locked = undefined,
    note = undefined,
    clearImprint = false,
    reason = '控制台手动修改',
    nowMs = Date.now(),
  } = {}) {
    if (closed) return { ok: false, error: 'closed' };
    const target = resolveTargetMember({ groupId, userId, nickname });
    if (!target) return { ok: false, error: 'missing_target' };
    const { gid, uid, cur } = target;
    const wcFlag = isWechatGroupId(gid) ? 1 : 0;
    const mergedUser = isMergedUser(uid, Boolean(wcFlag));
    const cwSet = mergedUser ? buildClusterWhereSql(getIdentityCluster(uid, Boolean(wcFlag)).members, 'user_id', 'group_id') : null;
    const authCur = cur || (cwSet
      ? db.prepare(`
          SELECT * FROM member_profiles
          WHERE ${cwSet.sql}
          ORDER BY affinity_locked DESC, affinity DESC, updated_at DESC, rowid ASC LIMIT 1
        `).get(...cwSet.args)
      : null);
    const beforeScore = roundAffectionScore(authCur?.affinity ?? 0);
    const afterScore = affinity !== undefined && affinity !== null && affinity !== ''
      ? roundAffectionScore(affinity)
      : beforeScore;
    const afterTrust = trust !== undefined && trust !== null && trust !== ''
      ? roundDimensionScore(trust)
      : roundDimensionScore(authCur?.trust ?? 0);
    const afterIntimacy = intimacy !== undefined && intimacy !== null && intimacy !== ''
      ? roundDimensionScore(intimacy)
      : roundDimensionScore(authCur?.intimacy ?? 0);
    const nextLocked = locked !== undefined ? Boolean(locked) : Boolean(authCur?.affinity_locked);
    const nextNote = note !== undefined ? String(note || '').trim().slice(0, 120) : String(authCur?.affinity_note || '');

    upsertProfile({
      groupId: gid,
      userId: uid,
      nickname: target.nickname,
      affinity: afterScore,
      affinityLocked: nextLocked,
      affinityNote: nextNote,
      nowMs,
    });
    const nextImpJson = clearImprint ? '{}' : String(authCur?.emotion_imprint_json || '{}');
    const nextMsJson = String(authCur?.milestones_json || '[]');
    const nextStreak = Math.max(0, Number(authCur?.streak_days) || 0);
    const nextLastDate = String(authCur?.last_interaction_date || '');
    db.prepare(`
      UPDATE member_profiles
      SET trust = ?, intimacy = ?, emotion_imprint_json = ?, milestones_json = ?, streak_days = ?, last_interaction_date = ?
      WHERE group_id = ? AND user_id = ?
    `).run(afterTrust, afterIntimacy, nextImpJson, nextMsJson, nextStreak, nextLastDate, gid, uid);
    if (mergedUser) {
      const syncedRow = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(gid, uid);
      if (syncedRow) syncUserAffectionRows(uid, syncedRow, gid);
    }

    const stage = resolveAffectionStage(afterScore);
    const scope = formatProfileScope(gid, uid);
    const delta = Math.round((afterScore - beforeScore) * 10) / 10;
    const logSource = (affinity !== undefined || trust !== undefined || intimacy !== undefined)
      ? 'manual'
      : (clearImprint ? 'manual' : (nextLocked ? 'lock' : 'unlock'));
    insertAffectionLog({
      scope,
      groupId: gid,
      userId: uid,
      nickname: target.nickname,
      source: logSource,
      rawDelta: delta,
      appliedDelta: delta,
      beforeScore,
      afterScore,
      stageKey: stage.key,
      stageLabel: stage.label,
      damped: false,
      damperNote: nextLocked ? '🔒条目已锁定' : (locked === false ? '🔓已解除锁定' : (clearImprint ? '✨已清除情绪印记' : '')),
      reason: String(reason || (nextLocked ? '管理员锁定好感度' : '管理员手动设置')).slice(0, 120),
      nowMs,
    });
    writeAudit(
      'affection_manual',
      'profile',
      scope,
      uid,
      `手动设置 ${target.nickname}: 好感 ${beforeScore} -> ${afterScore}, 信任 ${afterTrust}, 亲密 ${afterIntimacy} [${stage.label}]${nextLocked ? ' 🔒锁定' : ''}`,
      nowMs,
    );
    return {
      ok: true,
      groupId: gid,
      userId: uid,
      nickname: target.nickname,
      beforeScore,
      afterScore,
      trust: afterTrust,
      intimacy: afterIntimacy,
      appliedDelta: delta,
      locked: nextLocked,
      note: nextNote,
      stage,
      compositeProfile: resolveCompositeRelationshipProfile({ affinity: afterScore, trust: afterTrust, intimacy: afterIntimacy }),
      isOwnerMerged: isMergedOwner(uid, Boolean(wcFlag)),
      isAffectionMerged: mergedUser,
    };
  }

  /**
   * 动态应用多维好感度加减（心情效价联动 + 同日防刷边际递减 + 高好感阻尼防崩 + 熟人斗嘴免伤 + 里程碑与情绪印记沉淀 + ownerQQ 同步）。
   */
  function applyAffectionDelta({
    groupId = '',
    userId = '',
    nickname = '',
    delta = 0,
    trustDelta = undefined,
    intimacyDelta = undefined,
    emotionTag = '',
    emotionLabel = '',
    emotionHalfLifeHours = 24,
    milestone = '',
    reason = '',
    source = 'llm',
    isFriendlyBanter = false,
    nowMs = Date.now(),
  } = {}) {
    if (closed) return { ok: false, error: 'closed' };
    if (!affCfg.enabled) return { ok: false, skipped: true, reason: 'affection_disabled' };
    if (source !== 'manual' && !affCfg.llmEvalEnabled) {
      return { ok: false, skipped: true, reason: 'llm_eval_disabled' };
    }
    const target = resolveTargetMember({ groupId, userId, nickname });
    if (!target) return { ok: false, error: 'target_not_found' };
    const { gid, uid, cur } = target;
    const wcFlag = isWechatGroupId(gid) ? 1 : 0;
    const mergedUser = isMergedUser(uid, Boolean(wcFlag));
    const cwApply = buildClusterWhereSql(
      mergedUser ? getIdentityCluster(uid, Boolean(wcFlag)).members : [{ uid, wcFlag }],
      'user_id',
      'group_id',
    );
    const authCur = cur || (mergedUser
      ? db.prepare(`
          SELECT * FROM member_profiles
          WHERE ${cwApply.sql}
          ORDER BY affinity_locked DESC, affinity DESC, updated_at DESC, rowid ASC LIMIT 1
        `).get(...cwApply.args)
      : null);
    const curScore = roundAffectionScore(authCur?.affinity ?? 0);
    const curTrust = roundDimensionScore(authCur?.trust ?? 0);
    const curIntimacy = roundDimensionScore(authCur?.intimacy ?? 0);
    const curStage = resolveAffectionStage(curScore);

    if (authCur?.affinity_locked) {
      return {
        ok: false,
        skipped: true,
        locked: true,
        reason: '该成员好感度条目已被锁定，跳过自动变更',
        groupId: gid,
        userId: uid,
        nickname: target.nickname,
        beforeScore: curScore,
        afterScore: curScore,
        trust: curTrust,
        intimacy: curIntimacy,
        appliedDelta: 0,
        stage: curStage,
      };
    }

    const dateStr = getAffectionBeijingDate(nowMs);
    const negRow = db.prepare(`
      SELECT COUNT(*) AS cnt, COALESCE(SUM(ABS(applied_delta)), 0) AS dropSum
      FROM member_affection_logs
      WHERE ${cwApply.sql} AND date_str = ? AND applied_delta < 0 AND source NOT IN ('manual', 'lock', 'unlock', 'decay')
    `).get(...cwApply.args, dateStr);
    const posRow = db.prepare(`
      SELECT COUNT(*) AS cnt
      FROM member_affection_logs
      WHERE ${cwApply.sql} AND date_str = ? AND applied_delta > 0 AND source NOT IN ('manual', 'lock', 'unlock', 'decay')
    `).get(...cwApply.args, dateStr);

    const moodValence = (() => {
      try { return Number(getMoodState?.()?.valence) || 0; } catch { return 0; }
    })();
    const moodAdj = computeMoodMultiplier({ rawDelta: delta, moodValence, enabled: affCfg.moodLinkEnabled });
    const spamAdj = computeAntiSpamMultiplier({ rawDelta: delta, dailyPositiveCount: Number(posRow?.cnt) || 0, enabled: affCfg.antiSpamDiminish });
    const effectiveRaw = Number(delta) * moodAdj.multiplier * spamAdj.multiplier;

    const calc = computeDampedAffectionDelta({
      currentScore: curScore,
      rawDelta: effectiveRaw,
      config: affCfg,
      dailyNegativeCount: Number(negRow?.cnt) || 0,
      dailyNegativeDropUsed: Number(negRow?.dropSum) || 0,
      isFriendlyBanter: Boolean(isFriendlyBanter),
    });
    const rawDisplay = Math.round((Number(delta) || 0) * 10) / 10;
    if (moodAdj.note) calc.damperNotes.unshift(moodAdj.note);
    if (spamAdj.note) calc.damperNotes.unshift(spamAdj.note);

    const cleanReason = String(reason || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 120);

    // 同步计算信任度与亲密度变动（未显式传值时按实际生效好感增量平滑联动，避免重复叠加防刷阻尼）
    const hasExplicitTrust = trustDelta !== undefined && trustDelta !== null && trustDelta !== '' && Number.isFinite(Number(trustDelta));
    const trustKeywordBoost = /守信|靠谱|护短|撑腰|秘密|倾诉|交心|帮忙|兑现|说到做到|保护|救场|安慰|坦诚|偏心|记挂|信任|依赖/.test(cleanReason);
    let effTrustD = 0;
    if (hasExplicitTrust) {
      const clampedTrust = Math.max(-6, Math.min(5, Number(trustDelta)));
      effTrustD = clampedTrust > 0 ? clampedTrust * spamAdj.multiplier : clampedTrust;
    } else if (calc.appliedDelta >= 0.25) {
      const trustRatio = trustKeywordBoost ? 0.55 : 0.35;
      effTrustD = Math.min(trustKeywordBoost ? 2.0 : 1.6, Math.max(0.1, calc.appliedDelta * trustRatio));
    } else if (calc.appliedDelta <= -1.5 && !isFriendlyBanter) {
      effTrustD = Math.max(-2.5, calc.appliedDelta * 0.35);
    }
    const afterTrust = roundDimensionScore(curTrust + effTrustD);

    const hasExplicitIntimacy = intimacyDelta !== undefined && intimacyDelta !== null && intimacyDelta !== '' && Number.isFinite(Number(intimacyDelta));
    let effIntD = 0;
    if (hasExplicitIntimacy) {
      const clampedInt = Math.max(-5, Math.min(5, Number(intimacyDelta)));
      effIntD = clampedInt > 0 ? clampedInt * spamAdj.multiplier : clampedInt;
    } else if (calc.appliedDelta >= 0.2) {
      effIntD = Math.min(1.8, Math.max(0.1, calc.appliedDelta * 0.45));
    } else if (calc.appliedDelta <= -2 && !isFriendlyBanter) {
      effIntD = Math.max(-1.5, calc.appliedDelta * 0.25);
    }
    const afterIntimacy = roundDimensionScore(curIntimacy + effIntD);

    // 短期情绪印记 & 关系里程碑
    const cleanImpLabel = String(emotionLabel || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 24);
    let nextImpJson = String(authCur?.emotion_imprint_json || '{}');
    if (cleanImpLabel || Math.abs(calc.appliedDelta) >= 2) {
      const impTag = String(emotionTag || (calc.appliedDelta >= 0 ? 'happy' : 'annoyed')).slice(0, 16);
      const fallbackLabel = calc.appliedDelta >= 2
        ? (cleanReason.slice(0, 18) || '近期互动很暖心')
        : (cleanReason.slice(0, 18) || '对近期态度有点在意');
      nextImpJson = JSON.stringify({
        tag: impTag,
        label: cleanImpLabel || fallbackLabel,
        strength: Math.min(1, Math.max(0.5, Math.abs(calc.appliedDelta) / 4)),
        halfLifeHours: Math.max(1, Math.min(168, Number(emotionHalfLifeHours) || 24)),
        createdAt: nowMs,
      });
    }

    const prevMilestones = safeParseJsonArray(authCur?.milestones_json, 12);
    const cleanMsText = String(milestone || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 32);
    const autoMsText = cleanMsText
      || ((calc.stageChanged && calc.appliedDelta > 0) ? `关系升至「${calc.afterStage.label}」${cleanReason ? `：${cleanReason.slice(0, 18)}` : ''}` : '')
      || (Math.abs(calc.appliedDelta) >= 3 && cleanReason ? cleanReason.slice(0, 28) : '');
    let nextMsJson = JSON.stringify(prevMilestones);
    if (autoMsText && !prevMilestones.some((m) => m?.text === autoMsText)) {
      const updatedMs = [...prevMilestones, {
        text: autoMsText,
        delta: calc.appliedDelta,
        stage: calc.afterStage.label,
        createdAt: nowMs,
      }].slice(-12);
      nextMsJson = JSON.stringify(updatedMs);
    }

    if (!cur) {
      upsertProfile({
        groupId: gid,
        userId: uid,
        nickname: target.nickname,
        affinity: calc.afterScore,
        nowMs,
      });
    }
    if (!cur || Math.abs(calc.appliedDelta) >= 0.05 || afterTrust !== curTrust || afterIntimacy !== curIntimacy || cleanImpLabel || autoMsText) {
      db.prepare(`
        UPDATE member_profiles
        SET affinity = ?, trust = ?, intimacy = ?, emotion_imprint_json = ?, milestones_json = ?,
            affinity_updated_at = ?, nickname = CASE WHEN ? <> '' THEN ? ELSE nickname END, updated_at = ?
        WHERE group_id = ? AND user_id = ?
      `).run(
        calc.afterScore,
        afterTrust,
        afterIntimacy,
        nextImpJson,
        nextMsJson,
        nowMs,
        target.nickname,
        target.nickname,
        nowMs,
        gid,
        uid,
      );
      if (mergedUser) {
        const latestRow = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(gid, uid);
        if (latestRow) syncUserAffectionRows(uid, latestRow, gid);
      }
    }

    const scope = formatProfileScope(gid, uid);
    const damperNote = calc.damperNotes.join(' + ');
    const dampedAny = calc.damped || Math.abs(calc.appliedDelta - rawDisplay) >= 0.1;

    if (Math.abs(rawDisplay) >= 0.05) {
      insertAffectionLog({
        scope,
        groupId: gid,
        userId: uid,
        nickname: target.nickname,
        source,
        rawDelta: rawDisplay,
        appliedDelta: calc.appliedDelta,
        beforeScore: calc.beforeScore,
        afterScore: calc.afterScore,
        stageKey: calc.afterStage.key,
        stageLabel: calc.afterStage.label,
        damped: dampedAny,
        damperNote,
        reason: cleanReason,
        nowMs,
      });
      if (Math.abs(calc.appliedDelta) >= 0.05 || dampedAny) {
        const sign = calc.appliedDelta > 0 ? '+' : '';
        writeAudit(
          'affection',
          'profile',
          scope,
          uid,
          `${target.nickname}: ${calc.beforeScore} -> ${calc.afterScore} (${sign}${calc.appliedDelta}${damperNote ? `, ${damperNote}` : ''}) [${calc.afterStage.label}] ${cleanReason}`.slice(0, 220),
          nowMs,
        );
      }
    }

    return {
      ok: true,
      groupId: gid,
      userId: uid,
      nickname: target.nickname,
      rawDelta: rawDisplay,
      appliedDelta: calc.appliedDelta,
      beforeScore: calc.beforeScore,
      afterScore: calc.afterScore,
      trust: afterTrust,
      intimacy: afterIntimacy,
      stage: calc.afterStage,
      beforeStage: calc.beforeStage,
      afterStage: calc.afterStage,
      stageChanged: calc.stageChanged,
      compositeProfile: resolveCompositeRelationshipProfile({ affinity: calc.afterScore, trust: afterTrust, intimacy: afterIntimacy }),
      damped: dampedAny,
      damperNote,
      reason: cleanReason,
      isOwnerMerged: isMergedOwner(uid, Boolean(wcFlag)),
      isAffectionMerged: mergedUser,
    };
  }

  function getAffectionOverview({ groupId = '', stage = '', lockedOnly = false, query = '', limit = 120 } = {}) {
    if (closed) return { ok: false };
    const cleanGid = String(groupId || '').trim();
    const rawProfiles = listProfiles({
      groupId: cleanGid,
      limit: cleanGid ? Math.min(300, Math.max(20, Number(limit) || 120)) : 300,
    });
    // 全部范围视图下，已开启跨群/私聊或跨平台身份绑定的同人条目仅展示一行，避免重复臃肿
    let allProfiles = rawProfiles;
    if (!cleanGid) {
      const deduped = [];
      const mergedByUid = new Map();
      for (const p of rawProfiles) {
        const uid = String(p.userId || '').trim();
        const isMerged = Boolean(p.isOwnerMerged || p.isAffectionMerged);
        if (!isMerged || !uid) {
          deduped.push(p);
          continue;
        }
        const gid = String(p.groupId || '').trim();
        const lnk = p.linkedIdentity;
        const mergeKey = lnk
          ? `link:${lnk.qq}:${lnk.wechat}`
          : `${isWechatGroupId(gid) ? 'wechat' : 'qq'}:${uid}`;
        const existing = mergedByUid.get(mergeKey);
        if (!existing) {
          const entry = {
            ...p,
            mergedGroupIds: gid ? [gid] : [],
          };
          mergedByUid.set(mergeKey, entry);
          deduped.push(entry);
        } else {
          if (gid && !existing.mergedGroupIds.includes(gid)) {
            existing.mergedGroupIds.push(gid);
          }
          // 若存在 private 行，优先将代表作用域设为 private，同时补全最优昵称与连续天数
          if (isPrivateProfileGroupId(gid) && !isPrivateProfileGroupId(existing.groupId)) {
            const keepGroups = existing.mergedGroupIds;
            const prevNick = existing.nickname;
            const prevStreak = Number(existing.streakDays) || 0;
            const prevImprint = existing.activeImprint;
            Object.assign(existing, p);
            existing.mergedGroupIds = keepGroups;
            if ((!existing.nickname || existing.nickname === '私聊') && prevNick && prevNick !== '私聊') {
              existing.nickname = prevNick;
            }
            if (prevStreak > (Number(existing.streakDays) || 0)) {
              existing.streakDays = prevStreak;
            }
            if (!existing.activeImprint && prevImprint) {
              existing.activeImprint = prevImprint;
            }
          } else {
            if ((!existing.nickname || existing.nickname === '私聊') && p.nickname && p.nickname !== '私聊') {
              existing.nickname = p.nickname;
            }
            if ((Number(p.streakDays) || 0) > (Number(existing.streakDays) || 0)) {
              existing.streakDays = Number(p.streakDays) || 0;
            }
            if (!existing.activeImprint && p.activeImprint) {
              existing.activeImprint = p.activeImprint;
            }
          }
        }
      }
      allProfiles = deduped;
    }
    const stageCounts = {
      dislike: 0,
      normal: 0,
      familiar: 0,
      close: 0,
      intimate: 0,
      yearning: 0,
      locked: 0,
      total: allProfiles.length,
    };
    for (const p of allProfiles) {
      const k = p.affinityStage?.key || resolveAffectionStage(p.affinity).key;
      if (stageCounts[k] !== undefined) stageCounts[k] += 1;
      if (p.affinityLocked) stageCounts.locked += 1;
    }
    const q = String(query || '').trim().toLowerCase();
    const filtered = allProfiles.filter((p) => {
      if (lockedOnly && !p.affinityLocked) return false;
      if (stage && (p.affinityStage?.key || '') !== stage) return false;
      if (q) {
        const mergedIdsStr = Array.isArray(p.mergedGroupIds) ? p.mergedGroupIds.join(' ') : '';
        const hay = `${p.nickname || ''} ${p.dmNickname || ''} ${p.userId || ''} ${p.groupId || ''} ${mergedIdsStr} ${p.relation || ''} ${p.affinityNote || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return {
      ok: true,
      config: getAffectionConfig(),
      stages: AFFECTION_STAGES,
      stageCounts,
      profiles: filtered,
      recentLogs: listAffectionLogs({ groupId: cleanGid, limit: 40 }),
    };
  }

  const DEFAULT_AUTO_INJECT_MIN_EVIDENCE_C = 0.25;
  const DEFAULT_EXPLICIT_LOOKUP_MIN_EVIDENCE_C = 0.12;

  function isPrivateMemoryScope(rawScope = '') {
    const s = String(rawScope || '').trim();
    return /^desktop:pet$/i.test(s) || /^(?:(?:qq|wechat):)?private:/i.test(s);
  }

  function buildOwnerInteropPlan(rawScope = '', isPrivate = false, cleanOwner = '', isWechatScope = false, ownerInterop = null) {
    const sc = String(rawScope || '').trim();
    const baseScopes = sc && sc !== 'global'
      ? [...expandQqCompatibleScopes(/^desktop:pet$/i.test(sc) ? 'desktop:pet' : sc), 'global']
      : ['global'];
    const hasInterop = Boolean(isPrivate && ownerInterop && typeof ownerInterop === 'object');
    if (!hasInterop) {
      const link = cleanOwner ? findIdentityLink(cleanOwner, isWechatScope) : null;
      const peerUid = link ? (isWechatScope ? link.qq : link.wechat) : '';
      const extraScopes = [];
      if (isPrivate && peerUid) {
        if (isWechatScope) extraScopes.push(`private:${peerUid}`, `qq:private:${peerUid}`);
        else extraScopes.push(`wechat:private:${peerUid}`);
        if (link?.isOwner) extraScopes.push('desktop:pet');
      }
      const uniqScopes = [...new Set([...baseScopes, ...extraScopes])];
      const clusterMembers = cleanOwner
        ? [
            { uid: cleanOwner, wcFlag: isWechatScope ? 1 : 0 },
            ...(peerUid ? [{ uid: peerUid, wcFlag: isWechatScope ? 0 : 1 }] : []),
          ]
        : [];
      const shouldCrossOwner = Boolean(cleanOwner && (isPrivate || peerUid));
      const cwFts = shouldCrossOwner ? buildClusterWhereSql(clusterMembers, 'f.owner_uid', 'f.scope') : null;
      const cwPlain = shouldCrossOwner ? buildClusterWhereSql(clusterMembers, 'owner_uid', 'scope') : null;
      // 非本人私聊作用域仅允许跨取非私聊公开事实（本人双端私聊作用域已包含在 uniqScopes 内，杜绝跨他人私聊串味）
      const nonPrivGuardF = "(f.scope NOT LIKE 'private:%' AND f.scope NOT LIKE '%:private:%' AND LOWER(f.scope) <> 'desktop:pet')";
      const nonPrivGuardP = "(scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND LOWER(scope) <> 'desktop:pet')";
      return {
        scopes: uniqScopes,
        crossScopeOwnerFts: cwFts ? ` OR (${cwFts.sql} AND ${nonPrivGuardF})` : '',
        crossScopeOwnerPlain: cwPlain ? ` OR (${cwPlain.sql} AND ${nonPrivGuardP})` : '',
        crossOwnerArgs: cwFts ? cwFts.args : [],
        ownerClusterUids: [cleanOwner, peerUid].filter(Boolean),
      };
    }
    const iQq = String(ownerInterop.ownerQq ?? ownerInterop.ownerQQ ?? resolveOwnerQq()).trim();
    const iWx = String(ownerInterop.ownerWechatId ?? resolveOwnerWechatId()).trim().replace(/^wechat:private:/i, '');
    const extraScopes = ['desktop:pet'];
    if (/^\d{1,24}$/.test(iQq)) extraScopes.push(`private:${iQq}`, `qq:private:${iQq}`);
    if (/^\d{1,24}$/.test(iWx)) extraScopes.push(`wechat:private:${iWx}`);
    const uniqScopes = [...new Set([...baseScopes, ...extraScopes])];
    const ftsParts = [];
    const plainParts = [];
    const args = [];
    const nonPrivOrOwnerF = (ownPrivCond) => `(${ownPrivCond} OR (f.scope NOT LIKE 'private:%' AND f.scope NOT LIKE '%:private:%'))`;
    const nonPrivOrOwnerP = (ownPrivCond) => `(${ownPrivCond} OR (scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%'))`;
    if (iQq) {
      ftsParts.push(`(f.owner_uid = ? AND LOWER(f.scope) NOT LIKE 'wechat:%' AND ${nonPrivOrOwnerF("f.scope = 'private:' || ? OR LOWER(f.scope) = 'qq:private:' || ? OR LOWER(f.scope) = 'desktop:pet'")})`);
      plainParts.push(`(owner_uid = ? AND LOWER(scope) NOT LIKE 'wechat:%' AND ${nonPrivOrOwnerP("scope = 'private:' || ? OR LOWER(scope) = 'qq:private:' || ? OR LOWER(scope) = 'desktop:pet'")})`);
      args.push(iQq, iQq, iQq);
    }
    if (iWx) {
      ftsParts.push(`(f.owner_uid = ? AND (LOWER(f.scope) LIKE 'wechat:%' OR LOWER(f.scope) = 'desktop:pet') AND ${nonPrivOrOwnerF("LOWER(f.scope) = 'wechat:private:' || ? OR LOWER(f.scope) = 'desktop:pet'")})`);
      plainParts.push(`(owner_uid = ? AND (LOWER(scope) LIKE 'wechat:%' OR LOWER(scope) = 'desktop:pet') AND ${nonPrivOrOwnerP("LOWER(scope) = 'wechat:private:' || ? OR LOWER(scope) = 'desktop:pet'")})`);
      args.push(iWx, iWx);
    }
    if (!iQq && !iWx && cleanOwner) {
      const wcFlag = isWechatScope ? 1 : 0;
      ftsParts.push("(f.owner_uid = ? AND ((? = 1 AND LOWER(f.scope) LIKE 'wechat:%') OR (? = 0 AND LOWER(f.scope) NOT LIKE 'wechat:%')))");
      plainParts.push("(owner_uid = ? AND ((? = 1 AND LOWER(scope) LIKE 'wechat:%') OR (? = 0 AND LOWER(scope) NOT LIKE 'wechat:%')))");
      args.push(cleanOwner, wcFlag, wcFlag);
    }
    return {
      scopes: uniqScopes,
      crossScopeOwnerFts: ftsParts.length ? ` OR ${ftsParts.join(' OR ')}` : '',
      crossScopeOwnerPlain: plainParts.length ? ` OR ${plainParts.join(' OR ')}` : '',
      crossOwnerArgs: args,
      ownerClusterUids: [iQq, iWx, cleanOwner].filter(Boolean),
    };
  }

  const recallStmtCache = new Map();
  function prepareRecallStmt(sql) {
    let stmt = recallStmtCache.get(sql);
    if (!stmt) {
      if (recallStmtCache.size >= 128) {
        const oldest = recallStmtCache.keys().next().value;
        if (oldest !== undefined) recallStmtCache.delete(oldest);
      }
      stmt = db.prepare(sql);
      recallStmtCache.set(sql, stmt);
    }
    return stmt;
  }

  const factBm25DocKeyCache = new Map();
  function getFactBm25DocKey(row) {
    if (!row || !row.id) return null;
    const k = `${row.id}:${row.updated_at || 0}`;
    let obj = factBm25DocKeyCache.get(k);
    if (!obj) {
      if (factBm25DocKeyCache.size >= 1024) {
        const oldest = factBm25DocKeyCache.keys().next().value;
        if (oldest !== undefined) factBm25DocKeyCache.delete(oldest);
      }
      obj = Object.create(null);
      factBm25DocKeyCache.set(k, obj);
    }
    return obj;
  }

  function recall({
    scope = '',
    query = '',
    limit = 6,
    includeDm = false,
    includeNoInject = false,
    ownerUid = '',
    ownerInterop = null,
    minEvidenceC = undefined,
    recentContext = null,
    nowMs = Date.now(),
  } = {}) {
    if (closed) return [];
    const lim = Math.min(20, Math.max(1, Number(limit) || 6));
    const rawQ = String(query ?? '').trim();
    const q = (rawQ && Array.isArray(recentContext) && recentContext.length > 0)
      ? expandQueryWithRecentContext(rawQ, recentContext)
      : rawQ;
    const isPrivate = isPrivateMemoryScope(scope);
    const allowDm = Boolean(includeDm || isPrivate);
    const cleanOwner = String(ownerUid || '').trim();
    const isWechatScope = /^wechat:/i.test(String(scope || ''));
    const interopPlan = buildOwnerInteropPlan(scope, isPrivate, cleanOwner, isWechatScope, ownerInterop);
    const scopes = interopPlan.scopes;
    const placeholders = scopes.map(() => '?').join(', ');
    const visClause = allowDm ? '1 = 1' : "(COALESCE(f.visibility, 'public') <> 'dm' AND f.scope NOT LIKE 'private:%' AND f.scope NOT LIKE '%:private:%' AND LOWER(f.scope) <> 'desktop:pet')";
    const visClausePlain = allowDm ? '1 = 1' : "(COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND LOWER(scope) <> 'desktop:pet')";
    const noInjectClauseF = includeNoInject ? '1 = 1' : 'COALESCE(f.no_inject, 0) = 0';
    const noInjectClausePlain = includeNoInject ? '1 = 1' : 'COALESCE(no_inject, 0) = 0';
    const crossScopeOwnerFts = interopPlan.crossScopeOwnerFts;
    const crossScopeOwnerPlain = interopPlan.crossScopeOwnerPlain;
    const crossOwnerArgs = interopPlan.crossOwnerArgs;

    const clusterOwnerUids = (!isPrivate && cleanOwner)
      ? [...new Set((interopPlan.ownerClusterUids?.length ? interopPlan.ownerClusterUids : [cleanOwner]).filter(Boolean))]
      : [];
    const recentOwnerFilter = clusterOwnerUids.length
      ? `AND (COALESCE(owner_uid, '') = '' OR owner_uid IN (${clusterOwnerUids.map(() => '?').join(', ')}))`
      : '';
    const recentOwnerArgs = clusterOwnerUids;

    function rankedRows({ pinned = false, take = 60 } = {}) {
      const order = pinned ? 'updated_at DESC' : 'importance DESC, updated_at DESC';
      const filter = `archived = 0 AND ${noInjectClausePlain} AND ${visClausePlain}
        ${pinned ? 'AND importance >= 5' : ''}
        ${recentOwnerFilter}`;
      // 跨会话 owner 和当前 scope 可能重叠，保留单次 OR 查询去重。
      if (crossScopeOwnerPlain) {
        return prepareRecallStmt(`SELECT * FROM memory_facts WHERE ${filter}
          AND (scope IN (${placeholders})${crossScopeOwnerPlain})
          ORDER BY ${order} LIMIT ?`).all(...recentOwnerArgs, ...scopes, ...crossOwnerArgs, take);
      }
      // scopes 已去重。逐个按索引读并归并，达到上限即可停止。同分同时间沿用原可见性索引顺序。
      const index = pinned ? 'idx_facts_recall_pinned' : 'idx_facts_recall_rank';
      const select = `SELECT * FROM memory_facts INDEXED BY ${index} WHERE scope = ? AND ${filter}`;
      const sql = scopes.map(() => select).join(' UNION ALL ');
      return prepareRecallStmt(`${sql} ORDER BY ${order}, scope, visibility, owner_uid, id LIMIT ?`)
        .all(...scopes.flatMap(sc => [sc, ...recentOwnerArgs]), take);
    }

    if (rawQ && !includeNoInject && !passesMemoryQueryGate(q)) {
      return rankedRows({ pinned: true, take: lim });
    }

    const pool = new Map();
    const archivedSupPool = new Map();
    let wgExpandedItems = [];
    let wgExpandedWords = [];
    if (q) {
      const wg = getWordGraph(scope);
      if (wg) {
        wgExpandedItems = wg.expandQuery(q, { topKPerWord: 3, maxTotal: 4, minWeight: 0.05 });
        wgExpandedWords = wgExpandedItems.map((x) => x.word);
      }
      const tokens = [...new Set([...tokenizeMultilingual(q), ...wgExpandedWords].filter((t) => t.length >= 2))].slice(0, 10);
      if (tokens.length > 0) {
        const quotedTokens = tokens.slice(0, 6).map((t) => `"${t.replace(/"/g, '')}"`);
        const orExpr = quotedTokens.join(' OR ');
        if (quotedTokens.length >= 2) {
          const andExpr = quotedTokens.join(' AND ');
          try {
            const segAndRows = prepareRecallStmt(`
              SELECT f.* FROM memory_facts f
              WHERE f.id IN (SELECT rowid FROM memory_facts_seg_fts WHERE memory_facts_seg_fts MATCH ?)
                AND f.archived = 0 AND ${noInjectClauseF} AND ${visClause}
                AND (f.scope IN (${placeholders})${crossScopeOwnerFts})
              ORDER BY f.importance DESC, f.updated_at DESC
              LIMIT 60
            `).all(andExpr, ...scopes, ...crossOwnerArgs);
            for (const r of segAndRows) pool.set(r.id, r);
          } catch {}
        }
        try {
          const segOrRows = prepareRecallStmt(`
            SELECT f.* FROM memory_facts f
            WHERE f.id IN (SELECT rowid FROM memory_facts_seg_fts WHERE memory_facts_seg_fts MATCH ?)
              AND f.archived = 0 AND ${noInjectClauseF} AND ${visClause}
              AND (f.scope IN (${placeholders})${crossScopeOwnerFts})
            ORDER BY f.importance DESC, f.updated_at DESC
            LIMIT 60
          `).all(orExpr, ...scopes, ...crossOwnerArgs);
          for (const r of segOrRows) {
            if (!pool.has(r.id)) pool.set(r.id, r);
          }
        } catch {}
        try {
          const ftsRows = prepareRecallStmt(`
            SELECT f.* FROM memory_facts f
            WHERE f.id IN (SELECT rowid FROM memory_facts_fts WHERE memory_facts_fts MATCH ?)
              AND f.archived = 0 AND ${noInjectClauseF} AND ${visClause}
              AND (f.scope IN (${placeholders})${crossScopeOwnerFts})
            LIMIT 40
          `).all(orExpr, ...scopes, ...crossOwnerArgs);
          for (const r of ftsRows) {
            if (!pool.has(r.id)) pool.set(r.id, r);
          }
        } catch {}

        const likeTokens = tokens.slice(0, 6).map((t) => `%${t.replace(/[\\%_]/g, '\\$&')}%`);
        const likeOrSql = likeTokens.map(() => "(content LIKE ? ESCAPE '\\' OR fact_key LIKE ? ESCAPE '\\' OR hooks LIKE ? ESCAPE '\\')").join(' OR ');
        const likePairArgs = [];
        for (const lt of likeTokens) likePairArgs.push(lt, lt, lt);
        try {
          const likeRows = prepareRecallStmt(`
            SELECT * FROM memory_facts
            WHERE archived = 0 AND ${noInjectClausePlain} AND ${visClausePlain}
              AND (scope IN (${placeholders})${crossScopeOwnerPlain})
              AND (${likeOrSql})
            ORDER BY importance DESC, updated_at DESC
            LIMIT 60
          `).all(...scopes, ...crossOwnerArgs, ...likePairArgs);
          for (const r of likeRows) {
            if (!pool.has(r.id)) pool.set(r.id, r);
          }
        } catch {}

        // v20 旧说法链式追新（superseded_by 最多 6 跳）：当对方按旧记忆提问（如“你不是在杭州吗”），顺着取代链把最新现行事实拉入召回
        if (checkHasSupersededFacts()) {
          try {
            const supRows = prepareRecallStmt(`
              SELECT f.* FROM memory_facts f
              WHERE f.id IN (SELECT rowid FROM memory_facts_seg_fts WHERE memory_facts_seg_fts MATCH ?)
                AND f.archived = 1 AND f.superseded_by > 0 AND ${visClause}
                AND (f.scope IN (${placeholders})${crossScopeOwnerFts})
              ORDER BY f.updated_at DESC
              LIMIT 16
            `).all(orExpr, ...scopes, ...crossOwnerArgs);
            for (const sr of supRows) archivedSupPool.set(sr.id, sr);
          } catch {}
        }
      }
    }

    // 补充近期与 ★5 置顶候选进评分池（使 BM25 文档频率统计完整；但有具体 query 时不再用无证据命中硬凑槽位）
    const recentRows = rankedRows();
    for (const r of recentRows) {
      if (!pool.has(r.id)) pool.set(r.id, r);
    }

    const evalNow = Number(nowMs) || Date.now();
    let currentMoodValence = 0;
    if (typeof getMoodState === 'function') {
      try { currentMoodValence = Number(getMoodState()?.valence) || 0; } catch {}
    }
    const factDecay = (row) => {
      const baseDecay = computeMemoryDecayFactor(
        Number(row.updated_at) || Number(row.created_at) || 0,
        evalNow,
        { isTransient: isShortTermStateFact(row.content), importance: Number(row.importance) || 3 },
      );
      if (baseDecay <= 0) return 0;
      return baseDecay * computeMoodCongruentBoost(row.valence, currentMoodValence);
    };

    const effMinC = Number.isFinite(Number(minEvidenceC))
      ? Math.max(0, Number(minEvidenceC))
      : (includeNoInject ? DEFAULT_EXPLICIT_LOOKUP_MIN_EVIDENCE_C : DEFAULT_AUTO_INJECT_MIN_EVIDENCE_C);

    const supersededChainHits = [];
    if (q && archivedSupPool.size > 0) {
      const baseCorpus = [...pool.values()];
      const supRanked = rankByBm25([...baseCorpus, ...archivedSupPool.values()], q, {
        getText: (r) => `${r.fact_key ? `${r.fact_key} ` : ''}${r.hooks ? `${r.hooks} ` : ''}${r.content}`,
        getDocumentKey: getFactBm25DocKey,
        minScore: 0.05,
        minEvidenceC: effMinC,
      }).filter((x) => archivedSupPool.has(x.item.id));
      if (supRanked.length > 0) {
        const stmtById = db.prepare('SELECT * FROM memory_facts WHERE id = ?');
        const isRowDmCheck = (r) => (r.visibility || 'public') === 'dm'
          || /^desktop:pet$/i.test(String(r.scope || ''))
          || /^private:/i.test(String(r.scope || ''))
          || /:private:/i.test(String(r.scope || ''));
        const seenTerminal = new Set();
        for (const hit of supRanked) {
          let cur = hit.item;
          const visited = new Set([cur.id]);
          let hops = 0;
          while (cur && Number(cur.superseded_by) > 0 && hops < 6) {
            const nextId = Number(cur.superseded_by);
            if (visited.has(nextId)) break;
            visited.add(nextId);
            cur = stmtById.get(nextId);
            hops += 1;
          }
          if (!cur || Number(cur.archived) !== 0) continue;
          if (!allowDm && isRowDmCheck(cur)) continue;
          if (!includeNoInject && Number(cur.no_inject) === 1) continue;
          if (factDecay(cur) <= 0) continue;
          if (!pool.has(cur.id)) pool.set(cur.id, cur);
          if (!seenTerminal.has(cur.id)) {
            seenTerminal.add(cur.id);
            supersededChainHits.push(cur);
          }
        }
      }
    }

    // 明确问某天时可按事件日期找到正文里没有写日期的旧事实。
    const date = rawQ.match(/(?:^|\D)(\d{4})[-年/](\d{1,2})[-月/](\d{1,2})(?!\d)/);
    const dated = [];
    if (date) {
      const day = [date[1],date[2].padStart(2,'0'),date[3].padStart(2,'0')].join('-');
      const rows = prepareRecallStmt(`SELECT * FROM memory_facts WHERE archived=0 AND event_date<>''
        AND event_date=? AND ${visClausePlain} AND ${noInjectClausePlain} ${recentOwnerFilter}
        AND (scope IN (${placeholders})${crossScopeOwnerPlain})
        ORDER BY importance DESC,updated_at DESC LIMIT 16`)
        .all(day,...recentOwnerArgs,...scopes,...crossOwnerArgs);
      for (const row of rows) {
        if (factDecay(row) <= 0) continue;
        pool.set(row.id,row);
        dated.push(row);
      }
    }
    const allCandidates = [...pool.values()];
    if (!allCandidates.length) return [];

    const aliveCandidates = allCandidates.filter((r) => factDecay(r) > 0);
    if (!aliveCandidates.length) return [];

    // 无 query（如全局列表/概览拉取）：维持重要度 + 时间 + MMR 多样性排序
    if (!q) {
      const recencyRanked = [...aliveCandidates].sort(
        (a, b) => (Number(b.importance) - Number(a.importance))
          || ((Number(b.updated_at) || Number(b.created_at) || 0) - (Number(a.updated_at) || Number(a.created_at) || 0)),
      );
      return fuseRrfAndMmr(
        [{ items: recencyRanked, weight: 1.0 }],
        {
          limit: lim,
          getId: (r) => r.id,
          getText: (r) => r.content,
          getDecay: factDecay,
        },
      );
    }

    // 2. 猫的记忆「证据门槛只卡 C」：门槛仅校验稀有词证据饱和度 evidenceC，淡忘系数只参与过槛后的最终排序
    const bm25Ranked = rankByBm25(aliveCandidates, q, {
      getText: (r) => `${r.fact_key ? `${r.fact_key} ` : ''}${r.hooks ? `${r.hooks} ` : ''}${r.content}`,
      getDocumentKey: getFactBm25DocKey,
      minScore: 0.05,
      minEvidenceC: effMinC,
    });
    const bm25Hits = bm25Ranked.map((x) => x.item);
    let wgHits = [];
    if (wgExpandedItems.length > 0 && aliveCandidates.length > 0) {
      const nDocs = aliveCandidates.length;
      const candTexts = aliveCandidates.map((r) => `${r.fact_key || ''} ${r.hooks || ''} ${r.content || ''}`);
      const activeTerms = [];
      for (const item of wgExpandedItems) {
        let df = 0;
        for (let i = 0; i < nDocs; i += 1) {
          if (candTexts[i].includes(item.word)) df += 1;
        }
        if (df > 0 && (nDocs <= 4 || df <= Math.ceil(nDocs * 0.5))) {
          activeTerms.push({ word: item.word, idfWeight: item.weight * Math.log(1 + nDocs / df) });
        }
      }
      if (activeTerms.length > 0) {
        const scoredWg = [];
        for (let i = 0; i < nDocs; i += 1) {
          let sc = 0;
          for (let j = 0; j < activeTerms.length; j += 1) {
            if (candTexts[i].includes(activeTerms[j].word)) sc += activeTerms[j].idfWeight;
          }
          if (sc > 0) scoredWg.push({ row: aliveCandidates[i], sc });
        }
        scoredWg.sort((a, b) => (b.sc - a.sc) || ((Number(b.row.importance) || 0) - (Number(a.row.importance) || 0)));
        wgHits = scoredWg.slice(0, Math.max(lim * 2, 8)).map((x) => x.row);
      }
    }

    // 主动按需检索（includeNoInject=true）只返回真正命中证据的记忆，不夹带无关置顶；自动注入保留 ★5 核心置顶常驻
    const pinnedCore = includeNoInject
      ? []
      : aliveCandidates
        .filter((r) => Number(r.importance) >= 5 && (isPrivate || !cleanOwner || !r.owner_uid || String(r.owner_uid) === cleanOwner))
        .sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0));

    if (!dated.length && bm25Hits.length === 0 && wgHits.length === 0 && supersededChainHits.length === 0 && pinnedCore.length === 0) {
      return [];
    }

    const rrfChannels = [];
    if (dated.length) rrfChannels.push({ items: dated, weight: 1.8 });
    if (cleanOwner && /我(?:的|上次|之前|那天|说过|喜欢|答应)/.test(rawQ)) {
      const personal = bm25Hits.filter(row => row.owner_uid === cleanOwner &&
        /^wechat:/i.test(row.scope) === isWechatScope);
      if (personal.length) rrfChannels.push({items: personal, weight: .65});
    }
    if (wgHits.length > 0) {
      rrfChannels.push({ items: wgHits, weight: 0.58 });
    }
    if (bm25Hits.length > 0) {
      rrfChannels.push({ items: bm25Hits, weight: 2.0 });
      const hitImportanceOrder = [...bm25Hits].sort(
        (a, b) => (Number(b.importance) - Number(a.importance))
          || ((Number(b.updated_at) || 0) - (Number(a.updated_at) || 0)),
      );
      rrfChannels.push({ items: hitImportanceOrder, weight: 0.45 });
    }
    if (supersededChainHits.length > 0) {
      rrfChannels.push({ items: supersededChainHits, weight: 1.85 });
    }
    if (pinnedCore.length > 0) {
      rrfChannels.push({ items: pinnedCore, weight: 0.55 });
    }

    return fuseRrfAndMmr(
      rrfChannels,
      {
        limit: lim,
        getId: (r) => r.id,
        getText: (r) => r.content,
        getDecay: factDecay,
      },
    );
  }

  /**
   * 猫的记忆白盒召回诊断器（「为什么想起来 / 为什么没想起来」）：
   * 对指定会话与 query 逐条输出候选池中的证据饱和度 C、时间衰减系数、命中词元及入选/落选原因。
   */
  function explainRecall({
    scope = '',
    query = '',
    speakerId = '',
    ownerInterop = null,
    limit = 4,
    maxChars = 640,
    includeDm = undefined,
    nowMs = Date.now(),
  } = {}) {
    if (closed) return { ok: false, selected: [], rejected: [] };
    ensureOwnerFirstEraSynced();
    const sc = String(scope || '').trim() || 'global';
    const q = String(query ?? '').trim();
    const isPrivate = isPrivateMemoryScope(sc);
    const allowDm = includeDm !== undefined ? Boolean(includeDm) : isPrivate;
    const gm = /^(?:(?:qq|wechat):)?(group|private):(\d+)$/i.exec(sc);
    const cleanSpeaker = String(speakerId || '').replace(/\D/g, '') || (isPrivate && gm ? gm[2] : (/^desktop:pet$/i.test(sc) ? resolveOwnerQq() : ''));
    const lim = Math.min(20, Math.max(1, Number(limit) || 4));
    const thresholdC = DEFAULT_AUTO_INJECT_MIN_EVIDENCE_C;
    const gatedByChitchat = Boolean(q && !passesMemoryQueryGate(q));

    const isWechatScope = /^wechat:/i.test(sc);
    const interopPlan = buildOwnerInteropPlan(sc, isPrivate, cleanSpeaker, isWechatScope, ownerInterop);
    const scopes = interopPlan.scopes;
    const placeholders = scopes.map(() => '?').join(', ');
    const wcFlag = isWechatScope ? 1 : 0;

    // 拉取该会话相关候选（含已取代归档、永久不注入卡、以及该说话人的私聊事实以解释为何被隔离）
    const extraOwnerSql = interopPlan.crossScopeOwnerPlain || (cleanSpeaker
      ? " OR (owner_uid = ? AND ((? = 1 AND LOWER(scope) LIKE 'wechat:%') OR (? = 0 AND LOWER(scope) NOT LIKE 'wechat:%')))"
      : '');
    const extraOwnerArgs = interopPlan.crossScopeOwnerPlain
      ? interopPlan.crossOwnerArgs
      : (cleanSpeaker ? [cleanSpeaker, wcFlag, wcFlag] : []);
    const inspectRows = db.prepare(`
      SELECT * FROM memory_facts
      WHERE scope IN (${placeholders})${extraOwnerSql}
      ORDER BY archived ASC, importance DESC, updated_at DESC
      LIMIT 100
    `).all(...scopes, ...extraOwnerArgs);

    const actualSelected = recall({
      scope: sc,
      query: q,
      limit: lim,
      includeDm: allowDm,
      includeNoInject: false,
      ownerUid: cleanSpeaker,
      ownerInterop,
      nowMs,
    });
    const selectedIds = new Set(actualSelected.map((r) => r.id));
    const selectedTokenSets = actualSelected.map((r) => ({
      id: r.id,
      tokens: new Set(tokenizeMultilingual(r.content)),
    }));

    const isRowDm = (r) => (r.visibility || 'public') === 'dm'
      || /^desktop:pet$/i.test(String(r.scope || ''))
      || /^private:/i.test(String(r.scope || ''))
      || /:private:/i.test(String(r.scope || ''));
    let diagMoodValence = 0;
    if (typeof getMoodState === 'function') {
      try { diagMoodValence = Number(getMoodState()?.valence) || 0; } catch {}
    }
    const computeRowDecay = (r) => {
      const base = computeMemoryDecayFactor(
        Number(r.updated_at) || Number(r.created_at) || 0,
        nowMs,
        { isTransient: isShortTermStateFact(r.content), importance: Number(r.importance) || 3 },
      );
      return base > 0 ? base * computeMoodCongruentBoost(r.valence, diagMoodValence) : 0;
    };
    const factRankText = (r) => `${r.fact_key ? `${r.fact_key} ` : ''}${r.hooks ? `${r.hooks} ` : ''}${r.content}`;
    // 仅在与 recall() 完全一致的同场有效候选池上计算 BM25 IDF，杜绝已隔离私聊/归档/no_inject 行稀释词频导致 C 失真
    const eligibleActive = inspectRows.filter((r) => (
      Number(r.archived) === 0
      && Number(r.no_inject) === 0
      && (allowDm || !isRowDm(r))
      && (isPrivate || scopes.includes(r.scope))
      && computeRowDecay(r) > 0
    ));
    const bm25Eligible = (q && !gatedByChitchat && eligibleActive.length > 0)
      ? rankByBm25(eligibleActive, q, {
          getText: factRankText,
          minScore: 0.0001,
          minEvidenceC: 0,
        })
      : [];
    const bm25ById = new Map(bm25Eligible.map((x) => [x.item.id, x]));
    for (const r of inspectRows) {
      if (!q || gatedByChitchat || bm25ById.has(r.id)) continue;
      if (!allowDm && isRowDm(r)) continue;
      const probe = rankByBm25([...eligibleActive, r], q, {
        getText: factRankText,
        minScore: 0.0001,
        minEvidenceC: 0,
      }).find((x) => x.item.id === r.id);
      if (probe) bm25ById.set(r.id, probe);
    }

    const selected = [];
    const rejected = [];

    for (const row of inspectRows) {
      const isDmRow = isRowDm(row);
      const decay = computeRowDecay(row);
      const bm = bm25ById.get(row.id);
      const evidenceC = bm ? bm.evidenceC : 0;
      const bm25Score = bm ? bm.score : 0;
      const matchedTerms = bm ? bm.matchedTerms : [];
      const finalScore = Math.round(evidenceC * Math.max(0, decay) * 10000) / 10000;
      const supersededBy = Number(row.superseded_by) || 0;

      const clarity = computeMemoryClarity(row, nowMs);
      const baseInfo = {
        id: row.id,
        scope: row.scope,
        category: row.category || '其他',
        factKey: row.fact_key || '',
        ownerUid: row.owner_uid || '',
        visibility: isDmRow ? 'dm' : 'public',
        importance: Number(row.importance) || 3,
        hits: Number(row.hits) || 1,
        firstEraProtected: Boolean(row.first_era),
        clarityTier: clarity.tier,
        clarityLabel: clarity.label,
        retentionScore: clarity.retentionScore,
        noInject: Boolean(row.no_inject),
        archived: Boolean(row.archived),
        supersededBy,
        // 群聊诊断视图下若遇到被物理隔离的私聊事实，对正文做脱敏掩码防窥屏，仅提示隔离原因
        content: (!allowDm && isDmRow)
          ? `[私聊专属事实 #${row.id} · 已由物理隐私墙隔离]`
          : row.content,
        evidenceC,
        bm25Score,
        decay: Math.round(decay * 1000) / 1000,
        finalScore,
        matchedTerms,
      };

      if (selectedIds.has(row.id)) {
        let selCode = 'evidence_hit';
        let selReason = '';
        if (!q) {
          const isStar5 = Number(row.importance) >= 5;
          selCode = isStar5 ? 'pinned_core' : 'default_recency';
          selReason = isStar5
            ? '★5 核心记忆置顶常驻（无关键词默认预览）'
            : '无关键词默认按重要度与新鲜度入选';
        } else if (gatedByChitchat) {
          selCode = 'pinned_core';
          selReason = '闲聊门控短路下 ★5 核心记忆常驻';
        } else if (Number(row.importance) >= 5 && evidenceC < thresholdC) {
          selCode = 'pinned_core';
          selReason = '★5 核心记忆置顶常驻';
        } else {
          selCode = 'evidence_hit';
          selReason = `证据过槛入选 (C=${evidenceC} ≥ ${thresholdC}${matchedTerms.length ? `，命中: ${matchedTerms.slice(0, 5).join('/')}` : ''})`;
        }
        selected.push({
          ...baseInfo,
          status: 'selected',
          reasonCode: selCode,
          reason: selReason,
        });
        continue;
      }

      let reasonCode = 'below_evidence';
      let reason = '';
      if (!allowDm && isDmRow) {
        reasonCode = 'dm_isolated';
        reason = '私聊隐私物理隔离（群聊严禁自动注入）';
      } else if (Number(row.archived) === 1) {
        if (supersededBy > 0) {
          reasonCode = 'superseded';
          reason = `已被同键新记忆 #${supersededBy} 即时取代`;
        } else {
          reasonCode = 'archived';
          reason = '已归档停用';
        }
      } else if (Number(row.no_inject) === 1) {
        reasonCode = 'no_inject_card';
        reason = '📌 永久不自动注入卡（仅猫猫主动 <lookup> 时调阅）';
      } else if (!isPrivate && !scopes.includes(row.scope)) {
        reasonCode = 'other_group_isolated';
        reason = `跨群作用域隔离 (${row.scope})`;
      } else if (decay <= 0) {
        reasonCode = 'transient_expired';
        reason = '短期瞬时状态已超 36h TTL 自然淡忘';
      } else if (gatedByChitchat) {
        reasonCode = 'chitchat_gated';
        reason = '低信息量闲聊门控短路（仅保留 ★5 置顶核心记忆）';
      } else if (q && evidenceC < thresholdC) {
        reasonCode = evidenceC > 0 ? 'below_evidence' : 'zero_overlap';
        reason = evidenceC > 0
          ? `证据饱和度未过门槛 (C=${evidenceC} < ${thresholdC}，弱匹配: ${matchedTerms.join('/')})`
          : '与当前话题无词级重合 (C=0)';
      } else {
        const rowToks = new Set(tokenizeMultilingual(row.content));
        let dupOfId = 0;
        for (const sel of selectedTokenSets) {
          if (computeJaccardSimilarity(rowToks, sel.tokens) >= 0.55) {
            dupOfId = sel.id;
            break;
          }
        }
        if (dupOfId > 0) {
          reasonCode = 'mmr_dedup';
          reason = `与已入选记忆 #${dupOfId} 表述近似，被 MMR 多样性去重`;
        } else {
          reasonCode = 'budget_trimmed';
          reason = `排序靠后，超出单轮 Top ${lim} 条或 ${maxChars} 字注入预算`;
        }
      }

      rejected.push({
        ...baseInfo,
        status: 'rejected',
        reasonCode,
        reason,
      });
    }

    selected.sort((a, b) => actualSelected.findIndex((x) => x.id === a.id) - actualSelected.findIndex((x) => x.id === b.id));
    rejected.sort((a, b) => (b.evidenceC - a.evidenceC) || (Number(a.archived) - Number(b.archived)) || (b.importance - a.importance));

    return {
      ok: true,
      scope: sc,
      query: q,
      speakerId: cleanSpeaker,
      gatedByChitchat,
      thresholdC,
      selected,
      rejected: rejected.slice(0, 30),
    };
  }

  const RECENT_EMBED_QUERY_CACHE_MAX = 64;
  const RECENT_EMBED_QUERY_TTL_MS = 5 * 60_000;
  const recentEmbedQueryCache = new Map();
  const pendingQueries = new Map();
  const factVectors = new Map();
  const profileHints = new Map();
  const embedIds = new WeakMap();
  let nextEmbedId = 0;

  function normalizedVector(raw) {
    if (!Array.isArray(raw) || !raw.length) return null;
    const values = Float64Array.from(raw, x => Number(x) || 0);
    let sum = 0;
    for (let i = 0; i < values.length; i++) sum += values[i] ** 2;
    const norm = Math.sqrt(sum);
    if (!Number.isFinite(norm) || !norm) return null;
    for (let i = 0; i < values.length; i++) values[i] /= norm;
    return values;
  }

  // Keep the visibility query independent of the vector cache. A warm lookup
  // should not transfer megabytes of JSON from SQLite just to compare strings.
  const readVersion = db.prepare('PRAGMA data_version');
  const readVectors = db.prepare(`
    SELECT fact_id, vector_json FROM memory_embeddings
    WHERE fact_id IN (SELECT value FROM json_each(?))
  `);
  const readMatchedFacts = db.prepare(`
    SELECT f.* FROM json_each(?) ids JOIN memory_facts f ON f.id = ids.value
    ORDER BY ids.key
  `);
  let vectorVersion;

  function loadFactVectors(rows, timing) {
    // Our only writer, upsertFactEmbedding, evicts by ID. A commit from another
    // connection invalidates even a replacement with the same ID, model and time.
    const version = readVersion.get().data_version;
    if (version !== vectorVersion) {
      factVectors.clear();
      vectorVersion = version;
    }
    const vectors = new Map();
    const missing = [];
    for (const { id } of rows) {
      const hit = factVectors.get(id);
      if (hit) {
        factVectors.delete(id);
        factVectors.set(id, hit);
        vectors.set(id, hit);
      } else {
        missing.push(id);
      }
    }
    if (timing) {
      timing.vectorHits = vectors.size;
      timing.vectorReads = missing.length;
    }
    if (missing.length) {
      for (const { fact_id: id, vector_json: raw } of readVectors.all(JSON.stringify(missing))) {
        let vector;
        try { vector = normalizedVector(JSON.parse(raw)); } catch { continue; }
        if (!vector) continue;
        const hit = { raw, vector };
        vectors.set(id, hit);
        if (raw.length <= 131072) {
          factVectors.set(id, hit);
          if (factVectors.size > 384) factVectors.delete(factVectors.keys().next().value);
        }
      }
    }
    return vectors;
  }

  function scoreFact(vector, query) {
    if (query.length !== vector?.length) return 0;
    let dot = 0;
    for (let i = 0; i < query.length; i++) dot += query[i] * vector[i];
    return dot;
  }

  function requestEmbedding(key, q, embedFn) {
    const previous = pendingQueries.get(key);
    if (previous && Date.now() - previous.at < 15000) return previous.task;
    const pending = Promise.withResolvers();
    const task = pending.promise.then(vec => {
      if (closed || !Array.isArray(vec) || !vec.length) return null;
      if (pendingQueries.get(key)?.task === task) rememberQueryEmbedding(key, vec);
      return vec;
    }).finally(() => {
      if (pendingQueries.get(key)?.task === task) pendingQueries.delete(key);
    });
    pendingQueries.set(key, { task, at: Date.now() });
    if (pendingQueries.size > RECENT_EMBED_QUERY_CACHE_MAX) pendingQueries.delete(pendingQueries.keys().next().value);
    // 先登记共享任务再启动请求，同步异常与异步失败都降级为文本召回。
    try { pending.resolve(embedFn(q)); } catch (err) { pending.reject(err); }
    return task;
  }

  function getCachedQueryEmbedding(queryKey, nowMs = Date.now()) {
    const hit = recentEmbedQueryCache.get(queryKey);
    if (!hit) return null;
    if (nowMs - hit.at > RECENT_EMBED_QUERY_TTL_MS) {
      recentEmbedQueryCache.delete(queryKey);
      return null;
    }
    recentEmbedQueryCache.delete(queryKey);
    recentEmbedQueryCache.set(queryKey, hit);
    return hit.vec;
  }

  function rememberQueryEmbedding(queryKey, vec) {
    if (!queryKey || !Array.isArray(vec) || vec.length === 0) return;
    if (recentEmbedQueryCache.has(queryKey)) recentEmbedQueryCache.delete(queryKey);
    while (recentEmbedQueryCache.size >= RECENT_EMBED_QUERY_CACHE_MAX) {
      const oldestKey = recentEmbedQueryCache.keys().next().value;
      if (oldestKey === undefined) break;
      recentEmbedQueryCache.delete(oldestKey);
    }
    recentEmbedQueryCache.set(queryKey, { vec, at: Date.now() });
  }

  const metrics = { calls: 0, cacheHits: 0, embedQueries: 0, expired: 0, suppressed: 0,
    delivered: 0, quoted: 0, historical: 0, scanFallbacks: 0, traceDrops: 0 };
  const durations = [];
  function performanceSnapshot() {
    const sorted = [...durations].sort((a,b) => a-b);
    const pct = n => Math.round((sorted[Math.ceil(sorted.length*n)-1] || 0)*10)/10;
    return { ...metrics, samples: sorted.length, p50: pct(.5), p95: pct(.95) };
  }

  async function recallAsync(opts = {}) {
    const start = performance.now();
    const timing = opts.timing || {};
    delete timing.expired;
    delete timing.cached;
    try {
      return await recallHybrid({ ...opts, timing });
    } finally {
      durations.push(performance.now()-start);
      if (durations.length > 256) durations.shift();
      metrics.calls++;
      if (timing.cached !== undefined) metrics.embedQueries++;
      if (timing.cached) metrics.cacheHits++;
      if (timing.expired) metrics.expired++;
    }
  }

  // One read-only scan per engine. Never queue interactive requests behind a slow scan.
  let reader, pendingScan;
  function scanHistory(job, budget) {
    if (pendingScan || budget <= 0) return null;
    if (!reader) {
      try {
        const worker = new Worker(new URL('./memory-history-worker.js', import.meta.url), {
          workerData: dbPath, execArgv: [],
        });
        reader = worker;
        worker.on('message', rows => { if (reader === worker) pendingScan?.(rows); });
        const stop = () => {
          if (reader !== worker) return;
          reader = null;
          pendingScan?.(null);
        };
        worker.on('error', stop);
        worker.on('exit', stop);
      } catch { return null; }
    }
    return new Promise(resolve => {
      reader.ref();
      const timer = setTimeout(() => resolve(null), budget);
      pendingScan = rows => {
        clearTimeout(timer);
        pendingScan = null;
        reader?.unref();
        resolve(rows);
      };
      try { reader.postMessage({ ...job, deadline: Date.now()+budget }); }
      catch { pendingScan(null); }
    });
  }

  async function recallHybrid({
    historyBudgetMs = 250,
    recentContext = [],
    scope = '',
    query = '',
    limit = 6,
    includeDm = false,
    includeNoInject = false,
    ownerUid = '',
    ownerInterop = null,
    embedFn = null,
    embedTimeoutMs = 0,
    timing = null,
    vectorWeight = 0.35,
  } = {}) {
    if (closed) return [];
    const lim = Math.min(20, Math.max(1, Number(limit) || 6));
    const deadline = embedTimeoutMs > 0 ? Date.now()+embedTimeoutMs : Infinity;
    const q = expandQueryWithRecentContext(query, recentContext);
    if (!q || typeof embedFn !== 'function' || (!includeNoInject && !passesMemoryQueryGate(q))) {
      if (timing) timing.skipped = true;
      return recall({ scope, query: q, limit: lim, includeDm, includeNoInject, ownerUid, ownerInterop });
    }

    const poolSize = Math.max(12, lim * 3);
    if (!embedIds.has(embedFn)) embedIds.set(embedFn, ++nextEmbedId);
    const cacheKey = embedIds.get(embedFn) + ':' + q;
    let queryVec = getCachedQueryEmbedding(cacheKey);
    if (timing) {
      timing.cached = !!queryVec;
      timing.joined = !queryVec && pendingQueries.has(cacheKey);
    }
    // 将远端请求的等待与同步文本检索重叠，超时预算从请求启动计算。
    let timer;
    let textHits;
    try {
      let embedding;
      if (!queryVec) {
        embedding = requestEmbedding(cacheKey, q, embedFn).catch(() => null);
        const budgetMs = Number(embedTimeoutMs);
        if (Number.isFinite(budgetMs) && budgetMs > 0) {
          const timeout = new Promise(resolve => {
            timer = setTimeout(() => {
              if (timing) timing.expired = true;
              resolve(null);
            }, Math.max(1, Math.round(budgetMs)));
            timer.unref?.();
          });
          embedding = Promise.race([embedding, timeout]);
        }
        // fetch 的 POST 请求体可能在下一轮才写出。给 I/O 一次轮询机会，
        // 本地向量或快速失败则直接继续，不等两次 immediate。
        const ioTurn = new Promise(resolve => setImmediate(() => setImmediate(resolve)));
        await Promise.race([embedding, ioTurn]);
        if (closed) return [];
      }
      textHits = recall({ scope, query: q, limit: poolSize, includeDm, includeNoInject, ownerUid, ownerInterop });
      if (embedding) queryVec = await embedding;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!Array.isArray(queryVec) || queryVec.length === 0) {
      return textHits.slice(0, lim);
    }

    if (closed) return [];
    const unitQuery = normalizedVector(queryVec);
    if (!unitQuery) return textHits.slice(0, lim);
    const isPrivate = isPrivateMemoryScope(scope);
    const allowDm = Boolean(includeDm || isPrivate);
    const cleanOwner = String(ownerUid || '').trim();
    const isWechatScope = /^wechat:/i.test(String(scope || ''));
    const interopPlan = buildOwnerInteropPlan(scope, isPrivate, cleanOwner, isWechatScope, ownerInterop);
    const scopes = interopPlan.scopes;
    const placeholders = scopes.map(() => '?').join(', ');
    const visClause = allowDm ? '1 = 1' : "(COALESCE(f.visibility, 'public') <> 'dm' AND f.scope NOT LIKE 'private:%' AND f.scope NOT LIKE '%:private:%' AND LOWER(f.scope) <> 'desktop:pet')";
    const noInjectClauseF = includeNoInject ? '1 = 1' : 'COALESCE(f.no_inject, 0) = 0';
    const { crossScopeOwnerFts: ownerClause, crossOwnerArgs: ownerArgs } = interopPlan;

    let historyJob;
    const vecScoreMap = new Map();
    const candidateMap = new Map(textHits.map(r => [r.id, r]));
    // Read metadata, misses and matched facts from one snapshot. Never keep a
    // transaction open across the asynchronous embedding request.
    db.exec('SAVEPOINT vector_recall');
    try {
      const filters = `f.archived = 0 AND ${noInjectClauseF} AND ${visClause}`;
      const vectorLimit = 150;
      let embRows;
      if (!ownerClause) {
        // 只探测排名最靠前的一批，限制稀疏向量库的随机回表次数。
        const probeLimit = 192;
        const select = `SELECT f.id, f.importance, f.updated_at, f.scope, f.visibility, f.owner_uid
          FROM memory_facts f INDEXED BY idx_facts_recall_rank WHERE ${filters} AND f.scope = ?`;
        const sql = scopes.map(() => select).join(' UNION ALL ');
        const probe = db.prepare(`
          SELECT ranked.id, (SELECT dim FROM memory_embeddings WHERE fact_id = ranked.id) AS dim
          FROM (${sql} ORDER BY importance DESC, updated_at DESC, scope, visibility, owner_uid, id LIMIT ?) ranked
        `).all(...scopes, probeLimit);
        const matched = probe.filter(row => row.dim === queryVec.length);
        if (probe.length < probeLimit || matched.length >= vectorLimit) embRows = matched.slice(0, vectorLimit);
      }
      // 向量稀疏或跨会话 owner 可能重叠时，完整查询保证不漏低排名有效向量。
      if (!embRows) {
        embRows = db.prepare(`
          SELECT f.id FROM memory_facts f
          JOIN memory_embeddings e ON f.id = e.fact_id
          WHERE ${filters} AND (f.scope IN (${placeholders}) ${ownerClause}) AND e.dim = ?
          ORDER BY f.importance DESC, f.updated_at DESC LIMIT ?
        `).all(...scopes, ...ownerArgs, queryVec.length, vectorLimit);
      }
      if (!embRows.length) return textHits.slice(0, lim);

      if (embRows.length === vectorLimit && historyBudgetMs > 0) {
        historyJob = {
          sql: `SELECT f.id,e.vector_json,e.updated_at AS stamp FROM memory_facts f
            JOIN memory_embeddings e ON e.fact_id=f.id
            WHERE ${filters} AND (f.scope IN (${placeholders}) ${ownerClause}) AND e.dim=?
              AND f.id NOT IN (SELECT value FROM json_each(?)) LIMIT 10000`,
          args: [...scopes, ...ownerArgs, queryVec.length, JSON.stringify(embRows.map(r => r.id))],
          vector: unitQuery, limit: poolSize,
        };
      }
      const vectors = loadFactVectors(embRows, timing);
      const extraIds = [];
      for (const { id } of embRows) {
        const sim = scoreFact(vectors.get(id)?.vector, unitQuery);
        if (sim <= 0.05) continue;
        vecScoreMap.set(id, sim);
        if (!candidateMap.has(id)) extraIds.push(id);
      }
      // Preserve tie order from the ranked query, including pinned memories.
      if (extraIds.length) {
        const facts = readMatchedFacts.all(JSON.stringify(extraIds));
        for (const row of facts) {
          row.vector_json = vectors.get(row.id).raw;
          row.dim = unitQuery.length;
          candidateMap.set(row.id, row);
        }
      }
    } finally {
      db.exec('RELEASE vector_recall');
    }

    if (historyJob) {
      const hits = await scanHistory(historyJob, Math.min(1000, historyBudgetMs, deadline - Date.now()));
      if (closed) return [];
      if (!hits) metrics.scanFallbacks++;
      else if (hits.length) {
        const scores = new Map(hits.map(h => [h.id, h]));
        const current = db.prepare(`SELECT f.*, e.updated_at AS stamp FROM memory_facts f
          JOIN memory_embeddings e ON e.fact_id=f.id WHERE f.archived=0 AND ${noInjectClauseF}
          AND ${visClause} AND (f.scope IN (${placeholders}) ${ownerClause}) AND e.dim=?
          AND f.id IN (SELECT value FROM json_each(?))`).all(...scopes, ...ownerArgs, queryVec.length, JSON.stringify([...scores.keys()]));
        for (const row of current) {
          const hit = scores.get(row.id);
          if (row.stamp !== hit.stamp) continue;
          vecScoreMap.set(row.id, hit.score);
          candidateMap.set(row.id, row);
          metrics.historical++;
        }
      }
    }

    const vw = Math.min(0.85, Math.max(0.05, Number(vectorWeight) || 0.35));
    const tw = 1 - vw;
    const nowMs = Date.now();
    const factDecay = (row) => computeMemoryDecayFactor(
      Number(row.updated_at) || Number(row.created_at) || 0,
      nowMs,
      { isTransient: isShortTermStateFact(row.content), importance: Number(row.importance) || 3 },
    );
    const vecRanked = [...candidateMap.values()]
      .filter((r) => (vecScoreMap.get(r.id) || 0) > 0.05)
      .sort((a, b) => (vecScoreMap.get(b.id) || 0) - (vecScoreMap.get(a.id) || 0));
    const pinnedList = [...candidateMap.values()]
      .filter((r) => Number(r.importance) >= 5)
      .sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0));

    return fuseRrfAndMmr(
      [
        { items: textHits, weight: tw * 2.2 },
        { items: vecRanked, weight: vw * 2.2 },
        ...(pinnedList.length ? [{ items: pinnedList, weight: 0.5 }] : []),
      ],
      {
        limit: lim,
        getId: (r) => r.id,
        getText: (r) => r.content,
        getDecay: factDecay,
      },
    );
  }

  function renderProfileHint(prof, isPrivate, uid) {
    const aliases = safeParseJsonArray(prof.aliases_json, 6);
    const tags = safeParseJsonArray(prof.tags_json, 8);
    const jokes = safeParseJsonArray(prof.jokes_json, 4);
    const affScore = roundAffectionScore(prof.affinity);
    const affTrust = roundDimensionScore(prof.trust);
    const affIntimacy = roundDimensionScore(prof.intimacy);
    const affImprint = safeParseJsonObj(prof.emotion_imprint_json);
    const affMilestones = safeParseJsonArray(prof.milestones_json, 12);
    const affLine = affCfg.enabled
      ? formatMultiDimAffectionPrompt({
        affinity: affScore,
        trust: affTrust,
        intimacy: affIntimacy,
        locked: Boolean(prof.affinity_locked),
        imprint: affImprint,
        milestones: affMilestones,
        streakDays: Number(prof.streak_days) || 0,
        includeHint: affCfg.injectPromptStyle,
      })
      : `互动好感=${affScore}`;
    const hasMeaningfulAffection = affScore < 0 || affScore >= 10 || affTrust >= 15 || affIntimacy >= 15 || Boolean(prof.affinity_locked);
    if (isPrivate) {
      const nick = prof.dm_nickname || prof.nickname || uid;
      const rel = prof.dm_relation || prof.relation;
      const sum = prof.dm_summary || prof.summary;
      if (sum || rel || hasMeaningfulAffection || tags.length || aliases.length) {
        const desc = [
          nick,
          aliases.length ? `称呼:${aliases.slice(0, 4).join('/')}` : '',
          rel ? `关系:${rel}` : '',
          affLine,
          tags.length ? `兴趣:${tags.slice(0, 3).join('/')}` : '',
          sum || '',
        ].filter(Boolean).join(' · ');
        return (`- [私聊画像] ${desc}`);
      }
    } else if (prof.summary || prof.relation || hasMeaningfulAffection || tags.length || jokes.length || aliases.length) {
      const desc = [
        prof.nickname || uid,
        aliases.length ? `称呼:${aliases.slice(0, 4).join('/')}` : '',
        prof.relation ? `关系:${prof.relation}` : '',
        affLine,
        tags.length ? `兴趣:${tags.slice(0, 3).join('/')}` : '',
        prof.summary || '',
        jokes.length ? `梗:${jokes.slice(0, 2).join('/')}` : '',
      ].filter(Boolean).join(' · ');
      return (`- [画像] ${desc}`);
    }
    return '';
  }

  function recheckFacts(candidates, scope, isPrivate, owner, isWechat, interop) {
    if (!candidates.length) return [];
    const plan = buildOwnerInteropPlan(scope, isPrivate, owner, isWechat, interop);
    const ids = candidates.filter(f => f && !f.no_inject && !f.noInject).map(f => f.id);
    const placeholders = plan.scopes.map(() => '?').join(',');
    const visibility = isPrivate ? '1=1' : `COALESCE(f.visibility,'public') <> 'dm'
      AND f.scope NOT LIKE 'private:%' AND f.scope NOT LIKE '%:private:%' AND LOWER(f.scope) <> 'desktop:pet'`;
    return prepareRecallStmt(`SELECT f.* FROM json_each(?) ids JOIN memory_facts f ON f.id=ids.value
      WHERE f.archived=0 AND COALESCE(f.no_inject,0)=0 AND ${visibility}
      AND (f.scope IN (${placeholders})${plan.crossScopeOwnerFts}) ORDER BY ids.key`)
      .all(JSON.stringify(ids), ...plan.scopes, ...plan.crossOwnerArgs);
  }

  function buildPromptInjection({
    scope = '',
    query = '',
    speakerId = '',
    ownerInterop = null,
    maxChars = 640,
    recordTrace = false,
    precomputedFacts = null,
    recentContext = null,
    suppressRecentRepeats = false,
    delivery = null,
    nowMs = Date.now(),
  } = {}) {
    if (closed) return '';
    const sc = String(scope || '');
    const gm = /^(?:(?:qq|wechat):)?(group|private):(\d+)$/i.exec(sc);
    const isDesktopPet = /^desktop:pet$/i.test(sc.trim());
    const isWechatScope = !isDesktopPet && /^wechat:/i.test(sc);
    const wcFlag = isWechatScope ? 1 : 0;
    const isPrivate = isDesktopPet || Boolean(gm && gm[1].toLowerCase() === 'private');
    const cleanSpeaker = String(speakerId || '').replace(/\D/g, '');
    const resolvedOwnerUid = cleanSpeaker || (gm && gm[1].toLowerCase() === 'private' ? gm[2] : (isDesktopPet ? resolveOwnerQq() : ''));
    let effRecentContext = Array.isArray(recentContext) && recentContext.length > 0 ? recentContext : null;
    if (!effRecentContext && !Array.isArray(precomputedFacts) && sc && needsContextCorefExpansion(query)) {
      try {
        const compat = expandQqCompatibleScopes(sc);
        const holders = compat.map(() => '?').join(', ');
        const recentEvs = db.prepare(`
          SELECT text FROM raw_events
          WHERE scope IN (${holders}) AND is_self = 0 AND created_at >= ?
          ORDER BY id DESC LIMIT 4
        `).all(...compat, (Number(nowMs) || Date.now()) - 30 * 60_000);
        if (recentEvs.length > 0) {
          effRecentContext = recentEvs.reverse().map((r) => r.text);
        }
      } catch {}
    }
    // 同一轮预热和发送之间可能发生归档、改写或关闭注入。
    const rawFacts = Array.isArray(precomputedFacts)
      ? recheckFacts(precomputedFacts, sc, isPrivate, resolvedOwnerUid, isWechatScope, ownerInterop)
      : recall({
        scope: sc,
        query,
        limit: 4,
        includeDm: isPrivate,
        includeNoInject: false,
        ownerUid: resolvedOwnerUid,
        ownerInterop,
        recentContext: effRecentContext,
        nowMs,
      });
    const canonTrackScope = trackingScope(sc);
    const facts = suppressRecentRepeats
      ? rawFacts.filter((f) => !recentInjectionTracker.isRecentlyInjected(canonTrackScope, f, nowMs))
      : rawFacts;
    const renderedFacts = [];
    metrics.suppressed += rawFacts.length - facts.length;
    const speakerLink = resolvedOwnerUid ? findIdentityLink(resolvedOwnerUid, isWechatScope) : null;
    const speakerPeerUid = speakerLink ? (isWechatScope ? speakerLink.qq : speakerLink.wechat) : '';
    const ownerNickCache = new Map();
    const resolveFactOwnerLabel = (fOwnerUid, factScope = '') => {
      const u = String(fOwnerUid || '').trim();
      if (!u) return '';
      const factIsWc = /^wechat:/i.test(String(factScope || ''));
      const cacheKey = `${factIsWc ? 'wc' : 'qq'}:${u}`;
      if (ownerNickCache.has(cacheKey)) return ownerNickCache.get(cacheKey);
      const profGid = gm && factIsWc === isWechatScope
        ? (isWechatScope ? (isPrivate ? 'wechat:private' : `wechat:${gm[2]}`) : (isPrivate ? 'private' : gm[2]))
        : '';
      let row = profGid
        ? db.prepare(`SELECT nickname, dm_nickname FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profGid, u)
        : null;
      if (!row || !row.nickname) {
        const cw = buildClusterWhereSql(getIdentityCluster(u, factIsWc).members, 'user_id', 'group_id');
        row = db.prepare(`
          SELECT nickname, dm_nickname FROM member_profiles
          WHERE ${cw.sql} AND (nickname <> '' OR dm_nickname <> '')
          ORDER BY updated_at DESC, rowid ASC LIMIT 1
        `).get(...cw.args) || row;
      }
      const linkFallback = findIdentityLink(u, factIsWc)?.label || '';
      const nick = sanitizeDisplayName((isPrivate ? (row?.dm_nickname || row?.nickname) : row?.nickname) || linkFallback || '', 30) || u;
      ownerNickCache.set(cacheKey, nick);
      return nick;
    };
    const lines = [];
    for (const f of facts) {
      const fOwner = String(f.owner_uid || '').trim();
      const dmTag = f.visibility === 'dm' ? '[私聊] ' : '';
      let ownerTag = '';
      if (fOwner) {
        const nick = resolveFactOwnerLabel(fOwner, f.scope);
        const isCurrentSpeaker = fOwner === cleanSpeaker || Boolean(speakerPeerUid && fOwner === speakerPeerUid);
        ownerTag = (!isPrivate && cleanSpeaker && !isCurrentSpeaker)
          ? `[群友 ${nick}] `
          : `[${nick}] `;
      }
      const renderedLine = formatFactByClarity(f, nowMs, { dmTag, ownerTag });
      if (renderedLine) {
        lines.push(renderedLine);
        renderedFacts.push({ line: renderedLine, id: f.id, updated_at: f.updated_at, quoted: !!f.quote });
      }
    }
    // v20 猫猫自述一致性记忆（SelfFacts）：当被问到自身偏好/身世或当前话题刚好命中猫猫曾立过的人设细节时自动带出
    const qTrim = String(query || '').trim();
    if (qTrim) {
      const selfRows = listSelfFacts({ scope: sc || 'global', limit: 24 });
      if (selfRows.length > 0) {
        const askingSelf = isAskingAboutCatSelf(qTrim);
        const qLow = qTrim.toLowerCase();
        const matchedSelf = selfRows.filter((sr) => {
          if (askingSelf) return true;
          const valLow = String(sr.value || '').toLowerCase();
          const subLow = String(sr.subject_key || '').toLowerCase();
          return (valLow.length >= 2 && qLow.includes(valLow)) || (subLow.length >= 2 && subLow !== 'origin:single' && qLow.includes(subLow));
        }).slice(0, askingSelf ? 3 : 2);
        for (const sr of matchedSelf) {
          const sfLine = formatSelfFactLine(sr);
          if (sfLine) lines.push(sfLine);
        }
      }
    }
    // v20 未了约定账本（Promises）：到期/临近（12h 内）或与当前话题词重合的开放约定自动提醒
    if (sc) {
      const openPromises = listPromises({ scope: sc, ownerUid: isPrivate ? resolvedOwnerUid : cleanSpeaker, status: 'open', limit: 8 });
      if (openPromises.length > 0) {
        const qToks = qTrim ? new Set(tokenizeMultilingual(qTrim).filter((t) => t.length >= 2)) : new Set();
        let shownPromises = 0;
        for (const p of openPromises) {
          const dueAt = Number(p.due_at) || 0;
          const isDueSoon = dueAt > 0 && dueAt <= (Number(nowMs) || Date.now()) + 12 * 3600_000;
          const hasLexOverlap = qToks.size > 0 && tokenizeMultilingual(p.content).some((t) => t.length >= 2 && qToks.has(t));
          if (!isDueSoon && !hasLexOverlap) continue;
          const actorLabel = p.actor === 'bot' ? '你答应过' : '对方约好';
          const dueNote = dueAt > 0
            ? (dueAt <= (Number(nowMs) || Date.now()) ? '·已到点' : '·即将到期')
            : '';
          lines.push(`- [未了约定${dueNote}] ${actorLabel}：${p.content}`);
          shownPromises += 1;
          if (shownPromises >= 2) break;
        }
      }
    }
    // v20 重要日子（公历/农历生日纪念日 3 天倒计时）+ 传统农历/公历大节（平时无事件 0 字占用）
    if (sc) {
      const upcomingSpecial = listUpcomingSpecialDays({
        scope: sc,
        ownerUid: isPrivate ? resolvedOwnerUid : cleanSpeaker,
        withinDays: 3,
        nowMs,
      });
      for (const sd of upcomingSpecial.slice(0, 2)) {
        lines.push(`- [重要日子] ${sd.description}`);
      }
      const fest = getUpcomingMajorFestival(nowMs, isPrivate ? 1 : 0);
      if (fest && fest.label) {
        lines.push(`- [节令时节] ${fest.label}`);
      }
    }
    if ((gm || isDesktopPet) && (speakerId || isPrivate)) {
      const profGid = isDesktopPet
        ? 'private'
        : (isWechatScope ? (isPrivate ? 'wechat:private' : `wechat:${gm[2]}`) : (isPrivate ? 'private' : gm[2]));
      const uid = cleanSpeaker || (isPrivate && gm ? gm[2] : (isDesktopPet ? resolveOwnerQq() : ''));
      let prof = (uid && profGid)
        ? db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profGid, uid)
        : null;
      if (isPrivate && uid && (!prof || (!prof.dm_nickname && !prof.dm_relation && !prof.dm_summary))) {
        const crossProf = db.prepare(`
          SELECT * FROM member_profiles WHERE user_id = ?
            AND ((? = 1 AND LOWER(group_id) LIKE 'wechat:%') OR (? = 0 AND LOWER(group_id) NOT LIKE 'wechat:%'))
          ORDER BY (CASE WHEN dm_summary <> '' OR dm_nickname <> '' OR dm_relation <> '' THEN 0 ELSE 1 END), updated_at DESC, rowid ASC
          LIMIT 1
        `).get(uid, wcFlag, wcFlag);
        if (crossProf) {
          prof = prof
            ? {
                ...prof,
                dm_nickname: prof.dm_nickname || crossProf.dm_nickname || '',
                dm_relation: prof.dm_relation || crossProf.dm_relation || '',
                dm_summary: prof.dm_summary || crossProf.dm_summary || '',
                summary: prof.summary || crossProf.summary || '',
                relation: prof.relation || crossProf.relation || '',
                tags_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.tags_json, 8), ...safeParseJsonArray(crossProf.tags_json, 8)])].slice(0, 8)),
                aliases_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.aliases_json, 8), ...safeParseJsonArray(crossProf.aliases_json, 8)])].slice(0, 8)),
              }
            : crossProf;
        }
      }
      const profLink = uid ? findIdentityLink(uid, isWechatScope) : null;
      const peerUid = profLink ? (isWechatScope ? profLink.qq : profLink.wechat) : '';
      if (peerUid) {
        const peerWcFlag = isWechatScope ? 0 : 1;
        const peerProf = db.prepare(`
          SELECT * FROM member_profiles
          WHERE user_id = ?
            AND ((? = 1 AND LOWER(group_id) LIKE 'wechat:%') OR (? = 0 AND LOWER(group_id) NOT LIKE 'wechat:%'))
          ORDER BY (CASE WHEN group_id IN ('private', 'wechat:private') THEN 0 ELSE 1 END), affinity DESC, updated_at DESC, rowid ASC
          LIMIT 1
        `).get(peerUid, peerWcFlag, peerWcFlag);
        if (peerProf) {
          if (!prof) {
            prof = {
              ...peerProf,
              nickname: peerProf.nickname || profLink.label || uid,
              dm_nickname: isPrivate ? (peerProf.dm_nickname || '') : '',
              dm_relation: isPrivate ? (peerProf.dm_relation || '') : '',
              dm_summary: isPrivate ? (peerProf.dm_summary || '') : '',
            };
          } else {
            const useLocked = prof.affinity_locked ? prof : (peerProf.affinity_locked ? peerProf : null);
            prof = {
              ...prof,
              nickname: prof.nickname || peerProf.nickname || profLink.label || uid,
              summary: prof.summary || peerProf.summary || '',
              relation: prof.relation || peerProf.relation || '',
              dm_nickname: isPrivate ? (prof.dm_nickname || peerProf.dm_nickname || '') : '',
              dm_relation: isPrivate ? (prof.dm_relation || peerProf.dm_relation || '') : '',
              dm_summary: isPrivate ? (prof.dm_summary || peerProf.dm_summary || '') : '',
              affinity: useLocked ? useLocked.affinity : Math.max(Number(prof.affinity) || 0, Number(peerProf.affinity) || 0),
              trust: Math.max(Number(prof.trust) || 0, Number(peerProf.trust) || 0),
              intimacy: Math.max(Number(prof.intimacy) || 0, Number(peerProf.intimacy) || 0),
              affinity_locked: Boolean(prof.affinity_locked || peerProf.affinity_locked),
              streak_days: Math.max(Number(prof.streak_days) || 0, Number(peerProf.streak_days) || 0),
              tags_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.tags_json, 8), ...safeParseJsonArray(peerProf.tags_json, 8)])].slice(0, 8)),
              aliases_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.aliases_json, 8), ...safeParseJsonArray(peerProf.aliases_json, 8)])].slice(0, 8)),
              jokes_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.jokes_json, 8), ...safeParseJsonArray(peerProf.jokes_json, 8)])].slice(0, 8)),
              milestones_json: (!prof.milestones_json || prof.milestones_json === '[]') ? (peerProf.milestones_json || '[]') : prof.milestones_json,
              emotion_imprint_json: (!prof.emotion_imprint_json || prof.emotion_imprint_json === '{}') ? (peerProf.emotion_imprint_json || '{}') : prof.emotion_imprint_json,
            };
          }
        }
      }
      if (prof) {
        // Re-read the profile before reuse, including external edits and DM overrides.
        const hintKey = JSON.stringify([sc, uid, isPrivate, affCfg.enabled, affCfg.injectPromptStyle, prof]);
        let hint = profileHints.get(hintKey);
        if (hint === undefined) {
          hint = renderProfileHint(prof, isPrivate, uid);
          if (hintKey.length < 16384) {
            profileHints.set(hintKey, hint);
            if (profileHints.size > 64) profileHints.delete(profileHints.keys().next().value);
          }
        }
        if (hint) lines.push(hint);
        const metBaseTs = (isPrivate && uid && uid === resolveOwnerQq())
          ? (resolveFirstOwnerAt(uid) || Number(prof.first_met_at) || 0)
          : (Number(prof.first_met_at) || 0);
        if (metBaseTs > 0) {
          const whoLabel = sanitizeDisplayName(prof.dm_nickname || prof.nickname, 20) || (isPrivate ? '对方' : uid);
          const metLine = computeMetMilestoneLine(metBaseTs, nowMs, whoLabel);
          if (metLine) lines.push(`- [相识纪念] ${metLine}`);
        }
      }
    }
    if (!lines.length) return '';
    const header = isPrivate ? '【L1/L2 私聊与跨场景记忆召回】' : '【L1/L2 分层长期记忆召回】';
    const rawText = `${header}\n${lines.join('\n')}`;
    const cap = Math.max(150, Math.min(1200, Number(maxChars) || 640));
    const finalText = rawText.length <= cap ? rawText : `${rawText.slice(0, cap - 1)}…`;
    let confirmed = false;
    const confirm = prompt => {
      if (closed || confirmed || !prompt?.includes(finalText)) return;
      confirmed = true;
      const shown = renderedFacts.filter(row => finalText.includes(row.line));
      metrics.delivered += shown.length;
      metrics.quoted += shown.filter(row => row.quoted).length;
      if (suppressRecentRepeats) recentInjectionTracker.markInjected(canonTrackScope, shown, nowMs);
      if (recordTrace) enqueueTrace([sc.slice(0,64), String(speakerId || '').slice(0,48),
        String(query || '').slice(0,120), lines.filter(line => finalText.includes(line)).length,
        finalText.slice(0,240), nowMs]);
    };
    if (delivery) delivery.confirmMemory = confirm;
    else confirm(finalText);
    return finalText;
  }

  const traces = [];
  let traceTimer;
  function enqueueTrace(row) {
    if (traces.length >= 128) { traces.shift(); metrics.traceDrops++; }
    traces.push(row);
    traceTimer ??= setImmediate(flushTraces);
  }

  function flushTraces() {
    if (traceTimer) clearImmediate(traceTimer);
    traceTimer = null;
    if (!traces.length) return;
    try {
      db.exec('SAVEPOINT recall_trace');
      const insert = db.prepare('INSERT INTO memory_recalls(scope,speaker_id,query,hit_count,preview,created_at) VALUES (?,?,?,?,?,?)');
      for (const row of traces) insert.run(...row);
      db.exec('DELETE FROM memory_recalls WHERE id < (SELECT id FROM memory_recalls ORDER BY id DESC LIMIT 1 OFFSET 299)');
      db.exec('RELEASE recall_trace');
    } catch {
      try { db.exec('ROLLBACK TO recall_trace; RELEASE recall_trace'); } catch {}
      metrics.traceDrops += traces.length;
    }
    traces.length = 0;
  }

  function listRecentRecalls({ scope = '', limit = 40 } = {}) {
    if (closed) return [];
    const lim = Math.min(100, Math.max(1, Number(limit) || 40));
    const sc = String(scope ?? '').trim();
    flushTraces();
    const rows = sc
      ? db.prepare(`SELECT * FROM memory_recalls WHERE scope = ? ORDER BY id DESC LIMIT ?`).all(sc, lim)
      : db.prepare(`SELECT * FROM memory_recalls ORDER BY id DESC LIMIT ?`).all(lim);
    return rows.map((r) => ({
      id: r.id,
      scope: r.scope || '',
      speakerId: r.speaker_id || '',
      query: r.query || '',
      hitCount: Number(r.hit_count) || 0,
      preview: r.preview || '',
      createdAt: Number(r.created_at) || 0,
    }));
  }

  function upsertWikiPageRow({ wikiKey, kind, scope, title, markdown, factCount = 0, nowMs = Date.now() }) {
    if (closed || !wikiKey || !markdown) return false;
    db.prepare(`
      INSERT INTO memory_wiki(wiki_key, kind, scope, title, markdown, fact_count, version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(wiki_key) DO UPDATE SET
        title = excluded.title,
        markdown = excluded.markdown,
        fact_count = excluded.fact_count,
        version = CASE WHEN memory_wiki.markdown <> excluded.markdown THEN memory_wiki.version + 1 ELSE memory_wiki.version END,
        updated_at = excluded.updated_at
    `).run(String(wikiKey), String(kind || 'group'), String(scope || 'global'), String(title || wikiKey), String(markdown), Number(factCount) || 0, nowMs);
    return true;
  }

  function synthesizeWikiPagesInTx(nowMs = Date.now(), maxPages = 40) {
    let updated = 0;
    // 1) 群组结构化 Wiki 页
    const groupScopes = db.prepare(`
      SELECT DISTINCT scope FROM memory_facts
      WHERE archived = 0 AND (scope LIKE 'group:%' OR scope LIKE 'qq:group:%' OR scope LIKE 'wechat:group:%')
      LIMIT ?
    `).all(Math.max(5, Math.floor(maxPages / 2))).map((r) => r.scope);
    for (const sc of groupScopes) {
      const facts = db.prepare(`
        SELECT category, content, importance, hits FROM memory_facts
        WHERE scope = ? AND archived = 0 AND COALESCE(visibility, 'public') <> 'dm'
        ORDER BY importance DESC, hits DESC, updated_at DESC LIMIT 18
      `).all(sc);
      const gm = db.prepare(`SELECT summary FROM group_memories WHERE scope = ?`).get(sc);
      if (!facts.length && !gm?.summary) continue;
      const mdLines = [`# 群组知识页 (${sc})`, ''];
      if (gm?.summary) {
        mdLines.push('## 群聊氛围与近期摘要', String(gm.summary).trim(), '');
      }
      if (facts.length) {
        mdLines.push('## 核心沉淀事实');
        for (const f of facts) {
          mdLines.push(`- [${f.category || '其他'} · ★${f.importance}] ${f.content}`);
        }
        mdLines.push('');
      }
      if (upsertWikiPageRow({
        wikiKey: `group:${sc}`,
        kind: 'group',
        scope: sc,
        title: `群组 Wiki · ${sc}`,
        markdown: mdLines.join('\n'),
        factCount: facts.length,
        nowMs,
      })) {
        updated += 1;
      }
    }
    // 2) 活跃成员结构化 Wiki 页
    const topProfiles = db.prepare(`
      SELECT group_id, user_id, nickname, summary, dm_summary, tags_json, aliases_json, relation, affinity
      FROM member_profiles
      WHERE user_id <> '' AND (msg_count >= 2 OR summary <> '' OR dm_summary <> '')
      ORDER BY updated_at DESC LIMIT ?
    `).all(Math.max(8, Math.ceil(maxPages / 2)));
    for (const p of topProfiles) {
      const scopeKey = formatProfileScope(p.group_id, p.user_id);
      const isPriv = isPrivateProfileGroupId(p.group_id);
      const facts = isPriv
        ? db.prepare(`
            SELECT category, content, importance FROM memory_facts
            WHERE archived = 0 AND (owner_uid = ? OR scope = ?) AND COALESCE(visibility, 'public') = 'dm'
            ORDER BY importance DESC, updated_at DESC LIMIT 14
          `).all(p.user_id, scopeKey)
        : db.prepare(`
            SELECT category, content, importance FROM memory_facts
            WHERE archived = 0 AND owner_uid = ? AND COALESCE(visibility, 'public') <> 'dm'
            ORDER BY importance DESC, updated_at DESC LIMIT 14
          `).all(p.user_id);
      const tags = safeParseJsonArray(p.tags_json, 8);
      const aliases = safeParseJsonArray(p.aliases_json, 8);
      const summaryTxt = String((isPriv ? p.dm_summary : p.summary) || p.summary || '').trim();
      if (!facts.length && !summaryTxt && !tags.length) continue;
      const display = p.nickname || p.user_id;
      const md = [
        `# 人物档案 Wiki · ${display} (${p.user_id})`,
        '',
        `- **作用域**: ${scopeKey}`,
        p.relation ? `- **关系定位**: ${p.relation}` : '',
        aliases.length ? `- **常用称呼**: ${aliases.join('、')}` : '',
        tags.length ? `- **兴趣标签**: ${tags.join(' / ')}` : '',
        `- **当前好感度**: ${Number(p.affinity) || 0}`,
        '',
      ].filter(Boolean);
      if (summaryTxt) md.push('## 画像综述', summaryTxt, '');
      if (facts.length) {
        md.push('## 已核验长期事实');
        for (const f of facts) md.push(`- [${f.category || '其他'} · ★${f.importance}] ${f.content}`);
        md.push('');
      }
      if (upsertWikiPageRow({
        wikiKey: `member:${p.group_id}:${p.user_id}`,
        kind: 'member',
        scope: scopeKey,
        title: `成员 Wiki · ${display}`,
        markdown: md.join('\n'),
        factCount: facts.length,
        nowMs,
      })) {
        updated += 1;
      }
    }
    // 3) 猫的记忆 0-Token 每日轻量日记页（若该会话当日尚未生成 LLM 日记，自动汇总当日活跃发言热词与新事实）
    const dayWindowStart = nowMs - 24 * 3600_000;
    const todayStr = getAffectionBeijingDate(nowMs);
    const activeDayScopes = db.prepare(`
      SELECT scope, COUNT(*) AS cnt FROM raw_events
      WHERE created_at >= ? AND is_self = 0 AND (
        scope LIKE 'group:%' OR scope LIKE 'private:%'
        OR scope LIKE 'qq:group:%' OR scope LIKE 'qq:private:%'
        OR scope LIKE 'wechat:group:%' OR scope LIKE 'wechat:private:%'
      )
      GROUP BY scope
      HAVING cnt >= 6
      ORDER BY cnt DESC LIMIT 6
    `).all(dayWindowStart);
    for (const row of activeDayScopes) {
      const sc = String(row.scope || '').trim();
      if (!sc) continue;
      const diaryKey = `diary:${sc}:${todayStr}`;
      const existingDiary = db.prepare(`SELECT wiki_key, markdown FROM memory_wiki WHERE wiki_key = ?`).get(diaryKey);
      if (existingDiary && String(existingDiary.markdown || '').includes('<!-- llm-diary -->')) {
        continue;
      }
      const evs = db.prepare(`
        SELECT nickname, user_id, text FROM raw_events
        WHERE scope = ? AND created_at >= ? AND is_self = 0
        ORDER BY created_at DESC LIMIT 80
      `).all(sc, dayWindowStart);
      const speakers = [...new Set(evs.map((e) => sanitizeDisplayName(e.nickname, 24) || e.user_id).filter(Boolean))].slice(0, 8);
      const hotTags = extractInterestTagsFromTexts(evs.map((e) => e.text), 6);
      const isPriv = /^(?:(?:qq|wechat):)?private:/i.test(sc);
      const dayFacts = db.prepare(`
        SELECT category, content FROM memory_facts
        WHERE scope = ? AND archived = 0 AND updated_at >= ?
          AND (${isPriv ? '1 = 1' : "COALESCE(visibility, 'public') <> 'dm'"})
        ORDER BY importance DESC, updated_at DESC LIMIT 8
      `).all(sc, dayWindowStart);
      const md = [
        `# ${todayStr} · ${isPriv ? '私聊日记' : '群聊日常纪要'} (${sc})`,
        '',
        `- **活跃发言**: ${evs.length} 条（${speakers.length ? `主要参与：${speakers.join('、')}` : '日常互动'}）`,
        hotTags.length ? `- **高频话题词**: ${hotTags.join(' / ')}` : '',
        '',
      ].filter(Boolean);
      if (dayFacts.length > 0) {
        md.push('## 当日沉淀事实');
        for (const df of dayFacts) md.push(`- [${df.category || '记录'}] ${df.content}`);
        md.push('');
      }
      if (upsertWikiPageRow({
        wikiKey: diaryKey,
        kind: 'diary',
        scope: sc,
        title: `${todayStr} · ${isPriv ? '私聊日记' : '群聊纪要'} (${sc})`,
        markdown: md.join('\n'),
        factCount: dayFacts.length,
        nowMs,
      })) {
        updated += 1;
      }
    }
    return updated;
  }

  function enqueueDlq({
    taskType = 'sleep_scope_llm',
    scope = '',
    groupId = '',
    userId = '',
    payload = {},
    errorMessage = '',
    nowMs = Date.now(),
  } = {}) {
    if (closed) return { ok: false };
    try {
      const res = db.prepare(`
        INSERT INTO memory_dlq(task_type, scope, group_id, user_id, payload_json, error_message, retry_count, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?)
      `).run(
        String(taskType || 'sleep_scope_llm').slice(0, 48),
        String(scope || '').slice(0, 96),
        String(groupId || '').slice(0, 64),
        String(userId || '').slice(0, 64),
        JSON.stringify(payload ?? {}),
        String(errorMessage || 'unknown error').slice(0, 500),
        nowMs,
        nowMs,
      );
      return { ok: true, id: Number(res.lastInsertRowid) };
    } catch (err) {
      log(`[memory-sqlite] 写入 DLQ 死信队列失败: ${err?.message ?? err}`);
      return { ok: false };
    }
  }

  function listDlq({ status = 'pending', limit = 50 } = {}) {
    if (closed) return [];
    const cap = Math.min(200, Math.max(1, Math.round(Number(limit) || 50)));
    const cleanSt = String(status || '').trim();
    const rows = (!cleanSt || cleanSt === 'all')
      ? db.prepare(`SELECT * FROM memory_dlq ORDER BY id DESC LIMIT ?`).all(cap)
      : db.prepare(`SELECT * FROM memory_dlq WHERE status = ? ORDER BY id DESC LIMIT ?`).all(cleanSt, cap);
    return rows.map((r) => {
      let payload = {};
      try { payload = JSON.parse(r.payload_json || '{}'); } catch {}
      return {
        id: Number(r.id),
        taskType: r.task_type,
        scope: r.scope,
        groupId: r.group_id,
        userId: r.user_id,
        errorMessage: r.error_message,
        retryCount: Number(r.retry_count) || 0,
        status: r.status,
        createdAt: Number(r.created_at) || 0,
        updatedAt: Number(r.updated_at) || 0,
        payload,
      };
    });
  }

  function getDlqStats() {
    if (closed) return { pending: 0, replayed: 0, discarded: 0, wikiPages: 0 };
    const rows = db.prepare(`SELECT status, COUNT(*) AS cnt FROM memory_dlq GROUP BY status`).all();
    const out = { pending: 0, replayed: 0, discarded: 0, wikiPages: 0 };
    for (const r of rows) out[r.status] = Number(r.cnt) || 0;
    const wk = db.prepare(`SELECT COUNT(*) AS cnt FROM memory_wiki`).get();
    out.wikiPages = Number(wk?.cnt) || 0;
    return out;
  }

  function discardDlqItem(id, nowMs = Date.now()) {
    if (closed) return false;
    const res = db.prepare(`UPDATE memory_dlq SET status = 'discarded', updated_at = ? WHERE id = ?`).run(nowMs, Number(id));
    return (Number(res.changes) || 0) > 0;
  }

  async function replayDlqItem(id, { llmConsolidate = null, llmMemberConsolidate = null, nowMs = Date.now() } = {}) {
    if (closed) return { ok: false, error: 'closed' };
    const row = db.prepare(`SELECT * FROM memory_dlq WHERE id = ?`).get(Number(id));
    if (!row) return { ok: false, error: 'dlq_item_not_found' };
    let payload = {};
    try { payload = JSON.parse(row.payload_json || '{}'); } catch {}

    try {
      let factsAdded = 0;
      if (row.task_type === 'sleep_scope_llm') {
        if (typeof llmConsolidate !== 'function') throw new Error('llmConsolidate 未配置');
        const sc = row.scope || payload.scope || '';
        const fw = filterEventsWithAntiFeedbackFirewall(payload.events || []);
        const out = await llmConsolidate({ scope: sc, events: fw.events });
        const privM = /^(?:(?:qq|wechat):)?private:(\d+)/i.exec(sc);
        const isPriv = Boolean(privM);
        const ownerUid = privM ? privM[1] : '';
        for (const f of (Array.isArray(out?.facts) ? out.facts : [])) {
          const gCheck = groundSleepFact(f?.content, fw.events);
          if (!gCheck.ok) {
            writeAudit('ground_reject', 'fact', sc, '', `${gCheck.reason}: ${String(f?.content || '').slice(0, 72)}`, nowMs);
            continue;
          }
          const added = addFact({
            scope: sc,
            kind: 'llm_sleep',
            source: 'sleep_llm',
            category: f.category || '其他',
            factKey: f.factKey || '',
            ownerUid: f.ownerUid || ownerUid,
            visibility: isPriv ? 'dm' : 'public',
            content: f.content,
            hooks: f.hooks,
            quote: gCheck.quote,
            importance: f.importance || 3,
            nowMs,
          });
          if (added.ok && !added.merged) factsAdded += 1;
        }
        if (!isPriv && out?.summary) saveGroupMemory({ scope: sc, summary: out.summary, nowMs });
        if (payload.maxEventId > 0) {
          setWatermark(sc, { lastEventId: payload.maxEventId, lastEventTs: payload.maxEventTs || nowMs, nowMs });
        }
      } else if (row.task_type === 'member_consolidate_llm') {
        const fn = llmMemberConsolidate || llmConsolidate;
        if (typeof fn !== 'function') throw new Error('llmMemberConsolidate 未配置');
        const cr = await consolidateMemberAsync({
          groupId: row.group_id || payload.groupId,
          userId: row.user_id || payload.userId,
          nowMs,
          llmConsolidate: fn,
          recordDlqOnError: false,
        });
        if (cr?.llmFallbackReason) throw new Error(cr.llmFallbackReason);
        factsAdded = Number(cr?.factsAdded) || 0;
      } else {
        throw new Error(`未知 DLQ 任务类型: ${row.task_type}`);
      }

      db.prepare(`
        UPDATE memory_dlq SET status = 'replayed', retry_count = retry_count + 1, error_message = '', updated_at = ?
        WHERE id = ?
      `).run(nowMs, Number(id));
      return { ok: true, id: Number(id), factsAdded };
    } catch (err) {
      const msg = String(err?.message ?? err).slice(0, 500);
      db.prepare(`
        UPDATE memory_dlq SET retry_count = retry_count + 1, error_message = ?, updated_at = ?
        WHERE id = ?
      `).run(msg, nowMs, Number(id));
      return { ok: false, id: Number(id), error: msg };
    }
  }

  async function replayAllPendingDlq({ llmConsolidate = null, llmMemberConsolidate = null, limit = 20, nowMs = Date.now() } = {}) {
    const items = listDlq({ status: 'pending', limit });
    let replayed = 0;
    let failed = 0;
    const results = [];
    for (const item of items) {
      const r = await replayDlqItem(item.id, { llmConsolidate, llmMemberConsolidate, nowMs });
      results.push(r);
      if (r.ok) replayed += 1;
      else failed += 1;
    }
    return { ok: true, total: items.length, replayed, failed, results };
  }

  function getWikiPage(wikiKey) {
    if (closed) return null;
    const row = db.prepare(`SELECT * FROM memory_wiki WHERE wiki_key = ?`).get(String(wikiKey || '').trim());
    if (!row) return null;
    return {
      wikiKey: row.wiki_key,
      kind: row.kind,
      scope: row.scope,
      title: row.title,
      markdown: row.markdown,
      factCount: Number(row.fact_count) || 0,
      version: Number(row.version) || 1,
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  function listWikiPages({ scope = '', kind = '', query = '', includeGroupMembers = true, includeDm = undefined, limit = 50 } = {}) {
    if (closed) return [];
    const cap = Math.min(200, Math.max(1, Math.round(Number(limit) || 50)));
    const cleanScope = String(scope || '').trim();
    const cleanKind = String(kind || '').trim();
    const cleanQuery = String(query || '').trim();
    const isPrivScope = /^(?:(?:qq|wechat):)?private:/i.test(cleanScope);
    const allowDm = includeDm !== undefined ? Boolean(includeDm || isPrivScope) : (!cleanScope || isPrivScope);

    const clauses = [];
    const params = [];
    if (cleanScope) {
      const compatScopes = expandQqCompatibleScopes(cleanScope);
      const scopeHolders = compatScopes.map(() => '?').join(', ');
      const gm = /^(?:(qq|wechat):)?group:(\d+)$/i.exec(cleanScope);
      if (gm && includeGroupMembers !== false) {
        const isWc = (gm[1] || '').toLowerCase() === 'wechat';
        const memberPrefix = isWc ? `member:wechat:${gm[2]}:%` : `member:${gm[2]}:%`;
        clauses.push(`(scope IN (${scopeHolders}) OR wiki_key LIKE ?)`);
        params.push(...compatScopes, memberPrefix);
      } else {
        clauses.push(`scope IN (${scopeHolders})`);
        params.push(...compatScopes);
      }
    }
    if (cleanKind) {
      clauses.push('kind = ?');
      params.push(cleanKind);
    }
    if (!allowDm) {
      clauses.push("scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND wiki_key NOT LIKE 'member:private:%' AND wiki_key NOT LIKE 'member:wechat:private:%'");
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const fetchCap = cleanQuery ? Math.max(cap * 3, 120) : cap;
    const rows = db.prepare(`SELECT * FROM memory_wiki ${whereSql} ORDER BY updated_at DESC LIMIT ?`).all(...params, fetchCap);

    const mapped = rows.map((row) => ({
      wikiKey: row.wiki_key,
      kind: row.kind,
      scope: row.scope,
      title: row.title,
      markdown: row.markdown,
      factCount: Number(row.fact_count) || 0,
      version: Number(row.version) || 1,
      updatedAt: Number(row.updated_at) || 0,
    }));

    if (!cleanQuery || !mapped.length) {
      return mapped.slice(0, cap);
    }

    const qLow = cleanQuery.toLowerCase();
    const substrHits = [];
    const substrSet = new Set();
    for (const item of mapped) {
      if (`${item.title} ${item.wikiKey} ${item.markdown}`.toLowerCase().includes(qLow)) {
        substrHits.push(item);
        substrSet.add(item.wikiKey);
      }
    }
    const bm25Pool = mapped.filter((item) => !substrSet.has(item.wikiKey));
    const bm25Hits = rankByBm25(bm25Pool, cleanQuery, {
      getText: (it) => `${it.title} ${it.markdown}`,
      minScore: 0.08,
    }).map((r) => r.item);

    return [...substrHits, ...bm25Hits].slice(0, cap);
  }

  function rebuildWikiPages({ nowMs = Date.now(), maxPages = 60 } = {}) {
    if (closed) return 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      const n = synthesizeWikiPagesInTx(nowMs, maxPages);
      db.exec('COMMIT');
      return n;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function getWatermark(scope = '') {
    if (closed) return null;
    const sc = String(scope || '').trim();
    if (!sc) return null;
    const compat = expandQqCompatibleScopes(sc);
    const holders = compat.map(() => '?').join(', ');
    const row = db.prepare(`
      SELECT * FROM memory_watermarks WHERE scope IN (${holders})
      ORDER BY last_event_id DESC LIMIT 1
    `).get(...compat);
    if (!row) return null;
    return {
      scope: row.scope,
      lastEventId: Number(row.last_event_id) || 0,
      lastEventTs: Number(row.last_event_ts) || 0,
      processedBatches: Number(row.processed_batches) || 0,
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  function setWatermark(scope = '', { lastEventId = 0, lastEventTs = 0, incrementBatch = true, nowMs = Date.now() } = {}) {
    if (closed) return false;
    const sc = String(scope || '').trim();
    const evId = Math.max(0, Math.round(Number(lastEventId) || 0));
    if (!sc || evId <= 0) return false;
    const evTs = Math.max(0, Math.round(Number(lastEventTs) || 0));
    const inc = incrementBatch ? 1 : 0;
    db.prepare(`
      INSERT INTO memory_watermarks(scope, last_event_id, last_event_ts, processed_batches, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET
        last_event_id = MAX(memory_watermarks.last_event_id, excluded.last_event_id),
        last_event_ts = MAX(memory_watermarks.last_event_ts, excluded.last_event_ts),
        processed_batches = memory_watermarks.processed_batches + ?,
        updated_at = excluded.updated_at
    `).run(sc, evId, evTs, inc, nowMs, inc);
    return true;
  }

  function listWatermarks({ limit = 50 } = {}) {
    if (closed) return [];
    const cap = Math.min(200, Math.max(1, Math.round(Number(limit) || 50)));
    const rows = db.prepare(`SELECT * FROM memory_watermarks ORDER BY updated_at DESC LIMIT ?`).all(cap);
    return rows.map((r) => {
      const compat = expandQqCompatibleScopes(r.scope);
      const pendingEvents = Number(db.prepare(`
        SELECT COUNT(*) AS c FROM raw_events
        WHERE scope IN (${compat.map(() => '?').join(', ')}) AND id > ? AND is_self = 0
      `).get(...compat, r.last_event_id)?.c) || 0;
      return {
        scope: r.scope,
        lastEventId: Number(r.last_event_id) || 0,
        lastEventTs: Number(r.last_event_ts) || 0,
        processedBatches: Number(r.processed_batches) || 0,
        pendingEvents,
        updatedAt: Number(r.updated_at) || 0,
      };
    });
  }

  /**
   * 夜间 4 阶段记忆巩固引擎（4-Phase Sleep Consolidation）：
   * - 阶段 1 (Deduplicate)：高相似度与同键重复碎片合并累加命中；
   * - 阶段 2 (Decay & Prune)：长周期未触达碎片权重温和衰减 + 30天低权重噪音清理 + L0 裁剪；
   * - 阶段 3 (Conflict Resolve)：对新旧跨度明显、置信权重占优的挂起冲突自动新替旧消解；
   * - 阶段 4 (Wiki Synthesis)：自动汇总沉淀结构化群组/人物/每日纪要 Markdown Wiki 知识页。
   */
  function runSleepConsolidation({ nowMs = Date.now(), maxRawEvents = 8000 } = {}) {
    if (closed) {
      return {
        mergedFacts: 0, prunedFacts: 0, decayedFacts: 0, habitsRolledUp: 0, resolvedConflicts: 0,
        updatedProfiles: 0, wikiPagesUpdated: 0, trimmedEvents: 0,
      };
    }
    episodes.consolidate(nowMs);
    let mergedFacts = 0;
    let prunedFacts = 0;
    let decayedFacts = 0;
    let habitsRolledUp = 0;
    let resolvedConflicts = 0;
    let updatedProfiles = 0;
    let wikiPagesUpdated = 0;
    let trimmedEvents = 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      // 阶段 1：合并同一 scope + visibility 下高相似度重复事实
      const scopes = db.prepare(`SELECT DISTINCT scope FROM memory_facts WHERE archived = 0`).all().map((r) => r.scope);
      for (const sc of scopes) {
        const rows = db.prepare(`
          SELECT * FROM memory_facts WHERE scope = ? AND archived = 0
          ORDER BY importance DESC, hits DESC, updated_at DESC
        `).all(sc);
        const kept = [];
        for (const r of rows) {
          if (Number(r.no_inject) === 1) {
            kept.push(r);
            continue;
          }
          const dup = kept.find(
            (k) => (k.visibility || 'public') === (r.visibility || 'public')
              && String(k.owner_uid || '').trim() === String(r.owner_uid || '').trim()
              && jaccardBigram(k.content, r.content) >= 0.78,
          );
          if (dup) {
            db.prepare(`
              UPDATE memory_facts
              SET hits = hits + ?,
                  intrinsic_weight = MAX(COALESCE(intrinsic_weight, 0), importance, COALESCE(?, 0)),
                  first_era = MAX(COALESCE(first_era, 0), ?),
                  created_at = CASE WHEN created_at > 0 AND ? > 0 THEN MIN(created_at, ?) ELSE MAX(created_at, ?) END,
                  updated_at = MAX(updated_at, ?)
              WHERE id = ?
            `).run(r.hits, Number(r.intrinsic_weight) || Number(r.importance) || 0, Number(r.first_era) || 0, r.created_at, r.created_at, r.created_at, r.updated_at, dup.id);
            db.prepare(`DELETE FROM memory_facts WHERE id = ?`).run(r.id);
            try { db.prepare(`DELETE FROM memory_embeddings WHERE fact_id = ?`).run(r.id); } catch {}
            mergedFacts += 1;
          } else {
            kept.push(r);
          }
        }
      }

      // 阶段 1.5（v20 episodic -> habit 归纳）：超过 7 天且 >=3 条同主题零散近期经历自动压缩为 1 条长期习惯，源经历软归档并标记 rolled_into
      const episodicCutoff = nowMs - 7 * 24 * 60 * 60 * 1000;
      const oldEpisodics = db.prepare(`
        SELECT * FROM memory_facts
        WHERE archived = 0 AND kind = 'episodic' AND COALESCE(rolled_into, 0) = 0
          AND importance <= 3 AND COALESCE(no_inject, 0) = 0 AND created_at <= ?
        ORDER BY created_at ASC
        LIMIT 200
      `).all(episodicCutoff);
      if (oldEpisodics.length >= 3) {
        const buckets = new Map();
        for (const ep of oldEpisodics) {
          const bKey = `${ep.scope}|${ep.visibility || 'public'}|${ep.owner_uid || ''}`;
          if (!buckets.has(bKey)) buckets.set(bKey, []);
          buckets.get(bKey).push(ep);
        }
        for (const [, epRows] of buckets.entries()) {
          if (epRows.length < 3) continue;
          const tokenToRows = new Map();
          for (const ep of epRows) {
            const toks = [...new Set(tokenizeMultilingual(ep.content).filter((t) => isCleanTagToken(t) && t.length >= 2))];
            for (const tk of toks) {
              if (!tokenToRows.has(tk)) tokenToRows.set(tk, []);
              tokenToRows.get(tk).push(ep);
            }
          }
          const sortedThemes = [...tokenToRows.entries()]
            .filter(([, list]) => list.length >= 3)
            .sort((a, b) => b[1].length - a[1].length || b[0].length - a[0].length);
          const consumedIds = new Set();
          for (const [themeTok, list] of sortedThemes) {
            const avail = list.filter((x) => !consumedIds.has(x.id));
            if (avail.length < 3) continue;
            const sampleSnips = avail.slice(-2).map((x) => x.content.slice(0, 26)).join('；');
            const base = avail[avail.length - 1];
            const habitContent = `长期习惯：多次出现与「${themeTok}」相关的日常（例如：${sampleSnips}）`.slice(0, 180);
            const habitHooks = buildFactHooks(habitContent);
            const habitValence = inferFactValence(habitContent);
            const insHabit = stmtInsertFact.run(
              base.scope, 'habit', '生活', '', '', base.owner_uid || '', base.visibility || 'public', 0,
              avail.some((x) => Number(x.first_era) === 1) ? 1 : 0,
              habitContent, habitHooks, '', 3, 4, habitValence, nowMs, nowMs,
            );
            const habitId = Number(insHabit.lastInsertRowid);
            upsertMemoryFactSegFts(habitId, habitContent, '', habitHooks);
            const stmtRoll = db.prepare('UPDATE memory_facts SET archived = 1, rolled_into = ?, updated_at = ? WHERE id = ?');
            for (const srcRow of avail) {
              stmtRoll.run(habitId, nowMs, srcRow.id);
              consumedIds.add(srcRow.id);
            }
            habitsRolledUp += 1;
          }
        }
      }

      // 阶段 2：初遇 30 天主人记忆保护对齐 + 双权重解耦时间衰减（保留 intrinsic_weight 供回想解冻）+ 30 天低价值噪音清理
      syncOwnerFirstEraFactsInTx();
      const decayCutoff = nowMs - 21 * 24 * 60 * 60 * 1000;
      const decRes = db.prepare(`
        UPDATE memory_facts
        SET intrinsic_weight = CASE WHEN COALESCE(intrinsic_weight, 0) > 0 THEN intrinsic_weight ELSE importance END,
            importance = importance - 1
        WHERE importance BETWEEN 3 AND 4 AND hits <= 1 AND updated_at < ?
          AND archived = 0 AND COALESCE(no_inject, 0) = 0 AND COALESCE(first_era, 0) = 0
      `).run(decayCutoff);
      decayedFacts += Number(decRes.changes) || 0;

      const staleCutoff = nowMs - 30 * 24 * 60 * 60 * 1000;
      const delRes = db.prepare(`
        DELETE FROM memory_facts
        WHERE importance <= 2 AND COALESCE(intrinsic_weight, 0) < 4 AND hits <= 1 AND updated_at < ?
          AND archived = 0 AND COALESCE(no_inject, 0) = 0 AND COALESCE(first_era, 0) = 0
      `).run(staleCutoff);
      prunedFacts += Number(delRes.changes) || 0;

      try {
        db.prepare(`DELETE FROM memory_conflicts WHERE left_fact_id NOT IN (SELECT id FROM memory_facts) OR right_fact_id NOT IN (SELECT id FROM memory_facts)`).run();
      } catch {}

      // 阶段 3：陈旧挂起冲突自动消解（新事实比旧事实晚 >=7 天且重要性不低于旧事实，自动采纳新事实并记录 superseded_by）
      const pendingConflicts = db.prepare(`
        SELECT c.id, c.scope, c.left_fact_id, c.right_fact_id,
               l.importance AS l_imp, l.hits AS l_hits, l.updated_at AS l_ts,
               r.importance AS r_imp, r.hits AS r_hits, r.updated_at AS r_ts
        FROM memory_conflicts c
        JOIN memory_facts l ON l.id = c.left_fact_id
        JOIN memory_facts r ON r.id = c.right_fact_id
        WHERE c.status = 'pending' AND l.archived = 0 AND r.archived = 0
        LIMIT 50
      `).all();
      const MIN_SUPERSEDE_GAP_MS = 7 * 24 * 60 * 60 * 1000;
      for (const cf of pendingConflicts) {
        const rNewer = (Number(cf.r_ts) - Number(cf.l_ts)) >= MIN_SUPERSEDE_GAP_MS && Number(cf.r_imp) >= Number(cf.l_imp);
        const lNewer = (Number(cf.l_ts) - Number(cf.r_ts)) >= MIN_SUPERSEDE_GAP_MS && Number(cf.l_imp) >= Number(cf.r_imp);
        if (rNewer || lNewer) {
          const dropId = rNewer ? cf.left_fact_id : cf.right_fact_id;
          const keepId = rNewer ? cf.right_fact_id : cf.left_fact_id;
          const resLabel = rNewer ? 'auto_keep_right' : 'auto_keep_left';
          db.prepare(`UPDATE memory_facts SET archived = 1, superseded_by = ?, updated_at = ? WHERE id = ?`).run(keepId, nowMs, dropId);
          db.prepare(`UPDATE memory_conflicts SET status = ?, resolved_at = ? WHERE id = ?`).run(resLabel, nowMs, cf.id);
          hasSupersededFactsCache = true;
          resolvedConflicts += 1;
        }
      }

      // 根据 L0 最近非自身对话提炼群友高频兴趣标签补充到 L2 画像
      const activeMembers = db.prepare(`
        SELECT DISTINCT group_id, user_id FROM raw_events
        WHERE is_self = 0 AND group_id <> '' AND user_id <> ''
        ORDER BY created_at DESC LIMIT 80
      `).all();
      for (const pair of activeMembers) {
        const msgs = db.prepare(`
          SELECT text FROM raw_events WHERE group_id = ? AND user_id = ? AND is_self = 0
          ORDER BY created_at DESC LIMIT 60
        `).all(pair.group_id, pair.user_id).map((m) => m.text);
        const tags = extractInterestTagsFromTexts(msgs, 5);
        const cur = db.prepare(`SELECT nickname, tags_json, aliases_json FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(pair.group_id, pair.user_id);
        if (cur) {
          const cleanOld = safeParseJsonArray(cur.tags_json, 8).filter((t) => isCleanTagToken(t));
          const mergedTags = [...new Set([...cleanOld, ...tags])].slice(0, 6);
          if (JSON.stringify(mergedTags) !== (cur.tags_json || '[]')) {
            db.prepare(`UPDATE member_profiles SET tags_json = ?, updated_at = ? WHERE group_id = ? AND user_id = ?`)
              .run(JSON.stringify(mergedTags), nowMs, pair.group_id, pair.user_id);
            updatedProfiles += 1;
          }
        }
      }

      // 阶段 4：自动汇总生成人物 / 群组 / 日记结构化 Markdown Wiki 知识页
      wikiPagesUpdated = synthesizeWikiPagesInTx(nowMs, 40);

      // 裁剪过旧的 L0 原始流，保留最近 maxRawEvents 条
      const cntRow = db.prepare(`SELECT COUNT(*) AS cnt FROM raw_events`).get();
      const total = Number(cntRow?.cnt) || 0;
      const keepLimit = Math.max(200, Number(maxRawEvents) || 3000);
      if (total > keepLimit) {
        const cutoffRow = db.prepare(`
          SELECT id FROM raw_events ORDER BY id DESC LIMIT 1 OFFSET ?
        `).get(keepLimit - 1);
        if (cutoffRow?.id) {
          const trimRes = db.prepare(`DELETE FROM raw_events WHERE id < ?`).run(cutoffRow.id);
          trimmedEvents += Number(trimRes.changes) || 0;
        }
      }

      db.prepare(`
        INSERT INTO sleep_runs(ran_at, merged_facts, pruned_facts, updated_profiles, trimmed_events)
        VALUES (?, ?, ?, ?, ?)
      `).run(nowMs, mergedFacts, prunedFacts, updatedProfiles, trimmedEvents);

      try {
        db.prepare(`DELETE FROM memory_embeddings WHERE fact_id NOT IN (SELECT id FROM memory_facts)`).run();
      } catch {}

      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }

    let wordGraphsUpdated = 0;
    try {
      const wgScopes = db.prepare(`
        SELECT scope, COUNT(*) AS cnt FROM raw_events
        WHERE is_self = 0 AND scope <> ''
        GROUP BY scope HAVING cnt >= 6
        ORDER BY MAX(created_at) DESC LIMIT 8
      `).all();
      for (const row of wgScopes) {
        rebuildWordGraphForScope(row.scope, { nowMs });
        wordGraphsUpdated += 1;
      }
    } catch {}

    log(`[memory-sqlite] 夜间 4 阶段 Sleep 整理完成: 合并=${mergedFacts}, 归纳习惯=${habitsRolledUp}, 衰减=${decayedFacts}, 清理=${prunedFacts}, 消解冲突=${resolvedConflicts}, 画像=${updatedProfiles}, Wiki=${wikiPagesUpdated}, 词图=${wordGraphsUpdated}, 裁剪L0=${trimmedEvents}`);
    return {
      ranAt: nowMs,
      mergedFacts,
      prunedFacts,
      decayedFacts,
      habitsRolledUp,
      resolvedConflicts,
      updatedProfiles,
      wikiPagesUpdated,
      wordGraphsUpdated,
      trimmedEvents,
    };
  }

  async function runSleepConsolidationAsync({
    nowMs = Date.now(),
    maxRawEvents = 8000,
    llmConsolidate = null,
    embedFn = null,
    embedModel = '',
    maxScopes = 4,
    batchSize = 45,
    maxBatchesPerScope = 2,
    offThreadSanitizeFn = null,
  } = {}) {
    const base = runSleepConsolidation({ nowMs, maxRawEvents });
    if (closed) {
      return {
        ...base,
        llmFactsAdded: 0,
        llmScopesProcessed: 0,
        watermarkBatchesAdvanced: 0,
        diariesUpdated: 0,
        embeddingsSynced: 0,
        dlqEnqueued: 0,
        firewallDropped: 0,
        groundingDropped: 0,
      };
    }

    let llmFactsAdded = 0;
    let llmScopesProcessed = 0;
    let watermarkBatchesAdvanced = 0;
    let diariesUpdated = 0;
    let dlqEnqueued = 0;
    let firewallDropped = 0;
    let groundingDropped = 0;

    if (typeof llmConsolidate === 'function') {
      const firstRunWindowMs = nowMs - 7 * 24 * 60 * 60 * 1000;
      const scopeCap = Math.min(10, Math.max(1, Math.round(Number(maxScopes) || 4)));
      const sliceLimit = Math.min(120, Math.max(15, Math.round(Number(batchSize) || 60)));
      const batchCap = Math.min(5, Math.max(1, Math.round(Number(maxBatchesPerScope) || 2)));

      const candidateScopes = db.prepare(`
        SELECT r.scope,
               COALESCE(w.last_event_id, 0) AS wm_id,
               COUNT(*) AS pending_cnt
        FROM raw_events r
        LEFT JOIN memory_watermarks w ON w.scope = r.scope
        WHERE r.is_self = 0
          AND r.id > COALESCE(w.last_event_id, 0)
          AND (COALESCE(w.last_event_id, 0) > 0 OR r.created_at >= ?)
          AND (
            r.scope LIKE 'group:%' OR r.scope LIKE 'private:%'
            OR r.scope LIKE 'qq:group:%' OR r.scope LIKE 'qq:private:%'
            OR r.scope LIKE 'wechat:group:%' OR r.scope LIKE 'wechat:private:%'
          )
        GROUP BY r.scope
        HAVING pending_cnt >= 4
        ORDER BY pending_cnt DESC
        LIMIT ?
      `).all(firstRunWindowMs, scopeCap);

      for (const row of candidateScopes) {
        const sc = String(row.scope || '').trim();
        if (!sc) continue;
        let cursorId = Math.max(Number(row.wm_id) || 0, getWatermark(sc)?.lastEventId || 0);
        if (cursorId <= 0) {
          const anchor = db.prepare(`
            SELECT id FROM raw_events
            WHERE scope = ? AND created_at >= ?
            ORDER BY id DESC LIMIT 1 OFFSET 239
          `).get(sc, firstRunWindowMs);
          if (anchor?.id) cursorId = Math.max(0, Number(anchor.id) - 1);
        }

        let scopeProcessed = false;
        for (let bIdx = 0; bIdx < batchCap; bIdx += 1) {
          const rawEvents = db.prepare(`
            SELECT id, user_id AS userId, nickname, text, is_self AS isSelf, created_at AS createdAt
            FROM raw_events
            WHERE scope = ? AND id > ? AND (? > 0 OR created_at >= ?)
            ORDER BY id ASC
            LIMIT ?
          `).all(sc, cursorId, cursorId, firstRunWindowMs, sliceLimit);

          if (!rawEvents.length) break;
          const nonSelfInSlice = rawEvents.filter((e) => !e.isSelf).length;
          // A long run of self messages must not permanently block later human messages.
          if (nonSelfInSlice < (bIdx === 0 ? 4 : 3) && rawEvents.length < sliceLimit) break;

          const maxEventId = Number(rawEvents[rawEvents.length - 1].id) || 0;
          const maxEventTs = Number(rawEvents[rawEvents.length - 1].createdAt) || nowMs;

          let events = [];
          if (typeof offThreadSanitizeFn === 'function') {
            try {
              const off = await offThreadSanitizeFn(rawEvents);
              events = Array.isArray(off?.events) ? off.events : [];
              firewallDropped += Number(off?.strippedSelfSpeculation) || 0;
            } catch {
              const fw = filterEventsWithAntiFeedbackFirewall(rawEvents);
              events = fw.events;
              firewallDropped += fw.droppedBotMessages;
            }
          } else {
            const fw = filterEventsWithAntiFeedbackFirewall(rawEvents);
            events = fw.events;
            firewallDropped += fw.droppedBotMessages;
          }
          if (!events.some((e) => !e.isSelf)) {
            setWatermark(sc, { lastEventId: maxEventId, lastEventTs: maxEventTs, nowMs });
            cursorId = maxEventId;
            continue;
          }

          try {
            const out = await llmConsolidate({ scope: sc, events });
            if (!scopeProcessed) {
              llmScopesProcessed += 1;
              scopeProcessed = true;
            }
            const privM = /^(?:(?:qq|wechat):)?private:(\d+)/i.exec(sc);
            const isPriv = Boolean(privM);
            const ownerUid = privM ? privM[1] : '';
            const batchFacts = [];
            for (const f of (Array.isArray(out?.facts) ? out.facts : [])) {
              const gCheck = groundSleepFact(f?.content, events);
              if (!gCheck.ok) {
                groundingDropped += 1;
                writeAudit('ground_reject', 'fact', sc, '', `${gCheck.reason}: ${String(f?.content || '').slice(0, 72)}`, nowMs);
                continue;
              }
              const added = addFact({
                scope: sc,
                kind: 'llm_sleep',
                source: 'sleep_llm',
                category: f.category || '其他',
                factKey: f.factKey || '',
                ownerUid: f.ownerUid || ownerUid,
                visibility: isPriv ? 'dm' : 'public',
                content: f.content,
                hooks: f.hooks,
                quote: gCheck.quote,
                importance: f.importance || 3,
                nowMs,
              });
              if (added.ok && !added.merged) llmFactsAdded += 1;
              if (added.ok && f.content) batchFacts.push(f);
            }
            if (!isPriv && out?.summary) {
              saveGroupMemory({ scope: sc, summary: out.summary, nowMs });
            }

            if (out?.summary || batchFacts.length > 0) {
              const diaryDate = getAffectionBeijingDate(maxEventTs || nowMs);
              const diaryKey = `diary:${sc}:${diaryDate}`;
              const prevDiary = getWikiPage(diaryKey);
              const sectionLines = [
                `<!-- llm-diary -->`,
                `# ${diaryDate} · ${isPriv ? '私聊日记' : '群聊纪要'} (${sc})`,
                '',
                out?.summary ? `## 阶段对话纪要\n${String(out.summary).trim()}\n` : '',
                batchFacts.length
                  ? `## 新提炼事实\n${batchFacts.map((bf) => `- [${bf.category || '记录'}${bf.factKey ? ` · ${bf.factKey}` : ''}] ${bf.content}`).join('\n')}\n`
                  : '',
              ].filter(Boolean);
              const mergedMd = (prevDiary && prevDiary.markdown && prevDiary.markdown.includes('<!-- llm-diary -->'))
                ? `${prevDiary.markdown.trim()}\n\n### 增量批次 (#${maxEventId})\n${out?.summary ? `${String(out.summary).trim()}\n` : ''}${batchFacts.map((bf) => `- ${bf.content}`).join('\n')}`.slice(0, 4000)
                : sectionLines.join('\n');
              if (upsertWikiPageRow({
                wikiKey: diaryKey,
                kind: 'diary',
                scope: sc,
                title: `${diaryDate} · ${isPriv ? '私聊日记' : '群聊纪要'} (${sc})`,
                markdown: mergedMd,
                factCount: (prevDiary?.factCount || 0) + batchFacts.length,
                nowMs,
              })) {
                diariesUpdated += 1;
              }
            }

            setWatermark(sc, { lastEventId: maxEventId, lastEventTs: maxEventTs, nowMs });
            watermarkBatchesAdvanced += 1;
            cursorId = maxEventId;
          } catch (err) {
            const errMsg = err?.message ?? String(err);
            const dlqRes = enqueueDlq({
              taskType: 'sleep_scope_llm',
              scope: sc,
              payload: { scope: sc, events, maxEventId, maxEventTs },
              errorMessage: errMsg,
              nowMs,
            });
            if (dlqRes.ok) dlqEnqueued += 1;
            log(`[memory-sqlite] Sleep LLM 归纳会话 ${sc} 失败，水位保持在 #${cursorId}，已转入 DLQ (#${dlqRes.id ?? '?'}): ${errMsg}`);
            break;
          }
        }
      }
      if (llmFactsAdded > 0 || diariesUpdated > 0) {
        try { rebuildWikiPages({ nowMs, maxPages: 30 }); } catch {}
      }
    }

    let embeddingsSynced = 0;
    if (typeof embedFn === 'function') {
      const syncRes = await syncMissingEmbeddings({ embedFn, modelName: embedModel, limit: 60 });
      embeddingsSynced = syncRes.embedded || 0;
    }

    return {
      ...base,
      llmFactsAdded,
      llmScopesProcessed,
      watermarkBatchesAdvanced,
      diariesUpdated,
      embeddingsSynced,
      dlqEnqueued,
      firewallDropped,
      groundingDropped,
    };
  }

  function upsertRelation({
    scope = '',
    ownerUid = '',
    targetUid = '',
    targetName = '',
    relation = '',
    note = '',
    nowMs = Date.now(),
  } = {}) {
    if (closed) return { ok: false };
    const cleanOwner = String(ownerUid || '').trim().slice(0, 48);
    const cleanRel = String(relation || '').trim().slice(0, 40);
    const cleanTargetName = String(targetName || '').trim().slice(0, 40);
    const cleanTargetUid = String(targetUid || '').trim().slice(0, 48);
    if (!cleanOwner || !cleanRel || (!cleanTargetName && !cleanTargetUid)) return { ok: false };
    const sc = String(scope || '').trim().slice(0, 64);
    const cleanNote = String(note || '').trim().slice(0, 160);
    const existing = cleanTargetUid
      ? db.prepare(`SELECT id FROM member_relations WHERE scope = ? AND owner_uid = ? AND target_uid = ? LIMIT 1`).get(sc, cleanOwner, cleanTargetUid)
      : db.prepare(`SELECT id FROM member_relations WHERE scope = ? AND owner_uid = ? AND target_uid = '' AND target_name = ? LIMIT 1`).get(sc, cleanOwner, cleanTargetName);
    if (existing?.id) {
      db.prepare(`
        UPDATE member_relations
        SET target_name = CASE WHEN ? <> '' THEN ? ELSE target_name END,
            relation = ?,
            note = CASE WHEN ? <> '' THEN ? ELSE note END,
            updated_at = ?
        WHERE id = ?
      `).run(cleanTargetName, cleanTargetName, cleanRel, cleanNote, cleanNote, nowMs, existing.id);
      writeAudit('update', 'relation', sc, cleanOwner, `${cleanRel} -> ${cleanTargetName || cleanTargetUid}`, nowMs);
      return { ok: true, id: Number(existing.id), updated: true };
    }
    const res = db.prepare(`
      INSERT INTO member_relations(scope, owner_uid, target_uid, target_name, relation, note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(sc, cleanOwner, cleanTargetUid, cleanTargetName, cleanRel, cleanNote, nowMs, nowMs);
    writeAudit('add', 'relation', sc, cleanOwner, `${cleanRel} -> ${cleanTargetName || cleanTargetUid}`, nowMs);
    return { ok: true, id: Number(res.lastInsertRowid) };
  }

  function deleteRelation(id) {
    if (closed) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const res = db.prepare(`DELETE FROM member_relations WHERE id = ?`).run(numId);
    if (res.changes > 0) writeAudit('delete', 'relation', '', String(numId), '移除人物关系边');
    return res.changes > 0;
  }

  function getGroupMemory(scope = 'global') {
    if (closed) return { scope, summary: '', updatedAt: 0 };
    const sc = String(scope || 'global').trim() || 'global';
    const compatScopes = expandQqCompatibleScopes(sc);
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');
    const row = db.prepare(`
      SELECT scope, summary, updated_at FROM group_memories
      WHERE scope IN (${scopePlaceholders})
      ORDER BY (CASE WHEN summary <> '' THEN 0 ELSE 1 END), updated_at DESC
      LIMIT 1
    `).get(...compatScopes);
    return row ? { scope: sc, summary: row.summary || '', updatedAt: row.updated_at || 0 } : { scope: sc, summary: '', updatedAt: 0 };
  }

  function saveGroupMemory({ scope = 'global', summary = '', nowMs = Date.now() } = {}) {
    if (closed) return false;
    const sc = String(scope || 'global').trim() || 'global';
    const clean = String(summary || '').trim().slice(0, 400);
    db.prepare(`
      INSERT INTO group_memories(scope, summary, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET summary = excluded.summary, updated_at = excluded.updated_at
    `).run(sc, clean, nowMs);
    writeAudit('update', 'group', sc, sc, `更新群画像摘要（${clean.length} 字）`, nowMs);
    return true;
  }

  function getGroupDetail(scope = 'global') {
    if (closed) return { ok: false };
    const sc = String(scope || 'global').trim() || 'global';
    const compatScopes = expandQqCompatibleScopes(sc);
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');
    const meta = getGroupMemory(sc);
    const facts = db.prepare(`
      SELECT * FROM memory_facts WHERE scope IN (${scopePlaceholders}) AND archived = 0 AND COALESCE(visibility, 'public') <> 'dm'
      ORDER BY importance DESC, updated_at DESC LIMIT 120
    `).all(...compatScopes);
    const archivedFacts = db.prepare(`
      SELECT * FROM memory_facts WHERE scope IN (${scopePlaceholders}) AND archived = 1
      ORDER BY updated_at DESC LIMIT 80
    `).all(...compatScopes);
    return {
      ok: true,
      scope: sc,
      summary: meta.summary,
      updatedAt: meta.updatedAt,
      facts,
      archivedFacts,
    };
  }

  function getMemberAffinity(groupId, userId) {
    if (closed) return 20;
    const row = prepareRecallStmt('SELECT affinity FROM member_profiles WHERE group_id=? AND user_id=?')
      .get(normalizeProfileGroupId(groupId), String(userId));
    return row ? roundAffectionScore(row.affinity) : 20;
  }

  function getMemberDetail({ groupId = '', userId = '' } = {}) {
    if (closed) return { ok: false };
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    if (!gid || !uid) return { ok: false };
    const isWc = isWechatGroupId(gid);
    const wcFlag = isWc ? 1 : 0;
    const isPriv = isPrivateProfileGroupId(gid);
    const privGid = isWc ? 'wechat:private' : 'private';
    const scopeKey = formatProfileScope(gid, uid);
    const { members: clusterMembers, link: idLink } = getIdentityCluster(uid, isWc);
    const linkedIdentity = idLink
      ? {
          id: idLink.id,
          label: idLink.label || '',
          isOwner: Boolean(idLink.isOwner),
          qq: idLink.qq,
          wechat: idLink.wechat,
          peerUid: isWc ? idLink.qq : idLink.wechat,
          peerPlatform: isWc ? 'qq' : 'wechat',
        }
      : null;
    const profRow = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(gid, uid);
    const privRow = !isPriv
      ? db.prepare(`SELECT dm_nickname, dm_relation, dm_summary FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(privGid, uid)
      : null;
    const profile = profRow
      ? {
          groupId: profRow.group_id,
          userId: profRow.user_id,
          nickname: sanitizeDisplayName(profRow.nickname, 40),
          summary: profRow.summary,
          tags: safeParseJsonArray(profRow.tags_json, 8),
          aliases: safeParseJsonArray(profRow.aliases_json, 8),
          relation: profRow.relation || '',
          dmNickname: sanitizeDisplayName(privRow?.dm_nickname || profRow.dm_nickname, 40),
          dmRelation: privRow?.dm_relation || profRow.dm_relation || '',
          dmSummary: privRow?.dm_summary || profRow.dm_summary || '',
          jokes: safeParseJsonArray(profRow.jokes_json, 12),
          msgCount: profRow.msg_count,
          interactionCount: profRow.interaction_count,
          affinity: roundAffectionScore(profRow.affinity),
          trust: roundDimensionScore(profRow.trust),
          intimacy: roundDimensionScore(profRow.intimacy),
          affinityLocked: Boolean(profRow.affinity_locked),
          affinityNote: profRow.affinity_note || '',
          affinityUpdatedAt: Number(profRow.affinity_updated_at) || 0,
          affinityStage: resolveAffectionStage(profRow.affinity),
          compositeProfile: resolveCompositeRelationshipProfile({
            affinity: profRow.affinity,
            trust: profRow.trust,
            intimacy: profRow.intimacy,
          }),
          streakDays: Number(profRow.streak_days) || 0,
          activeImprint: resolveActiveEmotionImprint(profRow.emotion_imprint_json),
          milestones: safeParseJsonArray(profRow.milestones_json, 12),
          isOwnerMerged: isMergedOwner(profRow.user_id, isWc),
          isAffectionMerged: isMergedUser(profRow.user_id, isWc),
          linkedIdentity,
          lastSeenAt: profRow.last_seen_at,
          updatedAt: profRow.updated_at,
        }
      : null;

    const dmScope = isWc ? `wechat:private:${uid}` : `private:${uid}`;
    const dmScopes = [...new Set([
      ...(isWc ? [dmScope] : [dmScope, `qq:private:${uid}`]),
      ...(linkedIdentity
        ? (isWc ? [`private:${linkedIdentity.peerUid}`, `qq:private:${linkedIdentity.peerUid}`] : [`wechat:private:${linkedIdentity.peerUid}`])
        : []),
      ...(linkedIdentity?.isOwner ? ['desktop:pet'] : []),
    ])];
    const dmPlaceholders = dmScopes.map(() => '?').join(', ');
    const factOwnerWhere = buildClusterWhereSql(clusterMembers, 'owner_uid', 'scope');

    const publicFacts = db.prepare(`
      SELECT * FROM memory_facts
      WHERE archived = 0 AND COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND LOWER(scope) <> 'desktop:pet'
        AND ${factOwnerWhere.sql}
      ORDER BY CASE WHEN scope = ? THEN 0 ELSE 1 END, importance DESC, updated_at DESC
      LIMIT 80
    `).all(...factOwnerWhere.args, scopeKey);

    const dmFacts = db.prepare(`
      SELECT * FROM memory_facts
      WHERE archived = 0
        AND (
          scope IN (${dmPlaceholders})
          OR (visibility = 'dm' AND ${factOwnerWhere.sql})
        )
      ORDER BY importance DESC, updated_at DESC
      LIMIT 80
    `).all(...dmScopes, ...factOwnerWhere.args);

    const archivedFacts = db.prepare(`
      SELECT * FROM memory_facts
      WHERE archived = 1
        AND (${factOwnerWhere.sql} OR (scope IN (${dmPlaceholders}) AND COALESCE(owner_uid, '') = ''))
      ORDER BY updated_at DESC LIMIT 60
    `).all(...factOwnerWhere.args, ...dmScopes);

    const relOwnerWhere = buildClusterWhereSql(clusterMembers, 'owner_uid', 'scope');
    const relations = isPriv
      ? db.prepare(`
          SELECT * FROM member_relations
          WHERE ${relOwnerWhere.sql}
          ORDER BY updated_at DESC, id DESC LIMIT 40
        `).all(...relOwnerWhere.args)
      : db.prepare(`
          SELECT * FROM member_relations
          WHERE owner_uid = ? AND (scope = ? OR scope = 'global' OR scope = '')
          ORDER BY updated_at DESC, id DESC LIMIT 40
        `).all(uid, scopeKey);

    flushTraces();
    const recalls = db.prepare(`
      SELECT * FROM memory_recalls WHERE speaker_id = ? OR scope IN (${dmPlaceholders})
      ORDER BY created_at DESC, id DESC LIMIT 30
    `).all(uid, ...dmScopes);

    const audits = db.prepare(`
      SELECT * FROM memory_audits
      WHERE target_id = ?
         OR target_id = ?
         OR scope = ?
         OR (target_type = 'fact' AND target_id IN (
               SELECT CAST(id AS TEXT) FROM memory_facts WHERE owner_uid = ? OR scope = ?
             ))
         OR (target_type = 'relation' AND target_id IN (
               SELECT CAST(id AS TEXT) FROM member_relations WHERE owner_uid = ?
             ))
      ORDER BY created_at DESC, id DESC LIMIT 40
    `).all(uid, `${gid}:${uid}`, dmScope, uid, dmScope, uid);

    const events = listMemberEvents({ groupId: gid, userId: uid, limit: 30 });
    const ctxBundle = collectMemberContextBundle({
      groupId: gid,
      userId: uid,
      nickname: profile?.nickname || '',
      ownLimit: 80,
      contextLimit: 80,
    });
    const behaviorStats = computeMemberBehaviorStats({
      ownEvents: ctxBundle.ownEvents,
      contextEvents: ctxBundle.mentionEvents,
      uid,
    });
    const affectionLogs = listAffectionLogs({ groupId: gid, userId: uid, limit: 30 });
    return {
      ok: true,
      linkedIdentity,
      profile,
      publicFacts,
      dmFacts,
      archivedFacts,
      relations,
      recalls,
      audits,
      affectionLogs,
      events,
      behaviorStats,
    };
  }

  function collectMemberContextBundle({
    groupId = '',
    userId = '',
    nickname = '',
    ownLimit = 60,
    contextLimit = 85,
  } = {}) {
    if (closed) return { ownEvents: [], mentionEvents: [], dialogueEvents: [], peerDirectory: [] };
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    if (!gid || !uid) return { ownEvents: [], mentionEvents: [], dialogueEvents: [], peerDirectory: [] };

    const ownEvents = listMemberEvents({ groupId: gid, userId: uid, limit: ownLimit }).filter((m) => !m.isSelf);
    const mapRow = (r) => ({
      id: Number(r.id) || 0,
      scope: String(r.scope || ''),
      groupId: String(r.group_id || ''),
      userId: String(r.user_id || ''),
      nickname: sanitizeDisplayName(r.nickname, 40),
      text: String(r.text || ''),
      isSelf: Boolean(r.is_self),
      createdAt: Number(r.created_at) || 0,
    });

    if (isPrivateProfileGroupId(gid)) {
      const dmScope = isWechatGroupId(gid) ? `wechat:private:${uid}` : `private:${uid}`;
      const dmRows = db.prepare(`
        SELECT id, scope, group_id, user_id, nickname, text, is_self, created_at
        FROM raw_events
        WHERE scope = ? OR (group_id = ? AND user_id = ?)
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `).all(dmScope, gid, uid, contextLimit).map(mapRow).reverse();
      return {
        ownEvents,
        mentionEvents: dmRows.filter((e) => e.userId !== uid),
        dialogueEvents: dmRows,
        peerDirectory: [],
      };
    }

    const byId = new Map();
    for (const ev of ownEvents) {
      if (ev.id) byId.set(ev.id, ev);
    }

    // 1. 拉取本人最近 24 条发言前后的紧邻群聊上下文，还原真实问答与吐槽链路
    const stmtAround = db.prepare(`
      SELECT id, scope, group_id, user_id, nickname, text, is_self, created_at
      FROM raw_events
      WHERE group_id = ? AND id BETWEEN ? AND ?
      ORDER BY id ASC
    `);
    for (const ev of ownEvents.slice(0, 24)) {
      if (!ev.id) continue;
      const nearby = stmtAround.all(gid, Math.max(1, ev.id - 2), ev.id + 3).map(mapRow);
      for (const n of nearby) {
        if (Math.abs((n.createdAt || 0) - (ev.createdAt || 0)) <= 20 * 60 * 1000) {
          byId.set(n.id, n);
        }
      }
    }

    // 2. 拉取群里 @TA、提及 TA 昵称词根或呼唤明确称呼外号的消息（严禁裸单字 LIKE '%字%' 误捞无关群友对话挤掉本人发言）
    const cleanNick = sanitizeDisplayName(nickname, 40);
    const { phrases, chars } = extractNicknameRoots(cleanNick);
    const likePatterns = new Set();
    const escLike = (s) => String(s || '').replace(/[\\%_]/g, '\\$&');
    if (uid && /^\d+$/.test(uid)) likePatterns.add(`%${uid}%`);
    if (cleanNick && cleanNick.length >= 2) likePatterns.add(`%${escLike(cleanNick.slice(0, 10))}%`);
    for (const p of phrases) {
      if (p.length >= 2) likePatterns.add(`%${escLike(p)}%`);
    }
    const GENERIC_PREFIX_SUFFIX_CHARS = new Set([...'的了是一人大小老阿哥姐子儿我你他她它']);
    for (const ch of chars) {
      if (GENERIC_PREFIX_SUFFIX_CHARS.has(ch)) continue;
      for (const suf of ['哥', '姐', '神', '总', '佬', '皇', '帝', '宝', '酱']) {
        likePatterns.add(`%${escLike(ch + suf)}%`);
      }
      for (const pre of ['老', '阿', '小', '大']) {
        likePatterns.add(`%${escLike(pre + ch)}%`);
      }
      if (likePatterns.size >= 14) break;
    }

    const coreIds = new Set(byId.keys());
    const mentionMap = new Map();
    const patArr = [...likePatterns].slice(0, 14);
    if (patArr.length > 0) {
      const orSql = patArr.map(() => "text LIKE ? ESCAPE '\\'").join(' OR ');
      const mentionRows = db.prepare(`
        SELECT id, scope, group_id, user_id, nickname, text, is_self, created_at
        FROM raw_events
        WHERE group_id = ? AND user_id <> ? AND (${orSql})
        ORDER BY id DESC
        LIMIT 30
      `).all(gid, uid, ...patArr).map(mapRow);
      for (const m of mentionRows) {
        mentionMap.set(m.id, m);
      }
    }

    // 保底锁定目标成员本人的发言及紧邻上下文窗口，剩余配额再填入提及消息，严防他人消息把本人发言挤出窗口
    const coreEvents = [...coreIds].map((id) => byId.get(id)).filter(Boolean)
      .sort((a, b) => (a.id - b.id) || (a.createdAt - b.createdAt))
      .slice(-contextLimit);
    const mergedMap = new Map(coreEvents.map((e) => [e.id, e]));
    if (mergedMap.size < contextLimit) {
      for (const m of mentionMap.values()) {
        if (mergedMap.size >= contextLimit) break;
        if (!mergedMap.has(m.id)) mergedMap.set(m.id, m);
      }
    }
    const dialogueEvents = [...mergedMap.values()]
      .sort((a, b) => (a.id - b.id) || (a.createdAt - b.createdAt))
      .slice(-contextLimit);

    const peerMap = new Map();
    for (const ev of dialogueEvents) {
      if (ev.isSelf || !ev.userId || ev.userId === uid || !/^\d{5,20}$/.test(ev.userId)) continue;
      if (!peerMap.has(ev.userId) && ev.nickname) {
        peerMap.set(ev.userId, ev.nickname);
      }
    }
    const peerDirectory = [...peerMap.entries()].slice(0, 16).map(([peerUid, peerNick]) => ({
      userId: peerUid,
      nickname: peerNick,
    }));

    return {
      ownEvents,
      mentionEvents: [...mentionMap.values()],
      dialogueEvents,
      peerDirectory,
    };
  }

  function listConflicts({ status = 'pending', limit = 40 } = {}) {
    if (closed) return [];
    const lim = Math.min(100, Math.max(1, Number(limit) || 40));
    const st = String(status || 'pending').trim();
    const rows = st === 'all'
      ? db.prepare(`SELECT * FROM memory_conflicts ORDER BY created_at DESC, id DESC LIMIT ?`).all(lim)
      : db.prepare(`SELECT * FROM memory_conflicts WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ?`).all(st, lim);
    const getFact = db.prepare(`SELECT * FROM memory_facts WHERE id = ?`);
    return rows.map((c) => ({
      id: c.id,
      scope: c.scope,
      ownerUid: c.owner_uid,
      factKey: c.fact_key,
      reason: c.reason,
      status: c.status,
      resolution: c.resolution,
      createdAt: c.created_at,
      resolvedAt: c.resolved_at,
      leftFact: getFact.get(c.left_fact_id) || null,
      rightFact: getFact.get(c.right_fact_id) || null,
    }));
  }

  function resolveConflict({ id, resolution = 'keep_left', nowMs = Date.now() } = {}) {
    if (closed) return { ok: false };
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return { ok: false };
    const c = db.prepare(`SELECT * FROM memory_conflicts WHERE id = ?`).get(numId);
    if (!c || c.status !== 'pending') return { ok: false };
    const resMode = String(resolution || '').trim();
    if (!['keep_left','keep_right','archive_both','keep_both'].includes(resMode)) return { ok: false };
    db.exec('SAVEPOINT resolve_memory_conflict');
    try {
      const left = c.left_fact_id, right = c.right_fact_id;
      if (db.prepare('SELECT count(*) AS n FROM memory_facts WHERE id IN (?,?) AND archived=0').get(left,right).n !== 2)
        throw new Error('冲突事实已变更');
      for (const [drop, keep, mode] of [[right,left,'keep_left'], [left,right,'keep_right']]) {
        if (resMode !== mode && resMode !== 'archive_both') continue;
        if (!archiveFact(drop, nowMs)) throw new Error('归档失败');
        if (resMode === mode) db.prepare('UPDATE memory_facts SET superseded_by=? WHERE id=?').run(keep,drop);
      }
      db.prepare(`UPDATE memory_conflicts SET status='resolved', resolution=?, resolved_at=? WHERE id=?`).run(resMode, nowMs, numId);
      writeAudit('resolve','conflict',c.scope,String(numId),`冲突裁决 ${resMode} · 左 #${left} · 右 #${right}`,nowMs);
      db.exec('RELEASE resolve_memory_conflict');
      if (resMode.startsWith('keep_') && resMode !== 'keep_both') hasSupersededFactsCache = true;
    } catch (err) {
      db.exec('ROLLBACK TO resolve_memory_conflict; RELEASE resolve_memory_conflict');
      return { ok:false, error:err.message };
    }
    return { ok: true, id: numId, resolution: resMode };
  }

  function consolidateMember({
    groupId = '',
    userId = '',
    nowMs = Date.now(),
    llmResult = null,
    forceOverwrite = false,
  } = {}) {
    if (closed) return { ok: false, tagsAdded: 0 };
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    if (!gid || !uid) return { ok: false, tagsAdded: 0 };
    const cur = db.prepare(`
      SELECT nickname, relation, aliases_json, tags_json, summary, jokes_json,
             dm_relation, dm_summary, msg_count, interaction_count, affinity
      FROM member_profiles WHERE group_id = ? AND user_id = ?
    `).get(gid, uid);
    if (!cur) return { ok: false, tagsAdded: 0 };

    const isPrivate = isPrivateProfileGroupId(gid);
    const ctxBundle = collectMemberContextBundle({
      groupId: gid,
      userId: uid,
      nickname: cur.nickname || '',
      ownLimit: 80,
      contextLimit: 85,
    });
    const events = ctxBundle.ownEvents;
    const msgs = events.map((m) => m.text);
    const timestamps = events.map((m) => m.createdAt || m.ts);

    // 1. 清洗旧标签 + 合并 LLM / 规则提取出的兴趣标签（LLM 有结果时优先采用 LLM 标签，避免机械分词喧宾夺主）
    const oldTags = safeParseJsonArray(cur.tags_json, 8);
    const cleanOldTags = oldTags.filter((t) => isCleanTagToken(t));
    const dirtyTagsRemoved = oldTags.length - cleanOldTags.length;
    const llmTags = Array.isArray(llmResult?.tags)
      ? llmResult.tags.map((t) => String(t || '').trim()).filter((t) => isCleanTagToken(t))
      : [];
    const ruleTags = extractInterestTagsFromTexts(msgs, 5);
    const tagPool = llmTags.length >= 2
      ? [...llmTags, ...cleanOldTags, ...ruleTags.slice(0, 2)]
      : [...cleanOldTags, ...llmTags, ...ruleTags];
    const dedupedTags = [];
    for (const t of tagPool) {
      const low = t.toLowerCase();
      if (dedupedTags.some((x) => x.toLowerCase() === low)) continue;
      // 若已有更具体完整标签包含该短词（如已有「IMAX观影」则跳过孤立旧词「imax」），避免同义冗余
      if (dedupedTags.some((x) => x.length > t.length && x.toLowerCase().includes(low))) continue;
      // 若新词本身比已入列短词更完整，替换掉短词
      const subIdx = dedupedTags.findIndex((x) => t.length > x.length && low.includes(x.toLowerCase()));
      if (subIdx >= 0) {
        dedupedTags[subIdx] = t;
      } else {
        dedupedTags.push(t);
      }
    }
    const mergedTags = dedupedTags.slice(0, 8);
    const oldTagSet = new Set(cleanOldTags);
    const tagsAdded = mergedTags.filter((t) => !oldTagSet.has(t)).length;

    // 2. 合并别名/称呼（结合 LLM 识别 + 群聊上下文高频称呼如「圣哥」「大圣」）与共同梗
    const cleanNick = sanitizeDisplayName(cur.nickname, 40);
    const oldAliases = safeParseJsonArray(cur.aliases_json, 8)
      .map((a) => String(a || '').trim())
      .filter((a) => a && a !== cleanNick && !STOP_TAGS.has(a.toLowerCase()));
    const llmAliases = Array.isArray(llmResult?.aliases)
      ? llmResult.aliases
        .map((a) => String(a || '').trim().slice(0, 24))
        .filter((a) => a && a !== cleanNick && !/^(?:哈基米|猫猫|猫娘|机器人)$/.test(a))
      : [];
    const ruleAliases = extractMemberAliasesFromContext({
      nickname: cleanNick,
      ownTexts: msgs,
      contextEvents: ctxBundle.dialogueEvents.filter((e) => e.userId !== uid),
      limit: 5,
    });
    const mergedAliases = [...new Set([...oldAliases, ...llmAliases, ...ruleAliases])].slice(0, 8);
    const oldAliasSet = new Set(oldAliases);
    const aliasesAdded = mergedAliases.filter((a) => !oldAliasSet.has(a)).length;

    const oldJokes = safeParseJsonArray(cur.jokes_json, 12);
    const llmJokes = Array.isArray(llmResult?.jokes)
      ? llmResult.jokes.map((j) => String(j || '').trim().slice(0, 80)).filter((j) => j.length >= 2)
      : [];
    const mergedJokes = [...new Set([...oldJokes, ...llmJokes])].slice(0, 12);
    const jokesAdded = Math.max(0, mergedJokes.length - oldJokes.length);

    // 3. 关系与立体画像摘要：允许自动升级旧机械模板值，严格保留主人手工填写的内容
    const existingRelation = String(isPrivate ? (cur.dm_relation || '') : (cur.relation || '')).trim();
    const existingSummary = String(isPrivate ? (cur.dm_summary || '') : (cur.summary || '')).trim();

    const isAutoRuleRelation = AUTO_RULE_RELATIONS.has(existingRelation);
    const canOverwriteRelation = forceOverwrite || !existingRelation || (isAutoRuleRelation && Boolean(llmResult?.relation));
    let inferredRelation = canOverwriteRelation ? String(llmResult?.relation || '').trim().slice(0, 40) : '';
    if (!inferredRelation && !existingRelation) {
      const msgCnt = Math.max(Number(cur.msg_count) || 0, msgs.length);
      const interCnt = Number(cur.interaction_count) || 0;
      if (isPrivate) {
        inferredRelation = interCnt >= 5 || msgCnt >= 20 ? '私聊常联系好友' : '私聊认识的好友';
      } else if (interCnt >= 5 || msgCnt >= 40) {
        inferredRelation = '高频互动活跃群友';
      } else if (msgCnt >= 10) {
        inferredRelation = '熟识群友';
      } else if (msgCnt > 0) {
        inferredRelation = '群里冒泡群友';
      }
    }
    const finalRelation = canOverwriteRelation ? (inferredRelation || existingRelation) : existingRelation;
    const relationUpdated = Boolean(finalRelation) && finalRelation !== existingRelation;

    const AUTO_RULE_SUMMARY_RE = /^(?:私聊好友|私聊常联系好友|私聊认识的好友|高频互动活跃群友|熟识群友|群里冒泡群友|群聊成员)(?:（群内常称[^）]*）)?（累计 \d+ 条发言/;
    const isAutoRuleSummary = AUTO_RULE_SUMMARY_RE.test(existingSummary);
    const canOverwriteSummary = forceOverwrite
      || !existingSummary
      || (isAutoRuleSummary && (Boolean(llmResult?.summary) || tagsAdded > 0 || aliasesAdded > 0 || dirtyTagsRemoved > 0));
    let inferredSummary = canOverwriteSummary ? String(llmResult?.summary || '').trim().slice(0, 240) : '';
    if (!inferredSummary && canOverwriteSummary && (msgs.length > 0 || mergedTags.length > 0 || Number(cur.msg_count) > 0)) {
      const msgCnt = Math.max(Number(cur.msg_count) || 0, msgs.length);
      const slot = summarizeActiveTimeSlot(timestamps);
      const slotPart = slot ? `，多在${slot}活跃` : '';
      const aliasPart = mergedAliases.length ? `（群内常称「${mergedAliases.slice(0, 2).join(' / ')}」）` : '';
      const topicPart = mergedTags.length ? `，近期常聊 ${mergedTags.slice(0, 4).join('、')}` : '';
      const prefix = isPrivate ? '私聊好友' : (finalRelation || '群聊成员');
      inferredSummary = `${prefix}${aliasPart}（累计 ${msgCnt} 条发言${slotPart}）${topicPart}。`.slice(0, 240);
    }
    const finalSummary = canOverwriteSummary ? (inferredSummary || existingSummary) : existingSummary;
    const summaryUpdated = Boolean(inferredSummary) && finalSummary !== existingSummary;

    // 4. 客观事实与偏好（支持长期特征 fact 与短期事件 episodic）：LLM 提炼优先 + 0 Token 自述兜底
    const scope = formatProfileScope(gid, uid);
    const visibility = isPrivate ? 'dm' : 'public';
    const llmFactList = Array.isArray(llmResult?.facts) ? llmResult.facts : [];
    const llmFactSet = new Set(llmFactList);
    const candidateFacts = [
      ...llmFactList,
      ...extractMemberFactsFromTexts(msgs, 4),
    ];
    let factsAdded = 0;
    let groundingDropped = 0;
    const groundingCorpus = ctxBundle.dialogueEvents.length ? ctxBundle.dialogueEvents : events;
    const seenFactContent = new Set();
    for (const f of candidateFacts) {
      if (factsAdded >= 8) break;
      const content = String(f?.content || '').trim().slice(0, 180);
      if (!content || seenFactContent.has(content)) continue;
      seenFactContent.add(content);
      const isLlmFact = llmFactSet.has(f);
      let factQuote = '';
      if (isLlmFact) {
        const gCheck = groundSleepFact(content, groundingCorpus);
        if (!gCheck.ok) {
          groundingDropped += 1;
          writeAudit('ground_reject', 'fact', scope, uid, `${gCheck.reason}: ${content.slice(0, 72)}`, nowMs);
          continue;
        }
        factQuote = gCheck.quote;
      }
      const rawKind = String(f?.kind || 'fact').trim().toLowerCase();
      const factKind = rawKind === 'episodic' ? 'episodic' : 'fact';
      const added = addFact({
        scope,
        kind: factKind,
        category: String(f?.category || '喜好').trim().slice(0, 16) || '喜好',
        factKey: String(f?.factKey || '').trim().slice(0, 40),
        eventDate: String(f?.eventDate || f?.occurredAt || '').trim().slice(0, 24),
        ownerUid: uid,
        visibility,
        content,
        hooks: f?.hooks,
        quote: factQuote,
        importance: Math.min(5, Math.max(1, Math.round(Number(f?.importance) || 3))),
        nowMs,
        source: isLlmFact ? 'member_llm' : 'member_rule',
      });
      if (added?.ok && added?.id && !added?.merged) {
        factsAdded += 1;
      }
    }

    // 5. 人物关系图谱（群友之间的高频互动关系，去重更新）
    let relationsAdded = 0;
    if (!isPrivate && Array.isArray(llmResult?.relations) && llmResult.relations.length > 0) {
      const validPeerMap = new Map(ctxBundle.peerDirectory.map((p) => [p.userId, p.nickname]));
      const existingRels = db.prepare(`SELECT id, target_uid, target_name, relation FROM member_relations WHERE owner_uid = ? AND scope = ?`).all(uid, scope);
      for (const rel of llmResult.relations.slice(0, 4)) {
        const tUid = String(rel?.targetUid || '').replace(/\D/g, '');
        const tName = sanitizeDisplayName(rel?.targetName || validPeerMap.get(tUid) || '', 40);
        const relLabel = String(rel?.relation || '').trim().slice(0, 32);
        const relNote = String(rel?.note || '').trim().slice(0, 120);
        if (!relLabel || (!tUid && !tName)) continue;
        if (tUid === uid) continue;
        // 若提供了数字 QQ，必须在真实群友目录中存在，严防模型编造 QQ 号
        if (tUid && validPeerMap.size > 0 && !validPeerMap.has(tUid)) continue;
        if (/^(?:哈基米|猫猫|猫娘|bot)$/i.test(tName)) continue;
        const dup = existingRels.find((er) => (tUid && er.target_uid === tUid) || (tName && er.target_name === tName));
        if (dup) {
          db.prepare(`UPDATE member_relations SET relation = ?, note = CASE WHEN ? <> '' THEN ? ELSE note END, updated_at = ? WHERE id = ?`)
            .run(relLabel, relNote, relNote, nowMs, dup.id);
        } else {
          const rAdd = upsertRelation({
            scope,
            ownerUid: uid,
            targetUid: tUid,
            targetName: tName,
            relation: relLabel,
            note: relNote,
            nowMs,
          });
          if (rAdd?.ok) {
            relationsAdded += 1;
            existingRels.push({ id: rAdd.id, target_uid: tUid, target_name: tName, relation: relLabel });
          }
        }
      }
    }

    if (isPrivate) {
      db.prepare(`
        UPDATE member_profiles
        SET tags_json = ?, aliases_json = ?, jokes_json = ?, dm_relation = ?, dm_summary = ?, updated_at = ?
        WHERE group_id = ? AND user_id = ?
      `).run(
        JSON.stringify(mergedTags),
        JSON.stringify(mergedAliases),
        JSON.stringify(mergedJokes),
        finalRelation,
        finalSummary,
        nowMs,
        gid,
        uid,
      );
    } else {
      db.prepare(`
        UPDATE member_profiles
        SET tags_json = ?, aliases_json = ?, jokes_json = ?, relation = ?, summary = ?, updated_at = ?
        WHERE group_id = ? AND user_id = ?
      `).run(
        JSON.stringify(mergedTags),
        JSON.stringify(mergedAliases),
        JSON.stringify(mergedJokes),
        finalRelation,
        finalSummary,
        nowMs,
        gid,
        uid,
      );
    }

    const mode = llmResult ? 'llm' : 'rule';
    writeAudit(
      'consolidate',
      'profile',
      scope,
      uid,
      `单人画像整理(${mode})：标签+${tagsAdded}(清脏${dirtyTagsRemoved})，称呼+${aliasesAdded}，事实+${factsAdded}，梗+${jokesAdded}，关系+${relationsAdded}`,
      nowMs,
    );
    return {
      ok: true,
      mode,
      tagsAdded,
      dirtyTagsRemoved,
      aliasesAdded,
      jokesAdded,
      factsAdded,
      groundingDropped,
      relationsAdded,
      relationUpdated,
      summaryUpdated,
      tags: mergedTags,
      aliases: mergedAliases,
      jokes: mergedJokes,
      relation: finalRelation,
      summary: finalSummary,
    };
  }

  /**
   * 异步单人画像整理：自动采集本人发言 + 群聊互动上下文送入 LLM 深度归纳；失败时回退增强版 0 Token 规则。
   */
  async function consolidateMemberAsync({
    groupId = '',
    userId = '',
    nowMs = Date.now(),
    llmConsolidate = null,
    forceOverwrite = false,
    recordDlqOnError = true,
    offThreadSanitizeFn = null,
  } = {}) {
    if (closed) return { ok: false, tagsAdded: 0 };
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    if (!gid || !uid) return { ok: false, tagsAdded: 0 };

    let llmResult = null;
    let llmFallbackReason = '';
    let dlqId = 0;
    if (typeof llmConsolidate === 'function') {
      const cur = db.prepare(`
        SELECT nickname, relation, aliases_json, tags_json, summary, jokes_json, dm_relation, dm_summary, msg_count, interaction_count, affinity
        FROM member_profiles WHERE group_id = ? AND user_id = ?
      `).get(gid, uid);
      if (cur) {
        const ctxBundle = collectMemberContextBundle({
          groupId: gid,
          userId: uid,
          nickname: cur.nickname || '',
          ownLimit: 60,
          contextLimit: 85,
        });
        if (ctxBundle.ownEvents.length >= 1 || ctxBundle.dialogueEvents.length >= 2) {
          const scopeKey = formatProfileScope(gid, uid);
          let fwDialogue = null;
          if (typeof offThreadSanitizeFn === 'function') {
            try {
              const off = await offThreadSanitizeFn(ctxBundle.dialogueEvents);
              if (Array.isArray(off?.events)) fwDialogue = { events: off.events };
            } catch {}
          }
          if (!fwDialogue) fwDialogue = filterEventsWithAntiFeedbackFirewall(ctxBundle.dialogueEvents);
          try {
            const isPrivate = isPrivateProfileGroupId(gid);
            const existingFacts = isPrivate
              ? db.prepare(`
                  SELECT category, fact_key AS factKey, content FROM memory_facts
                  WHERE archived = 0 AND (owner_uid = ? OR scope = ?) AND COALESCE(visibility, 'public') = 'dm'
                  ORDER BY importance DESC, updated_at DESC LIMIT 20
                `).all(uid, scopeKey)
              : db.prepare(`
                  SELECT category, fact_key AS factKey, content FROM memory_facts
                  WHERE archived = 0 AND owner_uid = ? AND scope IN (?, 'global')
                    AND COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%'
                  ORDER BY importance DESC, updated_at DESC LIMIT 20
                `).all(uid, scopeKey);
            llmResult = await llmConsolidate({
              groupId: gid,
              userId: uid,
              nickname: sanitizeDisplayName(cur.nickname, 40) || uid,
              messages: ctxBundle.ownEvents.map((e) => ({ text: e.text, ts: e.createdAt })),
              dialogueEvents: fwDialogue.events,
              peerDirectory: ctxBundle.peerDirectory,
              existingFacts,
              stats: {
                msgCount: Math.max(Number(cur.msg_count) || 0, ctxBundle.ownEvents.length),
                interactionCount: Number(cur.interaction_count) || 0,
                affinity: Number(cur.affinity) || 0,
              },
              currentProfile: {
                scope: scopeKey,
                relation: isPrivate ? cur.dm_relation : cur.relation,
                summary: isPrivate ? cur.dm_summary : cur.summary,
                aliases: safeParseJsonArray(cur.aliases_json, 8).filter((a) => !STOP_TAGS.has(String(a || '').toLowerCase())),
                tags: safeParseJsonArray(cur.tags_json, 8).filter((t) => isCleanTagToken(t)),
                jokes: safeParseJsonArray(cur.jokes_json, 12),
              },
            });
          } catch (err) {
            llmFallbackReason = String(err?.message ?? err).slice(0, 160);
            if (recordDlqOnError) {
              const dlqRes = enqueueDlq({
                taskType: 'member_consolidate_llm',
                scope: scopeKey,
                groupId: gid,
                userId: uid,
                payload: { groupId: gid, userId: uid },
                errorMessage: llmFallbackReason,
                nowMs,
              });
              if (dlqRes.ok) dlqId = dlqRes.id;
            }
            log(`[memory-sqlite] 单人画像语义归纳降级为本地规则${dlqId ? ` (已入 DLQ #${dlqId})` : ''}: ${llmFallbackReason}`);
          }
        }
      }
    }
    const res = consolidateMember({ groupId: gid, userId: uid, nowMs, llmResult, forceOverwrite });
    if (llmFallbackReason) {
      res.llmFallbackReason = llmFallbackReason;
      if (dlqId) res.dlqId = dlqId;
    }
    try { rebuildWikiPages({ nowMs, maxPages: 16 }); } catch {}
    return res;
  }

  function flushBacklog({ nowMs = Date.now() } = {}) {
    if (closed) return { ok: false };
    const sleep = runSleepConsolidation({ nowMs });
    let newConflicts = 0;
    const rawScopes = db.prepare(`SELECT DISTINCT scope FROM memory_facts WHERE archived = 0`).all()
      .map((r) => String(r.scope || '').trim())
      .filter(Boolean);
    const canonScopes = [...new Set(rawScopes.map((sc) => sc.replace(/^qq:(?=(?:group|private):)/i, '')))];
    for (const canonSc of canonScopes) {
      const compat = expandQqCompatibleScopes(canonSc);
      const rows = db.prepare(`
        SELECT * FROM memory_facts
        WHERE scope IN (${compat.map(() => '?').join(', ')}) AND archived = 0
        ORDER BY updated_at DESC LIMIT 120
      `).all(...compat);
      for (let i = 0; i < rows.length; i += 1) {
        newConflicts += maybeRecordConflict(rows[i], rows.slice(i + 1), nowMs);
      }
    }
    writeAudit('flush', 'system', 'global', 'all', `消化积压：更新画像 ${sleep.updatedProfiles}，新发现冲突 ${newConflicts}`, nowMs);
    return { ok: true, sleep, newConflicts };
  }

  function getOverview({ groupId = '', scope = '', factQuery = '' } = {}) {
    if (closed) return { ok: false };
    const l0Count = Number(db.prepare(`SELECT COUNT(*) AS c FROM raw_events`).get()?.c) || 0;
    const l1Count = Number(db.prepare(`SELECT COUNT(*) AS c FROM memory_facts WHERE archived = 0`).get()?.c) || 0;
    const l2Count = Number(db.prepare(`SELECT COUNT(*) AS c FROM member_profiles`).get()?.c) || 0;
    const conflictCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM memory_conflicts WHERE status = 'pending'`).get()?.c) || 0;
    const archivedCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM memory_facts WHERE archived = 1`).get()?.c) || 0;
    const supersededCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM memory_facts WHERE archived = 1 AND COALESCE(superseded_by, 0) > 0`).get()?.c) || 0;
    const dmProfCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM member_profiles WHERE dm_summary <> '' OR dm_nickname <> '' OR dm_relation <> ''`).get()?.c) || 0;
    const wikiCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM memory_wiki`).get()?.c) || 0;
    const dlqPendingCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM memory_dlq WHERE status = 'pending'`).get()?.c) || 0;
    const watermarkCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM memory_watermarks`).get()?.c) || 0;
    const selfFactsCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM cat_self_facts`).get()?.c) || 0;
    const openPromisesCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM cat_promises WHERE status = 'open'`).get()?.c) || 0;
    const specialDaysCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM cat_special_days`).get()?.c) || 0;
    const wordGraphsCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM cat_word_graphs`).get()?.c) || 0;
    const lastSleep = db.prepare(`SELECT * FROM sleep_runs ORDER BY id DESC LIMIT 1`).get() || null;
    const rawScope = String(scope || '').trim();
    const cleanGroup = normalizeProfileGroupId(groupId);
    const targetScope = rawScope || (cleanGroup && !isPrivateProfileGroupId(cleanGroup) ? formatProfileScope(cleanGroup, '') : '');
    const cleanFactQuery = String(factQuery || '').trim();
    let facts;
    if (cleanFactQuery) {
      if (targetScope) {
        facts = recall({ scope: targetScope, query: cleanFactQuery, limit: 35, includeDm: false, includeNoInject: true });
        if (targetScope !== 'global') {
          const compatSet = new Set(expandQqCompatibleScopes(targetScope));
          facts = facts.filter((f) => compatSet.has(f.scope));
        }
      } else {
        const allPublicFacts = db.prepare(`
          SELECT * FROM memory_facts
          WHERE archived = 0 AND COALESCE(visibility, 'public') <> 'dm'
            AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%'
          ORDER BY importance DESC, updated_at DESC LIMIT 400
        `).all();
        facts = rankByBm25(allPublicFacts, cleanFactQuery, {
          getText: (r) => `${r.fact_key ? `${r.fact_key} ` : ''}${r.content}`,
          limit: 35,
          minScore: 0.05,
          minEvidenceC: DEFAULT_EXPLICIT_LOOKUP_MIN_EVIDENCE_C,
        }).map((x) => x.item);
      }
    } else {
      facts = db.prepare(`
        SELECT * FROM memory_facts
        WHERE archived = 0 AND COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%'
        ORDER BY updated_at DESC LIMIT 50
      `).all();
    }
    const profiles = listProfiles({ groupId, limit: 60 });
    return {
      ok: true,
      dbPath,
      schemaVersion: getSchemaVersion(),
      recallPerformance: performanceSnapshot(),
      counts: {
        l0: l0Count,
        l1: l1Count,
        l2: l2Count,
        conflicts: conflictCount,
        archived: archivedCount,
        superseded: supersededCount,
        dmProfiles: dmProfCount,
        wikiPages: wikiCount,
        dlqPending: dlqPendingCount,
        watermarks: watermarkCount,
        selfFacts: selfFactsCount,
        openPromises: openPromisesCount,
        specialDays: specialDaysCount,
        wordGraphs: wordGraphsCount,
        v20Total: selfFactsCount + openPromisesCount + specialDaysCount,
      },
      lastSleep,
      watermarks: listWatermarks({ limit: 20 }),
      facts,
      profiles,
    };
  }

  /**
   * 猫的记忆全景档案目录索引（供空 query 的 <lookup type="wiki" query=""/> 0 膨胀渐进翻阅）。
   */
  function getArchiveIndex({ scope = '', includeDm = false } = {}) {
    if (closed) return { ok: false, formatted: '' };
    const sc = String(scope || '').trim() || 'global';
    const isPriv = /^(?:(?:qq|wechat):)?private:/i.test(sc);
    const allowDm = Boolean(includeDm || isPriv);
    const compatScopes = sc !== 'global' ? expandQqCompatibleScopes(sc) : ['global'];
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');

    const groupMeta = !isPriv && sc !== 'global' ? getGroupMemory(sc) : { summary: '' };
    const wikiPages = listWikiPages({
      scope: sc === 'global' ? '' : sc,
      includeGroupMembers: true,
      includeDm: allowDm,
      limit: 30,
    });
    const diaries = wikiPages.filter((w) => w.kind === 'diary').slice(0, 5);
    const memberWikis = wikiPages.filter((w) => w.kind === 'member').slice(0, 10);
    const groupWikis = wikiPages.filter((w) => w.kind === 'group').slice(0, 3);

    const visSql = allowDm
      ? '1 = 1'
      : "(COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%')";
    const permanentCards = db.prepare(`
      SELECT id, category, fact_key, content, updated_at
      FROM memory_facts
      WHERE archived = 0 AND COALESCE(no_inject, 0) = 1 AND ${visSql}
        AND (scope IN (${scopePlaceholders}) OR scope = 'global')
      ORDER BY importance DESC, updated_at DESC
      LIMIT 15
    `).all(...compatScopes);

    const activeFactCount = Number(db.prepare(`
      SELECT COUNT(*) AS c FROM memory_facts
      WHERE archived = 0 AND COALESCE(no_inject, 0) = 0 AND ${visSql}
        AND (scope IN (${scopePlaceholders}) OR scope = 'global')
    `).get(...compatScopes)?.c) || 0;

    const l0Stat = sc !== 'global'
      ? db.prepare(`
          SELECT COUNT(*) AS cnt, MIN(created_at) AS minTs, MAX(created_at) AS maxTs
          FROM raw_events WHERE scope IN (${scopePlaceholders})
        `).get(...compatScopes)
      : db.prepare(`SELECT COUNT(*) AS cnt, MIN(created_at) AS minTs, MAX(created_at) AS maxTs FROM raw_events`).get();
    const wm = sc !== 'global' ? getWatermark(sc) : null;

    const fmtDate = (ts) => (Number(ts) > 0 ? getAffectionBeijingDate(Number(ts)) : '');
    const lines = [`[猫的记忆全景档案目录 · ${sc}]`];
    if (groupMeta?.summary) {
      lines.push(`- 群聊概况：${String(groupMeta.summary).slice(0, 120)}`);
    }
    lines.push(
      `- 记忆储备：活跃长期事实 ${activeFactCount} 条 · 永久归档卡 ${permanentCards.length} 张 · Wiki 档案 ${wikiPages.length} 页 · L0 原始消息 ${Number(l0Stat?.cnt) || 0} 条${l0Stat?.minTs ? ` (${fmtDate(l0Stat.minTs)} ~ ${fmtDate(l0Stat.maxTs)})` : ''}${wm?.lastEventId ? ` · Sleep水位 #${wm.lastEventId}` : ''}`,
    );
    if (permanentCards.length > 0) {
      const cardPreview = permanentCards
        .slice(0, 6)
        .map((c) => `#${c.id}[${c.category || '卡片'}${c.fact_key ? `/${c.fact_key}` : ''}] ${String(c.content || '').slice(0, 28)}`)
        .join('；');
      lines.push(`- 📌 永久不注入卡索引（可用 <lookup type="memory" query="关键词"/> 调阅全文）：${cardPreview}`);
    }
    if (diaries.length > 0) {
      lines.push(`- 📔 近期日记页（可用 <lookup type="wiki" query="日期或话题"/> 翻阅）：${diaries.map((d) => d.title).join(' | ')}`);
    }
    if (groupWikis.length > 0 || memberWikis.length > 0) {
      const names = [...groupWikis.map((g) => g.title), ...memberWikis.map((m) => m.title.replace(/^成员 Wiki · /, ''))];
      lines.push(`- 👤 已建档人物/群组页：${names.join('、')}`);
    }
    lines.push('（全景档案索引已加载；本轮请直接基于上述线索回复，后续回合可按需用 <lookup type="wiki" query="人物名/日期/关键词"/> 或 <lookup type="memory" query="关键词"/> 深翻具体档案）');

    return {
      ok: true,
      scope: sc,
      activeFactCount,
      permanentCards,
      diaries: diaries.map((d) => ({ wikiKey: d.wikiKey, title: d.title, updatedAt: d.updatedAt })),
      memberWikis: memberWikis.map((m) => ({ wikiKey: m.wikiKey, title: m.title, updatedAt: m.updatedAt })),
      l0Total: Number(l0Stat?.cnt) || 0,
      watermark: wm,
      formatted: lines.join('\n'),
    };
  }

  /**
   * 构建猫的记忆 2D 星空记忆与人际图谱数据（严格过滤私聊 DM 隐私，绝不在群星图中暴露私密节点）。
   */
  function getStarMapGraph({ groupId = '', scope = '', limitNodes = 140, nowMs = Date.now() } = {}) {
    if (closed) return { ok: false, nodes: [], edges: [], stats: {} };
    const rawTarget = String(scope || groupId || '').trim();
    const privM = /^(?:(qq|wechat):)?private:([^:\s]+)$/i.exec(rawTarget);
    const privPlatform = privM?.[1] ? privM[1].toLowerCase() : '';
    const privUid = privM?.[2] ? String(privM[2]).trim() : '';
    const cleanGid = normalizeProfileGroupId(groupId || scope);
    const isPriv = Boolean(privM) || isPrivateProfileGroupId(cleanGid) || /^(?:(?:qq|wechat):)?private:/i.test(String(scope || ''));
    const privIsWc = privPlatform === 'wechat' || cleanGid === 'wechat:private';
    const privLink = privUid ? findIdentityLink(privUid, privIsWc) : null;
    const privPeerUid = privLink ? (privIsWc ? privLink.qq : privLink.wechat) : '';
    const privCompatScopes = privM
      ? [...new Set([
          ...expandQqCompatibleScopes(`${privPlatform ? `${privPlatform}:` : ''}private:${privUid}`),
          ...(privPeerUid
            ? (privIsWc ? [`private:${privPeerUid}`, `qq:private:${privPeerUid}`] : [`wechat:private:${privPeerUid}`])
            : []),
          ...(privLink?.isOwner ? ['desktop:pet'] : []),
        ])]
      : [];
    const maxTotalNodes = Math.min(240, Math.max(30, Math.round(Number(limitNodes) || 140)));

    const nodes = [];
    const nodeMap = new Map();
    const edges = [];
    const edgeSet = new Set();
    const relationEdgeByPair = new Map();

    const addNode = (node) => {
      if (!node?.id || nodeMap.has(node.id) || nodes.length >= maxTotalNodes) return false;
      nodeMap.set(node.id, node);
      nodes.push(node);
      return true;
    };
    const addEdge = (source, target, kind, label = '', weight = 1) => {
      if (!source || !target || source === target) return;
      if (!nodeMap.has(source) || !nodeMap.has(target)) return;
      if (kind === 'relation') {
        const relPairKey = [source, target].sort().join('<->');
        const cleanLabel = String(label || '').trim().slice(0, 32);
        const existing = relationEdgeByPair.get(relPairKey);
        if (existing) {
          const parts = existing.label ? existing.label.split(' / ').filter(Boolean) : [];
          if (cleanLabel && !parts.includes(cleanLabel) && parts.length < 2) {
            existing.label = [...parts, cleanLabel].join(' / ').slice(0, 32);
          }
          existing.bidirectional = true;
          existing.weight = Math.min(1.5, Math.round(((Number(existing.weight) || 1) + 0.25) * 100) / 100);
          return;
        }
        const edge = { source, target, kind, label: cleanLabel, weight };
        relationEdgeByPair.set(relPairKey, edge);
        edges.push(edge);
        return;
      }
      const pairKey = `${kind}:${[source, target].sort().join('<->')}:${label}`;
      if (edgeSet.has(pairKey)) return;
      edgeSet.add(pairKey);
      edges.push({ source, target, kind, label: String(label || '').slice(0, 32), weight });
    };

    // 1. 群组中心恒星节点
    const rawProfPool = privPeerUid
      ? [
          ...listProfiles({ groupId: cleanGid, limit: 60 }),
          ...listProfiles({ groupId: privIsWc ? 'private' : 'wechat:private', limit: 60 }),
        ]
      : listProfiles({ groupId: cleanGid, limit: cleanGid ? 60 : 45 });
    const seenProfKeys = new Set();
    const groupProfList = rawProfPool.filter((p) => {
      const pk = `${p.groupId}:${p.userId}`;
      if (seenProfKeys.has(pk)) return false;
      seenProfKeys.add(pk);
      if (!isPriv && isPrivateProfileGroupId(p.groupId)) return false;
      if (!privUid) return true;
      const pIsWc = isWechatGroupId(p.groupId);
      if (pIsWc === privIsWc && String(p.userId) === privUid) return true;
      if (privPeerUid && pIsWc !== privIsWc && String(p.userId) === privPeerUid) return true;
      return false;
    });
    const groupIdsInView = [...new Set(groupProfList.map((p) => p.groupId).filter(Boolean))];
    if (cleanGid && !groupIdsInView.includes(cleanGid)) groupIdsInView.unshift(cleanGid);

    for (const gid of groupIdsInView.slice(0, 10)) {
      const gScope = privCompatScopes[0] || formatProfileScope(gid, '');
      const gm = getGroupMemory(gScope);
      addNode({
        id: `group:${gid}`,
        type: 'group',
        label: isPrivateProfileGroupId(gid) ? (privUid ? `私聊猫窝 (${privUid})` : '私聊猫窝') : `群 ${gid}`,
        groupId: gid,
        scope: gScope,
        brightness: 1,
        radius: 16,
        summary: gm.summary || '',
        updatedAt: gm.updatedAt || nowMs,
      });
    }

    // 2. 成员星辰节点（近期活跃度 + 好感度映射星光亮度与星体半径）
    const memberByUid = new Map();
    const memberByName = new Map();
    const tagToMembers = new Map();
    const linkedNodeIdsByCluster = new Map();

    for (const p of groupProfList) {
      if (nodes.length >= Math.floor(maxTotalNodes * 0.55)) break;
      if (groupIdsInView.length > 0 && !nodeMap.has(`group:${p.groupId}`)) continue;
      const nid = `member:${p.groupId}:${p.userId}`;
      const pIsWc = isWechatGroupId(p.groupId);
      const ageHours = p.lastSeenAt > 0 ? Math.max(0, (nowMs - Number(p.lastSeenAt)) / 3_600_000) : 720;
      const recencyGlow = Math.max(0.28, Math.pow(0.5, ageHours / (14 * 24)));
      const affGlow = Math.min(1, Math.max(0, (Number(p.affinity) + 20) / 110));
      const brightness = Math.round(Math.min(1, 0.35 + recencyGlow * 0.4 + affGlow * 0.25) * 100) / 100;
      const radius = Math.round(Math.min(14.5, Math.max(7.8, 7.2 + Math.log2(1 + (Number(p.msgCount) || 0)) * 0.9 + Math.max(0, Number(p.affinity) || 0) * 0.035)) * 10) / 10;
      const recentQuotes = listMemberEvents({ groupId: p.groupId, userId: p.userId, limit: 3 })
        .filter((e) => !e.isSelf)
        .map((e) => ({ id: e.id, text: String(e.text || '').slice(0, 100), createdAt: e.createdAt }));

      if (addNode({
        id: nid,
        type: 'member',
        label: p.nickname || p.userId,
        userId: p.userId,
        groupId: p.groupId,
        linkedIdentity: p.linkedIdentity || null,
        affinity: p.affinity,
        trust: p.trust,
        intimacy: p.intimacy,
        stageKey: p.affinityStage?.key || '',
        stageLabel: p.affinityStage?.label || '',
        relation: p.relation || '',
        tags: Array.isArray(p.tags) ? p.tags : [],
        aliases: Array.isArray(p.aliases) ? p.aliases : [],
        summary: p.summary || '',
        msgCount: p.msgCount || 0,
        brightness,
        radius,
        recentQuotes,
        updatedAt: p.lastSeenAt || p.updatedAt || 0,
      })) {
        memberByUid.set(`${p.groupId}:${p.userId}`, nid);
        memberByUid.set(`${pIsWc ? 'wc' : 'qq'}:${p.userId}`, nid);
        if (!memberByUid.has(p.userId)) memberByUid.set(p.userId, nid);
        if (p.linkedIdentity) {
          const ck = `link:${p.linkedIdentity.qq}:${p.linkedIdentity.wechat}`;
          if (!memberByUid.has(`qq:${p.linkedIdentity.qq}`)) memberByUid.set(`qq:${p.linkedIdentity.qq}`, nid);
          if (!memberByUid.has(`wc:${p.linkedIdentity.wechat}`)) memberByUid.set(`wc:${p.linkedIdentity.wechat}`, nid);
          if (!linkedNodeIdsByCluster.has(ck)) linkedNodeIdsByCluster.set(ck, []);
          linkedNodeIdsByCluster.get(ck).push(nid);
        }
        if (p.nickname) memberByName.set(`${p.groupId}:${p.nickname}`, nid);
        if (nodeMap.has(`group:${p.groupId}`)) {
          addEdge(`group:${p.groupId}`, nid, 'hub', '', 0.4);
        }
        for (const rawTag of (Array.isArray(p.tags) ? p.tags : [])) {
          const t = String(rawTag || '').trim().toLowerCase();
          if (!t) continue;
          const tagKey = `${p.groupId || ''}\u0000${t}`;
          if (!tagToMembers.has(tagKey)) tagToMembers.set(tagKey, []);
          tagToMembers.get(tagKey).push({ nid, rawTag });
        }
      }
    }

    for (const nids of linkedNodeIdsByCluster.values()) {
      if (nids.length >= 2) {
        for (let i = 1; i < nids.length; i += 1) {
          addEdge(nids[0], nids[i], 'relation', '双端同人', 1.2);
        }
      }
    }

    // 3. 人物显式关系实线星座边（member_relations）
    const relRows = isPriv
      ? (privCompatScopes.length > 0
          ? db.prepare(`
              SELECT * FROM member_relations
              WHERE scope IN (${privCompatScopes.map(() => '?').join(', ')})
              ORDER BY updated_at DESC LIMIT 80
            `).all(...privCompatScopes)
          : db.prepare(`SELECT * FROM member_relations ORDER BY updated_at DESC LIMIT 80`).all())
      : db.prepare(`
          SELECT * FROM member_relations
          WHERE scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%'
          ORDER BY updated_at DESC LIMIT 100
        `).all();
    for (const r of relRows) {
      const gm = /^(?:(?:qq|wechat):)?group:(\d+)/i.exec(String(r.scope || ''));
      const rGid = gm ? (String(r.scope).toLowerCase().startsWith('wechat:') ? `wechat:${gm[1]}` : gm[1]) : cleanGid;
      if (cleanGid && rGid && rGid !== cleanGid) continue;
      const srcNid = memberByUid.get(`${rGid}:${r.owner_uid}`) || memberByUid.get(r.owner_uid);
      const dstNid = (r.target_uid && (memberByUid.get(`${rGid}:${r.target_uid}`) || memberByUid.get(r.target_uid)))
        || (r.target_name && memberByName.get(`${rGid}:${r.target_name}`));
      if (srcNid && dstNid) {
        addEdge(srcNid, dstNid, 'relation', r.relation || '关联', 1.0);
      }
    }

    // 4. L1 事实星点 + 归属连线 + 共享属性键/罕见词橙色弱共振边
    ensureOwnerFirstEraSynced();
    const factScopeFilter = cleanGid && !isPrivateProfileGroupId(cleanGid)
      ? expandQqCompatibleScopes(formatProfileScope(cleanGid, ''))
      : [];
    const privFactOwnerWhere = privUid
      ? buildClusterWhereSql(getIdentityCluster(privUid, privIsWc).members, 'owner_uid', 'scope')
      : { sql: '1 = 0', args: [] };
    const factRows = factScopeFilter.length > 0
      ? db.prepare(`
          SELECT * FROM memory_facts
          WHERE archived = 0 AND COALESCE(visibility, 'public') <> 'dm'
            AND scope IN (${factScopeFilter.map(() => '?').join(', ')})
          ORDER BY importance DESC, hits DESC, updated_at DESC
          LIMIT 65
        `).all(...factScopeFilter)
      : (privCompatScopes.length > 0
          ? db.prepare(`
              SELECT * FROM memory_facts
              WHERE archived = 0
                AND (scope IN (${privCompatScopes.map(() => '?').join(', ')}) OR (COALESCE(visibility, 'public') <> 'dm' AND ${privFactOwnerWhere.sql}))
              ORDER BY importance DESC, hits DESC, updated_at DESC
              LIMIT 65
            `).all(...privCompatScopes, ...privFactOwnerWhere.args)
          : db.prepare(`
              SELECT * FROM memory_facts
              WHERE archived = 0
                AND (${isPriv ? '1 = 1' : "COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND LOWER(scope) <> 'desktop:pet'"})
              ORDER BY importance DESC, hits DESC, updated_at DESC
              LIMIT 65
            `).all());

    if (!cleanGid && factRows.some((f) => f.scope === 'global') && !nodeMap.has('group:global')) {
      const gmGlobal = getGroupMemory('global');
      addNode({
        id: 'group:global',
        type: 'group',
        label: '🌐 全局共识',
        groupId: 'global',
        scope: 'global',
        brightness: 0.95,
        radius: 14,
        summary: gmGlobal.summary || '',
        updatedAt: gmGlobal.updatedAt || nowMs,
      });
    }

    const keywordToFactNodes = new Map();
    for (const f of factRows) {
      if (nodes.length >= maxTotalNodes - 10) break;
      const fnid = `fact:${f.id}`;
      const clarity = computeMemoryClarity(f, nowMs);
      const brightness = Math.round(
        Math.min(1, Math.max(0.22, clarity.retentionScore * (0.58 + (Number(f.importance) || 3) * 0.085))) * 100,
      ) / 100;
      const radius = Math.round((3.4 + (Number(f.importance) || 3) * 0.65 + (Number(f.no_inject) ? 0.8 : 0)) * 10) / 10;
      const fgm = /^(?:(?:qq|wechat):)?group:(\d+)/i.exec(String(f.scope || ''));
      const fIsWc = String(f.scope || '').toLowerCase().startsWith('wechat:');
      const fGid = f.scope === 'global'
        ? 'global'
        : (fgm ? (fIsWc ? `wechat:${fgm[1]}` : fgm[1]) : cleanGid);

      if (addNode({
        id: fnid,
        type: 'fact',
        factId: f.id,
        label: String(f.content || '').slice(0, 26),
        content: f.content,
        category: f.category || '其他',
        factKey: f.fact_key || '',
        ownerUid: f.owner_uid || '',
        scope: f.scope || '',
        importance: Number(f.importance) || 3,
        hits: Number(f.hits) || 1,
        firstEraProtected: Boolean(f.first_era),
        clarityTier: clarity.tier,
        clarityLabel: clarity.label,
        retentionScore: clarity.retentionScore,
        noInject: Boolean(f.no_inject),
        brightness,
        radius,
        updatedAt: Number(f.updated_at) || Number(f.created_at) || 0,
      })) {
        const ownerNid = f.owner_uid
          ? (memberByUid.get(`${fGid}:${f.owner_uid}`) || memberByUid.get(`${fIsWc ? 'wc' : 'qq'}:${f.owner_uid}`) || memberByUid.get(f.owner_uid))
          : null;
        if (ownerNid) {
          addEdge(ownerNid, fnid, 'ownership', f.fact_key || f.category || '', 0.7);
        } else if (fGid && nodeMap.has(`group:${fGid}`)) {
          addEdge(`group:${fGid}`, fnid, 'ownership', f.category || '', 0.5);
        }

        const keyPrefix = f.fact_key ? String(f.fact_key).split('.')[0].trim() : '';
        const terms = new Set([
          ...(keyPrefix.length >= 2 ? [keyPrefix] : []),
          ...tokenizeMultilingual(f.content).filter((t) => t.length >= 2 && !STOP_TAGS.has(t)).slice(0, 6),
        ]);
        for (const t of terms) {
          const kwKey = `${fGid || ''}\u0000${t}`;
          if (!keywordToFactNodes.has(kwKey)) keywordToFactNodes.set(kwKey, { kw: t, fnids: [] });
          keywordToFactNodes.get(kwKey).fnids.push(fnid);
        }
      }
    }

    // 5. 日记与知识页星云节点
    const diaryPages = listWikiPages({
      scope: privCompatScopes[0] || (cleanGid ? formatProfileScope(cleanGid, '') : ''),
      kind: 'diary',
      includeDm: isPriv,
      limit: 10,
    });
    for (const d of diaryPages) {
      if (nodes.length >= maxTotalNodes) break;
      const wnid = `wiki:${d.wikiKey}`;
      const dgm = /^(?:(?:qq|wechat):)?group:(\d+)/i.exec(String(d.scope || ''));
      const dGid = dgm ? (String(d.scope).toLowerCase().startsWith('wechat:') ? `wechat:${dgm[1]}` : dgm[1]) : cleanGid;
      if (addNode({
        id: wnid,
        type: 'wiki',
        wikiKey: d.wikiKey,
        label: d.title,
        scope: d.scope,
        summary: String(d.markdown || '').slice(0, 220),
        brightness: 0.78,
        radius: 5.2,
        updatedAt: d.updatedAt,
      }) && dGid && nodeMap.has(`group:${dGid}`)) {
        addEdge(`group:${dGid}`, wnid, 'diary', '日记', 0.45);
      }
    }

    // 6. 猫的记忆「共享兴趣标签 / 罕见词」橙色弱连线（控制稀疏度，仅连接 2~4 个节点共有的高辨识度特征）
    let weakEdgeCount = 0;
    for (const [, list] of tagToMembers.entries()) {
      if (weakEdgeCount >= 28) break;
      if (list.length < 2 || list.length > 5) continue;
      for (let i = 0; i < list.length; i += 1) {
        for (let j = i + 1; j < list.length; j += 1) {
          if (weakEdgeCount >= 28) break;
          addEdge(list[i].nid, list[j].nid, 'shared_topic', `#${list[i].rawTag}`, 0.55);
          weakEdgeCount += 1;
        }
      }
    }
    for (const { kw, fnids } of keywordToFactNodes.values()) {
      if (weakEdgeCount >= 48) break;
      const uniq = [...new Set(fnids)];
      if (uniq.length < 2 || uniq.length > 3) continue;
      addEdge(uniq[0], uniq[1], 'shared_topic', kw, 0.38);
      weakEdgeCount += 1;
    }

    return {
      ok: true,
      groupId: cleanGid,
      nodes,
      edges,
      stats: {
        totalNodes: nodes.length,
        totalEdges: edges.length,
        members: nodes.filter((n) => n.type === 'member').length,
        facts: nodes.filter((n) => n.type === 'fact').length,
        wikis: nodes.filter((n) => n.type === 'wiki').length,
        relationEdges: edges.filter((e) => e.kind === 'relation').length,
        sharedTopicEdges: edges.filter((e) => e.kind === 'shared_topic').length,
      },
    };
  }

  /**
   * 冷启动回填：当 SQLite 记忆库尚为空时，将存量 social-v2.json 中的近期对话、群友印象与活跃话题导入 L0/L1/L2，
   * 并立即执行一次轻量整理提炼兴趣标签，避免升级后“群友画像”为空白。
   */
  function backfillFromSocialV2(conversations) {
    if (closed || !conversations) {
      return { skipped: true, eventsAdded: 0, factsAdded: 0, profilesAdded: 0, ranSleep: false };
    }
    // 兼容旧版私聊事件行：将早期 group_id='' 且 scope LIKE 'private:%' 的 L0 记录归位为 'private'
    try {
      db.prepare(`UPDATE raw_events SET group_id = 'private' WHERE group_id = '' AND scope LIKE 'private:%'`).run();
    } catch {}

    const entries = conversations instanceof Map
      ? [...conversations.entries()]
      : Object.entries(conversations || {});
    const rawCnt = Number(db.prepare(`SELECT COUNT(*) AS c FROM raw_events`).get()?.c) || 0;
    const profCnt = Number(db.prepare(`SELECT COUNT(*) AS c FROM member_profiles`).get()?.c) || 0;
    if (rawCnt > 0 || profCnt > 0) {
      // 已完成过冷启动导入：仍幂等检查并补录尚未建档的 private:* 私聊好友画像与缺失的 L0 消息
      let privateAdded = 0;
      for (const [rawKey, st] of entries) {
        if (!st || typeof st !== 'object') continue;
        const scope = String(rawKey || '').trim();
        const privM = /^(?:(?:qq|wechat):)?private:(\d+)/i.exec(scope);
        if (!privM) continue;
        const uid = privM[1];
        if (!uid) continue;
        const privGid = /^wechat:/i.test(scope) ? 'wechat:private' : 'private';
        const exists = db.prepare(`SELECT 1 FROM member_profiles WHERE group_id = ? AND user_id = ? LIMIT 1`).get(privGid, uid);
        if (exists) continue;
        const hasRaw = Boolean(db.prepare(`SELECT 1 FROM raw_events WHERE scope = ? LIMIT 1`).get(scope));
        const msgs = Array.isArray(st.recentMessages) ? st.recentMessages : [];
        let msgCount = 0;
        let interCount = 0;
        let lastSeenAt = 0;
        let lastNick = '';
        for (const m of msgs) {
          if (!m || typeof m !== 'object') continue;
          const txt = String(m.plain || m.text || '').trim();
          const sender = String(m.sender || '').trim();
          if (!hasRaw && txt) {
            recordEvent({
              scope,
              groupId: privGid,
              userId: m.userId != null ? String(m.userId) : uid,
              nickname: sender,
              text: txt,
              isSelf: Boolean(m.isSelf),
              isDirectToBot: Boolean(m.quoteTargetIsSelf),
              ts: Number(m.time) || Date.now(),
            });
          }
          if (!m.isSelf) {
            msgCount += 1;
            if (m.quoteTargetIsSelf) interCount += 1;
            const t = Number(m.time) || 0;
            if (t > lastSeenAt) lastSeenAt = t;
            if (sender) lastNick = sender;
          }
        }
        const affinity = msgCount + interCount * 2;
        if (msgCount > 0 || lastNick) {
          if (hasRaw) {
            const nowTs = Date.now();
            const warmCap = affCfg.enabled ? affCfg.passiveWarmupCap : 0;
            stmtUpsertActivity.run(privGid, uid, lastNick, interCount, warmCap, affinity, lastSeenAt || nowTs, nowTs, warmCap, warmCap, warmCap);
            if (msgCount > 1) {
              db.prepare(`UPDATE member_profiles SET msg_count = MAX(msg_count, ?) WHERE group_id = ? AND user_id = ?`)
                .run(msgCount, privGid, uid);
            }
          }
          privateAdded += 1;
        }
      }
      if (privateAdded > 0) {
        runSleepConsolidation();
        return { skipped: false, eventsAdded: 0, factsAdded: 0, profilesAdded: privateAdded, ranSleep: true };
      }
      return { skipped: true, eventsAdded: 0, factsAdded: 0, profilesAdded: 0, ranSleep: false };
    }

    let eventsAdded = 0;
    let factsAdded = 0;

    db.exec('BEGIN');
    try {
      for (const [rawKey, st] of entries) {
        if (!st || typeof st !== 'object') continue;
        const scope = String(rawKey || '').trim();
        if (!scope) continue;
        const isWcScope = /^wechat:/i.test(scope);
        const gm = /^(?:(?:qq|wechat):)?group:(\d+)/i.exec(scope);
        const pm = /^(?:(?:qq|wechat):)?private:(\d+)/i.exec(scope);
        const groupId = gm ? (isWcScope ? `wechat:${gm[1]}` : gm[1]) : (pm ? (isWcScope ? 'wechat:private' : 'private') : '');
        const nameToUid = new Map();

        const msgs = Array.isArray(st.recentMessages) ? st.recentMessages : [];
        for (const m of msgs) {
          if (!m || typeof m !== 'object') continue;
          const sender = String(m.sender || '').trim();
          const rawUid = m.userId != null ? String(m.userId) : (m.senderId != null ? String(m.senderId) : '');
          const digitsUid = rawUid.replace(/\D/g, '');
          if (sender && digitsUid) nameToUid.set(sender, digitsUid);
          const txt = String(m.plain || m.text || '').trim();
          if (!txt) continue;
          recordEvent({
            scope,
            groupId,
            userId: rawUid,
            nickname: sender,
            text: txt,
            isSelf: Boolean(m.isSelf),
            isDirectToBot: Boolean(m.quoteTargetIsSelf),
            ts: Number(m.time) || Date.now(),
          });
          eventsAdded += 1;
        }

        if (groupId && st.memberImpressions && typeof st.memberImpressions === 'object') {
          for (const [targetKey, imp] of Object.entries(st.memberImpressions)) {
            const targetName = String(targetKey || '').trim();
            if (!targetName || !imp || typeof imp !== 'object') continue;
            const resolvedUid = nameToUid.get(targetName) || targetName;
            const summary = Array.isArray(imp.traits)
              ? imp.traits.filter(Boolean).join('；')
              : String(imp.summary || imp.note || '').trim();
            const ok = upsertProfile({
              groupId,
              userId: resolvedUid,
              nickname: targetName,
              summary,
              nowMs: Number(imp.lastSeenAt) || Date.now(),
            });
            if (ok && Number(imp.interactionCount) > 0) {
              const uidResolved = String(resolvedUid).replace(/\D/g, '')
                || db.prepare(`SELECT user_id FROM member_profiles WHERE group_id = ? AND nickname = ? LIMIT 1`).get(groupId, targetName)?.user_id;
              if (uidResolved) {
                db.prepare(`UPDATE member_profiles SET interaction_count = MAX(interaction_count, ?) WHERE group_id = ? AND user_id = ?`)
                  .run(Number(imp.interactionCount) || 0, groupId, uidResolved);
              }
            }
          }
        }

        const topics = Array.isArray(st.activeTopics) ? st.activeTopics : [];
        for (const t of topics) {
          const textVal = typeof t === 'string' ? t.trim() : String(t?.text || '').trim();
          if (!textVal) continue;
          const res = addFact({
            scope,
            kind: 'topic',
            content: textVal,
            importance: 3,
            nowMs: Number(t?.lastMentionAt) || Date.now(),
          });
          if (res.ok && !res.merged) factsAdded += 1;
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }

    const profilesAdded = Number(db.prepare(`SELECT COUNT(*) AS c FROM member_profiles`).get()?.c) || 0;
    let ranSleep = false;
    if (eventsAdded > 0 || factsAdded > 0 || profilesAdded > 0) {
      runSleepConsolidation();
      ranSleep = true;
    }
    return { skipped: false, eventsAdded, factsAdded, profilesAdded, ranSleep };
  }

  try {
    if (affCfg.mergeAllUserAffection !== false) mergeAllUsersAffectionNow();
    else mergeOwnerAffectionNow();
  } catch {}

  function close() {
    if (closed) return;
    flushTraces();
    closed = true;
    pendingScan?.(null);
    reader?.terminate();
    reader = null;
    for (const cache of [pendingQueries, factVectors, recentEmbedQueryCache, profileHints, recentInjectionTracker, recallStmtCache, factBm25DocKeyCache, wordGraphCache]) cache.clear();
    try { db.close(); } catch {}
  }

  const episodes = createGroupEpisodes(db, log);
  return {
    dbPath,
    episodes,
    lastSleepTime: () => db.prepare('SELECT ran_at FROM sleep_runs ORDER BY id DESC LIMIT 1').get()?.ran_at || 0,
    getSchemaVersion,
    createHotBackup,
    recordEvent,
    recordSelfFactsFromReply,
    listSelfFacts,
    deleteSelfFact,
    addPromise,
    completePromise,
    cancelPromise,
    markPromiseNotified,
    listPromises,
    listDuePromises,
    addSpecialDay,
    removeSpecialDay,
    listSpecialDays,
    listUpcomingSpecialDays,
    getWordGraph,
    rebuildWordGraphForScope,
    pickDormantFact,
    clearRecentInjections,
    addFact,
    updateFact,
    archiveFact,
    restoreFact,
    undoSupersedeFact,
    deleteFact,
    upsertProfile,
    deleteProfile,
    listProfiles,
    listMemberEvents,
    searchHistory,
    getHistoryContext,
    listHistoryPage,
    upsertRelation,
    deleteRelation,
    getGroupMemory,
    saveGroupMemory,
    getGroupDetail,
    getMemberDetail,
    getMemberAffinity,
    collectMemberContextBundle,
    listConflicts,
    resolveConflict,
    consolidateMember,
    consolidateMemberAsync,
    flushBacklog,
    recall,
    recallAsync,
    touchRecalledFacts,
    getFirstOwnerAt: () => resolveFirstOwnerAt(resolveOwnerQq()),
    explainRecall,
    upsertFactEmbedding,
    getEmbeddingStats,
    syncMissingEmbeddings,
    buildPromptInjection,
    listRecentRecalls,
    getAffectionConfig,
    setAffectionConfig,
    mergeOwnerAffectionNow,
    mergeAllUsersAffectionNow,
    setMemberAffection,
    applyAffectionDelta,
    listAffectionLogs,
    getAffectionOverview,
    getWatermark,
    setWatermark,
    listWatermarks,
    runSleepConsolidation,
    runSleepConsolidationAsync,
    enqueueDlq,
    listDlq,
    getDlqStats,
    replayDlqItem,
    replayAllPendingDlq,
    discardDlqItem,
    getWikiPage,
    listWikiPages,
    rebuildWikiPages,
    getArchiveIndex,
    getStarMapGraph,
    backfillFromSocialV2,
    getOverview,
    close,
  };
}
