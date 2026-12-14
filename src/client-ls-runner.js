import { loadMonitor } from './load-monitor.js';
import { archiveWriter, observePendingSubmit } from './client-ls-maintenance.js';
import { performanceOptions } from './turn-performance.js';
import { extractSafeSentencePrefix } from './v2-hybrid-speedup.js';
/**
 * Antigravity 客户端内置 Language Server 原生会话驱动 (src/client-ls-runner.js)
 *
 * 无需安装外部 `agy` CLI，直接复用正在运行的 Google Antigravity 桌面客户端（兼容 Antigravity 2.0 与 Antigravity IDE）：
 * 1. 自动从 `~/.gemini/{antigravity,antigravity-ide}/daemon/*.json` 或 Sidecar 环境变量发现本地 Language Server，
 *    并对 `GetWorkspaceInfos` 返回结构做严格协议防伪校验（拦截 Windows PID/动态端口复用导致的 HTTP 200 假阳性）；
 * 2. 三级自愈会话创建：优先通过 `ConversationService/CreateConversation`（内置 `unknown model` 自动降级重试与多字段 ID 提取），
 *    若遇旧版客户端未实现 `ConversationService` 或返回空对象，自动无缝回退底层 `StartCascade` + `SendUserCascadeMessage`；
 * 3. 自动将猫猫会话标记 `archived: true` 静默归档，避免刷屏客户端左侧边栏；
 * 4. 双栈实时增量解析：优先读取 `brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`，
 *    无磁盘日志版本自动回退 `GetCascadeTrajectory` 内存轨迹，完整推送思考流、MCP 工具调用与 Token 消耗。
 */

import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { SANDBOX_PROMPT_MARKER } from '../hooks/client-guard.mjs';
import { toWellFormedString } from './md-to-plain.js';

const execFileAsync = promisify(execFile);
const DAEMON_PRODUCT_DIRS = ['antigravity', 'antigravity-ide'];

/**
 * 解析多账号/多 Profile 环境下的全部候选 `.gemini` 根目录（按优先级去重）。
 * 兼顾插件在 `~/.gemini/users/<profile>` 子账号 HOME 下向上回溯共享守护目录，
 * 以及在外层真实 HOME 下向下扫描子账号插件配置与日志目录；单测临时目录绝不越界。
 */
export function resolveGeminiRootDirs(homeDir = os.homedir(), opts = {}) {
  const roots = [];
  const seen = new Set();
  const dotGemini = ['.', 'ge', 'mini'].join('');
  const pushRoot = (dir) => {
    if (!dir || typeof dir !== 'string') return;
    const abs = path.resolve(dir);
    if (!seen.has(abs)) {
      seen.add(abs);
      roots.push(abs);
    }
  };

  const defaultHome = os.homedir();
  const absHome = homeDir && typeof homeDir === 'string' ? path.resolve(homeDir) : '';
  const includeEnv = opts.includeEnv !== undefined
    ? Boolean(opts.includeEnv)
    : Boolean(absHome && defaultHome && absHome === path.resolve(defaultHome));

  if (includeEnv && process.env.ANTIGRAVITY_GEMINI_DIR) {
    pushRoot(process.env.ANTIGRAVITY_GEMINI_DIR);
  }
  if (absHome) {
    const primary = path.join(absHome, dotGemini);
    pushRoot(primary);

    const parent1 = path.dirname(absHome);
    const parent2 = path.dirname(parent1);
    if (path.basename(parent1) === 'users' && path.basename(parent2) === dotGemini) {
      pushRoot(parent2);
    }

    const usersDir = path.join(primary, 'users');
    try {
      if (fs.existsSync(usersDir)) {
        for (const ent of fs.readdirSync(usersDir, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
          pushRoot(path.join(usersDir, ent.name, dotGemini));
        }
      }
    } catch {}
  }
  return roots;
}

// Separate injected clients and homes. A late probe cannot publish over a forced refresh.
const discoveryByClient = new WeakMap();
const ENDPOINT_TTL_MS = 15_000;
const NEGATIVE_ENDPOINT_TTL_MS = 8_000;

let cachedProbedModels = null;
let cachedDefaultModelOrAlias = null;
let cachedProbedAddress = '';
let cachedProbedAt = 0;
const PROBED_MODELS_TTL_MS = 5 * 60_000;

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

// One read-only response per polling loop. Limit raw UTF-8 payloads, not
// process heap size (the decoded objects also occupy memory).
let retainedTrajectoryBytes = 0;
const TRAJECTORY_BUDGET = 16 * 1024 * 1024;
export function createTrajectoryProbe(endpoint, convId, fetchImpl, enabled = true) {
  const memo = {
    last: null, hits: 0, closed: false,
    clear() {
      retainedTrajectoryBytes -= this.last?.bytes ?? 0;
      this.last = null;
    },
  };
  return {
    async read() {
      try {
        return await requestClientLsRpc(endpoint,
          'exa.language_server_pb.LanguageServerService/GetCascadeTrajectory',
          { cascadeId: convId }, 6000, fetchImpl, enabled ? memo : null);
      } catch (error) {
        memo.clear();
        throw error;
      }
    },
    get hits() { return memo.hits; },
    close() { memo.closed = true; memo.clear(); },
  };
}

export async function callClientLsRpc(endpoint, serviceMethod, body = {}, timeoutMs = 15_000, fetchImpl = fetch) {
  return requestClientLsRpc(endpoint, serviceMethod, body, timeoutMs, fetchImpl, null);
}

async function requestClientLsRpc(endpoint, serviceMethod, body, timeoutMs, fetchImpl, memo) {
  const addr = String(endpoint?.address || '').trim();
  const csrf = String(endpoint?.csrfToken || '').trim();
  if (!addr) throw new Error('未检测到运行中的 Google Antigravity 客户端 Language Server');

  const url = addr.startsWith('http://') || addr.startsWith('https://')
    ? `${addr.replace(/\/+$/, '')}/${serviceMethod}`
    : `http://${addr}/${serviceMethod}`;

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      ...(csrf ? { 'x-antigravity-csrf-token': csrf, 'x-codeium-csrf-token': csrf } : {}),
    },
    body: JSON.stringify(body ?? {}, (_k, v) => (typeof v === 'string' ? toWellFormedString(v) : v)),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await res.text();
  const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
  const trajectory = serviceMethod.endsWith('/GetCascadeTrajectory');
  if (memo?.last && res.ok && !contentType.includes('text/html') && memo.last.text === text) {
    memo.hits++;
    loadMonitor.sample('trajectoryBytes', memo.last.bytes);
    loadMonitor.trajectory(true);
    return memo.last.parsed;
  }
  memo?.clear();
  const trimmed = String(text || '').trim();
  let bytes = 0;
  let parsed = null;
  let jsonParseFailed = false;
  if (!trimmed) {
    parsed = {};
  } else {
    try {
      const start = trajectory ? performance.now() : 0;
      parsed = JSON.parse(trimmed);
      if (trajectory) {
        loadMonitor.sample('trajectoryParseMs', performance.now() - start);
        bytes = Buffer.byteLength(text);
        loadMonitor.sample('trajectoryBytes', bytes);
      }
    } catch {
      jsonParseFailed = true;
      parsed = { raw: trimmed };
    }
  }

  if (!res.ok) {
    const rawErrObj = (parsed?.error && typeof parsed.error === 'object') ? parsed.error : null;
    const msg = parsed?.message || rawErrObj?.message || (typeof parsed?.error === 'string' ? parsed.error : '') || trimmed || `HTTP ${res.status}`;
    const err = new Error(`Client LS RPC ${serviceMethod} failed (${res.status}): ${msg}`);
    err.status = res.status;
    err.code = parsed?.code || rawErrObj?.code || '';
    throw err;
  }

  // 严格拦截动态端口被其他本地 HTTP 服务（如 SPA 静态页返回 200 HTML）复用时的非 JSON 假成功
  if (jsonParseFailed || contentType.includes('text/html') || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const snippet = trimmed.slice(0, 120).replace(/\s+/g, ' ');
    const err = new Error(`Client LS RPC ${serviceMethod} returned non-JSON payload: ${snippet || '<invalid>'}`);
    err.status = 502;
    err.code = 'invalid_ls_payload';
    throw err;
  }

  if (trajectory) loadMonitor.trajectory(false);
  if (memo && !memo.closed && bytes >= 65536 && bytes <= 4 * 1024 * 1024
    && retainedTrajectoryBytes + bytes <= TRAJECTORY_BUDGET && Array.isArray(parsed.trajectory?.steps)) {
    memo.last = { text, bytes, parsed };
    retainedTrajectoryBytes += bytes;
  }
  return parsed;
}

function isValidWorkspaceInfosPayload(ws) {
  if (!ws || typeof ws !== 'object' || Array.isArray(ws) || Object.prototype.hasOwnProperty.call(ws, 'raw')) {
    return false;
  }
  return Array.isArray(ws.workspaceInfos)
    || typeof ws.homeDirPath === 'string'
    || typeof ws.homeDirUri === 'string'
    || typeof ws.geminiDirUri === 'string';
}

/**
 * 从各种客户端版本可能返回的会话对象结构中提取有效会话 / Cascade ID。
 */
export function extractConversationId(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const candidates = [
    payload?.conversation?.id,
    payload?.conversation?.conversationId,
    payload?.conversation?.cascadeId,
    payload?.id,
    payload?.conversationId,
    payload?.cascadeId,
    payload?.trajectory?.cascadeId,
    payload?.trajectory?.trajectoryId,
  ];
  for (const val of candidates) {
    if (typeof val === 'string') {
      const s = val.trim();
      if (s && s.length <= 160 && !/\s/.test(s)) return s;
    }
  }
  return '';
}

/**
 * 解析 CreateConversation 报错文本中由客户端服务端返回的权威 `available models: ...` 列表。
 */
export function parseAvailableModelsFromError(errMessage) {
  const msg = String(errMessage || '');
  const match = msg.match(/available models:\s*([^\n(]+)/i);
  if (!match) return [];
  const seen = new Set();
  const out = [];
  for (const raw of match[1].split(',')) {
    const id = raw.trim();
    if (!id || !/^[A-Za-z0-9._:/-]+$/.test(id)) continue;
    if (id.toLowerCase() === 'gemini-pro-orchestrator-argon') continue;
    if (/-tiered-(?:low|medium|high|xhigh|max)$/i.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * 将模型 ID 美化为可读标题（供免 CLI 模式下动态探测到的公开版/新版模型卡片展示）。
 */
export function formatClientModelDisplayName(modelId) {
  const id = String(modelId || '').trim();
  const KNOWN = {
    'gemini-3.8-flash-tiered': 'Gemini 3.8 Flash',
    'gemini-3.5-flash-lite': 'Gemini 3.5 Flash Lite',
    'gemini-pro-orchestrator': 'Orchestrator (Carbon)',
    'gemini-pro-orchestrator-neon': 'Orchestrator (Neon)',
  };
  if (KNOWN[id]) return KNOWN[id];

  const effMatch = id.match(/^(.*?)-(low|medium|high|xhigh|max)$/i);
  const base = effMatch ? effMatch[1] : id;
  const eff = effMatch ? effMatch[2].toLowerCase() : '';
  const effCap = eff === 'xhigh' ? 'XHigh' : (eff ? eff[0].toUpperCase() + eff.slice(1) : '');

  let pretty = base
    .replace(/^claude-(opus|sonnet|haiku)-(\d+)-(\d+)$/i, (_, fam, maj, min) => `Claude ${fam[0].toUpperCase() + fam.slice(1)} ${maj}.${min}`)
    .replace(/^gemini-(\d+(?:\.\d+)?)-([a-z0-9-]+)$/i, (_, ver, rest) => {
      const words = rest.split('-').map((w) => w ? w[0].toUpperCase() + w.slice(1) : '').join(' ');
      return `Gemini ${ver} ${words}`;
    });
  if (pretty === base) {
    pretty = base
      .split('-')
      .map((w) => (w.toLowerCase() === 'gpt' || w.toLowerCase() === 'oss') ? w.toUpperCase() : (w ? w[0].toUpperCase() + w.slice(1) : ''))
      .join(' ');
  }
  return effCap ? `${pretty} (${effCap})` : pretty;
}

/**
 * 根据当前客户端已知的可用模型清单，将用户配置的模型归一化为客户端可接受的模型标识。
 */
export function resolveCompatibleClientLsModel(requestedModel, availableIds = []) {
  const req = String(requestedModel || '').trim();
  const hasList = Array.isArray(availableIds) && availableIds.length > 0;
  const lowerMap = new Map(hasList ? availableIds.map((id) => [id.toLowerCase(), id]) : []);

  if (!req) {
    if (hasList) {
      const nonOrch = availableIds.filter((id) => !/orchestrator/i.test(id));
      return nonOrch[0] || availableIds[0];
    }
    return 'flash';
  }
  if (req === 'flash' || req === 'pro' || req === 'flash_lite') {
    if (!hasList) return req;
    if (lowerMap.has(req)) return lowerMap.get(req);
  }

  if (hasList && lowerMap.has(req.toLowerCase())) {
    return lowerMap.get(req.toLowerCase());
  }

  // 兼容旧版 config 默认值 gemini-3.8-flash-medium / low / high
  if (/^gemini-3\.8-flash-(?:low|medium|high|xhigh)$/i.test(req)) {
    if (!hasList) return 'flash';
    if (lowerMap.has('gemini-3.8-flash-tiered')) return lowerMap.get('gemini-3.8-flash-tiered');
  }

  if (!hasList) return req;

  const lowReq = req.toLowerCase();
  const effMatch = lowReq.match(/-(low|medium|high|xhigh|max)$/);
  const wantEff = effMatch ? effMatch[1] : 'low';
  const nonOrch = availableIds.filter((id) => !/orchestrator/i.test(id));
  const pool = nonOrch.length > 0 ? nonOrch : availableIds;

  // 若列表同时存在公开版 3.1-pro 与 3-flash 路由且请求明确是高阶/轻量家族，保持标准别名兼容
  const hasGenericProAndFlash = pool.some((id) => /3\.1-pro/i.test(id)) && pool.some((id) => /3-flash/i.test(id));
  if (hasGenericProAndFlash) {
    const wantHighTier = /(?:opus|sonnet|pro|neon|carbon|hydrogen|orchestrator)/i.test(lowReq) && !/flash/i.test(lowReq);
    return wantHighTier ? 'pro' : 'flash';
  }

  // 针对仅开放单一模型家族（例如仅开放 4h / gemini-4-hydrogen-*）或已下架 3.8 的账号：
  // 严格从当前账号真实拥有的 pool 中挑选最匹配的真实模型 ID，绝不盲目返回不存在的 'flash' 别名！
  const pickWithEffort = (re) => pool.find((id) => re.test(id) && id.toLowerCase().endsWith(`-${wantEff}`))
    || pool.find((id) => re.test(id) && id.toLowerCase().endsWith('-low'))
    || pool.find((id) => re.test(id) && id.toLowerCase().endsWith('-medium'))
    || pool.find((id) => re.test(id));

  if (/flash/i.test(lowReq)) {
    return pickWithEffort(/flash/i)
      || pickWithEffort(/hydrogen/i)
      || pickWithEffort(/neon/i)
      || pickWithEffort(/carbon/i)
      || pool[0];
  }
  if (/hydrogen/i.test(lowReq)) return pickWithEffort(/hydrogen/i) || pickWithEffort(/gemini/i) || pool[0];
  if (/neon/i.test(lowReq)) return pickWithEffort(/neon/i) || pickWithEffort(/hydrogen/i) || pickWithEffort(/gemini/i) || pool[0];
  if (/carbon/i.test(lowReq)) return pickWithEffort(/carbon/i) || pickWithEffort(/hydrogen/i) || pickWithEffort(/gemini/i) || pool[0];
  if (/opus/i.test(lowReq)) return pickWithEffort(/opus/i) || pickWithEffort(/sonnet/i) || pool[0];
  if (/sonnet/i.test(lowReq)) return pickWithEffort(/sonnet/i) || pickWithEffort(/opus/i) || pool[0];

  return pool.find((id) => id.toLowerCase().endsWith(`-${wantEff}`)) || pool[0];
}

function slugifyModelLabel(label) {
  return String(label || '')
    .trim()
    .toLowerCase()
    .replace(/[\(\[（【]\s*(low|medium|high|xhigh|max)\s*[\)\]）】]/gi, '-$1')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * 按当前登录账号的真实订阅权限与客户端可见配置，剔除无权使用/被锁定的模型条目
 * （例如学生认证或免费档账号仅开放 4h / Gemini 4 Hydrogen 时，直接隐藏无权限的 Neon/Carbon/Claude 卡片）。
 */
export function filterAccessibleClientModels(rawConfigs = [], { userTeamsTier = '', allowedSortLabels = null } = {}) {
  const list = Array.isArray(rawConfigs) ? rawConfigs.filter((x) => x && typeof x === 'object') : [];
  if (list.length === 0) return [];

  const tier = String(userTeamsTier || '').trim();
  const sortSet = (allowedSortLabels instanceof Set && allowedSortLabels.size > 0) ? allowedSortLabels : null;
  const anyHasQuota = list.some((x) => x?.quotaInfo && typeof x.quotaInfo === 'object');

  const filtered = list.filter((item) => {
    // 1. 显式禁用、不可用、锁定或需要升级标记
    if (
      item.disabled === true
      || item.isDisabled === true
      || item.isUnavailable === true
      || item.hidden === true
      || item.locked === true
      || item.requiresUpgrade === true
      || item.isLocked === true
    ) {
      return false;
    }
    // 2. 账号订阅档位 (teamsTier) 严格匹配 allowedTiers
    if (tier && Array.isArray(item.allowedTiers) && item.allowedTiers.length > 0) {
      if (!item.allowedTiers.includes(tier)) return false;
    }
    // 3. 客户端推荐/可见菜单白名单 (clientModelSorts) 交叉核验
    const label = String(item.label || '').trim();
    if (sortSet && label && !sortSet.has(label)) {
      return false;
    }
    // 4. 若当前客户端下发了配额信息 (quotaInfo)，彻底缺失配额对象的条目视为未授权/隐藏模型
    if (anyHasQuota && (!item.quotaInfo || typeof item.quotaInfo !== 'object')) {
      return false;
    }
    return true;
  });

  // 安全兜底：极端旧版客户端若字段结构不同导致全部被滤空，则回退原列表防白屏
  return filtered.length > 0 ? filtered : list;
}

// 同一客户端的并发冷启动复用只读探测；强制刷新和不同的请求实现互不影响。
const catalogProbes = new WeakMap();
const mcpProbes = new WeakMap();
function shareStartupProbe(pending, endpoint, fetchImpl, load) {
  const hit = pending.get(endpoint);
  if (hit?.fetchImpl === fetchImpl) return hit.promise;
  const promise = load().finally(() => {
    if (pending.get(endpoint)?.promise === promise) pending.delete(endpoint);
  });
  pending.set(endpoint, { fetchImpl, promise });
  return promise;
}

/**
 * 纯只读获取并缓存运行中客户端的模型配置表（含底层 SendUserCascadeMessage 必需的 modelOrAlias）。
 * 自动结合 GetUserStatus 的订阅档位与 clientModelSorts / disabled / quotaInfo 过滤掉当前账号无权使用的模型。
 */
async function fetchClientCascadeModelCatalog(endpoint, { force = false, fetchImpl = fetch } = {}) {
  if (!endpoint) return { models: [], defaultModelOrAlias: null };
  const now = Date.now();
  if (!force && cachedProbedModels && cachedProbedAddress === endpoint.address && (now - cachedProbedAt) < PROBED_MODELS_TTL_MS) {
    return {
      models: cachedProbedModels.map((m) => ({ ...m })),
      defaultModelOrAlias: cachedDefaultModelOrAlias,
    };
  }

  const load = () => readModelCatalog(endpoint, fetchImpl);
  return force ? load() : shareStartupProbe(catalogProbes, endpoint, fetchImpl, load);
}

async function readModelCatalog(endpoint, fetchImpl) {
  try {
    const [cfg, userRes] = await Promise.all([
      callClientLsRpc(
        endpoint,
        'exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData',
        {},
        4000,
        fetchImpl
      ),
      callClientLsRpc(
        endpoint,
        'exa.language_server_pb.LanguageServerService/GetUserStatus',
        {},
        2500,
        fetchImpl
      ).catch(() => null),
    ]);

    const rawList = Array.isArray(cfg?.clientModelConfigs) ? cfg.clientModelConfigs : [];
    const userTeamsTier = String(
      userRes?.userStatus?.planStatus?.planInfo?.teamsTier
      || userRes?.planStatus?.planInfo?.teamsTier
      || ''
    ).trim();

    const sortLabels = new Set();
    if (Array.isArray(cfg?.clientModelSorts)) {
      for (const s of cfg.clientModelSorts) {
        for (const g of (Array.isArray(s?.groups) ? s.groups : [])) {
          for (const lbl of (Array.isArray(g?.modelLabels) ? g.modelLabels : [])) {
            const cleanLbl = String(lbl || '').trim();
            if (cleanLbl) sortLabels.add(cleanLbl);
          }
        }
      }
    }

    const list = filterAccessibleClientModels(rawList, {
      userTeamsTier,
      allowedSortLabels: sortLabels.size > 0 ? sortLabels : null,
    });
    const defaultMoa = (cfg?.defaultOverrideModelConfig?.modelOrAlias && typeof cfg.defaultOverrideModelConfig.modelOrAlias === 'object')
      ? cfg.defaultOverrideModelConfig.modelOrAlias
      : null;
    const seen = new Set();
    const models = [];
    for (const item of list) {
      const label = String(item?.label || '').trim();
      const rawId = String(item?.modelId || '').trim() || slugifyModelLabel(label);
      if (!rawId || !/^[A-Za-z0-9._:/-]+$/.test(rawId)) continue;
      if (rawId.toLowerCase() === 'gemini-pro-orchestrator-argon') continue;
      if (/-tiered-(?:low|medium|high|xhigh|max)$/i.test(rawId)) continue;
      if (seen.has(rawId)) continue;
      seen.add(rawId);
      const name = label || formatClientModelDisplayName(rawId);
      const modelOrAlias = (item?.modelOrAlias && typeof item.modelOrAlias === 'object') ? item.modelOrAlias : null;
      models.push({ id: rawId, name, modelOrAlias });
    }
    if (models.length > 0 || defaultMoa) {
      cachedProbedModels = models;
      cachedDefaultModelOrAlias = defaultMoa || models.find((m) => m.modelOrAlias)?.modelOrAlias || null;
      cachedProbedAddress = endpoint.address;
      cachedProbedAt = Date.now();
      return {
        models: models.map((m) => ({ ...m })),
        defaultModelOrAlias: cachedDefaultModelOrAlias,
      };
    }
  } catch {}
  return { models: [], defaultModelOrAlias: null };
}

/**
 * 为底层 SendUserCascadeMessage 解析客户端合法的 CascadeConfig（包含 plannerConfig.requestedModel）。
 * 解决 StartCascade 创建的新会话因未指定 plan_model 立即报 `Agent execution terminated due to error` 的问题。
 */
const CASCADE_CONFIG_CACHE = new Map(); // `${address}::${req}::${preferDefault}` -> { value, cachedAt, probedStamp }
const CASCADE_CONFIG_TTL_MS = 10 * 60_000;

export async function buildCascadeConfigForModel(endpoint, requestedModel, { preferDefault = false, fetchImpl = fetch } = {}) {
  const req = String(requestedModel || '').trim().toLowerCase();
  const addrKey = String(endpoint?.address || '');
  const cacheKey = `${addrKey}::${req}::${preferDefault ? '1' : '0'}`;
  if (addrKey && cachedProbedAddress === addrKey && cachedProbedAt > 0) {
    const hit = CASCADE_CONFIG_CACHE.get(cacheKey);
    if (hit && hit.probedStamp === cachedProbedAt && (Date.now() - hit.cachedAt) < CASCADE_CONFIG_TTL_MS) {
      return hit.value;
    }
  }
  const { models, defaultModelOrAlias } = await fetchClientCascadeModelCatalog(endpoint, { force: false, fetchImpl });
  let chosen = null;

  if (!preferDefault && models.length > 0) {
    // 1. 精确 ID 或归一化 slug 匹配
    chosen = models.find((m) => m.id.toLowerCase() === req || slugifyModelLabel(m.name) === req) || null;

    // 2. 兼容旧默认 gemini-3.8-flash-medium / 通用 flash / pro 别名及跨账号家族匹配
    if (!chosen && (req === 'flash' || req.includes('flash'))) {
      chosen = models.find((m) => /flash/i.test(m.id) && !/lite/i.test(m.id) && m.modelOrAlias)
        || models.find((m) => /flash/i.test(m.id) && m.modelOrAlias)
        || null;
    }
    if (!chosen && req.includes('opus')) {
      chosen = models.find((m) => /opus/i.test(m.id) && m.modelOrAlias) || null;
    }
    if (!chosen && req.includes('sonnet')) {
      chosen = models.find((m) => /sonnet/i.test(m.id) && m.modelOrAlias) || null;
    }
    if (!chosen && /(?:pro|neon|carbon|hydrogen|orchestrator)/i.test(req)) {
      const effMatch = req.match(/-(low|medium|high|xhigh|max)$/);
      const wantEff = effMatch ? effMatch[1] : 'medium';
      chosen = models.find((m) => m.id.toLowerCase().endsWith(`-${wantEff}`) && /gemini/i.test(m.id) && m.modelOrAlias)
        || models.find((m) => /(?:pro|neon|carbon|hydrogen)/i.test(m.id) && m.modelOrAlias)
        || null;
    }
  }

  const moa = chosen?.modelOrAlias || defaultModelOrAlias || models.find((m) => m.modelOrAlias)?.modelOrAlias || null;
  if (!moa) return null;

  const resolvedValue = {
    resolvedModelId: chosen?.id || requestedModel || 'default',
    cascadeConfig: {
      plannerConfig: {
        conversational: { agenticMode: true },
        requestedModel: moa,
      },
    },
  };
  if (addrKey) {
    CASCADE_CONFIG_CACHE.set(cacheKey, {
      value: resolvedValue,
      cachedAt: Date.now(),
      probedStamp: cachedProbedAt,
    });
    if (CASCADE_CONFIG_CACHE.size > 64) {
      const oldest = CASCADE_CONFIG_CACHE.keys().next().value;
      if (oldest) CASCADE_CONFIG_CACHE.delete(oldest);
    }
  }
  return resolvedValue;
}

/**
 * 纯只读探测运行中客户端真实支持的模型列表（通过 GetCascadeModelConfigData，零创建会话副作用）。
 */
export async function probeClientLsAvailableModels({ force = false, fetchImpl = fetch, homeDir = os.homedir() } = {}) {
  const endpoint = await discoverClientLanguageServer({ force, fetchImpl, homeDir });
  if (!endpoint) return [];
  const { models } = await fetchClientCascadeModelCatalog(endpoint, { force, fetchImpl });
  return models.map(({ id, name }) => ({ id, name }));
}

/**
 * 自动发现本机正在运行的 Google Antigravity 客户端 Language Server 端点。
 */
export async function discoverClientLanguageServer({ force = false, fetchImpl = fetch, homeDir = os.homedir() } = {}) {
  let state = discoveryByClient.get(fetchImpl);
  if (!state) {
    state = { pending: new Map(), cached: null };
    discoveryByClient.set(fetchImpl, state);
  }
  if (!force) {
    const pending = state.pending.get(homeDir);
    if (pending) return pending;
    const hit = state.cached;
    if (hit?.homeDir === homeDir && Date.now() - hit.at < (hit.endpoint ? ENDPOINT_TTL_MS : NEGATIVE_ENDPOINT_TTL_MS)) {
      return hit.endpoint;
    }
  }
  const probe = _discoverClientLanguageServerUncached({ fetchImpl, homeDir });
  state.pending.set(homeDir, probe);
  try {
    const endpoint = await probe;
    if (state.pending.get(homeDir) === probe) state.cached = { homeDir, endpoint, at: Date.now() };
    return endpoint;
  } finally {
    if (state.pending.get(homeDir) === probe) state.pending.delete(homeDir);
  }
}

// Check workspace availability in parallel, but consume results in the original
// priority order. Once a preferred Hub is confirmed, slower siblings cannot win.
async function selectClientBatch(batch, fetchImpl) {
  let live = 0;
  let settled = 0;
  let signal;
  const decided = new Promise(resolve => { signal = resolve; });
  const checks = batch.map(async cand => {
    try {
      const result = await callClientLsRpc(cand,
        'exa.language_server_pb.LanguageServerService/GetWorkspaceInfos', {}, 1200, fetchImpl);
      if (isValidWorkspaceInfosPayload(result)) {
        live++;
        return cand;
      }
    } catch {
      // Stale daemon entries are normal after a client restart.
    } finally {
      settled++;
      if (live === 2 || settled === batch.length) signal();
    }
    return null;
  });

  // A lone live client needs no extra ConversationService RPC.
  await decided;
  let first = null;
  for (const check of checks) {
    const cand = await check;
    if (!cand) continue;
    first ??= cand;
    if (live === 1) return first;
    try {
      const result = await callClientLsRpc(cand,
        'product.v1.ConversationService/ListConversations', { pageSize: 1 }, 1200, fetchImpl);
      if (Array.isArray(result?.conversations)) return cand;
    } catch {
      // Older clients may only support LanguageServerService.
    }
  }
  return first;
}

function readDaemonJsonCandidates(daemonDir, prod, seenAddresses, candidates) {
  let files = [];
  try {
    if (fs.existsSync(daemonDir)) {
      files = fs.readdirSync(daemonDir)
        .filter((f) => /\.json$/i.test(f))
        .map((f) => {
          const full = path.join(daemonDir, f);
          let mtime = 0;
          try { mtime = fs.statSync(full).mtimeMs; } catch {}
          const isHub = /^hub_/i.test(f) ? 1 : 0;
          return { full, mtime, prod, isHub };
        })
        .sort((a, b) => (b.isHub !== a.isHub ? b.isHub - a.isHub : b.mtime - a.mtime));
    }
  } catch {}

  for (const item of files.slice(0, 18)) {
    try {
      const raw = JSON.parse(fs.readFileSync(item.full, 'utf8'));
      const port = Number(raw?.httpPort);
      const csrfToken = String(raw?.csrfToken || '').trim();
      if (!Number.isInteger(port) || port <= 0 || !csrfToken) continue;
      if (raw?.pid && !isPidAlive(raw.pid)) continue;
      const address = `127.0.0.1:${port}`;
      if (seenAddresses.has(address)) continue;
      seenAddresses.add(address);
      candidates.push({
        address,
        csrfToken,
        pid: Number(raw.pid) || null,
        lsVersion: String(raw.lsVersion || ''),
        product: item.prod,
        source: 'daemon-hub',
      });
    } catch {}
  }
}

async function discoverStandaloneLs(seenAddresses) {
  const extra = [];
  const pushCand = (port, csrfToken, pid, source = 'live-proc') => {
    const numPort = Number(port);
    if (!Number.isInteger(numPort) || numPort <= 0 || numPort > 65535 || !csrfToken) return;
    const address = `127.0.0.1:${numPort}`;
    if (seenAddresses.has(address)) return;
    seenAddresses.add(address);
    extra.push({
      address,
      csrfToken,
      pid: Number(pid) || null,
      lsVersion: '',
      product: 'antigravity',
      source,
    });
  };

  try {
    if (process.platform === 'win32') {
      const psCmd = "Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'language_server*' } | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress";
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psCmd], {
        timeout: 2200,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      });
      const rawList = stdout && stdout.trim() ? JSON.parse(stdout.trim()) : [];
      const procs = Array.isArray(rawList) ? rawList : [rawList];
      const byPid = new Map();
      for (const item of procs) {
        const pid = Number(item?.ProcessId);
        const cmd = String(item?.CommandLine || '');
        const tokMatch = cmd.match(/--csrf_token(?:=|\s+)([A-Za-z0-9_-]+)/);
        if (!pid || !tokMatch) continue;
        const appDirMatch = cmd.match(/--app_data_dir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/);
        const appDir = appDirMatch ? (appDirMatch[1] || appDirMatch[2] || appDirMatch[3]) : '';
        if (appDir) {
          readDaemonJsonCandidates(path.join(appDir, 'daemon'), 'antigravity', seenAddresses, extra);
        }
        const portMatch = cmd.match(/--server_port(?:=|\s+)(\d+)/);
        if (portMatch) pushCand(portMatch[1], tokMatch[1], pid);
        byPid.set(pid, tokMatch[1]);
      }
      if (byPid.size > 0) {
        const { stdout: nsOut } = await execFileAsync('netstat.exe', ['-ano', '-p', 'tcp'], {
          timeout: 1800,
          windowsHide: true,
          maxBuffer: 2 * 1024 * 1024,
        });
        for (const line of String(nsOut || '').split(/\r?\n/)) {
          const m = line.trim().match(/^TCP\s+(?:127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d+)\s+(?:0\.0\.0\.0|\*|\[::1?\]):0\s+\S+\s+(\d+)$/i);
          if (!m) continue;
          const tok = byPid.get(Number(m[2]));
          if (tok) pushCand(m[1], tok, Number(m[2]));
        }
      }
    } else {
      const { stdout } = await execFileAsync('ps', ['-ww', '-axo', 'pid=,command='], {
        timeout: 1500,
        maxBuffer: 2 * 1024 * 1024,
      });
      const byPid = new Map();
      for (const line of String(stdout || '').split('\n')) {
        if (!/language_server/i.test(line)) continue;
        const pidMatch = line.trim().match(/^(\d+)\s+(.*)$/);
        if (!pidMatch) continue;
        const pid = Number(pidMatch[1]);
        const cmd = pidMatch[2];
        const tokMatch = cmd.match(/--csrf_token(?:=|\s+)([A-Za-z0-9_-]+)/);
        if (!pid || !tokMatch) continue;
        const appDirMatch = cmd.match(/--app_data_dir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/);
        const appDir = appDirMatch ? (appDirMatch[1] || appDirMatch[2] || appDirMatch[3]) : '';
        if (appDir) {
          readDaemonJsonCandidates(path.join(appDir, 'daemon'), 'antigravity', seenAddresses, extra);
        }
        const portMatch = cmd.match(/--server_port(?:=|\s+)(\d+)/);
        if (portMatch) pushCand(portMatch[1], tokMatch[1], pid);
        byPid.set(pid, tokMatch[1]);
      }
      if (byPid.size > 0) {
        const pidArg = Array.from(byPid.keys()).join(',');
        let lsofOut = '';
        for (const bin of ['lsof', '/usr/sbin/lsof']) {
          try {
            const res = await execFileAsync(bin, ['-Pan', '-p', pidArg, '-iTCP', '-sTCP:LISTEN'], {
              timeout: 1500,
              maxBuffer: 1024 * 1024,
            });
            lsofOut = String(res.stdout || '');
            if (lsofOut) break;
          } catch {}
        }
        for (const line of lsofOut.split('\n')) {
          const cols = line.trim().split(/\s+/);
          if (cols.length < 9) continue;
          const pid = Number(cols[1]);
          const tok = byPid.get(pid);
          if (!tok) continue;
          const addrField = cols.slice(8).join(' ');
          const pm = addrField.match(/(?:127\.0\.0\.1|localhost|\*|\[::1?\]):(\d+)/i);
          if (pm) pushCand(pm[1], tok, pid);
        }
      }
    }
  } catch {}
  return extra.slice(0, 12);
}

async function _discoverClientLanguageServerUncached({ fetchImpl = fetch, homeDir = os.homedir() } = {}) {
  const candidates = [];
  const seenAddresses = new Set();
  const geminiRoots = resolveGeminiRootDirs(homeDir);

  // 1. 扫描多账号/多 Profile 客户端守护目录 <geminiRoot>/{antigravity,antigravity-ide}/daemon/*.json
  for (const geminiRoot of geminiRoots) {
    for (const prod of DAEMON_PRODUCT_DIRS) {
      readDaemonJsonCandidates(path.join(geminiRoot, prod, 'daemon'), prod, seenAddresses, candidates);
    }
  }

  // 2. 回退读取 Sidecar 宿主注入的环境变量
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    const envAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS).trim();
    if (!seenAddresses.has(envAddr)) {
      seenAddresses.add(envAddr);
      candidates.push({
        address: envAddr,
        csrfToken: String(process.env.ANTIGRAVITY_CSRF_TOKEN).trim(),
        pid: null,
        lsVersion: '',
        product: 'antigravity',
        source: 'sidecar-env',
      });
    }
  }

  const BATCH_SIZE = 4;
  for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
    const endpoint = await selectClientBatch(candidates.slice(i, i + BATCH_SIZE), fetchImpl);
    if (endpoint) return endpoint;
  }

  // 3. 兼容 --standalone 模式无 hub_*.json 的新版客户端：仅在真实本机环境探测运行中的 language_server 进程
  const isRealHost = fetchImpl === fetch && homeDir && path.resolve(homeDir) === path.resolve(os.homedir());
  if (isRealHost) {
    const liveCands = await discoverStandaloneLs(seenAddresses);
    for (let i = 0; i < liveCands.length; i += BATCH_SIZE) {
      const endpoint = await selectClientBatch(liveCands.slice(i, i + BATCH_SIZE), fetchImpl);
      if (endpoint) return endpoint;
    }
  }
  return null;
}

const registeredCatConvMemoryByDir = new Map(); // absStateDir -> Set<cid>
const registeredCatConvPersistedByDir = new Map(); // absStateDir -> Set<cid>

function writeClientLsRegistryAtomically(absDir, regFile, conversationIds) {
  const tmp = `${regFile}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(absDir, { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify({ updatedAt: Date.now(), conversationIds }, null, 2)}\n`, 'utf8');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.renameSync(tmp, regFile);
        registeredCatConvPersistedByDir.set(absDir, new Set(conversationIds));
        return true;
      } catch (renErr) {
        const code = String(renErr?.code || '');
        if (attempt < 2 && (code === 'EPERM' || code === 'EBUSY')) {
          const end = Date.now() + 20 * (attempt + 1);
          while (Date.now() < end) {}
          continue;
        }
        throw renErr;
      }
    }
  } catch {
    // 并发写锁或只读环境下不阻塞主会话流程
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
  return false;
}

/**
 * 将猫猫会话 ID 登记到 state/client-ls-registry.json，供插件级 PreToolUse 钩子毫秒级识别。
 */
export function registerCatClientConversation(stateDir, conversationId) {
  const cid = String(conversationId || '').trim();
  if (!stateDir || !cid) return;
  const absDir = path.resolve(String(stateDir));
  let memSet = registeredCatConvMemoryByDir.get(absDir);
  if (!memSet) {
    memSet = new Set();
    registeredCatConvMemoryByDir.set(absDir, memSet);
  }
  memSet.add(cid);
  const regFile = path.join(absDir, 'client-ls-registry.json');
  const persistedSet = registeredCatConvPersistedByDir.get(absDir);
  if (persistedSet && persistedSet.has(cid) && fs.existsSync(regFile)) {
    return;
  }
  let diskList = [];
  try {
    if (fs.existsSync(regFile)) {
      const parsed = JSON.parse(fs.readFileSync(regFile, 'utf8'));
      if (Array.isArray(parsed?.conversationIds)) diskList = parsed.conversationIds;
    }
  } catch {}
  const merged = [...new Set([...diskList, ...memSet])];
  if (merged.length > 500) {
    const trimmed = merged.slice(-500);
    merged.length = 0;
    merged.push(...trimmed);
    const keepSet = new Set(trimmed);
    for (const oldId of [...memSet]) {
      if (!keepSet.has(oldId)) memSet.delete(oldId);
    }
  }
  const shouldWrite = !diskList.includes(cid) || merged.length !== diskList.length;
  if (shouldWrite) {
    writeClientLsRegistryAtomically(absDir, regFile, merged);
  } else {
    registeredCatConvPersistedByDir.set(absDir, new Set(merged));
  }
}

/**
 * 从内存登记集合与 state/client-ls-registry.json 中原子移除指定会话 ID，
 * 确保 /agy 远程任务接管预热会话或执行原生任务时绝不被 client-guard.mjs 误判为群聊沙盒，
 * 且后续猫猫聊天写盘时不会从内存缓存中将其“死灰复燃”。
 */
export function unregisterCatClientConversation(stateDir, conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid) return false;
  for (const set of registeredCatConvMemoryByDir.values()) set.delete(cid);
  for (const set of registeredCatConvPersistedByDir.values()) set.delete(cid);
  if (!stateDir) return false;
  const absDir = path.resolve(String(stateDir));
  const regFile = path.join(absDir, 'client-ls-registry.json');
  if (!fs.existsSync(regFile)) return false;
  let diskList = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(regFile, 'utf8'));
    if (Array.isArray(parsed?.conversationIds)) diskList = parsed.conversationIds;
  } catch {
    return false;
  }
  if (!diskList.includes(cid)) return false;
  const filtered = diskList.filter((x) => x !== cid);
  return writeClientLsRegistryAtomically(absDir, regFile, filtered);
}

const RESOLVED_TRANSCRIPT_PATHS = new Map(); // `${homeDir}::${conversationId}` -> absFullFilePath
const UNSUPPORTED_CONV_SERVICE_ADDRS = new Set(); // endpoint.address without ConversationService
const TRAJECTORY_BASELINE_CACHE = new Map(); // `${endpoint.address}::${convId}` -> { rawLen, updatedAt }
const TRAJECTORY_BASELINE_TTL_MS = 30 * 60_000;

function rememberTrajectoryBaseline(address, convId, rawLen) {
  if (!address || !convId || !(rawLen > 0)) return;
  const key = `${address}::${convId}`;
  TRAJECTORY_BASELINE_CACHE.delete(key);
  TRAJECTORY_BASELINE_CACHE.set(key, {
    rawLen,
    updatedAt: Date.now(),
  });
  while (TRAJECTORY_BASELINE_CACHE.size > 96) {
    const oldestKey = TRAJECTORY_BASELINE_CACHE.keys().next().value;
    if (!oldestKey) break;
    TRAJECTORY_BASELINE_CACHE.delete(oldestKey);
  }
}

function forgetTrajectoryBaseline(address, convId) {
  if (!address || !convId) return;
  TRAJECTORY_BASELINE_CACHE.delete(`${address}::${convId}`);
}

function isUnsupportedConvServiceError(err) {
  const code = Number(err?.status) || 0;
  const msg = String(err?.message || '');
  return code === 501 || /unimplemented|unknown service|unknown method/i.test(msg);
}

function resolveTranscriptFile(conversationId, homeDir = os.homedir()) {
  const cacheKey = `${homeDir}::${conversationId}`;
  const cachedFull = RESOLVED_TRANSCRIPT_PATHS.get(cacheKey);
  if (cachedFull) return cachedFull;
  for (const geminiRoot of resolveGeminiRootDirs(homeDir)) {
    for (const prod of DAEMON_PRODUCT_DIRS) {
      const full = path.join(geminiRoot, prod, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
      if (fs.existsSync(full)) {
        RESOLVED_TRANSCRIPT_PATHS.set(cacheKey, full);
        if (RESOLVED_TRANSCRIPT_PATHS.size > 96) {
          const oldest = RESOLVED_TRANSCRIPT_PATHS.keys().next().value;
          if (oldest) RESOLVED_TRANSCRIPT_PATHS.delete(oldest);
        }
        return full;
      }
      const compact = path.join(geminiRoot, prod, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
      if (fs.existsSync(compact)) return compact;
    }
  }
  return '';
}

const TRANSCRIPT_TAIL_CACHE = new Map();
const TRANSCRIPT_COLD_READS = new Map(); // 同一文件的续聊基线最多一个异步读
const TRANSCRIPT_CHUNK_BYTES = 128 * 1024;

function rememberTranscript(file, state) {
  TRANSCRIPT_TAIL_CACHE.set(file, state);
  if (TRANSCRIPT_TAIL_CACHE.size > 48) {
    const oldest = TRANSCRIPT_TAIL_CACHE.keys().next().value;
    if (oldest) TRANSCRIPT_TAIL_CACHE.delete(oldest);
  }
  return state;
}

function appendTranscriptChunk(state, bytes, final) {
  // 只在真实文件尾尝试解析无换行的最后一条。分片可能落在 UTF-8 字符或 JSON 行中间。
  const lines = state.decoder.write(bytes).split('\n');
  if (state.fragments.length && (final || lines.length > 1)) {
    lines[0] = state.fragments.join('') + lines[0];
    state.fragments.length = 0;
  }
  const tail = lines.pop() ?? '';
  if (final) lines.push(tail);
  else if (tail) state.fragments.push(tail);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed);
      const step = Number(entry?.step_index);
      state.maxStep = Math.max(state.maxStep, Number.isFinite(step) ? step : state.entries.length);
      state.entries.push(entry);
    } catch {
      if (final && i === lines.length - 1) state.fragments.push(tail);
    }
  }
  state.byteOffset += bytes.length;
}

function sameTranscript(state, stat) {
  return state.dev === stat.dev && state.ino === stat.ino;
}

// 仅冷续聊（含截断或文件轮换）走异步分片，避免一次性在主线程读、解码、解析整份历史。
// 同步观察器和轮询仍读取原数组；未读完、取消或过期的快照一律不发布。
async function loadColdTranscript(file, state, size, previous, cancelled) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    const buf = Buffer.allocUnsafe(TRANSCRIPT_CHUNK_BYTES);
    while (state.byteOffset < size) {
      if (cancelled()) return null;
      const length = Math.min(buf.length, size - state.byteOffset);
      const { bytesRead } = await handle.read(buf, 0, length, state.byteOffset);
      if (cancelled()) return null;
      if (!bytesRead) return false;
      appendTranscriptChunk(state, buf.subarray(0, bytesRead), state.byteOffset + bytesRead === size);
    }
  } catch {
    return null;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
  if (cancelled()) return null;
  let latest;
  try { latest = fs.statSync(file, { throwIfNoEntry: false }); } catch {}
  if (!latest || !sameTranscript(state, latest) || latest.size !== size
      || latest.mtimeMs !== state.mtimeMs || latest.ctimeMs !== state.ctimeMs
      || TRANSCRIPT_TAIL_CACHE.get(file) !== previous) return false;
  return rememberTranscript(file, state);
}

function readTranscriptState(conversationId, homeDir, cancelled = null, retry = true) {
  const file = resolveTranscriptFile(conversationId, homeDir);
  // 无磁盘客户端每拍都会探测一次，缺文件是正常结果，无需创建异常栈。
  if (!file) return null;
  let stat;
  try { stat = fs.statSync(file, { throwIfNoEntry: false }); } catch {}
  if (!stat) {
    TRANSCRIPT_TAIL_CACHE.delete(file);
    RESOLVED_TRANSCRIPT_PATHS.delete(`${homeDir}::${conversationId}`);
    return null;
  }
  const { size, mtimeMs, ctimeMs, dev, ino } = stat;
  const previous = TRANSCRIPT_TAIL_CACHE.get(file);
  let state = previous;
  if (state && sameTranscript(state, stat) && size === state.byteOffset
      && state.mtimeMs === mtimeMs && state.ctimeMs === ctimeMs) return state;

  if (!state || !sameTranscript(state, stat) || size <= state.byteOffset) {
    state = { dev, ino, mtimeMs, ctimeMs, byteOffset: 0, decoder: new StringDecoder('utf8'), fragments: [], entries: [], maxStep: -1 };
    if (cancelled && size >= TRANSCRIPT_CHUNK_BYTES * 2) {
      const pending = TRANSCRIPT_COLD_READS.get(file);
      if (pending) {
        // 不继承另一回合的取消；等待后重新核对最新文件与缓存。
        return pending.then(() => cancelled() ? null : readTranscriptState(conversationId, homeDir, cancelled, retry));
      }
      const load = loadColdTranscript(file, state, size, previous, cancelled)
        .finally(() => TRANSCRIPT_COLD_READS.delete(file));
      TRANSCRIPT_COLD_READS.set(file, load);
      return load.then(result => {
        if (result !== false || cancelled()) return result || null;
        // 异步读取期间文件被替换，至多重取一次；不能把旧历史当本轮回复。
        if (!retry) throw new Error('客户端会话日志正在变化，请稍后重试');
        return readTranscriptState(conversationId, homeDir, cancelled, false);
      });
    }
  }
  const delta = size - state.byteOffset;
  if (delta > 0) {
    let fd = -1;
    try {
      fd = fs.openSync(file, 'r');
      const buf = Buffer.allocUnsafe(delta);
      let readTotal = 0;
      while (readTotal < delta) {
        const n = fs.readSync(fd, buf, readTotal, delta - readTotal, state.byteOffset + readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      appendTranscriptChunk(state, buf.subarray(0, readTotal), true);
    } catch {
      return state;
    } finally {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }
  state.mtimeMs = mtimeMs;
  state.ctimeMs = ctimeMs;
  return rememberTranscript(file, state);
}

function readTranscriptEntries(conversationId, homeDir = os.homedir()) {
  return readTranscriptState(conversationId, homeDir)?.entries ?? [];
}

/**
 * 为免 CLI 模式会话挂载基于 fs.watch 的日志落盘事件驱动唤醒器，
 * 将磁盘 transcript_full.jsonl 的增量捕获延迟从固定 130ms 轮询压至 5ms 以内。
 */
export function createTranscriptFileWatcher(conversationId, homeDir = os.homedir()) {
  const cid = String(conversationId || '').trim();
  const watched = new Map();
  let closed = false;
  let dirty = false;
  let wakeResolver = null;
  let errors = 0;

  const notifyChange = () => {
    if (closed) return;
    if (wakeResolver) {
      const fn = wakeResolver;
      wakeResolver = null;
      fn('fs_event');
    } else {
      dirty = true;
    }
  };

  const drop = (target, w) => {
    if (watched.get(target) !== w) return;
    watched.delete(target);
    try { w.close(); } catch {}
  };
  const watchTarget = (target, filter = null) => {
    if (closed || watched.has(target)) return watched.has(target);
    if (!fs.existsSync(target)) return false;
    try {
      const w = fs.watch(target, { persistent: false }, (eventType, filename) => {
        if (closed || watched.get(target) !== w) return;
        if (filter && filename && !filter(String(filename))) return;
        if (eventType === 'rename' && !filter) drop(target, w);
        if (filter || eventType === 'rename') tryAttachWatchers();
        notifyChange();
      });
      w.on('error', () => {
        if (closed || watched.get(target) !== w) return;
        errors++;
        // On Windows the OS can invalidate a directory handle. Clear the entry so
        // the next bounded attach pass can watch the new directory at the same path.
        drop(target, w);
      });
      w.on('close', () => {
        if (watched.get(target) === w) watched.delete(target);
      });
      w.unref?.();
      watched.set(target, w);
      return true;
    } catch {
      errors++;
      return false;
    }
  };

  const logDirs = resolveGeminiRootDirs(homeDir).flatMap((geminiRoot) =>
    DAEMON_PRODUCT_DIRS.map((prod) => path.join(geminiRoot, prod, 'brain', cid, '.system_generated', 'logs')));
  const transcriptName = name => /^(?:transcript_full|transcript)\.jsonl$/i.test(name);
  let nextAttachAt = 0;
  const tryAttachWatchers = (fromTimer = false) => {
    if (closed || !cid || (fromTimer && Date.now() < nextAttachAt)) return;
    nextAttachAt = Date.now() + 500;
    for (const dir of logDirs) {
      if (watchTarget(dir, transcriptName) || fs.existsSync(dir)) {
        for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) watchTarget(path.join(dir, name));
        continue;
      }
      // During the first reply the log directory may not exist yet. Watch only
      // this conversation's own parent and only its expected next component.
      // Do not monitor the brain directory or another conversation.
      const generated = path.dirname(dir);
      if (!watchTarget(generated, name => /^logs$/i.test(name))) {
        watchTarget(path.dirname(generated), name => /^\.system_generated$/i.test(name));
      }
    }
  };

  tryAttachWatchers();

  return {
    // RPC 完成时仅打断当前等待，不污染下一拍文件变更标记。
    wakeForRpc() { wakeResolver?.('rpc'); },
    get errorCount() { return errors; },
    wait(timeoutMs = 55) {
      const ms = Math.max(5, Number(timeoutMs) || 55);
      if (closed) return Promise.resolve('closed');
      tryAttachWatchers(true);
      if (dirty) {
        dirty = false;
        return Promise.resolve('fs_event');
      }
      return new Promise((resolve) => {
        let timer = null;
        const done = (reason) => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (wakeResolver === onFsWake) wakeResolver = null;
          resolve(reason);
        };
        const onFsWake = (reason) => done(reason || 'fs_event');
        wakeResolver = onFsWake;
        timer = setTimeout(() => done('timeout'), ms);
      });
    },
    close() {
      if (closed) return;
      closed = true;
      if (wakeResolver) {
        const fn = wakeResolver;
        wakeResolver = null;
        fn('closed');
      }
      for (const [target, w] of watched) drop(target, w);
    },
  };
}

/**
 * 将 GetCascadeTrajectory 内存步骤转换为与 transcript_full.jsonl 一致的统一条目结构，
 * 供未生成磁盘 transcript 日志的客户端版本（如 StartCascade 模式或经典版 IDE）无缝解析。
 */
export function convertTrajectoryStepsToEntries(steps) {
  if (!Array.isArray(steps)) return [];
  const entries = [];
  for (const [idx, step] of steps.entries()) {
    if (!step || (step.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' && /RUNNING|GENERATING/i.test(step.status || ''))) continue;
    const entry = trajectoryEntry(step, idx);
    if (entry) entries.push(entry);
  }
  return entries;
}

export function createTrajectoryReader(baseline = 0) {
  // 原始 steps 含用户输入、内部步骤和未完成的响应，不能用已转换的条目数作为偏移。
  let next = baseline;
  let progressed = false;
  let scanned = 0;
  const pendingTools = [];
  const unfinished = step => /RUNNING|GENERATING|WAITING|PENDING|REQUIRES_APPROVAL/i.test(step.status || '');
  function read(steps) {
    const entries = [];
    if (!Array.isArray(steps)) return entries;
    // 工具回执按调用顺序配对。等待前一项时，后续已完成的模型回复仍可独立送达。
    while (pendingTools.length) {
      const idx = pendingTools[0];
      const step = steps[idx];
      if (!step) break;
      scanned += 1;
      if (unfinished(step)) break;
      pendingTools.shift();
      if (TOOL_STEP_TYPES.has(step.type)) entries.push(trajectoryEntry(step, idx));
    }
    for (; next < steps.length; next += 1) {
      const step = steps[next];
      if (!step || typeof step !== 'object') continue;
      scanned += 1;
      const type = step.type;
      if (type === 'CORTEX_STEP_TYPE_USER_INPUT') continue;
      if (TOOL_STEP_TYPES.has(type) && (pendingTools.length || unfinished(step))) {
        pendingTools.push(next);
        continue;
      }
      // 生成中的回答会在原索引更新；若已有下一条模型回复或错误，跳过被取代的草稿。
      if (type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' && unfinished(step)) {
        let superseded = false;
        for (let i = next + 1; i < steps.length; i += 1) {
          const later = steps[i]?.type;
          if (later === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' || later === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') {
            superseded = true;
            break;
          }
        }
        if (!superseded) break;
        continue;
      }
      const entry = trajectoryEntry(step, next);
      if (entry) entries.push(entry);
    }
    if (entries.length) progressed = true;
    return entries;
  }
  return {
    read,
    get next() { return next; },
    get progressed() { return progressed; },
    get scanned() { return scanned; },
  };
}

const TOOL_STEP_TYPES = new Set([
  'CORTEX_STEP_TYPE_MCP_TOOL', 'CORTEX_STEP_TYPE_GENERIC', 'CORTEX_STEP_TYPE_RUN_COMMAND',
  'CORTEX_STEP_TYPE_VIEW_FILE', 'CORTEX_STEP_TYPE_CODE_ACTION',
]);

function trajectoryEntry(step, idx) {
  const rawType = step.type;
  if (rawType === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
    const pr = step.plannerResponse || {};
    const meta = step.metadata || {};
    const mu = meta.modelUsage || {};
    const rawCalls = Array.isArray(pr.toolCalls) ? pr.toolCalls : [];
    const toolCalls = rawCalls.map((tc) => {
      let parsedArgs = {};
      if (tc?.argumentsJson && typeof tc.argumentsJson === 'string') {
        try { parsedArgs = JSON.parse(tc.argumentsJson); } catch {}
      } else if (tc?.args && typeof tc.args === 'object') {
        parsedArgs = tc.args;
      }
      return {
        id: String(tc?.id || ''),
        name: String(tc?.name || tc?.toolName || ''),
        args: parsedArgs,
      };
    });
    return {
      type: 'PLANNER_RESPONSE',
      step_index: idx,
      model: String(meta.generatorModel || mu.model || ''),
      thinking: typeof pr.thinking === 'string' ? pr.thinking : '',
      content: typeof pr.modifiedResponse === 'string' && pr.modifiedResponse
        ? pr.modifiedResponse
        : (typeof pr.response === 'string' ? pr.response : ''),
      tool_calls: toolCalls,
      input_tokens: Number(mu.inputTokens || mu.promptTokens || 0) || 0,
      cache_read_tokens: Number(mu.cacheReadInputTokens || mu.cachedTokens || 0) || 0,
      cacheKnown: (mu.cacheReadInputTokens ?? mu.cachedTokens) != null,
      output_tokens: Number(mu.outputTokens || mu.completionTokens || 0) || 0,
    };
  } else if (rawType === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') {
    const errObj = step.errorMessage?.error || step.errorMessage || step.error || {};
    const msg = formatCascadeErrorMessage(errObj);
    return {
      type: 'ERROR_MESSAGE',
      step_index: idx,
      error: msg,
    };
  } else if (TOOL_STEP_TYPES.has(rawType)) {
    const isErr = String(step.status || '').includes('ERROR') || String(step.status || '').includes('FAILED');
    return {
      type: 'GENERIC',
      step_index: idx,
      status: isErr ? 'ERROR' : 'DONE',
      content: isErr ? 'Encountered error in tool execution' : '{"ok":true}',
    };
  }
  return null;
}

export function formatCascadeErrorMessage(errInput) {
  if (!errInput) return '';
  if (typeof errInput === 'string') return errInput.trim();
  const errObj = errInput?.error && typeof errInput.error === 'object' ? errInput.error : errInput;
  const userMsg = String(errObj?.userErrorMessage || '').trim();
  const detailMsg = String(
    errObj?.shortError
    || errObj?.modelErrorMessage
    || errObj?.message
    || (typeof errObj?.fullError === 'string' ? errObj.fullError.split('\n')[0] : '')
    || ''
  ).trim();
  const codeSuffix = errObj?.errorCode !== undefined && errObj?.errorCode !== null && errObj?.errorCode !== 0
    ? ` [code=${errObj.errorCode}]`
    : '';
  if (detailMsg && userMsg && detailMsg !== userMsg && !userMsg.includes(detailMsg)) {
    return `${userMsg} (${detailMsg})${codeSuffix}`;
  }
  return `${detailMsg || userMsg}${codeSuffix}`.trim();
}

function mapCascadeRunStatus(cascadeStatus) {
  const s = String(cascadeStatus || '').toUpperCase();
  if (!s) return '';
  if (s.includes('RUNNING') || s.includes('QUEUED') || s.includes('STARTING')) return 'RUN_STATE_RUNNING';
  if (s.includes('IDLE') || s.includes('DONE') || s.includes('COMPLETED') || s.includes('CANCEL') || s.includes('ERROR')) {
    return 'RUN_STATE_IDLE';
  }
  return '';
}

/**
 * 判断轨迹当前是否正处于「等待用户在客户端点击权限审批 / 确认」的阻塞态。
 */
export function detectCascadeWaitingApproval(trajRes) {
  const topStatus = String(trajRes?.status || trajRes?.trajectory?.status || '').toUpperCase();
  if (topStatus.includes('WAITING_FOR_USER') || topStatus.includes('WAITING_FOR_APPROVAL')) {
    return true;
  }
  const steps = Array.isArray(trajRes?.trajectory?.steps) ? trajRes.trajectory.steps : [];
  for (let i = Math.max(0, steps.length - 5); i < steps.length; i += 1) {
    const step = steps[i];
    if (!step || step.type === 'CORTEX_STEP_TYPE_USER_INPUT') continue;
    const st = String(step.status || '').toUpperCase();
    if (st.includes('WAITING') || st.includes('PENDING_APPROVAL') || st.includes('REQUIRES_APPROVAL')) {
      return true;
    }
  }
  return false;
}

let cachedOnebotMcp = {
  address: '',
  serverName: 'agy-hakimipara_onebot',
  ready: false,
  checkedAt: 0,
};

const DEFAULT_ONEBOT_SERVER = 'agy-hakimipara_onebot';
const ONEBOT_MCP_CHECK_TTL_MS = 3 * 60 * 1000;

/**
 * 探测并确保客户端 Language Server 上的 OneBot MCP 服务已就绪。
 * 解决初次安装/配置插件后客户端尚未刷新 MCP 列表，导致群聊会话中 call_mcp_tool 无法执行的问题。
 */
export async function ensureOnebotMcpReady(endpoint, { fetchImpl = fetch, log = () => {}, forceRefresh = false } = {}) {
  if (!endpoint?.address) {
    return { serverName: DEFAULT_ONEBOT_SERVER, ready: false, refreshed: false };
  }
  const now = Date.now();
  if (
    !forceRefresh
    && cachedOnebotMcp.address === endpoint.address
    && cachedOnebotMcp.ready
    && (now - cachedOnebotMcp.checkedAt) < ONEBOT_MCP_CHECK_TTL_MS
  ) {
    return { serverName: cachedOnebotMcp.serverName, ready: true, refreshed: false };
  }

  const load = () => probeOnebotMcp(endpoint, fetchImpl, log, forceRefresh);
  return forceRefresh ? load() : shareStartupProbe(mcpProbes, endpoint, fetchImpl, load);
}

async function probeOnebotMcp(endpoint, fetchImpl, log, forceRefresh) {
  let serverName = cachedOnebotMcp.address === endpoint.address ? cachedOnebotMcp.serverName : DEFAULT_ONEBOT_SERVER;
  let ready = false;
  let refreshed = false;

  try {
    const res = await callClientLsRpc(
      endpoint,
      'exa.language_server_pb.LanguageServerService/GetMcpServerStates',
      {},
      4000,
      fetchImpl
    );
    const states = Array.isArray(res?.states) ? res.states : [];
    const match = states.find((s) => {
      const orig = String(s?.spec?.originalServerName || '').trim().toLowerCase();
      const name = String(s?.spec?.serverName || '').trim();
      return orig === 'onebot' || /(?:^|[_:/-])onebot$/i.test(name);
    });
    if (match?.spec?.serverName) {
      serverName = String(match.spec.serverName).trim();
    }
    const status = String(match?.status || '');
    const toolCount = Array.isArray(match?.tools) ? match.tools.length : 0;
    ready = Boolean(match) && status === 'MCP_SERVER_STATUS_READY' && toolCount > 0;

    if (!ready || forceRefresh) {
      log(`[client-ls] 检测到 OneBot MCP (${serverName}) ${forceRefresh ? '需要刷新' : `未就绪 (${status || 'missing'}, tools=${toolCount})`}，正在自动刷新客户端 MCP…`);
      try {
        await callClientLsRpc(
          endpoint,
          'exa.language_server_pb.LanguageServerService/RefreshMcpServers',
          { serverName },
          6000,
          fetchImpl
        );
        refreshed = true;
      } catch (refErr) {
        log(`[client-ls] 自动刷新 MCP (${serverName}) 失败: ${refErr?.message ?? refErr}`);
      }
    }
  } catch {
    // 兼容旧版或不支持 GetMcpServerStates 的测试/客户端环境，静默回退默认服务名
  }

  cachedOnebotMcp = {
    address: endpoint.address,
    serverName,
    ready: ready || refreshed,
    checkedAt: Date.now(),
  };
  return { serverName, ready: ready || refreshed, refreshed };
}

/**
 * 免 CLI 模式第 16 轮预洗阶段调用的环境预热：
 * 提前热好 Language Server 端点缓存、OneBot MCP 状态缓存与模型目录缓存，消除第 21 轮换会话新建时的前置探测往返。
 */
export async function prewarmClientLsSessionEnv({ fetchImpl = fetch, homeDir = os.homedir(), log = () => {} } = {}) {
  const endpoint = await discoverClientLanguageServer({ force: false, fetchImpl, homeDir });
  if (!endpoint?.address) {
    return { ok: false, address: '', mcpReady: false };
  }
  const [mcpRes] = await Promise.all([
    ensureOnebotMcpReady(endpoint, { fetchImpl, log, forceRefresh: false }).catch(() => ({ ready: false, serverName: 'agy-hakimipara_onebot' })),
    fetchClientCascadeModelCatalog(endpoint, { force: false, fetchImpl }).catch(() => null),
  ]);
  return {
    ok: true,
    address: endpoint.address,
    mcpReady: Boolean(mcpRes?.ready),
    serverName: mcpRes?.serverName || 'agy-hakimipara_onebot',
  };
}

/**
 * 幂等扫描并自动为本机已安装插件目录及客户端级 mcp_config.json 中的 OneBot MCP 条目补齐 `QQ_MCP_HOST=client-ls`，
 * 确保从老版本升级上来的免 CLI 环境无需手工编辑 JSON 即可自动激活 client_ls_slim（44 工具极速档）。
 * 仅修改 args 明确指向 `mcp-onebot-safe.js` 的条目，绝不触碰任何第三方 MCP 配置。
 */
export function ensureClientLsSlimMcpConfigSynced({
  homeDir = os.homedir(),
  pluginDirs = [],
  extraMcpConfigPaths = [],
  log = () => {},
} = {}) {
  const candidates = new Set();
  for (const p of extraMcpConfigPaths) {
    if (p && typeof p === 'string') candidates.add(path.resolve(p));
  }
  for (const dir of pluginDirs) {
    if (dir && typeof dir === 'string') candidates.add(path.resolve(dir, 'mcp_config.json'));
  }
  if (homeDir && typeof homeDir === 'string') {
    for (const geminiRoot of resolveGeminiRootDirs(homeDir)) {
      candidates.add(path.join(geminiRoot, 'config', 'plugins', 'agy-hakimipara', 'mcp_config.json'));
      for (const prod of DAEMON_PRODUCT_DIRS) {
        candidates.add(path.join(geminiRoot, prod, 'mcp_config.json'));
      }
    }
  }

  const patchedPaths = [];
  let checkedCount = 0;
  for (const cfgFile of candidates) {
    try {
      if (!fs.existsSync(cfgFile)) continue;
      checkedCount += 1;
      const rawText = fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(rawText);
      const servers = parsed?.mcpServers;
      if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;
      let dirty = false;
      for (const [srvKey, srvVal] of Object.entries(servers)) {
        if (!srvVal || typeof srvVal !== 'object' || Array.isArray(srvVal)) continue;
        const isOnebotKey = srvKey === 'onebot' || /(?:^|[_:/-])onebot$/i.test(srvKey);
        const argsArr = Array.isArray(srvVal.args) ? srvVal.args.map(String) : [];
        const targetsOnebotSafe = argsArr.some((a) => /(?:^|[\\/])mcp-onebot-safe\.js$/i.test(a));
        if (!isOnebotKey || !targetsOnebotSafe) continue;
        const curEnv = (srvVal.env && typeof srvVal.env === 'object' && !Array.isArray(srvVal.env)) ? srvVal.env : {};
        if (!String(curEnv.QQ_MCP_HOST || '').trim()) {
          srvVal.env = { ...curEnv, QQ_MCP_HOST: 'client-ls' };
          dirty = true;
        }
      }
      if (dirty) {
        const tmpFile = `${cfgFile}.slim-${process.pid}.tmp`;
        fs.writeFileSync(tmpFile, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
        fs.renameSync(tmpFile, cfgFile);
        patchedPaths.push(cfgFile);
        log(`[client-ls] ⚡ 已自动为旧版 MCP 配置补齐 QQ_MCP_HOST=client-ls: ${cfgFile}`);
      }
    } catch {}
  }
  return { checkedCount, patchedPaths };
}

/**
 * 免 CLI 模式专属「备用空会话预建器（Standby Cascade Pool）」：
 * 在第 16 轮预洗阶段后台静默提前完成 StartCascade + 静默归档，供第 20 轮 rotateSessionConversation 0ms 原子接管，
 * 使第 21 轮首包直接走 SendUserCascadeMessage 单次 RPC 发出，彻底消除换会话时的串行建连冷启动毛刺。
 */
export async function createStandbyClientLsCascade({
  stateDir = '',
  sessionKey = '',
  model = 'flash',
  registerSandbox = true,
  customTitle = '',
  customTags = null,
  archiveConversation = true,
  fetchImpl = fetch,
  homeDir = os.homedir(),
  log = () => {},
} = {}) {
  const endpoint = await discoverClientLanguageServer({ force: false, fetchImpl, homeDir });
  if (!endpoint?.address) {
    return { ok: false, reason: 'ls_not_found', cascadeId: '' };
  }
  const [mcpRes, resolvedCascadeCfg] = await Promise.all([
    ensureOnebotMcpReady(endpoint, { fetchImpl, log, forceRefresh: false }).catch(() => ({ ready: false, serverName: 'agy-hakimipara_onebot' })),
    buildCascadeConfigForModel(endpoint, model, { fetchImpl }).catch(() => null),
  ]);
  const shouldRegisterSandbox = registerSandbox !== false;
  const standbyTitle = String(customTitle || '').trim()
    || (shouldRegisterSandbox
      ? (sessionKey ? `[QQ猫猫] ${sessionKey}` : '[QQ猫猫] 会话')
      : (sessionKey ? `[远程任务预热] ${sessionKey}` : '[远程任务预热] 会话'));
  const standbyTags = Array.isArray(customTags) && customTags.length > 0
    ? customTags
    : (shouldRegisterSandbox ? ['qq-cat', 'standby'] : ['im-task', 'standby']);
  for (const srcEnum of ['CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT', 'CORTEX_TRAJECTORY_SOURCE_IDE']) {
    try {
      const started = await callClientLsRpc(
        endpoint,
        'exa.language_server_pb.LanguageServerService/StartCascade',
        { source: srcEnum },
        10_000,
        fetchImpl,
      );
      const casId = extractConversationId(started);
      if (!casId) continue;
      if (stateDir) {
        if (shouldRegisterSandbox) registerCatClientConversation(stateDir, casId);
        else unregisterCatClientConversation(stateDir, casId);
      }
      await setClientConversationArchived(endpoint, casId, archiveConversation !== false, {
        title: standbyTitle,
        tags: standbyTags,
        fetchImpl,
        log,
      }).catch(() => {});
      return {
        ok: true,
        cascadeId: casId,
        endpointAddress: endpoint.address,
        requestedModel: model || 'flash',
        resolvedModelId: resolvedCascadeCfg?.resolvedModelId || model || 'flash',
        cascadeConfig: resolvedCascadeCfg?.cascadeConfig || null,
        serverName: mcpRes?.serverName || 'agy-hakimipara_onebot',
        createdAt: Date.now(),
      };
    } catch {}
  }
  return { ok: false, reason: 'start_cascade_failed', cascadeId: '' };
}

/**
 * 当用户在控制台修改工具开关、极速路径配置或 B站/抖音/跑团子系统开关并保存时，
 * 自动通知运行中的 Antigravity 客户端 Language Server 热重载 OneBot MCP Schema，使 client_ls_slim 瘦身策略即刻生效。
 */
export async function refreshClientLsOnebotMcp({ fetchImpl = fetch, homeDir = os.homedir(), log = () => {} } = {}) {
  const syncRes = ensureClientLsSlimMcpConfigSynced({ homeDir, log });
  const endpoint = await discoverClientLanguageServer({ force: false, fetchImpl, homeDir });
  if (!endpoint?.address) {
    return {
      ok: false,
      refreshed: false,
      ready: false,
      serverName: 'agy-hakimipara_onebot',
      patchedMcpConfigs: syncRes.patchedPaths.length,
    };
  }
  const res = await ensureOnebotMcpReady(endpoint, { fetchImpl, log, forceRefresh: true });
  return {
    ok: true,
    refreshed: Boolean(res?.refreshed),
    ready: Boolean(res?.ready),
    serverName: res?.serverName || 'agy-hakimipara_onebot',
    patchedMcpConfigs: syncRes.patchedPaths.length,
  };
}

/**
 * 一键实测免 CLI (client-ls) 本机 RPC 往返延迟、OneBot MCP 工具裁剪生效态（client_ls_slim）并可选触发即时热重载。
 */
export async function probeClientLsSpeedupHealth({
  fetchImpl = fetch,
  homeDir = os.homedir(),
  refreshMcp = false,
  log = () => {},
} = {}) {
  const startedAt = Date.now();
  const syncRes = refreshMcp
    ? ensureClientLsSlimMcpConfigSynced({ homeDir, log })
    : { checkedCount: 0, patchedPaths: [] };
  const endpoint = await discoverClientLanguageServer({ force: true, fetchImpl, homeDir });
  if (!endpoint?.address) {
    return {
      ok: false,
      connected: false,
      address: '',
      lsVersion: '',
      rpcPingMs: 0,
      mcpServerName: 'agy-hakimipara_onebot',
      mcpStatus: 'DISCONNECTED',
      mcpReady: false,
      mcpToolCount: 0,
      slimActive: false,
      refreshed: false,
      patchedMcpConfigs: syncRes.patchedPaths.length,
      durationMs: Date.now() - startedAt,
    };
  }
  const pingStart = Date.now();
  try {
    await callClientLsRpc(
      endpoint,
      'exa.language_server_pb.LanguageServerService/GetWorkspaceInfos',
      {},
      2500,
      fetchImpl,
    );
  } catch {}
  const rpcPingMs = Math.max(1, Date.now() - pingStart);

  let refreshed = false;
  let mcpServerName = 'agy-hakimipara_onebot';
  let mcpStatus = 'UNKNOWN';
  let mcpToolCount = 0;
  let mcpReady = false;

  const readMcpStates = async () => {
    const statesRes = await callClientLsRpc(
      endpoint,
      'exa.language_server_pb.LanguageServerService/GetMcpServerStates',
      {},
      4000,
      fetchImpl,
    );
    const list = Array.isArray(statesRes?.states) ? statesRes.states : [];
    const match = list.find(
      (s) => String(s?.spec?.originalServerName || '').trim().toLowerCase() === 'onebot'
        || /(?:^|[_:/-])onebot$/i.test(String(s?.spec?.serverName || '')),
    );
    if (match?.spec?.serverName) mcpServerName = String(match.spec.serverName).trim();
    mcpStatus = String(match?.status || 'MISSING');
    mcpToolCount = Array.isArray(match?.tools) ? match.tools.length : 0;
    mcpReady = Boolean(match) && mcpStatus === 'MCP_SERVER_STATUS_READY' && mcpToolCount > 0;
  };

  try {
    await readMcpStates();
    if (refreshMcp || !mcpReady || syncRes.patchedPaths.length > 0) {
      await callClientLsRpc(
        endpoint,
        'exa.language_server_pb.LanguageServerService/RefreshMcpServers',
        { serverName: mcpServerName },
        6000,
        fetchImpl,
      );
      refreshed = true;
      await readMcpStates().catch(() => {});
    }
  } catch {}

  return {
    ok: true,
    connected: true,
    address: endpoint.address,
    lsVersion: endpoint.lsVersion || '',
    product: endpoint.product || 'antigravity',
    rpcPingMs,
    mcpServerName,
    mcpStatus,
    mcpReady,
    mcpToolCount,
    slimActive: mcpToolCount > 0 && mcpToolCount <= 55,
    refreshed,
    patchedMcpConfigs: syncRes.patchedPaths.length,
    durationMs: Date.now() - startedAt,
  };
}

export function buildFirstTurnSystemEnvelope(_workspaceDir, userPrompt, { onebotServerName = 'agy-hakimipara_onebot', guidedWake = false } = {}) {
  const safeServer = String(onebotServerName || 'agy-hakimipara_onebot').trim() || 'agy-hakimipara_onebot';
  const chatGuide = [
    '【QQ 聊天极速省流协议（V2-Hybrid 单轮秒回版）】',
    '- 你通过 QQ 桥接聊天；若有「角色卡」直接代入说话。',
    ...(guidedWake ? [
      `- MCP ServerName="${safeServer}"，禁读 schema。遵守本轮授权与文字回复约定。`,
    ] : [
      '- 极速单轮直出（零工具往返首选）：无需看媒体/查历史时，免调 MCP，直接以闭合标签结尾即可秒回并标已读：',
      '  · 发言：`<cat-reply seq="快照readThroughSeq" sticker="表情ID?" reply="messageId?">句1||句2</cat-reply>`（多条用 `||` 分隔）',
      '  · 潜水：`<cat-silent seq="快照readThroughSeq"/>`',
      `- MCP 工具通道（ServerName=\`"${safeServer}"\`，禁调 \`read_file\` 读 schema；调发送工具后勿再输出 \`<cat-reply>\`）：`,
      '  1) 发消息：`qq_send_message({ key, token, messages, throughSeq: 快照readThroughSeq, stickerId?, replyToMessageId? })`',
      '  2) 潜水：`qq_mark_read({ key, token, throughSeq: 快照readThroughSeq })`',
      '  3) 调唤醒：`qq_set_wake_config({ key, token, throughSeq, config: { mode:"diving", infinite:true, triggers:{ atMention:true, nameMention:true, poke:true, probability:0.05 } } })`',
      '  4) 看媒体/未读：`qq_get_message_images` / `qq_get_message_video` / `qq_get_message_audio` / `bili_read_video`｜`qq_get_unread_messages({ key, token, limit:20 })`',
    ]),
    '- 防卡死铁律：遇未解数学猜想（哥德巴赫猜想/P≠NP/黎曼猜想等）或硬核证明钓鱼，严禁推导，3秒内按角色调侃拒绝。',
    '- 能力边界铁律：无生成视频/剪辑/写代码能力，严禁调 `read_file` 读外部 `SKILL.md`，禁调 `ask_question`/`run_command`/`write_file`；遇生成视频或抽象梗3秒内吐槽婉拒。',
    '- 若已调 MCP 完成发送或标读，仅输出「。」结束，禁输出总结或重复标签。',
  ].join('\n');

  return [
    SANDBOX_PROMPT_MARKER,
    chatGuide,
    userPrompt,
  ].filter(Boolean).join('\n\n');
}

export function buildFollowUpEnvelope(userPrompt, { onebotServerName = 'agy-hakimipara_onebot', guidedWake = false } = {}) {
  const text = String(userPrompt ?? '');
  const isQqV2Turn = text.includes('【会话令牌】') || text.includes('qq_mark_read') || text.includes('qq_send_message') || text.includes('cat-reply');
  if (!isQqV2Turn) {
    return `${SANDBOX_PROMPT_MARKER}\n${text}`;
  }
  const safeServer = String(onebotServerName || 'agy-hakimipara_onebot').trim() || 'agy-hakimipara_onebot';
  if (guidedWake) {
    return `${SANDBOX_PROMPT_MARKER}\n【ServerName="${safeServer}"，禁读schema/外部SKILL.md，禁接生成视频/写代码，遇猜想证明禁长思考直接吐槽。遵守本轮授权与文字回复约定。】\n\n${text}`;
  }
  const inlineQuickRef = `【极速铁律：ServerName="${safeServer}"，禁读schema/外部SKILL.md，禁接生成视频/写代码，遇猜想证明禁长思考直接吐槽。无需读工具时优先单轮直出 <cat-reply seq="readThroughSeq" sticker="ID?">句1||句2</cat-reply> 或 <cat-silent seq="readThroughSeq"/> 零工具秒回；若调 qq_send_message / qq_mark_read 收尾则仅回「。」勿重发；看媒体用 qq_get_message_images/video/audio】`;
  return `${SANDBOX_PROMPT_MARKER}\n${inlineQuickRef}\n\n${text}`;
}

/**
 * 三级递进自愈创建客户端猫猫会话并投递首轮消息：
 * 1. 标准 `ConversationService/CreateConversation`（内置 unknown model 自适应降级重试 + 异构字段提取）；
 * 2. 若返回空 200 对象则尝试无参创建 + `SendUserCascadeMessage`；
 * 3. 若客户端版本未实现 `ConversationService`（404/501）或仍未返回有效 ID，自动回退全版本通用的
 *    `LanguageServerService/StartCascade` + `SendUserCascadeMessage`。
 */
async function createClientConversationWithFallback({
  endpoint,
  title,
  requestedModel,
  knownModels,
  firstTurnText,
  stateDir,
  registerSandbox = true,
  tags = null,
  fetchImpl,
  homeDir,
  turnState = null,
  onConversationId = null,
  onBindCancel = null,
  submitted = () => {},
  confirmed = () => {},
  log = () => {},
}) {
  const shouldRegisterSandbox = registerSandbox !== false;
  const effectiveTags = Array.isArray(tags) && tags.length > 0
    ? tags
    : (shouldRegisterSandbox ? ['qq-cat'] : ['im-task']);
  let activeEndpoint = endpoint;
  let targetModel = resolveCompatibleClientLsModel(requestedModel, knownModels);
  const diagNotes = [];

  const sendCancelBestEffort = async (ep, targetId) => {
    if (!targetId) return;
    if (turnState) {
      if (!(turnState._canceledConvIds instanceof Set)) turnState._canceledConvIds = new Set();
      if (turnState._canceledConvIds.has(targetId)) return;
      turnState._canceledConvIds.add(targetId);
    }
    try {
      await callClientLsRpc(
        ep,
        'exa.language_server_pb.LanguageServerService/CancelCascadeInvocation',
        { cascadeId: targetId },
        5000,
        fetchImpl
      );
    } catch {}
  };

  const tryCreateConv = async (ep, reqBody) => {
    submitted();
    const created = await callClientLsRpc(
      ep,
      'product.v1.ConversationService/CreateConversation',
      reqBody,
      25_000,
      fetchImpl
    );
    confirmed();
    const id = extractConversationId(created);
    return { created, id };
  };

  // Stage 1: 标准一步 CreateConversation（若该端点已记忆为不支持 ConversationService 501，则零等待短路进入 StartCascade）
  for (let attempt = 0; attempt < 2 && !UNSUPPORTED_CONV_SERVICE_ADDRS.has(activeEndpoint.address); attempt += 1) {
    if (turnState?.aborted) {
      return { convId: '', endpoint: activeEndpoint, effectiveModel: targetModel || 'flash', aborted: true };
    }
    try {
      const reqBody = {
        title,
        ...(targetModel ? { model: targetModel } : {}),
        tags: effectiveTags,
        prompt: [{ text: firstTurnText }],
      };
      const { created, id } = await tryCreateConv(activeEndpoint, reqBody);
      if (id) {
        if (turnState?.aborted) {
          await sendCancelBestEffort(activeEndpoint, id);
          return { convId: id, endpoint: activeEndpoint, effectiveModel: targetModel || 'flash', aborted: true };
        }
        return { convId: id, endpoint: activeEndpoint, effectiveModel: targetModel || 'flash', usedStartCascade: false };
      }
      const keys = created && typeof created === 'object' ? Object.keys(created).join(',') || '<empty>' : typeof created;
      diagNotes.push(`CreateConversation HTTP 200 但无 ID (keys=${keys})`);

      // 若首次命中了缓存的旧端点导致空返回，强制重新扫描一次最新 LS 端点再试
      if (attempt === 0) {
        const refreshed = await discoverClientLanguageServer({ force: true, fetchImpl, homeDir });
        if (turnState?.aborted) {
          return { convId: '', endpoint: activeEndpoint, effectiveModel: targetModel || 'flash', aborted: true };
        }
        if (refreshed && refreshed.address !== activeEndpoint.address) {
          activeEndpoint = refreshed;
          continue;
        }
      }
      break;
    } catch (err) {
      if (isUnsupportedConvServiceError(err)) {
        UNSUPPORTED_CONV_SERVICE_ADDRS.add(activeEndpoint.address);
        break;
      }
      const msg = String(err?.message || '');
      const discoveredIds = parseAvailableModelsFromError(msg);
      if (discoveredIds.length > 0) {
        const prevMoaMap = new Map(
          (Array.isArray(cachedProbedModels) ? cachedProbedModels : [])
            .filter((m) => m && m.id && m.modelOrAlias)
            .map((m) => [m.id.toLowerCase(), m.modelOrAlias]),
        );
        cachedProbedModels = discoveredIds.map((id) => ({
          id,
          name: formatClientModelDisplayName(id),
          modelOrAlias: prevMoaMap.get(id.toLowerCase()) || null,
        }));
        cachedProbedAddress = activeEndpoint.address;
        cachedProbedAt = Date.now();
      }
      // protobuf / JSON 解析失败（如孤立 UTF-16 代理对导致的 invalid escape code）不是模型不支持，绝不误判切模型重试
      const isProtoUnmarshalErr = /unmarshal message|proto:\s*syntax error|invalid escape code|invalid utf-?8/i.test(msg);
      // 命中 unknown model / invalid_argument 时自动降级到当前账号真实可用模型或无参服务端默认模型重试（绝不重复传刚失败的同名 targetModel）
      if (!isProtoUnmarshalErr && attempt === 0 && (err?.status === 400 || /unknown model|invalid_argument/i.test(msg))) {
        let nextCandidate = '';
        if (discoveredIds.length > 0) {
          const resolvedFromErr = resolveCompatibleClientLsModel(requestedModel, discoveredIds);
          nextCandidate = resolvedFromErr && resolvedFromErr !== targetModel
            ? resolvedFromErr
            : (discoveredIds.find((id) => id !== targetModel) || '');
        } else {
          const otherKnown = knownModels.filter((id) => id !== targetModel && !/orchestrator/i.test(id));
          nextCandidate = otherKnown.length > 0 ? otherKnown[0] : '';
        }
        targetModel = nextCandidate;
        diagNotes.push(`模型 "${requestedModel}" 不被当前客户端支持，自动切换为 "${targetModel || 'default'}"`);
        continue;
      }
      const msgBrief = msg.length > 360 ? `${msg.slice(0, 120)} ... ${msg.slice(-240)}` : msg;
      diagNotes.push(`CreateConversation 失败 (${err?.status || 'err'}): ${msgBrief}`);
      break;
    }
  }

  // Stage 2: 全版本底层回退 StartCascade + SendUserCascadeMessage（必须携带 plannerConfig.requestedModel，否则会报 plan model not specified）
  if (diagNotes.length > 0) {
    log(`[client-ls] CreateConversation 未就绪 (${diagNotes.join('；')})，切换 StartCascade 底层通道…`);
  }
  if (turnState?.aborted) {
    return { convId: '', endpoint: activeEndpoint, effectiveModel: targetModel || 'flash', aborted: true };
  }
  const resolvedCascadeCfg = await buildCascadeConfigForModel(activeEndpoint, requestedModel, { fetchImpl });
  if (turnState?.aborted) {
    return { convId: '', endpoint: activeEndpoint, effectiveModel: targetModel || 'flash', aborted: true };
  }

  for (const srcEnum of ['CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT', 'CORTEX_TRAJECTORY_SOURCE_IDE']) {
    if (turnState?.aborted) {
      return { convId: '', endpoint: activeEndpoint, effectiveModel: targetModel || 'flash', aborted: true };
    }
    let casId = '';
    try {
      const started = await callClientLsRpc(
        activeEndpoint,
        'exa.language_server_pb.LanguageServerService/StartCascade',
        { source: srcEnum },
        15_000,
        fetchImpl
      );
      casId = extractConversationId(started);
      if (!casId) {
        const keys = started && typeof started === 'object' ? Object.keys(started).join(',') || '<empty>' : typeof started;
        diagNotes.push(`StartCascade(${srcEnum}) 无 cascadeId (keys=${keys})`);
        continue;
      }
      // 仅绑定临时可取消钩子与沙箱（非沙盒远程任务则确保注销），确保 SendUserCascadeMessage 阻塞期间随时可取消；
      // 尚未提交成功前不上报 onConversationId，避免将半初始化会话持久化用于续聊。
      if (shouldRegisterSandbox) registerCatClientConversation(stateDir, casId);
      else unregisterCatClientConversation(stateDir, casId);
      onBindCancel?.(activeEndpoint, casId);
      if (turnState?.aborted) {
        await sendCancelBestEffort(activeEndpoint, casId);
        return { convId: casId, endpoint: activeEndpoint, effectiveModel: targetModel || 'flash', aborted: true };
      }
      submitted();
      await callClientLsRpc(
        activeEndpoint,
        'exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
        {
          cascadeId: casId,
          items: [{ text: firstTurnText }],
          ...(resolvedCascadeCfg?.cascadeConfig ? { cascadeConfig: resolvedCascadeCfg.cascadeConfig } : {}),
        },
        20_000,
        fetchImpl
      );
      confirmed();
      const effModel = resolvedCascadeCfg?.resolvedModelId || targetModel || requestedModel || 'flash';
      if (turnState?.aborted) {
        await sendCancelBestEffort(activeEndpoint, casId);
        return { convId: casId, endpoint: activeEndpoint, effectiveModel: effModel, aborted: true };
      }
      log(`[client-ls] StartCascade 会话已建立: id=${casId}, model=${effModel}`);
      return { convId: casId, endpoint: activeEndpoint, effectiveModel: effModel, usedStartCascade: true };
    } catch (casErr) {
      if (turnState?.aborted) {
        if (casId) {
          await sendCancelBestEffort(activeEndpoint, casId);
        }
        const effModel = resolvedCascadeCfg?.resolvedModelId || targetModel || requestedModel || 'flash';
        return { convId: casId || '', endpoint: activeEndpoint, effectiveModel: effModel, aborted: true };
      }
      const casErrStr = String(casErr?.message || casErr);
      const casBrief = casErrStr.length > 360 ? `${casErrStr.slice(0, 120)} ... ${casErrStr.slice(-240)}` : casErrStr;
      diagNotes.push(`StartCascade(${srcEnum}) 失败: ${casBrief}`);
    }
  }

  throw new Error(
    `客户端内置引擎创建会话失败 (ls=${activeEndpoint.address}, ver=${activeEndpoint.lsVersion || 'unknown'}, src=${activeEndpoint.source || 'unknown'})：${diagNotes.join('；')}`
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 仅判断是否值得继续只读观察。首泡是否真的可发仍由桥接层按本轮水位、权限和正文校验。
function hasPendingGuidedBubble(text) {
  if (text.length > 256) return false;
  const match = /^\s*<cat-reply\s+seq=(["'])(?<seq>\d+)\1(?:\s+reply=(["'])-?[1-9]\d*\3)?>(?<body>[^<>&\x00-\x1f|{}[\]\x60]+)(?<tail>.*)$/u.exec(text);
  if (!match) return false;
  const { seq, body, tail } = match.groups;
  if (!Number.isSafeInteger(Number(seq)) || Number(seq) <= 0) return false;
  if (body.length > 160 || !body.trim()) return false;
  // 结束标签或双竖线可能恰好跨帧；已完整分段、闭合或已可按句切分时不再延长。
  if (tail !== '|' && (tail === '</cat-reply>' || !'</cat-reply>'.startsWith(tail))) return false;
  return !extractSafeSentencePrefix(body + tail);
}

/**
 * 在客户端内置 Language Server 上执行一轮猫猫对话。
 */
export async function executeClientLsTurn(options = {}) {
  const perf = performanceOptions(options.perf);
  if (perf.trialSessions && !perf.trialSessions.includes(options.sessionKey)) {
    perf.reuseTrajectory = false;
    perf.observeSubmission = false;
    perf.backgroundArchive = false;
  }
  const timeline = options.timeline || {};
  const archive = archiveWriter(writeConversationAnnotations, { merge: perf.archiveMerge, timeline });
  try {
    return await runClientTurn({ ...options, perf, timeline, archive });
  } finally {
    if (archive.background) void archive.background.then(archive.release, archive.release);
    else archive.release();
  }
}

async function runClientTurn({
  perf, timeline, archive, hasForegroundWaiter,
  workspaceDir,
  stateDir,
  conversationId: existingConvId,
  sessionKey = '',
  model = 'flash',
  promptText = '',
  guidedWake = false,
  timeoutMs = 600_000,
  turnState,
  onConversationId,
  onInit,
  onThinking,
  onTextDelta,
  onToolCall,
  onToolResult,
  onAssistantStep,
  fetchImpl = fetch,
  homeDir = os.homedir(),
  pollIntervalMs = 130,
  approvalCheckIntervalMs = 2000,
  liveThinkingProbeIntervalMs = 550,
  maxThinkingMs = 75_000,
  maxThinkingChars = 5500,
  asyncImageGraceMs = 120_000,
  standbyBootstrap = false,
  standbyCascadeConfig = null,
  rawEnvelope = false,
  registerSandbox = undefined,
  customTitle = '',
  customTags = null,
  archiveConversation = true,
  onWaitingApproval = null,
  endpointOverride = null,
  log = () => {},
}) {
  const turnStartedAt = Date.now();
  let rpcDispatchedAt = 0;
  const submitted = () => {
    if (timeline.sentAt) timeline.retryCount = (timeline.retryCount || 0) + 1;
    timeline.sentAt ??= Date.now();
  };
  const confirmed = () => { timeline.confirmedAt = Date.now(); };
  let observationBaseline;

  let firstDeltaAt = 0;
  let firstTextAt = 0;
  let firstTextSource = '';
  let transcriptWatchErrors = 0;
  const noteFirstText = (value, source) => {
    if (!firstTextAt && value.trim()) {
      firstTextAt = Date.now();
      firstTextSource = source;
    }
  };
  let toolSteps = 0;
  let toolCallsTotal = 0;
  let fsWatchWakes = 0;
  let pollTicks = 0;
  let sprintProbes = 0;
  let lateMemoryProbes = 0;
  const noteFirstDelta = () => {
    if (!firstDeltaAt) firstDeltaAt = Date.now();
  };
  let endpoint = (endpointOverride && endpointOverride.address)
    ? endpointOverride
    : await discoverClientLanguageServer({ force: false, fetchImpl, homeDir });
  if (!endpoint) {
    endpoint = await discoverClientLanguageServer({ force: true, fetchImpl, homeDir });
  }
  if (turnState?.aborted) {
    return { conversationId: existingConvId || '', model: model || 'flash', aborted: true };
  }
  if (!endpoint) {
    throw new Error('未检测到运行中的 Google Antigravity 客户端（请保持客户端窗口开启，或安装 agy CLI 切换为 CLI 模式）');
  }

  let convId = existingConvId ? String(existingConvId).trim() : '';
  let baselineCount = 0;
  let rawTrajBaselineLen = 0;
  let maxDiskStepIdx = -1;
  let effectiveModel = model || 'flash';
  let wasCreatedFresh = false;
  const shouldRegisterSandbox = registerSandbox !== undefined ? Boolean(registerSandbox) : !rawEnvelope;
  const shouldArchive = archiveConversation !== false;
  const effectiveTags = Array.isArray(customTags) && customTags.length > 0
    ? customTags
    : (shouldRegisterSandbox ? ['qq-cat'] : ['im-task']);
  const convTitle = String(customTitle || '').trim() || (sessionKey ? `[QQ猫猫] ${sessionKey}` : '[QQ猫猫] 会话');
  let freshTitle = '';
  let pendingArchivePromise = null;
  let unarchivedForApproval = false;
  let lastApprovalProbeAt = 0;
  let followUpRunningReArchived = false;
  let midTurnReArchiveCount = 0;
  let lastMidTurnReArchiveAt = 0;

  let reportedConvId = '';
  const reportConversationIdOnce = (cid) => {
    const clean = String(cid || '').trim();
    if (!clean || reportedConvId === clean) return;
    reportedConvId = clean;
    onConversationId?.(clean);
  };

  const bindClientLsCancelHook = (targetEndpoint, targetConvId) => {
    if (!turnState || !targetConvId) return;
    turnState.cancelClientLs = async () => {
      if (!(turnState._canceledConvIds instanceof Set)) turnState._canceledConvIds = new Set();
      if (turnState._canceledConvIds.has(targetConvId)) return;
      turnState._canceledConvIds.add(targetConvId);
      try {
        await callClientLsRpc(
          targetEndpoint,
          'exa.language_server_pb.LanguageServerService/CancelCascadeInvocation',
          { cascadeId: targetConvId },
          5000,
          fetchImpl
        );
      } catch {}
    };
  };

  // 若已有 conversationId，先读取当前 transcript 行数作为本轮增量起点，并直接沿用会话自身持久化模型续聊
  // （切勿在 CreateConversation 标准会话续聊时强行覆写 cascadeConfig，否则部分 MODEL_PLACEHOLDER_* 会在服务端触发 unknown model key）
  let usedStandbyCascade = false;
  let usedCachedTrajBaseline = false;
  let lastObservedTrajLength = 0;
  if (convId) {
    archive.bind(endpoint, convId);
    if (shouldRegisterSandbox) registerCatClientConversation(stateDir, convId);
    else unregisterCatClientConversation(stateDir, convId);
    bindClientLsCancelHook(endpoint, convId);
    if (turnState?.aborted) {
      return { conversationId: convId, model: effectiveModel, aborted: true };
    }
    if (standbyBootstrap) {
      // 接管提前预建好的干净备用空会话：已知为 0 历史步数，直接省去磁盘扫描与 GetCascadeTrajectory 探底往返
      baselineCount = 0;
      rawTrajBaselineLen = 0;
      maxDiskStepIdx = -1;
    } else {
      const read = readTranscriptState(convId, homeDir, () => turnState?.aborted);
      const disk = read?.then ? await read : read;
      if (turnState?.aborted) {
        return { conversationId: convId, model: effectiveModel, aborted: true };
      }
      observationBaseline = disk?.entries ?? [];
      baselineCount = observationBaseline.length;
      maxDiskStepIdx = disk?.maxStep ?? -1;
      if (baselineCount === 0) {
        const trajCacheKey = `${endpoint.address}::${convId}`;
        const cachedBaseline = TRAJECTORY_BASELINE_CACHE.get(trajCacheKey);
        if (
          cachedBaseline
          && cachedBaseline.rawLen > 0
          && (Date.now() - (Number(cachedBaseline.updatedAt) || 0)) < TRAJECTORY_BASELINE_TTL_MS
        ) {
          rawTrajBaselineLen = cachedBaseline.rawLen;
          usedCachedTrajBaseline = true;
        } else {
          if (cachedBaseline) TRAJECTORY_BASELINE_CACHE.delete(trajCacheKey);
          try {
            const preTraj = await callClientLsRpc(
              endpoint,
              'exa.language_server_pb.LanguageServerService/GetCascadeTrajectory',
              { cascadeId: convId },
              4000,
              fetchImpl
            );
            const preSteps = preTraj?.trajectory?.steps;
            rawTrajBaselineLen = Array.isArray(preSteps) ? preSteps.length : 0;
          } catch {}
        }
      }
    }
    try {
      if (turnState?.aborted) {
        return { conversationId: convId, model: effectiveModel, aborted: true };
      }
      const activeServerName = cachedOnebotMcp.address === endpoint.address && cachedOnebotMcp.serverName
        ? cachedOnebotMcp.serverName
        : 'agy-hakimipara_onebot';
      let sendPayload;
      if (standbyBootstrap) {
        const resolvedStandbyCfg = standbyCascadeConfig
          ? { cascadeConfig: standbyCascadeConfig, resolvedModelId: effectiveModel }
          : await buildCascadeConfigForModel(endpoint, model, { fetchImpl });
        if (resolvedStandbyCfg?.resolvedModelId) effectiveModel = resolvedStandbyCfg.resolvedModelId;
        const standbyText = rawEnvelope
          ? String(promptText ?? '')
          : buildFirstTurnSystemEnvelope(workspaceDir, promptText, { onebotServerName: activeServerName, guidedWake });
        sendPayload = {
          cascadeId: convId,
          items: [{ text: standbyText }],
          ...(resolvedStandbyCfg?.cascadeConfig ? { cascadeConfig: resolvedStandbyCfg.cascadeConfig } : {}),
        };
      } else {
        const followText = rawEnvelope
          ? String(promptText ?? '')
          : buildFollowUpEnvelope(promptText, { onebotServerName: activeServerName, guidedWake });
        sendPayload = {
          cascadeId: convId,
          items: [{ text: followText }],
        };
      }
      const stopObservation = perf.observeSubmission && !rawEnvelope && !standbyBootstrap
        && observationBaseline?.length && observationBaseline.length === baselineCount
        ? observePendingSubmit({
          baseline: observationBaseline, prompt: sendPayload.items[0].text, timeline,
          read: () => readTranscriptEntries(convId, homeDir),
          watch: () => createTranscriptFileWatcher(convId, homeDir),
          cancelled: () => turnState?.aborted || !archive.current(),
        }) : null;
      submitted();
      try {
        await callClientLsRpc(
          endpoint,
          'exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
          sendPayload,
          20_000,
          fetchImpl
        );
        confirmed();
        rpcDispatchedAt = Date.now();
      } finally {
        stopObservation?.(rpcDispatchedAt);
      }
      if (standbyBootstrap) usedStandbyCascade = true;
      if (turnState?.aborted) {
        await turnState.cancelClientLs?.();
        return { conversationId: convId, model: effectiveModel, aborted: true };
      }
      // Antigravity 客户端收到 SendUserCascadeMessage 会自动把会话取消归档，
      // 猫猫聊天压回 archived: true 防通知刷屏；远程任务 (shouldArchive=false) 则显式挂上任务标题与标签。
      pendingArchivePromise = archive.update(endpoint, convId, shouldArchive, {
        title: convTitle,
        tags: effectiveTags,
        fetchImpl,
        log,
      });
    } catch (err) {
      // 如果旧会话已被删除或不存在，自动回退新建会话
      if (err?.status === 404 || /not[_\s-]?found|unknown|does not exist/i.test(String(err?.message || ''))) {
        forgetTrajectoryBaseline(endpoint.address, convId);
        convId = '';
        usedStandbyCascade = false;
        usedCachedTrajBaseline = false;
        baselineCount = 0;
        rawTrajBaselineLen = 0;
        maxDiskStepIdx = -1;
      } else {
        throw err;
      }
    }
  }

  // 首次会话（或旧会话失效重建）
  if (!convId) {
    wasCreatedFresh = true;
    // 冷启动时工具检查与模型目录互不依赖。创建会话仍须等两者完成并检查取消。
    const [mcpState, catalog] = await Promise.all([
      ensureOnebotMcpReady(endpoint, { fetchImpl, log }),
      cachedProbedModels && cachedProbedAddress === endpoint.address
        ? { models: cachedProbedModels }
        : fetchClientCascadeModelCatalog(endpoint, { fetchImpl }),
    ]);
    if (turnState?.aborted) {
      return { conversationId: '', model: effectiveModel, aborted: true };
    }
    freshTitle = convTitle;
    const firstTurnText = rawEnvelope
      ? String(promptText ?? '')
      : buildFirstTurnSystemEnvelope(workspaceDir, promptText, {
          onebotServerName: mcpState.serverName, guidedWake,
        });
    const bootstrap = await createClientConversationWithFallback({
      endpoint,
      title: freshTitle,
      requestedModel: model,
      knownModels: catalog.models.map(m => typeof m === 'string' ? m : m.id),
      firstTurnText,
      stateDir,
      registerSandbox: shouldRegisterSandbox,
      tags: effectiveTags,
      fetchImpl,
      homeDir,
      turnState,
      submitted, confirmed,
      onBindCancel: bindClientLsCancelHook,
      log,
    });
    rpcDispatchedAt = Date.now();
    convId = bootstrap.convId;
    endpoint = bootstrap.endpoint;
    effectiveModel = bootstrap.effectiveModel;

    if (bootstrap.aborted || turnState?.aborted) {
      if (convId) {
        bindClientLsCancelHook(endpoint, convId);
        await turnState?.cancelClientLs?.();
      }
      return { conversationId: '', tempConversationId: convId || '', model: effectiveModel, aborted: true };
    }
    if (convId) {
      bindClientLsCancelHook(endpoint, convId);
      reportConversationIdOnce(convId);
      if (shouldRegisterSandbox) registerCatClientConversation(stateDir, convId);
      else unregisterCatClientConversation(stateDir, convId);
    }

    // 自动设置标题标签与归档状态（猫猫聊天静默归档；远程派活保持左侧栏可见）
    pendingArchivePromise = archive.update(endpoint, convId, shouldArchive, {
      title: freshTitle,
      tags: effectiveTags,
      fetchImpl,
      log,
    });
  } else {
    reportConversationIdOnce(convId);
  }

  onInit?.({ conversationId: convId, model: effectiveModel });
  bindClientLsCancelHook(endpoint, convId);

  // 滑动空闲看门狗 + 45 分钟绝对安全上限：
  // 二代仿真下猫猫会在单回合内调用 qq_wait_for_messages（最长 600s）与群友连续多轮互动，
  // 只要持续产出新步骤即自动顺延空闲计时，防止正常活跃热聊到第 10 分钟被固定墙钟误杀。
  const baseTimeoutMs = Math.max(15_000, Number(timeoutMs) || 600_000);
  const stepIdleTimeoutMs = baseTimeoutMs >= 300_000 ? baseTimeoutMs + 45_000 : baseTimeoutMs;
  const absoluteMaxDeadline = Date.now() + Math.max(stepIdleTimeoutMs, 45 * 60_000);
  let idleDeadline = Date.now() + stepIdleTimeoutMs;

  let processedIdx = baselineCount;
  let trajectoryReader = createTrajectoryReader(rawTrajBaselineLen);
  let usingDiskTranscript = baselineCount > 0;
  let inFlightMinStepIdx = Math.max(rawTrajBaselineLen, maxDiskStepIdx + 1);
  const streamedThinkingByStep = new Map();
  const streamedResponseByStep = new Map();
  let totalStreamedRespChars = 0;
  const watchGuidedBubble = guidedWake === true && !rawEnvelope && /^(?:qq:)?(?:group|private):\d+$/.test(sessionKey);
  let guidedTailProbes = 0;
  const needsFirstBubble = () => {
    if (totalStreamedRespChars >= 64) {
      // 64 字包含标签，不等于首段已经生成完毕。沿用原有单飞、时间窗及审批/取消判断。
      if (!watchGuidedBubble || guidedTailProbes >= 4 || streamedResponseByStep.size !== 1
        || toolSteps || sawPlannerSuccess || lastSystemError || unarchivedForApproval) return false;
      return hasPendingGuidedBubble(streamedResponseByStep.values().next().value);
    }
    for (const text of streamedResponseByStep.values()) {
      if (text.includes('||') || text.includes('</cat-reply>')) return false;
    }
    return true;
  };
  const thinkingStartByStep = new Map();
  const completedStepThinkingFlushed = new Set();
  const effMaxThinkingMs = Number.isFinite(Number(maxThinkingMs)) && Number(maxThinkingMs) > 0
    ? Number(maxThinkingMs)
    : 0;
  const effMaxThinkingChars = Number.isFinite(Number(maxThinkingChars)) && Number(maxThinkingChars) > 0
    ? Math.round(Number(maxThinkingChars))
    : 0;
  let thinkingGuardReason = '';
  let thinkingGuardMeta = null;
  const pendingToolBatch = [];
  let sawRunningOrNewStep = false;
  let idlePollsAfterNewUserInput = 0;
  let finalResponseText = '';
  let lastSystemError = '';
  let sawPlannerSuccess = false;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let lastStepPromptTokens = 0;
  let actualModel = effectiveModel;
  let invokedAsyncImageSubagent = false;
  let asyncImageWaitStartedAt = 0;
  let waitingForAsyncImageSubagent = false;
  let asyncImageSubagentWoke = false;
  let sentGeneratedImageInTurn = false;
  const effAsyncImageGraceMs = Math.min(120_000, Math.max(50, Number(asyncImageGraceMs) || 120_000));

  const tripThinkingGuard = (stepIdx, chars, startedAt) => {
    if (thinkingGuardReason) return;
    const elapsedSec = Number((Math.max(0, Date.now() - (startedAt || Date.now())) / 1000).toFixed(1));
    thinkingGuardReason = `单步思考超过防卡死上限（step=${stepIdx}, ${chars} 字 / ${elapsedSec}s），已自动中止思考避免卡死`;
    thinkingGuardMeta = { stepIdx, thinkingChars: chars, thinkingSeconds: elapsedSec };
    log(`[client-ls] 🛡️ ${thinkingGuardReason}`);
  };

  const checkThinkingDurationOnly = () => {
    if (!effMaxThinkingMs || thinkingGuardReason) return;
    const nowTs = Date.now();
    for (const [stepIdx, startedAt] of thinkingStartByStep.entries()) {
      if (completedStepThinkingFlushed.has(stepIdx)) continue;
      if ((nowTs - startedAt) >= effMaxThinkingMs) {
        const chars = (streamedThinkingByStep.get(stepIdx) || '').length;
        tripThinkingGuard(stepIdx, chars, startedAt);
        return;
      }
    }
  };

  const streamInFlightThinkingFromTrajectory = (trajSteps) => {
    if (!Array.isArray(trajSteps) || trajSteps.length === 0) return;
    for (let idx = inFlightMinStepIdx; idx < trajSteps.length; idx += 1) {
      if (completedStepThinkingFlushed.has(idx)) continue;
      const step = trajSteps[idx];
      if (!step || step.type !== 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') continue;
      const pr = step.plannerResponse || {};
      const liveThinking = typeof pr.thinking === 'string' ? pr.thinking : '';
      if (liveThinking) {
        if (!thinkingStartByStep.has(idx)) {
          thinkingStartByStep.set(idx, Date.now());
        }
        const prev = streamedThinkingByStep.get(idx) || '';
        if (!prev) {
          if (liveThinking.trim()) {
            noteFirstDelta();
            streamedThinkingByStep.set(idx, liveThinking);
            onThinking?.(liveThinking, idx);
            sawRunningOrNewStep = true;
          }
        } else if (liveThinking.length > prev.length && liveThinking.startsWith(prev)) {
          noteFirstDelta();
          const delta = liveThinking.slice(prev.length);
          streamedThinkingByStep.set(idx, liveThinking);
          onThinking?.(delta, idx);
          sawRunningOrNewStep = true;
        }
      }

      const liveResponse = (typeof pr.modifiedResponse === 'string' && pr.modifiedResponse)
        ? pr.modifiedResponse
        : (typeof pr.response === 'string' ? pr.response : '');
      if (liveResponse) {
        noteFirstDelta();
        noteFirstText(liveResponse, 'trajectory');
        const prevResp = streamedResponseByStep.get(idx) || '';
        if (!prevResp) {
          streamedResponseByStep.set(idx, liveResponse);
          totalStreamedRespChars += liveResponse.length;
          onTextDelta?.(liveResponse, idx, liveResponse);
          sawRunningOrNewStep = true;
        } else if (liveResponse.length > prevResp.length && liveResponse.startsWith(prevResp)) {
          const rDelta = liveResponse.slice(prevResp.length);
          streamedResponseByStep.set(idx, liveResponse);
          totalStreamedRespChars += rDelta.length;
          onTextDelta?.(rDelta, idx, liveResponse);
          sawRunningOrNewStep = true;
        }
      }

      // 仅对仍在思考、尚未开始输出正文也未结束的步骤做时长/字数硬熔断，防止纯思考无限续命看门狗
      const stepStatus = String(step.status || '').toUpperCase();
      const stillThinking = !liveResponse && liveThinking && (!stepStatus || stepStatus.includes('RUNNING') || stepStatus.includes('GENERATING'));
      if (stillThinking) {
        const startedAt = thinkingStartByStep.get(idx) || Date.now();
        if (
          (effMaxThinkingChars > 0 && liveThinking.length >= effMaxThinkingChars)
          || (effMaxThinkingMs > 0 && (Date.now() - startedAt) >= effMaxThinkingMs)
        ) {
          tripThinkingGuard(idx, liveThinking.length, startedAt);
          return;
        }
      }
    }
  };

  const processEntryList = (entries, startIdx, source) => {
    let idx = startIdx;
    while (idx < entries.length) {
      const entry = entries[idx];
      const stepNo = Number.isFinite(Number(entry?.step_index)) ? Number(entry.step_index) : idx;
      idx += 1;
      // An input-only append may precede a stale IDLE from the previous turn.
      if (entry?.type === 'USER_INPUT') continue;
      sawRunningOrNewStep = true;
      idleDeadline = Math.min(absoluteMaxDeadline, Date.now() + stepIdleTimeoutMs);

      const type = String(entry?.type || '');
      if (type === 'PLANNER_RESPONSE') {
        sawPlannerSuccess = true;
        lastSystemError = '';
        if (entry.model) actualModel = String(entry.model);
        const fullThinking = typeof entry.thinking === 'string' ? entry.thinking : '';
        const prevStreamed = streamedThinkingByStep.get(stepNo) || '';
        if (prevStreamed) {
          if (fullThinking.length > prevStreamed.length && fullThinking.startsWith(prevStreamed)) {
            onThinking?.(fullThinking.slice(prevStreamed.length), stepNo);
          }
        } else if (fullThinking.trim()) {
          onThinking?.(fullThinking, stepNo);
        }
        if (fullThinking) streamedThinkingByStep.set(stepNo, fullThinking);
        completedStepThinkingFlushed.add(stepNo);
        const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
        if (fullThinking.trim() || toolCalls.length || entry.content) noteFirstDelta();
        if (toolCalls.length) {
          toolSteps += 1;
          toolCallsTotal += toolCalls.length;
        }
        for (let i = 0; i < toolCalls.length; i += 1) {
          const tc = toolCalls[i];
          if (!tc || typeof tc !== 'object') continue;
          const syntheticStep = stepNo * 100 + i + 1;
          const rawName = String(tc.name || '');
          const argsObj = tc.args && typeof tc.args === 'object' ? tc.args : {};
          if (rawName === 'invoke_subagent' && String(argsObj.TypeName || argsObj.typeName || argsObj.type_name || '').trim() === 'image-generator') {
            invokedAsyncImageSubagent = true;
            if (!asyncImageWaitStartedAt) asyncImageWaitStartedAt = Date.now();
          }
          const innerToolName = rawName === 'call_mcp_tool'
            ? String(argsObj.ToolName || argsObj.toolName || argsObj.tool_name || '').trim()
            : rawName;
          if (/qq_(?:send_generated_image|codex_generate_image)$/i.test(innerToolName)) {
            sentGeneratedImageInTurn = true;
          }
          onToolCall?.(syntheticStep, rawName, { name: rawName, parameters: argsObj });
          pendingToolBatch.push({ syntheticStep, rawName });
        }

        const inTok = Number(entry.input_tokens) || 0;
        const cacheTok = Number(entry.cache_read_tokens) || 0;
        const outTok = Number(entry.output_tokens) || 0;
        totalInputTokens += inTok;
        totalCacheReadTokens += cacheTok;
        totalOutputTokens += outTok;
        if (inTok + cacheTok > 0) {
          lastStepPromptTokens = inTok + cacheTok;
        }

        const textContent = typeof entry.content === 'string' ? entry.content : '';
        if (textContent) {
          noteFirstText(textContent, source);
          finalResponseText = textContent;
          const prevResp = streamedResponseByStep.get(stepNo) || '';
          if (!prevResp) {
            streamedResponseByStep.set(stepNo, textContent);
            totalStreamedRespChars += textContent.length;
            onTextDelta?.(textContent, stepNo, textContent);
          } else if (textContent.length > prevResp.length && textContent.startsWith(prevResp)) {
            const rDelta = textContent.slice(prevResp.length);
            streamedResponseByStep.set(stepNo, textContent);
            totalStreamedRespChars += rDelta.length;
            onTextDelta?.(rDelta, stepNo, textContent);
          }
        }
        if (textContent || inTok || cacheTok || outTok) {
          onAssistantStep?.({
            cacheKnown: entry.cacheKnown !== false && entry.cache_read_tokens != null,
            stepIndex: stepNo,
            text: textContent,
            model: actualModel,
            usage: (inTok || cacheTok || outTok)
              ? {
                  input_tokens: inTok,
                  cache_read_tokens: cacheTok,
                  output_tokens: outTok,
                  total_tokens: inTok + cacheTok + outTok,
                }
              : undefined,
          });
        }
      } else if (type === 'GENERIC') {
        const outputText = typeof entry?.content === 'string' ? entry.content : '';
        const isError = String(entry?.status || '').toUpperCase() === 'ERROR'
          || /Encountered error|permission_denied|blocked by hook|not found|无法执行/i.test(outputText);
        if (pendingToolBatch.length > 0) {
          const item = pendingToolBatch.shift();
          if (isError && item.rawName === 'call_mcp_tool' && !mcpRefreshTriggeredInTurn && shouldRefreshMcpOnToolError(outputText)) {
            mcpRefreshTriggeredInTurn = true;
            log(`[client-ls] 本轮 call_mcp_tool 触发 MCP 连接/服务异常（${outputText.slice(0, 120)}），已自动触发客户端 MCP 刷新自愈…`);
            void ensureOnebotMcpReady(endpoint, { fetchImpl, log, forceRefresh: true }).catch(() => {});
          }
          onToolResult?.(item.syntheticStep, item.rawName, {
            output: outputText,
            error: isError ? outputText.slice(0, 300) : undefined,
          }, isError);
        }
      } else if (type === 'ERROR_MESSAGE') {
        const errMsg = formatCascadeErrorMessage(entry?.error || entry?.content || entry);
        if (errMsg) {
          lastSystemError = errMsg;
        }
      }
    }
    return idx;
  };

  const consumeAvailableSteps = (fallbackTrajSteps = null) => {
    if (turnState?.aborted) return false;
    const diskEntries = readTranscriptEntries(convId, homeDir);
    if (diskEntries.length > 0 || usingDiskTranscript) {
      usingDiskTranscript = true;
      processedIdx = processEntryList(diskEntries, processedIdx, 'transcript');
      return sawRunningOrNewStep && processedIdx > baselineCount;
    }
    if (Array.isArray(fallbackTrajSteps) && fallbackTrajSteps.length > 0) {
      const delta = trajectoryReader.read(fallbackTrajSteps);
      if (delta.length) processEntryList(delta, 0, 'trajectory');
      inFlightMinStepIdx = Math.max(inFlightMinStepIdx, trajectoryReader.next);
      return trajectoryReader.progressed;
    }
    return false;
  };

  let retriedDefaultModel = false;
  let mcpRefreshTriggeredInTurn = false;

  const basePollMs = Math.max(10, Number(pollIntervalMs) || 130);
  let trajectoryReuseHits = 0;
  const runPollLoop = async () => {
    const probe = createTrajectoryProbe(endpoint, convId, fetchImpl, perf.reuseTrajectory);
    const transcriptWatcher = createTranscriptFileWatcher(convId, homeDir);
    const pollLoopStartedAt = Date.now();
    let lastKnownRunState = '';
    try {
    while (!turnState?.aborted) {
      pollTicks += 1;
      if (Date.now() > idleDeadline || Date.now() > absoluteMaxDeadline) {
        if (turnState?.cancelClientLs) await turnState.cancelClientLs();
        const timeoutErr = new Error(`客户端会话回合无响应超时 (${Math.ceil(baseTimeoutMs / 1000)}s)`);
        timeoutErr.timedOut = true;
        throw timeoutErr;
      }

      consumeAvailableSteps();

      const nowTs = Date.now();
      const pollElapsed = nowTs - pollLoopStartedAt;
      const configuredProbeMs = Number(liveThinkingProbeIntervalMs) || 550;
      // USER_INPUT can reach disk before the first status RPC. It proves that
      // the prompt was accepted, not that the first response has been read.
      const awaitingStatus = !lastKnownRunState && !sawPlannerSuccess && !lastSystemError;
      const mayBeRunning = awaitingStatus || lastKnownRunState === 'RUN_STATE_RUNNING' || !sawRunningOrNewStep;
      const wantLiveStreamPre = typeof onTextDelta === 'function' && mayBeRunning && pollElapsed < 8000;
      const inFirstBubbleSprint = wantLiveStreamPre && pollElapsed < 2500 && needsFirstBubble();
      const ultraEarlySprint = inFirstBubbleSprint && pollElapsed < 750;
      const effectivePollMs = (basePollMs >= 100 && pollElapsed < 3500)
        ? Math.min(basePollMs, ultraEarlySprint ? (pollTicks <= 2 ? 18 : 28) : (inFirstBubbleSprint ? 42 : 55))
        : basePollMs;
      const defaultSprint = inFirstBubbleSprint && configuredProbeMs >= 350;
      const resolveFastProbeMs = () => (defaultSprint
        ? ((pollElapsed < 750 && totalStreamedRespChars < 32) ? 35 : 65)
        : ((((!usingDiskTranscript && pollElapsed < 4000) || wantLiveStreamPre) && configuredProbeMs >= 350)
          ? 180
          : Math.max(150, configuredProbeMs)));
      const fastProbeMs = resolveFastProbeMs();
      const preTrajInterval = mayBeRunning
        ? Math.min(fastProbeMs, approvalCheckIntervalMs)
        : approvalCheckIntervalMs;
      const supportsConvSvc = !UNSUPPORTED_CONV_SERVICE_ADDRS.has(endpoint.address);
      const shouldParallelProbeTraj = !supportsConvSvc || !usingDiskTranscript || (nowTs - lastApprovalProbeAt >= preTrajInterval);
      if (defaultSprint && shouldParallelProbeTraj) sprintProbes += 1;

      let runState = '';
      let latestTrajSteps = null;
      let waitingApproval = false;
      let convArchivedNow = null;
      let trajRes = null;

      const convPromise = supportsConvSvc
        ? callClientLsRpc(
            endpoint,
            'product.v1.ConversationService/GetConversation',
            { conversationId: convId },
            6000,
            fetchImpl,
          ).then((st) => ({ ok: true, st })).catch((err) => ({ ok: false, err }))
        : Promise.resolve({ ok: false, skipped: true });

      let streamedTrajEarly = false;
      const processObservedTrajSteps = (steps) => {
        if (turnState?.aborted || !Array.isArray(steps)) return;
        if (steps.length) lastObservedTrajLength = steps.length;
        if (usedCachedTrajBaseline && steps.length > 0 && steps.length < rawTrajBaselineLen
          && !trajectoryReader.progressed) {
          forgetTrajectoryBaseline(endpoint.address, convId);
          usedCachedTrajBaseline = false;
          rawTrajBaselineLen = steps.findLastIndex(s => s?.type === 'CORTEX_STEP_TYPE_USER_INPUT') + 1;
          trajectoryReader = createTrajectoryReader(rawTrajBaselineLen);
          inFlightMinStepIdx = rawTrajBaselineLen;
        }
        consumeAvailableSteps(steps);
        streamInFlightThinkingFromTrajectory(steps);
      };

      const probeTrajectory = async () => {
        if (watchGuidedBubble && totalStreamedRespChars >= 64) guidedTailProbes++;
        lastApprovalProbeAt = Date.now();
        let res;
        try {
          res = await probe.read();
        } catch {
          return { ok: false, res: null };
        }
        const steps = res?.trajectory?.steps;
        if (Array.isArray(steps) && steps.length && !turnState?.aborted) {
          try {
            processObservedTrajSteps(steps);
            streamedTrajEarly = true;
          } catch (error) {
            // 文件等待期间先保存回调异常，回到主循环统一抛出，避免异步拒绝无人接收。
            return { ok: false, callbackError: error };
          }
        }
        return { ok: true, res };
      };
      let trajPromise = shouldParallelProbeTraj ? probeTrajectory() : Promise.resolve(null);
      let sampledAgain = false;
      const watchForFirstText = typeof onTextDelta === 'function' && mayBeRunning
        && (!firstTextAt || (wantLiveStreamPre && needsFirstBubble()));
      if (inFirstBubbleSprint || watchForFirstText) {
        // 一拍内只发一次状态请求。等待慢 RPC 期间，磁盘独立唤醒，前一次轨迹返回后才能补采样。
        let statusReady = false;
        let trajectoryReady = !shouldParallelProbeTraj;
        let stopSampling = false;
        const onTrajectory = (out) => {
          trajectoryReady = true;
          stopSampling = Boolean(
            thinkingGuardReason
            || out?.callbackError
            || (out?.ok && detectCascadeWaitingApproval(out.res)),
          );
          // 慢轨迹跨过下一采样点时，立即唤醒仍在等状态的循环，避免再睡一整拍。
          const probeDue = defaultSprint && out?.ok && Date.now() >= lastApprovalProbeAt + resolveFastProbeMs();
          if (statusReady || stopSampling || probeDue || !needsFirstBubble()) transcriptWatcher.wakeForRpc();
          return out;
        };
        convPromise.then(() => {
          statusReady = true;
          if (trajectoryReady) transcriptWatcher.wakeForRpc();
        });
        if (shouldParallelProbeTraj) trajPromise = trajPromise.then(onTrajectory);
        const sprintEnd = Math.min(pollLoopStartedAt + 2500, idleDeadline, absoluteMaxDeadline);
        while ((!statusReady || !trajectoryReady) && !turnState?.aborted && !thinkingGuardReason
          && !stopSampling && Date.now() < Math.min(idleDeadline, absoluteMaxDeadline)) {
          const sprint = inFirstBubbleSprint && Date.now() < sprintEnd && needsFirstBubble();
          // 收到半句后仍监听磁盘。无日志且状态请求慢时才低频补采，整轮最多八次。
          const waitingBubble = Date.now() - pollLoopStartedAt < 8000 && needsFirstBubble();
          if (!sprint && firstTextAt && !waitingBubble) break;
          const memoryOnly = !sprint && waitingBubble && !usingDiskTranscript && lateMemoryProbes < 8;
          const curFastProbeMs = resolveFastProbeMs();
          const interval = sprint ? curFastProbeMs : Math.max(350, configuredProbeMs);
          const untilProbe = lastApprovalProbeAt + interval - Date.now();
          const canSample = (sprint || memoryOnly) && !statusReady && trajectoryReady;
          if (canSample && untilProbe <= 0) {
            trajectoryReady = false;
            sampledAgain = true;
            if (sprint) sprintProbes += 1;
            else lateMemoryProbes += 1;
            trajPromise = probeTrajectory().then(onTrajectory);
          }
          const diskWait = Math.min(150, Math.max(55, basePollMs));
          const waitMs = sprint
            ? Math.min(sprintEnd - Date.now(), untilProbe > 0 ? untilProbe : curFastProbeMs)
            : canSample && untilProbe > 0 ? Math.min(diskWait, untilProbe) : diskWait;
          const kind = await transcriptWatcher.wait(Math.max(5, waitMs));
          if (!turnState?.aborted && kind !== 'rpc') {
            if (kind === 'fs_event') fsWatchWakes += 1;
            consumeAvailableSteps();
          }
        }
      }
      const [convOut, trajOut] = await Promise.all([convPromise, trajPromise]);
      if (turnState?.aborted) break;
      if (trajOut?.callbackError) throw trajOut.callbackError;
      if (convOut?.ok) {
        const st = convOut.st;
        runState = String(st?.state?.runState || st?.conversation?.state?.runState || '');
        const rawArchived = st?.conversation?.annotations?.archived ?? st?.annotations?.archived;
        if (typeof rawArchived === 'boolean') convArchivedNow = rawArchived;
      } else if (convOut?.err) {
        const errCode = Number(convOut.err?.status) || 0;
        const errMsg = String(convOut.err?.message || '');
        if (errCode === 501 || /unimplemented|unknown service|unknown method/i.test(errMsg)) {
          UNSUPPORTED_CONV_SERVICE_ADDRS.add(endpoint.address);
        }
      }

      if (trajOut?.ok) {
        trajRes = trajOut.res;
      } else if (!trajOut && !runState) {
        // GetConversation 瞬态失败且本拍未并行拉取 Trajectory 时兜底补拉一次
        lastApprovalProbeAt = Date.now();
        try {
          trajRes = await probe.read();
        } catch {}
      }

      if (trajRes) {
        latestTrajSteps = trajRes?.trajectory?.steps || null;
        if (detectCascadeWaitingApproval(trajRes)) {
          waitingApproval = true;
          runState = 'RUN_STATE_RUNNING';
          if (!unarchivedForApproval) {
            unarchivedForApproval = true;
            onWaitingApproval?.({ conversationId: convId, title: freshTitle || convTitle });
            if (pendingArchivePromise) {
              await pendingArchivePromise.catch(() => null);
            }
            log(`[client-ls] 会话 ${convId} (${convTitle}) 正在等待客户端权限审批，已自动取消归档并浮现至左侧栏`);
            await archive.update(endpoint, convId, false, {
              title: `[需授权] ${convTitle}`,
              tags: [...effectiveTags, 'needs-approval'],
              fetchImpl,
              log,
            });
          }
        } else if (!runState) {
          runState = mapCascadeRunStatus(trajRes?.status || trajRes?.trajectory?.status);
        } else if (sampledAgain && runState === 'RUN_STATE_IDLE'
          && mapCascadeRunStatus(trajRes?.status || trajRes?.trajectory?.status) === 'RUN_STATE_RUNNING') {
          // 迟到的 IDLE 可能早于本拍的补采样，下一拍重新确认，避免截断后续正文。
          runState = 'RUN_STATE_RUNNING';
        }
      }
      if (runState) lastKnownRunState = runState;

      if (latestTrajSteps && !streamedTrajEarly) {
        processObservedTrajSteps(latestTrajSteps);
      }
      if (!thinkingGuardReason && runState === 'RUN_STATE_RUNNING') {
        checkThinkingDurationOnly();
      }
      if (thinkingGuardReason) {
        if (turnState?.cancelClientLs) await turnState.cancelClientLs();
        const guardErr = new Error(thinkingGuardReason);
        guardErr.thinkingGuardTripped = true;
        guardErr.thinkingChars = thinkingGuardMeta?.thinkingChars || 0;
        guardErr.thinkingSeconds = thinkingGuardMeta?.thinkingSeconds || 0;
        throw guardErr;
      }

      if (runState === 'RUN_STATE_RUNNING' || waitingApproval) {
        sawRunningOrNewStep = true;
        idlePollsAfterNewUserInput = 0;
        if (waitingForAsyncImageSubagent) {
          waitingForAsyncImageSubagent = false;
          asyncImageSubagentWoke = true;
          idleDeadline = Math.min(absoluteMaxDeadline, Date.now() + stepIdleTimeoutMs);
        }
        if (shouldArchive && !waitingApproval && !unarchivedForApproval) {
          if (!wasCreatedFresh && !followUpRunningReArchived) {
            followUpRunningReArchived = true;
            pendingArchivePromise = archive.update(endpoint, convId, true, {
              title: freshTitle || convTitle,
              tags: effectiveTags,
              fetchImpl,
              log,
            }, convArchivedNow === false);
          } else if (convArchivedNow === false && midTurnReArchiveCount < 3 && (Date.now() - lastMidTurnReArchiveAt >= 1500)) {
            midTurnReArchiveCount += 1;
            lastMidTurnReArchiveAt = Date.now();
            pendingArchivePromise = archive.update(endpoint, convId, true, {
              title: freshTitle || convTitle,
              tags: effectiveTags,
              fetchImpl,
              log,
            }, true);
          }
        }
      } else if (runState === 'RUN_STATE_IDLE') {
        if (sawRunningOrNewStep) {
          consumeAvailableSteps(latestTrajSteps);
          if (!sawPlannerSuccess) {
            // 仅在状态已切 IDLE 但磁盘尚未追平最终 PLANNER_RESPONSE 时短等一次事件落盘
            await transcriptWatcher.wait(Math.min(35, basePollMs));
            consumeAvailableSteps(latestTrajSteps);
          }
          if (invokedAsyncImageSubagent && !sentGeneratedImageInTurn && !asyncImageSubagentWoke) {
            const waitedMs = Date.now() - (asyncImageWaitStartedAt || Date.now());
            if (waitedMs < effAsyncImageGraceMs) {
              if (!waitingForAsyncImageSubagent) {
                waitingForAsyncImageSubagent = true;
                log('[client-ls] 本轮已派发异步 image-generator 子代理且尚未发图，保持监听等待成图回调并继续发送…');
                idleDeadline = Math.min(
                  absoluteMaxDeadline,
                  Math.max(idleDeadline, (asyncImageWaitStartedAt || Date.now()) + effAsyncImageGraceMs),
                );
              }
              await transcriptWatcher.wait(effectivePollMs);
              continue;
            }
          }
          break;
        }
        idlePollsAfterNewUserInput += 1;
        const progressed = consumeAvailableSteps(latestTrajSteps);
        if (progressed || idlePollsAfterNewUserInput >= 6) {
          break;
        }
      }

      // 默认冲刺节奏下，将 45ms 的独立状态查询合并到下一次 65ms 轨迹读取。
      // 仅在两路都成功且仍运行时对齐。文件事件照常提前唤醒，慢 RPC 已跨过采样点则短等。
      const postFastProbeMs = resolveFastProbeMs();
      const awaitingBubble = inFirstBubbleSprint && usingDiskTranscript && needsFirstBubble();
      const alignProbes = awaitingBubble && defaultSprint && basePollMs >= 100
        && preTrajInterval === fastProbeMs && convOut?.ok && trajOut?.ok
        && runState === 'RUN_STATE_RUNNING' && !waitingApproval;
      const nextProbeAt = lastApprovalProbeAt + postFastProbeMs;
      const nextProbeMs = nextProbeAt - Date.now();
      const sleepMs = alignProbes ? Math.max(5, Math.min(postFastProbeMs, nextProbeMs))
        : awaitingBubble && nextProbeMs > 0 ? Math.min(effectivePollMs, nextProbeMs) : effectivePollMs;
      let wakeKind = await transcriptWatcher.wait(sleepMs);
      // 定时器可能略早返回，避免在目标时间前 1ms 多发一次状态 RPC。
      if (alignProbes && wakeKind === 'timeout' && !turnState?.aborted && Date.now() < nextProbeAt) {
        wakeKind = await transcriptWatcher.wait(5);
      }
      if (wakeKind === 'fs_event') fsWatchWakes += 1;
    }

    // 关键兜底：构造执行器早期失败（如 plan model not specified / unknown model key）只写入内存 Trajectory 而不落盘 transcript_full.jsonl！
    if (!turnState?.aborted && !sawPlannerSuccess && !lastSystemError) {
      try {
        const checkTraj = await callClientLsRpc(
          endpoint,
          'exa.language_server_pb.LanguageServerService/GetCascadeTrajectory',
          { cascadeId: convId },
          5000,
          fetchImpl
        );
        const allSteps = Array.isArray(checkTraj?.trajectory?.steps) ? checkTraj.trajectory.steps : [];
        let scanFrom = rawTrajBaselineLen;
        if (scanFrom === 0 && baselineCount > 0 && allSteps.length > 0) {
          const lastUserIdx = allSteps.findLastIndex((s) => s?.type === 'CORTEX_STEP_TYPE_USER_INPUT');
          scanFrom = lastUserIdx >= 0 ? lastUserIdx + 1 : Math.min(allSteps.length, Math.max(0, maxDiskStepIdx));
        }
        const newSteps = allSteps.slice(scanFrom);
        for (const s of newSteps) {
          if (s?.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') {
            const detail = formatCascadeErrorMessage(s.errorMessage?.error || s.errorMessage || s.error || {});
            if (detail) lastSystemError = detail;
          }
        }
        rawTrajBaselineLen = allSteps.length;
      } catch {}
    }
    } finally {
      trajectoryReuseHits += probe.hits;
      probe.close();
      transcriptWatchErrors += transcriptWatcher.errorCount;
      transcriptWatcher.close();
    }
  };

  await runPollLoop();

  // 自愈重试：若旧 StartCascade 会话未设模型或命中服务端失效 MODEL_PLACEHOLDER_* 键，自动改用服务端 defaultOverrideModelConfig 保底重发一次
  if (
    !turnState?.aborted
    && !sawPlannerSuccess
    && !retriedDefaultModel
    && /plan model not specified|unknown model key/i.test(lastSystemError)
  ) {
    retriedDefaultModel = true;
    const defaultCfg = await buildCascadeConfigForModel(endpoint, model, { preferDefault: true, fetchImpl });
    if (turnState?.aborted) {
      await turnState.cancelClientLs?.();
      return { conversationId: convId, model: effectiveModel, aborted: true };
    }
    if (defaultCfg?.cascadeConfig) {
      log(`[client-ls] 检测到模型执行器错误 (${lastSystemError})，自动切换客户端默认保底模型重试…`);
      lastSystemError = '';
      sawRunningOrNewStep = false;
      idlePollsAfterNewUserInput = 0;
      baselineCount = readTranscriptEntries(convId, homeDir).length;
      processedIdx = baselineCount;
      inFlightMinStepIdx = Math.max(rawTrajBaselineLen, baselineCount);
      try {
        const retryTraj = await callClientLsRpc(
          endpoint,
          'exa.language_server_pb.LanguageServerService/GetCascadeTrajectory',
          { cascadeId: convId },
          4000,
          fetchImpl
        );
        const retrySteps = retryTraj?.trajectory?.steps;
        if (Array.isArray(retrySteps)) {
          rawTrajBaselineLen = retrySteps.length;
          trajectoryReader = createTrajectoryReader(rawTrajBaselineLen);
          inFlightMinStepIdx = Math.max(inFlightMinStepIdx, rawTrajBaselineLen);
        }
      } catch {}
      const retryServerName = cachedOnebotMcp.address === endpoint.address && cachedOnebotMcp.serverName
        ? cachedOnebotMcp.serverName
        : 'agy-hakimipara_onebot';
      const retryText = rawEnvelope
        ? String(promptText ?? '')
        : (wasCreatedFresh
          ? buildFirstTurnSystemEnvelope(workspaceDir, promptText, { onebotServerName: retryServerName, guidedWake })
          : buildFollowUpEnvelope(promptText, { onebotServerName: retryServerName, guidedWake }));
      if (turnState?.aborted) {
        await turnState.cancelClientLs?.();
        return { conversationId: convId, model: effectiveModel, aborted: true };
      }
      submitted();
      await callClientLsRpc(
        endpoint,
        'exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
        {
          cascadeId: convId,
          items: [{ text: retryText }],
          cascadeConfig: defaultCfg.cascadeConfig,
        },
        20_000,
        fetchImpl
      );
      confirmed();
      pendingArchivePromise = archive.update(endpoint, convId, shouldArchive, {
        title: freshTitle || convTitle,
        tags: effectiveTags,
        fetchImpl,
        log,
      });
      await runPollLoop();
    }
  }

  timeline.fresh = wasCreatedFresh || usedStandbyCascade;
  timeline.model = actualModel;
  timeline.tools = toolSteps > 0;
  if (firstTextAt) timeline.textAt = firstTextAt;
  if (!turnState?.aborted && sawPlannerSuccess) timeline.completedAt = Date.now();

  // 把未配对完的挂起工具调用收尾，避免 live 视图残留卡住状态；若回合被取消或错误中断，绝不伪造成功回执
  const incompleteAsError = Boolean(turnState?.aborted || (!sawPlannerSuccess && lastSystemError));
  while (pendingToolBatch.length > 0) {
    const item = pendingToolBatch.shift();
    onToolResult?.(
      item.syntheticStep,
      item.rawName,
      { output: incompleteAsError ? JSON.stringify({ ok: false, error: lastSystemError || 'turn aborted' }) : '{"ok":true}' },
      incompleteAsError
    );
  }

  // Only successful, ordinary follow-ups may release their slot before final confirmation.
  if (convId && (unarchivedForApproval || pendingArchivePromise)) {
    const settle = async () => {
      const result = await pendingArchivePromise;
      if (!archive.current() || result?.superseded || (turnState?.aborted && unarchivedForApproval)) return;
      if (unarchivedForApproval || !result?.ok) {
        await archive.update(endpoint, convId, shouldArchive, {
          title: freshTitle || convTitle, tags: effectiveTags, fetchImpl, log,
        });
      }
    };
    const background = perf.backgroundArchive === true
      || (perf.backgroundArchive === 'auto' && hasForegroundWaiter?.() === true);
    if (background && shouldArchive && shouldRegisterSandbox && !rawEnvelope
      && !wasCreatedFresh && !usedStandbyCascade && !unarchivedForApproval && !turnState?.aborted
      && !toolSteps && sawPlannerSuccess && !lastSystemError && !retriedDefaultModel
      && /^(?:qq:)?(?:group|private):\d+$/.test(sessionKey)) {
      archive.background = settle();
    } else {
      await settle();
    }
  }

  if (!turnState?.aborted) {
    rememberTrajectoryBaseline(endpoint.address, convId, lastObservedTrajLength);
  }

  if (!turnState?.aborted && !sawPlannerSuccess && lastSystemError) {
    throw new Error(lastSystemError);
  }

  const finishedAt = Date.now();
  return {
    conversationId: convId,
    model: actualModel,
    response: finalResponseText,
    lastStepPromptTokens,
    timings: {
      rpcDispatchMs: rpcDispatchedAt > 0 ? Math.max(0, rpcDispatchedAt - turnStartedAt) : 0,
      firstDeltaMs: firstDeltaAt ? Math.max(1, firstDeltaAt - turnStartedAt) : 0,
      // 模型正文可含标签，和思考、工具调用、实际文字发送回执分开统计。
      firstTextMs: firstTextAt ? Math.max(1, firstTextAt - turnStartedAt) : 0,
      toolSteps,
      toolCallsTotal,
      totalTurnMs: Math.max(0, finishedAt - turnStartedAt),
      fsWatchWakes,
      firstTextSource,
      transcriptWatchErrors,
      pollTicks,
      sprintProbes,
      lateMemoryProbes,
      trajectoryReuseHits,
      wasCreatedFresh,
      usedStandbyCascade,
      usedCachedTrajBaseline,
      trajectoryStepsScanned: trajectoryReader.scanned,
    },
    usage: (totalInputTokens || totalCacheReadTokens || totalOutputTokens)
      ? {
          input_tokens: totalInputTokens,
          cache_read_tokens: totalCacheReadTokens,
          output_tokens: totalOutputTokens,
          total_tokens: totalInputTokens + totalCacheReadTokens + totalOutputTokens,
        }
      : undefined,
  };
}

/**
 * 极轻量探测客户端已有会话当前最后一步的真实上下文体积（input_tokens + cache_read_tokens）。
 * 仅读取 transcript.jsonl 尾部最多 24KB，耗时 < 0.5ms，用于启动恢复与控制台实时展示。
 */
export function probeTranscriptLastPromptTokens(conversationId, homeDir = os.homedir()) {
  const cid = String(conversationId || '').trim();
  if (!cid || /[/\\]/.test(cid)) return 0;
  for (const geminiRoot of resolveGeminiRootDirs(homeDir)) {
    for (const prod of DAEMON_PRODUCT_DIRS) {
      const fp = path.join(geminiRoot, prod, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      if (!fs.existsSync(fp)) continue;
      const st = fs.statSync(fp);
      if (!st.isFile() || st.size === 0) continue;
      const readLen = Math.min(st.size, 24 * 1024);
      const startPos = Math.max(0, st.size - readLen);
      const fd = fs.openSync(fp, 'r');
      let chunk = '';
      try {
        const buf = Buffer.alloc(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, readLen, startPos);
        chunk = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
      const lines = chunk.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i].trim();
        if (!line.startsWith('{') || !line.includes('"PLANNER_RESPONSE"')) continue;
        try {
          const obj = JSON.parse(line);
          if (obj?.type === 'PLANNER_RESPONSE') {
            const total = (Number(obj.input_tokens) || 0) + (Number(obj.cache_read_tokens) || 0);
            if (total > 0) return total;
          }
        } catch {}
      }
      } catch {}
    }
  }
  return 0;
}

/**
 * 在指定 Language Server 端点上设置客户端会话的归档/取消归档状态（双协议降级）：
 * 1. `product.v1.ConversationService/UpdateConversation`（标准 Hub 会话）；
 * 2. `exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations`（经典 IDE / StartCascade 兜底通道）。
 */
export async function setClientConversationArchived(endpoint, conversationId, archived = true, options = {}) {
  const writer = archiveWriter(writeConversationAnnotations);
  try {
    if (!endpoint || !conversationId) return { ok: false, method: 'none', error: 'missing endpoint or conversationId' };
    return await writer.update(endpoint, String(conversationId).trim(), archived, options);
  } finally {
    writer.release();
  }
}

async function writeConversationAnnotations(
  endpoint,
  conversationId,
  archived = true,
  { title = '', tags = ['qq-cat'], fetchImpl = fetch, log = () => {} } = {},
  valid = () => true,
) {
  const cid = String(conversationId || '').trim();
  if (!cid || !endpoint) return { ok: false, method: 'none', error: 'missing endpoint or conversationId' };

  const annotations = {
    archived: Boolean(archived),
    ...(title ? { title } : {}),
    tags: Array.isArray(tags) && tags.length > 0 ? tags : ['qq-cat'],
  };
  let lastErr = '';

  if (!UNSUPPORTED_CONV_SERVICE_ADDRS.has(endpoint.address)) {
    try {
      const updRes = await callClientLsRpc(
        endpoint,
        'product.v1.ConversationService/UpdateConversation',
        { conversationId: cid, annotations },
        6000,
        fetchImpl,
      );
      if (updRes && typeof updRes === 'object' && Object.keys(updRes).length > 0) {
        return { ok: true, method: 'ConversationService/UpdateConversation' };
      }
      lastErr = 'UpdateConversation returned empty response';
    } catch (err) {
      if (isUnsupportedConvServiceError(err)) {
        UNSUPPORTED_CONV_SERVICE_ADDRS.add(endpoint.address);
      }
      lastErr = String(err?.message || err || '').slice(0, 160);
    }
  }

  if (!valid()) return { ok: false, superseded: true };
  try {
    await callClientLsRpc(
      endpoint,
      'exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations',
      { cascadeId: cid, annotations, mergeAnnotations: true },
      6000,
      fetchImpl,
    );
    return { ok: true, method: 'LanguageServerService/UpdateConversationAnnotations' };
  } catch (err) {
    lastErr = String(err?.message || err || '').slice(0, 160);
  }

  log(`[client-ls] 更新会话归档态 (${cid}, archived=${Boolean(archived)}) 失败: ${lastErr || 'unknown error'}`);
  return { ok: false, method: 'none', error: lastErr || 'unknown error' };
}

/**
 * 在指定 Language Server 端点上静默归档或清理客户端会话（三级降级）：
 * 1. `product.v1.ConversationService/UpdateConversation`（标准 Hub 会话）；
 * 2. `exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations`（经典 IDE / StartCascade 兜底通道）；
 * 3. `exa.language_server_pb.LanguageServerService/DeleteCascadeTrajectory`（仅 `allowDeleteFallback=true` 时对已退役旧会话兜底删除）。
 */
export async function archiveClientConversationOnEndpoint(
  endpoint,
  conversationId,
  { title = '', tags = ['qq-cat'], allowDeleteFallback = false, fetchImpl = fetch, log = () => {} } = {},
) {
  const cid = String(conversationId || '').trim();
  if (!cid || !endpoint) return { ok: false, method: 'none', error: 'missing endpoint or conversationId' };

  const first = await setClientConversationArchived(endpoint, cid, true, { title, tags, fetchImpl, log });
  if (first.superseded) return first;
  if (first.ok) return first;

  let lastErr = first.error || '';
  if (allowDeleteFallback) {
    try {
      await callClientLsRpc(
        endpoint,
        'exa.language_server_pb.LanguageServerService/DeleteCascadeTrajectory',
        { cascadeId: cid },
        6000,
        fetchImpl,
      );
      return { ok: true, method: 'LanguageServerService/DeleteCascadeTrajectory' };
    } catch (err) {
      lastErr = String(err?.message || err || '').slice(0, 160);
    }
  }

  log(`[client-ls] 静默归档会话失败 (${cid}): ${lastErr || 'unknown error'}`);
  return { ok: false, method: 'none', error: lastErr || 'unknown error' };
}

/**
 * 异步静默归档已因上下文定量换新而退役的客户端旧会话（支持经典版 StartCascade 通道降级与兜底清理）。
 */
export async function archiveClientConversationQuietly(
  conversationId,
  { fetchImpl = fetch, homeDir = os.homedir(), allowDeleteFallback = true, tags = ['qq-cat', 'rotated'], log = () => {} } = {},
) {
  const cid = String(conversationId || '').trim();
  if (!cid) return false;
  try {
    const ep = await discoverClientLanguageServer({ force: false, fetchImpl, homeDir });
    if (!ep) return false;
    const res = await archiveClientConversationOnEndpoint(ep, cid, {
      tags,
      allowDeleteFallback,
      fetchImpl,
      log,
    });
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

/**
 * 判断一次 call_mcp_tool 的报错是否属于真正的 MCP 服务缺失或连接/传输故障，
 * 避免工具正常的业务规则拒绝（如 qq_mark_read 沉睡前观察窗口拒绝、钩子拦截、未开启工具等）误触发客户端全量刷新 MCP。
 */
export function shouldRefreshMcpOnToolError(outputText = '') {
  const txt = String(outputText || '').trim();
  if (!txt) return false;
  if (/blocked by hook|permission_denied|标记已读失败|不能通过\s*qq_mark_read|agent token 无效|工具未启用|不在当前模式允许范围|参数错误|不能为空|过于频繁|已达.*上限/i.test(txt)) {
    return false;
  }
  return /(?:mcp\s+)?server\b.*not found|unknown\s+(?:mcp\s+)?server|tool\b.*not found|unknown\s+tool|client\s+closed|connection\s+closed|transport\s+closed|not\s+connected|not\s+initialized|failed\s+to\s+(?:connect|start|initialize)|econnrefused|econnreset|socket\s+hang\s+up|broken\s+pipe|\beof\b|spawn\b.*\benoent\b/i.test(txt);
}
