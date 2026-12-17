import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createRefImageStore, detectRefImageMime } from '../src/ref-image-lib.js';
import { createExtensionsAndStickersRoutes } from '../src/routes/extensions-and-stickers.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createMemoryV2Routes } from '../src/routes/memory-v2.js';

const ROOT = process.cwd();
const BASE_ORIGIN = ['http:', '//127.0.0.1:3120'].join('');

const VALID_PNG_BUF = Buffer.from([
  '89504e470d0a1a0a',
  '0000000d4948445200000001000000010802000000907753de',
  '0000000c49444154789c63f8cfc0000003010100c9fe92ef',
  '0000000049454e44ae426082',
].join(''), 'hex');
const VALID_PNG_B64 = VALID_PNG_BUF.toString('base64');

test('PR #56: POST /api/ref-images/extract-outfit passes [{ buffer, mimeType }] for both upload & sourceRefId', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-pr56-'));
  try {
    const validPng = Buffer.from(VALID_PNG_B64, 'base64');
    assert.equal(detectRefImageMime(validPng), 'image/png');
    const store = createRefImageStore({ rootDir: tmpDir, log: () => {} });
    const saved = store.add({
      name: '测试立绘',
      category: 'character',
      dataBase64: VALID_PNG_B64,
    });

    const receivedRefs = [];
    const handle = createExtensionsAndStickersRoutes({
      extensionManager: { list: () => [] },
      officialPacksManager: {},
      refImageStore: store,
      stickerOps: {},
      clearSelfRefShownSessions: () => {},
      ROOT: tmpDir,
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      extractImageImpl: async ({ referenceImages, outputDir }) => {
        receivedRefs.push(referenceImages);
        fs.mkdirSync(outputDir, { recursive: true });
        const out = path.join(outputDir, `out-${receivedRefs.length}.png`);
        fs.writeFileSync(out, validPng);
        return { outputPath: out, elapsedMs: 42 };
      },
      log: () => {},
    });

    const postExtract = async (payload) => {
      const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
      req.method = 'POST';
      req.headers = {};
      let result = null;
      let status = 200;
      await handle(
        req,
        {},
        new URL(`${BASE_ORIGIN}/api/ref-images/extract-outfit`),
        {
          readBody: async () => payload,
          sendJson: (obj, code = 200) => {
            result = obj;
            status = code;
          },
        },
      );
      return { status, result };
    };

    // 1) Base64 upload path
    const r1 = await postExtract({
      dataBase64: `data:image/png;base64,${VALID_PNG_B64}`,
      style: 'flatlay',
      autoSave: false,
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.result?.ok, true);
    assert.deepEqual(receivedRefs[0], [{ buffer: validPng, mimeType: 'image/png' }]);
    assert.equal(Buffer.isBuffer(receivedRefs[0][0].buffer), true);

    // 2) Gallery sourceRefId path
    const r2 = await postExtract({
      sourceRefId: saved.id,
      style: 'mannequin',
      autoSave: false,
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.result?.ok, true);
    assert.deepEqual(receivedRefs[1], [{ buffer: validPng, mimeType: 'image/png' }]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Issue #57.1 & PR #58.1: google-* power-saving theme styles .is-active pills & tabs', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles', 'google-dark.css'), 'utf8');
  for (const sel of [
    'button.v2-speed-pill.is-active',
    'button.mem-filter-pill.is-active',
    'button.live-outcome-chip.is-active',
    '.wp-kind-tabs:not(.has-lg-thumb) button.wp-kind-tab.is-active',
  ]) {
    assert.ok(css.includes(sel), `google-dark.css missing active rule for ${sel}`);
  }
  assert.match(
    css,
    /button\.v2-speed-pill\.is-active[\s\S]{0,480}background:\s*var\(--m3-tonal-bg\)\s*!important[\s\S]{0,240}border-color:\s*var\(--accent\)\s*!important/,
  );
});

test('Issue #57.2: switching built-in scene presets preserves Persona kaomoji preference', () => {
  const onboardingSrc = fs.readFileSync(path.join(ROOT, 'public', 'views', 'onboarding.js'), 'utf8');
  assert.equal(/kaomoji:\s*\{\s*enabled:\s*(?:true|false)\s*\}/.test(onboardingSrc), false);
  assert.equal(onboardingSrc.includes('payload.kaomoji = chosen.kaomoji'), false);
});

test('Issue #57.3 & PR #58.2: overview & social-v2 preset cards accurately reflect manual fine-tuning ("")', () => {
  const routerSrc = (fs.readFileSync(path.join(ROOT, 'public', 'views', 'router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT, 'public', 'views', 'overview-dashboard.js'), 'utf8'));
  const startIdx = routerSrc.indexOf('let __ovLastMemOverview = null;');
  const endIdx = routerSrc.indexOf('function renderOverviewPresetTile(');
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'located overview preset functions in router.js');

  const ovNameEl = { textContent: '日常均衡' };
  const ctx = vm.createContext({
    __ovExtrasFetchAt: 123,
    v2CustomPresetsCache: [{ id: 'night', name: '夜间静默档' }],
    document: {
      getElementById: (id) => (id === 'ovPresetName' ? ovNameEl : null),
    },
  });
  vm.runInContext(routerSrc.slice(startIdx, endIdx), ctx);

  // Explicit empty activePreset -> 手动微调
  assert.equal(ctx.detectOverviewPresetLabel({ activePreset: 'balanced', wake: { recommendedProbability: 0.02 } }), '日常均衡');
  assert.equal(ctx.detectOverviewPresetLabel({ activePreset: '', wake: { recommendedProbability: 0.02 } }), '手动微调');
  // Legacy undefined activePreset -> heuristic fallback preserved
  assert.equal(ctx.detectOverviewPresetLabel({ wake: { recommendedProbability: 0.02 }, proactive: { enabled: false } }), '日常均衡');

  ctx.syncOverviewPresetFromV2('custom:night');
  assert.equal(ovNameEl.textContent, '夜间静默档');
  ctx.syncOverviewPresetFromV2('');
  assert.equal(ovNameEl.textContent, '手动微调');

  // Verify social-v2.js highlights #v2CustomPresetCard with badge "手动微调" when normActive === ''
  const v2Src = fs.readFileSync(path.join(ROOT, 'public', 'views', 'social-v2.js'), 'utf8');
  assert.match(v2Src, /const isManualTuning = normActive === '';/);
  assert.match(v2Src, /customCardEl\.dataset\.manualTuning = '1';/);
  assert.match(v2Src, /if \(customBadgeEl\) customBadgeEl\.textContent = '手动微调';/);
});

test('Issue #57.4 & PR #58.3: Windows cold-start avoids flashing CMD windows & dual-entry lock races', () => {
  const bootSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'bootstrap-fs-and-lock.js'), 'utf8');
  assert.match(
    bootSrc,
    /execFileSync\('netstat',\s*\['-ano',\s*'-p',\s*'TCP'\],\s*\{[^}]*windowsHide:\s*true/,
    'netstat must set windowsHide: true',
  );
  assert.match(
    bootSrc,
    /process\.platform === 'win32' && isHardened\(STATE_DIR\)/,
    'hardenStateDirAcl must fast-skip when STATE_DIR is already hardened on win32',
  );
  assert.match(
    bootSrc,
    /lockFresh = \(Date\.now\(\) - Number\(st\.mtimeMs \|\| 0\)\) < 10_000/,
    'acquireLock must honor fresh-lock grace window to avoid netstat & lock-unlink race',
  );

  const ncmSrc = fs.readFileSync(path.join(ROOT, 'src', 'ncm-together.js'), 'utf8');
  assert.equal(ncmSrc.includes("'-WindowStyle', 'Hidden'"), false, 'avoid -WindowStyle Hidden console handle flash');
  assert.match(ncmSrc, /spawnImpl\('powershell\.exe',\s*\['-NoProfile',\s*'-NonInteractive',\s*'-Command',\s*psScript\],\s*\{\s*windowsHide:\s*true/, '网易云启动监听不能闪出 PowerShell 窗口');
});

test('Issue #57.5, #57.6 & #57.7: 猫的记忆 layout stability, partial profile save, auto-save & reversible joke archiving', async () => {
  // 1) CSS layout decoupling & JS scrollTop/single-flight reload checks
  const lgCss = fs.readFileSync(path.join(ROOT, 'public', 'styles', 'liquid-glass.css'), 'utf8');
  assert.match(lgCss, /\.mem-split\s*\{[^}]*align-items:\s*start;/);
  assert.match(lgCss, /\.mem-sidebar-pane\s*\{[\s\S]{0,220}position:\s*sticky;[\s\S]{0,220}height:\s*clamp\(/);

  const memJs = (fs.readFileSync(path.join(ROOT, 'public', 'views', 'memory.js'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT, 'public', 'views', 'memory-starmap.js'), 'utf8'));
  const wikiJs = fs.readFileSync(path.join(ROOT, 'public', 'views', 'memory-audit-wiki.js'), 'utf8');
  assert.match(memJs, /const prevScrollTop = profList\.scrollTop;/);
  assert.match(memJs, /profList\.scrollTop = prevScrollTop;/);
  assert.match(memJs, /refreshSqliteMemoryOverview\(\{\s*skipDetailRender:\s*true\s*\}\)/);
  assert.match(memJs, /autoSaveProfilePartial\(\{\s*aliases:/);
  assert.match(memJs, /autoSaveProfilePartial\(\{\s*tags:/);
  assert.match(memJs, /bindInputAutoSave\('memEditSummary',\s*'summary'/);
  assert.match(wikiJs, /data-joke-archive=/);
  assert.match(wikiJs, /data-arch-joke-restore=/);
  assert.match(wikiJs, /data-arch-joke-del=/);

  // 2) End-to-end SQLite + /api/memory-v2/profile partial save & joke archive/restore/delete/anti-resurrection
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-mem57-'));
  const store = createSqliteMemoryEngine({ stateDir: tmpDir, log: () => {} });
  try {
    store.upsertProfile({
      groupId: '998877',
      userId: '123456',
      nickname: '阿猫',
      summary: '资深夜猫子后端工程师，喜欢浓缩咖啡',
      tags: ['后端', '咖啡'],
      aliases: ['猫哥'],
      jokes: ['凌晨三点修网关', '咖啡当水喝'],
    });

    const handler = createMemoryV2Routes({
      sqliteMemory: store,
      getCfg: () => ({}),
      semanticMemory: null,
      getMemContactsCached: async () => ({ friendMap: new Map(), groupMap: new Map() }),
      undismissFriendProfile: () => {},
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      CONFIG_PATH: path.join(tmpDir, 'config.json'),
      callOneBot: async () => null,
      log: () => {},
    });

    const postProfile = async (body) => {
      let resObj = null;
      let status = 200;
      await handler(
        { method: 'POST', headers: {} },
        {},
        new URL(`${BASE_ORIGIN}/api/memory-v2/profile`),
        {
          readBody: async () => body,
          sendJson: (obj, code = 200) => {
            resObj = obj;
            status = code;
          },
        },
      );
      return { status, resObj };
    };

    // Partial update of tags ONLY must NOT wipe summary or jokes
    const p1 = await postProfile({
      groupId: '998877',
      userId: '123456',
      tags: ['后端', '咖啡', 'Rust'],
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.resObj?.ok, true);

    let det = store.getMemberDetail({ groupId: '998877', userId: '123456' });
    assert.equal(det.profile.summary, '资深夜猫子后端工程师，喜欢浓缩咖啡', 'partial tag save must preserve summary');
    assert.deepEqual(det.profile.tags, ['后端', '咖啡', 'Rust']);
    assert.deepEqual(det.profile.jokes, ['凌晨三点修网关', '咖啡当水喝']);

    // Archive one joke ('凌晨三点修网关') via partial save
    const p2 = await postProfile({
      groupId: '998877',
      userId: '123456',
      jokes: ['咖啡当水喝'],
      archivedJokes: ['凌晨三点修网关'],
    });
    assert.equal(p2.resObj?.ok, true);
    det = store.getMemberDetail({ groupId: '998877', userId: '123456' });
    assert.equal(det.profile.summary, '资深夜猫子后端工程师，喜欢浓缩咖啡');
    assert.deepEqual(det.profile.jokes, ['咖啡当水喝']);
    assert.deepEqual(det.profile.archivedJokes, ['凌晨三点修网关']);

    // Verify AI consolidation does NOT resurrect archived joke '凌晨三点修网关'
    store.recordEvent({
      scope: 'group:998877',
      groupId: '998877',
      userId: '123456',
      userName: '阿猫',
      role: 'user',
      text: '今天又在喝冰美式写网关代码',
    });
    const cons = await store.consolidateMember({
      groupId: '998877',
      userId: '123456',
      llmResult: {
        jokes: ['凌晨三点修网关', '冰美式续命'],
      },
    });
    assert.equal(cons.ok, true);
    det = store.getMemberDetail({ groupId: '998877', userId: '123456' });
    assert.deepEqual(det.profile.jokes, ['咖啡当水喝', '冰美式续命'], 'archived joke must not resurrect during consolidation');
    assert.deepEqual(det.profile.archivedJokes, ['凌晨三点修网关']);

    // Restore archived joke
    await postProfile({
      groupId: '998877',
      userId: '123456',
      jokes: ['咖啡当水喝', '冰美式续命', '凌晨三点修网关'],
      archivedJokes: [],
    });
    det = store.getMemberDetail({ groupId: '998877', userId: '123456' });
    assert.deepEqual(det.profile.jokes, ['咖啡当水喝', '冰美式续命', '凌晨三点修网关']);
    assert.deepEqual(det.profile.archivedJokes, []);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
