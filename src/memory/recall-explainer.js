/**
 * 猫的记忆 — 白盒召回诊断器子模块 (src/memory/recall-explainer.js)
 *
 * 从 src/memory-sqlite.js 无环拆出，负责对指定会话与 query 逐条输出候选池中的证据饱和度 C、
 * 时间衰减系数、命中词元及入选/落选原因（「为什么想起来 / 为什么没想起来」）。
 */
import {
  computeJaccardSimilarity,
  computeMemoryClarity,
  computeMemoryDecayFactor,
  isShortTermStateFact,
  passesMemoryQueryGate,
  rankByBm25,
  tokenizeMultilingual,
} from '../bm25-search.js';
import {
  computeMoodCongruentBoost,
} from '../cat-memory-v20.js';

export function createRecallExplainerMethod({
  db,
  isClosed,
  prepareCached,
  getMoodState,
  resolveOwnerQq,
  ensureOwnerFirstEraSynced,
  DEFAULT_AUTO_INJECT_MIN_EVIDENCE_C,
  isPrivateMemoryScope,
  buildOwnerInteropPlan,
  recall,
}) {
  /**
   * 猫的记忆白盒召回诊断器（「为什么想起来 / 为什么没想起来」）：
   * 对指定会话与 query 逐条输出候选池中的证据饱和度 C、时间衰减系数、命中词元及入选/落选原因。
   */
  function explainRecall({
    scope = '',
    query = '',
    speakerId = '',
    ownerInterop = null,
    limit = 4,
    maxChars = 640,
    includeDm = undefined,
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return { ok: false, selected: [], rejected: [] };
    ensureOwnerFirstEraSynced();
    const sc = String(scope || '').trim() || 'global';
    const q = String(query ?? '').trim();
    const isPrivate = isPrivateMemoryScope(sc);
    const allowDm = includeDm !== undefined ? Boolean(includeDm) : isPrivate;
    const gm = /^(?:(?:qq|wechat):)?(group|private):(\d+)$/i.exec(sc);
    const cleanSpeaker = String(speakerId || '').replace(/\D/g, '') || (isPrivate && gm ? gm[2] : (/^desktop:pet$/i.test(sc) ? resolveOwnerQq() : ''));
    const lim = Math.min(20, Math.max(1, Number(limit) || 4));
    const thresholdC = DEFAULT_AUTO_INJECT_MIN_EVIDENCE_C;
    const gatedByChitchat = Boolean(q && !passesMemoryQueryGate(q));

    const isWechatScope = /^wechat:/i.test(sc);
    const interopPlan = buildOwnerInteropPlan(sc, isPrivate, cleanSpeaker, isWechatScope, ownerInterop);
    const scopes = interopPlan.scopes;
    const placeholders = scopes.map(() => '?').join(', ');
    const wcFlag = isWechatScope ? 1 : 0;

    // 拉取该会话相关候选（含已取代归档、永久不注入卡、以及该说话人的私聊事实以解释为何被隔离）
    const extraOwnerSql = interopPlan.crossScopeOwnerPlain || (cleanSpeaker
      ? " OR (owner_uid = ? AND ((? = 1 AND LOWER(scope) LIKE 'wechat:%') OR (? = 0 AND LOWER(scope) NOT LIKE 'wechat:%')))"
      : '');
    const extraOwnerArgs = interopPlan.crossScopeOwnerPlain
      ? interopPlan.crossOwnerArgs
      : (cleanSpeaker ? [cleanSpeaker, wcFlag, wcFlag] : []);
    const inspectRows = db.prepareCached(`
      SELECT * FROM memory_facts
      WHERE scope IN (${placeholders})${extraOwnerSql}
      ORDER BY archived ASC, importance DESC, updated_at DESC
      LIMIT 100
    `).all(...scopes, ...extraOwnerArgs);

    const actualSelected = recall({
      scope: sc,
      query: q,
      limit: lim,
      includeDm: allowDm,
      includeNoInject: false,
      ownerUid: cleanSpeaker,
      ownerInterop,
      nowMs,
    });
    const selectedIds = new Set(actualSelected.map((r) => r.id));
    const selectedTokenSets = actualSelected.map((r) => ({
      id: r.id,
      tokens: new Set(tokenizeMultilingual(r.content)),
    }));

    const isRowDm = (r) => (r.visibility || 'public') === 'dm'
      || /^desktop:pet$/i.test(String(r.scope || ''))
      || /^private:/i.test(String(r.scope || ''))
      || /:private:/i.test(String(r.scope || ''));
    let diagMoodValence = 0;
    if (typeof getMoodState === 'function') {
      try { diagMoodValence = Number(getMoodState()?.valence) || 0; } catch {}
    }
    const computeRowDecay = (r) => {
      const base = computeMemoryDecayFactor(
        Number(r.updated_at) || Number(r.created_at) || 0,
        nowMs,
        { isTransient: isShortTermStateFact(r.content), importance: Number(r.importance) || 3 },
      );
      return base > 0 ? base * computeMoodCongruentBoost(r.valence, diagMoodValence) : 0;
    };
    const factRankText = (r) => `${r.fact_key ? `${r.fact_key} ` : ''}${r.hooks ? `${r.hooks} ` : ''}${r.content}`;
    // 仅在与 recall() 完全一致的同场有效候选池上计算 BM25 IDF，杜绝已隔离私聊/归档/no_inject 行稀释词频导致 C 失真
    const eligibleActive = inspectRows.filter((r) => (
      Number(r.archived) === 0
      && Number(r.no_inject) === 0
      && (allowDm || !isRowDm(r))
      && (isPrivate || scopes.includes(r.scope))
      && computeRowDecay(r) > 0
    ));
    const bm25Eligible = (q && !gatedByChitchat && eligibleActive.length > 0)
      ? rankByBm25(eligibleActive, q, {
          getText: factRankText,
          minScore: 0.0001,
          minEvidenceC: 0,
        })
      : [];
    const bm25ById = new Map(bm25Eligible.map((x) => [x.item.id, x]));
    for (const r of inspectRows) {
      if (!q || gatedByChitchat || bm25ById.has(r.id)) continue;
      if (!allowDm && isRowDm(r)) continue;
      const probe = rankByBm25([...eligibleActive, r], q, {
        getText: factRankText,
        minScore: 0.0001,
        minEvidenceC: 0,
      }).find((x) => x.item.id === r.id);
      if (probe) bm25ById.set(r.id, probe);
    }

    const selected = [];
    const rejected = [];

    for (const row of inspectRows) {
      const isDmRow = isRowDm(row);
      const decay = computeRowDecay(row);
      const bm = bm25ById.get(row.id);
      const evidenceC = bm ? bm.evidenceC : 0;
      const bm25Score = bm ? bm.score : 0;
      const matchedTerms = bm ? bm.matchedTerms : [];
      const finalScore = Math.round(evidenceC * Math.max(0, decay) * 10000) / 10000;
      const supersededBy = Number(row.superseded_by) || 0;

      const clarity = computeMemoryClarity(row, nowMs);
      const baseInfo = {
        id: row.id,
        scope: row.scope,
        category: row.category || '其他',
        factKey: row.fact_key || '',
        ownerUid: row.owner_uid || '',
        visibility: isDmRow ? 'dm' : 'public',
        importance: Number(row.importance) || 3,
        hits: Number(row.hits) || 1,
        firstEraProtected: Boolean(row.first_era),
        clarityTier: clarity.tier,
        clarityLabel: clarity.label,
        retentionScore: clarity.retentionScore,
        noInject: Boolean(row.no_inject),
        archived: Boolean(row.archived),
        supersededBy,
        // 群聊诊断视图下若遇到被物理隔离的私聊事实，对正文做脱敏掩码防窥屏，仅提示隔离原因
        content: (!allowDm && isDmRow)
          ? `[私聊专属事实 #${row.id} · 已由物理隐私墙隔离]`
          : row.content,
        evidenceC,
        bm25Score,
        decay: Math.round(decay * 1000) / 1000,
        finalScore,
        matchedTerms,
      };

      if (selectedIds.has(row.id)) {
        let selCode = 'evidence_hit';
        let selReason = '';
        if (!q) {
          const isStar5 = Number(row.importance) >= 5;
          selCode = isStar5 ? 'pinned_core' : 'default_recency';
          selReason = isStar5
            ? '★5 核心记忆置顶常驻（无关键词默认预览）'
            : '无关键词默认按重要度与新鲜度入选';
        } else if (gatedByChitchat) {
          selCode = 'pinned_core';
          selReason = '闲聊门控短路下 ★5 核心记忆常驻';
        } else if (Number(row.importance) >= 5 && evidenceC < thresholdC) {
          selCode = 'pinned_core';
          selReason = '★5 核心记忆置顶常驻';
        } else {
          selCode = 'evidence_hit';
          selReason = `证据过槛入选 (C=${evidenceC} ≥ ${thresholdC}${matchedTerms.length ? `，命中: ${matchedTerms.slice(0, 5).join('/')}` : ''})`;
        }
        selected.push({
          ...baseInfo,
          status: 'selected',
          reasonCode: selCode,
          reason: selReason,
        });
        continue;
      }

      let reasonCode = 'below_evidence';
      let reason = '';
      if (!allowDm && isDmRow) {
        reasonCode = 'dm_isolated';
        reason = '私聊隐私物理隔离（群聊严禁自动注入）';
      } else if (Number(row.archived) === 1) {
        if (supersededBy > 0) {
          reasonCode = 'superseded';
          reason = `已被同键新记忆 #${supersededBy} 即时取代`;
        } else {
          reasonCode = 'archived';
          reason = '已归档停用';
        }
      } else if (Number(row.no_inject) === 1) {
        reasonCode = 'no_inject_card';
        reason = '📌 永久不自动注入卡（仅猫猫主动 <lookup> 时调阅）';
      } else if (!isPrivate && !scopes.includes(row.scope)) {
        reasonCode = 'other_group_isolated';
        reason = `跨群作用域隔离 (${row.scope})`;
      } else if (decay <= 0) {
        reasonCode = 'transient_expired';
        reason = '短期瞬时状态已超 36h TTL 自然淡忘';
      } else if (gatedByChitchat) {
        reasonCode = 'chitchat_gated';
        reason = '低信息量闲聊门控短路（仅保留 ★5 置顶核心记忆）';
      } else if (q && evidenceC < thresholdC) {
        reasonCode = evidenceC > 0 ? 'below_evidence' : 'zero_overlap';
        reason = evidenceC > 0
          ? `证据饱和度未过门槛 (C=${evidenceC} < ${thresholdC}，弱匹配: ${matchedTerms.join('/')})`
          : '与当前话题无词级重合 (C=0)';
      } else {
        const rowToks = new Set(tokenizeMultilingual(row.content));
        let dupOfId = 0;
        for (const sel of selectedTokenSets) {
          if (computeJaccardSimilarity(rowToks, sel.tokens) >= 0.55) {
            dupOfId = sel.id;
            break;
          }
        }
        if (dupOfId > 0) {
          reasonCode = 'mmr_dedup';
          reason = `与已入选记忆 #${dupOfId} 表述近似，被 MMR 多样性去重`;
        } else {
          reasonCode = 'budget_trimmed';
          reason = `排序靠后，超出单轮 Top ${lim} 条或 ${maxChars} 字注入预算`;
        }
      }

      rejected.push({
        ...baseInfo,
        status: 'rejected',
        reasonCode,
        reason,
      });
    }

    selected.sort((a, b) => actualSelected.findIndex((x) => x.id === a.id) - actualSelected.findIndex((x) => x.id === b.id));
    rejected.sort((a, b) => (b.evidenceC - a.evidenceC) || (Number(a.archived) - Number(b.archived)) || (b.importance - a.importance));

    return {
      ok: true,
      scope: sc,
      query: q,
      speakerId: cleanSpeaker,
      gatedByChitchat,
      thresholdC,
      selected,
      rejected: rejected.slice(0, 30),
    };
  }


  return { explainRecall };
}
