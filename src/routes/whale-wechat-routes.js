/**
 * 微信 4.x / Docker 外部桥接（Whale Webhook 协议兼容网关）控制台管理路由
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
      sendJson({
        ok: true,
        ...adapter.getStatus({ consolePort }),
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

      const nextWechat = ctx.normalizeWechatConfig
        ? ctx.normalizeWechatConfig({ ...prevWechat, whaleWebhook: nextWhale }, prevWechat)
        : { ...prevWechat, whaleWebhook: nextWhale };

      const configFile = path.join(ctx.ROOT, 'config.json');
      const disk = ctx.readConfigObject(configFile);
      disk.wechat = nextWechat;
      ctx.atomicWriteJson(configFile, disk);
      cfg.wechat = nextWechat;

      await adapter.syncDedicatedServer();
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
