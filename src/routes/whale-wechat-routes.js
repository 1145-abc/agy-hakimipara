/**
 * 微信 4.x / Docker 外部桥接（Whale Webhook 协议兼容网关）控制台管理与托管启动器路由
 * (src/routes/whale-wechat-routes.js)
 */
import path from 'node:path';
import {
  generateWhaleInboundToken,
  normalizeWhaleWebhookConfig,
} from '../whale-wechat-adapter.js';

export function createWhaleWeChatRoutes(ctx) {
  return async function handleWhaleWeChatRoutes(req, _res, url, { readBody, sendJson }) {
    if (!url.pathname.startsWith('/api/wechat/whale/')) return false;

    if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
      sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
      return true;
    }

    const adapter = ctx.whaleWechatAdapter;
    if (!adapter) {
      sendJson({ ok: false, error: '微信 4.x 外部兼容网关尚未初始化' }, 503);
      return true;
    }

    const consolePort = Number(ctx.boundBridgePort) || Number(ctx.cfg?.consolePort) || 3120;

    if (req.method === 'GET' && url.pathname === '/api/wechat/whale/status') {
      const probeInstalls = ['1', 'true', 'yes'].includes(String(url.searchParams.get('probeInstalls') || '').toLowerCase());
      const includeLogs = ['1', 'true', 'yes'].includes(String(url.searchParams.get('logs') || '').toLowerCase());
      sendJson({
        ok: true,
        ...adapter.getStatus({ consolePort, probeInstalls }),
        ...(includeLogs && adapter.launcher ? { logs: adapter.launcher.getLogs(160) } : {}),
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/wechat/whale/launcher/detect') {
      const customPath = String(url.searchParams.get('path') || '').trim();
      const detected = adapter.launcher
        ? adapter.launcher.detect({ customPath })
        : { ok: false, preferred: null, candidates: [] };
      sendJson({
        ok: true,
        detected,
        ...adapter.getStatus({ consolePort, probeInstalls: false }),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/wechat/whale/launcher/action') {
      if (!adapter.launcher) {
        sendJson({ ok: false, error: '托管启动器未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const action = String(body?.action || '').trim().toLowerCase();
      if (!['start', 'stop', 'restart', 'clear_logs'].includes(action)) {
        sendJson({ ok: false, error: '不支持的托管启动器操作（支持 start / stop / restart / clear_logs）' }, 400);
        return true;
      }

      // 若网关尚未开启或携带了托管配置项，一键启动/重启时原子落盘并补齐令牌
      let generatedToken = '';
      if (action === 'start' || action === 'restart') {
        const cfg = ctx.cfg;
        const prevWechat = ctx.normalizeWechatConfig
          ? ctx.normalizeWechatConfig(cfg.wechat ?? {})
          : (cfg.wechat || {});
        const prevWhale = normalizeWhaleWebhookConfig(prevWechat.whaleWebhook);
        let needPersist = false;
        const patchWhale = { ...prevWhale };
        if (!patchWhale.enabled) {
          patchWhale.enabled = true;
          needPersist = true;
        }
        if (!patchWhale.inboundToken || patchWhale.inboundToken.length < 12) {
          generatedToken = generateWhaleInboundToken();
          patchWhale.inboundToken = generatedToken;
          needPersist = true;
        }
        const incomingManaged = (body?.managedLauncher && typeof body.managedLauncher === 'object')
          ? body.managedLauncher
          : null;
        if (incomingManaged || body?.installPath !== undefined) {
          patchWhale.managedLauncher = {
            ...(patchWhale.managedLauncher || {}),
            ...(incomingManaged || {}),
            ...(body?.installPath !== undefined ? { installPath: String(body.installPath || '').trim() } : {}),
          };
          needPersist = true;
        }
        const hasOwnerPatch = typeof body?.ownerWechatId === 'string';
        const nextOwnerWechatId = hasOwnerPatch
          ? body.ownerWechatId.trim()
          : String(prevWechat.ownerWechatId || '');
        if (hasOwnerPatch && nextOwnerWechatId !== String(prevWechat.ownerWechatId || '')) {
          needPersist = true;
        }
        if (needPersist) {
          const nextWhale = normalizeWhaleWebhookConfig(patchWhale, prevWhale);
          if (nextWhale.inboundToken) ctx.rememberProtectedCredential?.(nextWhale.inboundToken);
          const wechatPatch = {
            ...prevWechat,
            ...(hasOwnerPatch ? { ownerWechatId: nextOwnerWechatId } : {}),
            whaleWebhook: nextWhale,
          };
          const nextWechat = ctx.normalizeWechatConfig
            ? ctx.normalizeWechatConfig(wechatPatch, prevWechat)
            : wechatPatch;
          const configFile = path.join(ctx.ROOT, 'config.json');
          const disk = ctx.readConfigObject(configFile);
          disk.wechat = nextWechat;
          ctx.atomicWriteJson(configFile, disk);
          cfg.wechat = nextWechat;
          await adapter.syncDedicatedServer();
        }
      }

      let actionResult;
      if (action === 'start') {
        actionResult = await adapter.launcher.start({ manual: true, consolePort });
      } else if (action === 'stop') {
        actionResult = await adapter.launcher.stop('控制台手动停止');
      } else if (action === 'restart') {
        actionResult = await adapter.launcher.restart({ consolePort });
      } else {
        actionResult = adapter.launcher.clearLogs();
      }

      if (actionResult && actionResult.ok === false) {
        sendJson({
          ok: false,
          error: actionResult.error || '托管启动器执行失败',
          ...(generatedToken ? { generatedToken } : {}),
          actionResult,
          ...adapter.getStatus({ consolePort }),
          logs: adapter.launcher.getLogs(160),
        }, 400);
        return true;
      }

      ctx.log?.(`控制台：微信 4.x 外部桥托管启动器执行动作 ${action}`);
      sendJson({
        ok: true,
        action,
        ...(generatedToken ? { generatedToken } : {}),
        actionResult,
        ...adapter.getStatus({ consolePort }),
        logs: adapter.launcher.getLogs(160),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/wechat/whale/config') {
      const body = await readBody();
      const cfg = ctx.cfg;
      const prevWechat = ctx.normalizeWechatConfig
        ? ctx.normalizeWechatConfig(cfg.wechat ?? {})
        : (cfg.wechat || {});
      const prevWhale = normalizeWhaleWebhookConfig(prevWechat.whaleWebhook);

      const regenerate = body?.regenerateToken === true;
      const explicitTok = typeof body?.inboundToken === 'string' ? body.inboundToken.trim() : '';
      if (!regenerate && explicitTok && explicitTok.length < 12) {
        sendJson({ ok: false, error: '桥接鉴权令牌（inboundToken）长度至少需要 12 位字符' }, 400);
        return true;
      }

      const nextEnabled = body?.enabled !== undefined ? Boolean(body.enabled) : prevWhale.enabled;
      let finalToken = prevWhale.inboundToken;
      let generatedToken = '';

      if (regenerate) {
        finalToken = generateWhaleInboundToken();
        generatedToken = finalToken;
      } else if (explicitTok) {
        finalToken = explicitTok;
      } else if (nextEnabled && (!finalToken || finalToken.length < 12)) {
        finalToken = generateWhaleInboundToken();
        generatedToken = finalToken;
      }

      if (body?.dedicatedPort !== undefined && Number(body.dedicatedPort) > 0) {
        const dp = Number(body.dedicatedPort);
        if (!Number.isInteger(dp) || dp < 1024 || dp > 65535) {
          sendJson({ ok: false, error: '专属监听端口需为 0（共用主端口）或 1024~65535 之间的整数' }, 400);
          return true;
        }
        if (dp === consolePort) {
          sendJson({ ok: false, error: `专属监听端口不能与控制台主端口 (${consolePort}) 相同；如需共用主端口请填 0` }, 400);
          return true;
        }
      }

      const nextWhale = normalizeWhaleWebhookConfig({
        ...prevWhale,
        ...(body && typeof body === 'object' ? body : {}),
        enabled: nextEnabled,
        inboundToken: finalToken,
      }, prevWhale);

      if (nextWhale.inboundToken) {
        ctx.rememberProtectedCredential?.(nextWhale.inboundToken);
      }

      const hasOwnerWechatId = typeof body?.ownerWechatId === 'string';
      const wechatPatch = {
        ...prevWechat,
        ...(hasOwnerWechatId ? { ownerWechatId: body.ownerWechatId.trim() } : {}),
        whaleWebhook: nextWhale,
      };
      const nextWechat = ctx.normalizeWechatConfig
        ? ctx.normalizeWechatConfig(wechatPatch, prevWechat)
        : wechatPatch;

      const configFile = path.join(ctx.ROOT, 'config.json');
      const disk = ctx.readConfigObject(configFile);
      disk.wechat = nextWechat;
      ctx.atomicWriteJson(configFile, disk);
      cfg.wechat = nextWechat;

      await adapter.syncDedicatedServer();
      // 若托管启动器正在运行，令牌/端口/关闭网关变更时自动同步停止或热重启
      if (adapter.launcher?.getStatus?.()?.running) {
        if (!nextWhale.enabled) {
          await adapter.launcher.stop('网关已关闭').catch(() => {});
        } else if (
          prevWhale.inboundToken !== nextWhale.inboundToken
          || prevWhale.dedicatedPort !== nextWhale.dedicatedPort
          || prevWhale.groupRequireAt !== nextWhale.groupRequireAt
          || JSON.stringify(prevWhale.managedLauncher) !== JSON.stringify(nextWhale.managedLauncher)
        ) {
          await adapter.launcher.restart({ consolePort }).catch(() => {});
        }
      }

      ctx.log?.(
        `控制台：已更新微信 4.x / Docker Webhook 兼容网关配置 (enabled=${nextWhale.enabled}, groupRequireAt=${nextWhale.groupRequireAt}, bypassWhitelist=${nextWhale.bypassWhitelist}, dedicatedPort=${nextWhale.dedicatedPort || 'shared'})`,
      );

      sendJson({
        ok: true,
        ...(generatedToken ? { generatedToken } : {}),
        ...adapter.getStatus({ consolePort }),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/wechat/whale/refresh-contacts') {
      const refreshReq = adapter.requestContactsRefresh();
      ctx.log?.('控制台：已标记下发微信 4.x 联系人同步指令（将在下次心跳时触发）');
      sendJson({
        ok: true,
        refreshRequest: refreshReq,
        ...adapter.getStatus({ consolePort }),
      });
      return true;
    }

    return false;
  };
}
