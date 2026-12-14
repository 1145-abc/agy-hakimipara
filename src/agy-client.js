import { loadMonitor } from './load-monitor.js';
import { TURN_CLOCK, performanceOptions } from './turn-performance.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn as nodeSpawn, execFile as nodeExecFile } from 'node:child_process';
import { applySystemProxyToEnv, proxyAwareFetch } from './system-proxy.js';
import {
  archiveClientConversationQuietly,
  createStandbyClientLsCascade,
  discoverClientLanguageServer,
  executeClientLsTurn,
  formatClientModelDisplayName,
  prewarmClientLsSessionEnv,
  probeClientLsAvailableModels,
  probeTranscriptLastPromptTokens,
} from './client-ls-runner.js';
import {
  ExternalConversationStore,
  executeExternalChatTurn,
  isExternalChatBackendMode,
  isExternalProviderConfigured,
  isQuotaExhaustedError,
  maskExternalApiConfig,
  normalizeExternalApiConfig,
  probeExternalChatModels,
  resolveConfiguredFallbackProvider,
  resolveExternalTurnModel,
} from './external-chat-backend.js';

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

function recentCacheRatio(usage) {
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

function startInputSample(job, session, model, startedAt) {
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

const EFFORT_LABELS = {
  low: { name: '低 (Low)', description: '快速响应，轻度思考' },
  medium: { name: '中 (Medium)', description: '均衡速度与推理质量' },
  high: { name: '高 (High)', description: '深度思考，适合复杂语境' },
  xhigh: { name: '极高 (XHigh)', description: '超深推理预算' },
  max: { name: '最大 (Max)', description: '最高思考预算' },
};

const SENSITIVE_ARG_KEY_RE = /(?:^|[_-])(token|secret|password|passwd|apikey|api_key|authorization|cookie|credential)$/i;
const MODEL_HAS_EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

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

function extractToolArgs(rawToolName, toolInfo) {
  const params = toolInfo?.parameters;
  if (!params || typeof params !== 'object') return {};
  if (rawToolName === 'call_mcp_tool') {
    if (params.Arguments !== undefined) return params.Arguments;
    if (params.arguments !== undefined) return params.arguments;
  }
  return params;
}

function sanitizeForLive(value, depth = 0) {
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

function normalizeEffortValue(effort, fallback = '') {
  if (effort === undefined || effort === null) return fallback;
  const s = String(effort).trim().toLowerCase();
  if (!s || s === 'none' || s === 'off' || s === 'default') return 'none';
  if (AGY_ACCEPTED_EFFORT_OPTIONS.includes(s)) return s;
  return fallback;
}

function promptContentToText(content) {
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

function atomicWriteJson(filePath, data) {
  if (!filePath) return;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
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

// ── botAgyHome 独立运行目录隔离与桌面端登录凭据安全复用 ───────────────────────

const BOT_HOME_CREDENTIAL_FILENAMES = Object.freeze([
  'oauth_creds.json',
  'google_accounts.json',
  'google_account_id',
  'accounts.json',
  'credentials.json',
  'auth.json',
  'token.json',
  'account.json',
  'user_status.json',
  'hosts.json',
]);

const BOT_HOME_WIN32_STATE_CREDENTIAL_FILENAMES = Object.freeze([
  'jetski_state.pbtxt',
  'antigravity_state.pbtxt',
]);

const BOT_HOME_AUX_STATE_FILENAMES = Object.freeze([
  'user_id',
  'installation_id',
  'state.json',
  'onboarding.json',
  ...BOT_HOME_WIN32_STATE_CREDENTIAL_FILENAMES,
]);

const BOT_HOME_SANITIZED_SETTINGS_KEYS_TO_STRIP = Object.freeze([
  'mcpServers',
  'disabledMcpServers',
  'hooks',
  'plugins',
  'extensions',
  'contextFileName',
]);

const BOT_HOME_SYNC_META_REL = path.join('.gemini', '.hakimi-isolation-sync.json');

export function resolveDefaultBotAgyHome(dataDir = '') {
  const base = String(dataDir || '').trim()
    ? path.resolve(String(dataDir).trim())
    : path.join(os.homedir(), '.gemini', 'agy-hakimipara');
  return path.join(base, 'bot-agy-home');
}

export function validateSafeBotAgyHomePath(rawPath, {
  dataDir = '',
  realHomeDir = os.homedir(),
  workspaceDir = '',
} = {}) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return { ok: true, value: '' };
  if (trimmed.length > 512 || /[\0\r\n\u0001-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, error: 'botAgyHome 路径格式无效或包含非法控制字符' };
  }
  if (/^(?:\\\\|\/\/)/.test(trimmed)) {
    return { ok: false, error: '安全拦截：botAgyHome 不允许使用网络共享路径 (UNC)' };
  }
  const baseDir = String(dataDir || '').trim() ? path.resolve(String(dataDir).trim()) : process.cwd();
  const resolved = path.resolve(baseDir, trimmed);
  const normCmp = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const targetCmp = normCmp(resolved);
  const rootCmp = normCmp(path.parse(resolved).root || '/');
  if (targetCmp === rootCmp) {
    return { ok: false, error: '安全拦截：botAgyHome 不能指向磁盘或系统根目录' };
  }
  if (realHomeDir && targetCmp === normCmp(realHomeDir)) {
    return { ok: false, error: 'botAgyHome 不能直接指向当前系统用户主目录（会失去插件与钩子隔离效果，请留空使用默认隔离目录或指定独立子目录）' };
  }
  if (dataDir && targetCmp === normCmp(baseDir)) {
    return { ok: false, error: '安全拦截：botAgyHome 不能直接等于插件数据根目录，请使用子目录（如默认 bot-agy-home）' };
  }
  if (workspaceDir) {
    const wsAbs = path.resolve(workspaceDir);
    const relToWs = path.relative(wsAbs, resolved);
    if (!relToWs || (!relToWs.startsWith('..') && !path.isAbsolute(relToWs))) {
      return { ok: false, error: '安全拦截：botAgyHome 严禁位于 cat-workspace 会话沙箱目录内，防止模型读取登录凭据' };
    }
  }
  return { ok: true, value: resolved };
}

export function resolveEffectiveBotAgyHome(agyCfg = {}, { dataDir = '', env = process.env } = {}) {
  const defaultHome = resolveDefaultBotAgyHome(dataDir);
  const rawCustom = typeof agyCfg?.botAgyHomePath === 'string'
    ? agyCfg.botAgyHomePath.trim()
    : '';
  const rawConfiguredHome = typeof agyCfg?.botAgyHome === 'string'
    ? agyCfg.botAgyHome.trim()
    : '';
  const envHome = typeof env?.BOT_AGY_HOME === 'string' ? env.BOT_AGY_HOME.trim() : '';
  const baseDir = String(dataDir || '').trim() ? path.resolve(String(dataDir).trim()) : process.cwd();

  let enabled;
  if (typeof agyCfg?.botAgyHomeEnabled === 'boolean') {
    enabled = agyCfg.botAgyHomeEnabled;
  } else {
    enabled = Boolean(rawConfiguredHome || envHome);
  }

  const customCandidate = rawCustom || (rawConfiguredHome && path.resolve(baseDir, rawConfiguredHome) !== defaultHome ? rawConfiguredHome : '');
  if (!enabled) {
    return {
      enabled: false,
      effectiveHome: '',
      defaultHome,
      customPath: customCandidate,
      envOverride: envHome || '',
    };
  }

  const chosenRaw = customCandidate || rawConfiguredHome || envHome || defaultHome;
  const effectiveHome = path.resolve(baseDir, chosenRaw);
  return {
    enabled: true,
    effectiveHome,
    defaultHome,
    customPath: effectiveHome === defaultHome ? '' : customCandidate || effectiveHome,
    envOverride: envHome || '',
  };
}

export function inspectBotAgyHomeCredentials(homeDir, { platform = process.platform } = {}) {
  const abs = String(homeDir || '').trim() ? path.resolve(String(homeDir).trim()) : '';
  if (!abs || !fs.existsSync(abs)) {
    return {
      exists: false,
      hasCredentials: false,
      credentialFiles: [],
      hasThirdPartyPluginsOrHooks: false,
      lastSyncedAt: 0,
    };
  }
  const scanDirs = [
    '.gemini',
    path.join('.gemini', 'antigravity-cli'),
    path.join('.gemini', 'antigravity-cli', 'auth'),
    path.join('.gemini', 'antigravity'),
    path.join('.gemini', 'antigravity', 'auth'),
    path.join('.gemini', 'antigravity-ide'),
    path.join('.gemini', 'antigravity-ide', 'auth'),
    path.join('.config', 'agy'),
    path.join('.config', 'antigravity'),
    path.join('.config', 'antigravity-cli'),
  ];
  // Windows 版 agy.exe 将 OAuth 令牌存于 Windows 凭据管理器，本地仅落盘 jetski_state.pbtxt / antigravity_state.pbtxt
  const credFilenames = platform === 'win32'
    ? [...BOT_HOME_CREDENTIAL_FILENAMES, ...BOT_HOME_WIN32_STATE_CREDENTIAL_FILENAMES]
    : BOT_HOME_CREDENTIAL_FILENAMES;
  const found = [];
  for (const relDir of scanDirs) {
    const dirPath = path.join(abs, relDir);
    if (!fs.existsSync(dirPath)) continue;
    for (const fname of credFilenames) {
      const fp = path.join(dirPath, fname);
      try {
        const st = fs.lstatSync(fp);
        if (st.isFile() && st.size > 2) {
          found.push(path.join(relDir, fname).replace(/\\/g, '/'));
        }
      } catch {}
    }
  }
  let hasThirdPartyPluginsOrHooks = false;
  try {
    const hooksFile = path.join(abs, '.gemini', 'hooks.json');
    const pluginsDir = path.join(abs, '.gemini', 'config', 'plugins');
    hasThirdPartyPluginsOrHooks = fs.existsSync(hooksFile) || fs.existsSync(pluginsDir);
  } catch {}
  let lastSyncedAt = 0;
  try {
    const meta = readJsonSafe(path.join(abs, BOT_HOME_SYNC_META_REL));
    if (Number.isFinite(Number(meta?.syncedAt))) lastSyncedAt = Number(meta.syncedAt);
  } catch {}
  return {
    exists: true,
    hasCredentials: found.length > 0,
    credentialFiles: found,
    hasThirdPartyPluginsOrHooks,
    lastSyncedAt,
  };
}

function atomicCopyBufferRestricted(destPath, buf) {
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${destPath}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  fs.writeFileSync(tmp, buf, { mode: 0o600 });
  try {
    fs.renameSync(tmp, destPath);
  } catch {
    try { fs.rmSync(destPath, { force: true }); } catch {}
    fs.renameSync(tmp, destPath);
  }
}

/**
 * 从桌面端主目录（~/.gemini 及 ~/.config）按白名单仅同步登录态与认证文件到独立 botAgyHome：
 * - 严格排除 hooks.json、第三方 MCP 插件、extensions、daemon 套接字与 brain/ 历史会话轨迹；
 * - 对 settings.json 自动剥离 mcpServers / hooks / plugins / extensions 字段后再写入目标目录（绝不修改源目录文件）。
 */
export function syncBotAgyHomeCredentials({
  sourceHomeDir = os.homedir(),
  targetHomeDir = '',
  dataDir = '',
  workspaceDir = '',
  platform = process.platform,
} = {}) {
  const check = validateSafeBotAgyHomePath(targetHomeDir, {
    dataDir,
    realHomeDir: sourceHomeDir,
    workspaceDir,
  });
  if (!check.ok || !check.value) {
    return { ok: false, error: check.error || '未指定有效的 botAgyHome 隔离目录' };
  }
  const srcHome = path.resolve(String(sourceHomeDir || os.homedir()));
  const dstHome = check.value;
  fs.mkdirSync(path.join(dstHome, '.gemini'), { recursive: true, mode: 0o700 });

  const syncedSet = new Set();
  const copyAllowedFile = (srcRel, dstRel = srcRel) => {
    const srcFp = path.join(srcHome, srcRel);
    try {
      const st = fs.lstatSync(srcFp);
      if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 2 * 1024 * 1024) return false;
      const buf = fs.readFileSync(srcFp);
      const dstFp = path.join(dstHome, dstRel);
      atomicCopyBufferRestricted(dstFp, buf);
      syncedSet.add(dstRel.replace(/\\/g, '/'));
      return true;
    } catch {
      return false;
    }
  };

  const copySanitizedSettings = (srcRel, dstRel = srcRel) => {
    const srcFp = path.join(srcHome, srcRel);
    try {
      const st = fs.lstatSync(srcFp);
      if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 2 * 1024 * 1024) return false;
      const parsed = JSON.parse(fs.readFileSync(srcFp, 'utf8').replace(/^\uFEFF/, ''));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      const clean = { ...parsed };
      for (const k of BOT_HOME_SANITIZED_SETTINGS_KEYS_TO_STRIP) {
        delete clean[k];
      }
      const dstFp = path.join(dstHome, dstRel);
      atomicCopyBufferRestricted(dstFp, Buffer.from(`${JSON.stringify(clean, null, 2)}\n`, 'utf8'));
      syncedSet.add(dstRel.replace(/\\/g, '/'));
      return true;
    } catch {
      return false;
    }
  };

  const dirTargets = [
    '.gemini',
    path.join('.gemini', 'antigravity-cli'),
    path.join('.gemini', 'antigravity-cli', 'auth'),
    path.join('.gemini', 'antigravity'),
    path.join('.gemini', 'antigravity', 'auth'),
    path.join('.gemini', 'antigravity-ide'),
    path.join('.gemini', 'antigravity-ide', 'auth'),
    path.join('.config', 'agy'),
    path.join('.config', 'antigravity'),
    path.join('.config', 'antigravity-cli'),
  ];

  for (const relDir of dirTargets) {
    for (const fname of [...BOT_HOME_CREDENTIAL_FILENAMES, ...BOT_HOME_AUX_STATE_FILENAMES]) {
      copyAllowedFile(path.join(relDir, fname));
    }
  }

  for (const settingsRel of [
    path.join('.gemini', 'settings.json'),
    path.join('.gemini', 'antigravity-cli', 'settings.json'),
    path.join('.gemini', 'antigravity', 'settings.json'),
    path.join('.config', 'agy', 'settings.json'),
    path.join('.config', 'agy', 'config.json'),
    path.join('.config', 'antigravity-cli', 'settings.json'),
  ]) {
    copySanitizedSettings(settingsRel);
  }

  // 若桌面端仅在 .gemini/antigravity/ 或根目录 .gemini/ 下保存了凭据而尚未初始化 antigravity-cli 子目录，自动镜像一份供独立 agy CLI 识别
  for (const fname of BOT_HOME_CREDENTIAL_FILENAMES) {
    const cliRel = path.join('.gemini', 'antigravity-cli', fname);
    if (!fs.existsSync(path.join(dstHome, cliRel))) {
      if (!copyAllowedFile(path.join('.gemini', 'antigravity', fname), cliRel)) {
        if (!copyAllowedFile(path.join('.gemini', 'antigravity-ide', fname), cliRel)) {
          copyAllowedFile(path.join('.gemini', fname), cliRel);
        }
      }
    }
  }

  const syncedFiles = [...syncedSet];
  const syncedAt = Date.now();
  try {
    atomicWriteJson(path.join(dstHome, BOT_HOME_SYNC_META_REL), {
      syncedAt,
      syncedFiles,
    });
  } catch {}

  const desktopInspection = inspectBotAgyHomeCredentials(srcHome, { platform });
  const targetInspection = inspectBotAgyHomeCredentials(dstHome, { platform });
  return {
    ok: true,
    targetHomeDir: dstHome,
    syncedFiles,
    syncedCount: syncedFiles.length,
    syncedAt,
    hasCredentials: targetInspection.hasCredentials,
    credentialFiles: targetInspection.credentialFiles,
    desktopHasCredentials: desktopInspection.hasCredentials,
  };
}

export function buildIsolatedAgyLoginCommand({
  binaryPath = '',
  botAgyHome = '',
  platform = process.platform,
} = {}) {
  const bin = String(binaryPath || '').trim() || (platform === 'win32' ? 'agy.exe' : 'agy');
  const home = String(botAgyHome || '').trim();
  if (!home) return platform === 'win32' ? `"${bin}" login` : `'${bin.replace(/'/g, "'\\''")}' login`;
  if (platform === 'win32') {
    const escPs = (s) => String(s).replace(/"/g, '`"');
    return `$env:HOME="${escPs(home)}"; $env:USERPROFILE="${escPs(home)}"; $env:AGY_HOME="${escPs(home)}"; $env:BOT_AGY_HOME="${escPs(home)}"; & "${escPs(bin)}" login`;
  }
  const shQ = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  return `HOME=${shQ(home)} XDG_CONFIG_HOME=${shQ(path.join(home, '.config'))} AGY_HOME=${shQ(home)} BOT_AGY_HOME=${shQ(home)} ${shQ(bin)} login`;
}

/**
 * 构造 Windows 下免引号拆词 Bug 的 cmd.exe start + PowerShell -EncodedCommand 独立终端启动参数 (#50)。
 */
export function buildWindowsDetachedLoginSpawnSpec(loginCommand = '') {
  const encoded = Buffer.from(String(loginCommand || ''), 'utf16le').toString('base64');
  return {
    command: 'cmd.exe',
    args: [
      '/d',
      '/s',
      '/c',
      `"start "" powershell.exe -NoExit -NoProfile -EncodedCommand ${encoded}"`,
    ],
    options: {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      windowsVerbatimArguments: true,
    },
    encodedCommand: encoded,
  };
}

export function buildAgyCliEnv({
  botAgyHome = '',
  dataDir = '',
  boundKey = '',
  boundToken = '',
  mcpProfile = '',
  mcpAllowedCategories = '',
  baseEnv = process.env,
  injectSystemProxy = true,
} = {}) {
  const safeBase = baseEnv && typeof baseEnv === 'object' ? { ...baseEnv } : { ...process.env };
  if (dataDir && !safeBase.QQ_CAT_DATA_DIR) {
    safeBase.QQ_CAT_DATA_DIR = path.resolve(String(dataDir));
  }
  const effectiveHome = String(botAgyHome || safeBase.BOT_AGY_HOME || '').trim();
  if (effectiveHome) {
    const absHome = path.resolve(effectiveHome);
    try { fs.mkdirSync(absHome, { recursive: true }); } catch {}
    safeBase.HOME = absHome;
    safeBase.USERPROFILE = absHome;
    safeBase.XDG_CONFIG_HOME = path.join(absHome, '.config');
    safeBase.XDG_DATA_HOME = path.join(absHome, '.local', 'share');
    safeBase.AGY_HOME = absHome;
    safeBase.BOT_AGY_HOME = absHome;
  }
  if (boundKey) {
    safeBase.QQ_BRIDGE_SELF_KEY = String(boundKey);
  }
  if (boundToken) {
    safeBase.QQ_BRIDGE_AGENT_TOKEN = String(boundToken);
  }
  if (mcpProfile) {
    safeBase.QQ_MCP_PROFILE = String(mcpProfile);
  }
  if (mcpAllowedCategories) {
    safeBase.QQ_MCP_ALLOWED_CATEGORIES = String(mcpAllowedCategories);
  }
  if (injectSystemProxy !== false) {
    applySystemProxyToEnv(safeBase, { includeNodeUseEnvProxy: true });
  }
  return safeBase;
}

export function normalizeMaxConcurrentTurns(raw, fallback = 2) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  const rounded = Math.round(n);
  return rounded === 0 ? 0 : Math.min(16, Math.max(1, rounded));
}

// Perf 12: 多会话 P0~P4 优先级调度 + 等效等待时间老化补偿（Aging）防饥饿：
// P0 (owner/p0): 主人私聊 / 直接 @ 最高优；P1 (direct/interactive/p1): 普通私聊/连续对话；
// P2 (group_active/p2): 群聊主动参与；P3 (proactive/p3): 主动关怀/定时任务；P4 (background/p4): 后台整理。
// 等效排队时间 orderAt = queuedAt - headStart，普通消息等满差值后新到高优任务不会无限插队。
const SLOT_HEAD_START_MS = new Map([
  ['owner', 4000],
  ['p0', 4000],
  ['direct', 2400],
  ['p1', 1200],
  ['interactive', 0],
  ['group_active', -600],
  ['p2', -600],
  ['proactive', -2000],
  ['p3', -2000],
  ['background', -4000],
  ['p4', -4000],
]);

// Use metadata already in memory. Missing media classification or a lookup
// continuation must not promote a task to the short-text lane.
function estimateSlotCost(session, job, background) {
  if (background) return 'background';
  if (job.lookupContinuation) return 'unknown';
  if (job.wakeTiming?.content === 'image') return 'image';
  if (session.conversationId && session.lastPromptTokens >= 50000
    && !(session.lastCacheRatio >= 0.75)) return 'long';
  if (job.wakeTiming?.content === 'text' && job.promptText?.length <= 12000) return 'text';
  return 'unknown';
}

export class AgyApiClient {
  constructor({
    backendMode = 'auto',
    performance,
    recordPerformance,
    binaryPath = '',
    dataDir = '',
    botAgyHome = '',
    workspaceDir = process.cwd(),
    stateFile = '',
    defaultModel = DEFAULT_AGY_MODEL,
    defaultEffort = 'low',
    turnTimeoutMs = 600000,
    maxThinkingMs = 75_000,
    maxThinkingChars = 5500,
    contextGuard = undefined,
    externalApi = undefined,
    maxConcurrentTurns = 2,
    warmPoolEnabled = undefined,
    maxWarmProcesses = 4,
    warmIdleTtlMs = 2 * 60 * 60 * 1000,
    rateLimitCooldownMs = 45 * 1000,
    fatalAuthCooldownMs = 180 * 1000,
    log = () => {},
    resolveKey = () => '',
    resolveSessionToken = () => '',
    resolveMcpProfile = () => '',
    spawnImpl = nodeSpawn,
    execFileImpl = nodeExecFile,
    fetchImpl = proxyAwareFetch,
    homeDir = os.homedir(),
    maxLiveHistory = 500,
    modelsCacheTtlMs = 5 * 60 * 1000,
  } = {}) {
    this.perf = performanceOptions(performance);
    this.recordPerformance = recordPerformance;
    this.backendMode = AGY_BACKEND_MODES.includes(String(backendMode || '').trim())
      ? String(backendMode).trim()
      : 'auto';
    this.stateFile = stateFile ? path.resolve(String(stateFile)) : '';
    this.dataDir = String(dataDir || '').trim()
      ? path.resolve(String(dataDir).trim())
      : (this.stateFile ? path.dirname(path.dirname(this.stateFile)) : '');
    this.botAgyHome = String(botAgyHome || process.env.BOT_AGY_HOME || '').trim();
    this.binaryPath = resolveAgyBinary(binaryPath, { dataDir: this.dataDir });
    this.workspaceDir = path.resolve(String(workspaceDir || process.cwd()));
    this.defaultModel = String(defaultModel || DEFAULT_AGY_MODEL).trim();
    this.defaultEffort = normalizeEffortValue(defaultEffort, 'low');
    this.turnTimeoutMs = Number.isFinite(Number(turnTimeoutMs)) && Number(turnTimeoutMs) > 0
      ? Number(turnTimeoutMs)
      : 600000;
    this.maxThinkingMs = Number.isFinite(Number(maxThinkingMs)) && Number(maxThinkingMs) >= 0
      ? Math.round(Number(maxThinkingMs))
      : 75_000;
    this.maxThinkingChars = Number.isFinite(Number(maxThinkingChars)) && Number(maxThinkingChars) >= 0
      ? Math.round(Number(maxThinkingChars))
      : 5500;
    this.contextGuard = normalizeContextGuardConfig(contextGuard);
    this.externalApi = normalizeExternalApiConfig(externalApi);
    this._externalConvStore = new ExternalConversationStore();
    this.log = typeof log === 'function' ? log : () => {};
    this.resolveKey = typeof resolveKey === 'function' ? resolveKey : () => '';
    this.resolveSessionToken = typeof resolveSessionToken === 'function' ? resolveSessionToken : () => '';
    this.resolveMcpProfile = typeof resolveMcpProfile === 'function' ? resolveMcpProfile : () => '';
    this._spawn = spawnImpl;
    this._execFile = execFileImpl;
    this._fetch = fetchImpl;
    this._homeDir = homeDir;
    this._hasCustomSpawn = spawnImpl !== nodeSpawn;
    this._hasCustomExecFile = execFileImpl !== nodeExecFile;
    this.warmPoolEnabled = warmPoolEnabled !== undefined ? Boolean(warmPoolEnabled) : !this._hasCustomSpawn;
    this.maxWarmProcesses = Math.max(1, Math.min(12, Math.round(Number(maxWarmProcesses) || 4)));
    this.warmIdleTtlMs = Math.max(10_000, Number(warmIdleTtlMs) || 2 * 60 * 60_000);
    this.maxConcurrentTurns = normalizeMaxConcurrentTurns(maxConcurrentTurns, 2);
    this.rateLimitCooldownMs = Math.max(1000, Number(rateLimitCooldownMs) || 45_000);
    this.fatalAuthCooldownMs = Math.max(5000, Number(fatalAuthCooldownMs) || 180_000);

    this._warmPool = new Map(); // sessionId -> WarmProcEntry
    this._standbyWarmPool = new Map(); // sessionId -> Standby WarmProcEntry (Turn-16 pre-warmed)
    this._standbyClientLsCascades = new Map(); // sessionId -> { cascadeId, model, cascadeConfig, createdAt }
    this._standbyClientLsInFlight = new Map(); // sessionId -> Promise
    this._globalRunningSlots = 0;
    this._backgroundRunningSlots = 0;
    this._globalSlotWaiters = [];
    this._circuitUntil = 0;
    this._circuitReason = '';
    this._circuitKind = '';
    this._clientLsStatus = { connected: false, address: '', lsVersion: '', checkedAt: 0 };
    this._maxLiveHistory = Math.max(50, Number(maxLiveHistory) || 500);
    this._modelsCacheTtlMs = Math.max(1000, Number(modelsCacheTtlMs) || 300000);

    this._rpcSeq = 0;
    this._liveSeq = 0;
    this._liveHistory = [];
    this._liveListeners = new Set();
    this._muxConsumers = new Set();
    this._desiredFollows = new Set();

    this._workspacesById = new Map();
    this._workspacesByPath = new Map();
    this._sessions = new Map();
    this._settings = new Map();
    this._modelsCache = null;
    this._modelsFetchedAt = 0;
    this._modelsSource = 'fallback';
    this._modelsInFlight = null;

    this._loadState();
  }

  _nextRpcId() {
    this._rpcSeq += 1;
    return `agy-rpc-${this._rpcSeq}`;
  }

  _ok(value) {
    return { rpcId: this._nextRpcId(), result: { ok: true, value } };
  }

  _err(code, message) {
    return { rpcId: this._nextRpcId(), result: { ok: false, error: { code: String(code), message: String(message) } } };
  }

  _binaryExists() {
    if (!this.binaryPath) return false;
    try {
      return fs.existsSync(this.binaryPath) && fs.statSync(this.binaryPath).isFile();
    } catch {
      return false;
    }
  }

  _resolveSessionKey(sessionId) {
    if (!sessionId) return '';
    try {
      return String(this.resolveKey(sessionId) || '');
    } catch {
      return '';
    }
  }

  _resolveSessionToken(sessionId) {
    if (!sessionId) return '';
    try {
      return String(this.resolveSessionToken(sessionId) || '').trim();
    } catch {
      return '';
    }
  }

  _resolveMcpProfile(sessionId) {
    if (!sessionId) return '';
    try {
      return String(this.resolveMcpProfile(sessionId) || '').trim().toLowerCase();
    } catch {
      return '';
    }
  }

  _loadState() {
    if (!this.stateFile) return;
    const data = readJsonSafe(this.stateFile);
    if (!data || typeof data !== 'object' || !data.sessions || typeof data.sessions !== 'object') return;
    for (const [sessionId, rec] of Object.entries(data.sessions)) {
      if (!sessionId || !rec || typeof rec !== 'object') continue;
      const rawConvId = typeof rec.conversationId === 'string' && rec.conversationId ? rec.conversationId : null;
      const isEphemeralExtConv = Boolean(rawConvId && rawConvId.startsWith('ext-'));
      const convId = isEphemeralExtConv ? null : rawConvId;
      const recModel = typeof rec.model === 'string' && rec.model ? rec.model : this.defaultModel;
      const convModel = convId
        ? (typeof rec.conversationModel === 'string' && rec.conversationModel ? rec.conversationModel : recModel)
        : null;
      let restoredPromptTokens = isEphemeralExtConv
        ? 0
        : (Number.isFinite(Number(rec.lastPromptTokens)) ? Number(rec.lastPromptTokens) : 0);
      if (convId && restoredPromptTokens <= 0 && !this._hasCustomSpawn) {
        restoredPromptTokens = probeTranscriptLastPromptTokens(convId, this._homeDir);
      }
      this._sessions.set(sessionId, {
        sessionId,
        sessionKey: typeof rec.sessionKey === 'string' ? rec.sessionKey : '',
        workspaceId: String(rec.workspaceId || 'ws-default'),
        cwd: String(rec.cwd || this.workspaceDir),
        agentPreset: String(rec.agentPreset || 'qq-chat-v2'),
        conversationId: convId,
        conversationModel: convModel,
        lastBackend: typeof rec.lastBackend === 'string' ? rec.lastBackend : '',
        model: recModel,
        effort: normalizeEffortValue(rec.effort, this.defaultEffort),
        queue: [],
        running: false,
        activeTurn: null,
        currentTool: null,
        turnSeq: Number.isFinite(Number(rec.turnSeq)) ? Number(rec.turnSeq) : 0,
        convTurns: isEphemeralExtConv ? 0 : (Number.isFinite(Number(rec.convTurns)) ? Number(rec.convTurns) : 0),
        lastPromptTokens: restoredPromptTokens,
        lastTurnEndedAt: Number.isFinite(Number(rec.lastTurnEndedAt)) ? Number(rec.lastTurnEndedAt) : 0,
        rotationCount: Number.isFinite(Number(rec.rotationCount)) ? Number(rec.rotationCount) : 0,
        lastRotationReason: typeof rec.lastRotationReason === 'string' ? rec.lastRotationReason : '',
        eventSeq: Number.isFinite(Number(rec.eventSeq)) ? Number(rec.eventSeq) : 0,
        createdAt: Number(rec.createdAt) || Date.now(),
        updatedAt: Number(rec.updatedAt) || Date.now(),
      });
    }
  }

  _saveState() {
    if (!this.stateFile) return;
    const sessions = {};
    for (const [sessionId, s] of this._sessions.entries()) {
      let resolvedKey = String(s.sessionKey || '').trim();
      if (!resolvedKey && typeof this.resolveKey === 'function') {
        try { resolvedKey = String(this.resolveKey(sessionId) || '').trim(); } catch {}
      }
      sessions[sessionId] = {
        sessionKey: resolvedKey,
        conversationId: s.conversationId || null,
        conversationModel: s.conversationId ? (s.conversationModel || null) : null,
        lastBackend: s.lastBackend || '',
        model: s.model || this.defaultModel,
        effort: s.effort ?? this.defaultEffort,
        workspaceId: s.workspaceId || 'ws-default',
        cwd: s.cwd || this.workspaceDir,
        agentPreset: s.agentPreset || 'qq-chat-v2',
        turnSeq: s.turnSeq || 0,
        convTurns: s.convTurns || 0,
        lastPromptTokens: s.lastPromptTokens || 0,
        lastTurnEndedAt: s.lastTurnEndedAt || 0,
        rotationCount: s.rotationCount || 0,
        lastRotationReason: s.lastRotationReason || '',
        eventSeq: s.eventSeq || 0,
        createdAt: s.createdAt || Date.now(),
        updatedAt: s.updatedAt || Date.now(),
      };
    }
    try {
      atomicWriteJson(this.stateFile, {
        version: 1,
        updatedAt: Date.now(),
        sessions,
      });
    } catch (error) {
      this.log(`[agy-client] 保存会话映射失败: ${error?.message ?? error}`);
    }
  }

  _ensureSessionRecord(sessionId, overrides = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) throw new Error('sessionId is required');
    let session = this._sessions.get(sid);
    if (!session) {
      const now = Date.now();
      session = {
        sessionId: sid,
        workspaceId: String(overrides.workspaceId || 'ws-default'),
        cwd: String(overrides.cwd || this.workspaceDir),
        agentPreset: String(overrides.agentPreset || 'qq-chat-v2'),
        conversationId: null,
        conversationModel: null,
        model: String(overrides.model || this.defaultModel),
        effort: normalizeEffortValue(overrides.effort, this.defaultEffort),
        queue: [],
        running: false,
        activeTurn: null,
        currentTool: null,
        turnSeq: 0,
        convTurns: 0,
        lastPromptTokens: 0,
        lastTurnEndedAt: 0,
        rotationCount: 0,
        lastRotationReason: '',
        eventSeq: 0,
        createdAt: now,
        updatedAt: now,
      };
      this._sessions.set(sid, session);
      this._saveState();
    } else {
      let dirty = false;
      if (overrides.workspaceId && session.workspaceId !== overrides.workspaceId) {
        session.workspaceId = String(overrides.workspaceId);
        dirty = true;
      }
      if (overrides.cwd && session.cwd !== overrides.cwd) {
        session.cwd = String(overrides.cwd);
        dirty = true;
      }
      if (overrides.agentPreset && session.agentPreset !== overrides.agentPreset) {
        session.agentPreset = String(overrides.agentPreset);
        dirty = true;
      }
      if (dirty) {
        session.updatedAt = Date.now();
        this._saveState();
      }
    }
    return session;
  }

  // ── Base / Control ──────────────────────────────────────────────────────────

  resolveBase() {
    return `agy-cli://${this.workspaceDir}`;
  }

  rebind(_nextBase) {
    return false;
  }

  setContextGuard(nextCfg) {
    this.contextGuard = normalizeContextGuardConfig(nextCfg);
    return { ...this.contextGuard };
  }

  getContextGuard() {
    return { ...this.contextGuard };
  }

  getSessionContextStats(sessionId) {
    const s = this._sessions.get(String(sessionId || ''));
    if (!s) {
      return {
        exists: false,
        conversationId: null,
        convTurns: 0,
        lastPromptTokens: 0,
        lastTurnEndedAt: 0,
        rotationCount: 0,
        lastRotationReason: '',
        running: false,
      };
    }
    let promptTokens = Number(s.lastPromptTokens) || 0;
    if (s.conversationId && !String(s.conversationId).startsWith('ext-') && promptTokens <= 0 && !this._hasCustomSpawn) {
      promptTokens = probeTranscriptLastPromptTokens(s.conversationId, this._homeDir);
      if (promptTokens > 0) s.lastPromptTokens = promptTokens;
    }
    return {
      exists: true,
      conversationId: s.conversationId || null,
      convTurns: Number(s.convTurns) || 0,
      lastPromptTokens: promptTokens,
      lastTurnEndedAt: Number(s.lastTurnEndedAt) || 0,
      rotationCount: Number(s.rotationCount) || 0,
      lastRotationReason: s.lastRotationReason || '',
      running: Boolean(s.running),
    };
  }

  rotateSessionConversation(sessionId, reason = 'manual_compact') {
    const s = this._sessions.get(String(sessionId || ''));
    if (!s) return { rotated: false, reason: 'session_not_found' };
    if (s.running) {
      // turn/end 事件在 _runTurn.finally(session.running=false) 之前同步发出；
      // 挂起重置原因，待当前回合退出微任务后立即补执行，彻底消除无状态会话（如黑话提取）漏轮换雪球。
      s._pendingRotateReason = reason;
      return { rotated: false, queued: true, reason: 'session_busy_queued' };
    }
    s._pendingRotateReason = '';
    const oldConvId = s.conversationId || null;
    if (!oldConvId && !s.convTurns && !s.lastPromptTokens) {
      return { rotated: false, reason: 'already_clean' };
    }
    const prevTokens = Number(s.lastPromptTokens) || 0;
    const prevTurns = Number(s.convTurns) || 0;
    s.conversationId = null;
    s.conversationModel = null;
    s._standbyBootstrapPending = false;
    s._standbyCascadeConfig = null;
    s.convTurns = 0;
    s.lastCacheRatio = 0;
    s.coldInputStreak = 0;
    s.lastPromptTokens = 0;
    s.rotationCount = (Number(s.rotationCount) || 0) + 1;
    s.lastRotationReason = String(reason || 'manual_compact');
    s.updatedAt = Date.now();
    const sid = String(sessionId || '');
    this._closeWarmProcess(sid);

    let standbyPromoted = false;
    const turnModel = String(s.model || this.defaultModel).trim();
    const standby = this._standbyWarmPool.get(sid);
    if (standby) {
      const turnEffort = normalizeEffortValue(s.effort || this.defaultEffort, this.defaultEffort);
      const { configSig } = this._buildWarmConfigSig(sid, { turnModel, turnEffort });
      if (
        !standby.closed
        && !standby.busy
        && standby.child
        && standby.child.exitCode === null
        && standby.child.signalCode === null
        && standby.configSig === configSig
        && !standby.conversationId
      ) {
        this._standbyWarmPool.delete(sid);
        while (this._warmPool.size >= this.maxWarmProcesses) {
          const oldestFree = [...this._warmPool.entries()].find(([, v]) => !v.busy);
          if (!oldestFree) break;
          this._closeWarmProcess(oldestFree[0]);
        }
        this._warmPool.set(sid, standby);
        this._touchWarmIdleTimer(sid, standby);
        standbyPromoted = true;
      } else {
        this._closeStandbyWarmProcess(sid);
      }
    }

    const lsStandby = this._takeLsStandby(sid);
    if (lsStandby) {
      const freshEnough = (Date.now() - (Number(lsStandby.createdAt) || 0)) < 25 * 60_000;
      if (!standbyPromoted && lsStandby.cascadeId && freshEnough && (!lsStandby.requestedModel || lsStandby.requestedModel === turnModel)) {
        s.conversationId = lsStandby.cascadeId;
        s.conversationModel = turnModel;
        s._standbyBootstrapPending = true;
        s._standbyCascadeConfig = lsStandby.cascadeConfig || null;
        standbyPromoted = true;
      } else if (lsStandby.cascadeId && !this._hasCustomSpawn) {
        void archiveClientConversationQuietly(lsStandby.cascadeId, {
          fetchImpl: this._fetch,
          homeDir: this._homeDir,
        });
      }
    }
    this._saveState();

    if (oldConvId) {
      if (String(oldConvId).startsWith('ext-')) {
        this._externalConvStore.delete(oldConvId);
      } else if (!this._hasCustomSpawn) {
        void archiveClientConversationQuietly(oldConvId, {
          fetchImpl: this._fetch,
          homeDir: this._homeDir,
        });
      }
    }

    return {
      rotated: true,
      oldConversationId: oldConvId,
      prevTokens,
      prevTurns,
      rotationCount: s.rotationCount,
      reason: s.lastRotationReason,
      standbyPromoted,
    };
  }

  willRotateOnNextTurn(sessionId, nowMs = Date.now()) {
    const s = this._sessions.get(String(sessionId || ''));
    const sessionKey = this._resolveSessionKey(sessionId) || s?.sessionKey || String(sessionId || '');
    const cg = resolveEffectiveContextGuard(this.contextGuard, sessionKey);
    if (!cg || !cg.enabled) return { willRotate: false, reason: '' };
    if (!s || s.running || !s.conversationId) return { willRotate: false, reason: '' };

    let promptTokens = Number(s.lastPromptTokens) || 0;
    if (promptTokens <= 0 && !String(s.conversationId).startsWith('ext-') && !this._hasCustomSpawn) {
      promptTokens = probeTranscriptLastPromptTokens(s.conversationId, this._homeDir);
      if (promptTokens > 0) s.lastPromptTokens = promptTokens;
    }
    const turns = Number(s.convTurns) || 0;
    const lastEnd = Number(s.lastTurnEndedAt) || Number(s.updatedAt) || 0;
    const idleMin = lastEnd > 0 ? Math.max(0, (nowMs - lastEnd) / 60_000) : 0;
    const scopeTag = cg.isPrivateOverride ? '私聊长会话' : '上下文';

    if (cg.maxContextTokens > 0 && promptTokens >= cg.maxContextTokens) {
      return {
        willRotate: true,
        reason: `${scopeTag}达 ${(promptTokens / 1000).toFixed(1)}k ≥ 上限 ${(cg.maxContextTokens / 1000).toFixed(0)}k`,
      };
    }
    // Recent cache hit ratio is a hint only. Never postpone a hard token cap or an idle reset.
    const warmGroup = cg.warmGroupGrace && idleMin >= 0 && idleMin < 10
      && s.lastCacheRatio >= 0.75 && turns < cg.maxTurnsPerConv + 10
      && /^(?:qq:)?group:\d+$/.test(sessionKey);
    if (!warmGroup && cg.maxTurnsPerConv > 0 && turns >= cg.maxTurnsPerConv) {
      return {
        willRotate: true,
        reason: `${cg.isPrivateOverride ? '私聊长会话' : '连续对话'}达 ${turns} 轮 ≥ 上限 ${cg.maxTurnsPerConv} 轮`,
      };
    }
    if (cg.coldGroupRotation && cg.idleResetMinutes > 0 && idleMin >= 5 && idleMin < cg.idleResetMinutes
      && s.lastTurnEndedAt > 0 && s.coldInputStreak >= 2 && s.coldConversation === s.conversationId
      && promptTokens >= Math.max(50000, cg.idleMinTokens) && /^(?:qq:)?group:\d+$/.test(sessionKey)) {
      return { willRotate: true, reason: '群聊连续两轮大上下文零命中，空闲后换新' };
    }
    if (cg.idleResetMinutes > 0 && idleMin >= cg.idleResetMinutes && promptTokens >= cg.idleMinTokens) {
      return {
        willRotate: true,
        reason: `空闲 ${Math.round(idleMin)} 分钟防缓存过期全价重算 (${(promptTokens / 1000).toFixed(1)}k)`,
      };
    }
    return { willRotate: false, reason: '' };
  }

  checkAndRotateIfNeeded(sessionId, nowMs = Date.now()) {
    const verdict = this.willRotateOnNextTurn(sessionId, nowMs);
    if (!verdict.willRotate) return { rotated: false };
    return this.rotateSessionConversation(sessionId, verdict.reason);
  }

  async respond(_message, _signal) {
    return this._ok({ acknowledged: true });
  }

  async stopSessionWork(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new Error('sessionId is required');
    }
    const session = this._sessions.get(sessionId);
    if (!session) return { removed: 0, stopped: false };

    // Invalidate the preparation ticket before a late completion can repopulate
    // a cancelled or recreated session. A started standby is already archived.
    this._standbyClientLsInFlight.delete(sessionId);
    const removed = session.queue.length;
    session.queue.length = 0;

    let stopped = removed > 0;
    const active = session.activeTurn;
    if (active && !active.finished) {
      active.aborted = true;
      stopped = true;
      if (typeof active.cancelSlotWait === 'function') {
        active.cancelSlotWait();
      }
      this._closeWarmProcess(sessionId, { forceKill: true });
      this._closeStandbyWarmProcess(sessionId, { forceKill: true });
      this._killProcess(active.child);
      if (typeof active.cancelClientLs === 'function') {
        void active.cancelClientLs().catch(() => {});
      }
      if (active.donePromise) {
        try {
          await Promise.race([
            active.donePromise,
            new Promise((resolve) => setTimeout(resolve, 3500)),
          ]);
        } catch {
          // ignore
        }
      }
    } else {
      this._closeWarmProcess(sessionId);
      this._closeStandbyWarmProcess(sessionId);
    }
    session.updatedAt = Date.now();
    return { removed, stopped };
  }

  _killProcess(child) {
    if (!child || child.killed) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    const timer = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      } catch {
        // ignore
      }
    }, 1500);
    timer.unref?.();
  }

  // ── Model Discovery & Switching ─────────────────────────────────────────────

  async fetchAvailableModels({ force = false } = {}) {
    const now = Date.now();
    if (!force && Array.isArray(this._modelsCache) && this._modelsCache.length > 0 && (now - this._modelsFetchedAt) < this._modelsCacheTtlMs) {
      return {
        models: this._modelsCache.map((m) => ({ ...m })),
        source: this._modelsSource,
      };
    }

    if (!force && this._modelsInFlight) {
      return this._modelsInFlight;
    }

    const run = (async () => {
      if (isExternalChatBackendMode(this.backendMode)) {
        const extModels = await probeExternalChatModels(this.externalApi, this.backendMode, {
          fetchImpl: this._fetch,
        });
        this._modelsSource = extModels.source;
        this._modelsProbed = Boolean(extModels.probed);
        this._modelsCache = extModels.models.map((m) => ({ ...m }));
        this._modelsFetchedAt = Date.now();
        return {
          models: this._modelsCache.map((m) => ({ ...m })),
          source: extModels.source,
          probed: Boolean(extModels.probed),
        };
      }
      // 在 auto / client-ls 模式下只要桌面客户端在线（且非单测注入的 mock CLI），优先从客户端 LS 实时探测该账号真实开放的模型列表
      if (!this._hasCustomSpawn && !this._hasCustomExecFile && this.backendMode !== 'agy-cli') {
        const ls = await this.refreshClientLsStatus({ force });
        if (ls.connected) {
          let probedList = [];
          try {
            const rawModels = await probeClientLsAvailableModels({ force, fetchImpl: this._fetch, homeDir: this._homeDir });
            probedList = rawModels
              .map((item) => {
                const id = typeof item === 'string' ? item : item.id;
                const name = (typeof item === 'object' && item?.name) ? item.name : formatClientModelDisplayName(id);
                return { id, name, group: classifyAgyModelGroup(id, name) };
              })
              .filter((m) => !/^gpt(?:-|_|$)|\bgpt-oss\b/i.test(String(m?.id || '').trim()));
          } catch {}
          if (probedList.length > 0) {
            this._modelsSource = 'client-ls';
            this._modelsProbed = true;
            this._modelsCache = probedList;
            this._modelsFetchedAt = Date.now();
            return {
              models: this._modelsCache.map((m) => ({ ...m })),
              source: 'client-ls',
              probed: true,
            };
          }
          if (this.backendMode === 'client-ls' || !this._binaryExists()) {
            this._modelsSource = 'client-ls';
            this._modelsProbed = false;
            this._modelsCache = FALLBACK_AGY_MODELS.map((m) => ({ ...m }));
            this._modelsFetchedAt = Date.now();
            return {
              models: this._modelsCache.map((m) => ({ ...m })),
              source: 'client-ls',
              probed: false,
            };
          }
        } else if (this.backendMode === 'client-ls' || !this._binaryExists()) {
          this._modelsSource = 'fallback';
          this._modelsProbed = false;
          this._modelsCache = FALLBACK_AGY_MODELS.map((m) => ({ ...m }));
          this._modelsFetchedAt = Date.now();
          return {
            models: this._modelsCache.map((m) => ({ ...m })),
            source: 'fallback',
            probed: false,
          };
        }
      }
      try {
        const stdout = await new Promise((resolve, reject) => {
          this._execFile(
            this.binaryPath,
            ['models'],
            {
              cwd: this.workspaceDir,
              timeout: 15000,
              maxBuffer: 2 * 1024 * 1024,
              windowsHide: true,
              encoding: 'utf8',
              env: buildAgyCliEnv({ botAgyHome: this.botAgyHome, dataDir: this.dataDir }),
            },
            (err, out) => {
              if (err) return reject(err);
              resolve(String(out ?? ''));
            }
          );
        });
        const parsed = parseAgyModelsOutput(stdout);
        if (parsed.length > 0) {
          this._modelsCache = parsed;
          this._modelsFetchedAt = Date.now();
          this._modelsSource = 'agy-cli';
          this._modelsProbed = true;
          return {
            models: parsed.map((m) => ({ ...m })),
            source: 'agy-cli',
            probed: true,
          };
        }
        throw new Error('agy models returned no parseable models');
      } catch (error) {
        this.log(`[agy-client] 拉取 agy models 失败，使用内置清单: ${error?.message ?? error}`);
        this._modelsSource = 'fallback';
        if (!this._modelsCache || force) {
          this._modelsCache = FALLBACK_AGY_MODELS.map((m) => ({ ...m }));
          this._modelsFetchedAt = Date.now();
        }
        return {
          models: this._modelsCache.map((m) => ({ ...m })),
          source: 'fallback',
        };
      }
    })();

    this._modelsInFlight = run;
    try {
      return await run;
    } finally {
      if (this._modelsInFlight === run) this._modelsInFlight = null;
    }
  }

  setDefaultModel({ model, effort, skipSessionIds = null } = {}) {
    const modelChanged = typeof model === 'string' && model.trim().length > 0;
    if (modelChanged) {
      this.defaultModel = model.trim();
    }
    if (effort !== undefined) {
      this.defaultEffort = normalizeEffortValue(effort, this.defaultEffort);
    }
    const skipSet = skipSessionIds instanceof Set
      ? skipSessionIds
      : new Set(Array.isArray(skipSessionIds) ? skipSessionIds : []);
    const now = Date.now();
    this.resetCircuitBreaker();
    for (const sid of [...this._warmPool.keys()]) {
      if (skipSet.has(sid)) continue;
      const entry = this._warmPool.get(sid);
      if (entry && !entry.busy) this._closeWarmProcess(sid);
    }
    for (const sid of [...this._standbyWarmPool.keys()]) {
      if (skipSet.has(sid)) continue;
      this._closeStandbyWarmProcess(sid);
    }
    let rotatedCount = 0;
    for (const session of this._sessions.values()) {
      if (skipSet.has(session.sessionId)) continue;
      const prevBoundModel = session.conversationModel || session.model || '';
      session.model = this.defaultModel;
      session.effort = this.defaultEffort;
      session.updatedAt = now;
      if (
        modelChanged
        && session.conversationId
        && prevBoundModel
        && prevBoundModel !== this.defaultModel
        && (session.lastBackend === 'client-ls' || !this._hasCustomSpawn)
      ) {
        const rot = this.rotateSessionConversation(session.sessionId, `切换模型 ${prevBoundModel} -> ${this.defaultModel}`);
        if (rot?.rotated || rot?.queued) rotatedCount += 1;
      }
    }
    this._saveState();
    this._emitLive({
      type: 'model_changed',
      sessionId: '',
      key: '',
      model: this.defaultModel,
      effort: this.defaultEffort,
      rotatedCount,
    });
    return { model: this.defaultModel, effort: this.defaultEffort, rotatedCount };
  }

  // ── Live Viewer API ─────────────────────────────────────────────────────────

  subscribeLive(fn) {
    if (typeof fn !== 'function') return () => {};
    this._liveListeners.add(fn);
    return () => {
      this._liveListeners.delete(fn);
    };
  }

  getLiveHistory({ key = '', limit = 150 } = {}) {
    const filterKey = String(key || '').trim();
    const maxItems = Math.max(1, Math.min(this._maxLiveHistory, Number(limit) || 150));
    const list = filterKey
      ? this._liveHistory.filter((item) => item.key === filterKey || item.type === 'model_changed')
      : this._liveHistory;
    return list.slice(-maxItems);
  }

  setBackendMode(mode) {
    const m = String(mode || '').trim();
    if (AGY_BACKEND_MODES.includes(m) && m !== this.backendMode) {
      this.backendMode = m;
      this._modelsCache = null;
      this._modelsFetchedAt = 0;
      this._reviewBackendSlots();
    }
    return this.backendMode;
  }

  setExternalApiConfig(patch = {}, { replace = false } = {}) {
    this.externalApi = replace
      ? normalizeExternalApiConfig(patch)
      : normalizeExternalApiConfig(patch, this.externalApi);
    this._modelsCache = null;
    this._modelsFetchedAt = 0;
    this._reviewBackendSlots();
    return this.getExternalApiConfig({ maskSecret: true });
  }

  getExternalApiConfig({ maskSecret = true } = {}) {
    return maskSecret ? maskExternalApiConfig(this.externalApi) : { ...this.externalApi };
  }

  getFallbackExternalBackend() {
    return resolveConfiguredFallbackProvider(this.externalApi);
  }

  setBotAgyHome(nextHome = '') {
    const normalized = String(nextHome || '').trim() ? path.resolve(String(nextHome).trim()) : '';
    if (this.botAgyHome === normalized) return this.botAgyHome;
    this.botAgyHome = normalized;
    this._modelsCache = null;
    this._modelsFetchedAt = 0;
    for (const [sid, entry] of [...this._warmPool.entries()]) {
      if (!entry?.busy) {
        this._closeWarmProcess(sid);
      }
    }
    for (const sid of [...this._standbyWarmPool.keys()]) {
      this._closeStandbyWarmProcess(sid);
    }
    return this.botAgyHome;
  }

  async refreshClientLsStatus({ force = false } = {}) {
    let ep;
    try {
      ep = await discoverClientLanguageServer({
        force,
        fetchImpl: this._fetch,
        homeDir: this._homeDir,
      });
    } catch {
      ep = null;
    }
    // 在异步探测结束后比较，多个调用共享一次发现时只处理一次状态切换。
    const wasConnected = Boolean(this._clientLsStatus?.connected);
    this._clientLsStatus = ep
      ? { connected: true, address: ep.address, lsVersion: ep.lsVersion || '', checkedAt: Date.now() }
      : { connected: false, address: '', lsVersion: '', checkedAt: Date.now() };
    if (this.backendMode === 'auto' && wasConnected !== this._clientLsStatus.connected) {
      this._reviewBackendSlots();
    }
    return this._clientLsStatus;
  }

  _canBypassCircuitViaExternal(cbStatus = this.getCircuitStatus()) {
    if (isExternalChatBackendMode(this.backendMode)) return true;
    return Boolean(cbStatus?.open && cbStatus.kind === 'rate_limit' && this.getFallbackExternalBackend());
  }

  _reviewBackendSlots() {
    // 后端切换会改变前台上限和后台保留名额。仅复查已排队任务，不抢占运行中的回合。
    if (!this._globalSlotWaiters?.length) return;
    if (this._circuitUntil > Date.now() && !this._canBypassCircuitViaExternal()) return;
    this._drainEligibleSlotWaiters();
  }

  async _selectTurnBackend() {
    if (this.backendMode === 'openai-compat') return 'openai-compat';
    if (this.backendMode === 'gemini-api') return 'gemini-api';
    const cb = this.getCircuitStatus();
    const quotaFallback = this.getFallbackExternalBackend();
    if (cb.open && cb.kind === 'rate_limit' && quotaFallback) {
      return quotaFallback;
    }
    if (this.backendMode === 'client-ls') return 'client-ls';
    if (this.backendMode === 'agy-cli') return 'agy-cli';
    // 测试注入了自定义 spawnMock 时保持走 CLI 路径，避免离线单测误连本机真实客户端
    if (this._hasCustomSpawn) return 'agy-cli';

    // auto 模式：优先探测本机正在运行的 Antigravity 客户端内置引擎（免装 CLI 开箱即用）；
    // 若客户端未打开且本机安装了 agy CLI，则无缝回退到 agy CLI。
    const ls = await this.refreshClientLsStatus({ force: false });
    if (ls.connected) return 'client-ls';
    if (this._binaryExists()) return 'agy-cli';
    const retryLs = await this.refreshClientLsStatus({ force: true });
    if (retryLs.connected) return 'client-ls';
    return 'client-ls';
  }

  // 调度热路径只查内存，不探测端口或 CLI；auto 在实际投递时仍可能回退，不能提前认定。
  isIdleFixedBackendSession(sessionId) {
    if (isExternalChatBackendMode(this.backendMode)) {
      if (!isExternalProviderConfigured(this.externalApi, this.backendMode)) return false;
      const extSession = this._sessions.get(sessionId);
      return Boolean(extSession && extSession.lastBackend === this.backendMode && !extSession.running && !extSession.queue.length);
    }
    if ((this.backendMode !== 'client-ls' && this.backendMode !== 'agy-cli')
      || (this.backendMode === 'client-ls' && (this._hasCustomSpawn || !this._clientLsStatus?.connected))
      || this._circuitUntil > Date.now()) return false;
    const session = this._sessions.get(sessionId);
    return Boolean(session && session.lastBackend === this.backendMode && !session.running && !session.queue.length);
  }

  getLiveStatus() {
    let activeTurns = 0;
    const sessions = [];
    for (const s of this._sessions.values()) {
      if (s.running) activeTurns += 1;
      sessions.push({
        sessionId: s.sessionId,
        key: this._resolveSessionKey(s.sessionId),
        conversationId: s.conversationId || null,
        lastBackend: s.lastBackend || null,
        model: s.model || this.defaultModel,
        effort: s.effort ?? this.defaultEffort,
        running: Boolean(s.running),
        queued: s.queue.length,
        currentTool: s.currentTool || null,
        updatedAt: s.updatedAt,
      });
    }
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    const cliOk = this._binaryExists();
    const lsOk = Boolean(this._clientLsStatus?.connected);
    const cbStatus = this.getCircuitStatus();
    const extMasked = maskExternalApiConfig(this.externalApi);
    const quotaFallbackBackend = (!isExternalChatBackendMode(this.backendMode) && cbStatus.open && cbStatus.kind === 'rate_limit')
      ? this.getFallbackExternalBackend()
      : '';
    let resolvedBackend;
    if (isExternalChatBackendMode(this.backendMode)) {
      resolvedBackend = this.backendMode;
    } else if (quotaFallbackBackend) {
      resolvedBackend = quotaFallbackBackend;
    } else if (this._hasCustomSpawn) {
      resolvedBackend = 'agy-cli';
    } else {
      resolvedBackend = this.backendMode === 'client-ls'
        ? 'client-ls'
        : (this.backendMode === 'agy-cli' ? 'agy-cli' : (lsOk || !cliOk ? 'client-ls' : 'agy-cli'));
    }
    const effectiveDefaultModel = resolvedBackend === 'openai-compat'
      ? (this.externalApi.openaiModel || this.defaultModel)
      : (resolvedBackend === 'gemini-api'
          ? (this.externalApi.geminiModel || this.defaultModel)
          : this.defaultModel);
    return {
      backend: resolvedBackend,
      backendMode: this.backendMode,
      clientLsConnected: lsOk,
      clientLsAddress: this._clientLsStatus?.address || '',
      clientLsVersion: this._clientLsStatus?.lsVersion || '',
      binaryPath: this.binaryPath,
      binaryExists: cliOk,
      botAgyHome: this.botAgyHome || '',
      botAgyHomeIsolated: Boolean(this.botAgyHome),
      workspaceDir: this.workspaceDir,
      defaultModel: effectiveDefaultModel,
      agyDefaultModel: this.defaultModel,
      defaultEffort: this.defaultEffort,
      modelsSource: this._modelsSource,
      externalApi: extMasked,
      quotaFallbackActive: Boolean(quotaFallbackBackend),
      quotaFallbackBackend: quotaFallbackBackend || '',
      activeTurns,
      backgroundRunningSlots: this._backgroundRunningSlots,
      slotPressure: {
        foregroundCap: this._effectiveTotalSlotCap(),
        backgroundCap: this._maxBackgroundSlots(),
        waiting: this._globalSlotWaiters.filter(w => !w.settled && !w.isBackground).length,
        waitingBackground: this._globalSlotWaiters.filter(w => !w.settled && w.isBackground).length,
      },
      warmPoolSize: this._warmPool.size,
      maxConcurrentTurns: this.maxConcurrentTurns,
      circuitBreaker: cbStatus,
      sessions,
    };
  }

  // ── 跨会话全局并发信号量 + 429/403 上游熔断器 + stream-json 常驻热进程池 ─────────

  getCircuitStatus(nowMs = Date.now()) {
    const remainingMs = Math.max(0, this._circuitUntil - nowMs);
    if (remainingMs <= 0) {
      return { open: false, remainingMs: 0, kind: '', reason: '' };
    }
    return {
      open: true,
      remainingMs,
      kind: this._circuitKind || 'rate_limit',
      reason: this._circuitReason || '上游限流保护冷却中',
    };
  }

  resetCircuitBreaker() {
    this._circuitUntil = 0;
    this._circuitReason = '';
    this._circuitKind = '';
  }

  _tripCircuitIfMatched(errText) {
    const cls = classifyUpstreamError(errText);
    if (!cls.isRateLimit && !cls.isFatalAuth) return false;
    const dur = cls.isFatalAuth ? this.fatalAuthCooldownMs : this.rateLimitCooldownMs;
    this._circuitUntil = Math.max(this._circuitUntil, Date.now() + dur);
    if (this._adaptiveSlotsEnabled()) {
      // Keep the normal cap for one extra minute after upstream cooldown.
      this._burstPausedUntil = this._circuitUntil + 60_000;
      this._scheduleSlotReview();
    }
    this._circuitKind = cls.isFatalAuth ? 'fatal_auth' : 'rate_limit';
    this._circuitReason = String(errText || '').slice(0, 180);
    this.log(
      `[circuit-breaker] 🛡️ 触发 Antigravity 上游熔断保护 (${this._circuitKind}, 冷却 ${Math.round(dur / 1000)}s): ${this._circuitReason}`,
    );
    return true;
  }

  _tripQuotaFallbackCircuit(errText) {
    const dur = this.rateLimitCooldownMs;
    this._circuitUntil = Math.max(this._circuitUntil, Date.now() + dur);
    if (this._adaptiveSlotsEnabled()) {
      this._burstPausedUntil = this._circuitUntil + 60_000;
      this._scheduleSlotReview();
    }
    this._circuitKind = 'rate_limit';
    this._circuitReason = String(errText || '').slice(0, 180);
    this.log(
      `[circuit-breaker] ⚡ Antigravity 配额耗尽/429 冷却 ${Math.round(dur / 1000)}s，期间自动由备用外部 API 接管: ${this._circuitReason}`,
    );
  }

  _canSeamlessFallbackToExternal(errText, {
    emittedToolCallsCount = 0,
    emittedAnyAssistantText = false,
    aborted = false,
  } = {}) {
    if (aborted || emittedToolCallsCount > 0 || emittedAnyAssistantText) return '';
    if (isExternalChatBackendMode(this.backendMode)) return '';
    if (!isQuotaExhaustedError(errText)) return '';
    return this.getFallbackExternalBackend();
  }

  _adaptiveSlotsEnabled() {
    return this.perf?.adaptiveConcurrency === true && this.maxConcurrentTurns >= 2 && !this._hasCustomSpawn
      && (this.backendMode === 'client-ls' || (this.backendMode === 'auto' && this._clientLsStatus?.connected));
  }

  _scheduleSlotReview() {
    clearTimeout(this._slotReviewTimer);
    const now = Date.now();
    const next = Math.min(...[this._reserveUntil, this._burstPausedUntil].filter(t => t > now));
    if (!Number.isFinite(next)) return;
    this._slotReviewTimer = setTimeout(() => {
      this._drainEligibleSlotWaiters();
      this._scheduleSlotReview();
    }, next - now);
    this._slotReviewTimer.unref?.();
  }

  _maxBackgroundSlots() {
    if (this.maxConcurrentTurns <= 0) return 0;
    if (this.maxConcurrentTurns === 1) return 1;
    const reserve = this._adaptiveSlotsEnabled() && this._reserveUntil > Date.now()
      && this._globalRunningSlots > this._backgroundRunningSlots ? 2 : 1;
    return this.maxConcurrentTurns - reserve;
  }

  _effectiveTotalSlotCap(isBackground = false) {
    if (this.maxConcurrentTurns <= 0) return 0;
    const isLiveClientLs = !this._hasCustomSpawn
      && (this.backendMode === 'client-ls' || (this.backendMode === 'auto' && Boolean(this._clientLsStatus?.connected)));
    if (!isBackground && isLiveClientLs && this.maxConcurrentTurns >= 2) {
      if (this._adaptiveSlotsEnabled() && this._burstPausedUntil > Date.now()) return this.maxConcurrentTurns;
      return Math.min(16, this.maxConcurrentTurns + 1);
    }
    return this.maxConcurrentTurns;
  }

  _canGrantSlot(isBackground = false) {
    if (this.maxConcurrentTurns <= 0) return true;
    const totalCap = this._effectiveTotalSlotCap(isBackground);
    if (this._globalRunningSlots >= totalCap) return false;
    if (isBackground && this.maxConcurrentTurns >= 2 && this._backgroundRunningSlots >= this._maxBackgroundSlots()) {
      return false;
    }
    return true;
  }

  _pickNextEligibleWaiter() {
    // 清理已失效条目，并严格优先放行前台实时互动（!isBackground），再考虑后台静默任务
    for (let i = this._globalSlotWaiters.length - 1; i >= 0; i -= 1) {
      if (!this._globalSlotWaiters[i] || this._globalSlotWaiters[i].settled) {
        this._globalSlotWaiters.splice(i, 1);
      }
    }
    // 先按优先级和入队时间选出前两名，再判断是否可做一次同级让行。
    let best = -1;
    let second = -1;
    let background = -1;
    for (let i = 0; i < this._globalSlotWaiters.length; i += 1) {
      const w = this._globalSlotWaiters[i];
      if (w.isBackground) {
        if (background < 0) background = i;
      } else if (best < 0 || w.orderAt < this._globalSlotWaiters[best].orderAt) {
        second = best;
        best = i;
      } else if (second < 0 || w.orderAt < this._globalSlotWaiters[second].orderAt) {
        second = i;
      }
    }
    if (best < 0) best = background;
    if (best < 0 || !this._canGrantSlot(this._globalSlotWaiters[best].isBackground)) return null;
    // Only swap adjacent foreground candidates. No slot is reserved or
    // preempted. Each expensive job may yield once during its first 750 ms.
    const first = this._globalSlotWaiters[best];
    const next = this._globalSlotWaiters[second];
    if (next?.cost === 'text' && (first.cost === 'image' || first.cost === 'long')
      && first.priority === next.priority && !first.yielded && Date.now() - first.queuedAt < 750
      && this.perf?.costAwareScheduling && this._adaptiveSlotsEnabled()) {
      first.yielded = true;
      loadMonitor.promote();
      best = second;
    }
    return this._globalSlotWaiters.splice(best, 1)[0];
  }

  _acquireGlobalSlot(onCancelHook, { isBackground = false, priority = 'interactive', cost = 'unknown' } = {}) {
    const bg = Boolean(isBackground);
    if (!this._globalSlotWaiters.length && this._canGrantSlot(bg)) {
      this._globalRunningSlots += 1;
      if (bg) this._backgroundRunningSlots += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const queuedAt = Date.now();
      const waiter = {
        settled: false,
        isBackground: bg, priority, cost,
        queuedAt,
        orderAt: queuedAt - (SLOT_HEAD_START_MS.get(priority) ?? 0),
        grant: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          resolve(true);
        },
        cancel: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = this._globalSlotWaiters.indexOf(waiter);
          if (idx >= 0) this._globalSlotWaiters.splice(idx, 1);
          resolve(false);
        },
      };
      this._globalSlotWaiters.push(waiter);
      if (typeof onCancelHook === 'function') onCancelHook(waiter.cancel);
      if (this._canGrantSlot(bg)) this._drainEligibleSlotWaiters();
    });
  }

  _releaseGlobalSlot({ isBackground = false } = {}) {
    const bg = Boolean(isBackground);
    this._globalRunningSlots = Math.max(0, this._globalRunningSlots - 1);
    if (bg) {
      this._backgroundRunningSlots = Math.max(0, this._backgroundRunningSlots - 1);
    }
    this._drainEligibleSlotWaiters();
  }

  _drainEligibleSlotWaiters() {
    while (this._globalSlotWaiters.length > 0) {
      const next = this._pickNextEligibleWaiter();
      if (!next) break;
      this._globalRunningSlots += 1;
      if (next.isBackground) this._backgroundRunningSlots += 1;
      // Reserve one more place for follow-up traffic after a real foreground
      // wait. Never preempt active jobs or indefinitely extend a reservation.
      const now = Date.now();
      if (!next.isBackground && this._adaptiveSlotsEnabled()
        && now - next.queuedAt >= 150 && !(this._reserveUntil + 2000 > now)) {
        this._reserveUntil = now + 2000;
        this._scheduleSlotReview();
      }
      next.grant();
    }
  }

  /**
   * 运行时热更新全局并发上限（0=无限制，1~16=限量），放宽时立即按优先级唤醒排队中的会话。
   */
  setMaxConcurrentTurns(nextVal) {
    const clamped = normalizeMaxConcurrentTurns(nextVal, 2);
    this.maxConcurrentTurns = clamped;
    this._drainEligibleSlotWaiters();
    return this.maxConcurrentTurns;
  }

  _disposeWarmEntry(entry, { forceKill = false } = {}) {
    if (!entry) return;
    entry.closed = true;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    const child = entry.child;
    if (!child) return;
    try { child.stdin?.end(); } catch {}
    if (forceKill) {
      this._killProcess(child);
      return;
    }
    const grace = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        this._killProcess(child);
      }
    }, 1500);
    grace.unref?.();
  }

  _closeWarmProcess(sessionId, { forceKill = false } = {}) {
    const sid = String(sessionId || '');
    const entry = this._warmPool.get(sid);
    if (!entry) return;
    this._warmPool.delete(sid);
    this._disposeWarmEntry(entry, { forceKill });
  }

  _takeLsStandby(sid) {
    const entry = this._standbyClientLsCascades.get(sid);
    if (entry) {
      clearTimeout(entry.idleTimer);
      this._standbyClientLsCascades.delete(sid);
    }
    return entry;
  }

  _storeLsStandby(sid, created) {
    const entry = { ...created };
    const ttl = Math.min(this.warmIdleTtlMs, 25 * 60_000);
    entry.idleTimer = setTimeout(() => {
      if (this._standbyClientLsCascades.get(sid) === entry) this._closeLsStandby(sid);
    }, ttl);
    entry.idleTimer.unref?.();
    this._standbyClientLsCascades.set(sid, entry);
  }

  _closeLsStandby(sid) {
    const lsStandby = this._takeLsStandby(sid);
    if (lsStandby) {
      if (lsStandby.cascadeId && !this._hasCustomSpawn) {
        void archiveClientConversationQuietly(lsStandby.cascadeId, {
          fetchImpl: this._fetch,
          homeDir: this._homeDir,
        });
      }
    }
  }

  _closeStandbyWarmProcess(sessionId, { forceKill = false } = {}) {
    const sid = String(sessionId || '');
    this._closeLsStandby(sid);
    const entry = this._standbyWarmPool.get(sid);
    if (!entry) return;
    this._standbyWarmPool.delete(sid);
    this._disposeWarmEntry(entry, { forceKill });
  }

  closeAllWarmProcesses() {
    this._lsEnvWarm = null;
    this._standbyClientLsInFlight.clear();
    for (const sid of [...this._warmPool.keys()]) {
      this._closeWarmProcess(sid, { forceKill: true });
    }
    for (const sid of [...this._standbyWarmPool.keys(), ...this._standbyClientLsCascades.keys()]) {
      this._closeStandbyWarmProcess(sid, { forceKill: true });
    }
  }

  _touchWarmIdleTimer(sessionId, entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (!entry.busy && this._warmPool.get(sessionId) === entry) {
        this.log(`[warm-pool] 💤 会话 ${this._resolveSessionKey(sessionId) || sessionId} 常驻 CLI 空闲满 ${Math.round(this.warmIdleTtlMs / 60000)}m，自动回收进程释放内存`);
        this._closeWarmProcess(sessionId);
      }
    }, this.warmIdleTtlMs);
    entry.idleTimer.unref?.();
  }

  _touchStandbyIdleTimer(sessionId, entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    const standbyTtl = Math.min(this.warmIdleTtlMs, 30 * 60_000);
    entry.idleTimer = setTimeout(() => {
      if (!entry.busy && this._standbyWarmPool.get(sessionId) === entry) {
        this._closeStandbyWarmProcess(sessionId);
      }
    }, standbyTtl);
    entry.idleTimer.unref?.();
  }

  _buildWarmConfigSig(sessionId, { turnModel, turnEffort }) {
    const boundKey = this._resolveSessionKey(sessionId);
    const boundToken = this._resolveSessionToken(sessionId);
    const mcpProfile = this._resolveMcpProfile(sessionId);
    const tokSig = boundToken ? createHash('sha256').update(boundToken).digest('hex').slice(0, 12) : '';
    const homeSig = this.botAgyHome ? createHash('sha256').update(path.resolve(this.botAgyHome)).digest('hex').slice(0, 10) : 'shared';
    const configSig = `${turnModel}|${turnEffort || ''}|${boundKey || ''}|${tokSig}|${homeSig}|${mcpProfile || ''}`;
    return { boundKey, boundToken, mcpProfile, configSig };
  }

  _spawnWarmEntry(sessionId, { turnModel, turnEffort, usedConversationId, boundKey, boundToken, mcpProfile, configSig }) {
    const cliArgs = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--model', turnModel,
    ];
    if (!MODEL_HAS_EFFORT_SUFFIX_RE.test(turnModel) && turnEffort && AGY_ACCEPTED_EFFORT_OPTIONS.includes(turnEffort)) {
      cliArgs.push('--effort', turnEffort);
    }
    if (usedConversationId) {
      cliArgs.push('--conversation', usedConversationId);
    }
    cliArgs.push('--dangerously-skip-permissions', '--disable-slash-commands');

    const child = this._spawn(this.binaryPath, cliArgs, {
      cwd: this.workspaceDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildAgyCliEnv({ botAgyHome: this.botAgyHome, dataDir: this.dataDir, boundKey, boundToken, mcpProfile }),
    });

    const entry = {
      sessionId,
      child,
      configSig,
      conversationId: usedConversationId || '',
      busy: false,
      closed: false,
      idleTimer: null,
      stdoutBuf: '',
      stderrRing: [],
      lineListener: null,
      closeListener: null,
      prevCumUsage: { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 },
      prevCumDuration: 0,
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      entry.stdoutBuf += chunk;
      let idx;
      while ((idx = entry.stdoutBuf.indexOf('\n')) !== -1) {
        const line = entry.stdoutBuf.slice(0, idx);
        entry.stdoutBuf = entry.stdoutBuf.slice(idx + 1);
        if (typeof entry.lineListener === 'function') {
          entry.lineListener(line);
        }
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      const s = String(chunk || '').trim();
      if (s) {
        entry.stderrRing.push(s.slice(0, 1024));
        if (entry.stderrRing.length > 20) entry.stderrRing.shift();
      }
    });

    child.stdin?.on('error', () => {});
    child.on('error', (err) => {
      entry.closed = true;
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      if (this._warmPool.get(sessionId) === entry) {
        this._warmPool.delete(sessionId);
      }
      if (this._standbyWarmPool.get(sessionId) === entry) {
        this._standbyWarmPool.delete(sessionId);
      }
      if (typeof entry.closeListener === 'function') entry.closeListener(-1, err);
    });
    child.on('close', (code) => {
      entry.closed = true;
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      if (this._warmPool.get(sessionId) === entry) {
        this._warmPool.delete(sessionId);
      }
      if (this._standbyWarmPool.get(sessionId) === entry) {
        this._standbyWarmPool.delete(sessionId);
      }
      if (typeof entry.closeListener === 'function') entry.closeListener(typeof code === 'number' ? code : -1, null);
    });

    return entry;
  }

  /**
   * 在入站消息进入防抖合并窗口（220ms~2000ms）瞬间抢跑预热：
   * - 若会话尚无 conversationId（新群首轮、/reset 后首轮、重启后首轮）
   * - 或当前会话即将触发上下文轮换（如空闲 55 分钟过期、达到轮数/Token 上限）
   * 立即后台并发预建 Standby Cascade（或预探测 LS 端口/MCP），把冷启动隐藏在用户防抖等待期内。
   */
  _prewarmLsEnvironment() {
    // One client environment is shared by all its sessions. Only cache success.
    const prior = this._lsEnvWarm;
    if (prior && (prior.pending || prior.until > Date.now())) return prior.promise;
    const ticket = { pending: true, until: 0 };
    ticket.promise = prewarmClientLsSessionEnv({ fetchImpl: this._fetch, homeDir: this._homeDir, log: this.log })
      .catch(() => ({ ok: false }))
      .then(result => {
        ticket.pending = false;
        if (result?.ok && result.mcpReady) ticket.until = Date.now() + 3000;
        return result;
      });
    this._lsEnvWarm = ticket;
    return ticket.promise;
  }

  prewarmSessionForUpcomingTurn(sessionId, { nowMs = Date.now(), reason = 'debounce_prewarm' } = {}) {
    if (isExternalChatBackendMode(this.backendMode)) {
      return { prewarmed: false, reason: 'external_api_stateless' };
    }
    const sid = String(sessionId || '');
    if (!sid) return { prewarmed: false, reason: 'missing_session_id' };
    const s = this._sessions.get(sid);
    if (!s) return { prewarmed: false, reason: 'session_not_found' };
    if (s.running) return { prewarmed: false, reason: 'session_running' };
    const needsFreshCascade = !s.conversationId || this.willRotateOnNextTurn(sid, nowMs).willRotate;
    if (needsFreshCascade) {
      const res = this.prepareStandbySession(sid, { reason, allowFreshSession: true });
      return {
        prewarmed: Boolean(res?.prepared),
        kind: 'standby_cascade',
        ...res,
      };
    }
    if (!this._hasCustomSpawn && this.backendMode !== 'agy-cli') {
      const envPromise = this._prewarmLsEnvironment();
      return { prewarmed: true, kind: 'ls_env_only', envPromise, reason };
    }
    return { prewarmed: false, reason: 'already_bound_conv' };
  }

  /**
   * 在第 16 轮预洗记忆阶段（或防抖预热阶段）提前孵化干净的备用热会话（usedConversationId=''），
   * 使 rotateSessionConversation 或首轮 _runTurnViaClientLs 可直接原子晋升接管，消除冷启动毛刺。
   */
  prepareStandbySession(sessionId, { reason = 'prewash', allowFreshSession = false } = {}) {
    if (isExternalChatBackendMode(this.backendMode)) {
      return { prepared: false, reason: 'external_api_stateless' };
    }
    const sid = String(sessionId || '');
    if (!sid) return { prepared: false, reason: 'missing_session_id' };
    const s = this._sessions.get(sid);
    if (!s) return { prepared: false, reason: 'session_not_found' };
    if (!s.conversationId && !s.convTurns && !allowFreshSession) {
      return { prepared: false, reason: 'already_fresh' };
    }
    const autoLs = this.backendMode === 'auto' && !this._hasCustomSpawn && this._clientLsStatus?.connected;
    if (autoLs && this._standbyWarmPool.has(sid)) this._closeStandbyWarmProcess(sid);
    if (this.warmPoolEnabled && this.backendMode !== 'client-ls' && !autoLs) {
      const turnModel = String(s.model || this.defaultModel).trim();
      const turnEffort = normalizeEffortValue(s.effort || this.defaultEffort, this.defaultEffort);
      const { boundKey, boundToken, mcpProfile, configSig } = this._buildWarmConfigSig(sid, { turnModel, turnEffort });
      const existing = this._standbyWarmPool.get(sid);
      if (
        existing
        && !existing.closed
        && !existing.busy
        && existing.child
        && existing.child.exitCode === null
        && existing.child.signalCode === null
        && existing.configSig === configSig
        && !existing.conversationId
      ) {
        this._touchStandbyIdleTimer(sid, existing);
        return { prepared: true, reused: true, mode: 'warm-cli', reason };
      }
      if (existing) {
        this._closeStandbyWarmProcess(sid);
      }
      const maxStandby = Math.max(2, Math.ceil(this.maxWarmProcesses / 2));
      while (this._standbyWarmPool.size >= maxStandby) {
        const oldestSid = this._standbyWarmPool.keys().next().value;
        if (!oldestSid) break;
        this._closeStandbyWarmProcess(oldestSid);
      }
      const entry = this._spawnWarmEntry(sid, {
        turnModel,
        turnEffort,
        usedConversationId: '',
        boundKey,
        boundToken,
        mcpProfile,
        configSig,
      });
      this._standbyWarmPool.set(sid, entry);
      this._touchStandbyIdleTimer(sid, entry);
      this.log(`[warm-pool] 🔥 会话 ${boundKey || sid} 已预热备用新会话进程 (${reason})`);
      return { prepared: true, reused: false, mode: 'warm-cli', reason };
    }
    if (!this._hasCustomSpawn && this.backendMode !== 'agy-cli') {
      const turnModel = String(s.model || this.defaultModel).trim();
      const existingLs = this._standbyClientLsCascades.get(sid);
      if (
        existingLs
        && existingLs.cascadeId
        && existingLs.requestedModel === turnModel
        && (Date.now() - (Number(existingLs.createdAt) || 0)) < 25 * 60_000
      ) {
        // Move recently used entries to the back without extending absolute expiry.
        this._standbyClientLsCascades.delete(sid);
        this._standbyClientLsCascades.set(sid, existingLs);
        return {
          prepared: true,
          reused: true,
          mode: 'client-ls-standby',
          cascadeId: existingLs.cascadeId,
          reason,
        };
      }
      if (existingLs) this._closeLsStandby(sid);
      let inFlight = this._standbyClientLsInFlight.get(sid);
      if (!inFlight) {
        const stateDir = this.stateFile ? path.dirname(this.stateFile) : '';
        const sessionKey = this._resolveSessionKey(sid);
        inFlight = (async () => {
          try {
            await this._prewarmLsEnvironment();
            if (this._standbyClientLsInFlight.get(sid) !== inFlight || this._sessions.get(sid) !== s) {
              return { ok: false, reason: 'superseded', cascadeId: '' };
            }
            const created = await createStandbyClientLsCascade({
              stateDir,
              sessionKey,
              model: turnModel,
              fetchImpl: this._fetch,
              homeDir: this._homeDir,
              log: this.log,
            });
            if (this._standbyClientLsInFlight.get(sid) !== inFlight || this._sessions.get(sid) !== s) {
              return { ok: false, reason: 'superseded', cascadeId: '' };
            }
            if (created?.ok && created.cascadeId) {
              const maxLsStandby = Math.max(4, this.maxWarmProcesses * 2);
              while (this._standbyClientLsCascades.size >= maxLsStandby) {
                const oldestSid = this._standbyClientLsCascades.keys().next().value;
                if (!oldestSid) break;
                this._closeLsStandby(oldestSid);
              }
              this._storeLsStandby(sid, created);
              this.log(`[client-ls] 🔥 会话 ${sessionKey || sid} 已预建备用空会话 cascadeId=${created.cascadeId} (${reason})`);
            }
            return created;
          } catch {
            return { ok: false, cascadeId: '' };
          } finally {
            if (this._standbyClientLsInFlight.get(sid) === inFlight) {
              this._standbyClientLsInFlight.delete(sid);
            }
          }
        })();
        this._standbyClientLsInFlight.set(sid, inFlight);
      }
      return {
        prepared: true,
        reused: false,
        mode: 'client-ls-standby',
        standbyPromise: inFlight,
        reason,
      };
    }
    return { prepared: false, reason: 'warm_pool_disabled' };
  }

  _getOrSpawnWarmProcess(sessionId, { turnModel, turnEffort, usedConversationId }) {
    const { boundKey, boundToken, mcpProfile, configSig } = this._buildWarmConfigSig(sessionId, { turnModel, turnEffort });
    const existing = this._warmPool.get(sessionId);
    if (
      existing
      && !existing.closed
      && !existing.busy
      && existing.child
      && existing.child.exitCode === null
      && existing.child.signalCode === null
      && existing.configSig === configSig
      && (existing.conversationId || '') === (usedConversationId || '')
    ) {
      // Refresh LRU order
      this._warmPool.delete(sessionId);
      this._warmPool.set(sessionId, existing);
      return existing;
    }
    if (existing) {
      this._closeWarmProcess(sessionId);
    }

    // 若请求的是新会话（!usedConversationId）且已有匹配 standby 进程，直接晋升复用
    if (!usedConversationId) {
      const standby = this._standbyWarmPool.get(sessionId);
      if (
        standby
        && !standby.closed
        && !standby.busy
        && standby.child
        && standby.child.exitCode === null
        && standby.child.signalCode === null
        && standby.configSig === configSig
        && !standby.conversationId
      ) {
        this._standbyWarmPool.delete(sessionId);
        while (this._warmPool.size >= this.maxWarmProcesses) {
          const oldestFree = [...this._warmPool.entries()].find(([, v]) => !v.busy);
          if (!oldestFree) break;
          this._closeWarmProcess(oldestFree[0]);
        }
        this._warmPool.set(sessionId, standby);
        this._touchWarmIdleTimer(sessionId, standby);
        return standby;
      }
      if (standby) {
        this._closeStandbyWarmProcess(sessionId);
      }
    }

    // Evict oldest idle warm process if pool is full
    while (this._warmPool.size >= this.maxWarmProcesses) {
      const oldestFree = [...this._warmPool.entries()].find(([, v]) => !v.busy);
      if (!oldestFree) break;
      this._closeWarmProcess(oldestFree[0]);
    }

    const entry = this._spawnWarmEntry(sessionId, {
      turnModel,
      turnEffort,
      usedConversationId,
      boundKey,
      boundToken,
      mcpProfile,
      configSig,
    });
    this._warmPool.set(sessionId, entry);
    this._touchWarmIdleTimer(sessionId, entry);
    return entry;
  }

  _emitLive(fields) {
    this._liveSeq += 1;
    const sessionId = String(fields.sessionId || '');
    const key = fields.key !== undefined ? String(fields.key) : this._resolveSessionKey(sessionId);
    const entry = {
      seq: this._liveSeq,
      ts: Date.now(),
      ...fields,
      sessionId,
      key,
    };
    this._liveHistory.push(entry);
    if (this._liveHistory.length > this._maxLiveHistory) {
      this._liveHistory.splice(0, this._liveHistory.length - this._maxLiveHistory);
    }
    for (const fn of this._liveListeners) {
      try {
        fn(entry);
      } catch {
        // ignore listener errors
      }
    }
    return entry;
  }

  emitLive(fields) {
    if (!fields || typeof fields !== 'object') return null;
    const sessionId = String(fields.sessionId || '');
    const session = sessionId ? this._sessions.get(sessionId) : null;
    const resolvedTurnId = fields.turnId
      || session?.activeTurn?.turnId
      || session?.lastTurnId
      || undefined;
    return this._emitLive({
      ...fields,
      ...(resolvedTurnId ? { turnId: String(resolvedTurnId) } : {}),
    });
  }

  // ── DSH-Compatible RPC Facades ──────────────────────────────────────────────

  async callUnary(method, payload = {}, _signal) {
    const endpoint = String(method || '').replace(/\./g, '/');

    if (endpoint === 'session/modelCatalog' || endpoint === 'session/models') {
      const { models } = await this.fetchAvailableModels();
      const efforts = AGY_ACCEPTED_EFFORT_OPTIONS.map((id) => ({
        id,
        name: EFFORT_LABELS[id]?.name || id,
        description: EFFORT_LABELS[id]?.description || '',
      }));
      const catId = this.backendMode === 'openai-compat'
        ? 'openai-compat'
        : (this.backendMode === 'gemini-api' ? 'gemini-api' : 'antigravity');
      const catName = this.backendMode === 'openai-compat'
        ? 'OpenAI 兼容 API'
        : (this.backendMode === 'gemini-api' ? 'Google Gemini API' : 'Antigravity CLI (Ultra)');
      return this._ok({
        groups: [
          {
            id: catId,
            name: catName,
            models: models.map((m) => ({
              id: m.id,
              name: m.name,
              group: m.group,
              reasoning: {
                defaultEffort: AGY_ACCEPTED_EFFORT_OPTIONS.includes(this.defaultEffort) ? this.defaultEffort : 'medium',
                efforts,
              },
            })),
          },
        ],
      });
    }

    if (endpoint === 'session/projections') {
      const sid = String(payload?.sessionId || '');
      const session = this._sessions.get(sid);
      if (!session) return this._ok(null);
      return this._ok({
        asOfSeq: session.eventSeq || 0,
        values: {
          inbox: {
            'next-turn': session.queue.map((q) => ({ id: q.requestId })),
            'next-step': [],
          },
          modelSelection: {
            lastUsed: {
              provider: 'antigravity',
              model: session.model || this.defaultModel,
              reasoningEffort: session.effort,
            },
          },
        },
      });
    }

    if (endpoint === 'session/cancel') {
      const sid = String(payload?.sessionId || '');
      if (!sid) return this._err('session/invalid', 'sessionId is required');
      const res = await this.stopSessionWork(sid);
      return this._ok({ cancelled: true, ...res });
    }

    if (endpoint === 'session/list') return this.sessions.list(payload);
    if (endpoint === 'session/create') return this.sessions.create(payload);
    if (endpoint === 'session/selectModel') return this.sessions.selectModel(payload);
    if (endpoint === 'session/prompt') return this.sessions.prompt(payload);
    if (endpoint === 'workspace/create') return this.workspace.create(payload);
    if (endpoint === 'workspace/rename') return this.workspace.rename(payload);
    if (endpoint === 'workspace/archiveSession') return this.workspace.archiveSession(payload);
    if (endpoint === 'agentPresets/list') return this.agentPresets.list(payload);
    if (endpoint === 'settings/describe') return this.settings.describe(payload);
    if (endpoint === 'settings/update') return this.settings.update(payload);

    return this._err('method/not-found', `unsupported agy-client method: ${method}`);
  }

  agentPresets = {
    list: async () => this._ok({
      presets: [
        { id: 'qq-chat-v2', name: 'QQ 二代仿真猫猫 (AGY)', isDefault: false },
        { id: 'qq-chat', name: 'QQ 聊天猫猫 (AGY)', isDefault: false },
        { id: 'standard', name: '标准模式 (AGY)', isDefault: true },
      ],
    }),
  };

  settings = {
    describe: async () => {
      const namespaces = [
        {
          ns: 'agent-presets',
          user: { default: 'standard' },
          value: { default: 'standard' },
        },
      ];
      for (const [ns, data] of this._settings.entries()) {
        if (ns === 'agent-presets') continue;
        namespaces.push({
          ns,
          user: { ...data },
          value: { ...data },
        });
      }
      return this._ok({ namespaces });
    },
    update: async (payload = {}) => {
      const ns = String(payload?.ns || '').trim();
      if (!ns) return this._err('settings/invalid', 'ns is required');
      const patch = payload?.patch && typeof payload.patch === 'object' ? payload.patch : {};
      const prev = this._settings.get(ns) || {};
      const next = { ...prev, ...patch };
      this._settings.set(ns, next);
      return this._ok({ ns, value: next });
    },
  };

  workspace = {
    create: async (payload = {}) => {
      const rawPath = String(payload?.path || this.workspaceDir);
      const normPath = path.resolve(rawPath);
      const existing = this._workspacesByPath.get(normPath);
      if (existing) {
        return this._ok({ created: false, workspace: { ...existing } });
      }
      const ws = {
        workspaceId: `agy-ws-${this._workspacesById.size + 1}`,
        path: normPath,
        title: String(payload?.title || 'QQ 聊天'),
      };
      this._workspacesById.set(ws.workspaceId, ws);
      this._workspacesByPath.set(normPath, ws);
      return this._ok({ created: true, workspace: { ...ws } });
    },
    rename: async (payload = {}) => {
      const workspaceId = String(payload?.workspaceId || '');
      const title = String(payload?.title || '');
      const ws = this._workspacesById.get(workspaceId);
      if (ws) ws.title = title;
      return this._ok({ workspace: ws ? { ...ws } : { workspaceId, title } });
    },
    archiveSession: async (payload = {}) => {
      const sessionId = String(payload?.sessionId || '');
      if (!sessionId) return this._err('session/invalid', 'sessionId is required');
      await this.stopSessionWork(sessionId);
      const prev = this._sessions.get(sessionId);
      if (prev?.conversationId) {
        if (String(prev.conversationId).startsWith('ext-')) {
          this._externalConvStore.delete(prev.conversationId);
        } else if (!this._hasCustomSpawn) {
          void archiveClientConversationQuietly(prev.conversationId, {
            fetchImpl: this._fetch,
            homeDir: this._homeDir,
          });
        }
      }
      this._desiredFollows.delete(sessionId);
      this._sessions.delete(sessionId);
      this._saveState();
      return this._ok({ archived: true, sessionId });
    },
  };

  sessions = {
    list: async () => {
      const items = [];
      for (const s of this._sessions.values()) {
        items.push({
          sessionId: s.sessionId,
          workspaceId: s.workspaceId,
          cwd: s.cwd || this.workspaceDir,
          agentPreset: s.agentPreset,
          origin: 'root',
          conversationId: s.conversationId || null,
          model: s.model || this.defaultModel,
          effort: s.effort ?? this.defaultEffort,
        });
      }
      return this._ok({ items });
    },
    create: async (payload = {}) => {
      const workspaceId = String(payload?.workspaceId || 'ws-default');
      const ws = this._workspacesById.get(workspaceId);
      const sessionId = String(payload?.sessionId || `agy-session-${randomUUID()}`);
      const session = this._ensureSessionRecord(sessionId, {
        workspaceId,
        cwd: ws?.path || this.workspaceDir,
        agentPreset: payload?.agentPreset || 'qq-chat-v2',
      });
      return this._ok({
        sessionId: session.sessionId,
        session: {
          sessionId: session.sessionId,
          workspaceId: session.workspaceId,
          agentPreset: session.agentPreset,
        },
      });
    },
    selectModel: async (payload = {}) => {
      const sessionId = String(payload?.sessionId || '');
      if (!sessionId) return this._err('session/invalid', 'sessionId is required');
      const session = this._ensureSessionRecord(sessionId);
      const provider = String(payload?.provider || 'antigravity');
      const hasExplicitModel = typeof payload?.model === 'string' && payload.model.trim().length > 0;
      const nextModel = hasExplicitModel
        ? payload.model.trim()
        : (session.model || this.defaultModel);
      const nextEffort = payload?.reasoningEffort !== undefined
        ? normalizeEffortValue(payload.reasoningEffort, 'none')
        : (session.effort ?? this.defaultEffort);
      const prevModel = session.model || '';
      const prevEffort = session.effort || '';
      const prevBoundModel = session.conversationModel || prevModel;

      session.model = nextModel;
      session.effort = nextEffort;
      session.updatedAt = Date.now();
      if (prevModel !== nextModel || prevEffort !== nextEffort) {
        const warmEntry = this._warmPool.get(sessionId);
        if (warmEntry && !warmEntry.busy) this._closeWarmProcess(sessionId);
        if (this._standbyWarmPool.has(sessionId)) this._closeStandbyWarmProcess(sessionId);
      }
      if (
        hasExplicitModel
        && session.conversationId
        && prevBoundModel
        && prevBoundModel !== nextModel
        && (session.lastBackend === 'client-ls' || !this._hasCustomSpawn)
      ) {
        this.rotateSessionConversation(sessionId, `切换模型 ${prevBoundModel} -> ${nextModel}`);
      }
      this._saveState();

      this._emitSessionEvent(sessionId, 'model/selection', {
        provider,
        model: nextModel,
        reasoningEffort: nextEffort === 'none' ? undefined : nextEffort,
      });

      return this._ok({
        sessionId,
        selected: {
          provider,
          model: nextModel,
          reasoningEffort: nextEffort === 'none' ? null : nextEffort,
        },
      });
    },
    prompt: async (payload = {}) => {
      const sessionId = String(payload?.sessionId || '');
      if (!sessionId) return this._err('session/invalid', 'sessionId is required');
      const promptText = promptContentToText(payload?.content ?? payload?.text ?? '');
      if (!promptText) return this._err('session/empty-prompt', 'prompt content is empty');
      const promptPreview = typeof payload?.promptPreview === 'string' ? payload.promptPreview.trim() : '';
      const requestId = typeof payload?.requestId === 'string' && payload.requestId
        ? payload.requestId
        : randomUUID();
      const lookupContinuation = payload.lookupContinuation === true && SLOT_HEAD_START_MS.has(payload.priority);
      const isBg = payload?.priority === 'background' || (Boolean(payload?.silent) && !lookupContinuation);
      const session = this._ensureSessionRecord(sessionId);
      session.queue.push({
        requestId,
        promptText,
        promptPreview,
        silent: Boolean(payload?.silent), lookupContinuation,
        priority: isBg ? 'background' : (SLOT_HEAD_START_MS.has(payload.priority) ? payload.priority : 'interactive'),
        enqueuedAt: Date.now(),
        wakeTiming: payload.wakeTiming,
        guidedWake: payload.guidedWake === true,
      });
      session.updatedAt = Date.now();
      this._drainSessionQueue(sessionId);
      return this._ok({
        accepted: true,
        requestId,
        sessionId,
      });
    },
  };

  // ── Event Multiplexer ───────────────────────────────────────────────────────

  events = {
    follow: (sessionId) => {
      if (!sessionId) return;
      this._desiredFollows.add(String(sessionId));
    },
    forget: (sessionId) => {
      if (!sessionId) return;
      this._desiredFollows.delete(String(sessionId));
    },
    mux: (_payload, signal, onOpen) => this._openMuxStream(signal, onOpen),
    host: (_payload, signal, onOpen) => this._openMuxStream(signal, onOpen),
  };

  _openMuxStream(signal, onOpen) {
    const gen = this._muxGenerator(signal, onOpen);
    return {
      [Symbol.asyncIterator]: () => gen,
      follow: (sessionId) => this.events.follow(sessionId),
      forget: (sessionId) => this.events.forget(sessionId),
    };
  }

  async *_muxGenerator(signal, onOpen) {
    const inbox = [];
    let wake = null;
    let ended = false;
    const consumer = {
      push: (envelope) => {
        if (ended) return;
        inbox.push(envelope);
        if (wake) {
          const fn = wake;
          wake = null;
          fn();
        }
      },
      end: () => {
        if (ended) return;
        ended = true;
        if (wake) {
          const fn = wake;
          wake = null;
          fn();
        }
      },
    };
    this._muxConsumers.add(consumer);
    const onAbort = () => consumer.end();
    if (signal) {
      if (signal.aborted) {
        this._muxConsumers.delete(consumer);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      onOpen?.();
      while (!ended) {
        while (inbox.length > 0) {
          yield inbox.shift();
        }
        if (ended) break;
        await new Promise((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      ended = true;
      this._muxConsumers.delete(consumer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  _emitSessionEvent(sessionId, type, data) {
    const session = this._sessions.get(sessionId);
    const seq = session ? (session.eventSeq = (session.eventSeq || 0) + 1) : ++this._rpcSeq;
    const envelope = {
      rpcId: `agy-ev-${sessionId}-${seq}`,
      payload: {
        type: 'session/event',
        sessionId,
        event: {
          seq,
          time: Date.now(),
          type,
          data,
        },
      },
    };
    if (this._desiredFollows.size === 0 || this._desiredFollows.has(sessionId)) {
      for (const consumer of this._muxConsumers) {
        consumer.push(envelope);
      }
    }
    return envelope;
  }

  // ── Turn Queue & Subprocess Runner ──────────────────────────────────────────

  _drainSessionQueue(sessionId) {
    const session = this._sessions.get(sessionId);
    if (!session || session.running || session.queue.length === 0) return;
    const job = session.queue.shift();
    session.running = true;
    session.currentTool = null;
    session.updatedAt = Date.now();

    const donePromise = this._runTurn(session, job)
      .catch((error) => {
        this.log(`[agy-client] 会话 ${sessionId} 回合执行异常: ${error?.message ?? error}`);
      })
      .finally(() => {
        session.running = false;
        session.activeTurn = null;
        session.currentTool = null;
        session.updatedAt = Date.now();
        if (session._pendingRotateReason) {
          const pendingReason = session._pendingRotateReason;
          session._pendingRotateReason = '';
          try { this.rotateSessionConversation(sessionId, pendingReason); } catch {}
        }
        if (this._sessions.has(sessionId) && session.queue.length > 0) {
          queueMicrotask(() => this._drainSessionQueue(sessionId));
        }
      });

    if (session.activeTurn) {
      session.activeTurn.donePromise = donePromise;
    }
  }

  async _runTurn(session, job, isRetryWithoutConversation = false) {
    if (this.perf?.metrics && (!job.silent || job.lookupContinuation) && !job.clock) {
      const wake = job.wakeTiming;
      job.clock = {
        scheduledAt: wake?.scheduledAt, wakeAt: wake?.wakeAt,
        sessionStartAt: wake?.sessionStartAt, sessionReadyAt: wake?.sessionReadyAt,
        inputsStartedAt: wake?.inputsStartedAt, inputsReadyAt: wake?.inputsReadyAt,
        vectorHits: wake?.vectorHits, vectorReads: wake?.vectorReads,
        promptReadyAt: wake?.promptReadyAt, recallMs: wake?.recallMs,
        imageMs: wake?.imageMs, recallDeadline: wake?.recallDeadline,
        imageDeadline: wake?.imageDeadline, embedCacheHit: wake?.embedCacheHit,
        embedJoined: wake?.embedJoined, embedSkipped: wake?.embedSkipped,
        prewarmReused: wake?.prewarmReused,
        receivedAt: wake?.receivedAt, enqueuedAt: wake?.originalEnqueuedAt ?? job.enqueuedAt,
        lookupAt: wake?.lookupAt, lookupDoneAt: wake?.lookupDoneAt,
        continuationAt: job.lookupContinuation ? job.enqueuedAt : undefined, retryWaitMs: wake?.retryWaitMs,
        retryCount: wake?.retryCount || 0, content: wake?.content, chat: wake?.chat,
      };
    }
    // 1. 熔断器前置快速拦截（防止遇到 429 / 403 时多群并发重试撞击风控墙；若已配置 429 外部备用后端则无感放行）
    const cb = this.getCircuitStatus();
    if (cb.open && !this._canBypassCircuitViaExternal(cb)) {
      const waitSec = Math.max(1, Math.ceil(cb.remainingMs / 1000));
      const turnNum = (session.turnSeq = (session.turnSeq || 0) + 1);
      const cbTurnId = `t-cb-${turnNum}`;
      session.lastTurnId = cbTurnId;
      const msg = `Antigravity 熔断保护冷却中（剩余 ${waitSec}s）：${cb.reason}`;
      this._emitSessionEvent(session.sessionId, 'turn/start', { turn: turnNum, turnId: cbTurnId, [TURN_CLOCK]: job.clock });
      this._emitLive({
        type: 'turn_error',
        sessionId: session.sessionId,
        turnId: cbTurnId,
        model: session.model || this.defaultModel,
        effort: session.effort ?? this.defaultEffort,
        status: 'CIRCUIT_OPEN',
        durationSeconds: 0,
        error: msg,
      });
      this._emitSessionEvent(session.sessionId, 'turn/end', {
        turn: turnNum,
        turnId: cbTurnId,
        reason: { kind: 'error', message: msg, error: { message: msg } },
      });
      return;
    }

    // 2. 跨群全局并发信号量控制（仅首次进入时申请槽位，递归重试沿用当前已持有的槽位防死锁）
    if (!isRetryWithoutConversation) {
      const isBackground = job?.priority === 'background' || (Boolean(job?.silent) && !job.lookupContinuation);
      let cancelWaitFn = null;
      const waitTurnStub = {
        aborted: false, finished: false,
        cancelSlotWait() {
          this.aborted = true;
          cancelWaitFn?.();
        },
      };
      session.activeTurn = waitTurnStub;
      // A fresh LS session can already be under construction during debounce.
      // Keep its place in the session FIFO, but only compete for execution
      // capacity once it is ready. Backend selection and promotion stay below.
      const usingLs = this.backendMode === 'client-ls'
        || (this.backendMode === 'auto' && this._clientLsStatus?.connected);
      const standby = usingLs && !this._hasCustomSpawn && !session.conversationId
        && !this._standbyClientLsCascades?.has(session.sessionId)
        && this._standbyClientLsInFlight?.get(session.sessionId);
      if (standby) {
        if (job.clock) job.clock.standbyWaitAt = Date.now();
        const cancelled = new Promise(resolve => { cancelWaitFn = resolve; });
        // On failed preparation the ordinary cold-start path still runs.
        await Promise.race([standby, cancelled]).catch(() => {});
        cancelWaitFn = null;
        if (waitTurnStub.aborted) {
          waitTurnStub.finished = true;
          if (job.clock) this.recordPerformance?.(job.clock, 'cancelled');
          return;
        }
      }
      if (job.clock) {
        job.clock.slotRequestedAt = Date.now();
        job.clock.dequeuedAt = job.clock.standbyWaitAt ?? job.clock.slotRequestedAt;
      }
      const cost = estimateSlotCost(session, job, isBackground);
      const trial = this.perf?.trialSessions;
      const inTrial = !trial || trial.includes(this._resolveSessionKey?.(session.sessionId) || session.sessionKey);
      const requestedAt = Date.now();
      const granted = await this._acquireGlobalSlot((cancelFn) => { cancelWaitFn = cancelFn; }, {
        isBackground, priority: job.priority, cost: inTrial ? cost : 'unknown',
      });
      if (!granted) {
        waitTurnStub.finished = true;
        if (job.clock) this.recordPerformance?.(job.clock, 'cancelled');
        return;
      }
      if (cost !== 'unknown') loadMonitor.sample(cost + 'SlotWaitMs', Date.now() - requestedAt);
      const heavy = job.wakeTiming?.content === 'image';
      loadMonitor.change('slots', 1);
      if (heavy) loadMonitor.change('heavy', 1);
      try {
        if (job.clock) Object.assign(job.clock, { slotAt: Date.now(), active: this._globalRunningSlots });
        if (waitTurnStub.aborted) {
          if (job.clock) this.recordPerformance?.(job.clock, 'cancelled');
          waitTurnStub.finished = true;
          return;
        }
        return await this._runTurnWithSlot(session, job, false);
      } finally {
        loadMonitor.change('slots', -1);
        if (heavy) loadMonitor.change('heavy', -1);
        this._releaseGlobalSlot({ isBackground });
        if (job.clock) {
          job.clock.releasedAt = Date.now();
          job.clock.refreshStats?.();
        }
      }
    }
    return this._runTurnWithSlot(session, job, true);
  }

  async _runTurnWithSlot(session, job, isRetryWithoutConversation = false) {
    if (!isRetryWithoutConversation) {
      const autoRot = this.checkAndRotateIfNeeded(session.sessionId);
      if (autoRot.rotated) {
        this.log(`[context-guard] 🧹 会话 ${this._resolveSessionKey(session.sessionId) || session.sessionId} 自动换新归档旧上下文 (${autoRot.reason})`);
      }
    }
    if (job.clock) {
      job.clock.selectAt ??= Date.now();
      if (isRetryWithoutConversation) job.clock.retryCount++;
    }
    const chosenBackend = await this._selectTurnBackend();
    if (job.clock) {
      job.clock.selectedAt ??= Date.now();
      job.clock.backend = chosenBackend;
    }
    if (session.activeTurn?.aborted) {
      if (job.clock) this.recordPerformance?.(job.clock, 'cancelled');
      session.activeTurn.finished = true;
      return;
    }
    if (session.lastBackend && session.lastBackend !== chosenBackend && session.conversationId) {
      this.log(`[agy-client] 会话 ${session.sessionId} 推理引擎从 ${session.lastBackend} 切换至 ${chosenBackend}，已重置会话绑定`);
      if (String(session.conversationId).startsWith('ext-')) {
        this._externalConvStore.delete(session.conversationId);
      }
      session.conversationId = null;
      session.conversationModel = null;
      this._closeWarmProcess(session.sessionId);
      this._saveState();
    }
    session.lastBackend = chosenBackend;

    if (isExternalChatBackendMode(chosenBackend)) {
      const isQuotaFallback = !isExternalChatBackendMode(this.backendMode);
      return this._runTurnViaExternalApi(session, job, chosenBackend, { isQuotaFallback });
    }
    if (chosenBackend === 'client-ls') {
      return this._runTurnViaClientLs(session, job);
    }

    const sessionId = session.sessionId;
    const turnNumber = isRetryWithoutConversation ? session.turnSeq : (session.turnSeq = (session.turnSeq || 0) + 1);
    const turnId = `t-${sessionId}-${turnNumber}-${Date.now().toString(36)}`;
    let turnModel = session.model || this.defaultModel;
    if (
      !this._modelsCache
      && !this._hasCustomSpawn
      && !this._hasCustomExecFile
      && (/^gemini-3\.8-flash/i.test(turnModel) || /^gemini-4-argon-(?:low|medium|high)$/i.test(turnModel))
    ) {
      try { await this.fetchAvailableModels({ force: false }); } catch {}
    }
    if (session.activeTurn?.aborted) {
      session.activeTurn.finished = true;
      return;
    }
    if (Array.isArray(this._modelsCache) && this._modelsCache.length > 0 && this._modelsProbed) {
      const compatModel = pickBestAvailableAgyModel(turnModel, this._modelsCache);
      if (compatModel && compatModel !== turnModel) {
        this.log(`[agy-client] 模型 "${turnModel}" 不在当前账号可用列表中，自动适配为 "${compatModel}"`);
        turnModel = compatModel;
        session.model = compatModel;
      }
    }
    const turnEffort = session.effort ?? this.defaultEffort;
    const startedAt = Date.now();
    const hadExistingConv = Boolean(session.conversationId);
    startInputSample(job, session, turnModel, startedAt);
    const promptPreview = summarizePromptForLivePreview(job.promptText, job.promptPreview);
    const usedConversationId = session.conversationId || null;
    if (job.clock) job.clock.fresh = !usedConversationId;

    const MAX_CLI_PROMPT_CHARS = 24000;
    const promptForCli = job.promptText.length > MAX_CLI_PROMPT_CHARS
      ? `${job.promptText.slice(0, MAX_CLI_PROMPT_CHARS)}\n\n[提示：上下文过长已截断，未读消息请调用 qq_get_unread_messages 读取]`
      : job.promptText;

    const cliArgs = [
      '--output-format', 'stream-json',
      '--model', turnModel,
    ];
    // 模型 ID 已携带强度后缀（如 -low/-medium/-high/-xhigh/-max）时不重复传 --effort，避免 agy.exe 冲突报错
    if (!MODEL_HAS_EFFORT_SUFFIX_RE.test(turnModel) && turnEffort && AGY_ACCEPTED_EFFORT_OPTIONS.includes(turnEffort)) {
      cliArgs.push('--effort', turnEffort);
    }
    if (usedConversationId) {
      cliArgs.push('--conversation', usedConversationId);
    }
    cliArgs.push(
      '--dangerously-skip-permissions',
      '--disable-slash-commands',
    );
    if (Number.isFinite(this.turnTimeoutMs) && this.turnTimeoutMs > 0) {
      const secs = Math.max(10, Math.ceil(this.turnTimeoutMs / 1000));
      cliArgs.push('--print-timeout', `${secs}s`);
    }
    // agy.exe 的 --print/-p 必须显式绑定值且不消费 stdin，使用 --print=<text> 传递多行提示词
    cliArgs.push(`--print=${promptForCli}`);

    const turnState = {
      turnNumber,
      turnId,
      child: null,
      aborted: false,
      finished: false,
      donePromise: session.activeTurn?.donePromise || null,
    };
    session.activeTurn = turnState;
    session.lastTurnId = turnId;

    if (!isRetryWithoutConversation) {
      this._emitSessionEvent(sessionId, 'model/selection', {
        provider: 'antigravity',
        model: turnModel,
        reasoningEffort: turnEffort === 'none' ? undefined : turnEffort,
      });
      this._emitSessionEvent(sessionId, 'turn/start', {
        turn: turnNumber, turnId,
        ...(job.clock ? { [TURN_CLOCK]: job.clock } : {}),
        priority: job.priority, guidedWake: job.guidedWake === true,
        ...(job.wakeTiming ? { wakeTiming: { ...job.wakeTiming, enqueuedAt: job.enqueuedAt } } : {}),
      });
      this._emitLive({
        type: 'turn_start',
        sessionId,
        turnId,
        model: turnModel,
        effort: turnEffort,
        conversationId: usedConversationId,
        promptPreview,
      });
    }

    const stepTextByIndex = new Map();
    const emittedAssistantSteps = new Set();
    const emittedToolCalls = new Map(); // stepIndex -> { callId, toolName }
    const emittedToolResults = new Set();
    let emittedAnyAssistantText = false;
    let emittedAnyUsage = false;
    let lastCliPromptTokens = 0;
    let finalResult = null;
    let stderrText = '';
    let spawnError = null;
    let timedOut = false;
    let thinkingGuardReason = '';
    let cliThinkingStartAt = 0;
    let cliThinkingChars = 0;
    let cliThinkingTimer = null;

    const resetCliThinkingGuard = () => {
      cliThinkingStartAt = 0;
      cliThinkingChars = 0;
      if (cliThinkingTimer) {
        clearTimeout(cliThinkingTimer);
        cliThinkingTimer = null;
      }
    };

    const tripCliThinkingGuard = () => {
      if (thinkingGuardReason) return;
      const elapsedSec = cliThinkingStartAt ? Number(((Date.now() - cliThinkingStartAt) / 1000).toFixed(1)) : 0;
      thinkingGuardReason = `单步思考超过防卡死上限（${cliThinkingChars} 字 / ${elapsedSec}s），已自动中止思考避免卡死`;
      if (cliThinkingTimer) {
        clearTimeout(cliThinkingTimer);
        cliThinkingTimer = null;
      }
      this.log(`[agy-client] 🛡️ ${thinkingGuardReason}`);
      turnState.abortThinkingGuard?.(thinkingGuardReason);
    };

    const maybeUpdateConversationId = (convId) => {
      if (typeof convId === 'string' && convId.trim()) {
        const cleanId = convId.trim();
        let dirty = false;
        if (session.conversationId !== cleanId) {
          session.conversationId = cleanId;
          dirty = true;
        }
        if (session.conversationModel !== turnModel) {
          session.conversationModel = turnModel;
          dirty = true;
        }
        if (dirty) {
          session.updatedAt = Date.now();
          this._saveState();
        }
      }
    };

    const emitToolCallForStep = (stepIndex, rawToolName, toolInfo) => {
      if (emittedToolCalls.has(stepIndex)) return emittedToolCalls.get(stepIndex);
      const normalizedToolName = normalizeAgyToolName(rawToolName, toolInfo);
      const callId = `${turnId}-s${stepIndex}`;
      const rawArgs = extractToolArgs(rawToolName, toolInfo);
      const record = { callId, toolName: normalizedToolName };
      emittedToolCalls.set(stepIndex, record);
      session.currentTool = normalizedToolName;
      session.updatedAt = Date.now();

      this._emitSessionEvent(sessionId, 'tool/call', {
        turn: turnNumber,
        step: stepIndex,
        callId,
        name: normalizedToolName,
        arguments: rawArgs,
      });
      this._emitLive({
        type: 'tool_call',
        sessionId,
        turnId,
        model: turnModel,
        toolName: normalizedToolName,
        args: sanitizeForLive(rawArgs),
      });
      return record;
    };

    const handleNdjsonLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.event === 'init') {
        const convId = msg.conversation_id || msg.init?.conversation_id || null;
        maybeUpdateConversationId(convId);
        const initModel = msg.init?.model || turnModel;
        if (job.clock) job.clock.model = initModel;
        this._emitLive({
          type: 'init',
          sessionId,
          turnId,
          model: initModel,
          effort: turnEffort,
          conversationId: session.conversationId || convId,
        });
        return;
      }

      if (msg.event === 'step_update' && msg.step_update && typeof msg.step_update === 'object') {
        const su = msg.step_update;
        maybeUpdateConversationId(su.conversation_id || msg.conversation_id);
        const stepIndex = Number.isFinite(Number(su.step_index)) ? Number(su.step_index) : 0;
        const stepType = String(su.step_type || '');
        const state = String(su.state || '').toUpperCase();

        if (typeof su.thinking_delta === 'string' && su.thinking_delta.length > 0) {
          this._emitLive({
            type: 'thinking_delta',
            sessionId,
            turnId,
            model: turnModel,
            delta: su.thinking_delta,
          });
          if (!cliThinkingStartAt) {
            cliThinkingStartAt = Date.now();
            if (this.maxThinkingMs > 0) {
              cliThinkingTimer = setTimeout(tripCliThinkingGuard, this.maxThinkingMs);
              cliThinkingTimer.unref?.();
            }
          }
          cliThinkingChars += su.thinking_delta.length;
          if (
            (this.maxThinkingChars > 0 && cliThinkingChars >= this.maxThinkingChars)
            || (this.maxThinkingMs > 0 && (Date.now() - cliThinkingStartAt) >= this.maxThinkingMs)
          ) {
            tripCliThinkingGuard();
            return;
          }
        }

        if (!turnState.aborted && session.activeTurn === turnState && typeof su.text_delta === 'string' && su.text_delta.length > 0) {
          resetCliThinkingGuard();
          if (job.clock && su.text_delta.trim()) job.clock.textAt ??= Date.now();
          const prev = stepTextByIndex.get(stepIndex) || '';
          const nextFull = prev + su.text_delta;
          stepTextByIndex.set(stepIndex, nextFull);
          this._emitSessionEvent(sessionId, 'assistant/text_delta', {
            turn: turnNumber,
            step: stepIndex,
            delta: su.text_delta,
            fullText: nextFull,
          });
          this._emitLive({
            type: 'text_delta',
            sessionId,
            turnId,
            model: turnModel,
            delta: su.text_delta,
          });
        }

        if (stepType === 'tool') {
          if (job.clock) job.clock.tools = true;
          const rawToolName = String(su.tool_name || su.tool_info?.name || '');
          const toolInfo = su.tool_info && typeof su.tool_info === 'object' ? su.tool_info : {};
          const hasMcpParams = rawToolName !== 'call_mcp_tool'
            || Boolean(toolInfo.parameters && (toolInfo.parameters.ServerName || toolInfo.parameters.serverName || toolInfo.parameters.ToolName || toolInfo.parameters.toolName));

          if (state === 'ACTIVE') {
            resetCliThinkingGuard();
            if (rawToolName && hasMcpParams) {
              emitToolCallForStep(stepIndex, rawToolName, toolInfo);
            }
          } else if (state === 'DONE' || state === 'ERROR') {
            resetCliThinkingGuard();
            const callRec = emitToolCallForStep(stepIndex, rawToolName, toolInfo);
            if (!emittedToolResults.has(stepIndex)) {
              emittedToolResults.add(stepIndex);
              if (session.currentTool === callRec.toolName) {
                session.currentTool = null;
              }
              session.updatedAt = Date.now();
              const isError = state === 'ERROR' || Boolean(toolInfo.error);
              const errMessage = toolInfo.error
                ? (typeof toolInfo.error === 'string' ? toolInfo.error : String(toolInfo.error.message || toolInfo.error.type || 'tool error'))
                : '';
              const rawOutput = toolInfo.output !== undefined
                ? (typeof toolInfo.output === 'string' ? toolInfo.output : JSON.stringify(toolInfo.output))
                : '';
              const displayOutput = rawOutput || errMessage;

              this._emitSessionEvent(sessionId, 'tool/result', {
                turn: turnNumber,
                step: stepIndex,
                message: {
                  source: { callId: callRec.callId },
                  isError,
                  error: isError ? (errMessage || displayOutput || 'tool failed') : undefined,
                  content: [
                    {
                      type: 'text',
                      text: displayOutput,
                      isError,
                    },
                  ],
                },
              });
              this._emitLive({
                type: 'tool_result',
                sessionId,
                turnId,
                model: turnModel,
                toolName: callRec.toolName,
                output: sanitizeForLive(displayOutput),
                isError,
                error: isError ? (errMessage || displayOutput) : undefined,
                durationSeconds: Number.isFinite(Number(su.duration_seconds)) ? Number(su.duration_seconds) : undefined,
              });
            }
          }
          return;
        }

        if (stepType === 'agent_response' && state === 'DONE' && !emittedAssistantSteps.has(stepIndex)) {
          emittedAssistantSteps.add(stepIndex);
          const text = stepTextByIndex.get(stepIndex) || '';
          const normUsage = normalizeAgyUsage(su.usage, turnModel);
          noteFirstInput(job, normUsage, (su.usage?.cache_read_tokens ?? su.usage?.cacheReadTokens) != null);
          if (normUsage) {
            const stepCtx = (Number(normUsage.inputTokens) || 0) + (Number(normUsage.cacheReadTokens) || 0);
            if (stepCtx > 0) lastCliPromptTokens = stepCtx;
          }
          if (text || normUsage) {
            if (text) emittedAnyAssistantText = true;
            if (normUsage) emittedAnyUsage = true;
            this._emitSessionEvent(sessionId, 'assistant/message', {
              turn: turnNumber,
              step: stepIndex,
              model: turnModel,
              provider: 'antigravity',
              usage: normUsage,
              message: {
                role: 'assistant',
                content: text ? [{ type: 'text', text }] : [],
              },
            });
          }
        }
        return;
      }

      if (msg.event === 'result' && msg.result && typeof msg.result === 'object') {
        finalResult = msg.result;
        // Some CLI builds return the entire response only in the final frame.
        if (job.clock && !turnState.aborted && session.activeTurn === turnState
          && String(finalResult.status || 'SUCCESS').toUpperCase() === 'SUCCESS'
          && typeof finalResult.response === 'string' && finalResult.response.trim()) {
          job.clock.textAt ??= Date.now();
        }
        maybeUpdateConversationId(finalResult.conversation_id || msg.conversation_id);
      }
    };

    let turnDurationOverride = null;
    const exitCode = this.warmPoolEnabled
      ? await (async () => {
        let entry;
        try {
          entry = this._getOrSpawnWarmProcess(sessionId, { turnModel, turnEffort, usedConversationId });
        } catch (err) {
          spawnError = err;
          return -1;
        }
        entry.busy = true;
        entry.stderrRing.length = 0;
        turnState.child = entry.child;
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = null;
        }

        return new Promise((resolve) => {
          const idleTimeoutMs = (this.turnTimeoutMs >= 300_000 ? this.turnTimeoutMs + 45_000 : this.turnTimeoutMs) + 15_000;
          const maxWallMs = Math.max(idleTimeoutMs, 45 * 60_000);
          let settled = false;
          let idleTimer = null;

          const finishWarmTurn = (code, killBroken = false) => {
            if (settled) return;
            settled = true;
            if (idleTimer) clearTimeout(idleTimer);
            clearTimeout(absWallTimer);
            resetCliThinkingGuard();
            entry.lineListener = null;
            entry.closeListener = null;
            entry.busy = false;
            if (killBroken || entry.closed) {
              stderrText = entry.stderrRing.join('\n');
              this._closeWarmProcess(sessionId, { forceKill: true });
            } else {
              if (session.conversationId) entry.conversationId = session.conversationId;
              this._touchWarmIdleTimer(sessionId, entry);
              while (this._warmPool.size > this.maxWarmProcesses) {
                const oldestIdle = [...this._warmPool.entries()].find(([k, v]) => k !== sessionId && !v.busy);
                if (!oldestIdle) break;
                this._closeWarmProcess(oldestIdle[0]);
              }
            }
            resolve(code);
          };
          turnState.abortThinkingGuard = () => {
            finishWarmTurn(-1, true);
          };

          const resetIdleTimer = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
              timedOut = true;
              finishWarmTurn(-1, true);
            }, idleTimeoutMs);
            idleTimer.unref?.();
          };
          resetIdleTimer();
          const absWallTimer = setTimeout(() => {
            timedOut = true;
            finishWarmTurn(-1, true);
          }, maxWallMs);
          absWallTimer.unref?.();

          entry.lineListener = (line) => {
            resetIdleTimer();
            handleNdjsonLine(line);
            if (finalResult) {
              // 对常驻 stream-json 进程的累计 usage / duration_seconds 计算精确单轮差分（参考官方 headless.md 规范）
              if (finalResult.usage && typeof finalResult.usage === 'object') {
                const u = finalResult.usage;
                const curIn = Number(u.input_tokens ?? u.inputTokens ?? 0) || 0;
                const curOut = Number(u.output_tokens ?? u.outputTokens ?? 0) || 0;
                const curTh = Number(u.thinking_tokens ?? u.thinkingTokens ?? 0) || 0;
                const curCr = Number(u.cache_read_tokens ?? u.cacheReadTokens ?? 0) || 0;
                const curTot = Number(u.total_tokens ?? u.totalTokens ?? 0) || 0;
                finalResult = {
                  ...finalResult,
                  usage: {
                    input_tokens: Math.max(0, curIn - entry.prevCumUsage.input),
                    output_tokens: Math.max(0, curOut - entry.prevCumUsage.output),
                    thinking_tokens: Math.max(0, curTh - entry.prevCumUsage.thinking),
                    cache_read_tokens: Math.max(0, curCr - entry.prevCumUsage.cacheRead),
                    total_tokens: Math.max(0, curTot - entry.prevCumUsage.total),
                  },
                };
                entry.prevCumUsage = { input: curIn, output: curOut, thinking: curTh, cacheRead: curCr, total: curTot };
              }
              if (Number.isFinite(Number(finalResult.duration_seconds))) {
                const curDur = Number(finalResult.duration_seconds);
                turnDurationOverride = Math.max(0, Number((curDur - entry.prevCumDuration).toFixed(3)));
                entry.prevCumDuration = curDur;
              }
              const stCode = String(finalResult.status || 'SUCCESS').toUpperCase();
              const failedTurn = stCode !== 'SUCCESS';
              if (failedTurn) stderrText = entry.stderrRing.join('\n');
              finishWarmTurn(failedTurn ? 1 : 0, failedTurn);
            }
          };

          entry.closeListener = (code, err) => {
            if (err) spawnError = err;
            stderrText = entry.stderrRing.join('\n');
            if (entry.stdoutBuf.trim()) {
              const tail = entry.stdoutBuf;
              entry.stdoutBuf = '';
              handleNdjsonLine(tail);
            }
            finishWarmTurn(finalResult && String(finalResult.status || '').toUpperCase() === 'SUCCESS' ? 0 : (code || -1), true);
          };

          try {
            const payloadLine = JSON.stringify({ event: 'user', message: { content: promptForCli } }) + '\n';
            if (job.clock) job.clock.sentAt ??= Date.now();
            entry.child.stdin.write(payloadLine, 'utf8');
          } catch (writeErr) {
            spawnError = writeErr;
            finishWarmTurn(-1, true);
          }
        });
      })()
      : await new Promise((resolve) => {
        let child;
        try {
          const boundKey = this._resolveSessionKey(sessionId);
          const boundToken = this._resolveSessionToken(sessionId);
          const mcpProfile = this._resolveMcpProfile(sessionId);
          if (job.clock) job.clock.sentAt ??= Date.now();
          child = this._spawn(this.binaryPath, cliArgs, {
            cwd: this.workspaceDir,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            env: buildAgyCliEnv({ botAgyHome: this.botAgyHome, dataDir: this.dataDir, boundKey, boundToken, mcpProfile }),
          });
        } catch (error) {
          spawnError = error;
          resolve(-1);
          return;
        }

        turnState.child = child;
        turnState.abortThinkingGuard = () => {
          this._killProcess(child);
        };
        let stdoutBuf = '';

        const idleTimeoutMs = (this.turnTimeoutMs >= 300_000 ? this.turnTimeoutMs + 45_000 : this.turnTimeoutMs) + 15_000;
        const maxWallMs = Math.max(idleTimeoutMs, 45 * 60_000);
        let idleTimer = null;
        const resetIdleTimer = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            timedOut = true;
            this._killProcess(child);
          }, idleTimeoutMs);
          idleTimer.unref?.();
        };
        resetIdleTimer();
        const absWallTimer = setTimeout(() => {
          timedOut = true;
          this._killProcess(child);
        }, maxWallMs);
        absWallTimer.unref?.();

        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk) => {
          resetIdleTimer();
          stdoutBuf += chunk;
          let idx;
          while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
            const line = stdoutBuf.slice(0, idx);
            stdoutBuf = stdoutBuf.slice(idx + 1);
            handleNdjsonLine(line);
          }
        });

        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk) => {
          if (stderrText.length < 8192) stderrText += chunk;
        });

        child.stdin?.on('error', () => {
          // ignore EPIPE if child exits before consuming stdin
        });
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }

        let settled = false;
        const finish = (code) => {
          if (settled) return;
          settled = true;
          if (idleTimer) clearTimeout(idleTimer);
          clearTimeout(absWallTimer);
          resetCliThinkingGuard();
          if (stdoutBuf.trim()) {
            handleNdjsonLine(stdoutBuf);
            stdoutBuf = '';
          }
          resolve(code);
        };

        child.on('error', (error) => {
          spawnError = error;
          finish(-1);
        });
        child.on('close', (code) => {
          finish(typeof code === 'number' ? code : -1);
        });
      });

    const durationSeconds = turnDurationOverride !== null
      ? turnDurationOverride
      : (Number.isFinite(Number(finalResult?.duration_seconds))
        ? Number(finalResult.duration_seconds)
        : Number(((Date.now() - startedAt) / 1000).toFixed(3)));

    const resultStatus = String(finalResult?.status || '').toUpperCase();
    const resultErrorText = String(finalResult?.error?.message || finalResult?.error || stderrText.trim() || '');

    // If CLI rejected an unavailable/retired model (e.g., gemini-3.8-flash-* or tier-restricted model), probe real models & retry once.
    if (
      !isRetryWithoutConversation
      && !turnState.aborted
      && !timedOut
      && emittedToolCalls.size === 0
      && !emittedAnyAssistantText
      && (exitCode !== 0 || (resultStatus && resultStatus !== 'SUCCESS'))
      && /unknown model|invalid.*model|model.*not (?:found|available|supported)/i.test(resultErrorText)
    ) {
      try {
        const fetched = await this.fetchAvailableModels({ force: true });
        const nextModel = pickBestAvailableAgyModel(turnModel, fetched?.models || []);
        if (nextModel && nextModel !== turnModel) {
          this.log(`[agy-client] CLI 报告模型 "${turnModel}" 不可用，已自动切换为当前账号可用模型 "${nextModel}" 重试`);
          this.defaultModel = nextModel;
          session.model = nextModel;
          session.conversationId = null;
          this._closeWarmProcess(sessionId);
          this._saveState();
          return this._runTurnWithSlot(session, job, true);
        }
      } catch {}
    }
    if (
      !isRetryWithoutConversation
      && !turnState.aborted
      && !timedOut
      && usedConversationId
      && emittedToolCalls.size === 0
      && !emittedAnyAssistantText
      && (exitCode !== 0 || (resultStatus && resultStatus !== 'SUCCESS'))
      && /conversation.*not found|invalid conversation|unknown conversation/i.test(resultErrorText)
    ) {
      this.log(`[agy-client] 会话 ${sessionId} 的 conversationId (${usedConversationId}) 已失效，自动新建对话重试`);
      session.conversationId = null;
      this._closeWarmProcess(sessionId);
      this._saveState();
      return this._runTurnWithSlot(session, job, true);
    }

    if (job.clock && !turnState.aborted && !timedOut && !spawnError && exitCode === 0) {
      job.clock.completedAt = Date.now();
    }
    turnState.finished = true;

    if (turnState.aborted) {
      this._emitLive({
        type: 'turn_aborted',
        sessionId,
        turnId,
        model: turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: 'ABORTED',
        durationSeconds,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        turnId,
        backend: 'agy-cli',
        reason: { kind: 'aborted', message: 'turn aborted by user or session reset' },
      });
      return;
    }

    const resultResponse = typeof finalResult?.response === 'string' ? finalResult.response : '';
    const normFinalUsage = normalizeAgyUsage(finalResult?.usage, turnModel);

    // Emit assistant/message from final result if not already emitted at step level (prevents duplicate text/usage)
    if ((resultResponse && !emittedAnyAssistantText) || (normFinalUsage && !emittedAnyUsage)) {
      const content = (resultResponse && !emittedAnyAssistantText)
        ? [{ type: 'text', text: resultResponse }]
        : [];
      const finalStep = Math.max(1, emittedAssistantSteps.size + emittedToolCalls.size + 1);
      this._emitSessionEvent(sessionId, 'assistant/message', {
        turn: turnNumber,
        step: finalStep,
        model: turnModel,
        provider: 'antigravity',
        usage: !emittedAnyUsage ? normFinalUsage : undefined,
        message: {
          role: 'assistant',
          content,
        },
      });
    }

    const succeeded = !spawnError && !timedOut && !thinkingGuardReason && exitCode === 0 && (!resultStatus || resultStatus === 'SUCCESS');

    if (succeeded) {
      const finalCtx = lastCliPromptTokens
        || ((Number(normFinalUsage?.inputTokens) || 0) + (Number(normFinalUsage?.cacheReadTokens) || 0));
      if (finalCtx > 0) session.lastPromptTokens = finalCtx;
      session.lastCacheRatio = recentCacheRatio(normFinalUsage);
      finishInputSample(session, job, hadExistingConv);
      session.convTurns = (Number(session.convTurns) || 0) + 1;
      session.lastTurnEndedAt = Date.now();
      this._saveState();
      this._emitLive({
        type: 'turn_end',
        sessionId,
        turnId,
        model: turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: resultStatus || 'SUCCESS',
        durationSeconds,
        response: resultResponse || [...stepTextByIndex.values()].join(''),
        usage: normFinalUsage || undefined,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        turnId,
        backend: 'agy-cli',
        reason: { kind: 'completed' },
      });
    } else {
      const errMsg = thinkingGuardReason
        ? thinkingGuardReason
        : spawnError
          ? `agy 启动失败: ${spawnError.message}`
          : timedOut
            ? `agy 回合超时 (${Math.ceil(this.turnTimeoutMs / 1000)}s)`
            : (resultErrorText || `agy 进程异常退出 (exit=${exitCode}, status=${resultStatus || 'ERROR'})`);
      const fbFromCli = !thinkingGuardReason && !timedOut
        ? this._canSeamlessFallbackToExternal(errMsg, {
            emittedToolCallsCount: emittedToolCalls.size,
            emittedAnyAssistantText: emittedAnyAssistantText || Boolean(resultResponse),
            aborted: turnState.aborted,
          })
        : '';
      if (fbFromCli) {
        this._tripQuotaFallbackCircuit(errMsg);
        session.conversationId = null;
        session.conversationModel = null;
        session.convTurns = 0;
        session.lastPromptTokens = 0;
        session.lastBackend = fbFromCli;
        this._closeWarmProcess(sessionId);
        this._saveState();
        this.log(`[agy-client] ⚡ Antigravity (agy-cli) 配额耗尽/限流 (${errMsg.slice(0, 120)})，本轮自动切换至 ${fbFromCli} 继续回复`);
        return this._runTurnViaExternalApi(session, job, fbFromCli, {
          isQuotaFallback: true,
          fallbackReason: errMsg.slice(0, 180),
          reuseTurn: { turnNumber, turnId, startedAt, fromBackend: 'agy-cli' },
        });
      }
      this._tripCircuitIfMatched(errMsg);
      this._emitLive({
        type: 'turn_error',
        sessionId,
        turnId,
        model: turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: thinkingGuardReason ? 'THINKING_GUARD' : (resultStatus || (timedOut ? 'TIMEOUT' : 'ERROR')),
        durationSeconds,
        error: errMsg,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        turnId,
        backend: 'agy-cli',
        reason: {
          kind: 'error',
          message: errMsg,
          thinkingGuardTripped: Boolean(thinkingGuardReason),
          error: { message: errMsg, thinkingGuardTripped: Boolean(thinkingGuardReason) },
        },
      });
    }
  }

  async _runTurnViaClientLs(session, job) {
    const sessionId = session.sessionId;
    const turnNumber = (session.turnSeq = (session.turnSeq || 0) + 1);
    const turnId = `t-${sessionId}-${turnNumber}-${Date.now().toString(36)}`;
    const turnModel = session.model || this.defaultModel;
    const turnEffort = session.effort ?? this.defaultEffort;
    // client-ls 会话在服务端强绑定创建时的模型；若目标模型与已绑模型不一致，自动归档旧会话并新建会话，
    // 防止 Claude 等模型额度耗尽后切到 Gemini 仍续聊旧 Claude conversationId。
    if (session.conversationId && session.conversationModel && session.conversationModel !== turnModel) {
      const oldConvId = session.conversationId;
      const prevBoundModel = session.conversationModel;
      if (!this._hasCustomSpawn) {
        void archiveClientConversationQuietly(oldConvId, {
          fetchImpl: this._fetch,
          homeDir: this._homeDir,
        });
      }
      session.conversationId = null;
      session.conversationModel = null;
      session.convTurns = 0;
      session.lastPromptTokens = 0;
      session.rotationCount = (Number(session.rotationCount) || 0) + 1;
      session.lastRotationReason = `切换模型 ${prevBoundModel} -> ${turnModel}`;
      session.updatedAt = Date.now();
      this._saveState();
      this.log(`[agy-client] 检测到会话 ${this._resolveSessionKey(sessionId) || sessionId} 模型变更 (${prevBoundModel} -> ${turnModel})，已自动归档旧会话并准备新建会话`);
    }
    const startedAt = Date.now();
    const hadExistingConv = Boolean(session.conversationId);
    startInputSample(job, session, turnModel, startedAt);
    const promptPreview = summarizePromptForLivePreview(job.promptText, job.promptPreview);
    const promptForLs = fitPromptWithinBudget(job.promptText, MAX_CLIENT_LS_PROMPT_CHARS);

    if (session.activeTurn?.aborted) {
      session.activeTurn.finished = true;
      return;
    }
    const turnState = {
      turnNumber,
      turnId,
      child: null,
      cancelClientLs: null,
      aborted: false,
      finished: false,
      donePromise: session.activeTurn?.donePromise || null,
    };
    session.activeTurn = turnState;
    session.lastTurnId = turnId;

    this._emitSessionEvent(sessionId, 'model/selection', {
      provider: 'antigravity',
      model: turnModel,
      reasoningEffort: turnEffort === 'none' ? undefined : turnEffort,
    });
    this._emitSessionEvent(sessionId, 'turn/start', {
      turn: turnNumber, turnId,
      ...(job.clock ? { [TURN_CLOCK]: job.clock } : {}),
      priority: job.priority, guidedWake: job.guidedWake === true,
      ...(job.wakeTiming ? { wakeTiming: { ...job.wakeTiming, enqueuedAt: job.enqueuedAt } } : {}),
    });
    this._emitLive({
      type: 'turn_start',
      sessionId,
      turnId,
      model: turnModel,
      effort: turnEffort,
      conversationId: session.conversationId || null,
      promptPreview,
    });

    const emittedToolCalls = new Map();
    const emittedToolResults = new Set();
    const streamedTextSteps = new Set();
    let emittedAnyAssistantText = false;
    let emittedAnyUsage = false;

    const maybeUpdateConvId = (cid) => {
      if (typeof cid === 'string' && cid.trim()) {
        const cleanId = cid.trim();
        let dirty = false;
        if (session.conversationId !== cleanId) {
          session.conversationId = cleanId;
          dirty = true;
        }
        if (session.conversationModel !== turnModel) {
          session.conversationModel = turnModel;
          dirty = true;
        }
        if (dirty) {
          session.updatedAt = Date.now();
          this._saveState();
        }
      }
    };

    if (!session.conversationId && !this._hasCustomSpawn) {
      let lsStandby = this._standbyClientLsCascades.get(sessionId);
      if (!lsStandby && this._standbyClientLsInFlight.has(sessionId)) {
        try {
          await this._standbyClientLsInFlight.get(sessionId);
        } catch {}
        lsStandby = this._standbyClientLsCascades.get(sessionId);
      }
      if (lsStandby) {
        this._takeLsStandby(sessionId);
        const freshEnough = (Date.now() - (Number(lsStandby.createdAt) || 0)) < 25 * 60_000;
        if (lsStandby.cascadeId && freshEnough && (!lsStandby.requestedModel || lsStandby.requestedModel === turnModel)) {
          session.conversationId = lsStandby.cascadeId;
          session.conversationModel = turnModel;
          session._standbyBootstrapPending = true;
          session._standbyCascadeConfig = lsStandby.cascadeConfig || null;
          session.updatedAt = Date.now();
          this._saveState();
        } else if (lsStandby.cascadeId) {
          void archiveClientConversationQuietly(lsStandby.cascadeId, {
            fetchImpl: this._fetch,
            homeDir: this._homeDir,
          });
        }
      }
    }
    const standbyBootstrap = Boolean(session._standbyBootstrapPending && session.conversationId);
    const standbyCascadeConfig = standbyBootstrap ? (session._standbyCascadeConfig || null) : null;
    if (standbyBootstrap) {
      session._standbyBootstrapPending = false;
      session._standbyCascadeConfig = null;
    }
    try {
      const stateDir = this.stateFile ? path.dirname(this.stateFile) : '';
      const result = await executeClientLsTurn({
        perf: this.perf,
        hasForegroundWaiter: () => this._globalSlotWaiters.some(w => w && !w.isBackground && !w.settled),
        timeline: job.clock,
        workspaceDir: this.workspaceDir,
        stateDir,
        conversationId: session.conversationId,
        sessionKey: this._resolveSessionKey(sessionId),
        model: turnModel,
        promptText: promptForLs,
        guidedWake: job.guidedWake === true,
        timeoutMs: this.turnTimeoutMs,
        maxThinkingMs: this.maxThinkingMs,
        maxThinkingChars: this.maxThinkingChars,
        standbyBootstrap,
        standbyCascadeConfig,
        turnState,
        fetchImpl: this._fetch,
        homeDir: this._homeDir,
        log: this.log,
        onConversationId: maybeUpdateConvId,
        onInit: ({ conversationId, model: initModel }) => {
          this._emitLive({
            type: 'init',
            sessionId,
            turnId,
            model: initModel || turnModel,
            effort: turnEffort,
            conversationId,
          });
        },
        onThinking: (thinkingText) => {
          this._emitLive({
            type: 'thinking_delta',
            sessionId,
            turnId,
            model: turnModel,
            delta: thinkingText,
          });
        },
        onTextDelta: (delta, stepIndex, fullText) => {
          if (turnState.aborted || session.activeTurn !== turnState || typeof delta !== 'string' || !delta) return;
          streamedTextSteps.add(stepIndex);
          this._emitSessionEvent(sessionId, 'assistant/text_delta', {
            turn: turnNumber,
            step: stepIndex,
            delta,
            fullText: typeof fullText === 'string' ? fullText : delta,
          });
          this._emitLive({
            type: 'text_delta',
            sessionId,
            turnId,
            model: turnModel,
            delta,
          });
        },
        onToolCall: (stepIndex, rawToolName, toolInfo) => {
          if (job.clock) job.clock.tools = true;
          const normalizedToolName = normalizeAgyToolName(rawToolName, toolInfo);
          const callId = `${turnId}-s${stepIndex}`;
          const rawArgs = extractToolArgs(rawToolName, toolInfo);
          emittedToolCalls.set(stepIndex, { callId, toolName: normalizedToolName });
          session.currentTool = normalizedToolName;
          session.updatedAt = Date.now();

          this._emitSessionEvent(sessionId, 'tool/call', {
            turn: turnNumber,
            step: stepIndex,
            callId,
            name: normalizedToolName,
            arguments: rawArgs,
          });
          this._emitLive({
            type: 'tool_call',
            sessionId,
            turnId,
            model: turnModel,
            toolName: normalizedToolName,
            args: sanitizeForLive(rawArgs),
          });
        },
        onToolResult: (stepIndex, rawToolName, toolInfo, isError) => {
          if (emittedToolResults.has(stepIndex)) return;
          emittedToolResults.add(stepIndex);
          const rec = emittedToolCalls.get(stepIndex) || {
            callId: `${turnId}-s${stepIndex}`,
            toolName: normalizeAgyToolName(rawToolName, toolInfo),
          };
          if (session.currentTool === rec.toolName) session.currentTool = null;
          session.updatedAt = Date.now();

          const displayOutput = String(toolInfo?.output ?? toolInfo?.error ?? '');
          this._emitSessionEvent(sessionId, 'tool/result', {
            turn: turnNumber,
            step: stepIndex,
            message: {
              source: { callId: rec.callId },
              isError: Boolean(isError),
              error: isError ? (toolInfo?.error || displayOutput || 'tool failed') : undefined,
              content: [{ type: 'text', text: displayOutput, isError: Boolean(isError) }],
            },
          });
          this._emitLive({
            type: 'tool_result',
            sessionId,
            turnId,
            model: turnModel,
            toolName: rec.toolName,
            output: sanitizeForLive(displayOutput),
            isError: Boolean(isError),
            error: isError ? (toolInfo?.error || displayOutput) : undefined,
          });
        },
        onAssistantStep: ({ stepIndex, text, model: stepModel, usage, cacheKnown }) => {
          if (text) {
            emittedAnyAssistantText = true;
            if (!streamedTextSteps.has(stepIndex)) {
              this._emitLive({
                type: 'text_delta',
                sessionId,
                turnId,
                model: stepModel || turnModel,
                delta: text,
              });
            }
          }
          const normUsage = normalizeAgyUsage(usage, stepModel || turnModel);
          noteFirstInput(job, normUsage, cacheKnown);
          if (normUsage) emittedAnyUsage = true;
          if (text || normUsage) {
            this._emitSessionEvent(sessionId, 'assistant/message', {
              turn: turnNumber,
              step: stepIndex,
              model: stepModel || turnModel,
              provider: 'antigravity',
              usage: normUsage,
              message: {
                role: 'assistant',
                content: text ? [{ type: 'text', text }] : [],
              },
            });
          }
        },
      });

      turnState.finished = true;
      const durationSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(3));

      if (turnState.aborted) {
        this._emitLive({
          type: 'turn_aborted',
          sessionId,
          turnId,
          model: turnModel,
          effort: turnEffort,
          conversationId: session.conversationId,
          status: 'ABORTED',
          durationSeconds,
        });
        this._emitSessionEvent(sessionId, 'turn/end', {
          turn: turnNumber,
          turnId,
          backend: 'client-ls',
          reason: { kind: 'aborted', message: 'turn aborted by user or session reset' },
        });
        return;
      }

      const normFinalUsage = normalizeAgyUsage(result?.usage, result?.model || turnModel);
      let stepCtx = Number(result?.lastStepPromptTokens) || 0;
      if (stepCtx <= 0 && session.conversationId && !this._hasCustomSpawn) {
        stepCtx = probeTranscriptLastPromptTokens(session.conversationId, this._homeDir);
      }
      if (stepCtx > 0) session.lastPromptTokens = stepCtx;
      session.lastCacheRatio = recentCacheRatio(normFinalUsage);
      finishInputSample(session, job, hadExistingConv);
      session.convTurns = (Number(session.convTurns) || 0) + 1;
      session.lastTurnEndedAt = Date.now();
      this._saveState();
      if ((result?.response && !emittedAnyAssistantText) || (normFinalUsage && !emittedAnyUsage)) {
        this._emitSessionEvent(sessionId, 'assistant/message', {
          turn: turnNumber,
          step: 99,
          model: result?.model || turnModel,
          provider: 'antigravity',
          usage: !emittedAnyUsage ? normFinalUsage : undefined,
          message: {
            role: 'assistant',
            content: (result?.response && !emittedAnyAssistantText) ? [{ type: 'text', text: result.response }] : [],
          },
        });
      }

      this._emitLive({
        type: 'turn_end',
        sessionId,
        turnId,
        model: result?.model || turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: 'SUCCESS',
        durationSeconds,
        backend: 'client-ls',
        timings: result?.timings || undefined,
        response: result?.response || '',
        usage: normFinalUsage || undefined,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        turnId,
        backend: 'client-ls',
        timings: result?.timings || null,
        reason: { kind: 'completed' },
      });
    } catch (error) {
      turnState.finished = true;
      const durationSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(3));
      const errMsg = error?.message || String(error);
      const fbFromLs = (!error?.thinkingGuardTripped && !error?.timedOut)
        ? this._canSeamlessFallbackToExternal(errMsg, {
            emittedToolCallsCount: emittedToolCalls.size,
            emittedAnyAssistantText,
            aborted: turnState.aborted,
          })
        : '';
      if (fbFromLs) {
        const prevConvId = session.conversationId;
        if (prevConvId && !String(prevConvId).startsWith('ext-') && !this._hasCustomSpawn) {
          void archiveClientConversationQuietly(prevConvId, {
            fetchImpl: this._fetch,
            homeDir: this._homeDir,
          });
        }
        this._tripQuotaFallbackCircuit(errMsg);
        session.conversationId = null;
        session.conversationModel = null;
        session.convTurns = 0;
        session.lastPromptTokens = 0;
        session.lastBackend = fbFromLs;
        session.updatedAt = Date.now();
        this._saveState();
        this.log(`[agy-client] ⚡ Antigravity (client-ls) 配额耗尽/限流 (${errMsg.slice(0, 120)})，本轮自动切换至 ${fbFromLs} 继续回复`);
        return this._runTurnViaExternalApi(session, job, fbFromLs, {
          isQuotaFallback: true,
          fallbackReason: errMsg.slice(0, 180),
          reuseTurn: { turnNumber, turnId, startedAt, fromBackend: 'client-ls' },
        });
      }
      const isThirdPartyQuotaOnGemini = hadExistingConv
        && Boolean(session.conversationId)
        && /third[-_\s]?party\s+quota|please\s+switch\s+to\s+gemini/i.test(errMsg)
        && /gemini|flash/i.test(turnModel);
      if (isThirdPartyQuotaOnGemini) {
        const staleConvId = session.conversationId;
        if (!this._hasCustomSpawn) {
          void archiveClientConversationQuietly(staleConvId, {
            fetchImpl: this._fetch,
            homeDir: this._homeDir,
          });
        }
        session.conversationId = null;
        session.conversationModel = null;
        session.convTurns = 0;
        session.lastPromptTokens = 0;
        session.rotationCount = (Number(session.rotationCount) || 0) + 1;
        session.lastRotationReason = '第三方模型 429 配额耗尽，自动解绑旧会话并切换至当前模型';
        session.updatedAt = Date.now();
        this._saveState();
        this.log(`[agy-client] 会话 ${this._resolveSessionKey(sessionId) || sessionId} 续聊旧 conversationId (${staleConvId}) 命中第三方模型 429 配额上限，已自动归档并解绑旧会话，下一轮将使用当前模型 (${turnModel}) 重建且不触发全局熔断`);
      } else {
        this._tripCircuitIfMatched(errMsg);
      }
      this._emitLive({
        type: 'turn_error',
        sessionId,
        turnId,
        model: turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: error?.thinkingGuardTripped ? 'THINKING_GUARD' : (error?.timedOut ? 'TIMEOUT' : 'ERROR'),
        durationSeconds,
        error: errMsg,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        turnId,
        backend: 'client-ls',
        reason: {
          kind: 'error',
          message: errMsg,
          thinkingGuardTripped: Boolean(error?.thinkingGuardTripped),
          error: { message: errMsg, thinkingGuardTripped: Boolean(error?.thinkingGuardTripped) },
        },
      });
    }
  }

  async _runTurnViaExternalApi(session, job, provider = 'openai-compat', {
    isQuotaFallback = false,
    fallbackReason = '',
    reuseTurn = null,
  } = {}) {
    const effProvider = provider === 'gemini-api' ? 'gemini-api' : 'openai-compat';
    const expectedPrefix = effProvider === 'gemini-api' ? 'ext-gemini-' : 'ext-openai-';
    const sessionId = session.sessionId;
    const sessionKey = this._resolveSessionKey(sessionId);
    const turnNumber = reuseTurn ? reuseTurn.turnNumber : (session.turnSeq = (session.turnSeq || 0) + 1);
    const turnId = reuseTurn ? reuseTurn.turnId : `t-${sessionId}-${turnNumber}-${Date.now().toString(36)}`;
    const requestedModel = session.model || this.defaultModel;
    const turnModel = resolveExternalTurnModel(effProvider, this.externalApi, requestedModel, { isQuotaFallback });
    const turnEffort = session.effort ?? this.defaultEffort;

    if (
      session.conversationId
      && (
        !String(session.conversationId).startsWith(expectedPrefix)
        || !this._externalConvStore.has(session.conversationId)
        || (session.conversationModel && session.conversationModel !== turnModel)
      )
    ) {
      const oldConv = session.conversationId;
      if (String(oldConv).startsWith('ext-')) {
        this._externalConvStore.delete(oldConv);
      } else if (!this._hasCustomSpawn) {
        void archiveClientConversationQuietly(oldConv, {
          fetchImpl: this._fetch,
          homeDir: this._homeDir,
        });
      }
      session.conversationId = null;
      session.conversationModel = null;
      session.convTurns = 0;
      session.lastPromptTokens = 0;
      session.updatedAt = Date.now();
      this._saveState();
    }

    const startedAt = reuseTurn?.startedAt || Date.now();
    const hadExistingConv = Boolean(session.conversationId);
    if (!reuseTurn) {
      startInputSample(job, session, turnModel, startedAt);
    } else if (job.clock) {
      Object.assign(job.clock, { model: turnModel, backend: effProvider });
    }
    const promptPreview = summarizePromptForLivePreview(job.promptText, job.promptPreview);
    const promptForExternal = fitPromptWithinBudget(job.promptText, MAX_CLIENT_LS_PROMPT_CHARS);

    if (session.activeTurn?.aborted) {
      session.activeTurn.finished = true;
      if (reuseTurn) {
        const durationSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(3));
        this._emitLive({
          type: 'turn_aborted',
          sessionId,
          turnId,
          model: turnModel,
          effort: turnEffort,
          backend: effProvider,
          conversationId: session.conversationId,
          status: 'ABORTED',
          durationSeconds,
        });
        this._emitSessionEvent(sessionId, 'turn/end', {
          turn: turnNumber,
          turnId,
          backend: effProvider,
          reason: { kind: 'aborted', message: 'turn aborted by user or session reset' },
        });
      }
      return;
    }

    const turnState = {
      turnNumber,
      turnId,
      child: null,
      cancelClientLs: null,
      aborted: false,
      finished: false,
      donePromise: session.activeTurn?.donePromise || null,
    };
    session.activeTurn = turnState;
    session.lastTurnId = turnId;

    this._emitSessionEvent(sessionId, 'model/selection', {
      provider: effProvider,
      model: turnModel,
    });
    if (!reuseTurn) {
      this._emitSessionEvent(sessionId, 'turn/start', {
        turn: turnNumber,
        turnId,
        backend: effProvider,
        isQuotaFallback,
        ...(job.clock ? { [TURN_CLOCK]: job.clock } : {}),
        priority: job.priority,
        guidedWake: job.guidedWake === true,
        ...(job.wakeTiming ? { wakeTiming: { ...job.wakeTiming, enqueuedAt: job.enqueuedAt } } : {}),
      });
      this._emitLive({
        type: 'turn_start',
        sessionId,
        turnId,
        backend: effProvider,
        isQuotaFallback,
        model: turnModel,
        effort: turnEffort,
        conversationId: session.conversationId || null,
        promptPreview,
      });
    } else {
      this._emitLive({
        type: 'quota_fallback',
        sessionId,
        turnId,
        fromBackend: reuseTurn.fromBackend || 'antigravity',
        backend: effProvider,
        model: turnModel,
        reason: fallbackReason,
      });
    }

    const streamedTextSteps = new Set();
    let emittedAnyAssistantText = false;
    let emittedAnyUsage = false;

    const maybeUpdateConvId = (cid) => {
      if (typeof cid === 'string' && cid.trim()) {
        const cleanId = cid.trim();
        let dirty = false;
        if (session.conversationId !== cleanId) {
          session.conversationId = cleanId;
          dirty = true;
        }
        if (session.conversationModel !== turnModel) {
          session.conversationModel = turnModel;
          dirty = true;
        }
        if (dirty) {
          session.updatedAt = Date.now();
          this._saveState();
        }
      }
    };

    try {
      const stateDir = this.stateFile ? path.dirname(this.stateFile) : '';
      const result = await executeExternalChatTurn({
        provider: effProvider,
        extCfg: this.externalApi,
        conversationStore: this._externalConvStore,
        conversationId: session.conversationId || '',
        sessionKey,
        requestedModel,
        isQuotaFallback,
        promptText: promptForExternal,
        workspaceDir: this.workspaceDir,
        stateDir,
        timeoutMs: this.turnTimeoutMs,
        turnState,
        timeline: job.clock,
        fetchImpl: this._fetch,
        onConversationId: maybeUpdateConvId,
        onInit: ({ conversationId, model: initModel }) => {
          this._emitLive({
            type: 'init',
            sessionId,
            turnId,
            backend: effProvider,
            isQuotaFallback,
            model: initModel || turnModel,
            effort: turnEffort,
            conversationId,
          });
        },
        onThinking: (thinkingText) => {
          this._emitLive({
            type: 'thinking_delta',
            sessionId,
            turnId,
            backend: effProvider,
            model: turnModel,
            delta: thinkingText,
          });
        },
        onTextDelta: (delta, stepIndex, fullText) => {
          if (turnState.aborted || session.activeTurn !== turnState || typeof delta !== 'string' || !delta) return;
          streamedTextSteps.add(stepIndex);
          this._emitSessionEvent(sessionId, 'assistant/text_delta', {
            turn: turnNumber,
            step: stepIndex,
            backend: effProvider,
            delta,
            fullText: typeof fullText === 'string' ? fullText : delta,
          });
          this._emitLive({
            type: 'text_delta',
            sessionId,
            turnId,
            backend: effProvider,
            model: turnModel,
            delta,
          });
        },
        onAssistantStep: ({ stepIndex, text, model: stepModel, usage, cacheKnown }) => {
          if (text) {
            emittedAnyAssistantText = true;
            if (!streamedTextSteps.has(stepIndex)) {
              this._emitLive({
                type: 'text_delta',
                sessionId,
                turnId,
                backend: effProvider,
                model: stepModel || turnModel,
                delta: text,
              });
            }
          }
          const normUsage = normalizeAgyUsage(usage, stepModel || turnModel);
          noteFirstInput(job, normUsage, cacheKnown);
          if (normUsage) emittedAnyUsage = true;
          if (text || normUsage) {
            this._emitSessionEvent(sessionId, 'assistant/message', {
              turn: turnNumber,
              step: stepIndex,
              model: stepModel || turnModel,
              provider: effProvider,
              usage: normUsage,
              message: {
                role: 'assistant',
                content: text ? [{ type: 'text', text }] : [],
              },
            });
          }
        },
      });

      turnState.finished = true;
      const durationSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(3));

      if (turnState.aborted) {
        this._emitLive({
          type: 'turn_aborted',
          sessionId,
          turnId,
          backend: effProvider,
          model: turnModel,
          effort: turnEffort,
          conversationId: session.conversationId,
          status: 'ABORTED',
          durationSeconds,
        });
        this._emitSessionEvent(sessionId, 'turn/end', {
          turn: turnNumber,
          turnId,
          backend: effProvider,
          reason: { kind: 'aborted', message: 'turn aborted by user or session reset' },
        });
        return;
      }

      const normFinalUsage = normalizeAgyUsage(result?.usage, result?.model || turnModel);
      const stepCtx = Number(result?.lastStepPromptTokens) || 0;
      if (stepCtx > 0) session.lastPromptTokens = stepCtx;
      session.lastCacheRatio = recentCacheRatio(normFinalUsage);
      finishInputSample(session, job, hadExistingConv);
      session.convTurns = (Number(session.convTurns) || 0) + 1;
      session.lastTurnEndedAt = Date.now();
      this._saveState();

      if ((result?.response && !emittedAnyAssistantText) || (normFinalUsage && !emittedAnyUsage)) {
        this._emitSessionEvent(sessionId, 'assistant/message', {
          turn: turnNumber,
          step: 99,
          model: result?.model || turnModel,
          provider: effProvider,
          usage: !emittedAnyUsage ? normFinalUsage : undefined,
          message: {
            role: 'assistant',
            content: (result?.response && !emittedAnyAssistantText) ? [{ type: 'text', text: result.response }] : [],
          },
        });
      }

      this._emitLive({
        type: 'turn_end',
        sessionId,
        turnId,
        backend: effProvider,
        isQuotaFallback,
        model: result?.model || turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: 'SUCCESS',
        durationSeconds,
        timings: result?.timings || undefined,
        response: result?.response || '',
        usage: normFinalUsage || undefined,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        turnId,
        backend: effProvider,
        isQuotaFallback,
        timings: result?.timings || null,
        reason: { kind: 'completed' },
      });
    } catch (error) {
      turnState.finished = true;
      const durationSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(3));
      const errMsg = error?.message || String(error);
      this._emitLive({
        type: 'turn_error',
        sessionId,
        turnId,
        backend: effProvider,
        isQuotaFallback,
        model: turnModel,
        effort: turnEffort,
        conversationId: session.conversationId,
        status: 'ERROR',
        durationSeconds,
        error: errMsg,
      });
      this._emitSessionEvent(sessionId, 'turn/end', {
        turn: turnNumber,
        turnId,
        backend: effProvider,
        isQuotaFallback,
        reason: {
          kind: 'error',
          message: errMsg,
          error: { message: errMsg },
        },
      });
    }
  }
}

/**
 * 纯无桌面端 / agy-cli 模式下单轮执行 `agy --print`（供长期记忆画像整理、AI Sleep 与好感评估使用）。
 */
export async function executeAgyCliPrintTurn({
  binaryPath = '',
  dataDir = '',
  workspaceDir = '',
  botAgyHome = '',
  model = DEFAULT_AGY_MODEL,
  effort = 'low',
  promptText = '',
  timeoutMs = 45_000,
  turnState = null,
  onConversationId = null,
  onTextDelta = null,
  spawnImpl = nodeSpawn,
} = {}) {
  const rawCandidate = resolveAgyBinary(binaryPath, { dataDir });
  const checkRes = validateSafeAgyBinaryPath(rawCandidate, { checkExists: false });
  const resolvedBin = checkRes.ok ? checkRes.value : '';
  if (!resolvedBin) {
    throw new Error(checkRes.error || '未找到可用的 agy CLI 可执行文件');
  }
  const startedAt = Date.now();
  const turnModel = String(model || DEFAULT_AGY_MODEL).trim() || DEFAULT_AGY_MODEL;
  const safeTimeout = Math.min(3_600_000, Math.max(10_000, Number(timeoutMs) || 45_000));
  const secs = Math.max(10, Math.ceil(safeTimeout / 1000));
  const cliArgs = [
    '--output-format', 'stream-json',
    '--model', turnModel,
  ];
  if (!MODEL_HAS_EFFORT_SUFFIX_RE.test(turnModel) && effort && AGY_ACCEPTED_EFFORT_OPTIONS.includes(effort)) {
    cliArgs.push('--effort', effort);
  }
  cliArgs.push(
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
    '--print-timeout', `${secs}s`,
    `--print=${String(promptText || '')}`,
  );

  if (turnState?.aborted) {
    return { response: '', conversationId: '', aborted: true, timings: { totalMs: 0, backend: 'agy-cli' } };
  }

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(resolvedBin, cliArgs, {
        cwd: workspaceDir || process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: buildAgyCliEnv({ botAgyHome, dataDir, baseEnv: process.env }),
      });
    } catch (err) {
      reject(err);
      return;
    }

    let stdoutBuf = '';
    let stderrText = '';
    const plainLines = [];
    const stepTextByIndex = new Map();
    let finalResult = null;
    let conversationId = '';
    let lastNotifiedConvId = '';
    let settled = false;

    const killChild = () => {
      try { child.kill('SIGTERM'); } catch {}
    };

    if (turnState && typeof turnState === 'object') {
      turnState.child = child;
      turnState.cancelClientLs = () => {
        turnState.aborted = true;
        killChild();
      };
      if (turnState.aborted) {
        killChild();
      }
    }

    const notifyConvId = (cid) => {
      const clean = String(cid || '').trim();
      if (!clean) return;
      conversationId = clean;
      if (clean !== lastNotifiedConvId) {
        lastNotifiedConvId = clean;
        if (typeof onConversationId === 'function') {
          try { onConversationId(clean); } catch {}
        }
      }
    };

    const timer = setTimeout(() => {
      killChild();
      if (!settled) {
        settled = true;
        reject(new Error(`agy --print 单轮执行超时 (${secs}s)`));
      }
    }, safeTimeout + 5000);
    timer.unref?.();

    const handleLine = (rawLine) => {
      const line = String(rawLine || '').trim();
      if (!line) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        plainLines.push(line);
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.conversation_id) notifyConvId(msg.conversation_id);
      if (msg.event === 'init' && msg.init?.conversation_id) {
        notifyConvId(msg.init.conversation_id);
      } else if (msg.event === 'step_update' && msg.step_update && typeof msg.step_update === 'object') {
        const su = msg.step_update;
        if (su.conversation_id) notifyConvId(su.conversation_id);
        const idx = Number.isFinite(Number(su.step_index)) ? Number(su.step_index) : 0;
        if (typeof su.text_delta === 'string' && su.text_delta) {
          const nextStep = (stepTextByIndex.get(idx) || '') + su.text_delta;
          stepTextByIndex.set(idx, nextStep);
          if (typeof onTextDelta === 'function' && !turnState?.aborted) {
            const fullText = [...stepTextByIndex.entries()]
              .sort((a, b) => a[0] - b[0])
              .map((x) => x[1])
              .join('');
            try { onTextDelta(su.text_delta, nextStep, fullText); } catch {}
          }
        }
      } else if (msg.event === 'result' && msg.result && typeof msg.result === 'object') {
        finalResult = msg.result;
        if (finalResult.conversation_id) notifyConvId(finalResult.conversation_id);
      } else if (typeof msg.response === 'string') {
        finalResult = { ...(finalResult || {}), response: msg.response, status: msg.status || 'SUCCESS' };
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdoutBuf += chunk;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        handleLine(line);
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      if (stderrText.length < 4096) stderrText += chunk;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (turnState?.aborted) {
        resolve({ response: '', conversationId, aborted: true, timings: { totalMs: Date.now() - startedAt, backend: 'agy-cli' } });
        return;
      }
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      if (settled) return;
      settled = true;

      if (turnState?.aborted) {
        resolve({ response: '', conversationId, aborted: true, timings: { totalMs: Date.now() - startedAt, backend: 'agy-cli' } });
        return;
      }

      if (finalResult && String(finalResult.status || '').toUpperCase() === 'ERROR') {
        const errMsg = String(finalResult.error?.message || finalResult.error || stderrText || 'agy --print 执行错误').trim();
        reject(new Error(errMsg.slice(0, 200)));
        return;
      }

      const stepJoined = [...stepTextByIndex.entries()]
        .sort((a, b) => a[0] - b[0])
        .map((x) => x[1])
        .join('')
        .trim();
      const response = String(finalResult?.response || stepJoined || plainLines.join('\n') || '').trim();
      if (!response && code !== 0) {
        reject(new Error((stderrText || `agy CLI 退出码 ${code}`).trim().slice(0, 200)));
        return;
      }
      resolve({ response, conversationId, aborted: false, timings: { totalMs: Date.now() - startedAt, backend: 'agy-cli' } });
    });
  });
}
