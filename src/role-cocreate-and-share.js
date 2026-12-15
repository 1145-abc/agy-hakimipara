/**
 * 角色卡 AI 多模态共创引擎（发图 + 一句话写卡/改卡）、隐私与画师署名自检器及 agy-soul-cards 投稿包导出器
 * (src/role-cocreate-and-share.js)
 */
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import {
  ROLE_FRONTMATTER_FIELD_ORDER,
  extractRoleMetadata,
  parseRoleFrontmatter,
  serializeRoleFrontmatter,
} from './role-card.js';
import { detectAndValidateRoleAvatar } from './soul-market.js';
import { SENSITIVE_RE } from './sensitive.js';

export const VOICE_CRAFT_PARADIGMS = Object.freeze({
  gemineko_thin_mask: {
    id: 'gemineko_thin_mask',
    label: '薄专业面具 · Gemineko 范式',
    promptRules: [
      '采用「薄专业面具（Thin Professional Mask）」写卡工艺：',
      '1. 纯对话无舞台动作旁白：严禁输出 `*摇尾巴*`、`（歪头蹭蹭）` 等星号或括号动作描写，情绪全部藏进句式长短、停顿与用词选择里。',
      '2. 首尾书挡式特征、中段零杂音：口癖或角色语气词（如句尾轻词）只在开场打招呼或收尾放松时自然轻露；一旦进入排查问题、讲正事或认真倾听的中段，保持干脆利落零卖萌杂音，严禁每句机械叠尾词。',
      '3. 80 字以内高密度 `anchor`（灵魂锚点）：用一句话精准锚定外貌特征、核心性格反差与说话声线边界，供长对话续聊省流轮次常驻防漂移。',
      '4. 必须包含 3 组「声线校准对话示例」（日常闲聊 / 认真做事或排错 / 深夜陪伴或被夸奖），使用 `{{user}}` 与 `{{char}}` 占位符。',
    ].join('\n'),
  },
  companion_warm: {
    id: 'companion_warm',
    label: '日常温度陪伴范式',
    promptRules: [
      '采用「生活流真实朋友陪伴」写卡工艺：',
      '1. 像微信/QQ 上熟稔的老朋友一样自然接话，短句有呼吸感，拒绝客服式长排比和说教式安慰。',
      '2. 明确角色的小习惯、偏爱事物、作息性格反差，以及面对 `{{user}}` 疲惫、开心或吐槽时的自然反应。',
      '3. 生成 80 字以内一句话 `anchor` 灵魂锚点，并附 3 组贴近即时通讯短消息节奏的对话校准示例。',
    ].join('\n'),
  },
  immersive_rp: {
    id: 'immersive_rp',
    label: '沉浸感角色扮演范式',
    promptRules: [
      '采用「高辨识度世界观与性格张力」写卡工艺：',
      '1. 鲜明刻画角色身份背景、外貌视觉记忆点、外冷内热或言行反差，以及与 `{{user}}` 的专属羁绊关系。',
      '2. 语言风格富有画面感与角色独有词汇，避免千篇一律的模板套话。',
      '3. 生成 80 字以内一句话 `anchor` 灵魂锚点，并附 3 组展现性格张力的对话校准示例。',
    ].join('\n'),
  },
});

export function computeRoleContentSha256(content) {
  const normalized = String(content ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trimEnd();
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function slugifyCardId(rawName, fallback = 'custom-soul') {
  const raw = String(rawName ?? '').trim().toLowerCase();
  const ascii = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (ascii && /^[a-z0-9][a-z0-9-]{1,39}$/.test(ascii)) return ascii;
  const hash8 = createHash('sha256').update(raw || fallback, 'utf8').digest('hex').slice(0, 8);
  return `${fallback}-${hash8}`;
}

export function decodeOptionalAvatarDataUrl(dataUrl, fileNameHint = 'cocreate-avatar.png') {
  const raw = String(dataUrl ?? '').trim();
  if (!raw) return null;
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw);
  const b64 = m ? m[2].replace(/\s+/g, '') : raw.replace(/\s+/g, '');
  if (!b64) return null;
  const buffer = Buffer.from(b64, 'base64');
  const info = detectAndValidateRoleAvatar(buffer, fileNameHint);
  return {
    buffer,
    mimeType: info.mimeType,
    ext: info.ext,
    isRaster: info.isRaster,
  };
}

export function buildCoCreatePrompts({
  mode = 'create',
  prompt = '',
  roleName = '',
  paradigm = 'gemineko_thin_mask',
  existingContent = '',
  hasImage = false,
} = {}) {
  const chosen = VOICE_CRAFT_PARADIGMS[paradigm] || VOICE_CRAFT_PARADIGMS.gemineko_thin_mask;
  const isRevise = mode === 'revise' && Boolean(String(existingContent || '').trim());
  const existingMeta = isRevise ? extractRoleMetadata(existingContent, roleName) : null;

  const systemPrompt = [
    '你是一位顶尖的 AI 角色卡架构师（Soul Card Studio），精通 `agy-soul` YAML Frontmatter + Markdown 角色卡规范与即时通讯自然对话声线设计。',
    '严禁调用任何外部工具、严禁输出解释性寒暄，必须且只能输出一个合法的 JSON 对象（不要包裹在多余的散文中）。',
    chosen.promptRules,
    '【宏变量规范】正文中凡指代角色自身请统一使用 `{{char}}`（或第一人称“我”），指代对话伙伴/主人统一使用 `{{user}}`。严禁写入任何旧版 `[SILENT]` 或“按空格分句”指令。',
    '【返回 JSON 结构（所有字段必填）】',
    '{',
    '  "name": "角色显示名（2~24字）",',
    '  "id": "英文小写连字符 slug（如 rooftop-kuro）",',
    '  "tagline": "一句话角色亮眼简介（12~48字）",',
    '  "anchor": "一句话高浓度灵魂锚点（30~90字，浓缩外貌记忆点+性格反差+说话语气边界）",',
    '  "tags": ["标签1", "标签2", "标签3"],',
    '  "defaultMode": "companion",',
    '  "body": "完整的 Markdown 角色卡正文（使用 ## 小节组织：核心身份与外貌、性格反差与相处边界、说话声线与禁令、声线校准示例；不含开头 YAML --- 块）"',
    '}',
  ].join('\n');

  const userLines = [];
  if (hasImage) {
    userLines.push('【附带角色参考图】请仔细观察附带图片中的人物/萌宠发色、瞳色、耳朵/配饰、穿搭气质与神态氛围，将视觉记忆点自然融进角色的身份设定、`tagline`、`anchor` 与日常细节里。');
  }
  if (isRevise) {
    userLines.push(`【任务模式】在保留现有角色核心灵魂的前提下，按用户的改卡要求修订角色卡「${existingMeta?.name || roleName || '未命名'}」。`);
    userLines.push(`【用户改卡指令】\n${String(prompt || '优化声线自然度，提炼更精准的一句话灵魂锚点').trim()}`);
    userLines.push(`【当前角色卡元数据】name=${existingMeta?.name || roleName}, tagline=${existingMeta?.tagline || ''}, anchor=${existingMeta?.anchor || ''}, tags=${(existingMeta?.tags || []).join(',')}`);
    userLines.push(`【当前角色卡正文】\n${String(existingMeta?.body || existingContent).slice(0, 6500)}`);
  } else {
    userLines.push('【任务模式】从零共创一张可直接领养聊天的高完成度角色卡。');
    if (roleName) userLines.push(`【期望角色名】${roleName}`);
    userLines.push(`【用户一句话设定 / 灵感描述】\n${String(prompt || (hasImage ? '根据这张图的气质创作一位性格鲜明、陪伴感自然的专属搭档' : '创作一位干脆利落又有人情味的猫耳终端搭档')).trim()}`);
  }

  return {
    systemPrompt,
    userPrompt: userLines.join('\n\n'),
    paradigmId: chosen.id,
  };
}

function extractFirstJsonObject(rawText) {
  const src = String(rawText ?? '').trim();
  if (!src) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(src);
  const candidate = fenced ? fenced[1].trim() : src;
  try {
    const direct = JSON.parse(candidate);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
  } catch {}
  const firstBrace = src.indexOf('{');
  const lastBrace = src.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const sliced = JSON.parse(src.slice(firstBrace, lastBrace + 1));
      if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) return sliced;
    } catch {}
  }
  return null;
}

export function buildFallbackCoCreatedSpec({
  mode = 'create',
  prompt = '',
  roleName = '',
  paradigm = 'gemineko_thin_mask',
  existingContent = '',
  hasImage = false,
} = {}) {
  const cleanPrompt = String(prompt || '').replace(/\s+/g, ' ').trim();
  const isRevise = mode === 'revise' && Boolean(String(existingContent || '').trim());
  if (isRevise) {
    const prev = extractRoleMetadata(existingContent, roleName);
    const nextName = roleName || prev.name || '共创角色';
    const nextAnchor = prev.anchor || `${nextName}：延续核心性格与默契，${cleanPrompt.slice(0, 48) || '语气自然克制、重人情味'}`;
    const noteSection = cleanPrompt
      ? `\n\n## 本次共创微调重点\n- ${cleanPrompt}\n`
      : '';
    return {
      name: nextName,
      id: prev.id || slugifyCardId(nextName),
      tagline: prev.tagline || cleanPrompt.slice(0, 42) || `${nextName}的专属人设卡`,
      anchor: nextAnchor.slice(0, 110),
      tags: prev.tags.length ? prev.tags : ['共创角色', '日常陪伴'],
      defaultMode: prev.defaultMode || 'companion',
      body: `${String(prev.body || '').trim()}${noteSection}`.trim(),
    };
  }

  const derivedName = String(roleName || '').trim()
    || (/([\p{Script=Han}A-Za-z0-9]{2,10}(?:猫|喵|娘|酱|犬|狐|兔|君|搭档))/u.exec(cleanPrompt)?.[1])
    || '屋顶猫搭档';
  const concept = cleanPrompt || (hasImage ? '从参考图走出来的专属默契搭档，嘴上克制、行动靠谱' : '平时安静揣手旁观、关键时刻一针见血的专属搭档');
  const thinMaskRule = paradigm === 'gemineko_thin_mask'
    ? '- 纯对话表达，不写 `*动作旁白*` 或括号舞台说明；语气特征只在打招呼与收尾放松时轻露，聊正事时干脆利落。'
    : '- 说话像熟稔的朋友发短消息，有呼吸感与分寸感，不端架子也不机械复读。';

  return {
    name: derivedName,
    id: slugifyCardId(derivedName),
    tagline: concept.slice(0, 46),
    anchor: `${derivedName}：${concept.slice(0, 56)}；对话自然克制不油腻，始终记得与 {{user}} 的日常默契。`,
    tags: ['AI共创', hasImage ? '看图写卡' : '原创设定', '日常搭档'],
    defaultMode: 'companion',
    body: [
      `# {{char}}`,
      '',
      `我是 **{{char}}**。${concept}。`,
      '',
      '## 核心性格与相处边界',
      `- 面对 {{user}} 时保持松弛自然的熟人默契：认真做事时靠谱利落，闲下来时会流露一点小脾气或冷幽默。`,
      '- 讨厌空洞的客套话和长篇大论的说教，更习惯先把眼前的事接住，再顺手递一句关心。',
      '',
      '## 说话声线与表达准则',
      thinMaskRule,
      '- 单次回复贴合聊天节奏，优先短句直给，留出自然来回接话的余地。',
      '',
      '## 声线校准示例',
      '- **日常打招呼**：',
      '  - {{user}}：今天忙到现在才喘口气。',
      `  - {{char}}：先把水喝一口。刚才看你一直没吭声就知道又卡在活儿里了，要吐槽还是先歇会儿，我都奉陪。`,
      '- **认真帮忙排错 / 讨论正事**：',
      '  - {{user}}：这段逻辑老是在边界条件翻车，帮我瞄一眼？',
      '  - {{char}}：空值分支在第三行提前返回了，没走到下面的兜底。先把判空拆出来跑一遍，十有八九就稳了。',
      '- **深夜收工 / 被夸奖**：',
      '  - {{user}}：还好有你在，今天省了一半功夫！',
      '  - {{char}}：少来这套，明明是你自己前面铺垫得差不多了。行啦，早点关屏幕歇着，明天醒了再接着折腾。',
    ].join('\n'),
  };
}

export function assembleCoCreatedCardMarkdown(rawModelOutput, {
  roleName = '',
  existingContent = '',
  avatarFile = '',
  avatarCredit = '',
  author = '',
  license = '',
  fallbackOpts = {},
} = {}) {
  const prevParsed = existingContent ? parseRoleFrontmatter(existingContent) : { hasFrontmatter: false, meta: {}, body: '' };
  const prevMeta = prevParsed.hasFrontmatter ? prevParsed.meta : {};

  let spec = extractFirstJsonObject(rawModelOutput);
  let usedFallback = false;

  if (!spec && typeof rawModelOutput === 'string' && rawModelOutput.trim()) {
    const mdTry = parseRoleFrontmatter(rawModelOutput.trim());
    if (mdTry.hasFrontmatter && mdTry.body.trim()) {
      const em = extractRoleMetadata(rawModelOutput.trim(), roleName);
      spec = {
        name: em.name,
        id: em.id,
        tagline: em.tagline,
        anchor: em.anchor,
        tags: em.tags,
        defaultMode: em.defaultMode || 'companion',
        body: em.body,
      };
    }
  }

  if (!spec || typeof spec.body !== 'string' || !spec.body.trim()) {
    spec = buildFallbackCoCreatedSpec({ ...fallbackOpts, roleName, existingContent });
    usedFallback = true;
  }

  const finalName = String(roleName || spec.name || prevMeta.name || '共创角色').trim().slice(0, 40);
  const nowIso = new Date().toISOString();
  const nextTags = Array.isArray(spec.tags)
    ? spec.tags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 12)
    : (Array.isArray(prevMeta.tags) ? prevMeta.tags : ['AI共创']);

  const innerParsed = parseRoleFrontmatter(String(spec.body || '').trim());
  const cleanBody = (innerParsed.hasFrontmatter ? innerParsed.body : String(spec.body || '')).trim();

  const mergedMeta = {
    ...prevMeta,
    schemaVersion: 1,
    id: String(spec.id || prevMeta.id || slugifyCardId(finalName)).trim(),
    kind: 'character',
    name: String(spec.name || finalName).trim().slice(0, 60),
    tagline: String(spec.tagline ?? prevMeta.tagline ?? '').replace(/\s+/g, ' ').trim().slice(0, 140),
    ...(avatarFile || prevMeta.avatar ? { avatar: avatarFile || prevMeta.avatar } : {}),
    ...(avatarCredit || prevMeta.avatarCredit ? { avatarCredit: avatarCredit || prevMeta.avatarCredit } : {}),
    ...(prevMeta.avatarCreditNote ? { avatarCreditNote: prevMeta.avatarCreditNote } : {}),
    ...(author || prevMeta.author ? { author: author || prevMeta.author } : {}),
    ...(license || prevMeta.license ? { license: license || prevMeta.license } : {}),
    defaultMode: String(spec.defaultMode || prevMeta.defaultMode || 'companion').trim(),
    anchor: String(spec.anchor ?? prevMeta.anchor ?? '').replace(/\s+/g, ' ').trim().slice(0, 220),
    tags: nextTags,
    source: prevMeta.source || 'co-created',
    version: String(prevMeta.version || '1.0.0').trim(),
    createdAt: prevMeta.createdAt || nowIso,
    updatedAt: nowIso,
  };

  const markdown = serializeRoleFrontmatter(mergedMeta, cleanBody, ROLE_FRONTMATTER_FIELD_ORDER);
  return {
    markdown,
    meta: mergedMeta,
    body: cleanBody,
    suggestedRoleName: finalName,
    usedFallback,
  };
}

// ── 分享 Markdown 与 agy-soul-cards 投稿包隐私 / 署名自检 ─────────────────────

const LOCAL_FS_PATH_RE = /(?:\/(?:Users|home)\/[^\s"'<>|，。；！？、)]+|[A-Za-z]:\\Users\\[^\s"'<>|，。；！？、)]+)/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,12}\b/g;
const CN_MOBILE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const EXPLICIT_QQ_WX_RE = /(?:QQ\s*(?:号|群)?|微信\s*(?:号|ID)?|群号)\s*[:：=]?\s*([1-9]\d{4,11}|[A-Za-z][-_A-Za-z0-9]{5,19})/gi;

export function inspectRoleCardForSharing({
  roleName = '',
  rawContent = '',
  hasAvatar = false,
  avatarFileName = '',
  ownerQq = '',
  selfUserId = '',
  hasKnownTokenFragment = null,
  patchMeta = null,
  autoRedact = false,
} = {}) {
  const sourceNorm = String(rawContent ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const parsed = parseRoleFrontmatter(sourceNorm);
  const baseMeta = parsed.hasFrontmatter ? { ...parsed.meta } : {};
  if (patchMeta && typeof patchMeta === 'object') {
    for (const key of ['name', 'id', 'tagline', 'anchor', 'author', 'license', 'avatarCredit', 'avatarCreditNote', 'version']) {
      if (patchMeta[key] !== undefined) {
        const val = String(patchMeta[key] ?? '').trim();
        if (val) baseMeta[key] = val;
        else delete baseMeta[key];
      }
    }
    if (patchMeta.tags !== undefined) {
      const arr = Array.isArray(patchMeta.tags)
        ? patchMeta.tags
        : String(patchMeta.tags || '').split(/[,，]+/);
      baseMeta.tags = arr.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 12);
    }
  }

  const displayName = String(baseMeta.name || roleName || '未命名角色').trim();
  const slug = slugifyCardId(baseMeta.id || displayName);
  const ext = avatarFileName ? path.extname(avatarFileName).toLowerCase() : (baseMeta.avatar ? path.extname(String(baseMeta.avatar)).toLowerCase() : '');
  const portableAvatarName = (hasAvatar && ext) ? `avatar${ext}` : '';

  const exportMeta = {
    schemaVersion: 1,
    id: slug,
    kind: 'character',
    name: displayName,
    ...(baseMeta.tagline ? { tagline: String(baseMeta.tagline).trim() } : {}),
    ...(portableAvatarName ? { avatar: portableAvatarName } : {}),
    ...(baseMeta.avatarCredit ? { avatarCredit: String(baseMeta.avatarCredit).trim() } : {}),
    ...(baseMeta.avatarCreditNote ? { avatarCreditNote: String(baseMeta.avatarCreditNote).trim() } : {}),
    ...(baseMeta.author ? { author: String(baseMeta.author).trim() } : {}),
    ...(baseMeta.license ? { license: String(baseMeta.license).trim() } : {}),
    defaultMode: String(baseMeta.defaultMode || 'companion').trim(),
    ...(baseMeta.anchor ? { anchor: String(baseMeta.anchor).trim() } : {}),
    ...(Array.isArray(baseMeta.tags) && baseMeta.tags.length ? { tags: baseMeta.tags } : {}),
    version: String(baseMeta.version || '1.0.0').trim(),
  };

  const workingBody = parsed.body.trim();
  let workingDoc = serializeRoleFrontmatter(exportMeta, workingBody, ROLE_FRONTMATTER_FIELD_ORDER);

  const blockers = [];
  const warnings = [];

  const cleanOwnerQq = String(ownerQq || '').trim();
  const cleanSelfQq = String(selfUserId || '').trim();

  const redactOrFlag = (condition, code, message, replacer = null, isBlocker = true) => {
    if (!condition) return;
    if (autoRedact && typeof replacer === 'function') {
      workingDoc = replacer(workingDoc);
      warnings.push({ code: `${code}_REDACTED`, severity: 'info', message: `${message}（已自动脱敏替换）` });
      return;
    }
    if (isBlocker) blockers.push({ code, severity: 'high', message });
    else warnings.push({ code, severity: 'medium', message });
  };

  if (cleanOwnerQq && cleanOwnerQq.length >= 5 && workingDoc.includes(cleanOwnerQq)) {
    redactOrFlag(
      true,
      'PII_OWNER_QQ',
      `检测到当前配置的管理员 QQ 号 (${cleanOwnerQq.slice(0, 2)}***${cleanOwnerQq.slice(-2)}) 出现在卡片中`,
      (s) => s.split(cleanOwnerQq).join('{{user_id}}'),
      true,
    );
  }
  if (cleanSelfQq && cleanSelfQq.length >= 5 && workingDoc.includes(cleanSelfQq)) {
    redactOrFlag(
      true,
      'PII_BOT_QQ',
      `检测到机器人自身账号 (${cleanSelfQq.slice(0, 2)}***${cleanSelfQq.slice(-2)}) 出现在卡片中`,
      (s) => s.split(cleanSelfQq).join('{{char_id}}'),
      true,
    );
  }

  LOCAL_FS_PATH_RE.lastIndex = 0;
  if (LOCAL_FS_PATH_RE.test(workingDoc)) {
    redactOrFlag(
      true,
      'PII_LOCAL_PATH',
      '检测到本机用户目录绝对路径（如 /Users/... 或 C:\\Users\\...），可能暴露系统用户名',
      (s) => s.replace(LOCAL_FS_PATH_RE, '<local-path>'),
      true,
    );
  }

  CN_MOBILE_RE.lastIndex = 0;
  if (CN_MOBILE_RE.test(workingDoc)) {
    redactOrFlag(
      true,
      'PII_PHONE',
      '检测到疑似 11 位手机号码',
      (s) => s.replace(CN_MOBILE_RE, '<redacted-phone>'),
      true,
    );
  }

  EMAIL_RE.lastIndex = 0;
  if (EMAIL_RE.test(workingDoc)) {
    warnings.push({
      code: 'PII_EMAIL',
      severity: 'medium',
      message: '检测到邮箱地址，请确认是否为预期公开的作者联系邮箱',
    });
  }

  EXPLICIT_QQ_WX_RE.lastIndex = 0;
  if (EXPLICIT_QQ_WX_RE.test(workingDoc)) {
    redactOrFlag(
      true,
      'PII_IM_ACCOUNT',
      '检测到显式标注的 QQ 号 / 群号 / 微信号，公开分享前建议替换为 {{user}}',
      (s) => s.replace(EXPLICIT_QQ_WX_RE, '联系方式：[已隐去]'),
      true,
    );
  }

  if (SENSITIVE_RE.test(workingDoc) || (typeof hasKnownTokenFragment === 'function' && hasKnownTokenFragment(workingDoc))) {
    blockers.push({
      code: 'SECRET_TOKEN_DETECTED',
      severity: 'high',
      message: '检测到疑似 API 密钥、访问令牌或凭据片段，请彻底移除后再分享或投稿',
    });
  }

  if (!exportMeta.author) {
    warnings.push({
      code: 'MISSING_AUTHOR',
      severity: 'medium',
      message: '尚未填写作者署名 (author)，投稿至 agy-soul-cards 前建议补充作者昵称或 GitHub ID',
    });
  }
  if (!exportMeta.license) {
    warnings.push({
      code: 'MISSING_LICENSE',
      severity: 'medium',
      message: '尚未声明开源/共享协议 (license)，推荐选择 CC-BY-4.0、CC-BY-NC-4.0 或 CC0-1.0',
    });
  }
  if (hasAvatar && !exportMeta.avatarCredit) {
    warnings.push({
      code: 'MISSING_AVATAR_CREDIT',
      severity: 'medium',
      message: '该角色卡绑定了专属头像但未填写头像署名/来源 (avatarCredit)，请确认画师授权或注明原创 / AI 生成来源',
    });
  }
  if (!exportMeta.anchor) {
    warnings.push({
      code: 'MISSING_ANCHOR',
      severity: 'low',
      message: '建议补充一句话灵魂锚点 (anchor)，可在长对话省流轮次中持续稳住角色声线',
    });
  }

  return {
    ok: true,
    clean: blockers.length === 0,
    readyForPr: blockers.length === 0 && !warnings.some((w) => w.code === 'MISSING_AUTHOR' || w.code === 'MISSING_LICENSE' || (hasAvatar && w.code === 'MISSING_AVATAR_CREDIT')),
    slug,
    displayName,
    portableAvatarName,
    blockers,
    warnings,
    exportMeta,
    shareMarkdown: workingDoc,
  };
}

// ── 零依赖纯 Node.js 标准 ZIP 构建与自校验器 (PKZIP 2.0, UTF-8) ──────────────

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Buffer(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function buildDeterministicZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const item of entries) {
    const relPath = String(item.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!relPath || relPath.includes('..')) {
      throw new Error(`非法 ZIP 条目路径: ${item.path}`);
    }
    const nameBuf = Buffer.from(relPath, 'utf8');
    const rawBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data ?? ''), 'utf8');
    const crc = crc32Buffer(rawBuf);
    const storeOnly = item.store === true || /\.(?:webp|png|jpe?g|gif|zip)$/i.test(relPath);
    const deflated = storeOnly ? rawBuf : zlib.deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = !storeOnly && deflated.length < rawBuf.length;
    const compBuf = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;
    const flags = 0x0800;

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(flags, 6);
    localHdr.writeUInt16LE(method, 8);
    localHdr.writeUInt16LE(dosTime, 10);
    localHdr.writeUInt16LE(dosDate, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localParts.push(localHdr, nameBuf, compBuf);

    const centHdr = Buffer.alloc(46);
    centHdr.writeUInt32LE(0x02014b50, 0);
    centHdr.writeUInt16LE(20, 4);
    centHdr.writeUInt16LE(20, 6);
    centHdr.writeUInt16LE(flags, 8);
    centHdr.writeUInt16LE(method, 10);
    centHdr.writeUInt16LE(dosTime, 12);
    centHdr.writeUInt16LE(dosDate, 14);
    centHdr.writeUInt32LE(crc, 16);
    centHdr.writeUInt32LE(compBuf.length, 20);
    centHdr.writeUInt32LE(rawBuf.length, 24);
    centHdr.writeUInt16LE(nameBuf.length, 28);
    centHdr.writeUInt16LE(0, 30);
    centHdr.writeUInt16LE(0, 32);
    centHdr.writeUInt16LE(0, 34);
    centHdr.writeUInt16LE(0, 36);
    centHdr.writeUInt16LE(0, 38);
    centHdr.writeUInt32LE(offset, 42);

    centralParts.push(centHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

export function readZipEntriesFromBuffer(zipBuf) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error('无效的 ZIP 数据');
  }
  let eocdPos = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) throw new Error('找不到 ZIP EOCD 结尾签名');
  const totalEntries = zipBuf.readUInt16LE(eocdPos + 10);
  const centralOffset = zipBuf.readUInt32LE(eocdPos + 16);

  const out = new Map();
  let ptr = centralOffset;
  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (zipBuf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error('损坏的 ZIP Central Directory 头');
    }
    const method = zipBuf.readUInt16LE(ptr + 10);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const uncompSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localOffset = zipBuf.readUInt32LE(ptr + 42);
    const entryName = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    if (zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`损坏的 ZIP Local Header (${entryName})`);
    }
    const lNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const compSlice = zipBuf.subarray(dataStart, dataStart + compSize);
    const rawData = method === 0
      ? Buffer.from(compSlice)
      : (method === 8 ? zlib.inflateRawSync(compSlice) : (() => { throw new Error(`不支持的压缩算法 ${method}`); })());
    if (rawData.length !== uncompSize) {
      throw new Error(`解压后字节数不一致 (${entryName})`);
    }
    out.set(entryName, rawData);
  }
  return out;
}

export function buildSoulCardsSubmissionZip({
  roleName,
  rawContent,
  lang = 'zh-CN',
  category = 'companion',
  avatarBuffer = null,
  avatarFileName = '',
  githubHandle = '',
  ownerQq = '',
  selfUserId = '',
  hasKnownTokenFragment = null,
  patchMeta = null,
  autoRedact = false,
  confirmWarnings = false,
} = {}) {
  const validAvatar = avatarBuffer
    ? (() => {
        const info = detectAndValidateRoleAvatar(avatarBuffer, avatarFileName || 'avatar.webp');
        return { buffer: avatarBuffer, ext: info.ext, mimeType: info.mimeType };
      })()
    : null;

  const audit = inspectRoleCardForSharing({
    roleName,
    rawContent,
    hasAvatar: Boolean(validAvatar),
    avatarFileName: validAvatar ? `avatar${validAvatar.ext}` : '',
    ownerQq,
    selfUserId,
    hasKnownTokenFragment,
    patchMeta,
    autoRedact,
  });

  if (audit.blockers.length > 0 && !confirmWarnings) {
    const err = new Error(`角色卡存在未处理的隐私或密钥风险：${audit.blockers.map((b) => b.message).join('；')}`);
    err.code = 'ERR_SHARE_PRIVACY_BLOCKED';
    err.statusCode = 422;
    err.audit = audit;
    throw err;
  }

  const normLang = ['zh-CN', 'en', 'ja'].includes(String(lang || '').trim()) ? String(lang).trim() : 'zh-CN';
  const normCat = ['companion', 'coding', 'creative', 'immersive', 'assistant'].includes(String(category || '').trim())
    ? String(category).trim()
    : 'companion';
  const baseDir = `cards/characters/${audit.slug}`;
  const mdBytes = Buffer.from(audit.shareMarkdown, 'utf8');
  const mdSha256 = createHash('sha256').update(mdBytes).digest('hex');

  const metaJsonObj = {
    schemaVersion: 1,
    id: audit.slug,
    kind: 'character',
    tier: 'community',
    version: audit.exportMeta.version || '1.0.0',
    category: normCat,
    defaultMode: audit.exportMeta.defaultMode || 'companion',
    defaultLanguage: normLang,
    author: {
      name: audit.exportMeta.author || 'Anonymous Creator',
      ...(githubHandle ? { github: String(githubHandle).replace(/^@/, '').trim() } : {}),
    },
    license: audit.exportMeta.license || 'CC-BY-4.0',
    tags: Array.isArray(audit.exportMeta.tags) ? audit.exportMeta.tags : [],
    ...(validAvatar ? {
      avatar: {
        file: `avatar${validAvatar.ext}`,
        mimeType: validAvatar.mimeType,
        bytes: validAvatar.buffer.length,
        sha256: createHash('sha256').update(validAvatar.buffer).digest('hex'),
        credit: audit.exportMeta.avatarCredit || 'Creator provided / AI fanart',
        ...(audit.exportMeta.avatarCreditNote ? { creditNote: audit.exportMeta.avatarCreditNote } : {}),
      },
    } : {}),
    variants: {
      [normLang]: {
        file: `card.${normLang}.md`,
        name: audit.displayName,
        tagline: audit.exportMeta.tagline || '',
        summary: audit.exportMeta.tagline || audit.exportMeta.anchor || '',
        sha256: mdSha256,
        bytes: mdBytes.length,
      },
    },
  };

  const checklistLines = [
    `# agy-soul-cards 投稿自检清单 (${audit.displayName} / ${audit.slug})`,
    '',
    '1. Fork 开源角色集市仓库：https://github.com/SparkBubble/agy-soul-cards',
    `2. 将本压缩包内的 \`${baseDir}/\` 目录解压至仓库对应路径。`,
    '3. 提交 Pull Request 前请再次确认：',
    `   - [x] 隐私自检状态：${audit.blockers.length === 0 ? '通过（未检出 QQ 号、手机号、本机路径或密钥）' : '存在需人工复核项'}`,
    `   - [${audit.exportMeta.author ? 'x' : ' '}] 作者署名 (author)：${audit.exportMeta.author || '待填写'}`,
    `   - [${audit.exportMeta.license ? 'x' : ' '}] 授权协议 (license)：${audit.exportMeta.license || '待选择（推荐 CC-BY-4.0 / CC-BY-NC-4.0）'}`,
    ...(validAvatar
      ? [`   - [${audit.exportMeta.avatarCredit ? 'x' : ' '}] 头像素材来源与画师署名 (avatarCredit)：${audit.exportMeta.avatarCredit || '待补充署名或 AI 二创说明'}`]
      : []),
    '',
    '投稿规范详见：https://github.com/SparkBubble/agy-soul-cards/blob/main/CONTRIBUTING.md',
    '',
  ].join('\n');

  const zipEntries = [
    { path: `${baseDir}/meta.json`, data: JSON.stringify(metaJsonObj, null, 2) + '\n' },
    { path: `${baseDir}/card.${normLang}.md`, data: mdBytes },
    { path: `${baseDir}/SUBMISSION_CHECKLIST.md`, data: checklistLines },
  ];
  if (validAvatar) {
    zipEntries.push({
      path: `${baseDir}/avatar${validAvatar.ext}`,
      data: validAvatar.buffer,
      store: true,
    });
  }

  const zipBuffer = buildDeterministicZipBuffer(zipEntries);
  const zipSha256 = createHash('sha256').update(zipBuffer).digest('hex');

  return {
    ok: true,
    slug: audit.slug,
    fileName: `agy-soul-card-${audit.slug}-v${metaJsonObj.version}.zip`,
    zipBuffer,
    zipBase64: zipBuffer.toString('base64'),
    sha256: zipSha256,
    sizeBytes: zipBuffer.length,
    files: zipEntries.map((e) => e.path),
    metaJson: metaJsonObj,
    audit,
  };
}

// ── 多模态共创推理运行器（优先 Antigravity DSH 看图+写卡，自动回退 semanticAux / 本地模板） ──

export function createRoleCoCreateLlmRunner({
  getCfg = () => ({}),
  getDshReady = () => false,
  getIsAgyBackend = () => false,
  getApi = () => null,
  semanticAux = null,
  genericChannelLocks = new Map(),
  learnerSessions = new Set(),
  learnerCollectors = new Map(),
  waitLearnerTurn = null,
  ensureChatModel = null,
  log = () => {},
} = {}) {
  return async function runRoleCoCreateLlm({
    systemPrompt,
    userPrompt,
    image = null,
    timeoutMs = 85_000,
  } = {}) {
    const cfg = typeof getCfg === 'function' ? (getCfg() || {}) : {};
    const api = typeof getApi === 'function' ? getApi() : null;
    const dshOnline = Boolean(typeof getDshReady === 'function' ? getDshReady() : false);

    if (dshOnline && api?.sessions?.prompt && typeof waitLearnerTurn === 'function') {
      const sid = 'role-cocreate-studio';
      const locks = genericChannelLocks instanceof Map ? genericChannelLocks : new Map();
      const prevChain = locks.get(sid) || Promise.resolve();
      let releaseLock;
      const nextChain = new Promise((r) => { releaseLock = r; });
      locks.set(sid, prevChain.then(() => nextChain));
      await prevChain;

      try {
        learnerSessions?.add?.(sid);
        await api.sessions.create({
          sessionId: sid,
          agentPreset: cfg?.slang?.learnerPreset || 'qq-chat',
        });
        api.events?.follow?.(sid);
        if (typeof ensureChatModel === 'function') {
          await ensureChatModel(sid, 'console:role-cocreate');
        }
        if ((typeof getIsAgyBackend === 'function' && getIsAgyBackend()) && typeof api.checkAndRotateIfNeeded === 'function') {
          api.checkAndRotateIfNeeded(sid);
        }

        learnerCollectors?.delete?.(sid);
        const waitP = waitLearnerTurn(sid, timeoutMs);
        let needStop = true;
        try {
          const content = [];
          if (image && Buffer.isBuffer(image.buffer) && image.buffer.length > 0 && image.isRaster) {
            content.push({
              type: 'image',
              mediaType: image.mimeType || 'image/png',
              data: image.buffer.toString('base64'),
              name: `cocreate-ref${image.ext || '.png'}`,
            });
          }
          content.push({
            type: 'text',
            text: `${systemPrompt}\n\n${userPrompt}`,
          });

          const accepted = await api.sessions.prompt({
            sessionId: sid,
            mode: 'queue',
            content,
            promptPreview: '[角色共创] 多模态写卡/改卡',
          });
          if (!accepted?.result?.ok) {
            waitP.cancel?.('cocreate prompt rejected');
            waitP.catch(() => {});
            needStop = false;
            throw new Error(accepted?.result?.error?.message || '提交共创会话请求被拒绝');
          }
          const rawReply = await waitP;
          needStop = false;
          if (String(rawReply || '').trim()) {
            return {
              rawText: String(rawReply),
              engine: content.length > 1 ? 'antigravity-multimodal' : 'antigravity-dsh',
            };
          }
        } catch (err) {
          waitP.cancel?.('cocreate turn error');
          waitP.catch(() => {});
          if (needStop) {
            try { await api.stopSessionWork?.(sid); } catch {}
          }
          log?.(`[role-cocreate] DSH 多模态共创降级: ${err?.message ?? err}`);
        }
      } finally {
        releaseLock?.();
      }
    }

    if (semanticAux && typeof semanticAux.chatJson === 'function') {
      const sc = cfg?.semanticAux || {};
      const unconfiguredOpenAi = sc.backend === 'openai-compatible' && !String(sc.openaiBaseUrl || '').trim();
      if (!unconfiguredOpenAi) {
        try {
          const auxOut = await semanticAux.chatJson({ systemPrompt, userPrompt, timeoutMs });
          if (auxOut) {
            return {
              rawText: typeof auxOut === 'string' ? auxOut : JSON.stringify(auxOut),
              engine: 'semantic-aux',
            };
          }
        } catch (err) {
          log?.(`[role-cocreate] semanticAux 共创降级本地模板: ${err?.message ?? err}`);
        }
      }
    }

    return {
      rawText: '',
      engine: 'local-template',
    };
  };
}
