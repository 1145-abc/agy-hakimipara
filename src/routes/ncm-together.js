/**
 * 网易云音乐「一起听」与高潮试听 HTTP 路由模块 (src/routes/ncm-together.js)
 */
import path from 'node:path';
import { normalizeNcmConfig } from '../ncm-together.js';
import { renderQrDataUrl } from '../bili-qr.js';

export function createNcmTogetherRoutes(ctx) {
  function refreshMcpCatalog() {
    const refresh = ctx.refreshClientLsOnebotMcp
      || ((opts) => import('../client-ls-runner.js').then((m) => m.refreshClientLsOnebotMcp?.(opts)));
    void Promise.resolve().then(() => refresh({ log: ctx.log })).catch(() => {});
  }
  return async function handleNcmTogetherRoute(req, res, url, { readBody, sendJson }) {
    if (!url.pathname.startsWith('/api/ncm/')) return false;
    const mgr = ctx.ncmTogether;
    if (!mgr) {
      sendJson({ ok: false, error: '网易云一起听模块未初始化' }, 503);
      return true;
    }

    const isAgentRequest = Boolean(req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined);
    if (isAgentRequest && !url.pathname.startsWith('/api/ncm/agent/')) {
      sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
      return true;
    }

    // ── 控制台接口 ──────────────────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/ncm/cover') {
      const rawUrl = String(url.searchParams.get('url') || '').trim();
      try {
        const parsed = new URL(rawUrl);
        if (!/^https?:$/.test(parsed.protocol) || !/\.music\.126\.net$/i.test(parsed.hostname)) {
          res.writeHead(403); res.end('forbidden'); return true;
        }
        const imgRes = await fetch(parsed.toString(), { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://music.163.com/' } });
        if (!imgRes.ok) { res.writeHead(404); res.end(); return true; }
        const ct = imgRes.headers.get('content-type') || 'image/jpeg';
        const buf = Buffer.from(await imgRes.arrayBuffer());
        res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'public, max-age=86400' });
        res.end(buf);
      } catch {
        res.writeHead(400); res.end();
      }
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/ncm/status') {
      const snap = await mgr.getStatusSnapshot();
      sendJson(snap);
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/ncm/config') {
      const body = await readBody();
      const wasEnabled = ctx.cfg.ncm?.enabled !== false;
      const nextCfg = normalizeNcmConfig(body, ctx.cfg.ncm);
      const configFile = path.join(ctx.ROOT, 'config.json');
      const file = ctx.readConfigObject(configFile);
      file.ncm = nextCfg;
      ctx.atomicWriteJson(configFile, file);
      ctx.cfg.ncm = nextCfg;
      mgr.syncProcessHook();
      if (wasEnabled !== nextCfg.enabled) refreshMcpCatalog();
      ctx.log(`控制台：已更新网易云接入配置 (enabled=${nextCfg.enabled}, hook=${nextCfg.processHookEnabled}, autoStop=${nextCfg.autoStopOnClientExit})`);
      const snap = await mgr.getStatusSnapshot();
      sendJson({ ok: true, config: nextCfg, status: snap });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/ncm/qr/create') {
      try {
        const r = await mgr.createQrLogin();
        const image = r?.qrUrl ? renderQrDataUrl(r.qrUrl, { scale: 6, margin: 3 }) : '';
        sendJson({ ...r, image });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/ncm/qr/check') {
      const body = await readBody();
      try {
        const r = await mgr.checkQrLogin(String(body?.unikey || ''));
        if (r?.loggedIn) refreshMcpCatalog();
        sendJson(r);
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/ncm/logout') {
      const r = mgr.logoutAccount();
      refreshMcpCatalog();
      const snap = await mgr.getStatusSnapshot();
      sendJson({ ...r, status: snap });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/ncm/room/join') {
      const body = await readBody();
      const r = await mgr.createOrJoinRoom({ input: body?.input || '' });
      const snap = await mgr.getStatusSnapshot();
      sendJson({ ...r, status: snap });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/ncm/room/leave') {
      const r = await mgr.leaveRoom('控制台手动退出');
      const snap = await mgr.getStatusSnapshot();
      sendJson({ ...r, status: snap });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/ncm/queue') {
      const body = await readBody();
      try {
        const r = await mgr.controlQueue({
          action: body?.action || 'add',
          songId: body?.songId || '',
          query: body?.query || '',
          playMode: body?.playMode || '',
        });
        const snap = await mgr.getStatusSnapshot();
        sendJson({ ...r, status: snap });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 200);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/ncm/link/preview') {
      const body = await readBody();
      try {
        const info = await mgr.resolveLinkFromText(String(body?.text || ''));
        if (!info || !info.songId) {
          sendJson({ ok: false, error: '未识别到有效的网易云歌曲链接' }, 400);
          return true;
        }
        const prep = await mgr.prepareTrackForListening(info.songId, {
          ffmpegPath: ctx.cfg.socialV2?.voice?.ffmpegPath || '',
          clipSec: body?.clipSec,
        });
        sendJson(prep);
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/ncm/logs/clear') {
      mgr.clearLogs();
      const snap = await mgr.getStatusSnapshot();
      sendJson({ ok: true, status: snap });
      return true;
    }

    // ── 模型代理接口（MCP 工具调用；支持可选 x-agent-token，与 douyin_status 一致） ──
    if (url.pathname.startsWith('/api/ncm/agent/')) {
      if (ctx.cfg.ncm?.enabled === false) {
        sendJson({ ok: false, error: '网易云一起听已关闭' }, 403);
        return true;
      }
      const body = req.method === 'POST' ? await readBody() : {};
      const key = String(body?.key || url.searchParams.get('key') || '').trim();
      if (req.headers['x-agent-token'] && key && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) {
        sendJson({ ok: false, error: 'agent token 无效' }, 403);
        return true;
      }

      try {
        if (req.method === 'POST' && url.pathname === '/api/ncm/agent/room-join') {
          const r = await mgr.createOrJoinRoom({ input: body?.input || '' });
          sendJson(r);
          return true;
        }
        if (req.method === 'POST' && url.pathname === '/api/ncm/agent/room-status') {
          const snap = await mgr.getStatusSnapshot();
          sendJson({
            ok: true,
            loggedIn: snap.loggedIn,
            accountNickname: snap.account?.nickname || '',
            room: snap.room,
            lyrics: snap.lyrics,
            clientRunning: snap.clientRunning,
            localTrack: snap.localTrack,
          });
          return true;
        }
        if (req.method === 'POST' && url.pathname === '/api/ncm/agent/queue') {
          const r = await mgr.controlQueue({
            action: body?.action || 'add',
            songId: body?.songId || '',
            query: body?.query || '',
            playMode: body?.playMode || '',
          });
          sendJson(r);
          return true;
        }
        if (req.method === 'POST' && url.pathname === '/api/ncm/agent/lyrics') {
          const songId = String(body?.songId || mgr.getState()?.room?.songId || '').trim();
          if (!songId) {
            sendJson({ ok: false, error: '当前没有播放中的歌曲，也未提供 songId' }, 400);
            return true;
          }
          const pos = body?.positionSec !== undefined ? Number(body.positionSec) : mgr.getCurrentPositionSec();
          const win = await mgr.getLyricsWindowAt(songId, pos);
          sendJson({ ok: true, songId, positionSec: pos, ...win });
          return true;
        }
        if (req.method === 'POST' && url.pathname === '/api/ncm/agent/analyze') {
          const action = String(body?.action || 'prepare').trim();
          if (action === 'save_card') {
            const r = mgr.saveSongCard(body?.songId, body?.card || body);
            sendJson(r);
            return true;
          }
          let songId = String(body?.songId || '').trim();
          if (!songId && body?.url) {
            const parsed = await mgr.resolveLinkFromText(String(body.url));
            songId = parsed?.songId || '';
          }
          if (!songId) songId = String(mgr.getState()?.room?.songId || '').trim();
          if (!songId) {
            sendJson({ ok: false, error: '请提供 songId 或网易云歌曲链接' }, 400);
            return true;
          }
          const prep = await mgr.prepareTrackForListening(songId, {
            ffmpegPath: ctx.cfg.socialV2?.voice?.ffmpegPath || '',
            clipSec: body?.clipSec,
          });
          sendJson(prep);
          return true;
        }
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 200);
        return true;
      }
    }

    return false;
  };
}
