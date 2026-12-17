// node --test scripts/test-market-frontend.mjs
// 加载实际的商店页面脚本。用可手动完成的请求/时钟模拟 MCP 和 HTTP 延迟，不启动真实插件。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/views/market.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../public/views/market-publish.js', import.meta.url), 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));
const list = (id) => ({ ok: true, extensions: [{ id }], list: [{ id }], updatesCount: 1 });

function harness() {
  const events = new Map();
  const timers = new Set();
  const calls = [];
  const notifications = [];
  const elements = {
    marketSourcePill: {},
    marketRefreshBtn: { addEventListener: (type, fn) => events.set(`refresh:${type}`, fn) },
    marketProgressWrap: { hidden: true },
    marketProgressText: {},
    marketProgressPct: {},
    marketProgressFill: { style: {} },
    marketUpdateAllBtn: { addEventListener: (type, fn) => events.set(type, fn) },
  };
  const ctx = {
    currentConsolePage: 'market',
    document: { getElementById: (id) => elements[id], querySelector: () => null },
    setTimeout(fn, ms) {
      const handle = { fn, ms };
      timers.add(handle);
      return handle;
    },
    clearTimeout: (handle) => timers.delete(handle),
    api(url, method = 'GET', body) {
      const req = Promise.withResolvers();
      calls.push({ url, method, body, ...req });
      return req.promise;
    },
    uiAlert: (text) => notifications.push(text),
    showConsoleToast: (text) => notifications.push(text),
    renderExtensionsTable: (data) => ctx.syncInstalledExtensionsData(data),
  };
  ctx.window = ctx;
  vm.runInNewContext(source, ctx, { filename: 'market.js' });
  const pending = (ms) => [...timers].filter((t) => t.ms === ms);
  const tick = (ms) => {
    const [handle] = pending(ms);
    assert.ok(handle, `missing timer (${ms}ms)`);
    timers.delete(handle);
    return handle.fn();
  };
  return {
    ctx, elements, calls, notifications, pending, tick,
    updateAll: () => events.get('click')(),
    refresh: () => events.get('refresh:click')(),
  };
}

test('并发打开、启动同步只读一次；强制刷新后旧结果与过期错误均不覆盖新视图', async () => {
  const { ctx, calls, tick } = harness();
  const opening = ctx.openExtensionMarket();
  tick(500);
  const normal = ctx.refreshExtensionMarket();
  assert.equal(calls.length, 1);
  const forced = ctx.refreshExtensionMarket({ force: true });
  const joined = ctx.refreshExtensionMarket({ force: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, '/api/extensions/market/list?force=1');
  calls[1].resolve(list('new'));
  await Promise.all([forced, joined]);
  calls[0].resolve(list('old'));
  await Promise.all([normal, opening]);
  assert.deepEqual([...ctx.__installedExtensionsMap.keys()], ['new']);
  assert.equal(ctx.marketState.list[0].id, 'new');

  const late = ctx.refreshExtensionMarket();
  const latest = ctx.refreshExtensionMarket({ force: true });
  calls[2].reject(new Error('旧请求超时'));
  await late;
  assert.equal(ctx.marketLoadError, '');
  calls[3].reject(new Error('无法读取索引'));
  await latest;
  assert.equal(ctx.marketLoadError, '无法读取索引');
  const retried = ctx.refreshExtensionMarket();
  calls[4].resolve(list('retried'));
  await retried;
  assert.equal(ctx.marketLoadError, '');
  assert.equal(ctx.marketState.list[0].id, 'retried');
});

test('过期缓存只标识来源，不循环发请求；手动刷新后清除提示并兼容旧后端', async () => {
  const { ctx, elements, calls, refresh } = harness();
  const pill = elements.marketSourcePill;
  const opening = ctx.openExtensionMarket();
  calls[0].resolve({ ...list('cached'), sourceInfo: { sourceMode: 'gitee', stale: true, refreshing: true } });
  await opening;
  assert.equal(pill.textContent, 'Gitee 镜像源 · 缓存已过期');
  assert.match(pill.title, /已请求后台更新.*刷新索引/);
  assert.equal(calls.length, 1);

  refresh();
  assert.equal(calls[1].url, '/api/extensions/market/list?force=1');
  calls[1].resolve({ ...list('fresh'), sourceInfo: { sourceMode: 'gitee' } });
  await flush();
  assert.equal(pill.textContent, 'Gitee 镜像源');
  assert.equal(pill.title, '');
  assert.equal(calls.length, 2);
});

test('一键更新的部分失败响应仍刷新状态，并阻止失效的引导和列表回写', async () => {
  const { ctx, calls, notifications, updateAll } = harness();
  const oldList = ctx.refreshExtensionMarket({ force: true });
  const guide = ctx.fetchExtensionSetupGuide('a');
  ctx.extGuideCache.set('b', { guide: 'unchanged' });
  const batch = updateAll();
  assert.equal(calls[2].url, '/api/extensions/market/update-all');
  calls[2].resolve({
    ...list('a'), ok: false, message: '更新 1 个，失败 1 个',
    updated: [{ id: 'a' }], failed: [{ id: 'b', message: '加载失败，已回滚' }], skipped: [],
  });
  await flush();
  assert.equal(calls[3].url, '/api/extensions/market/list');
  calls[3].resolve(list('a'));
  await batch;
  calls[0].resolve(list('obsolete'));
  calls[1].resolve({ ok: true, guide: 'stale' });
  await Promise.all([oldList, guide]);
  assert.equal(ctx.marketState.list[0].id, 'a');
  assert.equal(ctx.extGuideCache.has('a'), false);
  assert.equal(ctx.extGuideCache.get('b').guide, 'unchanged');
  assert.match(notifications[0], /更新 1 个，失败 1 个.*b.*已回滚/);
});

test('权限确认覆盖整个安装锁；阶段之间暂停轮询，取消时不再提交', async () => {
  const { ctx, calls, elements, pending, updateAll } = harness();
  const answer = Promise.withResolvers();
  ctx.uiConfirm = () => answer.promise;
  const install = ctx.installMarketExtension('a');
  assert.equal(calls[0].body.confirmCapabilities, false);
  calls[0].resolve({ needConfirm: true, approvalId: 'fixture-id', name: 'a', version: '1.0.0', capabilityDetails: [] });
  await flush();
  assert.equal(pending(350).length, 0);
  assert.equal(elements.marketProgressWrap.hidden, true);
  await updateAll();
  assert.equal(calls.length, 1);
  answer.resolve(true);
  await flush();
  assert.equal(calls[1].body.confirmCapabilities, true);
  assert.equal(calls[1].body.approvalId, 'fixture-id');
  assert.equal(pending(350).length, 1);
  calls[1].resolve({ ok: true });
  await flush();
  assert.equal(pending(350).length, 0);
  calls[2].resolve(list('a'));
  await install;
  ctx.uiConfirm = () => false;
  const cancelled = ctx.installMarketExtension('b');
  calls[3].resolve({ needConfirm: true, name: 'b', capabilityDetails: [] });
  await cancelled;
  assert.equal(calls.length, 4);
  assert.equal(ctx.marketBusy, false);
});

test('等待卸载确认时不重复弹窗，也不能同时开始批量更新', async () => {
  const { ctx, calls, updateAll } = harness();
  let prompts = 0;
  const answer = Promise.withResolvers();
  ctx.uiConfirm = () => { prompts++; return answer.promise; };
  const remove = ctx.uninstallMarketExtension('a', { purge: true });
  const duplicate = ctx.uninstallMarketExtension('a');
  await updateAll();
  assert.equal(prompts, 1);
  assert.equal(calls.length, 0);
  answer.resolve(true);
  await flush();
  assert.equal(calls[0].url, '/api/extensions/market/remove');
  assert.equal(calls[0].body.purge, true);
  calls[0].resolve({ ok: false, error: '卸载失败' });
  await Promise.all([remove, duplicate]);
  assert.equal(ctx.marketBusy, false);
});

test('慢进度请求不重叠；网络异常可恢复，旧任务尾包不会覆盖下一任务', async () => {
  const { calls, ctx, elements, tick, pending, notifications, updateAll } = harness();
  const install = ctx.installMarketExtension('a');
  const oldTick = tick(350);
  assert.equal(calls[1].url, '/api/extensions/market/progress');
  assert.equal(pending(350).length, 0);
  calls[0].reject(new Error('安装网络异常'));
  await install;
  assert.match(notifications[0], /安装网络异常/);
  assert.equal(elements.marketProgressWrap.hidden, true);
  assert.equal(elements.marketUpdateAllBtn.disabled, false);

  const batch = updateAll();
  assert.equal(elements.marketProgressPct.textContent, '0%');
  const failedPoll = tick(350);
  calls[3].reject(new Error('暂时离线'));
  await failedPoll;
  const nextPoll = tick(350);
  calls[4].resolve({ progress: { id: 'b', stage: 'start' } });
  await nextPoll;
  calls[1].resolve({ progress: { id: 'a', stage: 'index' } });
  await oldTick;
  assert.equal(elements.marketProgressPct.textContent, '92%');
  assert.match(elements.marketProgressText.textContent, /^b /);
  assert.equal(pending(350).length, 1);
  calls[2].resolve({ ok: true, updated: [] });
  await flush();
  calls[5].resolve(list('b'));
  await batch;
  assert.equal(pending(350).length, 0);
  assert.equal(elements.marketProgressWrap.hidden, true);
});

test('已安装页按 P95 展示诊断，手动刷新仅读取本地统计', async () => {
  const { ctx, calls } = harness();
  ctx.esc = s => String(s).replaceAll('<', '&lt;');
  const diagnostics = { state: 'ready', pending: 0, timeouts: 2, failures: 0, recoveries: 1,
    plugins: [{ id: 'quick', count: 3, errors: 0, p50: 1, p95: 2 },
      { id: '<slow>', count: 5, errors: 1, p50: 20, p95: 90 }] };
  diagnostics.hosts = [
    { name: 'shared', state: 'ready', pid: 12, pending: 0, timeouts: 0, recoveries: 0 },
    { name: 'fluidsynth-composer', state: 'ready', pid: 13, pending: 1, timeouts: 2, recoveries: 1,
      resources: { rss: 10485760, cpuMs: 35 } },
  ];
  const chatDiagnostics = { queued: 4, active: 1, completed: 8, dropped: 2, timeouts: 1, errors: 0,
    stages: [{ name: 'onMessage', count: 11, p50: 0.4, p95: 2.5 }] };
  ctx.marketState = { list: [], stats: { diagnostics, chatDiagnostics } };
  const button = {};
  const panelInstalled = { querySelector: () => button };
  ctx.renderMarketInstalledPanel({ panelInstalled });
  assert.match(panelInstalled.innerHTML, /宿主超时 2/);
  assert.match(panelInstalled.innerHTML, /共享宿主.*编曲工坊.*10.0 MiB · CPU 35 ms/s);
  assert.match(panelInstalled.innerHTML, /消息 0.4 \/ 2.5/);
  assert.match(panelInstalled.innerHTML, /后台观察.*等待 4.*丢弃 2/);
  assert.match(panelInstalled.innerHTML, /&lt;slow>.*quick/s);
  const task = button.onclick();
  assert.equal(calls[0].url, '/api/extensions');
  calls[0].resolve({ ok: true, stats: { diagnostics: { ...diagnostics, state: 'recovering' } } });
  await task;
  assert.match(panelInstalled.innerHTML, /恢复中/);
  assert.equal(button.disabled, false);
  assert.equal(ctx.renderPluginDiagnostics({}), '');
});

test('本地安装经历覆盖确认与权限确认时复用 approvalId，完成后高亮切入已安装页；本地卸载传递 allowLocal', async () => {
  const { ctx, calls, notifications } = harness();
  const confirms = [];
  ctx.uiConfirm = async (msg) => {
    confirms.push(msg);
    return true;
  };
  const task = ctx.installLocalExtension({ localPath: './fixtures/my-local-mod' });
  assert.equal(calls[0].url, '/api/extensions/market/install-local');
  assert.equal(calls[0].body.localPath, './fixtures/my-local-mod');
  assert.equal(calls[0].body.overwrite, false);
  assert.equal(calls[0].body.confirmCapabilities, false);

  calls[0].resolve({
    ok: false,
    needOverwrite: true,
    approvalId: 'local-stage-1',
    id: 'my-local-mod',
    message: '本地已存在扩展「my-local-mod」',
  });
  await flush();
  assert.equal(confirms.length, 1);
  assert.equal(calls[1].url, '/api/extensions/market/install-local');
  assert.equal(calls[1].body.approvalId, 'local-stage-1');
  assert.equal(calls[1].body.overwrite, true);
  assert.equal(calls[1].body.localPath, undefined);

  calls[1].resolve({
    ok: false,
    needConfirm: true,
    approvalId: 'local-stage-1',
    id: 'my-local-mod',
    name: '本地好插件',
    version: '1.0.0',
    capabilityDetails: [{ label: '网络请求', description: '允许访问外部接口' }],
    undeclaredCapabilities: ['network'],
  });
  await flush();
  assert.equal(confirms.length, 2);
  assert.match(confirms[1], /静态扫描自动识别并补齐/);
  assert.equal(calls[2].body.approvalId, 'local-stage-1');
  assert.equal(calls[2].body.overwrite, true);
  assert.equal(calls[2].body.confirmCapabilities, true);

  calls[2].resolve({
    ok: true,
    id: 'my-local-mod',
    message: '本地插件安装成功',
    extensions: [{ id: 'my-local-mod', source: 'local' }],
  });
  await flush();
  assert.equal(calls[3].url, '/api/extensions/market/list');
  calls[3].resolve(list('my-local-mod'));
  await task;
  assert.equal(ctx.marketTab, 'installed');
  assert.equal(ctx.marketHighlightPluginId, 'my-local-mod');
  assert.match(notifications.at(-1), /本地插件安装成功/);

  const rmTask = ctx.uninstallMarketExtension('my-local-mod', { allowLocal: true });
  await flush();
  assert.equal(calls[4].url, '/api/extensions/market/remove');
  assert.equal(calls[4].body.allowLocal, true);
  calls[4].resolve({ ok: true, id: 'my-local-mod', message: '已卸载本地扩展' });
  await flush();
  calls[5].resolve(list('other'));
  await rmTask;
});

test('MOD 发布提交遇到远端同版本冲突时自动引导递增版本号并重试成功', async () => {
  const { ctx, calls, elements, notifications } = harness();
  ctx.esc = (s) => String(s);
  elements.modPubPluginSelect = { value: 'hello-mod' };
  elements.modPubVersion = { value: '1.0.0' };
  elements.modPubMode = { value: 'pr' };
  elements.modPubRepo = { value: 'LeisureLake/agy-hakimipara' };
  elements.modPubResultBox = { hidden: true, querySelector: () => null };
  ctx.uiConfirm = async () => true;

  const pubTask = ctx.submitModToGithub({ allowVersionBumpPrompt: true });
  assert.equal(calls[0].url, '/api/extensions/market/publish-github');
  assert.equal(calls[0].body.id, 'hello-mod');
  assert.equal(calls[0].body.patch.version, '1.0.0');

  calls[0].resolve({
    ok: false,
    status: 409,
    needVersionBump: true,
    suggestedVersion: '1.0.1',
    error: '远端已存在 hello-mod v1.0.0',
  });
  await flush();
  assert.equal(elements.modPubVersion.value, '1.0.1');
  assert.equal(calls[1].url, '/api/extensions/market/publish-github');
  assert.equal(calls[1].body.patch.version, '1.0.1');

  calls[1].resolve({
    ok: true,
    mode: 'pr',
    id: 'hello-mod',
    version: '1.0.1',
    prNumber: 92,
    prUrl: '#pr-92',
    message: '已成功发起 PR #92',
    extensions: [{ id: 'hello-mod', version: '1.0.1' }],
  });
  await flush();
  assert.equal(calls[2].url, '/api/extensions/market/list');
  calls[2].resolve(list('hello-mod'));
  await flush();
  assert.equal(calls[3].url, '/api/extensions/market/publish-inspect');
  calls[3].resolve({ ok: true, zipFileName: 'hello-mod-v1.0.1.zip', audit: { ok: true, errors: [] }, registryEntry: { id: 'hello-mod', version: '1.0.1' } });
  await pubTask;
  assert.match(notifications.at(-1), /PR #92/);
  assert.equal(elements.modPubResultBox.hidden, false);
});

