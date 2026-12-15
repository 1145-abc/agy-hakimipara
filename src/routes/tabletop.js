/**
 * 短局群聊桌游状态机（海龟汤 & 谁是卧底）控制台管理路由 (src/routes/tabletop.js)
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  DEFAULT_TABLETOP_CONFIG,
  normalizeTabletopConfig,
} from '../tabletop-games.js';

export function createTabletopRoutes(ctx) {
  const getTabletopCfg = () => normalizeTabletopConfig(ctx.cfg?.socialV2?.tabletop ?? DEFAULT_TABLETOP_CONFIG);

  const requireAdmin = (req, sendJson) => {
    if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
      sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
      return false;
    }
    return true;
  };

  return async function handleTabletopRoutes(req, _res, url, { readBody, sendJson }) {
    if (!url.pathname.startsWith('/api/tabletop/')) {
      return false;
    }

    if (req.method === 'GET' && url.pathname === '/api/tabletop/config') {
      if (!requireAdmin(req, sendJson)) return true;
      sendJson({ ok: true, config: getTabletopCfg() });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/tabletop/config') {
      if (!requireAdmin(req, sendJson)) return true;
      const body = await readBody();
      const incoming = (body && typeof body.config === 'object' && body.config) ? body.config : body;
      const next = normalizeTabletopConfig(incoming, getTabletopCfg());
      const configFile = path.join(ctx.ROOT, 'config.json');
      const file = ctx.readConfigObject(configFile);
      file.socialV2 = file.socialV2 && typeof file.socialV2 === 'object' ? file.socialV2 : {};
      file.socialV2.tabletop = next;
      ctx.atomicWriteJson(configFile, file);
      ctx.cfg.socialV2 = ctx.cfg.socialV2 && typeof ctx.cfg.socialV2 === 'object' ? ctx.cfg.socialV2 : {};
      ctx.cfg.socialV2.tabletop = next;
      ctx.log?.(`控制台：已保存短局桌游配置 (enabled=${next.enabled}, idleMin=${next.idleTimeoutMinutes}, aiHost=${next.aiHost})`);
      sendJson({ ok: true, config: next });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/tabletop/status') {
      if (!requireAdmin(req, sendJson)) return true;
      const snap = ctx.trpgStore?.tabletop?.getStatusSnapshot?.() || {
        activeTables: [],
        bank: { soupCount: 0, builtinSoupCount: 0, pairCount: 0, builtinPairCount: 0, packCount: 0 },
        packs: [],
      };
      const etag = createHash('sha256').update(JSON.stringify(snap.bank)).digest('hex').slice(0, 12);
      sendJson({ ok: true, config: getTabletopCfg(), etag, ...snap });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/tabletop/tables/disband') {
      if (!requireAdmin(req, sendJson)) return true;
      if (!ctx.trpgStore?.tabletop) {
        sendJson({ ok: false, error: '桌游状态机尚未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const sessionKey = String(body?.sessionKey || '').trim();
      if (!sessionKey) {
        sendJson({ ok: false, error: 'sessionKey 不能为空' }, 400);
        return true;
      }
      const out = ctx.trpgStore.tabletop.disbandTable(sessionKey, {
        reason: 'admin_console',
        actorName: '控制台管理员',
      });
      sendJson({
        ok: true,
        disbanded: out.existed,
        publicReply: out.publicReply,
        status: ctx.trpgStore.tabletop.getStatusSnapshot(),
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/tabletop/packs') {
      if (!requireAdmin(req, sendJson)) return true;
      const packs = ctx.trpgStore?.tabletop?.listPacks?.() || [];
      sendJson({ ok: true, packs });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/tabletop/packs/upload') {
      if (!requireAdmin(req, sendJson)) return true;
      if (!ctx.trpgStore?.tabletop) {
        sendJson({ ok: false, error: '桌游题库管理器尚未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const fileName = String(body?.fileName || '').trim();
      const content = body?.content;
      if (!fileName || content === undefined || content === null || content === '') {
        sendJson({ ok: false, error: '请提供题包文件名 fileName（.json / .yaml / .yml）与题包内容 content' }, 400);
        return true;
      }
      try {
        const pack = ctx.trpgStore.tabletop.savePackFile({ fileName, content });
        const snap = ctx.trpgStore.tabletop.getStatusSnapshot();
        ctx.log?.(`控制台：已导入桌游题包 ${pack.fileName} (海龟汤=${pack.soupCount}, 谁是卧底=${pack.pairCount})`);
        sendJson({ ok: true, pack, ...snap });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/tabletop/packs/delete') {
      if (!requireAdmin(req, sendJson)) return true;
      if (!ctx.trpgStore?.tabletop) {
        sendJson({ ok: false, error: '桌游题库管理器尚未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const id = String(body?.id || body?.fileName || '').trim();
      if (!id) {
        sendJson({ ok: false, error: '请指定要删除的题包 id' }, 400);
        return true;
      }
      try {
        const deleted = ctx.trpgStore.tabletop.deletePackFile(id);
        const snap = ctx.trpgStore.tabletop.getStatusSnapshot();
        sendJson({ ok: true, deleted, ...snap });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400);
      }
      return true;
    }

    return false;
  };
}
