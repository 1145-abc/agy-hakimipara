/**
 * SQLite 分层记忆、三维权限矩阵与沉默判官 HTTP 路由模块 (src/routes/memory-v2.js)
 */
import path from 'node:path';
import { normalizeAffectionConfig } from '../affection-system.js';
import { extractPromisesFromText } from '../cat-memory-v20.js';
import { isVirtualSystemFriend } from '../contacts-filter.js';
import {
  cleanQqAccountRef,
  cleanWechatAccountRef,
  normalizeIdentityLinkItem,
  normalizeIdentityLinks,
} from '../identity-links.js';
import {
  computeNextSpecialDayOccurrence,
  describeSpecialDayCountdown,
  formatLunarMonthDay,
  getUpcomingMajorFestival,
  solarToLunar,
  toBeijingYmd,
} from '../lunar-days.js';

/**
 * 创建权限矩阵 / 沉默判官 / SQLite 记忆路由处理器。
 * @param {object} ctx
 */
export function createMemoryV2Routes(ctx) {
  const {
    getCfg,
    ROOT,
    readConfigObject,
    atomicWriteJson,
    botPermissions,
    silenceJudge,
    sqliteMemory,
    semanticAux,
    normalizeSemanticAuxConfig,
    maskSemanticAuxConfig,
    runSleepWithSemantic,
    embedSingleFactQuietly,
    currentEmbeddingModelLabel,
    getMemContactsCached,
    dismissFriendProfile = () => false,
    undismissFriendProfile = () => false,
    sanitizeDisplayName,
    getRoleName = () => '哈基米',
    log = () => {},
  } = ctx;

  return async function handleMemoryV2Routes(req, _res, url, { readBody, sendJson }) {
    const cfg = getCfg();

    if (url.pathname === '/api/permissions') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
        return true;
      }
      if (req.method === 'GET') {
        sendJson({ ok: true, config: botPermissions.getConfig(), allowGroups: cfg.allow?.groups || [] });
        return true;
      }
      if (req.method === 'POST') {
        const body = await readBody();
        const next = botPermissions.updateConfig(body && typeof body === 'object' ? body : {});
        log('控制台：三维 QQ 动作权限矩阵已更新并热生效');
        import('../client-ls-runner.js')
          .then((m) => m.refreshClientLsOnebotMcp?.({ fetchImpl: ctx.fetchImpl || fetch, log }))
          .catch(() => {});
        sendJson({ ok: true, config: next });
        return true;
      }
    }

    if (url.pathname === '/api/silence-judge') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
        return true;
      }
      if (req.method === 'GET') {
        sendJson({ ok: true, stats: silenceJudge.getStats(), config: silenceJudge.getConfig() });
        return true;
      }
      if (req.method === 'POST') {
        const body = await readBody();
        if (body?.resetStats === true) silenceJudge.resetStats();
        const next = silenceJudge.updateConfig(body && typeof body === 'object' ? body : {});
        const configFile = path.join(ROOT, 'config.json');
        const file = readConfigObject(configFile);
        file.socialV2 = { ...(file.socialV2 ?? {}), silenceJudge: next };
        atomicWriteJson(configFile, file);
        if (!cfg.socialV2 || typeof cfg.socialV2 !== 'object') cfg.socialV2 = {};
        cfg.socialV2.silenceJudge = next;
        log(`控制台：沉默轮旁路判官已更新 (mode=${next.mode}, threshold=${next.threshold}, driver=${next.judgeDriver})`);
        sendJson({ ok: true, config: next, stats: silenceJudge.getStats() });
        return true;
      }
    }

    if (url.pathname === '/api/small-model-hub') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const normFn = typeof normalizeSemanticAuxConfig === 'function' ? normalizeSemanticAuxConfig : ((x) => x);
      const maskFn = typeof maskSemanticAuxConfig === 'function' ? maskSemanticAuxConfig : ((x) => x);
      const buildSnapshot = () => {
        const cg = cfg.socialV2?.contextGovernance || {};
        const aff = cfg.socialV2?.affection || {};
        return {
          ok: true,
          semanticAux: maskFn(cfg.semanticAux),
          silenceJudge: silenceJudge.getConfig(),
          silenceStats: silenceJudge.getStats(),
          tasks: {
            sleepLlmEnabled: Boolean(cfg.semanticAux?.sleepLlmEnabled),
            rolloverAutoSummary: cg.compressMode !== 'zero_token',
            affectionAutoBg: Boolean(aff.autoBackgroundEval),
          },
        };
      };
      if (req.method === 'GET') {
        sendJson(buildSnapshot());
        return true;
      }
      if (req.method === 'POST') {
        const body = (await readBody()) || {};
        if (body.resetStats === true) silenceJudge.resetStats();

        const configFile = path.join(ROOT, 'config.json');
        const file = readConfigObject(configFile);

        if (body.silenceJudge && typeof body.silenceJudge === 'object' && !Array.isArray(body.silenceJudge)) {
          const nextSj = silenceJudge.updateConfig(body.silenceJudge);
          if (!cfg.socialV2 || typeof cfg.socialV2 !== 'object') cfg.socialV2 = {};
          cfg.socialV2.silenceJudge = nextSj;
          file.socialV2 = { ...(file.socialV2 ?? {}), silenceJudge: nextSj };
        }

        if (body.semanticAux && typeof body.semanticAux === 'object' && !Array.isArray(body.semanticAux)) {
          // 仅更新对话小模型与相关开关，严格保留现有的向量 Embedding 字段不被覆盖
          const prevSem = cfg.semanticAux || {};
          const patchSem = { ...prevSem, ...body.semanticAux };
          if (!Object.hasOwn(body.semanticAux, 'embeddingEnabled')) patchSem.embeddingEnabled = prevSem.embeddingEnabled;
          if (!Object.hasOwn(body.semanticAux, 'embeddingBackend')) patchSem.embeddingBackend = prevSem.embeddingBackend;
          if (!Object.hasOwn(body.semanticAux, 'embeddingBaseUrl')) patchSem.embeddingBaseUrl = prevSem.embeddingBaseUrl;
          if (!Object.hasOwn(body.semanticAux, 'embeddingModel')) patchSem.embeddingModel = prevSem.embeddingModel;
          if (!body.semanticAux.openaiApiKey) delete patchSem.openaiApiKey;
          if (!body.semanticAux.embeddingApiKey) delete patchSem.embeddingApiKey;
          const nextSem = normFn(patchSem, prevSem);
          cfg.semanticAux = nextSem;
          file.semanticAux = nextSem;
        }

        if (body.tasks && typeof body.tasks === 'object' && !Array.isArray(body.tasks)) {
          if (typeof body.tasks.sleepLlmEnabled === 'boolean') {
            const nextSem = normFn({ ...(cfg.semanticAux || {}), sleepLlmEnabled: body.tasks.sleepLlmEnabled }, cfg.semanticAux);
            cfg.semanticAux = nextSem;
            file.semanticAux = nextSem;
          }
          if (typeof body.tasks.rolloverAutoSummary === 'boolean') {
            const modeVal = body.tasks.rolloverAutoSummary ? 'auto' : 'zero_token';
            if (!cfg.socialV2 || typeof cfg.socialV2 !== 'object') cfg.socialV2 = {};
            cfg.socialV2.contextGovernance = {
              ...(cfg.socialV2.contextGovernance ?? {}),
              compressMode: modeVal,
              privateCompressMode: modeVal,
            };
            file.socialV2 = {
              ...(file.socialV2 ?? {}),
              contextGovernance: {
                ...(file.socialV2?.contextGovernance ?? {}),
                compressMode: modeVal,
                privateCompressMode: modeVal,
              },
            };
          }
          if (typeof body.tasks.affectionAutoBg === 'boolean') {
            if (!cfg.socialV2 || typeof cfg.socialV2 !== 'object') cfg.socialV2 = {};
            cfg.socialV2.affection = {
              ...(cfg.socialV2.affection ?? {}),
              autoBackgroundEval: body.tasks.affectionAutoBg,
            };
            ctx.sqliteMemory?.setAffectionConfig?.(cfg.socialV2.affection);
            file.socialV2 = {
              ...(file.socialV2 ?? {}),
              affection: {
                ...(file.socialV2?.affection ?? {}),
                autoBackgroundEval: body.tasks.affectionAutoBg,
              },
            };
          }
        }

        atomicWriteJson(configFile, file);
        log(`控制台：小模型与唤醒预判中枢已更新 (aux=${Boolean(cfg.semanticAux?.enabled)}, sj=${cfg.socialV2?.silenceJudge?.mode}/${cfg.socialV2?.silenceJudge?.judgeDriver})`);
        sendJson(buildSnapshot());
        return true;
      }
    }

    if (url.pathname === '/api/semantic-aux' || url.pathname.startsWith('/api/semantic-aux/')) {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const normFn = typeof normalizeSemanticAuxConfig === 'function' ? normalizeSemanticAuxConfig : ((x) => x);
      const maskFn = typeof maskSemanticAuxConfig === 'function' ? maskSemanticAuxConfig : ((x) => x);
      const resolveActiveEmbedModel = () => {
        const lbl = typeof currentEmbeddingModelLabel === 'function' ? String(currentEmbeddingModelLabel() || '').trim() : '';
        return lbl && lbl !== 'none' ? lbl : '';
      };
      if (req.method === 'GET' && url.pathname === '/api/semantic-aux') {
        const activeModel = resolveActiveEmbedModel();
        sendJson({
          ok: true,
          config: maskFn(cfg.semanticAux),
          embeddingStats: sqliteMemory?.getEmbeddingStats?.(activeModel) || { totalFacts: 0, embeddedFacts: 0, missingFacts: 0, mismatchedFacts: 0, models: [] },
          silenceStats: silenceJudge?.getStats?.() || {},
        });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/semantic-aux') {
        const body = await readBody();
        const next = normFn(body && typeof body === 'object' ? body : {}, cfg.semanticAux);
        const configFile = path.join(ROOT, 'config.json');
        const file = readConfigObject(configFile);
        file.semanticAux = next;
        atomicWriteJson(configFile, file);
        cfg.semanticAux = next;
        const activeModel = resolveActiveEmbedModel();
        let autoSynced = null;
        if (next.enabled && next.embeddingEnabled && next.embeddingBackend === 'local-hash' && semanticAux && typeof sqliteMemory?.syncMissingEmbeddings === 'function') {
          try {
            const modelLabel = activeModel || 'local-hash-256d';
            autoSynced = await sqliteMemory.syncMissingEmbeddings({
              embedFn: (txt) => semanticAux.embedText(txt),
              modelName: modelLabel,
              limit: 500,
            });
          } catch {}
        }
        log(`控制台：可选语义增强配置已更新 (enabled=${next.enabled}, backend=${next.backend}, embed=${next.embeddingEnabled ? next.embeddingBackend : 'off'})`);
        sendJson({
          ok: true,
          config: maskFn(next),
          autoSynced,
          embeddingStats: sqliteMemory?.getEmbeddingStats?.(activeModel) || { totalFacts: 0, embeddedFacts: 0, missingFacts: 0, mismatchedFacts: 0, models: [] },
        });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/semantic-aux/test') {
        if (!semanticAux) {
          sendJson({ ok: false, error: '语义辅助客户端未初始化' }, 503);
          return true;
        }
        let body = {};
        try { body = await readBody(); } catch { body = {}; }
        const overrideCfg = body && typeof body === 'object' && Object.keys(body).length > 0 ? body : null;
        const testRes = await semanticAux.testConnectivity(overrideCfg);
        sendJson(testRes, 200);
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/semantic-aux/sync-embeddings') {
        if (!semanticAux || !sqliteMemory?.syncMissingEmbeddings) {
          sendJson({ ok: false, error: '向量索引模块未就绪' }, 503);
          return true;
        }
        const body = await readBody();
        const forceAll = body?.rebuild === true || body?.forceAll === true;
        const limit = Math.min(2000, Math.max(1, Number(body?.limit) || (forceAll ? 500 : 200)));
        const modelLabel = resolveActiveEmbedModel();
        const syncRes = await sqliteMemory.syncMissingEmbeddings({
          embedFn: (txt) => semanticAux.embedText(txt),
          modelName: modelLabel,
          limit,
          includeMismatched: body?.includeMismatched !== false,
          forceAll,
        });
        sendJson({ ok: true, ...syncRes, embeddingStats: sqliteMemory.getEmbeddingStats(modelLabel) });
        return true;
      }
      sendJson({ ok: false, error: 'not found' }, 404);
      return true;
    }

    if (!url.pathname.startsWith('/api/memory-v2/')) return false;

    if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
      sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
      return true;
    }

    if (url.pathname === '/api/memory-v2/identity-links') {
      const ownerQqSet = new Set(
        [
          cfg.ownerQq,
          cfg.ownerQQ,
          cfg.allow?.owner,
          ...(Array.isArray(cfg.allow?.owners) ? cfg.allow.owners : []),
        ]
          .flatMap((v) => String(v ?? '').split(/[,\s]+/))
          .map((s) => cleanQqAccountRef(s))
          .filter(Boolean),
      );
      const ownerQQ = [...ownerQqSet][0] || '';
      const rawOwnerWechat = String(cfg.wechat?.ownerWechatId || '').trim();
      const resolvedOwnerWechatUid = (typeof ctx.resolveOwnerWechatUid === 'function' ? String(ctx.resolveOwnerWechatUid() || '').trim() : '')
        || cleanWechatAccountRef(rawOwnerWechat);
      const ownerPair = {
        ownerQQ,
        ownerWechatId: rawOwnerWechat,
        resolvedOwnerWechatUid,
        dualConfigured: Boolean(ownerQQ && rawOwnerWechat),
      };
      if (req.method === 'GET') {
        const links = normalizeIdentityLinks(cfg.socialV2?.identityLinks);
        const resolvedLinks = typeof ctx.getResolvedIdentityLinks === 'function'
          ? ctx.getResolvedIdentityLinks()
          : [];
        sendJson({ ok: true, ownerPair, links, resolvedLinks });
        return true;
      }
      if (req.method === 'POST') {
        const body = await readBody();
        const action = String(body?.action || '').trim().toLowerCase();
        const curLinks = normalizeIdentityLinks(cfg.socialV2?.identityLinks);
        let candidateLinks = curLinks;
        const checkOwnerCollision = (item) => {
          if (!item) return '';
          const qqClean = cleanQqAccountRef(item.qq);
          const wxClean = cleanWechatAccountRef(item.wechat);
          if (qqClean && ownerQqSet.has(qqClean)) {
            return '主人双端身份已通过「管理员 QQ + 主人微信 ID」自动互通，普通绑定不可占用主人 QQ';
          }
          const lowerWx = wxClean.toLowerCase();
          if (
            wxClean
            && (
              (rawOwnerWechat && lowerWx === cleanWechatAccountRef(rawOwnerWechat).toLowerCase())
              || (resolvedOwnerWechatUid && wxClean === resolvedOwnerWechatUid)
            )
          ) {
            return '主人双端身份已通过「管理员 QQ + 主人微信 ID」自动互通，普通绑定不可占用主人微信 ID';
          }
          return '';
        };
        if (action === 'delete') {
          const targetId = String(body?.id || '').trim();
          if (!targetId) {
            sendJson({ ok: false, error: '请指定待删除的绑定 ID' }, 400);
            return true;
          }
          candidateLinks = curLinks.filter((x) => x.id !== targetId);
        } else if (action === 'upsert') {
          const normItem = normalizeIdentityLinkItem(body?.item || body, curLinks.length);
          if (!normItem) {
            sendJson({ ok: false, error: '请填写有效的数字 QQ 号与微信会话 ID / wxid / 备注' }, 400);
            return true;
          }
          const errMsg = checkOwnerCollision(normItem);
          if (errMsg) {
            sendJson({ ok: false, error: errMsg }, 400);
            return true;
          }
          const filtered = curLinks.filter(
            (x) => x.id !== normItem.id && x.qq !== normItem.qq && x.wechat.toLowerCase() !== normItem.wechat.toLowerCase(),
          );
          candidateLinks = [...filtered, normItem];
        } else if (Array.isArray(body?.links)) {
          for (const raw of body.links) {
            const errMsg = checkOwnerCollision(raw);
            if (errMsg) {
              sendJson({ ok: false, error: errMsg }, 400);
              return true;
            }
          }
          candidateLinks = normalizeIdentityLinks(body.links);
        } else {
          sendJson({ ok: false, error: '无效的身份绑定请求参数' }, 400);
          return true;
        }
        const nextLinks = normalizeIdentityLinks(candidateLinks.filter((x) => !checkOwnerCollision(x)));
        const configFile = path.join(ROOT, 'config.json');
        const file = readConfigObject(configFile);
        file.socialV2 = { ...(file.socialV2 ?? {}), identityLinks: nextLinks };
        atomicWriteJson(configFile, file);
        if (!cfg.socialV2 || typeof cfg.socialV2 !== 'object') cfg.socialV2 = {};
        cfg.socialV2.identityLinks = nextLinks;
        let merged = null;
        try { merged = sqliteMemory?.mergeAllUsersAffectionNow?.() || null; } catch {}
        const resolvedLinks = typeof ctx.getResolvedIdentityLinks === 'function'
          ? ctx.getResolvedIdentityLinks()
          : [];
        log(`控制台：跨平台同人身份绑定已更新（共 ${nextLinks.length} 组）`);
        sendJson({ ok: true, ownerPair, links: nextLinks, resolvedLinks, merged });
        return true;
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/memory-v2/overview') {
      const groupId = String(url.searchParams.get('groupId') ?? '').trim();
      const scope = String(url.searchParams.get('scope') ?? '').trim();
      const query = String(url.searchParams.get('q') ?? '').trim();
      const forceContacts = url.searchParams.get('refresh') === '1';
      const ov = sqliteMemory.getOverview({ groupId, scope, factQuery: query });
      const { friends, friendMap, groupMap, dismissedFriendUids } = await getMemContactsCached(forceContacts);
      const visibleFriends = (Array.isArray(friends) ? friends : []).filter((f) => !isVirtualSystemFriend(f));
      const rawProfiles = Array.isArray(ov.profiles) ? ov.profiles : [];
      const uidFallbackNick = new Map();
      for (const p of rawProfiles) {
        const n = sanitizeDisplayName(p?.nickname, 40);
        if (p?.userId && n && n !== '私聊') uidFallbackNick.set(String(p.userId), n);
      }
      const enriched = rawProfiles.map((p) => {
        const rawFriendInfo = friendMap.get(String(p.userId || ''));
        const fInfo = rawFriendInfo && !isVirtualSystemFriend(rawFriendInfo) ? rawFriendInfo : null;
        const gName = p.groupId === 'private' ? '私聊好友' : (groupMap.get(String(p.groupId || '')) || '');
        const curNick = sanitizeDisplayName(p.nickname, 40);
        const resolvedNick = (curNick && curNick !== '私聊')
          ? curNick
          : (fInfo?.nickname || uidFallbackNick.get(String(p.userId || '')) || '');
        return {
          ...p,
          nickname: resolvedNick,
          isFriend: Boolean(fInfo),
          remark: fInfo?.remark || '',
          qqNickname: fInfo?.nickname || '',
          groupName: gName,
        };
      });
      if (!groupId || groupId === 'private') {
        const existingPrivUids = new Set(
          enriched.filter((p) => p.groupId === 'private').map((p) => String(p.userId || '')),
        );
        for (const f of visibleFriends) {
          const uid = String(f.user_id || '').trim();
          if (!uid || existingPrivUids.has(uid) || dismissedFriendUids?.has(uid)) continue;
          enriched.push({
            groupId: 'private',
            userId: uid,
            nickname: f.nickname || uid,
            summary: '',
            tags: [],
            msgCount: 0,
            interactionCount: 0,
            affinity: 0,
            lastSeenAt: 0,
            updatedAt: 0,
            isFriend: true,
            remark: f.remark || '',
            qqNickname: f.nickname || '',
            groupName: '私聊好友',
          });
        }
      }
      sendJson({
        ...ov,
        profiles: enriched,
        groups: cfg.allow?.groups || [],
        groupNames: Object.fromEntries(groupMap.entries()),
        friendsCount: visibleFriends.length,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/fact') {
      const body = await readBody();
      const res = sqliteMemory.addFact({
        scope: String(body?.scope || 'global').trim(),
        kind: String(body?.kind || 'fact').trim(),
        category: String(body?.category || '其他').trim(),
        factKey: String(body?.factKey || '').trim(),
        eventDate: String(body?.eventDate || '').trim(),
        ownerUid: String(body?.ownerUid || '').trim(),
        visibility: String(body?.visibility || 'public').trim(),
        noInject: Boolean(body?.noInject),
        content: String(body?.content || '').trim(),
        importance: Number(body?.importance) || 3,
        source: String(body?.source || '').trim(),
        autoSupersede: body?.autoSupersede !== undefined ? Boolean(body.autoSupersede) : undefined,
      });
      if (res?.ok && res?.id && typeof embedSingleFactQuietly === 'function') {
        void embedSingleFactQuietly(res.id, String(body?.content || '').trim());
      }
      sendJson(res, res.ok ? 200 : 400);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/fact-update') {
      const body = await readBody();
      const res = sqliteMemory.updateFact({
        id: body?.id,
        content: body?.content,
        category: body?.category,
        kind: body?.kind,
        importance: body?.importance,
        factKey: body?.factKey,
        eventDate: body?.eventDate,
        visibility: body?.visibility,
        noInject: body?.noInject !== undefined ? Boolean(body.noInject) : undefined,
      });
      sendJson(res, res.ok ? 200 : 400);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/fact-archive') {
      const body = await readBody();
      sendJson({ ok: sqliteMemory.archiveFact(body?.id) });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/fact-restore') {
      const body = await readBody();
      sendJson({ ok: sqliteMemory.restoreFact(body?.id) });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/fact-undo-supersede') {
      const body = await readBody();
      const res = typeof sqliteMemory.undoSupersedeFact === 'function'
        ? sqliteMemory.undoSupersedeFact(body?.id)
        : { ok: false, reason: 'not_supported' };
      sendJson(res, res?.ok ? 200 : 400);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/fact-delete') {
      const body = await readBody();
      sendJson({ ok: sqliteMemory.deleteFact(body?.id) });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/sleep') {
      const result = typeof runSleepWithSemantic === 'function'
        ? await runSleepWithSemantic()
        : sqliteMemory.runSleepConsolidation();
      sendJson({ ok: true, result });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/flush') {
      const base = sqliteMemory.flushBacklog();
      const sc = cfg?.semanticAux || {};
      const canUseLlm = typeof semanticAux?.consolidateMemberProfileWithLlm === 'function'
        && (sc.backend !== 'openai-compatible' || Boolean(String(sc.openaiBaseUrl || '').trim()));
      let deepConsolidated = 0;
      if (base?.ok && canUseLlm && typeof sqliteMemory.listProfiles === 'function') {
        const autoSummaryRe = /^(?:私聊好友|私聊常联系好友|私聊认识的好友|高频互动活跃群友|熟识群友|群里冒泡群友|群聊成员)(?:（群内常称[^）]*）)?（累计 \d+ 条发言/;
        const isPrioritySummary = (p) => {
          const isPriv = p?.groupId === 'private' || p?.groupId === 'wechat:private';
          const sum = String((isPriv ? p?.dmSummary : p?.summary) || '').trim();
          return !sum || autoSummaryRe.test(sum);
        };
        const candidates = sqliteMemory.listProfiles({ limit: 40 })
          .filter((p) => {
            if ((Number(p?.msgCount) || 0) < 5) return false;
            const isPriv = p?.groupId === 'private' || p?.groupId === 'wechat:private';
            const src = String((isPriv ? p?.dmSummarySource : p?.summarySource) || '');
            if (src === 'manual') return false;
            return isPrioritySummary(p) || (Number(p?.lastSeenAt) || 0) > (Number(p?.updatedAt) || 0) || src !== 'llm';
          })
          .sort((a, b) => Number(isPrioritySummary(b)) - Number(isPrioritySummary(a)))
          .slice(0, 3);
        for (const p of candidates) {
          try {
            const cr = await sqliteMemory.consolidateMemberAsync({
              groupId: p.groupId,
              userId: p.userId,
              llmConsolidate: (args) => semanticAux.consolidateMemberProfileWithLlm(args),
            });
            if (cr?.ok && cr.mode === 'llm') deepConsolidated += 1;
          } catch {}
        }
      }
      if (base?.sleep && deepConsolidated > 0) {
        base.sleep.updatedProfiles = (Number(base.sleep.updatedProfiles) || 0) + deepConsolidated;
        base.deepConsolidated = deepConsolidated;
      }
      sendJson(base);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/profile') {
      const body = await readBody();
      const targetGroupId = String(body?.groupId || '').trim();
      const targetUserId = String(body?.userId || '').trim();
      const ok = sqliteMemory.upsertProfile({
        groupId: targetGroupId,
        userId: targetUserId,
        nickname: body?.nickname !== undefined ? String(body.nickname || '').trim() : '',
        summary: body?.summary !== undefined ? String(body.summary || '').trim() : undefined,
        tags: Array.isArray(body?.tags) ? body.tags : null,
        aliases: Array.isArray(body?.aliases) ? body.aliases : null,
        relation: body?.relation,
        dmNickname: body?.dmNickname,
        dmRelation: body?.dmRelation,
        dmSummary: body?.dmSummary,
        jokes: Array.isArray(body?.jokes) ? body.jokes : null,
        archivedJokes: Array.isArray(body?.archivedJokes) ? body.archivedJokes : null,
        affinity: body?.affinity,
        affinityLocked: body?.affinityLocked,
        affinityNote: body?.affinityNote,
      });
      if (ok && targetGroupId === 'private' && targetUserId) {
        undismissFriendProfile(targetUserId);
      }
      sendJson({ ok }, ok ? 200 : 400);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/memory-v2/affection') {
      const groupId = String(url.searchParams.get('groupId') ?? '').trim();
      const stage = String(url.searchParams.get('stage') ?? '').trim();
      const lockedOnly = url.searchParams.get('locked') === '1';
      const query = String(url.searchParams.get('q') ?? '').trim();
      const forceContacts = url.searchParams.get('refresh') === '1';
      const ov = sqliteMemory.getAffectionOverview({ groupId, stage, lockedOnly, query });
      const { friendMap, groupMap } = await getMemContactsCached(forceContacts);
      const enriched = (Array.isArray(ov.profiles) ? ov.profiles : []).map((p) => {
        const fInfo = friendMap.get(String(p.userId || ''));
        const gName = p.groupId === 'private' ? '私聊好友' : (groupMap.get(String(p.groupId || '')) || '');
        const curNick = sanitizeDisplayName(p.nickname, 40);
        const mergedScopes = Array.isArray(p.mergedGroupIds) && p.mergedGroupIds.length > 0
          ? p.mergedGroupIds.map((gid) => ({
              groupId: String(gid),
              name: gid === 'private' ? '私聊好友' : (groupMap.get(String(gid)) || `群 ${gid}`),
            }))
          : undefined;
        return {
          ...p,
          nickname: (curNick && curNick !== '私聊') ? curNick : (fInfo?.nickname || p.userId || ''),
          isFriend: Boolean(fInfo),
          remark: fInfo?.remark || '',
          qqNickname: fInfo?.nickname || '',
          groupName: gName,
          ...(mergedScopes ? { mergedScopes } : {}),
        };
      });
      sendJson({
        ...ov,
        profiles: enriched,
        groups: cfg.allow?.groups || [],
        groupNames: Object.fromEntries(groupMap.entries()),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/affection/config') {
      const body = await readBody();
      const next = normalizeAffectionConfig(body && typeof body === 'object' ? body : {}, cfg.socialV2?.affection);
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      file.socialV2 = { ...(file.socialV2 ?? {}), affection: next };
      atomicWriteJson(configFile, file);
      if (!cfg.socialV2 || typeof cfg.socialV2 !== 'object') cfg.socialV2 = {};
      cfg.socialV2.affection = next;
      sqliteMemory.setAffectionConfig?.(next);
      if (next.mergeAllUserAffection !== false) {
        try { sqliteMemory.mergeAllUsersAffectionNow?.(); } catch {}
      } else if (next.mergeOwnerAffection !== false) {
        try { sqliteMemory.mergeOwnerAffectionNow?.(); } catch {}
      }
      log(`控制台：好感度系统参数已更新 (enabled=${next.enabled}, llm=${next.llmEvalEnabled}, damper>=${next.highDamperThreshold}×${next.highDamperMultiplier}, dailyMaxDrop=${next.dailyMaxDrop})`);
      sendJson({ ok: true, config: next });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/affection/set') {
      const body = await readBody();
      const res = sqliteMemory.setMemberAffection({
        groupId: String(body?.groupId || '').trim(),
        userId: String(body?.userId || '').trim(),
        nickname: String(body?.nickname || '').trim(),
        affinity: body?.affinity,
        trust: body?.trust,
        intimacy: body?.intimacy,
        locked: body?.locked,
        note: body?.note,
        clearImprint: Boolean(body?.clearImprint),
        reason: body?.reason,
      });
      sendJson(res, res?.ok ? 200 : 400);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/affection/eval') {
      const body = await readBody();
      const groupId = String(body?.groupId || '').trim();
      const userId = String(body?.userId || '').trim();
      if (!groupId || !userId) {
        sendJson({ ok: false, error: '请指定 groupId 与 userId' }, 400);
        return true;
      }
      const det = sqliteMemory.getMemberDetail({ groupId, userId });
      if (det?.profile?.affinityLocked) {
        sendJson({ ok: false, locked: true, error: '该成员好感度已锁定，请先解锁后再运行 AI 自动评估' }, 409);
        return true;
      }
      if (!semanticAux || typeof semanticAux.evaluateAffectionWithLlm !== 'function') {
        sendJson({ ok: false, error: '语义评估客户端未就绪' }, 503);
        return true;
      }
      const scope = groupId === 'private' ? `private:${userId}` : `group:${groupId}`;
      let dialogueEvents = [];
      if (groupId !== 'private' && typeof sqliteMemory.collectMemberContextBundle === 'function') {
        const bundle = sqliteMemory.collectMemberContextBundle({
          groupId,
          userId,
          nickname: det?.profile?.nickname || '',
          ownLimit: 12,
          contextLimit: 24,
        });
        if (Array.isArray(bundle?.ownEvents) && bundle.ownEvents.length > 0) {
          dialogueEvents = Array.isArray(bundle.dialogueEvents) ? bundle.dialogueEvents : [];
        }
      } else {
        const hist = sqliteMemory.listHistoryPage?.({ scope, limit: 24 });
        dialogueEvents = Array.isArray(hist?.items) && hist.items.length > 0
          ? hist.items
          : [...(det?.events || [])].reverse();
      }
      if (!dialogueEvents.length) {
        sendJson({ ok: false, error: '该成员近期无有效发言互动记录可供评估' }, 400);
        return true;
      }
      try {
        const evalOut = await semanticAux.evaluateAffectionWithLlm({
          roleName: typeof getRoleName === 'function' ? getRoleName(scope) : '哈基米',
          nickname: det?.profile?.nickname || userId,
          userId,
          currentScore: det?.profile?.affinity ?? 0,
          currentTrust: det?.profile?.trust ?? 0,
          currentIntimacy: det?.profile?.intimacy ?? 0,
          currentStage: det?.profile?.affinityStage?.label || '正常',
          dialogueEvents,
        });
        const applied = sqliteMemory.applyAffectionDelta({
          groupId,
          userId,
          nickname: det?.profile?.nickname || '',
          delta: evalOut.delta,
          trustDelta: evalOut.trustDelta,
          intimacyDelta: evalOut.intimacyDelta,
          emotionTag: evalOut.emotionTag,
          emotionLabel: evalOut.emotionLabel,
          milestone: evalOut.milestone,
          isFriendlyBanter: evalOut.isFriendlyBanter,
          reason: evalOut.reason,
          source: 'llm_webui',
        });
        sendJson({ ok: true, evaluation: evalOut, result: applied });
      } catch (err) {
        sendJson({ ok: false, error: `AI 好感评估失败：${err?.message ?? err}` }, 502, { safeError: true });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/profile-delete') {
      const body = await readBody();
      const groupId = String(body?.groupId || '').trim();
      const userId = String(body?.userId || '').trim();
      const deletedRow = sqliteMemory.deleteProfile({ groupId, userId });
      const dismissed = (groupId === 'private' && userId)
        ? Boolean(dismissFriendProfile(userId))
        : false;
      sendJson({ ok: Boolean(deletedRow || dismissed), deletedRow, dismissed });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/member-consolidate') {
      const body = await readBody();
      const sc = cfg?.semanticAux || {};
      // 手动点击「整理画像」默认直接启用 AI 深度归纳（内置 Antigravity 通道零配置即用；若切换为 OpenAI 兼容接口则需已填 Base URL）
      const useSemantic = body?.ruleOnly !== true
        && typeof semanticAux?.consolidateMemberProfileWithLlm === 'function'
        && (sc.backend !== 'openai-compatible' || Boolean(String(sc.openaiBaseUrl || '').trim()));
      const res = await sqliteMemory.consolidateMemberAsync({
        groupId: String(body?.groupId || '').trim(),
        userId: String(body?.userId || '').trim(),
        forceOverwrite: body?.forceOverwrite === true,
        llmConsolidate: useSemantic ? (args) => semanticAux.consolidateMemberProfileWithLlm(args) : null,
      });
      if (res?.ok && res.factsAdded > 0 && typeof embedSingleFactQuietly === 'function') {
        try {
          const gidNow = String(body?.groupId || '').trim();
          const uidNow = String(body?.userId || '').trim();
          const scopeNow = gidNow === 'private' ? `private:${uidNow}` : `group:${gidNow}`;
          const det = sqliteMemory.getMemberDetail({ groupId: gidNow, userId: uidNow });
          for (const f of [...(det?.publicFacts || []), ...(det?.dmFacts || [])].slice(0, 8)) {
            if (f?.id && f?.content && f.scope === scopeNow) void embedSingleFactQuietly(f.id, f.content);
          }
        } catch {}
      }
      sendJson(res, res.ok ? 200 : 400);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/memory-v2/member-detail') {
      const groupId = String(url.searchParams.get('groupId') ?? '').trim();
      const userId = String(url.searchParams.get('userId') ?? '').trim();
      const detail = sqliteMemory.getMemberDetail({ groupId, userId });
      const { friendMap, groupMap } = await getMemContactsCached();
      const fInfo = friendMap.get(userId);
      const gName = groupId === 'private' ? '私聊好友' : (groupMap.get(groupId) || '');
      sendJson({
        ...detail,
        friendMeta: {
          isFriend: Boolean(fInfo),
          remark: fInfo?.remark || '',
          qqNickname: fInfo?.nickname || '',
          groupName: gName,
        },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/relation') {
      const body = await readBody();
      const res = sqliteMemory.upsertRelation({
        scope: String(body?.scope || '').trim(),
        ownerUid: String(body?.ownerUid || '').trim(),
        targetUid: String(body?.targetUid || '').trim(),
        targetName: String(body?.targetName || '').trim(),
        relation: String(body?.relation || '').trim(),
        note: String(body?.note || '').trim(),
      });
      sendJson(res, res.ok ? 200 : 400);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/relation-delete') {
      const body = await readBody();
      sendJson({ ok: sqliteMemory.deleteRelation(body?.id) });
      return true;
    }

    if (url.pathname === '/api/memory-v2/episodes') {
      if (req.method === 'GET') {
        const scope = url.searchParams.get('scope') || '';
        const page = sqliteMemory.episodes.timeline(scope, url.searchParams.get('q') || '', url.searchParams.get('offset'));
        if (page.ok) {
          const key = scope.replace(/^qq:/, '');
          const bills = [key,'qq:'+key].map(sessionKey => ctx.runtimeDb?.queryDailyBill?.({days:1,sessionKey})?.totals);
          page.input = bills.reduce((sum,b)=>sum+(b?.inputTokens||0),0);
          page.cached = bills.reduce((sum,b)=>sum+(b?.cacheReadTokens||0),0);
          page.enabled = cfg.socialV2?.memoryV2?.enabled !== false && cfg.socialV2?.memoryV2?.groupEpisodes !== false;
        }
        sendJson(page);
        return true;
      }
      if (req.method === 'POST') {
        sendJson(sqliteMemory.episodes.manage(await readBody()));
        return true;
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/memory-v2/group-detail') {
      const scope = String(url.searchParams.get('scope') ?? 'global').trim();
      sendJson(sqliteMemory.getGroupDetail(scope));
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/group-summary') {
      const body = await readBody();
      const ok = sqliteMemory.saveGroupMemory({
        scope: String(body?.scope || 'global').trim(),
        summary: String(body?.summary || '').trim(),
      });
      sendJson({ ok }, ok ? 200 : 400);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/memory-v2/conflicts') {
      const status = String(url.searchParams.get('status') ?? 'pending').trim();
      sendJson({ ok: true, conflicts: sqliteMemory.listConflicts({ status }) });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/conflict-resolve') {
      const body = await readBody();
      const res = sqliteMemory.resolveConflict({
        id: body?.id,
        resolution: String(body?.resolution || 'keep_left').trim(),
      });
      sendJson(res, res.ok ? 200 : 400);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/memory-v2/events') {
      const groupId = String(url.searchParams.get('groupId') ?? '').trim();
      const userId = String(url.searchParams.get('userId') ?? '').trim();
      const limit = Number(url.searchParams.get('limit') ?? 30) || 30;
      sendJson({ ok: true, events: sqliteMemory.listMemberEvents({ groupId, userId, limit }) });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/memory-v2/dlq') {
      const status = String(url.searchParams.get('status') ?? 'pending').trim();
      const limit = Number(url.searchParams.get('limit') ?? 50) || 50;
      const items = typeof sqliteMemory.listDlq === 'function' ? sqliteMemory.listDlq({ status, limit }) : [];
      const stats = typeof sqliteMemory.getDlqStats === 'function' ? sqliteMemory.getDlqStats() : {};
      sendJson({ ok: true, stats, items });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/dlq-replay') {
      const body = await readBody();
      const llmScopeFn = typeof semanticAux?.consolidateEventsWithLlm === 'function'
        ? (args) => semanticAux.consolidateEventsWithLlm(args)
        : (typeof semanticAux?.consolidateSleepWithLlm === 'function'
            ? (args) => semanticAux.consolidateSleepWithLlm(args)
            : null);
      const llmMemberFn = typeof semanticAux?.consolidateMemberProfileWithLlm === 'function'
        ? (args) => semanticAux.consolidateMemberProfileWithLlm(args)
        : null;
      if (body?.all === true) {
        const res = await sqliteMemory.replayAllPendingDlq({
          llmConsolidate: llmScopeFn,
          llmMemberConsolidate: llmMemberFn,
          limit: Number(body?.limit) || 20,
        });
        sendJson(res);
        return true;
      }
      const res = await sqliteMemory.replayDlqItem(body?.id, {
        llmConsolidate: llmScopeFn,
        llmMemberConsolidate: llmMemberFn,
      });
      sendJson(res, res.ok ? 200 : 400);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/dlq-discard') {
      const body = await readBody();
      const ok = typeof sqliteMemory.discardDlqItem === 'function' ? sqliteMemory.discardDlqItem(body?.id) : false;
      sendJson({ ok }, ok ? 200 : 404);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/memory-v2/wiki') {
      if (url.searchParams.get('rebuild') === '1' && typeof sqliteMemory.rebuildWikiPages === 'function') {
        sqliteMemory.rebuildWikiPages();
      }
      const wikiKey = String(url.searchParams.get('wikiKey') ?? '').trim();
      if (wikiKey) {
        const page = typeof sqliteMemory.getWikiPage === 'function' ? sqliteMemory.getWikiPage(wikiKey) : null;
        sendJson(page ? { ok: true, page } : { ok: false, error: '未找到指定 Wiki 知识页' }, page ? 200 : 404);
        return true;
      }
      const scope = String(url.searchParams.get('scope') ?? '').trim();
      const kind = String(url.searchParams.get('kind') ?? '').trim();
      const query = String(url.searchParams.get('q') ?? '').trim();
      const limit = Number(url.searchParams.get('limit') ?? 50) || 50;
      const pages = typeof sqliteMemory.listWikiPages === 'function'
        ? sqliteMemory.listWikiPages({ scope, kind, query, limit })
        : [];
      const watermarks = typeof sqliteMemory.listWatermarks === 'function'
        ? sqliteMemory.listWatermarks({ limit: 30 })
        : [];
      sendJson({ ok: true, pages, watermarks });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/memory-v2/starmap') {
      const groupId = String(url.searchParams.get('groupId') ?? '').trim();
      const scope = String(url.searchParams.get('scope') ?? '').trim();
      const limitNodes = Number(url.searchParams.get('limitNodes') ?? 140) || 140;
      const graph = typeof sqliteMemory.getStarMapGraph === 'function'
        ? sqliteMemory.getStarMapGraph({ groupId, scope, limitNodes })
        : { ok: false, nodes: [], edges: [], stats: {} };
      const { friendMap, groupMap } = await getMemContactsCached();
      const cleanNameFn = typeof sanitizeDisplayName === 'function'
        ? sanitizeDisplayName
        : ((s, n = 32) => String(s || '').trim().slice(0, n));
      const ownerSet = new Set(
        [
          cfg.ownerQq,
          cfg.allow?.owner,
          ...(Array.isArray(cfg.allow?.owners) ? cfg.allow.owners : []),
        ]
          .flatMap((v) => String(v ?? '').split(/[,\s]+/))
          .map((s) => s.trim())
          .filter(Boolean),
      );
      const privContactMap = new Map();
      for (const rawU of (Array.isArray(cfg.allow?.users) ? cfg.allow.users : [])) {
        const u = String(rawU || '').trim().replace(/\D/g, '');
        if (!u) continue;
        const fInfo = friendMap.get(u);
        if (fInfo && isVirtualSystemFriend(fInfo)) continue;
        privContactMap.set(u, cleanNameFn(fInfo?.remark || fInfo?.nickname || u, 28) || u);
      }
      for (const u of ownerSet) {
        if (/^\d{5,12}$/.test(u) && !privContactMap.has(u)) {
          const fInfo = friendMap.get(u);
          privContactMap.set(u, cleanNameFn(fInfo?.remark || fInfo?.nickname || u, 28) || u);
        }
      }
      if (typeof sqliteMemory.listProfiles === 'function') {
        for (const p of sqliteMemory.listProfiles({ groupId: 'private', limit: 60 })) {
          const u = String(p?.userId || '').trim();
          if (!u || u.startsWith('name:')) continue;
          const fInfo = friendMap.get(u);
          if (fInfo && isVirtualSystemFriend(fInfo)) continue;
          const lbl = cleanNameFn(fInfo?.remark || p.nickname || fInfo?.nickname || u, 28) || u;
          privContactMap.set(u, lbl);
        }
      }
      const resolvedOwnerWx = (typeof ctx.resolveOwnerWechatUid === 'function' ? String(ctx.resolveOwnerWechatUid() || '').trim() : '')
        || cleanWechatAccountRef(cfg.wechat?.ownerWechatId);
      const wxPrivContactMap = new Map();
      if (typeof sqliteMemory.listProfiles === 'function') {
        for (const p of sqliteMemory.listProfiles({ groupId: 'wechat:private', limit: 60 })) {
          const u = String(p?.userId || '').trim();
          if (!u || u.startsWith('name:')) continue;
          const lbl = cleanNameFn(p.nickname || p.dmNickname || u, 28) || u;
          wxPrivContactMap.set(u, lbl);
        }
      }
      if (/^\d{5,24}$/.test(resolvedOwnerWx) && !wxPrivContactMap.has(resolvedOwnerWx)) {
        wxPrivContactMap.set(resolvedOwnerWx, `主人微信 (${resolvedOwnerWx})`);
      }
      const privTargetMatch = /^(?:(qq|wechat):)?private:([^:\s]+)$/i.exec(scope || groupId);
      const privTargetIsWc = privTargetMatch?.[1]?.toLowerCase() === 'wechat';
      const privTargetUid = privTargetMatch?.[2] ? String(privTargetMatch[2]).trim() : '';
      const enrichedNodes = (Array.isArray(graph?.nodes) ? graph.nodes : []).map((n) => {
        if (n.type === 'group') {
          if (n.groupId === 'private' || n.groupId === 'wechat:private') {
            const isNodeWc = n.groupId === 'wechat:private';
            const pName = privTargetUid
              ? ((isNodeWc || privTargetIsWc ? wxPrivContactMap.get(privTargetUid) : privContactMap.get(privTargetUid)) || privContactMap.get(privTargetUid) || wxPrivContactMap.get(privTargetUid) || privTargetUid)
              : '';
            const prefix = isNodeWc ? '🔒 微信私聊猫窝' : '🔒 私聊猫窝';
            return { ...n, label: pName ? `${prefix} · ${pName}` : prefix };
          }
          if (n.groupId && n.groupId !== 'global') {
            const gName = groupMap.get(String(n.groupId)) || '';
            return gName ? { ...n, label: `${gName} (${n.groupId})` } : n;
          }
          return n;
        }
        if (n.type === 'member' && n.userId) {
          const uidStr = String(n.userId);
          const isNodeWc = String(n.groupId || '').toLowerCase().startsWith('wechat:');
          const fInfo = !isNodeWc ? friendMap.get(uidStr) : null;
          const display = cleanNameFn(fInfo?.remark || n.label || fInfo?.nickname || uidStr, 32);
          const isNodeOwner = isNodeWc
            ? Boolean(resolvedOwnerWx && uidStr === resolvedOwnerWx)
            : ownerSet.has(uidStr);
          return {
            ...n,
            label: display || uidStr,
            isOwner: isNodeOwner || Boolean(n.linkedIdentity?.isOwner),
          };
        }
        return n;
      });
      const privateContacts = [
        ...[...privContactMap.entries()].slice(0, 40).map(([uid, label]) => ({
          uid,
          scope: `private:${uid}`,
          platform: 'qq',
          label,
          isOwner: ownerSet.has(uid),
        })),
        ...[...wxPrivContactMap.entries()].slice(0, 20).map(([uid, label]) => ({
          uid,
          scope: `wechat:private:${uid}`,
          platform: 'wechat',
          label: `[微信] ${label}`,
          isOwner: Boolean(resolvedOwnerWx && uid === resolvedOwnerWx),
        })),
      ];
      sendJson({
        ...graph,
        nodes: enrichedNodes,
        groups: cfg.allow?.groups || [],
        groupNames: Object.fromEntries(groupMap.entries()),
        privateContacts,
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/memory-v2/recalls') {
      const scope = String(url.searchParams.get('scope') ?? '').trim();
      const limit = Number(url.searchParams.get('limit') ?? 40) || 40;
      const recalls = typeof sqliteMemory.listRecentRecalls === 'function'
        ? sqliteMemory.listRecentRecalls({ scope, limit })
        : [];
      sendJson({ ok: true, recalls });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/memory-v2/preview') {
      const scope = String(url.searchParams.get('scope') ?? 'global').trim();
      const query = String(url.searchParams.get('query') ?? '').trim();
      const speakerId = String(url.searchParams.get('speakerId') ?? '').trim();
      const mode = String(url.searchParams.get('mode') ?? '').trim();
      const hasExplain = typeof sqliteMemory.explainRecall === 'function';
      if (mode === 'both' || mode === 'group' || mode === 'dm') {
        const privM = /^(?:(?:qq|wechat):)?private:(\d+)$/i.exec(scope);
        const grpM = /^((?:qq|wechat):)?group:(\d+)$/i.exec(scope);
        const uid = speakerId || (privM ? privM[1] : '');
        const groupScope = grpM ? scope : 'global';
        const dmScope = uid ? (privM ? scope : `private:${uid}`) : scope;
        const groupPrompt = sqliteMemory.buildPromptInjection({ scope: groupScope, query, speakerId: uid });
        const dmPrompt = sqliteMemory.buildPromptInjection({ scope: dmScope, query, speakerId: uid });
        const groupExplain = hasExplain
          ? sqliteMemory.explainRecall({ scope: groupScope, query, speakerId: uid, limit: 4, includeDm: false })
          : null;
        const dmExplain = (hasExplain && uid)
          ? sqliteMemory.explainRecall({ scope: dmScope, query, speakerId: uid, limit: 4, includeDm: true })
          : null;
        sendJson({
          ok: true,
          groupPrompt,
          dmPrompt,
          prompt: mode === 'dm' ? dmPrompt : groupPrompt,
          groupExplain,
          dmExplain,
          explain: mode === 'dm' ? dmExplain : groupExplain,
        });
      } else {
        const prompt = sqliteMemory.buildPromptInjection({ scope, query, speakerId });
        const explain = hasExplain ? sqliteMemory.explainRecall({ scope, query, speakerId, limit: 4 }) : null;
        sendJson({ ok: true, prompt, explain });
      }
      return true;
    }

    function summarizeWordGraph(sc = '', wgQuery = '') {
      const targetSc = String(sc || '').trim();
      const wg = targetSc && typeof sqliteMemory.getWordGraph === 'function'
        ? sqliteMemory.getWordGraph(targetSc)
        : null;
      if (!wg) {
        return { scope: targetSc, hasGraph: false, wordCount: 0, edgeCount: 0, builtAt: 0, topEdges: [], expanded: [] };
      }
      const snap = wg.toSnapshot();
      const edges = Array.isArray(snap.edges) ? snap.edges : [];
      const q = String(wgQuery || '').trim();
      return {
        scope: targetSc,
        hasGraph: edges.length > 0,
        wordCount: wg.adj instanceof Map ? wg.adj.size : 0,
        edgeCount: edges.length,
        builtAt: Number(snap.builtAt) || 0,
        topEdges: edges.slice(0, 16).map((e) => ({
          a: e.a,
          b: e.b,
          co: e.co,
          dayCount: Array.isArray(e.days) ? e.days.length : 0,
          weight: e.weight,
        })),
        expanded: q ? wg.expandQuery(q, { topKPerWord: 5, maxTotal: 8, minWeight: 0.04 }) : [],
      };
    }

    if (req.method === 'GET' && url.pathname === '/api/memory-v2/v20-hub') {
      const now = Date.now();
      const scope = String(url.searchParams.get('scope') ?? '').trim();
      const wgScope = String(url.searchParams.get('wgScope') ?? scope).trim();
      const wgQuery = String(url.searchParams.get('wgQuery') ?? '').trim();
      const promiseStatus = String(url.searchParams.get('promiseStatus') ?? 'all').trim();
      const bj = toBeijingYmd(now);
      const lunarNow = solarToLunar(bj.year, bj.month, bj.day);
      const todayLunarText = lunarNow
        ? `农历${lunarNow.year}年${formatLunarMonthDay(lunarNow.month, lunarNow.day, lunarNow.isLeap)}`
        : '';
      const fest = getUpcomingMajorFestival(now, 7);
      const selfFacts = typeof sqliteMemory.listSelfFacts === 'function'
        ? sqliteMemory.listSelfFacts({ scope: scope || 'global', limit: 40 })
        : [];
      const promises = typeof sqliteMemory.listPromises === 'function'
        ? sqliteMemory.listPromises({ scope, status: promiseStatus || 'all', limit: 40 })
        : [];
      const rawDays = typeof sqliteMemory.listSpecialDays === 'function'
        ? sqliteMemory.listSpecialDays({ scope, limit: 50 })
        : [];
      const specialDays = rawDays.map((row) => {
        const entry = {
          id: row.id,
          scope: row.scope,
          ownerUid: row.owner_uid || '',
          title: row.title,
          kind: row.kind,
          calendar: row.calendar,
          year: Number(row.year) || 0,
          month: Number(row.month) || 0,
          day: Number(row.day) || 0,
          isLeap: Boolean(row.is_leap),
        };
        const occ = computeNextSpecialDayOccurrence(entry, now);
        const dateLabel = entry.calendar === 'lunar'
          ? `农历${entry.year ? `${entry.year}年` : ''}${formatLunarMonthDay(entry.month, entry.day, entry.isLeap)}`
          : `公历${entry.year ? `${entry.year}-` : ''}${String(entry.month).padStart(2, '0')}-${String(entry.day).padStart(2, '0')}`;
        return {
          ...entry,
          dateLabel,
          daysUntil: occ ? occ.daysUntil : 999,
          nextSolar: occ?.solarDate || null,
          countdownText: occ ? describeSpecialDayCountdown(entry, occ) : dateLabel,
        };
      }).sort((a, b) => a.daysUntil - b.daysUntil || a.id - b.id);
      sendJson({
        ok: true,
        todaySolar: `${bj.year}-${String(bj.month).padStart(2, '0')}-${String(bj.day).padStart(2, '0')}`,
        todayLunar: todayLunarText,
        upcomingFestival: fest || null,
        selfFacts,
        promises,
        specialDays,
        wordGraph: summarizeWordGraph(wgScope, wgQuery),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/self-fact-delete') {
      const body = await readBody();
      const ok = typeof sqliteMemory.deleteSelfFact === 'function'
        ? sqliteMemory.deleteSelfFact(body?.id)
        : false;
      sendJson({ ok }, ok ? 200 : 400);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/promise') {
      const body = await readBody();
      const action = String(body?.action || 'add').trim().toLowerCase();
      if (action === 'complete') {
        const ok = sqliteMemory.completePromise?.(body?.id) || false;
        sendJson({ ok }, ok ? 200 : 400);
        return true;
      }
      if (action === 'cancel') {
        const ok = sqliteMemory.cancelPromise?.(body?.id) || false;
        sendJson({ ok }, ok ? 200 : 400);
        return true;
      }
      const now = Date.now();
      const content = String(body?.content || '').trim();
      let dueAt = Number(body?.dueAt) || 0;
      const dueMin = Number(body?.dueMin) || 0;
      if (!dueAt && dueMin > 0) {
        dueAt = now + Math.round(dueMin * 60_000);
      } else if (!dueAt && content) {
        const parsed = extractPromisesFromText(content, { isSelf: body?.actor === 'bot', nowMs: now });
        if (parsed[0]?.dueAt > 0) dueAt = parsed[0].dueAt;
      }
      const res = sqliteMemory.addPromise?.({
        scope: String(body?.scope || 'global').trim() || 'global',
        ownerUid: String(body?.ownerUid || '').trim(),
        actor: body?.actor === 'bot' ? 'bot' : 'owner',
        content,
        dueAt,
        nowMs: now,
      }) || { ok: false, reason: 'not_supported' };
      sendJson(res, res.ok ? 200 : 400);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/special-day') {
      const body = await readBody();
      const action = String(body?.action || 'add').trim().toLowerCase();
      if (action === 'delete') {
        const ok = sqliteMemory.removeSpecialDay?.(body?.id) || false;
        sendJson({ ok }, ok ? 200 : 400);
        return true;
      }
      const added = sqliteMemory.addSpecialDay?.({
        scope: String(body?.scope || 'global').trim() || 'global',
        ownerUid: String(body?.ownerUid || '').trim(),
        title: String(body?.title || '').trim(),
        kind: String(body?.kind || '生日').trim(),
        calendar: body?.calendar === 'lunar' ? 'lunar' : 'solar',
        year: Number(body?.year) || 0,
        month: Number(body?.month) || 0,
        day: Number(body?.day) || 0,
        isLeap: Boolean(body?.isLeap),
      });
      sendJson(added ? { ok: true, item: added } : { ok: false, error: '请填写有效标题与月份(1-12)/日期(1-31)' }, added ? 200 : 400);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/memory-v2/word-graph-rebuild') {
      const body = await readBody();
      const scope = String(body?.scope || '').trim();
      if (!scope) {
        sendJson({ ok: false, error: '请先选择要构建词图的会话作用域' }, 400);
        return true;
      }
      sqliteMemory.rebuildWordGraphForScope?.(scope);
      sendJson({ ok: true, wordGraph: summarizeWordGraph(scope, String(body?.wgQuery || '')) });
      return true;
    }

    return false;
  };
}
