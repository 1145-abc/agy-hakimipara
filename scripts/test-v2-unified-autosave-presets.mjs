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
import vm from 'node:vm';
import { createWakeAndRoleHelpers } from '../src/bridge/social-v2-wake-and-role-helpers.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';

function makeLocalUrl(endpoint) {
  return new URL(`http://127.0.0.1:3120${endpoint}`);
}

test('后端会话同步：自动收尾会话跟随全局更新，单群管理员微调在预设/滑块同步下保留且支持 forceSyncSessions=all 重置', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-v2-unified-sync-'));
  const cfgFile = path.join(tmpRoot, 'config.json');
  const cfg = {
    agy: { maxConcurrentTurns: 2 },
    slang: { enabled: true, autoExtract: false, autoResearch: false },
    socialV2: {
      enabled: true,
      activePreset: 'balanced',
      wake: {
        defaultMode: 'diving',
        recommendedProbability: 0.03,
        recommendedAtMention: true,
        recommendedNameMention: true,
        recommendedQuestion: false,
        recommendedPoke: true,
        recommendedKeywords: ['测试词A'],
        maxWakePerHour: 15,
        lockAgentWakeOverride: true,
        batchWindowMs: 8000,
        directBatchWindowMs: 600,
      },
      proactive: { enabled: false, ownerPrivateEnabled: false, probability: 0.2 },
      repeatChain: { enabled: true },
      longForward: { enabled: true },
      groupWelcome: { enabled: true, mode: 'ai', template: '欢迎 {name} 喵~' },
      silenceJudge: { mode: 'enforce', threshold: 0.42 },
    },
  };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), 'utf8');

  const convs = new Map([
    [
      'group:mark_read_closed',
      {
        wakeConfig: {
          mode: 'diving',
          infinite: true,
          confirmedBy: 'mark_read',
          triggers: { probability: 0.03, question: false, keywords: ['旧词'] },
        },
      },
    ],
    [
      'group:speak_closed',
      {
        wakeConfig: {
          mode: 'diving',
          infinite: true,
          confirmedBy: 'send_message_through_seq',
          maxWakePerHour: 22,
          triggers: { probability: 0.03, question: false, keywords: ['旧词'] },
        },
      },
    ],
    [
      'group:agent_locked',
      {
        wakeConfig: {
          mode: 'diving',
          infinite: true,
          confirmedBy: 'set_wake_config',
          triggers: { probability: 0.03, question: false, keywords: ['旧词'] },
        },
      },
    ],
    [
      'group:admin_custom',
      {
        wakeConfig: {
          mode: 'diving',
          infinite: true,
          confirmedBy: 'set_wake_config_admin',
          maxWakePerHour: 40,
          triggers: { probability: 0.18, atMention: true, nameMention: true, question: true, keywords: ['专属词'] },
        },
      },
    ],
  ]);

  const wakeHelpers = createWakeAndRoleHelpers({
    ROLES_DIR: tmpRoot,
    ROLE_STATE_FILE: path.join(tmpRoot, 'role-state.json'),
    ROLE_INJECT_FILE: path.join(tmpRoot, 'role-inject.json'),
    SESSION_WAKE_PRESETS: {
      at_only: { mode: 'diving', atMention: true, nameMention: false, question: false, poke: false, anyMessage: false, probability: 0, proactiveDisabled: true },
      eco: { mode: 'diving', atMention: true, nameMention: true, question: false, poke: true, anyMessage: false, probability: 0.03, proactiveDisabled: true },
    },
    getCfg: () => cfg,
    getSocialV2: () => ({ conversations: convs }),
    seenForwardIds: new Map(),
    forwardMediaRefs: new Map(),
    getRoleInjectMaxChars: () => 2000,
    sanitizeForwardId: (x) => String(x || ''),
    canonicalV2Key: (k) => String(k || '').trim(),
    parsePlatformKey: () => null,
    resolveSessionPlatform: () => null,
    normalizeOwnerProactiveState: () => ({}),
    rememberAgentToken: () => {},
    saveSocialV2State: () => {},
    cancelReplyCheckV2: () => {},
    cancelProactiveCheckV2: () => {},
    scheduleProactiveCheckV2: () => {},
    setupSleepTimerV2: () => {},
    selectHybridMemories: (xs) => xs,
    sanitizeUntrustedText: (s) => String(s || ''),
    readRoleState: () => ({ role: '' }),
    resolveSessionRole: () => '',
    sanitizeRoleName: (s) => String(s || ''),
    selectRoleText: (s) => String(s || ''),
    truncateText: (s) => String(s || ''),
    atomicWriteJson: () => {},
  });

  let latestSilenceCfg = null;
  const handle = createSocialV2CoreRoutes({
    ROOT: tmpRoot,
    cfg,
    api: { setMaxConcurrentTurns: (v) => v },
    currentMode: 'reserved2',
    WAKE_TRIGGER_KEYS: ['atMention', 'nameMention', 'question', 'poke', 'keywords', 'probability', 'anyMessage'],
    readConfigObject: (fp) => JSON.parse(fs.readFileSync(fp, 'utf8')),
    atomicWriteJson: (fp, data) => fs.writeFileSync(fp, JSON.stringify(data, null, 2), 'utf8'),
    silenceJudge: { updateConfig: (c) => { latestSilenceCfg = c; return c; } },
    socialV2: { conversations: convs },
    initialPrompts: new Map(),
    initialPromptMaxChars: () => 2000,
    initialPromptsWritable: true,
    getSocialV2State: (k) => convs.get(k) || null,
    cancelReplyCheckV2: () => {},
    setupSleepTimerV2: () => {},
    saveSocialV2State: () => {},
    refreshAllDefaultWakeConfigsV2: () => wakeHelpers.refreshAllDefaultWakeConfigsV2(),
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

  try {
    // 1. 不带 forceSyncSessions 的普通自动保存（例如改了提问唤醒或推荐关键词）：
    //    mark_read / send_message_through_seq / 锁定态 set_wake_config 均必须热同步最新全局触发器，
    //    且保留单群自定义 maxWakePerHour 与 set_wake_config_admin 群的独立概率！
    const r1 = await callApi('POST', '/api/socialV2/config', {
      activePreset: '',
      wake: {
        recommendedProbability: 0.07,
        recommendedQuestion: true,
        recommendedKeywords: ['新词1', '新词2'],
      },
    });
    assert.equal(r1.status, 200);
    assert.equal(convs.get('group:mark_read_closed').wakeConfig.triggers.probability, 0.07);
    assert.equal(convs.get('group:mark_read_closed').wakeConfig.triggers.question, true);
    assert.deepEqual(convs.get('group:mark_read_closed').wakeConfig.triggers.keywords, ['新词1', '新词2']);
    assert.equal(convs.get('group:speak_closed').wakeConfig.triggers.probability, 0.07);
    assert.equal(convs.get('group:speak_closed').wakeConfig.maxWakePerHour, 22, '单群小时上限不得被普通刷新抹除');
    assert.equal(convs.get('group:agent_locked').wakeConfig.triggers.probability, 0.07);
    assert.equal(convs.get('group:admin_custom').wakeConfig.triggers.probability, 0.18, '管理员单群独立微调概率必须保留');
    assert.equal(convs.get('group:admin_custom').wakeConfig.maxWakePerHour, 40);

    // 2. 拖动全局滑块或切场景预设（forceSyncSessions: true）：
    //    不应误抹掉管理员专门微调过的 set_wake_config_admin 群！
    const r2 = await callApi('POST', '/api/socialV2/config', {
      activePreset: 'lively',
      forceSyncSessions: true,
      wake: { recommendedProbability: 0.05, maxWakePerHour: 20 },
    });
    assert.equal(r2.status, 200);
    assert.equal(convs.get('group:mark_read_closed').wakeConfig.triggers.probability, 0.05);
    assert.equal(convs.get('group:admin_custom').wakeConfig.confirmedBy, 'set_wake_config_admin');
    assert.equal(convs.get('group:admin_custom').wakeConfig.triggers.probability, 0.18, '切全局预设时保留管理员单群微调');
    assert.equal(convs.get('group:admin_custom').wakeConfig.maxWakePerHour, 40);

    // 3. 自定义预设完整快照覆盖 repeatChain / longForward / groupWelcome / silenceJudge
    const saveCp = await callApi('POST', '/api/socialV2/custom-preset', {
      action: 'save',
      name: '全量快照测试',
      createNew: true,
    });
    assert.equal(saveCp.status, 200);
    const cpId = saveCp.payload.preset.id;
    assert.equal(saveCp.payload.preset.socialV2.groupWelcome?.enabled, true);
    assert.equal(saveCp.payload.preset.socialV2.groupWelcome?.mode, 'ai');
    assert.equal(saveCp.payload.preset.socialV2.silenceJudge?.mode, 'enforce');

    await callApi('POST', '/api/socialV2/config', {
      groupWelcome: { enabled: false, mode: 'template' },
      repeatChain: { enabled: false },
      longForward: { enabled: false },
      activePreset: '',
    });
    cfg.socialV2.silenceJudge = { mode: 'off', threshold: 0.3 };

    const applyCp = await callApi('POST', '/api/socialV2/custom-preset', {
      action: 'apply',
      id: cpId,
      forceSyncSessions: true,
    });
    assert.equal(applyCp.status, 200);
    assert.equal(cfg.socialV2.groupWelcome.enabled, true);
    assert.equal(cfg.socialV2.groupWelcome.mode, 'ai');
    assert.equal(cfg.socialV2.repeatChain.enabled, true);
    assert.equal(cfg.socialV2.longForward.enabled, true);
    assert.equal(cfg.socialV2.silenceJudge.mode, 'enforce');
    assert.equal(latestSilenceCfg?.mode, 'enforce');

    // 4. 点击「重置单群微调并同步全群」（forceSyncSessions: 'all'）：
    //    连 set_wake_config_admin 单群微调与单群 maxWakePerHour 一并重置回全局默认！
    const r4 = await callApi('POST', '/api/socialV2/config', {
      activePreset: '',
      forceSyncSessions: 'all',
      wake: { recommendedProbability: 0.04, maxWakePerHour: 16 },
    });
    assert.equal(r4.status, 200);
    assert.equal(convs.get('group:admin_custom').wakeConfig.confirmedBy, 'default');
    assert.equal(convs.get('group:admin_custom').wakeConfig.triggers.probability, 0.04);
    assert.equal(convs.get('group:admin_custom').wakeConfig.maxWakePerHour, undefined);
    assert.equal(convs.get('group:speak_closed').wakeConfig.maxWakePerHour, undefined);
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  }
});

test('前端发言模式自动保存统一性与预设防冲突静态+沙盒契约验证', () => {
  const root = process.cwd();
  const consoleHtml = assembleConsoleTemplate(path.join(root, 'public', 'console.html'));
  const socialV2Js = fs.readFileSync(path.join(root, 'public', 'views', 'social-v2.js'), 'utf8');
  const updaterSharedJs = fs.readFileSync(path.join(root, 'public', 'views', 'updater-shared.js'), 'utf8');
  const onboardingJs = fs.readFileSync(path.join(root, 'public', 'views', 'onboarding.js'), 'utf8');
  const sessionsJs = fs.readFileSync(path.join(root, 'public', 'views', 'sessions.js'), 'utf8');

  // 1. 四个唤醒滑块全部绑定 change -> scheduleWakeSlidersAutoSave，且重置按钮走 forceSyncSessions: 'all'
  for (const sliderId of ['v2ProbSlider', 'v2HourLimitSlider', 'v2StickerProbSlider', 'v2ConcurrencySlider']) {
    assert.match(
      updaterSharedJs,
      new RegExp(`getElementById\\('${sliderId}'\\)\\?\\.addEventListener\\('change',\\s*scheduleWakeSlidersAutoSave\\)`),
      `${sliderId} 必须绑定防抖自动保存`,
    );
  }
  assert.equal(updaterSharedJs.includes("collectWakeSlidersPayload('all')"), true, '重置单群微调按钮应发送 forceSyncSessions=all');
  assert.equal(consoleHtml.includes('重置单群微调并同步全群'), true);

  // 2. 冗余手动保存按钮在 HTML 中均已统一隐藏，而保留 DOM ID 兼容既有自动保存点击桥
  for (const hiddenBtnId of ['cgSaveBtn', 'v2MusicSaveConfigBtn', 'v2FcSaveBtn', 'v2TrpgSaveBtn', 'qzSaveConfigBtn']) {
    assert.match(
      consoleHtml,
      new RegExp(`id="${hiddenBtnId}"[^>]*hidden`),
      `${hiddenBtnId} 应在 HTML 中标记 hidden，由防抖自动保存接管`,
    );
  }

  // 3. 上下文护栏自动保存绝不触碰 activePreset，而智能插话/回复速度/蹲守/合并/欢迎语微调均显式置 activePreset: ''
  assert.equal(updaterSharedJs.includes("api('/api/context-guard', 'POST'") && !updaterSharedJs.slice(updaterSharedJs.indexOf('saveContextGuardFromUi')).includes('activePreset'), true);
  assert.equal(updaterSharedJs.includes('smartChime: scPayload, activePreset: \'\''), true);
  assert.equal(sessionsJs.includes('window.__cgHydratingForm = true'), true);
  assert.equal(socialV2Js.includes('window.__v2UnifiedAutoSaveActive = true'), true);
  assert.equal(socialV2Js.includes("} else if (c.activePreset === '') {\n      activeEcoPreset = '';"), true, '无自定义预设时 activePreset==="" 也必须保持手动微调态，严禁假高亮回内置预设');

  // 4. 四个内置预设均显式包含 sticker 与 smartChime，防止切换预设时残留 0% 表情或旧插话概率
  for (const presetKey of ['eco', 'balanced', 'lively', 'full']) {
    const idx = onboardingJs.indexOf(`${presetKey}: {`);
    assert.ok(idx > 0, `应找到内置预设 ${presetKey}`);
    const block = onboardingJs.slice(idx, idx + 650);
    assert.equal(block.includes('sticker:'), true, `${presetKey} 必须显式指定 sticker 默认配置`);
    assert.equal(block.includes('smartChime:'), true, `${presetKey} 必须显式指定 smartChime 默认配置`);
  }

  // 5. VM 沙盒验证 syncV2PresetCards：从自定义预设进入手动微调态时渲染「将当前修改同步到「XXX」」快捷同步按钮，且不覆盖原预设
  const noteNode = {
    textContent: '',
    _innerHTML: '',
    set innerHTML(v) { this._innerHTML = v; this.textContent = v; },
    get innerHTML() { return this._innerHTML; },
    addEventListener() {},
  };
  const customBtn = {
    dataset: { v2CustomId: 'cp_demo', presetName: '深夜水群', fullDesc: '测试描述' },
    classList: { toggle() {}, remove() {} },
    querySelector: () => ({ textContent: '' }),
  };
  const ecoBtn = {
    hidden: false,
    dataset: { v2EcoPreset: 'eco', fullDesc: '省流描述' },
    classList: { toggle() {}, remove() {} },
    querySelector: (sel) => ({ textContent: sel.includes('strong') ? '极简省流' : '' }),
  };
  const startIdx = socialV2Js.indexOf('function matchesV2CustomPreset');
  const endIdx = socialV2Js.indexOf('function updateV2PromptOverheadCard');
  const snippet = `
    let v2CustomPresetsCache = [{ id: 'cp_demo', name: '深夜水群', socialV2: { wake: { recommendedProbability: 0.06, maxWakePerHour: 18 } } }];
    let v2LastActiveCustomPresetId = '';
    const esc = (s) => String(s ?? '');
    const document = {
      getElementById: (id) => (id === 'v2ActivePresetNote' ? noteNode : null),
      querySelectorAll: (sel) => (sel === '[data-v2-eco-preset]' ? [ecoBtn] : (sel === '[data-v2-custom-id]' ? [customBtn] : [])),
    };
    ${socialV2Js.slice(startIdx, endIdx)}
  `;
  const ctx = { noteNode, customBtn, ecoBtn };
  vm.createContext(ctx);
  vm.runInContext(snippet, ctx);
  ctx.syncV2PresetCards('custom:cp_demo');
  assert.ok(noteNode.textContent.includes('当前档位（深夜水群）'));
  ctx.markV2ManualPresetState();
  assert.ok(noteNode.innerHTML.includes('data-v2-overwrite-last-custom="cp_demo"'), '从自定义预设进入手动微调时应提供一键同步回该预设的快捷按钮');
});
