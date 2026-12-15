/**
 * Bilibili 扫码连接、配置管理与智能体代理 HTTP 路由模块 (src/routes/bilibili.js)
 */
import path from 'node:path';
import { parseRoamShareTargets } from '../bili-client.js';
import { evaluateReplyGuard } from '../v2-hybrid-speedup.js';

/**
 * 创建 Bilibili 路由处理器。
 * @param {object} ctx
 */
export function createBilibiliRoutes(ctx) {
  const {
    getCfg,
    ROOT,
    readConfigObject,
    atomicWriteJson,
    biliClient,
    BiliAuthError,
    normalizeBiliConfig,
    getBiliShareCandidates,
    isSessionAllowedInCurrentMode,
    biliRuntime,
    scheduleBiliWatch,
    triggerBiliRoamShare,
    getAllowedBiliMids,
    isOwnerAgentToken,
    resolveAgentTokenIdentity,
    hasActiveNonOwnerCatTurn,
    verifyDesktopOwnerCall,
    resolveBiliStickerFilePath,
    SENSITIVE_RE,
    hasKnownTokenFragment = () => false,
    redactSensitiveText = (s) => String(s ?? ''),
    redactKnownTokensOnly = (s) => String(s ?? ''),
    appendActivity,
    log,
  } = ctx;

  const triggerBiliMcpRefresh = () => {
    const fn = ctx.refreshClientLsOnebotMcp
      || ((opts) => import('../client-ls-runner.js').then((m) => m.refreshClientLsOnebotMcp?.(opts)));
    Promise.resolve(fn({ log, ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}) })).catch(() => {});
  };

  return async function handleBilibiliRoutes(req, _res, url, { readBody, sendJson }) {
    const cfg = getCfg();

    if (url.pathname.startsWith('/api/bili/admin/')) {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该 B 站管理接口仅控制台管理员可用' }, 403);
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/bili/admin/status') {
        try {
          const bCfg = normalizeBiliConfig(cfg.bilibili);
          const verifyOnline = url.searchParams.get('verify') === '1';
          const status = await biliClient.getStatus({
            verifyOnline,
            ownerMid: bCfg.ownerMid,
            dailyCommentLimit: bCfg.dailyCommentLimit,
          });
          sendJson({
            ok: true,
            config: bCfg,
            qqShareTargets: typeof getBiliShareCandidates === 'function' ? getBiliShareCandidates() : [],
            status,
            poller: {
              running: biliRuntime.running,
              lastPollAt: biliRuntime.lastPollAt,
              lastError: biliRuntime.lastError,
            },
          });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 500, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/bili/admin/config') {
        const body = await readBody();
        const incoming = (body && typeof body.config === 'object' && body.config) ? body.config : body;
        const shareRawInput = incoming?.roamShareTargets !== undefined
          ? incoming.roamShareTargets
          : incoming?.roamShareTarget;
        const prevBili = normalizeBiliConfig(cfg.bilibili);
        const nextBili = normalizeBiliConfig({ ...cfg.bilibili, ...incoming });
        const configFile = path.join(ROOT, 'config.json');
        const file = readConfigObject(configFile);
        file.bilibili = nextBili;
        atomicWriteJson(configFile, file);
        cfg.bilibili = nextBili;
        scheduleBiliWatch();
        if (prevBili.enabled !== nextBili.enabled || Boolean(prevBili.ownerMid) !== Boolean(nextBili.ownerMid)) {
          triggerBiliMcpRefresh();
        }
        log(`控制台：已保存 B 站接入配置 (enabled=${nextBili.enabled}, ownerMid=${nextBili.ownerMid || '未设'}, allowDm=${nextBili.allowSendDm}, allowComment=${nextBili.allowPublicComment}, shareTargets=${nextBili.roamShareTargets.join('|') || '默认B站私信'})`);
        const status = await biliClient.getStatus({
          verifyOnline: Boolean(nextBili.ownerMid),
          ownerMid: nextBili.ownerMid,
          dailyCommentLimit: nextBili.dailyCommentLimit,
        });
        const warnParts = [];
        if (status.loggedIn && nextBili.ownerMid && status.account?.mid === nextBili.ownerMid) {
          warnParts.push('你填写的主人 UID 与当前扫码登录的 B 站账号相同（B站不支持自己给自己发私信；如需私信互动请用猫猫小号扫码并在此填写你的大号 UID，仅在群聊看片则无需填主人 UID）。');
        }
        if (shareRawInput !== undefined) {
          const checked = parseRoamShareTargets(shareRawInput);
          for (const inv of checked.invalid) {
            warnParts.push(`分享目标「${inv.raw}」未生效：${inv.reason}`);
          }
          for (const t of checked.targets) {
            if (/^(?:(?:qq|wechat):)?(group|private):\d+$/i.test(t) && typeof isSessionAllowedInCurrentMode === 'function' && !isSessionAllowedInCurrentMode(t)) {
              warnParts.push(`分享目标「${t}」当前不在 QQ/微信白名单中（或已被关闭），投递时会被拦截`);
            } else if ((t === 'bili-dm' || t.startsWith('bili-dm:')) && (!nextBili.ownerMid && t === 'bili-dm' || !nextBili.allowSendDm)) {
              warnParts.push(`分享目标「${t}」需填写主人 B 站 UID 并开启「允许猫猫主动发送 B 站私信」`);
            }
          }
        }
        sendJson({
          ok: true,
          config: nextBili,
          qqShareTargets: typeof getBiliShareCandidates === 'function' ? getBiliShareCandidates() : [],
          status,
          warn: warnParts.join('；'),
          poller: { running: biliRuntime.running, lastPollAt: biliRuntime.lastPollAt, lastError: biliRuntime.lastError },
        });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/bili/admin/qr/start') {
        try {
          const resQr = await biliClient.qrStart();
          sendJson({ ok: true, ...resQr });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, err instanceof BiliAuthError ? 400 : 502, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/bili/admin/qr/poll') {
        try {
          const body = await readBody();
          const resQr = await biliClient.qrPoll(String(body?.id || ''));
          if (resQr.status === 'success' && resQr.account) {
            log(`控制台：B站扫码登录成功 -> ${resQr.account.uname} (UID:${resQr.account.mid})`);
            appendActivity(`B站账号已扫码接入：${resQr.account.uname} (UID:${resQr.account.mid})`);
            scheduleBiliWatch();
            triggerBiliMcpRefresh();
          }
          sendJson({ ok: true, ...resQr });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, err instanceof BiliAuthError ? 400 : 502, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/bili/admin/qr/cancel') {
        const body = await readBody();
        sendJson({ ok: true, ...biliClient.qrCancel(String(body?.id || '')) });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/bili/admin/cookie') {
        try {
          const body = await readBody();
          const account = await biliClient.loginWithCookie(body);
          log(`控制台：B站 Cookie 导入验证成功 -> ${account.uname} (UID:${account.mid})`);
          appendActivity(`B站账号已通过 Cookie 接入：${account.uname} (UID:${account.mid})`);
          scheduleBiliWatch();
          triggerBiliMcpRefresh();
          sendJson({ ok: true, account });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/bili/admin/logout') {
        biliClient.logout();
        log('控制台：已退出 B 站账号并清除本地凭据');
        appendActivity('B站账号已退出登录');
        triggerBiliMcpRefresh();
        sendJson({ ok: true });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/bili/admin/test-dm') {
        try {
          const body = await readBody();
          const bCfg = normalizeBiliConfig(cfg.bilibili);
          const toMid = String(body?.toMid || bCfg.ownerMid || '').trim();
          const textMsg = String(body?.text || '哈喽！我是 AGY 哈基米，B 站私信通道已经打通啦～🐾').trim();
          if (!toMid) {
            sendJson({ ok: false, error: '请先填写主人 B 站 UID 或目标测试 UID' }, 400, { safeError: true });
            return true;
          }
          const r = await biliClient.sendDm({ toMid, text: textMsg });
          log(`控制台：向 B 站 UID:${toMid} 发送测试私信成功 (receipt=${r.receipts.join(',')})`);
          sendJson(r);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/bili/admin/video-preview') {
        try {
          const target = String(url.searchParams.get('target') || '').trim();
          const visual = String(url.searchParams.get('visual') || 'auto').trim();
          const v = await biliClient.readVideo(target, { visual, maxSubtitleLines: 40, maxComments: 6 });
          sendJson(v);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/bili/admin/roam-now') {
        const bCfg = normalizeBiliConfig(cfg.bilibili);
        const r = await triggerBiliRoamShare(bCfg, { force: true });
        sendJson(r, r.ok ? 200 : 400, { safeError: true });
        return true;
      }
      sendJson({ ok: false, error: '未知的 B 站管理接口' }, 404);
      return true;
    }

    if (url.pathname.startsWith('/api/bili/agent/')) {
      const bCfg = normalizeBiliConfig(cfg.bilibili);
      const resolveBiliCaller = () => {
        const rawTok = req.headers['x-agent-token'] !== undefined ? String(req.headers['x-agent-token'] || '').trim() : null;
        if (typeof resolveAgentTokenIdentity === 'function') {
          if (rawTok !== null) {
            return resolveAgentTokenIdentity(rawTok);
          }
          if (req.headers['x-agent-call'] !== undefined) {
            if (typeof verifyDesktopOwnerCall === 'function' && verifyDesktopOwnerCall(req)) {
              return { valid: true, kind: 'desktop-owner', key: '', mid: '' };
            }
            return { valid: false, kind: 'unauthenticated-agent', key: '', mid: '' };
          }
          return { valid: true, kind: 'console', key: '', mid: '' };
        }
        if (rawTok !== null && typeof isOwnerAgentToken === 'function') {
          return isOwnerAgentToken(rawTok)
            ? { valid: true, kind: 'qq-owner', key: '', mid: '' }
            : { valid: false, kind: 'qq-other', key: '', mid: '' };
        }
        return { valid: true, kind: 'console', key: '', mid: '' };
      };

      const ownerOrConsoleKinds = new Set(['console', 'desktop-owner', 'qq-owner', 'bili-owner-dm']);
      const rejectIfBiliDisabledOrInvalid = () => {
        const caller = resolveBiliCaller();
        if (!caller?.valid) {
          sendJson({ ok: false, error: 'agent token 无效或未授权' }, 403);
          return null;
        }
        const roamCaller = caller.kind === 'bili-roam' || caller.kind === 'bili-roam-comment';
        if (caller.kind !== 'console' && !bCfg.enabled && !(bCfg.roamEnabled && roamCaller)) {
          sendJson({ ok: false, error: 'B 站联动功能未启用' }, 403);
          return null;
        }
        return caller;
      };
      const rejectIfReadOnlyBiliToolDisabledOrInvalid = (toolFlag) => {
        const caller = resolveBiliCaller();
        if (!caller?.valid) {
          sendJson({ ok: false, error: 'agent token 无效或未授权' }, 403);
          return null;
        }
        if (caller.kind !== 'console' && toolFlag && cfg.socialV2?.tools?.[toolFlag] === false) {
          sendJson({ ok: false, error: `只读 B 站工具 (${toolFlag}) 已在控制台禁用` }, 403);
          return null;
        }
        return caller;
      };

      if (req.method === 'GET' && url.pathname === '/api/bili/agent/status') {
        const caller = rejectIfBiliDisabledOrInvalid();
        if (!caller) return true;
        const isFullOwner = typeof resolveAgentTokenIdentity === 'function'
          ? Boolean(caller?.valid && ownerOrConsoleKinds.has(caller.kind))
          : true;
        const isFriend = Boolean(caller?.valid && caller.kind === 'bili-friend-dm' && caller.mid);
        const st = await biliClient.getStatus({ verifyOnline: false, dailyCommentLimit: bCfg.dailyCommentLimit });
        if (isFullOwner) {
          sendJson({
            ok: true,
            loggedIn: st.loggedIn,
            account: st.account ? { mid: st.account.mid, uname: st.account.uname, level: st.account.level } : null,
            ownerMid: bCfg.ownerMid,
            ownerName: bCfg.ownerName,
            allowMids: getAllowedBiliMids(),
            allowSendDm: bCfg.allowSendDm,
            allowPublicComment: bCfg.allowPublicComment,
            quota: st.quota,
            ban: st.ban,
          });
          return true;
        }
        sendJson({
          ok: true,
          loggedIn: st.loggedIn,
          account: (isFriend && st.account) ? { uname: st.account.uname } : null,
          ...(isFriend ? { selfMid: caller.mid } : {}),
          allowSendDm: bCfg.allowSendDm,
          allowPublicComment: bCfg.allowPublicComment,
          quota: st.quota,
          ban: st.ban,
        });
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/bili/agent/video') {
        const caller = rejectIfReadOnlyBiliToolDisabledOrInvalid('biliReadVideo');
        if (!caller) return true;
        try {
          const target = String(
            url.searchParams.get('target')
            || url.searchParams.get('bvid')
            || url.searchParams.get('url')
            || ''
          ).trim();
          const page = Number(url.searchParams.get('page')) || 0;
          const visual = String(url.searchParams.get('visual') || 'auto').trim();
          const includeSubtitles = url.searchParams.get('subtitles') !== '0';
          const includeComments = url.searchParams.get('comments') !== '0';
          const maxSubtitleLines = Number(url.searchParams.get('maxSubLines')) || 120;
          const maxComments = Number(url.searchParams.get('maxComments')) || 10;
          const resVideo = await biliClient.readVideo(target, {
            page,
            visual,
            includeSubtitles,
            includeComments,
            maxSubtitleLines,
            maxComments,
          });
          sendJson(resVideo);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/bili/agent/search') {
        const caller = rejectIfReadOnlyBiliToolDisabledOrInvalid('biliSearchVideos');
        if (!caller) return true;
        try {
          const kw = String(
            url.searchParams.get('keyword')
            || url.searchParams.get('query')
            || url.searchParams.get('q')
            || ''
          ).trim();
          const page = Number(url.searchParams.get('page')) || 1;
          const limit = Number(url.searchParams.get('limit')) || 10;
          const resSearch = await biliClient.searchVideos(kw, { page, limit });
          sendJson(resSearch);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/api/bili/agent/inbox') {
        const caller = resolveBiliCaller(bCfg);
        const ownerKinds = new Set(['console', 'desktop-owner', 'qq-owner', 'bili-owner-dm']);
        if (!caller?.valid || !ownerKinds.has(caller.kind)) {
          sendJson({ ok: false, error: '该账号级收件箱接口仅主人会话可用，白名单好友及公开群禁止访问' }, 403);
          return true;
        }
        try {
          const kind = String(url.searchParams.get('kind') || 'all');
          const limit = Number(url.searchParams.get('limit')) || 15;
          const resInbox = await biliClient.getInbox({ kind, limit });
          sendJson(resInbox);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/bili/agent/dm-history') {
        const caller = resolveBiliCaller(bCfg);
        const ownerKinds = new Set(['console', 'desktop-owner', 'qq-owner', 'bili-owner-dm']);
        const isOwnerCaller = caller?.valid && ownerKinds.has(caller.kind);
        const isFriendDmCaller = caller?.valid && caller.kind === 'bili-friend-dm' && Boolean(caller.mid);
        if (!isOwnerCaller && !isFriendDmCaller) {
          sendJson({ ok: false, error: '该私信记录接口仅主人或对应白名单好友私信会话可用' }, 403);
          return true;
        }
        try {
          const rawMid = String(url.searchParams.get('mid') || '').trim();
          if (isFriendDmCaller && rawMid && rawMid !== caller.mid) {
            sendJson({ ok: false, error: `权限拒绝：好友私信会话 (UID:${caller.mid}) 禁止读取其他 UID 的私信记录` }, 403);
            return true;
          }
          const talkerMid = isFriendDmCaller ? caller.mid : (rawMid || String(bCfg.ownerMid || '').trim());
          const allowedMids = getAllowedBiliMids();
          if (!allowedMids.includes(talkerMid)) {
            sendJson({ ok: false, error: `目标 UID (${talkerMid || '空'}) 不在允许的 B 站私信白名单内` }, 403, { safeError: true });
            return true;
          }
          const limit = Number(url.searchParams.get('limit')) || 20;
          const resHist = await biliClient.getDmHistory(talkerMid, { limit });
          sendJson(resHist);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/bili/agent/send-dm') {
        const caller = resolveBiliCaller(bCfg);
        const ownerOrRoamKinds = new Set(['console', 'desktop-owner', 'qq-owner', 'bili-owner-dm', 'bili-roam']);
        const isOwnerOrRoam = caller?.valid && ownerOrRoamKinds.has(caller.kind);
        const isFriendDmCaller = caller?.valid && caller.kind === 'bili-friend-dm' && Boolean(caller.mid);
        const isOwnerInboxCaller = caller?.valid && caller.kind === 'bili-inbox' && Boolean(bCfg.ownerMid && caller.mid === bCfg.ownerMid);
        if (!isOwnerOrRoam && !isFriendDmCaller && !isOwnerInboxCaller) {
          sendJson({ ok: false, error: '该私信发送接口仅主人或对应白名单好友私信会话可用' }, 403);
          return true;
        }
        try {
          if (!bCfg.allowSendDm) {
            sendJson({ ok: false, error: '控制台当前已关闭「允许哈基米发送 B 站私信」开关' }, 403, { safeError: true });
            return true;
          }
          const body = await readBody();
          const rawToMid = String(body?.toMid || '').trim();
          if (isFriendDmCaller && rawToMid && rawToMid !== caller.mid) {
            sendJson({ ok: false, error: `权限拒绝：好友私信会话 (UID:${caller.mid}) 仅可回复当前好友，禁止发往其他 UID` }, 403);
            return true;
          }
          if (isOwnerInboxCaller && rawToMid && rawToMid !== bCfg.ownerMid) {
            sendJson({ ok: false, error: '权限拒绝：评论通知会话仅允许向主人 UID 发送私信' }, 403);
            return true;
          }
          const toMid = isFriendDmCaller
            ? caller.mid
            : (isOwnerInboxCaller ? String(bCfg.ownerMid).trim() : (rawToMid || String(bCfg.ownerMid || '').trim()));
          const textMsg = String(body?.text || '').trim();
          if (textMsg) {
            const hasLiveTok = Boolean(hasKnownTokenFragment(textMsg));
            const dmGuard = evaluateReplyGuard(textMsg, { shouldAudit: true, hasKnownTokenFragment });
            if (!dmGuard.allowed || SENSITIVE_RE.test(textMsg) || hasLiveTok) {
              sendJson({
                ok: false,
                error: `安全审计拦截：消息包含疑似敏感凭据${hasLiveTok || dmGuard.reason === 'token_fragment' ? '或会话令牌' : `（${dmGuard.reason || 'sensitive_pattern'}）`}，已拒绝外发`,
              }, 403, { safeError: true });
              return true;
            }
          }
          const stickerId = String(body?.stickerId ?? '').trim();
          const stickerPath = stickerId ? resolveBiliStickerFilePath(stickerId) : '';
          if (stickerId && !stickerPath) {
            sendJson({ ok: false, error: `未找到表情包 ID: ${stickerId}` }, 400, { safeError: true });
            return true;
          }
          const r = await biliClient.sendDm({
            toMid,
            text: textMsg,
            imagePath: stickerPath,
            allowedMids: getAllowedBiliMids(),
          });
          const safeSnippet = redactSensitiveText(redactKnownTokensOnly(textMsg.slice(0, 60)));
          log(`[bili] 哈基米向 UID:${toMid} 发送 B 站私信: ${safeSnippet}${stickerPath ? ' [+表情包]' : ''}`);
          appendActivity(`B站私信 → UID:${toMid}：${safeSnippet}${stickerPath ? ' [+表情]' : ''}`);
          sendJson(r);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/bili/agent/send-comment') {
        const caller = resolveBiliCaller();
        const commentAllowedKinds = new Set(['console', 'desktop-owner', 'qq-owner', 'bili-owner-dm', 'bili-inbox', 'bili-roam']);
        if (!caller?.valid || !commentAllowedKinds.has(caller.kind)) {
          sendJson({ ok: false, error: '该评论接口仅主人会话、B站评论通知或漫游会话可用，好友私信及公开群禁止访问' }, 403);
          return true;
        }
        try {
          if (!bCfg.allowPublicComment) {
            sendJson({ ok: false, error: '控制台默认关闭了「允许发表公开 B 站评论/回复」，如需使用请让主人在「B站接入」页开启' }, 403, { safeError: true });
            return true;
          }
          const body = await readBody();
          if (caller.kind === 'bili-inbox' || caller.kind === 'bili-roam') {
            const bindings = Array.isArray(caller.allowedCommentTargets) ? caller.allowedCommentTargets : [];
            const reqBvid = String(body?.bvid || '').trim();
            const reqOid = String(body?.oid || '').trim();
            const reqType = Number(body?.type ?? 1) || 1;
            const reqRoot = String(body?.root || '').trim();
            const reqParent = String(body?.parent || '').trim();
            const matchedBinding = bindings.some((t) => {
              if (!t || (!t.bvid && !t.oid)) return false;
              const tBvid = String(t.bvid || '').trim();
              const tOid = String(t.oid || '').trim();
              if (!reqBvid && !reqOid) return false;
              if (reqBvid && (!tBvid || reqBvid.toLowerCase() !== tBvid.toLowerCase())) return false;
              if (reqOid && (!tOid || reqOid !== tOid)) return false;
              if (Number(t.type || 1) !== reqType) return false;
              if (!t.allowTopLevel) {
                if (t.parent && reqParent !== String(t.parent)) return false;
                if (t.root && reqRoot !== String(t.root)) return false;
              }
              return true;
            });
            if (!matchedBinding) {
              sendJson({ ok: false, error: '权限拒绝：评论通知/漫游会话仅允许回复触发本次唤醒的目标稿件与楼层' }, 403);
              return true;
            }
          }
          const msg = String(body?.message || '').trim();
          if (msg) {
            const hasLiveTok = Boolean(hasKnownTokenFragment(msg));
            const cmtGuard = evaluateReplyGuard(msg, { shouldAudit: true, hasKnownTokenFragment });
            if (!cmtGuard.allowed || SENSITIVE_RE.test(msg) || hasLiveTok) {
              sendJson({
                ok: false,
                error: `安全审计拦截：评论包含疑似敏感凭据${hasLiveTok || cmtGuard.reason === 'token_fragment' ? '或会话令牌' : `（${cmtGuard.reason || 'sensitive_pattern'}）`}，已拒绝发送`,
              }, 403, { safeError: true });
              return true;
            }
          }
          const stickerId = String(body?.stickerId ?? '').trim();
          const stickerPath = stickerId ? resolveBiliStickerFilePath(stickerId) : '';
          if (stickerId && !stickerPath) {
            sendJson({ ok: false, error: `未找到表情包 ID: ${stickerId}` }, 400, { safeError: true });
            return true;
          }
          const r = await biliClient.sendComment({
            bvid: body?.bvid,
            oid: body?.oid,
            type: body?.type ?? 1,
            root: body?.root,
            parent: body?.parent,
            message: msg,
            imagePath: stickerPath,
            dailyLimit: bCfg.dailyCommentLimit,
          });
          const safeMsgSnippet = redactSensitiveText(redactKnownTokensOnly(msg.slice(0, 60)));
          log(`[bili] 哈基米发表 B 站评论 (${r.bvid || r.oid} rpid=${r.rpid}): ${safeMsgSnippet}`);
          appendActivity(`B站评论 → ${r.bvid || r.oid} (rpid=${r.rpid})：${safeMsgSnippet}`);
          sendJson(r);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      sendJson({ ok: false, error: '未知的 B 站智能体接口' }, 404);
      return true;
    }

    return false;
  };
}
