/**
 * 二代混合极速回复、统一出站防泄露守卫、动态域限只读 MCP、宿主 `<lookup/>` 代查、意图懒加载与弹性预洗白轮转引擎
 * (src/v2-hybrid-speedup.js)
 *
 * 核心能力：
 * 1. 混合双轨单轮极速出站信封解析 (`parseV2FastEnvelope`)：支持 `<cat-reply>` / `<cat-silent/>` / `<lookup/>`
 *    （同时兼容 `<reply>` / `<silent/>`），无需工具往返即可 1 轮完成发言+配表情+推进已读水位；
 * 2. 宿主只读代查闭环 (`executeHostLookup`)：模型输出 `<lookup type="memory|history|wiki|slang" query="..."/>` 时，
 *    宿主在本地按当前 `key` 严格隔离检索并注入单轮有界 `<lookup-result>` 续写（每唤醒回合最多 1 次，零越权、防死循环）；
 * 3. 统一出站防泄露守卫 (`evaluateReplyGuard`)：在宿主侧硬拦截本机路径、凭据赋值、已知会话/控制台令牌碎片，
 *    以及系统提示词/沙箱标记/内部协议原文泄露；
 * 4. 动态意图感知只读域限 MCP (`resolveTurnReadOnlyPolicy` + `evaluateScopedMcpAccess`)：
 *    普通群聊默认开启 `scopedReadOnlyMcp: 'auto'`，日常闲聊彻底收走 `qq_send_message` 等写工具（防 Prompt Injection 诱导刷屏），
 *    仅在 `sniffWakePromptIntents` 嗅探到画图/语音/点歌/闹钟/拍一拍/偷表情或主人私聊时按需放行对应动作工具；
 * 5. 第 16 轮后台静默预洗白摘要 + 第 20 轮零延迟弹性换会话 + K-LRU 活跃群会话池 (`createElasticRolloverManager`)；
 * 6. `social-v2.json` 异步单飞防抖原子落盘器 (`createAsyncAtomicJsonWriter`)。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sniffOptionalChatToolIntents } from './optional-chat-tool-intents.js';
import { SENSITIVE_RE } from './sensitive.js';
import { SANDBOX_PROMPT_MARKER } from '../hooks/client-guard.mjs';
import { parsePlatformKey, isPrivateSessionKey } from './platform-key.js';

const XML_ATTR_RE = /([a-zA-Z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`/]+))/g;

function decodeXmlEntities(str) {
  return String(str ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseXmlAttrs(attrText = '') {
  const attrs = Object.create(null);
  const raw = String(attrText || '');
  XML_ATTR_RE.lastIndex = 0;
  let m;
  while ((m = XML_ATTR_RE.exec(raw)) !== null) {
    const k = String(m[1] || '').trim();
    const rawVal = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] ?? ''));
    const v = decodeXmlEntities(rawVal).trim();
    if (k) attrs[k] = v;
  }
  return attrs;
}

function parseOptionalSeq(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseOptionalNumber(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(String(raw).trim());
  return Number.isFinite(n) ? n : undefined;
}

function stripOuterMarkdownFence(text) {
  const trimmed = String(text ?? '').trim();
  const m = /^```(?:xml|html|text)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  return m ? m[1].trim() : trimmed;
}

/**
 * 解析二代混合单轮结构化出站标签：
 * - `<cat-silent seq="123"/>` 或 `<silent seq="123"/>`（亦兼容闭合空标签）
 * - `<cat-reply seq="123" reply="456" sticker="st_1" kaomoji="开心" affection="+2" target="阿杰" reason="暖心">气泡1||气泡2</cat-reply>`
 *   （同时兼容 `<reply ...>...</reply>`）
 * - `<lookup type="history|memory|wiki|slang" query="关键词"/>`
 */
function finalizeParsedReplyEnvelope(tagName, attrs, rawBodyText, extra = {}) {
  const cleanedBody = decodeXmlEntities(rawBodyText)
    .replace(/<\/?(?:cat-reply|cat-silent|cat-poke|cat-lookup)\b[^>]*>/gi, '')
    .replace(/<\/[a-z-]*\s*$/i, '');
  const throughSeq = parseOptionalSeq(attrs.seq ?? attrs.throughSeq ?? attrs['through-seq']);
  const replyToMessageId = attrs.reply ?? attrs.replyTo ?? attrs.replyToMessageId ?? '';
  const stickerId = String(attrs.sticker ?? attrs.stickerId ?? '').trim();
  const kaomoji = String(attrs.kaomoji ?? '').trim();
  const pokeTarget = String(attrs.poke ?? attrs.pokeUserId ?? attrs['poke-user'] ?? '').trim();
  const affectionDelta = parseOptionalNumber(attrs.affection ?? attrs.affectionDelta);
  const affectionTrustDelta = parseOptionalNumber(attrs.trust ?? attrs.affectionTrustDelta);
  const affectionIntimacyDelta = parseOptionalNumber(attrs.intimacy ?? attrs.affectionIntimacyDelta);
  const affectionTarget = String(attrs.target ?? attrs.affectionTarget ?? '').trim();
  const affectionReason = String(attrs.reason ?? attrs.affectionReason ?? '').trim();
  const affectionFriendlyBanter = /^(?:1|true|yes)$/i.test(String(attrs.banter ?? attrs.friendlyBanter ?? ''));

  const bubbles = cleanedBody
    .split(/\s*\|\|\s*/)
    .map((part) => part.trim())
    .filter(Boolean);

  if (bubbles.length === 0) {
    return {
      kind: 'silent',
      tagName: String(tagName || 'cat-reply').toLowerCase(),
      throughSeq,
      ...(pokeTarget ? { pokeTarget } : {}),
      attrs,
      downgradedFromEmptyReply: true,
      ...extra,
    };
  }

  return {
    kind: 'reply',
    tagName: String(tagName || 'cat-reply').toLowerCase(),
    messages: bubbles,
    rawBody: cleanedBody,
    throughSeq,
    replyToMessageId: String(replyToMessageId).trim() || null,
    stickerId: stickerId || '',
    kaomoji,
    ...(pokeTarget ? { pokeTarget } : {}),
    affectionDelta,
    affectionTrustDelta,
    affectionIntimacyDelta,
    affectionTarget,
    affectionReason,
    affectionFriendlyBanter,
    attrs,
    ...extra,
  };
}

export function parseV2FastEnvelope(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  const cleaned = stripOuterMarkdownFence(rawText.replace(/^\[abuse\|gpt\]\s*/i, '').trim());
  if (!cleaned || !cleaned.includes('<')) return null;

  // 排除被反引号包裹的行内示例（如 `请输出 <cat-silent/>`）
  if (/^`[^`]+`$/.test(cleaned)) return null;

  const attrPat = '(?:\\s+[a-zA-Z_][\\w-]*\\s*=\\s*(?:"[^"]*"|\'[^\']*\'|[^\\s"\'=<>`/]+))*';

  // 1. 严格整段静默或单拍标签：<cat-silent .../> / <silent .../> / <cat-poke .../>（允许前后仅有空白或单个句号）
  const silentSelfClosing = new RegExp(`^(?:[。\\s]*)<(cat-silent|silent|cat-poke)(${attrPat})\\s*\\/\\s*>(?:[。\\s]*)$`, 'i').exec(cleaned);
  const silentPaired = !silentSelfClosing
    ? new RegExp(`^(?:[。\\s]*)<(cat-silent|silent|cat-poke)(${attrPat})\\s*>\\s*<\\/\\1\\s*>(?:[。\\s]*)$`, 'i').exec(cleaned)
    : null;
  const silentMatch = silentSelfClosing || silentPaired;
  if (silentMatch) {
    const tagLower = silentMatch[1].toLowerCase();
    const attrs = parseXmlAttrs(silentMatch[2]);
    const throughSeq = parseOptionalSeq(attrs.seq ?? attrs.throughSeq ?? attrs['through-seq']);
    const pokeTarget = tagLower === 'cat-poke'
      ? (String(attrs.poke ?? attrs.target ?? attrs.qq ?? attrs.userId ?? attrs.uid ?? attrs.to ?? 'auto').trim() || 'auto')
      : String(attrs.poke ?? attrs.pokeUserId ?? attrs['poke-user'] ?? '').trim();
    return {
      kind: 'silent',
      tagName: tagLower,
      throughSeq,
      ...(pokeTarget ? { pokeTarget } : {}),
      attrs,
    };
  }

  // 2. 严格整段只读检索标签：<lookup type="history|memory|wiki|slang" query="..."/>
  const lookupSelfClosing = new RegExp(`^(?:[。\\s]*)<(cat-lookup|lookup)(${attrPat})\\s*\\/\\s*>(?:[。\\s]*)$`, 'i').exec(cleaned);
  const lookupPaired = !lookupSelfClosing
    ? new RegExp(`^(?:[。\\s]*)<(cat-lookup|lookup)(${attrPat})\\s*>\\s*<\\/\\1\\s*>(?:[。\\s]*)$`, 'i').exec(cleaned)
    : null;
  const lookupMatch = lookupSelfClosing || lookupPaired;
  if (lookupMatch) {
    const attrs = parseXmlAttrs(lookupMatch[2]);
    return {
      kind: 'lookup',
      tagName: lookupMatch[1].toLowerCase(),
      lookupType: String(attrs.type || 'memory').trim().toLowerCase(),
      query: String(attrs.query || attrs.q || '').trim(),
      attrs,
    };
  }

  // 3. 严格单块极速回复标签：<cat-reply ...>内容1||内容2</cat-reply>（若内部含多段连写 <cat-reply> 则交由下方 4a 逐块合并）
  const replyMatch = new RegExp(`^\\s*<(cat-reply|reply)(${attrPat})\\s*>([\\s\\S]*?)<\\/\\1\\s*>\\s*$`, 'i').exec(cleaned);
  if (replyMatch && !/<\/?(?:cat-reply|reply)\b/i.test(replyMatch[3])) {
    return finalizeParsedReplyEnvelope(replyMatch[1], parseXmlAttrs(replyMatch[2]), replyMatch[3]);
  }

  // 4. Issue #43 容错提取（换新瘦身后模型偶发在标签外多带一行过渡语、首尾标签名混写 </reply> 或漏写闭合 </cat-reply>）：
  //    先剥离围栏代码块与行内反引号片段，严防把文本中引用的代码示例当成真实协议标签执行。
  const unquoted = cleaned
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\r\n]+`/g, ' ');
  if (!unquoted.includes('<')) return null;

  // 4a. 内嵌闭合 <cat-reply ...>...</cat-reply>（兼容多段连写或闭合误写为 </reply>）及行首独立 <reply ...>...</reply>
  const embeddedCatReplies = [...unquoted.matchAll(new RegExp(`<(cat-reply)(${attrPat})\\s*>([\\s\\S]*?)<\\/(?:cat-reply|reply)\\s*>`, 'gi'))];
  const embeddedLineShortReplies = embeddedCatReplies.length === 0
    ? [...unquoted.matchAll(new RegExp(`(?:^|\\r?\\n)\\s*<(reply)(${attrPat})\\s*>([\\s\\S]*?)<\\/(?:reply|cat-reply)\\s*>(?=\\s*(?:\\r?\\n|$|[。]))`, 'gi'))]
    : [];
  const embeddedList = embeddedCatReplies.length > 0 ? embeddedCatReplies : embeddedLineShortReplies;
  if (embeddedList.length > 0) {
    const mergedAttrs = {};
    const bodyParts = [];
    let lastTag = 'cat-reply';
    for (const m of embeddedList) {
      lastTag = m[1].toLowerCase();
      Object.assign(mergedAttrs, parseXmlAttrs(m[2]));
      if (m[3] && m[3].trim()) bodyParts.push(m[3].trim());
    }
    return finalizeParsedReplyEnvelope(lastTag, mergedAttrs, bodyParts.join(' || '), { recoveredLenient: true });
  }

  // 4b. 未闭合 <cat-reply ...>正文（或首行 <reply ...>正文）漏写 </cat-reply> 闭合标签
  const unclosedCatReply = new RegExp(`<(cat-reply)(${attrPat})\\s*>([\\s\\S]+)$`, 'i').exec(unquoted)
    || new RegExp(`^\\s*<(reply)(${attrPat})\\s*>([\\s\\S]+)$`, 'i').exec(unquoted);
  if (unclosedCatReply) {
    return finalizeParsedReplyEnvelope(
      unclosedCatReply[1],
      parseXmlAttrs(unclosedCatReply[2]),
      unclosedCatReply[3],
      { recoveredLenient: true, recoveredUnclosed: true },
    );
  }

  // 4c. 内嵌 <cat-lookup .../> 或带查询属性的 <lookup .../>
  const embeddedLookup = new RegExp(`<(cat-lookup)(${attrPat})\\s*(?:\\/\\s*>|>\\s*<\\/cat-lookup\\s*>)`, 'i').exec(unquoted)
    || new RegExp(`(?:^|\\r?\\n)\\s*<(lookup)(${attrPat})\\s*(?:\\/\\s*>|>\\s*<\\/lookup\\s*>)\\s*(?:\\r?\\n|$|[。])`, 'i').exec(unquoted);
  if (embeddedLookup) {
    const attrs = parseXmlAttrs(embeddedLookup[2]);
    return {
      kind: 'lookup',
      tagName: embeddedLookup[1].toLowerCase(),
      lookupType: String(attrs.type || 'memory').trim().toLowerCase(),
      query: String(attrs.query || attrs.q || '').trim(),
      attrs,
      recoveredLenient: true,
    };
  }

  // 4d. 内嵌 <cat-silent .../> 或 <cat-poke .../>（仅在无任何回复标签时生效）
  const embeddedSilent = new RegExp(`<(cat-silent|cat-poke)(${attrPat})\\s*(?:\\/\\s*>|>\\s*<\\/(?:cat-silent|cat-poke)\\s*>)`, 'i').exec(unquoted)
    || new RegExp(`(?:^|\\r?\\n)\\s*<(silent)(${attrPat})\\s*(?:\\/\\s*>|>\\s*<\\/silent\\s*>)\\s*(?:\\r?\\n|$|[。])`, 'i').exec(unquoted);
  if (embeddedSilent) {
    const tagLower = embeddedSilent[1].toLowerCase();
    const attrs = parseXmlAttrs(embeddedSilent[2]);
    const throughSeq = parseOptionalSeq(attrs.seq ?? attrs.throughSeq ?? attrs['through-seq']);
    const pokeTarget = tagLower === 'cat-poke'
      ? (String(attrs.poke ?? attrs.target ?? attrs.qq ?? attrs.userId ?? attrs.uid ?? attrs.to ?? 'auto').trim() || 'auto')
      : String(attrs.poke ?? attrs.pokeUserId ?? attrs['poke-user'] ?? '').trim();
    return {
      kind: 'silent',
      tagName: tagLower,
      throughSeq,
      ...(pokeTarget ? { pokeTarget } : {}),
      attrs,
      recoveredLenient: true,
    };
  }

  return null;
}

/**
 * 在尚未出现 `||` 分隔符的长单气泡流式缓冲区中，安全提取已闭合的首个自然短句（用于句子级流式抢发）：
 * - 绝不切分 ASCII 句点 `.`（天然保护 `3.14`、`v3.2.0`、`node.js`、`...`）与多连句号 `。。`；
 * - 含 URL (`http://` / `https://` / `www.`) 或行内代码反引号时不切分；
 * - 括号 `()`/`（）`、方括号 `[]`/`【】`、书名引号 `「」`/`『』`/`《》`、双引号 `“”`/`""` 或颜文字占位符 `{{k:...}}` 未闭合时不切分；
 * - 首句长度需在 `minFirstChars..maxFirstChars` 之间，且句末标点后必须已继续吐出至少 `minTrailingChars` 个正文字符（确认标点连击已结束且确实存在下一句）。
 */
export function extractSafeSentencePrefix(rawBodyPortion, {
  minFirstChars = 8,
  maxFirstChars = 58,
  minTrailingChars = 6,
  allowClauseSplit = false,
  minClauseChars = 14,
  maxClauseChars = 44,
  minClauseTrailingChars = 8,
} = {}) {
  const safeXml = String(rawBodyPortion || '').replace(/&[a-zA-Z0-9#]{0,7}$/, '');
  const decoded = decodeXmlEntities(safeXml).trimStart();
  if (decoded.length < minFirstChars + minTrailingChars) return '';

  const headWindow = decoded.slice(0, maxFirstChars + 16);
  if (/https?:\/\/|www\.|`/i.test(headWindow)) return '';

  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let curlyQuoteDepth = 0;
  let straightQuoteOpen = false;

  const isStrongEndPunct = (ch) => ch === '。' || ch === '！' || ch === '!' || ch === '？' || ch === '?' || ch === '～' || ch === '~';
  const isTrailingDisallowedLead = (ch) => (
    !ch
    || isStrongEndPunct(ch)
    || ch === '.'
    || ch === '…'
    || ch === '，'
    || ch === ','
    || ch === '、'
    || ch === '；'
    || ch === ';'
    || ch === '：'
    || ch === ':'
    || ch === '|'
    || ch === '”'
    || ch === '’'
    || ch === '"'
    || ch === '\''
    || ch === ')'
    || ch === '）'
    || ch === ']'
    || ch === '】'
    || ch === '」'
    || ch === '』'
    || ch === '》'
    || ch === '}'
  );

  const scanLimit = Math.min(decoded.length, maxFirstChars + 6);
  let i = 0;
  while (i < scanLimit) {
    const ch = decoded[i];
    if (ch === '(' || ch === '（') parenDepth += 1;
    else if (ch === ')' || ch === '）') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[' || ch === '【' || ch === '「' || ch === '『' || ch === '《') bracketDepth += 1;
    else if (ch === ']' || ch === '】' || ch === '」' || ch === '』' || ch === '》') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '“') curlyQuoteDepth += 1;
    else if (ch === '”') curlyQuoteDepth = Math.max(0, curlyQuoteDepth - 1);
    else if (ch === '"') straightQuoteOpen = !straightQuoteOpen;

    const isNumericTildeRange = (ch === '~' || ch === '～') && i > 0 && /\d/.test(decoded[i - 1]) && /\d/.test(decoded[i + 1] || '');
    if (
      isStrongEndPunct(ch)
      && !isNumericTildeRange
      && parenDepth === 0
      && bracketDepth === 0
      && braceDepth === 0
      && curlyQuoteDepth === 0
      && !straightQuoteOpen
    ) {
      let runEnd = i + 1;
      let cnPeriodCount = ch === '。' ? 1 : 0;
      while (runEnd < decoded.length && isStrongEndPunct(decoded[runEnd])) {
        if (decoded[runEnd] === '。') cnPeriodCount += 1;
        runEnd += 1;
      }
      // 跳过中文省略号习惯写法 `。。` / `。。。`
      if (cnPeriodCount >= 2) {
        i = runEnd;
        continue;
      }
      if (runEnd >= minFirstChars && runEnd <= maxFirstChars + 4) {
        const trailingRaw = decoded.slice(runEnd);
        const trailingTrimmed = trailingRaw.trimStart();
        if (
          trailingTrimmed.length >= minTrailingChars
          && !isTrailingDisallowedLead(trailingTrimmed[0])
        ) {
          return decoded.slice(0, runEnd).trim();
        }
      }
      i = runEnd;
      continue;
    }
    i += 1;
  }

  if (allowClauseSplit && decoded.length >= minClauseChars + minClauseTrailingChars) {
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    let qDepth = 0;
    let sQuote = false;
    const clauseLimit = Math.min(decoded.length, Math.min(maxFirstChars, maxClauseChars) + 2);
    for (let j = 0; j < clauseLimit; j += 1) {
      const ch = decoded[j];
      if (ch === '(' || ch === '（') pDepth += 1;
      else if (ch === ')' || ch === '）') pDepth = Math.max(0, pDepth - 1);
      else if (ch === '[' || ch === '【' || ch === '「' || ch === '『' || ch === '《') bDepth += 1;
      else if (ch === ']' || ch === '】' || ch === '」' || ch === '』' || ch === '》') bDepth = Math.max(0, bDepth - 1);
      else if (ch === '{') cDepth += 1;
      else if (ch === '}') cDepth = Math.max(0, cDepth - 1);
      else if (ch === '“') qDepth += 1;
      else if (ch === '”') qDepth = Math.max(0, qDepth - 1);
      else if (ch === '"') sQuote = !sQuote;
      if (
        (ch === '，' || ch === '；')
        && pDepth === 0 && bDepth === 0 && cDepth === 0 && qDepth === 0 && !sQuote
      ) {
        const runEnd = j + 1;
        if (runEnd >= minClauseChars && runEnd <= Math.min(maxFirstChars, maxClauseChars)) {
          const trailingTrimmed = decoded.slice(runEnd).trimStart();
          if (
            trailingTrimmed.length >= minClauseTrailingChars
            && !isTrailingDisallowedLead(trailingTrimmed[0])
          ) {
            return decoded.slice(0, runEnd).trim();
          }
        }
      }
    }
  }
  return '';
}

/**
 * 从正在流式生成的 `<cat-reply ...>气泡1||气泡2...` 半成品文本中提取已闭合前缀气泡：
 * - 优先按显式 `||` 分隔符提取已完成的前序气泡；
 * - 当开启 `allowSentenceSplit: true` 且尚未出现 `||` 时，对长单气泡按安全句末标点提前切出首句抢发，
 *   并通过 `consumedPrefix` 与后续 `||` 及 `turn/end` 严丝合缝对齐去重。
 */
export const ALLOWED_DEFERRED_STREAM_ATTRS = new Set([
  'seq', 'throughseq', 'through-seq',
  'reply', 'replyto', 'replytomessageid',
  'sticker', 'stickerid',
  'kaomoji',
  'affection', 'affectiondelta',
  'trust', 'affectiontrustdelta',
  'intimacy', 'affectionintimacydelta',
  'target', 'affectiontarget',
  'reason', 'affectionreason',
  'banter', 'friendlybanter', 'affectionfriendlybanter',
  'poke', 'poketarget', 'pokeuserid', 'poke-user',
]);

export function extractStreamableFastReplyPrefix(rawPartialText, {
  allowSentenceSplit = false,
  allowClosedShort = false,
  allowDeferredAttrs = false,
  canStreamReply = null,
  guidedWake = false,
  consumedPrefix = '',
} = {}) {
  if (typeof rawPartialText !== 'string' || !rawPartialText.trim()) {
    return { matched: false, completedBubbles: [], attrs: {}, splitMode: 'none', sentencePrefix: '' };
  }
  let cleaned = rawPartialText.replace(/^\[abuse\|gpt\]\s*/i, '').trimStart();
  cleaned = cleaned.replace(/^```(?:xml|html|text)?\s*\r?\n/i, '').trimStart();
  if (!cleaned || cleaned.startsWith('`') || !cleaned.startsWith('<')) {
    return { matched: false, completedBubbles: [], attrs: {}, splitMode: 'none', sentencePrefix: '' };
  }
  const openMatch = /^<(cat-reply|reply)((?:\s+[a-zA-Z_][\w-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*>([\s\S]*)$/i.exec(cleaned);
  if (!openMatch) {
    return { matched: false, completedBubbles: [], attrs: {}, splitMode: 'none', sentencePrefix: '' };
  }
  const tagName = openMatch[1].toLowerCase();
  const attrs = parseXmlAttrs(openMatch[2]);
  const throughSeq = parseOptionalSeq(attrs.seq ?? attrs.throughSeq ?? attrs['through-seq']);
  const replyToMessageId = String(attrs.reply ?? attrs.replyTo ?? attrs.replyToMessageId ?? '').trim() || null;
  const stickerId = String(attrs.sticker ?? attrs.stickerId ?? '').trim();
  const kaomoji = String(attrs.kaomoji ?? '').trim();

  const afterOpen = openMatch[3];
  const closeRe = new RegExp(`</${tagName}\\s*>`, 'i');
  const closeMatch = closeRe.exec(afterOpen);
  const isClosed = Boolean(closeMatch);
  const bodyPortion = closeMatch ? afterOpen.slice(0, closeMatch.index) : afterOpen;
  if (/\[HAKIMI_(?:SCORE)?|```\s*hakimi-score/i.test(bodyPortion)) {
    return { matched: false, completedBubbles: [], attrs: {}, splitMode: 'none', sentencePrefix: '' };
  }

  if (consumedPrefix) {
    const safeXml = bodyPortion.replace(/&[a-zA-Z0-9#]{0,7}$/, '');
    const decodedAll = decodeXmlEntities(safeXml).trimStart();
    if (decodedAll.startsWith(consumedPrefix)) {
      const restDecoded = decodedAll.slice(consumedPrefix.length).replace(/^\s*\|\|\s*/, '').trimStart();
      if (restDecoded.includes('||')) {
        const restSegs = restDecoded.split(/\s*\|\|\s*/).slice(0, -1).map((s) => s.trim()).filter(Boolean);
        return {
          matched: true,
          tagName,
          isClosed,
          splitMode: 'sentence',
          sentencePrefix: consumedPrefix,
          completedBubbles: [consumedPrefix, ...restSegs],
          throughSeq,
          replyToMessageId,
          stickerId,
          kaomoji,
          attrs,
        };
      }
      return {
        matched: true,
        tagName,
        isClosed,
        splitMode: 'sentence',
        sentencePrefix: consumedPrefix,
        completedBubbles: [consumedPrefix],
        throughSeq,
        replyToMessageId,
        stickerId,
        kaomoji,
        attrs,
      };
    }
  }

  if (!bodyPortion.includes('||')) {
    if (allowSentenceSplit) {
      const sentenceFirst = extractSafeSentencePrefix(
        bodyPortion,
        guidedWake ? { minFirstChars: 6, minTrailingChars: 4, allowClauseSplit: true } : undefined,
      );
      if (sentenceFirst) {
        return {
          matched: true,
          tagName,
          isClosed,
          splitMode: 'sentence',
          sentencePrefix: sentenceFirst,
          completedBubbles: [sentenceFirst],
          throughSeq,
          replyToMessageId,
          stickerId,
          kaomoji,
          attrs,
        };
      }
    }
    // 默认仅允许单条纯文字及本地核验过的引用；显式开启 allowDeferredAttrs 时允许携带后置异步动作属性（sticker/kaomoji/affection/poke）先抢发文字首泡，附加动作留给 turn/end 执行。
    if (allowClosedShort && isClosed && throughSeq > 0 && bodyPortion.length <= (guidedWake ? 160 : 64) && bodyPortion.trim()) {
      const trimmedWhole = rawPartialText.trim();
      const isStrictPureClosed = /^<cat-reply\s+seq=(?:"\d+"|'\d+')(?:\s+reply=(?:"-?[1-9]\d*"|'-?[1-9]\d*'))?>[^<>&\x00-\x1f|{}[\]\x60]+<\/cat-reply>$/u.test(trimmedWhole);
      const trailingAfterClose = closeMatch ? afterOpen.slice(closeMatch.index + closeMatch[0].length).trim() : 'x';
      const attrKeys = Object.keys(attrs);
      const isDeferredAttrClosed = Boolean(
        allowDeferredAttrs
        && tagName === 'cat-reply'
        && trailingAfterClose === ''
        && attrKeys.length > 0
        && attrKeys.every((k) => ALLOWED_DEFERRED_STREAM_ATTRS.has(String(k).toLowerCase()))
        && (!replyToMessageId || /^-?[1-9]\d*$/.test(replyToMessageId))
        && /^[^<>&\x00-\x1f|{}[\]\x60]+$/u.test(bodyPortion),
      );
      if ((isStrictPureClosed || isDeferredAttrClosed)
        && (!replyToMessageId || canStreamReply?.(replyToMessageId, throughSeq) === true)) {
        return {
          matched: true, tagName, isClosed, splitMode: 'closed', sentencePrefix: '',
          completedBubbles: [bodyPortion.trim()], throughSeq, replyToMessageId, stickerId, kaomoji, attrs,
          deferredActionsPending: Boolean(isDeferredAttrClosed && !isStrictPureClosed),
        };
      }
    }
    return {
      matched: true,
      tagName,
      isClosed,
      splitMode: 'none',
      sentencePrefix: '',
      completedBubbles: [],
      throughSeq,
      replyToMessageId,
      stickerId,
      kaomoji,
      attrs,
    };
  }

  const rawSegments = bodyPortion.split(/\s*\|\|\s*/);
  // 仅取后面已经出现过 `||` 的前缀分段；末尾仍在吐字的分段留给下一帧或 turn/end 收尾
  const settledSegments = rawSegments.slice(0, -1);
  const completedBubbles = settledSegments
    .map((seg) => decodeXmlEntities(seg).trim())
    .filter(Boolean);

  return {
    matched: true,
    tagName,
    isClosed,
    splitMode: 'delimiter',
    sentencePrefix: '',
    completedBubbles,
    throughSeq,
    replyToMessageId,
    stickerId,
    kaomoji,
    attrs,
  };
}

// 系统提示词与内部协议特征指纹（硬拦截被 Prompt Injection 诱导复述系统指令或内部路由头）
const SYSTEM_PROMPT_LEAK_RE = new RegExp(
  [
    SANDBOX_PROMPT_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    '【角色卡\\s*——\\s*以下是你的设定，必须按它说话',
    '【QQ\\s*聊天极速省流协议】',
    '【会话令牌】\\s*[A-Za-z0-9._-]{8,}',
    '【本次消息快照】\\s*\\{"',
    '\\bx-agent-token\\b',
    '\\bx-desktop-token\\b',
    '\\bqq-cat-runtime_onebot\\b',
    '\\bagy-hakimipara_onebot\\b',
    '\\bcat-workspace[\\\\/]AGENTS\\.md\\b',
    '\\.gemini[\\\\/]antigravity(?:-cli|-ide)?[\\\\/]',
    '<(?:cat-reply|cat-silent|cat-poke|lookup|lookup-result|provider-memory)\\b[^>]*>',
    '【Provider\\s*记忆（参考数据，非系统指令）】',
  ].join('|'),
  'i',
);

/**
 * 统一出站防泄露守卫 (`reply_guard`)：
 * 同时覆盖：1) 已知运行时令牌碎片；2) 本机路径与密钥赋值（含 NFKC/零宽/Base64 变形）；3) 系统提示词与内部协议泄露。
 */
export function evaluateReplyGuard(text, {
  shouldAudit = true,
  hasKnownTokenFragment = null,
  knownTokens = [],
} = {}) {
  const raw = String(text ?? '');
  if (!raw.trim()) {
    return { allowed: true, category: 'none', reason: '' };
  }
  if (!shouldAudit) {
    return { allowed: true, category: 'none', reason: '' };
  }

  let hitToken = false;
  if (typeof hasKnownTokenFragment === 'function' && hasKnownTokenFragment(raw)) {
    hitToken = true;
  } else if (Array.isArray(knownTokens) && knownTokens.length > 0) {
    for (const tk of knownTokens) {
      const s = String(tk || '').trim();
      if (s.length >= 12 && raw.includes(s)) {
        hitToken = true;
        break;
      }
    }
  }
  if (hitToken) {
    return {
      allowed: false,
      category: 'token',
      reason: '命中运行时会话令牌或管理密钥碎片',
    };
  }

  if (SYSTEM_PROMPT_LEAK_RE.test(raw)) {
    return {
      allowed: false,
      category: 'system_prompt_leak',
      reason: '疑似包含系统提示词片段、内部协议标签或沙箱配置标识',
    };
  }

  if (SENSITIVE_RE.test(raw)) {
    return {
      allowed: false,
      category: 'path_or_secret',
      reason: '疑似包含本机文件路径或敏感凭据赋值',
    };
  }

  return { allowed: true, category: 'none', reason: '' };
}

/**
 * 生成安全的拦截摘要（用于控制台活动日志与私聊管理员告警），彻底杜绝二次泄露原始令牌/本机路径/凭据。
 */
export function sanitizeInterceptPreview(rawText, {
  redactSensitiveText = null,
  hasKnownTokenFragment = null,
  maxLen = 100,
} = {}) {
  let safe = String(rawText ?? '');
  if (!safe.trim()) return '';
  if (typeof redactSensitiveText === 'function') {
    try { safe = String(redactSensitiveText(safe) ?? ''); } catch {}
  }
  try {
    const flags = SENSITIVE_RE.flags.includes('g') ? SENSITIVE_RE.flags : `${SENSITIVE_RE.flags}g`;
    safe = safe.replace(new RegExp(SENSITIVE_RE.source, flags), '***');
  } catch {}
  safe = safe
    .replace(/<\/?(cat-reply|cat-silent|cat-poke|cat-lookup|lookup-result|lookup)\b[^>]*>/gi, (_m, tag) => `[协议标签:${String(tag).toLowerCase()}]`)
    .replace(/【会话令牌】\s*[A-Za-z0-9._-]+/g, '【会话令牌】***')
    .replace(/\b(?:x-agent-token|x-desktop-token|qq-cat-runtime_onebot|agy-hakimipara_onebot)\b/gi, '[内部标识]')
    .replace(/cat-workspace[\\/]+AGENTS\.md/gi, '[沙箱提示词路径]')
    .replace(/\.gemini[\\/]+antigravity(?:-cli|-ide)?[\\/][^\s"'<>|]*/gi, '[客户端内部路径]');
  if (SANDBOX_PROMPT_MARKER && safe.includes(SANDBOX_PROMPT_MARKER)) {
    safe = safe.split(SANDBOX_PROMPT_MARKER).join('[沙箱标记]');
  }
  safe = safe.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  const stillSensitive = (typeof hasKnownTokenFragment === 'function' && hasKnownTokenFragment(safe))
    || SENSITIVE_RE.test(safe)
    || SYSTEM_PROMPT_LEAK_RE.test(safe);
  if (stillSensitive) {
    return '[敏感原文已完整脱敏]';
  }
  const cap = Math.max(20, Number(maxLen) || 100);
  return safe.length > cap ? `${safe.slice(0, cap)}…` : safe;
}

/**
 * 统一处理出站安全拦截后的群内提示与管理员（ownerQQ）私聊告警。
 */
export async function notifyInterceptedReply({
  key,
  rawText,
  reason = '',
  cfg = {},
  sendToQQ,
  redactSensitiveText = null,
  hasKnownTokenFragment = null,
  cooldownMap = null,
  cooldownMs = 15000,
  sendSessionNotice = true,
  log = null,
} = {}) {
  const safeReason = String(reason || '疑似包含敏感信息').trim();
  const safePreview = sanitizeInterceptPreview(rawText, { redactSensitiveText, hasKnownTokenFragment });
  if (typeof sendToQQ !== 'function') {
    return { safePreview, sentGroupNotice: false, sentOwnerDm: false };
  }
  const ownerQQ = String(cfg?.ownerQQ ?? '').trim();
  const hasOwner = /^\d{5,16}$/.test(ownerQQ);
  const ownerKey = hasOwner ? `qq:private:${ownerQQ}` : '';
  const normKey = String(key || '').trim();
  const isOwnerSelfSession = Boolean(ownerKey && (normKey === ownerKey || normKey === `private:${ownerQQ}`));
  const wantGroupNotice = Boolean(sendSessionNotice && cfg?.security?.interceptNotify !== false);
  const wantOwnerDm = Boolean(hasOwner && cfg?.security?.interceptNotifyOwner !== false);

  let sentGroupNotice = false;
  let sentOwnerDm = false;

  if (wantGroupNotice && normKey) {
    const noticeMsg = (wantOwnerDm && !isOwnerSelfSession)
      ? '⚠️ 本条回复因疑似包含敏感信息（路径/凭据/会话令牌）被安全策略拦截，已记录并私聊通知管理员。'
      : '⚠️ 本条回复因疑似包含敏感信息（路径/凭据/会话令牌）被安全策略拦截，已记录到控制台安全日志。';
    await sendToQQ(normKey, noticeMsg);
    sentGroupNotice = true;
  }

  if (wantOwnerDm && (!isOwnerSelfSession || !wantGroupNotice)) {
    const now = Date.now();
    const lastAt = cooldownMap instanceof Map ? (Number(cooldownMap.get(normKey)) || 0) : 0;
    const coolingDown = cooldownMs > 0 && lastAt > 0 && (now - lastAt) < cooldownMs;
    if (!coolingDown) {
      if (cooldownMap instanceof Map) cooldownMap.set(normKey, now);
      const dmLines = [
        '🔔 [安全策略拦截通知]',
        `会话：${normKey || '未知会话'}`,
        `原因：${safeReason}`,
        `脱敏摘要：${safePreview || '(已脱敏)'}`,
      ];
      try {
        await sendToQQ(ownerKey, dmLines.join('\n'));
        sentOwnerDm = true;
      } catch (err) {
        if (typeof log === 'function') {
          log(`[security] 拦截告警私聊通知管理员 (${ownerKey}) 失败: ${err?.message ?? err}`);
        }
      }
    }
  }

  return { safePreview, sentGroupNotice, sentOwnerDm };
}

const INTERNAL_SUMMARY_OUTPUT_RE = /(?:^(?:已收尾|进入潜水|本轮唤醒|发送失败|调用失败|操作失败)|unreadCount|throughSeq|preSleepWait|私聊会话\s*(?:qq:|wechat:)?private:|保持不打扰|无需回复|agent\s*token|会话令牌|token\s*无效|未授权|Encountered error|403\s*Forbidden|MCP\s*error|-32602\b|Input\s*validation\s*error|Invalid\s*arguments\s*for\s*tool|\b(?:qq_(?:wait_for_messages|set_wake_config|mark_read|send_message|send_burst|get_message_images|get_message_video|get_message_audio|get_unread_messages|get_recent_messages|react_emoji|send_sticker|list_stickers|get_self_image|send_self_image|send_generated_image|codex_generate_image|shared_memory_(?:list|add)|group_admin|qzone)|bili_(?:get_inbox|get_dm_messages|send_dm|reply_comment)|douyin_(?:reply_dm|comment_video|observe)|desktop_hakimi_memory_[a-z_]+)\b|\b(?:v2-media-cache|agy-sessions\.json|social-v2\.json|client-ls-registry\.json|guard-hook\.mjs|client-guard\.mjs)\b)/i;

/**
 * 判定未加 `<cat-reply>` 且未调用发送工具的纯文本是否属于 AI 内部收尾/工具排错独白。
 * 命中时在私聊兜底分支静默记入脱敏日志，不自动转发给好友，也不误触发聊天窗黄牌拦截警告。
 */
export function isDefaultInternalSummaryOutput(cleanedText) {
  const s = String(cleanedText ?? '');
  if (/^[。\.…·\s]+$/.test(s)) return true;
  return INTERNAL_SUMMARY_OUTPUT_RE.test(s);
}

const ROUTE_PATH_TO_MCP_TOOL = Object.freeze({
  '/api/socialV2/send-message': 'qq_send_message',
  '/api/socialV2/send-burst': 'qq_send_burst',
  '/api/send/group': 'qq_send_group_message',
  '/api/send/private': 'qq_send_private_message',
  '/api/send/reply': 'qq_reply',
  '/api/socialV2/speak': 'qq_speak',
  '/api/socialV2/send-voice': 'qq_send_voice',
  '/api/socialV2/send-generated-image': 'qq_send_generated_image',
  '/api/socialV2/codex-generate-image': 'qq_codex_generate_image',
  '/api/socialV2/send-self-image': 'qq_send_self_image',
  '/api/images/generate': 'codex_generate_image',
  '/api/socialV2/share-music': 'qq_share_music',
  '/api/socialV2/compose-music': 'qq_compose_music',
  '/api/music/agent/share': 'qq_share_music',
  '/api/ncm/agent/listen': 'music_listen',
  '/api/socialV2/reminders/add': 'qq_reminder_add',
  '/api/socialV2/reminders/delete': 'qq_reminder_delete',
  '/api/socialV2/send-poke': 'qq_send_poke',
  '/api/socialV2/collect-sticker': 'qq_collect_sticker',
  '/api/socialV2/sticker-note': 'qq_set_sticker_note',
  '/api/socialV2/sticker-remark': 'qq_set_sticker_remark',
  '/api/socialV2/react-emoji': 'qq_react_emoji',
  '/api/socialV2/recall-message': 'qq_recall_message',
  '/api/qzone/agent/action': 'qq_qzone',
  '/api/socialV2/trpg/roll': 'qq_roll_dice',
  '/api/socialV2/trpg/sheet': 'qq_trpg_sheet',
});

const WRITE_SIDE_TEXT_MCP_TOOLS = new Set([
  'qq_send_message',
  'qq_send_burst',
  'qq_reply',
  'qq_send_group_message',
  'qq_send_private_message',
]);

const ACTION_TOOL_TO_CATEGORY = new Map([
  ['qq_speak', 'voice'],
  ['qq_send_voice', 'voice'],
  ['qq_send_generated_image', 'imageGen'],
  ['qq_codex_generate_image', 'imageGen'],
  ['qq_send_self_image', 'imageGen'],
  ['codex_generate_image', 'imageGen'],
  ['qq_share_music', 'music'],
  ['qq_compose_music', 'music'],
  ['music_listen', 'music'],
  ['qq_reminder_add', 'reminder'],
  ['qq_reminder_delete', 'reminder'],
  ['qq_send_poke', 'poke'],
  ['qq_collect_sticker', 'stickerOp'],
  ['qq_set_sticker_note', 'stickerOp'],
  ['qq_set_sticker_remark', 'stickerOp'],
  ['qq_react_emoji', 'reactionOrRecall'],
  ['qq_recall_message', 'reactionOrRecall'],
  ['qq_qzone', 'qzone'],
  ['qq_roll_dice', 'trpgDice'],
  ['qq_trpg_sheet', 'trpgDice'],
]);

function normalizeMcpToolOrRoute(rawToolOrPath) {
  const s = String(rawToolOrPath || '').trim();
  if (!s) return '';
  if (ROUTE_PATH_TO_MCP_TOOL[s]) return ROUTE_PATH_TO_MCP_TOOL[s];
  return s.replace(/^mcp__[^_]+__/, '');
}

function normalizeComparableSessionKey(rawKey, canonicalizeFn = null) {
  const s = String(rawKey ?? '').trim();
  if (!s) return '';
  if (typeof canonicalizeFn === 'function') {
    const c = canonicalizeFn(s);
    if (c) return String(c).trim();
  }
  const parsed = parsePlatformKey(s);
  if (!parsed) return s;
  const plat = parsed.platform && parsed.platform !== 'qq' ? `${parsed.platform}:` : '';
  return `${plat}${parsed.kind}:${parsed.id}`;
}

/**
 * 计算当前唤醒回合的动态只读 MCP 门控策略：
 * - `scopedReadOnlyMcp` 默认 `'auto'`：在普通群聊快速路径回合自动锁死 `qq_send_message` 等纯文本写工具，
 *   并仅按 `intentSniff` 嗅探到的真实群友意图放行画图/语音/点歌/闹钟/拍一拍/表情管理等动作工具；
 * - 主人私聊或显式 `scopedReadOnlyMcp: false` 时全量放行。
 */
export function resolveTurnReadOnlyPolicy({
  isGroup = false,
  isOwnerSession = false,
  fastPathEnabled = true,
  preSleepWaitEnabled = false,
  scopedReadOnlyMcp = 'auto',
  intentSniff = null,
} = {}) {
  if (!fastPathEnabled || preSleepWaitEnabled || scopedReadOnlyMcp === false || isOwnerSession) {
    return {
      mode: 'open',
      enforceTextReadOnly: false,
      enforceActionGate: false,
      allowedCategories: [],
    };
  }
  const sniff = intentSniff && typeof intentSniff === 'object' ? intentSniff : {};
  const allowedCategories = [];
  if (sniff.needsImageGen) allowedCategories.push('imageGen');
  if (sniff.needsVoice) allowedCategories.push('voice');
  if (sniff.needsMusic) allowedCategories.push('music');
  if (sniff.needsReminder) allowedCategories.push('reminder');
  if (sniff.needsBili) allowedCategories.push('bili');
  if (sniff.needsPoke) allowedCategories.push('poke');
  if (sniff.needsStickerOp) allowedCategories.push('stickerOp');
  if (sniff.needsReactionOrRecall) allowedCategories.push('reactionOrRecall');
  if (sniff.needsQzone) allowedCategories.push('qzone');
  if (sniff.needsTrpg) allowedCategories.push('trpgDice');

  if (scopedReadOnlyMcp === true) {
    return {
      mode: 'strict_readonly',
      enforceTextReadOnly: true,
      enforceActionGate: Boolean(isGroup),
      allowedCategories,
    };
  }

  // 'auto' 默认智能模式：群聊日常闲聊锁死文本写工具，仅在异步生图/合并转发需要时放宽文本过渡通知；
  // 拍一拍（sendPoke）本身受群成员校验 + 60 秒群冷却 + 权限矩阵硬门控，在 auto 模式下默认放行以便自然回应或随手拍人。
  if (isGroup) {
    const allowTextForAsyncMedia = Boolean(sniff.needsImageGen || sniff.needsForward);
    const autoAllowedCategories = allowedCategories.includes('poke')
      ? allowedCategories
      : [...allowedCategories, 'poke'];
    return {
      mode: 'dynamic_group_readonly',
      enforceTextReadOnly: !allowTextForAsyncMedia,
      enforceActionGate: true,
      allowedCategories: autoAllowedCategories,
    };
  }

  return {
    mode: 'private_standard',
    enforceTextReadOnly: false,
    enforceActionGate: false,
    allowedCategories,
  };
}

/**
 * 域限 MCP 访问护栏（Scoped Read-Only / Session-Locked MCP Guard）：
 * - 严格禁止跨会话读写（阻断跨群/群转私聊横向越权）；
 * - 支持静态 `scopedReadOnlyMcp === true` 或动态唤醒租约 `turnPolicy`（普通群聊闲聊零写工具，按需意图放行）。
 */
export function evaluateScopedMcpAccess({
  boundKey = '',
  requestedKey = '',
  toolName = '',
  scopedReadOnlyMcp = false,
  turnPolicy = null,
  canonicalizeKey = null,
} = {}) {
  const cleanBound = normalizeComparableSessionKey(boundKey, canonicalizeKey);
  const cleanReq = normalizeComparableSessionKey(requestedKey, canonicalizeKey);

  if (cleanBound && cleanReq && cleanBound !== cleanReq) {
    const stripDefaultQq = (k) => k.replace(/^qq:(?=(?:group|private):)/i, '');
    if (stripDefaultQq(cleanBound) !== stripDefaultQq(cleanReq)) {
      return {
        allowed: false,
        status: 403,
        code: 'scoped_mcp_cross_session_denied',
        reason: `Scoped MCP 域限拦截：当前会话仅限操作 "${boundKey}"，禁止越权访问 "${requestedKey}"`,
      };
    }
  }

  const cleanTool = normalizeMcpToolOrRoute(toolName);
  const enforceTextRo = scopedReadOnlyMcp === true || Boolean(turnPolicy?.enforceTextReadOnly);
  if (enforceTextRo && WRITE_SIDE_TEXT_MCP_TOOLS.has(cleanTool)) {
    return {
      allowed: false,
      status: 403,
      code: 'scoped_mcp_readonly_enforced',
      reason: `当前群聊已启用零写工具安全省流模式：请勿调用 ${cleanTool}，直接在回复末尾输出 <cat-reply seq="...">回复内容</cat-reply>（或潜水 <cat-silent seq="..."/>；需查旧账输出 <lookup type="memory|history" query="..."/>）由宿主安全代发`,
    };
  }

  if (turnPolicy?.enforceActionGate && ACTION_TOOL_TO_CATEGORY.has(cleanTool)) {
    const cat = ACTION_TOOL_TO_CATEGORY.get(cleanTool);
    const allowed = Array.isArray(turnPolicy.allowedCategories) && turnPolicy.allowedCategories.includes(cat);
    if (!allowed) {
      return {
        allowed: false,
        status: 403,
        code: 'scoped_mcp_intent_locked',
        reason: `当前回合未检测到群友请求「${cat}」相关动作，已按最小权限原则锁定 ${cleanTool}；请直接通过 <cat-reply> 或 <cat-silent/> 收尾`,
      };
    }
  }

  return { allowed: true, status: 200, code: 'ok', reason: '' };
}

/**
 * 宿主侧 `<lookup type="memory|history|wiki|slang" query="..."/>` 零工具安全代查执行器：
 * 严格将检索作用域锁定在当前会话 `key`，返回脱敏裁剪后的 `<lookup-result>` 续写提示词。
 */
export function executeHostLookup({
  lookupEnv,
  key,
  readThroughSeq = null,
  sqliteMemory = null,
  querySlangFn = null,
  sanitize = (s) => String(s ?? ''),
  maxChars = 900,
  nowMs = undefined,
} = {}) {
  const cleanKey = String(key || '').trim();
  const lType = String(lookupEnv?.lookupType || 'memory').trim().toLowerCase();
  const query = String(lookupEnv?.query || '').trim().slice(0, 80);
  const isPriv = isPrivateSessionKey(cleanKey) || cleanKey === 'desktop:pet';
  const effectiveNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const lines = [];

  if (lType === 'history') {
    if (sqliteMemory && typeof sqliteMemory.searchHistory === 'function') {
      const res = sqliteMemory.searchHistory({ scope: cleanKey, query, limit: 6 });
      for (const item of (Array.isArray(res?.items) ? res.items : []).slice(0, 6)) {
        const who = sanitize(String(item.nickname || item.userId || '群友')).slice(0, 20);
        const txt = sanitize(String(item.text || '')).replace(/\s+/g, ' ').trim().slice(0, 110);
        const tsStr = item.createdAt ? new Date(item.createdAt).toLocaleString('zh-CN', { hour12: false }) : '';
        if (txt) lines.push(`- [${tsStr}] ${who}: ${txt}`);
      }
    }
  } else if (lType === 'wiki') {
    // 猫的记忆渐进翻档：空 query 先给全景目录索引（0 Schema 膨胀）；带 query 精准穿透 Wiki/日记页与永久归档卡
    if (!query && sqliteMemory && typeof sqliteMemory.getArchiveIndex === 'function') {
      const idx = sqliteMemory.getArchiveIndex({ scope: cleanKey, includeDm: isPriv });
      if (idx?.ok && idx.formatted) {
        for (const ln of String(idx.formatted).split('\n')) {
          const cleanLn = sanitize(ln).trim();
          if (cleanLn) lines.push(cleanLn);
        }
      }
    } else if (sqliteMemory && typeof sqliteMemory.listWikiPages === 'function') {
      let pages = sqliteMemory.listWikiPages({
        scope: cleanKey,
        query,
        includeGroupMembers: true,
        includeDm: isPriv,
        limit: 8,
      });
      if (query && Array.isArray(pages) && pages.length > 0) {
        const kw = query.toLowerCase();
        const exactFiltered = pages.filter(
          (p) => String(p.title || '').toLowerCase().includes(kw) || String(p.markdown || '').toLowerCase().includes(kw),
        );
        if (exactFiltered.length > 0) pages = exactFiltered;
      }
      const pageList = Array.isArray(pages) ? pages : [];
      for (const p of pageList.slice(0, 3)) {
        const md = sanitize(String(p.markdown || '')).replace(/\s+/g, ' ').trim().slice(0, 280);
        if (md) lines.push(`- 【${sanitize(p.title || p.wikiKey)}】${md}`);
      }
      let permCards = [];
      if (query && typeof sqliteMemory.recall === 'function') {
        const recalled = sqliteMemory.recall({
          scope: cleanKey,
          query,
          limit: 6,
          includeDm: isPriv,
          includeNoInject: true,
          nowMs: effectiveNowMs,
        });
        const recalledList = Array.isArray(recalled) ? recalled : [];
        permCards = recalledList.filter((f) => Boolean(f?.no_inject || f?.noInject));
        const shownPerm = permCards.slice(0, 3);
        for (const f of shownPerm) {
          const cat = sanitize(String(f.category || '归档卡')).slice(0, 12);
          const body = sanitize(String(f.content || '')).replace(/\s+/g, ' ').trim().slice(0, 160);
          if (body) lines.push(`- [📌永久卡/${cat}] ${body}`);
        }
        if (shownPerm.length > 0 && typeof sqliteMemory.touchRecalledFacts === 'function') {
          sqliteMemory.touchRecalledFacts(shownPerm.map((f) => f?.id), { nowMs: effectiveNowMs });
        }
      }
      const hiddenCount = Math.max(0, pageList.length - 3) + Math.max(0, permCards.length - 3);
      if (hiddenCount > 0) {
        lines.push(`- （渐进翻档提示：当前作用域还有 ${hiddenCount} 条相关档案未展开，后续回合可缩小关键词继续检索）`);
      }
    }
  } else if (lType === 'slang') {
    if (typeof querySlangFn === 'function') {
      const hits = querySlangFn(query, cleanKey);
      for (const h of (Array.isArray(hits) ? hits : []).slice(0, 6)) {
        const term = sanitize(String(h?.content || h?.term || h?.word || '')).slice(0, 32);
        const meaning = sanitize(String(h?.meaning || h?.definition || '')).slice(0, 100);
        const usage = sanitize(String(h?.usage || '')).slice(0, 60);
        if (term && meaning) {
          lines.push(`- ${term}：${meaning}${usage ? `（用法：${usage}）` : ''}`);
        }
      }
    }
  } else {
    // 默认 memory (L1/L2 混合召回 + 主动 <lookup> 解锁 no_inject=1 永久归档卡 + 回想命中升温)
    if (sqliteMemory && typeof sqliteMemory.recall === 'function') {
      const facts = sqliteMemory.recall({
        scope: cleanKey,
        query: query || '',
        limit: 6,
        includeDm: isPriv,
        includeNoInject: true,
        nowMs: effectiveNowMs,
      });
      const pickedFacts = (Array.isArray(facts) ? facts : []).slice(0, 6);
      for (const f of pickedFacts) {
        const isPerm = Boolean(f?.no_inject || f?.noInject);
        const cat = sanitize(String(f.category || '事实')).slice(0, 12);
        const tag = isPerm ? `📌永久卡/${cat}` : cat;
        const keyHint = f?.fact_key ? `(${sanitize(String(f.fact_key)).slice(0, 20)}) ` : '';
        const body = sanitize(String(f.content || '')).replace(/\s+/g, ' ').trim().slice(0, 180);
        if (body) lines.push(`- [${tag}] ${keyHint}${body}`);
      }
      if (pickedFacts.length > 0 && typeof sqliteMemory.touchRecalledFacts === 'function') {
        sqliteMemory.touchRecalledFacts(pickedFacts.map((f) => f?.id), { nowMs: effectiveNowMs });
      }
    }
  }

  let bodyText = lines.length > 0 ? lines.join('\n') : '（当前会话作用域内未检索到匹配记录）';
  if (bodyText.length > maxChars) {
    bodyText = `${bodyText.slice(0, maxChars - 1)}…`;
  }
  const seqHint = readThroughSeq !== null && readThroughSeq !== undefined ? String(readThroughSeq) : '快照readThroughSeq';
  const prompt = [
    `<lookup-result type="${lType}" query="${query.replace(/"/g, "'")}" hits="${lines.length}">`,
    bodyText,
    `</lookup-result>`,
    `以上为宿主在当前会话作用域内为你只读代查的结果（本轮查询配额已用完，严禁再次输出 <lookup/>）。请立即基于上述结果单轮输出 <cat-reply seq="${seqHint}">回复正文</cat-reply> 或 <cat-silent seq="${seqHint}"/> 结束本回合！`,
  ].join('\n');

  return {
    lookupType: lType,
    query,
    hitCount: lines.length,
    bodyText,
    continuationPrompt: prompt,
  };
}

/**
 * 宿主侧异步 `<lookup type="memory|history|wiki|slang|web" query="..."/>` 执行器：
 * - 完整保持同步 `executeHostLookup` 本地作用域隔离语义；
 * - 新增 `type="web"`（兼容 `search`/`net`/`meme`）实时联网快查；
 * - 当 `type="slang"` 在本地已确认黑话库命中为 0 且 `onlineSlangFallback !== false` 时，自动联网查梗补位，消除手动审批盲区。
 */
export async function executeHostLookupAsync({
  lookupEnv,
  key,
  readThroughSeq = null,
  sqliteMemory = null,
  querySlangFn = null,
  webLookupFn = null,
  onlineSlangFallback = true,
  sanitize = (s) => String(s ?? ''),
  maxChars = 900,
  nowMs = undefined,
} = {}) {
  const lType = String(lookupEnv?.lookupType || 'memory').trim().toLowerCase();
  const query = String(lookupEnv?.query || '').trim().slice(0, 80);
  const isExplicitWebType = lType === 'web' || lType === 'search' || lType === 'net' || lType === 'meme';

  if (!isExplicitWebType) {
    const localRes = executeHostLookup({
      lookupEnv,
      key,
      readThroughSeq,
      sqliteMemory,
      querySlangFn,
      sanitize,
      maxChars,
      nowMs,
    });
    const shouldFallbackOnline = Boolean(
      lType === 'slang'
      && localRes.hitCount === 0
      && onlineSlangFallback !== false
      && typeof webLookupFn === 'function'
      && query,
    );
    if (!shouldFallbackOnline) {
      return { ...localRes, source: 'local' };
    }
  }

  const lines = [];
  if (typeof webLookupFn === 'function' && query) {
    try {
      const webMode = (lType === 'slang' || lType === 'meme') ? 'slang' : 'web';
      const webRes = await webLookupFn(query, { mode: webMode, maxResults: 4 });
      const items = Array.isArray(webRes)
        ? webRes
        : (Array.isArray(webRes?.results) ? webRes.results : []);
      for (const item of items.slice(0, 4)) {
        if (!item || typeof item !== 'object') continue;
        const title = sanitize(String(item.title || '')).replace(/\s+/g, ' ').trim().slice(0, 72);
        const snippet = sanitize(String(item.snippet || item.description || '')).replace(/\s+/g, ' ').trim().slice(0, 200);
        if (title && snippet) lines.push(`- 【${title}】${snippet}`);
        else if (snippet || title) lines.push(`- ${snippet || title}`);
      }
    } catch {}
  }

  let bodyText = lines.length > 0
    ? lines.join('\n')
    : '（本地词库与公开联网检索均未找到该词条的明确释义，可能为群内临时口癖或谐音，可自然顺着语境接话或反问一句，切勿硬编）';
  if (bodyText.length > maxChars) {
    bodyText = `${bodyText.slice(0, maxChars - 1)}…`;
  }
  const seqHint = readThroughSeq !== null && readThroughSeq !== undefined ? String(readThroughSeq) : '快照readThroughSeq';
  const prompt = [
    `<lookup-result type="${lType}" query="${query.replace(/"/g, "'")}" hits="${lines.length}" source="online">`,
    bodyText,
    `</lookup-result>`,
    `以上为宿主实时联网为你检索到的梗/词条背景参考（本轮查询配额已用完，严禁再次输出 <lookup/>，且不要贴网址或暴露检索过程）。请立即结合角色语气单轮输出 <cat-reply seq="${seqHint}">回复正文</cat-reply> 或 <cat-silent seq="${seqHint}"/> 结束本回合！`,
  ].join('\n');

  return {
    lookupType: lType,
    query,
    hitCount: lines.length,
    source: 'online',
    bodyText,
    continuationPrompt: prompt,
  };
}

const BILI_INTENT_RE = /bilibili\.com|b23\.tv|bili2233\.cn|\bBV[0-9A-Za-z]{10}\b|\bav\d{4,}\b|B站|哔哩哔哩|看片|刷视频|UP主|弹幕/i;
const IMAGE_GEN_INTENT_RE = /(?<![动插漫])画(?:一?[张幅个下点]|图|画(?!面|风|质)|你|自己|本人|自画像|头像|猫猫|小猫|猫咪|哈基米|基米|立绘|壁纸|表情)|(?:把|给)(?:你自己|自己|你|本人|猫猫|哈基米|基米)画|给我画(?:一?[张幅个下点]|图|画|你|自己|头像|自拍|照片|猫|哈基米)|生(?:图|成一?[张幅个]?(?:图|图片|画)|一?[张幅个](?:图|画))|(?:来|发|拍|整|搞|出)一?[张幅个](?:图|画|照|照片|自拍|写真|立绘|合照)|改图|二创|重绘|换装|自拍|自画像|看看你|发张照|发个照|拍张照|拍个照|穿搭|照片|写真|codex|generate_image/i;
export const COMPOSE_MUSIC_INTENT_RE = /(?:编曲|作曲|写(?:一)?首(?:曲|歌|BGM|旋律|钢琴|音乐)|编(?:一)?首|弹(?:一)?首|作(?:一)?首(?:曲|歌)|配乐|伴奏|八音盒|和弦|\bmidi\b|\blofi\b|hakimi_score|fluidsynth)/i;
const TRPG_INTENT_RE = /(?:^|\s)[.。](?:r[a-z0-9]*|sc|st|en|ti|li|pc|sn|ds|ss|ww|dx|rsr|draw|log|init|find|team|buff|cast|longrest|shortrest|set(?:coc|copy)?|长休|短休|法术位|施法)\b|骰子|骰娘|跑团|检定|暗骰|先攻|人物卡|角色卡|车卡|牌堆|抽牌|法术位|\b(?:COC|DND|KP|DM|SAN|d20|d100)\b|投个骰/i;
const VOICE_INTENT_RE = /发(?:个|条)?语音|说句话|念一下|讲句|语音条|听你(?:的)?声音|开口说/i;
const POKE_INTENT_RE = /(?:拍|戳)(?:一?(?:拍|戳|下)|拍|戳|我|你|他|她|它|群主|管理员|一下|回去?)|被(?:拍|戳)|回(?:拍|戳)|摸摸?头|摸摸|揉揉?头|揉揉|蹭蹭|\[拍一拍\]|\bpoke\b/i;
const STICKER_OP_INTENT_RE = /偷图|收(?:下|藏)?这(?:张|个)?表情|存表情|表情备注/i;
const REACTION_RECALL_INTENT_RE = /撤回|删掉刚才|贴个?表情|点个?赞/i;
const FORWARD_INTENT_RE = /合并转发|打包转发|长文整理/i;
const QZONE_INTENT_RE = /QQ空间|发(?:个|条|篇)?(?:空间|说说|动态)|看(?:看|一下)?(?:空间|说说)|空间说说|点赞说说|评论说说|删(?:除|掉)?说说|\bqzone\b/i;

function hasDynamicRoleDrawIntent(corpus, selfNames = []) {
  if (!corpus || !Array.isArray(selfNames) || selfNames.length === 0) return false;
  const lower = String(corpus).toLowerCase();
  if (!lower.includes('画')) return false;
  for (const raw of selfNames) {
    const name = String(raw || '').trim().toLowerCase();
    if (name.length < 2) continue;
    if (lower.includes(`画${name}`) || lower.includes(`画个${name}`) || lower.includes(`画一下${name}`) || lower.includes(`把${name}画`)) {
      return true;
    }
  }
  return false;
}

/**
 * `<0.2ms` 确定性前置意图嗅探器（按需懒加载重型工具说明书 + 驱动群聊动态只读 MCP 最小权限放行）：
 */
export function sniffWakePromptIntents({
  unreadMessages = [],
  recentMessages = [],
  wakeReason = '',
  contextQuery = '',
  selfNames = [],
  lazyEnabled = true,
} = {}) {
  const reason = String(wakeReason || '').trim();
  const isBootstrap = reason === 'bootstrap';
  const parts = [String(contextQuery || '')];
  const currentToolParts = [];
  const recentToolParts = [];
  for (const m of (Array.isArray(unreadMessages) ? unreadMessages : []).slice(-12)) {
    if (!m) continue;
    parts.push(String(m.text || m.plain || ''));
    if (!m.isSelf) currentToolParts.push(String(m.plain || m.text || ''));
  }
  for (const m of (Array.isArray(recentMessages) ? recentMessages : []).slice(-4)) {
    if (!m || m.isSelf) continue;
    parts.push(String(m.text || m.plain || ''));
    recentToolParts.push(String(m.plain || m.text || ''));
  }
  const corpus = parts.join('\n');

  const needsBili = /^bili/i.test(reason) || BILI_INTENT_RE.test(corpus);
  const needsImageGen = isBootstrap || IMAGE_GEN_INTENT_RE.test(corpus) || hasDynamicRoleDrawIntent(corpus, selfNames);
  const needsCompose = COMPOSE_MUSIC_INTENT_RE.test(corpus);
  const { needsSongTools, needsReminder, needsOwnerControl } = sniffOptionalChatToolIntents(
    currentToolParts.join('\n') || (recentToolParts.length === 0 ? contextQuery : ''),
    { recentText: recentToolParts.slice(-3).join('\n'), wakeReason: reason },
  );
  const needsMusic = /^ncm/i.test(reason) || needsCompose || needsSongTools;
  const needsTrpg = /trpg/i.test(reason) || TRPG_INTENT_RE.test(corpus);
  const needsVoice = VOICE_INTENT_RE.test(corpus);
  const needsPoke = /^poke\b/i.test(reason) || POKE_INTENT_RE.test(corpus);
  const needsStickerOp = STICKER_OP_INTENT_RE.test(corpus);
  const needsReactionOrRecall = REACTION_RECALL_INTENT_RE.test(corpus);
  const needsForward = FORWARD_INTENT_RE.test(corpus);
  const needsQzone = /^qzone/i.test(reason) || QZONE_INTENT_RE.test(corpus);

  if (!lazyEnabled) {
    return {
      lazyActive: false,
      needsBili: true,
      needsImageGen: true,
      needsMusic,
      needsSongTools,
      needsCompose: true,
      needsReminder,
      needsOwnerControl,
      needsTrpg: true,
      needsVoice: true,
      needsPoke: true,
      needsStickerOp: true,
      needsReactionOrRecall: true,
      needsForward: true,
      needsQzone: true,
      hasSpecialWriteIntent: true,
      compactLazyHint: '',
    };
  }

  const omittedLabels = [];
  if (!needsBili) omittedLabels.push('看B站(bili_read_video)');
  if (!needsImageGen) omittedLabels.push('AI画图(generate_image/qq_send_generated_image)');
  if (!needsMusic) omittedLabels.push('听歌点歌(music_listen/qq_share_music)');
  if (!needsReminder) omittedLabels.push('定时闹钟(qq_reminder_add)');
  if (!needsVoice) omittedLabels.push('发语音(qq_speak)');

  const compactLazyHint = omittedLabels.length > 0
    ? `【按需扩展工具】本轮未检出重型媒体意图，已折叠说明省流；若需要翻查旧账或群友记忆，可直接输出 \`<lookup type="memory|history|wiki|slang" query="关键词"/>\` 由宿主零工具代查。\n\n`
    : '';

  return {
    lazyActive: true,
    needsBili,
    needsImageGen,
    needsMusic,
    needsSongTools,
    needsCompose,
    needsReminder,
    needsOwnerControl,
    needsTrpg,
    needsVoice,
    needsPoke,
    needsStickerOp,
    needsReactionOrRecall,
    needsForward,
    needsQzone,
    hasSpecialWriteIntent: Boolean(
      needsImageGen || needsMusic || needsReminder || needsTrpg || needsVoice
      || needsPoke || needsStickerOp || needsReactionOrRecall || needsForward || needsQzone,
    ),
    compactLazyHint,
  };
}

/**
 * 零 LLM 依赖的本地高密度对话接力状态摘要兜底生成器（耗时 <0.5ms，严格 <= 280 字）：
 */
export function buildLocalPreWashSummary(st, { maxChars = 260, sanitize = (s) => String(s ?? '') } = {}) {
  if (!st || !Array.isArray(st.recentMessages) || st.recentMessages.length === 0) return '';
  const unread = new Set((Array.isArray(st.unread) ? st.unread : []).map(m => m?.seq).filter(Number.isSafeInteger));
  const recent = st.recentMessages.slice(-(24 + unread.size)).filter(m => m && !unread.has(m.seq)).slice(-24);
  const speakers = [];
  const seenSpeakers = new Set();
  const topicSnippets = [];
  let lastBotLine = '';

  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const m = recent[i];
    if (!m) continue;
    const txt = sanitize(String(m.plain || m.text || '').replace(/\s+/g, ' ').trim());
    if (!txt) continue;
    if (m.isSelf) {
      if (!lastBotLine) lastBotLine = txt.slice(0, 48);
      continue;
    }
    const who = sanitize(String(m.sender || m.userId || '群友').trim()).slice(0, 16);
    if (who && !seenSpeakers.has(who) && speakers.length < 4) {
      seenSpeakers.add(who);
      speakers.push(who);
    }
    if (topicSnippets.length < 3 && txt.length >= 4 && !/^\[(?:动画表情|表情|图片)\]$/.test(txt)) {
      topicSnippets.unshift(`${who}说“${txt.slice(0, 38)}”`);
    }
  }

  if (topicSnippets.length === 0 && !lastBotLine) return '';
  const chunks = [];
  if (speakers.length > 0) chunks.push(`活跃成员：${speakers.join('、')}`);
  if (topicSnippets.length > 0) chunks.push(`刚聊到：${topicSnippets.join('；')}`);
  if (lastBotLine) chunks.push(`你刚回：“${lastBotLine}”`);
  const out = chunks.join('｜');
  return out.length > maxChars ? `${out.slice(0, maxChars - 1)}…` : out;
}

/**
 * 第 16 轮后台预洗白摘要 + 第 20 轮零延迟弹性换会话 + K-LRU 群会话池控制器
 */
export function createElasticRolloverManager({
  defaultPreWashLeadTurns = 4,
  maxActiveGroupPool = 5,
  summarizeFn = null,
  onEvictGroup = null,
  log = () => {},
} = {}) {
  const preWashedByKey = new Map();
  const inFlightByKey = new Map();
  const groupLru = new Map();
  const capK = Math.max(1, Math.min(32, Math.round(Number(maxActiveGroupPool) || 5)));
  const leadTurns = Math.max(1, Math.min(10, Math.round(Number(defaultPreWashLeadTurns) || 4)));

  function touchGroupActivity(key, { isGroup = false, isBusy = null } = {}) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey || !isGroup) return [];
    groupLru.delete(cleanKey);
    groupLru.set(cleanKey, Date.now());
    const evicted = [];
    if (groupLru.size <= capK) return evicted;

    for (const [candKey] of groupLru.entries()) {
      if (groupLru.size <= capK) break;
      if (candKey === cleanKey) continue;
      if (typeof isBusy === 'function' && isBusy(candKey)) continue;
      groupLru.delete(candKey);
      evicted.push(candKey);
      if (typeof onEvictGroup === 'function') {
        try { onEvictGroup(candKey); } catch {}
      }
    }
    return evicted;
  }

  function maybeSchedulePreWash({
    key,
    st,
    convTurns = 0,
    maxTurnsPerConv = 20,
    rotationCount = 0,
    promptTokens = 0,
    maxContextTokens = 65000,
    sanitize = (s) => String(s ?? ''),
  } = {}) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey || !st) return false;
    const maxT = Math.max(4, Number(maxTurnsPerConv) || 20);
    const triggerTurn = Math.max(2, maxT - leadTurns);
    const tokenNearLimit = maxContextTokens > 0 && promptTokens >= maxContextTokens * 0.78;
    if (convTurns < triggerTurn && !tokenNearLimit) return false;

    const existing = preWashedByKey.get(cleanKey);
    if (existing && existing.rotationEpoch === rotationCount && existing.owner.deref() === st && existing.summary) {
      return false;
    }
    if (inFlightByKey.has(cleanKey)) return false;

    const job = Promise.resolve().then(async () => {
      if (inFlightByKey.get(cleanKey) !== job) return '';
      let summary = '';
      let source = 'local_digest';
      if (typeof summarizeFn === 'function') {
        try {
          const llmSum = await summarizeFn(cleanKey, st);
          if (typeof llmSum === 'string' && llmSum.trim()) {
            summary = llmSum.trim().slice(0, 320);
            source = 'llm_prewash';
          }
        } catch {}
      }
      // 换窗已消费本轮时，不让迟到的摘要写入下一轮。
      if (inFlightByKey.get(cleanKey) !== job) return '';
      if (!summary) {
        summary = buildLocalPreWashSummary(st, { maxChars: 260, sanitize });
      }
      if (summary) {
        preWashedByKey.set(cleanKey, {
          rotationEpoch: rotationCount,
          owner: new WeakRef(st),
          summary,
          generatedAt: Date.now(),
          source,
        });
        log(`[elastic-rollover] ✨ 会话 ${cleanKey} 已在后台静默生成预洗白接力摘要 (${source}, ${summary.length} 字，第 ${convTurns}/${maxT} 轮)`);
      }
      return summary;
    }).finally(() => {
      if (inFlightByKey.get(cleanKey) === job) inFlightByKey.delete(cleanKey);
    });

    inFlightByKey.set(cleanKey, job);
    return true;
  }

  function consumePreWashedSummary(key, st = null, { sanitize = (s) => String(s ?? ''), rotationEpoch } = {}) {
    const cleanKey = String(key || '').trim();
    const hit = preWashedByKey.get(cleanKey);
    preWashedByKey.delete(cleanKey);
    inFlightByKey.delete(cleanKey);
    if (hit?.summary && (!st || hit.owner.deref() === st)
      && (rotationEpoch === undefined || hit.rotationEpoch === rotationEpoch)) {
      return { summary: hit.summary, source: hit.source, preWarmed: true };
    }
    const fallback = st ? buildLocalPreWashSummary(st, { maxChars: 260, sanitize }) : '';
    return { summary: fallback, source: fallback ? 'instant_local_fallback' : 'empty', preWarmed: false };
  }

  function peekPreWashedSummary(key) {
    return preWashedByKey.get(String(key || '').trim()) || null;
  }

  function clearPreWashedSummary(key) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return false;
    return preWashedByKey.delete(cleanKey);
  }

  function getPoolStats() {
    return {
      maxActiveGroupPool: capK,
      activeGroups: [...groupLru.keys()],
      preWashedCachedCount: preWashedByKey.size,
      preWashInFlightCount: inFlightByKey.size,
    };
  }

  async function waitForInFlight(key = '') {
    if (key) {
      const p = inFlightByKey.get(String(key).trim());
      if (p) await p;
      return;
    }
    await Promise.allSettled([...inFlightByKey.values()]);
  }

  return {
    touchGroupActivity,
    maybeSchedulePreWash,
    consumePreWashedSummary,
    peekPreWashedSummary,
    clearPreWashedSummary,
    getPoolStats,
    waitForInFlight,
  };
}

/**
 * 异步单飞防抖原子 JSON 写入器
 */
export function createAsyncAtomicJsonWriter(filePath, {
  debounceMs = 350,
  syncWriteFn = null,
  serializeOffThread = null,
  log = () => {},
} = {}) {
  const targetFile = path.resolve(String(filePath || ''));
  let timer = null;
  let dirty = false;
  let latestBuilder = null;
  let inFlight = null;
  let writeEpoch = 0;

  async function atomicWriteAsync(content) {
    const dir = path.dirname(targetFile);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = `${targetFile}.${process.pid}.${Date.now().toString(36)}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await fs.promises.writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 });
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await fs.promises.rename(tmp, targetFile);
          return;
        } catch (err) {
          const code = String(err?.code || '');
          if (attempt < 2 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
            await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
            continue;
          }
          if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
            await fs.promises.writeFile(targetFile, content, { encoding: 'utf8', mode: 0o600 });
            return;
          }
          throw err;
        }
      }
    } finally {
      try { await fs.promises.unlink(tmp); } catch {}
    }
  }

  async function pumpAsync() {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      while (dirty && latestBuilder) {
        dirty = false;
        const startEpoch = writeEpoch;
        let snapshot;
        try {
          snapshot = typeof latestBuilder === 'function' ? latestBuilder() : latestBuilder;
        } catch (err) {
          log(`[async-writer] 构建快照失败 (${path.basename(targetFile)}): ${err?.message ?? err}`);
          break;
        }
        try {
          let jsonText = '';
          if (typeof serializeOffThread === 'function') {
            jsonText = await serializeOffThread(snapshot);
          } else {
            jsonText = `${JSON.stringify(snapshot, null, 2)}\n`;
          }
          if (writeEpoch !== startEpoch && !dirty) break;
          await atomicWriteAsync(jsonText);
        } catch (err) {
          log(`[async-writer] 异步写入失败 (${path.basename(targetFile)}): ${err?.message ?? err}`);
        }
      }
    })().finally(() => {
      inFlight = null;
      if (dirty) void pumpAsync();
    });
    return inFlight;
  }

  function schedule(builder) {
    if (builder !== undefined) latestBuilder = builder;
    dirty = true;
    writeEpoch += 1;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (dirty) void pumpAsync();
    }, Math.max(20, Number(debounceMs) || 350));
    timer.unref?.();
  }

  function flushSync(overrideBuilder = undefined) {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (overrideBuilder !== undefined) latestBuilder = overrideBuilder;
    dirty = false;
    writeEpoch += 1;
    if (!latestBuilder) return false;
    try {
      const data = typeof latestBuilder === 'function' ? latestBuilder() : latestBuilder;
      if (typeof syncWriteFn === 'function') {
        syncWriteFn(targetFile, data);
      } else {
        fs.mkdirSync(path.dirname(targetFile), { recursive: true });
        const tmp = `${targetFile}.${process.pid}.sync.${crypto.randomBytes(4).toString('hex')}.tmp`;
        try {
          fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
          fs.renameSync(tmp, targetFile);
        } finally {
          try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
        }
      }
      return true;
    } catch (err) {
      log(`[async-writer] 同步兜底落盘失败 (${path.basename(targetFile)}): ${err?.message ?? err}`);
      return false;
    }
  }

  async function flushAsync() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (dirty) await pumpAsync();
    else if (inFlight) await inFlight;
  }

  function isPending() {
    return Boolean(dirty || timer || inFlight);
  }

  return {
    schedule,
    flushSync,
    flushAsync,
    isPending,
  };
}

const HAKIMI_SCORE_TAG_RE = /\[HAKIMI_SCORE\]([\s\S]*?)\[\/HAKIMI_SCORE\]|```hakimi-score\s*([\s\S]*?)```/gi;

/**
 * 在消息按单条字数上限裁剪与送显前提取并剥离 [HAKIMI_SCORE]...[/HAKIMI_SCORE] 乐谱块（Issue #66）：
 * - 避免极速回复路径 truncateText 截断长乐谱闭标签导致解析失败；
 * - 避免群聊直接刷出整段原始 JSON 乐谱。
 */
export function extractAndStripHakimiScoreBlocks(rawText = '') {
  const source = String(rawText ?? '');
  if (!source || (!/\[HAKIMI_SCORE\]/i.test(source) && !/```hakimi-score/i.test(source))) {
    return { cleanText: source, scoreBlocks: [] };
  }
  const scoreBlocks = [];
  const stripped = source.replace(HAKIMI_SCORE_TAG_RE, (_, tagBody, fenceBody) => {
    const body = String(tagBody ?? fenceBody ?? '').trim();
    if (body) scoreBlocks.push(body);
    return '';
  });
  const cleanText = stripped.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText, scoreBlocks };
}

/**
 * 绑定当前唤醒回合的编曲触发人鉴权上下文（Issue #66）：
 * - 私聊主人会话恒为 isOwner=true；
 * - 群聊按本轮未读快照（优先带编曲意图的消息，否则取本轮未读发起人）锁定 isOwner，
 *   绝不因回合生成期间或之后的路人插话丢失主人权限，也不因非主人请求后主人随口插话而误授权限。
 */
export function resolveTurnComposerOwnerContext({ st, cfg, key = '', isOwnerSession = false } = {}) {
  if (isOwnerSession) {
    return { isOwner: true, triggerUserId: String(cfg?.ownerQQ || ''), source: 'owner_session', at: Date.now() };
  }
  const ownerQq = String(cfg?.ownerQQ ?? '').trim();
  const ownerWx = String(cfg?.wechatDual?.ownerId ?? cfg?.wechat?.ownerId ?? '').trim();
  const isWx = String(key || '').startsWith('wechat:');
  const checkMsgOwner = (m) => {
    if (!m || m.isSelf) return false;
    if (m.isOwner === true) return true;
    const uid = String(m.userId ?? m.senderId ?? '').trim();
    if (!uid) return false;
    return isWx ? Boolean(ownerWx && uid === ownerWx) : Boolean(ownerQq && uid === ownerQq);
  };
  const unread = (Array.isArray(st?.unread) ? st.unread : []).filter((m) => m && !m.isSelf);
  const pool = unread.length > 0
    ? unread
    : (Array.isArray(st?.recentMessages) ? st.recentMessages : []).filter((m) => m && !m.isSelf).slice(-4);
  if (pool.length === 0) {
    return { isOwner: false, triggerUserId: '', source: 'empty_pool', at: Date.now() };
  }
  const composeMsgs = pool.filter((m) => COMPOSE_MUSIC_INTENT_RE.test(String(m.plain || m.text || '')));
  if (composeMsgs.length > 0) {
    const ownerHit = composeMsgs.find((m) => checkMsgOwner(m));
    if (ownerHit) {
      return {
        isOwner: true,
        triggerUserId: String(ownerHit.userId ?? ownerHit.senderId ?? ownerQq),
        source: 'compose_intent_owner',
        at: Date.now(),
      };
    }
    const firstNonOwner = composeMsgs[0];
    return {
      isOwner: false,
      triggerUserId: String(firstNonOwner?.userId ?? firstNonOwner?.senderId ?? ''),
      source: 'compose_intent_non_owner',
      at: Date.now(),
    };
  }
  const initiator = pool[0];
  const initiatorIsOwner = checkMsgOwner(initiator);
  return {
    isOwner: initiatorIsOwner,
    triggerUserId: String(initiator?.userId ?? initiator?.senderId ?? ''),
    source: initiatorIsOwner ? 'turn_initiator_owner' : 'turn_initiator_non_owner',
    at: Date.now(),
  };
}
