/**
 * OneBot 事件统一分发模块 (src/events/onebot-dispatch.js)
 *
 * 将桥接主程序对 `OneBotClient` 的消息、通知、元事件与连接生命周期监听统一收口至此模块，
 * 通过显式传入的 `ctx` 上下文与主流程解耦。
 */

/**
 * 为 OneBotClient 实例挂载消息、群通知、心跳状态与重连事件监听器。
 * @param {import('../onebot-client.js').OneBotClient} bot
 * @param {object} ctx
 */
export function attachOneBotEventDispatch(bot, ctx) {
  const {
    getCfg,
    handleIncoming,
    handlePokeNotice,
    handleGroupBanNotice,
    handleGroupIncreaseNotice,
    handleRecallNotice,
    handleRequestEvent,
    noteUpstreamPacket,
    noteReceiveHealth,
    reportOnebotHealth,
    onebotHealth,
    runtimeMetrics,
    pollOnebotStatus,
    getSelfUserId,
    setSelfUserId,
    setSelfIdentity,
    onOnebotConnected,
    log,
  } = ctx;

  const eventFromMatchedPeer = (event) => (
    typeof bot?.isEventPeerMatched !== 'function'
    || bot.isEventPeerMatched(event?._peer, event)
  );

  bot.onPrivateMessage(async (event) => {
    if (!eventFromMatchedPeer(event)) return;
    if (String(event?.user_id ?? '') === String(event?.self_id ?? '')) return;
    try {
      await handleIncoming('private', event.user_id, event, getCfg());
    } catch (error) {
      log?.('处理私聊消息出错:', error?.message ?? error);
    }
  });

  bot.onGroupMessage(async (event) => {
    if (!eventFromMatchedPeer(event)) return;
    if (
      String(event?.sender?.user_id ?? '') === String(event?.self_id ?? '')
      || String(event?.user_id ?? '') === String(event?.self_id ?? '')
    ) {
      return;
    }
    try {
      await handleIncoming('group', event.group_id, event, getCfg(), { liveOneBot: true });
    } catch (error) {
      log?.('处理群消息出错:', error?.message ?? error);
    }
  });

  bot.onNotice('notify', async (event) => {
    if (!eventFromMatchedPeer(event)) return;
    try {
      await handlePokeNotice(event);
    } catch (error) {
      log?.('处理拍一拍事件出错:', error?.message ?? error);
    }
  });

  bot.onNotice('group_ban', (event) => {
    if (!eventFromMatchedPeer(event)) return;
    try {
      handleGroupBanNotice(event);
    } catch (error) {
      log?.('处理群禁言事件出错:', error?.message ?? error);
    }
  });

  bot.onNotice('group_increase', async (event) => {
    if (!eventFromMatchedPeer(event)) return;
    try {
      await handleGroupIncreaseNotice(event);
    } catch (error) {
      log?.('处理新人入群事件出错:', error?.message ?? error);
    }
  });

  for (const noticeType of ['group_recall', 'friend_recall']) {
    bot.onNotice(noticeType, async (event) => {
      if (!eventFromMatchedPeer(event)) return;
      try {
        handleRecallNotice({ ...event, notice_type: noticeType });
      } catch (error) {
        log?.('处理撤回事件出错:', error?.message ?? error);
      }
    });
  }

  bot.onEvent((event) => {
    if (!eventFromMatchedPeer(event)) return;
    const post = event?.post_type;
    noteUpstreamPacket?.(
      post
        ? `${post}${event.notice_type ? `/${event.notice_type}` : ''}${event.request_type ? `/${event.request_type}` : ''}${event.meta_event_type ? `/${event.meta_event_type}` : ''}${event.message_type ? `/${event.message_type}` : ''}`
        : 'event',
    );
    if (event?.self_id != null && !getSelfUserId?.()) {
      setSelfUserId?.(String(event.self_id));
    }
    if (post === 'request' && typeof handleRequestEvent === 'function') {
      Promise.resolve(handleRequestEvent(event)).catch((error) => {
        log?.('处理入群/好友申请事件出错:', error?.message ?? error);
      });
    }
    if (post === 'meta_event' && event?.meta_event_type === 'heartbeat') {
      if (typeof event.status?.good === 'boolean') noteReceiveHealth?.(event.status.good, 'heartbeat');
      if (typeof event.status?.online === 'boolean') onebotHealth.accountOnline = event.status.online;
      reportOnebotHealth?.();
    }
  });

  bot.onBotStatus((event) => {
    if (!eventFromMatchedPeer(event)) return;
    noteUpstreamPacket?.('notice/bot_status');
    const sub = String(event?.sub_type ?? '');
    onebotHealth.accountOnline = sub === 'online';
    log?.(
      sub === 'offline'
        ? '⚠️ OneBot 报告 QQ 账号已离线（bot_status: offline）'
        : '✅ OneBot 报告 QQ 账号已上线（bot_status: online）',
    );
  });

  let lastOnebotOpenAt = 0;

  bot.on('open', (info) => {
    const openEpoch = Number(bot?._connectionEpoch ?? 0);
    const openSock = typeof bot?._pickActionSocket === 'function' ? bot._pickActionSocket() : null;
    const openPeerId = String(info?.peerId || bot?.getActivePeerIdentity?.()?.peerId || '');
    const cfg = getCfg();
    lastOnebotOpenAt = Date.now();
    onebotHealth.connected = true;
    if (typeof onebotHealth.hint === 'string' && onebotHealth.hint.includes('疑似 Access Token')) {
      onebotHealth.hint = null;
    }
    runtimeMetrics?.noteOneBotOpen?.();
    const modeDesc = info?.mode === 'ws-reverse'
      ? `反向 WebSocket 连入 (${info.path || cfg.onebot.reversePath}${info.selfId ? `, QQ=${info.selfId}` : ''})`
      : `${bot.url || cfg.onebot.wsUrl}`;
    log?.(`✅ OneBot 机器人已连接：${modeDesc}`);
    void pollOnebotStatus?.();
    onOnebotConnected?.();
    bot.getLoginInfo({ timeoutMs: 6000 })
      .then((login) => {
        if (Number(bot?._connectionEpoch ?? 0) !== openEpoch) return;
        if (openSock && typeof bot?._pickActionSocket === 'function' && bot._pickActionSocket() !== openSock) return;
        if (openPeerId && bot?.getActivePeerIdentity?.()?.peerId && bot.getActivePeerIdentity().peerId !== openPeerId) return;
        const loginUid = login?.user_id != null ? String(login.user_id).trim() : '';
        const handSelf = String(info?.selfId || '').trim();
        if (handSelf && loginUid && handSelf !== loginUid) return;
        if (login?.nickname) {
          setSelfIdentity?.(String(login.nickname));
          log?.(`机器人账号已识别: ${login.nickname} (${login.user_id ?? ''})`);
        }
        if (loginUid) setSelfUserId?.(loginUid);
      })
      .catch(() => {});
  });

  bot.on('close', (info) => {
    const cfg = getCfg();
    onebotHealth.connected = Boolean(bot.isConnected);
    if (!onebotHealth.connected) {
      const aliveMs = lastOnebotOpenAt > 0 ? Date.now() - lastOnebotOpenAt : -1;
      const codeNum = Number(info?.code);
      const isQuickAuthDrop = aliveMs >= 0 && aliveMs <= 3000 && [1005, 1006, 1008, 4001, 4003].includes(codeNum);
      if (isQuickAuthDrop) {
        const hint = `连上即被断开（code=${info?.code ?? '?'}），疑似 Access Token 与机器人端不一致，请前往「机器人接入」核对 Token 或重新一键导入配置`;
        onebotHealth.hint = hint;
        log?.(`⚠️ OneBot ${hint}`);
      } else {
        log?.(
          `OneBot 连接已断开（code=${info?.code ?? '?'}）${cfg.onebot?.mode === 'ws-reverse' ? '，等待机器人重连…' : '，自动重连中…'}`,
        );
      }
    }
  });

  bot.on('error', (error) => {
    const detail = error && typeof error === 'object'
      ? [error.code, error.message].filter(Boolean).join(' | ')
      : String(error ?? '');
    log?.(`OneBot 连接提示：${detail || '(无详情)'}`);
  });
}
