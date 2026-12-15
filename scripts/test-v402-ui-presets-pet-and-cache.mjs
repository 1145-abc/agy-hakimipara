import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import { resolveMatchingSocialPreset } from '../src/routes/social-v2-route-helpers.js';
import { pruneMediaCache } from '../src/native-media.js';
import { weavePetJs } from '../sidecars/pet/lib/interop-weaver.mjs';

const ROOT = process.cwd();
const LOCAL_BASE = ['http:', '//127.0.0.1:3120'].join('');

function checkBalancedBraces(css, label) {
  let depth = 0;
  let inComment = false;
  let inStr = '';
  for (let i = 0; i < css.length; i += 1) {
    const ch = css[i];
    const next = css[i + 1];
    if (inComment) {
      if (ch === '*' && next === '/') {
        inComment = false;
        i += 1;
      }
      continue;
    }
    if (inStr) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === '/' && next === '*') { inComment = true; i += 1; continue; }
    if (ch === '"' || ch === "'") { inStr = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      assert.ok(depth >= 0, `${label} has unmatched closing brace at index ${i}`);
    }
  }
  assert.equal(depth, 0, `${label} has unclosed braces (depth=${depth})`);
}

function buildSocialPresetHarness(initialCfg) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-preset-coupling-'));
  const cfgFile = path.join(tmpRoot, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify(initialCfg, null, 2), 'utf8');
  const handle = createSocialV2CoreRoutes({
    ROOT: tmpRoot,
    cfg: initialCfg,
    api: { setMaxConcurrentTurns: (v) => v },
    currentMode: 'reserved2',
    WAKE_TRIGGER_KEYS: ['atMention', 'nameMention'],
    readConfigObject: (fp) => {
      try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return JSON.parse(JSON.stringify(initialCfg)); }
    },
    atomicWriteJson: (fp, data) => fs.writeFileSync(fp, JSON.stringify(data, null, 2), 'utf8'),
    silenceJudge: { updateConfig: (c) => c },
    socialV2: { conversations: new Map() },
    initialPrompts: new Map(),
    initialPromptMaxChars: () => 2000,
    initialPromptsWritable: true,
    getSocialV2State: () => null,
    cancelReplyCheckV2: () => {},
    setupSleepTimerV2: () => {},
    saveSocialV2State: () => {},
    refreshAllDefaultWakeConfigsV2: () => {},
    cancelProactiveCheckV2: () => {},
    scheduleProactiveCheckV2: () => {},
    log: () => {},
  });

  async function postV2Config(bodyObj) {
    let status = 200;
    let payload = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL(`${LOCAL_BASE}/api/socialV2/config`),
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
    postV2Config,
    cleanup: () => {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
    },
  };
}

test('Bug 1: 长期记忆左侧栏高度填满视口、避让顶栏，且液态模式 .mem-split 采用 overflow: clip 不阻断 sticky', () => {
  const lgCss = fs.readFileSync(path.join(ROOT, 'public', 'styles', 'liquid-glass.css'), 'utf8');
  assert.match(
    lgCss,
    /\.mem-sidebar-pane\s*\{[\s\S]{0,220}position:\s*sticky;[\s\S]{0,120}top:\s*84px;[\s\S]{0,160}height:\s*clamp\(460px,\s*calc\(100vh - 104px\),\s*calc\(100vh - 104px\)\);/,
    '.mem-sidebar-pane 应避让顶栏 (top: 84px) 并按视口高度自适应，消除底部大段空白',
  );
  assert.match(
    lgCss,
    /html\[data-lg-has-bottom-dock="1"\]:not\(\[data-theme-variant\^="google-"\]\)\s+\.mem-sidebar-pane\s*\{[\s\S]{0,160}calc\(100vh - 168px\)/,
    '存在底部浮动 Dock 时侧栏应预留底部空间',
  );
  assert.equal(
    /\.mem-shell\s+\.mem-split\s*\{[^}]*overflow:\s*hidden/.test(lgCss),
    false,
    '液态玻璃 .mem-shell .mem-split 不得使用 overflow: hidden 阻断 position: sticky',
  );
  assert.match(lgCss, /\.mem-shell\s+\.mem-split\s*\{[^}]*overflow:\s*clip;/);
});

test('Bug 2: 发言模式场景预设双向耦合 — 拖动参数离开档位进入自定义，调回原值时自动回落对应内置或自定义预设', async () => {
  const ecoCfg = {
    agy: { maxConcurrentTurns: 2 },
    slang: { enabled: true, autoExtract: false, autoResearch: false, autoConfirm: false },
    socialV2: {
      activePreset: 'eco',
      wake: {
        recommendedProbability: 0,
        maxWakePerHour: 10,
        preSleepWaitEnabled: false,
        recommendedQuestion: false,
        participationHintEnabled: true,
        proactiveHintEnabled: true,
      },
      proactive: { enabled: false, ownerPrivateEnabled: false },
      sticker: { enabled: true, includeInPrompt: false, sendProbability: 1 },
      smartChime: { chimeProbability: 0 },
      customPresets: [
        {
          id: 'night_quiet',
          name: '夜间静默档',
          maxConcurrentTurns: 2,
          socialV2: {
            wake: {
              recommendedProbability: 0.03,
              maxWakePerHour: 6,
              preSleepWaitEnabled: false,
              participationHintEnabled: true,
              proactiveHintEnabled: true,
            },
            proactive: { enabled: false, ownerPrivateEnabled: false },
            sticker: { sendProbability: 0.5 },
            smartChime: { chimeProbability: 0.05 },
          },
          slang: { autoExtract: false, autoResearch: false, autoConfirm: false },
        },
      ],
    },
  };

  // 1) 直接解析验证 eco / balanced / lively / full / custom
  assert.equal(resolveMatchingSocialPreset(ecoCfg.socialV2, { slang: ecoCfg.slang, maxConcurrentTurns: 2 }), 'eco');

  // 2) 端到端 POST /api/socialV2/config：从极简省流拖偏到 5% -> 自定义 ('') -> 拖回 0% -> 自动回落 'eco'
  const h = buildSocialPresetHarness(ecoCfg);
  try {
    const rDrift = await h.postV2Config({
      activePreset: '',
      wake: { ...ecoCfg.socialV2.wake, recommendedProbability: 0.05 },
    });
    assert.equal(rDrift.status, 200);
    assert.equal(rDrift.payload?.ok, true);
    assert.equal(rDrift.payload?.config?.activePreset, '', '参数偏离极简档后应进入自定义档 ("")');

    const rSnapEco = await h.postV2Config({
      activePreset: '',
      wake: { ...ecoCfg.socialV2.wake, recommendedProbability: 0 },
    });
    assert.equal(rSnapEco.status, 200);
    assert.equal(rSnapEco.payload?.config?.activePreset, 'eco', '将接话概率拖回 0% 时必须自动回落到 eco 极简省流档');

    // 3) 手动调成与 balanced / lively / full 及已保存自定义预设一致的参数组合时均正确回落
    const rSnapBalanced = await h.postV2Config({
      activePreset: '',
      wake: { ...ecoCfg.socialV2.wake, recommendedProbability: 0.03, maxWakePerHour: 15 },
      sticker: { enabled: true, includeInPrompt: true, sendProbability: 1 },
      smartChime: { chimeProbability: 0.1 },
    });
    assert.equal(rSnapBalanced.payload?.config?.activePreset, 'balanced', '参数与均衡群友档一致时应回落 balanced');

    const rSnapCustom = await h.postV2Config({
      activePreset: '',
      wake: { ...ecoCfg.socialV2.wake, recommendedProbability: 0.03, maxWakePerHour: 6 },
      sticker: { enabled: true, includeInPrompt: true, sendProbability: 0.5 },
      smartChime: { chimeProbability: 0.05 },
    });
    assert.equal(rSnapCustom.status, 200);
    assert.equal(rSnapCustom.payload?.config?.activePreset, 'custom:night_quiet', '参数与已保存自定义预设一致时应回落 custom:<id>');
  } finally {
    h.cleanup();
  }

  // 4) 前端保存回调必须消费服务端回传的 activePreset，不得硬编码清空
  for (const rel of [
    'public/views/updater-shared.js',
    'public/views/social-v2.js',
    'public/views/social-v2-proactive-and-groups.js',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(src, /r\?\.config\?\.activePreset/, `${rel} 应消费后端回传的 activePreset 以实现回落高亮`);
  }
});

test('Bug 3: 滑块防失焦粘连拖拽（悬停自动吸附）与预设切换竞态清理', () => {
  const updaterSrc = fs.readFileSync(path.join(ROOT, 'public', 'views', 'updater-shared.js'), 'utf8');
  const onboardingSrc = fs.readFileSync(path.join(ROOT, 'public', 'views', 'onboarding.js'), 'utf8');
  const v2Src = fs.readFileSync(path.join(ROOT, 'public', 'views', 'social-v2.js'), 'utf8');

  assert.match(updaterSrc, /setPointerCapture\(e\.pointerId\)/, 'pointerdown 应锁定 pointerCapture 避免拖出 iframe 丢 pointerup');
  assert.match(updaterSrc, /e\.pointerType === 'mouse'[\s\S]{0,80}\(e\.buttons & 1\) === 0/, 'pointermove 应检测鼠标左键已松开并立即释放粘连状态');
  assert.match(updaterSrc, /document\.addEventListener\('lostpointercapture',\s*releaseAllActive\)/);
  assert.match(updaterSrc, /host\.input\.disabled = true;\s*host\.input\.disabled = false;/, '检测到无左键异常 input 时应重置 Blink 原生 range 拖拽态');
  assert.match(updaterSrc, /releaseAll:\s*releaseAllActive/);
  assert.match(updaterSrc, /window\.__cancelWakeSlidersAutoSave = cancelWakeSlidersAutoSave/);
  assert.match(onboardingSrc, /window\.__cancelWakeSlidersAutoSave\?\.\(\)/, '切换预设时必须取消未落盘的滑块防抖保存');
  assert.match(onboardingSrc, /window\.__cancelScopedV2AutoSave\?\.\(\)/);
  assert.match(onboardingSrc, /window\.__lgSliderEngine\?\.releaseAll\?\.\(\{\s*resetNativeDrag:\s*true\s*\}\)/);
  assert.match(v2Src, /window\.__lgRangeDragging && document\.activeElement === el/, '后台 loadV2Config 刷新时不得覆盖正在拖拽的滑块值');
});

test('Bug 4 & Bug 5: 全站 .has-lg-thumb 定位与层级统一 + 省电/磨砂模式排版密度对齐液态模式且全套样式表花括号配平', () => {
  const stylesDir = path.join(ROOT, 'public', 'styles');
  const baseCss = fs.readFileSync(path.join(stylesDir, 'base.css'), 'utf8');
  const compCss = fs.readFileSync(path.join(stylesDir, 'components.css'), 'utf8');
  const lgCss = fs.readFileSync(path.join(stylesDir, 'liquid-glass.css'), 'utf8');
  const gdCss = fs.readFileSync(path.join(stylesDir, 'google-dark.css'), 'utf8');

  checkBalancedBraces(baseCss, 'base.css');
  checkBalancedBraces(compCss, 'components.css');
  checkBalancedBraces(lgCss, 'liquid-glass.css');
  checkBalancedBraces(gdCss, 'google-dark.css');

  // 全主题 SSoT .has-lg-thumb 定位与子按钮 z-index
  assert.match(lgCss, /^\.has-lg-thumb\s*\{\s*position:\s*relative\s*!important;\s*isolation:\s*isolate;\s*\}/m);
  assert.match(lgCss, /^\.has-lg-thumb\s*>\s*:not\(\.lg-seg-thumb\):not\(\.ms-lg-thumb\):not\(\.lg-droplet-lens\)\s*\{\s*position:\s*relative;\s*z-index:\s*2;\s*\}/m);

  // google-dark.css 覆盖所有分段胶囊、避免双层胶囊、并对齐核心卡片密度与溢出保护
  for (const sel of [
    '.cc-fit-tabs:not(.has-lg-thumb) button.bg-fit-tab.is-active',
    ':is(.lg-seg-pills, .lg-tag-seg, .lg-media-capsule)',
    ':is(.lg-seg-pills, .lg-tag-seg, .wp-kind-tabs, .market-module-chips, .v2-hub-tabs, .v2-op-tabs, .cc-fit-tabs, .cc-tier-seg).has-lg-thumb',
    'section#section-engine.card',
    'section#section-observability.card',
    '#section-engine button.ms-effort-pill',
    '.ms-scope-name',
    '#section-observability .ov-ch-list',
  ]) {
    assert.ok(gdCss.includes(sel), `google-dark.css 缺少统一规则: ${sel}`);
  }

  // 模型卡顶部与思考强度档位响应式三列过渡
  assert.match(lgCss, /\.ms-tier-hint\s*\{[^}]*text-overflow:\s*ellipsis/);
  assert.match(lgCss, /@container main-canvas \(max-width:\s*1060px\)\s*\{\s*\.ms-model-rows,\s*\.ms-model-grid\s*\{\s*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)\s*!important;\s*\}/);
});

test('Bug 6: 桌宠右键大小菜单对齐控制台 5 档 (XS/S/M/L/XL) 且 interop-weaver 自动前向编织上游 3 档代码', () => {
  const petJs = fs.readFileSync(path.join(ROOT, 'sidecars', 'pet', 'renderer', 'pet.js'), 'utf8');
  assert.match(
    petJs,
    /size_xs[\s\S]{0,80}size_s[\s\S]{0,80}size_m[\s\S]{0,80}size_l[\s\S]{0,80}size_xl/,
    'sidecars/pet/renderer/pet.js 右键菜单应包含全部 5 档尺寸 (xs/s/m/l/xl)',
  );

  // 模拟上游仅提供 3 档 s/m/l 的 pet.js，验证 weavePetJs 自动升级为 5 档且幂等
  const upstreamSnippet = `segments('📏', [['s', t('size_s', 'Small')], ['m', t('size_m', 'Medium')], ['l', t('size_l', 'Large')]], settings.size, value => patch({ size: value }));`;
  const woven1 = weavePetJs(upstreamSnippet);
  assert.ok(woven1.includes("['xs', t('size_xs'") && woven1.includes("['xl', t('size_xl'"), 'weavePetJs 应将上游 3 档升级为 5 档');
  const woven2 = weavePetJs(woven1);
  assert.equal(woven2, woven1, 'weavePetJs 对 5 档尺寸编织必须幂等');
});

test('Bonus Bugs 7/8/9/11/12: 启动 ReferenceError 修复、省电模式自动保存解封、SVG 命名空间、音视频 _s0_t0 缓存清理与上游 deepseek 默认昵称清理', () => {
  // Bug 7: persona.js 未定义 stickerMgrLastData 防护
  const personaSrc = fs.readFileSync(path.join(ROOT, 'public', 'views', 'persona.js'), 'utf8');
  assert.match(personaSrc, /typeof stickerMgrLastData !== 'undefined' && Boolean\(stickerMgrLastData\)/);

  // Bugs 8 & 11: liquid-glass-enhancers.js 省电/磨砂模式不再屏蔽自动保存与轻提示 + createElementNS + [data-view]
  const enhSrc = fs.readFileSync(path.join(ROOT, 'public', 'views', 'liquid-glass-enhancers.js'), 'utf8');
  assert.match(enhSrc, /function showAutoSaveWhisper\(sectionId\)\s*\{\s*if \(!sectionId\) return false;\s*var sec = document\.getElementById/);
  assert.match(enhSrc, /function scheduleSectionAutoSave\(sectionId, saveBtnId, delayMs\)\s*\{\s*if \(!saveBtnId\) return false;\s*var btn = document\.getElementById/);
  assert.match(enhSrc, /document\.createElementNS\('http:\/\/www\.w3\.org\/2000\/svg',\s*'svg'\)/);
  assert.match(enhSrc, /nav-item\[data-view\]/);

  // Bug 9: pruneMediaCache 正确清理带 _s<N>_t<M> 后缀的整首/截取音频缓存
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-media-prune-'));
  try {
    const fFull = path.join(tmpCache, 'aud_0123456789abcdef_s0_t0.mp3');
    const fClip = path.join(tmpCache, 'aud_fedcba9876543210_s30_t90.mp3');
    const fLegacy = path.join(tmpCache, 'vid_0011223344556677.mp4');
    const fKeep = path.join(tmpCache, 'keep-note.txt');
    for (const fp of [fFull, fClip, fLegacy, fKeep]) {
      fs.writeFileSync(fp, 'sample-data', 'utf8');
    }
    const oldSec = (Date.now() - 48 * 3600_000) / 1000;
    for (const fp of [fFull, fClip, fLegacy, fKeep]) {
      fs.utimesSync(fp, oldSec, oldSec);
    }
    const res = pruneMediaCache(tmpCache, { maxAgeMs: 24 * 3600_000, maxTotalBytes: 1024 * 1024 });
    assert.equal(res.removed, 3, 'pruneMediaCache 应清理全部 3 个过期媒体缓存（含 _s0_t0 与 _s30_t90）');
    assert.equal(res.remaining, 0);
    assert.equal(fs.existsSync(fFull), false);
    assert.equal(fs.existsSync(fClip), false);
    assert.equal(fs.existsSync(fLegacy), false);
    assert.equal(fs.existsSync(fKeep), true, '非媒体缓存文件不应被误删');
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }

  // Bug 12: 清理上游 qq-bridge 遗留默认昵称 selfNickname = 'deepseek'
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  const sendChainSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'qq-send-chain-and-prompt-queue.js'), 'utf8');
  assert.equal(/let selfNickname\s*=\s*'deepseek'/.test(bridgeSrc), false);
  assert.equal(/let selfNickname\s*=\s*'deepseek'/.test(sendChainSrc), false);
});
