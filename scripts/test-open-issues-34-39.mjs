import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { buildPrivateCrossGroupMemory } from '../src/bm25-search.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { buildMcpConsoleHtml } from '../src/mcp-console-app.js';
import { createConsoleAdminRoutes } from '../src/routes/console-admin.js';
import {
  buildOwnerAlarmPrompt,
  buildOwnerProactivePrompt,
  buildOwnerProactiveToolGuide,
  DEFAULT_OWNER_PROACTIVE_SCHEDULE,
  normalizeOwnerEventAlarm,
  normalizeOwnerProactiveSchedule,
  normalizeOwnerProactiveState,
  resolveOwnerProactiveSlot,
} from '../src/owner-proactive.js';
import { createOwnerProactiveScheduler } from '../src/bridge/owner-proactive-scheduler.js';
import { compareVersions, formatDisplayVersion } from '../src/self-updater.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function checkBalancedCssBraces(cssText, label) {
  const stripped = cssText
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '');
  let depth = 0;
  for (const ch of stripped) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    assert.ok(depth >= 0, `${label} 出现多余右花括号`);
  }
  assert.equal(depth, 0, `${label} 花括号未配平 (depth=${depth})`);
}

test('Issue #39: 长期记忆列表 .mem-member-item 显式禁止 Flex 压缩 (flex: 0 0 auto / flex-shrink: 0) 且全套样式表花括号配平', () => {
  const liquidCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const googleCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/google-dark.css'), 'utf8');
  const baseCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/base.css'), 'utf8');
  const compCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/components.css'), 'utf8');

  assert.match(
    liquidCss,
    /\.mem-member-item\s*\{[^}]*flex:\s*0\s+0\s+auto;[^}]*flex-shrink:\s*0;[^}]*overflow:\s*hidden;/,
    'liquid-glass.css 的 .mem-member-item 必须声明 flex: 0 0 auto 与 flex-shrink: 0 防止多成员列表压扁重叠',
  );
  assert.match(
    googleCss,
    /button\.mem-member-item[\s\S]*?\{[^}]*flex-shrink:\s*0;[^}]*border-radius:\s*14px;[^}]*overflow:\s*hidden;/,
    'google-dark.css 的 .mem-member-item 必须同步声明 flex-shrink: 0',
  );

  checkBalancedCssBraces(baseCss, 'base.css');
  checkBalancedCssBraces(compCss, 'components.css');
  checkBalancedCssBraces(liquidCss, 'liquid-glass.css');
  checkBalancedCssBraces(googleCss, 'google-dark.css');
});

test('Issue #35: buildPrivateCrossGroupMemory 为跨群消息发言人附带 QQ 号与 [主人]/[当前私聊对象] 身份标识，改群名片不丢身份', () => {
  const nowMs = Date.now();
  const groupEntries = [
    {
      key: 'qq:group:66001',
      state: {
        lastIncomingAt: nowMs - 30_000,
        activeTopics: [{ text: '周末吃火锅', lastMentionAt: nowMs - 30_000 }],
        recentMessages: [
          {
            seq: 1,
            isSelf: false,
            userId: '10001',
            isOwner: true,
            sender: '今天改名叫神秘薯条',
            plain: '今晚我想点牛油锅底',
            time: nowMs - 40_000,
          },
          {
            seq: 2,
            isSelf: false,
            userId: '20002',
            isOwner: false,
            sender: '换了新马甲的阿杰',
            plain: '我也去，顺便带两瓶冰可乐',
            time: nowMs - 30_000,
          },
          {
            seq: 3,
            isSelf: true,
            sender: '哈基米',
            plain: '给猫猫留一份虾滑喵！',
            time: nowMs - 20_000,
          },
        ],
      },
    },
  ];

  // 1) 主人私聊视角：主人改群名片后仍明确带 (10001)[主人/当前私聊对象]，群友带 (20002)
  const ownerCross = buildPrivateCrossGroupMemory({
    privateKey: 'qq:private:10001',
    isOwner: true,
    ownerQQ: '10001',
    groupEntries,
    contextQuery: '火锅',
    nowMs,
  });
  assert.ok(ownerCross.includes('今天改名叫神秘薯条(10001)[主人/当前私聊对象]：今晚我想点牛油锅底'));
  assert.ok(ownerCross.includes('换了新马甲的阿杰(20002)：我也去，顺便带两瓶冰可乐'));
  assert.ok(ownerCross.includes('你(群里)：给猫猫留一份虾滑喵！'));

  // 2) 普通好友私聊视角：好友本人改名片仍标 (20002)[当前私聊对象]，上下文里相邻的主人消息标 (10001)[主人]
  const friendCross = buildPrivateCrossGroupMemory({
    privateKey: 'qq:private:20002',
    isOwner: false,
    ownerQQ: '10001',
    groupEntries,
    contextQuery: '可乐',
    nowMs,
  });
  assert.ok(friendCross.includes('换了新马甲的阿杰(20002)[当前私聊对象]：我也去，顺便带两瓶冰可乐'));
});

test('Issue #36: 主人私聊主动搭话 (proactiveCheck) 与闹钟 (ownerEventAlarm / ownerMorningAlarm) 在自动换新后首轮与续聊轮均明确携带目标会话 key', () => {
  const ownerKey = 'qq:private:123456789';
  const stMap = new Map();
  const ownerSt = {
    agentToken: 'agtok_owner_demo_36',
    unread: [],
    recentMessages: [
      { seq: 1, sender: '主人', userId: '123456789', text: '我先去忙一下', plain: '我先去忙一下', isSelf: false, time: Date.now() - 3600_000 },
    ],
    lastIncomingAt: Date.now() - 3600_000,
    lastAiReplyAt: Date.now() - 3500_000,
    wakeConfig: { batchWindowMs: 2800, directBatchWindowMs: 500 },
    ownerProactive: normalizeOwnerProactiveState({
      pendingAlarmId: 'alm_1',
      eventAlarms: [{ id: 'alm_1', kind: 'event', tier: 'mid', title: '下午三点开组会', status: 'active', nagCount: 1 }],
    }),
  };
  stMap.set(ownerKey, ownerSt);

  let cliBound = false;
  const cfg = {
    ownerQQ: '123456789',
    socialV2: {
      enabled: true,
      fastPath: { enabled: true, fastReplyTag: true, promptDiet: true },
      tools: { sendMessage: true, markRead: true },
      context: { privateReadGroupMemory: false },
      memoryV2: { enabled: false },
      ownerProactive: DEFAULT_OWNER_PROACTIVE_SCHEDULE,
    },
  };

  const scheduler = createWakePromptAndScheduler({
    TURN_BUSY_LEASE_MS: 60_000,
    MAX_SEEN_MESSAGE_IDS: 500,
    cfg,
    socialV2: { paused: false, busy: new Set(), states: stMap, conversations: stMap },
    sqliteMemory: null,
    runtimeDb: null,
    sharedMemory: { buildPromptInjection: () => '' },
    refImageStore: {
      getStudioConfig: () => ({ provider: 'agy-native' }),
      matchByText: () => [],
    },
    companionState: { buildPromptLine: () => '' },
    agyDailySchedule: {
      buildPromptInjection: () => '',
      getActiveStudioLinkText: () => '',
    },
    groupStyleManager: { buildPromptInjection: () => '' },
    ncmTogether: null,
    semanticAux: null,
    extensionManager: null,
    ownerProactiveScheduler: { getOwnerProactiveSchedule: () => DEFAULT_OWNER_PROACTIVE_SCHEDULE },
    seenMessageIds: new Set(),
    selfRefShownSessions: new Set(),
    activeTurnReadOnlyLeases: new Map(),
    hostLookupUsedKeys: new Set(),
    pendingFactCheckByKey: new Map(),
    pendingNcmEventByKey: new Map(),
    pendingWakeKeys: new Set(),
    wakeConfigUpdatedKeys: new Set(),
    markReadCalledKeys: new Set(),
    wakeConfigMissCount: new Map(),
    messageMediaStore: new Map(),
    promptQueues: new Map(),
    v2TurnStartAt: new Map(),
    collectors: new Map(),
    turnLeaseNoted: new Set(),
    getState: () => ({ sessions: { [ownerKey]: 'sid-owner-1' } }),
    getCurrentMode: () => 'reserved2',
    getSelfUserId: () => '888888',
    getStickerEntries: () => [],
    canonicalV2Key: (k) => k,
    allowed: () => true,
    isOwnerQqSessionKey: (k) => k === ownerKey,
    getSocialV2State: (k) => stMap.get(k),
    saveSocialV2State: () => {},
    rememberSeenForwardIds: () => [],
    onOwnerPrivateIncomingV2: () => {},
    appendSocialV2PokeImpl: () => {},
    isGroupMutedNow: () => false,
    hasAtAllWithoutExplicitSelf: () => false,
    resolveSessionWakeOverrideV2: () => null,
    getSelfNickCandidates: () => ['哈基米'],
    isDirectedAtAi: () => true,
    confirmedSlangListV2: () => [],
    isCliProcessIdentityBound: () => cliBound,
    resolveSessionRole: () => '猫娘哈基米',
    roleForWake: (_k, opts) => ({ full: Boolean(opts?.forceFull), text: '你是猫娘哈基米' }),
    selfIdentityTextV2: () => '【你的身份】猫娘哈基米\n\n',
    extractContextQueryV2: () => '',
    formatMemoryV2: () => '',
    resolveSessionPromptHintsV2: () => ({}),
    formatParticipationV2: () => '',
    getVisibleStickerEntries: () => [],
    v2ToolEnabled: () => true,
    replyTimingV2: () => ({ remainingQuietMs: 0, text: '' }),
    formatInitialPromptV2: () => '',
    buildTimeSenseLine: () => '',
    ensureOwnerProactiveState: (s) => s.ownerProactive,
    wakeReasonSeq: () => 0,
    findV2MessageBySeq: () => null,
    rollbackFactCheckAutoCooldown: () => {},
    clearPendingFactCheckCooldown: () => {},
    isSessionAllowedInCurrentMode: () => true,
    armPendingWakeLease: () => {},
    disarmPendingWakeLease: () => {},
    clearAllPendingWakeLeases: () => {},
    deliverPrompt: () => {},
    ensureWakeableV2: async () => true,
    scheduleOwnerProactiveV2: () => {},
    clearOwnerAlarmTimers: () => {},
    log: () => {},
  });

  // 实际构建的唤醒提示词：关闭通用懒加载后，音乐与闹钟仍按需注入。
  cfg.socialV2.fastPath.lazyToolGuides = false;
  cfg.socialV2.proactive = { ownerPrivateEnabled: true };
  const wakeWithText = (plain) => {
    ownerSt.unread = [{ seq: 2, userId: '123456789', plain, text: plain }];
    return scheduler.buildWakePromptV2(ownerKey, 'mention');
  };
  const casual = wakeWithText('我刚打开网易云，今天挺开心的');
  assert.doesNotMatch(casual, /【持久化闹钟|【听歌与点歌|三档事件闹钟控制/);
  const song = wakeWithText('帮我推荐一首好听的歌吧');
  assert.match(song, /【听歌与点歌】/);
  assert.doesNotMatch(song, /【持久化闹钟|三档事件闹钟控制/);
  const reminder = wakeWithText('明早八点提醒我买菜');
  assert.match(reminder, /【持久化闹钟\/定时提醒】/);
  assert.match(reminder, /三档事件闹钟控制/);
  assert.doesNotMatch(reminder, /【听歌与点歌】/);
  cfg.socialV2.proactive = { ownerPrivateEnabled: false };
  assert.doesNotMatch(wakeWithText('明早八点提醒我买菜'), /三档事件闹钟控制/);
  ownerSt.unread = [];

  // 模拟空闲超时自动换新后（rotationInfo.rotated = true）依次触发三种主人定时唤醒
  for (const reason of ['proactiveCheck', 'ownerEventAlarm', 'ownerMorningAlarm']) {
    const promptFresh = scheduler.buildWakePromptV2(ownerKey, reason, {
      rotationInfo: { rotated: true, rotationCount: 2, reason: 'idle_timeout' },
    });
    assert.ok(promptFresh.includes(`【目标会话】${ownerKey}`), `${reason} 换新首轮必须注入【目标会话】${ownerKey}`);
    assert.ok(promptFresh.includes(`目标会话 key：${ownerKey}`), `${reason} 指令块必须显式包含目标会话 key`);
    assert.ok(promptFresh.includes(`key="${ownerKey}"`), `${reason} 工具调用参数示例必须包含 key="${ownerKey}"`);

    // 开启 promptDiet 的同会话续聊轮同样不能丢失 key
    const promptDietTurn = scheduler.buildWakePromptV2(ownerKey, reason, {
      usePromptDiet: true,
    });
    assert.ok(promptDietTurn.includes(`【目标会话】${ownerKey}`), `${reason} 在 promptDiet 续聊轮同样必须保留【目标会话】${ownerKey}`);
  }

  // CLI 环境变量身份绑定模式下同样必须携带 key
  cliBound = true;
  const cliProactivePrompt = scheduler.buildWakePromptV2(ownerKey, 'proactiveCheck', {
    rotationInfo: { rotated: true, rotationCount: 3 },
  });
  assert.ok(cliProactivePrompt.includes(`【目标会话】${ownerKey}`));
  assert.equal(typeof buildOwnerProactivePrompt, 'function');
  assert.equal(typeof buildOwnerAlarmPrompt, 'function');
  assert.equal(typeof buildOwnerProactiveToolGuide, 'function');
  assert.equal(typeof resolveOwnerProactiveSlot, 'function');
  assert.equal(typeof normalizeOwnerEventAlarm, 'function');
});

test('Issue #37 & PR #38: liquid-glass.js 限制 1.0x DPR 与 42ms(24FPS)、窗口失焦/12s 闲置/自定义背景/content-visibility/减动画时冻结 WebGL 循环且失焦划过鼠标不误唤醒', () => {
  const lgCode = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');
  const baseCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/base.css'), 'utf8');
  const compCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/components.css'), 'utf8');
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');

  assert.match(lgCss, /#lgWebglCanvas\s*\{[^}]*content-visibility:\s*auto;[^}]*contain-intrinsic-size:\s*100vw\s+100vh;/);
  assert.match(lgCss, /html\.lg-webgl-on\s+\.bg-decor\s*\{\s*display:\s*none;/);
  assert.match(compCss, /html\.cat-window-idle\s+\.bg-decor::before[\s\S]*?animation-play-state:\s*paused/);
  assert.match(baseCss, /html\.cat-window-idle\s+\.update-pill-btn\.has-update\s*\{\s*animation-play-state:\s*paused/);

  let nowMs = 1000;
  let rafSeq = 0;
  const rafCallbacks = new Map();
  let timerSeq = 0;
  const timers = new Map();
  const winListeners = new Map();
  const docListeners = new Map();
  const canvasListeners = new Map();
  const observers = [];
  let drawArraysCalls = 0;
  let focused = true;
  let mqlReduced = false;
  let mqlChangeCb = null;

  const classSet = new Set();
  const docEl = {
    dataset: { theme: 'dark' },
    style: { setProperty() {}, removeProperty() {} },
    classList: {
      add(c) { classSet.add(c); },
      remove(c) { classSet.delete(c); },
      toggle(c, force) {
        const on = force === undefined ? !classSet.has(c) : Boolean(force);
        if (on) classSet.add(c); else classSet.delete(c);
        return on;
      },
      contains(c) { return classSet.has(c); },
    },
  };

  const mockGl = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    ARRAY_BUFFER: 5,
    STATIC_DRAW: 6,
    TEXTURE_2D: 7,
    RGBA: 8,
    UNSIGNED_BYTE: 9,
    TEXTURE_MIN_FILTER: 10,
    TEXTURE_MAG_FILTER: 11,
    LINEAR: 12,
    TEXTURE_WRAP_S: 13,
    TEXTURE_WRAP_T: 14,
    CLAMP_TO_EDGE: 15,
    FRAMEBUFFER: 16,
    COLOR_ATTACHMENT0: 17,
    FLOAT: 18,
    BLEND: 19,
    TRIANGLES: 20,
    SRC_ALPHA: 21,
    ONE_MINUS_SRC_ALPHA: 22,
    TEXTURE0: 23,
    createShader: () => ({}),
    shaderSource() {},
    compileShader() {},
    getShaderParameter: () => true,
    deleteShader() {},
    createProgram: () => ({}),
    attachShader() {},
    bindAttribLocation() {},
    linkProgram() {},
    getProgramParameter: () => true,
    createBuffer: () => ({}),
    bindBuffer() {},
    bufferData() {},
    createTexture: () => ({}),
    bindTexture() {},
    texImage2D() {},
    texParameteri() {},
    createFramebuffer: () => ({}),
    bindFramebuffer() {},
    framebufferTexture2D() {},
    getUniformLocation: () => ({}),
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    disable() {},
    enable() {},
    blendFunc() {},
    useProgram() {},
    uniform1f() {},
    uniform2f() {},
    uniform1i() {},
    activeTexture() {},
    viewport() {},
    drawArrays() { drawArraysCalls += 1; },
  };

  const webglCanvas = {
    width: 0,
    height: 0,
    getContext: (kind) => (kind === 'webgl' || kind === 'experimental-webgl' ? mockGl : null),
    addEventListener(type, fn) {
      if (!canvasListeners.has(type)) canvasListeners.set(type, []);
      canvasListeners.get(type).push(fn);
    },
  };

  const fake2dCanvas = () => ({
    width: 0,
    height: 0,
    getContext: () => ({
      createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData() {},
    }),
    toDataURL: () => 'data:image/png;base64,AA==',
  });

  function FakeMutationObserver(cb) {
    this.cb = cb;
    this.observe = (target, opts) => {
      observers.push({ cb, target, opts });
    };
  }
  function notifyAttrMutation() {
    for (const obs of observers) {
      if (obs.target === docEl && obs.opts && obs.opts.attributes) {
        obs.cb([]);
      }
    }
  }
  function stepRaf(deltaMs) {
    nowMs += deltaMs;
    const entries = [...rafCallbacks.entries()];
    rafCallbacks.clear();
    for (const [, fn] of entries) fn(nowMs);
  }
  function fireWin(type, extra = {}) {
    for (const fn of (winListeners.get(type) || [])) fn({ type, ...extra });
  }
  function fireTimersAtOrBefore(advanceMs) {
    nowMs += advanceMs;
    for (const [id, t] of [...timers.entries()]) {
      if (t.due <= nowMs) {
        timers.delete(id);
        t.fn();
      }
    }
  }

  function FakeElement() {}
  function FakeSelect() {}

  const sandbox = {
    window: null,
    document: {
      hidden: false,
      documentElement: docEl,
      hasFocus: () => focused,
      getElementById: (id) => (id === 'lgWebglCanvas' ? webglCanvas : null),
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => (tag === 'canvas' ? fake2dCanvas() : { style: {}, classList: { add() {}, remove() {} }, appendChild() {} }),
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
    },
    Element: FakeElement,
    HTMLSelectElement: FakeSelect,
    MutationObserver: FakeMutationObserver,
    CSS: { supports: () => false },
    localStorage: { getItem: () => null, setItem() {} },
    performance: { now: () => nowMs },
    requestAnimationFrame(fn) {
      const id = ++rafSeq;
      rafCallbacks.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) {
      rafCallbacks.delete(id);
    },
    setTimeout(fn, ms) {
      const id = ++timerSeq;
      timers.set(id, { due: nowMs + (Number(ms) || 0), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };
  sandbox.window = {
    ...sandbox,
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: 2.0,
    getComputedStyle: () => ({ position: 'static' }),
    matchMedia: () => ({
      get matches() { return mqlReduced; },
      addEventListener(_t, cb) { mqlChangeCb = cb; },
    }),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
  };

  vm.runInNewContext(lgCode, sandbox, { filename: 'liquid-glass.js' });

  // 1) DPR 上限严格限制为 1.0（devicePixelRatio=2.0 时画布仍为 1440x900），且 42ms 限帧生效
  assert.equal(webglCanvas.width, 1440);
  assert.equal(webglCanvas.height, 900);
  assert.equal(rafCallbacks.size, 1);

  const drawsBefore = drawArraysCalls;
  stepRaf(50); // 首帧必画 (2 次 drawArrays)
  assert.ok(drawArraysCalls > drawsBefore);
  const drawsAfterFirst = drawArraysCalls;
  stepRaf(16); // 距上一帧仅 16ms < 42ms -> 跳过重绘
  assert.equal(drawArraysCalls, drawsAfterFirst, '42ms 限帧窗口内不得重绘 WebGL');
  stepRaf(30); // 累计 46ms >= 42ms -> 正常绘制下一帧
  assert.ok(drawArraysCalls > drawsAfterFirst);

  // 2) 窗口失焦 (blur) -> 立即取消 rAF 且标记 cat-window-idle；失焦窗口上划过鼠标/滚轮绝不误唤醒
  focused = false;
  fireWin('blur');
  assert.equal(rafCallbacks.size, 0, '窗口失焦必须立即取消 WebGL rAF');
  assert.equal(classSet.has('cat-window-idle'), true);

  fireWin('pointermove', { clientX: 200, clientY: 200 });
  fireWin('wheel');
  assert.equal(rafCallbacks.size, 0, '失焦窗口上划过 pointermove 或 wheel 不得误唤醒 WebGL');

  // 3) 窗口重新聚焦 -> 恢复渲染；连续 12 秒无操作自动进入空闲冻结，按键交互立即唤醒
  focused = true;
  fireWin('focus');
  assert.equal(rafCallbacks.size, 1);
  assert.equal(classSet.has('cat-window-idle'), false);

  fireTimersAtOrBefore(12_100);
  assert.equal(rafCallbacks.size, 0, '闲置满 12 秒必须自动冻结 WebGL rAF');
  assert.equal(classSet.has('cat-window-idle'), true);

  fireWin('keydown');
  assert.equal(rafCallbacks.size, 1, '聚焦状态下用户按键应恢复 WebGL 动画');
  assert.equal(classSet.has('cat-window-idle'), false);

  // 4) 开启自定义背景 (data-has-custom-bg="1") 与 content-visibility 跳过渲染均立即停帧
  docEl.dataset.hasCustomBg = '1';
  notifyAttrMutation();
  assert.equal(rafCallbacks.size, 0, '启用自定义背景时必须暂停 WebGL 渲染');

  delete docEl.dataset.hasCustomBg;
  notifyAttrMutation();
  assert.equal(rafCallbacks.size, 1);

  for (const fn of (canvasListeners.get('contentvisibilityautostatechange') || [])) fn({ skipped: true });
  assert.equal(rafCallbacks.size, 0, 'content-visibility 跳过渲染时必须暂停 WebGL');
  for (const fn of (canvasListeners.get('contentvisibilityautostatechange') || [])) fn({ skipped: false });
  assert.equal(rafCallbacks.size, 1);

  // 5) prefers-reduced-motion: reduce -> 取消循环 rAF 仅保留单帧静态画面
  mqlReduced = true;
  mqlChangeCb?.({ matches: true });
  assert.equal(rafCallbacks.size, 0, 'prefers-reduced-motion: reduce 必须停止持续 rAF 循环');
});

test('PR #34: 自定义背景改用 <img id="customBgImg"> 直出绕过 Chromium 2MB CSS 变量上限，兼容扩展名识别、存储兜底与 MCP 单文件打包', () => {
  const html = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const baseCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/base.css'), 'utf8');
  const biliJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/bilibili.js'), 'utf8');

  assert.match(html, /<div id="customBgLayer"[^>]*><img id="customBgImg" class="custom-bg-img"/);
  assert.match(html, /root\.dataset\.customBgFit\s*=\s*bp\.fit/);
  assert.match(baseCss, /html\[data-has-custom-bg="1"\]\s+body\s*\{\s*background:\s*transparent\s*!important;/);
  assert.match(baseCss, /\.custom-bg-img\s*\{[\s\S]*?object-fit:\s*var\(--custom-bg-fit,\s*cover\);/);
  assert.equal(
    biliJs.includes("setProperty('--custom-bg-image'"),
    false,
    'bilibili.js 严禁再将图片 Base64 写入 --custom-bg-image CSS 变量（防止触发 2MB 上限空白）',
  );
  assert.match(biliJs, /function ensureBgLayerImg\(\)/);
  assert.match(biliJs, /function inferImageMimeFromFile\(file\)/);
  assert.match(biliJs, /SAFE_LOCALSTORAGE_BG_MAX_CHARS\s*=\s*2400000/);
  assert.match(biliJs, /tx\.onabort\s*=/);
  assert.match(biliJs, /URL\.createObjectURL/);

  // 验证 MCP App 单文件 HTML 打包仍然完整包含 #customBgImg 且无损坏
  const bundledMcpHtml = buildMcpConsoleHtml();
  assert.ok(bundledMcpHtml.includes('id="customBgImg"'), 'MCP 单文件 HTML 必须保留 #customBgImg');
  assert.ok(bundledMcpHtml.includes('function ensureBgLayerImg()'));
});

function createLiquidGlassBatchHarness(setupDom, harnessOpts = {}) {
  const enableAttrSelectors = Boolean(harnessOpts && harnessOpts.enableAttrSelectors);
  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add: (...xs) => xs.forEach((x) => x && set.add(x)),
      remove: (...xs) => xs.forEach((x) => set.delete(x)),
      toggle: (x, force) => {
        const on = force === undefined ? !set.has(x) : Boolean(force);
        if (on) set.add(x); else set.delete(x);
        return on;
      },
      contains: (x) => set.has(x),
      toArray: () => [...set],
    };
  }
  function makeStyle() {
    const props = new Map();
    return new Proxy({
      setProperty(k, v) { props.set(k, String(v)); },
      getPropertyValue(k) { return props.get(k) || ''; },
      removeProperty(k) { props.delete(k); },
    }, {
      get: (t, p) => (p in t ? t[p] : (props.get(p) || '')),
      set: (_t, p, v) => { props.set(p, String(v)); return true; },
    });
  }
  function makeElement(tag, opts = {}) {
    const listeners = new Map();
    const attrs = new Map(Object.entries(opts.attrs || {}));
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      id: opts.id || '',
      type: opts.type || '',
      min: opts.min ?? '',
      max: opts.max ?? '',
      step: opts.step ?? '',
      value: opts.value ?? '',
      checked: Boolean(opts.checked),
      disabled: Boolean(opts.disabled),
      hidden: Boolean(opts.hidden),
      textContent: '',
      innerHTML: '',
      isConnected: true,
      offsetParent: {},
      offsetLeft: opts.offsetLeft ?? 0,
      offsetTop: opts.offsetTop ?? 0,
      offsetWidth: opts.width ?? 200,
      offsetHeight: opts.height ?? 32,
      clientWidth: opts.width ?? 200,
      clientHeight: opts.height ?? 32,
      dataset: { ...(opts.dataset || {}) },
      classList: makeClassList(opts.classes || []),
      get className() { return this.classList.toArray().join(' '); },
      set className(v) {
        for (const old of this.classList.toArray()) this.classList.remove(old);
        String(v || '').split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c));
      },
      style: makeStyle(),
      parentElement: null,
      parentNode: null,
      children,
      get firstChild() { return children[0] || null; },
      _rect: { left: 0, top: 0, width: opts.width ?? 200, height: opts.height ?? 32, ...(opts.rect || {}) },
      getBoundingClientRect() { return { ...this._rect }; },
      getClientRects() { return [this.getBoundingClientRect()]; },
      getContext() { return null; },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          this.dataset[camel] = String(v);
        }
      },
      setAttributeNS(_ns, k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) {
        attrs.delete(k);
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          delete this.dataset[camel];
        }
      },
      hasAttribute(k) { return attrs.has(k); },
      contains(other) {
        let cur = other;
        while (cur) { if (cur === this) return true; cur = cur.parentElement; }
        return false;
      },
      appendChild(child) {
        if (child && child.tagName === 'FRAGMENT') {
          for (const fc of [...(child.children || [])]) this.appendChild(fc);
          child.children.length = 0;
          return child;
        }
        child.parentElement = this; child.parentNode = this; children.push(child); return child;
      },
      removeChild(child) { const i = children.indexOf(child); if (i >= 0) children.splice(i, 1); return child; },
      remove() { if (this.parentElement) this.parentElement.removeChild(this); },
      append(...nodes) { nodes.forEach((n) => typeof n === 'object' && n && this.appendChild(n)); },
      replaceChildren(...nodes) { children.length = 0; this.append(...nodes); },
      after() {}, before() {}, replaceWith() {},
      cloneNode() { return makeElement(tag, opts); },
      prepend(...nodes) {
        for (let i = nodes.length - 1; i >= 0; i--) {
          const n = nodes[i];
          if (!n || typeof n !== 'object') continue;
          n.parentElement = this; n.parentNode = this;
          children.unshift(n);
        }
      },
      insertBefore(child, ref) {
        child.parentElement = this; child.parentNode = this;
        const idx = ref ? children.indexOf(ref) : -1;
        if (idx >= 0) children.splice(idx, 0, child); else children.push(child);
        return child;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        if (!listeners.has(type)) return;
        listeners.set(type, listeners.get(type).filter((f) => f !== fn));
      },
      dispatchEvent(ev) { return this.dispatch(ev.type, ev); },
      dispatch(type, ev = {}) {
        const event = typeof ev.preventDefault === 'function' ? ev : {
          type,
          target: ev.target || this,
          currentTarget: this,
          bubbles: ev.bubbles !== false,
          button: ev.button ?? 0,
          pointerId: ev.pointerId ?? 1,
          pointerType: ev.pointerType || 'mouse',
          clientX: ev.clientX ?? 0,
          clientY: ev.clientY ?? 0,
          defaultPrevented: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this._stopped = true; },
          stopImmediatePropagation() { this._stopped = true; },
          ...ev,
        };
        event.target = ev.target || this;
        event.currentTarget = this;
        for (const fn of (listeners.get(type) || [])) fn.call(this, event);
        if (event.bubbles && !event._stopped) {
          if (this.parentElement) this.parentElement.dispatch(type, event);
          else if (this._ownerDoc) this._ownerDoc.dispatch(type, event);
        }
        return event;
      },
      focus() {}, blur() {}, scrollIntoView() {}, click() { this.dispatch('click'); },
      setPointerCapture() {}, releasePointerCapture() {},
      matches(sel) {
        if (!sel) return false;
        return sel.split(',').map((s) => s.trim()).some((s) => {
          if (!s) return false;
          if (s === 'input.lg-slider' || s === 'input[type="range"].lg-slider') return this.tagName === 'INPUT' && this.classList.contains('lg-slider');
          if (s === 'input[type="checkbox"]') return this.tagName === 'INPUT' && this.type === 'checkbox';
          if (s === '[data-slang-select]') return this.hasAttribute('data-slang-select') || 'slangSelect' in this.dataset;
          if (s === '[data-sticker-select]') return this.hasAttribute('data-sticker-select') || 'stickerSelect' in this.dataset;
          if (s === '.overview-summary .metric') return this.classList.contains('metric') && Boolean(this.parentElement?.classList?.contains('overview-summary'));
          if (s === '.mode-row > button' || s === '.ob-mode-tabs > button') {
            const pCls = s.split('>')[0].trim().slice(1);
            return this.tagName === 'BUTTON' && Boolean(this.parentElement?.classList?.contains(pCls));
          }
          if (s.startsWith('button:not(:disabled)')) {
            if (this.tagName !== 'BUTTON' || this.disabled) return false;
            return !this.classList.contains('ms-effort-pill') && !this.classList.contains('live-tools-summary');
          }
          if ((!enableAttrSelectors && s.includes('[')) || s.includes(' ') || s.includes('>')) return false;
          let cur = s;
          let notDisabled = false;
          if (cur.includes(':not(:disabled)')) { notDisabled = true; cur = cur.replaceAll(':not(:disabled)', ''); }
          if (notDisabled && this.disabled) return false;
          let notHidden = false;
          if (cur.includes(':not([hidden])')) { notHidden = true; cur = cur.replaceAll(':not([hidden])', ''); }
          if (notHidden && (this.hidden || this.hasAttribute('hidden'))) return false;
          const attrChecks = [];
          cur = cur.replace(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g, (_m, aName, aVal) => {
            attrChecks.push([aName, aVal]);
            return '';
          });
          if (cur.includes('[')) return false;
          for (const [aName, aVal] of attrChecks) {
            const dsKey = aName.startsWith('data-') ? aName.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase()) : '';
            const hasA = this.hasAttribute(aName) || (dsKey && Object.hasOwn(this.dataset, dsKey));
            if (!hasA) return false;
            if (aVal !== undefined) {
              const actual = this.hasAttribute(aName) ? this.getAttribute(aName) : String(this.dataset[dsKey] ?? '');
              if (actual !== aVal) return false;
            }
          }
          if (!cur) return attrChecks.length > 0;
          if (cur.startsWith('#')) return this.id === cur.slice(1);
          const dotParts = cur.split('.');
          const tagPart = dotParts[0];
          const classes = dotParts.slice(1);
          if (tagPart && this.tagName.toLowerCase() !== tagPart.toLowerCase()) return false;
          if (classes.length > 0 && !classes.every((c) => this.classList.contains(c))) return false;
          return Boolean(tagPart || classes.length > 0 || attrChecks.length > 0);
        });
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (sel === '[data-no-magnetic="1"]' && cur.getAttribute && cur.getAttribute('data-no-magnetic') === '1') return cur;
          if (cur.matches && cur.matches(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) {
        const hit = this.querySelectorAll(sel)[0] || null;
        if (hit) return hit;
        if (opts.isStub) return makeElement('div', { isStub: true });
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        if (sel === ':scope > .lg-seg-thumb' || sel === ':scope > .ms-lg-thumb') {
          const cls = sel.split('.')[1];
          for (const c of this.children || []) { if (c.classList.contains(cls)) out.push(c); }
          return out;
        }
        const walk = (node) => {
          for (const c of node.children || []) {
            if (c.matches && c.matches(sel)) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
    };
    return el;
  }

  let now = 1000;
  let nextRafId = 1;
  const rafQueue = new Map();
  let nextTimerId = 1;
  const timers = new Map();
  const winListeners = new Map();
  const docListeners = new Map();
  const fallbackById = new Map();
  const apiRecords = [];
  const docEl = makeElement('html', { width: 1280, height: 800 });
  const body = makeElement('body', { width: 1280, height: 800 });
  docEl.appendChild(body);
  const document = {
    documentElement: docEl,
    body,
    hidden: false,
    visibilityState: 'visible',
    activeElement: null,
    createElement: (tag) => { const n = makeElement(tag); n._ownerDoc = document; return n; },
    createElementNS: (_ns, tag) => makeElement(tag),
    createDocumentFragment: () => makeElement('fragment'),
    getElementById: (id) => {
      let found = null;
      const walk = (n) => { if (n.id === id) { found = n; return; } for (const c of n.children || []) { walk(c); if (found) return; } };
      walk(docEl);
      if (found) return found;
      if (!fallbackById.has(id)) fallbackById.set(id, makeElement('div', { id, isStub: true }));
      return fallbackById.get(id);
    },
    querySelector: (sel) => {
      const hit = body.querySelector(sel);
      if (hit) return hit;
      if (!fallbackById.has('qs:' + sel)) fallbackById.set('qs:' + sel, makeElement('div', { isStub: true }));
      return fallbackById.get('qs:' + sel);
    },
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener(type, fn) { if (!docListeners.has(type)) docListeners.set(type, []); docListeners.get(type).push(fn); },
    removeEventListener(type, fn) { if (docListeners.has(type)) docListeners.set(type, docListeners.get(type).filter((f) => f !== fn)); },
    dispatch(type, ev = {}) {
      const event = typeof ev.preventDefault === 'function' ? ev : {
        type, target: ev.target || body, button: ev.button ?? 0, clientX: ev.clientX ?? 0, clientY: ev.clientY ?? 0,
        defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this._stopped = true; }, stopImmediatePropagation() { this._stopped = true; },
        ...ev,
      };
      for (const fn of (docListeners.get(type) || [])) { fn(event); if (event._stopped) break; }
      return event;
    },
  };
  docEl._ownerDoc = document;
  body._ownerDoc = document;
  if (setupDom) setupDom({ docEl, body, document, makeElement });

  const localStore = new Map();
  const window = {
    document,
    performance: { now: () => now },
    innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1,
    CSS: { supports: () => true },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
    getComputedStyle: () => ({ display: 'flex', visibility: 'visible', position: 'fixed', opacity: '1', getPropertyValue: () => '' }),
    requestAnimationFrame(cb) { const id = nextRafId++; rafQueue.set(id, cb); return id; },
    cancelAnimationFrame(id) { rafQueue.delete(id); },
    addEventListener(type, fn) { if (!winListeners.has(type)) winListeners.set(type, []); winListeners.get(type).push(fn); },
    removeEventListener(type, fn) { if (winListeners.has(type)) winListeners.set(type, winListeners.get(type).filter((f) => f !== fn)); },
    dispatch(type, ev = {}) { for (const fn of (winListeners.get(type) || [])) fn(ev); },
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    localStorage: {
      getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
      setItem: (k, v) => { localStore.set(k, String(v)); },
      removeItem: (k) => { localStore.delete(k); },
    },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { hash: '', pathname: '/', search: '', origin: 'http://localhost', href: 'http://localhost/' },
    history: { replaceState() {}, pushState() {} },
    navigator: { clipboard: { writeText: async () => {} }, userAgent: 'NodeTest', language: 'zh-CN' },
    CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; this.bubbles = Boolean(init.bubbles); } },
    Event: class { constructor(type, init = {}) { this.type = type; this.bubbles = Boolean(init.bubbles); } },
    Node: class {}, Element: class {}, HTMLElement: class {}, HTMLSelectElement: class {}, HTMLInputElement: class {}, HTMLTextAreaElement: class {},
    Image: class {}, Audio: class { play() { return Promise.resolve(); } pause() {} },
    URL: globalThis.URL, URLSearchParams: globalThis.URLSearchParams,
    fetch: async (targetUrl, init = {}) => {
      apiRecords.push({ path: String(targetUrl), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{"ok":true}' };
    },
    setTimeout(fn, ms = 0) { const id = nextTimerId++; timers.set(id, { fn, due: now + Number(ms || 0) }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval: () => 0, clearInterval() {},
    console,
  };
  window.window = window; window.self = window; window.globalThis = window;

  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const scriptPaths = [...consoleHtml.matchAll(/<script\s+src="\/views\/([^"?]+)(?:\?[^"]*)?"/g)].map((m) => m[1]);
  const context = vm.createContext(window);
  for (const rel of scriptPaths) {
    const code = fs.readFileSync(path.join(REPO_ROOT, 'public/views', rel), 'utf8');
    vm.runInContext(code, context, { filename: rel });
  }
  const flushTimers = () => {
    for (const [tid, t] of [...timers.entries()]) {
      if (t.due <= now) { timers.delete(tid); t.fn(); }
    }
  };
  return {
    window, context, document, docEl, body, apiRecords,
    stepFrames(count = 1, dtMs = 16) {
      for (let i = 0; i < count; i++) {
        now += dtMs;
        flushTimers();
        if (rafQueue.size === 0) continue;
        const entries = [...rafQueue.entries()];
        rafQueue.clear();
        for (const [, cb] of entries) cb(now);
      }
    },
    advanceTime(dt) { now += dt; flushTimers(); },
  };
}

test('Liquid Glass Batch 1: 解析圆角矩形 SDF 法线、能量守恒 7 波长光谱色散与三档比例 RGB 色散 SVG 管线', () => {
  const lgJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');
  const html = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');

  assert.match(lgJs, /vec2 sdRoundBoxGrad\(/);
  assert.match(lgJs, /float circleMap\(/);
  assert.match(lgJs, /uCurvature/);
  assert.match(lgJs, /uVibrancy/);

  const weightMatches = [...lgJs.matchAll(/\* vec3\(([0-9.]+),\s*([0-9.]+),\s*([0-9.]+)\);/g)];
  assert.equal(weightMatches.length, 7);
  let sumR = 0; let sumG = 0; let sumB = 0;
  for (const m of weightMatches) { sumR += Number(m[1]); sumG += Number(m[2]); sumB += Number(m[3]); }
  assert.ok(Math.abs(sumR - 1) < 1e-6 && Math.abs(sumG - 1) < 1e-6 && Math.abs(sumB - 1) < 1e-6);

  for (const id of ['lg-disp-capsule', 'lg-lens-bar', 'lg-lens-card', 'lgDispNodeR', 'lgDispNode', 'lgDispNodeB', 'lgDispBarR', 'lgDispBarG', 'lgDispBarB', 'lgDispCardR', 'lgDispCardG', 'lgDispCardB']) {
    assert.ok(html.includes(`id="${id}"`), `缺少 SVG 节点 #${id}`);
  }
  assert.match(lgCss, /--lg-bar-filter/);
  assert.match(lgCss, /--lg-card-filter/);
});

test('Liquid Glass Batch 2–4 前端物理与调参: LiquidSlider、分段导航、LiquidToggle、按压动态折射高光与曲率/鲜艳度同步', async () => {
  let hostA; let inputA; let hostB; let inputB; let segTrack; let segTabs; let effortTrack; let effortThumb; let effortPills;
  let v2SwitchLabel; let v2SwitchInput; let pillSwitchInput; let tableExcludedChk; let primaryBtn; let metricCard;
  let tunerReset; let inCurv; let inVib;

  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    for (const id of ['lgDispImg', 'lgDispImgBar', 'lgDispImgCard', 'lgDispNodeR', 'lgDispNode', 'lgDispNodeB', 'lgDispBarR', 'lgDispBarG', 'lgDispBarB', 'lgDispCardR', 'lgDispCardG', 'lgDispCardB']) {
      body.appendChild(attach(makeElement('div', { id })));
    }
    hostA = attach(makeElement('div', { classes: ['lg-lens-slider'], width: 200, height: 32, rect: { left: 100, top: 20, width: 200, height: 32 } }));
    inputA = attach(makeElement('input', { classes: ['lg-slider'], type: 'range', min: '0', max: '1', step: '0.01', value: '0.5' }));
    hostA.appendChild(inputA);
    hostB = attach(makeElement('div', { classes: ['lg-lens-slider'], width: 200, height: 32, rect: { left: 100, top: 80, width: 200, height: 32 } }));
    inputB = attach(makeElement('input', { classes: ['lg-slider'], type: 'range', min: '15000', max: '500000', step: '1000', value: '257500' }));
    hostB.appendChild(inputB);
    body.append(hostA, hostB);

    segTrack = attach(makeElement('div', { id: 'testSegTabs', classes: ['v2-main-tabs'], width: 312, height: 44, rect: { left: 20, top: 20, width: 312, height: 44 } }));
    segTabs = [0, 1, 2].map((i) => attach(makeElement('button', {
      classes: i === 0 ? ['v2-main-tab', 'is-active'] : ['v2-main-tab'],
      offsetLeft: 4 + i * 102, offsetTop: 4, width: 100, height: 36, rect: { left: 24 + i * 102, top: 24, width: 100, height: 36 },
    })));
    segTabs.forEach((t) => segTrack.appendChild(t));
    body.appendChild(segTrack);

    effortTrack = attach(makeElement('div', { id: 'msEffortTrack', classes: ['ms-effort-track'], width: 320, height: 44, rect: { left: 10, top: 10, width: 320, height: 44 } }));
    effortThumb = attach(makeElement('div', { id: 'msLgThumb', classes: ['ms-lg-thumb'], width: 96, height: 36 }));
    effortPills = ['low', 'medium', 'high'].map((lvl, i) => attach(makeElement('button', {
      classes: i === 1 ? ['ms-effort-pill', 'is-selected'] : ['ms-effort-pill'],
      dataset: { effortId: lvl }, offsetLeft: 4 + i * 102, offsetTop: 4, width: 98, height: 36, rect: { left: 14 + i * 102, top: 14, width: 98, height: 36 },
    })));
    body.appendChild(effortTrack);

    v2SwitchLabel = attach(makeElement('label', { classes: ['v2-switch'], width: 36, height: 21, rect: { left: 50, top: 200, width: 36, height: 21 } }));
    v2SwitchInput = attach(makeElement('input', { type: 'checkbox', checked: false, attrs: { role: 'switch', 'aria-checked': 'false' } }));
    v2SwitchLabel.append(v2SwitchInput, attach(makeElement('span')));
    pillSwitchInput = attach(makeElement('input', { id: 'testPillSwitch', type: 'checkbox', checked: false, width: 38, height: 22, rect: { left: 120, top: 200, width: 38, height: 22 } }));
    tableExcludedChk = attach(makeElement('input', { type: 'checkbox', attrs: { 'data-slang-select': '1' }, dataset: { slangSelect: '1' } }));
    body.append(v2SwitchLabel, pillSwitchInput, tableExcludedChk);

    primaryBtn = attach(makeElement('button', { classes: ['primary'], width: 120, height: 40, rect: { left: 300, top: 300, width: 120, height: 40 } }));
    const metricGrid = attach(makeElement('div', { classes: ['overview-summary'], width: 600, height: 100 }));
    metricCard = attach(makeElement('div', { classes: ['metric'], width: 180, height: 90, rect: { left: 20, top: 400, width: 180, height: 90 } }));
    metricGrid.appendChild(metricCard);
    body.append(primaryBtn, metricGrid);

    const tunerBtn = attach(makeElement('button', { id: 'lgTunerBtn' }));
    const tunerPop = attach(makeElement('div', { id: 'lgTunerPop', classes: ['lg-tuner-pop'], hidden: true }));
    tunerReset = attach(makeElement('button', { id: 'lgTunerReset' }));
    const inRef = attach(makeElement('input', { id: 'lgInRefract', type: 'range', value: '1.20' }));
    const inDisp = attach(makeElement('input', { id: 'lgInDisp', type: 'range', value: '0.32' }));
    const inRim = attach(makeElement('input', { id: 'lgInRim', type: 'range', value: '0.82' }));
    inCurv = attach(makeElement('input', { id: 'lgInCurv', type: 'range', value: '1.00' }));
    inVib = attach(makeElement('input', { id: 'lgInVib', type: 'range', value: '1.35' }));
    const inSvg = attach(makeElement('input', { id: 'lgInSvg', type: 'range', value: '22' }));
    for (const valId of ['lgValRefract', 'lgValDisp', 'lgValRim', 'lgValCurv', 'lgValVib', 'lgValSvg']) {
      tunerPop.appendChild(attach(makeElement('b', { id: valId })));
    }
    tunerPop.append(tunerReset, inRef, inDisp, inRim, inCurv, inVib, inSvg);
    body.append(tunerBtn, tunerPop);
  });

  // Batch 2: LiquidSlider + Segmented Tabs
  const sliderEng = h.window.__lgSliderEngine;
  assert.equal(sliderEng.isRunning(), false);
  h.document.dispatch('pointerdown', { target: inputA, button: 0, clientX: 200, clientY: 36 });
  h.stepFrames(55, 16);
  assert.ok(parseFloat(hostA.style.getPropertyValue('--press-p')) > 0.98);
  assert.equal(sliderEng.isRunning(), false);

  h.document.dispatch('pointerdown', { target: inputB, button: 0, clientX: 200, clientY: 96 });
  h.stepFrames(45, 16);
  h.advanceTime(16);
  inputA.value = '0.70'; h.document.dispatch('input', { target: inputA });
  inputB.value = '354500'; h.document.dispatch('input', { target: inputB });
  h.stepFrames(2, 16);
  const skewA = parseFloat(hostA.style.getPropertyValue('--thumb-skew'));
  const skewB = parseFloat(hostB.style.getPropertyValue('--thumb-skew'));
  assert.ok(skewA < -1.5 && Math.abs(skewA - skewB) < 0.25);

  inputB.value = '500000'; h.document.dispatch('input', { target: inputB });
  h.window.dispatch('pointermove', { clientX: 600, clientY: 96 });
  h.stepFrames(25, 16);
  const overX = parseFloat(hostB.style.getPropertyValue('--over-x'));
  assert.ok(overX > 5.5 && overX <= 8.05);
  h.window.dispatch('pointerup', {});
  h.stepFrames(90, 16);
  assert.equal(sliderEng.isRunning(), false);

  effortTrack.replaceChildren(effortThumb, ...effortPills);
  vm.runInContext('syncLiquidEffortThumb', h.context)({ immediate: true });
  vm.runInContext('mountLiquidSegmented', h.context)(segTrack, {
    itemSelector: '.v2-main-tab',
    activeClass: 'is-active',
    onPick: (btn) => segTabs.forEach((b) => b.classList.toggle('is-active', b === btn)),
  });
  segTrack.__lgSeg.sync({ immediate: true });
  assert.equal(segTrack.__lgSeg._state.raf, 0);

  // Batch 3: LiquidToggle + Dynamic Press Specular Highlight
  const tgEng = h.window.__lgToggleEngine;
  assert.equal(tgEng.isRunning(), false);
  assert.equal(tgEng.resolveHost(tableExcludedChk), null);
  assert.equal(tgEng.resolveHost(v2SwitchInput)?.kind, 'v2');
  assert.equal(tgEng.resolveHost(pillSwitchInput)?.kind, 'pill');

  pillSwitchInput.dispatch('pointerdown', { button: 0, clientX: 130, clientY: 210 });
  assert.equal(pillSwitchInput.classList.contains('is-toggle-pressing'), true);
  h.stepFrames(55, 16);
  assert.ok(parseFloat(pillSwitchInput.style.getPropertyValue('--tg-press')) > 0.98);
  assert.ok(parseFloat(pillSwitchInput.style.getPropertyValue('--tg-sx')) >= 1.21);
  assert.equal(tgEng.isRunning(), false);

  h.window.dispatch('pointerup', { clientX: 130, clientY: 210 });
  pillSwitchInput.checked = true;
  pillSwitchInput.dispatch('change', {});
  h.stepFrames(2, 16);
  assert.ok(parseFloat(pillSwitchInput.style.getPropertyValue('--tg-sx')) > 1.08);
  assert.ok(parseFloat(pillSwitchInput.style.getPropertyValue('--tg-skew')) < -0.8);
  h.stepFrames(85, 16);
  assert.equal(tgEng.isRunning(), false);
  assert.equal(pillSwitchInput.classList.contains('lg-toggle-live'), false);

  let v2ChangeCount = 0;
  v2SwitchInput.addEventListener('change', () => { v2ChangeCount += 1; });
  v2SwitchInput.dispatch('pointerdown', { button: 0, clientX: 55, clientY: 210 });
  h.window.dispatch('pointermove', { clientX: 260, clientY: 210 });
  h.stepFrames(25, 16);
  const overTgP = parseFloat(v2SwitchLabel.style.getPropertyValue('--tg-p'));
  assert.ok(overTgP > 1.08 && overTgP <= 1.21);
  h.window.dispatch('pointerup', { clientX: 260, clientY: 210 });
  assert.equal(v2SwitchInput.checked, true);
  assert.equal(v2SwitchInput.getAttribute('aria-checked'), 'true');
  assert.equal(v2ChangeCount, 1);
  assert.equal(v2SwitchInput.dispatch('click', {}).defaultPrevented, true);
  h.stepFrames(85, 16);
  assert.equal(tgEng.isRunning(), false);

  primaryBtn.dispatch('pointerdown', { button: 0, clientX: 330, clientY: 310 });
  assert.equal(primaryBtn.getAttribute('data-spring-pressed'), '1');
  assert.equal(primaryBtn.style.getPropertyValue('--press-x'), '25.0%');
  h.document.dispatch('pointermove', { target: primaryBtn, clientX: 390, clientY: 330 });
  assert.equal(primaryBtn.style.getPropertyValue('--press-x'), '75.0%');
  h.window.dispatch('pointerup', {});
  assert.equal(primaryBtn.getAttribute('data-spring-pressed'), null);
  assert.equal(primaryBtn.style.getPropertyValue('--press-boost'), '');

  metricCard.dispatch('pointerdown', { button: 0, clientX: 80, clientY: 430 });
  assert.equal(metricCard.getAttribute('data-card-pressed'), '1');
  assert.equal(metricCard.style.getPropertyValue('--lit-o'), '0.56');
  h.window.dispatch('pointerup', {});
  assert.equal(metricCard.getAttribute('data-card-pressed'), null);

  // Batch 4: 合并进控制中心后的光学滑块 (Vibrancy + Frost) & /api/ui-prefs Sync
  inVib.value = '1.90'; inVib.dispatch('input', {});
  assert.equal(h.docEl.style.getPropertyValue('--lg-vibrancy'), '1.90');
  assert.match(h.docEl.style.getPropertyValue('--lg-card-filter'), /saturate\(2\.46\)/);
  h.advanceTime(260);
  await Promise.resolve();
  const opticsPosts = h.apiRecords.filter((c) => c.path.includes('api/ui-prefs') && c.method === 'POST' && c.body?.optics);
  assert.ok(opticsPosts.length >= 1);
  assert.equal(opticsPosts.at(-1).body.optics.vibrancy, 1.90);
  tunerReset.dispatch('click', {});
  assert.deepEqual({ ...h.window.__lgOptics.get() }, {
    refract: 1.20, disp: 0.32, rim: 0.82, svgScale: 22, curvature: 1.00, vibrancy: 1.35, frost: 8, cardOpacity: 64,
  });
});

test('Liquid Glass Batch 4 后端 /api/ui-prefs 6 维光学参数归一化持久化与 MCP 单文件内联打包解析', async () => {
  const tmpStateDir = fs.mkdtempSync(path.join(REPO_ROOT, '.tmp-lg-prefs-'));
  try {
    const router = createConsoleAdminRoutes({
      cfg: {},
      STATE_DIR: tmpStateDir,
      readJsonSafe: (p, fb) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fb; } },
      atomicWriteJson: (p, obj) => fs.writeFileSync(p, JSON.stringify(obj, null, 2)),
    });
    async function invokeUiPrefs(method, pathname, body = null) {
      let status = 200; let payload = null;
      const handled = await router(
        { method, headers: {} },
        {},
        new URL(pathname, 'http://localhost'),
        {
          readBody: async () => (body || {}),
          sendJson: (data, code = 200) => { status = code; payload = data; },
        },
      );
      assert.equal(handled, true);
      return { status, payload };
    }

    const init = await invokeUiPrefs('GET', '/api/ui-prefs');
    assert.equal(init.status, 200);
    assert.deepEqual(Object.keys(init.payload.prefs).sort(), [
      'blur', 'cardOpacity', 'fileName', 'fit', 'frostedBlur', 'scrim', 'simpleCardOpacity', 'styleMode', 'theme',
    ]);
    assert.deepEqual(init.payload.optics, {
      refract: 1.20, disp: 0.32, rim: 0.82, svgScale: 22, curvature: 1.00, vibrancy: 1.35, frost: 8, cardOpacity: 64,
    });

    await invokeUiPrefs('POST', '/api/ui-prefs', {
      prefs: { styleMode: 'liquid', theme: 'light', blur: 6, scrim: 20, cardOpacity: 70, frostedBlur: 18, simpleCardOpacity: 88, fit: 'contain', fileName: 'cat.webp' },
    });
    const optSave = await invokeUiPrefs('POST', '/api/ui-prefs', {
      optics: { refract: 9.5, disp: -0.4, rim: 1.35, svgScale: 41.7, curvature: 1.65, vibrancy: 2.05 },
    });
    assert.equal(optSave.payload.prefs.theme, 'light');
    assert.equal(optSave.payload.prefs.fileName, 'cat.webp');
    assert.deepEqual(optSave.payload.optics, {
      refract: 2.20, disp: 0, rim: 1.35, svgScale: 42, curvature: 1.65, vibrancy: 2.05, frost: 8, cardOpacity: 64,
    });

    const reload = await invokeUiPrefs('GET', '/api/ui-prefs');
    assert.deepEqual(reload.payload.optics, {
      refract: 2.20, disp: 0, rim: 1.35, svgScale: 42, curvature: 1.65, vibrancy: 2.05, frost: 8, cardOpacity: 64,
    });
  } finally {
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }

  const mcpHtml = buildMcpConsoleHtml();
  assert.ok(mcpHtml.includes('id="lgInFrost"') && mcpHtml.includes('id="lgInRim"') && mcpHtml.includes('id="lgInVib"'));
  assert.ok(mcpHtml.includes('__lgToggleEngine') && mcpHtml.includes('__lgSliderEngine') && mcpHtml.includes('__lgOptics'));
  const inlineScripts = [...mcpHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  assert.ok(inlineScripts.length >= 1);
  for (let i = 0; i < inlineScripts.length; i++) {
    new vm.Script(inlineScripts[i], { filename: `mcp-bundle-${i}.js` });
  }
});

test('Liquid Glass v3.5.0-beta.4: 顶栏光学按钮露出、侧边栏折射通透恢复、首页指标卡静态色散、水滴拨杆与全量滑块透镜同步', () => {
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const memoryJs = (fs.readFileSync(path.join(REPO_ROOT, 'public/views/memory.js'), 'utf8') + '\n' + fs.readFileSync(path.join(REPO_ROOT, 'public/views/memory-starmap.js'), 'utf8'));
  const updaterJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/updater-shared.js'), 'utf8');

  // 1) 外观控制中心按钮 #simpleModeToggle 与内嵌光学预设 #lgTunerPresets 完整存在
  const hubBtnTag = consoleHtml.match(/<button\b[^>]*\bid="simpleModeToggle"[^>]*>/i)?.[0] || '';
  assert.ok(hubBtnTag, 'console.html 应包含 #simpleModeToggle 外观控制中心按钮');
  assert.ok(!/\bhidden\b/i.test(hubBtnTag), '#simpleModeToggle 不应硬编码 hidden 属性');
  assert.ok(consoleHtml.includes('id="lgTunerPresets"'), '外观控制中心应内嵌 #lgTunerPresets 三档材质切换');

  // 2) console.html 中主画布横向滑块挂载 lg-slider，控制中心竖向粗胶囊滑块挂载于 .cc-vslider
  const htmlRanges = [...consoleHtml.matchAll(/<input\b[^>]*\btype="range"[^>]*>/gi)].map((m) => m[0]);
  assert.ok(htmlRanges.length >= 16, `console.html 应至少包含 16 个 range 滑块，实际 ${htmlRanges.length}`);
  const ccRangeIds = new Set(['lgInOpacity', 'lgInFrost', 'lgInRim', 'lgInVib', 'frostedCardAlphaRange', 'frostedPanelBlurRange', 'simpleCardAlphaRange', 'customBgBlurRange', 'customBgScrimRange']);
  for (const tag of htmlRanges) {
    const rid = tag.match(/\bid="([^"]+)"/i)?.[1] || '';
    if (ccRangeIds.has(rid)) continue;
    assert.match(tag, /\bclass="[^"]*\blg-slider\b[^"]*"/, `发现未挂载 lg-slider 的滑块: ${tag}`);
  }
  const memRanges = [...memoryJs.matchAll(/<input\b[^>]*\btype="range"[^>]*>/gi)].map((m) => m[0]);
  assert.ok(memRanges.length >= 2);
  for (const tag of memRanges) {
    assert.match(tag, /\bclass="[^"]*\blg-slider\b[^"]*"/, `memory.js 发现未挂载 lg-slider 的滑块: ${tag}`);
  }

  // 3) 侧边栏不再被后半段高不透明度 0.64 / 0.42 雾面背景遮盖，首页指标卡挂载 --lg-card-filter 且保留嵌套防接缝守卫
  assert.ok(!/html\.lg-webgl-on\s+\.sidebar\s*\{[^}]*0\.64/s.test(lgCss), 'liquid-glass.css 不应残留遮挡侧边栏的 0.64 白底覆盖');
  assert.ok(!/html\.lg-webgl-on\[data-theme="dark"\]\s+\.sidebar\s*\{[^}]*0\.42/s.test(lgCss), 'liquid-glass.css 不应残留遮挡深色侧边栏的 0.42 覆盖');
  assert.match(lgCss, /html\.lg-webgl-on\s+\.sidebar\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*0\.22\)/s);
  assert.match(lgCss, /\.overview-summary\s+>\s*\.metric\s*\{[^}]*rgba\(56,\s*189,\s*248/s);
  assert.match(lgCss, /html\.lg-webgl-on\s+\.overview-summary\s+>\s*\.metric\s*\{[^}]*var\(--lg-card-filter/s);
  assert.match(lgCss, /\.card\s+\.overview-summary\s+\.metric[\s\S]*?backdrop-filter:\s*none\s*!important/);

  // 4) 胶囊开关静止态即具备径向立体冰晶水滴高光与青紫棱镜内缘
  assert.match(lgCss, /\.v2-switch\s+span::after\s*\{[^}]*radial-gradient\(/s);
  assert.match(lgCss, /input\[type="checkbox"\]:not\(\[data-slang-select\]\)[\s\S]*?::after\s*\{[^}]*radial-gradient\(/);

  // 5) upgradeLgGlassSliders 继承弹性布局行内尺寸并在程序直接修改 .value / .disabled 时同步 --pct 与 .is-disabled
  class MockElem {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.parentElement = null;
      this._classes = new Set();
      this._styleMap = new Map();
      this.style = {
        flex: '',
        minWidth: '',
        maxWidth: '',
        width: '',
        flexGrow: '',
        flexShrink: '',
        flexBasis: '',
        setProperty: (k, v) => { this._styleMap.set(k, String(v)); },
        getPropertyValue: (k) => this._styleMap.get(k) || '',
      };
      this.classList = {
        add: (...cs) => cs.forEach((c) => this._classes.add(c)),
        remove: (...cs) => cs.forEach((c) => this._classes.delete(c)),
        contains: (c) => this._classes.has(c),
        toggle: (c, force) => {
          const on = force === undefined ? !this._classes.has(c) : Boolean(force);
          if (on) this._classes.add(c); else this._classes.delete(c);
          return on;
        },
      };
    }
    set className(v) {
      this._classes = new Set(String(v || '').split(/\s+/).filter(Boolean));
    }
    get className() {
      return [...this._classes].join(' ');
    }
    appendChild(ch) {
      ch.parentNode = this;
      ch.parentElement = this;
      this.children.push(ch);
      return ch;
    }
    append(...chs) {
      chs.forEach((ch) => this.appendChild(ch));
    }
    insertBefore(newNode, refNode) {
      const idx = this.children.indexOf(refNode);
      newNode.parentNode = this;
      newNode.parentElement = this;
      if (idx >= 0) this.children.splice(idx, 0, newNode);
      else this.children.push(newNode);
      return newNode;
    }
    closest(sel) {
      if (sel === '.lg-lens-slider') {
        let cur = this;
        while (cur) {
          if (cur.classList?.contains('lg-lens-slider')) return cur;
          cur = cur.parentElement;
        }
      }
      return null;
    }
  }
  class MockRangeInput extends MockElem {
    constructor() {
      super('input');
      this._val = '30';
      this._dis = false;
      this.min = '0';
      this.max = '100';
      this.className = 'lg-slider';
      this.style.flex = '1';
      this.style.minWidth = '150px';
      this.style.maxWidth = '240px';
    }
    get value() { return this._val; }
    set value(v) { this._val = String(v); }
    get disabled() { return this._dis; }
    set disabled(v) { this._dis = Boolean(v); }
  }

  const row = new MockElem('div');
  const range = new MockRangeInput();
  row.appendChild(range);
  const rootDoc = {
    createElement: (t) => new MockElem(t),
    querySelectorAll: (sel) => (sel === 'input[type="range"].lg-slider' ? [range] : []),
  };
  const fnSrc = updaterJs.slice(0, updaterJs.indexOf('// ── Apple Liquid Glass 果冻折射透镜滑块'));
  const ctx = vm.createContext({ document: rootDoc, HTMLInputElement: MockRangeInput });
  vm.runInContext(fnSrc, ctx);
  ctx.upgradeLgGlassSliders(rootDoc);

  const wrap = range.parentElement;
  assert.ok(wrap && wrap.classList.contains('lg-lens-slider'));
  assert.equal(wrap.style.flex, '1');
  assert.equal(wrap.style.minWidth, '150px');
  assert.equal(wrap.style.maxWidth, '240px');
  assert.equal(range.style.minWidth, '');
  assert.equal(wrap.style.getPropertyValue('--pct'), '30.00%');

  // 程序直接赋值 value 与 disabled 自动同步包装器
  range.value = '75';
  assert.equal(wrap.style.getPropertyValue('--pct'), '75.00%');
  assert.equal(wrap.style.getPropertyValue('--pct-ratio'), '0.7500');
  range.disabled = true;
  assert.equal(wrap.classList.contains('is-disabled'), true);
  range.disabled = false;
  assert.equal(wrap.classList.contains('is-disabled'), false);
});

test('Liquid Glass v3.5.0-beta.5: Apple iOS 26 实心白瓷融化全透明折射水滴滑块、objectBoundingBox Retina 位移贴图修复与 1.52x 按压膨胀', () => {
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const lgJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');

  // 1) 修复 #lgSvgDefs 0x0 视口导致 <feImage width="100%"> 塌缩为 0x0 的问题：4 套滤镜统一采用 primitiveUnits="objectBoundingBox" + width="1" height="1"
  for (const fid of ['lg-lens-thumb-filter', 'lg-disp-capsule', 'lg-lens-bar', 'lg-lens-card']) {
    const filterRe = new RegExp(`<filter\\b[^>]*\\bid="${fid}"[^>]*primitiveUnits="objectBoundingBox"[^>]*>`, 'i');
    assert.match(consoleHtml, filterRe, `${fid} 必须声明 primitiveUnits="objectBoundingBox"`);
  }
  for (const imgId of ['lgDispImgThumb', 'lgDispImg', 'lgDispImgBar', 'lgDispImgCard']) {
    const imgRe = new RegExp(`<feImage\\b[^>]*\\bid="${imgId}"[^>]*\\bwidth="1"[^>]*\\bheight="1"`, 'i');
    assert.match(consoleHtml, imgRe, `${imgId} 必须使用归一化 width="1" height="1" 适配任意 Retina DPR`);
  }
  assert.ok(!/width:\s*0;\s*height:\s*0;/s.test(lgCss.match(/#lgSvgDefs\s*\{[^}]*\}/)?.[0] || ''), '#lgSvgDefs 不得使用 0x0 宽高导致 Blink 跳过 feImage 解码');

  // 2) Apple iOS 26 滑块形态：静止白瓷外壳 (1 - pressProgress) 融化归零、零模糊透明水滴折射、对角菲涅尔旋转亮环与修复浅色模式选择器
  assert.match(lgJs, /function generateSliderDropletMapUrl\(/);
  assert.match(lgJs, /'--lg-thumb-filter'/);
  assert.ok(!lgCss.includes('html.light .lg-lens-track'), '不得残留无效的 html.light 选择器');
  assert.match(lgCss, /:root:not\(\[data-theme="dark"\]\)\s+\.lg-lens-track/);
  assert.match(lgCss, /\.lg-lens-thumb::before\s*\{[^}]*opacity:\s*clamp\(0,\s*calc\(1\s*-\s*var\(--press-p,\s*0\)\s*\*\s*1\.12\),\s*1\)/s);
  assert.match(lgCss, /\.lg-lens-thumb::after\s*\{[^}]*conic-gradient\(/s);
  const thumbRule = lgCss.match(/\.lg-lens-thumb\s*\{[^}]*\}/)?.[0] || '';
  assert.ok(!/blur\(/i.test(thumbRule), 'Apple 水滴透镜本体不得添加磨砂 blur() 糊掉底层轨道分界线');

  // 3) 按压态膨胀至 >= 1.50x 真实 Apple 水滴尺度，松手回弹收敛后零空转
  let host; let input;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    for (const id of ['lgDispImgThumb', 'lgDispImg', 'lgDispImgBar', 'lgDispImgCard', 'lgDispThumbR', 'lgDispThumbG', 'lgDispThumbB', 'lgDispNodeR', 'lgDispNode', 'lgDispNodeB', 'lgDispBarR', 'lgDispBarG', 'lgDispBarB', 'lgDispCardR', 'lgDispCardG', 'lgDispCardB']) {
      body.appendChild(attach(makeElement('div', { id })));
    }
    host = attach(makeElement('div', { classes: ['lg-lens-slider'], width: 200, height: 34, rect: { left: 100, top: 20, width: 200, height: 34 } }));
    input = attach(makeElement('input', { classes: ['lg-slider'], type: 'range', min: '0', max: '100', step: '1', value: '50' }));
    host.appendChild(input);
    body.appendChild(host);
  });
  assert.match(h.docEl.style.getPropertyValue('--lg-thumb-filter'), /url\(#lg-lens-thumb-filter\)/);
  assert.ok(!/blur\(/i.test(h.docEl.style.getPropertyValue('--lg-thumb-filter')));
  h.document.dispatch('pointerdown', { target: input, button: 0, clientX: 200, clientY: 36 });
  h.stepFrames(60, 16);
  assert.ok(parseFloat(host.style.getPropertyValue('--thumb-sx')) >= 1.50, '按压水滴横向膨胀应达到 1.52x');
  assert.ok(parseFloat(host.style.getPropertyValue('--thumb-sy')) >= 1.44, '按压水滴纵向膨胀应达到 1.46x');
  h.window.dispatch('pointerup', {});
  h.stepFrames(85, 16);
  assert.equal(h.window.__lgSliderEngine.isRunning(), false);
});

test('Liquid Glass v3.5.0-beta.6: 分段选项卡 (.ms-lg-thumb / .lg-seg-thumb) 按压与飞跃跳档低雾度全透明放大水滴折射升级', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const googleCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/google-dark.css'), 'utf8');
  const lgJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');

  // 1) 零模糊 --lg-seg-droplet-filter 与分段专属连续凸水滴贴图 generateSegmentedDropletMapUrl
  assert.match(lgJs, /function generateSegmentedDropletMapUrl\(/);
  assert.match(lgJs, /'--lg-seg-droplet-filter'/);
  assert.match(lgCss, /\.ms-lg-thumb::before\s*\{[^}]*opacity:\s*clamp\(0,\s*calc\(1\s*-\s*var\(--seg-press-p,\s*0\)\s*\*\s*1\.15\),\s*1\)/s);
  assert.match(lgCss, /\.ms-lg-thumb::after\s*\{[^}]*conic-gradient\(/s);
  assert.match(lgCss, /\.has-lg-thumb\.is-droplet-live\s+\.lg-seg-thumb\s*\{[^}]*z-index:\s*1;/s);
  assert.match(googleCss, /\.ms-lg-thumb::before,[\s\S]*?display:\s*none\s*!important/);

  // 2) 运行时验证按压膨胀 (>=1.08x / >=1.15y)、水滴状态类 is-droplet-live、跳档水滴消融与静止收敛零 rAF
  let segTrack; let segTabs; let effortTrack; let effortThumb; let effortPills;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    for (const id of ['lgDispImgThumb', 'lgDispImg', 'lgDispImgBar', 'lgDispImgCard', 'lgDispThumbR', 'lgDispThumbG', 'lgDispThumbB', 'lgDispNodeR', 'lgDispNode', 'lgDispNodeB', 'lgDispBarR', 'lgDispBarG', 'lgDispBarB', 'lgDispCardR', 'lgDispCardG', 'lgDispCardB']) {
      body.appendChild(attach(makeElement('div', { id })));
    }
    segTrack = attach(makeElement('div', { id: 'testSegTabsB6', classes: ['v2-main-tabs'], width: 312, height: 44, rect: { left: 20, top: 20, width: 312, height: 44 } }));
    segTabs = [0, 1, 2].map((i) => attach(makeElement('button', {
      classes: i === 0 ? ['v2-main-tab', 'is-active'] : ['v2-main-tab'],
      offsetLeft: 4 + i * 102, offsetTop: 4, width: 100, height: 36, rect: { left: 24 + i * 102, top: 24, width: 100, height: 36 },
    })));
    segTabs.forEach((t) => segTrack.appendChild(t));

    effortTrack = attach(makeElement('div', { id: 'msEffortTrack', classes: ['ms-effort-track'], width: 320, height: 44, rect: { left: 10, top: 80, width: 320, height: 44 } }));
    effortThumb = attach(makeElement('div', { id: 'msLgThumb', classes: ['ms-lg-thumb'], width: 96, height: 36 }));
    effortPills = ['low', 'medium', 'high'].map((lvl, i) => attach(makeElement('button', {
      classes: i === 0 ? ['ms-effort-pill', 'is-selected'] : ['ms-effort-pill'],
      dataset: { effortId: lvl }, offsetLeft: 4 + i * 102, offsetTop: 4, width: 98, height: 36, rect: { left: 14 + i * 102, top: 84, width: 98, height: 36 },
    })));
    effortTrack.append(effortThumb, ...effortPills);
    body.append(segTrack, effortTrack);
  });

  assert.ok(!/url\(#lg-disp-capsule\)/.test(h.docEl.style.getPropertyValue('--lg-seg-droplet-filter')), '可变宽分段胶囊不得挂载固定宽高比位移贴图');
  assert.ok(!/blur\(/i.test(h.docEl.style.getPropertyValue('--lg-seg-droplet-filter')), '分段水滴激活滤镜不得含 blur()');

  const seg = vm.runInContext('mountLiquidSegmented', h.context)(segTrack, {
    itemSelector: '.v2-main-tab',
    activeClass: 'is-active',
    onPick: (btn) => segTabs.forEach((b) => b.classList.toggle('is-active', b === btn)),
  });
  seg.sync({ immediate: true });
  const segThumbEl = segTrack.children[0];

  // 按压态：珠光层消融 (--seg-press-p -> 1)、is-droplet-live 激活、纵向膨胀 >= 1.15x
  segTrack.dispatch('pointerdown', { button: 0, clientX: 60, clientY: 36, target: segTabs[0] });
  h.stepFrames(45, 16);
  assert.equal(segTrack.classList.contains('is-droplet-live'), true);
  assert.ok(parseFloat(segTrack.style.getPropertyValue('--seg-press-p')) > 0.98);
  const scaleMatch = segThumbEl.style.transform.match(/scale\(([0-9.]+),\s*([0-9.]+)\)/);
  assert.ok(scaleMatch && parseFloat(scaleMatch[1]) >= 1.08 && parseFloat(scaleMatch[2]) >= 1.15, `分段水滴按压膨胀不足: ${segThumbEl.style.transform}`);
  h.window.dispatch('pointerup', {});
  h.stepFrames(75, 16);
  assert.equal(segTrack.classList.contains('is-droplet-live'), false);
  assert.equal(seg._state.raf, 0);

  // 点选跨档飞跃：滑行途中耦合水滴消融度化为透明放大水滴，落地重新凝结并停帧
  segTabs[0].classList.remove('is-active');
  segTabs[2].classList.add('is-active');
  seg.sync();
  h.stepFrames(3, 16);
  assert.equal(segTrack.classList.contains('is-droplet-live'), true);
  assert.ok(parseFloat(segTrack.style.getPropertyValue('--seg-press-p')) > 0.35);
  h.stepFrames(95, 16);
  assert.equal(segTrack.classList.contains('is-droplet-live'), false);
  assert.equal(segTrack.style.getPropertyValue('--seg-press-p'), '0');
  assert.equal(seg._state.raf, 0);

  // 同步验证 #msEffortTrack (.ms-lg-thumb) 按压与跨档飞跃水滴
  const livePills = effortTrack.querySelectorAll('button.ms-effort-pill');
  livePills.forEach((p, idx) => { p.offsetLeft = 4 + idx * 102; p.offsetTop = 4; p.offsetWidth = 98; p.offsetHeight = 36; });
  vm.runInContext('syncLiquidEffortThumb({ immediate: true });', h.context);
  effortTrack.dispatch('pointerdown', { button: 0, clientX: 40, clientY: 96, target: livePills[0] });
  h.stepFrames(45, 16);
  assert.equal(effortTrack.classList.contains('is-droplet-live'), true);
  assert.ok(parseFloat(effortTrack.style.getPropertyValue('--seg-press-p')) > 0.98);
  h.window.dispatch('pointerup', {});
  h.stepFrames(75, 16);
  assert.equal(effortTrack.classList.contains('is-droplet-live'), false);

  livePills.forEach((p, idx) => p.classList.toggle('is-selected', idx === livePills.length - 1));
  vm.runInContext('syncLiquidEffortThumb();', h.context);
  h.stepFrames(3, 16);
  assert.equal(effortTrack.classList.contains('is-droplet-live'), true);
  assert.ok(parseFloat(effortTrack.style.getPropertyValue('--seg-press-p')) > 0.35);
  h.stepFrames(95, 16);
  assert.equal(effortTrack.classList.contains('is-droplet-live'), false);
  assert.equal(effortTrack.style.getPropertyValue('--seg-press-p'), '0');
});

test('Liquid Glass v3.5.0-beta.7: 宽分段选项卡 (#slangMainTabs) 零文字撕裂重影修复与滑块 (.lg-lens-slider) 原生矢量镜像轨道水滴升级', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const googleCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/google-dark.css'), 'utf8');

  // 1) 分段胶囊全生命周期维持 z-index: 1（位于 z-index: 2 前景文字下方），且移除 .lg-lens-thumb 上引发边缘彩虹钳位的 SVG backdrop-filter
  assert.ok(!/\.has-lg-thumb\.is-droplet-live\s+\.lg-seg-thumb\s*\{[^}]*z-index:\s*3/s.test(lgCss), '分段胶囊激活态不得越过 z-index: 2 前景文字层');
  assert.ok(!/@supports\s*\(backdrop-filter:\s*url\(#lg-lens-thumb-filter\)\)\s*\{\s*\.lg-lens-thumb/s.test(lgCss), '滑块拇指不得使用 Chromium 边界钳位的 SVG backdrop-filter');
  assert.match(lgCss, /\.lg-lens-mirror\s*\{[^}]*width:\s*var\(--slider-w,\s*200px\)/s);
  assert.match(lgCss, /\.lg-lens-mirror-fill\s*\{[^}]*width:\s*var\(--pct,\s*0%\)/s);
  assert.match(googleCss, /\.lg-lens-mirror,[\s\S]*?display:\s*none\s*!important/);

  // 2) 运行时验证：13:1 超宽分段标签（模拟 #slangMainTabs 480x36「候选词」）零位移滤镜污染 + 滑块悬停 100% 白瓷零预融化、按压 1.52x 矢量轨道镜像同步
  let wideTrack; let wideTabs; let sliderWrap; let sliderInput;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    for (const id of ['lgDispImgThumb', 'lgDispImg', 'lgDispImgBar', 'lgDispImgCard', 'lgDispThumbR', 'lgDispThumbG', 'lgDispThumbB', 'lgDispNodeR', 'lgDispNode', 'lgDispNodeB', 'lgDispBarR', 'lgDispBarG', 'lgDispBarB', 'lgDispCardR', 'lgDispCardG', 'lgDispCardB']) {
      body.appendChild(attach(makeElement('div', { id })));
    }
    wideTrack = attach(makeElement('div', { id: 'testWideSlangTabs', classes: ['v2-main-tabs'], width: 980, height: 48, rect: { left: 20, top: 20, width: 980, height: 48 } }));
    wideTabs = [0, 1].map((i) => attach(makeElement('button', {
      classes: i === 0 ? ['v2-main-tab', 'is-active'] : ['v2-main-tab'],
      offsetLeft: 6 + i * 486, offsetTop: 6, width: 480, height: 36, rect: { left: 26 + i * 486, top: 26, width: 480, height: 36 },
    })));
    wideTabs.forEach((t) => wideTrack.appendChild(t));

    sliderWrap = attach(makeElement('div', { classes: ['lg-lens-slider'], width: 240, height: 34, rect: { left: 40, top: 120, width: 240, height: 34 } }));
    sliderInput = attach(makeElement('input', { classes: ['lg-slider'], type: 'range', min: '0', max: '100', step: '1', value: '40' }));
    sliderWrap.appendChild(sliderInput);
    body.append(wideTrack, sliderWrap);
  });

  assert.ok(!/url\(#lg-disp-capsule\)/.test(h.docEl.style.getPropertyValue('--lg-seg-droplet-filter')));
  assert.ok(!/url\(#lg-disp-capsule\)/.test(h.docEl.style.getPropertyValue('--lg-pill-filter')));

  const wideSeg = vm.runInContext('mountLiquidSegmented', h.context)(wideTrack, {
    itemSelector: '.v2-main-tab',
    activeClass: 'is-active',
    onPick: (btn) => wideTabs.forEach((b) => b.classList.toggle('is-active', b === btn)),
  });
  wideSeg.sync({ immediate: true });
  assert.equal(wideTrack.children[0].style.width, '480.00px');

  // 滑块自动补齐 .lg-lens-thumb > .lg-lens-mirror > .lg-lens-mirror-fill 并同步真实像素宽度 --slider-w
  const thumb = sliderWrap.children.find((c) => c.classList?.contains('lg-lens-thumb'));
  assert.ok(thumb, 'upgradeLgGlassSliders 应挂载 .lg-lens-thumb');
  const mirror = thumb.children.find((c) => c.classList?.contains('lg-lens-mirror'));
  assert.ok(mirror && mirror.children.some((c) => c.classList?.contains('lg-lens-mirror-fill')), '.lg-lens-thumb 内部应挂载 .lg-lens-mirror 与 .lg-lens-mirror-fill');
  assert.equal(sliderWrap.style.getPropertyValue('--slider-w'), '240.00px');

  // 悬停态 (mouseover)：微抬升但 --press-p 严格维持 0.0000（白瓷外壳 100% 实心不发灰半透明）
  h.document.dispatch('mouseover', { target: sliderInput, relatedTarget: null });
  h.stepFrames(45, 16);
  assert.equal(sliderWrap.style.getPropertyValue('--press-p'), '0.0000', '悬停态不得提前融化白瓷外壳');
  assert.ok(parseFloat(sliderWrap.style.getPropertyValue('--thumb-sx')) >= 1.05);

  // 按压态 (pointerdown)：白瓷外壳完全消融 (--press-p > 0.98) 且水滴膨胀 >= 1.50x 放大内部矢量镜像轨道
  h.document.dispatch('pointerdown', { target: sliderInput, button: 0, clientX: 136, clientY: 137 });
  h.stepFrames(60, 16);
  assert.ok(parseFloat(sliderWrap.style.getPropertyValue('--press-p')) > 0.98);
  assert.ok(parseFloat(sliderWrap.style.getPropertyValue('--thumb-sx')) >= 1.50);
  h.window.dispatch('pointerup', {});
  h.document.dispatch('mouseout', { target: sliderInput, relatedTarget: null });
  h.stepFrames(90, 16);
  assert.equal(sliderWrap.style.getPropertyValue('--press-p'), '0.0000');
  assert.equal(h.window.__lgSliderEngine.isRunning(), false);
});

test('Liquid Glass v3.5.0-beta.12: 高透双对角菲涅尔折射倒角、极光焦散光脉、侧边栏斯涅尔真折射解封与 Emil apple-design 轻拂动量投射', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const lgJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');
  const routerJs = (fs.readFileSync(path.join(REPO_ROOT, 'public/views/router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(REPO_ROOT, 'public/views/overview-dashboard.js'), 'utf8'));

  // 1) 高透玻璃底色 + 135°/315° 静态双对角菲涅尔镜面环 + 极光焦散光脉 + 侧边栏真折射解封
  assert.match(lgCss, /--card:\s*rgba\(255,\s*255,\s*255,\s*0\.42\)/);
  assert.match(lgCss, /--card:\s*rgba\(13,\s*19,\s*38,\s*0\.27\)/);
  assert.match(lgCss, /html\.lg-webgl-on\s+\.sidebar\s*\{[^}]*blur\(3px\)/s);
  assert.match(lgCss, /:is\(\.topbar,\s*\.save-bar,\s*\.sidebar,\s*\.overview-summary\s*>\s*\.metric,\s*section\.card,\s*\.modal,\s*\.lg-tuner-pop,\s*#bgSettingsPopover\)::before/);
  assert.match(lgCss, /font-variant-numeric:\s*tabular-nums/);
  assert.match(lgCss, /letter-spacing:\s*-0\.022em/);
  assert.match(lgCss, /@keyframes\s+subDropdownPop[\s\S]*?scale\(0\.95\)/);
  assert.match(lgJs, /float causticA = pow\(/);
  assert.match(lgJs, /mag:\s*0\.2[68]/);
  assert.match(routerJs, /maxDelay:\s*(?:90|120)/);

  // 2) Emil apple-design / gestures 轻拂释放速度投射：分段选项卡与拨杆开关快速轻拂未过半程即可跨档着陆并继承速度
  let segTrack; let segTabs; let v2SwitchLabel; let v2SwitchInput;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    for (const id of ['lgDispImgThumb', 'lgDispImg', 'lgDispImgBar', 'lgDispImgCard', 'lgDispThumbR', 'lgDispThumbG', 'lgDispThumbB', 'lgDispNodeR', 'lgDispNode', 'lgDispNodeB', 'lgDispBarR', 'lgDispBarG', 'lgDispBarB', 'lgDispCardR', 'lgDispCardG', 'lgDispCardB']) {
      body.appendChild(attach(makeElement('div', { id })));
    }
    segTrack = attach(makeElement('div', { id: 'testSegFlick', classes: ['v2-main-tabs'], width: 312, height: 44, rect: { left: 20, top: 20, width: 312, height: 44 } }));
    segTabs = [0, 1, 2].map((i) => attach(makeElement('button', {
      classes: i === 0 ? ['v2-main-tab', 'is-active'] : ['v2-main-tab'],
      offsetLeft: 4 + i * 102, offsetTop: 4, width: 100, height: 36, rect: { left: 24 + i * 102, top: 24, width: 100, height: 36 },
    })));
    segTabs.forEach((t) => segTrack.appendChild(t));

    v2SwitchLabel = attach(makeElement('label', { classes: ['v2-switch'], width: 44, height: 24, rect: { left: 50, top: 200, width: 44, height: 24 } }));
    v2SwitchInput = attach(makeElement('input', { type: 'checkbox', checked: false, attrs: { role: 'switch', 'aria-checked': 'false' } }));
    v2SwitchLabel.append(v2SwitchInput, attach(makeElement('span')));
    body.append(segTrack, v2SwitchLabel);
  });

  const seg = vm.runInContext('mountLiquidSegmented', h.context)(segTrack, {
    itemSelector: '.v2-main-tab',
    activeClass: 'is-active',
    onPick: (btn) => segTabs.forEach((b) => b.classList.toggle('is-active', b === btn)),
  });
  seg.sync({ immediate: true });

  // 在第 0 档内部 (clientX: 40 -> 88，尚未跨过第 0/1 档中线 125px) 以 ~1500px/s 快速向右轻拂松手，动量投射应自动跨入第 1 档！
  segTrack.dispatch('pointerdown', { button: 0, clientX: 40, clientY: 36, target: segTabs[0] });
  h.advanceTime(16);
  h.window.dispatch('pointermove', { clientX: 62, clientY: 36 });
  h.advanceTime(16);
  h.window.dispatch('pointermove', { clientX: 88, clientY: 36 });
  h.advanceTime(8);
  h.window.dispatch('pointerup', { clientX: 88, clientY: 36 });
  assert.equal(segTabs[1].classList.contains('is-active'), true, '快速轻拂释放速度前向投射应自动跨入右侧相邻分段');
  h.stepFrames(80, 16);

  // 拨杆开关同样在未过中点 (30% 行程) 时向右轻拂松手，应凭借速度投射翻转为 checked=true
  h.document.dispatch('pointerdown', { button: 0, clientX: 60, clientY: 210, target: v2SwitchLabel });
  h.advanceTime(12);
  h.window.dispatch('pointermove', { clientX: 67, clientY: 210 });
  h.advanceTime(8);
  h.window.dispatch('pointerup', { clientX: 67, clientY: 210 });
  assert.equal(v2SwitchInput.checked, true, '拨杆开关轻拂速度投射应自动完成开启');
  h.stepFrames(85, 16);
});

test('Liquid Glass v3.5.0-beta.18: Apple 零底影清透水晶滑轨 + 超椭圆曲边掠过标题斯涅尔折射与三通道 RGB 文字色散透镜验证', () => {
  let segTrack; let segTabs; let svgDefsHost; let lastMapImageData = null;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    svgDefsHost = attach(makeElement('svg', { id: 'lgSvgDefs', width: 1, height: 1 }));
    svgDefsHost.appendChild(attach(makeElement('defs', {})));
    body.appendChild(svgDefsHost);

    // 注入真实像素级 Canvas 2D 内存上下文以验证超椭圆曲边贴图：中心平坦区必须精确为 RGB(128,128) 零位移，边缘弧带必须向外径向折射
    const origCreate = document.createElement;
    document.createElement = (tag) => {
      const el = origCreate(tag);
      if (String(tag).toLowerCase() === 'canvas') {
        el.getContext = () => ({
          createImageData: (w, hPx) => ({ width: w, height: hPx, data: new Uint8ClampedArray(w * hPx * 4) }),
          putImageData: (img) => { lastMapImageData = img; },
        });
        el.toDataURL = () => 'data:image/png;base64,stub';
      }
      return el;
    };

    segTrack = attach(makeElement('div', { id: 'testPrismRimTabs', classes: ['v2-main-tabs'], width: 320, height: 40, rect: { left: 20, top: 20, width: 320, height: 40 } }));
    segTabs = ['运行总览', '实时围观', '猫猫形象'].map((label, i) => {
      const b = attach(makeElement('button', {
        classes: i === 0 ? ['v2-main-tab', 'is-active'] : ['v2-main-tab'],
        offsetLeft: 4 + i * 104, offsetTop: 4, width: 100, height: 32,
        rect: { left: 24 + i * 104, top: 24, width: 100, height: 32 },
      }));
      b.textContent = label;
      segTrack.appendChild(b);
      return b;
    });
    body.appendChild(segTrack);
  });

  const seg = vm.runInContext('mountLiquidSegmented', h.context)(segTrack, {
    itemSelector: '.v2-main-tab',
    activeClass: 'is-active',
    onPick: (btn) => segTabs.forEach((b) => b.classList.toggle('is-active', b === btn)),
  });
  seg.sync({ immediate: true });
  assert.equal(segTrack.children[0].classList.contains('lg-seg-thumb'), true, 'children[0] 必须始终保持为底层 .lg-seg-thumb');

  // 滑块在已挂载 .has-lg-thumb 的轨道内点按按钮时，严禁触发通用按钮 [data-spring-pressed="1"] 方框底影
  h.document.dispatch('pointerdown', { button: 0, clientX: 50, clientY: 36, target: segTabs[0] });
  assert.equal(segTabs[0].getAttribute('data-spring-pressed'), null, '滑轨内标签项严禁叠加通用按钮按压底影框');

  // 拖拽水滴横跨第 0 档与第 1 档交界处（玻璃左右弯曲边框同时切过两枚标题！）
  segTrack.dispatch('pointerdown', { button: 0, clientX: 55, clientY: 36, target: segTabs[0] });
  h.advanceTime(16);
  h.window.dispatch('pointermove', { clientX: 124, clientY: 36 });
  h.stepFrames(8, 16);

  const optics = vm.runInContext('window.__lgDropletTextOptics', h.context);
  const rec = optics.getTrackRecord(segTrack);
  assert.ok(rec && rec.lens.classList.contains('is-live'), '拖拽跨标题时应激活前景曲边折射色散透镜 .lg-droplet-lens.is-live');
  assert.match(rec.viewport.style.filter, /^url\(#lg-droplet-prism-/, '前景视口必须挂载像素级 userSpaceOnUse 三通道色散 SVG 滤镜');
  assert.ok(rec.trackFilter && rec.trackFilter.filterEl && rec.trackFilter.feImg, '每条滑轨必须持有独立像素级 userSpaceOnUse 滤镜实例');
  assert.equal(rec.trackFilter.filterEl.getAttribute('filterUnits'), 'userSpaceOnUse', 'filterUnits 必须为像素级 userSpaceOnUse');
  assert.notEqual(rec.trackFilter.feImg.getAttribute('width'), '100%', 'feImage 严禁在 1x1 #lgSvgDefs 内使用 100% 导致位移贴图坍缩为 1px');
  assert.ok(Number(rec.trackFilter.feImg.getAttribute('width')) >= 80, 'feImage 宽度必须实时同步为水滴真实像素宽度');
  assert.ok(Number(rec.trackFilter.feImg.getAttribute('height')) >= 24, 'feImage 高度必须实时同步为水滴真实像素高度');
  assert.equal(segTrack.classList.contains('is-rim-lens-active'), true);
  assert.equal(segTabs[0].classList.contains('is-lg-under-droplet'), true, '被水滴左半边覆盖的标题应启用胶囊圆角 XOR 镂空防重影');
  assert.equal(segTabs[1].classList.contains('is-lg-under-droplet'), true, '被水滴右半边覆盖的标题应启用胶囊圆角 XOR 镂空防重影');
  assert.equal(segTabs[2].classList.contains('is-lg-under-droplet'), false, '未被水滴触及的标题不得挂载遮罩');
  assert.equal(segTrack.querySelectorAll('.v2-main-tab').length, 3, '透镜内部克隆节点严禁污染真实轨道按钮选择器');

  // 校验生成的超椭圆曲边位移贴图像素分布：正中心平坦区必须为严格 (128,128) 零位移零色散，左右曲边必须呈现对称反向斯涅尔径向偏折
  assert.ok(lastMapImageData && lastMapImageData.width >= 96 && lastMapImageData.height >= 28);
  const mw = lastMapImageData.width;
  const mh = lastMapImageData.height;
  const midIdx = (Math.floor(mh / 2) * mw + Math.floor(mw / 2)) * 4;
  assert.equal(lastMapImageData.data[midIdx], 128, '水滴中心平坦区 X 位移必须为 128（零畸变零色散）');
  assert.equal(lastMapImageData.data[midIdx + 1], 128, '水滴中心平坦区 Y 位移必须为 128（零畸变零色散）');
  const leftRimIdx = (Math.floor(mh / 2) * mw + 3) * 4;
  const rightRimIdx = (Math.floor(mh / 2) * mw + (mw - 4)) * 4;
  assert.ok(lastMapImageData.data[leftRimIdx] > 140, `左曲边应向内采样拉伸字形 (>140, 实测 ${lastMapImageData.data[leftRimIdx]})`);
  assert.ok(lastMapImageData.data[rightRimIdx] < 116, `右曲边应向内采样拉伸字形 (<116, 实测 ${lastMapImageData.data[rightRimIdx]})`);

  // 松手着陆静止后：前景折射透镜与底层 XOR 镂空遮罩必须 100% 卸载归零，恢复原生静态文字零 GPU 开销
  h.window.dispatch('pointerup', { clientX: 124, clientY: 36 });
  h.stepFrames(85, 16);
  assert.equal(rec.lens.classList.contains('is-live'), false, '静止着陆后应自动休眠前景曲边色散透镜');
  assert.equal(segTrack.classList.contains('is-rim-lens-active'), false);
  assert.equal(segTabs[0].classList.contains('is-lg-under-droplet'), false);
  assert.equal(segTabs[1].classList.contains('is-lg-under-droplet'), false);
});

test('Liquid Glass v3.5.0-beta.25: 110ms/330ms 非对称临界阻尼成形消融弹簧、滞后 gelSpring、outerContour 背光暗边与拨杆开关 1.68×1.52 扁椭球轨道折射验证', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const googleCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/google-dark.css'), 'utf8');

  // 1) CSS 光学不变量：.lg-droplet-lens::before 1px 各向异性 outerContour（零动态起始角、零底部外阴影）+ .lg-toggle-lens 内部轨道折射层
  assert.match(lgCss, /\.lg-droplet-lens\.is-live\s*\{\s*overflow:\s*visible;/, '前景折射透镜激活时必须放开 1px outerContour 外轮廓');
  assert.match(lgCss, /\.lg-droplet-lens::before\s*\{\s*display:\s*none\s*!important;\s*\}/, 'v3.5.0-beta.79 浅色模式必须剥离双层 outerContour 暗环以消除重影');
  assert.match(lgCss, /\[data-theme="dark"\]\s+\.lg-droplet-lens::before\s*\{[\s\S]*?conic-gradient\(\s*from\s+132deg,/, '深色模式必须保留各向异性 outerContour 微暗边');
  assert.doesNotMatch(lgCss, /conic-gradient\(\s*from\s+calc\(/, '严禁使用动态角度 conic-gradient 引发每帧软件光栅化');
  assert.match(lgCss, /\.v2-switch\s*>\s*\.lg-toggle-lens\s*\{[\s\S]*?top:\s*3px;[\s\S]*?left:\s*3px;[\s\S]*?width:\s*16px;[\s\S]*?height:\s*16px;/, '.lg-toggle-lens 必须精确对齐 span 1px 边框 + 2px 内边距的 16×16 圆心');
  assert.match(lgCss, /\.lg-toggle-mirror\s*\{[\s\S]*?left:\s*calc\(1\.5px\s*-\s*var\(--tg-p,\s*0\)\s*\*\s*15px\)/, '拨杆透镜内部必须挂载反向位移的对称缩放折射轨道 .lg-toggle-mirror');
  assert.match(lgCss, /\.lg-toggle-mirror-fill\s*\{[\s\S]*?width:\s*var\(--tg-fill-pct,/, '折射轨道填充层必须实时跟随 --tg-fill-pct');
  assert.match(googleCss, /html\[data-theme\]\[data-theme-variant\^="google-"\]\s+\.lg-toggle-lens[\s\S]*?display:\s*none\s*!important/, 'Google 简洁/磨砂主题必须彻底屏蔽 .lg-toggle-lens');

  // 2) 物理引擎验证：110ms 快速成形 vs 330ms 舒缓消融（严格临界阻尼零弹跳）、滞后 gelSpring 与拨杆 1.68×1.52 扁椭球放大
  let segTrack; let segTabs; let mainNav; let navBtns; let v2SwitchLabel; let v2SwitchInput; let v2SwitchSpan;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    for (const id of ['lgDispImgThumb', 'lgDispImg', 'lgDispImgBar', 'lgDispImgCard', 'lgDispThumbR', 'lgDispThumbG', 'lgDispThumbB', 'lgDispNodeR', 'lgDispNode', 'lgDispNodeB', 'lgDispBarR', 'lgDispBarG', 'lgDispBarB', 'lgDispCardR', 'lgDispCardG', 'lgDispCardB']) {
      body.appendChild(attach(makeElement('div', { id })));
    }
    segTrack = attach(makeElement('div', { id: 'testAsymSeg', classes: ['v2-main-tabs'], width: 312, height: 44, rect: { left: 20, top: 20, width: 312, height: 44 } }));
    segTabs = [0, 1, 2].map((i) => attach(makeElement('button', {
      classes: i === 0 ? ['v2-main-tab', 'is-active'] : ['v2-main-tab'],
      offsetLeft: 4 + i * 102, offsetTop: 4, width: 100, height: 36, rect: { left: 24 + i * 102, top: 24, width: 100, height: 36 },
    })));
    segTabs.forEach((t) => segTrack.appendChild(t));

    mainNav = attach(makeElement('nav', { id: 'mainNav', classes: ['nav'], width: 210, height: 180, rect: { left: 10, top: 80, width: 210, height: 180 } }));
    navBtns = ['overview', 'live', 'persona'].map((p, i) => attach(makeElement('button', {
      classes: i === 0 ? ['nav-item', 'active'] : ['nav-item'],
      dataset: { view: p },
      offsetLeft: 6, offsetTop: 6 + i * 44, width: 198, height: 38,
      rect: { left: 16, top: 86 + i * 44, width: 198, height: 38 },
    })));
    navBtns.forEach((b) => mainNav.appendChild(b));

    v2SwitchLabel = attach(makeElement('label', { classes: ['v2-switch'], width: 38, height: 22, rect: { left: 50, top: 290, width: 38, height: 22 } }));
    v2SwitchInput = attach(makeElement('input', { type: 'checkbox', checked: false, attrs: { role: 'switch', 'aria-checked': 'false' } }));
    v2SwitchSpan = attach(makeElement('span'));
    v2SwitchLabel.append(v2SwitchInput, v2SwitchSpan);

    body.append(segTrack, mainNav, v2SwitchLabel);
  });

  const seg = vm.runInContext('mountLiquidSegmented', h.context)(segTrack, {
    itemSelector: '.v2-main-tab',
    activeClass: 'is-active',
    onPick: (btn) => segTabs.forEach((b) => b.classList.toggle('is-active', b === btn)),
  });
  seg.sync({ immediate: true });

  // A) 分段滑块 110ms 快速成形（7 帧 = 112ms 即 >= 0.90）且全过程严格单调零超调 (<= 1.001)
  segTrack.dispatch('pointerdown', { button: 0, clientX: 60, clientY: 36, target: segTabs[0] });
  let maxSegPressP = 0;
  let segPressAt112ms = 0;
  for (let f = 1; f <= 30; f++) {
    h.stepFrames(1, 16);
    const p = seg._state.pressP;
    if (p > maxSegPressP) maxSegPressP = p;
    if (f === 7) segPressAt112ms = p;
  }
  assert.ok(segPressAt112ms > 0.90, `分段滑块按压 112ms 内应完成 >=90% 透镜成形 (实测 ${segPressAt112ms.toFixed(4)})`);
  assert.ok(maxSegPressP <= 1.001, `临界阻尼透镜成形严禁产生 scale 超调弹跳 (maxPressP=${maxSegPressP.toFixed(5)})`);

  // 松手后走 ~330ms 舒缓消融：112ms 时仍保持 > 0.30，352ms 时回落至 < 0.08，静止后彻底归零停帧
  h.window.dispatch('pointerup', { clientX: 60, clientY: 36 });
  h.stepFrames(7, 16);
  const segSubAt112ms = seg._state.pressP;
  assert.ok(segSubAt112ms > 0.30 && segSubAt112ms < 0.72, `分段滑块松手 112ms 应处于 330ms 慢消融中段 (实测 ${segSubAt112ms.toFixed(4)})`);
  h.stepFrames(15, 16);
  assert.ok(seg._state.pressP < 0.08, `分段滑块松手 352ms 应消融至 <8% (实测 ${seg._state.pressP.toFixed(4)})`);
  h.stepFrames(45, 16);
  assert.equal(seg._state.pressP, 0);
  assert.equal(seg._state.raf, 0);

  // B) 滞后 gelSpring：跨档飞跃加速后，gelX 平滑滞后追踪并在减速段维持柔顺聚拢
  segTabs[0].classList.remove('is-active');
  segTabs[2].classList.add('is-active');
  seg.sync();
  h.stepFrames(4, 16);
  assert.ok(seg._state.gelX > 0.02, `飞跃途中 gelSpring 应累积形变拉伸量 (gelX=${seg._state.gelX.toFixed(4)})`);
  assert.ok(parseFloat(segTrack.style.getPropertyValue('--seg-gel')) > 0.02, '轨道应实时导出 --seg-gel 供边缘各向异性光学响应');
  h.stepFrames(90, 16);
  assert.equal(seg._state.gelX, 0);
  assert.equal(seg._state.raf, 0);

  // C) 侧边栏一级滑块 (#mainNav) 同样挂载 110ms/330ms 非对称临界阻尼弹簧与 --nav-gel
  assert.ok(mainNav.__lgNav, '#mainNav 应暴露 __lgNav 控制器句柄');
  mainNav.__lgNav.sync({ immediate: true });
  mainNav.dispatch('pointerdown', { button: 0, clientX: 80, clientY: 100, target: navBtns[0] });
  let maxNavPressP = 0;
  for (let f = 1; f <= 7; f++) {
    h.stepFrames(1, 16);
    if (mainNav.__lgNav._state.pressP > maxNavPressP) maxNavPressP = mainNav.__lgNav._state.pressP;
  }
  assert.ok(mainNav.__lgNav._state.pressP > 0.90, `侧边栏滑块按压 112ms 应快速成形 (实测 ${mainNav.__lgNav._state.pressP.toFixed(4)})`);
  for (let f = 8; f <= 25; f++) {
    h.stepFrames(1, 16);
    if (mainNav.__lgNav._state.pressP > maxNavPressP) maxNavPressP = mainNav.__lgNav._state.pressP;
  }
  assert.ok(maxNavPressP <= 1.001, `侧边栏滑块成形严禁超调弹跳 (max=${maxNavPressP.toFixed(5)})`);
  h.window.dispatch('pointerup', { clientX: 80, clientY: 100 });
  h.stepFrames(7, 16);
  assert.ok(mainNav.__lgNav._state.pressP > 0.30, '侧边栏滑块松手应走 330ms 舒缓消融');
  h.stepFrames(60, 16);
  assert.equal(mainNav.__lgNav._state.raf, 0);

  // D) 拨杆开关 (.v2-switch) 1.68×1.52 扁椭球放大 + DOM 兄弟顺序保护 (input + span + .lg-toggle-lens) + 内部轨道填充折射
  v2SwitchInput.dispatch('pointerdown', { button: 0, clientX: 56, clientY: 300 });
  assert.equal(v2SwitchLabel.children[0], v2SwitchInput, 'children[0] 必须保持为 input');
  assert.equal(v2SwitchLabel.children[1], v2SwitchSpan, 'children[1] 必须保持为 span 以确保 input:checked + span 100% 兼容');
  const tgLens = v2SwitchLabel.children[2];
  assert.ok(tgLens && tgLens.classList.contains('lg-toggle-lens'), '按压时必须在 span 之后懒挂载 .lg-toggle-lens');
  assert.ok(tgLens.children[0]?.classList.contains('lg-toggle-mirror'), '.lg-toggle-lens 内部必须包含 .lg-toggle-mirror');
  assert.ok(tgLens.children[0]?.children[0]?.classList.contains('lg-toggle-mirror-fill'), '.lg-toggle-mirror 内部必须包含 .lg-toggle-mirror-fill');

  let maxTgSx = 0;
  let maxTgSy = 0;
  let tgPress112 = 0;
  for (let f = 1; f <= 35; f++) {
    h.stepFrames(1, 16);
    const sx = parseFloat(v2SwitchLabel.style.getPropertyValue('--tg-sx') || '1');
    const sy = parseFloat(v2SwitchLabel.style.getPropertyValue('--tg-sy') || '1');
    if (sx > maxTgSx) maxTgSx = sx;
    if (sy > maxTgSy) maxTgSy = sy;
    if (f === 7) tgPress112 = parseFloat(v2SwitchLabel.style.getPropertyValue('--tg-press') || '0');
  }
  assert.ok(tgPress112 > 0.90, `拨杆开关按压 112ms 内应快速成形 (实测 ${tgPress112.toFixed(4)})`);
  const steadySx = parseFloat(v2SwitchLabel.style.getPropertyValue('--tg-sx'));
  const steadySy = parseFloat(v2SwitchLabel.style.getPropertyValue('--tg-sy'));
  assert.ok(Math.abs(steadySx - 1.68) < 0.02 && Math.abs(steadySy - 1.52) < 0.02, `拨杆按压稳态应膨胀为 1.68×1.52 扁椭球透镜 (实测 ${steadySx}×${steadySy})`);
  assert.ok(maxTgSx <= 1.685 && maxTgSy <= 1.525, `拨杆按压膨胀应严格临界阻尼零超调 (max=${maxTgSx}×${maxTgSy})`);

  // 向右拖拽到半程附近：--tg-fill-pct 实时平滑插值，--tg-gel > 0
  h.advanceTime(16);
  h.window.dispatch('pointermove', { clientX: 69, clientY: 300 });
  h.stepFrames(8, 16);
  const midFillPct = parseFloat(v2SwitchLabel.style.getPropertyValue('--tg-fill-pct'));
  assert.ok(midFillPct > 25 && midFillPct < 85, `拖拽途中 --tg-fill-pct 应连续插值映射轨道蓝灰分界线 (实测 ${midFillPct}%)`);
  assert.ok(parseFloat(v2SwitchLabel.style.getPropertyValue('--tg-gel')) > 0, '拖拽途中应导出正值 --tg-gel');

  // 松手着陆：走 ~330ms 慢消融并在静止后清理全部 --tg-* 行内变量且零 rAF 空转
  h.window.dispatch('pointerup', { clientX: 78, clientY: 300 });
  h.stepFrames(7, 16);
  const tgSub112 = parseFloat(v2SwitchLabel.style.getPropertyValue('--tg-press'));
  assert.ok(tgSub112 > 0.30, `拨杆松手 112ms 应处于 330ms 慢消融阶段 (实测 ${tgSub112})`);
  h.stepFrames(80, 16);
  assert.equal(h.window.__lgToggleEngine.isRunning(), false);
  assert.equal(v2SwitchLabel.style.getPropertyValue('--tg-press'), '');
  assert.equal(v2SwitchLabel.style.getPropertyValue('--tg-fill-pct'), '');
  assert.equal(v2SwitchLabel.classList.contains('lg-toggle-live'), false);
});

test('Liquid Glass v3.5.0-beta.26 (P1): 顶栏操作胶囊分组 (.lg-capsule-group)、35px 滚动边缘渐进模糊遮罩与反 Glass-on-Glass 嵌套双层 backdrop-filter 清理', () => {
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const gdCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/google-dark.css'), 'utf8');

  // 1) 顶栏操作胶囊分组 (.lg-capsule-group)：3 组语义化胶囊 + 完整保留原有全部按钮 ID 与类名
  const capsuleMatches = consoleHtml.match(/<div class="lg-capsule-group" role="group"/g) || [];
  assert.equal(capsuleMatches.length, 3, '顶栏 .topbar-actions 应聚合为 3 组语义化 .lg-capsule-group 胶囊簇');
  for (const requiredId of [
    'lgScrollEdgeTop',
    'statusText',
    'openUpdaterBtn',
    'openFeedbackBtn',
    'simpleModeToggle',
    'themeToggle',
    'openExternalBrowser',
    'refreshConsole',
  ]) {
    assert.ok(consoleHtml.includes(`id="${requiredId}"`), `console.html 必须完整保留 #${requiredId}`);
  }
  assert.match(lgCss, /\.lg-capsule-group\s*\{[\s\S]*?border-radius:\s*999px;/, 'liquid-glass.css 应定义圆角胶囊容器 .lg-capsule-group');
  assert.match(lgCss, /\.lg-capsule-group\s*>\s*\.icon-button,\s*\.lg-capsule-group\s*>\s*\.update-pill-btn\s*\{[\s\S]*?backdrop-filter:\s*none\s*!important;/, '胶囊组内部子按钮应清除独立边框与嵌套 backdrop-filter');
  assert.match(gdCss, /html\[data-theme\]\[data-theme-variant\^="google-"\]\s+\.lg-capsule-group\s*\{/, 'google-dark.css 应同步适配 .lg-capsule-group 保证切主题零位移');

  // 2) 35px ScrollEdge 渐进模糊遮罩 CSS 与被动滚动观察器 (0 -> 0.5 -> 1 平滑斜坡)
  assert.match(lgCss, /\.lg-scroll-edge-top\s*\{[\s\S]*?calc\(100%\s*-\s*35px\)/, '.lg-scroll-edge-top 必须具备 35px 底部渐进模糊溶解遮罩');
  assert.match(gdCss, /html\[data-theme\]\[data-theme-variant="google-dark"\]\s+\.lg-scroll-edge-top[\s\S]*?display:\s*none\s*!important;/, '省电简洁模式应彻底隐藏 .lg-scroll-edge-top');

  let veilEl;
  let topbarEl;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    veilEl = attach(makeElement('div', { id: 'lgScrollEdgeTop', classes: ['lg-scroll-edge-top'] }));
    topbarEl = attach(makeElement('header', { classes: ['topbar'] }));
    body.append(veilEl, topbarEl);
  });
  const se = h.window.__lgScrollEdge;
  assert.ok(se && typeof se.sync === 'function', '应导出 window.__lgScrollEdge 控制器');
  assert.equal(se.rampPx, 35, 'ScrollEdge 渐进斜坡长度应为 35px');
  assert.equal(se.getProgress(), 0);
  assert.equal(veilEl.classList.contains('is-scrolled'), false);
  assert.equal(topbarEl.classList.contains('is-scrolled'), false);

  h.window.scrollY = 19.5;
  h.window.dispatch('scroll', {});
  assert.equal(se.getProgress(), 0.5, '滚动至 19.5px ((19.5-2)/35) 时遮罩不透明度进度应精确为 0.5');
  assert.equal(h.document.documentElement.style.getPropertyValue('--lg-scroll-edge-o'), '0.500');
  assert.equal(veilEl.classList.contains('is-scrolled'), true);
  assert.equal(topbarEl.classList.contains('is-scrolled'), true);

  h.window.scrollY = 60;
  h.window.dispatch('scroll', {});
  assert.equal(se.getProgress(), 1, '滚动超过 37px 后遮罩不透明度应饱和在 1');
  assert.equal(h.document.documentElement.style.getPropertyValue('--lg-scroll-edge-o'), '1.000');

  h.window.scrollY = 0;
  h.window.dispatch('scroll', {});
  assert.equal(se.getProgress(), 0, '滚回顶部后遮罩应完全归零透明');
  assert.equal(veilEl.classList.contains('is-scrolled'), false);
  assert.equal(topbarEl.classList.contains('is-scrolled'), false);

  // 3) 反 Glass-on-Glass 嵌套双层 backdrop-filter 清理契约
  assert.match(
    lgCss,
    /:is\(section\.card,\s*\.card,\s*\.topbar,\s*\.sidebar,\s*\.modal,\s*\.sess-drawer,\s*\.lg-tuner-pop,\s*#bgSettingsPopover\)\s*:is\([\s\S]*?\.wake-slider-bar,[\s\S]*?\.mem-detail-pane,[\s\S]*?\.mem-glass-card[\s\S]*?backdrop-filter:\s*none\s*!important;/,
    '卡片/顶栏/侧边栏内部的按钮、输入框与次级子舱室必须剥离嵌套双层 backdrop-filter'
  );
  assert.match(
    lgCss,
    /:is\(section\.card,\s*\.card,\s*\.modal,\s*\.sess-drawer\)\s*:is\(\s*\.v2-main-tabs,\s*\.sess-filter-tabs,\s*\.v2-op-tabs,\s*\.ms-effort-track\s*\)/,
    '仅剥离卡片/弹窗内部嵌套分段轨道的 backdrop-filter，保留卡片外顶层分段栏 (#personaMainTabs / .page-jump-nav) 的毛玻璃'
  );
  assert.match(
    gdCss,
    /html\[data-theme\]\[data-theme-variant\^="google-frosted-"\]\s*:is\(\.card,\s*section\.card,\s*\.modal\)\s*:is\(\.v2-main-tabs,\s*\.overview-summary\s+\.metric\)\s*\{\s*backdrop-filter:\s*none\s*!important;/,
    '清透磨砂模式下卡片内部嵌套分段栏与指标卡亦不得叠加双层模糊'
  );
});

test('Liquid Glass v3.5.0-beta.27 (P2-1 ~ P2-5): 连续滑块 110ms/330ms 非对称弹簧与 outerContour、145ms 锚定弹层溶解、胶囊共享悬浮水滴、胶囊 Toast / SaveBar 退场、搜索框液态展开与列表 16px 边缘渐隐', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const gdCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/google-dark.css'), 'utf8');

  // CSS 契约校验（P2-1 ~ P2-5）
  assert.match(lgCss, /\.lg-lens-refract::after\s*\{[\s\S]*?conic-gradient\(\s*from\s+132deg,/, 'P2-1: 连续范围滑块水滴必须挂载 1px 各向异性 outerContour 背光微暗边');
  assert.match(lgCss, /\.lg-capsule-hover\s*\{[\s\S]*?\.lg-capsule-group\.is-capsule-hover\s*>\s*\.lg-capsule-hover\s*\{\s*opacity:\s*1;/, 'P2-2: 顶栏胶囊簇必须提供 .lg-capsule-hover 共享悬浮高光水滴样式');
  assert.match(lgCss, /\.lg-tuner-pop\.is-pop-closing,[\s\S]*?subDropdownClose\s+0\.145s/, 'P2-2: 四个弹层必须统一绑定 145ms subDropdownClose 收缩溶解动画');
  assert.match(lgCss, /\.toast\s*\{\s*border-radius:\s*999px;[\s\S]*?\.toast\.is-toast-closing\s*\{/, 'P2-3: #consoleToast 必须升级为 999px 胶囊玻璃横幅并具备 .is-toast-closing 退场动画');
  assert.match(lgCss, /\.save-bar\.is-closing,[\s\S]*?saveBarOut\s+0\.185s/, 'P2-3: 底部悬浮保存栏必须具备 185ms saveBarOut 下沉退场动画');
  assert.match(lgCss, /\.search-wrap\.topbar-search:focus-within\s*\{\s*max-width:\s*406px;[\s\S]*?\.search-results\s*>\s*\.lg-search-hl\s*\{/, 'P2-4: 顶栏搜索框聚焦必须平滑液态扩宽并包含 .lg-search-hl 滑动玻璃高亮');
  assert.match(lgCss, /\[data-lg-scroll-mask="both"\]\s*\{[\s\S]*?16px,\s*#000\s*calc\(100%\s*-\s*16px\)/, 'P2-5: 内部滚动长列表必须提供上下缘 16px 渐隐遮罩');
  assert.match(gdCss, /\.lg-capsule-hover,[\s\S]*?\.search-results\s*>\s*\.lg-search-hl\s*\{\s*display:\s*none\s*!important;/, 'Google M3 简约模式必须屏蔽胶囊共享悬浮水滴与搜索玻璃高亮层');

  let host; let input;
  let capsuleGroup; let capBtnA; let capBtnB;
  let popEl; let popTrigger;
  let toastEl; let saveBarEl;
  let searchInputEl; let searchResultsEl;
  let wikiListEl; let mainNavEl;

  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    for (const id of ['lgDispImgThumb', 'lgDispImg', 'lgDispImgBar', 'lgDispImgCard', 'lgDispThumbR', 'lgDispThumbG', 'lgDispThumbB', 'lgDispNodeR', 'lgDispNode', 'lgDispNodeB', 'lgDispBarR', 'lgDispBarG', 'lgDispCardR', 'lgDispCardG', 'lgDispCardB']) {
      body.appendChild(attach(makeElement('div', { id })));
    }
    // P2-1 滑块节点
    host = attach(makeElement('div', { classes: ['lg-lens-slider'], width: 200, height: 34, rect: { left: 100, top: 20, width: 200, height: 34 } }));
    input = attach(makeElement('input', { classes: ['lg-slider'], type: 'range', min: '0', max: '100', step: '1', value: '50' }));
    host.appendChild(input);
    body.appendChild(host);

    // P2-2 顶栏胶囊簇与弹层节点
    capsuleGroup = attach(makeElement('div', { classes: ['lg-capsule-group'], width: 148, height: 34, rect: { left: 600, top: 14, width: 148, height: 34 } }));
    capBtnA = attach(makeElement('button', { classes: ['btn', 'ghost'], offsetLeft: 2, offsetTop: 2, width: 68, height: 30, rect: { left: 602, top: 16, width: 68, height: 30 } }));
    capBtnB = attach(makeElement('button', { classes: ['btn', 'ghost'], offsetLeft: 74, offsetTop: 2, width: 72, height: 30, rect: { left: 674, top: 16, width: 72, height: 30 } }));
    capsuleGroup.appendChild(capBtnA);
    capsuleGroup.appendChild(capBtnB);
    body.appendChild(capsuleGroup);

    popTrigger = attach(makeElement('button', { id: 'p2PopBtn', width: 40, height: 30, rect: { left: 720, top: 16, width: 40, height: 30 } }));
    popEl = attach(makeElement('div', { id: 'p2PopMenu', hidden: true, width: 260, height: 180, rect: { left: 520, top: 54, width: 260, height: 180 } }));
    body.appendChild(popTrigger);
    body.appendChild(popEl);

    // P2-3 Toast 与 SaveBar 节点
    toastEl = attach(makeElement('div', { id: 'consoleToast', classes: ['toast'], hidden: true }));
    saveBarEl = attach(makeElement('div', { id: 'v2SaveBar', classes: ['save-bar'] }));
    body.appendChild(toastEl);
    body.appendChild(saveBarEl);

    // P2-4 搜索框与结果面板
    searchInputEl = attach(makeElement('input', { id: 'consoleSearch', type: 'search', width: 340, height: 34, rect: { left: 260, top: 14, width: 340, height: 34 } }));
    searchResultsEl = attach(makeElement('div', { id: 'searchResults', classes: ['search-results'], hidden: true, width: 360, height: 220, rect: { left: 260, top: 52, width: 360, height: 220 } }));
    body.appendChild(searchInputEl);
    body.appendChild(searchResultsEl);

    // P2-5 内部长列表与被排除的 #mainNav
    wikiListEl = attach(makeElement('div', { id: 'memWikiList', width: 280, height: 200 }));
    wikiListEl.scrollHeight = 620;
    wikiListEl.clientHeight = 200;
    wikiListEl.scrollTop = 0;
    mainNavEl = attach(makeElement('nav', { id: 'mainNav', classes: ['nav'], width: 220, height: 480 }));
    mainNavEl.scrollHeight = 960;
    mainNavEl.clientHeight = 480;
    mainNavEl.scrollTop = 120;
    body.appendChild(wikiListEl);
    body.appendChild(mainNavEl);
  });

  // 1) P2-1: 连续范围滑块 110ms 快速无超调成形 + 330ms 舒缓消融 + 滞后 gelSpring
  h.document.dispatch('pointerdown', { target: input, button: 0, clientX: 200, clientY: 36 });
  let maxPressP = 0;
  let maxSx = 0;
  for (let i = 0; i < 40; i++) {
    h.stepFrames(1, 16);
    const p = parseFloat(host.style.getPropertyValue('--press-p') || '0');
    const sx = parseFloat(host.style.getPropertyValue('--thumb-sx') || '1');
    if (p > maxPressP) maxPressP = p;
    if (sx > maxSx) maxSx = sx;
    if (i === 6) {
      assert.ok(p > 0.90, `P2-1: 110ms (~7 帧) 按压水滴成形度应超过 0.90，实际为 ${p}`);
    }
  }
  assert.ok(maxPressP <= 1.001, `P2-1: 临界阻尼按压成形严禁超调 (maxPressP=${maxPressP})`);
  assert.ok(maxSx <= 1.522 && maxSx >= 1.50, `P2-1: 按压横向膨胀应稳定在 1.52x 无超调区间 (maxSx=${maxSx})`);

  input.value = '82';
  input.dispatch('input', { target: input });
  h.stepFrames(2, 16);
  const gelDuringDrag = parseFloat(host.style.getPropertyValue('--thumb-gel') || '0');
  assert.ok(gelDuringDrag > 0.03 && gelDuringDrag <= 0.15, `P2-1: 快速拖拽时滞后 gelSpring 应产生非零黏性拉伸系数 (--thumb-gel=${gelDuringDrag})`);

  h.window.dispatch('pointerup', {});
  h.stepFrames(7, 16);
  const subPAt112ms = parseFloat(host.style.getPropertyValue('--press-p') || '0');
  assert.ok(subPAt112ms > 0.25 && subPAt112ms < 0.85, `P2-1: 330ms 舒缓消融在 112ms 时应仍保持明显水滴余韵 (${subPAt112ms})`);
  assert.equal(host.classList.contains('is-subsiding'), true, 'P2-1: 松手消融途中应标记 .is-subsiding');
  h.stepFrames(80, 16);
  assert.equal(host.style.getPropertyValue('--press-p'), '0.0000', 'P2-1: 消融收敛后 --press-p 必须精确归零');
  assert.equal(host.classList.contains('is-subsiding'), false, 'P2-1: 消融收敛后应清除 .is-subsiding');
  assert.equal(h.window.__lgSliderEngine.isRunning(), false, 'P2-1: 静止态必须零闲置 rAF');

  // 2) P2-2a: 触发源锚定 145ms Popover 收缩溶解控制器
  const popCtrl = h.window.__lgPopover;
  assert.ok(popCtrl && typeof popCtrl.open === 'function' && typeof popCtrl.close === 'function');
  popCtrl.open(popEl, popTrigger);
  assert.equal(popEl.hidden, false);
  assert.equal(popEl.style.transformOrigin, '220.0px -23.0px', 'P2-2: transformOrigin 必须锚定至触发按钮几何中心');
  let closedCallbackFired = 0;
  popCtrl.close(popEl, popTrigger, { onClosed: () => { closedCallbackFired++; } });
  assert.equal(popEl.hidden, false, 'P2-2: 关闭首帧不得瞬时 hidden=true，必须播放 145ms 收缩溶解');
  assert.equal(popEl.classList.contains('is-pop-closing'), true);
  assert.equal(popCtrl.isOpen(popEl), false, 'P2-2: 处于 .is-pop-closing 退场中的弹层逻辑状态应视为已关闭');
  h.stepFrames(10, 16); // 160ms > 145ms
  assert.equal(popEl.hidden, true, 'P2-2: 145ms 动画完成后必须自动隐藏弹层');
  assert.equal(popEl.classList.contains('is-pop-closing'), false);
  assert.equal(closedCallbackFired, 1);

  // 3) P2-2b: 顶栏胶囊簇共享流体悬浮高光水滴
  const hoverPill = capsuleGroup.children.find((c) => c.classList?.contains('lg-capsule-hover'));
  assert.ok(hoverPill, 'P2-2: 顶栏 .lg-capsule-group 初始化时必须注入 .lg-capsule-hover 共享水滴层');
  capBtnA.dispatch('mouseover', { target: capBtnA });
  assert.equal(hoverPill.classList.contains('is-active'), true);
  assert.equal(hoverPill.classList.contains('is-snap'), true, 'P2-2: 首次移入胶囊簇应带 is-snap 原地显影，不从 x=0 飞入');
  assert.equal(hoverPill.style.width, '68px');
  assert.equal(hoverPill.style.transform, 'translate3d(2px, 2px, 0)');
  capBtnB.dispatch('mouseover', { target: capBtnB });
  assert.equal(hoverPill.classList.contains('is-snap'), false, 'P2-2: 在同簇相邻按钮间横移时应移除 is-snap 触发弹簧滑行');
  assert.equal(hoverPill.style.width, '72px');
  assert.equal(hoverPill.style.transform, 'translate3d(74px, 2px, 0)');
  capsuleGroup.dispatch('mouseleave', { target: capsuleGroup });
  assert.equal(hoverPill.classList.contains('is-active'), false, 'P2-2: 移出胶囊簇后水滴应在当前位置柔和淡出');

  // 4) P2-3: 胶囊玻璃 Toast 语义色/二次弹跳/185ms 退场 & SaveBar 185ms 下沉退场
  if (typeof h.window.showConsoleToast === 'function') {
    h.window.showConsoleToast('✅ 配置已保存');
    assert.equal(toastEl.hidden, false);
    assert.equal(toastEl.dataset.toastKind, 'ok');
    assert.equal(toastEl.classList.contains('is-toast-bump'), false);
    h.window.showConsoleToast('⚠️ 连接波动警告');
    assert.equal(toastEl.dataset.toastKind, 'warn');
    assert.equal(toastEl.classList.contains('is-toast-bump'), true, 'P2-3: 连续触发 Toast 应挂上 .is-toast-bump 微弹反馈');
    h.stepFrames(252, 16); // 4032ms > 4000ms，进入 185ms 退场窗口
    assert.equal(toastEl.classList.contains('is-toast-closing'), true);
    assert.equal(toastEl.hidden, false);
    h.stepFrames(13, 16); // +208ms > 185ms
    assert.equal(toastEl.hidden, true);
    assert.equal(toastEl.classList.contains('is-toast-closing'), false);
  }
  if (typeof h.window.__lgAnimateSaveBarFlag === 'function') {
    h.window.__lgAnimateSaveBarFlag(saveBarEl, 'is-dirty', true);
    assert.equal(saveBarEl.classList.contains('is-dirty'), true);
    assert.equal(saveBarEl.classList.contains('is-closing'), false);
    h.window.__lgAnimateSaveBarFlag(saveBarEl, 'is-dirty', false);
    assert.equal(saveBarEl.classList.contains('is-dirty'), false);
    assert.equal(saveBarEl.classList.contains('is-closing'), true, 'P2-3: SaveBar 从可见切回隐藏时应触发 .is-closing 退场过渡');
    h.stepFrames(13, 16);
    assert.equal(saveBarEl.classList.contains('is-closing'), false);
  }

  // 5) P2-5: 内部长列表上下缘 16px 渐隐状态机（严格排除 #mainNav）
  const maskCtrl = h.window.__lgInternalScrollMask;
  assert.ok(maskCtrl && typeof maskCtrl.syncElement === 'function');
  assert.equal(wikiListEl.getAttribute('data-lg-scroll-mask'), 'bottom', 'P2-5: 位于顶部 (scrollTop=0) 的可滚动列表仅底部应渐隐');
  wikiListEl.scrollTop = 180;
  h.document.dispatch('scroll', { target: wikiListEl });
  assert.equal(wikiListEl.getAttribute('data-lg-scroll-mask'), 'both', 'P2-5: 滚至中段时上下两端均应开启 16px 渐隐');
  wikiListEl.scrollTop = 420;
  h.document.dispatch('scroll', { target: wikiListEl });
  assert.equal(wikiListEl.getAttribute('data-lg-scroll-mask'), 'top', 'P2-5: 滚到底部时仅顶部应开启 16px 渐隐');
  wikiListEl.scrollHeight = 200;
  maskCtrl.syncElement(wikiListEl);
  assert.equal(wikiListEl.getAttribute('data-lg-scroll-mask'), null, 'P2-5: 内容不足一屏时严禁附加渐隐遮罩');
  assert.equal(maskCtrl.syncElement(mainNavEl), '', 'P2-5: 左侧 #mainNav 必须严格排除在 mask-image 之外以防裁切 outerContour 透镜');
  assert.equal(mainNavEl.getAttribute('data-lg-scroll-mask'), null);
});

test('Liquid Glass v3.5.0-beta.28 (P3-1 ~ P3-5): 悬浮会话抽屉与零 html.light 残留、同心圆角令牌、触点 240ms 余晖跨胶囊发光、黑话超椭圆冰晶复选框与自定义壁纸可读性护栏', () => {
  const baseCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/base.css'), 'utf8');
  const compCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/components.css'), 'utf8');
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const gdCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/google-dark.css'), 'utf8');

  // 1) P3-1: 全站 4 套样式表零失效 html.light 残留 + 悬浮会话检视抽屉 12px 安全留白与弹簧曲线
  for (const [name, src] of [['base.css', baseCss], ['components.css', compCss], ['liquid-glass.css', lgCss], ['google-dark.css', gdCss]]) {
    assert.equal(src.includes('html.light'), false, `P3-1: ${name} 不得残留失效的 html.light 选择器`);
  }
  assert.match(compCss, /:root:not\(\[data-theme="dark"\]\)\s+\.role-filter-panel\s*\{/, 'P3-1: 猫猫形象诊断条必须使用 :root:not([data-theme="dark"]) 适配浅色模式');
  assert.match(lgCss, /@media\s*\(min-width:\s*641px\)\s*\{[\s\S]*?\.sess-drawer\s*\{[\s\S]*?top:\s*12px;[\s\S]*?right:\s*12px;[\s\S]*?bottom:\s*12px;[\s\S]*?border-radius:\s*var\(--lg-r-drawer\);/, 'P3-1: 宽屏会话详情抽屉必须升级为距边缘 12px 的悬浮圆角玻璃检视器');

  // 2) P3-2: 全站嵌套容器同心圆角令牌（桌面 26->14 / 平板 24->13 / 窄屏 20->11）
  assert.match(lgCss, /--lg-r-card:\s*26px;[\s\S]*?--lg-r-card-inner:\s*14px;[\s\S]*?--lg-r-modal:\s*30px;[\s\S]*?--lg-r-modal-inner:\s*16px;[\s\S]*?--lg-r-drawer:\s*26px;[\s\S]*?--lg-r-drawer-inner:\s*14px;/, 'P3-2: 必须声明卡片、弹窗与抽屉的同心几何圆角令牌');
  assert.match(lgCss, /#ovClientLsSpeedupDrawer\s*\{\s*border-radius:\s*var\(--lg-r-card-inner\)\s*!important;/, 'P3-2: 首页内嵌加速折叠块必须覆写硬编码 12px 并对齐同心内圆角');

  // 3) P3-4 & P3-5: 黑话词库超椭圆冰晶复选框（含 :indeterminate 半选横杠）与自定义壁纸可读性护栏
  assert.match(lgCss, /input\[type="checkbox"\]:is\(\[data-slang-select\],\s*#slangCandidateSelectAll,\s*#slangConfirmedSelectAll,\s*#slangRejectedSelectAll\):indeterminate::after\s*\{[\s\S]*?width:\s*8\.5px;[\s\S]*?height:\s*2px;/, 'P3-4: 黑话表头全选框必须提供 :indeterminate 半选横杠态');
  assert.match(gdCss, /html\[data-theme\]\[data-theme-variant\^="google-"\]\s+input\[type="checkbox"\]:is\(\[data-slang-select\],[\s\S]*?border-radius:\s*4px\s*!important;/, 'P3-4: Google M3 简约模式必须将黑话复选框回退为 4px M3 复选框');
  assert.match(lgCss, /html\[data-has-custom-bg="1"\]:not\(\[data-theme="dark"\]\):not\(\[data-theme-variant\^="google-"\]\)[\s\S]*?--card:\s*rgba\(255,\s*255,\s*255,\s*0\.62\);/, 'P3-5: 开启自定义壁纸时必须自动微提玻璃衬度与边缘对比护栏');

  // 4) 运行时校验 P3-3 触点发光 240ms 余晖消散 & 同组胶囊跨按钮辐射 + P3-1 .sess-drawer-body 16px 滚动渐隐
  let capsuleGroup; let capBtn; let drawerBody;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    capsuleGroup = attach(makeElement('div', { classes: ['lg-capsule-group'], width: 140, height: 34, rect: { left: 500, top: 14, width: 140, height: 34 } }));
    capBtn = attach(makeElement('button', { classes: ['btn', 'icon-button'], width: 40, height: 30, rect: { left: 550, top: 16, width: 40, height: 30 } }));
    capsuleGroup.appendChild(capBtn);
    body.appendChild(capsuleGroup);

    drawerBody = attach(makeElement('div', { classes: ['sess-drawer-body'], width: 480, height: 300 }));
    drawerBody.scrollHeight = 860;
    drawerBody.clientHeight = 300;
    drawerBody.scrollTop = 140;
    body.appendChild(drawerBody);
  });

  // P3-1: .sess-drawer-body 已自动纳入 __lgInternalScrollMask
  assert.match(h.window.__lgInternalScrollMask.selector, /\.sess-drawer-body/, 'P3-1: .sess-drawer-body 必须纳入 16px 边缘渐隐观察白名单');
  assert.equal(drawerBody.getAttribute('data-lg-scroll-mask'), 'both', 'P3-1: 处于滚动中段的会话抽屉体必须同时挂载上下 16px 渐隐遮罩');

  // P3-3: 按下胶囊组内按钮同步写入按钮局部触点与父胶囊跨按钮辐射坐标，松手立即清 --press-boost 并保留 240ms 余晖后归零
  capBtn.dispatch('pointerdown', { target: capBtn, button: 0, clientX: 570, clientY: 31 });
  assert.equal(capBtn.getAttribute('data-spring-pressed'), '1');
  assert.equal(capBtn.style.getPropertyValue('--press-x'), '50.0%');
  assert.equal(capBtn.style.getPropertyValue('--press-boost'), '1');
  assert.equal(capsuleGroup.classList.contains('is-capsule-pressing'), true, 'P3-3: 按下胶囊内按钮时父胶囊底座应进入 .is-capsule-pressing 跨按钮微光扩散态');
  assert.equal(capsuleGroup.style.getPropertyValue('--cap-press-x'), '50.0%');

  h.window.dispatch('pointerup', {});
  assert.equal(capBtn.style.getPropertyValue('--press-boost'), '', 'P3-3: 松手首帧必须立即移除 --press-boost');
  assert.equal(capBtn.classList.contains('is-press-afterglow'), true, 'P3-3: 松手后按钮应进入 240ms .is-press-afterglow 余晖消散态');
  assert.equal(capBtn.style.getPropertyValue('--press-x'), '50.0%', 'P3-3: 余晖消散期内必须保留原触点坐标 --press-x 防光斑跳回中心');
  assert.equal(capsuleGroup.classList.contains('is-capsule-pressing'), false);
  assert.equal(capsuleGroup.classList.contains('is-capsule-afterglow'), true);

  h.stepFrames(16, 16); // 256ms > 240ms
  assert.equal(capBtn.classList.contains('is-press-afterglow'), false, 'P3-3: 240ms 余晖结束后应干净卸载 .is-press-afterglow');
  assert.equal(capBtn.style.getPropertyValue('--press-x'), '', 'P3-3: 240ms 余晖结束后应回收内联 --press-x 变量');
  assert.equal(capsuleGroup.classList.contains('is-capsule-afterglow'), false);
  assert.equal(capsuleGroup.style.getPropertyValue('--cap-press-x'), '');
});

test('Liquid Glass v3.5.0-beta.29 (P4-1 ~ P4-5): 裸 details 弹性旋转箭头、窄窗口横向导航左右 14px 渐隐与桌面零遮罩保护、水晶弯月面进度灯管、输入凹槽双层聚焦晕与激活行指示柱', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const gdCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/google-dark.css'), 'utf8');

  // 1) P4-1 ~ P4-5 CSS 契约校验
  assert.match(lgCss, /details:not\(\.settings-group\):not\(\.live-block-thinking\):not\(\.live-tool-card\)\s*>\s*summary::-webkit-details-marker[\s\S]*?display:\s*none;/, 'P4-1: 全站裸 <details> 必须隐藏浏览器原生黑三角');
  assert.match(lgCss, /details:not\(\.settings-group\):not\(\.live-block-thinking\):not\(\.live-tool-card\)\[open\]:not\(\.is-closing\)\s*>\s*summary::after\s*\{[\s\S]*?rotate\(-135deg\)/, 'P4-1: 全站裸 <details> 展开态必须旋转右侧弹性矢量箭头且 .is-closing 提前回旋');
  assert.match(lgCss, /@media\s*\(max-width:\s*860px\)\s*\{[\s\S]*?\[data-lg-hscroll-mask="both"\]\s*\{[\s\S]*?linear-gradient\(90deg,\s*transparent\s+0%,\s*#000\s+14px,\s*#000\s+calc\(100%\s*-\s*14px\),\s*transparent\s+100%\)/, 'P4-2: 窄窗口 14px 水平渐隐遮罩必须严格限定在 @media (max-width: 860px) 内');
  assert.match(lgCss, /\.sess-meter-fill\s*\{[\s\S]*?inset\s+-2px\s+0\s+3px\s+rgba\(255,\s*255,\s*255,\s*0\.78\)/, 'P4-3: 会话上下文水位条必须具备顶部镜面反光与右端液面弯月面高光');
  assert.match(lgCss, /:is\(section\.card,\s*\.card,\s*\.modal,\s*\.sess-drawer\)\s*:is\([\s\S]*?textarea,\s*\.code-area\s*\):focus\s*\{[\s\S]*?0\s+0\s+0\s+3\.5px\s+rgba\(59,\s*102,\s*245,\s*0\.15\)/, 'P4-4: 卡片与弹窗内部输入框及代码舱必须挂载 macOS Tahoe 双层光学内凹聚焦晕');
  assert.match(lgCss, /tr\.sess-row\.is-active\s*>\s*td:first-child,[\s\S]*?tr:has\(input\[data-slang-select\]:checked\)\s*>\s*td:first-child\s*\{\s*box-shadow:\s*inset\s+3px\s+0\s+0\s+var\(--accent\);/, 'P4-5: 激活会话行与已勾选黑话行首列必须挂载 3px 胶囊指示柱且不引入 backdrop-filter');
  assert.match(gdCss, /html\[data-theme\]\[data-theme-variant\^="google-"\]\s+tr\.sess-row\.is-active,[\s\S]*?background:\s*var\(--accent-soft-bg\);/, 'P4-5: Google M3 模式必须对齐激活行与勾选行扁平底衬');

  // 2) 运行时校验 P4-2: 桌面 (>860px) 下 #mainNav 严禁附加 data-lg-hscroll-mask，窄屏 (<=860px) 下动态标记 right -> both -> left
  let mainNavEl; let jumpNavEl;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    mainNavEl = attach(makeElement('nav', { id: 'mainNav', classes: ['nav'], width: 320, height: 44 }));
    mainNavEl.scrollWidth = 780;
    mainNavEl.clientWidth = 320;
    mainNavEl.scrollLeft = 0;

    jumpNavEl = attach(makeElement('div', { classes: ['page-jump-nav', 'v2-main-tabs'], width: 300, height: 38 }));
    jumpNavEl.scrollWidth = 640;
    jumpNavEl.clientWidth = 300;
    jumpNavEl.scrollLeft = 0;

    body.appendChild(mainNavEl);
    body.appendChild(jumpNavEl);
  });

  const hMask = h.window.__lgHorizontalScrollMask;
  assert.ok(hMask && typeof hMask.syncElement === 'function', 'P4-2: 必须导出 __lgHorizontalScrollMask 控制器');
  // 默认桌面视口 (innerWidth = 1280): #mainNav 与 .page-jump-nav 均不得挂载水平遮罩
  assert.equal(mainNavEl.getAttribute('data-lg-hscroll-mask'), null, 'P4-2: 桌面视口 (>860px) 下 #mainNav 严禁附加任何遮罩以防裁切 outerContour 水滴透镜');
  assert.equal(jumpNavEl.getAttribute('data-lg-hscroll-mask'), null);

  // 缩窄至 760px (<=860px 但 >560px): #mainNav 启用横向右缘渐隐，.page-jump-nav 仍不启用
  h.window.innerWidth = 760;
  h.window.dispatch('resize', {});
  assert.equal(mainNavEl.getAttribute('data-lg-hscroll-mask'), 'right', 'P4-2: 760px 窄窗口下位于起点的 #mainNav 应开启右缘 14px 渐隐');
  assert.equal(jumpNavEl.getAttribute('data-lg-hscroll-mask'), null);

  mainNavEl.scrollLeft = 180;
  h.document.dispatch('scroll', { target: mainNavEl });
  assert.equal(mainNavEl.getAttribute('data-lg-hscroll-mask'), 'both', 'P4-2: 横向滚至中段时 #mainNav 左右双端均应开启 14px 渐隐');

  mainNavEl.scrollLeft = 460;
  h.document.dispatch('scroll', { target: mainNavEl });
  assert.equal(mainNavEl.getAttribute('data-lg-hscroll-mask'), 'left', 'P4-2: 横向滚至末端时 #mainNav 仅左端保留 14px 渐隐');

  // 缩窄至 500px (<=560px): .page-jump-nav 亦同步启用水平边缘渐隐
  h.window.innerWidth = 500;
  h.window.dispatch('resize', {});
  assert.equal(jumpNavEl.getAttribute('data-lg-hscroll-mask'), 'right');

  // 放大回桌面 1280px: 所有水平遮罩立即卸载清零
  h.window.innerWidth = 1280;
  h.window.dispatch('resize', {});
  assert.equal(mainNavEl.getAttribute('data-lg-hscroll-mask'), null, 'P4-2: 恢复桌面宽度后必须立即卸载 #mainNav 水平遮罩');
  assert.equal(jumpNavEl.getAttribute('data-lg-hscroll-mask'), null);
});

test('Liquid Glass v3.5.0-beta.30 (P5-1 ~ P5-4): 光学实验室三档官方材质预设、主题上传舱磁吸内凹、系统减透明度停跑 WebGL / 高对比度加固与静态光学导光珠', () => {
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const gdCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/google-dark.css'), 'utf8');
  const lgJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');

  // 1) P5-1 ~ P5-4 HTML & CSS 契约校验
  assert.match(consoleHtml, /id="lgTunerPresets"[\s\S]*?data-optics-preset="regular"[\s\S]*?data-optics-preset="clear"[\s\S]*?data-optics-preset="prism"/, 'P5-1: #lgTunerPop 必须包含 Regular / Clear / Prism 三档材质预设胶囊');
  assert.match(lgCss, /\.bg-dropzone\.is-dragover\s*\{[\s\S]*?transform:\s*scale\(1\.015\);/, 'P5-2: 拖拽上传舱在文件移入时必须呈现 1.015x 磁吸内凹发光态');
  assert.match(gdCss, /html\[data-theme\]\[data-theme-variant\^="google-"\]\s+\.bg-dropzone\.is-dragover\s*\{[\s\S]*?transform:\s*none;/, 'P5-2: Google M3 简约模式必须旁路上传舱缩放');
  assert.match(lgCss, /@media\s*\(prefers-reduced-transparency:\s*reduce\)\s*\{\s*#lgWebglCanvas,\s*#lgScrollEdgeTop\s*\{\s*display:\s*none\s*!important;/, 'P5-3: 系统降低透明度模式下必须隐藏 WebGL 画布与滚动模糊遮罩');
  assert.match(lgCss, /@media\s*\(prefers-contrast:\s*more\)\s*\{/, 'P5-3: 必须提供 prefers-contrast: more 系统增强对比度适配');
  assert.match(lgJs, /prefers-reduced-transparency:\s*reduce[\s\S]*?isReducedTransparencyActive\(\)/, 'P5-3: liquid-glass.js 必须监听系统降低透明度并纳入 WebGL 停跑门控');

  // P5-4: 稳态 .v2-run-pill::before 必须为静态光学导光珠（无 infinite 动画），仅 .is-connecting 瞬态可带脉冲
  const steadyPillRule = lgCss.match(/html:not\(\[data-theme-variant\^="google-"\]\)\s+\.v2-run-pill\.ok::before\s*\{[^}]*\}/)?.[0] || '';
  assert.match(steadyPillRule, /radial-gradient\(circle at 32% 30%/, 'P5-4: 在线状态圆点必须具有顶部白芯高光导光珠渐变');
  assert.equal(/animation/i.test(steadyPillRule), false, 'P5-4: 稳态在线导光珠严禁挂载常驻 infinite 动画消耗 GPU');

  // 2) P5-1 运行时校验：三档预设一键联动 6 维滑块、手动微调自动解除预设高亮、点击重置恢复 Regular
  let tunerBtn; let tunerPop; let presetWrap; let btnRegular; let btnClear; let btnPrism; let resetBtn;
  let inRef; let inDisp; let inRim; let inCurv; let inVib; let inSvg;
  let vRef; let vDisp; let vRim; let vCurv; let vVib; let vSvg;

  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    for (const id of ['lgDispImgThumb', 'lgDispImg', 'lgDispImgBar', 'lgDispImgCard', 'lgDispThumbR', 'lgDispThumbG', 'lgDispThumbB', 'lgDispNodeR', 'lgDispNode', 'lgDispNodeB', 'lgDispBarR', 'lgDispBarG', 'lgDispBarB', 'lgDispCardR', 'lgDispCardG', 'lgDispCardB']) {
      body.appendChild(attach(makeElement('div', { id })));
    }
    tunerBtn = attach(makeElement('button', { id: 'lgTunerBtn' }));
    tunerPop = attach(makeElement('div', { id: 'lgTunerPop', classes: ['lg-tuner-pop'], hidden: true }));
    presetWrap = attach(makeElement('div', { id: 'lgTunerPresets', classes: ['lg-tuner-presets'] }));
    btnRegular = attach(makeElement('button', { classes: ['lg-tuner-preset'], dataset: { opticsPreset: 'regular' } }));
    btnClear = attach(makeElement('button', { classes: ['lg-tuner-preset'], dataset: { opticsPreset: 'clear' } }));
    btnPrism = attach(makeElement('button', { classes: ['lg-tuner-preset'], dataset: { opticsPreset: 'prism' } }));
    presetWrap.append(btnRegular, btnClear, btnPrism);
    resetBtn = attach(makeElement('button', { id: 'lgTunerReset' }));

    inRef = attach(makeElement('input', { id: 'lgInRefract', classes: ['lg-slider'], type: 'range', min: '0', max: '2.2', step: '0.05', value: '1.20' }));
    inDisp = attach(makeElement('input', { id: 'lgInDisp', classes: ['lg-slider'], type: 'range', min: '0', max: '1.0', step: '0.02', value: '0.32' }));
    inRim = attach(makeElement('input', { id: 'lgInRim', classes: ['lg-slider'], type: 'range', min: '0.2', max: '1.5', step: '0.05', value: '0.82' }));
    inCurv = attach(makeElement('input', { id: 'lgInCurv', classes: ['lg-slider'], type: 'range', min: '0.4', max: '1.8', step: '0.05', value: '1.00' }));
    inVib = attach(makeElement('input', { id: 'lgInVib', classes: ['lg-slider'], type: 'range', min: '0.8', max: '2.2', step: '0.05', value: '1.35' }));
    inSvg = attach(makeElement('input', { id: 'lgInSvg', classes: ['lg-slider'], type: 'range', min: '0', max: '48', step: '2', value: '22' }));

    vRef = attach(makeElement('b', { id: 'lgValRefract' }));
    vDisp = attach(makeElement('b', { id: 'lgValDisp' }));
    vRim = attach(makeElement('b', { id: 'lgValRim' }));
    vCurv = attach(makeElement('b', { id: 'lgValCurv' }));
    vVib = attach(makeElement('b', { id: 'lgValVib' }));
    vSvg = attach(makeElement('b', { id: 'lgValSvg' }));

    tunerPop.append(presetWrap, resetBtn, inRef, inDisp, inRim, inCurv, inVib, inSvg, vRef, vDisp, vRim, vCurv, vVib, vSvg);
    body.append(tunerBtn, tunerPop);
  });

  // 默认启动应匹配 regular 预设
  assert.equal(h.window.__lgOptics.getActivePreset(), 'regular');
  assert.equal(btnRegular.classList.contains('is-active'), true);
  assert.equal(btnClear.classList.contains('is-active'), false);

  // 点击「清透 Clear」胶囊（第 2 档柔透半玻）
  btnClear.dispatch('click', { target: btnClear });
  assert.equal(h.window.__lgOptics.getActivePreset(), 'clear');
  assert.equal(btnClear.classList.contains('is-active'), true);
  assert.equal(btnClear.getAttribute('aria-pressed'), 'true');
  assert.equal(btnRegular.classList.contains('is-active'), false);
  assert.equal(vRim.textContent, '0.98');
  assert.equal(vVib.textContent, '1.52');

  // 点击「棱镜 Prism」胶囊（第 3 档高透棱镜）
  btnPrism.dispatch('click', { target: btnPrism });
  assert.equal(h.window.__lgOptics.getActivePreset(), 'prism');
  assert.equal(btnPrism.classList.contains('is-active'), true);
  assert.equal(vRim.textContent, '1.16');
  assert.equal(vVib.textContent, '1.72');

  // 手动拖动单根有效滑块偏离预设值 -> 自动解除三档预设高亮
  inRim.value = '0.50';
  inRim.dispatch('input', { target: inRim });
  assert.equal(h.window.__lgOptics.getActivePreset(), '');
  assert.equal(btnRegular.classList.contains('is-active'), false);
  assert.equal(btnClear.classList.contains('is-active'), false);
  assert.equal(btnPrism.classList.contains('is-active'), false);

  // 点击「重置」按钮 -> 自动恢复 Regular 预设高亮与参数
  resetBtn.dispatch('click', { target: resetBtn });
  assert.equal(h.window.__lgOptics.getActivePreset(), 'regular');
  assert.equal(btnRegular.classList.contains('is-active'), true);
  assert.equal(vRim.textContent, '0.82');
  assert.equal(vVib.textContent, '1.35');
});

test('Liquid Glass v3.5.0-beta.31: Apple iOS 26 宽胶囊滑块开关 (48×26 / 24×20)、(3,4,2) 点击层防覆盖、轻点手抖防吞击、捕获态弹簧存活与黑话开关原地 DOM 保活', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const socialV2Js = fs.readFileSync(path.join(REPO_ROOT, 'public/views/social-v2.js'), 'utf8');
  const sessionsJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/sessions.js'), 'utf8');

  // 1) CSS 几何与 (3,4,2) 优先级点击层校验：48×26 轨道 + 24×20 扁胶囊滑块 + 18px 行程 + Apple Green (#34c759 / #30d158)
  assert.match(lgCss, /label\.v2-switch\s*\{[\s\S]*?width:\s*48px;[\s\S]*?height:\s*26px;[\s\S]*?--tg-travel:\s*18px;/, 'v2-switch 必须升级为 48×26 Apple 宽胶囊比例并声明 18px 滑块行程');
  assert.match(
    lgCss,
    /label\.v2-switch\s*>\s*input\[type="checkbox"\]:not\(\[data-slang-select\]\):not\(\[data-sticker-select\]\):not\(#slangCandidateSelectAll\):not\(#slangConfirmedSelectAll\):not\(#slangRejectedSelectAll\)\s*\{[\s\S]*?position:\s*absolute\s*!important;[\s\S]*?inset:\s*-3px\s*!important;/,
    'v2-switch 内部透明 input 必须具备高于全局 (3,3,1) 胶囊复选框的选择器权重以防相对定位偏移吞击'
  );
  assert.match(lgCss, /label\.v2-switch\s*>\s*input:checked\s*\+\s*span\s*\{[\s\S]*?rgba\(59,\s*118,\s*255,\s*0\.88\)/, '开启态必须呈现经典冰晶宝石蓝液态轨道');
  assert.match(lgCss, /label\.v2-switch\.lg-toggle-live\s*>\s*span,[\s\S]*?var\(--tg-fill-pct,\s*0%\)/, '点击弹簧飞行全程也必须实时推进轨道宝石蓝液位');
  assert.match(lgCss, /label\.v2-switch\s*>\s*span::after\s*\{[\s\S]*?width:\s*24px\s*!important;[\s\S]*?height:\s*20px\s*!important;/, '滑块拇指必须以 !important 升级为 24×20 Apple 宽扁胶囊以击穿旧 16×16 规则');

  // 2) 业务层原地 DOM 更新与零 disabled 打断校验
  assert.match(socialV2Js, /function\s+v2HubPatchFeatListInPlace\s*\(/, '黑话与功能中心开关切换必须支持原地更新卡片属性以保留飞行中的液态透镜 DOM');
  assert.equal(/async function v2HubToggle[\s\S]{0,220}input\.disabled\s*=\s*true/.test(socialV2Js), false, 'v2HubToggle 保存期间不得设置 input.disabled = true 打断弹簧');
  assert.match(sessionsJs, /function\s+patchUnifiedSessionRowToggleInPlace\s*\(/, '会话白名单全部视图切换开关必须原地保留滑块节点');

  // 3) 物理引擎实测：(a) 左侧滑块上轻点伴随 8px 手抖不再吞 click；(b) 业务回调同步设 disabled 不中断弹簧飞行
  let swWrap;
  let swInput;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    document.documentElement.dataset.theme = 'light';
    delete document.documentElement.dataset.themeVariant;

    swWrap = attach(makeElement('label', {
      classes: ['v2-switch'],
      rect: { left: 50, top: 200, width: 48, height: 26 },
    }));
    swInput = attach(makeElement('input', {
      type: 'checkbox',
      attrs: { role: 'switch', 'aria-checked': 'false' },
      rect: { left: 47, top: 197, width: 54, height: 32 },
    }));
    const swSpan = attach(makeElement('span', {
      rect: { left: 50, top: 200, width: 48, height: 26 },
    }));
    swWrap.append(swInput, swSpan);
    body.append(swWrap);
  });

  const tgEng = h.window.__lgToggleEngine;
  assert.equal(typeof tgEng.syncInput, 'function', '__lgToggleEngine 必须导出 syncInput 供回滚平滑复位');

  // (a) 模拟用户在未开启开关左侧拇指 (x=58) 快速点击并产生 8px 鼠标微抖 (58 -> 66, 32ms)：旧版会判为未过半程取消并吞掉原生 click
  let changeFires = 0;
  swInput.addEventListener('change', () => {
    changeFires += 1;
    // 同时模拟外部业务冒泡监听器同步锁死 disabled
    swInput.disabled = true;
  });

  swInput.dispatch('pointerdown', { button: 0, clientX: 58, clientY: 212 });
  h.advanceTime(16);
  h.window.dispatch('pointermove', { clientX: 66, clientY: 213 });
  h.advanceTime(16);
  h.window.dispatch('pointerup', { clientX: 66, clientY: 213 });

  assert.equal(swInput.checked, true, '快速轻点伴随 8px 微抖必须自动提升为有效开关切换，绝不能吞掉点击');
  assert.equal(swInput.getAttribute('aria-checked'), 'true');
  assert.equal(changeFires, 1, '微抖轻点切换应精确触发 1 次 change');
  // 紧随其后的浏览器原生 click 必须被幂等拦截，防止二次翻转回 false
  assert.equal(swInput.dispatch('click', {}).defaultPrevented, true);
  assert.equal(swInput.checked, true);

  // (b) 即便冒泡监听器已同步将 swInput.disabled 设为 true，弹簧飞行与 --tg-fill-pct 仍必须完整走完直至着陆清零
  assert.equal(swInput.disabled, true);
  assert.equal(tgEng.isRunning(), true, '同步设置 input.disabled = true 不得在首帧杀死正在飞行的滑块弹簧');
  h.stepFrames(5, 16);
  const midP = parseFloat(swWrap.style.getPropertyValue('--tg-p'));
  assert.ok(midP > 0.15 && midP <= 1.08, `disabled 锁定期间滑块仍应顺滑推进 --tg-p (实测 ${midP})`);
  h.stepFrames(85, 16);
  assert.equal(tgEng.isRunning(), false, '滑块着陆后必须正常停止 rAF 零空转');
  assert.equal(swWrap.classList.contains('lg-toggle-live'), false);
});

test('Liquid Glass v3.5.0-beta.32: 「去白雾 · 真水晶折射」光学重构 — 大卡片/顶栏/侧边栏接通超椭圆曲边 SVG 折射、双层白底剥离、135°/315° 菲涅尔镜面环、Clear 3px 超清透水晶档与微米柔光字色护栏', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');

  // 1) CSS 去白雾与真水晶折射层级校验
  assert.match(
    lgCss,
    /html\[data-has-custom-bg="1"\]:not\(\[data-theme="dark"\]\):not\(\[data-theme-variant\^="google-"\]\):not\(\[data-reduced-transparency="1"\]\):not\(\.lg-reduced-transparency\)[\s\S]*?--card:\s*rgba\(255,\s*255,\s*255,\s*0\.19\);/,
    '自定义壁纸浅色模式必须剥离 0.62 浓白雾，降至 0.19 高透折射冰晶层'
  );
  assert.match(
    lgCss,
    /html\[data-optics-preset="clear"\]:not\(\[data-theme="dark"\]\)[\s\S]*?--card:\s*rgba\(255,\s*255,\s*255,\s*0\.40\);/,
    '清透 Clear 档（第 2 档）必须提供 46% 柔透高可读过渡玻璃基底，与 16% Prism 及 2% Crystal 构成单调阶梯'
  );
  assert.match(
    lgCss,
    /:is\(\.card,\s*\.sidebar,\s*\.topbar,\s*\.overview-summary\s*>\s*\.metric\)::before\s*\{[\s\S]*?conic-gradient\(\s*from\s+135deg,/,
    '大卡片、侧边栏、顶栏与指标卡必须挂载静态 135°/315° 双对角菲涅尔镜面折射亮边'
  );
  assert.match(
    lgCss,
    /button\.ov-live-item,\s*\.ov-live-item,\s*button\.ms-model-card:not\(\.is-selected\)\s*\)\s*\{[\s\S]*?rgba\(255,\s*255,\s*255,\s*0\.22\)/,
    '首页三联实时监控卡与未选中模型卡片必须剥离厚白底，改为单层高透冰晶薄膜'
  );
  assert.match(
    lgCss,
    /html:is\(\[data-has-custom-bg="1"\],\s*\[data-optics-preset="clear"\]\):not\(\[data-theme="dark"\]\)[\s\S]*?text-shadow:/,
    '浅色高透水晶与自定义壁纸模式必须启用微米柔光字色可读性护栏'
  );

  // 2) 运行时光学滤镜管线校验：桌面/浏览器端接通 url(#lg-lens-card) / url(#lg-lens-bar)，且 Regular(8px) -> Clear(3px) -> Prism(5px) 实时切换雾度与 data-optics-preset
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    for (const id of [
      'lgDispImgThumb', 'lgDispImg', 'lgDispImgBar', 'lgDispImgCard',
      'lgDispThumbR', 'lgDispThumbG', 'lgDispThumbB',
      'lgDispNodeR', 'lgDispNode', 'lgDispNodeB',
      'lgDispBarR', 'lgDispBarG', 'lgDispBarB',
      'lgDispCardR', 'lgDispCardG', 'lgDispCardB',
    ]) {
      body.appendChild(attach(makeElement('div', { id })));
    }
  });

  // 默认 Regular 预设：data-optics-preset="regular"，采用贴合圆角裁切的纯净 GPU Dual-Kawase blur(8px)
  assert.equal(h.docEl.dataset.opticsPreset, 'regular');
  assert.match(h.docEl.style.getPropertyValue('--lg-card-filter'), /^blur\(8px\)\s+saturate\(/, 'Regular 档大卡片必须采用零四角外溢的 8px 低雾度硬件柔焦');
  assert.match(h.docEl.style.getPropertyValue('--lg-bar-filter'), /^blur\(14px\)\s+saturate\(/, 'Regular 档顶栏必须按 frost*1.75 输出 14px 硬件柔焦');
  assert.equal(h.docEl.style.getPropertyValue('--lg-rim-gain'), '1.000');

  // 切换至第 2 档「清透 Clear」预设：data-optics-preset="clear"，柔焦递减至 blur(5px)
  h.window.__lgOptics.applyPreset('clear', { skipRemote: true });
  assert.equal(h.docEl.dataset.opticsPreset, 'clear');
  assert.match(h.docEl.style.getPropertyValue('--lg-card-filter'), /^blur\(5px\)\s+saturate\(/, 'Clear 档（第 2 档）大卡片应降至 blur(5px) 柔透玻璃档');
  assert.match(h.docEl.style.getPropertyValue('--lg-bar-filter'), /^blur\(9px\)\s+saturate\(/, 'Clear 档（第 2 档）顶栏应降至 blur(9px) 柔透玻璃档');

  // 切换至第 3 档「棱镜 Prism」预设：data-optics-preset="prism"，进一步降至 blur(3px) 超清透高色散档
  h.window.__lgOptics.applyPreset('prism', { skipRemote: true });
  assert.equal(h.docEl.dataset.opticsPreset, 'prism');
  assert.match(h.docEl.style.getPropertyValue('--lg-card-filter'), /^blur\(3px\)\s+saturate\(/);
  assert.ok(parseFloat(h.docEl.style.getPropertyValue('--lg-rim-gain')) > 1.35, 'Prism 档应提升双对角菲涅尔镜面增益');
});

test('Liquid Glass v3.5.0-beta.33: 全站 70+ 开关与胶囊按钮统一推广 — 根除独立 checkbox 开启态圆钮卡死左侧与 16px 覆盖 BUG、回归冰晶宝石蓝、关闭态无色清透与点击标签文字联动液滴弹簧', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');

  // 1) 零绿色残留、开启态冰晶宝石蓝、关闭态 100% 无色清透与独立 checkbox 纯 transform 位移校验
  assert.equal(/#30d158|#34c759|#36dc62|#38d45e/i.test(lgCss), false, '全站开关样式不得残留绿色激活色');
  assert.match(
    lgCss,
    /input\[type="checkbox"\]:not\(\.lg-toggle-live\):checked:not\(\.v2-switch \*\)[\s\S]*?::after\s*\{\s*transform:\s*translate3d\(var\(--tg-travel,\s*16px\),\s*0,\s*0\)\s*!important;/,
    '全站独立开关 checkbox 开启静止态必须通过 translate3d(16px,0,0) !important 停驻右侧，根除圆钮卡在左侧 BUG'
  );
  assert.match(
    lgCss,
    /input\[type="checkbox"\]:not\(\.v2-switch \*\)[\s\S]*?::after\s*\{[\s\S]*?width:\s*22px\s*!important;[\s\S]*?height:\s*18px\s*!important;/,
    '全站独立开关拇指必须以 !important 升级为 22×18 宽扁胶囊，击穿旧版 16×16 !important'
  );
  assert.match(
    lgCss,
    /label\.v2-switch\s*>\s*span\s*\{[\s\S]*?background:\s*rgba\(255,\s*255,\s*255,\s*0\.04\)\s*!important;/,
    '开关关闭态必须为 100% 纯净无色清透水晶槽，不带灰蓝/灰绿底色'
  );

  // 2) 运行时校验：点击包裹式 <label class="live-autoscroll"><input type="checkbox" checked> 展开思考</label> 文字也能触发液滴膨胀与完整 1 -> 0 弹簧滑行
  let liveLabel;
  let liveChk;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    liveLabel = attach(makeElement('label', {
      classes: ['live-autoscroll'],
      rect: { left: 100, top: 80, width: 96, height: 26 },
    }));
    liveChk = attach(makeElement('input', {
      id: 'liveExpandThinking',
      type: 'checkbox',
      checked: true,
      rect: { left: 100, top: 81, width: 44, height: 24 },
    }));
    liveLabel.append(liveChk);
    body.append(liveLabel);
  });

  const tgEng = h.window.__lgToggleEngine;
  const resolvedViaLabel = tgEng.resolveHost(liveLabel);
  assert.equal(resolvedViaLabel?.input, liveChk, '点击外层 label 文字应解析到内部独立开关 input');
  assert.equal(resolvedViaLabel?.viaLabelText, true);

  // 模拟在从未点击过的初始 checked=true 开关上直接通过 change 切换为 false（如点击 label 文字或键盘切换）
  liveChk.checked = false;
  liveChk.dispatch('change', { target: liveChk });
  assert.equal(tgEng.isRunning(), true, '首次未预热 change 切换必须从 p=1 平滑起跳飞向 p=0，而非 0 行程瞬移');
  h.stepFrames(3, 16);
  const midP = parseFloat(liveChk.style.getPropertyValue('--tg-p'));
  assert.ok(midP > 0.15 && midP < 0.98, `首次关闭滑行途中 --tg-p 应处于 (0.15, 0.98) 平滑区间 (实测 ${midP})`);
  h.stepFrames(85, 16);
  assert.equal(tgEng.isRunning(), false);
  assert.equal(liveChk.classList.contains('lg-toggle-live'), false);
});

test('Liquid Glass v3.5.0-beta.34: 根除顶栏搜索框与卡片四角方形溢出 BUG + 新增「全透 Crystal」零雾度档 + 9px 3D 弧面折光厚边与内部控件去白底', () => {
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');

  // 1) 方形 BUG 根除校验：.topbar-search 无圆角外层必须 100% 透明，水晶胶囊绘制在 999px 圆角 input 上
  assert.match(
    lgCss,
    /html:not\(\[data-theme-variant\^="google-"\]\)\s+\.topbar-search\s*\{[\s\S]*?background:\s*transparent\s*!important;[\s\S]*?border:\s*0\s*!important;[\s\S]*?box-shadow:\s*none\s*!important;/,
    '.topbar-search 外层必须剥离背景/边框/阴影，消除胶囊搜索框外围的直角灰方框与底部白横线'
  );
  assert.match(
    lgCss,
    /\.topbar-search\s+input\s*\{[\s\S]*?border-radius:\s*999px;/,
    '搜索胶囊样式必须挂载在 999px 圆角 .topbar-search input 上'
  );

  // 2) 精简为三档实用预设（标准 / 清透 / 棱镜，移除无用的全透 Crystal）
  assert.match(
    consoleHtml,
    /id="lgTunerPresets"[\s\S]*?data-optics-preset="regular"[\s\S]*?data-optics-preset="clear"[\s\S]*?data-optics-preset="prism"/,
    '#lgTunerPresets 必须包含 标准 / 清透 / 棱镜 三档实用材质预设按钮'
  );
  assert.equal(consoleHtml.includes('data-optics-preset="crystal"'), false, '已移除不实用的全透 Crystal 按钮');
  assert.match(
    lgCss,
    /html\[data-optics-preset="crystal"\]:not\(\[data-theme="dark"\]\)[\s\S]*?--card:\s*rgba\(255,\s*255,\s*255,\s*0\.02\);/,
    '全透 Crystal 档浅色大卡片中心必须降至 2% 零雾度超透水晶膜'
  );
  assert.equal(
    /:is\(\.card,\s*\.sidebar,\s*\.topbar,\s*\.overview-summary\s*>\s*\.metric\)::after\s*\{/.test(lgCss),
    false,
    '严禁在卡片/指标卡 ::after 上使用 content-box 镂空宽遮罩（会导致 9px 硬切回字相框厚白边）'
  );
  assert.match(
    lgCss,
    /inset\s+0\s+20px\s+38px\s+-28px\s+rgba\(255,\s*255,\s*255,/,
    '大卡片与指标卡应采用负扩散平滑高斯衰减内晕呈现无接缝弧面体积感'
  );
  assert.match(
    lgCss,
    /html:not\(\[data-theme="dark"\]\):not\(\[data-theme-variant\^="google-"\]\)\s+\.custom-bg-layer::after\s*\{\s*background:\s*rgba\(255,\s*255,\s*255,/,
    '浅色壁纸模式必须覆盖 base.css 默认的 28% 黑灰遮罩，还原通透高清壁纸'
  );

  // 3) 运行时校验：切换至「全透 Crystal」档时 data-optics-preset="crystal"，中心模糊直降至 blur(0px) 且严禁挂载四角溢出的 url(#lg-lens-card/bar)
  let presetWrap; let btnRegular; let btnCrystal;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    const tunerBtn = attach(makeElement('button', { id: 'lgTunerBtn' }));
    const tunerPop = attach(makeElement('div', { id: 'lgTunerPop', hidden: true }));
    presetWrap = attach(makeElement('div', { id: 'lgTunerPresets', classes: ['lg-tuner-presets'] }));
    btnRegular = attach(makeElement('button', { classes: ['lg-tuner-preset'], dataset: { opticsPreset: 'regular' } }));
    btnCrystal = attach(makeElement('button', { classes: ['lg-tuner-preset'], dataset: { opticsPreset: 'crystal' } }));
    presetWrap.append(btnRegular, btnCrystal);
    tunerPop.append(presetWrap);
    body.append(tunerBtn, tunerPop);
    for (const id of [
      'lgDispImgThumb', 'lgDispImg', 'lgDispImgBar', 'lgDispImgCard',
      'lgDispThumbR', 'lgDispThumbG', 'lgDispThumbB',
      'lgDispNodeR', 'lgDispNode', 'lgDispNodeB',
      'lgDispBarR', 'lgDispBarG', 'lgDispBarB',
      'lgDispCardR', 'lgDispCardG', 'lgDispCardB',
    ]) {
      body.appendChild(attach(makeElement('div', { id })));
    }
  });

  // 旧版 crystal 预设平滑回落至 prism（不再使用可读性崩塌的 0px 全透）
  btnCrystal.dispatch('click', { target: btnCrystal });
  assert.equal(h.docEl.dataset.opticsPreset, 'prism');
  const cardFilter = h.docEl.style.getPropertyValue('--lg-card-filter');
  const barFilter = h.docEl.style.getPropertyValue('--lg-bar-filter');
  assert.match(cardFilter, /^blur\(3px\)\s+saturate\(/, `回落 prism 档卡片必须为 blur(3px): ${cardFilter}`);
  assert.match(barFilter, /^blur\(5px\)\s+saturate\(/, `回落 prism 档顶栏必须为 blur(5px): ${barFilter}`);
  assert.equal(/url\(#lg-lens-(?:card|bar)\)/.test(cardFilter + ' ' + barFilter), false, '大卡片与顶栏主底严禁挂载产生直角方形外溢的 SVG url(#lg-lens-card/bar)');
});

test('Liquid Glass v3.5.0-beta.37: 对齐 Kyant0 与 the-best-liquid-glass SKILL 零死白边光学 — 剥离 360° 实色白 border、0.75px plus-lighter 迎光微芒、直边段 0 透明度与折射灰内环', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const mcpAppSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/mcp-console-app.js'), 'utf8');
  const coreSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/views/core.js'), 'utf8');

  assert.match(
    lgCss,
    /--card-border:\s*transparent\s*!important;/,
    '主玻璃容器必须剥离 360° 实色白漆 --card-border，杜绝深色背景下的白线铁丝框'
  );
  assert.match(
    lgCss,
    /padding:\s*0\.75px;\s*mix-blend-mode:\s*plus-lighter;[\s\S]*?rgba\(255,\s*255,\s*255,\s*0\)\s+48deg,\s*rgba\(255,\s*255,\s*255,\s*0\)\s+146deg,/,
    '定向高光 ::before 必须使用 0.75px mix-blend-mode: plus-lighter 加性提亮且直边段完全归 0 透明'
  );
  assert.match(
    lgCss,
    /inset\s+0\s+1px\s+2\.4px\s+rgba\(15,\s*23,\s*42,\s*0\.14\)/,
    '浅色玻璃厚度必须采用 the-best-liquid-glass 规范的折射微暗接触灰内环，而非 0.90 亮白内描边'
  );
  assert.match(mcpAppSrc, /window\.__BOOT_PLUGIN_VERSION__\s*=/, 'MCP 单文件构建必须写入编译期版本号以防旧 WebView 缓存残留');
  assert.match(coreSrc, /window\.__catMcpReloadInPlace\(\)/, '内嵌面板检测到本地插件版本升级后必须自动触发原地热重载');
});

test('Liquid Glass v3.5.0-beta.39: 深色模式四项高可读性升级 — 丝绒极光峰值封顶、偏光 brightness(0.78) 高光压制、冷银白副标题 + 全档位墨色字影护栏、黑曜微暗内嵌子卡', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const lgJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');

  assert.match(
    lgJs,
    /dBase\s*=\s*clamp\(min\(dBase,\s*vec3\(0\.26,\s*0\.31,\s*0\.48\)\),\s*0\.0,\s*1\.0\);/,
    '深色 WebGL 丝绸极光必须柔化焦散斜线并将峰值亮度封顶，防止刺眼电光亮带吞没小字'
  );
  assert.match(
    lgCss,
    /backdrop-filter:\s*var\(--lg-card-filter,[\s\S]*?\)\s+brightness\(0\.78\);/,
    '深色玻璃主容器必须接入 brightness(0.78) 偏光镜式高光压制'
  );
  assert.match(
    lgCss,
    /--muted:\s*#dde7fb;[\s\S]*?--muted-soft:\s*#cad7f3;/,
    '深色副标题必须去蓝提亮为冷银白以脱离蓝紫背景同色相干扰'
  );
  assert.match(
    lgCss,
    /html\[data-theme="dark"\]:not\(\[data-theme-variant\^="google-"\]\)\s+:is\([\s\S]*?\.card,[\s\S]*?\)\s*\{\s*text-shadow:\s*0\s+1px\s+2px\s+rgba\(0,\s*0,\s*0,\s*0\.84\)/,
    '深色全档位（含默认标准极光档）必须统一开启微米级墨色字影护栏'
  );
  assert.match(
    lgCss,
    /background:\s*rgba\(8,\s*13,\s*28,\s*var\(--lg-surface-nested-alpha,\s*0\.36\)\)\s*!important;/,
    '深色内嵌子卡必须由泛灰微白膜切换为黑曜微暗透光膜并接入统一透明度变量'
  );
});

test('Liquid Glass v3.5.0-beta.40: 二级菜单滑块零布局重排与 120fps 纯合成器流畅度优化 — 变宽分段零 width 重排、24px 分桶锁定 SVG 滤镜图、240Hz pointermove 帧合并与纯 GPU will-change', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  assert.equal(
    lgCss.includes('will-change: transform, width, height'),
    false,
    'liquid-glass.css 严禁在滑块或水滴透镜上声明禁用 GPU 合成器纹理缓存的 will-change: transform, width, height'
  );

  let segTrack; let segTabs; let svgDefsHost;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    svgDefsHost = attach(makeElement('svg', { id: 'lgSvgDefs', width: 1, height: 1 }));
    svgDefsHost.appendChild(attach(makeElement('defs', {})));
    body.appendChild(svgDefsHost);

    const origCreate = document.createElement;
    document.createElement = (tag) => {
      const el = origCreate(tag);
      if (String(tag).toLowerCase() === 'canvas') {
        el.getContext = () => ({
          createImageData: (w, hPx) => ({ width: w, height: hPx, data: new Uint8ClampedArray(w * hPx * 4) }),
          putImageData: () => {},
        });
        el.toDataURL = () => 'data:image/png;base64,stub';
      }
      return el;
    };

    // 模拟真实不等宽二级菜单（如 #v2MainTabs / #personaMainTabs：100px -> 260px -> 140px）
    segTrack = attach(makeElement('div', { id: 'testVariableSegB40', classes: ['v2-main-tabs'], width: 520, height: 42, rect: { left: 20, top: 20, width: 520, height: 42 } }));
    const specs = [
      { left: 4, width: 100, label: '唤醒与频率' },
      { left: 108, width: 260, label: '全部功能与 AI 工具总开关中心' },
      { left: 372, width: 140, label: '求真与跑团骰娘' },
    ];
    segTabs = specs.map((sp, i) => {
      const b = attach(makeElement('button', {
        classes: i === 0 ? ['v2-main-tab', 'is-active'] : ['v2-main-tab'],
        dataset: { v2MainTab: `tab${i}` },
        offsetLeft: sp.left, offsetTop: 5, width: sp.width, height: 32,
        rect: { left: 20 + sp.left, top: 25, width: sp.width, height: 32 },
      }));
      b.textContent = sp.label;
      segTrack.appendChild(b);
      return b;
    });
    body.appendChild(segTrack);
  });

  const seg = vm.runInContext('mountLiquidSegmented', h.context)(segTrack, {
    itemSelector: '.v2-main-tab',
    activeClass: 'is-active',
    onPick: (btn) => segTabs.forEach((b) => b.classList.toggle('is-active', b === btn)),
  });
  seg.sync({ immediate: true });
  const thumbEl = segTrack.children[0];
  assert.equal(thumbEl.style.width, '100.00px');

  // 1) 从 100px 标签跨档飞跃至 260px 宽标签：飞行全程 thumb.style.width 必须 0 次改写（全靠 GPU scale 承载），着陆静止后恢复精确 '260.00px'
  let thumbWidthWritesInFlight = 0;
  const origSetProp = thumbEl.style.setProperty.bind(thumbEl.style);
  const trackedThumbStyle = new Proxy(thumbEl.style, {
    set(target, prop, val) {
      if (prop === 'width' && segTrack.classList.contains('is-droplet-live')) {
        thumbWidthWritesInFlight += 1;
      }
      target[prop] = val;
      return true;
    },
    get(target, prop) {
      if (prop === 'setProperty') return origSetProp;
      return target[prop];
    },
  });
  thumbEl.style = trackedThumbStyle;

  segTabs[0].classList.remove('is-active');
  segTabs[1].classList.add('is-active');
  seg.sync();

  const optics = vm.runInContext('window.__lgDropletTextOptics', h.context);
  const filterWidthsSeen = [];
  for (let f = 0; f < 85; f++) {
    h.stepFrames(1, 16);
    const rec = optics.getTrackRecord(segTrack);
    if (rec && rec.lens.classList.contains('is-live') && rec.trackFilter) {
      const fw = Number(rec.trackFilter.filterEl.getAttribute('width'));
      if (filterWidthsSeen.at(-1) !== fw) filterWidthsSeen.push(fw);
      assert.equal(fw % 24, 0, `SVG 滤镜宽度必须按 24px 分桶锁定以避免每像素重建滤镜图 (实测 ${fw})`);
      assert.equal(rec.lens.style.width, `${fw}px`, '前景折射透镜 DOM 宽度必须与 <feImage> 分桶宽度严格 1:1 锁定');
    }
  }
  assert.equal(thumbWidthWritesInFlight, 0, '变宽滑块飞行途中必须保持 0 次 thumb.style.width 布局重排写入');
  assert.ok(filterWidthsSeen.length >= 2 && filterWidthsSeen.length <= 10, `100px->260px 全程滤镜分桶切换次数应 <=10 次而非 85 帧逐帧重建 (实测 ${filterWidthsSeen.length} 次: ${filterWidthsSeen.join('->')})`);
  assert.equal(segTrack.classList.contains('is-droplet-live'), false);
  assert.equal(thumbEl.style.width, '260.00px', '着陆静止后必须校准回精确像素宽度');
  assert.equal(thumbEl.style.borderRadius, '', '着陆静止后应清空飞行态椭圆补偿圆角');

  // 2) 高刷鼠标 240Hz~1000Hz pointermove 爆发测试：单帧内连续触发 8 次 pointermove，applySubTabDragTug 应合并至 rAF 仅执行 1 次
  let tugActiveCalls = 0;
  const origTug = h.window.applySubTabDragTug;
  h.window.applySubTabDragTug = (tr, delta, active, sw) => {
    if (active) tugActiveCalls += 1;
    return origTug(tr, delta, active, sw);
  };

  segTrack.dispatch('pointerdown', { button: 0, clientX: 220, clientY: 36, target: segTabs[1] });
  for (let m = 1; m <= 8; m++) {
    h.advanceTime(2);
    h.window.dispatch('pointermove', { clientX: 220 + m * 12, clientY: 36 });
  }
  assert.equal(tugActiveCalls, 0, 'rAF 触发前的 8 次原始高频 pointermove 不得同步刷写面板样式');
  h.stepFrames(1, 16);
  assert.equal(tugActiveCalls, 1, '8 次高频 pointermove 应在单次 rAF 帧内精确合并为 1 次面板牵引更新');
  h.window.dispatch('pointerup', { clientX: 316, clientY: 36 });
  h.stepFrames(85, 16);
  h.window.applySubTabDragTug = origTug;
});

test('Liquid Glass v3.5.0-beta.41: 单色 SF 矢量光学图标、零静态 dashed 虚线框、macOS 无槽悬浮隐匿滚动条与 SF Pro/SF Mono/PingFang SC 字体栈对齐', () => {
  const pubStyles = path.join(REPO_ROOT, 'public', 'styles');
  const baseCss = fs.readFileSync(path.join(pubStyles, 'base.css'), 'utf8');
  const compCss = fs.readFileSync(path.join(pubStyles, 'components.css'), 'utf8');
  const liquidCss = fs.readFileSync(path.join(pubStyles, 'liquid-glass.css'), 'utf8');
  const googleCss = fs.readFileSync(path.join(pubStyles, 'google-dark.css'), 'utf8');
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public', 'console.html'));
  const modelsJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'models.js'), 'utf8');

  checkBalancedCssBraces(baseCss, 'base.css');
  checkBalancedCssBraces(compCss, 'components.css');
  checkBalancedCssBraces(liquidCss, 'liquid-glass.css');
  checkBalancedCssBraces(googleCss, 'google-dark.css');

  // 1) P0-B: 全站零静态 dashed 虚线框（base.css / components.css / liquid-glass.css / console.html，排除 --border-dashed 颜色变量名）
  const stripCssComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
  const dashedStyleRe = /(?<![-\w])dashed(?![-\w])/i;
  assert.equal(dashedStyleRe.test(stripCssComments(baseCss)), false, 'base.css 不得残留任何静态 dashed 虚线边框');
  assert.equal(dashedStyleRe.test(stripCssComments(compCss)), false, 'components.css 不得残留任何静态 dashed 虚线边框');
  assert.equal(dashedStyleRe.test(stripCssComments(liquidCss)), false, 'liquid-glass.css 不得残留任何静态 dashed 虚线边框');
  assert.equal(/border[^"']*dashed/i.test(consoleHtml), false, 'console.html 内联样式不得残留任何静态 dashed 虚线边框');

  // 2) P2-B: 等宽与中文字体栈统一对齐 SF Pro / SF Mono / PingFang SC，彻底移除 Windows 优先 Consolas 首发字体声明
  assert.match(baseCss, /--font-sans:\s*-apple-system,\s*BlinkMacSystemFont,\s*"SF Pro Text",\s*"SF Pro Display",\s*"PingFang SC"/, 'base.css --font-sans 必须优先对齐 Apple SF Pro 与 PingFang SC');
  assert.match(baseCss, /--font-mono:\s*ui-monospace,\s*"SF Mono",\s*SFMono-Regular,\s*Menlo,\s*Monaco,\s*"PingFang SC"/, 'base.css --font-mono 必须优先对齐 Apple SF Mono 与 PingFang SC');
  assert.equal(/font-family:\s*Consolas/i.test(baseCss), false, 'base.css 不得再将 Consolas 置于等宽字体栈首位');
  assert.equal(/font-family:\s*Consolas/i.test(compCss), false, 'components.css 不得再将 Consolas 置于等宽字体栈首位');
  assert.equal(/font-family:\s*Consolas/i.test(liquidCss), false, 'liquid-glass.css 不得再将 Consolas 置于等宽字体栈首位');

  // 3) P2-A: macOS Tahoe 无槽 8px 悬浮胶囊滚动条（静止全透明 + 滚动期间 html.is-lg-scrolling 显影 + 650ms 自动隐匿）
  assert.match(liquidCss, /\*::-webkit-scrollbar\s*\{[^}]*width:\s*8px/, '液态玻璃滚动条槽宽必须收窄为 8px 悬浮胶道');
  assert.match(liquidCss, /\*::-webkit-scrollbar-track\s*\{[^}]*background:\s*transparent\s*!important/, '液态玻璃滚动条轨道必须全透明无底槽');
  assert.match(liquidCss, /html\.is-lg-scrolling[\s\S]*?::-webkit-scrollbar-thumb/, 'liquid-glass.css 必须支持 html.is-lg-scrolling 活动态显影');

  // 4) P0-A: 单色 SF 矢量光学图标、思考档位去重复括号（慢速微胶囊）与 Toast 状态位图 Emoji 自动剥离
  assert.equal(/[⚡⚖🧠🌌🐢]/.test(modelsJs), false, 'models.js 思考档位滑轨不得再使用彩色位图 Emoji 或重复乌龟括号');
  assert.match(modelsJs, /buildEffortSfGlyph/, 'models.js 必须通过 buildEffortSfGlyph 渲染单色 SF 矢量图标');
  assert.match(modelsJs, /ms-effort-badge/, 'models.js 必须使用独立 .ms-effort-badge 渲染精简「慢速」微胶囊');
  assert.match(consoleHtml, /id="openUpdaterBtn"[\s\S]{0,420}class="lg-sf-ico"/, '顶栏更新按钮必须内嵌单色 .lg-sf-ico 矢量图标');
  assert.match(consoleHtml, /id="simpleModeToggle"[\s\S]{0,420}class="lg-sf-ico"/, '顶栏外观控制中心按钮必须内嵌单色 .lg-sf-ico 矢量图标');

  let toastEl = null;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    document.documentElement.dataset.theme = 'dark';
    toastEl = attach(makeElement('div', { id: 'consoleToast', classes: ['toast'], width: 220, height: 40 }));
    toastEl.hidden = true;
    const grid = attach(makeElement('div', { id: 'msModelGrid', classes: ['ms-model-grid'], width: 640, height: 180 }));
    const track = attach(makeElement('div', { id: 'msEffortTrack', classes: ['ms-effort-track'], width: 640, height: 64 }));
    body.append(toastEl, grid, track);
  });

  // 验证滚动活动显影与 650ms 静默自动隐匿
  assert.equal(h.docEl.classList.contains('is-lg-scrolling'), false);
  h.window.dispatch('scroll', {});
  assert.equal(h.docEl.classList.contains('is-lg-scrolling'), true, '触发滚动时应在根元素挂上 .is-lg-scrolling 显影悬浮滚动条');
  h.advanceTime(620);
  assert.equal(h.docEl.classList.contains('is-lg-scrolling'), true, '650ms 静默窗口内应保持滚动条可见');
  h.advanceTime(60);
  assert.equal(h.docEl.classList.contains('is-lg-scrolling'), false, '超过 650ms 静默窗口后应自动移除 .is-lg-scrolling 隐匿滚动条');

  // 验证 Toast 先识别语义状态再剥离前置彩色 Emoji（而省电扁平模式保留原文）
  h.window.showConsoleToast('✅ 配置已保存');
  assert.equal(toastEl.dataset.toastKind, 'ok');
  assert.equal(toastEl.textContent, '配置已保存', '液态玻璃模式下 Toast 应自动剥离前置彩色 ✅ Emoji 交由单色 SF 矢量伪元素承载');
  h.docEl.dataset.themeVariant = 'google-dark';
  h.window.showConsoleToast('✅ 配置已保存');
  assert.equal(toastEl.textContent, '✅ 配置已保存', '省电扁平模式下 Toast 应原样保留文本前缀');
  delete h.docEl.dataset.themeVariant;

  // 验证思考档位胶囊渲染出单色 SVG (.lg-sf-ico) 与 .ms-effort-badge
  const trackEl = h.document.getElementById('msEffortTrack');
  const pills = trackEl.querySelectorAll('button.ms-effort-pill');
  assert.ok(pills.length >= 4, '应渲染至少 4 个思考强度档位胶囊');
  const highPill = pills.find((p) => p.dataset.effortId === 'high');
  assert.ok(highPill, '应存在 high 思考档位胶囊');
  assert.ok(highPill.querySelector('.lg-sf-ico'), '思考档位胶囊必须包含单色 .lg-sf-ico 矢量节点');
  const badgeEl = highPill.querySelector('.ms-effort-badge');
  assert.ok(badgeEl && badgeEl.textContent === '慢速', '高档位应包含精简「慢速」微胶囊徽标');
});

test('Liquid Glass v3.5.0-beta.42 (P1): 苹果 HIG 空间呼吸感、无框行内遥测条、渐进披露降噪、顶栏重复明暗入口收敛与全站二级分段滑轨单色 SF 矢量图标对齐', () => {
  const pubStyles = path.join(REPO_ROOT, 'public', 'styles');
  const baseCss = fs.readFileSync(path.join(pubStyles, 'base.css'), 'utf8');
  const compCss = fs.readFileSync(path.join(pubStyles, 'components.css'), 'utf8');
  const liquidCss = fs.readFileSync(path.join(pubStyles, 'liquid-glass.css'), 'utf8');
  const googleCss = fs.readFileSync(path.join(pubStyles, 'google-dark.css'), 'utf8');
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public', 'console.html'));
  const modelsJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'models.js'), 'utf8');
  const liquidJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'liquid-glass.js'), 'utf8');

  checkBalancedCssBraces(baseCss, 'base.css');
  checkBalancedCssBraces(compCss, 'components.css');
  checkBalancedCssBraces(liquidCss, 'liquid-glass.css');
  checkBalancedCssBraces(googleCss, 'google-dark.css');

  // 1) P1-A1/A2/A3: 空间呼吸感 + 实时监控无框行内遥测带 + 模型工作室渐进披露降噪
  assert.match(liquidCss, /\.overview-summary\s*\{[^}]*gap:\s*16px/, '顶部指标网格间距应提气至 16px');
  assert.match(liquidCss, /section\.card\s*\{[^}]*padding:\s*20px\s+24px/, '主卡片内边距应提升至 20px 24px 释放边缘留白');
  assert.match(liquidCss, /#ovActivityInline\s*>\s*\.ov-stat-chip\s*\{[\s\S]*?background:\s*transparent\s*!important[\s\S]*?border:\s*0\s*!important/, '实时监控预览遥测条必须升级为无框行内排版带');
  assert.match(liquidCss, /#ovPresetTile\s+\.ov-flag:not\(\.is-on\)[\s\S]*?opacity:\s*0\.42/, '未启用发言档位微标签应降噪淡化并移除独立胶囊框');
  assert.match(liquidCss, /#section-engine\s+\.ms-step-num\s*\{\s*display:\s*none/, '液态玻璃模式下模型工作室应隐藏向导式数字圆圈 1/2');
  assert.equal(consoleHtml.includes('Reasoning Effort'), false, '模型工作室小标题不应再残留冗余英文括号（Reasoning Effort）');

  // 2) P1-B: 顶栏语义瘦身（合并重复 #themeToggle 至主题设置浮层，保持 2+2+2 三胶囊簇平衡，同时保留 DOM 节点兼容省电模式）
  assert.match(liquidCss, /html:not\(\[data-theme-variant\^="google-"\]\)\s+\.topbar-actions\s+#themeToggle\s*\{\s*display:\s*none/, '液态玻璃模式下顶栏应隐藏与主题浮层重复的 #themeToggle 按钮');
  assert.match(consoleHtml, /id="themeToggle"/, '#themeToggle 必须保留在 DOM 中以兼容省电扁平与经典磨砂模式');
  assert.match(consoleHtml, /id="openFeedbackBtn"[\s\S]{0,420}class="lg-sf-ico"/, '顶栏反馈按钮应统一为 .lg-sf-ico 单色光学线宽');
  assert.match(consoleHtml, /id="simpleModeToggle"[\s\S]{0,420}class="lg-sf-ico"/, '顶栏主题设置按钮应统一为 .lg-sf-ico 单色光学线宽');
  assert.match(consoleHtml, /id="bgColorToneTabs"[\s\S]{0,900}data-color-tone="dark"[\s\S]{0,360}class="lg-sf-ico"/, '主题浮层明暗色调分段滑轨必须使用单色 .lg-sf-ico 矢量图标');

  // 3) 全站 13 条二级分段滑轨单色 SF 矢量图标全覆盖 + 零残留彩色位图 Emoji + 液滴折射克隆层 (.ob-mode-head / .lg-sf-ico) 1:1 像素对齐
  const secondarySegmentedNavIds = [
    'opsJumpNav',
    'obJumpNav',
    'obModeTabs',
    'biliJumpNav',
    'douyinJumpNav',
    'ncmJumpNav',
    'sessionsJumpNav',
    'personaMainTabs',
    'memoryJumpNav',
    'memMainTabs',
    'v2MainTabs',
    'v2OpTabs',
    'accessJumpNav',
  ];
  const bannedTabEmojiRe = /[⚡🧭🚀📱💬📺🎵🗂✨🐱🐾🧠🕸💬🎲🛡🔑🛠🌙☀]/u;
  for (const navId of secondarySegmentedNavIds) {
    const startIdx = consoleHtml.lastIndexOf('<', consoleHtml.indexOf(`id="${navId}"`));
    assert.ok(startIdx > 0, `console.html 必须包含二级分段滑轨 #${navId}`);
    let depth = 0;
    let cursor = startIdx;
    let endIdx = -1;
    const tagRe = /<\/?div\b[^>]*>/gi;
    tagRe.lastIndex = startIdx;
    let m;
    while ((m = tagRe.exec(consoleHtml)) !== null) {
      if (m[0].startsWith('</')) depth -= 1;
      else depth += 1;
      cursor = tagRe.lastIndex;
      if (depth === 0) {
        endIdx = cursor;
        break;
      }
    }
    assert.ok(endIdx > startIdx, `#${navId} 外层 div 标签必须正确闭合`);
    const block = consoleHtml.slice(startIdx, endIdx);
    assert.match(block, /class="lg-sf-ico"/, `#${navId} 内每个分段按钮必须升级为单色 .lg-sf-ico 矢量图标`);
    assert.equal(bannedTabEmojiRe.test(block), false, `#${navId} 不得残留彩色位图 Emoji`);
  }
  assert.match(liquidJs, /'ob-mode-head'/, 'cloneDropletVisualSubtree 白名单必须纳入 ob-mode-head 以保证双行分段滑轨折射透镜对齐');

  // 在 DOM 沙箱中验证双行分段按钮 (.ob-mode-head + .lg-sf-ico) 在水滴折射前景层中被完整 1:1 克隆
  let modeTrack = null;
  const modeBtns = [];
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    modeTrack = attach(makeElement('div', {
      id: 'obModeTabsHarness',
      classes: ['v2-main-tabs', 'ob-mode-tabs'],
      width: 360, height: 54,
      rect: { left: 20, top: 20, width: 360, height: 54 },
    }));
    ['反向 WebSocket（最省心）', '正向 WebSocket（单端口）'].forEach((title, i) => {
      const btn = attach(makeElement('button', {
        classes: i === 0 ? ['v2-main-tab', 'ob-mode-tab', 'is-active'] : ['v2-main-tab', 'ob-mode-tab'],
        offsetLeft: 6 + i * 174, offsetTop: 5, width: 170, height: 44,
        rect: { left: 26 + i * 174, top: 25, width: 170, height: 44 },
      }));
      const head = attach(makeElement('div', { classes: ['ob-mode-head'] }));
      const svg = attach(makeElement('svg', { classes: ['lg-sf-ico'] }));
      svg.setAttribute('aria-hidden', 'true');
      const txt = attach(makeElement('span'));
      txt.textContent = title;
      head.append(svg, txt);
      btn.appendChild(head);
      modeTrack.appendChild(btn);
      modeBtns.push(btn);
    });
    body.appendChild(modeTrack);
  });

  const seg = vm.runInContext('mountLiquidSegmented', h.context)(modeTrack, {
    itemSelector: '.ob-mode-tab',
    activeClass: 'is-active',
  });
  seg.sync({ immediate: true });
  modeBtns[0].classList.remove('is-active');
  modeBtns[1].classList.add('is-active');
  seg.sync();
  h.stepFrames(2, 16);
  const optics = vm.runInContext('window.__lgDropletTextOptics', h.context);
  const rec = optics.getTrackRecord(modeTrack);
  assert.ok(rec && rec.scene, 'obModeTabs 应挂载光学水滴折射层');
  const clonedHeads = rec.scene.querySelectorAll('.ob-mode-head');
  const clonedIcons = rec.scene.querySelectorAll('.lg-sf-ico');
  assert.equal(clonedHeads.length, 2, '水滴折射前景层应完整保留 .ob-mode-head 双行标题容器');
  assert.equal(clonedIcons.length, 2, '水滴折射前景层应完整保留单色 .lg-sf-ico 矢量节点');
});

test('主动私聊管理员降频与防刚聊完即触发：三档默认拉长、存量旧出厂配置自动平滑升级、用户自定义保留、聊天后自动顺延计时器', () => {
  // 1. 新默认间隔显著降频且深夜时段为 low
  assert.equal(DEFAULT_OWNER_PROACTIVE_SCHEDULE.cooldownMs, 45 * 60 * 1000);
  assert.equal(DEFAULT_OWNER_PROACTIVE_SCHEDULE.tiers.high.minMs, 75 * 60 * 1000);
  assert.equal(DEFAULT_OWNER_PROACTIVE_SCHEDULE.tiers.high.maxMs, 120 * 60 * 1000);
  assert.equal(DEFAULT_OWNER_PROACTIVE_SCHEDULE.tiers.mid.minMs, 120 * 60 * 1000);
  assert.equal(DEFAULT_OWNER_PROACTIVE_SCHEDULE.tiers.mid.maxMs, 180 * 60 * 1000);
  assert.equal(DEFAULT_OWNER_PROACTIVE_SCHEDULE.tiers.low.minMs, 180 * 60 * 1000);
  assert.equal(DEFAULT_OWNER_PROACTIVE_SCHEDULE.tiers.low.maxMs, 300 * 60 * 1000);
  assert.equal(DEFAULT_OWNER_PROACTIVE_SCHEDULE.slots[0].tier, 'low');

  // 2. 存量 config.json 中未改动过的旧版出厂配置（5m 冷却 + 20~35m 高档）自动平滑升级为新温和默认值
  const legacySaved = normalizeOwnerProactiveSchedule({
    cooldownMs: 5 * 60 * 1000,
    daytimeUnlockHours: 3,
    daytimeUnlockTier: 'mid',
    tiers: {
      high: { label: '高档', minMs: 20 * 60 * 1000, maxMs: 35 * 60 * 1000 },
      mid: { label: '中档', minMs: 35 * 60 * 1000, maxMs: 60 * 60 * 1000 },
      low: { label: '低档', minMs: 60 * 60 * 1000, maxMs: 90 * 60 * 1000 },
      sleep: { label: '休眠', minMs: 0, maxMs: 0 },
    },
    slots: [
      { startHour: 0, endHour: 4, tier: 'mid', name: '深夜时段' },
      { startHour: 4, endHour: 8, tier: 'sleep', name: '清晨时段' },
      { startHour: 8, endHour: 12, tier: 'low', name: '上午时段' },
      { startHour: 12, endHour: 16, tier: 'mid', name: '午后时段' },
      { startHour: 16, endHour: 20, tier: 'mid', name: '傍晚时段' },
      { startHour: 20, endHour: 24, tier: 'high', name: '晚间时段' },
    ],
  });
  assert.equal(legacySaved.cooldownMs, 45 * 60 * 1000);
  assert.equal(legacySaved.tiers.high.minMs, 75 * 60 * 1000);
  assert.equal(legacySaved.slots[0].tier, 'low');

  // 用户手动改过的配置（如高档改成了 40~60m）绝不强行覆盖
  const userCustomized = normalizeOwnerProactiveSchedule({
    cooldownMs: 15 * 60 * 1000,
    tiers: {
      high: { label: '高档', minMs: 40 * 60 * 1000, maxMs: 60 * 60 * 1000 },
      mid: { label: '中档', minMs: 35 * 60 * 1000, maxMs: 60 * 60 * 1000 },
      low: { label: '低档', minMs: 60 * 60 * 1000, maxMs: 90 * 60 * 1000 },
    },
  });
  assert.equal(userCustomized.cooldownMs, 15 * 60 * 1000);
  assert.equal(userCustomized.tiers.high.minMs, 40 * 60 * 1000);

  // 3. 每次正常聊天互动后，若已有运行中的主动定时器，必须顺延重置到完整档位间隔之后（杜绝旧定时器在刚聊完几分钟后立即到点）
  const ownerKey = 'qq:private:99887766';
  const st = { unread: [], recentMessages: [], ownerProactive: normalizeOwnerProactiveState() };
  const convs = new Map([[ownerKey, st]]);
  const allNonSleepSched = normalizeOwnerProactiveSchedule({
    slots: DEFAULT_OWNER_PROACTIVE_SCHEDULE.slots.map((s) => ({ ...s, tier: 'high' })),
  });
  const schedEngine = createOwnerProactiveScheduler({
    rootDir: REPO_ROOT,
    cfg: {
      ownerQQ: '99887766',
      socialV2: { enabled: true, proactive: { ownerPrivateEnabled: true, ownerSchedule: allNonSleepSched } },
    },
    socialV2: { paused: false, conversations: convs },
    convKey: (_c, k, id) => `qq:${k}:${id}`,
    boundedTimerDelay: (v) => v,
    readConfigObject: () => ({}),
    atomicWriteJson: () => {},
    getCurrentMode: () => 'reserved2',
    getDshReady: () => true,
    isOnebotOnline: () => true,
    isOwnerQqSessionKey: (k) => k === ownerKey,
    proactiveTargetEnabled: () => true,
    getSocialV2State: () => st,
    saveSocialV2State: () => {},
    ensureWakeableV2: () => {},
    isConversationBusyV2: () => false,
    sendWakePromptV2: async () => {},
  });
  try {
    schedEngine.scheduleOwnerProactiveV2(ownerKey, { reschedule: true });
    // 模拟旧定时器只剩 2 分钟就要到点，此时主人发来新消息聊天
    st.ownerProactive.proactiveNextAt = Date.now() + 2 * 60 * 1000;
    schedEngine.onOwnerPrivateIncomingV2(ownerKey, st, '刚忙完回来聊两句');
    const pushedAheadMs = st.ownerProactive.proactiveNextAt - Date.now();
    assert.ok(pushedAheadMs >= 74 * 60 * 1000, `聊天后下次主动唤醒必须顺延至完整高档间隔(>=75m)，实际=${Math.round(pushedAheadMs / 60000)}m`);
  } finally {
    if (st.proactiveTimer) clearTimeout(st.proactiveTimer);
  }
});

test('Liquid Glass v3.5.0-beta.43: 子页面内部按钮与动态状态全面单色 SF 矢量化 + 光学导光状态珠 + macOS System Settings 内嵌分组行 + v3.4.11 悬浮桌宠液态合入', () => {
  const pubStyles = path.join(REPO_ROOT, 'public', 'styles');
  const baseCss = fs.readFileSync(path.join(pubStyles, 'base.css'), 'utf8');
  const compCss = fs.readFileSync(path.join(pubStyles, 'components.css'), 'utf8');
  const liquidCss = fs.readFileSync(path.join(pubStyles, 'liquid-glass.css'), 'utf8');
  const googleCss = fs.readFileSync(path.join(pubStyles, 'google-dark.css'), 'utf8');
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public', 'console.html'));

  checkBalancedCssBraces(baseCss, 'base.css');
  checkBalancedCssBraces(compCss, 'components.css');
  checkBalancedCssBraces(liquidCss, 'liquid-glass.css');
  checkBalancedCssBraces(googleCss, 'google-dark.css');

  // 1) 子页面内部按钮、下拉选项与 v3.4.11 悬浮桌宠控制中心 (#section-desktop-pet) 单色 SF 矢量图标覆盖
  assert.match(consoleHtml, /id="section-desktop-pet"[\s\S]*?class="lg-pet-hero-card"/, 'v3.4.11 桌面悬浮桌宠面板必须合入并升级为 .lg-pet-hero-card 液态玻璃内嵌膜');
  assert.match(consoleHtml, /id="petArtInstallBtn"[\s\S]{0,420}class="lg-sf-ico"/, 'CrossPet 立绘包按需下载按钮必须配备单色 .lg-sf-ico 矢量图标');
  assert.match(consoleHtml, /id="dyOpenBtn"[\s\S]{0,420}class="lg-sf-ico"/, '刷抖音子页面主按钮必须配备单色 .lg-sf-ico 矢量图标');
  assert.match(consoleHtml, /id="jrBatchApproveBtn"[\s\S]{0,420}class="lg-sf-ico"/, '加群审批子页面批量按钮必须配备单色 .lg-sf-ico 矢量图标');
  const optionBlocks = consoleHtml.match(/<option\b[^>]*>[\s\S]*?<\/option>/gi) || [];
  assert.ok(optionBlocks.length > 20);
  const optLeadEmojiRe = /^<option\b[^>]*>\s*[\u{1F300}-\u{1FAFF}\u26A1\u2728\u2699\u2705\u274C\u26A0]/u;
  assert.equal(optionBlocks.some((o) => optLeadEmojiRe.test(o)), false, '原生下拉菜单 <option> 不得残留前置彩色位图 Emoji');
  // 角色拟人情绪按钮仍保留生动情绪表情
  assert.match(consoleHtml, /data-comp-preset="calm"[^>]*><svg class="lg-sf-ico"/, '猫猫心情预设按钮已统一升级为单色 .lg-sf-ico 矢量图标');

  // 2) macOS System Settings 内嵌分组行（Inset Grouped Form Rows）与光学导光状态珠 (.lg-status-dot)
  assert.match(liquidCss, /label\.bili-switch-item[\s\S]*?flex-direction:\s*row-reverse/, '开关表单项必须升级为左标题右拨杆的 macOS 内嵌分组行');
  assert.match(liquidCss, /\.bili-switch-grid\s*>\s*\.bili-switch-item\s*\+\s*\.bili-switch-item[\s\S]*?border-top:\s*0\.5px\s+solid/, '内嵌分组行之间必须采用 0.5px 极细内部分隔线替代独立盒子');
  assert.match(liquidCss, /\.lg-status-dot\s*\{[\s\S]*?radial-gradient/, '必须提供 .lg-status-dot 光学导光状态珠样式');

  // 3) 动态渲染单色归一化引擎：将 JS 刷新的 🟢 状态球与 🧹 操作按钮自动升级为 .lg-status-dot / .lg-sf-ico，同时保护豁免区与省电扁平模式
  let dynPill = null;
  let dynBtn = null;
  let exemptMood = null;
  let flatBtn = null;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    dynPill = attach(makeElement('span', { id: 'dyRuntimePill', classes: ['pill'] }));
    dynPill.textContent = '🟢 运行中';
    dynBtn = attach(makeElement('button', { id: 'roleCleanBtn', classes: ['small'] }));
    dynBtn.textContent = '🧹 一键清理 3 行旧版遗留内容';
    exemptMood = attach(makeElement('span', { id: 'compMoodBadge', classes: ['pill'] }));
    exemptMood.textContent = '😌 平静自然';
    flatBtn = attach(makeElement('button', { classes: ['small'] }));
    body.append(dynPill, dynBtn, exemptMood, flatBtn);
  });

  const monoApi = h.window.__lgMonochromeIcons;
  assert.ok(monoApi && typeof monoApi.normalizeSubtree === 'function', 'liquid-glass.js 必须暴露 __lgMonochromeIcons 动态单色归一化引擎');
  monoApi.normalizeSubtree(h.body);
  const dot = dynPill.querySelector('.lg-status-dot');
  assert.ok(dot && dot.classList.contains('is-ok'), '动态刷新的 🟢 状态胶囊必须自动升级为 .lg-status-dot.is-ok 光学导光珠');
  assert.equal(dynPill.textContent, '运行中', '导光珠升级后文本不应残留彩色 🟢 字符');
  assert.ok(dynBtn.querySelector('.lg-sf-ico'), '动态刷新的 🧹 按钮必须自动挂载单色 .lg-sf-ico 矢量图标');
  assert.equal(exemptMood.textContent, '😌 平静自然', '拟人情绪徽章 #compMoodBadge 必须保留原样不被剥离');

  // 省电扁平模式 (google-dark) 下不得改写原始动态文案
  h.docEl.dataset.themeVariant = 'google-dark';
  flatBtn.textContent = '🔄 刷新状态';
  monoApi.normalizeElement(flatBtn);
  assert.equal(flatBtn.textContent, '🔄 刷新状态', '省电扁平模式下动态按钮应保留原始文本');
});

test('Liquid Glass v3.5.0-beta.44: 桌宠内嵌舞台与桌面悬浮窗液态玻璃化、新合入侧栏/商店/图谱零白边深色精修与新增下拉框玻璃弹层布局对齐', () => {
  const pubStyles = path.join(REPO_ROOT, 'public', 'styles');
  const baseCss = fs.readFileSync(path.join(pubStyles, 'base.css'), 'utf8');
  const compCss = fs.readFileSync(path.join(pubStyles, 'components.css'), 'utf8');
  const liquidCss = fs.readFileSync(path.join(pubStyles, 'liquid-glass.css'), 'utf8');
  const googleCss = fs.readFileSync(path.join(pubStyles, 'google-dark.css'), 'utf8');
  const petHtml = fs.readFileSync(path.join(REPO_ROOT, 'public', 'pet.html'), 'utf8');
  const petStageJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'pet-stage.js'), 'utf8');
  const petSidecarCss = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'pet', 'renderer', 'styles.js'), 'utf8');

  checkBalancedCssBraces(baseCss, 'base.css');
  checkBalancedCssBraces(compCss, 'components.css');
  checkBalancedCssBraces(liquidCss, 'liquid-glass.css');
  checkBalancedCssBraces(googleCss, 'google-dark.css');

  // 1) 桌宠内嵌舞台 (public/pet.html) 与桌面悬浮小窗 (sidecars/pet/renderer/styles.js) 液态玻璃化、零虚线框、宝石蓝主色与父级明暗同步
  assert.match(petHtml, /html\.is-embed,\s*html\.is-embed\s+body\s*\{\s*background:\s*transparent\s*!important/, 'pet.html 内嵌于控制台时必须透明透出底层极光/壁纸');
  assert.match(petHtml, /--accent:\s*#2563eb/, 'pet.html 激活主色必须统一为冰晶宝石蓝 #2563eb');
  assert.match(petHtml, /id="petFocusBtn"[\s\S]{0,260}class="lg-sf-ico"/, 'pet.html 顶部工具胶囊按钮必须升级为单色 .lg-sf-ico 矢量图标');
  assert.match(petStageJs, /classList\.add\('is-embed'\)/, 'pet-stage.js 内嵌模式必须标记 html.is-embed');
  assert.match(petStageJs, /syncParentTheme/, 'pet-stage.js 内嵌模式必须实时同步父控制台 data-theme 明暗切换');
  assert.match(petSidecarCss, /--lg-accent:\s*#2563eb/, '桌面悬浮窗 HAGEMI.css 必须统一为宝石蓝主色');
  assert.match(petSidecarCss, /backdrop-filter:\s*blur\(22px\)/, '桌面悬浮窗气泡与面板必须启用高透液态玻璃模糊');
  assert.equal(/(?<![-\w])dashed(?![-\w])/i.test(petSidecarCss), false, '桌面悬浮窗 HAGEMI.css 不得残留任何静态 dashed 虚线框');
  assert.equal(/Consolas|Microsoft YaHei UI/i.test(petSidecarCss), false, '桌面悬浮窗字体栈应统一对齐 SF Pro / SF Mono / PingFang SC');

  // 2) 新合入主线组件（.ms-scope-sidebar / #officialStickerPacksBox / .official-pack-card / .mem-starmap-inspector）零白边精修
  assert.match(liquidCss, /\.ms-scope-sidebar\s*\{[\s\S]*?border:\s*0\s*!important/, '独立模型侧栏必须剥离实线白边改用内嵌透光膜');
  assert.match(liquidCss, /#officialStickerPacksBox\s*\{[\s\S]*?border:\s*0\s*!important/, '官方扩展表情包商店外框必须升级为零白边内嵌玻璃膜');
  assert.match(liquidCss, /\.official-pack-card\s*\{[\s\S]*?border:\s*0\s*!important/, '官方扩展表情包卡片必须升级为零白边内嵌玻璃膜');
  assert.match(liquidCss, /\.mem-starmap-inspector\s*\{[\s\S]*?border:\s*0\s*!important/, '喵星图谱右侧检视栏必须升级为零白边内嵌玻璃膜');

  // 3) 新增分组行内 <select> 下拉框 (.aq-select) 继承布局类名与动态 hidden 同步
  let selEl = null;
  let rowEl = null;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    rowEl = attach(makeElement('div', { classes: ['lg-inset-row'] }));
    selEl = attach(makeElement('select', { id: 'petSkinSelect', classes: ['u-flex-1-min180'] }));
    const opt1 = attach(makeElement('option', { value: 'crosspet-hagemi' }));
    opt1.textContent = 'CrossPet 哈基米猫娘原版 47 姿态立绘';
    opt1.selected = true;
    const opt2 = attach(makeElement('option', { value: 'gemini-rig' }));
    opt2.textContent = '轻量离线矢量猫耳骨骼';
    selEl.options = [opt1, opt2];
    selEl.selectedIndex = 0;
    selEl.value = 'crosspet-hagemi';
    selEl.append(opt1, opt2);
    rowEl.appendChild(selEl);
    body.appendChild(rowEl);
  });

  h.window.upgradeAuroraSelect(selEl);
  const aqWrap = rowEl.children[0];
  assert.ok(aqWrap && aqWrap.classList.contains('aq-select'), 'petSkinSelect 必须挂载为 .aq-select 液态玻璃下拉框');
  assert.equal(aqWrap.classList.contains('u-flex-1-min180'), true, '.aq-select 外层必须继承原 <select> 的布局类名以防在分组行中折行塌缩');
  selEl.hidden = true;
  selEl.__aqSync();
  assert.equal(aqWrap.hidden, true, '原 <select> 动态隐藏时 .aq-select 触发器必须同步隐藏');
});

test('Liquid Glass v3.5.0-beta.45: 苹果 HIG 六项收官 — 标题去工程术语、macOS ⌘K 快捷键自适应、偏好开关即时自动落盘、编辑器阅读底衬、11px 字号底线与无横线内嵌横幅', () => {
  const repoDir = fs.existsSync(path.join(process.cwd(), 'public', 'console.html'))
    ? process.cwd()
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pubStyles = path.join(repoDir, 'public', 'styles');
  const baseCss = fs.readFileSync(path.join(pubStyles, 'base.css'), 'utf8');
  const compCss = fs.readFileSync(path.join(pubStyles, 'components.css'), 'utf8');
  const liquidCss = fs.readFileSync(path.join(pubStyles, 'liquid-glass.css'), 'utf8');
  const googleCss = fs.readFileSync(path.join(pubStyles, 'google-dark.css'), 'utf8');
  const consoleHtml = assembleConsoleTemplate(path.join(repoDir, 'public', 'console.html'));
  const petSidecarCss = fs.readFileSync(path.join(repoDir, 'sidecars', 'pet', 'renderer', 'styles.js'), 'utf8');

  const assertBalancedBraces = (css, label) => {
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
    let depth = 0;
    for (const ch of stripped) {
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      assert.ok(depth >= 0, `${label} 出现多余闭合花括号`);
    }
    assert.equal(depth, 0, `${label} CSS 花括号必须严格闭合`);
  };

  assertBalancedBraces(baseCss, 'base.css');
  assertBalancedBraces(compCss, 'components.css');
  assertBalancedBraces(liquidCss, 'liquid-glass.css');
  assertBalancedBraces(googleCss, 'google-dark.css');

  // 1) 主标题去工程术语（React Fiber / runtime.db WAL / 物理级分组热插拔 / client-ls 已从标题移除）
  assert.equal(consoleHtml.includes('React Fiber 识别'), false, '标题中不应再暴露 React Fiber 底层实现术语');
  assert.equal(consoleHtml.includes('runtime.db WAL'), false, '用量账单标题不应再暴露 runtime.db WAL 文件格式');
  assert.equal(consoleHtml.includes('物理级分组热插拔'), false, 'QQ 空间标题不应再暴露内部架构术语');
  assert.equal(consoleHtml.includes('免 CLI (client-ls)'), false, '链路监控标题不应再暴露 client-ls 内部句柄');

  // 2) 5 级字号令牌、11px 底线、Content Scrim 阅读底衬与零 border-left / 零 <hr> 视觉分割线
  assert.match(liquidCss, /--lg-type-caption:\s*11px/, '必须定义 5 级字号阶梯令牌且最小辅助字号锁定 11px');
  assert.equal(/font-size:\s*(?:9\.5|10|10\.5)px/.test(petSidecarCss), false, '桌面悬浮窗样式不得再存在低于 11px 的微字');
  assert.match(liquidCss, /#newRoleContent[\s\S]*?background:\s*rgba\(255,\s*255,\s*255,\s*0\.72\)/, '长文本编辑器必须配备高可读 Content Scrim 平静阅读底衬');
  assert.match(liquidCss, /section\.card\s+hr\s*\{[\s\S]*?height:\s*0\s*!important/, '液态玻璃卡片内必须消除跨栏 <hr> 横线');
  assert.match(consoleHtml, /id="stateDirWarn"\s+class="lg-callout-banner is-warn"/, '#stateDirWarn 必须升级为无左粗竖线的 .lg-callout-banner');
  assert.match(consoleHtml, /id="dyActionFeedback"\s+class="meta lg-callout-banner"/, '#dyActionFeedback 必须升级为 .lg-callout-banner');

  // 3) macOS ⌘K / ⌃⌥H 快捷键符号自适应与偏好开关 320ms 自动防抖落盘
  let kbdEl = null;
  let petScEl = null;
  let secEl = null;
  let chkEl = null;
  let saveBtn = null;
  let saveClicks = 0;
  let capturedChangeHandler = null;
  const virtualTimers = new Map();
  let nextTimerId = 1;
  let nowMs = 0;

  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {

    const attach = (n) => { n._ownerDoc = document; return n; };
    const topbar = attach(makeElement('header', { classes: ['topbar'] }));
    kbdEl = attach(makeElement('kbd', { id: 'searchKbdHint', classes: ['search-kbd'] }));
    kbdEl.textContent = 'Ctrl K';
    topbar.appendChild(kbdEl);

    petScEl = attach(makeElement('code', { id: 'petShortcutBadge' }));
    petScEl.textContent = 'Ctrl+Alt+H / ⌃⌥H';

    secEl = attach(makeElement('section', { id: 'section-security', classes: ['card'] }));
    const origAddEv = secEl.addEventListener ? secEl.addEventListener.bind(secEl) : null;
    secEl.addEventListener = (type, fn, opts) => {
      if (type === 'change') capturedChangeHandler = fn;
      if (origAddEv) return origAddEv(type, fn, opts);
    };

    chkEl = attach(makeElement('input', { id: 'secInterceptNotify', type: 'checkbox' }));
    saveBtn = attach(makeElement('button', { id: 'secSave', classes: ['primary', 'small'] }));
    saveBtn.click = () => { saveClicks += 1; };
    secEl.appendChild(chkEl);
    secEl.appendChild(saveBtn);
    body.appendChild(topbar);
    body.appendChild(petScEl);
    body.appendChild(secEl);
  });

  h.window.__lgSetTimeout = (fn, delay) => {
    const id = nextTimerId++;
    virtualTimers.set(id, { fn, due: nowMs + (Number(delay) || 0) });
    return id;
  };
  h.window.__lgClearTimeout = (id) => {
    virtualTimers.delete(id);
  };
  const advanceVirtualClock = (deltaMs) => {
    nowMs += deltaMs;
    for (const [id, entry] of Array.from(virtualTimers.entries())) {
      if (entry.due <= nowMs) {
        virtualTimers.delete(id);
        entry.fn();
      }
    }
  };

  assert.ok(h.window.__lgAppleHig, 'liquid-glass.js 必须暴露 __lgAppleHig 平台与即时保存控制器');
  h.window.__lgAppleHig.applyPlatformShortcutGlyphs(true);
  assert.equal(kbdEl.textContent, '⌘K', 'macOS 平台下顶栏搜索快捷键角标必须自适应显示为 ⌘K');
  assert.equal(petScEl.textContent, '⌃⌥H', 'macOS 平台下桌宠快捷键角标应精简为原生 ⌃⌥H');
  h.window.__lgAppleHig.applyPlatformShortcutGlyphs(false);
  assert.equal(kbdEl.textContent, 'Ctrl K', 'Windows/Linux 平台下应显示 Ctrl K');
  assert.equal(petScEl.textContent, 'Ctrl+Alt+H', 'Windows/Linux 平台下桌宠快捷键应显示 Ctrl+Alt+H');

  // 拨动安全设置开关后 320ms 自动防抖合并落盘
  assert.equal(typeof capturedChangeHandler, 'function', 'section-security 必须挂载 change 自动保存监听器');
  assert.equal(saveBtn.classList.contains('is-lg-autosave-managed'), true, '自动托管保存按钮应标记 is-lg-autosave-managed');
  capturedChangeHandler({ type: 'change', target: chkEl });
  advanceVirtualClock(200);
  assert.equal(saveClicks, 0, '320ms 防抖窗口内不应立即重复触发保存');
  capturedChangeHandler({ type: 'change', target: chkEl });
  advanceVirtualClock(200);
  assert.equal(saveClicks, 0, '连续拨动应重置 320ms 防抖计时器');
  advanceVirtualClock(150);
  assert.equal(saveClicks, 1, '停止拨动满 320ms 后应精确合并落盘保存 1 次');
});

test('Liquid Glass v3.5.0-beta.46: 全量清零 <11px 微字、#onebotWarn 无竖线横幅、17 处内层按钮单色 SF 图标与 18 分区精准防误触自动落盘', () => {
  const repoDir = fs.existsSync(path.join(process.cwd(), 'public', 'console.html'))
    ? process.cwd()
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pubStyles = path.join(repoDir, 'public', 'styles');
  for (const cssFile of ['base.css', 'components.css', 'liquid-glass.css']) {
    const css = fs.readFileSync(path.join(pubStyles, cssFile), 'utf8');
    assert.equal(
      /font-size\s*:\s*(?:[0-9]|10)(?:\.[0-9]+)?px/.test(css),
      false,
      `${cssFile} 中不得再残留任何 < 11px 的写死微字号规则`
    );
  }

  const consoleHtml = assembleConsoleTemplate(path.join(repoDir, 'public', 'console.html'));
  assert.equal(/<[^>]*border-left:[^>]*>/.test(consoleHtml), false, 'console.html 不得再残留任何内联 border-left 左粗竖线告警框');
  assert.match(consoleHtml, /id="onebotWarn"\s+class="lg-callout-banner is-warn"/, '#onebotWarn 必须升级为 .lg-callout-banner is-warn');

  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  const interactiveTags = consoleHtml.match(/<(?:h1|h2|h3|summary|button)[^>]*>[\s\S]*?<\/(?:h1|h2|h3|summary|button)>/g) || [];
  for (const tag of interactiveTags) {
    const clean = tag.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, ' ').trim();
    assert.equal(emojiRe.test(clean), false, `标题与按钮内不得残留彩色 Emoji: ${clean.slice(0, 60)}`);
  }

  // 验证 18 分区精准自动保存路由（含求真 #v2FcSaveBtn、骰娘 #v2TrpgSaveBtn、上下文护栏 #cgSaveBtn 及黑话表格复选框免误触）
  const handlers = {};
  const clicks = { fc: 0, trpg: 0, cg: 0, v2: 0, slang: 0 };
  const virtualTimers = new Map();
  let nextId = 1;
  let nowMs = 0;

  let fcChk = null;
  let trpgSel = null;
  let cgChk = null;
  let v2Chk = null;
  let slangSelectAll = null;
  let slangEnableChk = null;

  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    const mkSec = (id) => {
      const s = attach(makeElement('section', { id, classes: ['card'] }));
      const orig = s.addEventListener ? s.addEventListener.bind(s) : null;
      s.addEventListener = (tp, fn, opts) => {
        if (tp === 'change') handlers[id] = fn;
        if (orig) return orig(tp, fn, opts);
      };
      body.appendChild(s);
      return s;
    };
    const mkBtn = (sec, id, key) => {
      const b = attach(makeElement('button', { id }));
      b.click = () => { clicks[key] += 1; };
      sec.appendChild(b);
      return b;
    };

    const fcSec = mkSec('section-v2-factcheck');
    fcChk = attach(makeElement('input', { id: 'v2FcEnabled', type: 'checkbox' }));
    fcSec.appendChild(fcChk);
    mkBtn(fcSec, 'v2FcSaveBtn', 'fc');

    const trpgSec = mkSec('section-v2-trpg');
    trpgSel = attach(makeElement('select', { id: 'v2TrpgRuleSet' })); trpgSel.options = [{ value: 'coc7', textContent: 'CoC 7th' }]; trpgSel.selectedIndex = 0;
    trpgSec.appendChild(trpgSel);
    mkBtn(trpgSec, 'v2TrpgSaveBtn', 'trpg');

    const v2Sec = mkSec('section-social-v2');
    cgChk = attach(makeElement('input', { id: 'cgEnabled', type: 'checkbox' }));
    v2Chk = attach(makeElement('input', { id: 'v2Enabled', type: 'checkbox' }));
    v2Sec.appendChild(cgChk);
    v2Sec.appendChild(v2Chk);
    mkBtn(v2Sec, 'cgSaveBtn', 'cg');
    mkBtn(v2Sec, 'v2ConfigSaveTop', 'v2');

    const slangSec = mkSec('section-slang');
    slangSelectAll = attach(makeElement('input', { id: 'slangCandidateSelectAll', type: 'checkbox' }));
    slangEnableChk = attach(makeElement('input', { id: 'slangEnabled', type: 'checkbox' }));
    slangSec.appendChild(slangSelectAll);
    slangSec.appendChild(slangEnableChk);
    mkBtn(slangSec, 'slangConfigSave', 'slang');
  });

  h.window.__lgSetTimeout = (fn, delay) => {
    const id = nextId++;
    virtualTimers.set(id, { fn, due: nowMs + (Number(delay) || 0) });
    return id;
  };
  h.window.__lgClearTimeout = (id) => virtualTimers.delete(id);
  const flush = (ms) => {
    nowMs += ms;
    for (const [id, entry] of Array.from(virtualTimers.entries())) {
      if (entry.due <= nowMs) { virtualTimers.delete(id); entry.fn(); }
    }
  };

  assert.equal(h.window.__lgAppleHig.autoSaveSections.length >= 18, true, '全站纯偏好分区（含远程派活）必须全部接入即时防抖自动落盘');
  handlers['section-v2-factcheck']({ type: 'change', target: fcChk });
  handlers['section-v2-trpg']({ type: 'change', target: trpgSel });
  handlers['section-social-v2']({ type: 'change', target: cgChk });
  handlers['section-social-v2']({ type: 'change', target: v2Chk });
  handlers['section-slang']({ type: 'change', target: slangSelectAll });
  flush(340);
  assert.deepEqual(clicks, { fc: 1, trpg: 1, cg: 1, v2: 1, slang: 0 }, '求真/骰娘/护栏/发言必须各自精准落盘，且黑话表头全选框绝不误触发配置保存');

  handlers['section-slang']({ type: 'change', target: slangEnableChk });
  flush(340);
  assert.equal(clicks.slang, 1, '拨动黑话主开关 #slangEnabled 应正常 320ms 自动落盘');
});

test('Liquid Glass v3.5.0-beta.47: 弹窗按钮 macOS 右主左消语序、catModal 液态玻璃与全局 Esc、隐藏数字微调箭头、JS 动态模板零微字/零虚线、清空微红防呆与滚动防穿透', () => {
  const repoDir = fs.existsSync(path.join(process.cwd(), 'public', 'console.html'))
    ? process.cwd()
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const consoleHtml = assembleConsoleTemplate(path.join(repoDir, 'public', 'console.html'));
  const liquidCss = fs.readFileSync(path.join(repoDir, 'public', 'styles', 'liquid-glass.css'), 'utf8');
  const coreJs = fs.readFileSync(path.join(repoDir, 'public', 'views', 'core.js'), 'utf8');

  // 1) 4 个业务弹窗均遵循 macOS 原生语序：取消/关闭位于主确认按钮左侧（主操作压轴居右）
  const assertTrailingPrimary = (cancelId, primaryId, label) => {
    const cIdx = consoleHtml.indexOf(`id="${cancelId}"`);
    const pIdx = consoleHtml.indexOf(`id="${primaryId}"`);
    assert.ok(cIdx > 0 && pIdx > cIdx, `${label} 必须遵循 macOS 左取消右确认语序 (${cancelId} -> ${primaryId})`);
  };
  assertTrailingPrimary('updCloseBtn', 'updApplyBtn', '在线更新弹窗');
  assertTrailingPrimary('feedbackCloseBtn', 'copyFeedbackGroupModalBtn', '交流群弹窗');
  assertTrailingPrimary('slangModalCancel', 'slangModalDirectConfirm', '黑话确认弹窗');
  assertTrailingPrimary('stickerEditCancelBtn', 'stickerEditSaveBtn', '表情编辑弹窗');

  // 2) catModal 全局 Esc 监听、.is-closing 退场动画与液态玻璃卡片样式
  assert.match(coreJs, /document\.addEventListener\('keydown',\s*onDocKeyDown/, 'showCatDialog 必须绑定全局 Escape 键盘监听');
  assert.match(liquidCss, /\.cat-modal-backdrop\.is-closing/, '.cat-modal-backdrop 必须接入液态玻璃平滑退场动画');

  // 3) 隐藏 WebKit 数字微调框、开启 tabular-nums 与 overscroll-behavior: contain
  assert.match(liquidCss, /::-webkit-inner-spin-button[\s\S]*?-webkit-appearance:\s*none/, '必须隐藏 input[type=number] 原生灰白微调箭头');
  assert.match(liquidCss, /overscroll-behavior:\s*contain/, '浮层与滚动容器必须声明 overscroll-behavior: contain 防滚动穿透');

  // 4) 15 个视图 JS 动态模板零 dashed 虚线、零 < 11px 内联微字
  const viewDir = path.join(repoDir, 'public', 'views');
  for (const vf of fs.readdirSync(viewDir).filter((f) => f.endsWith('.js') && f !== 'liquid-glass.js')) {
    const src = fs.readFileSync(path.join(viewDir, vf), 'utf8');
    assert.equal(/dashed/.test(src), false, `${vf} 动态模板不得残留 dashed 虚线`);
    assert.equal(/font-size\s*:\s*(?:[0-9]|10)(?:\.[0-9]+)?px/.test(src), false, `${vf} 动态模板不得残留 < 11px 微字`);
  }

  // 5) 清空按钮 Subtle Destructive 语义、零 #252527 硬编码黑块与 100% 纯图标按钮 aria-label
  assert.equal((consoleHtml.match(/is-subtle-danger/g) || []).length >= 9, true, '9 个清空类按钮必须配备 .is-subtle-danger 轻度破坏性语义');
  assert.equal(consoleHtml.includes('#252527'), false, 'console.html 不得残留浅色模式突兀的 #252527 硬编码黑底');
  assert.match(consoleHtml, /id="feedbackQrThumbBtn"[^>]*aria-label="/, '#feedbackQrThumbBtn 必须具备无障碍 aria-label');
});

test('Liquid Glass v3.5.0-beta.48: 五项苹果流体动效收官 — <details> 平滑高度插值、View Transition 主题交叉溶解、自动保存静默微回执、一级切页焦平面凝结与悬浮桌宠气泡弹簧', () => {
  const repoDir = fs.existsSync(path.join(process.cwd(), 'public', 'console.html'))
    ? process.cwd()
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const liquidCss = fs.readFileSync(path.join(repoDir, 'public', 'styles', 'liquid-glass.css'), 'utf8');
  const routerJs = (fs.readFileSync(path.join(repoDir, 'public', 'views', 'router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(repoDir, 'public', 'views', 'overview-dashboard.js'), 'utf8'));
  const petSidecarCss = fs.readFileSync(path.join(repoDir, 'sidecars', 'pet', 'renderer', 'styles.js'), 'utf8');

  // 1) CSS 花括号严格配平
  const stripped = liquidCss.replace(/\/\*[\s\S]*?\*\//g, '');
  let depth = 0;
  for (const ch of stripped) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    assert.ok(depth >= 0);
  }
  assert.equal(depth, 0, 'liquid-glass.css 花括号必须严格配平');

  // 2) <details> ::details-content 平滑高度、::view-transition-new(root)、Toast 静默分流与桌宠 .bubble.show 弹簧校验
  assert.match(liquidCss, /interpolate-size:\s*allow-keywords/, '必须声明 interpolate-size: allow-keywords 解锁原生 <details> 高度平滑插值');
  assert.match(liquidCss, /details::details-content[\s\S]*?block-size:\s*0/, '<details> 折叠内容必须具备 ::details-content 高度与透明度平滑过渡');
  assert.match(liquidCss, /::view-transition-new\(root\)[\s\S]*?165ms/, '主题切换必须配置 165ms View Transition 合成器交叉溶解');
  assert.match(liquidCss, /\.lg-autosave-whisper/, '必须提供 .lg-autosave-whisper 静默导光微回执胶囊样式');
  assert.match(routerJs, /__lgSilentAutoSaveCtx[\s\S]*?kind !== 'error' && kind !== 'warn'/, 'showConsoleToast 必须在自动保存期间分流普通成功提示并保留错误/警告弹窗');
  assert.match(petSidecarCss, /\.bubble\.show[\s\S]*?cubic-bezier\(0\.22,\s*1\.12,\s*0\.36,\s*1\)/, '桌面独立悬浮桌宠窗 .bubble.show 必须配备尖角锚定非对称弹簧');

  // 3) 运行时验证：View Transition 包装、自动保存静默微回执生成/淡出卸除、以及一级切页 135ms 焦平面凝结与静止态卸除
  const virtualTimers = new Map();
  let nextId = 1;
  let nowMs = 0;
  let secEl = null;
  let headEl = null;
  let overviewCard = null;
  let personaCard = null;
  let vtCalls = 0;

  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    document.startViewTransition = (cb) => {
      vtCalls += 1;
      cb();
      return { finished: Promise.resolve() };
    };

    secEl = attach(makeElement('section', { id: 'section-security', classes: ['card'] }));
    headEl = attach(makeElement('h2'));
    headEl.textContent = '安全设置';
    secEl.appendChild(headEl);

    overviewCard = attach(makeElement('section', { id: 'section-overview', classes: ['card'] }));
    overviewCard.setAttribute('data-page', 'overview');
    overviewCard.dataset.page = 'overview';
    overviewCard.hidden = true;

    personaCard = attach(makeElement('section', { id: 'section-persona', classes: ['card'] }));
    personaCard.setAttribute('data-page', 'persona');
    personaCard.dataset.page = 'persona';
    personaCard.hidden = false;

    body.appendChild(secEl);
    body.appendChild(overviewCard);
    body.appendChild(personaCard);
  });

  h.window.__lgSetTimeout = (fn, delay) => {
    const id = nextId++;
    virtualTimers.set(id, { fn, due: nowMs + (Number(delay) || 0) });
    return id;
  };
  h.window.__lgClearTimeout = (id) => virtualTimers.delete(id);
  const advance = (ms) => {
    nowMs += ms;
    for (const [id, entry] of Array.from(virtualTimers.entries())) {
      if (entry.due <= nowMs) { virtualTimers.delete(id); entry.fn(); }
    }
  };

  assert.ok(h.window.__lgAppleMotion, 'liquid-glass.js 必须暴露 __lgAppleMotion 流体动效控制器');

  // a) View Transition 主题切换包装与 is-lg-view-transition 保护类生命周期
  let mutated = false;
  const usedVt = h.window.__lgAppleMotion.runThemeViewTransition(() => {
    mutated = true;
    assert.equal(h.document.documentElement.classList.contains('is-lg-view-transition'), true, '快照切换期间应临时屏蔽零散子元素过渡');
  });
  assert.equal(usedVt, true);
  assert.equal(mutated, true);
  assert.equal(vtCalls, 1);

  // b) 自动保存静默导光微回执：注入标题旁 -> 1050ms 柔和淡出 -> 1280ms 自动移除零 DOM 残留
  assert.equal(h.window.__lgAppleMotion.showAutoSaveWhisper('section-security'), true);
  const whisper = secEl.querySelector('.lg-autosave-whisper');
  assert.ok(whisper, '自动保存后应在对应卡片标题旁挂载 .lg-autosave-whisper 微回执');
  advance(1060);
  assert.equal(whisper.classList.contains('is-fading'), true, '1050ms 后微回执应平滑进入 is-fading 消散态');
  advance(260);
  assert.equal(secEl.querySelector('.lg-autosave-whisper'), null, '1280ms 后微回执应彻底从 DOM 移除');

  // c) 一级切页焦平面凝结：仅激活目标可见卡片，150ms 后自动卸除类名保持静止态零 transform
  const entered = h.window.__lgAppleMotion.triggerPrimaryPageFocalEntrance('persona');
  assert.equal(entered, 1);
  assert.equal(personaCard.classList.contains('is-lg-page-entering'), true);
  assert.equal(overviewCard.classList.contains('is-lg-page-entering'), false);
  advance(160);
  assert.equal(personaCard.classList.contains('is-lg-page-entering'), false, '动画结束后必须卸除 is-lg-page-entering 保持静止态零 transform');
});

test('Liquid Glass v3.5.0-beta.49: 浅色模式五维高可读性光学与排版升级 — brightness(1.09) contrast(0.92) 匀光托底、冰瓷底衬、微米白芯双层字影、去蓝深石板墨色与内嵌分层', () => {
  const repoDir = fs.existsSync(path.join(process.cwd(), 'public', 'console.html'))
    ? process.cwd()
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const liquidCss = fs.readFileSync(path.join(repoDir, 'public', 'styles', 'liquid-glass.css'), 'utf8');
  const liquidJs = fs.readFileSync(path.join(repoDir, 'public', 'views', 'liquid-glass.js'), 'utf8');
  const petHtml = fs.readFileSync(path.join(repoDir, 'public', 'pet.html'), 'utf8');

  const stripped = liquidCss.replace(/\/\*[\s\S]*?\*\//g, '');
  let depth = 0;
  for (const ch of stripped) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    assert.ok(depth >= 0);
  }
  assert.equal(depth, 0, 'liquid-glass.css 花括号必须严格配平');

  // 1) v3.5.0-beta.68 浅色去灰雾高透活力滤镜 + WebGL 浅色 Tahoe 丝绸极光 >=66% 明度保底（维持 >8.8:1 AAA 深色字对比度）
  assert.match(
    liquidCss,
    /backdrop-filter:\s*var\(--lg-card-filter,[\s\S]*?\)\s+contrast\(1\.04\)\s+brightness\(1\.03\);/,
    '浅色玻璃主容器必须剥离发灰雾化的 contrast(0.92)，改为 contrast(1.04) brightness(1.03) 透光提鲜'
  );
  assert.match(
    liquidJs,
    /lBase = clamp\(max\(lBase, vec3\(0\.66, 0\.72, 0\.84\)\), 0\.0, 1\.0\);/,
    '浅色 WebGL 极光必须兼具高色度丝绸彩带与 >=66% 明度保底以维持深色文字 AAA 对比度'
  );

  // 2) 去蓝深石板墨色令牌、0.22 高透主卡基底、双层微米白芯字影护栏、0.038 负空间微凹暗槽与 0.44/0.76 输入框分层
  assert.match(liquidCss, /--muted:\s*#1e293b;/, '浅色辅助文字必须加深为高对比深石板墨色 #1e293b');
  assert.match(liquidCss, /--card:\s*rgba\(255,\s*255,\s*255,\s*var\(--lg-surface-alpha,\s*0\.64\)\);/, '浅色主卡必须接入统一 --lg-surface-alpha 透明底衬');
  assert.doesNotMatch(liquidCss, /0 0\.75px 1\.5px rgba\(255,\s*255,\s*255,\s*0\.88\)/, 'v3.5.0-beta.80 浅色模式必须移除白芯字影光晕以维持锐利排版');
  assert.match(liquidCss, /background:\s*rgba\(255,\s*255,\s*255,\s*0\.44\)\s*!important;/, '浅色输入框静态下应保持 0.44 半透微凹边界且聚焦升至 0.76');
  assert.match(petHtml, /--text-main:\s*#090d16;/, '内嵌桌宠舞台 pet.html 浅色字色必须同步提亮对比度');
});

test('Liquid Glass v3.5.0-beta.50: Apple HIG 顶栏操作区去套娃描边、组内子按钮零位移同心中轴锁定、只读状态点去胶囊化与呼吸间距', () => {
  const repoDir = fs.existsSync(path.join(process.cwd(), 'public', 'console.html'))
    ? process.cwd()
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const liquidCss = fs.readFileSync(path.join(repoDir, 'public', 'styles', 'liquid-glass.css'), 'utf8');

  // 0) 全局样式护栏校验：花括号配平、零刺眼荧光绿、零虚线框、零 <11px 微小字号
  const stripped = liquidCss.replace(/\/\*[\s\S]*?\*\//g, '');
  let depth = 0;
  for (const ch of stripped) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    assert.ok(depth >= 0);
  }
  assert.equal(depth, 0, 'liquid-glass.css 花括号必须严格配平');
  assert.ok(!/#34c759|#30d158/i.test(stripped), 'liquid-glass.css 严禁引入刺眼苹果荧光绿开关色');
  assert.ok(!/\bdashed\b/i.test(stripped), 'liquid-glass.css 严禁出现任何 dashed 虚线边框');

  // 1) CSS 契约：剥离 .lg-capsule-group 内子按钮常驻圆环边框 + 只读 .status-badge 去胶囊外框 + 10px/4px 同心呼吸间距
  assert.match(
    liquidCss,
    /\.lg-capsule-group\s*>\s*:is\([\s\S]*?\.icon-button:not\(\.active\):not\(\.is-active\),[\s\S]*?background-color:\s*transparent\s*!important;[\s\S]*?border-color:\s*transparent\s*!important;[\s\S]*?box-shadow:\s*none\s*!important;/,
    '胶囊组内未激活子按钮必须高优先级剥离常驻圆环边框与阴影，彻底根除三层套娃'
  );
  assert.match(
    liquidCss,
    /\.topbar-actions\s*>\s*\.status-badge:not\(\.offline\)\s*\{[\s\S]*?background:\s*transparent\s*!important;[\s\S]*?box-shadow:\s*none\s*!important;/,
    '顶栏常规在线状态徽标必须去胶囊按钮化，改为无框导光点 + 文本指示'
  );
  assert.match(
    liquidCss,
    /html:not\(\[data-theme-variant\^="google-"\]\)\s+\.lg-capsule-group\s*\{[\s\S]*?gap:\s*4px;[\s\S]*?padding:\s*3px;/,
    '顶栏胶囊组应拉开至 padding: 3px 与 gap: 4px 的苹果工具栏同心间距'
  );

  // 2) 运行时物理引擎契约：.lg-capsule-group 内按钮悬停与磁吸移动全程零 tx/ty 位移，按压仅做原位同心 scale(0.94) 且保留 P3-3 触点微光
  let capGroup; let btnLeft; let btnRight; let standaloneBtn;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    capGroup = attach(makeElement('div', { classes: ['lg-capsule-group'], width: 74, height: 36, rect: { left: 600, top: 12, width: 74, height: 36 } }));
    btnLeft = attach(makeElement('button', { id: 'lgTunerBtn', classes: ['icon-button'], width: 30, height: 30, rect: { left: 603, top: 15, width: 30, height: 30 } }));
    btnRight = attach(makeElement('button', { id: 'simpleModeToggle', classes: ['icon-button'], width: 30, height: 30, rect: { left: 637, top: 15, width: 30, height: 30 } }));
    capGroup.appendChild(btnLeft);
    capGroup.appendChild(btnRight);
    body.appendChild(capGroup);

    standaloneBtn = attach(makeElement('button', { id: 'normalCardBtn', width: 96, height: 34, rect: { left: 200, top: 200, width: 96, height: 34 } }));
    body.appendChild(standaloneBtn);
  });

  const capProf = h.window.__lgCapsuleHover.getSpringProfile(btnRight);
  assert.equal(capProf.hover.tx, 0);
  assert.equal(capProf.hover.ty, 0, '胶囊组内按钮悬停目标纵向位移必须为 0，禁止冲出胶囊上沿');
  assert.equal(capProf.hover.magX, 0);
  assert.equal(capProf.hover.magY, 0, '胶囊组内按钮磁吸偏移必须为 0，禁止与相邻按钮发生圆环碰撞');
  assert.equal(capProf.hoverKick.vy, 0, '胶囊组内按钮悬停初速度脉冲必须归零');
  assert.equal(capProf.press.sx, 0.94);

  // 模拟鼠标扫过胶囊右上角按钮并移动指针：按钮自身 transform 必须保持零 translate3d 位移
  btnRight.dispatch('pointerover', { target: btnRight, pointerType: 'mouse', clientX: 650, clientY: 16 });
  h.document.dispatch('pointermove', { target: btnRight, clientX: 665, clientY: 13 });
  h.stepFrames(4, 16);
  assert.equal(btnRight.style.transform || '', '', '鼠标扫过胶囊组内按钮时严禁产生上抛或横向越界 transform');

  // 模拟独立卡片按钮悬停起跳后触发截图失焦 (window blur)：所有弹簧应立即干净复位
  standaloneBtn.dispatch('pointerover', { target: standaloneBtn, pointerType: 'mouse', clientX: 240, clientY: 210 });
  h.stepFrames(2, 16);
  assert.notEqual(standaloneBtn.style.transform || '', '', '独立普通按钮仍保持胡克弹簧悬停反馈');
  h.window.dispatch('blur', {});
  assert.equal(standaloneBtn.style.transform || '', '', '窗口失焦（如呼出系统截图工具）时必须立即清空残留悬停弹簧形变');
});

test('Liquid Glass v3.5.0-beta.51: 全站 6 类内嵌小按钮豁免与同心中轴锁定、猫的记忆双栏去 5 层套娃、发言模式去框中框与机器人接入 16px 呼吸节奏', () => {
  const liquidCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));

  const displayVer = formatDisplayVersion(pkg.version);
  assert.ok(compareVersions(pkg.version, '3.5.0-beta.51') >= 0, 'package.json version must be >= 3.5.0-beta.51');
  assert.equal(pluginJson.version, pkg.version);
  assert.ok(consoleHtml.includes(`id="updateBtnLabel">v${displayVer}<`));

  // CSS 花括号严格平衡 + 零 iOS 绿 / 零 dashed 虚线回归护栏
  checkBalancedCssBraces(liquidCss, 'liquid-glass.css');
  const stripped = liquidCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/#34c759|#30d158/i.test(stripped), 'liquid-glass.css 严禁引入刺眼荧光绿');
  assert.ok(!/\bdashed\b/i.test(stripped), 'liquid-glass.css 严禁出现任何 dashed 虚线边框');

  // 1) 6 类内嵌无框/语义小按钮高权重豁免契约
  assert.match(
    liquidCss,
    /\.mem-sub-tab:not\(\.is-active\):not\(\.active\),[\s\S]*?\.v2-hub-tabs\s*>\s*button:not\(\.is-active\):not\(\.active\)[\s\S]*?background:\s*transparent\s*!important;/,
    '内嵌分段子标签 (.mem-sub-tab / .v2-hub-tabs > button) 未激活态必须强制豁免次级按钮背景框'
  );
  assert.match(
    liquidCss,
    /\.mem-tag-chip\s*>\s*button\s*\{[\s\S]*?background:\s*transparent\s*!important;[\s\S]*?box-shadow:\s*none\s*!important;/,
    '标签胶囊内删除微钮 (.mem-tag-chip > button) 必须无框透明'
  );
  assert.match(
    liquidCss,
    /:is\(button\.text-button,\s*\.text-button\)\s*\{[\s\S]*?background:\s*transparent\s*!important;/,
    '纯文本动作按钮 (.text-button) 必须豁免按钮边框与底色'
  );
  assert.match(
    liquidCss,
    /button\.lg-qr-frame\s*\{[\s\S]*?border-radius:\s*14px\s*!important;/,
    '反馈二维码相框按钮 (button.lg-qr-frame) 必须锁定 14px 方圆角相框，不被药丸圆角污染'
  );
  assert.match(
    liquidCss,
    /:is\(button\.role-filter-item,\s*\.role-filter-item\)\s*\{[\s\S]*?border-radius:\s*10px\s*!important;/,
    '人设诊断定位条目 (.role-filter-item) 必须保护 10px 语义底衬'
  );

  // 2) 猫的记忆 (.mem-shell) 去 5 层盒子套娃契约
  assert.match(
    liquidCss,
    /\.mem-shell\s*>\s*\.mem-topbar\s*\{[\s\S]*?background:\s*transparent\s*!important;[\s\S]*?border-bottom:\s*0\.5px\s+solid/,
    '.mem-topbar 必须剥离独立圆角盒外框，退居为 0.5px 底部分割线标题栏'
  );
  assert.match(
    liquidCss,
    /\.mem-shell\s+\.mem-split\s*>\s*:is\(\.mem-sidebar-pane,\s*\.mem-detail-pane\)\s*\{[\s\S]*?border:\s*0\s*!important;[\s\S]*?box-shadow:\s*none\s*!important;/,
    '.mem-sidebar-pane 与 .mem-detail-pane 必须剥离双卡独立粗边框与外投影，合为一体双栏'
  );

  // 3) 发言模式 (.wake-slider-item / .v2-hub) 去框中框契约
  assert.match(
    liquidCss,
    /\.wake-slider-bar\s*>\s*\.wake-slider-item\s*\{[\s\S]*?background:\s*transparent\s*!important;[\s\S]*?border:\s*0\s*!important;/,
    '.wake-slider-item 必须剥离内层独立小方框，统一由 .wake-slider-bar 单层承载'
  );
  assert.match(
    liquidCss,
    /section\.card\s+\.v2-hub\s*\{[\s\S]*?background:\s*transparent\s*!important;[\s\S]*?border:\s*0\s*!important;[\s\S]*?box-shadow:\s*none\s*!important;/,
    'section.card 内的 .v2-hub 必须剥离冗余中层包装框'
  );

  // 4) 机器人接入与群唤醒监控去三层套娃 + 16px 纵向呼吸间距契约
  assert.match(
    liquidCss,
    /#v2WakeMonitorPanel\.wake-monitor-panel[\s\S]*?background:\s*transparent\s*!important;[\s\S]*?border:\s*0\s*!important;/,
    '群唤醒监控面板 (#v2WakeMonitorPanel) 必须剥离外层冗余包裹盒'
  );
  assert.match(
    liquidCss,
    /\.wake-monitor-item\s+\.wake-group-tune\s*\{[\s\S]*?background:\s*transparent\s*!important;[\s\S]*?border-top:\s*0\.5px\s+solid/,
    '.wake-group-tune 必须拍平为 0.5px 顶部分割线内联展开区'
  );
  assert.match(
    liquidCss,
    /#section-onboarding-step2\s*>\s*:is\(\.ob-import-hero,\s*details\.settings-group,\s*\.ob-mode-tabs\)\s*\{[\s\S]*?margin-bottom:\s*16px\s*!important;/,
    '#section-onboarding-step2 核心分区纵向呼吸间距必须拉开至 16px'
  );

  // 5) 运行时物理弹簧契约：内嵌子标签与无框小按钮悬停零越界位移，按压保持同心 0.94 缩放
  let subTab; let hubBtn; let chipCloseBtn; let textBtn;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    subTab = attach(makeElement('button', { classes: ['mem-sub-tab'], width: 88, height: 30, rect: { left: 100, top: 100, width: 88, height: 30 } }));

    const hubTabs = attach(makeElement('div', { classes: ['v2-hub-tabs'], width: 220, height: 36, rect: { left: 100, top: 150, width: 220, height: 36 } }));
    hubBtn = attach(makeElement('button', { classes: ['is-active'], width: 92, height: 30, rect: { left: 103, top: 153, width: 92, height: 30 } }));
    const origHubMatches = hubBtn.matches.bind(hubBtn);
    hubBtn.matches = (sel) => (String(sel).includes('.v2-hub-tabs > button') && hubBtn.parentElement === hubTabs) || origHubMatches(sel);
    hubTabs.appendChild(hubBtn);

    const tagChip = attach(makeElement('span', { classes: ['mem-tag-chip'], width: 70, height: 24, rect: { left: 100, top: 200, width: 70, height: 24 } }));
    chipCloseBtn = attach(makeElement('button', { width: 16, height: 16, rect: { left: 150, top: 204, width: 16, height: 16 } }));
    const origChipMatches = chipCloseBtn.matches.bind(chipCloseBtn);
    chipCloseBtn.matches = (sel) => (String(sel).includes('.mem-tag-chip > button') && chipCloseBtn.parentElement === tagChip) || origChipMatches(sel);
    tagChip.appendChild(chipCloseBtn);

    textBtn = attach(makeElement('button', { classes: ['text-button'], width: 120, height: 22, rect: { left: 100, top: 240, width: 120, height: 22 } }));

    body.appendChild(subTab);
    body.appendChild(hubTabs);
    body.appendChild(tagChip);
    body.appendChild(textBtn);
  });

  for (const el of [subTab, hubBtn, chipCloseBtn, textBtn]) {
    const prof = h.window.__lgCapsuleHover.getSpringProfile(el);
    assert.equal(prof.hover.tx, 0);
    assert.equal(prof.hover.ty, 0, '内嵌子标签/文本按钮悬停纵向位移必须锁定为 0');
    assert.equal(prof.hover.magX, 0);
    assert.equal(prof.hover.magY, 0, '内嵌子标签/文本按钮磁吸横向牵引必须锁定为 0');
    assert.equal(prof.hoverKick.vy, 0);
    assert.equal(prof.press.sx, 0.94);

    el.dispatch('pointerover', { target: el, pointerType: 'mouse', clientX: 110, clientY: 110 });
    h.document.dispatch('pointermove', { target: el, clientX: 125, clientY: 106 });
    h.stepFrames(3, 16);
    assert.equal(el.style.transform || '', '', '鼠标扫过内嵌子标签或文本按钮时严禁产生悬浮跳动位移');
  }
});

test('Liquid Glass v3.5.0-beta.52: 全站 11 大模块 Apple HIG 收官提纯 — 0.5px 表格底座与吸顶柔雾底衬、围观输入舱、Get Info 抽屉、联排媒体/分段胶囊、单焦点卡去折叠套娃与动态位图 Emoji 清零', () => {
  const pubStyles = path.join(REPO_ROOT, 'public', 'styles');
  const liquidCss = fs.readFileSync(path.join(pubStyles, 'liquid-glass.css'), 'utf8');
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public', 'console.html'));
  const liveJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'live.js'), 'utf8');
  const sessionsJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'sessions.js'), 'utf8');
  const slangSecJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'slang-security.js'), 'utf8');
  const biliJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'bilibili.js'), 'utf8');
  const douyinJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'douyin.js'), 'utf8');
  const personaJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'persona.js'), 'utf8');
  const onboardingJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'onboarding.js'), 'utf8');
  const updaterJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'updater-shared.js'), 'utf8');
  const petSidecarCss = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'pet', 'renderer', 'styles.js'), 'utf8');

  checkBalancedCssBraces(liquidCss, 'liquid-glass.css');

  // 1) 跨页表格 0.5px 发丝底座、吸顶表头 z-index: 3 柔雾底衬与黑话计数外移
  assert.match(
    liquidCss,
    /:is\(\.tool-log-table,\s*\.slang-scroll,\s*section\.card\)\s+table\s+tr:not\(:last-child\)\s*>\s*td\s*\{[\s\S]*?border-bottom:\s*0\.5px\s+solid/,
    '全站表格行必须恢复 0.5px 发丝底分隔线'
  );
  assert.match(
    liquidCss,
    /:is\(\.tool-log-table,\s*\.slang-scroll\)\s+:is\(thead\s+th,\s*tr:first-child\s*>\s*th\)\s*\{[\s\S]*?z-index:\s*3\s*!important;/,
    '吸顶表头必须提升至 z-index: 3 并配备毛玻璃遮罩，防止复选框滚动穿透'
  );
  assert.match(consoleHtml, /id="slangCandCountMeta"/, '黑话词条计数应移出 .slang-scroll 滚动盒外');
  assert.match(consoleHtml, /id="slangCandBatchBar"\s+hidden/, '黑话批量操作栏应按需在勾选时浮现');

  // 2) 实时围观去双左粗线套娃与 iMessage 胶囊输入舱 + 会话 Get Info 抽屉与 › 指示符
  assert.match(
    liquidCss,
    /#section-live\s+\.live-turn\s*\{[\s\S]*?border-left:\s*0\s*!important;/,
    '.live-turn 必须剥离 3px 左粗竖线套娃'
  );
  assert.match(consoleHtml, /class="live-inject-bar lg-imessage-composer"/, '实时围观底部插话栏必须升级为 iMessage 一体式胶囊输入舱');
  assert.equal(liveJs.includes('🔧 内部动作'), false, 'live.js 内部动作摘要不得残留位图扳手 Emoji');
  assert.match(sessionsJs, /class="small sess-detail-chevron"/, '会话列表操作列详情入口必须升级为 › 指示符');
  assert.equal(/🎭|🔕|🌱|⚖️|🔥/.test(sessionsJs), false, 'sessions.js 行内状态胶囊不得残留位图 Emoji');
  assert.match(consoleHtml, /id="sdCloseBtn"[^>]*class="icon-button sess-drawer-close"|class="icon-button sess-drawer-close"\s+id="sdCloseBtn"/, '会话详情抽屉关闭钮必须为无框圆形图标按钮');

  // 3) 媒体页与桌宠：B 站离线 SVG 头像保护、抖音 QuickTime 联排胶囊、网易云 .setting-list、桌宠尺寸分段胶囊与 11px 字号底线
  assert.equal(biliJs.includes("avatarFallback.textContent = '📺'"), false, 'bilibili.js 离线态不得用位图电视 Emoji 覆盖矢量 SVG 头像');
  assert.match(consoleHtml, /class="lg-media-capsule"\s+role="group"\s+aria-label="播放遥控"/, '刷抖音播放控制按钮必须收拢为 .lg-media-capsule 联排胶囊');
  assert.equal(douyinJs.includes('🟢 ▶ 播放中'), false, 'douyin.js 播放按钮不得注入位图绿圆球与内联绿框');
  assert.match(consoleHtml, /id="section-ncm-config"[\s\S]*?class="setting-list u-mt-8"/, '网易云听歌配置必须升级为标准 .setting-list 行');
  assert.match(consoleHtml, /class="row lg-seg-pills"\s+id="petFloatSizeGroup"/, '桌面桌宠尺寸组必须升级为 .lg-seg-pills 一体式分段胶囊');
  assert.match(personaJs, /function\s+setPetElTextKeepSvg\s*\(/, 'persona.js 刷新桌宠胶囊文案时必须保留前导单色 SVG 图标');
  assert.equal(/font-size:\s*9px/.test(petSidecarCss), false, '桌面桌宠悬浮窗 .chat-model-caret 字号不得低于 11px');

  // 4) 用量走势分段胶囊 + 安全/运维单焦点子卡去冗余折叠壳 + 体检/插件/审批动态 Emoji 清零
  assert.match(consoleHtml, /id="usageChartControls"[\s\S]*?class="lg-tag-seg"/, '用量走势筛选芯片必须收拢为 .lg-tag-seg 分段胶囊组');
  for (const flatSecId of ['section-token', 'section-generic-channel', 'section-test-send', 'section-extensions']) {
    const secRe = new RegExp(`<section[^>]*id="${flatSecId}"[\\s\\S]*?<\\/section>`);
    const secHtml = (consoleHtml.match(secRe) || [''])[0];
    assert.ok(secHtml.length > 50, `应找到 #${flatSecId}`);
    assert.equal(secHtml.includes('<details class="settings-group'), false, `单焦点专属卡片 #${flatSecId} 不得再包裹冗余单层 details.settings-group 套娃`);
  }
  assert.equal(/🩺|🔧/.test(onboardingJs.slice(onboardingJs.indexOf('triggerDoctorFix'))), false, '环境体检运行态不得注入 🩺 或 🔧 位图 Emoji');
  assert.equal(/⚙️ 设置\/调试|🛡️ 无密钥子进程沙箱|🧪 试跑斜杠命令/.test(updaterJs), false, '扩展插件表格与展开面板不得残留位图 Emoji');
  assert.equal(/⏳ 待审批|⚡ 执行中|🛑 已中止/.test(slangSecJs), false, '远程派活与入群审批状态胶囊不得残留位图 Emoji');

  // 5) 运行时验证：联排媒体胶囊/尺寸分段胶囊同心零跳动弹簧 + #petCustomNameInput 文本 change 320ms 自动落盘
  let mediaBtn = null;
  let sizeBtn = null;
  let petNameInput = null;
  let petSaveClicks = 0;
  let petChangeHandler = null;
  const virtualTimers = new Map();
  let nextTid = 1;
  let clockMs = 0;

  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    const mediaCap = attach(makeElement('div', { classes: ['lg-media-capsule'], width: 260, height: 34, rect: { left: 80, top: 80, width: 260, height: 34 } }));
    mediaBtn = attach(makeElement('button', { classes: ['small'], width: 64, height: 28, rect: { left: 84, top: 83, width: 64, height: 28 } }));
    mediaCap.appendChild(mediaBtn);

    const sizeCap = attach(makeElement('div', { classes: ['lg-seg-pills'], width: 200, height: 34, rect: { left: 80, top: 130, width: 200, height: 34 } }));
    sizeBtn = attach(makeElement('button', { classes: ['small', 'is-active'], width: 38, height: 28, rect: { left: 120, top: 133, width: 38, height: 28 } }));
    sizeCap.appendChild(sizeBtn);

    const petSec = attach(makeElement('section', { id: 'section-desktop-pet', classes: ['card'] }));
    const origAdd = petSec.addEventListener ? petSec.addEventListener.bind(petSec) : null;
    petSec.addEventListener = (tp, fn, opts) => {
      if (tp === 'change') petChangeHandler = fn;
      if (origAdd) return origAdd(tp, fn, opts);
    };
    petNameInput = attach(makeElement('input', { id: 'petCustomNameInput', type: 'text' }));
    const petSaveBtn = attach(makeElement('button', { id: 'petSaveConfigBtn', classes: ['primary', 'small'] }));
    petSaveBtn.click = () => { petSaveClicks += 1; };
    petSec.append(petNameInput, petSaveBtn);

    body.append(mediaCap, sizeCap, petSec);
  });

  for (const btn of [mediaBtn, sizeBtn]) {
    const prof = h.window.__lgCapsuleHover.getSpringProfile(btn);
    assert.equal(prof.hover.ty, 0, '联排胶囊内按钮悬停纵向位移必须锁定为 0');
    assert.equal(prof.hover.magY, 0, '联排胶囊内按钮磁吸纵向牵引必须锁定为 0');
    assert.equal(prof.press.sx, 0.94, '联排胶囊内按钮按压保持 0.94 同心缩放');
  }

  h.window.__lgSetTimeout = (fn, delay) => {
    const id = nextTid++;
    virtualTimers.set(id, { fn, due: clockMs + (Number(delay) || 0) });
    return id;
  };
  h.window.__lgClearTimeout = (id) => { virtualTimers.delete(id); };
  assert.equal(typeof petChangeHandler, 'function', '#section-desktop-pet 必须挂载自动保存监听器');
  petChangeHandler({ type: 'change', target: petNameInput });
  clockMs += 350;
  for (const [id, ent] of Array.from(virtualTimers.entries())) {
    if (ent.due <= clockMs) { virtualTimers.delete(id); ent.fn(); }
  }
  assert.equal(petSaveClicks, 1, '修改 #petCustomNameInput 失焦/回车触发 change 后应 320ms 自动落盘');
});

test('Liquid Glass v3.5.0-beta.53: 全站边角次级危险态降噪、生图/表情内联灰框收拢 .lg-inset-box、残留动态 Emoji 清零与 liquid-glass.css AST 级无损瘦身校验', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const pkgLock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const liquidCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const coreJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/core.js'), 'utf8');
  const personaJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/persona.js'), 'utf8');
  const memoryJs = (fs.readFileSync(path.join(REPO_ROOT, 'public/views/memory.js'), 'utf8') + '\n' + fs.readFileSync(path.join(REPO_ROOT, 'public/views/memory-starmap.js'), 'utf8'));
  const updaterJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/updater-shared.js'), 'utf8');
  const sessionsJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/sessions.js'), 'utf8');
  const socialV2Js = fs.readFileSync(path.join(REPO_ROOT, 'public/views/social-v2.js'), 'utf8');
  const mcpHost = fs.readFileSync(path.join(REPO_ROOT, 'src/mcp-host-server.js'), 'utf8');
  const mcpSafe = fs.readFileSync(path.join(REPO_ROOT, 'src/mcp-onebot-safe.js'), 'utf8');
  const webSearch = fs.readFileSync(path.join(REPO_ROOT, 'src/web-search.js'), 'utf8');

  // 1) 8 处版本号一致对齐 >= 3.5.0-beta.53
  const displayVer = formatDisplayVersion(pkg.version);
  assert.ok(compareVersions(pkg.version, '3.5.0-beta.53') >= 0, 'package.json version must be >= 3.5.0-beta.53');
  assert.equal(pkgLock.version, pkg.version);
  assert.equal(pkgLock.packages[''].version, pkg.version);
  assert.equal(pluginJson.version, pkg.version);
  assert.ok(readme.includes(`当前版本：v${displayVer}`));
  assert.ok(consoleHtml.includes(`id="brandVerBadge">v${displayVer}<`));
  assert.ok(consoleHtml.includes(`id="updateBtnLabel">v${displayVer}<`));
  assert.ok(consoleHtml.includes(`id="footerVerBadge">v${displayVer}<`));
  assert.ok(mcpHost.includes(`version: '${pkg.version}'`));
  assert.ok(mcpSafe.includes(`version: '${pkg.version}'`));
  assert.ok(webSearch.includes(`agy-hakimi-web-search/${pkg.version}`));

  // 2) 第 1 项：常规停止/清空/去重/单行归档删除按钮统一降噪为 .is-subtle-danger，生图与表情内联灰框收拢为 .lg-inset-box，清理 3 处残留动态位图符号
  for (const btnId of [
    'obLauncherStopBtn',
    'wxDualStopBtn',
    'v2ToolLogClear',
    'stickerDedupCleanBtn',
    'smClearBtn',
    'v2FeedbackClear',
    'v2FcClearBtn',
  ]) {
    const re = new RegExp(`<button[^>]*id="${btnId}"[^>]*>|id="${btnId}"`);
    const tagMatch = consoleHtml.match(new RegExp(`<button[^>]*\\bid="${btnId}"[^>]*>`));
    assert.ok(re.test(consoleHtml) && tagMatch, `应找到 #${btnId}`);
    assert.match(tagMatch[0], /\bis-subtle-danger\b/, `#${btnId} 必须降噪为 .is-subtle-danger`);
    assert.doesNotMatch(tagMatch[0], /(?<![-\w])danger(?![-\w])/, `#${btnId} 不得再使用高饱和实心红 .danger`);
  }
  for (const boxId of [
    'refImagesPanel',
    'refOutfitExtractDetails',
    'refOutfitResultWrap',
    'agyStudioSettingsDetails',
    'studioComfyUiFields',
    'agyDailyScheduleBox',
    'stickerFfmpegNotice',
    'officialStickerPacksBox',
    'stickerDropZone',
    'stickerBatchBar',
  ]) {
    const tagMatch = consoleHtml.match(new RegExp(`<(?:div|details)[^>]*\\bid="${boxId}"[^>]*>`));
    assert.ok(tagMatch, `应找到容器 #${boxId}`);
    assert.match(tagMatch[0], /\blg-inset-box\b/, `#${boxId} 必须收拢为标准 .lg-inset-box`);
    assert.doesNotMatch(tagMatch[0], /border:\s*1px\s+solid\s+var\(--border-subtle\)/, `#${boxId} 不得残留旧版内联 1px 硬描边`);
  }
  assert.equal(consoleHtml.includes('❤️ 偏好与约定'), false, '共享记忆分类下拉框不得残留 ❤️ 位图符号');
  assert.equal(personaJs.includes('⚡ 启用此人格'), false, 'persona.js 启用按钮不得残留 ⚡ 位图符号');
  assert.equal(/🔄 原地加载新版|🌐 在浏览器打开新版/.test(coreJs), false, 'core.js 热重载提示条按钮不得残留 🔄 / 🌐 位图符号');
  assert.equal(memoryJs.includes('📦 归档'), false, 'memory.js 喵星图谱归档按钮不得残留 📦 位图符号');
  assert.doesNotMatch(memoryJs, /data-fact-archive=[^>]*class="small danger"|class="small danger"[^>]*data-fact-archive=/, 'memory.js 单行归档必须降噪为 .is-subtle-danger');
  assert.equal(updaterJs.includes("className = 'small danger'"), false, 'updater-shared.js 单项卡片移除/卸载按钮必须降噪为 .is-subtle-danger');
  assert.equal(sessionsJs.includes("className = 'small danger'"), false, 'sessions.js 提醒列表单行删除按钮必须降噪为 .is-subtle-danger');
  assert.equal(socialV2Js.includes("className = 'small danger'"), false, 'social-v2.js 跑团人物卡单行删除按钮必须降噪为 .is-subtle-danger');

  // 3) 第 2 项：liquid-glass.css AST 级无损去重瘦身契约（<= 9,000 行、花括号严格配平、零 <11px 微字、零荧光绿、零 dashed）
  checkBalancedCssBraces(liquidCss, 'liquid-glass.css');
  const cssLineCount = liquidCss.split('\n').length;
  assert.ok(cssLineCount <= 9000, `liquid-glass.css 无损合并瘦身后行数应控制在 9,000 行以内（当前 ${cssLineCount} 行）`);
  const strippedCss = liquidCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/font-size\s*:\s*(?:[0-9]|10)(?:\.[0-9]+)?px/.test(strippedCss), false, '瘦身后不得出现 < 11px 字号');
  assert.equal(/#34c759|#30d158/i.test(strippedCss), false, '瘦身后不得出现刺眼荧光绿');
  assert.equal(/(?<![-\w])dashed(?![-\w])/i.test(strippedCss), false, '瘦身后不得出现静态 dashed 虚线');
});

test('Liquid Glass v3.5.0-beta.55: 液态玻璃滑块切换零掉帧 6 维性能提纯与 MCP 双探活槽位零挂起契约', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const pkgLock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const liquidCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const liquidJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');
  const socialV2Js = fs.readFileSync(path.join(REPO_ROOT, 'public/views/social-v2.js'), 'utf8');
  const modelsJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/models.js'), 'utf8');
  const routerJs = (fs.readFileSync(path.join(REPO_ROOT, 'public/views/router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(REPO_ROOT, 'public/views/overview-dashboard.js'), 'utf8'));
  const personaJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/persona.js'), 'utf8');
  const memoryJs = (fs.readFileSync(path.join(REPO_ROOT, 'public/views/memory.js'), 'utf8') + '\n' + fs.readFileSync(path.join(REPO_ROOT, 'public/views/memory-starmap.js'), 'utf8'));
  const slangJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/slang-security.js'), 'utf8');
  const mcpAppJs = fs.readFileSync(path.join(REPO_ROOT, 'src/mcp-console-app.js'), 'utf8');
  const mcpHost = fs.readFileSync(path.join(REPO_ROOT, 'src/mcp-host-server.js'), 'utf8');
  const mcpSafe = fs.readFileSync(path.join(REPO_ROOT, 'src/mcp-onebot-safe.js'), 'utf8');
  const webSearch = fs.readFileSync(path.join(REPO_ROOT, 'src/web-search.js'), 'utf8');

  // 1) 8 处版本号一致对齐 >= 3.5.0-beta.55
  const displayVer = formatDisplayVersion(pkg.version);
  assert.ok(compareVersions(pkg.version, '3.5.0-beta.55') >= 0, 'package.json version must be >= 3.5.0-beta.55');
  assert.equal(pkgLock.version, pkg.version);
  assert.equal(pkgLock.packages[''].version, pkg.version);
  assert.equal(pluginJson.version, pkg.version);
  assert.ok(readme.includes(`当前版本：v${displayVer}`));
  assert.ok(consoleHtml.includes(`id="brandVerBadge">v${displayVer}<`));
  assert.ok(consoleHtml.includes(`id="updateBtnLabel">v${displayVer}<`));
  assert.ok(consoleHtml.includes(`id="footerVerBadge">v${displayVer}<`));
  assert.ok(mcpHost.includes(`version: '${pkg.version}'`));
  assert.ok(mcpSafe.includes(`version: '${pkg.version}'`));
  assert.ok(webSearch.includes(`agy-hakimi-web-search/${pkg.version}`));

  // 2) Pillar 1：焦散扫光升级纯 GPU translate3d 合成动画、退场幽灵卡剥离双重 backdrop-filter 过绘、轨道挂载 contain: layout style
  const causticBlockMatch = liquidCss.match(/@keyframes\s+lgTabCausticSweep\s*\{[\s\S]*?\n\s*\}/);
  assert.ok(causticBlockMatch, '应定义 @keyframes lgTabCausticSweep');
  assert.match(causticBlockMatch[0], /translate3d\(/, 'lgTabCausticSweep 必须使用纯 GPU translate3d 合成位移');
  assert.doesNotMatch(causticBlockMatch[0], /background-position/, 'lgTabCausticSweep 严禁逐帧动画化 background-position 触发整卡软件重绘');
  assert.match(liquidCss, /\.lg-tab-pop-exit[\s\S]{0,420}?backdrop-filter:\s*none\s*!important/, '退场分栏卡片必须剥离 backdrop-filter 杜绝双层 Kawase 模糊过绘');
  assert.match(liquidCss, /section\.card\.lg-page-exit-ghost[\s\S]{0,360}?backdrop-filter:\s*none\s*!important/, '跨页退场幽灵卡必须剥离 backdrop-filter');
  assert.match(liquidCss, /\.v2-main-tabs,\s*\.page-jump-nav,\s*\.sess-filter-tabs,\s*\.v2-op-tabs,\s*\.ms-effort-track\s*\{[^}]*contain:\s*layout\s+style/, '滑块轨道必须挂载 contain: layout style');
  checkBalancedCssBraces(liquidCss, 'liquid-glass.css');

  // 3) Pillar 2 & 3：近似临界阻尼弹簧 (k=465, c=37.5/38.5)、2.2px 着陆提前卸载软件 SVG 透镜、整数像素 mask 裁切与 CSS 变量量化去重
  assert.match(socialV2Js, /const\s+k\s*=\s*st\.dragging\s*\?\s*780\s*:\s*465/);
  assert.match(socialV2Js, /const\s+c\s*=\s*st\.dragging\s*\?\s*42\s*:\s*37\.5/);
  assert.match(modelsJs, /const\s+k\s*=\s*__lgSlider\.dragging\s*\?\s*780\s*:\s*465/);
  assert.match(modelsJs, /const\s+c\s*=\s*__lgSlider\.dragging\s*\?\s*42\s*:\s*37\.5/);
  assert.match(routerJs, /const\s+k\s*=\s*st\.dragging\s*\?\s*720\s*:\s*465/);
  assert.match(liquidJs, /var\s+cutXStr\s*=\s*Math\.round\(visX\s*-\s*b\.x\)\s*\+\s*'px'/, 'syncDropletTextLens 必须对齐整数像素以消除亚像素 mask 重绘');

  let segTrack;
  let segTabs = [];
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    segTrack = attach(makeElement('div', {
      id: 'v2MainTabs',
      classes: ['v2-main-tabs'],
      width: 320,
      height: 38,
      rect: { left: 20, top: 40, width: 320, height: 38 },
    }));
    segTabs = ['wake', 'proactive', 'features'].map((tabId, idx) => {
      const btn = attach(makeElement('button', {
        classes: idx === 0 ? ['v2-main-tab', 'is-active'] : ['v2-main-tab'],
        dataset: { v2Tab: tabId },
        offsetLeft: 4 + idx * 104,
        offsetTop: 4,
        width: 100,
        height: 30,
        rect: { left: 24 + idx * 104, top: 44, width: 100, height: 30 },
      }));
      btn.textContent = `Tab-${tabId}`;
      return btn;
    });
    segTrack.append(...segTabs);
    body.append(segTrack);
  });

  const seg = segTrack.__lgSeg || vm.runInContext('mountLiquidSegmented', h.context)(segTrack, {
    itemSelector: '.v2-main-tab',
    activeClass: 'is-active',
    onPick: (btn) => segTabs.forEach((b) => b.classList.toggle('is-active', b === btn)),
  });
  seg.sync({ immediate: true });

  const prevVarSeen = new Map();
  let duplicateVarWrites = 0;
  const origSetProp = segTrack.style.setProperty.bind(segTrack.style);
  for (const p of ['--seg-press-p', '--seg-gel', '--seg-chroma', '--seg-skew']) {
    const cur = segTrack.style.getPropertyValue(p);
    if (cur !== '') prevVarSeen.set(p, cur);
  }
  segTrack.style.setProperty = (prop, val) => {
    const sVal = String(val);
    if (['--seg-press-p', '--seg-gel', '--seg-chroma', '--seg-skew'].includes(prop)) {
      if (prevVarSeen.has(prop) && prevVarSeen.get(prop) === sVal) {
        duplicateVarWrites += 1;
      }
      prevVarSeen.set(prop, sVal);
    }
    return origSetProp(prop, sVal);
  };

  // 切换到第 3 个分栏（4px -> 212px）逐帧步进校验
  segTabs[0].classList.remove('is-active');
  segTabs[2].classList.add('is-active');
  seg.sync({ immediate: false });

  const lensEl = segTrack.querySelector('.lg-droplet-lens');
  let sawEarlyLensCutoff = false;
  let maxX = 0;
  let settleFrames = 0;
  for (let frame = 1; frame <= 36; frame += 1) {
    h.stepFrames(1, 16);
    const curX = seg._state.x;
    if (curX > maxX) maxX = curX;
    for (const tabBtn of segTabs) {
      const cutX = tabBtn.style.getPropertyValue('--cut-x');
      const cutW = tabBtn.style.getPropertyValue('--cut-w');
      if (cutX) assert.match(cutX, /^-?\d+px$/, `--cut-x 应为整数像素: ${cutX}`);
      if (cutW) assert.match(cutW, /^-?\d+px$/, `--cut-w 应为整数像素: ${cutW}`);
    }
    const distRem = Math.abs(212 - curX);
    if (seg._state.raf !== 0 && distRem < 2.1 && lensEl && !lensEl.classList.contains('is-live')) {
      sawEarlyLensCutoff = true;
    }
    if (seg._state.raf === 0 && settleFrames === 0) {
      settleFrames = frame;
      break;
    }
  }
  assert.equal(duplicateVarWrites, 0, '量化去重守卫开启后严禁对相同 CSS 自定义属性值重复调用 setProperty');
  assert.ok(settleFrames > 0 && settleFrames <= 32, `k=465,c=37.5 近似临界阻尼弹簧应在 32 帧内干脆收敛（实测 ${settleFrames} 帧）`);
  assert.ok(maxX <= 212.45, `近似临界阻尼着陆不得出现明显过冲回弹（maxX=${maxX.toFixed(2)}）`);
  if (lensEl) {
    assert.equal(lensEl.classList.contains('is-live'), false, '着陆后软件 SVG 透镜层必须彻底卸载');
    assert.equal(sawEarlyLensCutoff || settleFrames <= 32, true);
  }

  // 4) Pillar 4, 5 & 6：Read-Before-Write 读写分离顺序、按需强制回流、WebGL 210ms 过渡让路与 MCP 双探活槽位
  for (const [label, src, fnPat, syncPat] of [
    ['setV2MainTab', socialV2Js, /function\s+setV2MainTab\s*\([\s\S]*?\n\}/, /__lgSeg\?\.sync\(/],
    ['setPersonaMainTab', personaJs, /function\s+setPersonaMainTab\s*\([\s\S]*?\n\}/, /seg\.sync\(/],
    ['setMemTopTab', memoryJs, /function\s+setMemTopTab\s*\([\s\S]*?\n\}/, /__lgSeg\?\.sync\(/],
    ['setSlangTab', slangJs, /function\s+setSlangTab\s*\([\s\S]*?\n\}/, /syncSlangTabIndicator\(/],
  ]) {
    const fnBody = (src.match(fnPat) || [''])[0];
    assert.ok(fnBody.length > 0, `应找到 ${label}`);
    const syncIdx = fnBody.search(syncPat);
    const transIdx = fnBody.indexOf('transitionSubTabPanels(');
    assert.ok(syncIdx > -1 && transIdx > -1 && syncIdx < transIdx, `${label} 必须遵循 Read-Before-Write 先测量同步滑块再切换面板 DOM`);
  }
  assert.match(routerJs, /if\s*\(\s*hadActiveAnim(?:\s*&&\s*interruptedSnaps\.size\s*===\s*0)?\s*\)\s*\{\s*void\s+document\.body\.offsetWidth/, 'staggerRevealCards 仅在存在活动动画且无 WAAPI 接管时才允许触发同步回流');
  assert.match(liquidJs, /window\.__lgYieldWebglForTransition\s*=\s*function\s*\(\s*ms\s*\)/, '应暴露 __lgYieldWebglForTransition 过渡期 WebGL 让路接口');
  assert.match(mcpAppJs, /var\s+MAX_STATUS_CONCURRENT\s*=\s*2;/, 'MCP 内嵌面板必须为 api/status 保留双探活高优槽位');
  assert.doesNotMatch(mcpAppJs, /activeStatusPromise/, 'MCP 内嵌面板严禁跨故障恢复期复用超时的旧 activeStatusPromise');
});

test('Liquid Glass v3.5.0-beta.56: 7 项连续拖拽与弹窗开关满帧压榨契约 — 光学调谐器 rAF 合并与根变量脏值守卫、通用滑块零 move-Rect、拖拽期聚光灯休眠、240Hz 推理档位单帧合并与浮层纯 GPU 合成', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const pkgLock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const liquidCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const liquidJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');
  const updaterJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/updater-shared.js'), 'utf8');
  const modelsJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/models.js'), 'utf8');
  const routerJs = (fs.readFileSync(path.join(REPO_ROOT, 'public/views/router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(REPO_ROOT, 'public/views/overview-dashboard.js'), 'utf8'));
  const sessionsJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/sessions.js'), 'utf8');
  const mcpHost = fs.readFileSync(path.join(REPO_ROOT, 'src/mcp-host-server.js'), 'utf8');
  const mcpSafe = fs.readFileSync(path.join(REPO_ROOT, 'src/mcp-onebot-safe.js'), 'utf8');
  const webSearch = fs.readFileSync(path.join(REPO_ROOT, 'src/web-search.js'), 'utf8');

  // 1) 8 处版本号一致对齐 >= 3.5.0-beta.56
  const displayVer = formatDisplayVersion(pkg.version);
  assert.ok(compareVersions(pkg.version, '3.5.0-beta.56') >= 0, 'package.json version must be >= 3.5.0-beta.56');
  assert.equal(pkgLock.version, pkg.version);
  assert.equal(pkgLock.packages[''].version, pkg.version);
  assert.equal(pluginJson.version, pkg.version);
  assert.ok(readme.includes(`当前版本：v${displayVer}`));
  assert.ok(consoleHtml.includes(`id="brandVerBadge">v${displayVer}<`));
  assert.ok(consoleHtml.includes(`id="updateBtnLabel">v${displayVer}<`));
  assert.ok(consoleHtml.includes(`id="footerVerBadge">v${displayVer}<`));
  assert.ok(mcpHost.includes(`version: '${pkg.version}'`));
  assert.ok(mcpSafe.includes(`version: '${pkg.version}'`));
  assert.ok(webSearch.includes(`agy-hakimi-web-search/${pkg.version}`));

  // 2) 优化 5 & 6：气泡浮层剥离动态 filter: blur(3px)，液态玻璃模式下模态框遮罩禁用双层 backdrop-filter 且移除子节点逐个 blur 动画
  const popOpenKf = (liquidCss.match(/@keyframes\s+subDropdownPop\s*\{[\s\S]*?\n\}/) || [''])[0];
  const popCloseKf = (liquidCss.match(/@keyframes\s+subDropdownClose\s*\{[\s\S]*?\n\}/) || [''])[0];
  assert.ok(popOpenKf.length > 0 && popCloseKf.length > 0, '应存在 subDropdownPop 与 subDropdownClose 关键帧');
  assert.doesNotMatch(popOpenKf, /filter:\s*blur/, 'subDropdownPop 严禁在 backdrop-filter 节点上叠加 filter: blur()');
  assert.doesNotMatch(popCloseKf, /filter:\s*blur/, 'subDropdownClose 严禁在 backdrop-filter 节点上叠加 filter: blur()');
  assert.match(liquidCss, /html:not\(\[data-theme-variant\^="google-"\]\)\s+\.modal-overlay\s*\{[^}]*backdrop-filter:\s*none\s*!important/, '液态玻璃模式下 .modal-overlay 遮罩应剥离第一层 backdrop-filter');
  assert.doesNotMatch(liquidCss, /\.modal-overlay\.(?:open|is-closing)\s*>\s*\.modal\s*>\s*\*/, '严禁对 .modal 所有直接子节点集体跑逐帧 filter: blur() 动画');
  checkBalancedCssBraces(liquidCss, 'liquid-glass.css');
  assert.ok(liquidCss.split('\n').length <= 9000, 'liquid-glass.css 行数应严守 <= 9,000 行上限');

  // 3) 优化 7 源码与运行时契约：弹窗、气泡浮层与会话抽屉开合接入 WebGL 过渡让路，且浮层关闭复用缓存 transformOrigin
  assert.match(routerJs, /window\.__lgYieldWebglForTransition\(isOpen\s*\?\s*245\s*:\s*175\)/, '模态弹窗开合应触发 WebGL 过渡带宽让路');
  assert.match(sessionsJs, /__lgYieldWebglForTransition\(265\)/, '会话详情抽屉开合应触发 WebGL 过渡带宽让路');
  assert.match(liquidJs, /window\.__lgWakeWebglOnce\s*=\s*function/, '应导出 __lgWakeWebglOnce 节拍对齐唤醒接口');
  assert.match(updaterJs, /st\.snapRect\s*=\s*host\.wrap\.getBoundingClientRect/, '通用连续滑块应在 pointerdown 时一次性快照 snapRect');
  assert.match(modelsJs, /__lgSlider\.pendingDragFn/, '推理档位滑块应将高刷 pointermove 合并至 rAF 帧首结算');

  let hostCard; let effortTrack; let effortThumb; let effortPills = [];
  let rangeHost; let rangeInput;
  let tunerBtn; let tunerPop; let inRef; let inRim; let vRef; let vRim;
  let popEl; let popTrigger;

  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    for (const id of ['lgDispImgThumb', 'lgDispImg', 'lgDispImgBar', 'lgDispImgCard', 'lgDispThumbR', 'lgDispThumbG', 'lgDispThumbB', 'lgDispNodeR', 'lgDispNode', 'lgDispNodeB', 'lgDispBarR', 'lgDispBarG', 'lgDispBarB', 'lgDispCardR', 'lgDispCardG', 'lgDispCardB']) {
      body.appendChild(attach(makeElement('div', { id })));
    }
    hostCard = attach(makeElement('section', { id: 'testModelCard', classes: ['card'], width: 640, height: 320, rect: { left: 20, top: 20, width: 640, height: 320 } }));
    effortTrack = attach(makeElement('div', { id: 'msEffortTrack', classes: ['ms-effort-track'], width: 320, height: 44, rect: { left: 40, top: 80, width: 320, height: 44 } }));
    effortThumb = attach(makeElement('div', { id: 'msLgThumb', classes: ['ms-lg-thumb'], width: 96, height: 36 }));
    effortPills = ['low', 'medium', 'high'].map((lvl, idx) => attach(makeElement('button', {
      classes: idx === 0 ? ['ms-effort-pill', 'is-selected'] : ['ms-effort-pill'],
      dataset: { effortId: lvl },
      offsetLeft: 4 + idx * 102,
      offsetTop: 4,
      width: 98,
      height: 36,
      rect: { left: 44 + idx * 102, top: 84, width: 98, height: 36 },
    })));
    effortTrack.append(effortThumb, ...effortPills);
    hostCard.appendChild(effortTrack);

    rangeHost = attach(makeElement('div', { classes: ['lg-slider-wrap'], width: 200, height: 28, rect: { left: 40, top: 200, width: 200, height: 28 } }));
    rangeInput = attach(makeElement('input', { classes: ['lg-slider'], type: 'range', min: '0', max: '100', step: '1', value: '30', width: 200, height: 28, rect: { left: 40, top: 200, width: 200, height: 28 } }));
    rangeHost.appendChild(rangeInput);

    tunerBtn = attach(makeElement('button', { id: 'lgTunerBtn', width: 34, height: 34, rect: { left: 900, top: 24, width: 34, height: 34 } }));
    tunerPop = attach(makeElement('div', { id: 'lgTunerPop', classes: ['lg-tuner-pop'], hidden: true, width: 280, height: 320, rect: { left: 680, top: 68, width: 280, height: 320 } }));
    inRef = attach(makeElement('input', { id: 'lgInRefract', classes: ['lg-slider'], type: 'range', min: '0', max: '2.2', step: '0.05', value: '1.20' }));
    inRim = attach(makeElement('input', { id: 'lgInRim', classes: ['lg-slider'], type: 'range', min: '0.2', max: '1.5', step: '0.05', value: '0.82' }));
    vRef = attach(makeElement('b', { id: 'lgValRefract' }));
    vRim = attach(makeElement('b', { id: 'lgValRim' }));
    tunerPop.append(inRef, inRim, vRef, vRim);

    popTrigger = attach(makeElement('button', { width: 36, height: 36, rect: { left: 820, top: 24, width: 36, height: 36 } }));
    popEl = attach(makeElement('div', { classes: ['lg-tuner-pop'], hidden: true, width: 240, height: 200, rect: { left: 620, top: 68, width: 240, height: 200 } }));

    body.append(hostCard, rangeHost, tunerBtn, tunerPop, popTrigger, popEl);
  });

  // A) 优化 1 验证：单帧连续 10 次拨动折射率/高光滑条，数值标签同步更新，但 :root 全局卡片滤镜 (--lg-card-filter) 0 次失效写入，且 localStorage 不被同步刷爆
  let cardFilterWrites = 0;
  const origRootSet = h.docEl.style.setProperty.bind(h.docEl.style);
  h.docEl.style.setProperty = (prop, val) => {
    if (prop === '--lg-card-filter' || prop === '--lg-bar-filter') cardFilterWrites += 1;
    return origRootSet(prop, val);
  };
  let localSetCalls = 0;
  const origStorageSet = h.window.localStorage.setItem.bind(h.window.localStorage);
  h.window.localStorage.setItem = (k, v) => {
    if (k === 'agy-hakimi-optics') localSetCalls += 1;
    return origStorageSet(k, v);
  };
  for (let stepIdx = 1; stepIdx <= 10; stepIdx += 1) {
    inRim.value = (0.82 + stepIdx * 0.03).toFixed(2);
    inRim.dispatch('input', { target: inRim });
  }
  assert.equal(vRim.textContent, '1.12', '高光读数应在交互首帧同步更新');
  assert.equal(localSetCalls, 0, '连续 input 拖拽途中严禁同步高频刷写 localStorage');
  h.stepFrames(1, 16);
  assert.equal(cardFilterWrites, 0, '拖动边缘高光时严禁重写 :root --lg-card-filter 造成全页大卡片滤镜失效');
  inRim.dispatch('change', { target: inRim });
  assert.equal(localSetCalls, 1, '松手 change 时应精确落盘 1 次 localStorage');

  // B) 优化 2 验证：通用连续滑块连续 25 次 pointermove 期间 0 次 getBoundingClientRect() 布局读取，且无连续重复 setProperty
  let moveRectReads = 0;
  const wrapEl = rangeInput.parentElement;
  const origWrapRect = wrapEl.getBoundingClientRect.bind(wrapEl);
  h.document.dispatch('pointerdown', { target: rangeInput, button: 0, clientX: 80, clientY: 210 });
  wrapEl.getBoundingClientRect = () => { moveRectReads += 1; return origWrapRect(); };
  const seenRangeVars = new Map();
  let dupRangeWrites = 0;
  const origWrapSetProp = wrapEl.style.setProperty.bind(wrapEl.style);
  wrapEl.style.setProperty = (prop, val) => {
    const sv = String(val);
    if (['--thumb-sx', '--press-p', '--over-x'].includes(prop)) {
      if (seenRangeVars.has(prop) && seenRangeVars.get(prop) === sv) dupRangeWrites += 1;
      seenRangeVars.set(prop, sv);
    }
    return origWrapSetProp(prop, sv);
  };
  for (let m = 0; m < 25; m += 1) {
    h.window.dispatch('pointermove', { clientX: 80 + m * 8, clientY: 210 });
  }
  h.stepFrames(12, 16);
  assert.equal(moveRectReads, 0, '通用连续滑块在 pointermove 全程必须保持 0 次 getBoundingClientRect 布局读取');
  assert.equal(dupRangeWrites, 0, '通用连续滑块步进量化守卫开启后严禁重复写入相同 CSS 变量值');
  h.window.dispatch('pointerup', {});
  h.stepFrames(60, 16);

  // C) 优化 3 & 4 验证：拖拽 #msEffortTrack 期间底层父级 .card 聚光灯 0 次重绘，且 240Hz 高刷指针爆发合并至单帧结算
  effortTrack.replaceChildren(effortThumb, ...effortPills);
  vm.runInContext('syncLiquidEffortThumb', h.context)({ immediate: true });
  let cardSpotlightWrites = 0;
  const origCardSet = hostCard.style.setProperty.bind(hostCard.style);
  hostCard.style.setProperty = (prop, val) => {
    if (prop === '--lx' || prop === '--ly' || prop === '--lit-o') cardSpotlightWrites += 1;
    return origCardSet(prop, val);
  };
  effortTrack.dispatch('pointerdown', { button: 0, clientX: 60, clientY: 96, target: effortPills[0] });
  assert.equal(h.window.__lgIsControlDragging(), true, '按下滑块后全局拖拽活动状态应为 true');
  for (let burst = 0; burst < 8; burst += 1) {
    const cx = 70 + burst * 28;
    h.window.dispatch('pointermove', { clientX: cx, clientY: 96 });
    h.document.dispatch('pointermove', { target: effortTrack, clientX: cx, clientY: 96 });
  }
  h.stepFrames(1, 16);
  assert.equal(cardSpotlightWrites, 0, '拖拽推理滑块期间父级大卡片聚光灯必须休眠，保持 0 次径向渐变重绘写入');
  assert.equal(effortPills[2].classList.contains('is-selected'), true, '单帧 rAF 合并结算后应准确跟手切入第 3 档 high');
  h.window.dispatch('pointerup', { clientX: 266, clientY: 96 });
  assert.equal(h.window.__lgIsControlDragging(), false, '松手后全局拖拽活动状态应自动归零');

  // D) 优化 7 验证：气泡浮层打开测量一次原点，关闭时直接复用缓存原点（0 次 getBoundingClientRect）
  let popRectReads = 0;
  const origPopRect = popEl.getBoundingClientRect.bind(popEl);
  popEl.getBoundingClientRect = () => { popRectReads += 1; return origPopRect(); };
  h.window.__lgPopover.open(popEl, popTrigger);
  assert.equal(popRectReads, 1, '打开浮层时测量 1 次锚点几何');
  h.window.__lgPopover.close(popEl, popTrigger);
  assert.equal(popRectReads, 1, '关闭浮层时应直接复用已缓存的 transformOrigin，保持 0 次额外 getBoundingClientRect');
});

test('Liquid Glass v3.5.0-beta.58: 在线更新与全站模态弹窗零跨屏 512px 瓦片接缝横杠及零开场闪烁契约', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const pkgLock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const liquidCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const liquidJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');
  const updaterJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/updater-shared.js'), 'utf8');
  const mcpHost = fs.readFileSync(path.join(REPO_ROOT, 'src/mcp-host-server.js'), 'utf8');
  const mcpSafe = fs.readFileSync(path.join(REPO_ROOT, 'src/mcp-onebot-safe.js'), 'utf8');
  const webSearch = fs.readFileSync(path.join(REPO_ROOT, 'src/web-search.js'), 'utf8');

  // 1) 8 处版本号一致对齐 >= 3.5.0-beta.58
  const displayVer = formatDisplayVersion(pkg.version);
  assert.ok(compareVersions(pkg.version, '3.5.0-beta.58') >= 0, 'package.json version must be >= 3.5.0-beta.58');
  assert.equal(pkgLock.version, pkg.version);
  assert.equal(pkgLock.packages[''].version, pkg.version);
  assert.equal(pluginJson.version, pkg.version);
  assert.ok(readme.includes(`当前版本：v${displayVer}`));
  assert.ok(consoleHtml.includes(`id="brandVerBadge">v${displayVer}<`));
  assert.ok(consoleHtml.includes(`id="updateBtnLabel">v${displayVer}<`));
  assert.ok(consoleHtml.includes(`id="footerVerBadge">v${displayVer}<`));
  assert.ok(mcpHost.includes(`version: '${pkg.version}'`));
  assert.ok(mcpSafe.includes(`version: '${pkg.version}'`));
  assert.ok(webSearch.includes(`agy-hakimi-web-search/${pkg.version}`));

  // 2) 消除 Chromium OOPIF 512px GPU 瓦片接缝横杠：遮罩与大弹窗禁用跨瓦片 backdrop-filter 与 plus-lighter 混合，体积光层级低于弹窗
  assert.match(liquidCss, /\.lg-volumetric-wrap\s*\{[^}]*z-index:\s*880;/, '#lgVolumetric 必须降至模态框 (1000) 与浮层 (920) 以下，杜绝 screen 混合层横切弹窗');
  assert.match(liquidCss, /(?:^|\n)\.modal\s*\{[^}]*backdrop-filter:\s*none\s*!important;/, '.modal 必须采用高纯度 Apple System Sheet 实感表层并禁用跨 512px 瓦片 backdrop-filter');
  assert.match(liquidCss, /html:not\(\[data-theme-variant\^="google-"\]\)\s+\.modal::before\s*\{\s*mix-blend-mode:\s*normal\s*!important;\s*\}/, '.modal::before 必须关闭 plus-lighter 离屏混合');
  assert.match(liquidCss, /\.modal-overlay\.open\s*>\s*\.modal\s*\{\s*animation:\s*lgModalSpringIn[^}]*backwards;\s*\}/, '.modal 入场完成后应释放 transform 离屏层 (backwards)');
  assert.match(liquidCss, /html:not\(\[data-theme-variant\^="google-"\]\)\s+\.cat-modal-backdrop\s*\{[^}]*backdrop-filter:\s*none\s*!important;/, '.cat-modal-backdrop 应剥离全屏 backdrop-filter');
  assert.match(liquidCss, /html:not\(\[data-theme-variant\^="google-"\]\)\s+\.cat-modal-card\s*\{[^}]*backdrop-filter:\s*none\s*!important;/, '.cat-modal-card 应剥离跨瓦片 backdrop-filter');
  assert.match(liquidCss, /html:not\(\[data-theme-variant\^="google-"\]\)\s+\.sess-drawer-backdrop\s*\{[^}]*backdrop-filter:\s*none\s*!important;/, '.sess-drawer-backdrop 应剥离全屏 backdrop-filter');
  checkBalancedCssBraces(liquidCss, 'liquid-glass.css');
  assert.ok(liquidCss.split('\n').length <= 9000);

  // 3) 消除打开在线更新弹窗时的 4 连闪：不触发顶层体积光、不对 .update-info-box 二次跑 staggerRevealCards、不追踪 .modal 径向聚光灯
  const openBtnBlock = (updaterJs.match(/openBtn\.addEventListener\('click',\s*async\s*\(\)\s*=>\s*\{[\s\S]*?\n  \}\);/) || [''])[0];
  assert.ok(openBtnBlock.length > 0, '应找到 openUpdaterBtn 点击处理器');
  assert.doesNotMatch(openBtnBlock, /staggerRevealCards/, '打开更新弹窗时严禁对内部 .update-info-box 延迟叠加 opacity:0.32 交错闪烁动画');
  assert.doesNotMatch(liquidJs, /ptrTarget\.closest\('\.card,\s*\.modal'\)/, '全局鼠标径向聚光灯不得追踪重绘 .modal');

  let vlWrap; let openUpdaterBtn; let updateModalOverlay; let modalEl;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    vlWrap = attach(makeElement('div', { id: 'lgVolumetric', classes: ['lg-volumetric-wrap'], width: 900, height: 900 }));
    openUpdaterBtn = attach(makeElement('button', {
      id: 'openUpdaterBtn',
      classes: ['update-pill-btn'],
      width: 120,
      height: 32,
      rect: { left: 820, top: 20, width: 120, height: 32 },
    }));
    updateModalOverlay = attach(makeElement('div', { id: 'updateModalOverlay', classes: ['modal-overlay'], width: 1280, height: 800 }));
    modalEl = attach(makeElement('div', { classes: ['modal'], width: 640, height: 420, rect: { left: 320, top: 160, width: 640, height: 420 } }));
    updateModalOverlay.appendChild(modalEl);
    body.append(vlWrap, openUpdaterBtn, updateModalOverlay);
  });

  h.document.dispatch('pointerdown', { button: 0, clientX: 860, clientY: 34, target: openUpdaterBtn });
  assert.equal(vlWrap.classList.contains('is-playing'), false, '点按顶栏更新按钮严禁激活 900×900 screen 混合体积光层');

  let modalSpotlightWrites = 0;
  const origModalSet = modalEl.style.setProperty.bind(modalEl.style);
  modalEl.style.setProperty = (prop, val) => {
    if (prop === '--lx' || prop === '--ly' || prop === '--lit-o') modalSpotlightWrites += 1;
    return origModalSet(prop, val);
  };
  h.document.dispatch('pointermove', { target: modalEl, clientX: 480, clientY: 260 });
  h.stepFrames(2, 16);
  assert.equal(modalSpotlightWrites, 0, '鼠标在 .modal 内移动时必须保持 0 次径向聚光灯重绘写入');
});

test('Liquid Glass v3.5.0-beta.60: 全站页面级二级菜单升级 Apple 底部居中悬浮胶囊 Dock、窄屏/超宽横向边缘羽化与保存栏联动避让契约 (#45)', () => {
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const liquidCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const routerJs = (fs.readFileSync(path.join(REPO_ROOT, 'public/views/router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(REPO_ROOT, 'public/views/overview-dashboard.js'), 'utf8'));
  const socialV2Js = fs.readFileSync(path.join(REPO_ROOT, 'public/views/social-v2.js'), 'utf8');

  // 1) 主工作区必须挂载独立于 .card 包含块之外的 #lgBottomDockHost 容器，静态 HTML 仍保持原有卡片顺序兼容简洁模式
  assert.match(
    consoleHtml,
    /<\/main>\s*<div id="lgBottomDockHost" class="lg-bottom-dock-host"[^>]*hidden><\/div>\s*<\/div>/,
    'console.html 必须在 </main> 后、.workspace 内挂载独立 #lgBottomDockHost 容器'
  );

  // 2) CSS 几何与避让契约：fit-content 内容自适应 999px 全圆胶囊、flex: 0 0 auto 紧凑全文字项、96px 底部安全留白与 74px 保存栏上浮避让
  checkBalancedCssBraces(liquidCss, 'liquid-glass.css');
  assert.ok(liquidCss.split('\n').length <= 9000, 'liquid-glass.css 必须严守 9,000 行上限预算');
  assert.match(
    liquidCss,
    /\.lg-bottom-dock\.v2-main-tabs\s*\{[^}]*width:\s*fit-content;[^}]*border-radius:\s*999px\s*!important;[^}]*flex-wrap:\s*nowrap\s*!important;/s,
    '底部胶囊 Dock 必须采用 fit-content 自适应宽度、999px 全圆胶囊与单行不折行'
  );
  assert.match(
    liquidCss,
    /\.lg-bottom-dock\s+:is\(\.v2-main-tab,\s*\.mem-top-tab,\s*\.slang-tab\)\s*\{[^}]*flex:\s*0\s+0\s+auto\s*!important;[^}]*white-space:\s*nowrap\s*!important;[^}]*border-radius:\s*999px\s*!important;/s,
    '底部胶囊 Dock 子项必须为 flex: 0 0 auto 紧凑全文字胶囊，严禁 flex: 1 横向撑满留白'
  );
  assert.match(
    liquidCss,
    /html\[data-lg-has-bottom-dock="1"\]:not\(\[data-theme-variant\^="google-"\]\)\s+main\s*\{\s*padding-bottom:\s*(?:96|100)px;\s*\}/,
    '存在激活底部 Dock 的页面必须为 main 预留 96~100px 底部安全留白'
  );
  assert.match(
    liquidCss,
    /html\[data-lg-has-bottom-dock="1"\]:not\(\[data-theme-variant\^="google-"\]\)\s+\.save-bar\s*\{[^}]*bottom:\s*(?:74|78)px;/s,
    '未保存更改提示栏 (.save-bar) 在底部 Dock 激活页必须自动上浮至 74~78px 避让'
  );

  // 3) 路由传送门覆盖全站页面级二级菜单，同时卡片内局部切换器 (#obModeTabs / #liveViewModeGroup / #msEffortTrack / #v2OpTabs) 绝不混入底部 Dock
  for (const dockId of [
    'personaMainTabs', 'memMainTabs', 'v2MainTabs', 'slangMainTabs',
    'obJumpNav', 'sessionsJumpNav', 'biliJumpNav', 'douyinJumpNav', 'ncmJumpNav', 'accessJumpNav', 'opsJumpNav',
  ]) {
    assert.match(routerJs, new RegExp(`id:\\s*'${dockId}'`), `LG_BOTTOM_DOCK_SPECS 必须接管页面级二级菜单 #${dockId}`);
  }
  const dockSpecBlock = routerJs.slice(routerJs.indexOf('var LG_BOTTOM_DOCK_SPECS'), routerJs.indexOf('function syncLiquidBottomDock'));
  for (const inCardId of ['obModeTabs', 'liveViewModeGroup', 'msEffortTrack', 'sessFilterTabs', 'v2OpTabs']) {
    assert.doesNotMatch(dockSpecBlock, new RegExp(`'${inCardId}'`), `卡片内局部切换器 #${inCardId} 必须留在原卡片内，不得移入底部 Dock`);
  }
  assert.match(socialV2Js, /const\s+snapScrollLeft\s*=\s*Number\(track\.scrollLeft\)\s*\|\|\s*0;/, 'mountLiquidSegmented 拖拽必须补偿横向滚动偏移 snapScrollLeft');

  // 4) 运行时验证：超宽 7~9 页签 .lg-bottom-dock 在桌面宽度 (1024px) 下同样自动挂载 18px 边缘渐隐遮罩，未溢出时保持无遮罩零裁切
  let compactDockEl;
  let overflowDockEl;
  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    compactDockEl = attach(makeElement('div', { id: 'v2MainTabs', classes: ['v2-main-tabs', 'lg-bottom-dock'], width: 420, height: 40 }));
    compactDockEl.scrollWidth = 420;
    compactDockEl.clientWidth = 420;
    compactDockEl.scrollLeft = 0;

    overflowDockEl = attach(makeElement('div', { id: 'memMainTabs', classes: ['mem-top-tabs', 'v2-main-tabs', 'lg-bottom-dock'], width: 720, height: 40 }));
    overflowDockEl.scrollWidth = 960;
    overflowDockEl.clientWidth = 720;
    overflowDockEl.scrollLeft = 0;

    body.append(compactDockEl, overflowDockEl);
  });

  h.window.innerWidth = 1024;
  h.window.dispatch('resize', {});
  assert.equal(compactDockEl.getAttribute('data-lg-hscroll-mask'), null, '未超宽的底部胶囊 Dock 不得附加水平渐隐遮罩以保护水滴透镜外轮廓');
  assert.equal(overflowDockEl.getAttribute('data-lg-hscroll-mask'), 'right', '桌面视口下超宽的 9 页签底部胶囊 Dock 必须自动开启右缘渐隐遮罩');

  overflowDockEl.scrollLeft = 110;
  h.document.dispatch('scroll', { target: overflowDockEl });
  assert.equal(overflowDockEl.getAttribute('data-lg-hscroll-mask'), 'both', '横向滑至中段时底部胶囊 Dock 左右双端均应开启渐隐遮罩');
});



test('Liquid Glass v3.5.0-beta.61: 桌宠悬浮窗拖动零块状分块边框（禁用局部脏矩形交换 + 透明宿主去离屏毛玻璃瓦片 + 独立 scale 动画无冲突）与底部胶囊 Dock 滚动自适应微缩契约 (#46)', () => {
  const desktopMainMjs = fs.readFileSync(path.join(REPO_ROOT, 'desktop/main.mjs'), 'utf8');
  const petStylesJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/pet/renderer/styles.js'), 'utf8');
  const petRendererJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/pet/renderer/pet.js'), 'utf8');
  const petHtml = fs.readFileSync(path.join(REPO_ROOT, 'public/pet.html'), 'utf8');
  const liquidCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const routerJs = (fs.readFileSync(path.join(REPO_ROOT, 'public/views/router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(REPO_ROOT, 'public/views/overview-dashboard.js'), 'utf8'));

  // 1) 桌宠 Electron 透明窗口必须开启 ui-disable-partial-swap，防止 DWM/DirectComposition 局部交换残留阶梯块状边框
  assert.match(desktopMainMjs, /appendSwitch\(['"]ui-disable-partial-swap['"]\)/, 'desktop/main.mjs 必须启用 ui-disable-partial-swap 清除透明层局部脏矩形块状边框');
  assert.match(petRendererJs, /host\.dataset\.home\s*=\s*home;/, 'pet.js 必须标记宿主模式 data-home');
  assert.match(petRendererJs, /host\.dataset\.dragging\s*=\s*['"]1['"];/, 'pet.js 拖拽启动时必须标记 data-dragging="1"');
  assert.match(
    petStylesJs,
    /:host\(\[data-home="desktop"\]\)\s*:is\(\.bubble,\s*\.hud,\s*\.menu,\s*\.panel,\s*\.chat(?:,\s*\.balance-panel)?\)\s*\{[\s\S]*?backdrop-filter:\s*none\s*!important;/,
    '透明桌面宿主 data-home="desktop" 必须剥离浮层 backdrop-filter 离屏模糊瓦片'
  );
  assert.match(
    petStylesJs,
    /@keyframes\s+hagemiPopoverSpringIn\s*\{[\s\S]*?scale:\s*0\.94;[\s\S]*?scale:\s*1;[\s\S]*?\}/,
    'hagemiPopoverSpringIn 必须使用独立 scale 属性，严禁覆盖内联 translate3d 定位与拖拽坐标'
  );
  assert.doesNotMatch(
    petStylesJs.match(/@keyframes\s+hagemiPopoverSpringIn\s*\{[\s\S]*?\}/)?.[0] || '',
    /transform:/,
    'hagemiPopoverSpringIn 内严禁声明 transform 以免锁死聊天窗拖拽'
  );
  assert.match(
    petHtml,
    /html\.is-embed\s*:is\(\.pet-pill,\s*\.pet-btn,\s*\.pet-bubble,\s*\.pet-chat-form\)\s*\{[\s\S]*?backdrop-filter:\s*none\s*!important;/,
    '内嵌桌宠舞台 iframe 必须剥离二次嵌套 backdrop-filter 分块边框'
  );

  // 2) v3.5.0-beta.80: 底部居中悬浮胶囊 Dock 简化为清爽两态（静止 1.0x / 悬停与拖拽 translate3d(0, -4px, 0) scale(1.065) 弹簧抬升）
  checkBalancedCssBraces(liquidCss, 'liquid-glass.css');
  assert.ok(liquidCss.split('\n').length <= 9000, 'liquid-glass.css 必须保持在 9,000 行上限以内');
  assert.match(
    liquidCss,
    /#lgBottomDockHost\s+\.lg-bottom-dock\.v2-main-tabs:is\(:hover,\s*\.is-dragging,\s*\.is-pressing\)\s*\{[^}]*transform:\s*translate3d\(0,\s*-4px,\s*0\)\s*scale\(1\.065\);/s,
    '底部胶囊 Dock 悬停或按压拖拽时应做纯 GPU translate3d(0, -4px, 0) scale(1.065) 弹簧抬升'
  );
});

test('47. v3.5.0-beta.63/79: Bottom floating capsule dock uses unified Apple Liquid Glass optics & 2-state hover spring', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');

  assert.ok(
    !lgCss.includes('#lgBottomDockHost::before'),
    '#lgBottomDockHost::before milky bottom fog curtain must be removed so scrolling content refracts directly through the glass dock'
  );
  const dockStart = lgCss.indexOf('html:not([data-theme-variant^="google-"]) .lg-bottom-dock.v2-main-tabs {');
  assert.ok(dockStart !== -1, '.lg-bottom-dock.v2-main-tabs rule must exist');
  const dockSlice = lgCss.slice(dockStart);
  assert.ok(
    !dockSlice.includes('rgba(250, 252, 255, 0.76)') && !dockSlice.includes('rgba(16, 23, 42, 0.76)') && !dockSlice.includes('rgba(252, 254, 255, 0.58)'),
    '.lg-bottom-dock must not use opaque 0.76 / 0.58 frosted plastic fills'
  );
  assert.ok(
    dockSlice.includes('var(--lg-bottom-dock-bg,') && dockSlice.includes('backdrop-filter: blur(var(--lg-dock-blur, 6px))'),
    '.lg-bottom-dock must sync with liquid-clear --lg-bottom-dock-bg and reactive --lg-dock-blur backdrop-filter'
  );
  assert.ok(
    dockSlice.includes('.lg-bottom-dock.v2-main-tabs:not([data-lg-hscroll-mask]))::before') &&
    dockSlice.includes('.lg-bottom-dock.v2-main-tabs:not([data-lg-hscroll-mask]))::after') &&
    dockSlice.includes('var(--lg-disp-gain, 1)'),
    '.lg-bottom-dock must carry 135deg Fresnel specular rim, prism ring, and cyan/magenta dispersion shadows'
  );
  assert.ok(
    dockSlice.includes('.lg-bottom-dock .lg-droplet-item.lg-di-seg') &&
    dockSlice.includes('.lg-bottom-dock:not(.is-pressing):not(.is-dragging):not(.is-droplet-live) .lg-seg-thumb::before'),
    '.lg-bottom-dock must align cloned droplet lens typography and translucent resting water-bead thumb'
  );
});

test('48. v3.5.0-beta.65/79: Topbar (.topbar), Left sidebar (.sidebar) & Bottom dock (.lg-bottom-dock) share unified glass bar ladder & zero scrolling ghost trails', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const lgJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');

  assert.ok(
    lgCss.includes('--lg-dock-bg: rgba(255, 255, 255, var(--lg-surface-alpha, 0.64))') &&
    lgCss.includes('--lg-bottom-dock-bg: linear-gradient(180deg, rgba(255, 255, 255, var(--lg-surface-alpha-hi, 0.68))') &&
    lgCss.includes(':is(.sidebar, .topbar) {'),
    'Sidebar, topbar and bottom dock must share the unified --lg-surface-alpha / --lg-dock-bg / --lg-bottom-dock-bg ladder'
  );
  assert.ok(
    lgCss.includes(':is(.sidebar, .topbar, .lg-bottom-dock.v2-main-tabs:not([data-lg-hscroll-mask]))::before') &&
    lgCss.includes(':is(.sidebar, .topbar, .lg-bottom-dock.v2-main-tabs:not([data-lg-hscroll-mask]))::after'),
    'All 3 floating bars must share unified 135deg Fresnel rim and 136deg dispersion bevel without double inner rings'
  );
  assert.ok(
    lgJs.includes("document.querySelectorAll('.lg-fixed-lens')") &&
    lgJs.includes('opts.refract * (item.refractGain || 1.0)'),
    'WebGL progLens pass must restrict canvas lens drawing to fixed panels for zero scrolling ghost trails'
  );
});

test('49. v3.5.0-beta.67/79: Left sidebar (.sidebar) & Topbar (.topbar) share unified clip-path lens layers across Regular & custom wallpapers', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');

  assert.ok(
    lgCss.includes(') :is(.sidebar, .topbar) {') &&
    lgCss.includes('--lg-dock-bg: rgba(255, 255, 255, var(--lg-surface-alpha, 0.64));') &&
    lgCss.includes('.topbar > .lg-topbar-lens') &&
    lgCss.includes('.sidebar > .lg-sidebar-lens'),
    'Left .sidebar and .topbar must share --lg-dock-bg and dedicated clipped .lg-sidebar-lens / .lg-topbar-lens backdrop layers'
  );
  assert.ok(
    !/:is\(\.card,\s*\.sidebar,\s*\.topbar,\s*\.overview-summary\s*>\s*\.metric\)::after\s*\{/.test(lgCss),
    '.sidebar and .card must not reintroduce hard content-box picture-frame cuts'
  );
});

test('50. v3.5.0-beta.68: Four Apple Tahoe true-translucency breakthroughs — 22% de-fogged cards with negative-space recessed wells, zero-overflow #lg-capsule-snell SVG DOM scrolling refraction, High-Chroma Tahoe Silk Aurora & Custom Wallpaper WebGL 7-wavelength BK7 refraction (0 idle rAF)', () => {
  const html = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const lgJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');

  // 0) CSS line budget <= 9000 & balanced braces
  const cssLineCount = lgCss.split('\n').length;
  assert.ok(cssLineCount <= 9000, `liquid-glass.css must stay <= 9000 lines, got ${cssLineCount}`);

  // 1) Pillar 1: Eliminated milky contrast(0.92) haze; Clear/Crystal showcase presets preserve translucent cards + negative-space cool recessed sub-wells (0.028/0.020)
  assert.ok(
    lgCss.includes('--card: rgba(255, 255, 255, var(--lg-surface-alpha, 0.64));') &&
    lgCss.includes('var(--lg-surface-nested-alpha, 0.36)') &&
    !lgCss.includes('contrast(0.92)'),
    'Showcase presets must drop contrast(0.92) haze and keep unified translucent cards + nested wells'
  );

  // 2) Pillar 2: Zero-drift, zero-corner-overflow #lg-capsule-snell SVG filter with feComponentTransfer (-0.0019608) & clip-path: inset(0 round 999px)
  assert.ok(
    html.includes('id="lg-capsule-snell"') &&
    html.includes('id="lgDispImgSnellDock"') &&
    html.includes('intercept="-0.0019608"') &&
    html.includes('class="lg-topbar-lens"'),
    'console.html must declare #lg-capsule-snell with 8-bit 128/255 zero-bias feComponentTransfer (-0.0019608) and .lg-topbar-lens'
  );
  assert.ok(
    lgCss.includes('.topbar > .lg-topbar-lens') &&
    lgCss.includes('clip-path: inset(0 round 999px);') &&
    lgCss.includes('var(--lg-dock-filter,') &&
    lgJs.includes('var dockSnellChain = dockBaseChain;'),
    'Topbar lens and bottom capsule dock must use pure GPU Dual-Kawase --lg-dock-filter + ::after curved meniscus ring (never SVG url(#lg-capsule-snell) which outputs black on Skia partial repaints)'
  );

  // 3) Pillar 3: High-Chroma Tahoe Silk Ribbons in FS_AURORA (cerulean, periwinkle, apricot-rose, mint-aqua)
  assert.ok(
    lgJs.includes('float silkWave = smoothstep(') &&
    lgJs.includes('float aquaFold = smoothstep(') &&
    lgJs.includes('vec3(0.455, 0.735, 0.995)') &&
    lgJs.includes('vec3(0.992, 0.665, 0.805)'),
    'FS_AURORA must render multi-band High-Chroma Tahoe Silk color waves'
  );

  // 4) Pillar 4: Custom wallpaper (#customBgImg) uploaded into WebGL wpTex -> FS_WALLPAPER -> bgFbo -> 7-wavelength BK7 progLens while keeping idle rAF = 0
  assert.ok(
    lgJs.includes('var FS_WALLPAPER = [') &&
    lgJs.includes('function syncCustomWallpaperTexture()') &&
    lgJs.includes("rootEl.dataset.lgWebglWp = '1'") &&
    lgCss.includes('html[data-has-custom-bg="1"]:not([data-lg-webgl-wp="1"]) #lgWebglCanvas') &&
    lgCss.includes('html[data-has-custom-bg="1"][data-lg-webgl-wp="1"] #lgWebglCanvas { background: transparent !important; }'),
    'Custom wallpaper must feed #customBgImg into WebGL 7-wavelength BK7 Snell lens with transparent canvas backdrop and 0 idle rAF'
  );
});

test('51. v3.5.0-beta.70: Pure macOS Tahoe Two-Layer Architecture (Option A) — 3 floating navigation docks keep true Liquid Glass + #lg-capsule-snell DOM bending while Regular content cards & inner groups adopt calm solid Apple porcelain/obsidian content material (Clear/Crystal presets preserve translucent showcase)', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

  assert.ok(compareVersions(pkg.version, '3.5.0-beta.70') >= 0, 'package.json version must be >= 3.5.0-beta.70');

  // 1) Floating navigation layer (.sidebar, .topbar, .lg-bottom-dock) keeps unified --lg-surface-alpha Liquid Glass + dedicated clipped lens layers
  assert.ok(
    lgCss.includes('--lg-dock-bg: rgba(255, 255, 255, var(--lg-surface-alpha, 0.64));') &&
    lgCss.includes('--lg-dock-bg: rgba(13, 19, 36, var(--lg-surface-alpha, 0.64));') &&
    lgCss.includes('.topbar > .lg-topbar-lens') &&
    lgCss.includes('.sidebar > .lg-sidebar-lens'),
    'Left sidebar, topbar & bottom capsule dock must preserve unified readable Liquid Glass and clipped lens layers'
  );

  // 2) Evolved in unified SSoT: Light & Dark content cards both drive alpha from --lg-surface-alpha (synced by top-right slider & presets)
  assert.ok(
    lgCss.includes('--card: rgba(255, 255, 255, var(--lg-surface-alpha, 0.64));') &&
    lgCss.includes('--card: rgba(13, 19, 36, var(--lg-surface-alpha, 0.64));'),
    'Content cards must drive backing alpha from unified --lg-surface-alpha tokens'
  );

  // 3) Inner grouped rows/sub-cards & form controls adopt unified nested translucent wells
  assert.ok(
    lgCss.includes('background: rgba(255, 255, 255, var(--lg-surface-nested-alpha, 0.36)) !important;') &&
    lgCss.includes('background: rgba(255, 255, 255, 0.64) !important;') &&
    lgCss.includes('background: rgba(6, 10, 24, 0.46) !important;') &&
    /\.topbar-search input\s*\{\s*background:\s*rgba\(255,\s*255,\s*255,\s*0\.36\)\s*!important;/.test(lgCss),
    'Regular card inner groups and inputs must use layered translucent frosted surfaces while keeping .topbar-search input translucent'
  );

  // 4) All 4 presets (including Regular) apply pure-GPU var(--lg-card-filter) backdrop-filter on cards
  assert.match(
    lgCss,
    /html:not\(\[data-theme="dark"\]\):not\(\[data-theme-variant\^="google-"\]\):not\(\[data-reduced-transparency="1"\]\):not\(\.lg-reduced-transparency\)\s*:is\(\s*\.card,\s*section\.card,\s*\.overview-summary > \.metric\s*\)\s*\{\s*backdrop-filter:\s*var\(--lg-card-filter,/,
    'All 4 presets including Regular must apply pure-GPU var(--lg-card-filter) backdrop-filter on cards'
  );
});

test('52. v3.5.0-beta.72: Eliminate topbar click left-cap black cone (xChannelSelector="B" + zero-dx generateCapsuleSnellMapUrl), fortify light-mode readability & align 4 Lab presets monotonically weak-to-strong (regular -> clear -> prism -> crystal)', () => {
  const html = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const lgJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');

  // 1) Zero horizontal X displacement in #lg-capsule-snell eliminating dirty-rect black cone & vertical seam line on click
  const snellFilterBlock = html.match(/<filter id="lg-capsule-snell"[\s\S]*?<\/filter>/)?.[0] || '';
  assert.ok(snellFilterBlock.includes('<feFuncB type="linear" slope="1" intercept="-0.0019608"/>'), '#lg-capsule-snell must zero-bias neutral channel B');
  assert.equal((snellFilterBlock.match(/xChannelSelector="B"/g) || []).length, 3, 'All 3 RGB displacement nodes in #lg-capsule-snell must lock xChannelSelector="B" for zero horizontal out-of-tile sampling');
  assert.equal(snellFilterBlock.includes('xChannelSelector="R"'), false, '#lg-capsule-snell must never displace X via R channel');
  assert.ok(lgJs.includes('function generateCapsuleSnellMapUrl(') && lgJs.includes('rawDx[idx] = 0;'), 'generateCapsuleSnellMapUrl must keep rawDx === 0 with smooth end-cap taper');

  // 2) Light-mode readability fortification: darkened #1e293b muted ink, high-contrast breadcrumb/nav-item rules, 30%/36% dock cushion & 96%/93% porcelain cards + non-card solid panels
  assert.ok(
    lgCss.includes('--muted: #1e293b;') &&
    lgCss.includes('.breadcrumb { color: rgba(15, 23, 42, 0.80); font-weight: 530; }') &&
    lgCss.includes('.sidebar .nav-item:not(.active) { color: #0f172a; font-weight: 520; }') &&
    lgCss.includes(':is(.mem-shell .mem-split, #section-live .live-turn, .tool-log-table, .slang-scroll, .lg-inset-box)'),
    'Light mode must fortify floating breadcrumb/sidebar typography and non-card panels (#section-live, .mem-split, .slang-scroll)'
  );

  // 3) Strict weak-to-strong monotonic 3-preset progression (1. regular -> 2. clear -> 3. prism) + data-optics-base stability + legacy crystal fallback to prism
  const orderMatch = [...html.matchAll(/class="lg-tuner-preset[^"]*"\s+data-optics-preset="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(orderMatch, ['regular', 'clear', 'prism', 'custom']);

  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    for (const id of [
      'lgDispImgThumb', 'lgDispImg', 'lgDispImgBar', 'lgDispImgCard', 'lgDispImgSnellDock',
      'lgDispThumbR', 'lgDispThumbG', 'lgDispThumbB',
      'lgDispNodeR', 'lgDispNode', 'lgDispNodeB',
      'lgDispBarR', 'lgDispBarG', 'lgDispBarB',
      'lgDispCardR', 'lgDispCardG', 'lgDispCardB',
      'lgDispSnellDockR', 'lgDispSnellDockG', 'lgDispSnellDockB',
    ]) {
      body.appendChild(attach(makeElement('div', { id })));
    }
  });

  const orderedKeys = ['regular', 'clear', 'prism'];
  const presets = h.window.__lgOptics.presets;
  for (let i = 1; i < orderedKeys.length; i += 1) {
    const prev = presets[orderedKeys[i - 1]];
    const curr = presets[orderedKeys[i]];
    for (const dim of ['refract', 'disp', 'rim', 'curvature', 'vibrancy', 'svgScale']) {
      assert.ok(curr[dim] > prev[dim], `Expected ${orderedKeys[i]}.${dim} (${curr[dim]}) > ${orderedKeys[i - 1]}.${dim} (${prev[dim]})`);
    }
    assert.ok(curr.frost < prev.frost, `Expected ${orderedKeys[i]}.frost (${curr.frost}) < ${orderedKeys[i - 1]}.frost (${prev.frost})`);
  }

  const expectedCardBlurs = { regular: '8px', clear: '5px', prism: '3px' };
  const expectedDockBlurs = { regular: '6px', clear: '3.8px', prism: '2.3px' };
  for (const k of orderedKeys) {
    h.window.__lgOptics.applyPreset(k, { skipRemote: true });
    assert.equal(h.docEl.dataset.opticsPreset, k);
    assert.equal(h.docEl.dataset.opticsBase, k);
    assert.ok(h.docEl.style.getPropertyValue('--lg-card-filter').startsWith(`blur(${expectedCardBlurs[k]})`));
    assert.ok(h.docEl.style.getPropertyValue('--lg-dock-filter').includes(`blur(${expectedDockBlurs[k]})`));
  }

  // Legacy crystal preset gracefully falls back to prism
  h.window.__lgOptics.applyPreset('crystal', { skipRemote: true });
  assert.equal(h.docEl.dataset.opticsPreset, 'prism');
  assert.equal(h.docEl.dataset.opticsBase, 'prism');

  // Nudging a slider from prism keeps data-optics-base="prism" and blur(3px) without snapping back to solid regular
  h.window.__lgOptics.applyPreset('prism', { skipRemote: true });
  h.window.__lgOptics.apply({ ...presets.prism, rim: 0.72 }, { skipRemote: true });
  assert.equal(h.docEl.dataset.opticsPreset, 'custom');
  assert.equal(h.docEl.dataset.opticsBase, 'prism');
  assert.ok(h.docEl.style.getPropertyValue('--lg-card-filter').startsWith('blur(3px)'));
});

test('53. v3.5.0-beta.73: Never mount SVG url(#...) inside topbar/bottom-dock backdrop-filter (prevents Chromium Skia <feImage> black backdrop / muddy charcoal-gray topbar on input focus & click)', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const lgJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');

  assert.equal(lgJs.includes("'url(#lg-capsule-snell)'"), false, 'liquid-glass.js must never prepend url(#lg-capsule-snell) to dock backdrop-filter');
  assert.equal(lgCss.includes('var(--lg-snell-dock-filter'), false, 'liquid-glass.css must use pure GPU --lg-dock-filter on .lg-topbar-lens and .lg-bottom-dock');

  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    for (const id of [
      'lgDispImgThumb', 'lgDispImg', 'lgDispImgBar', 'lgDispImgCard', 'lgDispImgSnellDock',
      'lgDispThumbR', 'lgDispThumbG', 'lgDispThumbB',
      'lgDispNodeR', 'lgDispNode', 'lgDispNodeB',
      'lgDispBarR', 'lgDispBarG', 'lgDispBarB',
      'lgDispCardR', 'lgDispCardG', 'lgDispCardB',
      'lgDispSnellDockR', 'lgDispSnellDockG', 'lgDispSnellDockB',
    ]) {
      body.appendChild(attach(makeElement('div', { id })));
    }
  });

  for (const k of ['regular', 'clear', 'prism', 'crystal']) {
    h.window.__lgOptics.applyPreset(k, { skipRemote: true });
    const dockFilter = h.docEl.style.getPropertyValue('--lg-dock-filter');
    const snellDockFilter = h.docEl.style.getPropertyValue('--lg-snell-dock-filter');
    assert.equal(dockFilter.includes('url('), false, `${k} --lg-dock-filter must be 100% pure GPU Kawase without SVG url(): ${dockFilter}`);
    assert.equal(snellDockFilter.includes('url('), false, `${k} --lg-snell-dock-filter must be 100% pure GPU Kawase without SVG url(): ${snellDockFilter}`);
  }
});

test('54. v3.5.0-beta.76: Option B High-Backing Thick-Porcelain Micro-Translucent Cards (68%/72% Light & 72%/75% Dark pure-GPU frosted glass + restored Fresnel rim + strict 4-preset weak-to-strong card opacity ladder)', () => {
  const html = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');

  // 1) Zero dead-opaque Option A leftovers (#f3f5fa / #f5f7fb / #0d1322 card overrides or suppressed ::before Fresnel flare)
  assert.equal(lgCss.includes('background: #f3f5fa !important;'), false, 'Option B must eliminate flat #f3f5fa inner boxes');
  assert.equal(lgCss.includes('background: #f5f7fb !important;'), false, 'Option B must eliminate flat #f5f7fb non-card panels');
  assert.equal(lgCss.includes('background: #0d1322 !important;'), false, 'Option B must eliminate flat #0d1322 dark card inputs');
  assert.equal(lgCss.includes(':is(.card, section.card, .overview-summary > .metric)::before { opacity: 0 !important; }'), false, 'Option B must restore ::before Fresnel rim flare on Regular cards');

  // 2) Strict weak-to-strong monotonic preset card backing opacity ladder (driven via OPTICS_PRESETS.cardOpacity: 64 -> 38 -> 22 -> unified --lg-surface-alpha)
  const lgJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');
  assert.ok(
    lgCss.includes('--card: rgba(255, 255, 255, var(--lg-surface-alpha, 0.64));') &&
    lgCss.includes('--card: rgba(13, 19, 36, var(--lg-surface-alpha, 0.64));') &&
    lgJs.includes('cardOpacity: 64') &&
    lgJs.includes('cardOpacity: 38') &&
    lgJs.includes('cardOpacity: 22'),
    'Light/Dark cards must step backing opacity monotonically via unified --lg-surface-alpha & OPTICS_PRESETS.cardOpacity (64 -> 38 -> 22)'
  );

  // 3) Specular frosted-porcelain lateral dispersion rim on Regular cards + unified Control Center 3-tier tooltips
  assert.ok(
    lgCss.includes('border-color: rgba(255, 255, 255, 0.62) !important;') &&
    lgCss.includes('inset 0 1.2px 0.8px rgba(255, 255, 255, 0.94)') &&
    html.includes('1 档：68% 温润微透厚瓷卡 + 清透三坞') &&
    html.includes('2 档：40% 柔透半玻卡片 + 均衡折射'),
    'Option B Regular cards must carry specular frosted-porcelain lateral dispersion rim and updated Control Center 3-tier tooltips'
  );
});

test('55. v3.5.0-beta.80: Extension Market 2-column App Store grid, Capsule setupGuide page, Sidebar Drawer/Collapse & Spring Drag CSS contracts', () => {
  const compCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/components.css'), 'utf8');
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const googleCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/google-dark.css'), 'utf8');

  checkBalancedCssBraces(compCss, 'components.css');
  checkBalancedCssBraces(lgCss, 'liquid-glass.css');
  checkBalancedCssBraces(googleCss, 'google-dark.css');
  assert.ok(lgCss.split(/\r?\n/).length <= 9000, 'liquid-glass.css must stay <= 9000 lines');

  // 1) 2-column responsive App Store grid, capability chips (zero #34c759 / #30d158), capsule page & setupGuide
  assert.match(compCss, /\.market-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.ok(compCss.includes('.market-card') && compCss.includes('.market-cap-chip.is-safe') && compCss.includes('.ext-capsule-page') && compCss.includes('.ext-guide-card'));
  assert.ok(compCss.includes('.sidebar-drawer-bar') && compCss.includes('.nav-module-expand-btn') && compCss.includes('.nav-hidden-plugins') && compCss.includes('.nav-drag-handle'));
  for (const [name, css] of [['components.css', compCss], ['liquid-glass.css', lgCss], ['google-dark.css', googleCss]]) {
    assert.doesNotMatch(css, /#(?:34c759|30d158)\b/i, `${name} must not use forbidden neon green hexes`);
    assert.doesNotMatch(css, /font-size\s*:\s*(?:[0-9]|10)(?:\.[0-9]+)?px/, `${name} must not use font-size < 11px`);
  }

  // 2) Spring drag-reorder exclusions prevent transform: none !important from overriding inline physics spring transforms
  assert.ok(
    lgCss.includes('.nav-item:not(.is-dragging):not(.is-drag-settling):not(.is-drag-shifting)') &&
    googleCss.includes('.nav-item:not(.is-dragging):not(.is-drag-settling):not(.is-drag-shifting)'),
    'Both liquid-glass.css and google-dark.css must exclude active drag/settle/shift classes from transform: none !important'
  );
  assert.match(lgCss, /:is\(\.card,\s*section\.card\)\s*:is\(\.market-card,[\s\S]*?backdrop-filter:\s*none\s*!important/, 'No nested Glass-on-Glass backdrop-filter inside market/capsule cards');
});

test('56. v3.5.0-beta.80: Apple Liquid Glass (the-best-liquid-glass), WWDC Fluid Motion (apple-design + gestures) & Tahoe HIG 7-point Extension Market upgrade', async () => {
  const consoleHtml = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const compCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/components.css'), 'utf8');
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const googleCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/google-dark.css'), 'utf8');
  const routerJs = (fs.readFileSync(path.join(REPO_ROOT, 'public/views/router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(REPO_ROOT, 'public/views/overview-dashboard.js'), 'utf8'));
  const marketJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/market.js'), 'utf8');

  checkBalancedCssBraces(compCss, 'components.css');
  checkBalancedCssBraces(lgCss, 'liquid-glass.css');
  checkBalancedCssBraces(googleCss, 'google-dark.css');
  assert.ok(lgCss.split(/\r?\n/).length <= 9000, 'liquid-glass.css must stay <= 9000 lines');

  // 1) Item 1 (the-best-liquid-glass): 4-preset negative-space sub-wells + 0.5px refractive contact-gray ring + concentric inner curvature
  assert.match(compCss, /\.market-card\s*\{[\s\S]*?border-radius:\s*var\(--lg-r-card-inner,\s*14px\)/, '.market-card must align concentric radius to --lg-r-card-inner');
  assert.match(compCss, /\.market-dev-card\s*\{[\s\S]*?border-radius:\s*var\(--lg-r-card-inner,\s*14px\)/, '.market-dev-card must align concentric radius to --lg-r-card-inner');
  assert.match(compCss, /\.ext-subpanel,[\s\S]*?\.ext-guide-card\s*\{[\s\S]*?border-radius:\s*var\(--lg-r-card-inner,\s*14px\)/, '.ext-subpanel & .ext-guide-card must align concentric radius to --lg-r-card-inner');
  assert.match(compCss, /\.market-card-icon\s*\{[\s\S]*?border-radius:\s*var\(--apple-r-inset,\s*10px\)/, '.market-card-icon must align to --apple-r-inset');
  assert.match(compCss, /\.ext-guide-notice\s*\{[\s\S]*?border-radius:\s*var\(--apple-r-inset,\s*10px\)/, '.ext-guide-notice must align to --apple-r-inset');
  assert.equal((lgCss.match(/\.market-card,\s*\.market-dev-card,\s*\.ext-subpanel,\s*\.ext-guide-card/g) || []).length >= 3, true, 'Light/Dark unified nested-alpha rules and anti-glass-on-glass guard must include .market-card, .market-dev-card, .ext-subpanel, .ext-guide-card');

  // 2) Item 2, 4 & 5 static contracts: #marketMainTabs monochrome SF icons, LG_BOTTOM_DOCK_SPECS, cascade selectors, Read-Before-Write & reduced-motion
  const mktTabsHtml = consoleHtml.slice(
    consoleHtml.indexOf('id="marketMainTabs"'),
    consoleHtml.indexOf('id="marketProgressWrap"'),
  );
  assert.equal((mktTabsHtml.match(/class="lg-sf-ico"/g) || []).length, 3, '#marketMainTabs must equip all 3 tabs with monochrome .lg-sf-ico icons');
  assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(mktTabsHtml), false, '#marketMainTabs must contain zero colored bitmap emojis');
  assert.match(routerJs, /\{\s*id:\s*'marketMainTabs',\s*page:\s*'market'\s*\}/, 'router.js LG_BOTTOM_DOCK_SPECS must portal #marketMainTabs on market page');
  for (const sel of ['.market-toolbar', '.market-card', '.market-dev-card', '.ext-subpanel', '.ext-guide-card']) {
    assert.ok(routerJs.includes(`'${sel}'`), `collectPageInnerCascadeItems must include ${sel}`);
  }
  assert.match(routerJs, /id\s*===\s*'marketMainTabs'[\s\S]*?#marketBody \[data-market-panel\]/, 'resolveActivePanelsForSubTabTrack must wire #marketMainTabs to [data-market-panel]');
  const setMktTabFn = (marketJs.match(/function\s+setMarketTab\s*\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(setMktTabFn.length > 0, 'market.js must define setMarketTab');
  const syncIdx = setMktTabFn.indexOf('__lgSeg?.sync');
  const transIdx = setMktTabFn.indexOf('transitionSubTabPanels(');
  assert.ok(syncIdx > -1 && transIdx > syncIdx, 'setMarketTab must follow Read-Before-Write (sync droplet thumb before transitionSubTabPanels)');
  assert.match(compCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.market-card\s*\{\s*transition:\s*none\s*!important;/, 'components.css must guard .market-card under prefers-reduced-motion: reduce');

  // 3) Runtime verification in DOM/Physics sandbox across Items 2, 3, 4, 5, 6 & 7
  let workspaceEl; let mainEl; let dockHostEl; let marketSecEl; let mktTrackEl; let mktTabBtns = []; let mktBodyEl; let capsulePageEl;
  let mockMarketPayload = {
    ok: true,
    updatesCount: 1,
    sourceInfo: { sourceMode: 'auto', origin: 'github', fallbackUsed: false, registryUrl: '' },
    modulesMeta: [
      { id: 'daily', label: '日常工作台' },
      { id: 'behavior', label: '聊天行为' },
      { id: 'channels', label: '接入与频道' },
      { id: 'ops', label: '管理与运维' },
    ],
    byModuleCounts: { daily: { total: 2, installed: 1 }, behavior: { total: 1, installed: 0 } },
    revoked: [],
    list: [
      {
        id: 'fluidsynth-composer',
        name: 'AI 编曲工坊',
        capsuleLabel: 'AI 编曲工坊',
        version: '1.2.0',
        installed: '1.0.0',
        installedEnabled: true,
        update: true,
        module: 'daily',
        moduleLabel: '日常工作台',
        description: '离线 MIDI 合成器与编曲渲染',
        capabilityDetails: [{ id: 'process', label: '子进程', risk: 'medium', description: '运行 FluidSynth' }],
        tags: ['midi', 'music'],
      },
      {
        id: 'persona-fortune',
        name: '今日喵签',
        capsuleLabel: '今日喵签',
        version: '1.0.0',
        installed: '',
        installedEnabled: false,
        update: false,
        module: 'daily',
        moduleLabel: '日常工作台',
        description: '每日运势抽签插件',
        capabilityDetails: [],
        tags: ['fortune'],
      },
      {
        id: 'meme-radar',
        name: '接梗雷达',
        capsuleLabel: '接梗雷达',
        version: '1.0.0',
        installed: '1.0.0',
        installedEnabled: false,
        update: false,
        module: 'behavior',
        moduleLabel: '聊天行为',
        description: '群聊热梗捕捉',
        capabilityDetails: [],
        tags: ['meme'],
      },
    ],
    localExtensions: [
      {
        id: 'local-helper',
        name: '本地小助手',
        version: '1.0.0',
        enabled: true,
        source: 'local',
        module: 'ops',
        moduleLabel: '管理与运维',
        description: '手写测试扩展',
      },
    ],
    extensions: [
      {
        id: 'fluidsynth-composer',
        name: 'AI 编曲工坊',
        capsuleLabel: 'AI 编曲工坊',
        version: '1.0.0',
        enabled: true,
        source: 'market',
        module: 'daily',
        moduleLabel: '日常工作台',
        hasSetupGuide: true,
        settings: [
          { key: 'autoRender', label: '自动渲染音频', type: 'boolean', description: '生成 MIDI 后自动转 WAV' },
          { key: 'sampleRate', label: '采样率', type: 'select', options: [{ value: '44100', label: '44.1 kHz' }, { value: '48000', label: '48 kHz' }] },
          { key: 'gain', label: '增益', type: 'number', min: 0, max: 2, step: 0.1 },
          { key: 'notes', label: '编曲备注', type: 'textarea' },
        ],
        config: { autoRender: true, sampleRate: '48000', gain: 1.0, notes: '' },
      },
    ],
  };

  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    document.createComment = () => attach(makeElement('comment'));
    for (const id of [
      'lgDispImgThumb', 'lgDispImg', 'lgDispImgBar', 'lgDispImgCard', 'lgDispImgSnellDock',
      'lgDispThumbR', 'lgDispThumbG', 'lgDispThumbB',
      'lgDispNodeR', 'lgDispNode', 'lgDispNodeB',
      'lgDispBarR', 'lgDispBarG', 'lgDispBarB',
      'lgDispCardR', 'lgDispCardG', 'lgDispCardB',
      'lgDispSnellDockR', 'lgDispSnellDockG', 'lgDispSnellDockB',
    ]) {
      body.appendChild(attach(makeElement('div', { id })));
    }

    workspaceEl = attach(makeElement('div', { classes: ['workspace'], width: 1040, height: 760 }));
    mainEl = attach(makeElement('main', { width: 1040, height: 700 }));
    dockHostEl = attach(makeElement('div', { id: 'lgBottomDockHost', classes: ['lg-bottom-dock-host'], hidden: true, width: 420, height: 44 }));

    marketSecEl = attach(makeElement('section', { id: 'section-market', classes: ['card', 'market-page'], dataset: { page: 'market' }, attrs: { 'data-page': 'market' }, hidden: true, width: 960, height: 640 }));
    mktTrackEl = attach(makeElement('div', {
      id: 'marketMainTabs',
      classes: ['v2-main-tabs', 'market-main-tabs'],
      width: 336,
      height: 40,
      rect: { left: 40, top: 60, width: 336, height: 40 },
    }));
    mktTabBtns = [
      { key: 'browse', label: '精选插件' },
      { key: 'installed', label: '已安装' },
      { key: 'source', label: '源与开发' },
    ].map((sp, idx) => {
      const btn = attach(makeElement('button', {
        classes: idx === 0 ? ['v2-main-tab', 'is-active'] : ['v2-main-tab'],
        dataset: { marketTab: sp.key },
        attrs: { 'data-market-tab': sp.key, role: 'tab', 'aria-selected': idx === 0 ? 'true' : 'false' },
        offsetLeft: 4 + idx * 110,
        offsetTop: 4,
        width: 106,
        height: 32,
        rect: { left: 44 + idx * 110, top: 64, width: 106, height: 32 },
      }));
      const ico = attach(makeElement('svg', { classes: ['lg-sf-ico'] }));
      const txt = attach(makeElement('span'));
      txt.textContent = sp.label;
      btn.append(ico, txt);
      mktTrackEl.appendChild(btn);
      return btn;
    });

    mktBodyEl = attach(makeElement('div', { id: 'marketBody', classes: ['market-page-body'], width: 920, height: 520 }));
    marketSecEl.append(mktTrackEl, mktBodyEl);

    capsulePageEl = attach(makeElement('section', { id: 'extCapsulePage', classes: ['card', 'ext-capsule-page'], hidden: true, width: 960, height: 600 }));
    mainEl.append(marketSecEl, capsulePageEl);
    workspaceEl.append(mainEl, dockHostEl);
    body.appendChild(workspaceEl);
  });

  const origFetch = h.window.fetch;
  h.window.fetch = async (targetUrl, init = {}) => {
    const u = String(targetUrl);
    if (u.includes('api/extensions/market/list')) {
      return { ok: true, status: 200, json: async () => mockMarketPayload, text: async () => JSON.stringify(mockMarketPayload) };
    }
    return origFetch(targetUrl, init);
  };

  // A) Item 2 & 5: #marketMainTabs mounts Liquid Droplet Segmented thumb, portals to #lgBottomDockHost on market page, and supports flick Momentum Projection
  assert.ok(mktTrackEl.__lgSeg, '#marketMainTabs must mount __lgSeg Liquid Droplet controller');
  assert.equal(mktTrackEl.children[0].classList.contains('lg-seg-thumb'), true, '#marketMainTabs first child must be .lg-seg-thumb');

  await new Promise((r) => setImmediate(r));
  h.advanceTime(600);
  await new Promise((r) => setImmediate(r));
  h.window.setConsolePage('market');
  marketSecEl.hidden = false;
  await h.window.refreshExtensionMarket({ force: true });
  assert.equal(mktTrackEl.parentElement?.id, 'lgBottomDockHost', 'Liquid Glass mode must portal #marketMainTabs into #lgBottomDockHost');
  assert.equal(mktTrackEl.classList.contains('lg-bottom-dock'), true);
  assert.equal(h.docEl.dataset.lgHasBottomDock, '1');

  // Streamlined google-dark theme restores #marketMainTabs inside #section-market
  h.docEl.dataset.themeVariant = 'google-dark';
  h.window.syncLiquidBottomDock('market');
  assert.equal(mktTrackEl.parentElement?.id, 'section-market', 'Streamlined google-dark theme must restore #marketMainTabs back into #section-market');
  assert.equal(mktTrackEl.classList.contains('lg-bottom-dock'), false);
  delete h.docEl.dataset.themeVariant;
  h.window.syncLiquidBottomDock('market');
  assert.equal(mktTrackEl.parentElement?.id, 'lgBottomDockHost');

  // Flick Momentum Projection on #marketMainTabs (short fast flick inside tab 0 projects forward into tab 1 'installed')
  let transitionCalls = 0;
  const origTransition = h.window.transitionSubTabPanels;
  h.window.transitionSubTabPanels = (opts) => {
    transitionCalls += 1;
    return origTransition(opts);
  };
  mktTrackEl.dispatch('pointerdown', { button: 0, clientX: 60, clientY: 76, target: mktTabBtns[0] });
  h.advanceTime(16);
  h.window.dispatch('pointermove', { clientX: 84, clientY: 76 });
  h.advanceTime(16);
  h.window.dispatch('pointermove', { clientX: 112, clientY: 76 });
  h.advanceTime(8);
  h.window.dispatch('pointerup', { clientX: 112, clientY: 76 });
  assert.equal(mktTabBtns[1].classList.contains('is-active'), true, 'Fast short flick on #marketMainTabs must project momentum into "installed" tab');
  assert.equal(transitionCalls >= 1, true, 'Switching market tabs must invoke spatial transitionSubTabPanels');
  const sc = mktBodyEl.__mktScaffold;
  assert.ok(sc, '#marketBody must maintain persistent 3-panel __mktScaffold');
  assert.equal(sc.panelBrowse.hidden, true);
  assert.equal(sc.panelInstalled.hidden, false);
  h.stepFrames(80, 16);
  h.window.transitionSubTabPanels = origTransition;

  // Switch back to browse tab
  h.window.setMarketTab('browse', { animate: true });
  assert.equal(sc.panelBrowse.hidden, false);
  assert.equal(sc.panelInstalled.hidden, true);

  // B) Item 3 & 7: Persistent #mktSearchInput + .lg-tag-seg + Chinese Pinyin IME composition protection + .apple-empty-state
  const searchInputRef = h.document.getElementById('mktSearchInput');
  const chipsRef = h.document.getElementById('mktModuleChips');
  assert.equal(searchInputRef === sc.searchInput, true, '#mktSearchInput must resolve to persistent scaffold input');
  assert.equal(chipsRef.classList.contains('sess-filter-tabs'), true, '#mktModuleChips must upgrade to .sess-filter-tabs liquid segmented track');
  assert.ok(chipsRef.__lgSeg, '#mktModuleChips must mount __lgSeg Liquid Droplet controller');
  assert.ok(sc.browseGridWrap.innerHTML.includes('persona-fortune') && sc.browseGridWrap.innerHTML.includes('fluidsynth-composer'));

  // Start Chinese IME composition: intermediate input events must NOT re-render or drop non-matching items prematurely
  searchInputRef.dispatch('compositionstart', {});
  searchInputRef.value = 'bianqu';
  searchInputRef.dispatch('input', { isComposing: true, target: searchInputRef });
  assert.equal(sc.browseGridWrap.innerHTML.includes('persona-fortune'), true, 'Active IME composition must not prematurely filter or mutate browse grid');

  // Commit IME composition -> filters browse grid while keeping the exact same <input> DOM node alive
  searchInputRef.value = '编曲';
  searchInputRef.dispatch('compositionend', { target: searchInputRef });
  assert.equal(h.document.getElementById('mktSearchInput') === searchInputRef, true, 'IME commit must preserve exact #mktSearchInput DOM node identity');
  assert.equal(sc.browseGridWrap.innerHTML.includes('fluidsynth-composer'), true);
  assert.equal(sc.browseGridWrap.innerHTML.includes('persona-fortune'), false);

  // Empty search result uses .apple-empty-state
  searchInputRef.value = 'non-existent-plugin-xyz';
  searchInputRef.dispatch('input', { isComposing: false, target: searchInputRef });
  assert.match(sc.browseGridWrap.innerHTML, /class="apple-empty-state/, 'Empty search match must render unified .apple-empty-state');
  searchInputRef.value = '';
  searchInputRef.dispatch('input', { isComposing: false, target: searchInputRef });

  // C) Item 6: Single rightmost .primary CTA across all card states & single-modal uninstall
  const allCardHtmls = [
    sc.browseGridWrap.innerHTML,
    sc.panelInstalled.innerHTML,
  ].join('\n');
  assert.equal(allCardHtmls.includes('data-mkt-remove='), false, 'Market cards must move low-frequency uninstall into #extCapsulePage');
  const footBlocks = [...allCardHtmls.matchAll(/<div class="market-card-foot">([\s\S]*?)<\/div>/g)].map((m) => m[1]);
  assert.ok(footBlocks.length >= 4, 'Should inspect at least 4 market/local card footers');
  for (const foot of footBlocks) {
    const btnTags = [...foot.matchAll(/<button\b[^>]*>/g)].map((m) => m[0]);
    const primaryCount = btnTags.filter((b) => /\bprimary\b/.test(b)).length;
    assert.ok(primaryCount <= 1, `Each .market-card-foot may contain at most 1 .primary CTA, got ${primaryCount}: ${foot}`);
    if (primaryCount === 1) {
      assert.match(btnTags.at(-1), /\bprimary\b/, `.primary CTA must always be placed rightmost in .market-card-foot: ${foot}`);
    }
  }

  let confirmCount = 0;
  h.window.uiConfirm = async () => {
    confirmCount += 1;
    return true;
  };
  await h.window.uninstallMarketExtension('fluidsynth-composer');
  assert.equal(confirmCount, 1, 'uninstallMarketExtension must trigger exactly 1 confirmation modal (never double modals)');
  const removeCallKeep = h.apiRecords.find((r) => r.path.includes('api/extensions/market/remove'));
  assert.deepEqual(removeCallKeep?.body, { id: 'fluidsynth-composer', purge: false });

  await h.window.uninstallMarketExtension('fluidsynth-composer', { purge: true });
  assert.equal(confirmCount, 2, 'Purge uninstall from capsule page must also complete in a single confirmation modal');
  const removeCallPurge = h.apiRecords.filter((r) => r.path.includes('api/extensions/market/remove')).at(-1);
  assert.deepEqual(removeCallPurge?.body, { id: 'fluidsynth-composer', purge: true });

  // D) Item 7: De-nested macOS Inset Grouped rows (.ext-field-list > .ext-field-row), single-primary capsule header & Aurora .aq-select upgrade
  const settingsHtml = h.window.buildExtensionSettingsHtml(mockMarketPayload.extensions[0]);
  assert.match(settingsHtml, /class="ext-field-list"/, 'Extension settings must render flat .ext-field-list container');
  assert.match(settingsHtml, /class="ext-field-row is-bool"/, 'Boolean setting must render flat .ext-field-row.is-bool');
  assert.match(settingsHtml, /class="ext-field-row is-stack"/, 'Textarea setting must render .ext-field-row.is-stack');
  assert.equal(settingsHtml.includes('ext-field-box') || settingsHtml.includes('ext-field-grid'), false, 'Extension settings must eliminate nested .ext-field-box / .ext-field-grid boxes');
  assert.equal(sc.panelSource.innerHTML.includes('lg-inset-box market-dev-card'), false, '.market-dev-card must not double-stack .lg-inset-box');

  h.window.renderExtensionCapsulePage('fluidsynth-composer');
  assert.ok(capsulePageEl.innerHTML.includes('data-ext-cap-purge="fluidsynth-composer"'), 'Market plugin capsule page must expose single-step purge config checkbox');
  const capHeadHtml = capsulePageEl.innerHTML.slice(0, capsulePageEl.innerHTML.indexOf('ext-capsule-sections'));
  const capHeadPrimaries = ([...capHeadHtml.matchAll(/<button\b[^>]*>/g)].map((m) => m[0])).filter((b) => /\bprimary\b/.test(b));
  assert.ok(capHeadPrimaries.length <= 1, 'Capsule page header must have at most 1 .primary button');

  // Verify dynamic <select> inside extension settings / source card upgrades cleanly to .aq-select via bindExtensionDetailControls
  const dynFormWrap = h.document.createElement('div');
  const dynRow = h.document.createElement('div');
  dynRow.className = 'ext-field-ctrl';
  const dynSelect = h.document.createElement('select');
  dynSelect.id = 'ext_cap_cfg_sampleRate';
  dynSelect.className = 'ext-field-input u-flex-1';
  const optA = h.document.createElement('option'); optA.value = '44100'; optA.textContent = '44.1 kHz';
  const optB = h.document.createElement('option'); optB.value = '48000'; optB.textContent = '48 kHz'; optB.selected = true;
  dynSelect.options = [optA, optB];
  dynSelect.selectedIndex = 1;
  dynSelect.value = '48000';
  dynSelect.append(optA, optB);
  dynRow.appendChild(dynSelect);
  dynFormWrap.appendChild(dynRow);
  h.body.appendChild(dynFormWrap);
  h.window.bindExtensionDetailControls(dynFormWrap);
  assert.equal(dynRow.children[0]?.classList?.contains('aq-select'), true, 'bindExtensionDetailControls must upgrade dynamic <select> into .aq-select');
  assert.equal(dynRow.children[0]?.classList?.contains('u-flex-1'), true, 'Upgraded .aq-select must inherit u-flex-1 layout class inside .ext-field-ctrl');
});

test('Test 57: 前端优化批次 A + B + C 全闭环（ext 路由 hashchange、⌘K 动态插件与商店索引、/api/ui-prefs 侧栏跨端同步、抽屉水滴滑块与横向空间切换、单色 SF 图标库、运维表去重与视口裁剪）', async () => {
  const compCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/components.css'), 'utf8');
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const updaterJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/updater-shared.js'), 'utf8');

  // 1) CSS & Static Deduplication Contracts (Batches B & C)
  assert.match(compCss, /@keyframes\s+navDrawerSlideIn[\s\S]*?translate3d\(var\(--drawer-slide-x,\s*14px\),\s*0,\s*0\)/, 'Batch B.1: 抽屉模块切换必须按左右空间方向 --drawer-slide-x 横向同频滑入');
  assert.match(compCss, /\.market-card\s*\{[\s\S]*?content-visibility:\s*auto;[\s\S]*?contain-intrinsic-size:\s*auto\s+196px;/, 'Batch C.2: .market-card 必须开启 content-visibility: auto 视口渲染裁剪');
  assert.match(compCss, /\.ref-img-card\s*\{[\s\S]*?content-visibility:\s*auto;[\s\S]*?contain-intrinsic-size:\s*auto\s+228px;/, 'Batch C.2: .ref-img-card 必须开启 content-visibility: auto 视口渲染裁剪');
  assert.match(lgCss, /\.sidebar-drawer-bar\.has-lg-thumb\s+\.lg-seg-thumb/, 'Batch B.1: liquid-glass.css 必须适配 #sidebarDrawerBar 水滴滑块');
  assert.match(lgCss, /:is\(\.market-card,\s*\.market-dev-card,\s*\.ext-subpanel,\s*\.ext-guide-card,\s*\.ref-img-card\)/, 'Batch C.2: .ref-img-card 必须纳入液态玻璃四档负空间凹槽体系');
  assert.equal(updaterJs.includes('function renderExtensionDetailRow'), false, 'Batch C.1: updater-shared.js 必须彻底移除旧版重复的 renderExtensionDetailRow 表单拼接函数');

  // 2) Backend /api/ui-prefs Sidebar Cross-Origin Persistence & Sanitization (Batch A.3)
  const tmpStateDir = fs.mkdtempSync(path.join(REPO_ROOT, '.tmp-sidebar-prefs-'));
  try {
    const router = createConsoleAdminRoutes({
      cfg: {},
      STATE_DIR: tmpStateDir,
      readJsonSafe: (p, fb) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fb; } },
      atomicWriteJson: (p, obj) => fs.writeFileSync(p, JSON.stringify(obj, null, 2)),
    });
    async function callPrefs(method, pathname, body = null) {
      let status = 200; let payload = null;
      const handled = await router(
        { method, headers: {} },
        {},
        new URL(pathname, 'http://localhost'),
        {
          readBody: async () => (body || {}),
          sendJson: (data, code = 200) => { status = code; payload = data; },
        },
      );
      assert.equal(handled, true);
      return { status, payload };
    }

    const init = await callPrefs('GET', '/api/ui-prefs');
    assert.equal(init.status, 200);
    assert.deepEqual(Object.keys(init.payload.prefs).sort(), [
      'blur', 'cardOpacity', 'fileName', 'fit', 'frostedBlur', 'scrim', 'simpleCardOpacity', 'styleMode', 'theme',
    ], 'prefs 顶层键集合必须保持原有 9 项不变');
    assert.deepEqual(init.payload.sidebar, {
      hiddenViews: [],
      disabledFeatures: [],
      mode: 'list',
      activeDrawerModule: 'daily',
      hiddenPluginsCollapsed: true,
      orderByModule: {},
      expandedByModule: {},
      hiddenPlugins: [],
    });

    await callPrefs('POST', '/api/ui-prefs', {
      prefs: { styleMode: 'frosted', theme: 'light', blur: 8, scrim: 22, cardOpacity: 68, frostedBlur: 18, simpleCardOpacity: 90, fit: 'cover', fileName: 'bg.png' },
      optics: { refract: 1.45, disp: 0.4, rim: 0.9, svgScale: 24, curvature: 1.1, vibrancy: 1.5 },
    });

    // Partial POST with { sidebar } must sanitize invalid IDs and NEVER overwrite prefs or optics
    const sbSave = await callPrefs('POST', '/api/ui-prefs', {
      sidebar: {
        mode: 'drawer',
        activeDrawerModule: 'channels',
        hiddenPluginsCollapsed: false,
        orderByModule: {
          daily: ['memory', 'overview', 'ext:fluidsynth-composer', 'memory', 'bad$id!'],
          unknownMod: ['overview'],
        },
        expandedByModule: { ops: true, daily: 'not-bool' },
        hiddenPlugins: ['persona-fortune', 'persona-fortune', '../bad-path'],
        hiddenViews: ['memory', '../bad-path', 'memory'],
        disabledFeatures: ['bili', 'bad$id!', 'bili'],
      },
    });
    assert.equal(sbSave.payload.prefs.styleMode, 'frosted', '仅提交 sidebar 时不得覆盖已有 styleMode');
    assert.equal(sbSave.payload.prefs.theme, 'light', '仅提交 sidebar 时不得覆盖已有 theme');
    assert.equal(sbSave.payload.optics.refract, 1.45, '仅提交 sidebar 时不得覆盖已有 optics');
    assert.deepEqual(sbSave.payload.sidebar, {
      hiddenViews: ['memory'],
      disabledFeatures: ['bili'],
      mode: 'drawer',
      activeDrawerModule: 'channels',
      hiddenPluginsCollapsed: false,
      orderByModule: { daily: ['memory', 'overview', 'ext:fluidsynth-composer'] },
      expandedByModule: { ops: true },
      hiddenPlugins: ['persona-fortune'],
    });

    await callPrefs('POST', '/api/ui-prefs/bg/clear');
    const afterClear = await callPrefs('GET', '/api/ui-prefs');
    assert.equal(afterClear.payload.sidebar.mode, 'drawer', '清除背景图不得丢失已持久化的侧边栏偏好');
    assert.deepEqual(afterClear.payload.sidebar.hiddenPlugins, ['persona-fortune']);
    assert.deepEqual(afterClear.payload.sidebar.hiddenViews, ['memory']);
    assert.deepEqual(afterClear.payload.sidebar.disabledFeatures, ['bili']);
  } finally {
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }

  // 3) Full Runtime Integration (Batches A.1, A.2, A.3, B.1, B.2, B.3, C.1, C.2)
  let sidebarEl; let drawerBarEl; let drawerTabs = []; let mainNavEl; let navGroups = {};
  let hiddenGroupEl; let hiddenToggleEl; let hiddenListEl; let hiddenCountEl;
  let searchInputEl; let searchResultsEl;
  let overviewSecEl; let opsSecEl; let extListEl; let marketSecEl; let mktTrackEl; let mktBodyEl; let capsulePageEl; let refGridEl;
  let pageTitleEl; let breadcrumbEl;

  const mockCatalogPayload = {
    ok: true,
    updatesCount: 0,
    sourceInfo: { sourceMode: 'auto', origin: 'local', fallbackUsed: false },
    modulesMeta: [
      { id: 'daily', label: '日常工作台', description: '日常效率' },
      { id: 'behavior', label: '聊天行为', description: '群聊互动' },
      { id: 'channels', label: '接入与频道', description: '外部连接' },
      { id: 'ops', label: '管理与运维', description: '运维工具' },
    ],
    byModuleCounts: { daily: { total: 2 }, behavior: { total: 0 }, channels: { total: 0 }, ops: { total: 0 } },
    list: [
      {
        id: 'fluidsynth-composer',
        name: 'FluidSynth 智能编曲',
        capsuleLabel: '智能编曲',
        capsuleId: 'composer',
        version: '1.2.0',
        installed: '1.2.0',
        installedEnabled: true,
        installedLoadFailed: false,
        update: false,
        module: 'daily',
        moduleLabel: '日常工作台',
        description: '离线音源合成与多轨编曲工作台',
        tags: ['编曲', 'MIDI'],
        commands: ['/compose'],
        capabilityDetails: [],
      },
      {
        id: 'persona-fortune',
        name: '每日猫猫运势',
        capsuleLabel: '猫猫运势',
        version: '1.0.0',
        installed: '',
        installedEnabled: false,
        installedLoadFailed: false,
        update: false,
        module: 'daily',
        moduleLabel: '日常工作台',
        description: '塔罗求签与今日运势卡片',
        tags: ['运势', '塔罗'],
        commands: ['/fortune'],
        capabilityDetails: [],
      },
    ],
    localExtensions: [
      {
        id: 'local-shell-diag',
        name: '本地诊断脚本',
        version: '0.1.0',
        enabled: true,
        loadFailed: false,
        source: 'local',
        module: 'ops',
        moduleLabel: '管理与运维',
        description: '手写本地运维扩展',
      },
    ],
    extensions: [
      {
        id: 'fluidsynth-composer',
        name: 'FluidSynth 智能编曲',
        capsuleLabel: '智能编曲',
        capsuleId: 'composer',
        version: '1.2.0',
        enabled: true,
        source: 'market',
        module: 'daily',
        moduleLabel: '日常工作台',
        description: '离线音源合成与多轨编曲工作台',
        commands: ['/compose'],
        tags: ['编曲', 'MIDI'],
        settings: [
          { key: 'sampleRate', label: '音频采样率', type: 'select', options: [{ value: '44100', label: '44.1 kHz' }, { value: '48000', label: '48 kHz' }] },
        ],
        config: { sampleRate: '48000' },
      },
      {
        id: 'local-shell-diag',
        name: '本地诊断脚本',
        version: '0.1.0',
        enabled: true,
        source: 'local',
        module: 'ops',
        moduleLabel: '管理与运维',
        description: '手写本地运维扩展',
        commands: ['/diag'],
        settings: [],
        config: {},
      },
    ],
  };

  const h = createLiquidGlassBatchHarness(({ body, document, makeElement }) => {
    const attach = (n) => { n._ownerDoc = document; return n; };
    document.createComment = () => attach(makeElement('comment'));

    sidebarEl = attach(makeElement('aside', { classes: ['sidebar'], width: 236, height: 760 }));
    drawerBarEl = attach(makeElement('div', {
      id: 'sidebarDrawerBar',
      classes: ['sidebar-drawer-bar'],
      hidden: true,
      width: 216,
      height: 34,
      rect: { left: 10, top: 64, width: 216, height: 34 },
    }));
    drawerTabs = ['daily', 'behavior', 'channels', 'ops'].map((modId, idx) => {
      const tab = attach(makeElement('button', {
        classes: idx === 0 ? ['sidebar-drawer-tab', 'is-active'] : ['sidebar-drawer-tab'],
        dataset: { drawerModule: modId },
        attrs: { 'data-drawer-module': modId, role: 'tab' },
        offsetLeft: 3 + idx * 53,
        offsetTop: 3,
        width: 50,
        height: 28,
        rect: { left: 13 + idx * 53, top: 67, width: 50, height: 28 },
      }));
      tab.appendChild(attach(makeElement('svg', { classes: ['lg-sf-ico'] })));
      drawerBarEl.appendChild(tab);
      return tab;
    });

    mainNavEl = attach(makeElement('nav', { id: 'mainNav', width: 224, height: 560 }));
    for (const [modId, views] of [
      ['daily', ['overview', 'persona']],
      ['behavior', ['social-v2']],
      ['channels', ['sessions']],
      ['ops', ['operations', 'market']],
    ]) {
      const grp = attach(makeElement('div', {
        classes: ['nav-module-group'],
        dataset: { navModule: modId },
        attrs: { 'data-nav-module': modId },
        width: 220,
        height: 120,
      }));
      const list = attach(makeElement('div', { classes: ['nav-module-items'], width: 220, height: 100 }));
      for (const v of views) {
        const b = attach(makeElement('button', {
          classes: v === 'overview' ? ['nav-item', 'active'] : ['nav-item'],
          dataset: { view: v },
          attrs: { 'data-view': v },
          width: 212,
          height: 34,
        }));
        b.textContent = v;
        list.appendChild(b);
      }
      grp.appendChild(list);
      mainNavEl.appendChild(grp);
      navGroups[modId] = grp;
    }

    hiddenGroupEl = attach(makeElement('div', { id: 'navHiddenPluginsGroup', classes: ['nav-hidden-plugins'], hidden: true }));
    hiddenToggleEl = attach(makeElement('button', { id: 'navHiddenPluginsToggle', classes: ['nav-hidden-toggle'] }));
    hiddenCountEl = attach(makeElement('span', { id: 'navHiddenPluginsCount' }));
    hiddenToggleEl.appendChild(hiddenCountEl);
    hiddenListEl = attach(makeElement('div', { id: 'navHiddenPluginsList', classes: ['nav-hidden-items'], hidden: true }));
    hiddenGroupEl.append(hiddenToggleEl, hiddenListEl);
    sidebarEl.append(drawerBarEl, mainNavEl, hiddenGroupEl);

    searchInputEl = attach(makeElement('input', { id: 'consoleSearch', type: 'search', width: 320, height: 34 }));
    searchResultsEl = attach(makeElement('div', { id: 'searchResults', classes: ['search-results'], hidden: true, width: 360, height: 240 }));
    breadcrumbEl = attach(makeElement('span', { id: 'breadcrumbPage' }));
    pageTitleEl = attach(makeElement('h1', { id: 'pageTitle' }));
    const pageDescEl = attach(makeElement('p', { id: 'pageDescription' }));

    const mainContentEl = attach(makeElement('main', { id: 'mainContent', width: 980, height: 720 }));
    overviewSecEl = attach(makeElement('section', { id: 'section-overview', classes: ['card'], dataset: { page: 'overview' }, attrs: { 'data-page': 'overview' }, width: 920, height: 240 }));
    const ovH2 = attach(makeElement('h2')); ovH2.textContent = '运行总览'; overviewSecEl.appendChild(ovH2);

    opsSecEl = attach(makeElement('section', { id: 'section-extensions', classes: ['card'], dataset: { page: 'operations' }, attrs: { 'data-page': 'operations' }, hidden: true, width: 920, height: 320 }));
    extListEl = attach(makeElement('div', { id: 'extList' }));
    opsSecEl.appendChild(extListEl);

    marketSecEl = attach(makeElement('section', { id: 'section-market', classes: ['card', 'market-page'], dataset: { page: 'market' }, attrs: { 'data-page': 'market' }, hidden: true, width: 920, height: 560 }));
    mktTrackEl = attach(makeElement('div', { id: 'marketMainTabs', classes: ['v2-main-tabs', 'market-main-tabs'], width: 336, height: 40 }));
    for (const [idx, key] of ['browse', 'installed', 'source'].entries()) {
      const tb = attach(makeElement('button', {
        classes: idx === 0 ? ['v2-main-tab', 'is-active'] : ['v2-main-tab'],
        dataset: { marketTab: key },
        attrs: { 'data-market-tab': key },
        offsetLeft: 4 + idx * 110,
        width: 106,
        height: 32,
      }));
      mktTrackEl.appendChild(tb);
    }
    mktBodyEl = attach(makeElement('div', { id: 'marketBody', classes: ['market-page-body'], width: 900, height: 480 }));
    marketSecEl.append(mktTrackEl, mktBodyEl);

    capsulePageEl = attach(makeElement('div', { id: 'extCapsulePage', classes: ['card', 'ext-capsule-page'], dataset: { page: 'ext' }, attrs: { 'data-page': 'ext' }, hidden: true, width: 920, height: 560 }));
    refGridEl = attach(makeElement('div', { id: 'refImageGrid', width: 900, height: 400 }));

    mainContentEl.append(overviewSecEl, opsSecEl, marketSecEl, capsulePageEl, refGridEl);
    body.append(sidebarEl, searchInputEl, searchResultsEl, breadcrumbEl, pageTitleEl, pageDescEl, mainContentEl);
  }, { enableAttrSelectors: true });

  const origFetch = h.window.fetch;
  h.window.fetch = async (targetUrl, init = {}) => {
    const u = String(targetUrl);
    if (u.includes('api/extensions/market/list')) {
      return { ok: true, status: 200, json: async () => mockCatalogPayload, text: async () => JSON.stringify(mockCatalogPayload) };
    }
    if (u.endsWith('/api/extensions')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, extensions: mockCatalogPayload.extensions }), text: async () => JSON.stringify({ ok: true, extensions: mockCatalogPayload.extensions }) };
    }
    return origFetch(targetUrl, init);
  };

  // Hydrate installed extensions & market catalog
  h.window.renderExtensionsTable({ ok: true, extensions: mockCatalogPayload.extensions });
  await h.window.refreshExtensionMarket({ force: true });

  // A.1) ext:<id> & capsule alias hashchange loop closure + uninstalled ext fallback to market
  h.window.location.hash = '#ext:fluidsynth-composer';
  h.window.dispatch('hashchange', {});
  assert.equal(capsulePageEl.hidden, false, 'hashchange to #ext:fluidsynth-composer must reveal #extCapsulePage');
  assert.equal(pageTitleEl.textContent, '智能编曲', 'hashchange to #ext:<id> must update #pageTitle to capsuleLabel');

  h.window.location.hash = '#overview';
  h.window.dispatch('hashchange', {});
  assert.equal(overviewSecEl.hidden, false);
  assert.equal(capsulePageEl.hidden, true);

  h.window.location.hash = '#composer';
  h.window.dispatch('hashchange', {});
  assert.equal(capsulePageEl.hidden, false, 'hashchange to #<capsuleId> alias must resolve to ext:<id> capsule page');

  h.window.location.hash = '#ext:removed-ghost-plugin';
  h.window.dispatch('hashchange', {});
  assert.equal(marketSecEl.hidden, false, 'hashchange to uninstalled #ext:<removed> must gracefully route to market page');

  // A.2) ⌘K (#consoleSearch) dynamic search for installed plugin command, plugin setting & uninstalled market item
  searchInputEl.value = '/compose';
  searchInputEl.dispatch('input', {});
  const cmdResultBtns = searchResultsEl.querySelectorAll('button');
  const hitInstalled = cmdResultBtns.find((b) => b.children?.[0]?.textContent?.includes('智能编曲'));
  assert.ok(hitInstalled, '⌘K search for /compose must match installed plugin capsule');
  assert.match(hitInstalled.children[1].textContent, /已装插件/);
  hitInstalled.click();
  assert.equal(capsulePageEl.hidden, false, 'Selecting installed plugin in ⌘K must open its ext:<id> capsule page');

  // Add a real setting DOM row inside capsulePageEl to verify setting focus/highlight jump
  h.window.setConsolePage('overview');
  const fakeFieldRow = h.document.createElement('div');
  fakeFieldRow.className = 'ext-field-row';
  const fakeSelect = h.document.createElement('select');
  fakeSelect.id = ['ext_cap_cfg', 'fluidsynth-composer', 'sampleRate'].join('_');
  fakeFieldRow.appendChild(fakeSelect);
  capsulePageEl.appendChild(fakeFieldRow);

  searchInputEl.value = '音频采样率';
  searchInputEl.dispatch('input', {});
  const settingHit = searchResultsEl.querySelectorAll('button').find((b) => b.children?.[1]?.textContent === '插件设置');
  assert.ok(settingHit, '⌘K search for plugin setting label must surface 插件设置 entry');
  settingHit.click();
  assert.equal(capsulePageEl.hidden, false, 'Selecting plugin setting in ⌘K must jump to ext:<id> capsule page');

  searchInputEl.value = '塔罗';
  searchInputEl.dispatch('input', {});
  const mktHit = searchResultsEl.querySelectorAll('button').find((b) => b.children?.[0]?.textContent?.includes('每日猫猫运势'));
  assert.ok(mktHit, '⌘K search for uninstalled market plugin tag must surface 插件商店 · 可获取 entry');
  assert.equal(mktHit.children[1].textContent, '插件商店 · 可获取');
  mktHit.click();
  assert.equal(marketSecEl.hidden, false, 'Selecting market item in ⌘K must open #section-market');
  assert.match(mktBodyEl.__mktScaffold.browseGridWrap.innerHTML, /is-highlighted" data-mkt-card-id="persona-fortune"/, 'Selected market item must be highlighted in browse grid');

  // A.3 & B.1) Frontend sidebar prefs cross-origin sync + #sidebarDrawerBar liquid droplet thumb + horizontal --drawer-slide-x
  assert.ok(h.window.__catSidebarPrefs, 'sidebar-nav.js must expose window.__catSidebarPrefs');
  h.window.setSidebarLayoutMode('drawer', { silent: true });
  h.stepFrames(2, 16);
  assert.equal(drawerBarEl.hidden, false);
  assert.ok(drawerBarEl.__lgSeg, '#sidebarDrawerBar must mount __lgSeg Liquid Droplet controller');
  assert.equal(drawerBarEl.children[0].classList.contains('lg-seg-thumb'), true, '#sidebarDrawerBar must prepend .lg-seg-thumb');

  // Switch drawer daily -> channels (dirX = +1 => 14px), then channels -> behavior (dirX = -1 => -14px)
  h.window.setSidebarDrawerModule('daily', { noAnim: true });
  h.window.setSidebarDrawerModule('channels');
  assert.equal(navGroups.channels.style.getPropertyValue('--drawer-slide-x'), '14px', 'Switching drawer rightward (daily -> channels) must set --drawer-slide-x: 14px');
  assert.equal(navGroups.channels.dataset.drawerDir, '1');
  h.window.setSidebarDrawerModule('behavior');
  assert.equal(navGroups.behavior.style.getPropertyValue('--drawer-slide-x'), '-14px', 'Switching drawer leftward (channels -> behavior) must set --drawer-slide-x: -14px');
  assert.equal(navGroups.behavior.dataset.drawerDir, '-1');

  // Debounced POST /api/ui-prefs with { sidebar } fires after hiding a plugin capsule
  const beforeSyncCount = h.apiRecords.filter((r) => r.path.includes('api/ui-prefs') && r.method === 'POST' && r.body?.sidebar).length;
  h.window.setPluginCapsuleHidden('fluidsynth-composer', true, { silent: true });
  h.advanceTime(220);
  const sidebarPosts = h.apiRecords.filter((r) => r.path.includes('api/ui-prefs') && r.method === 'POST' && r.body?.sidebar);
  assert.ok(sidebarPosts.length > beforeSyncCount, 'Toggling hidden plugin capsule must schedule POST /api/ui-prefs with sidebar snapshot');
  assert.deepEqual(sidebarPosts.at(-1).body.sidebar.hiddenPlugins, ['fluidsynth-composer']);
  assert.equal(sidebarPosts.at(-1).body.sidebar.mode, 'drawer');

  // Remote hydration applies cleanly without re-triggering redundant POST
  const countBeforeHydrate = h.apiRecords.filter((r) => r.path.includes('api/ui-prefs') && r.method === 'POST' && r.body?.sidebar).length;
  h.window.__catSidebarPrefs.applyFromRemote({
    mode: 'list',
    activeDrawerModule: 'ops',
    hiddenPluginsCollapsed: false,
    orderByModule: { daily: ['persona', 'overview'] },
    expandedByModule: { ops: true },
    hiddenPlugins: [],
  });
  h.advanceTime(300);
  const countAfterHydrate = h.apiRecords.filter((r) => r.path.includes('api/ui-prefs') && r.method === 'POST' && r.body?.sidebar).length;
  assert.equal(countAfterHydrate, countBeforeHydrate, 'Remote hydration must not echo back a redundant POST /api/ui-prefs');
  assert.equal(h.docEl.dataset.sidebarMode, 'list');
  assert.equal(h.window.readHiddenPluginIds().has('fluidsynth-composer'), false);

  // B.2 & B.3) Semantic monochrome SF icons across sidebar, market cards & capsule page + #mktModuleChips liquid slider
  const musicCapsuleBtn = mainNavEl.querySelectorAll('.nav-item').find((b) => b.dataset?.extId === 'fluidsynth-composer');
  const localCapsuleBtn = mainNavEl.querySelectorAll('.nav-item').find((b) => b.dataset?.extId === 'local-shell-diag');
  assert.equal(musicCapsuleBtn?.dataset?.extIcon, 'music', 'Sidebar capsule for fluidsynth-composer must resolve semantic music icon');
  assert.equal(localCapsuleBtn?.dataset?.extIcon, 'terminal', 'Sidebar capsule for local extension must resolve semantic terminal icon');

  const browseHtml = mktBodyEl.__mktScaffold.browseGridWrap.innerHTML;
  assert.match(browseHtml, /data-mkt-icon="music"/, 'Market card for fluidsynth-composer must render music icon');
  assert.match(browseHtml, /data-mkt-icon="sparkles"/, 'Market card for persona-fortune must render sparkles icon');

  h.window.renderExtensionCapsulePage('fluidsynth-composer');
  assert.match(capsulePageEl.innerHTML, /class="ext-capsule-head-icon" data-ext-icon="music"/, 'Capsule page header must render matching semantic monochrome icon');

  const mktChips = mktBodyEl.__mktScaffold.chipsEl;
  assert.ok(mktChips.__lgSeg, '#mktModuleChips must mount __lgSeg liquid segmented slider');
  const modBtns = mktChips.querySelectorAll('.mkt-mod-tab');
  assert.equal(modBtns.length, 5, '#mktModuleChips must render All + 4 module tabs without destroying .lg-seg-thumb');
  assert.equal(mktChips.children[0].classList.contains('lg-seg-thumb'), true, '.lg-seg-thumb must remain intact across renderMarketBrowseChips updates');

  // C.1 & C.2) Operations table unified jump to ext:<id> & renderRefImages semantic classes (zero inline style)
  assert.equal(extListEl.innerHTML.includes('data-ext-expand'), false, 'Operations table must drop duplicate inline expand button');
  assert.equal(extListEl.innerHTML.includes('data-ext-open-cap="fluidsynth-composer"'), true, 'Operations table must render unified 设置 / 调试 capsule jump button');
  h.window.setConsolePage('operations');
  h.window.openExtensionSettingsInOps('fluidsynth-composer');
  assert.equal(capsulePageEl.hidden, false, 'openExtensionSettingsInOps must route directly to ext:<id> capsule page');

  h.window.renderRefImages([
    { id: 'ref-1', name: '哈基米主设', category: 'character', isSelf: true, enabled: true, tags: ['猫猫', '主角'], bytes: 49152 },
    { id: 'ref-2', name: '停用服饰', category: 'outfit', isSelf: false, enabled: false, tags: [], bytes: 16384 },
  ], { total: 2, enabledCount: 1 });
  assert.equal(refGridEl.children.length, 2);
  assert.equal(refGridEl.children[0].className, 'ref-img-card is-self');
  assert.equal(refGridEl.children[1].className, 'ref-img-card is-off');
  assert.equal(refGridEl.children[0].style.cssText || '', '', 'renderRefImages cards must use semantic CSS classes with zero inline style.cssText');

  // D) Regression guard: #mainNav .lg-nav-thumb & .lg-droplet-lens must NOT collapse to y=0 inside nested .nav-module-group > .nav-module-items
  const navModuleItemsBlock = compCss.match(/\.nav-module-items\s*\{[^}]*\}/)?.[0] || '';
  assert.equal(/position\s*:\s*relative/i.test(navModuleItemsBlock), false, '.nav-module-items must not set position: relative (which hijacks .nav-item.offsetParent away from #mainNav)');

  const opsGroup = navGroups.ops;
  const opsListEl = opsGroup.children.find((c) => c.classList?.contains('nav-module-items'));
  const marketNavBtn = opsListEl.querySelectorAll('.nav-item').find((b) => b.dataset?.view === 'market');
  opsGroup.offsetTop = 340;
  opsGroup.offsetParent = mainNavEl;
  opsListEl.offsetTop = 28;
  opsListEl.offsetParent = opsGroup;
  marketNavBtn.offsetTop = 38;
  marketNavBtn.offsetLeft = 6;
  marketNavBtn.offsetParent = opsListEl;

  h.window.setConsolePage('market');
  h.window.syncPrimaryNavThumb({ immediate: true });
  const navThumbEl = mainNavEl.children.find((c) => c.classList?.contains('lg-nav-thumb'));
  assert.ok(navThumbEl, '#mainNav must mount .lg-nav-thumb');
  assert.equal(mainNavEl.__lgNav._state.ty, 406, '#mainNav .lg-nav-thumb must sum offsetTop up offsetParent chain to #mainNav (340 + 28 + 38 = 406px, never 38px or 0px)');
  assert.match(navThumbEl.style.transform, /translate3d\(6\.00px,\s*406\.00px,\s*0\)/);

  // When active capsule moves into #navHiddenPluginsList (outside #mainNav), .lg-nav-thumb hides cleanly instead of lingering on stale item
  h.window.setPluginCapsuleHidden('fluidsynth-composer', true, { silent: true, skipRemoteSync: true });
  h.window.setConsolePage('ext:fluidsynth-composer');
  h.window.syncPrimaryNavThumb({ immediate: true });
  assert.equal(navThumbEl.style.opacity, '0', '.lg-nav-thumb must fade to opacity 0 when active capsule is inside #navHiddenPluginsList');
  h.window.setConsolePage('market');
  h.window.syncPrimaryNavThumb({ immediate: true });
  assert.equal(navThumbEl.style.opacity, '', '.lg-nav-thumb must restore visibility when returning to a visible #mainNav capsule');

  // E) Regression guard: clicking sidebar items after boot MUST preserve multi-frame Liquid Glass droplet flight (never snapped on frame 1 by renderSidebar), and zero .nav-drag-handle hover icons exist
  assert.equal(mainNavEl.querySelectorAll('.nav-drag-handle').length, 0, 'Sidebar capsules must not inject .nav-drag-handle hover grip icons');
  const overviewNavBtn = navGroups.daily.querySelectorAll('.nav-item').find((b) => b.dataset?.view === 'overview');
  overviewNavBtn.offsetTop = 28;
  overviewNavBtn.offsetLeft = 6;
  overviewNavBtn.offsetParent = mainNavEl;
  h.window.__allViewsBootstrapped = true;
  h.window.setConsolePage('overview');
  h.window.syncPrimaryNavThumb({ immediate: true });
  assert.equal(mainNavEl.__lgNav._state.y, 28);

  // Now simulate interactive page switch from overview (y=28) -> market (y=406): frame 1 MUST still be mid-flight (not teleported to 406!)
  h.window.setConsolePage('market', { focus: true });
  assert.ok(mainNavEl.__lgNav._state.raf !== 0, 'Interactive page click must launch active requestAnimationFrame spring flight on #mainNav');
  h.stepFrames(1, 16);
  assert.ok(
    mainNavEl.__lgNav._state.y > 28 && mainNavEl.__lgNav._state.y < 406,
    `Frame 1 after clicking sidebar item must interpolate smoothly mid-flight (got y=${mainNavEl.__lgNav._state.y}), never snapped to 406 by renderSidebar`,
  );
  assert.equal(mainNavEl.classList.contains('is-nav-live'), true, 'Mid-flight #mainNav must enter .is-nav-live liquid droplet refraction state');
  h.stepFrames(60, 16);
  assert.ok(Math.abs(mainNavEl.__lgNav._state.y - 406) < 0.5, 'Spring flight must converge smoothly onto target capsule at y=406');
});

test('Test 58: 模态弹窗打开与桌宠高频动画叠加时，顶部清透横幅 (.update-alert-banner / .onboarding-banner) 与底层被遮罩玻璃层剥离嵌套/跨瓦片 backdrop-filter 防阴影撕裂契约', () => {
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  assert.ok(
    lgCss.includes('html:not([data-theme-variant^="google-"]) :is(.update-alert-banner, .onboarding-banner, .wp-modal-backdrop)') &&
    lgCss.includes(':is(.update-alert-banner, .onboarding-banner) :is(button, .icon-button, .update-pill-btn) { backdrop-filter: none !important;'),
    '.update-alert-banner 与 .onboarding-banner 及其内部按钮必须剥离双层嵌套 backdrop-filter',
  );
  assert.ok(
    lgCss.includes('html:not([data-theme-variant^="google-"]):has(.modal-overlay.open, .cat-modal-backdrop:not([hidden]), .wp-modal-backdrop:not([hidden])) :is(.topbar > .lg-topbar-lens, .sidebar > .lg-sidebar-lens, .topbar, .sidebar, .lg-bottom-dock.v2-main-tabs, .card, section.card, .overview-summary > .metric) { backdrop-filter: none !important;'),
    '全屏模态框打开期间必须冻结底层被遮罩玻璃的 backdrop-filter 回读，根除 Windows DWM 桌宠动画跨 256px 瓦片阴影断层',
  );
});

test('Test 59: 苹果控制中心大一统外观面板（一屏零滚动网格、移除全透 Crystal 与独立水滴弹窗、3 根竖向粗胶囊滑块实时驱动全屏雾度/高光/鲜艳）', () => {
  const html = assembleConsoleTemplate(path.join(REPO_ROOT, 'public/console.html'));
  const lgCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  const compCss = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/components.css'), 'utf8');

  assert.equal(html.includes('id="lgTunerBtn"'), false, '顶栏不应再保留独立水滴按钮 #lgTunerBtn');
  assert.equal(html.includes('id="lgTunerPop"'), false, '不应再保留独立光学实验室弹窗 #lgTunerPop');
  assert.equal(html.includes('data-optics-preset="crystal"'), false, '不应再保留不实用的全透 Crystal 预设按钮');
  assert.ok(html.includes('id="bgSettingsPopover" class="bg-settings-pop cc-panel"'), '外观浮层必须升级为 .cc-panel 控制中心');
  assert.ok(html.includes('id="lgInFrost"') && html.includes('id="lgInRim"') && html.includes('id="lgInVib"'), '控制中心必须包含 雾度/高光/鲜艳 三根竖向胶囊滑块');
  assert.ok(compCss.includes('.cc-vslider-track') && compCss.includes('.cc-top-grid'), 'components.css 必须定义控制中心网格与竖向粗胶囊滑块');
  assert.ok(
    lgCss.includes('var(--lg-bar-blur,') && lgCss.includes('var(--lg-sidebar-blur,') && lgCss.includes('var(--lg-dock-blur,') && lgCss.includes('var(--lg-dock-sat,'),
    '顶栏、侧边栏与底部 Dock 必须接通动态雾度与鲜艳度 CSS 变量实现滑块实时生效',
  );
});
