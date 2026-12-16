/**
 * TRPG 跑团骰娘与海豹核心（SealDice）管理及 AI KP/DM 联动路由 (src/routes/trpg.js)
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  DEFAULT_TRPG_CONFIG,
  judgeCoc7,
  normalizeTrpgConfig,
  rollDiceExpression,
} from '../trpg-dice.js';

export function createTrpgRoutes(ctx) {
  const getTrpgCfg = () => normalizeTrpgConfig(ctx.cfg?.socialV2?.trpg ?? DEFAULT_TRPG_CONFIG);

  const requireAdmin = (req, sendJson) => {
    if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
      sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
      return false;
    }
    return true;
  };

  const requireAgentSession = (req, body, sendJson) => {
    const token = String(body?.token ?? req.headers['x-agent-token'] ?? '').trim();
    const key = String(body?.key ?? body?.target ?? '').trim();
    if (!key) {
      sendJson({ ok: false, error: 'key 不能为空（格式 group:群号 或 private:QQ号）' }, 400);
      return null;
    }
    if (ctx.currentMode !== 'reserved2') {
      sendJson({ ok: false, error: '该接口仅发言模式（reserved2）可用' }, 403);
      return null;
    }
    if (!token || !ctx.agentTokenOk?.(key, token)) {
      sendJson({ ok: false, error: 'agent token 无效' }, 403);
      return null;
    }
    if (!ctx.v2ToolEnabled?.('trpgDice') || getTrpgCfg().allowAiTools === false) {
      sendJson({ ok: false, error: 'TRPG 跑团 AI 工具已关闭' }, 403);
      return null;
    }
    if (!ctx.v2SessionAllowed?.(key)) {
      sendJson({ ok: false, error: '目标不在白名单允许范围内' }, 403);
      return null;
    }
    return key;
  };

  const maybeSyncGroupCard = (sessionKey, userId, fallbackName = '') => {
    const gcu = ctx.trpgStore?.buildGroupCardUpdate?.(sessionKey, userId, fallbackName) || null;
    if (!gcu) return null;
    const liveBot = ctx.bot || ctx.getBot?.();
    if (liveBot?.setGroupCard) {
      void Promise.resolve(
        liveBot.setGroupCard(Number(gcu.groupId), Number(gcu.userId), gcu.card),
      ).catch(() => {});
    }
    return gcu;
  };

  const maybeBroadcastKpLine = async (key, textLine) => {
    if (!textLine || ctx.shouldBlockSilentReply?.(key)) return false;
    let allowed = true;
    const gm = /^(?:(?:qq|wechat):)?group:(\d+)$/i.exec(String(key || ''));
    if (gm && ctx.botPermissions) {
      const pTxt = ctx.botPermissions.evaluate({ action: 'sendText', actorRole: 'autonomous', groupId: gm[1], sessionKey: key, commit: true });
      if (!pTxt.allowed) allowed = false;
    }
    if (!allowed || typeof ctx.sendToQQ !== 'function') return false;
    const sentOk = await ctx.sendToQQ(key, textLine, { ai: true });
    const ok = sentOk !== false && (typeof ctx.lastSendSucceeded === 'function' ? Boolean(ctx.lastSendSucceeded(key)) : true);
    if (ok && ctx.trpgStore?.logs?.isRecording?.(key)) {
      ctx.trpgStore.logs.recordLine(key, {
        sender: 'KP',
        userId: 'bot',
        text: textLine,
        isDice: true,
        isBot: true,
      });
    }
    return ok;
  };

  return async function handleTrpgRoutes(req, res, url, { readBody, sendJson }) {
    // ── 控制台管理员接口 ─────────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/trpg/config') {
      if (!requireAdmin(req, sendJson)) return true;
      sendJson({ ok: true, config: getTrpgCfg() });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/trpg/config') {
      if (!requireAdmin(req, sendJson)) return true;
      const body = await readBody();
      const incoming = (body && typeof body.config === 'object' && body.config) ? body.config : body;
      const next = normalizeTrpgConfig(incoming, getTrpgCfg());
      const configFile = path.join(ctx.ROOT, 'config.json');
      const file = ctx.readConfigObject(configFile);
      file.socialV2 = file.socialV2 && typeof file.socialV2 === 'object' ? file.socialV2 : {};
      file.socialV2.trpg = next;
      ctx.atomicWriteJson(configFile, file);
      ctx.cfg.socialV2 = ctx.cfg.socialV2 && typeof ctx.cfg.socialV2 === 'object' ? ctx.cfg.socialV2 : {};
      ctx.cfg.socialV2.trpg = next;
      ctx.log?.(`控制台：已保存 TRPG 跑团骰娘配置 (enabled=${next.enabled}, ruleSet=${next.ruleSet}, roast=${next.personaRoastOnCrit})`);
      sendJson({ ok: true, config: next });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/trpg/sheets') {
      if (!requireAdmin(req, sendJson)) return true;
      const sessionKey = String(url.searchParams.get('sessionKey') || '').trim();
      const items = ctx.trpgStore ? ctx.trpgStore.listSheets(sessionKey) : [];
      const pcCards = ctx.trpgStore?.listPcCards ? ctx.trpgStore.listPcCards('', sessionKey) : [];
      sendJson({ ok: true, items, pcCards });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/trpg/sheets/delete') {
      if (!requireAdmin(req, sendJson)) return true;
      const body = await readBody();
      const sessionKey = String(body?.sessionKey || '').trim();
      const userId = String(body?.userId || '').trim();
      if (!sessionKey || !userId) {
        sendJson({ ok: false, error: 'sessionKey 与 userId 不能为空' }, 400);
        return true;
      }
      const deleted = ctx.trpgStore ? ctx.trpgStore.deleteSheet(sessionKey, userId) : false;
      sendJson({ ok: true, deleted });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/trpg/sheets/import') {
      if (!requireAdmin(req, sendJson)) return true;
      if (!ctx.trpgStore?.importSheetText) {
        sendJson({ ok: false, error: '人物卡存储尚未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const sessionKey = String(body?.sessionKey || '').trim();
      const userId = String(body?.userId || '').trim();
      const playerName = String(body?.playerName || '').trim();
      const content = String(body?.content || '').trim();
      const asPcCard = body?.asPcCard === true;
      try {
        const imported = ctx.trpgStore.importSheetText(sessionKey, userId, content, { playerName, asPcCard });
        const groupCardUpdate = sessionKey && userId ? maybeSyncGroupCard(sessionKey, userId, playerName) : null;
        ctx.log?.(`控制台：已导入跑团人物卡 userId=${userId} session=${sessionKey || '跨群卡'} (属性=${imported.importedAttrCount}, 宏=${imported.importedMacroCount})`);
        sendJson({
          ok: true,
          ...imported,
          ...(groupCardUpdate ? { groupCardUpdate } : {}),
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
      return true;
    }

    // ── 海豹 .find 跑团规则词典包管理与检索接口 ──────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/trpg/docs') {
      if (!requireAdmin(req, sendJson)) return true;
      const packs = ctx.trpgStore?.docs?.listPacks?.() || [];
      const totalEntries = packs.reduce((acc, p) => acc + (p.entryCount || 0), 0);
      sendJson({ ok: true, packs, totalEntries });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/trpg/docs/upload') {
      if (!requireAdmin(req, sendJson)) return true;
      if (!ctx.trpgStore?.docs) {
        sendJson({ ok: false, error: '规则词典存储尚未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const fileName = String(body?.fileName || '').trim();
      const content = body?.content;
      if (!fileName || content === undefined || content === null || content === '') {
        sendJson({ ok: false, error: '请提供词典文件名 fileName（.json / .yaml / .yml）与内容 content' }, 400);
        return true;
      }
      try {
        const pack = ctx.trpgStore.docs.savePackFile({ fileName, content });
        const packs = ctx.trpgStore.docs.listPacks();
        const totalEntries = packs.reduce((acc, p) => acc + (p.entryCount || 0), 0);
        ctx.log?.(`控制台：已导入跑团规则词典 ${pack.fileName} (词条=${pack.entryCount})`);
        sendJson({ ok: true, pack, packs, totalEntries });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/trpg/docs/delete') {
      if (!requireAdmin(req, sendJson)) return true;
      if (!ctx.trpgStore?.docs) {
        sendJson({ ok: false, error: '规则词典存储尚未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const id = String(body?.id || body?.fileName || '').trim();
      if (!id) {
        sendJson({ ok: false, error: '请指定要删除的词典包 id' }, 400);
        return true;
      }
      try {
        const deleted = ctx.trpgStore.docs.deletePackFile(id);
        const packs = ctx.trpgStore.docs.listPacks();
        const totalEntries = packs.reduce((acc, p) => acc + (p.entryCount || 0), 0);
        sendJson({ ok: true, deleted, packs, totalEntries });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
      return true;
    }

    if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/api/trpg/docs/search') {
      if (!requireAdmin(req, sendJson)) return true;
      if (!ctx.trpgStore?.docs) {
        sendJson({ ok: false, error: '规则词典存储尚未初始化' }, 503);
        return true;
      }
      const body = req.method === 'POST' ? await readBody() : null;
      const q = String(body?.query ?? body?.q ?? url.searchParams.get('q') ?? url.searchParams.get('query') ?? '').trim();
      const group = String(body?.group ?? url.searchParams.get('group') ?? '').trim();
      const limit = Number(body?.limit ?? url.searchParams.get('limit') ?? 6) || 6;
      const searchInput = group ? `--group=${group} ${q}` : q;
      const result = ctx.trpgStore.docs.search(searchInput, { defaultGroup: getTrpgCfg().ruleSet, limit });
      sendJson({ ok: true, ...result });
      return true;
    }

    // ── 海豹 .pc 跨群个人角色卡管理接口 ──────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/trpg/pcs') {
      if (!requireAdmin(req, sendJson)) return true;
      const userId = String(url.searchParams.get('userId') || '').trim();
      const sessionKey = String(url.searchParams.get('sessionKey') || '').trim();
      const items = ctx.trpgStore?.listPcCards ? ctx.trpgStore.listPcCards(userId, sessionKey) : [];
      sendJson({ ok: true, items });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/trpg/pcs/delete') {
      if (!requireAdmin(req, sendJson)) return true;
      const body = await readBody();
      const userId = String(body?.userId || '').trim();
      const name = String(body?.name || '').trim();
      if (!userId || !name) {
        sendJson({ ok: false, error: 'userId 与角色卡名称 name 不能为空' }, 400);
        return true;
      }
      const deleted = ctx.trpgStore?.deletePcCard ? ctx.trpgStore.deletePcCard(userId, name) : false;
      sendJson({ ok: true, deleted });
      return true;
    }

    // ── 海豹 .draw JSON / YAML 牌堆管理接口 ──────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/trpg/decks') {
      if (!requireAdmin(req, sendJson)) return true;
      const decks = ctx.trpgStore?.decks?.listDecks?.() || [];
      const publicKeys = ctx.trpgStore?.decks?.listPublicKeys?.()?.keys || [];
      sendJson({ ok: true, decks, publicKeys });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/trpg/decks/upload') {
      if (!requireAdmin(req, sendJson)) return true;
      if (!ctx.trpgStore?.decks) {
        sendJson({ ok: false, error: '牌堆存储尚未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const fileName = String(body?.fileName || '').trim();
      const content = body?.content;
      if (!fileName || content === undefined || content === null || content === '') {
        sendJson({ ok: false, error: '请提供牌堆文件名 fileName（.json / .yaml / .yml）与牌堆内容 content' }, 400);
        return true;
      }
      try {
        const deck = ctx.trpgStore.decks.saveDeckFile({ fileName, content });
        const decks = ctx.trpgStore.decks.listDecks();
        const publicKeys = ctx.trpgStore.decks.listPublicKeys().keys;
        ctx.log?.(`控制台：已导入海豹牌堆 ${deck.fileName} (公开牌组=${deck.publicKeys.length})`);
        sendJson({ ok: true, deck, decks, publicKeys });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/trpg/decks/delete') {
      if (!requireAdmin(req, sendJson)) return true;
      if (!ctx.trpgStore?.decks) {
        sendJson({ ok: false, error: '牌堆存储尚未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const id = String(body?.id || body?.fileName || '').trim();
      if (!id) {
        sendJson({ ok: false, error: '请指定要删除的牌堆 id' }, 400);
        return true;
      }
      try {
        const deleted = ctx.trpgStore.decks.deleteDeckFile(id);
        sendJson({
          ok: true,
          deleted,
          decks: ctx.trpgStore.decks.listDecks(),
          publicKeys: ctx.trpgStore.decks.listPublicKeys().keys,
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/trpg/decks/test-draw') {
      if (!requireAdmin(req, sendJson)) return true;
      if (!ctx.trpgStore?.decks) {
        sendJson({ ok: false, error: '牌堆存储尚未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const key = String(body?.key || '').trim();
      const count = Number(body?.count || 1);
      const playerName = String(body?.playerName || '控制台试抽').trim() || '控制台试抽';
      try {
        const drawn = ctx.trpgStore.decks.draw(key, { count, playerName });
        sendJson({ ok: true, ...drawn });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
      return true;
    }

    // ── 海豹 .log 跑团日志管理与多格式导出接口 ────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/trpg/logs') {
      if (!requireAdmin(req, sendJson)) return true;
      const sessionKey = String(url.searchParams.get('sessionKey') || '').trim();
      const items = ctx.trpgStore?.logs?.listLogs?.(sessionKey) || [];
      sendJson({ ok: true, items });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/trpg/logs/export') {
      if (!requireAdmin(req, sendJson)) return true;
      if (!ctx.trpgStore?.logs) {
        sendJson({ ok: false, error: '跑团日志存储尚未初始化' }, 503);
        return true;
      }
      const id = String(url.searchParams.get('id') || '').trim();
      const format = String(url.searchParams.get('format') || 'txt').trim().toLowerCase();
      const includeOoc = url.searchParams.get('includeOoc') === '1' || url.searchParams.get('includeOoc') === 'true';
      const asDownload = url.searchParams.get('download') === '1';
      if (!id) {
        sendJson({ ok: false, error: '缺少跑团日志 id 参数' }, 400);
        return true;
      }
      try {
        const exp = ctx.trpgStore.logs.exportLog(id, { format, includeOoc });
        const etag = createHash('sha256').update(exp.content, 'utf8').digest('hex').slice(0, 16);
        if (asDownload && res && typeof res.writeHead === 'function') {
          const fallbackAscii = `trpg-log.${exp.format === 'json' ? 'json' : (exp.format === 'html' ? 'html' : 'txt')}`;
          res.writeHead(200, {
            'Content-Type': exp.mimeType,
            'Content-Disposition': `attachment; filename="${fallbackAscii}"; filename*=UTF-8''${encodeURIComponent(exp.fileName)}`,
            ETag: `"${etag}"`,
          });
          res.end(exp.content, 'utf8');
          return true;
        }
        sendJson({
          ok: true,
          id,
          etag,
          format: exp.format,
          fileName: exp.fileName,
          mimeType: exp.mimeType,
          content: exp.content,
          meta: exp.meta,
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 404);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/trpg/logs/delete') {
      if (!requireAdmin(req, sendJson)) return true;
      if (!ctx.trpgStore?.logs) {
        sendJson({ ok: false, error: '跑团日志存储尚未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const id = String(body?.id || '').trim();
      const sessionKey = String(body?.sessionKey || '').trim();
      const out = ctx.trpgStore.logs.deleteLog(id, sessionKey);
      if (!out.ok) {
        sendJson({ ok: false, error: out.error || '删除失败' }, 400);
        return true;
      }
      sendJson({ ok: true, deleted: out.deleted });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/trpg/test-roll') {
      if (!requireAdmin(req, sendJson)) return true;
      const body = await readBody();
      const expr = String(body?.expr || '1d100').trim() || '1d100';
      try {
        const resRoll = rollDiceExpression(expr);
        let judgement = null;
        if (body?.target !== undefined && body?.target !== null && Number.isFinite(Number(body.target)) && resRoll.repeat === 1) {
          judgement = judgeCoc7(resRoll.total, Number(body.target), getTrpgCfg().ruleSet);
        }
        sendJson({ ok: true, ...resRoll, judgement });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
      return true;
    }

    // ── Agent MCP 跑团工具接口 ─────────────────────────────────────────────
    if (req.method === 'POST' && url.pathname === '/api/socialV2/trpg/roll') {
      const body = await readBody();
      const key = requireAgentSession(req, body, sendJson);
      if (!key) return true;
      const expr = String(body?.expr || '1d100').trim() || '1d100';
      const reason = String(body?.reason || '').trim();
      const targetRaw = body?.target;
      const announce = body?.announce === true;
      const isHidden = body?.hidden === true;
      try {
        const rolled = rollDiceExpression(expr);
        let judgement = null;
        if (targetRaw !== undefined && targetRaw !== null && Number.isFinite(Number(targetRaw)) && rolled.repeat === 1) {
          judgement = judgeCoc7(rolled.total, Number(targetRaw), getTrpgCfg().ruleSet);
        }
        const summary = rolled.repeat === 1
          ? `${rolled.results[0].expr} = ${rolled.results[0].detail}${rolled.results[0].detail.includes('=') ? '' : ` = ${rolled.total}`}`
          : `${rolled.expr} -> [${rolled.total.join(', ')}]`;
        const judgeText = judgement ? ` / 目标 ${targetRaw} → ${judgement.label}` : '';
        const formatted = `🎲 ${reason ? `${reason}：` : ''}${summary}${judgeText}`;

        const announced = (announce && !isHidden) ? await maybeBroadcastKpLine(key, formatted) : false;
        sendJson({ ok: true, ...rolled, judgement, formatted, announced });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/socialV2/trpg/sheet') {
      const body = await readBody();
      const key = requireAgentSession(req, body, sendJson);
      if (!key) return true;
      if (!ctx.trpgStore) {
        sendJson({ ok: false, error: 'TRPG 人物卡存储未初始化' }, 503);
        return true;
      }
      const action = String(body?.action || 'get').trim().toLowerCase();
      const userId = String(body?.userId || '').trim();
      const name = String(body?.playerName || userId).trim();
      const announce = body?.announce === true;
      const isHidden = body?.hidden === true;

      try {
        if (action === 'list') {
          sendJson({ ok: true, items: ctx.trpgStore.listSheets(key) });
          return true;
        }
        if (action === 'team_list') {
          const members = ctx.trpgStore.listTeamMembers?.(key) || [];
          const enriched = members.map((m) => ({
            ...m,
            sheet: ctx.trpgStore.getSheet(key, m.userId),
          }));
          sendJson({ ok: true, members: enriched });
          return true;
        }
        if (action === 'find_rule' || action === 'doc_search') {
          const q = String(body?.query || body?.q || '').trim();
          const result = ctx.trpgStore.docs?.search?.(q, { defaultGroup: getTrpgCfg().ruleSet, limit: 4 }) || { hits: [] };
          sendJson({ ok: true, ...result });
          return true;
        }
        if (action === 'init_list') {
          const cursor = ctx.trpgStore.getInitiativeCursor?.(key) || null;
          sendJson({ ok: true, initiatives: ctx.trpgStore.listInitiative(key), cursor });
          return true;
        }
        if (action === 'init_next') {
          if (typeof ctx.trpgStore.advanceInitiative !== 'function') {
            sendJson({ ok: false, error: '当前存储不支持先攻回合推进' }, 400);
            return true;
          }
          const adv = ctx.trpgStore.advanceInitiative(key);
          if (!adv) {
            sendJson({ ok: false, error: '当前先攻表为空，无法推进回合' }, 400);
            return true;
          }
          const formatted = `⚔️【战斗轮推进 · 第 ${adv.round} 轮】当前轮到 👉 ${adv.current.name} (先攻 ${adv.current.score}) 行动！${adv.next ? `（下一顺位：${adv.next.name}）` : ''}`;
          const announced = announce ? await maybeBroadcastKpLine(key, formatted) : false;
          sendJson({ ok: true, ...adv, formatted, announced });
          return true;
        }
        if (action === 'init_clear') {
          sendJson({ ok: true, initiatives: ctx.trpgStore.clearInitiative(key) });
          return true;
        }
        if (action === 'draw_deck') {
          if (!ctx.trpgStore.decks) {
            sendJson({ ok: false, error: '海豹牌堆管理器未初始化' }, 503);
            return true;
          }
          const deckName = String(body?.deckName || '').trim();
          if (!deckName) {
            sendJson({ ok: true, publicKeys: ctx.trpgStore.decks.listPublicKeys()?.keys || [] });
            return true;
          }
          const count = Math.min(10, Math.max(1, Number(body?.count) || 1));
          const drawn = ctx.trpgStore.decks.draw(deckName, { count, playerName: name || 'KP' });
          const formatted = `🃏 ${name || 'KP'} 抽取「${drawn.deckKey}」：${drawn.results.join(' / ')}`;
          const announced = (announce && !isHidden) ? await maybeBroadcastKpLine(key, formatted) : false;
          sendJson({ ok: true, ...drawn, formatted, hidden: isHidden, announced });
          return true;
        }
        if (!userId) {
          sendJson({ ok: false, error: '操作个人人物卡必须提供 userId' }, 400);
          return true;
        }
        if (action === 'get') {
          sendJson({ ok: true, sheet: ctx.trpgStore.getSheet(key, userId) });
          return true;
        }
        if (action === 'set') {
          const attrs = body?.attrs && typeof body.attrs === 'object' ? body.attrs : {};
          const updated = ctx.trpgStore.setAttrs(key, userId, attrs, { name });
          const groupCardUpdate = maybeSyncGroupCard(key, userId, name);
          sendJson({ ok: true, sheet: updated, ...(groupCardUpdate ? { groupCardUpdate } : {}) });
          return true;
        }
        if (action === 'adjust') {
          const attr = String(body?.attr || '').trim();
          const delta = String(body?.delta ?? '0').trim();
          const resAdj = ctx.trpgStore.adjustAttr(key, userId, attr, delta, { name });
          const groupCardUpdate = maybeSyncGroupCard(key, userId, name);
          const charLabel = resAdj.sheet?.customName || resAdj.sheet?.name || name || userId;
          const formatted = `📇 [KP 调整] ${charLabel} 的 ${resAdj.attr}：${resAdj.before} → ${resAdj.after}${resAdj.rollDetail ? ` (${resAdj.rollDetail})` : ''}`;
          let announced = false;
          if (announce) {
            announced = await maybeBroadcastKpLine(key, formatted);
          } else if (ctx.trpgStore?.logs?.isRecording?.(key)) {
            ctx.trpgStore.logs.recordLine(key, {
              sender: 'KP',
              userId: 'bot',
              text: formatted,
              isDice: true,
              isBot: true,
            });
          }
          sendJson({ ok: true, ...resAdj, formatted, announced, ...(groupCardUpdate ? { groupCardUpdate } : {}) });
          return true;
        }
        sendJson({ ok: false, error: `未知人物卡动作: ${action}` }, 400);
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
      return true;
    }

    return false;
  };
}
