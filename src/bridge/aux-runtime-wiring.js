/**
 * Bridge 辅助推理联动、弹性上下文轮转、B 站漫游封面与控制台鉴权护栏装配层 (src/bridge/aux-runtime-wiring.js)
 *
 * 从 src/bridge.js 抽离高内聚辅助装配胶水，降低主入口体积并支持 semanticAux 自动复用 agy.externalApi 凭据。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DEFAULT_AGY_MODEL,
  executeAgyCliPrintTurn,
  resolveAgyBinary,
  resolveEffectiveContextGuard,
} from '../agy-client.js';
import {
  archiveClientConversationQuietly,
  executeClientLsTurn,
} from '../client-ls-runner.js';
import {
  executeExternalChatTurn,
  isExternalChatBackendMode,
  isExternalProviderConfigured,
  normalizeExternalApiConfig,
} from '../external-chat-backend.js';
import { createSemanticAuxClient } from '../semantic-backend.js';
import { createElasticRolloverManager } from '../v2-hybrid-speedup.js';

/**
 * 解析 semanticAux 实际生效配置：
 * 当用户未单独给 semanticAux 填写 apiKey，但已在主聊天配置了 agy.externalApi 时，
 * 自动复用主聊天的 OpenAI 兼容端点/密钥（或回落至 antigravityChatFn 走 Gemini 官方 API），免去重复填两遍密钥。
 */
export function resolveEffectiveSemanticAuxConfig(cfg = {}, extCfgRaw = null) {
  const sem = (cfg?.semanticAux && typeof cfg.semanticAux === 'object') ? cfg.semanticAux : {};
  if (sem.apiKey && String(sem.apiKey).trim()) {
    return sem;
  }
  const rawExt = (extCfgRaw && typeof extCfgRaw === 'object')
    ? extCfgRaw
    : (cfg?.agy?.externalApi && typeof cfg.agy.externalApi === 'object' ? cfg.agy.externalApi : {});
  const ext = normalizeExternalApiConfig(rawExt);
  const openaiOk = isExternalProviderConfigured(ext, 'openai-compat');
  const geminiOk = isExternalProviderConfigured(ext, 'gemini-api');
  const backendMode = String(cfg?.agy?.backendMode || cfg?.agy?.mode || 'auto').trim().toLowerCase();
  const oaKey = String(ext.openaiApiKey || '');

  if (sem.chatProvider === 'openai-compat') {
    if (openaiOk) {
      return {
        ...sem,
        baseUrl: sem.baseUrl || ext.openaiBaseUrl,
        apiKey: oaKey,
        chatModel: sem.chatModel || ext.openaiModel || 'gpt-4o-mini',
      };
    }
    if (geminiOk) {
      return {
        ...sem,
        chatProvider: 'antigravity',
      };
    }
  } else if (backendMode === 'openai-compat' && openaiOk) {
    return {
      ...sem,
      chatProvider: sem.chatProvider || 'openai-compat',
      baseUrl: sem.baseUrl || ext.openaiBaseUrl,
      apiKey: oaKey,
      chatModel: sem.chatModel || ext.openaiModel || 'gpt-4o-mini',
    };
  }
  return sem;
}

export function createSemanticAndRolloverRuntime({
  ROOT,
  STATE_DIR,
  getCfg,
  getApi,
  getState,
  getIsAgyBackend,
  runtimeDb,
  slowWorkerPool,
  proxyAwareFetch,
  compressPrivateSessionSummaryV2,
  sanitizeUntrustedText,
  truncateText,
  log,
}) {
  const SEMANTIC_AUX_WS_DIR = path.join(STATE_DIR, 'semantic-aux-workspace');
  try { fs.mkdirSync(SEMANTIC_AUX_WS_DIR, { recursive: true }); } catch {}
  let activeSemanticAuxTurns = 0;

  const semanticAux = createSemanticAuxClient({
    getConfig: () => {
      const cfg = getCfg();
      const api = getApi();
      const rawExt = api?.getExternalApiConfig?.({ maskSecret: false }) || cfg?.agy?.externalApi;
      return resolveEffectiveSemanticAuxConfig(cfg, rawExt);
    },
    antigravityChatFn: async ({ model, prompt, timeoutMs }) => {
      const cfg = getCfg();
      const api = getApi();
      activeSemanticAuxTurns += 1;
      try {
        const targetModel = model || cfg.agy?.model || DEFAULT_AGY_MODEL;
        const backendMode = String(cfg.agy?.backendMode || 'auto').toLowerCase();
        const cliBin = resolveAgyBinary(cfg.agy?.binaryPath || '', { dataDir: ROOT });
        const runCliFallback = () => executeAgyCliPrintTurn({
          binaryPath: cliBin,
          dataDir: ROOT,
          workspaceDir: SEMANTIC_AUX_WS_DIR,
          botAgyHome: cfg.agy?.botAgyHome || process.env.BOT_AGY_HOME || '',
          model: targetModel,
          effort: cfg.agy?.effort || 'low',
          promptText: prompt,
          timeoutMs: timeoutMs || 45_000,
        });
        const runClientLs = async () => {
          let convId = '';
          let settledCleanly = false;
          const rawPrompt = String(prompt ?? '');
          const sandboxPrompt = rawPrompt.startsWith('<!-- qq-cat-sandbox -->')
            ? rawPrompt
            : `<!-- qq-cat-sandbox -->\n${rawPrompt}`;
          try {
            try { fs.mkdirSync(SEMANTIC_AUX_WS_DIR, { recursive: true }); } catch {}
            const res = await executeClientLsTurn({
              workspaceDir: SEMANTIC_AUX_WS_DIR,
              stateDir: STATE_DIR,
              sessionKey: 'semantic-aux',
              model: targetModel,
              promptText: sandboxPrompt,
              rawEnvelope: true,
              registerSandbox: true,
              customTags: ['qq-cat', 'semantic-aux'],
              timeoutMs: timeoutMs || 45_000,
              log: () => {},
              onConversationId: (id) => { convId = id; },
            });
            convId = res?.conversationId || convId;
            settledCleanly = true;
            return res?.response || '';
          } finally {
            if (convId && !settledCleanly) {
              void archiveClientConversationQuietly(convId, { tags: ['qq-cat', 'semantic-aux'] }).catch(() => {});
            }
          }
        };

        const runExt = (prov, isFb = false) => executeExternalChatTurn({
          provider: prov,
          extCfg: api.getExternalApiConfig({ maskSecret: false }),
          isQuotaFallback: isFb,
          promptText: prompt,
          workspaceDir: SEMANTIC_AUX_WS_DIR,
          stateDir: STATE_DIR,
          timeoutMs: timeoutMs || 45_000,
          fetchImpl: proxyAwareFetch,
        });
        try { fs.mkdirSync(SEMANTIC_AUX_WS_DIR, { recursive: true }); } catch {}
        if (isExternalChatBackendMode(backendMode)) return (await runExt(backendMode, false))?.response || '';
        if (backendMode === 'agy-cli') return (await runCliFallback())?.response || '';
        if (backendMode === 'client-ls') return await runClientLs();
        try {
          return await runClientLs();
        } catch (lsErr) {
          if (cliBin) {
            log(`[semantic-aux] 客户端 LS 不可用 (${lsErr?.message ?? lsErr})，自动回退 agy --print 单轮执行`);
            return (await runCliFallback())?.response || '';
          }
          const fbExt = api.getFallbackExternalBackend?.();
          if (fbExt) return (await runExt(fbExt, true))?.response || '';
          throw lsErr;
        }
      } finally {
        activeSemanticAuxTurns = Math.max(0, activeSemanticAuxTurns - 1);
      }
    },
    log,
  });

  const cfgInit = getCfg();
  const elasticRollover = createElasticRolloverManager({
    defaultPreWashLeadTurns: Number(cfgInit.agy?.contextGuard?.preWashLeadTurns) || 4,
    maxActiveGroupPool: Number(cfgInit.agy?.contextGuard?.maxActiveGroupPool) || 5,
    summarizeFn: async (targetKey, stObj) => {
      const cfg = getCfg();
      const guard = resolveEffectiveContextGuard(cfg.agy?.contextGuard, targetKey);
      if (guard.isPrivateOverride) return compressPrivateSessionSummaryV2(targetKey, stObj, guard);
      if (!cfg.semanticAux?.enabled || typeof semanticAux?.chatJson !== 'function') return '';
      const unreadSeqs = new Set((Array.isArray(stObj?.unread) ? stObj.unread : []).map((u) => u?.seq).filter(Boolean));
      const readHist = (Array.isArray(stObj?.recentMessages) ? stObj.recentMessages : []).filter((m) => m && !unreadSeqs.has(m.seq)).slice(-28);
      if (readHist.length < 4) return '';
      const lines = readHist.map((m) => {
        const who = m.isSelf ? '猫猫' : (m.isOwner ? '管理员' : sanitizeUntrustedText(m.sender || '群友'));
        const txt = truncateText(sanitizeUntrustedText(String(m.plain || m.text || '')), 140);
        return txt ? `${who}: ${txt}` : '';
      }).filter(Boolean);
      if (lines.length < 4) return '';
      const res = await semanticAux.chatJson({
        systemPrompt: '你是群聊/私聊高密度接力摘要助手。请将下方对话浓缩为 220 字以内的中文接力摘要，输出 JSON：{"summary":"重点保留当前未完结话题、活跃发言人、双方约定与猫猫刚才的态度"}。严禁编造事实。',
        userPrompt: `会话: ${targetKey}\n近期对话:\n${lines.join('\n')}`,
        timeoutMs: 3500,
      });
      return String(res?.summary || '').trim();
    },
    onEvictGroup: (evictedKey) => {
      const state = getState();
      const api = getApi();
      const sid = state?.sessions?.[evictedKey];
      if (sid && getIsAgyBackend()) {
        try { api._closeWarmProcess?.(sid); } catch {}
      }
    },
    log,
  });

  globalThis.__runtimeDbClose = () => {
    try { slowWorkerPool.close(); } catch {}
    try { runtimeDb.close(); } catch {}
  };

  return {
    semanticAux,
    elasticRollover,
    hasActiveSemanticAuxTurns: () => activeSemanticAuxTurns > 0,
  };
}

export function createBiliRoamCoverRuntime({
  biliRuntime,
  canonicalV2Key,
  parsePlatformKey,
  sendChainFor,
  rememberSendChain,
  getSendWebImageV2,
  log,
}) {
  function roamCoverKeyVariants(key) {
    const raw = String(key || '').trim();
    if (!raw) return [];
    const out = new Set([raw]);
    const canon = canonicalV2Key(raw);
    if (canon) out.add(canon);
    const parsed = parsePlatformKey(raw);
    if (parsed && (!parsed.platform || parsed.platform === 'qq')) {
      out.add(parsed.bareKey);
      out.add(`qq:${parsed.bareKey}`);
    }
    return [...out];
  }

  function clearPendingRoamCoverByKey(key) {
    const map = biliRuntime.pendingRoamCovers;
    if (!(map instanceof Map) || !key) return;
    for (const k of roamCoverKeyVariants(key)) map.delete(k);
  }

  function queuePendingRoamCoverIfAny(key) {
    const map = biliRuntime.pendingRoamCovers;
    if (!(map instanceof Map) || map.size === 0 || !key) return;
    const rawKey = String(key).trim();
    const variants = roamCoverKeyVariants(rawKey);
    let entry = null;
    for (const k of variants) {
      if (map.has(k)) {
        entry = entry || map.get(k);
        map.delete(k);
      }
    }
    if (!entry) return;
    if (entry.expiresAt > 0 && Date.now() > entry.expiresAt) return;
    if (!entry.imageUrl) return;
    const sendWebImageV2 = getSendWebImageV2();
    const coverChain = sendChainFor(rawKey)
      .then(async () => {
        await sendWebImageV2(rawKey, {
          imageUrl: entry.imageUrl,
          inlineOnCurrentChain: true,
          customDelayMs: 0,
          fromPendingRoamCover: true,
        });
        log(`[bili-roam-cover] 猫猫开口分享 ${entry.bvid || ''}，已随首条发言先行发出封面图 (${rawKey})`);
      })
      .catch((covErr) => {
        log(`[bili-roam-cover] 向 ${rawKey} 附带 B 站封面图失败（不影响文字分享）：${covErr?.message ?? covErr}`);
      });
    rememberSendChain(rawKey, coverChain);
  }

  return {
    roamCoverKeyVariants,
    clearPendingRoamCoverByKey,
    queuePendingRoamCoverIfAny,
  };
}

const adminOnlyV2Paths = [
  '/api/socialV2/config',
  '/api/socialV2/session-hints',
  '/api/socialV2/session-wake',
  '/api/socialV2/custom-preset',
  '/api/socialV2/activity',
  '/api/socialV2/reset',
  '/api/socialV2/states',
  '/api/socialV2/wake',
  '/api/socialV2/wake-quota-reset',
  '/api/socialV2/initial-prompt',
  '/api/permissions',
  '/api/silence-judge',
  '/api/small-model-hub',
];
export const ADMIN_ONLY_V2_PATHS = Object.freeze(adminOnlyV2Paths);

export const TOKENLESS_AGENT_ALLOWED_PREFIXES = Object.freeze([
  '/api/send/',
  '/api/images/',
  '/api/bili/agent/',
  '/api/douyin/agent/',
  '/api/qzone/agent/',
  '/api/ncm/agent/',
  '/api/music/agent/listen',
  '/api/music/agent/search',
  '/api/shared-memory/desktop/',
  '/api/remote-task/agent/',
]);

export function createConsoleAuthAndTurnGuards({
  findSocialV2StateReadOnly,
  reverse,
  getState,
  hasActiveSemanticAuxTurns,
  v2TurnStartAt,
  learnerCollectors,
  biliRuntime,
  isOwnerChatSessionKey,
  isOwnerBiliSessionKey,
}) {
  const tokenEq = (a, b) => {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
    const x = Buffer.from(a, 'utf8');
    const y = Buffer.from(b, 'utf8');
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };

  const agentTokenOk = (key, token) => {
    const st = findSocialV2StateReadOnly(key);
    return !!st && !!st.agentToken && tokenEq(token, st.agentToken);
  };

  const resolveKeyBySessionId = (sid) => {
    if (!sid) return '';
    const hit = reverse.get(sid);
    if (hit) return hit;
    const state = getState();
    for (const [k, sVal] of Object.entries(state?.sessions || {})) {
      if (sVal === sid) return k;
    }
    return '';
  };

  const hasActiveNonOwnerCatTurn = () => {
    const now = Date.now();
    const activeSemanticAuxTurns = Number(hasActiveSemanticAuxTurns());
    if (activeSemanticAuxTurns > 0) return true;
    for (const sid of v2TurnStartAt.keys()) {
      const k = resolveKeyBySessionId(sid);
      if (!k || !isOwnerChatSessionKey(k)) return true;
    }
    for (const sid of learnerCollectors.keys()) {
      if (!isOwnerBiliSessionKey(sid)) return true;
    }
    for (const [sid, val] of biliRuntime.activeTurns.entries()) {
      const count = typeof val === 'object' ? (Number(val?.count) || 0) : (val ? 1 : 0);
      const ts = typeof val === 'object' ? (Number(val?.updatedAt) || 0) : Number(val);
      if (count > 0 && ts > 0 && now - ts < 15 * 60_000 && !isOwnerBiliSessionKey(sid)) return true;
    }
    return false;
  };

  return {
    tokenEq,
    agentTokenOk,
    resolveKeyBySessionId,
    hasActiveNonOwnerCatTurn,
  };
}
