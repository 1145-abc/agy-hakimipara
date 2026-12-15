import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';

function makeLocalUrl(endpoint) {
  return new URL(`http://127.0.0.1:3120${endpoint}`);
}

function buildRouteHarness(initialCfg) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-multi-presets-'));
  const cfgFile = path.join(tmpRoot, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify(initialCfg, null, 2), 'utf8');
  let appliedMaxConc = initialCfg?.agy?.maxConcurrentTurns ?? 2;
  let refreshedCount = 0;
  const fakeState = {
    wakeConfig: { confirmedBy: 'custom' },
    wakeTimes: [Date.now() - 5_000],
  };
  const handle = createSocialV2CoreRoutes({
    ROOT: tmpRoot,
    cfg: initialCfg,
    api: { setMaxConcurrentTurns: (v) => { appliedMaxConc = v; return v; } },
    currentMode: 'reserved2',
    WAKE_TRIGGER_KEYS: ['atMention', 'nameMention'],
    readConfigObject: (fp) => {
      try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return JSON.parse(JSON.stringify(initialCfg)); }
    },
    atomicWriteJson: (fp, data) => fs.writeFileSync(fp, JSON.stringify(data, null, 2), 'utf8'),
    silenceJudge: { updateConfig: (c) => c },
    socialV2: { conversations: new Map([['group:1001', fakeState]]) },
    initialPrompts: new Map(),
    initialPromptMaxChars: () => 2000,
    initialPromptsWritable: true,
    getSocialV2State: () => null,
    cancelReplyCheckV2: () => {},
    setupSleepTimerV2: () => {},
    saveSocialV2State: () => {},
    refreshAllDefaultWakeConfigsV2: () => { refreshedCount += 1; },
    cancelProactiveCheckV2: () => {},
    scheduleProactiveCheckV2: () => {},
    log: () => {},
  });

  async function callApi(method, endpoint, bodyObj = {}) {
    let status = 200;
    let payload = null;
    await handle(
      { method, headers: {} },
      {},
      makeLocalUrl(endpoint),
      {
        readBody: async () => bodyObj,
        sendJson: (obj, sc = 200) => {
          status = sc;
          payload = obj;
        },
      },
    );
    return { status, payload };
  }

  return {
    tmpRoot,
    cfgFile,
    cfg: initialCfg,
    fakeState,
    getAppliedMaxConc: () => appliedMaxConc,
    getRefreshedCount: () => refreshedCount,
    callApi,
    cleanup: () => {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
    },
  };
}

test('多套命名发言模式场景预设：新建多套、切去极简省流微调不覆盖已存预设、按 ID 切换/定向更新/改名/删除', async () => {
  const harness = buildRouteHarness({
    agy: { maxConcurrentTurns: 3 },
    slang: { enabled: true, autoExtract: true, autoResearch: false },
    socialV2: {
      enabled: true,
      provideRecommendations: true,
      activePreset: '',
      customPreset: null,
      customPresets: [],
      wake: {
        defaultMode: 'diving',
        recommendedProbability: 0.08,
        maxWakePerHour: 24,
        preSleepWaitEnabled: true,
        participationHintEnabled: true,
      },
      proactive: { enabled: true, ownerPrivateEnabled: true, probability: 0.3 },
      tools: { sendGroup: true, sendVoice: true },
    },
  });

  try {
    // 1. 保存第一套预设「周末开黑」
    const saveA = await harness.callApi('POST', '/api/socialV2/custom-preset', {
      action: 'save',
      name: '周末开黑',
      createNew: true,
    });
    assert.equal(saveA.status, 200);
    assert.equal(saveA.payload?.ok, true);
    const idA = saveA.payload?.preset?.id;
    assert.ok(idA && idA.startsWith('cp_'));
    assert.equal(saveA.payload?.preset?.name, '周末开黑');
    assert.equal(saveA.payload?.activePreset, `custom:${idA}`);
    assert.equal(saveA.payload?.customPresets?.length, 1);

    // 2. 调整参数并另存第二套预设「深夜挂机」
    harness.cfg.agy.maxConcurrentTurns = 1;
    harness.cfg.slang.autoExtract = false;
    await harness.callApi('POST', '/api/socialV2/config', {
      activePreset: '',
      wake: { recommendedProbability: 0.01, maxWakePerHour: 6, preSleepWaitEnabled: false },
      proactive: { enabled: false, ownerPrivateEnabled: false, probability: 0.1 },
    });

    const saveB = await harness.callApi('POST', '/api/socialV2/custom-preset', {
      action: 'save',
      name: '深夜挂机',
      createNew: true,
    });
    assert.equal(saveB.status, 200);
    const idB = saveB.payload?.preset?.id;
    assert.ok(idB && idB !== idA);
    assert.equal(saveB.payload?.customPresets?.length, 2);
    assert.equal(saveB.payload?.activePreset, `custom:${idB}`);

    // 3. 模拟用户切到「极简省流」(eco) 后又随便改了设置（activePreset: ''），两套存档均不得被覆盖！
    await harness.callApi('POST', '/api/socialV2/config', {
      activePreset: 'eco',
      wake: { recommendedProbability: 0, maxWakePerHour: 10, preSleepWaitEnabled: false },
      proactive: { enabled: false, ownerPrivateEnabled: false },
    });
    const tweakInEco = await harness.callApi('POST', '/api/socialV2/config', {
      activePreset: '',
      wake: { recommendedProbability: 0.02, maxWakePerHour: 11 },
    });
    assert.equal(tweakInEco.status, 200);
    assert.equal(tweakInEco.payload?.config?.activePreset, '');

    const getCheck = await harness.callApi('GET', '/api/socialV2/config');
    assert.equal(getCheck.payload?.config?.activePreset, '');
    assert.equal(getCheck.payload?.config?.customPresets?.length, 2);
    const presetA = getCheck.payload.config.customPresets.find((p) => p.id === idA);
    const presetB = getCheck.payload.config.customPresets.find((p) => p.id === idB);
    assert.equal(presetA?.socialV2?.wake?.recommendedProbability, 0.08);
    assert.equal(presetA?.socialV2?.wake?.maxWakePerHour, 24);
    assert.equal(presetA?.socialV2?.proactive?.enabled, true);
    assert.equal(presetB?.socialV2?.wake?.recommendedProbability, 0.01);
    assert.equal(presetB?.socialV2?.wake?.maxWakePerHour, 6);

    // 4. 一键切回第一套预设「周末开黑」，验证所有参数完整还原
    const applyA = await harness.callApi('POST', '/api/socialV2/custom-preset', {
      action: 'apply',
      id: idA,
      forceSyncSessions: true,
    });
    assert.equal(applyA.status, 200);
    assert.equal(applyA.payload?.activePreset, `custom:${idA}`);
    assert.equal(harness.cfg.socialV2.wake.recommendedProbability, 0.08);
    assert.equal(harness.cfg.socialV2.wake.maxWakePerHour, 24);
    assert.equal(harness.cfg.socialV2.wake.preSleepWaitEnabled, true);
    assert.equal(harness.cfg.socialV2.proactive.enabled, true);
    assert.equal(harness.cfg.slang.autoExtract, true);
    assert.equal(harness.getAppliedMaxConc(), 3);

    // 5. 定向更新第二套预设「深夜挂机」而不影响第一套「周末开黑」
    await harness.callApi('POST', '/api/socialV2/config', {
      activePreset: '',
      wake: { recommendedProbability: 0.04, maxWakePerHour: 14 },
    });
    const overwriteB = await harness.callApi('POST', '/api/socialV2/custom-preset', {
      action: 'save',
      id: idB,
      createNew: false,
    });
    assert.equal(overwriteB.status, 200);
    assert.equal(overwriteB.payload?.activePreset, `custom:${idB}`);
    const afterOverwriteA = overwriteB.payload.customPresets.find((p) => p.id === idA);
    const afterOverwriteB = overwriteB.payload.customPresets.find((p) => p.id === idB);
    assert.equal(afterOverwriteA?.socialV2?.wake?.recommendedProbability, 0.08);
    assert.equal(afterOverwriteB?.socialV2?.wake?.recommendedProbability, 0.04);
    assert.equal(afterOverwriteB?.socialV2?.wake?.maxWakePerHour, 14);

    // 6. 重命名与删除
    const renameB = await harness.callApi('POST', '/api/socialV2/custom-preset', {
      action: 'rename',
      id: idB,
      name: '工作日摸鱼',
    });
    assert.equal(renameB.status, 200);
    assert.equal(renameB.payload?.preset?.name, '工作日摸鱼');

    const delB = await harness.callApi('POST', '/api/socialV2/custom-preset', {
      action: 'delete',
      id: idB,
    });
    assert.equal(delB.status, 200);
    assert.equal(delB.payload?.customPresets?.length, 1);
    assert.equal(delB.payload?.activePreset, '', '删除当前生效预设后应回到未锁定微调态');
    assert.equal(delB.payload?.customPresets?.[0]?.id, idA);
  } finally {
    harness.cleanup();
  }
});

test('旧版单槽 customPreset 平滑迁移与 12 套容量上限保护', async () => {
  const harness = buildRouteHarness({
    agy: { maxConcurrentTurns: 2 },
    slang: { enabled: true, autoExtract: false, autoResearch: false },
    socialV2: {
      enabled: true,
      activePreset: 'custom',
      customPreset: {
        savedAt: 1700000000000,
        socialV2: {
          wake: { recommendedProbability: 0.07, maxWakePerHour: 19 },
          proactive: { enabled: true, probability: 0.22 },
        },
        slang: { enabled: true, autoExtract: true, autoResearch: false },
        maxConcurrentTurns: 3,
      },
      wake: { recommendedProbability: 0.03, maxWakePerHour: 12 },
      proactive: { enabled: false, probability: 0.2 },
    },
  });

  try {
    // 旧版单槽 customPreset 自动在 GET /api/socialV2/config 中映射为 id='default' 预设
    const getMigrated = await harness.callApi('GET', '/api/socialV2/config');
    assert.equal(getMigrated.payload?.config?.customPresets?.length, 1);
    assert.equal(getMigrated.payload?.config?.customPresets?.[0]?.id, 'default');
    assert.equal(getMigrated.payload?.config?.customPresets?.[0]?.name, '自定义');

    // 再连续新建 11 套（总计 12 套）全部成功，第 13 套返回 400
    for (let i = 2; i <= 12; i += 1) {
      const r = await harness.callApi('POST', '/api/socialV2/custom-preset', {
        action: 'save',
        name: `预设-${i}`,
        createNew: true,
      });
      assert.equal(r.status, 200);
    }
    const overflow = await harness.callApi('POST', '/api/socialV2/custom-preset', {
      action: 'save',
      name: '预设-13',
      createNew: true,
    });
    assert.equal(overflow.status, 400);
  } finally {
    harness.cleanup();
  }
});

test('前端防静默覆盖源码门禁：social-v2.js 与 updater-shared.js 不再调用 custom-preset 自动覆盖存档', () => {
  const root = process.cwd();
  const socialV2View = fs.readFileSync(path.join(root, 'public', 'views', 'social-v2.js'), 'utf8');
  const updaterSharedView = fs.readFileSync(path.join(root, 'public', 'views', 'updater-shared.js'), 'utf8');
  const onboardingView = fs.readFileSync(path.join(root, 'public', 'views', 'onboarding.js'), 'utf8');
  const consoleHtml = assembleConsoleTemplate(path.join(root, 'public', 'console.html'));

  assert.equal(
    socialV2View.includes('/api/socialV2/custom-preset'),
    false,
    'social-v2.js 日常保存配置或切换功能开关时严禁静默调用 custom-preset 覆盖用户预设',
  );
  assert.equal(
    updaterSharedView.includes('/api/socialV2/custom-preset'),
    false,
    'updater-shared.js 拖动唤醒滑块时严禁静默调用 custom-preset 覆盖用户预设',
  );
  assert.equal(
    onboardingView.includes('window.prompt(') || onboardingView.includes('window.confirm('),
    false,
    '预设命名与删除应使用内联编辑栏与二次点击确认，避免 Electron/AGY WebView 拦截原生弹窗',
  );
  assert.equal(consoleHtml.includes('id="v2CustomPresetsList"'), true);
  assert.equal(consoleHtml.includes('id="v2PresetEditorBar"'), true);
});
