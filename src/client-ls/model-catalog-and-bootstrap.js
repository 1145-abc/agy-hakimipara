/**
 * Antigravity 客户端 Language Server 端点发现、模型目录探测、MCP 就绪自愈与会话建连引导
 * (src/client-ls/model-catalog-and-bootstrap.js)
 */
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadMonitor } from '../load-monitor.js';
import { SANDBOX_PROMPT_MARKER } from '../../hooks/client-guard.mjs';
import { toWellFormedString } from '../md-to-plain.js';
import {
  DAEMON_PRODUCT_DIRS,
  resolveGeminiRootDirs,
  UNSUPPORTED_CONV_SERVICE_ADDRS,
  isUnsupportedConvServiceError,
} from './transcript-and-trajectory.js';
import { createClientConversationArchiver } from './conversation-archiver.js';

const execFileAsync = promisify(execFile);

const discoveryByClient = new WeakMap();
const ENDPOINT_TTL_MS = 15_000;
const NEGATIVE_ENDPOINT_TTL_MS = 8_000;

let cachedProbedModels = null;
let cachedDefaultModelOrAlias = null;
let cachedProbedAddress = '';
let cachedProbedAt = 0;
const PROBED_MODELS_TTL_MS = 5 * 60_000;

let registerSandboxFn = () => {};
let unregisterSandboxFn = () => false;

export function bindSandboxRegistrationHandlers({
  registerCatClientConversation,
  unregisterCatClientConversation,
} = {}) {
  if (typeof registerCatClientConversation === 'function') {
    registerSandboxFn = registerCatClientConversation;
  }
  if (typeof unregisterCatClientConversation === 'function') {
    unregisterSandboxFn = unregisterCatClientConversation;
  }
}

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

  const hasGenericProAndFlash = pool.some((id) => /3\.1-pro/i.test(id)) && pool.some((id) => /3-flash/i.test(id));
  if (hasGenericProAndFlash) {
    const wantHighTier = /(?:opus|sonnet|pro|neon|carbon|hydrogen|orchestrator)/i.test(lowReq) && !/flash/i.test(lowReq);
    return wantHighTier ? 'pro' : 'flash';
  }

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

export function filterAccessibleClientModels(rawConfigs = [], { userTeamsTier = '', allowedSortLabels = null } = {}) {
  const list = Array.isArray(rawConfigs) ? rawConfigs.filter((x) => x && typeof x === 'object') : [];
  if (list.length === 0) return [];

  const tier = String(userTeamsTier || '').trim();
  const sortSet = (allowedSortLabels instanceof Set && allowedSortLabels.size > 0) ? allowedSortLabels : null;
  const anyHasQuota = list.some((x) => x?.quotaInfo && typeof x.quotaInfo === 'object');

  const filtered = list.filter((item) => {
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
    if (tier && Array.isArray(item.allowedTiers) && item.allowedTiers.length > 0) {
      if (!item.allowedTiers.includes(tier)) return false;
    }
    const label = String(item.label || '').trim();
    if (sortSet && label && !sortSet.has(label)) {
      return false;
    }
    if (anyHasQuota && (!item.quotaInfo || typeof item.quotaInfo !== 'object')) {
      return false;
    }
    return true;
  });

  return filtered.length > 0 ? filtered : list;
}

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

export async function fetchClientCascadeModelCatalog(endpoint, { force = false, fetchImpl = fetch } = {}) {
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
        fetchImpl,
      ),
      callClientLsRpc(
        endpoint,
        'exa.language_server_pb.LanguageServerService/GetUserStatus',
        {},
        2500,
        fetchImpl,
      ).catch(() => null),
    ]);

    const rawList = Array.isArray(cfg?.clientModelConfigs) ? cfg.clientModelConfigs : [];
    const userTeamsTier = String(
      userRes?.userStatus?.planStatus?.planInfo?.teamsTier
      || userRes?.planStatus?.planInfo?.teamsTier
      || '',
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

const CASCADE_CONFIG_CACHE = new Map();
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
    chosen = models.find((m) => m.id.toLowerCase() === req || slugifyModelLabel(m.name) === req) || null;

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

export async function probeClientLsAvailableModels({ force = false, fetchImpl = fetch, homeDir = os.homedir() } = {}) {
  const endpoint = await discoverClientLanguageServer({ force, fetchImpl, homeDir });
  if (!endpoint) return [];
  const { models } = await fetchClientCascadeModelCatalog(endpoint, { force, fetchImpl });
  return models.map(({ id, name }) => ({ id, name }));
}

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

async function selectClientBatch(batch, fetchImpl) {
  let live = 0;
  let settled = 0;
  let signal;
  const decided = new Promise((resolve) => { signal = resolve; });
  const checks = batch.map(async (cand) => {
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
    } catch {}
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

  for (const geminiRoot of geminiRoots) {
    for (const prod of DAEMON_PRODUCT_DIRS) {
      readDaemonJsonCandidates(path.join(geminiRoot, prod, 'daemon'), prod, seenAddresses, candidates);
    }
  }

  const isRealHost = fetchImpl === fetch && homeDir && path.resolve(homeDir) === path.resolve(os.homedir());

  if (isRealHost && process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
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

  if (isRealHost) {
    const liveCands = await discoverStandaloneLs(seenAddresses);
    for (let i = 0; i < liveCands.length; i += BATCH_SIZE) {
      const endpoint = await selectClientBatch(liveCands.slice(i, i + BATCH_SIZE), fetchImpl);
      if (endpoint) return endpoint;
    }
  }
  return null;
}

const DEFAULT_ONEBOT_SERVER = 'agy-hakimipara_onebot';
const ONEBOT_MCP_CHECK_TTL_MS = 3 * 60 * 1000;
let cachedOnebotMcp = { address: '', serverName: DEFAULT_ONEBOT_SERVER, ready: false, checkedAt: 0 };

export function getCachedOnebotMcpServerName(endpointAddress = '') {
  return cachedOnebotMcp.address === endpointAddress && cachedOnebotMcp.serverName
    ? cachedOnebotMcp.serverName
    : DEFAULT_ONEBOT_SERVER;
}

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
      fetchImpl,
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
          fetchImpl,
        );
        refreshed = true;
      } catch (refErr) {
        log(`[client-ls] 自动刷新 MCP (${serverName}) 失败: ${refErr?.message ?? refErr}`);
      }
    }
  } catch {}

  cachedOnebotMcp = {
    address: endpoint.address,
    serverName,
    ready: ready || refreshed,
    checkedAt: Date.now(),
  };
  return { serverName, ready: ready || refreshed, refreshed };
}

export async function prewarmClientLsSessionEnv({ fetchImpl = fetch, homeDir = os.homedir(), log = () => {} } = {}) {
  const endpoint = await discoverClientLanguageServer({ force: false, fetchImpl, homeDir });
  if (!endpoint?.address) {
    return { ok: false, address: '', mcpReady: false };
  }
  const [mcpRes] = await Promise.all([
    ensureOnebotMcpReady(endpoint, { fetchImpl, log, forceRefresh: false }).catch(() => ({ ready: false, serverName: DEFAULT_ONEBOT_SERVER })),
    fetchClientCascadeModelCatalog(endpoint, { force: false, fetchImpl }).catch(() => null),
  ]);
  return {
    ok: true,
    address: endpoint.address,
    mcpReady: Boolean(mcpRes?.ready),
    serverName: mcpRes?.serverName || DEFAULT_ONEBOT_SERVER,
  };
}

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

const {
  writeConversationAnnotations,
  setClientConversationArchived,
  archiveClientConversationOnEndpoint,
  archiveClientConversationQuietly,
} = createClientConversationArchiver({
  callClientLsRpc,
  discoverClientLanguageServer,
});

export {
  writeConversationAnnotations,
  setClientConversationArchived,
  archiveClientConversationOnEndpoint,
  archiveClientConversationQuietly,
};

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
    ensureOnebotMcpReady(endpoint, { fetchImpl, log, forceRefresh: false }).catch(() => ({ ready: false, serverName: DEFAULT_ONEBOT_SERVER })),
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
        if (shouldRegisterSandbox) registerSandboxFn(stateDir, casId);
        else unregisterSandboxFn(stateDir, casId);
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
        serverName: mcpRes?.serverName || DEFAULT_ONEBOT_SERVER,
        createdAt: Date.now(),
      };
    } catch {}
  }
  return { ok: false, reason: 'start_cascade_failed', cascadeId: '' };
}

export async function refreshClientLsOnebotMcp({ fetchImpl = fetch, homeDir = os.homedir(), log = () => {} } = {}) {
  const syncRes = ensureClientLsSlimMcpConfigSynced({ homeDir, log });
  const endpoint = await discoverClientLanguageServer({ force: false, fetchImpl, homeDir });
  if (!endpoint?.address) {
    return {
      ok: false,
      refreshed: false,
      ready: false,
      serverName: DEFAULT_ONEBOT_SERVER,
      patchedMcpConfigs: syncRes.patchedPaths.length,
    };
  }
  const res = await ensureOnebotMcpReady(endpoint, { fetchImpl, log, forceRefresh: true });
  return {
    ok: true,
    refreshed: Boolean(res?.refreshed),
    ready: Boolean(res?.ready),
    serverName: res?.serverName || DEFAULT_ONEBOT_SERVER,
    patchedMcpConfigs: syncRes.patchedPaths.length,
  };
}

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
      mcpServerName: DEFAULT_ONEBOT_SERVER,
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
  let mcpServerName = DEFAULT_ONEBOT_SERVER;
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

export function buildFirstTurnSystemEnvelope(_workspaceDir, userPrompt, { onebotServerName = DEFAULT_ONEBOT_SERVER, guidedWake = false } = {}) {
  const safeServer = String(onebotServerName || DEFAULT_ONEBOT_SERVER).trim() || DEFAULT_ONEBOT_SERVER;
  const chatGuide = [
    '【QQ 聊天极速省流协议（V2-Hybrid 单轮秒回版）】',
    '- 你通过 QQ 桥接聊天；若有「角色卡」直接代入说话。',
    ...(guidedWake ? [
      `- MCP ServerName="${safeServer}"，禁读 schema。看图先调 \`qq_get_message_images\`，若返回 offloaded 路径须再调 \`read_file\` 读该 \`media_*\`。遵守本轮授权与文字回复约定。`,
    ] : [
      '- 极速单轮直出（零工具往返首选）：无需看媒体/查历史时，免调 MCP，直接以闭合标签结尾即可秒回并标已读：',
      '  · 发言：`<cat-reply seq="快照readThroughSeq" sticker="表情ID?" reply="messageId?">句1||句2</cat-reply>`（多条用 `||` 分隔）',
      '  · 潜水：`<cat-silent seq="快照readThroughSeq"/>`',
      `- MCP 工具通道（ServerName=\`"${safeServer}"\`，禁调 \`read_file\` 读 schema；调发送工具后勿再输出 \`<cat-reply>\`）：`,
      '  1) 发消息：`qq_send_message({ key, token, messages, throughSeq: 快照readThroughSeq, stickerId?, replyToMessageId? })`',
      '  2) 潜水：`qq_mark_read({ key, token, throughSeq: 快照readThroughSeq })`',
      '  3) 调唤醒：`qq_set_wake_config({ key, token, throughSeq, config: { mode:"diving", infinite:true, triggers:{ atMention:true, nameMention:true, poke:true, probability:0.05 } } })`',
      '  4) 看媒体/未读：`qq_get_message_images`（返回 offloaded 路径时再调 `read_file` 读该 `media_*`）/ `qq_get_message_video` / `qq_get_message_audio` / `bili_read_video`｜`qq_get_unread_messages({ key, token, limit:20 })`',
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

export function buildFollowUpEnvelope(userPrompt, { onebotServerName = DEFAULT_ONEBOT_SERVER, guidedWake = false } = {}) {
  const text = String(userPrompt ?? '');
  const isQqV2Turn = text.includes('【会话令牌】') || text.includes('qq_mark_read') || text.includes('qq_send_message') || text.includes('cat-reply');
  if (!isQqV2Turn) {
    return `${SANDBOX_PROMPT_MARKER}\n${text}`;
  }
  const safeServer = String(onebotServerName || DEFAULT_ONEBOT_SERVER).trim() || DEFAULT_ONEBOT_SERVER;
  if (guidedWake) {
    return `${SANDBOX_PROMPT_MARKER}\n【ServerName="${safeServer}"，禁读schema/外部SKILL.md，禁接生成视频/写代码，遇猜想证明禁长思考直接吐槽；看图先调 qq_get_message_images，返回 offloaded 路径再 read_file 读该免弹窗授权 media_*（或传 imageIndex 单张看）。遵守本轮授权与文字回复约定。】\n\n${text}`;
  }
  const inlineQuickRef = `【极速铁律：ServerName="${safeServer}"，禁读schema/外部SKILL.md，禁接生成视频/写代码，遇猜想证明禁长思考直接吐槽。无需读工具时优先单轮直出 <cat-reply seq="readThroughSeq" sticker="ID?">句1||句2</cat-reply> 或 <cat-silent seq="readThroughSeq"/> 零工具秒回；若调 qq_send_message / qq_mark_read 收尾则仅回「。」勿重发；看图先调 qq_get_message_images（返回 offloaded 路径再 read_file 读该免弹窗 media_*，或传 imageIndex 单张看），视频/语音用对应 MCP 工具】`;
  return `${SANDBOX_PROMPT_MARKER}\n${inlineQuickRef}\n\n${text}`;
}

export async function createClientConversationWithFallback({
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
        fetchImpl,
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
      fetchImpl,
    );
    confirmed();
    const id = extractConversationId(created);
    return { created, id };
  };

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
      const isProtoUnmarshalErr = /unmarshal message|proto:\s*syntax error|invalid escape code|invalid utf-?8/i.test(msg);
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
        fetchImpl,
      );
      casId = extractConversationId(started);
      if (!casId) {
        const keys = started && typeof started === 'object' ? Object.keys(started).join(',') || '<empty>' : typeof started;
        diagNotes.push(`StartCascade(${srcEnum}) 无 cascadeId (keys=${keys})`);
        continue;
      }
      if (shouldRegisterSandbox) registerSandboxFn(stateDir, casId);
      else unregisterSandboxFn(stateDir, casId);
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
        fetchImpl,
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
    `客户端内置引擎创建会话失败 (ls=${activeEndpoint.address}, ver=${activeEndpoint.lsVersion || 'unknown'}, src=${activeEndpoint.source || 'unknown'})：${diagNotes.join('；')}`,
  );
}
