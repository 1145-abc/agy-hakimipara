/**
 * 猫的记忆 — 2D 星空人际记忆图谱构建与 social-v2 冷启动回填子模块 (src/memory/star-map-and-backfill.js)
 */
import { computeMemoryClarity, tokenizeMultilingual } from '../bm25-search.js';
import { STOP_TAGS, normalizeProfileGroupId } from './text-and-member-heuristics.js';

export function buildMemoryStarMapGraph(ctx, { groupId = '', scope = '', limitNodes = 140, nowMs = Date.now() } = {}) {
  const {
    isClosed,
    db,
    isPrivateProfileGroupId,
    isWechatGroupId,
    findIdentityLink,
    expandQqCompatibleScopes,
    listProfiles,
    formatProfileScope,
    getGroupMemory,
    listMemberEvents,
    ensureOwnerFirstEraSynced,
    buildClusterWhereSql,
    getIdentityCluster,
    listWikiPages,
  } = ctx;
    if (isClosed()) return { ok: false, nodes: [], edges: [], stats: {} };
    const rawTarget = String(scope || groupId || '').trim();
    const privM = /^(?:(qq|wechat):)?private:([^:\s]+)$/i.exec(rawTarget);
    const privPlatform = privM?.[1] ? privM[1].toLowerCase() : '';
    const privUid = privM?.[2] ? String(privM[2]).trim() : '';
    const cleanGid = normalizeProfileGroupId(groupId || scope);
    const isPriv = Boolean(privM) || isPrivateProfileGroupId(cleanGid) || /^(?:(?:qq|wechat):)?private:/i.test(String(scope || ''));
    const privIsWc = privPlatform === 'wechat' || cleanGid === 'wechat:private';
    const privLink = privUid ? findIdentityLink(privUid, privIsWc) : null;
    const privPeerUid = privLink ? (privIsWc ? privLink.qq : privLink.wechat) : '';
    const privCompatScopes = privM
      ? [...new Set([
          ...expandQqCompatibleScopes(`${privPlatform ? `${privPlatform}:` : ''}private:${privUid}`),
          ...(privPeerUid
            ? (privIsWc ? [`private:${privPeerUid}`, `qq:private:${privPeerUid}`] : [`wechat:private:${privPeerUid}`])
            : []),
          ...(privLink?.isOwner ? ['desktop:pet'] : []),
        ])]
      : [];
    const maxTotalNodes = Math.min(240, Math.max(30, Math.round(Number(limitNodes) || 140)));

    const nodes = [];
    const nodeMap = new Map();
    const edges = [];
    const edgeSet = new Set();
    const relationEdgeByPair = new Map();

    const addNode = (node) => {
      if (!node?.id || nodeMap.has(node.id) || nodes.length >= maxTotalNodes) return false;
      nodeMap.set(node.id, node);
      nodes.push(node);
      return true;
    };
    const addEdge = (source, target, kind, label = '', weight = 1) => {
      if (!source || !target || source === target) return;
      if (!nodeMap.has(source) || !nodeMap.has(target)) return;
      if (kind === 'relation') {
        const relPairKey = [source, target].sort().join('<->');
        const cleanLabel = String(label || '').trim().slice(0, 32);
        const existing = relationEdgeByPair.get(relPairKey);
        if (existing) {
          const parts = existing.label ? existing.label.split(' / ').filter(Boolean) : [];
          if (cleanLabel && !parts.includes(cleanLabel) && parts.length < 2) {
            existing.label = [...parts, cleanLabel].join(' / ').slice(0, 32);
          }
          existing.bidirectional = true;
          existing.weight = Math.min(1.5, Math.round(((Number(existing.weight) || 1) + 0.25) * 100) / 100);
          return;
        }
        const edge = { source, target, kind, label: cleanLabel, weight };
        relationEdgeByPair.set(relPairKey, edge);
        edges.push(edge);
        return;
      }
      const pairKey = `${kind}:${[source, target].sort().join('<->')}:${label}`;
      if (edgeSet.has(pairKey)) return;
      edgeSet.add(pairKey);
      edges.push({ source, target, kind, label: String(label || '').slice(0, 32), weight });
    };

    // 1. 群组中心恒星节点
    const rawProfPool = privPeerUid
      ? [
          ...listProfiles({ groupId: cleanGid, limit: 60 }),
          ...listProfiles({ groupId: privIsWc ? 'private' : 'wechat:private', limit: 60 }),
        ]
      : listProfiles({ groupId: cleanGid, limit: cleanGid ? 60 : 45 });
    const seenProfKeys = new Set();
    const groupProfList = rawProfPool.filter((p) => {
      const pk = `${p.groupId}:${p.userId}`;
      if (seenProfKeys.has(pk)) return false;
      seenProfKeys.add(pk);
      if (!isPriv && isPrivateProfileGroupId(p.groupId)) return false;
      if (!privUid) return true;
      const pIsWc = isWechatGroupId(p.groupId);
      if (pIsWc === privIsWc && String(p.userId) === privUid) return true;
      if (privPeerUid && pIsWc !== privIsWc && String(p.userId) === privPeerUid) return true;
      return false;
    });
    const groupIdsInView = [...new Set(groupProfList.map((p) => p.groupId).filter(Boolean))];
    if (cleanGid && !groupIdsInView.includes(cleanGid)) groupIdsInView.unshift(cleanGid);

    for (const gid of groupIdsInView.slice(0, 10)) {
      const gScope = privCompatScopes[0] || formatProfileScope(gid, '');
      const gm = getGroupMemory(gScope);
      addNode({
        id: `group:${gid}`,
        type: 'group',
        label: isPrivateProfileGroupId(gid) ? (privUid ? `私聊猫窝 (${privUid})` : '私聊猫窝') : `群 ${gid}`,
        groupId: gid,
        scope: gScope,
        brightness: 1,
        radius: 16,
        summary: gm.summary || '',
        updatedAt: gm.updatedAt || nowMs,
      });
    }

    // 2. 成员星辰节点（近期活跃度 + 好感度映射星光亮度与星体半径）
    const memberByUid = new Map();
    const memberByName = new Map();
    const tagToMembers = new Map();
    const linkedNodeIdsByCluster = new Map();

    for (const p of groupProfList) {
      if (nodes.length >= Math.floor(maxTotalNodes * 0.55)) break;
      if (groupIdsInView.length > 0 && !nodeMap.has(`group:${p.groupId}`)) continue;
      const nid = `member:${p.groupId}:${p.userId}`;
      const pIsWc = isWechatGroupId(p.groupId);
      const ageHours = p.lastSeenAt > 0 ? Math.max(0, (nowMs - Number(p.lastSeenAt)) / 3_600_000) : 720;
      const recencyGlow = Math.max(0.28, Math.pow(0.5, ageHours / (14 * 24)));
      const affGlow = Math.min(1, Math.max(0, (Number(p.affinity) + 20) / 110));
      const brightness = Math.round(Math.min(1, 0.35 + recencyGlow * 0.4 + affGlow * 0.25) * 100) / 100;
      const radius = Math.round(Math.min(14.5, Math.max(7.8, 7.2 + Math.log2(1 + (Number(p.msgCount) || 0)) * 0.9 + Math.max(0, Number(p.affinity) || 0) * 0.035)) * 10) / 10;
      const recentQuotes = listMemberEvents({ groupId: p.groupId, userId: p.userId, limit: 3 })
        .filter((e) => !e.isSelf)
        .map((e) => ({ id: e.id, text: String(e.text || '').slice(0, 100), createdAt: e.createdAt }));

      if (addNode({
        id: nid,
        type: 'member',
        label: p.nickname || p.userId,
        userId: p.userId,
        groupId: p.groupId,
        linkedIdentity: p.linkedIdentity || null,
        affinity: p.affinity,
        trust: p.trust,
        intimacy: p.intimacy,
        stageKey: p.affinityStage?.key || '',
        stageLabel: p.affinityStage?.label || '',
        relation: p.relation || '',
        tags: Array.isArray(p.tags) ? p.tags : [],
        aliases: Array.isArray(p.aliases) ? p.aliases : [],
        summary: p.summary || '',
        msgCount: p.msgCount || 0,
        brightness,
        radius,
        recentQuotes,
        updatedAt: p.lastSeenAt || p.updatedAt || 0,
      })) {
        memberByUid.set(`${p.groupId}:${p.userId}`, nid);
        memberByUid.set(`${pIsWc ? 'wc' : 'qq'}:${p.userId}`, nid);
        if (!memberByUid.has(p.userId)) memberByUid.set(p.userId, nid);
        if (p.linkedIdentity) {
          const ck = `link:${p.linkedIdentity.qq}:${p.linkedIdentity.wechat}`;
          if (!memberByUid.has(`qq:${p.linkedIdentity.qq}`)) memberByUid.set(`qq:${p.linkedIdentity.qq}`, nid);
          if (!memberByUid.has(`wc:${p.linkedIdentity.wechat}`)) memberByUid.set(`wc:${p.linkedIdentity.wechat}`, nid);
          if (!linkedNodeIdsByCluster.has(ck)) linkedNodeIdsByCluster.set(ck, []);
          linkedNodeIdsByCluster.get(ck).push(nid);
        }
        if (p.nickname) memberByName.set(`${p.groupId}:${p.nickname}`, nid);
        if (nodeMap.has(`group:${p.groupId}`)) {
          addEdge(`group:${p.groupId}`, nid, 'hub', '', 0.4);
        }
        for (const rawTag of (Array.isArray(p.tags) ? p.tags : [])) {
          const t = String(rawTag || '').trim().toLowerCase();
          if (!t) continue;
          const tagKey = `${p.groupId || ''}\u0000${t}`;
          if (!tagToMembers.has(tagKey)) tagToMembers.set(tagKey, []);
          tagToMembers.get(tagKey).push({ nid, rawTag });
        }
      }
    }

    for (const nids of linkedNodeIdsByCluster.values()) {
      if (nids.length >= 2) {
        for (let i = 1; i < nids.length; i += 1) {
          addEdge(nids[0], nids[i], 'relation', '双端同人', 1.2);
        }
      }
    }

    // 3. 人物显式关系实线星座边（member_relations）
    const relRows = isPriv
      ? (privCompatScopes.length > 0
          ? (db.prepareCached ? db.prepareCached.bind(db) : db.prepare.bind(db))(`
              SELECT * FROM member_relations
              WHERE scope IN (${privCompatScopes.map(() => '?').join(', ')})
              ORDER BY updated_at DESC LIMIT 80
            `).all(...privCompatScopes)
          : (db.prepareCached ? db.prepareCached.bind(db) : db.prepare.bind(db))(`SELECT * FROM member_relations ORDER BY updated_at DESC LIMIT 80`).all())
      : (db.prepareCached ? db.prepareCached.bind(db) : db.prepare.bind(db))(`
          SELECT * FROM member_relations
          WHERE scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%'
          ORDER BY updated_at DESC LIMIT 100
        `).all();
    for (const r of relRows) {
      const gm = /^(?:(?:qq|wechat):)?group:(\d+)/i.exec(String(r.scope || ''));
      const rGid = gm ? (String(r.scope).toLowerCase().startsWith('wechat:') ? `wechat:${gm[1]}` : gm[1]) : cleanGid;
      if (cleanGid && rGid && rGid !== cleanGid) continue;
      const srcNid = memberByUid.get(`${rGid}:${r.owner_uid}`) || memberByUid.get(r.owner_uid);
      const dstNid = (r.target_uid && (memberByUid.get(`${rGid}:${r.target_uid}`) || memberByUid.get(r.target_uid)))
        || (r.target_name && memberByName.get(`${rGid}:${r.target_name}`));
      if (srcNid && dstNid) {
        addEdge(srcNid, dstNid, 'relation', r.relation || '关联', 1.0);
      }
    }

    // 4. L1 事实星点 + 归属连线 + 共享属性键/罕见词橙色弱共振边
    ensureOwnerFirstEraSynced();
    const factScopeFilter = cleanGid && !isPrivateProfileGroupId(cleanGid)
      ? expandQqCompatibleScopes(formatProfileScope(cleanGid, ''))
      : [];
    const privFactOwnerWhere = privUid
      ? buildClusterWhereSql(getIdentityCluster(privUid, privIsWc).members, 'owner_uid', 'scope')
      : { sql: '1 = 0', args: [] };
    const factRows = factScopeFilter.length > 0
      ? (db.prepareCached ? db.prepareCached.bind(db) : db.prepare.bind(db))(`
          SELECT * FROM memory_facts
          WHERE archived = 0 AND COALESCE(visibility, 'public') <> 'dm'
            AND scope IN (${factScopeFilter.map(() => '?').join(', ')})
          ORDER BY importance DESC, hits DESC, updated_at DESC
          LIMIT 65
        `).all(...factScopeFilter)
      : (privCompatScopes.length > 0
          ? (db.prepareCached ? db.prepareCached.bind(db) : db.prepare.bind(db))(`
              SELECT * FROM memory_facts
              WHERE archived = 0
                AND (scope IN (${privCompatScopes.map(() => '?').join(', ')}) OR (COALESCE(visibility, 'public') <> 'dm' AND ${privFactOwnerWhere.sql}))
              ORDER BY importance DESC, hits DESC, updated_at DESC
              LIMIT 65
            `).all(...privCompatScopes, ...privFactOwnerWhere.args)
          : (db.prepareCached ? db.prepareCached.bind(db) : db.prepare.bind(db))(`
              SELECT * FROM memory_facts
              WHERE archived = 0
                AND (${isPriv ? '1 = 1' : "COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND LOWER(scope) <> 'desktop:pet'"})
              ORDER BY importance DESC, hits DESC, updated_at DESC
              LIMIT 65
            `).all());

    if (!cleanGid && factRows.some((f) => f.scope === 'global') && !nodeMap.has('group:global')) {
      const gmGlobal = getGroupMemory('global');
      addNode({
        id: 'group:global',
        type: 'group',
        label: '🌐 全局共识',
        groupId: 'global',
        scope: 'global',
        brightness: 0.95,
        radius: 14,
        summary: gmGlobal.summary || '',
        updatedAt: gmGlobal.updatedAt || nowMs,
      });
    }

    const keywordToFactNodes = new Map();
    for (const f of factRows) {
      if (nodes.length >= maxTotalNodes - 10) break;
      const fnid = `fact:${f.id}`;
      const clarity = computeMemoryClarity(f, nowMs);
      const brightness = Math.round(
        Math.min(1, Math.max(0.22, clarity.retentionScore * (0.58 + (Number(f.importance) || 3) * 0.085))) * 100,
      ) / 100;
      const radius = Math.round((3.4 + (Number(f.importance) || 3) * 0.65 + (Number(f.no_inject) ? 0.8 : 0)) * 10) / 10;
      const fgm = /^(?:(?:qq|wechat):)?group:(\d+)/i.exec(String(f.scope || ''));
      const fIsWc = String(f.scope || '').toLowerCase().startsWith('wechat:');
      const fGid = f.scope === 'global'
        ? 'global'
        : (fgm ? (fIsWc ? `wechat:${fgm[1]}` : fgm[1]) : cleanGid);

      if (addNode({
        id: fnid,
        type: 'fact',
        factId: f.id,
        label: String(f.content || '').slice(0, 26),
        content: f.content,
        category: f.category || '其他',
        factKey: f.fact_key || '',
        ownerUid: f.owner_uid || '',
        scope: f.scope || '',
        importance: Number(f.importance) || 3,
        hits: Number(f.hits) || 1,
        firstEraProtected: Boolean(f.first_era),
        clarityTier: clarity.tier,
        clarityLabel: clarity.label,
        retentionScore: clarity.retentionScore,
        noInject: Boolean(f.no_inject),
        brightness,
        radius,
        updatedAt: Number(f.updated_at) || Number(f.created_at) || 0,
      })) {
        const ownerNid = f.owner_uid
          ? (memberByUid.get(`${fGid}:${f.owner_uid}`) || memberByUid.get(`${fIsWc ? 'wc' : 'qq'}:${f.owner_uid}`) || memberByUid.get(f.owner_uid))
          : null;
        if (ownerNid) {
          addEdge(ownerNid, fnid, 'ownership', f.fact_key || f.category || '', 0.7);
        } else if (fGid && nodeMap.has(`group:${fGid}`)) {
          addEdge(`group:${fGid}`, fnid, 'ownership', f.category || '', 0.5);
        }

        const keyPrefix = f.fact_key ? String(f.fact_key).split('.')[0].trim() : '';
        const terms = new Set([
          ...(keyPrefix.length >= 2 ? [keyPrefix] : []),
          ...tokenizeMultilingual(f.content).filter((t) => t.length >= 2 && !STOP_TAGS.has(t)).slice(0, 6),
        ]);
        for (const t of terms) {
          const kwKey = `${fGid || ''}\u0000${t}`;
          if (!keywordToFactNodes.has(kwKey)) keywordToFactNodes.set(kwKey, { kw: t, fnids: [] });
          keywordToFactNodes.get(kwKey).fnids.push(fnid);
        }
      }
    }

    // 5. 日记与知识页星云节点
    const diaryPages = listWikiPages({
      scope: privCompatScopes[0] || (cleanGid ? formatProfileScope(cleanGid, '') : ''),
      kind: 'diary',
      includeDm: isPriv,
      limit: 10,
    });
    for (const d of diaryPages) {
      if (nodes.length >= maxTotalNodes) break;
      const wnid = `wiki:${d.wikiKey}`;
      const dgm = /^(?:(?:qq|wechat):)?group:(\d+)/i.exec(String(d.scope || ''));
      const dGid = dgm ? (String(d.scope).toLowerCase().startsWith('wechat:') ? `wechat:${dgm[1]}` : dgm[1]) : cleanGid;
      if (addNode({
        id: wnid,
        type: 'wiki',
        wikiKey: d.wikiKey,
        label: d.title,
        scope: d.scope,
        summary: String(d.markdown || '').slice(0, 220),
        brightness: 0.78,
        radius: 5.2,
        updatedAt: d.updatedAt,
      }) && dGid && nodeMap.has(`group:${dGid}`)) {
        addEdge(`group:${dGid}`, wnid, 'diary', '日记', 0.45);
      }
    }

    // 6. 猫的记忆「共享兴趣标签 / 罕见词」橙色弱连线（控制稀疏度，仅连接 2~4 个节点共有的高辨识度特征）
    let weakEdgeCount = 0;
    for (const [, list] of tagToMembers.entries()) {
      if (weakEdgeCount >= 28) break;
      if (list.length < 2 || list.length > 5) continue;
      for (let i = 0; i < list.length; i += 1) {
        for (let j = i + 1; j < list.length; j += 1) {
          if (weakEdgeCount >= 28) break;
          addEdge(list[i].nid, list[j].nid, 'shared_topic', `#${list[i].rawTag}`, 0.55);
          weakEdgeCount += 1;
        }
      }
    }
    for (const { kw, fnids } of keywordToFactNodes.values()) {
      if (weakEdgeCount >= 48) break;
      const uniq = [...new Set(fnids)];
      if (uniq.length < 2 || uniq.length > 3) continue;
      addEdge(uniq[0], uniq[1], 'shared_topic', kw, 0.38);
      weakEdgeCount += 1;
    }

    return {
      ok: true,
      groupId: cleanGid,
      nodes,
      edges,
      stats: {
        totalNodes: nodes.length,
        totalEdges: edges.length,
        members: nodes.filter((n) => n.type === 'member').length,
        facts: nodes.filter((n) => n.type === 'fact').length,
        wikis: nodes.filter((n) => n.type === 'wiki').length,
        relationEdges: edges.filter((e) => e.kind === 'relation').length,
        sharedTopicEdges: edges.filter((e) => e.kind === 'shared_topic').length,
      },
    };
  }

export function runBackfillFromSocialV2(ctx, conversations) {
  const {
    isClosed,
    db,
    getAffCfg,
    stmtUpsertActivity,
    recordEvent,
    upsertProfile,
    addFact,
    runSleepConsolidation,
  } = ctx;
    if (isClosed() || !conversations) {
      return { skipped: true, eventsAdded: 0, factsAdded: 0, profilesAdded: 0, ranSleep: false };
    }
    // 兼容旧版私聊事件行：将早期 group_id='' 且 scope LIKE 'private:%' 的 L0 记录归位为 'private'
    try {
      (db.prepareCached ? db.prepareCached.bind(db) : db.prepare.bind(db))(`UPDATE raw_events SET group_id = 'private' WHERE group_id = '' AND scope LIKE 'private:%'`).run();
    } catch {}

    const entries = conversations instanceof Map
      ? [...conversations.entries()]
      : Object.entries(conversations || {});
    const rawCnt = Number((db.prepareCached ? db.prepareCached.bind(db) : db.prepare.bind(db))(`SELECT COUNT(*) AS c FROM raw_events`).get()?.c) || 0;
    const profCnt = Number((db.prepareCached ? db.prepareCached.bind(db) : db.prepare.bind(db))(`SELECT COUNT(*) AS c FROM member_profiles`).get()?.c) || 0;
    if (rawCnt > 0 || profCnt > 0) {
      // 已完成过冷启动导入：仍幂等检查并补录尚未建档的 private:* 私聊好友画像与缺失的 L0 消息
      let privateAdded = 0;
      for (const [rawKey, st] of entries) {
        if (!st || typeof st !== 'object') continue;
        const scope = String(rawKey || '').trim();
        const privM = /^(?:(?:qq|wechat):)?private:(\d+)/i.exec(scope);
        if (!privM) continue;
        const uid = privM[1];
        if (!uid) continue;
        const privGid = /^wechat:/i.test(scope) ? 'wechat:private' : 'private';
        const exists = (db.prepareCached ? db.prepareCached.bind(db) : db.prepare.bind(db))(`SELECT 1 FROM member_profiles WHERE group_id = ? AND user_id = ? LIMIT 1`).get(privGid, uid);
        if (exists) continue;
        const hasRaw = Boolean((db.prepareCached ? db.prepareCached.bind(db) : db.prepare.bind(db))(`SELECT 1 FROM raw_events WHERE scope = ? LIMIT 1`).get(scope));
        const msgs = Array.isArray(st.recentMessages) ? st.recentMessages : [];
        let msgCount = 0;
        let interCount = 0;
        let lastSeenAt = 0;
        let lastNick = '';
        for (const m of msgs) {
          if (!m || typeof m !== 'object') continue;
          const txt = String(m.plain || m.text || '').trim();
          const sender = String(m.sender || '').trim();
          if (!hasRaw && txt) {
            recordEvent({
              scope,
              groupId: privGid,
              userId: m.userId != null ? String(m.userId) : uid,
              nickname: sender,
              text: txt,
              isSelf: Boolean(m.isSelf),
              isDirectToBot: Boolean(m.quoteTargetIsSelf),
              ts: Number(m.time) || Date.now(),
            });
          }
          if (!m.isSelf) {
            msgCount += 1;
            if (m.quoteTargetIsSelf) interCount += 1;
            const t = Number(m.time) || 0;
            if (t > lastSeenAt) lastSeenAt = t;
            if (sender) lastNick = sender;
          }
        }
        const affinity = msgCount + interCount * 2;
        if (msgCount > 0 || lastNick) {
          if (hasRaw) {
            const nowTs = Date.now();
            const warmCap = getAffCfg().enabled ? getAffCfg().passiveWarmupCap : 0;
            stmtUpsertActivity.run(privGid, uid, lastNick, interCount, warmCap, affinity, lastSeenAt || nowTs, nowTs, warmCap, warmCap, warmCap);
            if (msgCount > 1) {
              (db.prepareCached ? db.prepareCached.bind(db) : db.prepare.bind(db))(`UPDATE member_profiles SET msg_count = MAX(msg_count, ?) WHERE group_id = ? AND user_id = ?`)
                .run(msgCount, privGid, uid);
            }
          }
          privateAdded += 1;
        }
      }
      if (privateAdded > 0) {
        runSleepConsolidation();
        return { skipped: false, eventsAdded: 0, factsAdded: 0, profilesAdded: privateAdded, ranSleep: true };
      }
      return { skipped: true, eventsAdded: 0, factsAdded: 0, profilesAdded: 0, ranSleep: false };
    }

    let eventsAdded = 0;
    let factsAdded = 0;

    db.exec('BEGIN');
    try {
      for (const [rawKey, st] of entries) {
        if (!st || typeof st !== 'object') continue;
        const scope = String(rawKey || '').trim();
        if (!scope) continue;
        const isWcScope = /^wechat:/i.test(scope);
        const gm = /^(?:(?:qq|wechat):)?group:(\d+)/i.exec(scope);
        const pm = /^(?:(?:qq|wechat):)?private:(\d+)/i.exec(scope);
        const groupId = gm ? (isWcScope ? `wechat:${gm[1]}` : gm[1]) : (pm ? (isWcScope ? 'wechat:private' : 'private') : '');
        const nameToUid = new Map();

        const msgs = Array.isArray(st.recentMessages) ? st.recentMessages : [];
        for (const m of msgs) {
          if (!m || typeof m !== 'object') continue;
          const sender = String(m.sender || '').trim();
          const rawUid = m.userId != null ? String(m.userId) : (m.senderId != null ? String(m.senderId) : '');
          const digitsUid = rawUid.replace(/\D/g, '');
          if (sender && digitsUid) nameToUid.set(sender, digitsUid);
          const txt = String(m.plain || m.text || '').trim();
          if (!txt) continue;
          recordEvent({
            scope,
            groupId,
            userId: rawUid,
            nickname: sender,
            text: txt,
            isSelf: Boolean(m.isSelf),
            isDirectToBot: Boolean(m.quoteTargetIsSelf),
            ts: Number(m.time) || Date.now(),
          });
          eventsAdded += 1;
        }

        if (groupId && st.memberImpressions && typeof st.memberImpressions === 'object') {
          for (const [targetKey, imp] of Object.entries(st.memberImpressions)) {
            const targetName = String(targetKey || '').trim();
            if (!targetName || !imp || typeof imp !== 'object') continue;
            const resolvedUid = nameToUid.get(targetName) || targetName;
            const summary = Array.isArray(imp.traits)
              ? imp.traits.filter(Boolean).join('；')
              : String(imp.summary || imp.note || '').trim();
            const ok = upsertProfile({
              groupId,
              userId: resolvedUid,
              nickname: targetName,
              summary,
              nowMs: Number(imp.lastSeenAt) || Date.now(),
            });
            if (ok && Number(imp.interactionCount) > 0) {
              const uidResolved = String(resolvedUid).replace(/\D/g, '')
                || (db.prepareCached ? db.prepareCached.bind(db) : db.prepare.bind(db))(`SELECT user_id FROM member_profiles WHERE group_id = ? AND nickname = ? LIMIT 1`).get(groupId, targetName)?.user_id;
              if (uidResolved) {
                (db.prepareCached ? db.prepareCached.bind(db) : db.prepare.bind(db))(`UPDATE member_profiles SET interaction_count = MAX(interaction_count, ?) WHERE group_id = ? AND user_id = ?`)
                  .run(Number(imp.interactionCount) || 0, groupId, uidResolved);
              }
            }
          }
        }

        const topics = Array.isArray(st.activeTopics) ? st.activeTopics : [];
        for (const t of topics) {
          const textVal = typeof t === 'string' ? t.trim() : String(t?.text || '').trim();
          if (!textVal) continue;
          const res = addFact({
            scope,
            kind: 'topic',
            content: textVal,
            importance: 3,
            nowMs: Number(t?.lastMentionAt) || Date.now(),
          });
          if (res.ok && !res.merged) factsAdded += 1;
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }

    const profilesAdded = Number((db.prepareCached ? db.prepareCached.bind(db) : db.prepare.bind(db))(`SELECT COUNT(*) AS c FROM member_profiles`).get()?.c) || 0;
    let ranSleep = false;
    if (eventsAdded > 0 || factsAdded > 0 || profilesAdded > 0) {
      runSleepConsolidation();
      ranSleep = true;
    }
    return { skipped: false, eventsAdded, factsAdded, profilesAdded, ranSleep };
  }
