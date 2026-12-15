/**
 * Antigravity / 外部模型上下文预算裁剪、模型分组与实时预览脱敏摘要 (src/agy/prompt-budget-and-preview.js)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const AGY_BACKEND_MODES = ['auto', 'client-ls', 'agy-cli', 'openai-compat', 'gemini-api'];
export const AGY_EFFORT_OPTIONS = ['low', 'medium', 'high', 'xhigh'];
export const AGY_ACCEPTED_EFFORT_OPTIONS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const MAX_CLIENT_LS_PROMPT_CHARS = 28000;

const LOW_PRIORITY_PROMPT_BLOCK_RES = [
  /(?:^|\n\n)【(?:群黑话词典|黑话参考)[^】]*】[\s\S]*?(?=\n\n【|$)/g,
  /\n\n【表情包(?:频控|推荐|列表)?[^】]*】[\s\S]*?(?=\n\n【|$)/g,
  /\n\n【偷图小提醒】[\s\S]*?(?=\n\n【|$)/g,
  /\n\n【颜文字[^】]*】[\s\S]*?(?=\n\n【|$)/g,
  /\n\n【此刻状态与心境[^】]*】[\s\S]*?(?=\n\n【|$)/g,
  /\n\n【(?:今日日程|猫猫今日作息|此刻日程)[^】]*】[\s\S]*?(?=\n\n【|$)/g,
  /\n\n【群聊氛围[^】]*】[\s\S]*?(?=\n\n【|$)/g,
  /\n\n【参与度参考】[\s\S]*?(?=\n\n【|$)/g,
  /\n\n【按需扩展工具】[\s\S]*?(?=\n\n【|$)/g,
];

const MEDIUM_PRIORITY_PROMPT_BLOCK_RES = [
  /\n\n【前情对话接力[^】]*】[\s\S]*?(?=\n\n【|$)/g,
  /\n\n【上一段长会话自动压缩摘要[^】]*】[\s\S]*?(?=\n\n【|$)/g,
  /\n\n【跨群近期记忆[^】]*】[\s\S]*?(?=\n\n【|$)/g,
  /\n\n【跨端共享记忆[^】]*】[\s\S]*?(?=\n\n【|$)/g,
  /\n\n【(?:猫的记忆|长期记忆|近期记忆|会话记忆)[^】]*】[\s\S]*?(?=\n\n【|$)/g,
];

/**
 * 按上下文重要度分配字符预算（默认 28000 字符）：
 * - 严格保留头部身份/角色/安全规则与尾部的【本次消息快照】（当前未读消息、回复水位 readThroughSeq）及收尾协议；
 * - 超出预算时优先按低优先级 -> 中优先级剥离中间可选背景块，绝不直接从尾部一刀切掉消息快照。
 */
export function fitPromptWithinBudget(rawPrompt, maxChars = MAX_CLIENT_LS_PROMPT_CHARS) {
  const text = String(rawPrompt ?? '');
  const limit = Math.max(2000, Math.round(Number(maxChars) || MAX_CLIENT_LS_PROMPT_CHARS));
  if (text.length <= limit) return text;

  const snapMarker = '\n\n【本次消息快照】';
  const altMarker = '【本次消息快照】';
  let snapIdx = text.lastIndexOf(snapMarker);
  if (snapIdx < 0) snapIdx = text.lastIndexOf(altMarker);

  const trimNotice = '\n\n[提示：中间次要背景已按上下文预算自动精简，请优先处理下方消息快照]\n\n';
  if (snapIdx >= 0) {
    let headPart = text.slice(0, snapIdx);
    let snapPart = text.slice(snapIdx);
    const minCoreHead = Math.min(headPart.length, Math.max(900, Math.floor(limit * 0.28)));
    if (snapPart.length > limit - minCoreHead) {
      const snapNotice = '\n[提示：消息快照超出单轮预算已截断，请调用 qq_get_unread_messages 继续读取]';
      const maxSnapKeep = Math.max(600, limit - minCoreHead - snapNotice.length);
      snapPart = `${snapPart.slice(0, maxSnapKeep)}${snapNotice}`;
    }
    const headBudget = Math.max(400, limit - snapPart.length);
    if (headPart.length > headBudget) {
      for (const re of LOW_PRIORITY_PROMPT_BLOCK_RES) {
        if (headPart.length <= headBudget) break;
        headPart = headPart.replace(re, '');
      }
    }
    if (headPart.length > headBudget) {
      for (const re of MEDIUM_PRIORITY_PROMPT_BLOCK_RES) {
        if (headPart.length <= headBudget) break;
        headPart = headPart.replace(re, '');
      }
    }
    if (headPart.length > headBudget) {
      const avail = Math.max(200, headBudget - trimNotice.length);
      const keepTop = Math.max(120, Math.floor(avail * 0.65));
      const keepBottom = Math.max(80, avail - keepTop);
      headPart = `${headPart.slice(0, keepTop).trimEnd()}${trimNotice}${headPart.slice(headPart.length - keepBottom).trimStart()}`;
    }
    const combined = `${headPart}${snapPart}`;
    return combined.length <= limit ? combined : combined.slice(0, limit);
  }

  const genericNotice = '\n\n[提示：中间过长上下文已按预算截断，未读消息请调用 qq_get_unread_messages 读取]\n\n';
  const avail = Math.max(400, limit - genericNotice.length);
  const keepHead = Math.floor(avail * 0.68);
  const keepTail = Math.max(120, avail - keepHead);
  return `${text.slice(0, keepHead).trimEnd()}${genericNotice}${text.slice(text.length - keepTail).trimStart()}`;
}

export const DEFAULT_CONTEXT_GUARD = Object.freeze({
  enabled: true,
  maxContextTokens: 65000,
  maxTurnsPerConv: 15,
  idleResetMinutes: 30,
  idleMinTokens: 25000,
  carryoverMessages: 14,
  privateOverride: Object.freeze({
    enabled: false,
    maxContextTokens: 120000,
    maxTurnsPerConv: 35,
    carryoverMessages: 16,
    compressMode: 'auto',
  }),
});

export function recentCacheRatio(usage) {
  const cached = Number(usage?.cacheReadTokens) || 0;
  return cached / Math.max(1, cached + (Number(usage?.inputTokens) || 0));
}

// Only the first generation step describes the cache available at turn start.
// Later tool steps may already be reading a freshly populated cache.
export function noteFirstInput(job, usage, known) {
  if (job.inputObserved) return;
  job.inputObserved = true;
  if (!usage) return;
  const hit = usage.cacheReadTokens || 0;
  const total = hit + (usage.inputTokens || 0) + (usage.cacheWriteTokens || 0);
  if (!Number.isSafeInteger(total) || total <= 0) return;
  job.firstInput = { inputSize: total, hitRatio: known ? hit / total : null };
  if (job.clock) Object.assign(job.clock, job.firstInput);
}

export function finishInputSample(session, job, hadExistingConv) {
  const cold = hadExistingConv && session.convTurns > 0 && job.firstInput?.hitRatio === 0
    && job.firstInput.inputSize >= 50000;
  session.coldInputStreak = cold ? (session.coldConversation === session.conversationId
    ? (session.coldInputStreak || 0) + 1 : 1) : 0;
  session.coldConversation = session.conversationId;
}

export function startInputSample(job, session, model, startedAt) {
  job.inputObserved = false;
  job.firstInput = null;
  if (!job.clock) return;
  const fresh = !session.conversationId || !session.convTurns;
  const idle = !fresh && session.lastTurnEndedAt > 0 ? startedAt - session.lastTurnEndedAt : -1;
  Object.assign(job.clock, { model, fresh, idle, hitRatio: null, inputSize: null });
}

export function normalizeContextGuardConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const clampInt = (val, def, min, max) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
  };
  const privRaw = (src.privateOverride && typeof src.privateOverride === 'object' && !Array.isArray(src.privateOverride))
    ? src.privateOverride
    : {};
  const defPriv = DEFAULT_CONTEXT_GUARD.privateOverride;
  const rawMode = String(privRaw.compressMode ?? defPriv.compressMode).trim();
  const compressMode = (rawMode === 'zero_token' || rawMode === 'auto') ? rawMode : defPriv.compressMode;
  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_CONTEXT_GUARD.enabled,
    ...(src.qqGroupsOnly === true ? { qqGroupsOnly: true } : {}),
    ...(src.warmGroupGrace === true ? { warmGroupGrace: true } : {}),
    ...(src.coldGroupRotation === true ? { coldGroupRotation: true } : {}),
    maxContextTokens: clampInt(src.maxContextTokens, DEFAULT_CONTEXT_GUARD.maxContextTokens, 15000, 500000),
    maxTurnsPerConv: clampInt(src.maxTurnsPerConv, DEFAULT_CONTEXT_GUARD.maxTurnsPerConv, 3, 500),
    idleResetMinutes: clampInt(src.idleResetMinutes, DEFAULT_CONTEXT_GUARD.idleResetMinutes, 0, 1440),
    idleMinTokens: clampInt(src.idleMinTokens, DEFAULT_CONTEXT_GUARD.idleMinTokens, 5000, 300000),
    carryoverMessages: clampInt(src.carryoverMessages, DEFAULT_CONTEXT_GUARD.carryoverMessages, 0, 100),
    privateOverride: {
      enabled: privRaw.enabled !== undefined ? Boolean(privRaw.enabled) : defPriv.enabled,
      maxContextTokens: clampInt(privRaw.maxContextTokens, defPriv.maxContextTokens, 15000, 500000),
      maxTurnsPerConv: clampInt(privRaw.maxTurnsPerConv, defPriv.maxTurnsPerConv, 3, 500),
      carryoverMessages: clampInt(privRaw.carryoverMessages, defPriv.carryoverMessages, 0, 100),
      compressMode,
    },
  };
}

/**
 * 解析指定会话实际生效的上下文瘦身阈值：
 * 当开启「单人私聊长会话独立自动压缩」且当前为 private 会话时，应用私聊覆盖参数。
 */
export function resolveEffectiveContextGuard(cg, sessionId) {
  const norm = normalizeContextGuardConfig(cg || {});
  const sid = String(sessionId || '').trim();
  const isPrivate = /^(?:(?:qq|wechat):)?private:/i.test(sid);
  if (norm.qqGroupsOnly && !/^(?:qq:)?group:\d+$/.test(sid)) {
    return { ...norm, enabled: false, compressMode: 'zero_token', isPrivateOverride: false };
  }
  if (isPrivate && norm.privateOverride?.enabled) {
    return {
      ...norm,
      maxContextTokens: norm.privateOverride.maxContextTokens,
      maxTurnsPerConv: norm.privateOverride.maxTurnsPerConv,
      carryoverMessages: norm.privateOverride.carryoverMessages,
      compressMode: norm.privateOverride.compressMode,
      isPrivateOverride: true,
    };
  }
  return {
    ...norm,
    compressMode: 'zero_token',
    isPrivateOverride: false,
  };
}

export const EFFORT_LABELS = {
  low: { name: '低 (Low)', description: '快速响应，轻度思考' },
  medium: { name: '中 (Medium)', description: '均衡速度与推理质量' },
  high: { name: '高 (High)', description: '深度思考，适合复杂语境' },
  xhigh: { name: '极高 (XHigh)', description: '超深推理预算' },
  max: { name: '最大 (Max)', description: '最高思考预算' },
};

const SENSITIVE_ARG_KEY_RE = /(?:^|[_-])(token|secret|password|passwd|apikey|api_key|authorization|cookie|credential)$/i;
export const MODEL_HAS_EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

const RATE_LIMIT_ERR_RE = /(?<![-\w])429\b|rate[\s_-]?limit|resource_exhausted|too many requests|quota\s+exceeded|insufficient_quota/i;
const FATAL_AUTH_TOS_ERR_RE = /(?<![-\w])403\b|permission_denied|terms of service|account\s+(?:suspended|disabled)|authentication\s+(?:required|failed)|not\s+(?:authenticated|logged\s+into\s+antigravity)/i;

export function classifyUpstreamError(errorText) {
  const s = String(errorText || '').trim();
  if (!s) return { isRateLimit: false, isFatalAuth: false };
  // 排除工具内部自身业务报错（如 B站 -403 评论风控），仅识别上游模型/CLI 鉴权与配额限流
  if (/(?:b站|bili|bilibili|onebot|群聊|禁言|会话令牌|白名单|评论受限|-403)/i.test(s) && !/antigravity|resource_exhausted|rate[\s_-]?limit/i.test(s)) {
    return { isRateLimit: false, isFatalAuth: false };
  }
  return {
    isRateLimit: RATE_LIMIT_ERR_RE.test(s),
    isFatalAuth: FATAL_AUTH_TOS_ERR_RE.test(s),
  };
}

export function classifyAgyModelGroup(id, name = '') {
  const s = String(id || '').toLowerCase();
  const n = String(name || '').toLowerCase();
  if (s.startsWith('gemini-4-neon')) return 'Gemini 4 Neon';
  if (s.startsWith('gemini-4-carbon')) return 'Gemini 4 Carbon';
  if (s.startsWith('gemini-4-argon')) return 'Gemini 4 Argon';
  if (s.startsWith('gemini-4-hydrogen')) return 'Gemini 4 Hydrogen';
  if (s.startsWith('gemini-3.8-flash') || s.includes('flash')) return 'Gemini 3.8 Flash';
  if (s.includes('orchestrator') || n.includes('orchestrator')) return 'Gemini Orchestrator';
  if (s.startsWith('gemini')) return 'Gemini';
  if (s.startsWith('claude-opus')) return 'Claude Opus';
  if (s.startsWith('claude-sonnet')) return 'Claude Sonnet';
  if (s.startsWith('claude')) return 'Claude';
  if (s.startsWith('gpt-oss')) return 'GPT-OSS';
  if (s.startsWith('gpt')) return 'GPT';
  return '其他模型';
}

export const DEFAULT_AGY_MODEL = 'gemini-4-hydrogen-low';

export const FALLBACK_AGY_MODELS = [
  { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)', group: 'Gemini 4 Hydrogen' },
  { id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)', group: 'Gemini 4 Hydrogen' },
  { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)', group: 'Gemini 4 Hydrogen' },
  { id: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)', group: 'Gemini 4 Hydrogen' },
  { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)', group: 'Gemini 4 Neon' },
  { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)', group: 'Gemini 4 Neon' },
  { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', group: 'Gemini 4 Neon' },
  { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)', group: 'Gemini 4 Neon' },
  { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)', group: 'Gemini 4 Carbon' },
  { id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)', group: 'Gemini 4 Carbon' },
  { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)', group: 'Gemini 4 Carbon' },
  { id: 'gemini-4-carbon-xhigh', name: 'Gemini 4 Carbon (XHigh)', group: 'Gemini 4 Carbon' },
  { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', group: 'Gemini Orchestrator' },
  { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', group: 'Gemini Orchestrator' },
  { id: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)', group: 'Claude Sonnet' },
  { id: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)', group: 'Claude Sonnet' },
  { id: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)', group: 'Claude Sonnet' },
  { id: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)', group: 'Claude Opus' },
  { id: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)', group: 'Claude Opus' },
  { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)', group: 'Claude Opus' },
];

/**
 * 从当前账号真实支持的模型列表中挑选最匹配的可用模型：
 * - 若配置的模型在账号可用列表内，原样保留；
 * - 若配置的模型已下架（如旧版 gemini-3.8-flash-*）或当前账号无权限（如账号仅开放 4h / Gemini 4 Hydrogen），
 *   自动吸附到当前账号真实可用的模型（优先保持同思考档位）。
 */
export function pickBestAvailableAgyModel(requestedModel, availableModels = []) {
  const req = String(requestedModel || '').trim();
  const ids = (Array.isArray(availableModels) ? availableModels : [])
    .map((m) => (typeof m === 'string' ? m.trim() : String(m?.id || '').trim()))
    .filter(Boolean);
  if (ids.length === 0) return req || DEFAULT_AGY_MODEL;

  const lowerMap = new Map(ids.map((id) => [id.toLowerCase(), id]));
  if (req && lowerMap.has(req.toLowerCase())) {
    return lowerMap.get(req.toLowerCase());
  }

  const chatPool = ids.filter((id) => !/orchestrator/i.test(id));
  const pool = chatPool.length > 0 ? chatPool : ids;
  const effMatch = req.toLowerCase().match(/-(low|medium|high|xhigh|max)$/);
  const wantEff = effMatch ? effMatch[1] : 'low';

  const findFamily = (re) => pool.find((id) => re.test(id) && id.toLowerCase().endsWith(`-${wantEff}`))
    || pool.find((id) => re.test(id) && id.toLowerCase().endsWith('-low'))
    || pool.find((id) => re.test(id) && id.toLowerCase().endsWith('-medium'))
    || pool.find((id) => re.test(id));

  return findFamily(/hydrogen/i)
    || findFamily(/flash/i)
    || findFamily(/neon/i)
    || findFamily(/carbon/i)
    || findFamily(/gemini/i)
    || findFamily(/sonnet/i)
    || pool.find((id) => id.toLowerCase().endsWith(`-${wantEff}`))
    || pool[0];
}

export function resolvePinnedAgyBinary(dataDir = '') {
  const dir = String(dataDir || '').trim();
  if (!dir) return '';
  const manifestPath = path.join(path.resolve(dir), 'state', 'pinned-agy.json');
  try {
    if (!fs.existsSync(manifestPath)) return '';
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
    const binPath = String(raw?.binaryPath || '').trim();
    const expectedSha = String(raw?.sha256 || '').trim().toLowerCase();
    if (!binPath || !fs.existsSync(binPath) || !fs.statSync(binPath).isFile()) return '';
    if (expectedSha) {
      const actualSha = createHash('sha256').update(fs.readFileSync(binPath)).digest('hex').toLowerCase();
      if (actualSha !== expectedSha) return '';
    }
    return binPath;
  } catch {
    return '';
  }
}

const ALLOWED_AGY_BINARY_NAMES = new Set([
  'agy',
  'agy.exe',
  'agy.cmd',
  'antigravity',
  'antigravity.exe',
  'antigravity.cmd',
]);

/**
 * 校验用户通过控制台或 config.json 配置的 binaryPath，防止被恶意篡改为任意可执行程序。
 */
export function validateSafeAgyBinaryPath(rawPath, { checkExists = false } = {}) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return { ok: true, value: '' };
  if (trimmed.length > 512 || /[\0\r\n\u0001-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, error: 'binaryPath 格式无效或包含非法控制字符' };
  }
  if (/^(?:\\\\|\/\/)/.test(trimmed)) {
    return { ok: false, error: '安全拦截：不允许配置网络共享路径 (UNC)' };
  }
  const baseName = path.basename(trimmed).toLowerCase();
  if (!ALLOWED_AGY_BINARY_NAMES.has(baseName)) {
    return { ok: false, error: '安全拦截：binaryPath 仅允许指向官方 agy / antigravity 可执行文件' };
  }
  if (checkExists && /[\\/]/.test(trimmed)) {
    try {
      if (!fs.existsSync(trimmed) || !fs.statSync(trimmed).isFile()) {
        return { ok: false, error: '指定的 agy 可执行文件不存在或不是普通文件' };
      }
    } catch {
      return { ok: false, error: '无法访问指定的 agy 可执行文件路径' };
    }
  }
  return { ok: true, value: trimmed };
}

export function resolveAgyBinary(configuredPath = '', { dataDir = '' } = {}) {
  const explicit = String(configuredPath || '').trim();
  if (explicit) return explicit;

  const fromEnv = String(process.env.AGY_BIN || process.env.AGY_BINARY_PATH || '').trim();
  if (fromEnv) return fromEnv;

  const pinned = resolvePinnedAgyBinary(dataDir);
  if (pinned) return pinned;

  const isWin = process.platform === 'win32';
  const exeName = isWin ? 'agy.exe' : 'agy';
  const candidates = [];

  if (isWin) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
    candidates.push(path.join(os.homedir(), '.local', 'bin', 'agy.exe'));
  } else {
    candidates.push(path.join(os.homedir(), '.local', 'bin', 'agy'));
    candidates.push('/usr/local/bin/agy');
    candidates.push('/opt/homebrew/bin/agy');
  }

  const pathEnv = String(process.env.PATH || '');
  for (const dir of pathEnv.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    candidates.push(path.join(trimmed, exeName));
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore inaccessible entries
    }
  }

  return candidates[0] || exeName;
}

export function parseAgyModelsOutput(stdout) {
  const text = String(stdout ?? '');
  const seen = new Set();
  const models = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('\t')) continue;
    const tabIdx = line.indexOf('\t');
    const id = line.slice(0, tabIdx).trim();
    const name = line.slice(tabIdx + 1).trim();
    if (!id || !/^[A-Za-z0-9._:/-]+$/.test(id)) continue;
    if (id.toLowerCase() === 'gemini-pro-orchestrator-argon') continue;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      name: name || id,
      group: classifyAgyModelGroup(id, name),
    });
  }
  return models;
}

export function normalizeAgyToolName(toolName, toolInfo) {
  const rawName = String(toolName || toolInfo?.name || '').trim();
  const params = toolInfo?.parameters && typeof toolInfo.parameters === 'object' ? toolInfo.parameters : {};

  if (rawName === 'call_mcp_tool') {
    const rawServer = String(params.ServerName || params.serverName || params.server_name || '').trim();
    const mcpTool = String(params.ToolName || params.toolName || params.tool_name || '').trim();
    const cleanServer = rawServer.replace(/^(?:qq-cat-runtime_|agy-hakimipara_)/, '');
    if (cleanServer && mcpTool) {
      return `mcp__${cleanServer}__${mcpTool}`;
    }
    if (mcpTool) return mcpTool;
    return rawName;
  }

  const dunderMatch = rawName.match(/^mcp__(?:qq-cat-runtime_|agy-hakimipara_)([^_]+)__(.+)$/);
  if (dunderMatch) {
    return `mcp__${dunderMatch[1]}__${dunderMatch[2]}`;
  }

  const singleMatch = rawName.match(/^mcp_(?:qq-cat-runtime_|agy-hakimipara_)(onebot-host|onebot|web-search-safe)_(.+)$/);
  if (singleMatch) {
    return `mcp__${singleMatch[1]}__${singleMatch[2]}`;
  }

  return rawName || 'unknown_tool';
}

export function extractToolArgs(rawToolName, toolInfo) {
  const params = toolInfo?.parameters;
  if (!params || typeof params !== 'object') return {};
  if (rawToolName === 'call_mcp_tool') {
    if (params.Arguments !== undefined) return params.Arguments;
    if (params.arguments !== undefined) return params.arguments;
  }
  return params;
}

export function sanitizeForLive(value, depth = 0) {
  if (depth > 6) return '[…]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > 4000 ? `${value.slice(0, 4000)}…(截断，共 ${value.length} 字符)` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeForLive(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_ARG_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeForLive(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function normalizeAgyUsage(raw, model) {
  if (!raw || typeof raw !== 'object') return undefined;
  const inputRaw = Number(raw.input_tokens ?? raw.inputTokens ?? 0) || 0;
  const cacheRead = Number(raw.cache_read_tokens ?? raw.cacheReadTokens ?? 0) || 0;
  const cacheWrite = Number(raw.cache_write_tokens ?? raw.cache_creation_tokens ?? raw.cacheWriteTokens ?? 0) || 0;
  const output = Number(raw.output_tokens ?? raw.outputTokens ?? 0) || 0;
  const thinking = Number(raw.thinking_tokens ?? raw.reasoning_tokens ?? raw.reasoningTokens ?? 0) || 0;
  const total = Number(raw.total_tokens ?? raw.totalTokens ?? 0) || 0;

  let uncachedInput = inputRaw;
  if (cacheRead > 0 && inputRaw >= cacheRead && total > 0) {
    const diffInclusive = Math.abs((inputRaw + output + thinking) - total);
    const diffExclusive = Math.abs((inputRaw + cacheRead + output + thinking) - total);
    if (diffInclusive <= diffExclusive) {
      uncachedInput = Math.max(0, inputRaw - cacheRead);
    }
  }

  return {
    model: model || undefined,
    inputTokens: Math.max(0, Math.round(uncachedInput)),
    cacheReadTokens: Math.max(0, Math.round(cacheRead)),
    cacheWriteTokens: Math.max(0, Math.round(cacheWrite)),
    outputTokens: Math.max(0, Math.round(output)),
    reasoningTokens: Math.max(0, Math.round(thinking)),
    // Keep snake_case mirrors for live viewer convenience
    input_tokens: Math.max(0, Math.round(inputRaw)),
    cache_read_tokens: Math.max(0, Math.round(cacheRead)),
    output_tokens: Math.max(0, Math.round(output)),
    thinking_tokens: Math.max(0, Math.round(thinking)),
    total_tokens: Math.max(0, Math.round(total || (uncachedInput + cacheRead + cacheWrite + output))),
  };
}

export function normalizeEffortValue(effort, fallback = '') {
  if (effort === undefined || effort === null) return fallback;
  const s = String(effort).trim().toLowerCase();
  if (!s || s === 'none' || s === 'off' || s === 'default') return 'none';
  if (AGY_ACCEPTED_EFFORT_OPTIONS.includes(s)) return s;
  return fallback;
}

export function promptContentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'image' || block.type === 'image_url') {
      parts.push('[附带图片：请通过 qq_get_message_images 工具查看]');
    }
  }
  return parts.join('\n').trim();
}

export function atomicWriteJson(filePath, data) {
  if (!filePath) return;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function readJsonSafe(filePath) {
  if (!filePath) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const LIVE_PREVIEW_TOKEN_RE = /(\btoken\s*[=:]\s*["']?)[A-Za-z0-9._-]{10,}(["']?)/gi;
const LIVE_PREVIEW_HEADER_TOKEN_RE = /(【会话令牌】)\s*[A-Za-z0-9._-]{8,}/g;

function redactLivePreviewSecrets(text) {
  return String(text || '')
    .replace(LIVE_PREVIEW_TOKEN_RE, '$1[REDACTED]$2')
    .replace(LIVE_PREVIEW_HEADER_TOKEN_RE, '$1[REDACTED]');
}

export function mapWakeReasonToPreviewTag(rawReason = '') {
  const r = String(rawReason || '').trim();
  if (!r) return 'message';
  if (/^atMention\b/i.test(r)) return 'atMention';
  if (/^nameMention\b/i.test(r)) return 'nameMention';
  if (/^keyword\b/i.test(r)) return 'keyword';
  if (/^poke\b/i.test(r) || /拍了一拍|拍一拍/.test(r)) return 'poke';
  if (/^private\b/i.test(r)) return 'private';
  if (/^probability\b/i.test(r)) return 'probability';
  if (/^anyMessage\b/i.test(r)) return 'anyMessage';
  if (/^proactive/i.test(r) || /主动冒泡|安静了一段时间|一段时间没私聊/.test(r)) return 'proactive';
  if (/^fact_check/i.test(r) || /基米求真/.test(r)) return 'fact_check';
  if (/^group_increase\b/i.test(r) || /新成员加入群聊|新人入群/.test(r)) return 'group_increase';
  if (/^owner(?:Morning|Event)Alarm\b/i.test(r)) return 'alarm';
  if (/^ncm/i.test(r)) return 'ncm';
  if (/^replyCheck\b/i.test(r) || /刚刚发送过消息|检查是否有人回复/.test(r)) return 'replyCheck';
  if (/^timeout\b/i.test(r) || /有限潜水时间已到|潜水时间到期/.test(r)) return 'timeout';
  if (/^bootstrap\b/i.test(r)) return 'bootstrap';
  return 'message';
}

function formatSnapshotMessageForPreview(m) {
  if (!m || typeof m !== 'object') return '';
  const sender = String(m.sender || m.nickname || '').trim();
  const rawText = String(m.text ?? m.plain ?? m.content ?? '').replace(/\s+/g, ' ').trim();
  if (!rawText) return '';
  const clippedText = rawText.length > 110 ? `${rawText.slice(0, 110)}…` : rawText;
  if (!sender || sender === '系统' || sender === '私聊' || /^\[(?:拍一拍|新人入群)\]/.test(clippedText)) {
    return clippedText;
  }
  return `${sender}：${clippedText}`;
}

/**
 * 提取供「实时围观」顶部触发卡片直接展示的精简触发消息摘要，
 * 剥离【当前时间】、【当前角色】、【角色卡】、【你的身份】、【会话令牌】等固定重复前缀。
 */
export function summarizePromptForLivePreview(promptText, explicitPreview = '') {
  const explicit = redactLivePreviewSecrets(String(explicitPreview || '').trim());
  if (explicit) {
    return explicit.length > 320 ? `${explicit.slice(0, 320)}…` : explicit;
  }
  const raw = redactLivePreviewSecrets(String(promptText || '').trim());
  if (!raw) return '';

  const adminMatch = /【管理员控制台指令】\s*\n([\s\S]*?)(?:\n\n（以上为管理员|$)/.exec(raw);
  if (adminMatch && adminMatch[1]?.trim()) {
    const body = adminMatch[1].trim().replace(/\s*\n+\s*/g, ' ');
    return `[管理员插话] ${body.length > 240 ? `${body.slice(0, 240)}…` : body}`;
  }

  const notifyMatch = /【后台控制端提醒】[^\n]*\n([\s\S]*?)(?:\n\n这是后台给你的引导|$)/.exec(raw);
  if (notifyMatch && notifyMatch[1]?.trim()) {
    const body = notifyMatch[1].trim().replace(/\s*\n+\s*/g, ' ');
    return `[后台提醒] ${body.length > 240 ? `${body.slice(0, 240)}…` : body}`;
  }

  const reminderMatch = /【持久化闹钟到点触发】\s*\n类型：([^\n]+)\n预定内容：([^\n]+)/.exec(raw);
  if (reminderMatch) {
    const text = `${reminderMatch[1].trim()}：${reminderMatch[2].trim()}`;
    return `[定时提醒] ${text.length > 240 ? `${text.slice(0, 240)}…` : text}`;
  }

  const genericMatch = /【外部通用桥接通道消息】[^\n]*\n([^\n]+)/.exec(raw);
  if (genericMatch && genericMatch[1]?.trim()) {
    const line = genericMatch[1].trim();
    return `[外部通道] ${line.length > 240 ? `${line.slice(0, 240)}…` : line}`;
  }

  const snapIdx = raw.indexOf('【本次消息快照】');
  if (snapIdx >= 0) {
    const afterHeader = raw.slice(snapIdx + '【本次消息快照】'.length).trimStart();
    let snap = null;
    if (afterHeader.startsWith('{')) {
      const nlIdx = afterHeader.indexOf('\n');
      const jsonLine = nlIdx >= 0 ? afterHeader.slice(0, nlIdx) : afterHeader;
      try { snap = JSON.parse(jsonLine); } catch {}
    }
    let rawReason = '';
    const reasonLineMatch = /【(?:唤醒(?:\s*·\s*[^】]+)?|回复检查|主动机会)】[^\n]*\n原因：([^\n（]+)/.exec(raw);
    if (raw.includes('【引导唤醒】')) rawReason = 'bootstrap';
    else if (raw.includes('【回复检查】')) rawReason = 'replyCheck';
    else if (raw.includes('【主动机会】') || raw.includes('【主动关怀时段')) rawReason = 'proactiveCheck';
    else if (raw.includes('【唤醒 · 基米求真任务】')) rawReason = 'fact_check';
    else if (raw.includes('【唤醒 · 网易云')) rawReason = 'ncm';
    else if (raw.includes('【早安闹钟') || raw.includes('【约定提醒')) rawReason = 'ownerEventAlarm';
    else if (reasonLineMatch) rawReason = reasonLineMatch[1].trim();

    const tag = mapWakeReasonToPreviewTag(rawReason);
    const seqMatch = /@seq(\d+)/i.exec(rawReason);
    const trigSeq = seqMatch ? Number(seqMatch[1]) : 0;
    const unreadIncoming = Array.isArray(snap?.messages)
      ? snap.messages.filter((m) => m && !m.isSelf && !m.self)
      : [];
    const recentIncoming = Array.isArray(snap?.recent)
      ? snap.recent.filter((m) => m && !m.isSelf && !m.self)
      : [];

    let picked = [];
    if (unreadIncoming.length > 0) {
      if (trigSeq > 0) {
        const hitIdx = unreadIncoming.findIndex((m) => Number(m.seq) === trigSeq);
        if (hitIdx >= 0) {
          const start = Math.max(0, Math.min(hitIdx, unreadIncoming.length - 3));
          picked = unreadIncoming.slice(start, Math.max(hitIdx + 1, start + 3)).slice(-3);
        }
      }
      if (picked.length === 0) picked = unreadIncoming.slice(-3);
    } else if (recentIncoming.length > 0 && !['proactive', 'timeout', 'replyCheck', 'alarm', 'ncm'].includes(tag)) {
      picked = recentIncoming.slice(-1);
    }

    const lines = picked.map(formatSnapshotMessageForPreview).filter(Boolean);
    if (lines.length > 0) {
      const extraCount = unreadIncoming.length > picked.length ? `（另有 ${unreadIncoming.length - picked.length} 条未读）` : '';
      const joined = `${lines.join('\n')}${extraCount}`;
      return `[${tag}] ${joined.length > 300 ? `${joined.slice(0, 300)}…` : joined}`;
    }
    if (tag === 'proactive') return '[proactive] 会话安静了一段时间，触发主动冒泡检查';
    if (tag === 'replyCheck') return '[replyCheck] 刚发完消息，回看是否有群友接话';
    if (tag === 'timeout') return '[timeout] 有限潜水时间到期自动唤醒';
    if (tag === 'alarm') return '[alarm] 预定闹钟/日程提醒到点唤醒';
    if (tag === 'ncm') {
      const songMatch = /《([^》]+)》/.exec(raw);
      return `[ncm] ${songMatch ? `网易云音乐联动：《${songMatch[1]}》` : '网易云音乐事件唤醒'}`;
    }
    if (tag === 'bootstrap') return '[bootstrap] 会话首次接入引导唤醒';
  }

  const v1CurrentMatch = /【当前消息】([^\n]+)/.exec(raw);
  if (v1CurrentMatch && v1CurrentMatch[1]?.trim()) {
    const line = v1CurrentMatch[1].trim();
    return `[message] ${line.length > 260 ? `${line.slice(0, 260)}…` : line}`;
  }

  // 通用剥离：移除固定黑话、当前时间、角色卡、身份声明、会话令牌与共享记忆头
  let cleaned = raw
    .replace(/^【(?:群聊黑话参考|群黑话词典|黑话词典)[^】]*】[\s\S]*?(?:\n\n|$)/, '')
    .replace(/^【当前时间】[^\n]*\n*/, '')
    .replace(/^【当前角色】[^\n]*\n(?:【角色卡\s*——[\s\S]*?(?:【角色卡结束】\s*|$))?/, '')
    .replace(/^【当前角色设定】\s*\n[\s\S]*?(?:\n\n(?=【)|$)/, '')
    .replace(/^（继续保持角色「[^」]*」[^）]*）\s*/, '')
    .replace(/^(?:【跨端共享记忆[^】]*】[\s\S]*?\n\n)+/, '')
    .replace(/^(?:【你的身份】[^\n]*\n+)+/, '')
    .replace(/^(?:【会话身份与令牌】[^\n]*\n+)+/, '')
    .replace(/^(?:【目标会话】[^\n]*\n+(?:（会话身份令牌[^\n]*）\n+)?)+/, '')
    .replace(/^(?:【会话令牌】[^\n]*\n+)+/, '')
    .replace(/^(?:【前情对话接力[^】]*】[\s\S]*?\n\n)+/, '')
    .trim();

  if (!cleaned) cleaned = raw;
  if (/^【B\s*站/.test(cleaned)) {
    const compactBili = cleaned.replace(/\s*\n+\s*/g, ' ').trim();
    return `[bili] ${compactBili.length > 260 ? `${compactBili.slice(0, 260)}…` : compactBili}`;
  }
  return cleaned.length > 260 ? `${cleaned.slice(0, 260)}…` : cleaned;
}
