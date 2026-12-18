// 外部聊天后端（OpenAI 兼容 & Google Gemini 官方 API）原生 Function Calling 受控工具集与协议适配层 (src/external-chat-tools.js)
//
// 为 Issue #30 外部主聊天后端与 429 自动降级回合补齐安全的行动能力：
// 1. 零子进程内建工具：实时联网搜索 (web_search)、网图检索 (web_image_search)、北京时间查询 (get_current_time)、猫的记忆只读深查 (cat_memory_lookup)；
// 2. 会话绑定桥接工具（当携带有效 sessionKey + boundToken 时自动挂载）：查表情包 (qq_list_stickers)、发表情包 (qq_send_sticker)、发网络图片 (qq_send_web_image)、设持久化提醒 (qq_reminder_add)；
// 3. 完整支持 OpenAI SSE delta.tool_calls 分片拼接、Gemini v1beta functionCall/functionResponse（保留 thoughtSignature）以及不支持 tools 模型的 HTTP 400 自动无损降级。

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { sniffOptionalChatToolIntents } from './optional-chat-tool-intents.js';
import { webImageSearch, webSearch } from './web-search.js';

export const DEFAULT_MAX_EXTERNAL_TOOL_ROUNDS = 4;
const MAX_TOOL_OUTPUT_CHARS = 6000;

export function isUnsupportedToolsErrorText(errText = '') {
  const s = String(errText || '');
  return /tool_use|tool_calls|function_declarations|functionDeclarations|tools?\s+(?:is|are)\s+not\s+supported|does\s+not\s+support\s+(?:tools|function)|unknown\s+field\s*["']?tools|unrecognized\s+field\s*["']?tools/i.test(s);
}

export function sanitizeJsonSchemaForGemini(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'OBJECT', properties: {} };
  if (Array.isArray(schema)) return schema.map((item) => sanitizeJsonSchemaForGemini(item));
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'additionalProperties' || k === '$schema' || k === 'default') continue;
    if (k === 'type' && typeof v === 'string') {
      out.type = v.toUpperCase();
    } else if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) {
        props[pk] = sanitizeJsonSchemaForGemini(pv);
      }
      out.properties = props;
    } else if (k === 'items' && v && typeof v === 'object') {
      out.items = sanitizeJsonSchemaForGemini(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function toOpenAiToolsPayload(toolDefs = []) {
  if (!Array.isArray(toolDefs) || toolDefs.length === 0) return undefined;
  return toolDefs
    .filter((t) => t && typeof t.name === 'string' && t.name.trim())
    .map((t) => ({
      type: 'function',
      function: {
        name: t.name.trim(),
        description: String(t.description || '').slice(0, 1024),
        parameters: t.parameters && typeof t.parameters === 'object'
          ? t.parameters
          : { type: 'object', properties: {} },
      },
    }));
}

export function toGeminiToolsPayload(toolDefs = []) {
  if (!Array.isArray(toolDefs) || toolDefs.length === 0) return undefined;
  const decls = toolDefs
    .filter((t) => t && typeof t.name === 'string' && t.name.trim())
    .map((t) => ({
      name: t.name.trim(),
      description: String(t.description || '').slice(0, 1024),
      parameters: sanitizeJsonSchemaForGemini(
        t.parameters && typeof t.parameters === 'object'
          ? t.parameters
          : { type: 'object', properties: {} },
      ),
    }));
  return decls.length > 0 ? [{ functionDeclarations: decls }] : undefined;
}

export function mergeOpenAiToolCallDeltas(accMap, deltaToolCalls) {
  if (!Array.isArray(deltaToolCalls)) return;
  for (const item of deltaToolCalls) {
    if (!item || typeof item !== 'object') continue;
    const idx = Number.isInteger(item.index) ? item.index : accMap.size;
    let rec = accMap.get(idx);
    if (!rec) {
      rec = { id: '', name: '', argumentsText: '' };
      accMap.set(idx, rec);
    }
    if (typeof item.id === 'string' && item.id) rec.id = item.id;
    const fn = item.function;
    if (fn && typeof fn === 'object') {
      if (typeof fn.name === 'string' && fn.name) rec.name += fn.name;
      if (typeof fn.arguments === 'string' && fn.arguments) rec.argumentsText += fn.arguments;
    }
  }
}

export function finalizeOpenAiToolCalls(accMapOrArray) {
  const rawList = Array.isArray(accMapOrArray)
    ? accMapOrArray.map((tc) => ({
      id: String(tc?.id || ''),
      name: String(tc?.function?.name || tc?.name || ''),
      argumentsText: typeof tc?.function?.arguments === 'string'
        ? tc.function.arguments
        : (tc?.arguments ? JSON.stringify(tc.arguments) : '{}'),
    }))
    : [...accMapOrArray.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);

  const out = [];
  for (const item of rawList) {
    const name = String(item.name || '').trim();
    if (!name) continue;
    const callId = String(item.id || '').trim() || `call_${randomUUID().slice(0, 12)}`;
    const rawArgs = String(item.argumentsText || '').trim();
    let parsedArgs = {};
    if (rawArgs) {
      try {
        const obj = JSON.parse(rawArgs);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsedArgs = obj;
      } catch {
        parsedArgs = { _raw: rawArgs };
      }
    }
    out.push({
      callId,
      name,
      args: parsedArgs,
      argumentsText: rawArgs || JSON.stringify(parsedArgs),
    });
  }
  return out;
}

export function truncateToolResultText(value, maxChars = MAX_TOOL_OUTPUT_CHARS) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? {});
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...(已截断，共 ${text.length} 字符)`;
}

function resolveLocalBridgeBaseUrl({ bridgeControlUrl = '', workspaceDir = '', stateDir = '' } = {}) {
  const explicit = String(bridgeControlUrl || process.env.QQ_BRIDGE_CONTROL_URL || '').trim().replace(/\/+$/, '');
  if (explicit) return explicit;
  const candidateConfigs = [
    stateDir ? path.join(path.resolve(stateDir, '..'), 'config.json') : '',
    workspaceDir ? path.join(workspaceDir, 'config.json') : '',
  ].filter(Boolean);
  for (const cfgPath of candidateConfigs) {
    try {
      if (!fs.existsSync(cfgPath)) continue;
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
      const port = Number(cfg?.consolePort);
      if (Number.isInteger(port) && port > 0) {
        return ['http:', '//127.0.0.1:', String(port)].join('');
      }
    } catch {}
  }
  return ['http:', '//127.0.0.1:3120'].join('');
}

function queryInProcessCatMemory({ sqliteMemory = null, sessionKey = '', query = '', limit = 6 }) {
  const q = String(query || '').trim();
  if (!q) return { ok: true, facts: [], note: '未提供查询词' };
  if (!sqliteMemory || typeof sqliteMemory.recall !== 'function') return null;
  const cleanKey = String(sessionKey || '').trim();
  const isGroup = /(?:^|:)group:/i.test(cleanKey);
  const maxItems = Math.min(12, Math.max(1, Number(limit) || 6));
  try {
    const recalled = sqliteMemory.recall({
      scope: cleanKey || 'global',
      query: q,
      limit: maxItems,
      includeDm: !isGroup && Boolean(cleanKey),
      includeNoInject: true,
    });
    const rawFacts = Array.isArray(recalled) ? recalled : (Array.isArray(recalled?.facts) ? recalled.facts : []);
    const facts = rawFacts
      .filter((f) => {
        if (!f) return false;
        if (isGroup && String(f.visibility || 'public').toLowerCase() === 'dm') return false;
        return true;
      })
      .slice(0, maxItems)
      .map((f) => ({
        id: f.id,
        scope: f.scope || cleanKey || 'global',
        category: f.category || '',
        factKey: f.factKey ?? f.fact_key ?? '',
        content: f.content || '',
        importance: f.importance ?? 1,
        updatedAt: f.updatedAt ?? f.updated_at ?? 0,
      }));
    return {
      ok: true,
      engine: 'in-process-fts5',
      count: facts.length,
      facts,
      ...(facts.length === 0 ? { note: '未在猫的记忆中检索到匹配条目' } : {}),
    };
  } catch {
    return null;
  }
}

function queryLocalCatMemoryReadOnly({ stateDir = '', sessionKey = '', query = '', limit = 6 }) {
  const q = String(query || '').trim();
  if (!q || !stateDir) return { ok: true, facts: [], note: '未提供查询词或记忆目录为空' };
  const dbPath = path.join(stateDir, 'memory-v2.sqlite');
  if (!fs.existsSync(dbPath)) return { ok: true, facts: [], note: '猫的记忆数据库尚未初始化' };

  const cleanKey = String(sessionKey || '').trim();
  const isGroup = /(?:^|:)group:/i.test(cleanKey);
  const bareScope = cleanKey.replace(/^qq:/i, '');
  const maxItems = Math.min(12, Math.max(1, Number(limit) || 6));

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000;');
    const cols = new Set(
      db.prepare('PRAGMA table_info(memory_facts)').all().map((c) => String(c?.name || '').toLowerCase()),
    );
    const guardClauses = [];
    if (cols.has('archived')) guardClauses.push('COALESCE(archived, 0) = 0');
    if (cols.has('no_inject')) guardClauses.push('COALESCE(no_inject, 0) = 0');
    if (cols.has('superseded_by')) guardClauses.push('(superseded_by IS NULL OR superseded_by = 0)');
    const baseWhere = guardClauses.length > 0 ? guardClauses.join(' AND ') : '1=1';
    const visClause = cols.has('visibility') ? "AND COALESCE(visibility, 'public') <> 'dm'" : '';
    const hasCat = cols.has('category');
    const hasFactKey = cols.has('fact_key');
    const selCols = `id, scope, ${hasCat ? 'category' : "'' AS category"}, ${hasFactKey ? 'fact_key' : "'' AS fact_key"}, content, importance, updated_at`;
    const terms = [...new Set(q.split(/[\s,，、/|]+/).map((t) => t.trim()).filter(Boolean))].slice(0, 6);
    if (terms.length === 0) return { ok: true, facts: [], note: '未提供有效查询词' };
    const termConds = [];
    const matchParams = [];
    for (const term of terms) {
      const pat = `%${term.replace(/[%_\\]/g, (ch) => `\\${ch}`)}%`;
      const colsOr = [
        "content LIKE ? ESCAPE '\\'",
        ...(hasFactKey ? ["fact_key LIKE ? ESCAPE '\\'"] : []),
        ...(hasCat ? ["category LIKE ? ESCAPE '\\'"] : []),
      ].join(' OR ');
      termConds.push(`(${colsOr})`);
      matchParams.push(pat, ...(hasFactKey ? [pat] : []), ...(hasCat ? [pat] : []));
    }
    const matchExpr = termConds.join(' OR ');

    let rows = [];
    if (isGroup) {
      rows = db.prepare(`
        SELECT ${selCols}
        FROM memory_facts
        WHERE ${baseWhere}
          ${visClause}
          AND (scope = ? OR scope = ? OR scope = 'global')
          AND (${matchExpr})
        ORDER BY importance DESC, updated_at DESC
        LIMIT ?
      `).all(cleanKey, bareScope, ...matchParams, maxItems);
    } else if (cleanKey) {
      rows = db.prepare(`
        SELECT ${selCols}
        FROM memory_facts
        WHERE ${baseWhere}
          AND (scope = ? OR scope = ? OR scope = 'global')
          AND (${matchExpr})
        ORDER BY importance DESC, updated_at DESC
        LIMIT ?
      `).all(cleanKey, bareScope, ...matchParams, maxItems);
    } else {
      rows = db.prepare(`
        SELECT ${selCols}
        FROM memory_facts
        WHERE ${baseWhere}
          ${visClause}
          AND scope NOT LIKE '%private:%'
          AND (${matchExpr})
        ORDER BY importance DESC, updated_at DESC
        LIMIT ?
      `).all(...matchParams, maxItems);
    }
    return {
      ok: true,
      count: rows.length,
      facts: rows.map((r) => ({
        id: r.id,
        category: r.category || '其他',
        factKey: r.fact_key || '',
        content: r.content,
        importance: r.importance,
      })),
    };
  } catch (err) {
    return { ok: false, error: `查询猫的记忆失败: ${err?.message || err}` };
  } finally {
    try { db?.close(); } catch {}
  }
}

/**
 * 构建外部聊天后端默认安全工具集与执行器。
 */
function extractActiveUserTextForToolSniff(promptText = '') {
  const raw = String(promptText || '');
  if (!raw) return '';
  const marker = '【本次消息快照】';
  const idx = raw.lastIndexOf(marker);
  if (idx < 0) return raw.slice(-600);
  const after = raw.slice(idx + marker.length).trimStart();
  const lines = after.split(/\r?\n/);
  const parts = [];
  if (lines[0] && lines[0].startsWith('{')) {
    let isSnapshotWithMessages = false;
    try {
      const snap = JSON.parse(lines[0]);
      isSnapshotWithMessages = Array.isArray(snap?.messages);
      const msgs = Array.isArray(snap?.messages) ? snap.messages : [];
      for (const m of msgs.slice(-6)) {
        if (m && !m.isSelf) {
          const t = String(m.plain ?? m.text ?? '').trim();
          if (t) parts.push(t);
        }
      }
    } catch {}
    if (isSnapshotWithMessages) return parts.join('\n').trim();
    const rest = lines.slice(1).join('\n').trim();
    if (rest && !rest.startsWith('以上消息已提供')) parts.push(rest.slice(0, 240));
  } else {
    parts.push(after.slice(0, 500));
  }
  return parts.join('\n').trim() || raw.slice(-400);
}

const EXT_TIME_INTENT_RE = /几点|几号|星期[一二三四五六日天几]|周[一二三四五六日天几末]|礼拜[一二三四五六日天几]|日期|今天|明天|后天|昨天|今年|哪一年|倒计时|时间|过年|除夕|春节|中秋|国庆|节假日/i;
const EXT_SEARCH_INTENT_RE = /搜一下|搜一搜|查一下|查一查|帮我查|帮我搜|上网查|联网|百度|谷歌|百科|维基|新闻|热搜|天气|气温|下雨|台风|最新|汇率|股价|比分|票房|攻略|评测|配置|多少钱|价格|什么时候出|发售|是谁|是什么|什么梗|啥梗|新梗|黑话|谐音梗|空耳|叮咚鸡|南北绿豆|怎么回事|发生了什么|原理|科普/i;
const EXT_IMAGE_INTENT_RE = /搜图|找图|找张|发张|来张|给张|求张|看看.*(?:图|照片)|壁纸|梗图|配图|美图|猫图/i;
const EXT_MEMORY_INTENT_RE = /记得|还记不记|忘了吗|忘记|喜好|喜欢吃|最爱吃|爱吃|爱玩|讨厌|忌口|过敏|生日|约定|答应|以前|之前|上次|去年|当时|说过|聊过|档案|印象|我是谁|我叫什么|我的名字/i;
const EXT_STICKER_INTENT_RE = /表情|贴纸|斗图/i;
const EXT_BILI_INTENT_RE = /bilibili\.com|b23\.tv|bili2233\.cn|\bBV[0-9A-Za-z]{10}\b|\bav\d{4,}\b|B站|哔哩哔哩|UP主|弹幕/i;
const EXT_COMPOSE_INTENT_RE = /(?:编曲|作曲|写(?:一)?首(?:曲|歌|BGM|旋律|钢琴|音乐)|编(?:一)?首|弹(?:一)?首|配乐|伴奏|八音盒|\bmidi\b|hakimi_score)/i;

export function sniffExternalToolIntents(promptText = '', { hasBridgeSessionAuth = false } = {}) {
  const activeText = extractActiveUserTextForToolSniff(promptText);
  const matchedTools = new Set();
  if (!activeText) return { matchedTools, hasAnyIntent: false, activeText: '' };
  if (EXT_TIME_INTENT_RE.test(activeText)) matchedTools.add('get_current_time');
  if (EXT_SEARCH_INTENT_RE.test(activeText)) {
    matchedTools.add('web_search');
    matchedTools.add('get_current_time');
  }
  if (EXT_IMAGE_INTENT_RE.test(activeText)) {
    matchedTools.add('web_image_search');
    if (hasBridgeSessionAuth) matchedTools.add('qq_send_web_image');
  }
  if (EXT_MEMORY_INTENT_RE.test(activeText)) matchedTools.add('cat_memory_lookup');
  if (hasBridgeSessionAuth && EXT_STICKER_INTENT_RE.test(activeText)) {
    matchedTools.add('qq_list_stickers');
    matchedTools.add('qq_send_sticker');
  }
  if (hasBridgeSessionAuth && sniffOptionalChatToolIntents(activeText).needsReminder) {
    matchedTools.add('qq_reminder_add');
    matchedTools.add('get_current_time');
  }
  if (hasBridgeSessionAuth && EXT_BILI_INTENT_RE.test(activeText)) {
    matchedTools.add('bili_read_video');
    matchedTools.add('bili_search_videos');
  }
  if (hasBridgeSessionAuth && EXT_COMPOSE_INTENT_RE.test(activeText)) {
    matchedTools.add('qq_compose_music');
  }
  return { matchedTools, hasAnyIntent: matchedTools.size > 0, activeText };
}

export function buildDefaultExternalChatToolset({
  sessionKey = '',
  boundToken = '',
  bridgeControlUrl = '',
  stateDir = '',
  workspaceDir = '',
  sqliteMemory = null,
  fetchImpl = fetch,
  intentFilter = null,
  includeReminder = true,
} = {}) {
  const cleanSessionKey = String(sessionKey || '').trim();
  const cleanToken = String(boundToken || '').trim();
  const hasBridgeSessionAuth = Boolean(
    cleanSessionKey
    && cleanToken
    && cleanSessionKey !== 'semantic-aux'
    && !cleanSessionKey.startsWith('internal:'),
  );
  const bridgeBase = hasBridgeSessionAuth
    ? resolveLocalBridgeBaseUrl({ bridgeControlUrl, workspaceDir, stateDir })
    : '';

  const tools = [
    {
      name: 'get_current_time',
      description: '获取当前精确的北京时间（年月日、星期几、时分秒）与 UTC 时间戳。回答涉及今天几号、星期几、节日倒计时或近期时效问题前调用。',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'web_search',
      description: '联网搜索最新网页资讯、百科事实、作品资料、天气或新闻摘要（只读安全搜索）。当用户询问实时信息或你不确定的事实时调用。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词' },
          maxResults: { type: 'integer', description: '返回条数（1~8，默认 5）' },
        },
        required: ['query'],
      },
    },
    {
      name: 'web_image_search',
      description: '联网搜索公开图片链接（返回图片 imageUrl 与缩略图 thumbUrl），适合找梗图、壁纸或参考图。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '图片搜索关键词' },
          maxResults: { type: 'integer', description: '返回条数（1~6，默认 4）' },
        },
        required: ['query'],
      },
    },
    {
      name: 'cat_memory_lookup',
      description: '在「猫的记忆」长期记忆库中按关键词深查当前会话可见的历史事实、偏好与约定（严格隔离私聊隐私）。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要检索的记忆关键词（如人名、喜好、游戏、约定）' },
          limit: { type: 'integer', description: '返回条数上限（1~10，默认 6）' },
        },
        required: ['query'],
      },
    },
  ];

  if (hasBridgeSessionAuth) {
    tools.push(
      {
        name: 'qq_list_stickers',
        description: '按情绪或标签检索猫猫表情包库，获取可用 stickerId 以便发送贴纸互动。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '可选：表情关键词或情绪标签（如 开心、委屈、摸头、疑问）' },
            limit: { type: 'integer', description: '返回数量（1~20，默认 10）' },
          },
        },
      },
      {
        name: 'qq_send_sticker',
        description: '向当前聊天会话发送一张已收录的表情包贴纸（需先通过提示词表情列表或 qq_list_stickers 获取真实 stickerId）。',
        parameters: {
          type: 'object',
          properties: {
            stickerId: { type: 'string', description: '表情包 ID' },
          },
          required: ['stickerId'],
        },
      },
      {
        name: 'qq_send_web_image',
        description: '向当前聊天会话发送一张公网图片（可配合 web_image_search 返回的 imageUrl 与 thumbUrl 使用）。',
        parameters: {
          type: 'object',
          properties: {
            imageUrl: { type: 'string', description: '公网图片直链 URL' },
            fallbackUrl: { type: 'string', description: '可选：防盗链备用缩略图 URL' },
            caption: { type: 'string', description: '可选：随图附带的简短配文' },
          },
          required: ['imageUrl'],
        },
      },
      {
        name: 'bili_read_video',
        description: '读取 B 站视频标题、UP主、统计、简介、中文字幕与热门评论（只读，支持传 target、bvid 或 url）。',
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: '视频 BV 号、av 号或 bilibili.com / b23.tv / bili2233.cn 链接' },
            bvid: { type: 'string', description: 'target 的别名：视频 BV 号（如 BV1xx411c7mD）' },
            url: { type: 'string', description: 'target 的别名：完整视频或短链 URL' },
            page: { type: 'integer', description: '可选：多 P 分集页码（默认 1）' },
          },
        },
      },
      {
        name: 'bili_search_videos',
        description: '按关键词在 B 站搜索视频列表（返回标题、BV号、UP主、播放量与时长，只读）。',
        parameters: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '搜索关键词（也可传 query）' },
            query: { type: 'string', description: 'keyword 的别名：搜索关键词' },
            limit: { type: 'integer', description: '返回条数（1~15，默认 8）' },
          },
        },
      },
      {
        name: 'qq_compose_music',
        description: '向 AI 编曲工坊提交结构化多轨 MIDI 乐谱对象或 JSON 字符串后台渲染音频并投递到当前聊天（乐谱勿发聊天框）。',
        parameters: {
          type: 'object',
          properties: {
            score: { type: 'string', description: '标准乐谱 JSON 字符串：{ "title": "...", "tempo": 92, "tracks": [{ "instrument": "acoustic_grand_piano", "notes": [["E4",0,1,88]] }] }' },
            replyText: { type: 'string', description: '可选：随曲发送的简短聊天回复' },
          },
          required: ['score'],
        },
      },
      ...(includeReminder ? [{
        name: 'qq_reminder_add',
        description: '为当前聊天会话设置跨重启持久化的定时闹钟或提醒（daily=每天，weekdays=工作日，once=单次）。',
        parameters: {
          type: 'object',
          properties: {
            scheduleType: { type: 'string', enum: ['daily', 'weekdays', 'once'], description: '提醒周期类型' },
            time: { type: 'string', description: '北京时间 HH:MM（24 小时制，如 08:00 或 21:30）' },
            message: { type: 'string', description: '到点提醒事项内容' },
            date: { type: 'string', description: '可选：once 单次提醒日期 YYYY-MM-DD' },
          },
          required: ['scheduleType', 'time', 'message'],
        },
      }] : []),
    );
  }

  async function callBridgeApi(apiPath, { method = 'GET', body = null, timeoutMs = 25_000 } = {}) {
    if (!hasBridgeSessionAuth || !bridgeBase) {
      throw new Error('当前会话未绑定桥接会话令牌，无法执行会话动作');
    }
    const headers = {
      'x-agent-token': cleanToken,
      accept: 'application/json',
    };
    if (body !== null) headers['content-type'] = 'application/json';
    const res = await fetchImpl(`${bridgeBase}${apiPath}`, {
      method,
      headers,
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { ok: res.ok, raw: text }; }
    if (!res.ok || parsed?.ok === false) {
      throw new Error(parsed?.error || `桥接接口 HTTP ${res.status}`);
    }
    return parsed;
  }

  async function executeToolCall(callOrName, maybeArgs = {}) {
    const name = typeof callOrName === 'string' ? callOrName : callOrName?.name;
    const args = (typeof callOrName === 'string' ? maybeArgs : callOrName?.args) || {};
    const toolName = String(name || '').trim();
    if (toolName === 'get_current_time') {
      const now = new Date();
      const bj = new Date(now.getTime() + 8 * 3600_000);
      const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
      const pad = (n) => String(n).padStart(2, '0');
      const bjDate = `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())}`;
      const bjClock = `${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}:${pad(bj.getUTCSeconds())}`;
      return {
        ok: true,
        beijingDateTime: `${bjDate} ${bjClock} (${weekdays[bj.getUTCDay()]})`,
        isoUtc: now.toISOString(),
        timestampMs: now.getTime(),
      };
    }

    if (toolName === 'web_search') {
      const q = String(args?.query || '').trim();
      if (!q) return { ok: false, error: '缺少搜索关键词 query' };
      const count = Math.min(8, Math.max(1, Number(args?.maxResults) || 5));
      const results = await webSearch(q, { maxResults: count });
      return { ok: true, query: q, results };
    }

    if (toolName === 'web_image_search') {
      const q = String(args?.query || '').trim();
      if (!q) return { ok: false, error: '缺少图片搜索关键词 query' };
      const count = Math.min(6, Math.max(1, Number(args?.maxResults) || 4));
      const results = await webImageSearch(q, { maxResults: count });
      return { ok: true, query: q, results };
    }

    if (toolName === 'cat_memory_lookup') {
      const fastHit = queryInProcessCatMemory({
        sqliteMemory,
        sessionKey: cleanSessionKey,
        query: args?.query,
        limit: args?.limit,
      });
      if (fastHit) return fastHit;
      return queryLocalCatMemoryReadOnly({
        stateDir,
        sessionKey: cleanSessionKey,
        query: args?.query,
        limit: args?.limit,
      });
    }

    if (toolName === 'qq_list_stickers') {
      const q = new URLSearchParams({ key: cleanSessionKey, compact: '1' });
      if (args?.query) q.set('q', String(args.query));
      if (args?.limit) q.set('limit', String(Math.min(20, Math.max(1, Number(args.limit) || 10))));
      return callBridgeApi(`/api/socialV2/stickers?${q.toString()}`);
    }

    if (toolName === 'qq_send_sticker') {
      const stickerId = String(args?.stickerId || args?.id || '').trim();
      if (!stickerId) return { ok: false, error: '缺少 stickerId' };
      return callBridgeApi('/api/socialV2/send-sticker', {
        method: 'POST',
        body: { key: cleanSessionKey, stickerId },
      });
    }

    if (toolName === 'qq_send_web_image') {
      const imageUrl = String(args?.imageUrl || '').trim();
      if (!imageUrl) return { ok: false, error: '缺少 imageUrl' };
      return callBridgeApi('/api/socialV2/send-web-image', {
        method: 'POST',
        body: {
          key: cleanSessionKey,
          imageUrl,
          ...(args?.fallbackUrl ? { fallbackUrl: String(args.fallbackUrl) } : {}),
          ...(args?.caption ? { caption: String(args.caption).slice(0, 300) } : {}),
        },
        timeoutMs: 60_000,
      });
    }

    if (toolName === 'bili_read_video') {
      const target = String(args?.target || args?.bvid || args?.url || '').trim();
      if (!target) return { ok: false, error: '请提供 target、bvid 或 url 参数' };
      const q = new URLSearchParams({ target, visual: 'none' });
      if (args?.page) q.set('page', String(Math.max(1, Number(args.page) || 1)));
      return callBridgeApi(`/api/bili/agent/video?${q.toString()}`, { timeoutMs: 45_000 });
    }

    if (toolName === 'bili_search_videos') {
      const keyword = String(args?.keyword || args?.query || '').trim();
      if (!keyword) return { ok: false, error: '请提供 keyword 或 query 搜索关键词' };
      const limit = Math.min(15, Math.max(1, Number(args?.limit) || 8));
      const q = new URLSearchParams({ keyword, limit: String(limit) });
      return callBridgeApi(`/api/bili/agent/search?${q.toString()}`, { timeoutMs: 25_000 });
    }

    if (toolName === 'qq_compose_music') {
      if (args?.score === undefined || args?.score === null || String(args.score).trim() === '') {
        return { ok: false, code: 'no_score', error: '缺少乐谱参数 score' };
      }
      return callBridgeApi('/api/socialV2/compose-music', {
        method: 'POST',
        timeoutMs: 120_000,
        body: {
          key: cleanSessionKey,
          score: args.score,
          ...(args?.replyText ? { replyText: String(args.replyText).slice(0, 300) } : {}),
        },
      });
    }

    if (toolName === 'qq_reminder_add') {
      return callBridgeApi('/api/socialV2/reminders/add', {
        method: 'POST',
        body: {
          key: cleanSessionKey,
          scheduleType: String(args?.scheduleType || 'once'),
          time: String(args?.time || ''),
          message: String(args?.message || '').slice(0, 200),
          ...(args?.date ? { date: String(args.date) } : {}),
        },
      });
    }

    return { ok: false, error: `未知工具: ${toolName}` };
  }

  const filteredTools = intentFilter instanceof Set ? tools.filter((t) => intentFilter.has(t.name)) : tools;
  return { tools: filteredTools, allTools: tools, executeToolCall };
}
