/**
 * 人格集市（Soul Market · 兼容 SparkBubble/agy-soul-cards）、角色卡专属头像与生图「⭐本人」参考图同步路由
 * (src/routes/soul-market-routes.js)
 */
import fs from 'node:fs';
import path from 'node:path';
import { createSoulMarketManager } from '../soul-market.js';

const AVATAR_JSON_CHUNK_RAW_BYTES = 240 * 1024;

function sendBinaryOrJsonAvatar({ req, res, url, sendJson, id, buffer, mimeType }) {
  if (String(url.searchParams.get('format') || '').toLowerCase() === 'json') {
    const rawChunkParam = url.searchParams.get('chunk');
    const totalChunks = Math.max(1, Math.ceil(buffer.length / AVATAR_JSON_CHUNK_RAW_BYTES));
    if (rawChunkParam !== null && rawChunkParam !== '') {
      const idx = Number(rawChunkParam);
      if (!Number.isInteger(idx) || idx < 0 || idx >= totalChunks) {
        sendJson({ ok: false, error: `chunk 越界 (0..${totalChunks - 1})` }, 400);
        return;
      }
      const start = idx * AVATAR_JSON_CHUNK_RAW_BYTES;
      const slice = buffer.subarray(start, Math.min(buffer.length, start + AVATAR_JSON_CHUNK_RAW_BYTES));
      sendJson({
        ok: true,
        id,
        mimeType,
        chunkIndex: idx,
        totalChunks,
        data: slice.toString('base64'),
      });
      return;
    }
    if (totalChunks > 1) {
      sendJson({
        ok: true,
        id,
        mimeType,
        bytes: buffer.length,
        chunked: true,
        totalChunks,
      });
      return;
    }
    sendJson({
      ok: true,
      id,
      mimeType,
      bytes: buffer.length,
      chunked: false,
      dataUrl: `data:${mimeType};base64,${buffer.toString('base64')}`,
    });
    return;
  }

  if (res && typeof res.writeHead === 'function') {
    res.writeHead(200, {
      'content-type': mimeType,
      'content-length': buffer.length,
      'cache-control': 'private, max-age=120',
      'x-content-type-options': 'nosniff',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(buffer);
    return;
  }
  sendJson({
    ok: true,
    id,
    mimeType,
    bytes: buffer.length,
    dataUrl: `data:${mimeType};base64,${buffer.toString('base64')}`,
  });
}

export function createSoulMarketRoutes(ctx) {
  let manager = null;

  function getManager() {
    if (ctx.soulMarket) return ctx.soulMarket;
    if (!manager) {
      const stateDir = ctx.STATE_DIR || (ctx.ROLE_SNAPSHOTS_DIR ? path.dirname(ctx.ROLE_SNAPSHOTS_DIR) : path.join(ctx.ROOT, 'state'));
      const sampleFile = typeof ctx.roleFilePath === 'function' ? ctx.roleFilePath('__probe__') : path.join(ctx.ROOT, 'roles', '__probe__.md');
      const rolesDir = path.dirname(sampleFile);
      manager = createSoulMarketManager({
        stateDir,
        rolesDir,
        snapshotsDir: ctx.ROLE_SNAPSHOTS_DIR || path.join(stateDir, 'role-snapshots'),
        refImageStore: ctx.refImageStore || null,
        validateRoleName: ctx.validateRoleName,
        validateRoleContent: ctx.validateRoleContent,
        readRoleContent: ctx.readRoleContent,
        writeRoleContent: ctx.writeRoleContent,
        listRoles: () => {
          if (typeof ctx.listRoles === 'function') return ctx.listRoles();
          if (typeof ctx.roleSummaries === 'function') return ctx.roleSummaries().map((r) => r.name);
          return [];
        },
        atomicWriteJson: ctx.atomicWriteJson,
        ...(ctx.soulMarketFetchImpl ? { fetchImpl: ctx.soulMarketFetchImpl } : {}),
        log: ctx.log,
      });
    }
    return manager;
  }

  function rejectIfAgentCaller(req, sendJson) {
    if (req.headers?.['x-agent-token'] || req.headers?.['x-agent-call'] !== undefined) {
      sendJson({ ok: false, error: '该角色管理接口仅控制台管理员可用' }, 403);
      return true;
    }
    return false;
  }

  return async function handleSoulMarketRoutes(req, res, url, { readBody, sendJson }) {
    const pathname = url.pathname;
    if (
      !pathname.startsWith('/api/roles/soul-market/')
      && pathname !== '/api/roles/avatar'
      && pathname !== '/api/roles/sync-self-ref'
    ) {
      return false;
    }

    if (rejectIfAgentCaller(req, sendJson)) return true;

    // 1) 人格集市目录列表
    if (req.method === 'GET' && pathname === '/api/roles/soul-market/catalog') {
      try {
        const data = await getManager().listCatalog({
          lang: url.searchParams.get('lang') || 'zh-CN',
          category: url.searchParams.get('category') || 'all',
          query: url.searchParams.get('q') || '',
          sort: url.searchParams.get('sort') || 'recommended',
          forceRefresh: url.searchParams.get('refresh') === '1',
        });
        sendJson(data);
      } catch (err) {
        sendJson(
          { ok: false, code: err?.code || 'ERR_CATALOG', error: err?.message || String(err) },
          err?.statusCode || 502,
        );
      }
      return true;
    }

    // 2) 集市单卡详情预览（含多语言切换与头像 DataURL）
    if (req.method === 'GET' && pathname === '/api/roles/soul-market/preview') {
      const id = String(url.searchParams.get('id') || url.searchParams.get('key') || '').trim();
      const lang = String(url.searchParams.get('lang') || 'zh-CN').trim();
      if (!id) {
        sendJson({ ok: false, error: '缺少角色卡 id 参数' }, 400);
        return true;
      }
      try {
        const data = await getManager().previewCatalogCard({ idOrKey: id, lang });
        sendJson(data);
      } catch (err) {
        sendJson(
          { ok: false, code: err?.code || 'ERR_PREVIEW', error: err?.message || String(err) },
          err?.statusCode || 400,
        );
      }
      return true;
    }

    // 3) 粘贴外部 GitHub (.md / 角色目录) 链接预览
    if (req.method === 'POST' && pathname === '/api/roles/soul-market/import-url') {
      const body = await readBody();
      const rawUrl = String(body?.url || '').trim();
      const lang = String(body?.lang || 'zh-CN').trim();
      if (!rawUrl) {
        sendJson({ ok: false, error: '请填写 GitHub 角色卡链接' }, 400);
        return true;
      }
      try {
        const data = await getManager().previewGitHubUrl({ url: rawUrl, lang });
        sendJson(data);
      } catch (err) {
        sendJson(
          { ok: false, code: err?.code || 'ERR_IMPORT_URL', error: err?.message || String(err) },
          err?.statusCode || 400,
        );
      }
      return true;
    }

    // 4) 一键领养集市卡片或 GitHub 链接卡片（可选立即启用 + 同步头像至生图 ⭐本人参考图）
    if (req.method === 'POST' && pathname === '/api/roles/soul-market/adopt') {
      const body = await readBody();
      try {
        const adopted = await getManager().adoptCard({
          idOrKey: String(body?.id || body?.key || '').trim(),
          url: String(body?.url || '').trim(),
          lang: String(body?.lang || 'zh-CN').trim(),
          roleName: String(body?.roleName || '').trim(),
          strategy: String(body?.strategy || '').trim(),
          syncSelfRef: body?.syncSelfRef === true,
        });
        if (!adopted.ok) {
          sendJson(adopted, adopted.conflict ? 409 : 400);
          return true;
        }

        if (adopted.selfRefSync?.synced) {
          ctx.clearSelfRefShownSessions?.();
        }

        let appliedGlobal = false;
        let appliedSession = '';
        const sessionKey = String(body?.sessionKey || '').trim();
        if (sessionKey && typeof ctx.setSessionRoleOverride === 'function') {
          const ovRes = ctx.setSessionRoleOverride(sessionKey, adopted.role);
          appliedSession = ovRes?.key || sessionKey;
        } else if (body?.applyNow === true && typeof ctx.readRoleState === 'function' && typeof ctx.writeRoleState === 'function') {
          const rs = ctx.readRoleState();
          ctx.writeRoleState(adopted.role, rs.mode, rs.overrides);
          appliedGlobal = true;
        }

        const rawDoc = ctx.readRoleContent(adopted.role);
        const warnings = typeof ctx.roleWarnings === 'function' ? ctx.roleWarnings(rawDoc) : [];
        ctx.log?.(
          `控制台：从人格集市领养角色「${adopted.role}」(${adopted.cardId}@${adopted.lang})`
          + `${appliedGlobal ? ' [已设为当前人格]' : ''}`
          + `${adopted.selfRefSync?.synced ? ' [已同步头像至 ⭐本人参考图]' : ''}`,
        );
        sendJson({
          ...adopted,
          appliedGlobal,
          appliedSession,
          warnings,
        });
      } catch (err) {
        sendJson(
          { ok: false, code: err?.code || 'ERR_ADOPT', error: err?.message || String(err) },
          err?.statusCode || 400,
        );
      }
      return true;
    }

    // 5) 读取或上传绑定本地角色卡头像
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/roles/avatar') {
      let roleName = '';
      try {
        roleName = ctx.validateRoleName(url.searchParams.get('name') || url.searchParams.get('role'));
      } catch (err) {
        sendJson({ ok: false, error: err?.message || '角色名无效' }, 400);
        return true;
      }
      try {
        const av = getManager().readRoleAvatar(roleName);
        if (!av) {
          sendJson({ ok: false, error: `角色「${roleName}」尚未绑定头像` }, 404);
          return true;
        }
        sendBinaryOrJsonAvatar({
          req,
          res,
          url,
          sendJson,
          id: roleName,
          buffer: av.buffer,
          mimeType: av.mimeType,
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message || String(err) }, err?.statusCode || 404);
      }
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/roles/avatar') {
      const body = await readBody({ maxBytes: 4_500_000 });
      try {
        const out = getManager().uploadRoleAvatar({
          roleName: body?.name || body?.role,
          dataBase64: body?.dataBase64 || body?.data,
          fileName: String(body?.fileName || ''),
          avatarCredit: body?.avatarCredit,
          syncSelfRef: body?.syncSelfRef === true,
        });
        if (out.selfRefSync?.synced) {
          ctx.clearSelfRefShownSessions?.();
        }
        ctx.log?.(`控制台：更新角色「${out.role}」专属头像 (${out.avatarFile})${out.selfRefSync?.synced ? ' 并同步至 ⭐本人参考图' : ''}`);
        sendJson(out);
      } catch (err) {
        sendJson({ ok: false, code: err?.code || 'ERR_UPLOAD_AVATAR', error: err?.message || String(err) }, err?.statusCode || 400);
      }
      return true;
    }

    // 6) 一键将已安装角色卡的绑定头像同步为生图工作室「⭐本人」参考图
    if (req.method === 'POST' && pathname === '/api/roles/sync-self-ref') {
      const body = await readBody();
      try {
        const roleName = ctx.validateRoleName(body?.name || body?.role);
        if (!fs.existsSync(ctx.roleFilePath(roleName))) {
          sendJson({ ok: false, error: `人格「${roleName}」不存在` }, 404);
          return true;
        }
        const resSync = getManager().syncRoleAvatarToSelfRef({ roleName });
        ctx.clearSelfRefShownSessions?.();
        ctx.log?.(`控制台：已将角色「${roleName}」头像同步至生图工作室 ⭐本人参考图 (${resSync.entry?.id})`);
        sendJson({
          ok: true,
          role: roleName,
          reused: resSync.reused,
          entry: resSync.entry,
        });
      } catch (err) {
        sendJson(
          { ok: false, code: err?.code || 'ERR_SYNC_SELF_REF', error: err?.message || String(err) },
          err?.statusCode || 400,
        );
      }
      return true;
    }

    return false;
  };
}
