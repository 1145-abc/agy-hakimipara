import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const logicPath = path.resolve(__dirname, '..', 'public', 'views', 'sidebar-nav-logic.js');

function loadSidebarLogic() {
  const code = fs.readFileSync(logicPath, 'utf8');
  const scope = {};
  const fn = new Function('globalThis', 'window', code);
  fn(scope, scope);
  return scope.SidebarNavLogic;
}

const logic = loadSidebarLogic();

test('applyModuleOrder preserves saved order, drops stale ids, and appends newly installed plugins', () => {
  const current = ['onboarding', 'sessions', 'bilibili', 'douyin', 'ncm', 'plugin-telegram'];
  const saved = ['ncm', 'removed-plugin', 'bilibili', 'onboarding'];
  assert.deepEqual(logic.applyModuleOrder(current, saved), [
    'ncm',
    'bilibili',
    'onboarding',
    'sessions',
    'douyin',
    'plugin-telegram',
  ]);
});

test('reorderItemInList moves capsule accurately within module bounds', () => {
  const ids = ['overview', 'live', 'persona', 'memory'];
  assert.deepEqual(logic.reorderItemInList(ids, 'persona', 0), ['persona', 'overview', 'live', 'memory']);
  assert.deepEqual(logic.reorderItemInList(ids, 'overview', 99), ['live', 'persona', 'memory', 'overview']);
  assert.deepEqual(logic.reorderItemInList(ids, 'missing', 1), ids);
});

test('computeModuleVisibility enforces max 5 capsules in list mode and exposes overflow count', () => {
  const sevenCapsules = ['onboarding', 'sessions', 'bilibili', 'douyin', 'ncm', 'plugin-a', 'plugin-b'];

  const collapsed = logic.computeModuleVisibility(sevenCapsules, {
    mode: 'list',
    expanded: false,
    activeId: 'onboarding',
  });
  assert.equal(collapsed.hasOverflow, true);
  assert.equal(collapsed.hiddenCount, 2);
  assert.equal(collapsed.isExpanded, false);
  assert.deepEqual(collapsed.shownIds, ['onboarding', 'sessions', 'bilibili', 'douyin', 'ncm']);
  assert.deepEqual(collapsed.hiddenIds, ['plugin-a', 'plugin-b']);

  const expanded = logic.computeModuleVisibility(sevenCapsules, {
    mode: 'list',
    expanded: true,
    activeId: 'onboarding',
  });
  assert.equal(expanded.hasOverflow, true);
  assert.equal(expanded.hiddenCount, 0);
  assert.equal(expanded.isExpanded, true);
  assert.deepEqual(expanded.shownIds, sevenCapsules);
});

test('computeModuleVisibility auto-expands when navigating to a folded capsule in list mode', () => {
  const sixCapsules = ['onboarding', 'sessions', 'bilibili', 'douyin', 'ncm', 'plugin-a'];
  const res = logic.computeModuleVisibility(sixCapsules, {
    mode: 'list',
    expanded: false,
    activeId: 'plugin-a',
  });
  assert.equal(res.isExpanded, true);
  assert.equal(res.autoExpandedForActive, true);
  assert.deepEqual(res.shownIds, sixCapsules);
});

test('computeModuleVisibility shows all capsules without truncation in drawer mode', () => {
  const eightCapsules = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const res = logic.computeModuleVisibility(eightCapsules, {
    mode: 'drawer',
    expanded: false,
    activeId: 'a',
  });
  assert.equal(res.hasOverflow, false);
  assert.equal(res.hiddenCount, 0);
  assert.deepEqual(res.shownIds, eightCapsules);
});

test('resolveDrawerModuleForView maps built-in and dynamic plugin views to their parent module', () => {
  assert.equal(logic.resolveDrawerModuleForView('persona'), 'daily');
  assert.equal(logic.resolveDrawerModuleForView('slang'), 'behavior');
  assert.equal(logic.resolveDrawerModuleForView('bilibili'), 'channels');
  assert.equal(logic.resolveDrawerModuleForView('operations'), 'ops');
  assert.equal(logic.resolveDrawerModuleForView('custom-plugin', { 'custom-plugin': 'behavior' }), 'behavior');
});

test('market-catalog has zero placeholders and maps real plugins cleanly to 4 modules', () => {
  const catalogPath = path.resolve(__dirname, '..', 'market-catalog', 'index.json');
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const entries = catalog.modules || [];
  const placeholders = entries.filter((m) => m.placeholder || /^test-/i.test(String(m.id || '')));
  assert.equal(placeholders.length, 0);
  assert.ok(entries.length >= 4, `expected >= 4 curated plugins, got ${entries.length}`);
  const validMods = new Set(['daily', 'behavior', 'channels', 'ops']);
  const capsuleIds = new Set();
  for (const item of entries) {
    assert.ok(validMods.has(item.module), `unexpected module ${item.module}`);
    assert.ok(item.capsuleId, `missing capsuleId on ${item.id}`);
    assert.equal(capsuleIds.has(item.capsuleId), false, `duplicate capsuleId ${item.capsuleId}`);
    capsuleIds.add(item.capsuleId);
    const dynamicMap = logic.DEFAULT_VIEW_TO_MODULE[item.capsuleId]
      ? {}
      : { [item.capsuleId]: item.module, [`ext:${item.id}`]: item.module };
    assert.equal(logic.resolveDrawerModuleForView(item.capsuleId, dynamicMap), item.module);
  }
});

test('stepSpring1D converges smoothly toward target and clamps large dt', () => {
  let state = { value: 0, velocity: 0 };
  for (let i = 0; i < 90; i++) {
    state = logic.stepSpring1D(state.value, state.velocity, 100, 0.016, 420, 34);
  }
  assert.ok(Math.abs(state.value - 100) < 0.25, `expected convergence near 100, got ${state.value}`);
  assert.ok(Math.abs(state.velocity) < 2, `expected settled velocity, got ${state.velocity}`);

  // Extreme dt (e.g., tab switch) must stay bounded and finite
  const spiked = logic.stepSpring1D(0, 0, 100, 5.0, 520, 38);
  assert.ok(Number.isFinite(spiked.value) && Math.abs(spiked.value) < 200);
});

test('computeRubberBandOffset and computeDragTiltDeg stay smoothly bounded', () => {
  assert.equal(logic.computeRubberBandOffset(0, 7), 0);
  const posX = logic.computeRubberBandOffset(200, 7);
  const negX = logic.computeRubberBandOffset(-200, 7);
  assert.ok(posX > 5 && posX <= 7);
  assert.ok(negX < -5 && negX >= -7);

  assert.equal(logic.computeDragTiltDeg(2, 1.75), 0);
  const posTilt = logic.computeDragTiltDeg(1800, 1.75);
  const negTilt = logic.computeDragTiltDeg(-1800, 1.75);
  assert.ok(posTilt > 1.2 && posTilt <= 1.75);
  assert.ok(negTilt < -1.2 && negTilt >= -1.75);
});

test('partitionPluginCapsules routes active plugins to modules, unknown to ops, and disabled/hidden to hiddenList', () => {
  const plugins = [
    { id: 'fluidsynth-composer', name: 'FluidSynth', capsuleLabel: 'AI 编曲工坊', module: 'daily', enabled: true },
    { id: 'meme-radar', name: '接梗雷达', module: 'behavior', enabled: true },
    { id: 'hidden-ok', name: '手动隐藏插件', module: 'channels', enabled: true },
    { id: 'stopped-ext', name: '已停用插件', module: 'daily', enabled: false },
    { id: 'unknown-mod', name: '未知分类', module: 'weird-module', enabled: true },
    { id: 'broken-ext', name: '加载失败', module: 'ops', enabled: false, loadFailed: true },
  ];
  const parted = logic.partitionPluginCapsules(plugins, ['hidden-ok']);
  assert.deepEqual(parted.visibleByModule.daily.map((x) => x.id), ['fluidsynth-composer']);
  assert.deepEqual(parted.visibleByModule.behavior.map((x) => x.id), ['meme-radar']);
  assert.deepEqual(parted.visibleByModule.channels.map((x) => x.id), []);
  assert.deepEqual(parted.visibleByModule.ops.map((x) => x.id), ['unknown-mod']);
  assert.deepEqual(parted.hiddenList.map((x) => [x.id, x.hiddenReason]), [
    ['hidden-ok', 'hidden'],
    ['stopped-ext', 'disabled'],
    ['broken-ext', 'failed'],
  ]);
});

test('computeHiddenSectionState hides bar completely when empty and supports collapsible toggle', () => {
  assert.deepEqual(logic.computeHiddenSectionState(0, false, false), {
    showSection: false,
    isCollapsed: true,
    count: 0,
  });
  assert.deepEqual(logic.computeHiddenSectionState(2, true, false), {
    showSection: true,
    isCollapsed: true,
    count: 2,
  });
  assert.deepEqual(logic.computeHiddenSectionState(2, false, false), {
    showSection: true,
    isCollapsed: false,
    count: 2,
  });
  assert.deepEqual(logic.computeHiddenSectionState(2, true, true), {
    showSection: true,
    isCollapsed: false,
    count: 2,
  });
});

test('resolveDrawerSwitchDirection computes horizontal spatial direction across 4 modules', () => {
  assert.equal(logic.resolveDrawerSwitchDirection('daily', 'behavior'), 1);
  assert.equal(logic.resolveDrawerSwitchDirection('daily', 'ops'), 1);
  assert.equal(logic.resolveDrawerSwitchDirection('ops', 'channels'), -1);
  assert.equal(logic.resolveDrawerSwitchDirection('channels', 'daily'), -1);
  assert.equal(logic.resolveDrawerSwitchDirection('behavior', 'behavior'), 0);
});

test('resolvePluginIconKey and renderPluginIconSvg map semantic monochrome SF icons with zero colored emoji', () => {
  assert.equal(logic.resolvePluginIconKey({ id: 'fluidsynth-composer', name: '智能编曲' }), 'music');
  assert.equal(logic.resolvePluginIconKey({ id: 'persona-fortune', tags: ['运势', 'tarot'] }), 'sparkles');
  assert.equal(logic.resolvePluginIconKey({ id: 'live-keyword-watch', name: '关键词盯盘' }), 'eye');
  assert.equal(logic.resolvePluginIconKey({ id: 'pomodoro-timer', commands: ['/timer'] }), 'clock');
  assert.equal(logic.resolvePluginIconKey({ id: 'coc-dice-helper' }), 'dice');
  assert.equal(logic.resolvePluginIconKey({ id: 'custom-icon-ext', icon: 'wand.and.stars' }), 'sparkles');
  assert.equal(logic.resolvePluginIconKey({ id: 'my-local-helper', source: 'local' }), 'terminal');
  assert.equal(logic.resolvePluginIconKey({ id: 'overview-quick-notes', name: '随手便签' }), 'puzzle');

  for (const key of Object.keys(logic.PLUGIN_ICON_PATHS)) {
    const svg = logic.renderPluginIconSvg(key, 'lg-sf-ico');
    assert.match(svg, /^<svg class="lg-sf-ico" viewBox="0 0 24 24"/);
    assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(svg), false, `Icon ${key} must not contain colored emoji`);
  }
});


