/**
 * 防空头承诺（Empty-Promise）净室检测与单轮自动追问拦截器 (src/empty-promise-guard.js)
 *
 * 解决痛点：
 * 模型在聊天回合中偶尔会只口头承诺「稍等，我去查一下 / 马上帮你搜 / 这就给你画一张 / 让我看看图片」，
 * 但当轮实际未调用任何查询、识图、联网搜索或生图工具就直接结束了回合，导致群友或主人一直干等。
 *
 * 严格约束：
 * 1. 仅在当轮「非发送类动作/查询工具调用数 === 0」且未使用 <lookup/> / 编曲块时触发；
 * 2. 必须同时命中「即时推迟/过渡承诺词」与「需要外部工具支撑的动作动词」，并排除否定/坦白能力边界句，杜绝日常闲聊误判；
 * 3. 每个会话单次唤醒最多追问修正 1 次（防死循环）。
 */

import { createHash } from 'node:crypto';

const XML_TAG_STRIP_RE = /<\/?(?:cat-reply|cat-silent|lookup)\b[^>]*>/gi;
const SILENT_ONLY_RE = /^\s*(?:\[(?:SILENT|SKIP|NO_REPLY)\]|[。\.…·]+)\s*$/i;

// 明确表达「做不到/查不到/看不到/不会」的诚实回复绝不拦截
const HONEST_REFUSAL_RE = /(?:查不到|搜不到|看不到|打不开|看不了|没法查|没办法|无法(?:查看|查询|搜索|生成|画)|不能(?:上网|联网|看图|生图|画)|没有(?:联网|搜索|画图|看图|对应)(?:工具|权限|功能)|不知道怎么查|你自己去?查)/u;

// 模式 A：即时过渡承诺 + 0~16 字内紧跟工具类动作（查/搜/看图/画图/翻记录/设提醒）
const DEFERRAL_WITH_TOOL_VERB_RE = /(?:稍等(?:一下|片刻|一会儿?)?(?:哈|哦|喵|呀|啦)?|等我(?:一下|几秒|片刻|一会儿?|查查|看看|搜搜)?(?:哈|哦|喵|呀|啦)?|等(?:一下|会儿?)(?:我|哈|喵|呀)?|稍候|我?(?:马上|这就|现在就|立刻)(?:去|帮你|给你|替你)?|(?:让我|容我)先?(?:去|帮你|给你)?|我先(?:去|帮你|给你))(?:[^。！？!?\r\n]{0,14})(?:查一下|查一查|查查|去查|搜一下|搜一搜|搜搜|检索|搜索|查下|搜下|看看(?:这张|那张|图片|照片|视频|转发|聊天记录|日程)|看下(?:图|照片|视频|记录)|点开看|画一?[张幅个]|给你画|帮你画|生成一?[张幅个]|生图|翻一下(?:记录|历史|记忆)|读一下(?:文件|文章|链接))/u;

// 模式 B：整条短回复完全是过渡性敷衍句（如「好哒，稍等一下喵～」「收到，等我几秒！」）
const PURE_WAIT_PLACEHOLDER_RE = /^(?:好的?|好哒|好呀|好嘞|收到|明白|行|嗯嗯|噢|哦|ok|OK|喵~?)[，,、！!~～\s]*(?:稍等(?:一下|片刻|一会儿?)?(?:哈|哦|喵|呀|啦)?|等我(?:一下|几秒|一会儿?|片刻)?(?:哈|哦|喵|呀|啦)?|容我(?:一下|想想)(?:哈|喵|呀)?)[，,！!~～~。…]*$/u;

export function stripReplyEnvelopeForPromiseCheck(rawText = '') {
  const src = String(rawText ?? '').trim();
  if (!src) return '';
  const catReplies = [...src.matchAll(/<cat-reply\b[^>]*>([\s\S]*?)<\/cat-reply>/gi)];
  const extracted = catReplies.length > 0
    ? catReplies.map((m) => String(m[1] || '').trim()).filter(Boolean).join(' ')
    : src;
  return extracted
    .replace(XML_TAG_STRIP_RE, ' ')
    .replace(/\{\{\s*k\s*[:：][^}]+\}\}/gi, ' ')
    .replace(/\s*\|\|\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 检测模型完成态输出是否属于「未调任何工作工具的空头承诺」。
 *
 * @param {string} rawText 模型原始输出或拟发送气泡文本
 * @param {object} [opts]
 * @param {number} [opts.nonSendToolCount=0] 本轮实际执行过的非发送类工具（看图/搜索/查历史/生图/日程等）次数
 * @param {boolean} [opts.alreadyRetried=false] 本轮是否已经触发过一次空头承诺追问
 * @param {boolean} [opts.hasLookup=false] 是否携带宿主 <lookup/> 代查标签
 * @param {boolean} [opts.hasScoreBlock=false] 是否携带编曲乐谱块
 */
export function detectEmptyToolPromise(rawText = '', {
  nonSendToolCount = 0,
  alreadyRetried = false,
  hasLookup = false,
  hasScoreBlock = false,
} = {}) {
  if (alreadyRetried || Number(nonSendToolCount) > 0 || hasLookup || hasScoreBlock) {
    return { matched: false, reason: '', matchedPhrase: '', digest: '' };
  }
  const raw = String(rawText ?? '').trim();
  if (!raw || /<cat-silent\b/i.test(raw) || /<lookup\b/i.test(raw)) {
    return { matched: false, reason: '', matchedPhrase: '', digest: '' };
  }
  const clean = stripReplyEnvelopeForPromiseCheck(raw);
  if (!clean || SILENT_ONLY_RE.test(clean)) {
    return { matched: false, reason: '', matchedPhrase: '', digest: '' };
  }
  // 长回复（> 130 字）通常已经给出了实质回答，不作空头承诺拦截
  if (clean.length > 130) {
    return { matched: false, reason: '', matchedPhrase: '', digest: '' };
  }
  if (HONEST_REFUSAL_RE.test(clean)) {
    return { matched: false, reason: '', matchedPhrase: '', digest: '' };
  }

  const mTool = DEFERRAL_WITH_TOOL_VERB_RE.exec(clean);
  if (mTool) {
    const phrase = String(mTool[0] || '').trim().slice(0, 48);
    return {
      matched: true,
      reason: 'deferred_tool_promise_without_call',
      matchedPhrase: phrase,
      digest: createHash('sha256').update(clean).digest('hex').slice(0, 8),
    };
  }

  const mWait = PURE_WAIT_PLACEHOLDER_RE.exec(clean);
  if (mWait) {
    const phrase = String(mWait[0] || '').trim().slice(0, 48);
    return {
      matched: true,
      reason: 'pure_wait_placeholder_without_call',
      matchedPhrase: phrase,
      digest: createHash('sha256').update(clean).digest('hex').slice(0, 8),
    };
  }

  return { matched: false, reason: '', matchedPhrase: '', digest: '' };
}

/**
 * 构造单次防空头承诺自愈追问提示词。
 */
export function buildEmptyPromiseNudgePrompt({
  matchedPhrase = '',
  mode = 'v2-pre-send',
  key = '',
  readThroughSeq = 0,
} = {}) {
  const quote = matchedPhrase ? `（「${matchedPhrase}」` + '）' : '';
  if (mode === 'whale-sync') {
    return [
      `【系统防空头承诺拦截】你上一条拟发送回复${quote}向对方承诺去查询/看图/处理，但外部微信 Webhook 同步回合不会自动挂起执行后续动作，直接发出会让对方一直空等。`,
      '请立即改写为直接给出你当前已知的真实回答；若确实无法联网或看不到对应内容，请按角色语气自然坦诚说明，不要说“稍等我去查/马上给你画”。',
    ].join('\n');
  }
  const seqHint = Number.isSafeInteger(readThroughSeq) && readThroughSeq > 0
    ? `，完成后带上 throughSeq=${readThroughSeq} 收尾`
    : '';
  if (mode === 'v2-after-send') {
    return [
      `【系统防空头承诺追问】你刚刚在会话 ${key || ''} 发送了过渡承诺${quote}，但本轮尚未调用任何查询、识图、搜索或生图工具就直接结束了回合！`,
      `请立即在同一回合内调用对应工具（如 qq_get_message_images / web_search / <lookup/> / 生图工具）并把真实结果发给对方${seqHint}；若当前确实没有对应工具或权限，请立刻补发一句自然坦诚的说明，不要让对方干等。`,
    ].join('\n');
  }
  return [
    `【系统防空头承诺拦截】你刚刚拟输出的回复${quote}尚未送达聊天窗口——因为你承诺了去查询/看图/生图，但本轮实际未调用任何工具！`,
    `请不要只发“稍等我去查”，而是**现在立刻调用所需工具**拿到结果后直接回复${seqHint}（或使用 <lookup type="memory|slang" query="..."/> 代查）；若没有对应工具，请直接如实回答，不要许下空头承诺。`,
  ].join('\n');
}
