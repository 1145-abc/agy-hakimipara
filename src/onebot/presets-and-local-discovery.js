/**
 * OneBot v11 框架接入预设清单、在线连接探测与本机零配置扫描器
 * (src/onebot/presets-and-local-discovery.js)
 *
 * 从 src/onebot-client.js 无环拆出，通过依赖注入绑定 normalizeOneBotConfig 与 OneBotClient。
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';

export const ONEBOT_MODES = ['ws-reverse', 'ws', 'hybrid'];

/** 主流 OneBot v11 框架接入预设清单（供控制台向导与后端校验共用） */
export const ONEBOT_PRESETS = [
  {
    id: 'napcat-reverse',
    framework: 'NapCatQQ',
    badge: '最省心推荐',
    title: 'NapCatQQ · 反向 WebSocket',
    mode: 'ws-reverse',
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: '',
    reversePath: '/onebot/v11/ws',
    summary: '无需在 NapCat 开放端口，只需在 NapCat 网络配置中添加一条「Websocket客户端」指向本桥接地址即可自动连上。',
    steps: [
      '打开 NapCat WebUI（默认 6099 端口）→ 进入「网络配置」→ 点击「新建」→ 选择「Websocket客户端（反向WS）」。',
      'URL 填写下方显示的本机反向 WS 地址（默认 ws://127.0.0.1:3120/onebot/v11/ws）。',
      'Token 填写与下方一致的 Access Token（本机使用也可留空），勾选启用并保存，1~3 秒内即自动显示「已连接」。',
    ],
  },
  {
    id: 'napcat-forward',
    framework: 'NapCatQQ',
    badge: '双通道',
    title: 'NapCatQQ · 正向 WS + HTTP',
    mode: 'hybrid',
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: 'http://127.0.0.1:3000',
    reversePath: '/onebot/v11/ws',
    summary: '桥接主动连接 NapCat 的 WebSocket 服务端（3001）与 HTTP 服务端（3000），支持一键读取 onebot11_<QQ>.json。',
    steps: [
      '打开 NapCat WebUI →「网络配置」，启用「Websocket服务器」（端口 3001）与可选「HTTP服务器」（端口 3000）。',
      '点击下方「📂 一键导入本机已有机器人配置」自动读取 config/onebot11_<QQ>.json 中的端口与 Token（或手动粘贴）。',
      '点击下方「保存并立即重连」，立即验证并连入。',
    ],
  },
  {
    id: 'llonebot-reverse',
    framework: 'LLOneBot',
    badge: '零端口配置',
    title: 'LLOneBot / LuckyLilliaBot · 反向 WS',
    mode: 'ws-reverse',
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: '',
    reversePath: '/onebot/v11/ws',
    summary: '在 QQ 设置 → LLOneBot 面板里填入反向 WebSocket 地址即可连接。',
    steps: [
      '打开 QQ 设置 →「LLOneBot / LuckyLilliaBot」，启用 OneBot 11 协议与反向 WebSocket。',
      '在「反向 WebSocket 服务地址」中添加 ws://127.0.0.1:3120/onebot/v11/ws。',
      '核对 Token 一致（也可点下方一键导入 LiteLoaderQQNT 配置自动同步 Token）后点击保存。',
    ],
  },
  {
    id: 'llonebot-forward',
    framework: 'LLOneBot',
    badge: '正向连接',
    title: 'LLOneBot · 正向 WS + HTTP',
    mode: 'hybrid',
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: 'http://127.0.0.1:3000',
    reversePath: '/onebot/v11/ws',
    summary: '连接 LLOneBot / LuckyLilliaBot 的正向 WebSocket（默认 3001）与 HTTP 服务（默认 3000），支持自动扫描 LiteLoaderQQNT 配置。',
    steps: [
      '在 LLOneBot 设置页开启「正向 WebSocket 服务」（端口 3001）和可选「HTTP 服务」（端口 3000）。',
      '点击下方「📂 一键导入本机已有机器人配置」自动从 Documents/LiteLoaderQQNT/data 读取端口与 Token，点击「保存并立即重连」。',
    ],
  },
  {
    id: 'lagrange-reverse',
    framework: 'Lagrange.OneBot',
    badge: '跨平台轻量',
    title: 'Lagrange.OneBot · 反向 WS',
    mode: 'ws-reverse',
    wsUrl: 'ws://127.0.0.1:8081',
    httpUrl: '',
    reversePath: '/onebot/v11/ws',
    summary: '在 Lagrange 的 appsettings.json 中配置 ReverseWebSocket 指向本桥接。',
    steps: [
      '编辑 Lagrange.OneBot 的 appsettings.json，在 Implementations 中添加 Type 为 "ReverseWebSocket" 的项。',
      'Host 设为 "127.0.0.1"，Port 设为 3120，Suffix 设为 "/onebot/v11/ws"，AccessToken 与下方保持一致。',
      '启动 Lagrange.OneBot 扫码登录后即自动建立连接。',
    ],
  },
  {
    id: 'lagrange-forward',
    framework: 'Lagrange.OneBot',
    badge: '单端口正向',
    title: 'Lagrange.OneBot · 正向 WS',
    mode: 'ws',
    wsUrl: 'ws://127.0.0.1:8081',
    httpUrl: '',
    reversePath: '/onebot/v11/ws',
    summary: '连接 Lagrange 的 ForwardWebSocket（默认 8081，若同时启用了 Http 也会自动识别双通道），支持一键导入 appsettings.json。',
    steps: [
      '在 Lagrange.OneBot 的 appsettings.json 中配置 Type: "ForwardWebSocket"，Port: 8081。',
      '点击下方「📂 一键导入本机已有机器人配置」选择 Lagrange 目录或 appsettings.json，点击「保存并立即重连」。',
    ],
  },
  {
    id: 'openqq-reverse',
    framework: 'OpenQQ',
    badge: '原生轻量',
    title: 'OpenQQ · 反向 WebSocket',
    mode: 'ws-reverse',
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: '',
    reversePath: '/onebot/v11/ws',
    summary: '接入 feijx3/OpenQQ（C++ 原生启动器 OneBot v11 桥接），在 OpenQQ WebUI (17860) 或 openqq.json 添加反向 WS 即可连入。',
    steps: [
      '在 OpenQQ 目录运行 npm run webui（默认 http://127.0.0.1:17860）或编辑 config/openqq.json。',
      '在「反向 WebSocket (reverseWs)」新增一项：url 填 ws://127.0.0.1:3120/onebot/v11/ws（注意 URL 不要带 ? 参数，令牌单独填在 token 字段）。',
      '运行 OpenQQ 的 npm start 登录 QQ，出现「QQ 会话就绪」后 1~3 秒自动连入本面板。',
    ],
  },
  {
    id: 'openqq-forward',
    framework: 'OpenQQ',
    badge: '直连 3001',
    title: 'OpenQQ · 正向 WebSocket',
    mode: 'ws',
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: 'http://127.0.0.1:5700',
    reversePath: '/onebot/v11/ws',
    summary: '主动连接 OpenQQ 默认开启的正向 WebSocket（3001 端口，可选 HTTP 5700）；支持一键从 config/openqq.json 读取令牌。',
    steps: [
      '确认 OpenQQ 已启动且正向 WebSocket 已启用（默认 127.0.0.1:3001；若额外开启了 HTTP 服务可切为「正向 WS + HTTP」使用 5700 端口）。',
      '点击下方「📂 从本机配置文件导入」选择 OpenQQ 目录或 config/openqq.json 自动填入 16+ 位 accessToken（也可手动粘贴）。',
      '点击「测试连接状态」验证通过后，点击「保存并立即重连」。',
    ],
  },
  {
    id: 'snowluma-forward',
    framework: 'SnowLuma',
    badge: '兼容原配置',
    title: 'SnowLuma · 正向 WS + HTTP',
    mode: 'hybrid',
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: 'http://127.0.0.1:3000',
    reversePath: '/onebot/v11/ws',
    summary: '通过标准 OneBot v11 协议连接本机已运行的 SnowLuma（WS 3001 + HTTP 3000），支持一键导入 config/onebot_*.json 令牌。',
    steps: [
      '先自行启动本机已安装的 SnowLuma 并登录 QQ，确认正向 WebSocket（3001）与 HTTP API（3000）处于开启状态。',
      '点击下方「📂 从本机配置文件导入」填入 SnowLuma 目录（或自动扫描），自动提取 config/onebot_<QQ号>.json 中的令牌。',
      '点击「测试连接状态」确认在线后，点击「保存并立即重连」。',
    ],
  },
  {
    id: 'wechat-4x-local',
    framework: '微信 3.9',
    badge: '仅支持 3.9 · 免Python',
    title: '微信 3.9 · 原生无障碍桥',
    mode: 'ws-reverse',
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: '',
    reversePath: '/onebot/v11/ws',
    summary: '仅支持 Windows PC 微信 3.9.x 与 macOS 微信（基于内置 Node + 系统原生无障碍接口，免装 Python，强烈建议用小号测试）。注意：微信 4.X 所有接入功能均需注入/修改进程内存，违反腾讯用户协议并存在封号与合规风险，本插件不予支持。',
    steps: [
      '确认本机安装并登录 PC 版微信 3.9.x（WeChat.exe）或 macOS 微信；macOS 首次使用需在「系统设置 → 隐私与安全性 → 辅助功能」勾选当前宿主程序权限。',
      '声明：微信 4.X（4.1/4.2）锁死了标准 UIA 网关，4.X 所有接入功能需注入内存，违反腾讯用户协议，本插件出于合规与账号安全底线不支持 4.X 内存注入/修改。',
      '在下方「协议端后台静默托管」点击「💬 一键填入微信 3.9 本地桥」，保存顶部「反向 WebSocket」连接后点击「▶ 后台无窗启动」即可使用。',
    ],
  },
  {
    id: 'custom',
    framework: '通用 OneBot v11',
    badge: '自定义',
    title: '其他标准 OneBot v11 实现',
    mode: 'ws',
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: 'http://127.0.0.1:3000',
    reversePath: '/onebot/v11/ws',
    summary: '兼容 OpenShamrock、go-cqhttp 或任意遵循 OneBot v11 标准的正向/反向 WebSocket 与 HTTP 网关。',
    steps: [
      '根据你的机器人框架选择「反向 WebSocket」「正向 WebSocket」或「正向 WS + HTTP」模式。',
      '填写对应的端点地址与 Access Token，使用「测试连接」确认协议握手正常后保存。',
    ],
  },
];

export function createOneBotDiscoveryTools({ normalizeOneBotConfig, OneBotClient }) {
  /**
   * 在线测试任意候选 OneBot 配置（供控制台「测试连接」按钮使用，不影响当前运行实例）
   */
  async function probeOneBotConnection(candidate = {}, currentBot = null) {
    const norm = normalizeOneBotConfig(candidate);
    const startedAt = Date.now();

    // 若测试的是当前正在监听的反向 WS 模式，直接通过已连入的反向连接探测
    if (norm.mode === 'ws-reverse') {
      if (!currentBot || currentBot.mode !== 'ws-reverse' || !currentBot.isConnected) {
        return {
          ok: false,
          mode: 'ws-reverse',
          latencyMs: Date.now() - startedAt,
          hint: `当前反向 WebSocket 监听就绪（路径 ${norm.reversePath}），尚未检测到机器人连入。请先在机器人框架（NapCat / LLOneBot / Lagrange）中填写反向 WS 地址并启用。`,
        };
      }
      try {
        const login = await currentBot.getLoginInfo({ timeoutMs: 5000 });
        let version = null;
        let status = null;
        try { version = await currentBot.getVersionInfo({ timeoutMs: 4000 }); } catch {}
        try { status = await currentBot.getStatus({ timeoutMs: 4000 }); } catch {}
        return {
          ok: true,
          mode: 'ws-reverse',
          latencyMs: Date.now() - startedAt,
          self: login,
          version,
          status,
        };
      } catch (err) {
        return {
          ok: false,
          mode: 'ws-reverse',
          latencyMs: Date.now() - startedAt,
          error: err?.message ?? String(err),
        };
      }
    }

    // 临时拨号测试正向 WS 和可选 HTTP
    const temp = new OneBotClient({
      ...norm,
      reconnect: false,
      requestTimeoutMs: 6000,
    });
    temp.on('error', () => {});
    try {
      await temp.connect();
      const login = await temp.getLoginInfo({ timeoutMs: 5000 });
      let version = null;
      let status = null;
      try { version = await temp.getVersionInfo({ timeoutMs: 4000 }); } catch {}
      try { status = await temp.getStatus({ timeoutMs: 4000 }); } catch {}

      let httpReachable = null;
      if (norm.mode === 'hybrid' && norm.httpUrl) {
        try {
          const httpRes = await temp.requestViaHttp('get_login_info', {}, { timeoutMs: 4000 });
          httpReachable = httpRes?.status === 'ok' && httpRes?.retcode === 0;
        } catch (httpErr) {
          httpReachable = false;
          return {
            ok: true,
            partialWarning: `正向 WebSocket 连接成功，但附加的 HTTP API (${norm.httpUrl}) 测试失败：${httpErr?.message ?? httpErr}。可直接切换为「正向 WebSocket（单端口）」模式或修正 HTTP 端口。`,
            mode: norm.mode,
            latencyMs: Date.now() - startedAt,
            self: login,
            version,
            status,
            httpReachable,
          };
        }
      }

      return {
        ok: true,
        mode: norm.mode,
        latencyMs: Date.now() - startedAt,
        self: login,
        version,
        status,
        httpReachable,
      };
    } catch (err) {
      return {
        ok: false,
        mode: norm.mode,
        latencyMs: Date.now() - startedAt,
        error: err?.message ?? String(err),
      };
    } finally {
      temp.close(1000, 'probe-done');
    }
  }

  /**
   * 只读解析本机已安装的 OneBot 框架配置文件（支持 OpenQQ / SnowLuma / LLOneBot / Lagrange）。
   * 仅在操作者于控制台主动点击「从本机配置文件导入」时运行，不修改外部文件，也不将任何路径写入代码库。
   */
  function extractPathFromWsUrl(rawUrl, fallback = '/onebot/v11/ws') {
    try {
      const u = new URL(String(rawUrl));
      const p = (u.pathname || '').replace(/\/+$/, '');
      return p || fallback;
    } catch {
      return fallback;
    }
  }

  function parseOneBotConfigFileEntry(file, preferredPreset = '') {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    const baseName = path.basename(file).toLowerCase();
    const wantReverse = /reverse$/i.test(String(preferredPreset || ''));
    const wantForward = /forward$/i.test(String(preferredPreset || ''));
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(file).mtimeMs || 0; } catch {}

    // 1) OpenQQ: config/openqq.json
    if (baseName === 'openqq.json' || (parsed.version === 1 && parsed.ws && typeof parsed.qqRoot === 'string')) {
      const wsHost = (!parsed.ws?.host || parsed.ws.host === '0.0.0.0') ? '127.0.0.1' : parsed.ws.host;
      const wsPort = Number(parsed.ws?.port) || 3001;
      const httpEnabled = Boolean(parsed.http?.enabled);
      const httpHost = (!parsed.http?.host || parsed.http.host === '0.0.0.0') ? '127.0.0.1' : parsed.http.host;
      const httpPort = Number(parsed.http?.port) || 5700;
      const wsEnabled = parsed.ws?.enabled !== false;
      const revList = Array.isArray(parsed.reverseWs) ? parsed.reverseWs : [];
      const revItem = revList.find((x) => x?.enabled !== false) || revList[0] || null;
      const topTok = String(parsed.accessToken ?? '').trim();

      if ((wantReverse && !wantForward) || (!wsEnabled && revItem)) {
        return {
          ok: true,
          framework: 'OpenQQ',
          preset: 'openqq-reverse',
          mode: 'ws-reverse',
          wsUrl: `ws://${wsHost}:${wsPort}`,
          httpUrl: httpEnabled ? `http://${httpHost}:${httpPort}` : '',
          reversePath: revItem?.url ? extractPathFromWsUrl(revItem.url, '/onebot/v11/ws') : '/onebot/v11/ws',
          accessToken: String(revItem?.token ?? topTok).trim(),
          httpAccessToken: '',
          fileName: path.basename(file),
          mtimeMs,
        };
      }

      return {
        ok: true,
        framework: 'OpenQQ',
        preset: wsEnabled ? 'openqq-forward' : 'openqq-reverse',
        mode: wsEnabled ? (httpEnabled ? 'hybrid' : 'ws') : 'ws-reverse',
        wsUrl: `ws://${wsHost}:${wsPort}`,
        httpUrl: httpEnabled ? `http://${httpHost}:${httpPort}` : '',
        accessToken: topTok,
        httpAccessToken: '',
        fileName: path.basename(file),
        mtimeMs,
      };
    }

    // 2) Lagrange.OneBot: appsettings.json (`Implementations: [ForwardWebSocket, Http, ReverseWebSocket]`)
    if (Array.isArray(parsed.Implementations)) {
      const fwd = parsed.Implementations.find((x) => x?.Type === 'ForwardWebSocket');
      const httpImpl = parsed.Implementations.find((x) => x?.Type === 'Http');
      const rev = parsed.Implementations.find((x) => x?.Type === 'ReverseWebSocket');

      if ((wantReverse && rev) || (!fwd && rev)) {
        const suffix = String(rev.Suffix || '').trim();
        return {
          ok: true,
          framework: 'Lagrange.OneBot',
          preset: 'lagrange-reverse',
          mode: 'ws-reverse',
          wsUrl: 'ws://127.0.0.1:8081',
          httpUrl: '',
          reversePath: suffix && suffix !== '/' ? suffix : '/onebot/v11/ws',
          accessToken: String(rev.AccessToken ?? '').trim(),
          httpAccessToken: '',
          fileName: path.basename(file),
          mtimeMs,
        };
      }

      if (fwd || httpImpl) {
        const wsHost = (!fwd?.Host || fwd.Host === '0.0.0.0' || fwd.Host === '*') ? '127.0.0.1' : fwd.Host;
        const wsPort = Number(fwd?.Port) || 8081;
        const wsSuffix = String(fwd?.Suffix || '').trim();
        const wsTok = String(fwd?.AccessToken ?? '').trim();

        const httpHost = (!httpImpl?.Host || httpImpl.Host === '0.0.0.0' || httpImpl.Host === '*') ? '127.0.0.1' : httpImpl.Host;
        const httpPort = Number(httpImpl?.Port) || 8080;
        const httpSuffix = String(httpImpl?.Suffix || '').trim();
        const httpTok = String(httpImpl?.AccessToken ?? '').trim();

        return {
          ok: true,
          framework: 'Lagrange.OneBot',
          preset: 'lagrange-forward',
          mode: fwd && httpImpl ? 'hybrid' : 'ws',
          wsUrl: fwd ? `ws://${wsHost}:${wsPort}${wsSuffix && wsSuffix !== '/' ? wsSuffix : ''}` : 'ws://127.0.0.1:8081',
          httpUrl: httpImpl ? `http://${httpHost}:${httpPort}${httpSuffix && httpSuffix !== '/' ? httpSuffix : ''}` : '',
          accessToken: wsTok || httpTok,
          httpAccessToken: (httpImpl && httpTok && httpTok !== wsTok) ? httpTok : '',
          fileName: path.basename(file),
          mtimeMs,
        };
      }
    }

    // 3) LLOneBot / LuckyLilliaBot: LiteLoaderQQNT `config_<QQ>.json` (`ob11` schema)
    if (parsed.ob11 && typeof parsed.ob11 === 'object') {
      const ob11 = parsed.ob11;
      const tok = String(ob11.token ?? parsed.token ?? '').trim();
      const wsEnabled = ob11.enableWs !== false;
      const httpEnabled = Boolean(ob11.enableHttp);
      const revEnabled = Boolean(ob11.enableWsReverse || ob11.reverseWs?.enable);
      const revUrls = Array.isArray(ob11.wsReverseUrls)
        ? ob11.wsReverseUrls
        : (Array.isArray(ob11.reverseWs?.urls) ? ob11.reverseWs.urls : []);
      const wsPort = Number(ob11.wsPort) || 3001;
      const httpPort = Number(ob11.httpPort) || 3000;

      if ((wantReverse && revEnabled) || (!wsEnabled && revEnabled)) {
        return {
          ok: true,
          framework: 'LLOneBot',
          preset: 'llonebot-reverse',
          mode: 'ws-reverse',
          wsUrl: `ws://127.0.0.1:${wsPort}`,
          httpUrl: httpEnabled ? `http://127.0.0.1:${httpPort}` : '',
          reversePath: revUrls[0] ? extractPathFromWsUrl(revUrls[0], '/onebot/v11/ws') : '/onebot/v11/ws',
          accessToken: tok,
          httpAccessToken: '',
          fileName: path.basename(file),
          mtimeMs,
        };
      }

      return {
        ok: true,
        framework: 'LLOneBot',
        preset: 'llonebot-forward',
        mode: httpEnabled ? 'hybrid' : 'ws',
        wsUrl: `ws://127.0.0.1:${wsPort}`,
        httpUrl: httpEnabled ? `http://127.0.0.1:${httpPort}` : '',
        accessToken: tok,
        httpAccessToken: '',
        fileName: path.basename(file),
        mtimeMs,
      };
    }

    // 4) NapCatQQ v4 (`network.{websocketServers, websocketClients, httpServers}`) & SnowLuma v2 (`networks.{wsServers, wsClients, httpServers}`)
    const netObj = (parsed.network && typeof parsed.network === 'object')
      ? parsed.network
      : ((parsed.networks && typeof parsed.networks === 'object') ? parsed.networks : null);

    if (netObj) {
      const isNapCatSchema = Boolean(parsed.network) || Array.isArray(netObj.websocketServers) || Array.isArray(netObj.websocketClients) || /^onebot11_/i.test(baseName) || /napcat/i.test(file);
      const isSnowDir = !isNapCatSchema || /snowluma/i.test(file);

      const wsServers = Array.isArray(netObj.websocketServers)
        ? netObj.websocketServers
        : (Array.isArray(netObj.wsServers) ? netObj.wsServers : []);
      const httpServers = Array.isArray(netObj.httpServers) ? netObj.httpServers : [];
      const wsClients = Array.isArray(netObj.websocketClients)
        ? netObj.websocketClients
        : (Array.isArray(netObj.wsClients) ? netObj.wsClients : []);

      const enabledWsSrv = wsServers.find((x) => x?.enable !== false && x?.enabled !== false) || null;
      const enabledHttpSrv = httpServers.find((x) => x?.enable !== false && x?.enabled !== false) || null;
      const enabledWsClient = wsClients.find((x) => x?.enable !== false && x?.enabled !== false) || null;

      // 若用户选了反向预设，或该配置仅开启了反向客户端（NapCat 默认常见配置）
      if ((wantReverse && enabledWsClient) || (!enabledWsSrv && !(enabledHttpSrv?.enableWebsocket || enabledHttpSrv?.enableWebSocket) && enabledWsClient)) {
        const revTok = String(enabledWsClient.token ?? enabledWsClient.accessToken ?? '').trim();
        return {
          ok: true,
          framework: isNapCatSchema && !/snowluma/i.test(file) ? 'NapCatQQ' : 'SnowLuma',
          preset: 'napcat-reverse',
          mode: 'ws-reverse',
          wsUrl: 'ws://127.0.0.1:3001',
          httpUrl: '',
          reversePath: enabledWsClient.url ? extractPathFromWsUrl(enabledWsClient.url, '/onebot/v11/ws') : '/onebot/v11/ws',
          accessToken: revTok,
          httpAccessToken: '',
          fileName: path.basename(file),
          mtimeMs,
        };
      }

      const wsSrv = enabledWsSrv || (enabledHttpSrv && (enabledHttpSrv.enableWebsocket || enabledHttpSrv.enableWebSocket) ? enabledHttpSrv : wsServers[0]) || null;
      const httpSrv = enabledHttpSrv || (wsServers.length === 0 ? httpServers[0] : null);

      if (wsSrv || httpSrv) {
        const wsHost = (!wsSrv?.host || wsSrv.host === '0.0.0.0') ? '127.0.0.1' : wsSrv.host;
        const wsPort = Number(wsSrv?.port) || 3001;
        const wsPath = wsSrv?.path && wsSrv.path !== '/' ? String(wsSrv.path) : '';
        const wsTok = String(wsSrv?.accessToken ?? wsSrv?.token ?? '').trim();

        const httpHost = (!httpSrv?.host || httpSrv.host === '0.0.0.0') ? '127.0.0.1' : httpSrv.host;
        const httpPort = Number(httpSrv?.port) || 3000;
        const httpPath = httpSrv?.path && httpSrv.path !== '/' ? String(httpSrv.path) : '';
        const httpTok = String(httpSrv?.accessToken ?? httpSrv?.token ?? '').trim();

        const fwName = (isNapCatSchema && !/snowluma/i.test(file)) ? 'NapCatQQ' : (isSnowDir ? 'SnowLuma' : 'SnowLuma / NapCat');
        const presetName = fwName === 'NapCatQQ' ? 'napcat-forward' : 'snowluma-forward';
        return {
          ok: true,
          framework: fwName,
          preset: presetName,
          mode: wsSrv && httpSrv ? 'hybrid' : 'ws',
          wsUrl: wsSrv ? `ws://${wsHost}:${wsPort}${wsPath}` : 'ws://127.0.0.1:3001',
          httpUrl: httpSrv ? `http://${httpHost}:${httpPort}${httpPath}` : '',
          accessToken: wsTok || httpTok,
          httpAccessToken: (httpSrv && httpTok && httpTok !== wsTok) ? httpTok : '',
          fileName: path.basename(file),
          mtimeMs,
        };
      }

      // 检测到 NapCat / SnowLuma v4 network 结构但尚未添加任何可用网络节点：禁止穿透到 flat 兜底误判成 SnowLuma。
      const fwUnconf = (isNapCatSchema && !/snowluma/i.test(file)) ? 'NapCatQQ' : 'SnowLuma / OneBot';
      return {
        ok: false,
        unconfigured: true,
        framework: fwUnconf,
        fileName: path.basename(file),
        mtimeMs,
        error: `已检测到 ${fwUnconf} 配置文件（${path.basename(file)}），但其中尚未启用任何 OneBot 网络服务。请先在机器人 WebUI 的「网络配置」里新建正向 WebSocket 服务器或反向 WebSocket 客户端后再点导入。`,
      };
    }

    // 5) Flat SnowLuma / LLOneBot / OneBot onebot_*.json schema
    const obNode = parsed.onebot && typeof parsed.onebot === 'object' ? parsed.onebot : parsed;
    const tok = String(
      obNode.access_token ?? obNode.accessToken ?? obNode.token ?? parsed.token ?? ''
    ).trim();
    const httpTok = String(obNode.http_access_token ?? obNode.httpAccessToken ?? '').trim();
    const wsPort = Number(
      obNode.ws_port ?? obNode.wsPort ?? obNode.websocket_port ?? obNode?.ws?.port ?? 3001
    ) || 3001;
    const httpPort = Number(
      obNode.http_port ?? obNode.httpPort ?? obNode?.http?.port ?? 3000
    ) || 3000;
    const wsUrlExplicit = typeof obNode.ws_url === 'string' ? obNode.ws_url : (typeof obNode.wsUrl === 'string' ? obNode.wsUrl : '');
    const httpUrlExplicit = typeof obNode.http_url === 'string' ? obNode.http_url : (typeof obNode.httpUrl === 'string' ? obNode.httpUrl : '');
    if (baseName.startsWith('onebot') || tok || obNode.ws_port || obNode.http_port) {
      return {
        ok: true,
        framework: 'SnowLuma / OneBot',
        preset: 'snowluma-forward',
        mode: 'hybrid',
        wsUrl: wsUrlExplicit || `ws://127.0.0.1:${wsPort}`,
        httpUrl: httpUrlExplicit || `http://127.0.0.1:${httpPort}`,
        accessToken: tok,
        httpAccessToken: httpTok && httpTok !== tok ? httpTok : '',
        fileName: path.basename(file),
        mtimeMs,
      };
    }
    return null;
  }

  function collectCandidateConfigFiles(customPath = '') {
    const candidates = [];
    const seen = new Set();
    const trimmed = String(customPath ?? '').trim().replace(/^["']|["']$/g, '');

    const pushIfFile = (p) => {
      try {
        const abs = path.resolve(p);
        const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
        if (seen.has(key)) return;
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          seen.add(key);
          candidates.push(abs);
        }
      } catch {}
    };

    const scanJsonPattern = (dir, re) => {
      try {
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return;
        const files = fs.readdirSync(dir)
          .filter((f) => re.test(f))
          .map((f) => path.join(dir, f))
          .sort((a, b) => (fs.statSync(b).mtimeMs || 0) - (fs.statSync(a).mtimeMs || 0));
        for (const f of files) pushIfFile(f);
      } catch {}
    };

    const scanDirForConfigs = (dir) => {
      try {
        const abs = path.resolve(dir);
        if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return;
        scanJsonPattern(path.join(abs, 'config'), /^(?:onebot|config_).*\.json$/i);
        scanJsonPattern(path.join(abs, 'napcat', 'config'), /^onebot.*\.json$/i);
        scanJsonPattern(path.join(abs, 'data'), /^config_.*\.json$/i);
        pushIfFile(path.join(abs, 'config', 'openqq.json'));
        pushIfFile(path.join(abs, 'openqq.json'));
        pushIfFile(path.join(abs, 'appsettings.json'));
        scanJsonPattern(abs, /^(?:onebot|config_).*\.json$/i);
      } catch {}
    };

    if (trimmed) {
      pushIfFile(trimmed);
      scanDirForConfigs(trimmed);
      return candidates;
    }

    const home = os.homedir();
    const botDirRe = /^(?:snowluma|napcat|openqq|llonebot|luckylilliabot|lagrange)(?:[-_.\s].*)?$/i;
    const liteLoaderRoots = [
      process.env.LITELOADERQQNT_PROFILE ? path.resolve(process.env.LITELOADERQQNT_PROFILE) : '',
      path.join(home, 'Documents', 'LiteLoaderQQNT'),
    ].filter(Boolean);
    const commonRoots = [
      ...liteLoaderRoots.flatMap((ll) => [
        path.join(ll, 'data', 'LLOneBot'),
        path.join(ll, 'data', 'LuckyLilliaBot'),
        path.join(ll, 'plugins', 'NapCat'),
      ]),
      path.join(home, 'NapCat'),
      path.join(home, 'Desktop', 'NapCat'),
      path.join(home, 'SnowLuma'),
      path.join(home, 'Desktop', 'SnowLuma'),
      path.join(home, 'OpenQQ'),
      path.join(home, 'Desktop', 'OpenQQ'),
      path.join(home, 'Downloads', 'OpenQQ'),
      path.join(home, 'Lagrange'),
      path.join(home, 'Desktop', 'Lagrange'),
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'SnowLuma') : '',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'SnowLuma') : '',
      process.env.APPDATA ? path.join(process.env.APPDATA, 'SnowLuma') : '',
    ].filter(Boolean);

    if (process.platform === 'win32') {
      for (const drive of ['C:', 'D:', 'E:', 'F:']) {
        commonRoots.push(
          `${drive}\\NapCat`,
          `${drive}\\Programs\\NapCat`,
          `${drive}\\SnowLuma`,
          `${drive}\\Programs\\SnowLuma`,
          `${drive}\\Program Files\\SnowLuma`,
          `${drive}\\OpenQQ`,
          `${drive}\\Programs\\OpenQQ`,
          `${drive}\\Lagrange`,
        );
        try {
          for (const top of fs.readdirSync(`${drive}\\`, { withFileTypes: true })) {
            if (!top.isDirectory() || top.name.startsWith('$') || top.name === 'Windows' || top.name === 'System Volume Information') continue;
            const d1 = path.join(`${drive}\\`, top.name);
            if (botDirRe.test(top.name)) {
              commonRoots.push(d1);
            }
            try {
              for (const sub of fs.readdirSync(d1, { withFileTypes: true })) {
                if (!sub.isDirectory()) continue;
                if (botDirRe.test(sub.name)) {
                  commonRoots.push(path.join(d1, sub.name));
                }
              }
            } catch {}
          }
        } catch {}
      }
    }

    for (const r of commonRoots) scanDirForConfigs(r);
    return candidates;
  }

  function matchesPreferredPreset(entry, preferredPreset = '') {
    const p = String(preferredPreset || '').toLowerCase();
    if (!p) return false;
    if (p.startsWith('snowluma')) return entry.framework === 'SnowLuma' || entry.preset === 'snowluma-forward';
    if (p.startsWith('napcat')) return entry.framework === 'NapCatQQ' || /napcat/i.test(entry.framework);
    if (p.startsWith('llonebot')) return entry.framework === 'LLOneBot';
    if (p.startsWith('openqq')) return entry.framework === 'OpenQQ';
    if (p.startsWith('lagrange')) return entry.framework === 'Lagrange.OneBot';
    return entry.preset === p;
  }

  function isLocalTcpPortOpen(rawUrl, timeoutMs = 250) {
    return new Promise((resolve) => {
      let host = '127.0.0.1';
      let port = 0;
      try {
        const u = new URL(String(rawUrl));
        host = u.hostname || '127.0.0.1';
        port = Number(u.port) || 0;
      } catch {
        resolve(false);
        return;
      }
      if (!port) {
        resolve(false);
        return;
      }
      const sock = net.createConnection({ host, port });
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        try { sock.destroy(); } catch {}
        resolve(ok);
      };
      sock.setTimeout(timeoutMs);
      sock.on('connect', () => finish(true));
      sock.on('timeout', () => finish(false));
      sock.on('error', () => finish(false));
    });
  }

  function inspectLocalOneBotConfigFile(customPath = '', { preferredPreset = '' } = {}) {
    const trimmed = String(customPath ?? '').trim();
    const parsedEntries = collectCandidateConfigFiles(trimmed)
      .map((f) => parseOneBotConfigFileEntry(f, preferredPreset))
      .filter(Boolean);
    const validEntries = parsedEntries.filter((e) => e.ok === true);

    if (validEntries.length > 0) {
      validEntries.sort((a, b) => {
        const aMatch = matchesPreferredPreset(a, preferredPreset) ? 1 : 0;
        const bMatch = matchesPreferredPreset(b, preferredPreset) ? 1 : 0;
        if (aMatch !== bMatch) return bMatch - aMatch;
        return (b.mtimeMs || 0) - (a.mtimeMs || 0);
      });
      const best = { ...validEntries[0] };
      delete best.mtimeMs;
      return best;
    }

    const unconfigured = parsedEntries.filter((e) => !e.ok && e.unconfigured);
    if (unconfigured.length > 0) {
      unconfigured.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
      const first = unconfigured[0];
      return { ok: false, framework: first.framework, fileName: first.fileName, error: first.error };
    }

    return {
      ok: false,
      error: trimmed
        ? '未在该路径下找到可识别的配置文件（支持 OpenQQ 的 openqq.json、SnowLuma/NapCat/LLOneBot 的 onebot_*.json、Lagrange 的 appsettings.json）'
        : '未在默认目录扫描到配置文件，请在输入框粘贴你的机器人安装目录或配置文件路径后再点导入',
    };
  }

  /**
   * 异步增强版本机配置发现：同时结合「当前选中的预设卡片」与「端口实时在线状态」挑选最佳配置。
   */
  async function discoverLocalOneBotConfig(customPath = '', { preferredPreset = '' } = {}) {
    const trimmed = String(customPath ?? '').trim();
    const parsedEntries = collectCandidateConfigFiles(trimmed)
      .map((f) => parseOneBotConfigFileEntry(f, preferredPreset))
      .filter(Boolean);
    const validEntries = parsedEntries.filter((e) => e.ok === true);

    if (validEntries.length === 0) {
      return inspectLocalOneBotConfigFile(trimmed, { preferredPreset });
    }

    const enriched = await Promise.all(
      validEntries.map(async (entry) => ({
        entry,
        preferred: matchesPreferredPreset(entry, preferredPreset) ? 1 : 0,
        live: (await isLocalTcpPortOpen(entry.wsUrl)) ? 1 : 0,
      }))
    );

    enriched.sort((a, b) => {
      // 若指定了路径，直接按预设匹配 + 最新修改时间；未指定路径自动扫描时，优先挑选正在运行且匹配当前预设的实例
      if (!trimmed && a.preferred !== b.preferred && (a.live === b.live || a.preferred && a.live || b.preferred && b.live)) {
        return b.preferred - a.preferred;
      }
      if (!trimmed && a.live !== b.live) return b.live - a.live;
      if (a.preferred !== b.preferred) return b.preferred - a.preferred;
      return (b.entry.mtimeMs || 0) - (a.entry.mtimeMs || 0);
    });

    const best = { ...enriched[0].entry, portListening: Boolean(enriched[0].live) };
    delete best.mtimeMs;
    return best;
  }

  return {
    probeOneBotConnection,
    inspectLocalOneBotConfigFile,
    discoverLocalOneBotConfig,
  };
}
