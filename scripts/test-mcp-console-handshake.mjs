import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  buildLatestMcpConsoleHtml,
  buildMcpConsoleHtml,
  createConsoleDriftWatchdog,
  createConsoleMcpServer,
  readConsoleDiskFingerprint,
  STABLE_HAKIMI_APP_URI,
} from '../src/mcp-console-app.js';
import {
  CONSOLE_MCP_SERVER_NAME,
  PENDING_CONSOLE_MCP_REFRESH_REL,
  markPendingConsoleMcpRefresh,
  consumePendingConsoleMcpRefresh,
  refreshConsoleMcpServer,
} from '../src/self-updater.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function bootEmbeddedMcpPanel(html, { respondInitialize = true, respondOpenBrowserTool = false, allowPopup = false, initialHash = '' } = {}) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  assert.equal(scripts.length, 4, '打包后的 MCP HTML 应保持 4 个 IIFE 隔离的内联 <script> 块');
  assert.doesNotMatch(html, /app\.close\(\)/, '严禁调用 app.close() 以免破坏原地热重载');

  let nowMs = 1000;
  let timerSeq = 0;
  const timers = new Map();
  const winListeners = new Map();
  const elements = new Map();
  const toasts = [];
  const copiedTexts = [];
  const popups = [];

  const makeEl = (id = '') => {
    const eventHandlers = new Map();
    const cls = new Set();
    const styleMap = new Map();
    const styleProxy = new Proxy({
      display: '',
      cssText: '',
      colorScheme: '',
      setProperty(k, v) { styleMap.set(k, String(v)); },
      removeProperty(k) { styleMap.delete(k); },
      getPropertyValue(k) { return styleMap.get(k) || ''; },
    }, {
      get(t, p) { return p in t ? t[p] : (styleMap.get(p) || ''); },
      set(t, p, v) { t[p] = v; return true; },
    });

    const node = new Proxy(function () { return node; }, {
      get(t, prop) {
        if (prop === Symbol.toPrimitive) return () => '';
        if (prop === 'then') return undefined;
        if (prop === 'id') return id;
        if (prop === 'tagName') return 'DIV';
        if (prop === 'textContent') return t._text ?? '';
        if (prop === 'innerHTML') return t._html ?? '';
        if (prop === 'value') return t._val ?? '';
        if (prop === 'className') return t._className ?? [...cls].join(' ');
        if (prop === 'hidden') return Boolean(t._hidden);
        if (prop === 'disabled') return Boolean(t._disabled);
        if (prop === 'checked' || prop === 'open') return Boolean(t['_' + String(prop)]);
        if (prop === 'style') return styleProxy;
        if (prop === 'dataset') return t._dataset || (t._dataset = {});
        if (prop === 'classList') {
          return {
            add: (...cs) => cs.forEach((c) => cls.add(c)),
            remove: (...cs) => cs.forEach((c) => cls.delete(c)),
            toggle: (c, force) => {
              const on = force === undefined ? !cls.has(c) : Boolean(force);
              if (on) cls.add(c); else cls.delete(c);
              return on;
            },
            contains: (c) => cls.has(c),
          };
        }
        if (prop === 'addEventListener') {
          return (type, fn) => {
            if (!eventHandlers.has(type)) eventHandlers.set(type, []);
            eventHandlers.get(type).push(fn);
          };
        }
        if (prop === 'removeEventListener') return () => {};
        if (prop === 'dispatchEvent') {
          return (ev) => {
            const list = eventHandlers.get(ev?.type) || [];
            for (const fn of list) {
              fn.call(node, Object.assign({ preventDefault() {}, stopPropagation() {}, target: node }, ev));
            }
            return true;
          };
        }
        if (prop === 'click') {
          return async () => {
            const list = eventHandlers.get('click') || [];
            for (const fn of list) {
              await fn.call(node, { preventDefault() {}, stopPropagation() {}, target: node, button: 0 });
            }
          };
        }
        if (prop === 'options' || prop === 'children' || prop === 'childNodes' || prop === 'files' || prop === 'labels') return [];
        if (prop === 'querySelectorAll' || prop === 'getClientRects') return () => [];
        if (prop === 'querySelector') return () => makeEl();
        if (prop === 'closest' || prop === 'previousElementSibling' || prop === 'nextElementSibling') return () => null;
        if (prop === 'getBoundingClientRect') return () => ({ top: 0, left: 0, width: 120, height: 32, right: 120, bottom: 32 });
        if (prop === 'getContext') return () => null;
        if (prop === 'matches' || prop === 'hasAttribute') return () => false;
        if (prop === 'getAttribute') return () => '';
        if (prop === 'setAttribute' || prop === 'removeAttribute' || prop === 'append' || prop === 'appendChild' || prop === 'prepend' || prop === 'remove' || prop === 'select' || prop === 'focus') return () => node;
        return node;
      },
      set(t, prop, val) {
        if (prop === 'textContent') t._text = String(val ?? '');
        else if (prop === 'innerHTML') t._html = String(val ?? '');
        else if (prop === 'value') t._val = String(val ?? '');
        else if (prop === 'className') t._className = String(val ?? '');
        else if (prop === 'hidden') t._hidden = Boolean(val);
        else if (prop === 'disabled') t._disabled = Boolean(val);
        else t['_' + String(prop)] = val;
        return true;
      },
    });
    return node;
  };

  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  const dataPageEls = [];
  for (const m of html.matchAll(/<(?:section|div)\b([^>]*\bid="([^"]+)"[^>]*)>/gi)) {
    const attrs = m[1];
    const id = m[2];
    const el = getEl(id);
    const pageM = attrs.match(/\bdata-page="([^"]+)"/i);
    if (pageM) {
      el.dataset.page = pageM[1];
      dataPageEls.push(el);
    }
    const personaM = attrs.match(/\bdata-persona-panel="([^"]+)"/i);
    if (personaM) el.dataset.personaPanel = personaM[1];
    if (/\bhidden(?:\s|=|>|$)/i.test(attrs)) el.hidden = true;
  }
  getEl('statusText').textContent = '正在连接…';
  getEl('smTitle').textContent = '检测中';
  getEl('metricOnebot').textContent = '读取中';
  getEl('metricOverviewRoleHint').textContent = '读取中 · 切换角色 ↗';
  getEl('metricOverviewCostHint').textContent = '累计花费读取中';
  getEl('ovStatFfmpeg').textContent = '检测中';
  getEl('connectionAlert').hidden = true;

  const docEl = makeEl('html');
  const bodyEl = makeEl('body');
  const sliderHost = makeEl('sliderHost');
  const realRangeInput = makeEl('v2TestSlider');
  realRangeInput.className = 'lg-slider';
  realRangeInput.value = '50';
  realRangeInput.min = '0';
  realRangeInput.max = '100';
  realRangeInput.parentNode = sliderHost;
  realRangeInput.parentElement = sliderHost;
  const doc = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'documentElement') return docEl;
      if (prop === 'body' || prop === 'head' || prop === 'activeElement') return bodyEl;
      if (prop === 'hidden') return false;
      if (prop === 'getElementById') return (id) => getEl(String(id));
      if (prop === 'createElement' || prop === 'createTextNode' || prop === 'querySelector') return () => makeEl();
      if (prop === 'querySelectorAll') {
        return (sel) => {
          if (typeof sel !== 'string') return [];
          if (sel.includes('.lg-slider')) return [realRangeInput];
          if (sel === '[data-page]') return dataPageEls;
          if (sel === 'section[data-page]') return dataPageEls;
          const mCardPage = sel.match(/^section(?:\.card)?\[data-page="([^"]+)"\](?::not\(\[hidden\]\))?$/);
          if (mCardPage) {
            return dataPageEls.filter((el) => el.dataset.page === mCardPage[1] && (!sel.includes(':not([hidden])') || !el.hidden));
          }
          return [];
        };
      }
      if (prop === 'addEventListener' || prop === 'removeEventListener' || prop === 'open' || prop === 'close' || prop === 'write') return () => {};
      return makeEl();
    },
    set() { return true; },
  });

  const emitHostMessage = (payload, sourceRef) => {
    const handlers = winListeners.get('message');
    if (!handlers) return;
    for (const fn of [...handlers]) {
      fn({ data: payload, source: sourceRef });
    }
  };

  const hostParent = {
    postMessage(msg) {
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
      if (msg.method === 'ui/initialize') {
        if (!respondInitialize) return;
        queueMicrotask(() => {
          emitHostMessage({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: msg.params?.protocolVersion || '2026-01-26',
              hostInfo: { name: 'AntigravityHost', version: '1.0.0' },
              hostCapabilities: {},
              hostContext: { theme: 'dark' },
            },
          }, hostParent);
        });
        return;
      }
      if (msg.method === 'tools/call') {
        const toolName = msg.params?.name;
        if (toolName === 'qq_cat_open_browser' && !respondOpenBrowserTool) return;
        queueMicrotask(() => {
          if (toolName === 'qq_cat_api_proxy') {
            emitHostMessage({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [{ type: 'text', text: '{}' }],
                structuredContent: {
                  ok: true,
                  status: 200,
                  json: {
                    ok: true,
                    mode: 'reserved2',
                    role: '哈基米',
                    roleMode: 'normal',
                    onebot: { connected: true, self: { nickname: '猫猫', user_id: 10001 } },
                    agy: { backend: 'client-ls', engineReady: true },
                  },
                },
              },
            }, hostParent);
          } else if (toolName === 'qq_cat_open_browser') {
            emitHostMessage({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [{ type: 'text', text: '{}' }],
                structuredContent: { ok: true, openedByServer: true },
              },
            }, hostParent);
          }
        });
      }
    },
  };

  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(nowMs);
      else super(...args);
    }
    static now() { return nowMs; }
  }

  const win = {
    document: doc,
    parent: hostParent,
    top: hostParent,
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    __catMcpRestorePage: initialHash ? initialHash.replace(/^#/, '') : '',
    location: { protocol: 'about:', hostname: '', origin: 'null', pathname: '/', href: 'about:srcdoc' + initialHash, search: '', hash: initialHash },
    history: { replaceState() {}, pushState() {} },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    navigator: {
      clipboard: {
        writeText: async (txt) => { copiedTexts.push(String(txt)); },
      },
    },
    open: (u, target) => {
      if (!allowPopup) return null;
      const ref = { url: u, target, opener: null };
      popups.push(ref);
      return ref;
    },
    CSS: { escape: (s) => String(s), supports: () => true },
    HTMLElement: class {},
    HTMLSelectElement: class {},
    HTMLInputElement: class {},
    MessageEvent: class { constructor(t, init = {}) { this.type = t; Object.assign(this, init); } },
    Event: class { constructor(t) { this.type = t; } },
    CustomEvent: class { constructor(t) { this.type = t; } },
    URL, URLSearchParams, Promise, Map, Set, WeakMap, WeakSet, Array, Object, Number, String, Boolean, Math,
    Date: FakeDate,
    RegExp, Error, TypeError, JSON, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    queueMicrotask,
    setTimeout: (fn, ms = 0) => {
      const id = ++timerSeq;
      timers.set(id, { fn, due: nowMs + Math.max(0, Number(ms) || 0) });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: () => ++timerSeq,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      winListeners.get(type)?.delete(fn);
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    performance: { now: () => nowMs },
    fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
  };
  win.window = win;
  win.globalThis = win;
  win.self = win;

  const ctx = vm.createContext(win);
  for (const code of scripts) vm.runInContext(code, ctx);
  const origToast = win.showConsoleToast;
  win.showConsoleToast = (msg) => {
    toasts.push(String(msg));
    if (typeof origToast === 'function') origToast(msg);
  };

  const flushMicrotasks = async (rounds = 8) => {
    for (let i = 0; i < rounds; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
  };

  const advanceTime = async (deltaMs) => {
    const target = nowMs + deltaMs;
    while (true) {
      let nextId = null;
      let nextEntry = null;
      for (const [id, entry] of timers.entries()) {
        if (entry.due <= target && (!nextEntry || entry.due < nextEntry.due)) {
          nextId = id;
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      timers.delete(nextId);
      nowMs = nextEntry.due;
      try { nextEntry.fn(); } catch {}
      await flushMicrotasks(5);
    }
    nowMs = target;
    await flushMicrotasks(6);
  };

  return { win, getEl, toasts, copiedTexts, popups, flushMicrotasks, advanceTime };
}

test('MCP 内嵌面板真实协议握手：MCP Server 资源拉取与 ext-apps ui/initialize 秒连验证', async () => {
  const mcpServer = createConsoleMcpServer();
  const mcpClient = new Client({ name: 'antigravity-host-verify', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    mcpServer.connect(serverTransport),
    mcpClient.connect(clientTransport),
  ]);
  try {
    const resRead = await mcpClient.readResource({ uri: STABLE_HAKIMI_APP_URI });
    const html = resRead?.contents?.[0]?.text || '';
    assert.match(html, /<!doctype html>/i);

    const panel = bootEmbeddedMcpPanel(html, { respondInitialize: true, respondOpenBrowserTool: true });
    await panel.flushMicrotasks(12);
    assert.equal(panel.win.__catMcpConnected, true, '真实 ext-apps App 应完成 ui/initialize 秒连');
    assert.equal(panel.getEl('connectionAlert').hidden, true);
    assert.notEqual(panel.getEl('statusText').textContent, '正在连接…');
    assert.notEqual(panel.getEl('smTitle').textContent, '检测中');
  } finally {
    await Promise.allSettled([mcpClient.close(), mcpServer.close()]);
  }
});

test('MCP 内嵌面板 app.connect() 4s 硬超时与 🌐 独立 3s 解耦恢复：绝不永久卡在正在连接或锁死按钮', async () => {
  const html = buildMcpConsoleHtml();

  // 1) 模拟宿主未返回 ui/initialize 响应：4 秒内清理实例、更新顶栏/告警栏明确引导点击右上角 🌐
  const hangPanel = bootEmbeddedMcpPanel(html, { respondInitialize: false, respondOpenBrowserTool: false, allowPopup: false });
  await hangPanel.flushMicrotasks(6);
  await hangPanel.advanceTime(4050);

  assert.equal(hangPanel.win.__catMcpAppInstance, null, '握手超时后必须清理 __catMcpAppInstance');
  assert.equal(hangPanel.win.__catMcpReadyPromise, null, '握手超时后必须清理 __catMcpReadyPromise');
  assert.match(hangPanel.getEl('statusText').textContent, /内嵌通道未响应.*🌐/);
  assert.equal(hangPanel.getEl('smTitle').textContent, '离线');
  assert.equal(hangPanel.getEl('metricOnebot').textContent, '未知');
  assert.equal(hangPanel.getEl('metricOverviewRoleHint').textContent, '等待连接恢复');
  assert.equal(hangPanel.getEl('metricOverviewCostHint').textContent, '等待连接恢复');
  assert.equal(hangPanel.getEl('ovStatFfmpeg').textContent, '未知');
  assert.equal(hangPanel.getEl('connectionAlert').hidden, false);
  assert.match(hangPanel.getEl('connectionAlert').textContent, /客户端内嵌通道未响应.*🌐.*127\.0\.0\.1:/);

  // 点击右上角 🌐：不挂死在 queue / readyPromise，立即回退复制地址、弹 Toast 并恢复 disabled=false
  const openBtn = hangPanel.getEl('openExternalBrowser');
  const clickP = openBtn.click();
  await hangPanel.advanceTime(100);
  await clickP;
  assert.equal(openBtn.disabled, false, '右上角 🌐 按钮绝不能锁死在 disabled 状态');
  assert.ok(hangPanel.copiedTexts.some((u) => u.includes('127.0.0.1:')), '弹窗受阻时应自动复制本地桥接地址');
  assert.equal(hangPanel.getEl('consoleToast').hidden, false, '应显示 #consoleToast 提示条');
  assert.match(hangPanel.getEl('consoleToast').textContent, /127\.0\.0\.1:/, 'Toast 应包含明确的本地桥接可访问地址');

  // 2) 模拟 ui/initialize 已就绪但 3 个普通 API 占满队列且 callServerTool 卡死：🌐 仍走独立通道在 3s 内回退拉起窗口并解锁按钮
  const busyPanel = bootEmbeddedMcpPanel(html, { respondInitialize: true, respondOpenBrowserTool: false, allowPopup: true });
  await busyPanel.flushMicrotasks(10);
  busyPanel.win.parent.postMessage = () => {};
  void busyPanel.win.__catMcpApiCall('api/slow-1', 'GET');
  void busyPanel.win.__catMcpApiCall('api/slow-2', 'GET');
  void busyPanel.win.__catMcpApiCall('api/slow-3', 'GET');

  const openBtn2 = busyPanel.getEl('openExternalBrowser');
  const clickP2 = openBtn2.click();
  await busyPanel.advanceTime(3800);
  await clickP2;
  assert.equal(openBtn2.disabled, false, 'callServerTool 超时后 🌐 按钮必须在 3s 后解锁');
  assert.equal(busyPanel.popups.length, 1);
  assert.match(busyPanel.popups[0].url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
});

test('在线热更新零 mcpc 断连与平滑帧率防线：严禁杀掉在运行控制台 MCP 进程，热重启超时不销毁已握手实例，大面板统一走双原语 GPU Kawase', async () => {
  const usageSysSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/routes/usage-and-system.js'), 'utf8');
  const serverRuntimeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/bridge/console-server-runtime.js'), 'utf8');
  const lgJsSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/views/liquid-glass.js'), 'utf8');
  const lgCssSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');

  // 1) 严禁在热更新或桥接启动时对 agy-hakimipara_console 调用 RefreshMcpServers（否则宿主 mcpc 会杀掉承载当前面板的 stdio 进程引发 mcpc 报错）
  assert.doesNotMatch(usageSysSrc, /refreshConsoleMcpServer\s*\(/, '热更新严禁刷新控制台 MCP 以免打断 __catMcpReloadInPlace 原地自动打开');
  assert.doesNotMatch(usageSysSrc, /markPendingConsoleMcpRefresh\s*\(/);
  assert.doesNotMatch(serverRuntimeSrc, /consumePendingConsoleMcpRefresh\s*\(/, '桥接热重启严禁杀掉承载当前内嵌面板的控制台 MCP 进程');

  // 2) 模拟桥接热重启窗口期某次 /api/status 轮询超时：已握手成功的 __catMcpAppInstance 绝不能被销毁或二次发起 ui/initialize
  const html = buildMcpConsoleHtml();
  const panel = bootEmbeddedMcpPanel(html, { respondInitialize: true, respondOpenBrowserTool: true });
  await panel.flushMicrotasks(10);
  const liveAppBefore = panel.win.__catMcpAppInstance;
  assert.ok(liveAppBefore, '首轮 ui/initialize 应建立 __catMcpAppInstance');
  assert.equal(panel.win.__catMcpConnected, true);

  const origPost = panel.win.parent.postMessage;
  panel.win.parent.postMessage = () => {}; // 模拟桥接重启期间单次请求无响应超时
  let apiTimedOut = false;
  const pendingCall = panel.win.__catMcpApiCall('api/status', 'GET').catch((err) => {
    apiTimedOut = Boolean(err && err.code === 'MCP_TIMEOUT');
  });
  await panel.advanceTime(8500);
  await pendingCall;
  assert.equal(apiTimedOut, true, '单次 api/status 应在 8s 超时快速失败');
  assert.equal(panel.win.__catMcpAppInstance, liveAppBefore, '单次接口超时严禁销毁已握手的 __catMcpAppInstance');
  assert.equal(panel.win.__catMcpConnected, true, '已连接标志必须保持 true 以便后续 __catMcpReloadInPlace 原地重载无缝恢复');

  // 恢复通信后，无需二次 ui/initialize 即可直接正常调用接口
  panel.win.parent.postMessage = origPost;
  const recovered = await panel.win.__catMcpApiCall('api/status', 'GET');
  assert.equal(recovered?.ok, true, '桥接重启完成后复用原 MCP 通道立即恢复正常通信');

  // 3) 对齐 v3.4.5 丝滑帧率：内嵌面板不冻结 24fps 极光 WebGL，卡片/顶栏/胶囊统一走双原语 GPU Dual-Kawase (blur + saturate)，且无动态角度圆锥渐变软件重绘
  assert.doesNotMatch(lgJsSrc, /shouldPauseWebglLoop\(\)\s*\{[^}]*isEmbeddedClientPanel\(\)/, '内嵌面板不应把极光 WebGL 背景锁死在 0fps');
  assert.doesNotMatch(lgCssSrc, /conic-gradient\(\s*from\s+calc\(/, '严禁在 conic-gradient 起始角使用动态 CSS 变量触发每帧软件光栅化重绘');
  const rootStyle = panel.win.document.documentElement.style;
  for (const prop of ['--lg-card-filter', '--lg-bar-filter', '--lg-capsule-filter', '--lg-pill-filter']) {
    const val = rootStyle.getPropertyValue(prop);
    assert.match(val, /^blur\(\d+px\)\s+saturate\([^)]+\)$/, `${prop} 应为纯净双原语 GPU Dual-Kawase 硬件滤镜: ${val}`);
  }
  for (const prop of ['--lg-seg-droplet-filter', '--lg-thumb-filter']) {
    const val = rootStyle.getPropertyValue(prop);
    assert.ok(val.length > 0);
    assert.doesNotMatch(val, /url\(#lg-/, `内嵌面板 ${prop} 严禁挂载 SVG url(#lg-...) 滤镜: ${val}`);
  }
});

test('MCP 单文件合并 IIFE 防 TDZ 回归校验：真实 .lg-slider 提前升级与全量子页面直达启动均零 ReferenceError', async () => {
  const html = buildMcpConsoleHtml();
  const pages = [...new Set([...html.matchAll(/data-page="([a-z0-9-]+)"/gi)].map((m) => m[1]))];
  assert.ok(pages.length >= 15, '应解析出全部控制台子页面 data-page');

  for (const hash of ['', ...pages.map((p) => `#${p}`)]) {
    const panel = bootEmbeddedMcpPanel(html, { respondInitialize: true, respondOpenBrowserTool: true, initialHash: hash });
    await panel.flushMicrotasks(12);
    assert.equal(panel.win.__allViewsBootstrapped, true, `入口 ${hash || '(default)'} 必须完整执行完 16 个合并视图脚本且不因 TDZ 中断`);
    assert.equal(typeof panel.win.showConsoleToast, 'function', `入口 ${hash || '(default)'} 必须成功挂载 showConsoleToast`);
    assert.notEqual(panel.getEl('statusText').textContent, '正在连接…', `入口 ${hash || '(default)'} 首轮 refresh() 必须成功刷新状态栏`);
  }
});

test('v3.5.0-beta.13 OneBot 已连接自动收起、零跨页泄漏与全量二级页面单焦点分栏去臃肿校验', async () => {
  const html = buildMcpConsoleHtml();
  const panel = bootEmbeddedMcpPanel(html, { respondInitialize: true, respondOpenBrowserTool: true, initialHash: '#onboarding' });
  await panel.flushMicrotasks(14);

  // 1) 首轮 /api/status 返回 onebot.connected === true 后，onboarding 页必须自动收起 #section-onboarding-step2
  panel.win.notifyOnebotLiveConnected(true);
  assert.equal(panel.getEl('section-onboarding-status').hidden, false, '机器人接入页状态头应显示');
  assert.equal(panel.getEl('section-onboarding-step2').hidden, true, 'OneBot 已连接后连接配置大卡片必须自动收起');
  assert.equal(panel.getEl('obStatusEditBtn').hidden, false);
  assert.equal(panel.getEl('obStatusEditBtn').textContent, '修改连接');

  // 手动点开「1 连接设置」分栏应正常展开，且随后切换到「群聊与白名单」(sessions) 或「运行总览」(overview) 时严禁跨页泄漏
  panel.win.setOnboardingSubTab('section-onboarding-step2');
  assert.equal(panel.getEl('section-onboarding-step2').hidden, false, '手动切到连接设置分栏时应展开');

  panel.win.setConsolePage('sessions', { updateHash: false });
  await panel.flushMicrotasks(10);
  for (const obId of ['obJumpNav', 'section-onboarding-status', 'section-onboarding-step2', 'section-onboarding-launcher', 'section-onboarding-wechat-dual', 'section-onboarding-checklist']) {
    assert.equal(panel.getEl(obId).hidden, true, `在 sessions 页上 ${obId} 严禁跨页泄漏`);
  }

  // 2) 二级页面单焦点分栏去臃肿：sessions / operations / access / bilibili / douyin / memory / social-v2
  assert.equal(panel.getEl('section-whitelist-hub').hidden, false);
  assert.equal(panel.getEl('section-sessions').hidden, false);
  assert.equal(panel.getEl('wlSaveBar').hidden, false);
  assert.equal(panel.getEl('section-sessions-v2-tools').hidden, true, 'sessions 默认分栏应隐藏工具调用记录抽屉卡');
  panel.win.revealSectionInSubTabs('sessions', 'section-sessions-v2-tools');
  assert.equal(panel.getEl('section-whitelist-hub').hidden, true);
  assert.equal(panel.getEl('section-sessions').hidden, true);
  assert.equal(panel.getEl('wlSaveBar').hidden, true);
  assert.equal(panel.getEl('section-sessions-v2-tools').hidden, false);

  panel.win.setConsolePage('operations', { updateHash: false });
  assert.equal(panel.getEl('section-doctor').hidden, false);
  assert.equal(panel.getEl('section-test-send').hidden, true);
  assert.equal(panel.getEl('section-maintenance').hidden, true);
  assert.equal(panel.getEl('section-extensions').hidden, true);
  panel.win.revealSectionInSubTabs('operations', 'section-test-send');
  assert.equal(panel.getEl('section-doctor').hidden, true);
  assert.equal(panel.getEl('section-test-send').hidden, false);

  panel.win.setConsolePage('access', { updateHash: false });
  assert.equal(panel.getEl('section-remote-task').hidden, false);
  for (const accId of ['section-join-requests', 'section-bot-permissions', 'section-security', 'section-token', 'section-generic-channel']) {
    assert.equal(panel.getEl(accId).hidden, true, `access 默认只展示单焦点分栏，${accId} 应隐藏`);
  }

  panel.win.setConsolePage('bilibili', { updateHash: false });
  assert.equal(panel.getEl('section-bili-auth').hidden, false);
  assert.equal(panel.getEl('section-bili-config').hidden, false);
  assert.equal(panel.getEl('section-bili-roam').hidden, true);
  assert.equal(panel.getEl('section-bili-test-dm').hidden, true);
  assert.equal(panel.getEl('section-bili-test-video').hidden, true);

  panel.win.setConsolePage('douyin', { updateHash: false });
  assert.equal(panel.getEl('section-douyin-browser').hidden, false);
  assert.equal(panel.getEl('section-douyin-now').hidden, false);
  assert.equal(panel.getEl('section-douyin-config').hidden, false);
  assert.equal(panel.getEl('section-douyin-social').hidden, true);
  assert.equal(panel.getEl('section-douyin-report').hidden, true);

  panel.win.setConsolePage('memory', { updateHash: false });
  assert.equal(panel.getEl('section-sqlite-memory').hidden, false, '长期记忆页默认直达猫的记忆档案库');
  assert.equal(panel.getEl('section-shared-memory').hidden, true);
  assert.equal(panel.getEl('section-semantic-aux').hidden, true);

  panel.win.setConsolePage('social-v2', { updateHash: false });
  assert.equal(panel.getEl('section-v2-factcheck').hidden, true, '发言模式默认分栏不应堆叠求真卡');
  assert.equal(panel.getEl('section-v2-trpg').hidden, true, '发言模式默认分栏不应堆叠骰娘卡');
  panel.win.revealSectionInSubTabs('social-v2', 'section-v2-trpg');
  assert.equal(panel.getEl('section-v2-factcheck').hidden, false);
  assert.equal(panel.getEl('section-v2-trpg').hidden, false);

  // 3) v3.5.0-beta.14 侧边栏零截断双行品牌头与运行总览 Bento 紧凑排布校验
  assert.match(html, /class="brand-sub-row"[^>]*>[\s\S]*?id="brandVerBadge"/, '版本号胶囊应下沉至品牌副标题行以避免侧边栏主标题截断');
  assert.match(html, /<section id="section-silent" data-page="overview" class="card">/, '静默开关应移除 span-all 以便与反馈卡双栏并排');
  assert.match(html, /<section id="section-feedback" data-page="overview" class="card">/, '反馈交流卡应移除 span-all 以便与静默开关双栏并排');
  const lgCssSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/styles/liquid-glass.css'), 'utf8');
  assert.match(lgCssSrc, /#section-engine\s*\{\s*order:\s*2;/, '首页模型与思考强度应通过 CSS Grid order 紧随实时监控置顶');

  // 4) v3.5.0-beta.15 Apple 空间同向二级切换引擎：正反方向矢量、跨档跨度放大、计时回收与 Chromium backdrop-filter 防闪烁保护
  const fwd = panel.win.resolveTabDirection(['a', 'b', 'c', 'd'], 'a', 'd');
  assert.equal(fwd.dir, 1);
  assert.equal(fwd.span, 3);
  const bwd = panel.win.resolveTabDirection(['a', 'b', 'c', 'd'], 'c', 'b');
  assert.equal(bwd.dir, -1);
  assert.equal(bwd.span, 1);

  panel.win.setConsolePage('operations', { updateHash: false });
  panel.win.applyPageSubTab('operations', 'section-doctor', { animate: false });
  panel.win.applyPageSubTab('operations', 'section-extensions', { animate: true });
  const extSec = panel.getEl('section-extensions');
  assert.equal(extSec.classList.contains('is-lg-tab-enter'), true, '向右跨 3 档切入应挂载 .is-lg-tab-enter');
  assert.equal(extSec.style.getPropertyValue('--lg-tab-dir'), '1');
  assert.equal(extSec.style.getPropertyValue('--lg-tab-shift'), '20px', '跨 3 档位移动量应放大至 20px');

  panel.win.applyPageSubTab('operations', 'section-test-send', { animate: true });
  const sendSec = panel.getEl('section-test-send');
  assert.equal(sendSec.classList.contains('is-lg-tab-enter'), true, '向左回切应重新挂载 .is-lg-tab-enter');
  assert.equal(sendSec.style.getPropertyValue('--lg-tab-dir'), '-1');
  assert.equal(sendSec.style.getPropertyValue('--lg-tab-shift'), '-17px', '向左跨 2 档位移应为负向 -17px');

  await panel.advanceTime(420);
  assert.equal(sendSec.classList.contains('is-lg-tab-enter'), false, '过渡完成后应自动卸载动画类名保持静止态零开销');
  assert.equal(sendSec.style.getPropertyValue('--lg-tab-shift'), '');

  const cardEnterBlock = lgCssSrc.match(/@keyframes\s+lgTabCardEnter\s*\{[\s\S]*?\n  \}/)?.[0] || '';
  assert.ok(cardEnterBlock.length > 0, '必须声明 lgTabCardEnter 关键帧');
  assert.doesNotMatch(cardEnterBlock, /filter:\s*blur/, '顶层玻璃卡根节点严禁直接叠加 filter:blur 以免打断 backdrop-filter');
  assert.match(lgCssSrc, /@keyframes\s+lgTabOpticalFocus/, '内部子层应独立执行光学焦平面凝结对焦');
  assert.match(lgCssSrc, /@keyframes\s+lgTabCausticSweep/, '玻璃卡入场应联动同向焦散高光掠影');

  // 5) v3.5.0-beta.16 左侧一级导航 (#mainNav) 液态玻璃弹簧胶囊与纵向同频空间切页校验
  assert.equal(panel.getEl('mainNav').classList.contains('has-lg-nav-thumb'), true, '左侧一级导航应挂载纵向液态滑块');
  const downNav = panel.win.resolvePrimaryNavDirection('overview', 'sessions');
  assert.equal(downNav.dirY, 1, '从运行总览切向下方群聊与白名单应为正向 dirY=1');
  assert.ok(downNav.span >= 6);
  const upNav = panel.win.resolvePrimaryNavDirection('operations', 'live');
  assert.equal(upNav.dirY, -1, '从底部调试与运维回切上方实时围观应为负向 dirY=-1');
  assert.ok(upNav.span >= 10);

  panel.win.setConsolePage('overview', { updateHash: false });
  panel.win.setConsolePage('operations', { updateHash: false });
  const activeOpsCard = panel.getEl('section-test-send');
  assert.equal(activeOpsCard.classList.contains('is-stagger-pop'), true);
  assert.ok(parseInt(activeOpsCard.style.getPropertyValue('--lg-page-shift-y'), 10) > 0, '向下切页入场位移应为正向自下而上滑入');

  panel.win.setConsolePage('live', { updateHash: false });
  const liveCard = panel.getEl('section-live');
  assert.equal(liveCard.classList.contains('is-stagger-pop'), true);
  assert.ok(parseInt(liveCard.style.getPropertyValue('--lg-page-shift-y'), 10) < 0, '向上回切入场位移应为负向自上而下滑入');

  await panel.advanceTime(300);
  assert.equal(liveCard.classList.contains('is-stagger-pop'), false, '一级切页过渡结束后应清空类名保持静止零开销');
  assert.equal(liveCard.style.getPropertyValue('--lg-page-shift-y'), '');
  assert.match(lgCssSrc, /#mainNav\.has-lg-nav-thumb\s+\.lg-nav-thumb/, '样式表应声明左侧一级导航液态滑块胶囊');
  assert.match(lgCssSrc, /@keyframes\s+lgPageGhostExit/, '样式表应声明一级切页纵向离场交叠消融关键帧');

  // 6) v3.5.0-beta.17 GPT 模型彻底过滤、滑动物理光谱色散恢复与模态弹窗弹簧衔接校验
  assert.equal(panel.win.document.documentElement.style.getPropertyValue('--lg-disp-gain').length > 0, true, '根元素必须导出 --lg-disp-gain 色散增益变量');
  assert.match(lgCssSrc, /\.lg-lens-slider\.is-active\s+\.lg-lens-mirror\s*\{[\s\S]*?drop-shadow/, '范围滑块滑动时水滴内放大轨道必须呈现 RGB 红青双通道色散分离');
  assert.match(lgCssSrc, /@keyframes\s+lgModalSpringIn/, '模态弹窗应挂载苹果触发点锚定弹簧绽放关键帧');
  assert.match(lgCssSrc, /\.modal-overlay\.is-closing/, '模态弹窗关闭应执行无阻塞丝滑消融退场');
  const modelsJsSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/views/models.js'), 'utf8');
  assert.match(modelsJsSrc, /rawLow\.includes\('gpt-oss'\)/, '前端模型工坊必须彻底拦截已下线的 GPT 模型');

  // 7) v3.5.0-beta.18 Apple iOS 26 零底影清透水晶滑块 + 曲边掠过标题斯涅尔折射与 RGB 文字色散引擎校验
  assert.equal(typeof panel.win.__lgSyncDropletLens, 'function', '内嵌面板必须就绪导出 __lgSyncDropletLens 曲边标题折射色散透镜接口');
  assert.equal(typeof panel.win.__lgDropletTextOptics?.computeScales, 'function');
  const scales0 = panel.win.__lgDropletTextOptics.computeScales();
  assert.ok(scales0.b > scales0.g && scales0.g > scales0.r && scales0.delta > 3, '默认色散参数下 R/G/B 三通道位移比例必须阶梯分离');
  assert.match(lgCssSrc, /#mainNav\.has-lg-nav-thumb\s+\.nav-item\[data-spring-pressed="1"\][\s\S]*?box-shadow:\s*none\s*!important/, '侧边栏滑轨项不得残留按压底框阴影');
  assert.match(lgCssSrc, /#mainNav\.has-lg-nav-thumb\.is-nav-live\s+\.lg-nav-thumb\s*\{([^}]*)\}/, '侧边栏拖拽/飞行态必须声明 Crystal 清透规则');
  const navLiveRule = lgCssSrc.match(/#mainNav\.has-lg-nav-thumb\.is-nav-live\s+\.lg-nav-thumb\s*\{([^}]*)\}/)?.[1] || '';
  assert.doesNotMatch(navLiveRule, /\n\s*0\s+\d+px\s+\d+px/, '侧边栏滑块拖拽态严禁在玻璃下方投射浑浊外阴影（接触阴影全部折射入 inset 内环）');
  const segLiveRule = lgCssSrc.match(/:root:not\(\[data-theme="dark"\]\)\s+\.has-lg-thumb\.is-droplet-live\s+\.lg-seg-thumb\s*\{([^}]*)\}/)?.[1] || '';
  assert.ok(segLiveRule.length > 0);
  assert.doesNotMatch(segLiveRule, /\n\s*0\s+\d+px\s+\d+px/, '分段滑块拖拽/飞跃态严禁在玻璃下方投射浑浊外阴影');

  // 8) v3.5.0-beta.19 发言模式滑轨固定置顶零消失跳变 + 横向滑动零强制重排与纯合成器面板切换防卡顿校验
  const tabsPos = html.indexOf('id="v2MainTabs"');
  const wakePanelPos = html.indexOf('id="v2PanelWake"');
  const ohCardPos = html.indexOf('id="v2PromptOverheadCard"');
  const presetPos = html.indexOf('class="quota-preset-bar"');
  assert.ok(tabsPos > 0 && wakePanelPos > tabsPos && ohCardPos > wakePanelPos && presetPos > ohCardPos, '发言模式 #v2MainTabs 必须固定置顶于 #v2PanelWake 之上，且开销仪表与预设墙归入唤醒子面板内部平滑切换');
  assert.doesNotMatch(lgCssSrc, /#section-social-v2\[data-active-v2-tab\]:not\(\[data-active-v2-tab="wake"\]\)\s*>\s*#v2PromptOverheadCard/, '不得再用 display:none 瞬时抽空滑轨上方的顶部区块');
  const panelEnterBlock = lgCssSrc.match(/@keyframes\s+lgTabPanelEnter\s*\{[\s\S]*?\n  \}/)?.[0] || '';
  assert.ok(panelEnterBlock.length > 0);
  assert.doesNotMatch(panelEnterBlock, /filter:\s*blur/, '重型内嵌子面板入场关键帧严禁执行逐帧高斯模糊重绘');

  // 9) v3.5.0-beta.20 黑话词库 500 词条与猫猫形象 36 缩略图大数据量切栏帧率防线校验
  assert.doesNotMatch(lgCssSrc, /section\.card\.is-lg-tab-enter\s*>\s*\*:not\(\.ms-lg-thumb\)/, '大卡片入场严禁对全量内部子层（如 36 张表情网格或 500 行黑话表）施加逐帧高斯模糊');
  assert.doesNotMatch(lgCssSrc, /section\.card\.is-stagger-pop\s*>\s*\*:not\(\.ms-lg-thumb\)/, '一级切页入场严禁对大数据量子层施加逐帧高斯模糊');
  assert.match(lgCssSrc, /\.slang-table\s+tbody\s+tr\s*\{[\s\S]*?content-visibility:\s*auto/, '黑话词库长表格行必须开启 content-visibility:auto 视口虚拟化');
  assert.match(lgCssSrc, /\.sticker-mgr-card\s*\{[\s\S]*?content-visibility:\s*auto/, '猫猫形象表情网格卡片必须开启 content-visibility:auto 视口虚拟化');
  const slangJsSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/views/slang-security.js'), 'utf8');
  assert.match(slangJsSrc, /__slangRenderedSig\[status\]\s*===\s*sig/, '黑话词库切栏必须命中签名缓存免除数千节点 innerHTML 同步重建');
  const personaJsSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/views/persona.js'), 'utf8');
  assert.match(personaJsSrc, /setTimeout\(runPanelHydration,\s*190\)/, '猫猫形象切换到重型子面板时必须错峰至 190ms 滑块着陆后拉取挂载');

  // 10) v3.5.0-beta.21 全站二级菜单液态滑块 100% 对齐侧边栏 Crystal 清透曲边色散 + 长期记忆/实时围观防卡顿校验
  assert.match(lgCssSrc, /\.has-lg-thumb\.is-droplet-live\s+\.lg-seg-thumb::before[\s\S]*?opacity:\s*0\s*!important/, '二级菜单滑块按压/拖拽/飞跃期间必须瞬间消融 ::before 乳白底霜层');
  assert.match(lgCssSrc, /:root:not\(\[data-theme="dark"\]\)\s+\.v2-main-tabs\.has-lg-thumb\s+\.v2-main-tab:hover:not\(\.is-active\)[\s\S]*?background:\s*transparent\s*!important/, '二级菜单滑块下方严禁出现高优先级白色悬停底框或 scale(1.03) 跳变');
  for (const secBarId of ['personaMainTabs', 'v2MainTabs', 'slangMainTabs', 'memMainTabs', 'obModeTabs', 'liveViewModeGroup', 'sessKindTabs', 'sessFilterTabs', 'v2OpTabs', 'accessJumpNav', 'opsJumpNav']) {
    const barEl = panel.win.document.getElementById(secBarId);
    assert.ok(barEl && barEl.__lgSeg, `二级菜单滑轨 #${secBarId} 必须在启动时完成 Liquid Glass 水滴控制器挂载`);
  }
  assert.match(lgCssSrc, /\.mem-member-item\s*\{\s*content-visibility:\s*auto/, '长期记忆群友列表项必须开启 content-visibility:auto 视口虚拟化');
  assert.match(lgCssSrc, /#memPaneAffection\s+tbody\s+tr\s*\{[\s\S]*?content-visibility:\s*auto/, '长期记忆好感度表格行必须开启 content-visibility:auto 视口虚拟化');
  assert.match(lgCssSrc, /#liveTimeline\s+\.live-turn:not\(\.is-running\)\s*\{[\s\S]*?content-visibility:\s*auto/, '实时围观历史轮次卡片必须开启 content-visibility:auto 视口虚拟化并保留 .is-running 实时滚底精度');
  const memJsSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/views/memory.js'), 'utf8');
  assert.match(memJsSrc, /ensureMemProfileListDelegation\(profList\)/, '长期记忆成员列表必须采用单事件委托取代逐项重复绑定');
  assert.match(memJsSrc, /profList\.__memRenderedSig\s*===\s*nextSig/, '长期记忆成员列表必须具备签名比对跳过无变更 innerHTML 重建');
  assert.match(memJsSrc, /runMemTopTabLoader\(tab\);\s*\},\s*190\)/, '长期记忆二级子面板切换应支持 190ms 滑块着陆后错峰拉取与 30s 新鲜度缓存');
  const liveJsSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/views/live.js'), 'utf8');
  assert.match(liveJsSrc, /__liveOutcomeCountsRaf\s*=\s*requestAnimationFrame\(flushLiveOutcomeCounts\)/, '实时围观流式高频统计更新应合并为每帧单次 rAF 刷新');

  // 11) v3.5.0-beta.22 Apple iOS 26 停驻态清透玻璃内嵌槽 (RestingInset) 零白瓷块校验
  assert.match(lgCssSrc, /#mainNav\.has-lg-nav-thumb:not\(\.is-nav-live\)\s+\.lg-nav-thumb\s*\{[\s\S]*?rgba\(37,\s*99,\s*235,\s*0\.095\)/, '侧边栏滑块停驻态必须为清透微蓝玻璃内嵌槽而非不透明白块');
  assert.match(lgCssSrc, /:root:not\(\[data-theme="dark"\]\)\s+\.ms-lg-thumb::before\s*\{\s*background:\s*linear-gradient\(\s*180deg,\s*rgba\(37,\s*99,\s*235,\s*0\.095\)/, '二级分段与思考强度滑块停驻态不得再使用 0.92 不透明白色填充');
  assert.match(lgCssSrc, /\.has-lg-thumb:not\(\.is-pressing\):not\(\.is-dragging\):not\(\.is-droplet-live\)\s+\.lg-seg-thumb::after\s*\{\s*opacity:\s*0;/, '滑块静止停驻态必须休眠边缘菲涅尔亮环，仅在触控/滑行时隆起为透镜');

  // 12) v3.5.0-beta.23 & beta.24 范围滑块与拨杆开关静止通透水珠四边 2px 几何居中 + Apple 370ms 零克隆双面弹簧分页校验
  assert.match(lgCssSrc, /\.lg-lens-mirror\s*\{\s*opacity:\s*clamp\(0\.72,/, '范围滑块静止态必须透出内部折射轨道分界线而非实心白漆遮盖');
  assert.match(lgCssSrc, /:root:not\(\[data-theme="dark"\]\)\s+\.lg-lens-thumb::before\s*\{[\s\S]*?rgba\(232,\s*243,\s*255,\s*0\.16\)/, '范围滑块静止表层必须为低雾高透冰晶渐变而非 #ffffff 实心白块');
  assert.match(lgCssSrc, /\.v2-switch\s+span::after,[\s\S]*?box-sizing:\s*border-box\s*!important;/, '拨杆开关伪元素圆钮必须显式声明 box-sizing:border-box 以防 1px 边框把圆球挤向右下角');
  assert.match(lgCssSrc, /:root:not\(\[data-theme="dark"\]\)\s+\.v2-switch:not\(\.is-toggle-pressing\):not\(\.is-toggle-dragging\)\s+span::after[\s\S]*?rgba\(255,\s*255,\s*255,\s*0\.24\)/, '拨杆开关静止圆钮中心必须为高透水珠而非 0.94+ 实心白球');
  assert.match(lgCssSrc, /\.v2-switch\.is-toggle-pressing\s+span::after,[\s\S]*?rgba\(0,\s*216,\s*255,/, '拨杆开关按压/拖拽态必须在真实圆钮 span::after 上呈现零外影红青光谱色散');
  assert.match(lgCssSrc, /--lg-ios-pager-spring:\s*linear\(/, '二级菜单下方内容面板必须接入 17 点采样 Apple 临界阻尼弹簧曲线');
  assert.match(lgCssSrc, /@keyframes\s+lgTabPopExit/, '二级菜单离场面板必须启用 popLayout 原地脱流平滑滑出关键帧');
  assert.equal(typeof panel.win.applySubTabDragTug, 'function', '二级菜单拖拽滑块时必须导出下方内容面板跟手阻尼牵引接口');
  assert.equal(typeof panel.win.flushActiveSubTabExits, 'function', '一级切页前必须支持瞬清在途二级脱流退场面板防跨页残留');

  // 13) v3.5.0-beta.25 110ms/330ms 非对称成形消融弹簧、滞后 gelSpring、outerContour 微暗边与拨杆 1.68×1.52 扁椭球轨道折射校验
  assert.match(lgCssSrc, /\.lg-droplet-lens::before\s*\{[\s\S]*?conic-gradient\(\s*from\s+132deg,/, '前景水滴透镜必须挂载 1px 各向异性 outerContour 背光微暗边');
  assert.match(lgCssSrc, /\.v2-switch\s*>\s*\.lg-toggle-lens\s*\{[\s\S]*?\.lg-toggle-mirror\s*\{/, '拨杆开关必须支持按压扁椭球内部轨道折射镜像层');
  assert.ok(panel.getEl('mainNav').__lgNav, '内嵌面板左侧一级导航 #mainNav 必须暴露非对称弹簧控制器 __lgNav');

  // 14) v3.5.0-beta.26 (P1) 顶栏胶囊簇、35px 滚动边缘渐进模糊与反嵌套双层 backdrop-filter 校验
  assert.ok(panel.getEl('lgScrollEdgeTop'), '内嵌面板必须渲染 #lgScrollEdgeTop 35px 滚动边缘渐进遮罩层');
  assert.equal(typeof panel.win.__lgScrollEdge?.sync, 'function', '内嵌面板必须初始化 __lgScrollEdge 被动滚动观察器');
  assert.match(lgCssSrc, /\.lg-capsule-group\s*\{/, '内嵌面板样式必须包含顶栏 .lg-capsule-group 胶囊簇');
  assert.match(lgCssSrc, /\.v2-switch:not\(\.is-toggle-pressing\):not\(\.is-toggle-dragging\)\s+span::after\s*\{\s*backdrop-filter:\s*none\s*!important;/, '静止态开关圆钮与卡片内嵌控件必须剥离双层 backdrop-filter');

  // 15) v3.5.0-beta.27 (P2-1 ~ P2-5) 连续滑块非对称弹簧与 outerContour、锚定弹层溶解、胶囊悬浮水滴、胶囊 Toast、搜索玻璃高亮与列表 16px 边缘渐隐校验
  assert.equal(typeof panel.win.__lgPopover?.open, 'function', '内嵌面板必须导出 __lgPopover 触发源锚定 145ms 弹层溶解控制器');
  assert.equal(typeof panel.win.__lgCapsuleHover?.scan, 'function', '内嵌面板必须导出 __lgCapsuleHover 顶栏胶囊簇共享悬浮高光水滴控制器');
  assert.equal(typeof panel.win.__lgInternalScrollMask?.syncElement, 'function', '内嵌面板必须导出 __lgInternalScrollMask 内部列表 16px 边缘渐隐观察器');
  assert.equal(typeof panel.win.__lgAnimateSaveBarFlag, 'function', '内嵌面板必须导出 __lgAnimateSaveBarFlag 底部保存栏平滑下沉退场控制器');
  assert.match(lgCssSrc, /\.lg-lens-refract::after\s*\{[\s\S]*?conic-gradient\(\s*from\s+132deg,/, '内嵌面板连续滑块必须包含 1px outerContour 各向异性微暗边');
  assert.match(lgCssSrc, /\.search-results\s*>\s*\.lg-search-hl\s*\{/, '内嵌面板全局搜索结果必须包含 .lg-search-hl 滑动玻璃高亮层样式');

  // 16) v3.5.0-beta.28 (P3-1 ~ P3-5) 悬浮会话抽屉、同心圆角令牌、触点 240ms 余晖、黑话超椭圆冰晶复选框与壁纸可读性护栏校验
  assert.equal(html.includes('html.light'), false, '单文件内嵌面板不得残留任何失效的 html.light 选择器');
  assert.match(panel.win.__lgInternalScrollMask.selector, /\.sess-drawer-body/, '内嵌面板 16px 边缘渐隐必须覆盖悬浮会话详情抽屉体');
  assert.match(lgCssSrc, /--lg-r-card-inner:\s*14px;/, '内嵌面板样式必须包含同心几何圆角令牌');
  assert.match(lgCssSrc, /input\[type="checkbox"\]:is\(\[data-slang-select\],\s*#slangCandidateSelectAll,\s*#slangConfirmedSelectAll,\s*#slangRejectedSelectAll\):indeterminate::after/, '内嵌面板样式必须包含黑话多选框与半选横杠样式');
  assert.match(lgCssSrc, /html\[data-has-custom-bg="1"\]:not\(\[data-theme="dark"\]\):not\(\[data-theme-variant\^="google-"\]\)/, '内嵌面板样式必须包含自定义壁纸可读性护栏');

  // 17) v3.5.0-beta.29 (P4-1 ~ P4-5) 裸 details 弹性箭头、窄屏横向导航渐隐、水晶进度灯管、输入双层聚焦晕与激活行指示柱校验
  assert.equal(typeof panel.win.__lgHorizontalScrollMask?.syncElement, 'function', '内嵌面板必须导出 __lgHorizontalScrollMask 窄窗口横向导航渐隐观察器');
  assert.match(lgCssSrc, /details:not\(\.settings-group\):not\(\.live-block-thinking\):not\(\.live-tool-card\)\s*>\s*summary::after/, '内嵌面板必须包含全站裸 details 右侧弹性旋转矢量箭头样式');
  assert.match(lgCssSrc, /tr\.sess-row\.is-active\s*>\s*td:first-child,[\s\S]*?box-shadow:\s*inset\s+3px\s+0\s+0\s+var\(--accent\);/, '内嵌面板必须包含激活行与已勾选行 3px 指示柱样式');

  // 18) v3.5.0-beta.30 (P5-1 ~ P5-4) 光学三档预设、主题上传舱磁吸、系统减透明度/高对比省电联动与静态状态导光珠校验
  assert.ok(panel.getEl('lgTunerPresets'), '内嵌面板光学实验室必须渲染 #lgTunerPresets 三档材质预设组');
  assert.equal(typeof panel.win.__lgOptics?.applyPreset, 'function', '内嵌面板必须导出 __lgOptics.applyPreset 一键材质切换接口');
  assert.equal(panel.win.__lgOptics.getActivePreset(), 'regular', '内嵌面板初始光学材质预设应为 regular');
  assert.match(lgCssSrc, /@media\s*\(prefers-contrast:\s*more\)\s*\{/, '内嵌面板样式必须包含 prefers-contrast: more 系统高对比度适配');

  // 19) v3.5.0-beta.31 Apple iOS 26 宽胶囊滑块开关、黑话快捷开关首屏即时生成与跨模块配置同步校验
  assert.equal(typeof panel.win.__lgToggleEngine?.syncInput, 'function', '内嵌面板必须导出 __lgToggleEngine.syncInput 弹簧同步接口');
  assert.equal(typeof panel.win.syncV2HubSlangCfg, 'function', '内嵌面板必须导出 syncV2HubSlangCfg 跨模块黑话开关同步接口');
  const slangQuickBox = panel.getEl('slangQuickSwitches');
  assert.ok(slangQuickBox, '内嵌面板必须包含 #slangQuickSwitches 黑话快捷开关容器');
  const slangFeatMatches = slangQuickBox.innerHTML.match(/data-feat-toggle="/g) || [];
  assert.equal(slangFeatMatches.length, 4, '内嵌面板启动时 #slangQuickSwitches 必须即时生成全部 4 项黑话快捷胶囊滑块');
  panel.win.syncV2HubSlangCfg({ enabled: true, autoExtract: false, autoResearch: true, autoConfirm: false });
  assert.match(slangQuickBox.innerHTML, /data-feat-toggle="slangInject"\s+checked/, '黑话配置同步后 slangInject 滑块必须切换为 checked');
  assert.match(slangQuickBox.innerHTML, /data-feat-toggle="slangResearch"\s+checked/, '黑话配置同步后 slangResearch 滑块必须切换为 checked');
  assert.match(lgCssSrc, /label\.v2-switch\s*\{[\s\S]*?width:\s*48px;[\s\S]*?height:\s*26px;/, '内嵌面板样式必须包含 48×26 Apple 宽胶囊滑块尺寸');

  // 20) v3.5.0-beta.32 ~ beta.34 去白雾真水晶折射、Clear 3px 与 Crystal 0px 全透档在内嵌 OOPIF 面板下的低雾度 Dual-Kawase 联动校验
  assert.equal(panel.win.document.documentElement.dataset.opticsPreset, 'regular');
  assert.match(panel.win.document.documentElement.style.getPropertyValue('--lg-card-filter'), /^blur\(8px\)\s+saturate\(/, '内嵌面板 Regular 档卡片应降至 8px 低雾度硬件模糊');
  panel.win.__lgOptics.applyPreset('clear', { skipRemote: true });
  assert.equal(panel.win.document.documentElement.dataset.opticsPreset, 'clear');
  assert.match(panel.win.document.documentElement.style.getPropertyValue('--lg-card-filter'), /^blur\(5px\)\s+saturate\(/, '内嵌面板 Clear 档（第 2 档）卡片应切换为 5px 柔透硬件模糊');
  panel.win.__lgOptics.applyPreset('prism', { skipRemote: true });
  assert.equal(panel.win.document.documentElement.dataset.opticsPreset, 'prism');
  assert.match(panel.win.document.documentElement.style.getPropertyValue('--lg-card-filter'), /^blur\(3px\)\s+saturate\(/, '内嵌面板 Prism 档（第 3 档）卡片应切换为 3px 高透棱镜硬件模糊');
  panel.win.__lgOptics.applyPreset('crystal', { skipRemote: true });
  assert.equal(panel.win.document.documentElement.dataset.opticsPreset, 'crystal');
  assert.match(panel.win.document.documentElement.style.getPropertyValue('--lg-card-filter'), /^blur\(0px\)\s+saturate\(/, '内嵌面板 Crystal 全透档卡片应切换为 0px 零雾度全透硬件滤镜');
  panel.win.__lgOptics.applyPreset('regular', { skipRemote: true });

  // 21) v3.5.0-beta.36 主题设置面板「背景虚化」与「背景遮罩浓度」分项及一键恢复默认校验
  const blurRange = panel.getEl('customBgBlurRange');
  const scrimRange = panel.getEl('customBgScrimRange');
  const blurResetBtn = panel.getEl('customBgBlurResetBtn');
  const scrimResetBtn = panel.getEl('customBgScrimResetBtn');
  const paramsResetBtn = panel.getEl('customBgParamsResetBtn');
  assert.ok(blurRange && scrimRange && blurResetBtn && scrimResetBtn && paramsResetBtn, '主题设置必须包含背景虚化/遮罩浓度分项与总体恢复默认按钮');
  assert.equal(blurResetBtn.hidden, true, '初始默认 0 px 时单行虚化重置按钮应隐藏');
  assert.equal(scrimResetBtn.hidden, true, '初始默认 28% 时单行遮罩重置按钮应隐藏');
  assert.equal(paramsResetBtn.disabled, true, '初始全为默认值时总体恢复默认按钮应禁用');

  blurRange.value = '14';
  blurRange.dispatchEvent({ type: 'input' });
  scrimRange.value = '56';
  scrimRange.dispatchEvent({ type: 'input' });
  assert.equal(blurResetBtn.hidden, false);
  assert.equal(scrimResetBtn.hidden, false);
  assert.equal(paramsResetBtn.disabled, false);
  assert.equal(panel.win.document.documentElement.style.getPropertyValue('--custom-bg-blur'), '14px');
  assert.equal(panel.win.document.documentElement.style.getPropertyValue('--custom-bg-scrim-alpha'), '0.56');

  // 单项恢复默认：仅恢复背景虚化为 0 px，遮罩浓度保持 56%
  await blurResetBtn.click();
  assert.equal(blurRange.value, '0');
  assert.equal(panel.getEl('customBgBlurVal').textContent, '0 px');
  assert.equal(blurResetBtn.hidden, true);
  assert.equal(scrimRange.value, '56');
  assert.equal(paramsResetBtn.disabled, false);

  // 一键恢复默认：同时将背景虚化与遮罩浓度恢复为 0 px / 28%
  blurRange.value = '9';
  blurRange.dispatchEvent({ type: 'input' });
  await paramsResetBtn.click();
  assert.equal(blurRange.value, '0');
  assert.equal(scrimRange.value, '28');
  assert.equal(panel.getEl('customBgScrimVal').textContent, '28%');
  assert.equal(panel.win.document.documentElement.style.getPropertyValue('--custom-bg-blur'), '0px');
  assert.equal(panel.win.document.documentElement.style.getPropertyValue('--custom-bg-scrim-alpha'), '0.28');
  assert.equal(blurResetBtn.hidden, true);
  assert.equal(scrimResetBtn.hidden, true);
  assert.equal(paramsResetBtn.disabled, true);

  // 22) v3.5.0-beta.38 主题面板液态玻璃化与顶栏 💧 光学实验室 / 🎨 主题设置互斥自动收起校验
  assert.match(
    lgCssSrc,
    /:is\(#bgSettingsPopover,\s*\.lg-tuner-pop\)\s*\{[\s\S]*?border-radius:\s*24px;[\s\S]*?border-color:\s*transparent\s*!important;/,
    '主题与界面设置浮层必须与光学实验室同步升级为 24px 无白边真液态玻璃浮层'
  );
  const tunerBtnEl = panel.getEl('lgTunerBtn');
  const tunerPopEl = panel.getEl('lgTunerPop');
  const tunerCloseEl = panel.getEl('lgTunerClose');
  const themeBtnEl = panel.getEl('simpleModeToggle');
  const bgPopEl = panel.getEl('bgSettingsPopover');
  assert.ok(tunerBtnEl && tunerPopEl && tunerCloseEl && themeBtnEl && bgPopEl);

  // 先打开 💧 液态光学实验室，再点 🎨 主题按钮（内含 stopPropagation）：光学实验室必须自动收起，严禁双面板叠压
  await tunerBtnEl.click();
  assert.equal(panel.win.__lgPopover.isOpen(tunerPopEl), true, '点击 💧 应打开光学实验室');
  assert.equal(tunerBtnEl.classList.contains('is-active'), true);
  await themeBtnEl.click();
  assert.equal(panel.win.__lgPopover.isOpen(bgPopEl), true, '点击 🎨 应打开主题设置浮层');
  assert.equal(panel.win.__lgPopover.isOpen(tunerPopEl), false, '打开主题设置时 💧 光学实验室必须自动互斥收起');
  assert.equal(tunerBtnEl.classList.contains('is-active'), false);

  // 反向点击 💧 按钮：主题设置浮层必须自动收起，随后点击 ✕ 关闭光学实验室
  await tunerBtnEl.click();
  assert.equal(panel.win.__lgPopover.isOpen(tunerPopEl), true);
  assert.equal(panel.win.__lgPopover.isOpen(bgPopEl), false, '打开光学实验室时 🎨 主题设置浮层必须自动互斥收起');
  await tunerCloseEl.click();
  assert.equal(panel.win.__lgPopover.isOpen(tunerPopEl), false, '点击右上角 ✕ 必须立即收起光学实验室');
});

test('mcp-console-app 版本漂移自愈：面板活跃期延迟退出防 mcpc 断连，面板空闲/断联 >=12s 自动回收旧进程', async () => {
  const fp = readConsoleDiskFingerprint(REPO_ROOT);
  assert.ok(fp.version && fp.selfSha && fp.selfSha.length === 12);
  const latestHtml = await buildLatestMcpConsoleHtml();
  assert.match(latestHtml, /__CAT_MCP_APP__/);

  let diskState = { version: '3.5.0-beta.50', selfSha: 'aaaaaaaaaaaa' };
  let activeCount = 0;
  let lastAct = 1000;
  let now = 1000;
  const recycledEvents = [];

  const wd = createConsoleDriftWatchdog({
    bootFingerprint: { version: '3.5.0-beta.50', selfSha: 'aaaaaaaaaaaa' },
    readFingerprint: () => diskState,
    getActiveCount: () => activeCount,
    getLastActivityAt: () => lastAct,
    nowFn: () => now,
    idleGraceMs: 12_000,
    minSettleTicks: 2,
    onRecycle: async (ev) => { recycledEvents.push(ev); },
  });

  // 1) 版本未变 -> none
  assert.equal((await wd.check()).action, 'none');

  // 2) 在线更新半途磁盘文件尚未写完 -> incomplete_disk
  diskState = { version: '', selfSha: 'bbbbbbbbbbbb' };
  assert.equal((await wd.check()).action, 'incomplete_disk');

  // 3) 磁盘更新完成，第 1 拍先确认稳定 -> settling
  diskState = { version: '3.5.0-beta.59', selfSha: 'bbbbbbbbbbbb' };
  assert.equal((await wd.check()).action, 'settling');

  // 4) 第 2 拍版本已稳定，但内嵌面板正打开轮询 (idleMs = 3000 < 12000) -> 严禁抢杀正在打开的面板
  now = 4000;
  lastAct = 1000;
  const def1 = await wd.check();
  assert.equal(def1.action, 'deferred_active');
  assert.equal(recycledEvents.length, 0);

  // 5) 有在途 RPC 时哪怕超时也不强退
  now = 25_000;
  activeCount = 1;
  assert.equal((await wd.check()).action, 'deferred_active');
  assert.equal(recycledEvents.length, 0);

  // 6) 面板关闭/切走或旧管道静默 >= 12s 且 0 在途 RPC -> 立即回收旧 PID 让宿主拉起新版进程
  activeCount = 0;
  const rec = await wd.check();
  assert.equal(rec.action, 'recycled');
  assert.equal(recycledEvents.length, 1);
  assert.equal(recycledEvents[0].current.version, '3.5.0-beta.59');
  assert.equal((await wd.check()).action, 'already_recycled');
});
