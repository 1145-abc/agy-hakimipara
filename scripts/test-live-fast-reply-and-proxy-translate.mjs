import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { Duplex } from 'node:stream';
import vm from 'node:vm';

import { AgyApiClient } from '../src/agy-client.js';
import { createMuxAndNoticeRuntime } from '../src/bridge/mux-and-notice-runtime.js';
import {
  createSessionsAndLiveRoutes,
  translateThinkingMultiProvider,
} from '../src/routes/sessions-and-live.js';
import { buildMcpConsoleHtml } from '../src/mcp-console-app.js';

test('FastReplyLive-1: AgyApiClient.emitLive 自动继承精确 turnId 并同步写入历史与订阅流', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-fast-live-'));
  try {
    const keyMap = new Map([['sid-1', 'qq:group:987654']]);
    const client = new AgyApiClient({
      backendMode: 'agy-cli',
      workspaceDir: tmpDir,
      stateFile: path.join(tmpDir, 'agy-sessions.json'),
      resolveKey: (sid) => keyMap.get(sid) || '',
      spawnImpl: () => { throw new Error('not used'); },
    });

    const received = [];
    const unsub = client.subscribeLive((ev) => received.push(ev));

    const session = client._ensureSessionRecord('sid-1');
    session.activeTurn = { turnId: 't-sid-1-1-abc', turnNumber: 1 };
    session.lastTurnId = 't-sid-1-1-abc';

    const duringTurn = client.emitLive({
      type: 'fast_reply',
      sessionId: 'sid-1',
      entries: ['第一条流式气泡'],
      streamed: true,
    });
    assert.equal(duringTurn.turnId, 't-sid-1-1-abc');
    assert.equal(duringTurn.key, 'qq:group:987654');

    // 模拟 _runTurn.finally 清空 activeTurn 后，单轮极速发送/尾气泡仍能回退命中 lastTurnId
    session.activeTurn = null;
    const afterTurn = client.emitLive({
      type: 'fast_reply',
      sessionId: 'sid-1',
      text: '第二条收尾气泡',
      streamed: false,
    });
    assert.equal(afterTurn.turnId, 't-sid-1-1-abc');

    const hist = client.getLiveHistory({ key: 'qq:group:987654' });
    assert.equal(hist.length, 2);
    assert.equal(received.length, 2);
    unsub();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FastReplyLive-2: mux-and-notice-runtime 流式抢发 + 尾气泡异步发送 + 表情包全程推送 fast_reply 且跨轮不串 turnId', async () => {
  const liveEvents = [];
  const muxQueue = [];
  let muxWake = null;
  let muxClosed = false;

  const pushMuxEvent = (sessionId, type, data, seq) => {
    muxQueue.push({
      payload: {
        type: 'session/event',
        sessionId,
        event: { seq, time: Date.now(), type, data },
      },
    });
    if (muxWake) {
      const fn = muxWake;
      muxWake = null;
      fn();
    }
  };

  const fakeApi = {
    emitLive(fields) {
      liveEvents.push({ ...fields });
      return fields;
    },
    events: {
      follow() {},
      forget() {},
      async *mux() {
        while (!muxClosed || muxQueue.length > 0) {
          while (muxQueue.length > 0) {
            yield muxQueue.shift();
          }
          if (muxClosed) break;
          await new Promise((r) => { muxWake = r; });
        }
      },
    },
  };

  const sessionId = 'agy-session-fast-1';
  const sessionKey = 'qq:group:123456';
  const reverse = new Map([[sessionId, sessionKey]]);
  const state = { sessions: { [sessionKey]: sessionId } };
  const v2ConvState = {
    unread: [{ seq: 1, sender: '群友A', userId: '10001', text: '晚上吃什么', isSelf: false }],
    recentMessages: [],
    sendTimes: [],
    wakeConfig: { recommendedProbability: 0.2, maxWakePerHour: 12 },
    lastAiReplyAt: 0,
    lastActionAt: 0,
  };
  const socialV2 = {
    paused: false,
    conversations: new Map([[sessionKey, v2ConvState]]),
  };

  const sentToOnebot = [];
  let pendingTailResolve = null;

  const runtime = createMuxAndNoticeRuntime({
    APPROVE_WORDS: new Set(['通过']),
    REJECT_WORDS: new Set(['拒绝']),
    DSH_CONTROL_TIMEOUT_MS: 2000,
    SILENT_TURN_TIMEOUT_MS: 5000,
    SILENT_MARKER: '[SILENT]',
    getCfg: () => ({
      socialV2: {
        fastPath: { enabled: true, streamFirstBubble: true, streamSentenceSplit: true },
        send: { burstEnabled: true, burstMaxMessages: 8, maxMessageChars: 500, fastReturnAfterFirst: true, stickerGapMs: 0 },
        sticker: { enabled: true, sendProbability: 1 },
        kaomoji: { enabled: false, sendProbability: 0 },
      },
    }),
    getState: () => state,
    getApi: () => fakeApi,
    getIsAgyBackend: () => true,
    getCurrentMode: () => 'reserved2',
    getSocial: () => ({ silentTurns: new Map(), burst: { enabled: false }, activeTimeline: new Map() }),
    getSocialV2: () => socialV2,
    getSlangEntries: () => [],
    reverse,
    pending: new Map(),
    collectors: new Map(),
    v2TurnStartAt: new Map(),
    turnLeaseNoted: new Map(),
    sendToolSucceededSessions: new Set(),
    pendingSendToolCalls: new Map(),
    toolCallNames: new Map(),
    learnerSessions: new Set(),
    learnerCollectors: new Map(),
    learnerWaiters: new Map(),
    biliRuntime: { activeTurns: new Map() },
    replyInfoCache: new Map(),
    messageMediaStore: new Map(),
    seenForwardIds: new Map(),
    markReadCalledKeys: new Set(),
    wakeConfigUpdatedKeys: new Set(),
    wakeConfigMissCount: new Map(),
    pendingWakeKeys: new Set(),
    activeTurnReadOnlyLeases: new Map(),
    hostLookupUsedKeys: new Set(),
    activeWaits: new Map(),
    sqliteMemory: null,
    elasticRollover: null,
    botPermissions: { evaluate: () => ({ allowed: true }) },
    runtimeMetrics: { recordV2FastTurn() {}, recordFastStreamFirstBubble() {} },
    withTimeout: (p) => p,
    convKey: (kind, id, ch = 'qq') => `${ch}:${kind}:${id}`,
    canonicalV2Key: (k) => k,
    saveSocialV2State: () => {},
    getSocialV2State: () => v2ConvState,
    sendToQQ: async () => {},
    sendBurstToQQ: async () => {},
    planSocialTimeline: () => [],
    lastSendSucceeded: () => true,
    markTurnStarted: () => {},
    markTurnDelivered: () => {},
    refreshMode: async () => {},
    refreshPresetList: async () => {},
    reconcileSessionPolicies: () => {},
    handleSessionSnapshot: async () => {},
    recordSessionUsage: () => {},
    isCurrentSession: (k, sid) => state.sessions[k] === sid,
    isSendToolName: () => false,
    sanitizeToolArgs: (x) => x,
    appendToolLog: () => {},
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    shouldBlockSilentReply: () => false,
    shouldAuditKey: () => false,
    hasKnownTokenFragment: () => false,
    isSleepingConfigV2: () => false,
    preSleepWaitBlockedV2: () => false,
    readThroughSeqV2: () => 1,
    requestedReadThroughSeqV2: () => 1,
    acknowledgeMessagesV2: () => 1,
    ensureWakeableV2: () => {},
    computeGapsV2: (msgs) => msgs.map(() => 0),
    sendMessagesV2: async (_key, bubbles, _delays, _replyId, _atId, opts) => {
      if (opts?.returnAfterFirst && bubbles.length > 1) {
        sentToOnebot.push(bubbles[0]);
        const first = [bubbles[0]];
        first.messageIds = ['m-first'];
        first.tailScheduled = true;
        first.queuedTailCount = bubbles.length - 1;
        pendingTailResolve = async () => {
          for (let i = 1; i < bubbles.length; i += 1) {
            sentToOnebot.push(bubbles[i]);
            await opts.onTailBubbleSent?.(bubbles[i], `m-tail-${i}`, i);
          }
          if (typeof opts.afterTail === 'function') {
            await opts.afterTail();
          }
        };
        return first;
      }
      sentToOnebot.push(...bubbles);
      const out = [...bubbles];
      out.messageIds = bubbles.map((_, idx) => `m-${idx}`);
      return out;
    },
    recordSentMessagesV2: () => {},
    sendStickerV2: async (_key, stickerId) => {
      sentToOnebot.push(`[sticker:${stickerId}]`);
      return { messageId: 'm-stk-1', entry: { id: stickerId, desc: '馋嘴猫猫' } };
    },
    resolveReplyTargetV2: async () => null,
    schedulePostTurnChecksV2: () => {},
    releasePrewashStandbyIfUnusedV2: () => {},
    maybeTriggerZeroTokenPrewashV2: () => {},
    scheduleTurnWakeV2: () => {},
    onOwnerRawSleepTagV2: () => {},
    handleGroupIncreaseNotice: () => false,
    handlePokeNotice: () => false,
    handleEmojiLikeNotice: () => false,
    clearAllPendingWakeLeases: () => {},
    appendActivity: () => {},
    log: () => {},
  });

  let stopPump = false;
  const origMux = fakeApi.events.mux;
  fakeApi.events.mux = async function* () { if (stopPump) throw new Error("STOP"); yield* origMux(); };
  const pumpPromise = runtime.pumpMux().catch(() => {});

  // 第 1 轮：流式抢发第 1 条 + 完结发送第 2 条 + 延迟尾气泡第 3 条 + 表情包
  const turn1Id = 't-fast-turn-1';
  const fullReply = '<cat-reply sticker="stk_yummy">先吃火锅 || 再喝冰可乐 || 最后炫个冰淇淋</cat-reply>';
  pushMuxEvent(sessionId, 'turn/start', { turn: 1, turnId: turn1Id }, 1);
  pushMuxEvent(sessionId, 'assistant/text_delta', {
    turn: 1,
    step: 0,
    delta: '<cat-reply sticker="stk_yummy">先吃火锅 || ',
    fullText: '<cat-reply sticker="stk_yummy">先吃火锅 || ',
  }, 2);

  const waitForLiveLen = async (minLen, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (liveEvents.length < minLen && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 12));
    }
  };

  await waitForLiveLen(1);
  assert.equal(liveEvents.length, 1, '流式抢发应在 turn/end 前立即推送第 1 条 fast_reply');
  assert.equal(liveEvents[0].type, 'fast_reply');
  assert.equal(liveEvents[0].turnId, turn1Id);
  assert.equal(liveEvents[0].streamed, true);
  assert.deepEqual(liveEvents[0].entries, ['先吃火锅']);

  pushMuxEvent(sessionId, 'assistant/message', {
    turn: 1,
    step: 0,
    message: { role: 'assistant', content: [{ type: 'text', text: fullReply }] },
  }, 3);
  pushMuxEvent(sessionId, 'turn/end', {
    turn: 1,
    turnId: turn1Id,
    reason: { kind: 'completed' },
  }, 4);

  await waitForLiveLen(2);
  assert.equal(liveEvents.length, 2, '完结阶段应跳过已抢发的首气泡，仅推送新发出的第 2 条气泡');
  assert.equal(liveEvents[1].turnId, turn1Id);
  assert.deepEqual(liveEvents[1].entries, ['再喝冰可乐']);

  // 在尾气泡与表情尚未发完时立刻启动第 2 轮（静默轮），验证第 1 轮尾气泡仍严格归属 turn1Id，且静默轮不产生 fast_reply
  const turn2Id = 't-fast-turn-2';
  pushMuxEvent(sessionId, 'turn/start', { turn: 2, turnId: turn2Id }, 5);
  assert.ok(typeof pendingTailResolve === 'function');
  await pendingTailResolve();

  pushMuxEvent(sessionId, 'assistant/message', {
    turn: 2,
    step: 0,
    message: { role: 'assistant', content: [{ type: 'text', text: '<cat-silent/>' }] },
  }, 6);
  pushMuxEvent(sessionId, 'turn/end', {
    turn: 2,
    turnId: turn2Id,
    reason: { kind: 'completed' },
  }, 7);

  await new Promise((r) => setTimeout(r, 30));
  stopPump = true;
  muxClosed = true;
  if (muxWake) muxWake();
  await Promise.race([pumpPromise, new Promise((r) => setTimeout(r, 30))]);

  assert.equal(liveEvents.length, 4, '第 1 轮共 3 条气泡 + 1 个表情包，第 2 轮 <cat-silent/> 应为 0 条 fast_reply');
  assert.deepEqual(
    liveEvents.map((e) => ({ turnId: e.turnId, entries: e.entries })),
    [
      { turnId: turn1Id, entries: ['先吃火锅'] },
      { turnId: turn1Id, entries: ['再喝冰可乐'] },
      { turnId: turn1Id, entries: ['最后炫个冰淇淋'] },
      { turnId: turn1Id, entries: ['[表情包:馋嘴猫猫]'] },
    ],
  );
});

test('FastReplyLive-3: public/views/live.js 围观面板渲染 fast_reply（流式与 turn_end 后置）不落入「决定不说话」且加载文案改为「翻译中…」', () => {
  const liveSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'live.js'), 'utf8');
  assert.doesNotMatch(liveSrc, /中译中…/, '应彻底移除有歧义的「中译中…」文案');
  assert.match(liveSrc, /翻译中…/, '应使用清晰的「翻译中…」文案');

  class FakeElement {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.className = '';
      this.textContent = '';
      this.hidden = false;
      this.open = false;
      this.checked = true;
      this.value = '';
      this.title = '';
      this.style = {};
      this.dataset = {};
      this.children = [];
      this.parentElement = null;
      this._listeners = new Map();
      const self = this;
      this.classList = {
        _set() {
          return new Set(String(self.className || '').split(/\s+/).filter(Boolean));
        },
        add(...names) {
          const s = this._set();
          for (const n of names) if (n) s.add(n);
          self.className = [...s].join(' ');
        },
        remove(...names) {
          const s = this._set();
          for (const n of names) s.delete(n);
          self.className = [...s].join(' ');
        },
        contains(name) {
          return this._set().has(name);
        },
        toggle(name, force) {
          const s = this._set();
          const next = force !== undefined ? Boolean(force) : !s.has(name);
          if (next) s.add(name);
          else s.delete(name);
          self.className = [...s].join(' ');
          return next;
        },
      };
    }
    append(...nodes) {
      for (const n of nodes) this.appendChild(n);
    }
    appendChild(node) {
      if (!node) return node;
      node.parentElement = this;
      this.children.push(node);
      return node;
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
    }
    addEventListener(type, fn) {
      this._listeners.set(type, fn);
    }
    setAttribute(k, v) { this[k] = String(v); }
    querySelectorAll() { return []; }
    querySelector() { return null; }
    closest() { return null; }
  }

  const domById = new Map();
  const ensureId = (id, tag = 'div') => {
    if (!domById.has(id)) {
      const el = new FakeElement(tag);
      el.id = id;
      domById.set(id, el);
    }
    return domById.get(id);
  };
  const timelineEl = ensureId('liveTimeline');
  ensureId('liveEmptyState');
  ensureId('liveActiveBadge');

  const collectText = (node) => {
    if (!node) return '';
    let out = String(node.textContent || '');
    for (const c of node.children || []) out += ' ' + collectText(c);
    return out.trim();
  };

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    WeakMap,
    RegExp,
    Promise,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
    currentLiveModel: 'gemini-4-hydrogen-low',
    currentLiveEffort: 'low',
    currentConsolePage: 'live',
    lastActiveCount: 0,
    formatModelBadge: (m, ef) => `${m || ''}${ef ? ` (${ef})` : ''}`,
    updateLiveActiveBadge: (n) => { sandbox.lastActiveCount = n; },
    api: async () => ({ ok: true }),
    showConsoleToast: () => {},
    uiConfirm: async () => true,
    esc: (s) => String(s ?? ''),
    document: {
      hidden: false,
      createElement: (tag) => new FakeElement(tag),
      getElementById: (id) => ensureId(id),
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    window: {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(liveSrc, sandbox);

  // 1. 回合开始
  sandbox.handleLiveEvent({
    seq: 1,
    ts: Date.now(),
    type: 'turn_start',
    sessionId: 'sid-1',
    key: 'qq:group:123456',
    turnId: 't-dom-1',
    model: 'gemini-4-hydrogen-low',
    promptPreview: '[atMention] 群友：你好呀',
  });
  assert.equal(timelineEl.children.length, 1);

  // 2. 流式抢发第 1 条气泡：应实时变为「💬 思考结果 · 决定说话」+「已发出 1 条」，且不新建第二张卡片
  sandbox.handleLiveEvent({
    seq: 2,
    ts: Date.now(),
    type: 'fast_reply',
    sessionId: 'sid-1',
    key: 'qq:group:123456',
    turnId: 't-dom-1',
    entries: ['你好喵！'],
    streamed: true,
  });
  assert.equal(timelineEl.children.length, 1, '带 turnId 的 fast_reply 绝不能多造幽灵卡片');
  const turnCard = timelineEl.children[0];
  assert.equal(turnCard.dataset.outcome, 'spoke');
  assert.match(collectText(turnCard), /💬 思考结果 · 决定说话/);
  assert.match(collectText(turnCard), /已发出 1 条/);
  assert.match(collectText(turnCard), /你好喵！/);

  // 3. 回合结束 turn_end：不应误判为「决定不说话」
  sandbox.handleLiveEvent({
    seq: 3,
    ts: Date.now(),
    type: 'turn_end',
    sessionId: 'sid-1',
    key: 'qq:group:123456',
    turnId: 't-dom-1',
    status: 'SUCCESS',
    durationSeconds: 1.2,
    response: '<qq_reply>你好喵！ || 今天天气真好</qq_reply>',
  });
  assert.equal(turnCard.dataset.outcome, 'spoke');
  assert.doesNotMatch(collectText(turnCard), /决定不说话/);
  assert.match(collectText(turnCard), /共 1 条/);

  // 4. turn_end 之后异步到达的尾气泡与表情包：应追加为「共 3 条」，且不把活跃回合徽标重新卡回运行态
  sandbox.handleLiveEvent({
    seq: 4,
    ts: Date.now(),
    type: 'fast_reply',
    sessionId: 'sid-1',
    key: 'qq:group:123456',
    turnId: 't-dom-1',
    entries: ['今天天气真好'],
    streamed: false,
  });
  sandbox.handleLiveEvent({
    seq: 5,
    ts: Date.now(),
    type: 'fast_reply',
    sessionId: 'sid-1',
    key: 'qq:group:123456',
    turnId: 't-dom-1',
    entries: ['[表情包:开心打滚]'],
    streamed: false,
  });
  assert.equal(timelineEl.children.length, 1);
  const finalCardText = collectText(turnCard);
  assert.match(finalCardText, /💬 思考结果 · 决定说话/);
  assert.match(finalCardText, /共 3 条/);
  assert.match(finalCardText, /今天天气真好/);
  assert.match(finalCardText, /\[表情包:开心打滚\]/);
  assert.equal(sandbox.lastActiveCount, 0, 'turn_end 后到达的 fast_reply 不应把活跃会话数重新置为 1');
});

test('ProxyTranslate-1: system-proxy.js 与 safe-fetch.js 移除 agent:false，确保 https.request 100% 走 createConnection 代理隧道', async () => {
  const sysProxySrc = fs.readFileSync(path.join(process.cwd(), 'src', 'system-proxy.js'), 'utf8');
  const safeFetchSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'safe-fetch.js'), 'utf8');

  // 校验 createConnection 所在 https.request 配置块均已移除 agent: false
  assert.doesNotMatch(
    sysProxySrc,
    /agent:\s*false\s*,\s*\r?\n\s*createConnection:\s*\(\)\s*=>\s*tlsSocket/,
    'src/system-proxy.js 不得在 createConnection: () => tlsSocket 旁传 agent: false',
  );
  assert.doesNotMatch(
    safeFetchSrc,
    /agent:\s*false\s*,\s*\r?\n\s*createConnection:\s*\(\)\s*=>\s*tlsSocket/,
    'src/safe-fetch.js 不得在 createConnection: () => tlsSocket 旁传 agent: false',
  );

  // 在当前 Node 运行时下用内存 Duplex 流实测 https.request({ ..., createConnection }) 100% 命中自定义隧道且不发起直连 DNS
  let customTunnelUsed = false;
  const writtenChunks = [];
  const fakeTlsTunnel = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      writtenChunks.push(Buffer.from(chunk));
      if (writtenChunks.length === 1) {
        const payloadBuf = Buffer.from('["译文测试成功"]', 'utf8');
        const headBuf = Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${payloadBuf.length}\r\nConnection: close\r\n\r\n`, 'utf8');
        this.push(Buffer.concat([headBuf, payloadBuf]));
        this.push(null);
      }
      cb();
    },
  });

  const bodyText = await new Promise((resolve, reject) => {
    const req = https.request({
      host: 'nonexistent-proxy-tunnel-only.invalid',
      port: 443,
      method: 'GET',
      path: '/translate_a/t?client=dict-chrome-ex&sl=en&tl=zh-CN&q=hello',
      headers: {
        host: 'clients5.google.com',
        'user-agent': 'Mozilla/5.0',
      },
      createConnection: () => {
        customTunnelUsed = true;
        return fakeTlsTunnel;
      },
    }, (res) => {
      const bufs = [];
      res.on('data', (c) => bufs.push(c));
      res.on('end', () => resolve(Buffer.concat(bufs).toString('utf8')));
    });
    req.on('error', reject);
    req.end();
  });

  assert.equal(customTunnelUsed, true, '省略 agent 后 Node https.request 必须调用 createConnection 复用代理隧道');
  assert.match(Buffer.concat(writtenChunks).toString('utf8'), /User-Agent:\s*Mozilla\/5\.0/i);
  assert.match(bodyText, /译文测试成功/);
});

test('ProxyTranslate-2: Google 翻译源携带浏览器 User-Agent，且多源调度与 MCP 内联打包完整', async () => {
  const seenRequests = [];
  const mockFetch = async (url, init = {}) => {
    seenRequests.push({ url: String(url), headers: init?.headers || {} });
    if (String(url).includes('clients5.google.com')) {
      return {
        ok: true,
        status: 200,
        json: async () => ['收到消息打断睡眠，引发困倦反应。'],
      };
    }
    return { ok: false, status: 500 };
  };

  const r1 = await translateThinkingMultiProvider(
    'Incoming message breaks sleep, prompting a sluggish reaction.',
    mockFetch,
  );
  assert.equal(r1.ok, true);
  assert.equal(r1.provider, 'clients5');
  assert.equal(r1.text, '收到消息打断睡眠，引发困倦反应。');
  assert.match(
    String(seenRequests[0]?.headers?.['user-agent'] || seenRequests[0]?.headers?.['User-Agent'] || ''),
    /^Mozilla\/5\.0/i,
    'clients5 请求必须携带浏览器 User-Agent 防止 429 限流',
  );

  // 验证 clients5 失败时回退到 googleapis 同样携带浏览器 User-Agent
  const seenFallback = [];
  const r2 = await translateThinkingMultiProvider(
    'Incoming message breaks sleep, prompting a sluggish reaction.',
    async (url, init = {}) => {
      seenFallback.push({ url: String(url), headers: init?.headers || {} });
      if (String(url).includes('clients5.google.com')) {
        return { ok: false, status: 429 };
      }
      if (String(url).includes('translate.googleapis.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => [[['收到消息打断睡眠，引发困倦反应。', 'Incoming message breaks sleep.']]],
        };
      }
      return { ok: false, status: 500 };
    },
  );
  assert.equal(r2.ok, true);
  assert.equal(r2.provider, 'googleapis');
  const gapiReq = seenFallback.find((x) => x.url.includes('translate.googleapis.com'));
  assert.ok(gapiReq, '应回退请求 translate.googleapis.com');
  assert.match(String(gapiReq.headers?.['user-agent'] || ''), /^Mozilla\/5\.0/i);

  // 验证 /api/live/translate 路由与 MCP 单文件控制台打包均包含最新改动
  const handler = createSessionsAndLiveRoutes({
    cfg: {},
    state: { sessions: {}, sessionPolicies: {} },
    currentMode: 'reserved2',
    isAgyBackend: true,
    api: {},
    ROOT: process.cwd(),
    fetchImpl: mockFetch,
  });
  let routeOut = null;
  await handler(
    { method: 'POST', headers: {} },
    {},
    new URL('http://127.0.0.1:3120/api/live/translate'),
    {
      readBody: async () => ({ text: 'Checking group context before deciding how to answer.' }),
      sendJson: (obj) => { routeOut = obj; },
    },
  );
  assert.equal(routeOut?.ok, true);
  assert.equal(routeOut?.translated, true);

  const inlineHtml = buildMcpConsoleHtml();
  assert.match(inlineHtml, /type === 'fast_reply'/);
  assert.match(inlineHtml, /翻译中…/);
  assert.doesNotMatch(inlineHtml, /中译中…/);
});
