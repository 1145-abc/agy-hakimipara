/**
 * 基米求真 · 群聊谣言核验与辟谣引擎 (src/fact-check.js)
 *
 * - 支持「主动召唤」（基米求真 / 求真 / 查真假）与「自动静默嗅探」（转发新闻 / 合并转发 / 疑似谣言词）
 * - 自动提取内容指纹提供 24h 本地 0 Token 辟谣缓存，避免热门谣言重复消耗额度
 * - 强制要求 AI 通过 web_search 多信源交叉核验并核对发生年份，严禁凭记忆编造；自动嗅探遵循“只辟假、不杠真”原则
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_FACT_CHECK_CONFIG = Object.freeze({
  enabled: false,
  autoSniff: false,
  triggerKeywords: ['基米求真', '求真', '查真假', '帮查真假', '这是真的吗', '真的假的'],
  allowGroups: [],
  cooldownSeconds: 300,
  cacheHours: 24,
});

const HIGH_RISK_RUMOR_PATTERNS = [
  { label: '紧急通知/速转', re: /紧急通知|紧急提醒|火速转发|转给家人|转给身边的|扩散周知|千万别|一定要看|不转不是/i, weight: 2 },
  { label: '内部/刚证实口吻', re: /内部消息|刚刚证实|刚刚宣布|内部流出|彻底凉了|惊天黑幕|绝密文件|官方已下令/i, weight: 2 },
  { label: '民生收费/停水断网谣言词', re: /全面收费|微信收费|取消退休金|明天起停水|明天起全市停电|医保清零|全面封控|全城消杀/i, weight: 2 },
  { label: '健康恐慌词', re: /100%致癌|剧毒千万别吃|立刻停用|查出全部销毁|医院已禁止/i, weight: 2 },
  { label: '标题党煽动词', re: /震惊[!！]?|太可怕了|国家终于出手|全网删光前速看/i, weight: 1 },
];

export function normalizeFactCheckConfig(raw = {}, existing = DEFAULT_FACT_CHECK_CONFIG) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const prev = existing && typeof existing === 'object' ? existing : DEFAULT_FACT_CHECK_CONFIG;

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

  const parseKeywords = (val) => {
    const arr = Array.isArray(val)
      ? val
      : (typeof val === 'string' ? val.split(/[\s,，、;；]+/) : []);
    const clean = [...new Set(arr.map((x) => String(x || '').trim()).filter((x) => x.length >= 2 && x.length <= 24))].slice(0, 20);
    return clean.length > 0 ? clean : [...DEFAULT_FACT_CHECK_CONFIG.triggerKeywords];
  };

  const rawCd = Number(src.cooldownSeconds !== undefined ? src.cooldownSeconds : prev.cooldownSeconds);
  const cooldownSeconds = Number.isFinite(rawCd) ? Math.min(3600, Math.max(30, Math.round(rawCd))) : 300;

  const rawCache = Number(src.cacheHours !== undefined ? src.cacheHours : prev.cacheHours);
  const cacheHours = Number.isFinite(rawCache) ? Math.min(168, Math.max(1, Math.round(rawCache))) : 24;

  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : Boolean(prev.enabled),
    autoSniff: src.autoSniff !== undefined ? Boolean(src.autoSniff) : Boolean(prev.autoSniff),
    triggerKeywords: src.triggerKeywords !== undefined
      ? parseKeywords(src.triggerKeywords)
      : parseKeywords(prev.triggerKeywords),
    allowGroups: src.allowGroups !== undefined
      ? parseGroups(src.allowGroups)
      : parseGroups(prev.allowGroups),
    cooldownSeconds,
    cacheHours,
  };
}

export function isFactCheckSessionAllowed(sessionKey, config = DEFAULT_FACT_CHECK_CONFIG) {
  const cfg = normalizeFactCheckConfig(config);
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

/**
 * 提取消息归一化指纹（剔除称呼/@提及/求真口令与空白符号），用于同谣言 24h 去重缓存。
 * - 解包 `[引用 发送者：正文]` 外壳以保留被引用文本主张，同时剥除发送者昵称与 `@QQ号/@昵称`，
 *   防止引用纯图片（如 `[引用 某人：[图片]]@1115738123 基米求真`）时误将 QQ 号算作指纹导致不同图片串缓存。
 * - 若传入稳定媒体标识 `mediaKeys`（如图片 MD5 文件名），对纯图求真生成该图片专属指纹，无稳定标识则返回空串不写缓存。
 */
export function computeClaimFingerprint(text = '', { mediaKeys = [] } = {}) {
  const cleanMediaKeys = Array.isArray(mediaKeys)
    ? [...new Set(mediaKeys.map((k) => String(k || '').trim()).filter((k) => k.length >= 6))]
    : [];
  const stripped = String(text || '')
    .replace(/\[画面:[^\]]*\]/g, ' ')
    .replace(/\[引用消息\]/g, ' ')
    .replace(/\[引用[:：\s]+[^：:\]\n]{1,40}[：:]\s*/g, ' ')
    .replace(/\[(?:图片|语音|视频|表情|转发|文件|@)[^\]]*\]/g, ' ')
    .replace(/@全体成员/g, ' ')
    .replace(/@\d{5,20}\b/g, ' ')
    .replace(/(?:^|[\]\s])@[^\s@]{1,32}/g, ' ')
    .replace(/(?:基米求真|帮查真假|查真假|求真|真的假的|这是真的吗)/gi, ' ');
  const normalized = stripped
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase();
  if (normalized.length < 8) {
    if (cleanMediaKeys.length > 0) {
      return crypto.createHash('sha256').update(`media:${cleanMediaKeys.join('|')}`).digest('hex').slice(0, 16);
    }
    return '';
  }
  const payload = cleanMediaKeys.length > 0
    ? `${normalized}|media:${cleanMediaKeys.join('|')}`
    : normalized;
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * 评估当前消息是否触发「基米求真」。
 */
export function detectFactCheckTrigger({
  plainContent = '',
  textContent = '',
  hasForward = false,
  hasMedia = false,
  mediaKeys = [],
  sessionKey = '',
  config = DEFAULT_FACT_CHECK_CONFIG,
  atOnly = false,
  explicitAtBot = false,
  now = Date.now(),
  lastAutoAt = 0,
  ignoreGate = false,
} = {}) {
  const cfg = normalizeFactCheckConfig(config);
  if (!ignoreGate && !isFactCheckSessionAllowed(sessionKey, cfg)) {
    return { triggered: false, reason: 'disabled_or_not_allowed' };
  }

  const plain = String(plainContent || '').trim();
  const fullText = String(textContent || plain).trim();

  // 使用完整可见内容（包含引用原文 / 分享卡片摘要）与稳定媒体标识计算指纹，避免纯图引用误用 @QQ号 串缓存
  const fingerprint = computeClaimFingerprint(fullText.length > plain.length ? fullText : plain, { mediaKeys });

  // 仅 @ 唤醒 (at_only) 群聊防穿透：未显式 @ 机器人时，屏蔽「真的假的」等日常口头禅与自动嗅探，仅放行显式「基米求真」前缀指令
  if (atOnly && !ignoreGate && !explicitAtBot) {
    if (/^基米求真/u.test(plain)) {
      return {
        triggered: true,
        mode: 'manual',
        keyword: '基米求真',
        score: 10,
        matchedSignals: ['前缀:基米求真'],
        fingerprint,
      };
    }
    return { triggered: false, reason: 'at_only_requires_at' };
  }

  const matchedKw = cfg.triggerKeywords.find((kw) => kw && plain.includes(kw));

  if (matchedKw) {
    return {
      triggered: true,
      mode: 'manual',
      keyword: matchedKw,
      score: 10,
      matchedSignals: [`关键词:${matchedKw}`],
      fingerprint,
    };
  }

  if ((atOnly || !cfg.autoSniff) && !ignoreGate) {
    return { triggered: false, reason: 'auto_sniff_off' };
  }

  if (!ignoreGate && lastAutoAt > 0 && (now - lastAutoAt) < cfg.cooldownSeconds * 1000) {
    return { triggered: false, reason: 'cooldown' };
  }

  let score = 0;
  const matchedSignals = [];
  if (hasForward) {
    score += 2;
    matchedSignals.push('合并转发');
  }
  if (/https?:\/\//i.test(fullText) || /\[分享\]|\[小程序\]|新闻|快讯|通报/i.test(fullText)) {
    score += 1;
    matchedSignals.push('分享/新闻载体');
  }
  if (fullText.length >= 80) {
    score += 1;
    matchedSignals.push('长文本消息');
  }
  if (hasMedia && fullText.length >= 20) {
    score += 1;
    matchedSignals.push('带图消息');
  }
  for (const rule of HIGH_RISK_RUMOR_PATTERNS) {
    if (rule.re.test(fullText)) {
      score += rule.weight;
      matchedSignals.push(rule.label);
    }
  }

  // 自动嗅探严格阈值：至少 3 分（例如「合并转发/长文 + 高风险谣言特征词」），防日常水群误触发
  if (score >= 3 && (cfg.autoSniff || ignoreGate)) {
    return {
      triggered: true,
      mode: 'auto',
      score,
      matchedSignals,
      fingerprint,
    };
  }

  return { triggered: false, score, matchedSignals, reason: 'below_threshold' };
}

/**
 * 构造注入给 AI 的核验指令（要求先拆包/识图 + 多信源联网搜索 + 严格五档定级）。
 */
export function buildFactCheckDirective({
  mode = 'manual',
  sender = '',
  hasForward = false,
  forwardIds = [],
  hasMedia = false,
  quotedTarget = null,
} = {}) {
  const isAuto = mode === 'auto';
  const hasExplicitQuote = Boolean(quotedTarget && typeof quotedTarget === 'object');
  const effForwardIds = hasExplicitQuote && Array.isArray(quotedTarget.forwardIds)
    ? quotedTarget.forwardIds
    : (Array.isArray(forwardIds) ? forwardIds : []);
  const effHasForward = hasExplicitQuote
    ? effForwardIds.length > 0
    : Boolean(hasForward || effForwardIds.length > 0);
  const effHasMedia = hasExplicitQuote
    ? Boolean(quotedTarget.hasMedia ?? hasMedia)
    : Boolean(hasMedia);

  const unpackHints = [];
  if (effHasForward) {
    const idNote = effForwardIds.length > 0
      ? `（合并转发 id: ${effForwardIds.join(', ')}）`
      : '';
    unpackHints.push(`先调用 qq_get_forward_msg${idNote} 展开查看该目标转发的完整内容`);
  }
  if (effHasMedia) {
    const targetImgId = String(quotedTarget?.imageMessageId || quotedTarget?.messageId || '').trim();
    const imgTargetNote = targetImgId
      ? `（若快照 preCachedImages 已提供 messageId="${targetImgId}" 的 filePath 可直接 read_file 查看，否则调用 qq_get_message_images 传入 messageId="${targetImgId}"）`
      : '（若快照含 preCachedImages 可直接 read_file 查看，否则调用 qq_get_message_images）';
    unpackHints.push(`先查看目标图片${imgTargetNote}，读取图片/新闻长图里的核心文字、发布账号与时间落款`);
  }

  const quoteLockLines = [];
  if (hasExplicitQuote) {
    const qMeta = [
      quotedTarget.sender ? `发送者：${quotedTarget.sender}` : '',
      quotedTarget.messageId ? `被引用 messageId=${quotedTarget.messageId}` : '',
      quotedTarget.seq ? `本地 seq=${quotedTarget.seq}` : '',
      quotedTarget.imageMessageId && quotedTarget.imageMessageId !== quotedTarget.messageId
        ? `关联媒体 messageId=${quotedTarget.imageMessageId}`
        : '',
    ].filter(Boolean).join('，');
    const qPreview = String(quotedTarget.preview || '').trim();
    quoteLockLines.push(
      `🎯【引用锁定铁律】本次求真由用户明确引用指定消息触发（${qMeta || '见当前求真消息的 [引用] 标记'}${qPreview ? `，引用摘要：${qPreview.slice(0, 100)}` : ''}）。你必须且只能核验这条被引用消息（及其附带图片/转发）本身的内容，严禁去核验群聊快照里其他未被引用的图片、合并转发或上下文聊天记录！`,
    );
  }

  const steps = [
    `🔍【基米求真任务触发】（模式：${isAuto ? '自动静默嗅探' : '群友主动求真'}，触发人：${sender || '群友'}）`,
    ...quoteLockLines,
    unpackHints.length > 0
      ? `1. 多模态拆包：${unpackHints.join('；并')}，提炼出 1~3 个可核验的核心事实主张（谁/何时/何地/发生了什么）。`
      : `1. 提取主张：${hasExplicitQuote ? '仅从上述被引用消息原文及用户追问中' : '从当前消息及被引用原文中'}，提炼出 1~3 个可核验的核心事实主张（谁/何时/何地/发生了什么）。`,
    '2. 权威联网查证：必须调用 web_search（限 2~3 次内）检索核心事件 +「辟谣 / 官方通报 / 联合辟谣平台 / 央视新闻」，重点核对发生年份与主体，严禁仅凭记忆猜测或用自媒体营销号佐证！',
    '3. 五档定级与求真卡格式（务必在第一行保留「🔍【基米求真】」标题方便系统入库缓存）：',
    '   🔍【基米求真】<选一档：✅ 属实 ｜ ❌ 谣言 ｜ ⚠️ 夸大/断章取义 ｜ 🕒 旧闻翻炒 ｜ ❓ 暂无权威定论>',
    '   📌 核验内容：<一句话概括核验对象>',
    '   🧾 查证结论：<1~3 句说清事实、时间年份及官方辟谣要点>',
    '   🔗 参考信源：<列出核验依据的机构/媒体名，查不到就写暂无权威信源>',
    '   🐾 猫猫锐评：<结合当前角色卡人设顺嘴吐槽或提醒一句>',
  ];

  if (isAuto) {
    steps.push('4. 反杠精铁律：当前为自动静默嗅探模式——只有在查证后确凿属于「❌ 谣言 / ⚠️ 夸大/断章取义 / 🕒 旧闻翻炒」时才调用 qq_send_message 辟谣；若内容属实或暂无定论，直接调用 qq_mark_read 闭嘴潜水！');
  } else {
    steps.push('4. 主动求真收尾：无论属于五档中的哪一档，查证后都通过 qq_send_message(throughSeq=快照readThroughSeq) 给出清晰答复。');
  }

  return steps.join('\n');
}

export function extractVerdictFromReply(reply = '') {
  const s = String(reply || '');
  if (/❌\s*谣言|假消息|系谣言|不实信息/.test(s)) return 'rumor';
  if (/🕒\s*旧闻翻炒|旧闻|移花接木/.test(s)) return 'outdated';
  if (/⚠️\s*夸大|断章取义|以偏概全/.test(s)) return 'exaggerated';
  if (/✅\s*属实|情况属实|为真/.test(s)) return 'true';
  return 'uncertain';
}

export function isDebunkVerdict(verdict = '') {
  return verdict === 'rumor' || verdict === 'outdated' || verdict === 'exaggerated';
}

/**
 * 持久化辟谣记录与 24h 本地缓存（<stateDir>/fact-check-cache.json）。
 */
export function createFactCheckStore(stateDir) {
  const file = path.join(stateDir, 'fact-check-cache.json');
  let data = { records: [] };

  const load = () => {
    if (!fs.existsSync(file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && Array.isArray(parsed.records)) {
        data = { records: parsed.records.slice(-100) };
      }
    } catch {}
  };
  load();

  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ records: data.records.slice(-100) }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  };

  function lookupCache(fingerprint, cacheHours = 24, now = Date.now()) {
    const fp = String(fingerprint || '').trim();
    if (!fp) return null;
    const ttlMs = Math.max(1, Number(cacheHours) || 24) * 3600_000;
    for (let i = data.records.length - 1; i >= 0; i -= 1) {
      const rec = data.records[i];
      if (rec?.fingerprint === fp && (now - (Number(rec.ts) || 0)) <= ttlMs) {
        return { ...rec };
      }
    }
    return null;
  }

  function saveRecord({ fingerprint = '', sessionKey = '', mode = 'manual', verdict = '', preview = '', reply = '' } = {}) {
    const text = String(reply || '').trim();
    if (!text) return null;
    const cleanVerdict = verdict || extractVerdictFromReply(text);
    const rec = {
      id: crypto.randomUUID(),
      fingerprint: String(fingerprint || '').trim(),
      sessionKey: String(sessionKey || '').trim(),
      mode: String(mode || 'manual'),
      verdict: cleanVerdict,
      preview: String(preview || '').slice(0, 120),
      reply: text.slice(0, 1500),
      ts: Date.now(),
    };
    if (rec.fingerprint) {
      data.records = data.records.filter((x) => x.fingerprint !== rec.fingerprint);
    }
    data.records.push(rec);
    if (data.records.length > 100) data.records = data.records.slice(-100);
    save();
    return { ...rec };
  }

  function listRecords(limit = 30) {
    const n = Math.min(100, Math.max(1, Number(limit) || 30));
    return data.records.slice(-n).reverse().map((x) => ({ ...x }));
  }

  function clearRecords() {
    data.records = [];
    save();
    return true;
  }

  return {
    lookupCache,
    saveRecord,
    listRecords,
    clearRecords,
  };
}
