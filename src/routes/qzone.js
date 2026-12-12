/**
 * QQ 空间（Qzone）物理级分组热插拔管理与智能体代理路由 (src/routes/qzone.js)
 *
 * - POST /api/qzone/agent/action : 供按需物理暴露的单工具 `qq_qzone` 调用（强制校验物理总开关、会话身份与 `postQzone` 动作权限）
 * - GET  /api/qzone/status       : 控制台读取脱敏配置、凭据就绪状态与今日配额账本
 * - POST /api/qzone/config       : 保存配置并在物理总开关切换时自动触发 `RefreshMcpServers` 热插拔
 * - POST /api/qzone/test-cookie  : 一键检测 OneBot / 手动空间 Cookie 连通性与 `g_tk`
 * - POST /api/qzone/action       : 控制台手动测试读取动态、发说说、删说说或触发一次日常自主说说
 * - POST /api/qzone/clear-pause  : 解除风控熔断暂停
 */
import fs from 'node:fs';
import path from 'node:path';
import { refreshClientLsOnebotMcp } from '../client-ls-runner.js';
import { maskQzoneConfig, normalizeQzoneConfig } from '../qzone-client.js';

export function createQzoneRoutes(ctx) {
  return async function handleQzoneRoutes(req, _res, url, { readBody, sendJson }) {
    if (!url?.pathname?.startsWith('/api/qzone/')) {
      return false;
    }

    const qzoneClient = ctx?.qzoneClient;
    if (!qzoneClient) {
      sendJson({ ok: false, error: 'QQ 空间客户端尚未初始化' }, 503, { safeError: true });
      return true;
    }

    const liveCfg = typeof ctx.getCfg === 'function' ? ctx.getCfg() : (ctx.cfg || {});
    const qCfg = normalizeQzoneConfig(liveCfg?.qzone);

    // ── 1. 智能体 / MCP 代理接口 (/api/qzone/agent/action) ───────────────────
    if (req.method === 'POST' && url.pathname === '/api/qzone/agent/action') {
      if (!qCfg.enabled) {
        sendJson({ ok: false, error: '物理关闭拦截：QQ 空间功能总开关已在控制台关闭' }, 403, { safeError: true });
        return true;
      }

      const body = await readBody();
      const action = String(body?.action || 'status').trim().toLowerCase();
      const rawTok = req.headers['x-agent-token'] !== undefined
        ? String(req.headers['x-agent-token'] || '').trim()
        : (body?.token ? String(body.token).trim() : null);

      let callerKind = 'console';
      let sessionKey = '';
      let groupId = '';

      if (rawTok !== null) {
        if (typeof ctx.resolveAgentTokenIdentity !== 'function') {
          sendJson({ ok: false, error: '未授权：会话令牌解析不可用' }, 403, { safeError: true });
          return true;
        }
        const ident = ctx.resolveAgentTokenIdentity(rawTok);
        const allowedSession = Boolean(
          ident?.valid && (ident.kind === 'qq-owner' || ident.kind === 'qq-other' || ident.kind === 'bili-owner-dm'),
        );
        if (!allowedSession) {
          sendJson({ ok: false, error: '未授权：当前会话令牌无权访问 QQ 空间工具' }, 403, { safeError: true });
          return true;
        }
        callerKind = ident.kind;
        sessionKey = String(ident.key || '');
        const gm = /^(?:qq:)?group:(\d+)$/i.exec(sessionKey);
        if (gm) groupId = gm[1];
      } else if (req.headers['x-agent-call'] !== undefined) {
        const okDesktop = Boolean(typeof ctx.verifyDesktopOwnerCall === 'function' && ctx.verifyDesktopOwnerCall(req));
        if (!okDesktop) {
          sendJson({ ok: false, error: '未授权：桌面直连调用校验未通过' }, 403, { safeError: true });
          return true;
        }
        callerKind = 'desktop-owner';
      }

      const isOwnerCaller = (
        callerKind === 'qq-owner'
        || callerKind === 'bili-owner-dm'
        || callerKind === 'desktop-owner'
        || callerKind === 'console'
      );
      const actorRole = isOwnerCaller ? 'owner' : 'autonomous';

      if (ctx.botPermissions && typeof ctx.botPermissions.evaluate === 'function') {
        const isWriteAction = ['publish', 'like', 'comment', 'delete'].includes(action);
        if (isWriteAction || !isOwnerCaller) {
          const perm = ctx.botPermissions.evaluate({
            action: 'postQzone',
            actorRole,
            groupId,
            sessionKey,
          });
          if (!perm.allowed) {
            sendJson({ ok: false, error: perm.reason || '动作权限矩阵已禁止当前会话执行 QQ 空间操作' }, 403, { safeError: true });
            return true;
          }
        }
      } else if (!isOwnerCaller) {
        sendJson({ ok: false, error: '安全限制：非主人会话默认禁止操作 QQ 空间' }, 403, { safeError: true });
        return true;
      }

      const out = await qzoneClient.executeAction({
        ...body,
        action,
        actorRole,
        isAutonomous: !isOwnerCaller,
      });
      if (out?.ok && action === 'publish') {
        ctx.appendActivity?.(`QQ 空间发布说说：${String(out.content || '').slice(0, 40)}`);
      }
      sendJson(out, out?.ok ? 200 : (out?.statusCode || 400), { safeError: true });
      return true;
    }

    // ── 2. 以下管理端接口严禁智能体越权访问 ─────────────────────────────────
    if (req.headers['x-agent-call'] !== undefined || req.headers['x-agent-token']) {
      sendJson({ ok: false, error: 'QQ 空间管理接口仅控制台管理员可用' }, 403, { safeError: true });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/qzone/status') {
      const verify = url.searchParams.get('verify') === '1';
      const snap = await qzoneClient.getStatusSnapshot({ verifyCookie: verify });
      sendJson({ ok: true, ...snap });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/qzone/config') {
      const body = await readBody();
      const incoming = (body && typeof body.config === 'object' && body.config) ? body.config : body;
      const prev = normalizeQzoneConfig(liveCfg?.qzone);
      const next = normalizeQzoneConfig(incoming, prev);

      if (typeof ctx.readConfigObject === 'function' && typeof ctx.atomicWriteJson === 'function' && ctx.ROOT) {
        const configFile = path.join(ctx.ROOT, 'config.json');
        const fileObj = ((ctx.readConfigObject.length >= 1 && !fs.existsSync(configFile))
          ? {}
          : ctx.readConfigObject(configFile)) || {};
        fileObj.qzone = next;
        ctx.atomicWriteJson(configFile, fileObj);
      }
      if (liveCfg && typeof liveCfg === 'object') {
        liveCfg.qzone = next;
      }
      if (prev.cookieMode !== next.cookieMode || prev.manualCookie !== next.manualCookie) {
        qzoneClient.invalidateCookieCache();
      }
      ctx.syncQzoneAutoScheduler?.();

      let mcpRefresh = null;
      if (prev.enabled !== next.enabled) {
        ctx.appendActivity?.(
          next.enabled
            ? '控制台已开启 QQ 空间热插拔模块（已动态挂载单工具 qq_qzone）'
            : '控制台已物理关闭 QQ 空间模块（已卸载 qq_qzone，0 Schema 占用）',
        );
        mcpRefresh = await refreshClientLsOnebotMcp({
          fetchImpl: ctx.fetchImpl || fetch,
          log: ctx.log || (() => {}),
        }).catch(() => ({ ok: false }));
      }

      const snap = await qzoneClient.getStatusSnapshot({ verifyCookie: false });
      sendJson({
        ok: true,
        ...snap,
        config: maskQzoneConfig(next),
        mcpRefreshed: Boolean(mcpRefresh?.ok),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/qzone/test-cookie') {
      const creds = await qzoneClient.resolveCredentials({ forceRefresh: true });
      sendJson({
        ok: Boolean(creds?.ok),
        uin: creds?.uin || '',
        mode: creds?.mode || qCfg.cookieMode,
        source: creds?.source || '',
        hasPskey: Boolean(creds?.hasPskey),
        ...(creds?.ok ? {} : { error: creds?.error || '获取空间 Cookie 失败' }),
      }, creds?.ok ? 200 : 400, { safeError: true });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/qzone/clear-pause') {
      const out = qzoneClient.clearLedgerPause();
      sendJson(out);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/qzone/action') {
      const body = await readBody();
      const action = String(body?.action || '').trim().toLowerCase();
      if (action === 'auto_post_now') {
        if (typeof ctx.runAutonomousQzonePost !== 'function') {
          sendJson({ ok: false, error: '日常日程联动自主说说执行器未就绪' }, 400, { safeError: true });
          return true;
        }
        const out = await ctx.runAutonomousQzonePost({ force: true });
        sendJson(out, out?.ok ? 200 : 400, { safeError: true });
        return true;
      }
      const out = await qzoneClient.executeAction({
        ...body,
        action,
        actorRole: 'owner',
        isAutonomous: false,
      });
      if (out?.ok && action === 'publish') {
        ctx.appendActivity?.(`控制台手动发空间说说：${String(out.content || '').slice(0, 40)}`);
      }
      sendJson(out, out?.ok ? 200 : (out?.statusCode || 400), { safeError: true });
      return true;
    }

    return false;
  };
}
