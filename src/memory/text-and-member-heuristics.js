/**
 * 猫的记忆 — 文本分词、防回音壁防火墙、群友兴趣/别名/事实启发式提取与名片清洗 (src/memory/text-and-member-heuristics.js)
 */
import { tokenizeMultilingual } from '../bm25-search.js';
import { SENSITIVE_RE } from '../sensitive.js';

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

export const TRIVIAL_NOISE_RE = /^(?:[哈啊哦嗯哼啧呃额呵嘿嘻呀哇草艹卧槽牛批6？?！!。.、,~～]+|好的|收到|行吧|可以|确实|谢谢|晚安|早安|哈哈+|111+|[\d\s\p{P}]+)$/iu;

/**
 * 写入质量门控：拒绝过短水词、纯标点与含敏感凭据/路径的内容。
 */
export const BOT_SELF_SPECULATION_RE = /(?:\[Bot提问(?:参考|上下文)-[^\]]*\]|我猜你|本喵猜|本猫猜|本喵觉得|本猫觉得|瞎猜|八成是|多半在|口胡|哼，才不是|喵呜~)/i;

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

export function jaccardBigram(a, b) {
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

export const STOP_TAGS = new Set([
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

export const AUTO_RULE_RELATIONS = new Set([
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

export function isCleanTagToken(raw) {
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

export function extractInterestTagsFromTexts(texts = [], limit = 6) {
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
export function extractNicknameRoots(nickname = '') {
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
export function extractMemberAliasesFromContext({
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
export function computeMemberBehaviorStats({ ownEvents = [], contextEvents = [], uid = '' } = {}) {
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

export function summarizeActiveTimeSlot(timestamps = []) {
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

export function normalizeProfileGroupId(v) {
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
