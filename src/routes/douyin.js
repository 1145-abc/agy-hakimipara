/**
 * 抖音专用浏览器、有限自主观看与每日日报 HTTP 路由模块 (src/routes/douyin.js)
 */
import path from 'node:path';
import { normalizeDouyinConfig as defaultNormalizeDouyinConfig } from '../douyin-watch.js';

/**
 * 创建抖音管理与智能体代理路由处理器。
 * @param {object} ctx
 */
export function createDouyinRoutes(ctx) {
  const {
    getCfg = () => ({}),
    ROOT,
    readConfigObject,
    atomicWriteJson,
    douyinCdp,
    douyinWatch,
    normalizeDouyinConfig = defaultNormalizeDouyinConfig,
    appendActivity,
    log,
  } = ctx || {};

  function ensureEnabled(cfg, sendJson) {
    if (cfg?.douyin?.enabled === false) {
      sendJson({ ok: false, error: '刷抖音功能已在设置中关闭' }, 403);
      return false;
    }
    return true;
  }

  return async function handleDouyinRoutes(req, _res, url, { readBody, sendJson }) {
    if (!url?.pathname?.startsWith('/api/douyin/')) {
      return false;
    }
    const normFn = typeof normalizeDouyinConfig === 'function' ? normalizeDouyinConfig : defaultNormalizeDouyinConfig;
    const cfg = getCfg() || {};
    const dCfg = normFn(cfg.douyin ?? {});

    // ── 控制台管理员接口 (/api/douyin/*，拒绝智能体越权调用) ────────────────
    if (url.pathname.startsWith('/api/douyin/') && !url.pathname.startsWith('/api/douyin/agent/')) {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该抖音管理接口仅控制台管理员可用' }, 403);
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/douyin/status') {
        try {
          const runtime = await douyinCdp.getRuntimeStatus();
          const watch = douyinWatch.getWatchSnapshot();
          sendJson({ ok: true, config: dCfg, runtime, watch });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 500, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/config') {
        const body = await readBody();
        const incoming = (body && typeof body.config === 'object' && body.config) ? body.config : body;
        const nextDouyin = normFn({ ...dCfg, ...incoming });
        const configFile = path.join(ROOT, 'config.json');
        const file = readConfigObject(configFile);
        file.douyin = nextDouyin;
        atomicWriteJson(configFile, file);
        cfg.douyin = nextDouyin;
        douyinWatch.syncChatPoller?.();
        log?.(`控制台：已保存刷抖音配置 (enabled=${nextDouyin.enabled}, port=${nextDouyin.debugPort}, window=${nextDouyin.allowedStartHour}:00~${nextDouyin.allowedEndHour}:59, session=${nextDouyin.sessionMinutes}m, silentMinimize=${nextDouyin.silentMinimize}, allowAutoReply=${nextDouyin.allowAutoReply})`);
        const runtime = await douyinCdp.getRuntimeStatus();
        const watch = douyinWatch.getWatchSnapshot();
        sendJson({ ok: true, config: nextDouyin, runtime, watch });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/open') {
        if (!ensureEnabled({ douyin: dCfg }, sendJson)) return true;
        try {
          const body = await readBody();
          const res = await douyinCdp.ensureBrowserReady({
            openHome: true,
            pauseOnOpen: body?.pauseOnOpen !== false,
            mute: body?.mute !== undefined ? Boolean(body.mute) : dCfg.muteOnLaunch,
            minimize: body?.minimize !== undefined ? Boolean(body.minimize) : dCfg.silentMinimize,
          });
          appendActivity?.('已打开专用抖音浏览器（请按需扫码登录或完成验证）');
          const runtime = await douyinCdp.getRuntimeStatus();
          let preview = null;
          if (typeof douyinCdp.capturePreviewFrame === 'function') {
            preview = await douyinCdp.capturePreviewFrame().catch(() => null);
          }
          sendJson({
            ok: true,
            ...res,
            runtime,
            previewBase64: preview?.previewBase64 || '',
            mimeType: preview?.mimeType || 'image/jpeg',
          });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 500, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/close') {
        try {
          await douyinWatch.stopAutonomousWatch('管理员关闭专用浏览器', { pauseBrowser: false });
          await douyinCdp.closeBrowser();
          const runtime = await douyinCdp.getRuntimeStatus();
          sendJson({ ok: true, runtime, watch: douyinWatch.getWatchSnapshot() });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 500, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/action') {
        if (!ensureEnabled({ douyin: dCfg }, sendJson)) return true;
        try {
          const body = await readBody();
          const action = String(body?.action || '').trim();
          let result;
          if (action === 'next') result = await douyinCdp.nextVideo();
          else if (action === 'previous') result = await douyinCdp.previousVideo();
          else if (action === 'pause') result = await douyinCdp.pause();
          else if (action === 'play') result = await douyinCdp.play();
          else if (action === 'mute') result = await douyinCdp.setMuted(true);
          else if (action === 'unmute') result = await douyinCdp.setMuted(false);
          else if (action === 'frame') {
            const isLite = Boolean(body?.lite);
            result = typeof douyinCdp.capturePreviewFrame === 'function'
              ? await douyinCdp.capturePreviewFrame({
                lite: isLite,
                maxWidth: body?.maxWidth ?? (isLite ? 440 : 560),
              })
              : { ok: true, state: await douyinCdp.getPageState?.() };
          } else if (action === 'minimize') result = await douyinCdp.setWindowState('minimized');
          else if (action === 'restore') result = await douyinCdp.setWindowState('normal');
          else if (action === 'search') result = await douyinCdp.search(String(body?.query || ''));
          else if (action === 'open_video') result = await douyinCdp.openVideo({ index: body?.index, url: body?.url });
          else if (action === 'open_live') result = await douyinCdp.openLiveRoom({ url: body?.url });
          else if (action === 'listen') {
            result = await douyinWatch.listenCurrentVideo({ seconds: body?.seconds ?? 8 });
          } else if (action === 'contacts') {
            result = await douyinCdp.listChatContacts();
            if (Array.isArray(result?.contactProfiles)) douyinWatch.learnFromContactProfiles?.(result.contactProfiles);
          } else if (action === 'forward') {
            result = await douyinWatch.forwardVideoToFriend({ recipientName: body?.recipientName });
          } else if (action === 'spark') {
            result = await douyinWatch.sendSparkGreeting({ recipientName: body?.recipientName, customText: body?.text });
          } else if (action === 'comment') {
            result = await douyinWatch.commentCurrentVideo({ text: body?.text, videoId: body?.videoId, mentions: body?.mentions });
          } else if (action === 'reply_dm') {
            result = await douyinWatch.replyDirectMessage({ recipientName: body?.recipientName, text: body?.text, mentions: body?.mentions });
          } else if (action === 'poll_chat') {
            result = await douyinWatch.pollChatOnce({ force: true });
          } else if (action === 'clear_pause') {
            result = douyinWatch.clearOutboundPause();
          } else if (action === 'observe') {
            result = await douyinCdp.observeVideo({
              seconds: body?.seconds ?? 3,
              frames: body?.frames ?? 6,
            });
            if (result?.state && (result.state.title || result.state.url)) {
              douyinWatch.recordObservation({
                url: result.state.canonicalUrl || result.state.url,
                title: result.state.title || result.state.pageTitle,
                author: result.state.author,
                danmaku: result.state.danmaku,
                signal: 'neutral',
              });
            }
          } else {
            sendJson({ ok: false, error: `未知抖音动作: ${action}` }, 400);
            return true;
          }
          if (result && result.ok === false) {
            sendJson({ ok: false, action, ...result, watch: douyinWatch.getWatchSnapshot() }, (result.blocked || result.paused) ? 409 : 400);
            return true;
          }
          // 播放/暂停/切视频/静音/打开视频/进入直播间后自动附带最新一帧预览画面，确保控制台界面立刻有视觉与状态反馈
          if (
            ['play', 'pause', 'next', 'previous', 'mute', 'unmute', 'open_video', 'open_live'].includes(action)
            && typeof douyinCdp.capturePreviewFrame === 'function'
          ) {
            const frame = await douyinCdp.capturePreviewFrame().catch(() => null);
            if (frame?.previewBase64) {
              result = {
                ...(result && typeof result === 'object' ? result : {}),
                 ...(frame.state && typeof frame.state === 'object' ? frame.state : {}),
                previewBase64: frame.previewBase64,
                mimeType: frame.mimeType || 'image/jpeg',
                capturedAt: frame.capturedAt,
              };
            }
          }
          sendJson({ ok: true, action, result, watch: douyinWatch.getWatchSnapshot() });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/watch/start') {
        if (!ensureEnabled({ douyin: dCfg }, sendJson)) return true;
        try {
          const watch = await douyinWatch.startAutonomousWatch();
          appendActivity?.(`开始有限自主刷抖音（上限 ${dCfg.sessionMinutes} 分钟）`);
          sendJson({ ok: true, watch });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/watch/stop') {
        try {
          const watch = await douyinWatch.stopAutonomousWatch('管理员手动停止', { pauseBrowser: true });
          sendJson({ ok: true, watch });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 500, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/report/generate') {
        try {
          const body = await readBody();
          const report = douyinWatch.generateDailyReport(String(body?.date || '').trim(), Date.now(), { persist: true });
          sendJson({ ok: true, report });
        } catch (err) {
          const status = Number(err?.statusCode) === 400 ? 400 : 500;
          sendJson({ ok: false, error: err?.message ?? String(err) }, status, { safeError: status !== 400 });
        }
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/douyin/report') {
        try {
          const date = String(url.searchParams.get('date') || '').trim();
          const report = douyinWatch.generateDailyReport(date, Date.now(), { persist: false });
          sendJson({ ok: true, report });
        } catch (err) {
          const status = Number(err?.statusCode) === 400 ? 400 : 500;
          sendJson({ ok: false, error: err?.message ?? String(err) }, status, { safeError: status !== 400 });
        }
        return true;
      }
    }

    // ── 智能体 / MCP 安全代理接口 (/api/douyin/agent/*) ──────────────────────
    if (url.pathname.startsWith('/api/douyin/agent/')) {
      let douyinCallerKind = 'console';
      if (typeof ctx?.resolveAgentTokenIdentity === 'function') {
        const rawTok = req.headers['x-agent-token'] !== undefined ? String(req.headers['x-agent-token'] || '').trim() : null;
        let allowedCaller = false;
        if (rawTok !== null) {
          const idInfo = ctx.resolveAgentTokenIdentity(rawTok);
          allowedCaller = Boolean(idInfo?.valid && (idInfo.kind === 'qq-owner' || idInfo.kind === 'bili-owner-dm' || idInfo.kind === 'douyin-watch'));
          if (allowedCaller) douyinCallerKind = idInfo.kind;
        } else if (req.headers['x-agent-call'] !== undefined) {
          allowedCaller = Boolean(typeof ctx?.verifyDesktopOwnerCall === 'function' && ctx.verifyDesktopOwnerCall(req));
          if (allowedCaller) douyinCallerKind = 'desktop-owner';
        } else {
          allowedCaller = true;
          douyinCallerKind = 'console';
        }
        if (!allowedCaller) {
          sendJson({ ok: false, error: '抖音控制接口仅主人会话可用，好友私信、无身份调用及公开群禁止访问' }, 403);
          return true;
        }
      } else if (req.headers['x-agent-token'] && typeof ctx?.isOwnerAgentToken === 'function' && !ctx.isOwnerAgentToken(req.headers['x-agent-token'])) {
        sendJson({ ok: false, error: '抖音控制接口仅主人会话可用，公开群禁止访问' }, 403);
        return true;
      }
      if (!ensureEnabled({ douyin: dCfg }, sendJson)) return true;

      if (req.method === 'GET' && url.pathname === '/api/douyin/agent/status') {
        try {
          const runtime = await douyinCdp.getRuntimeStatus();
          const watch = douyinWatch.getWatchSnapshot();
          const { lastStoryboardBase64: _dropImg, ...watchLite } = watch;
          const isOwnerCaller = douyinCallerKind !== 'douyin-watch';
          sendJson({
            ok: true,
            config: {
              enabled: dCfg.enabled,
              silentMinimize: dCfg.silentMinimize,
              audioEnabled: dCfg.audioEnabled,
              allowedStartHour: dCfg.allowedStartHour,
              allowedEndHour: dCfg.allowedEndHour,
              sessionMinutes: dCfg.sessionMinutes,
              syncToSharedMemory: dCfg.syncToSharedMemory,
              ...(isOwnerCaller ? { allowedFriends: dCfg.allowedFriends, ownerSecUid: dCfg.ownerSecUid } : {}),
              groupAtOnly: dCfg.groupAtOnly,
              autoWatchSharedVideo: dCfg.autoWatchSharedVideo,
              allowForwardVideo: dCfg.allowForwardVideo,
              allowSparkGreeting: dCfg.allowSparkGreeting,
              allowAutoReply: dCfg.allowAutoReply,
              allowPublicComment: dCfg.allowPublicComment,
            },
            runtime: {
              connected: runtime.connected,
              browserAvailable: runtime.browserAvailable,
              windowState: runtime.windowState || 'normal',
              state: runtime.state,
            },
            watch: watchLite,
          });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 500, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/agent/open') {
        try {
          const res = await douyinCdp.ensureBrowserReady({
            openHome: true,
            pauseOnOpen: true,
            mute: dCfg.muteOnLaunch,
            minimize: dCfg.silentMinimize,
          });
          sendJson({ ok: true, ...res, message: '已打开专用抖音浏览器推荐流（默认暂停，如遇登录或验证码需用户手动处理）' });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 500, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/agent/search') {
        try {
          const body = await readBody();
          const res = await douyinCdp.search(String(body?.query || ''));
          sendJson(res);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/agent/open-video') {
        try {
          const body = await readBody();
          const state = await douyinCdp.openVideo({ index: body?.index, url: body?.url });
          sendJson({ ok: true, state });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/agent/open-live') {
        try {
          const body = await readBody();
          const res = await douyinCdp.openLiveRoom({ url: body?.url });
          sendJson({
            ok: true,
            ...res,
            message: '已进入只读看直播模式（支持 douyin_observe 看画面与公屏弹幕、douyin_listen 听主播原声；禁止自动发弹幕或送礼）',
          });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/agent/control') {
        try {
          const body = await readBody();
          const action = String(body?.action || '').trim();
          let state;
          if (action === 'next') state = await douyinCdp.nextVideo();
          else if (action === 'previous') state = await douyinCdp.previousVideo();
          else if (action === 'pause') state = await douyinCdp.pause();
          else if (action === 'play') state = await douyinCdp.play();
          else {
            sendJson({ ok: false, error: `不支持的抖音控制动作: ${action}` }, 400);
            return true;
          }
          sendJson({ ok: true, action, state });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/agent/observe') {
        try {
          const body = await readBody();
          const obs = await douyinCdp.observeVideo({
            seconds: body?.seconds ?? 3,
            frames: body?.frames ?? 6,
          });
          if (obs?.state && (obs.state.title || obs.state.url)) {
            douyinWatch.recordObservation({
              url: obs.state.canonicalUrl || obs.state.url,
              title: obs.state.title || obs.state.pageTitle,
              author: obs.state.author,
              danmaku: obs.state.danmaku,
              signal: 'neutral',
            });
          }
          sendJson(obs);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/agent/watch') {
        try {
          const body = await readBody();
          const action = String(body?.action || '').trim();
          if (action === 'start') {
            const watch = await douyinWatch.startAutonomousWatch();
            const { lastStoryboardBase64: _dropImg, ...watchLite } = watch;
            sendJson({ ok: true, watch: watchLite });
          } else if (action === 'stop') {
            const watch = await douyinWatch.stopAutonomousWatch('智能体请求停止观看', { pauseBrowser: true });
            const { lastStoryboardBase64: _dropImg, ...watchLite } = watch;
            sendJson({ ok: true, watch: watchLite });
          } else if (action === 'report') {
            const report = douyinWatch.generateDailyReport(String(body?.date || '').trim(), Date.now(), { persist: true });
            sendJson({ ok: true, report });
          } else {
            sendJson({ ok: false, error: `不支持的自主观看动作: ${action}` }, 400);
          }
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/douyin/agent/report') {
        try {
          const date = String(url.searchParams.get('date') || '').trim();
          const report = douyinWatch.generateDailyReport(date, Date.now(), { persist: false });
          sendJson({ ok: true, report });
        } catch (err) {
          const status = Number(err?.statusCode) === 400 ? 400 : 500;
          sendJson({ ok: false, error: err?.message ?? String(err) }, status, { safeError: status !== 400 });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/agent/listen') {
        try {
          const body = await readBody();
          const res = await douyinWatch.listenCurrentVideo({ seconds: body?.seconds ?? 8 });
          if (res?.ok === false) {
            sendJson(res, res.blocked ? 409 : 400);
            return true;
          }
          sendJson(res);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/agent/window') {
        try {
          const body = await readBody();
          const mode = body?.mode === 'minimized' ? 'minimized' : 'normal';
          const res = await douyinCdp.setWindowState(mode);
          sendJson(res);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/agent/reply') {
        if (douyinCallerKind === 'douyin-watch') {
          sendJson({ ok: false, error: '权限拒绝：抖音观看会话仅限只读操作，禁止发送私信/回复' }, 403);
          return true;
        }
        try {
          const body = await readBody();
          const res = await douyinWatch.replyDirectMessage({
            recipientName: body?.recipientName,
            text: body?.text,
            mentions: body?.mentions,
          });
          if (res?.ok === false) {
            sendJson(res, (res.blocked || res.paused) ? 409 : 400);
            return true;
          }
          sendJson(res);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/api/douyin/agent/social') {
        try {
          const body = await readBody();
          const action = String(body?.action || 'status').trim();
          const isWatchOnlyCaller = douyinCallerKind === 'douyin-watch';
          if (isWatchOnlyCaller && action !== 'status') {
            sendJson({ ok: false, error: `权限拒绝：抖音观看会话仅限只读操作，禁止执行社交写入 (${action})` }, 403);
            return true;
          }
          let res;
          if (action === 'status') {
            res = {
              ok: true,
              ...(!isWatchOnlyCaller ? { allowedFriends: dCfg.allowedFriends, ownerSecUid: dCfg.ownerSecUid } : {}),
              switches: {
                allowForwardVideo: dCfg.allowForwardVideo,
                allowSparkGreeting: dCfg.allowSparkGreeting,
                allowAutoReply: dCfg.allowAutoReply,
                allowPublicComment: dCfg.allowPublicComment,
                groupAtOnly: dCfg.groupAtOnly,
                autoWatchSharedVideo: dCfg.autoWatchSharedVideo,
              },
              limits: {
                dailyForwardLimit: dCfg.dailyForwardLimit,
                dailySparkLimit: dCfg.dailySparkLimit,
                dailyReplyLimit: dCfg.dailyReplyLimit,
                replyPollIntervalSec: dCfg.replyPollIntervalSec,
                dailyCommentLimit: dCfg.dailyCommentLimit,
              },
              chatPoller: douyinWatch.getWatchSnapshot().chatPoller,
              ledger: douyinWatch.getWatchSnapshot().ledger,
            };
          } else if (action === 'contacts') {
            res = await douyinCdp.listChatContacts();
            if (Array.isArray(res?.contactProfiles)) douyinWatch.learnFromContactProfiles?.(res.contactProfiles);
          } else if (action === 'forward') {
            res = await douyinWatch.forwardVideoToFriend({ recipientName: body?.recipientName });
          } else if (action === 'spark') {
            res = await douyinWatch.sendSparkGreeting({ recipientName: body?.recipientName, customText: body?.text });
          } else if (action === 'comment') {
            res = await douyinWatch.commentCurrentVideo({ text: body?.text, videoId: body?.videoId, mentions: body?.mentions });
          } else if (action === 'reply') {
            res = await douyinWatch.replyDirectMessage({ recipientName: body?.recipientName, text: body?.text, mentions: body?.mentions });
          } else if (action === 'poll_chat') {
            res = await douyinWatch.pollChatOnce({ force: true });
          } else {
            sendJson({ ok: false, error: `不支持的抖音社交动作: ${action}` }, 400);
            return true;
          }
          if (res?.ok === false) {
            sendJson(res, (res.blocked || res.paused) ? 409 : 400);
            return true;
          }
          sendJson(res);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
    }

    return false;
  };
}
