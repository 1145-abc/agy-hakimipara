import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createExtensionManager } from '../src/extensions-loader.js';
import { sanitizeSetupGuide } from '../src/extensions/loader-helpers.js';
import { resolveAllowedLocalOpenUrl } from '../src/routes/console-admin.js';

// 1. sanitizeSetupGuide: panelAction / panelTitle / panelHeight
{
  const valid = sanitizeSetupGuide({
    title: 'Demo',
    panelAction: 'ui_panel-1',
    panelTitle: 'Interactive Panel',
    panelHeight: 1800,
  });
  assert.equal(valid.panelAction, 'ui_panel-1');
  assert.equal(valid.panelTitle, 'Interactive Panel');
  assert.equal(valid.panelHeight, 1200);

  const clampedLow = sanitizeSetupGuide({
    title: 'Demo',
    panelAction: 'panelHtml',
    panelHeight: 100,
  });
  assert.equal(clampedLow.panelHeight, 320);

  const invalidAction = sanitizeSetupGuide({
    title: 'Demo',
    panelAction: 'bad action/path!',
    panelTitle: 'Should Be Omitted',
  });
  assert.equal(Object.hasOwn(invalidAction, 'panelAction'), false);
  assert.equal(Object.hasOwn(invalidAction, 'panelTitle'), false);
}

// 2. resolveAllowedLocalOpenUrl: strict loopback http-only SSRF guard
{
  assert.equal(resolveAllowedLocalOpenUrl('http://127.0.0.1:3188/?token=abc'), 'http://127.0.0.1:3188/?token=abc');
  assert.equal(resolveAllowedLocalOpenUrl('http://localhost:8080/ui'), 'http://localhost:8080/ui');
  assert.equal(resolveAllowedLocalOpenUrl('http://[::1]:5173/'), 'http://[::1]:5173/');
  assert.equal(resolveAllowedLocalOpenUrl('https://127.0.0.1:3188/'), '');
  assert.equal(resolveAllowedLocalOpenUrl('http://example.com/'), '');
  assert.equal(resolveAllowedLocalOpenUrl('file:///C:/Windows/System32/calc.exe'), '');
  assert.equal(resolveAllowedLocalOpenUrl('http://127.0.0.1:3188/\r\nInjected'), '');
}

// 3. onBeforeWake extraPrompt collection in sandbox and in-process modes (including per-ext & total caps)
for (const sandbox of [true, false]) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `hakimi-ext-hook-${sandbox ? 'sb' : 'in'}-`));
  const extDir = path.join(tmpDir, 'extensions');
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(extDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  fs.writeFileSync(path.join(extDir, 'ext-a.mjs'), `
    export default {
      id: 'ext-a',
      name: 'Ext A',
      hooks: {
        onBeforeWake: ({ isOwnerSession, recentUserText }) => {
          if (!isOwnerSession || !String(recentUserText || '').includes('trigger')) return { skip: false };
          return { skip: false, extraPrompt: 'A:' + 'x'.repeat(700) };
        },
      },
    };
  `);
  fs.writeFileSync(path.join(extDir, 'ext-b.mjs'), `
    export default {
      id: 'ext-b',
      name: 'Ext B',
      hooks: {
        onBeforeWake: ({ isOwnerSession }) => ({ skip: false, extraPrompt: isOwnerSession ? 'B:' + 'y'.repeat(450) : '' }),
      },
    };
  `);
  fs.writeFileSync(path.join(extDir, 'ext-c.mjs'), `
    export default {
      id: 'ext-c',
      name: 'Ext C',
      hooks: {
        onBeforeWake: () => ({ skip: false, extraPrompt: 'C:' + 'z'.repeat(450) }),
      },
    };
  `);

  const mgr = createExtensionManager({ extensionsDir: extDir, stateDir, sandbox });
  try {
    await mgr.init();
    const hit = await mgr.runHook('onBeforeWake', {
      sessionKey: 'qq:private:10001',
      reason: 'unread',
      unreadCount: 1,
      isOwnerSession: true,
      recentUserText: 'please trigger context',
    });
    assert.equal(hit.skip, false);
    assert.equal(hit.extraPrompts.length, 3);
    assert.equal(hit.extraPrompts[0].text.length, 500);
    assert.equal(hit.extraPrompts[1].text.length, 452);
    const totalLen = hit.extraPrompts.reduce((sum, item) => sum + item.text.length, 0);
    assert.equal(totalLen, 1200);

    const idle = await mgr.runHook('onBeforeWake', {
      sessionKey: 'qq:group:999',
      reason: 'unread',
      unreadCount: 1,
      isOwnerSession: false,
      recentUserText: 'ordinary chat',
    });
    assert.equal(idle.extraPrompts.length, 1);
    assert.equal(idle.extraPrompts[0].extensionId, 'ext-c');
  } finally {
    await mgr.close?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 4. public/views/market.js generic sandboxed iframe panel & postMessage bridge
{
  const marketSrc = fs.readFileSync(new URL('../public/views/market.js', import.meta.url), 'utf8');
  const listeners = new Map();
  const apiCalls = [];
  const sentMessages = [];
  const otherMessages = [];
  const fakeWin = { contentWindow: { postMessage: (msg) => sentMessages.push(msg) } };
  const unrelatedWin = { contentWindow: { postMessage: (msg) => otherMessages.push(msg) } };
  let lastCreatedIframe = null;
  const hostChildren = [];

  const createEl = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      attrs: {},
      style: {},
      dataset: {},
      children: [],
      isConnected: true,
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k]; },
      appendChild(child) { this.children.push(child); },
      replaceChildren(...nodes) { this.children = nodes; },
      querySelector(sel) {
        if (sel === 'iframe') return this.children.find((c) => c.tagName === 'IFRAME') || null;
        return null;
      },
      querySelectorAll: () => [],
      addEventListener: () => {},
    };
    if (el.tagName === 'IFRAME') {
      el.contentWindow = fakeWin.contentWindow;
      lastCreatedIframe = el;
    }
    return el;
  };

  const hostEl = {
    dataset: { extPanelHost: 'demo-ext', extPanelAction: 'uiPanelHtml', extPanelHeight: '640' },
    children: hostChildren,
    replaceChildren(...nodes) { this.children = nodes; },
    appendChild(n) { this.children.push(n); },
    querySelector(sel) {
      if (sel === 'iframe') return this.children.find((c) => c.tagName === 'IFRAME') || null;
      return null;
    },
  };

  const ctx = {
    document: {
      createElement: createEl,
      getElementById: () => null,
      querySelector: () => null,
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
    esc: (s) => String(s ?? ''),
    cssAttrEsc: (s) => String(s ?? ''),
    renderMarketEmptyState: ({ title }) => `<div>${title}</div>`,
    showConsoleToast: () => {},
    addEventListener: (type, fn) => listeners.set(type, fn),
    api: async (url, method, body) => {
      apiCalls.push({ url, method, body });
      if (body?.action === 'uiPanelHtml') {
        return { ok: true, result: { html: '<!doctype html><html><body><div>Panel</div></body></html>' } };
      }
      if (body?.action === 'pingPanel') {
        return { ok: true, result: { pong: true } };
      }
      return { ok: true };
    },
  };
  ctx.window = ctx;
  vm.runInNewContext(marketSrc, ctx, { filename: 'market.js' });

  const ext = { id: 'demo-ext', name: 'Demo Ext', enabled: true, loadFailed: false, hasSetupGuide: true };
  const withPanelHtml = vm.runInNewContext(
    `renderSetupGuideHtml(${JSON.stringify(ext)}, { loading: false, guide: { title: 'Guide', panelAction: 'uiPanelHtml', panelTitle: 'Panel UI', panelHeight: 640, checks: [], steps: [], links: [] } })`,
    ctx,
  );
  assert.ok(withPanelHtml.includes('data-ext-panel-host="demo-ext"'));
  assert.ok(withPanelHtml.includes('data-ext-panel-action="uiPanelHtml"'));

  const withoutPanelHtml = vm.runInNewContext(
    `renderSetupGuideHtml(${JSON.stringify(ext)}, { loading: false, guide: { title: 'Guide', checks: [], steps: [], links: [] } })`,
    ctx,
  );
  assert.equal(withoutPanelHtml.includes('data-ext-panel-host'), false);

  await ctx.__mountExtPanelTest ?? Promise.resolve();
  await vm.runInNewContext('mountExtensionSandboxedPanel', ctx)(hostEl);
  assert.ok(lastCreatedIframe, 'should create iframe');
  assert.equal(lastCreatedIframe.attrs.sandbox, 'allow-scripts');
  assert.equal(lastCreatedIframe.attrs.sandbox.includes('allow-same-origin'), false);
  assert.ok(lastCreatedIframe.srcdoc.includes('Panel'));

  const onMsg = listeners.get('message');
  assert.equal(typeof onMsg, 'function');

  // Unrelated source must be ignored
  onMsg({ source: unrelatedWin.contentWindow, data: { type: 'hakimi-ext-action', reqId: 'r0', action: 'pingPanel' } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(otherMessages.length, 0);

  // Matching iframe source dispatches action and posts back result
  onMsg({ source: fakeWin.contentWindow, data: { type: 'hakimi-ext-action', reqId: 'r1', action: 'pingPanel', payload: { x: 1 } } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].type, 'hakimi-ext-result');
  assert.equal(sentMessages[0].reqId, 'r1');
  assert.equal(sentMessages[0].ok, true);
  assert.deepEqual(sentMessages[0].result, { pong: true });

  // Resize clamps height
  onMsg({ source: fakeWin.contentWindow, data: { type: 'hakimi-ext-resize', height: 2000 } });
  assert.equal(lastCreatedIframe.style.height, '1200px');
}

console.log('test-generic-extension-panel-and-prompt PASS');
