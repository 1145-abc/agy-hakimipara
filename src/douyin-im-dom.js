/**
 * 抖音网页版私信页 (`/chat?isPopup=1` 及内嵌私信抽屉) 选择器与 DOM/Fiber 提纯模块
 *
 * 兼容 2026 抖音 Web 私信页 CSS-Modules 驼峰类名 + 新 `data-e2e` 属性，并向下兼容旧版选择器：
 * - 会话项: `[data-e2e="conversation-item"]` (`conversationConversationItemwrapper`)
 * - 好友/群昵称: `[class*="ConversationItemtitle"]` (`conversationConversationItemtitle`)
 * - 消息气泡: `[data-e2e="msg-item-content"]`
 * - 输入框: `[data-e2e="msg-input"]`
 */

export const DOUYIN_IM_SELECTORS = Object.freeze({
  conversationItemPrimary: [
    '[data-e2e="conversation-item"]',
    '[class*="ConversationItemwrapper"]',
    '[class*="ConversationItemWrapper"]',
    '[class*="conversationItemWrapper"]',
  ],
  conversationItemFallback: [
    '[data-e2e="im-list"] li',
    '[class*="conversation-list"] [class*="item"]',
    '[class*="contact-list"] [class*="item"]',
  ],
  conversationItemContactExtras: [
    '[class*="share-panel"] li',
    '[data-e2e*="friend"]',
  ],
  conversationTitle: [
    '[data-e2e="conversation-item-title"]',
    '[data-e2e="conversation-title"]',
    '[data-e2e*="conversation-item-title"]',
    '[class*="ConversationItemtitle"]',
    '[class*="ConversationItemTitle"]',
    '[class*="conversationItemTitle"]',
    '[class*="Itemtitle"]:not([class*="sub"]):not([class*="Sub"])',
    '[class*="ItemTitle"]:not([class*="sub"]):not([class*="Sub"])',
    '[class*="nickname"]',
    '[class*="NickName"]',
    '[class*="name"]:not([class*="wrapper"]):not([class*="Wrapper"])',
  ],
  unreadBadge: [
    '[data-e2e*="unread"]',
    '[data-e2e*="badge"]',
    '[class*="unread"]',
    '[class*="Unread"]',
    '[class*="semi-badge-count"]',
    '[class*="badge"]',
    '[class*="Badge"]',
    '[class*="dot"]',
    '[class*="Dot"]',
    'sup',
  ],
  chatHeaderTitle: [
    '[data-e2e="msg-header-title"]',
    '[data-e2e="chat-header-title"]',
    '[data-e2e="conversation-header-title"]',
    '[data-e2e="im-header"] [class*="name"]',
    '[data-e2e="im-header"] [class*="title"]',
    '[class*="ChatHeader"] [class*="title"]',
    '[class*="ChatHeader"] [class*="Title"]',
    '[class*="MessageHeader"] [class*="title"]',
    '[class*="MessageHeader"] [class*="Title"]',
    '[class*="ConversationHeader"] [class*="title"]',
    '[class*="ConversationHeader"] [class*="Title"]',
    '[class*="Headertitle"]',
    '[class*="HeaderTitle"]',
    '[class*="headerTitle"]',
    '[class*="chat-header"] [class*="name"]',
    '[class*="chat-header"] [class*="title"]',
    '[class*="conversation-header"] [class*="name"]',
  ],
  messageListContainer: [
    '[data-e2e="msg-list"]',
    '[data-e2e*="message-list"]',
    '[data-e2e*="im-message"]',
    '[class*="MessageList"]',
    '[class*="MsgList"]',
    '[class*="messageList"]',
    '[class*="msgList"]',
    '[class*="message-list"]',
    '[class*="chat-content"]',
  ],
  messageItemPrimary: [
    '[data-e2e="msg-item-content"]',
    '[data-e2e="message-item-content"]',
  ],
  messageItemFallback: [
    '[data-e2e*="message-item"]',
    '[class*="MsgItemcontent"]',
    '[class*="MsgItemContent"]',
    '[class*="MessageItemcontent"]',
    '[class*="MessageItemContent"]',
    '[class*="message-item"]',
    '[class*="chat-item"]',
    '[class*="msg-item"]',
  ],
  messageInput: [
    '[data-e2e="msg-input"]',
    '[data-e2e="im-input"]',
    '[data-e2e="chat-input"]',
    '[class*="MsgInput"]',
    '[class*="msgInput"]',
    '[class*="ChatInput"]',
    '[class*="chatInput"]',
    '[data-e2e="im-input"] [contenteditable="true"]',
    '[class*="im"] textarea',
    '[class*="chat-input"] [contenteditable="true"]',
  ],
  messageSendButton: [
    '[data-e2e="msg-send-btn"]',
    '[data-e2e="im-send-btn"]',
    '[data-e2e*="send-btn"]',
    '[class*="SendBtn"]',
    '[class*="sendBtn"]',
    '[class*="send-btn"]',
  ],
  imEntry: [
    '[data-e2e="im-entry"]',
    '[aria-label*="私信"]',
    '[class*="im-entry"]',
    '[class*="ImEntry"]',
  ],
});

/**
 * 注入页面上下文的 React Fiber 元数据提取器（支持 `conversationId`、`secUid`、`unreadCount`、`isSelf`、`mentionsSelf`、`sharedVideoId`）。
 */
export const IM_FIBER_HELPERS_JS = `
  const extractSecUidFromStr = (raw) => {
    const s = String(raw || '').trim();
    if (!s) return '';
    const um = /\\/user\\/([A-Za-z0-9_-]{16,160})/i.exec(s);
    if (um) return um[1];
    if (/^MS4wLjABAAAA[A-Za-z0-9_-]{12,150}$/.test(s)) return s;
    return '';
  };
  const extractFiberMeta = (rootEl, selfNick = '') => {
    const meta = {
      conversationId: '',
      convType: '',
      secUid: '',
      senderName: '',
      peerName: '',
      mentionsSelf: false,
      sharedVideoId: '',
      unreadCount: null,
      isSelf: null,
    };
    if (!rootEl || typeof rootEl !== 'object') return meta;
    try {
      const userAnchor = rootEl.querySelector && rootEl.querySelector('a[href*="/user/"]');
      if (userAnchor) meta.secUid = extractSecUidFromStr(userAnchor.getAttribute('href') || userAnchor.href || '');
      const vidAnchor = rootEl.querySelector && rootEl.querySelector('a[href*="/video/"]');
      if (vidAnchor) {
        const vm = /\\/video\\/(\\d{15,24})/.exec(vidAnchor.getAttribute('href') || vidAnchor.href || '');
        if (vm) meta.sharedVideoId = vm[1];
      }
    } catch {}

    const seenObj = new WeakSet();
    const queue = [];
    let cur = rootEl;
    for (let d = 0; cur && d < 5; d += 1, cur = cur.parentElement) {
      let keys = [];
      try { keys = Object.keys(cur); } catch {}
      for (const k of keys) {
        if (k.startsWith('__reactProps$')) {
          if (cur[k] && typeof cur[k] === 'object') queue.push(cur[k]);
        } else if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
          let fib = cur[k];
          for (let f = 0; fib && f < 10; f += 1, fib = fib.return) {
            if (fib.memoizedProps && typeof fib.memoizedProps === 'object') queue.push(fib.memoizedProps);
          }
        }
      }
    }

    let visited = 0;
    while (queue.length && visited < 64) {
      const obj = queue.shift();
      if (!obj || typeof obj !== 'object' || obj.nodeType || obj.$$typeof || seenObj.has(obj)) continue;
      seenObj.add(obj);
      visited += 1;
      let entries = [];
      try { entries = Object.entries(obj); } catch { continue; }
      for (const [k, v] of entries) {
        if (v == null || typeof v === 'function') continue;
        if (typeof v === 'string') {
          if (!meta.conversationId && /^0:[12]:[0-9:_-]{3,80}$/.test(v)) meta.conversationId = v;
          if (!meta.secUid && /(?:sec_?uid|uid|author|peer|sender|participant)/i.test(k)) {
            const su = extractSecUidFromStr(v);
            if (su) meta.secUid = su;
          }
          if (!meta.senderName && /^(?:senderName|senderNickName|nickName|nickname)$/.test(k) && v.trim().length <= 40) {
            meta.senderName = v.trim();
          }
          if (!meta.peerName && /^(?:peerName|conversationName|groupName|title|name|nickName|nickname)$/.test(k) && v.trim().length <= 45) {
            meta.peerName = v.trim();
          }
          if (meta.isSelf === null && /^(?:direction|msgDirection)$/i.test(k)) {
            if (/^(?:out|outgoing|send|self)$/i.test(v)) meta.isSelf = true;
            else if (/^(?:in|incoming|receive|peer|other)$/i.test(v)) meta.isSelf = false;
          }
          if (!meta.sharedVideoId && /^(?:awemeId|aweme_id|itemId|item_id|videoId|video_id)$/.test(k) && /^\\d{15,24}$/.test(v)) {
            meta.sharedVideoId = v;
          }
          if (!meta.sharedVideoId && /^(?:content|rawContent|ext)$/.test(k) && v.startsWith('{') && v.length < 8000) {
            const am = /"(?:aweme_id|awemeId|item_id|itemId)"\\s*:\\s*"?(\\d{15,24})"?/.exec(v);
            if (am) meta.sharedVideoId = am[1];
          }
        } else if (typeof v === 'number' && Number.isFinite(v)) {
          if (/^(?:unreadCount|unread_count|unread|badgeCount|mentionUnreadCount)$/.test(k) && v >= 0 && v <= 99999) {
            meta.unreadCount = meta.unreadCount === null ? v : Math.max(meta.unreadCount, v);
          }
        } else if (typeof v === 'boolean') {
          if ((k === 'isMentioned' || k === 'mentionedMe' || k === 'atMe') && v === true) meta.mentionsSelf = true;
          if (meta.isSelf === null && /^(?:isSelf|isMe|fromMe|isMine|isSendByMe|isSender)$/.test(k)) meta.isSelf = v;
        } else if (Array.isArray(v)) {
          if (/mention|at_?user|atList/i.test(k) && v.length > 0) {
            if (!selfNick) {
              meta.mentionsSelf = true;
            } else {
              for (const it of v.slice(0, 10)) {
                const sTxt = typeof it === 'string' ? it : JSON.stringify(it || '');
                if (sTxt.includes(selfNick)) meta.mentionsSelf = true;
              }
            }
          } else {
            for (const it of v.slice(0, 4)) if (it && typeof it === 'object') queue.push(it);
          }
        } else if (typeof v === 'object' && !v.nodeType && !v.$$typeof) {
          queue.push(v);
        }
      }
    }

    if (meta.conversationId.startsWith('0:1:')) meta.convType = 'private';
    else if (meta.conversationId.startsWith('0:2:')) meta.convType = 'group';

    if (!meta.mentionsSelf) {
      const rawTxt = String(rootEl.innerText || rootEl.textContent || '');
      if (selfNick && rawTxt.includes('@' + selfNick)) meta.mentionsSelf = true;
      else if (rootEl.querySelector && rootEl.querySelector('[class*="mention-self"], [class*="MentionSelf"], [data-e2e*="mention-me"]')) meta.mentionsSelf = true;
    }
    return meta;
  };
`;

/**
 * 构建注入页面上下文的抖音私信 DOM 辅助函数脚本（统一供联系人读取、未读巡检、发私信复用）。
 */
export function buildDouyinImDomHelpersJs() {
  return `
    ${IM_FIBER_HELPERS_JS}
    const DY_IM_SEL = ${JSON.stringify(DOUYIN_IM_SELECTORS)};

    const cleanConversationBaseName = (raw) => String(raw || '')
      .replace(/\\s*[（(]\\d{1,5}[)）]\\s*$/, '')
      .replace(/\\s+/g, ' ')
      .trim();

    const isVisibleRect = (el, minW = 1, minH = 1) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const r = el.getBoundingClientRect();
      if (!(r.width >= minW && r.height >= minH)) return false;
      try {
        const win = el.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
        const cs = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle(el) : null;
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity ?? 1) <= 0)) return false;
      } catch {}
      return true;
    };

    const dedupeOuterNodes = (nodes) => nodes.filter(
      (el) => !nodes.some((anc) => anc !== el && typeof anc.contains === 'function' && anc.contains(el))
    );

    const dedupeInnerNodes = (nodes) => nodes.filter(
      (el) => !nodes.some((child) => child !== el && typeof el.contains === 'function' && el.contains(child))
    );

    const queryAllNodes = (selectorList, root = document) => {
      const sel = Array.isArray(selectorList) ? selectorList.join(', ') : String(selectorList || '');
      if (!sel || !root || typeof root.querySelectorAll !== 'function') return [];
      const out = [];
      const roots = [root];
      try {
        for (const f of root.querySelectorAll('iframe')) {
          try {
            const sub = f && f.contentWindow && f.contentWindow.document;
            if (sub && typeof sub.querySelectorAll === 'function' && !roots.includes(sub)) roots.push(sub);
          } catch {}
        }
      } catch {}
      for (const r of roots) {
        try {
          for (const el of r.querySelectorAll(sel)) {
            if (!out.includes(el)) out.push(el);
          }
        } catch {}
      }
      return out;
    };

    const extractConversationTitle = (row, fm = null) => {
      if (!row) return { name: '', baseName: '' };
      let picked = '';
      for (const sel of DY_IM_SEL.conversationTitle) {
        let node = null;
        try { node = row.querySelector(sel); } catch {}
        if (!node) continue;
        const line = String(node.innerText || node.textContent || '')
          .split('\\n')[0]
          .replace(/\\s+/g, ' ')
          .trim();
        if (line && line.length <= 50) {
          picked = line;
          break;
        }
      }
      if (!picked && fm && fm.peerName) {
        picked = String(fm.peerName).replace(/\\s+/g, ' ').trim();
      }
      if (!picked) {
        picked = String(row.innerText || row.textContent || '')
          .split('\\n')[0]
          .replace(/\\s+/g, ' ')
          .trim();
      }
      if (picked.length > 50) picked = '';
      return {
        name: picked,
        baseName: cleanConversationBaseName(picked),
      };
    };

    const scanConversationRows = ({ includeContactExtras = false, minSize = 4, selfNick = '' } = {}) => {
      let raw = queryAllNodes(DY_IM_SEL.conversationItemPrimary)
        .filter((el) => isVisibleRect(el, minSize, minSize));
      if (!raw.length) {
        const fbSels = includeContactExtras
          ? DY_IM_SEL.conversationItemFallback.concat(DY_IM_SEL.conversationItemContactExtras)
          : DY_IM_SEL.conversationItemFallback;
        raw = queryAllNodes(fbSels)
          .filter((el) => isVisibleRect(el, minSize, minSize));
      }
      const uniqueRows = dedupeOuterNodes(raw);
      return uniqueRows.map((el) => {
        const fm = extractFiberMeta(el, selfNick);
        const { name, baseName } = extractConversationTitle(el, fm);
        const convType = fm.convType || (/\\s*[（(]\\d{1,5}[)）]\\s*$/.test(name) ? 'group' : '');
        return {
          el,
          rect: el.getBoundingClientRect(),
          name,
          baseName,
          ...fm,
          convType,
        };
      });
    };

    const activateImElement = (el, { scroll = true } = {}) => {
      if (!el) return { ok: false, x: 0, y: 0 };
      if (scroll && typeof el.scrollIntoView === 'function') {
        try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch {}
      }
      const r = typeof el.getBoundingClientRect === 'function'
        ? el.getBoundingClientRect()
        : { left: 0, top: 0, width: 0, height: 0 };
      const cx = Math.round((Number(r.left) || 0) + Math.max(2, Number(r.width) || 0) / 2);
      const cy = Math.round((Number(r.top) || 0) + Math.max(2, Number(r.height) || 0) / 2);
      const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
      const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
      const viewObj = (win && typeof win.Window === 'function' && win instanceof win.Window) ? win : undefined;
      const PtrCtor = (win && typeof win.PointerEvent === 'function')
        ? win.PointerEvent
        : (typeof PointerEvent === 'function' ? PointerEvent : null);
      const MouseCtor = (win && typeof win.MouseEvent === 'function')
        ? win.MouseEvent
        : (typeof MouseEvent === 'function' ? MouseEvent : null);

      const emitPtr = (type, buttons, detail = 1) => {
        if (typeof el.dispatchEvent !== 'function') return;
        const init = {
          bubbles: true,
          cancelable: true,
          composed: true,
          ...(viewObj ? { view: viewObj } : {}),
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons,
          detail,
          clientX: cx,
          clientY: cy,
          screenX: cx,
          screenY: cy,
        };
        try {
          if (PtrCtor) {
            el.dispatchEvent(new PtrCtor(type, init));
            return;
          }
        } catch {}
        try {
          if (MouseCtor) {
            el.dispatchEvent(new MouseCtor(type, init));
            return;
          }
        } catch {}
        try { el.dispatchEvent({ type, ...init }); } catch {}
      };

      const emitMouse = (type, buttons, detail = 1) => {
        if (typeof el.dispatchEvent !== 'function') return;
        const init = {
          bubbles: true,
          cancelable: true,
          composed: true,
          ...(viewObj ? { view: viewObj } : {}),
          button: 0,
          buttons,
          detail,
          clientX: cx,
          clientY: cy,
          screenX: cx,
          screenY: cy,
        };
        try {
          if (MouseCtor) {
            el.dispatchEvent(new MouseCtor(type, init));
            return;
          }
        } catch {}
        try { el.dispatchEvent({ type, ...init }); } catch {}
      };

      emitPtr('pointerover', 0, 0);
      emitMouse('mouseover', 0, 0);
      emitPtr('pointerdown', 1, 1);
      emitMouse('mousedown', 1, 1);
      emitPtr('pointerup', 0, 1);
      emitMouse('mouseup', 0, 1);
      if (typeof el.click === 'function') {
        try { el.click(); } catch {}
      } else {
        emitMouse('click', 0, 1);
      }
      return { ok: true, x: cx, y: cy };
    };

    const waitForConversationRows = async ({ includeContactExtras = false, minSize = 4, selfNick = '', maxWaitMs = 2000 } = {}) => {
      let rows = scanConversationRows({ includeContactExtras, minSize, selfNick });
      if (rows.length) return rows;
      const entry = queryAllNodes(DY_IM_SEL.imEntry)[0];
      const onChatRoute = /^\\/chat(?:\\/|$)/i.test(String(typeof location !== 'undefined' ? location.pathname || '' : ''));
      if (entry && !onChatRoute) {
        activateImElement(entry, { scroll: false });
      }
      const waitBudget = Math.max(0, Number(maxWaitMs) || 0);
      if (waitBudget <= 0) return rows;
      const deadline = Date.now() + waitBudget;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 260));
        rows = scanConversationRows({ includeContactExtras, minSize, selfNick });
        if (rows.length) return rows;
      }
      return rows;
    };

    const matchConversationName = (rowInfo, targetName) => {
      const want = String(targetName || '').trim();
      if (!want || !rowInfo?.name) return false;
      if (rowInfo.name === want) return true;
      const wantBase = cleanConversationBaseName(want);
      return Boolean(wantBase && rowInfo.baseName && rowInfo.baseName === wantBase);
    };

    const detectRowUnread = (row, fm = null) => {
      let hasUnread = false;
      let unreadCount = 0;
      if (fm && typeof fm.unreadCount === 'number' && fm.unreadCount > 0) {
        hasUnread = true;
        unreadCount = Math.max(unreadCount, fm.unreadCount);
      }
      if (!row || typeof row.querySelectorAll !== 'function') {
        return { hasUnread, unreadCount };
      }
      const badgeSel = DY_IM_SEL.unreadBadge.join(', ');
      let badgeNodes = [];
      try { badgeNodes = Array.from(row.querySelectorAll(badgeSel)); } catch {}
      for (const b of badgeNodes) {
        if (!isVisibleRect(b, 3, 3)) continue;
        const br = b.getBoundingClientRect();
        const bTxt = String(b.innerText || b.textContent || '').replace(/\\s+/g, '').trim();
        if (/^\\d+\\+?$/.test(bTxt)) {
          const num = parseInt(bTxt, 10);
          if (num > 0) {
            hasUnread = true;
            unreadCount = Math.max(unreadCount, num);
          }
        } else if (bTxt === '...' || bTxt === '…') {
          hasUnread = true;
          unreadCount = Math.max(unreadCount, 1);
        } else if (!bTxt) {
          const hasMediaChild = Boolean(
            (b.children && b.children.length > 0)
            || (b.querySelector && b.querySelector('img, svg, picture, canvas, video'))
          );
          const attrTag = String((b.className || '') + ' ' + (b.getAttribute?.('data-e2e') || ''));
          if (!hasMediaChild && br.width <= 22 && br.height <= 22 && /(?:unread|dot|badge[-_]?count|red)/i.test(attrTag)) {
            hasUnread = true;
            unreadCount = Math.max(unreadCount, 1);
          }
        }
      }
      return { hasUnread, unreadCount };
    };

    const readActiveChatHeader = (sidebarRight = 0) => {
      const candidates = queryAllNodes(DY_IM_SEL.chatHeaderTitle);
      for (const hEl of candidates) {
        if (!isVisibleRect(hEl, 4, 4)) continue;
        const hr = hEl.getBoundingClientRect();
        if (sidebarRight > 0 && hr.left < sidebarRight - 28) continue;
        if (hEl.closest && hEl.closest('[data-e2e="conversation-item"], [data-e2e="msg-item-content"]')) continue;
        const hTxt = String(hEl.innerText || hEl.textContent || '')
          .split('\\n')[0]
          .replace(/\\s+/g, ' ')
          .trim();
        if (hTxt && hTxt.length <= 60) {
          return { text: hTxt, baseText: cleanConversationBaseName(hTxt) };
        }
      }
      return { text: '', baseText: '' };
    };

    const isChatHeaderMatching = (headerInfo, expectedName) => {
      const hTxt = String(headerInfo?.text || '').trim();
      const exp = String(expectedName || '').trim();
      if (!hTxt || !exp) return true;
      if (hTxt === exp || hTxt.includes(exp) || exp.includes(hTxt)) return true;
      const hBase = cleanConversationBaseName(hTxt);
      const eBase = cleanConversationBaseName(exp);
      return Boolean(hBase && eBase && (hBase === eBase || hBase.includes(eBase) || eBase.includes(hBase)));
    };

    const openConversationRow = async (
      rowInfo,
      { expectedName = '', sidebarRight = 0, settleMs = 300, maxWaitMs = 1100 } = {},
    ) => {
      const el = rowInfo?.el || rowInfo;
      if (!el) {
        return { headerInfo: { text: '', baseText: '' }, headerMatched: false, clickX: 0, clickY: 0, canCdpClick: false };
      }
      const want = String(expectedName || rowInfo?.name || '').trim();
      const prevHeader = readActiveChatHeader(sidebarRight);
      const alreadyMatched = Boolean(prevHeader.text && want && isChatHeaderMatching(prevHeader, want));
      const pt = activateImElement(el, { scroll: true });
      let canCdpClick = pt.x > 0 && pt.y > 0;
      try {
        const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
        if (canCdpClick && doc && typeof doc.elementFromPoint === 'function') {
          const topEl = doc.elementFromPoint(pt.x, pt.y);
          if (topEl && topEl !== el && !(typeof el.contains === 'function' && el.contains(topEl))) {
            canCdpClick = false;
          }
        }
      } catch {}

      if (!want || alreadyMatched) {
        await new Promise((r) => setTimeout(r, Math.max(120, Number(settleMs) || 300)));
        const curHeader = readActiveChatHeader(sidebarRight);
        const okMatch = !(want && curHeader.text && curHeader.text.length <= 55 && !isChatHeaderMatching(curHeader, want));
        return {
          headerInfo: curHeader,
          headerMatched: okMatch,
          clickX: pt.x,
          clickY: pt.y,
          canCdpClick,
        };
      }

      const startAt = Date.now();
      const deadline = startAt + Math.max(360, Number(maxWaitMs) || 1100);
      let retriedTitleNode = false;
      let curHeader = readActiveChatHeader(sidebarRight);
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 110));
        curHeader = readActiveChatHeader(sidebarRight);
        if (curHeader.text && isChatHeaderMatching(curHeader, want)) {
          await new Promise((r) => setTimeout(r, 200));
          curHeader = readActiveChatHeader(sidebarRight);
          return {
            headerInfo: curHeader,
            headerMatched: true,
            clickX: pt.x,
            clickY: pt.y,
            canCdpClick,
          };
        }
        if (!curHeader.text && Date.now() - startAt >= 520) {
          return {
            headerInfo: curHeader,
            headerMatched: true,
            clickX: pt.x,
            clickY: pt.y,
            canCdpClick,
          };
        }
        if (!retriedTitleNode && Date.now() - startAt >= 420 && typeof el.querySelector === 'function') {
          retriedTitleNode = true;
          try {
            const titleNode = el.querySelector(DY_IM_SEL.conversationTitle.join(', '));
            if (titleNode && titleNode !== el && isVisibleRect(titleNode, 4, 4)) {
              activateImElement(titleNode, { scroll: false });
            }
          } catch {}
        }
      }
      const finalMatched = !(curHeader.text && curHeader.text.length <= 55 && !isChatHeaderMatching(curHeader, want));
      return {
        headerInfo: curHeader,
        headerMatched: finalMatched,
        clickX: pt.x,
        clickY: pt.y,
        canCdpClick,
      };
    };

    const classifyMessageFromMe = (mn, mfm, paneLeft, paneRight, selfNick = '') => {
      if (mfm && typeof mfm.isSelf === 'boolean') return mfm.isSelf;
      if (selfNick && mfm?.senderName && mfm.senderName === selfNick) return true;

      const mr = mn.getBoundingClientRect();
      let cur = mn;
      for (let depth = 0; cur && depth < 6; depth += 1, cur = cur.parentElement) {
        if (depth > 0 && cur.querySelectorAll) {
          try {
            if (cur.querySelectorAll('[data-e2e="msg-item-content"]').length > 1) break;
          } catch {}
        }
        const cls = String(cur.className || '');
        const e2e = String(cur.getAttribute?.('data-e2e') || '');
        const tag = cls + ' ' + e2e;
        if (/(?:^|[-_\\s])(?:self|mine|me|right|reverse|outgoing)(?:$|[-_\\s])|isSelf|isMe|fromMe|ItemRight|itemRight|RowRight|rowRight|MsgRight|msgRight|Reverse/.test(tag)) {
          return true;
        }
        if (/(?:^|[-_\\s])(?:other|peer|left|incoming)(?:$|[-_\\s])|isOther|isPeer|ItemLeft|itemLeft|RowLeft|rowLeft|MsgLeft|msgLeft/.test(tag)) {
          return false;
        }
        try {
          const win = cur.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
          const cs = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle(cur) : null;
          if (cs) {
            if (cs.flexDirection === 'row-reverse' || cs.justifyContent === 'flex-end' || cs.alignSelf === 'flex-end') {
              return true;
            }
          }
        } catch {}
        if (cur.querySelectorAll && depth >= 1) {
          try {
            const avatars = cur.querySelectorAll('img, [class*="avatar"], [class*="Avatar"]');
            for (const av of avatars) {
              if (mn.contains(av)) continue;
              const ar = av.getBoundingClientRect();
              if (ar.width >= 18 && ar.width <= 68 && ar.height >= 18 && ar.height <= 68) {
                if (ar.left >= mr.right - 8) return true;
                if (ar.right <= mr.left + 8) return false;
              }
            }
          } catch {}
        }
      }

      const leftGap = Math.max(0, mr.left - paneLeft);
      const rightGap = Math.max(0, paneRight - mr.right);
      return leftGap > rightGap + 32;
    };

    const scanActiveChatMessages = ({ sidebarRight = 0, selfNick = '' } = {}) => {
      let msgNodes = queryAllNodes(DY_IM_SEL.messageItemPrimary)
        .filter((el) => isVisibleRect(el, 10, 12));
      if (msgNodes.length) {
        msgNodes = dedupeInnerNodes(msgNodes);
      } else {
        const fb = queryAllNodes(DY_IM_SEL.messageItemFallback)
          .filter((el) => isVisibleRect(el, 10, 12));
        msgNodes = dedupeOuterNodes(fb);
      }
      if (sidebarRight > 0) {
        msgNodes = msgNodes.filter((el) => el.getBoundingClientRect().left >= sidebarRight - 24);
      }
      if (!msgNodes.length) return [];

      let paneLeft = sidebarRight > 0 ? sidebarRight : 0;
      let paneRight = typeof innerWidth === 'number' && innerWidth > paneLeft + 180 ? innerWidth : paneLeft + 640;
      const containers = queryAllNodes(DY_IM_SEL.messageListContainer)
        .filter((el) => isVisibleRect(el, 180, 80));
      for (const c of containers) {
        const cr = c.getBoundingClientRect();
        if (sidebarRight > 0 && cr.right <= sidebarRight + 40) continue;
        paneLeft = Math.max(sidebarRight, cr.left);
        paneRight = Math.max(paneLeft + 200, cr.right);
        break;
      }

      const msgs = [];
      for (const mn of msgNodes.slice(-16)) {
        const mr = mn.getBoundingClientRect();
        if (mr.height < 12 || mr.width < 10) continue;
        const mfm = extractFiberMeta(mn, selfNick);
        let txt = String(mn.innerText || mn.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!txt && mfm.sharedVideoId) txt = '[分享抖音视频]';
        if (!txt || (/^(?:\\d{1,2}:\\d{2}|昨天|前天|星期[一二三四五六日天]|\\d{1,2}月\\d{1,2}日)/.test(txt) && txt.length <= 16)) {
          continue;
        }
        const fromMe = classifyMessageFromMe(mn, mfm, paneLeft, paneRight, selfNick);
        msgs.push({
          fromMe,
          text: txt.slice(0, 220),
          senderName: mfm.senderName || '',
          secUid: mfm.secUid || '',
          mentionsSelf: Boolean(mfm.mentionsSelf),
          sharedVideoId: mfm.sharedVideoId || '',
        });
      }
      return msgs;
    };

    const resolveEditableInput = (sidebarRight = 0) => {
      const candidates = queryAllNodes(DY_IM_SEL.messageInput).filter((el) => isVisibleRect(el, 20, 12));
      for (const node of candidates) {
        const nr = node.getBoundingClientRect();
        if (sidebarRight > 0 && nr.right <= sidebarRight + 20) continue;
        const tag = String(node.tagName || '').toUpperCase();
        const ce = String(node.getAttribute?.('contenteditable') || '').toLowerCase();
        if (tag === 'TEXTAREA' || tag === 'INPUT' || node.isContentEditable || ce === 'true' || ce === 'plaintext-only') {
          return node;
        }
        if (typeof node.querySelector === 'function') {
          const inner = node.querySelector('[contenteditable="true"], [contenteditable="plaintext-only"], textarea, input[type="text"], [role="textbox"]');
          if (inner && isVisibleRect(inner, 10, 10)) return inner;
        }
        return node;
      }
      return null;
    };

    const focusEditableInput = (el) => {
      if (!el) return false;
      try { activateImElement(el, { scroll: false }); } catch {}
      try { if (typeof el.focus === 'function') el.focus(); } catch {}
      try {
        const doc = el.ownerDocument || document;
        const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
        const tag = String(el.tagName || '').toUpperCase();
        if (tag !== 'TEXTAREA' && tag !== 'INPUT' && win && typeof win.getSelection === 'function' && typeof doc.createRange === 'function') {
          const range = doc.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          const sel = win.getSelection();
          if (sel) {
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
      } catch {}
      return true;
    };

    const readEditableInputDraft = (el) => {
      if (!el) return '';
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'TEXTAREA' || tag === 'INPUT') {
        return String(el.value || '').replace(/[\\u200B-\\u200D\\uFEFF]/g, '').trim();
      }
      try {
        if (typeof el.cloneNode === 'function') {
          const clone = el.cloneNode(true);
          if (clone.querySelectorAll) {
            for (const ph of clone.querySelectorAll('[data-slate-placeholder], [data-placeholder], [class*="placeholder"], [class*="Placeholder"]')) {
              if (ph.getAttribute?.('contenteditable') === 'false' || ph.hasAttribute?.('data-slate-placeholder') || ph.getAttribute?.('aria-hidden') === 'true') {
                ph.remove();
              }
            }
          }
          return String(clone.innerText || clone.textContent || '')
            .replace(/[\\u200B-\\u200D\\uFEFF]/g, '')
            .trim();
        }
      } catch {}
      return String(el.innerText || el.textContent || '')
        .replace(/[\\u200B-\\u200D\\uFEFF]/g, '')
        .trim();
    };

    const clickMsgSendButton = (sidebarRight = 0) => {
      const primaryBtns = queryAllNodes(DY_IM_SEL.messageSendButton).filter((b) => isVisibleRect(b, 12, 12));
      for (const btn of primaryBtns) {
        if (sidebarRight > 0 && btn.getBoundingClientRect().right <= sidebarRight + 20) continue;
        if (btn.disabled || btn.getAttribute?.('aria-disabled') === 'true') continue;
        activateImElement(btn, { scroll: false });
        return true;
      }
      const allBtns = queryAllNodes('button, [role="button"]').filter((b) => isVisibleRect(b, 16, 14));
      for (const btn of allBtns) {
        if (sidebarRight > 0 && btn.getBoundingClientRect().right <= sidebarRight + 20) continue;
        if (btn.disabled || btn.getAttribute?.('aria-disabled') === 'true') continue;
        const label = String(btn.innerText || btn.textContent || '').replace(/\\s+/g, ' ').trim();
        if (/^发送(?:\\s*\\([sS]\\))?$/.test(label)) {
          activateImElement(btn, { scroll: false });
          return true;
        }
      }
      return false;
    };
  `;
}
