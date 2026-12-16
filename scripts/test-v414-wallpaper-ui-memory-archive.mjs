import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import {
  bundleWebWallpaperHtml,
} from '../src/wallpaper-engine.js';
import { createWallpaperRoutes } from '../src/routes/wallpaper-routes.js';
import {
  MAX_MCP_PROXY_FRAME_BYTES,
  guardMcpProxyToolPayload,
  getConsoleUiHash,
} from '../src/mcp-console-app.js';

const ROOT = process.cwd();
const BASE_ORIGIN = ['http:', '//127.0.0.1:3120'].join('');

test('Bug #1 & MCP Hardening: oversized proxy fuse, chunked Web wallpaper bundle, URI-encoded assets, Audio shim & partials uiHash', async () => {
  // 1) MCP proxy frame hard fuse blocks > MAX_MCP_PROXY_FRAME_BYTES without crashing JSON-RPC transport
  const smallWrapped = guardMcpProxyToolPayload({ ok: true, status: 200, json: { ok: true, msg: 'hi' } });
  assert.equal(smallWrapped.structuredContent.ok, true);
  assert.equal(JSON.parse(smallWrapped.content[0].text).json.msg, 'hi');

  const medStr = 'x'.repeat(80 * 1024);
  const medWrapped = guardMcpProxyToolPayload({ ok: true, status: 200, json: { ok: true, data: medStr } });
  assert.equal(medWrapped.structuredContent.json.data.length, medStr.length);
  assert.equal(JSON.parse(medWrapped.content[0].text)._via, 'structuredContent');

  const hugeStr = 'a'.repeat(MAX_MCP_PROXY_FRAME_BYTES + 64 * 1024);
  const hugeWrapped = guardMcpProxyToolPayload({ ok: true, status: 200, json: { ok: true, html: hugeStr } });
  assert.equal(hugeWrapped.structuredContent.ok, false);
  assert.equal(hugeWrapped.structuredContent.status, 413);
  assert.equal(hugeWrapped.structuredContent.json.tooLargeForMcp, true);
  assert.ok(Buffer.byteLength(JSON.stringify(hugeWrapped), 'utf8') < 4096);

  // 2) qq_cat_get_console_html deduplicates content[0].text; getConsoleUiHash tracks partials; preview thumbnails low-priority
  const mcpSrc = fs.readFileSync(path.join(ROOT, 'src', 'mcp-console-app.js'), 'utf8');
  assert.match(mcpSrc, /public',\s*'partials'/);
  assert.match(mcpSrc, /api\/ui-prefs\/wallpaper\/media[\s\S]{0,120}slot=preview/);
  assert.match(mcpSrc, /server\.registerTool\(\s*'qq_cat_get_console_html'[\s\S]{0,900}_via:\s*'structuredContent'/);
  assert.match(getConsoleUiHash(), /^[0-9a-f]{8}$/);

  // 3) bundleWebWallpaperHtml decodes URI-encoded asset filenames (%20 / Chinese) and wraps detached Audio()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-wp-web-'));
  try {
    const steamRoot = path.join(tmpDir, 'steam');
    const wsItemDir = path.join(steamRoot, 'steamapps', 'workshop', 'content', '431960', '987654321');
    fs.mkdirSync(path.join(wsItemDir, 'assets'), { recursive: true });
    const pngTiny = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc0000003010100c9fe92ef0000000049454e44ae426082',
      'hex',
    );
    fs.writeFileSync(path.join(wsItemDir, 'preview.png'), pngTiny);
    fs.writeFileSync(path.join(wsItemDir, 'assets', '背景 图.png'), pngTiny);
    fs.writeFileSync(path.join(wsItemDir, 'assets', 'app.css'), '.bg{background:url("背景%20图.png")}', 'utf8');
    // Generate > 500KB JS payload so ?chunked=1 splits into >= 2 chunks (384KB per chunk)
    const bigJsComment = '// ' + 'w'.repeat(460 * 1024) + '\nwindow.__wpBootOk = true;';
    fs.writeFileSync(path.join(wsItemDir, 'assets', 'app.js'), bigJsComment, 'utf8');
    fs.writeFileSync(
      path.join(wsItemDir, 'index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="assets/app.css"></head><body><img src="assets/%E8%83%8C%E6%99%AF%20%E5%9B%BE.png"><script src="assets/app.js"></script></body></html>',
      'utf8',
    );
    fs.writeFileSync(
      path.join(wsItemDir, 'project.json'),
      JSON.stringify({ title: '测试中文Web壁纸', type: 'web', file: 'index.html', preview: 'preview.png' }),
      'utf8',
    );

    const directHtml = bundleWebWallpaperHtml({
      kind: 'web',
      wireProps: {},
      _fs: { projectDir: wsItemDir, primaryAbs: path.join(wsItemDir, 'index.html') },
    });
    assert.ok(directHtml.includes('data:image/png;base64,'), 'URI-encoded Chinese/spaced asset must inline as data URI');
    assert.ok(directHtml.includes('window.__wpBootOk = true;'), 'local JS must inline directly');
    assert.ok(directHtml.includes('var NativeAudio = window.Audio;'), 'weShim must wrap detached Audio() instances');

    // 4) Route /api/ui-prefs/wallpaper/web-bundle supports ?chunked=1 & ?chunk=N and reassembles identically
    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const handler = createWallpaperRoutes({
      STATE_DIR: stateDir,
      readJsonSafe: (p, d) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : d),
      atomicWriteJson: (p, v) => fs.writeFileSync(p, JSON.stringify(v)),
      log: () => {},
      explicitSteamRoots: [steamRoot],
      explicitPrismDataDir: path.join(tmpDir, 'no-prism'),
      homeDir: tmpDir,
    });

    const invokeGet = async (urlPath) => {
      let status = 200;
      let payload = null;
      await handler(
        { method: 'GET', headers: {} },
        {},
        new URL(`${BASE_ORIGIN}${urlPath}`),
        {
          readBody: async () => ({}),
          sendJson: (obj, code = 200) => {
            payload = obj;
            status = code;
          },
        },
      );
      return { status, payload };
    };

    const lib = await invokeGet('/api/ui-prefs/wallpaper/library?kind=web&refresh=1');
    assert.equal(lib.status, 200);
    assert.equal(lib.payload.items.length, 1);
    const wpId = lib.payload.items[0].id;

    const meta = await invokeGet(`/api/ui-prefs/wallpaper/web-bundle?id=${encodeURIComponent(wpId)}&chunked=1`);
    assert.equal(meta.status, 200);
    assert.equal(meta.payload.ok, true);
    assert.equal(meta.payload.chunked, true);
    assert.ok(meta.payload.totalChunks >= 2, 'should split >384KB Web bundle into multiple chunks');

    const chunks = [];
    for (let i = 0; i < meta.payload.totalChunks; i += 1) {
      const cr = await invokeGet(`/api/ui-prefs/wallpaper/web-bundle?id=${encodeURIComponent(wpId)}&chunked=1&chunk=${i}`);
      assert.equal(cr.status, 200);
      assert.equal(cr.payload.ok, true);
      chunks.push(Buffer.from(cr.payload.data, 'base64'));
    }
    const reassembled = Buffer.concat(chunks).toString('utf8');
    assert.equal(reassembled, directHtml, 'chunked Web bundle must reassemble byte-for-byte identically');

    // Frontend uses chunked Web bundle helper + preview fallback
    const wpJs = fs.readFileSync(path.join(ROOT, 'public', 'views', 'wallpaper-prism.js'), 'utf8');
    assert.ok(wpJs.includes('fetchWebBundleForEnv'));
    assert.ok(wpJs.includes("baseApi + '&chunked=1'"));
    assert.ok(wpJs.includes('applyDegradedPreviewFallback'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bug #2 & #3: Wallpaper footer & global label alignment + GIF preview no-restart in-place selection sync', () => {
  const baseCss = fs.readFileSync(path.join(ROOT, 'public', 'styles', 'base.css'), 'utf8');
  const lgCss = fs.readFileSync(path.join(ROOT, 'public', 'styles', 'liquid-glass.css'), 'utf8');
  const wpJs = fs.readFileSync(path.join(ROOT, 'public', 'views', 'wallpaper-prism.js'), 'utf8');

  // Specificity override against `.modal label { margin-top: 14px }`
  assert.ok(baseCss.includes('.modal .wp-modal-foot .wp-foot-item'));
  assert.ok(baseCss.includes('.wp-modal-foot .wp-foot-item > span'));
  assert.ok(baseCss.includes('.modal .wp-vol-wrap > label'));
  assert.ok(baseCss.includes('.row>label.meta'));
  assert.ok(baseCss.includes('.row>.meta'));
  assert.ok(baseCss.includes('.modal label.setting-row'));

  // Memory / table inline label margin fixes
  assert.match(lgCss, /\.mem-field label\s*\{\s*margin:\s*0;/);
  assert.ok(lgCss.includes('.mem-fact-meta-box label { margin: 0; }'));
  assert.ok(lgCss.includes('#affTableWrap label.meta'));

  // Bug #3: selection & control clicks sync in-place without rebuilding galleryGrid <img> DOM
  assert.ok(wpJs.includes('card.dataset.wpId = item.id;'));
  assert.ok(wpJs.includes('function syncGallerySelectionUi()'));
  assert.ok(wpJs.includes('if (modal && !modal.hidden) syncGallerySelectionUi();'));
  assert.equal(wpJs.includes('if (modal && !modal.hidden) renderGalleryGrid();'), false);
  assert.ok(wpJs.includes('function setImgSrcIfChanged('));
});

test('Bug #4: Memory in-place fact archiving (zero Column 3 innerHTML rebuild) & universal scroll preservation', () => {
  const coreSrc = fs.readFileSync(path.join(ROOT, 'public', 'views', 'core.js'), 'utf8');
  const memSrc = fs.readFileSync(path.join(ROOT, 'public', 'views', 'memory.js'), 'utf8');
  const wikiSrc = fs.readFileSync(path.join(ROOT, 'public', 'views', 'memory-audit-wiki.js'), 'utf8');
  const lgCss = fs.readFileSync(path.join(ROOT, 'public', 'styles', 'liquid-glass.css'), 'utf8');
  const studioSrc = fs.readFileSync(path.join(ROOT, 'public', 'views', 'studio-and-shared-ops.js'), 'utf8');
  const slangSrc = fs.readFileSync(path.join(ROOT, 'public', 'views', 'slang-security.js'), 'utf8');
  const stickerSrc = fs.readFileSync(path.join(ROOT, 'public', 'views', 'sticker-manager.js'), 'utf8');
  const personaSrc = fs.readFileSync(path.join(ROOT, 'public', 'views', 'persona.js'), 'utf8');

  // Execute withPreservedScroll in VM to verify both container scrollTop & window.scrollY are preserved
  const startIdx = coreSrc.indexOf('function withPreservedScroll(');
  const endMarker = 'window.withPreservedScroll = withPreservedScroll;';
  const endIdx = coreSrc.indexOf(endMarker);
  assert.ok(startIdx >= 0 && endIdx > startIdx);
  let winY = 480;
  const mockList = { scrollTop: 185, scrollLeft: 0, isConnected: true };
  const ctx = vm.createContext({
    document: { getElementById: (id) => (id === 'memPubFactList' ? mockList : null) },
    window: {
      get scrollX() { return 0; },
      get scrollY() { return winY; },
      scrollTo: (_x, y) => { winY = y; },
    },
  });
  vm.runInContext(coreSrc.slice(startIdx, endIdx + endMarker.length), ctx);
  ctx.withPreservedScroll('memPubFactList', () => {
    mockList.scrollTop = 0; // simulate innerHTML reset
    winY = 120; // simulate viewport jump
  });
  assert.equal(mockList.scrollTop, 185, 'list scrollTop must be restored');
  assert.equal(winY, 480, 'window scrollY must be restored');

  // Column 3 fact & relation actions mutate in-place without rebuilding #memDetailPane
  assert.ok(memSrc.includes('id="memPubFactList"'));
  assert.ok(memSrc.includes('id="memDmFactList"'));
  assert.ok(memSrc.includes('id="memArchivedFactsList"'));
  assert.ok(memSrc.includes('const handleDetailFactAction = (info) =>'));
  assert.ok(memSrc.includes('bindFactRowActions(pane, handleDetailFactAction);'));
  assert.match(lgCss, /\.mem-detail-pane\s*\{[^}]*overflow-anchor:\s*none;/);
  assert.match(lgCss, /@container\s+main-canvas\s*\(max-width:\s*820px\)[\s\S]{0,600}\.mem-sidebar-pane\s*\{[^}]*position:\s*relative\s*!important;[^}]*top:\s*auto\s*!important;[^}]*min-height:\s*0\s*!important;/);
  assert.ok(lgCss.includes('html[data-lg-has-bottom-dock="1"]:not([data-theme-variant^="google-"]) .toast { bottom: 80px; }'));
  assert.match(lgCss, /\.mem-fact-list,\s*\.mem-event-timeline\s*\{[^}]*overflow-anchor:\s*none;/);
  assert.equal(lgCss.includes('.mem-fact-list > *'), false, 'small scrollable .mem-fact-list must not suffer content-visibility height snaps');

  // Scroll preservation applied across memory, shared memory, slang, stickers, ref-images & persona lists
  assert.ok(wikiSrc.includes('withPreservedScroll([listEl, archListEl]'));
  assert.ok(wikiSrc.includes('withPreservedScroll([factList, archList]'));
  assert.ok(wikiSrc.includes('withPreservedScroll([daysList, promList, sfList]'));
  assert.ok(studioSrc.includes('withPreservedScroll(box,'));
  assert.ok(studioSrc.includes('withPreservedScroll(grid,'));
  assert.ok(slangSrc.includes('withPreservedScroll(box,'));
  assert.ok(stickerSrc.includes('withPreservedScroll(grid,'));
  assert.ok(personaSrc.includes('withPreservedScroll(box,'));
});

test('Bug #5: semantic-aux uses clean sandbox rawEnvelope and client-ls-runner re-archives on SendUserCascadeMessage errors', () => {
  const auxSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'aux-runtime-wiring.js'), 'utf8');
  assert.ok(auxSrc.includes('rawEnvelope: true,'));
  assert.ok(auxSrc.includes('registerSandbox: true,'));
  assert.ok(auxSrc.includes("customTags: ['qq-cat', 'semantic-aux'],"));
  assert.ok(auxSrc.includes('<!-- qq-cat-sandbox -->'));

  const runnerSrc = fs.readFileSync(path.join(ROOT, 'src', 'client-ls-runner.js'), 'utf8');
  assert.match(runnerSrc, /\} else \{\s*await rearchiveDeferredAfterStop\(\);\s*throw err;\s*\}/);
  assert.match(runnerSrc, /catch \(retrySendErr\) \{\s*await rearchiveDeferredAfterStop\(\);\s*throw retrySendErr;\s*\}/);
});

test('Bug #6: One-line public summary auto-refreshes with latest facts/tags/jokes while strictly protecting manual edits', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-summary-src-'));
  const mem = createSqliteMemoryEngine({ stateDir: tmpDir, log: () => {} });
  try {
    const gid = '881234';
    const uid = '556677';
    mem.recordEvent({ scope: `group:${gid}`, groupId: gid, userId: uid, nickname: '小橘', text: '我最近迷上了手冲咖啡和复古胶片相机' });
    mem.recordEvent({ scope: `group:${gid}`, groupId: gid, userId: uid, nickname: '小橘', text: '周末准备去拍扫街，顺便试新豆子' });

    // 1) First LLM consolidation writes summary & relation with source='llm'
    const c1 = await mem.consolidateMemberAsync({
      groupId: gid,
      userId: uid,
      llmConsolidate: async () => ({
        relation: '爱聊咖啡的活跃群友',
        aliases: ['橘子'],
        tags: ['手冲咖啡', '胶片摄影'],
        summary: '喜欢手冲咖啡和胶片摄影的文艺群友，周末常出门扫街。',
        facts: [{ content: '小橘喜欢手冲咖啡与复古胶片相机', kind: 'fact', category: '喜好', importance: 4 }],
        jokes: ['周末必买新豆子'],
        relations: [],
      }),
    });
    assert.equal(c1.ok, true);
    assert.equal(c1.summaryUpdated, true);
    assert.equal(c1.relationUpdated, true);
    let prof = mem.listProfiles({ groupId: gid }).find((p) => p.userId === uid);
    assert.equal(prof.summary, '喜欢手冲咖啡和胶片摄影的文艺群友，周末常出门扫街。');
    assert.equal(prof.summarySource, 'llm');

    // 2) Saving profile with unchanged summary (e.g. clicking Save All after editing tags) keeps source='llm'
    mem.upsertProfile({
      groupId: gid,
      userId: uid,
      summary: prof.summary,
      relation: prof.relation,
      tags: ['手冲咖啡', '胶片摄影', '公路车'],
    });
    prof = mem.listProfiles({ groupId: gid }).find((p) => p.userId === uid);
    assert.equal(prof.summarySource, 'llm', 'unchanged summary on save must not be locked as manual');

    // 3) Second LLM consolidation (WITHOUT forceOverwrite) refreshes AI summary & relation with new hobbies/jokes
    mem.recordEvent({ scope: `group:${gid}`, groupId: gid, userId: uid, nickname: '小橘', text: '最近又入坑了公路车夜骑，天天晒骑行轨迹' });
    let capturedCurrentProfile = null;
    const c2 = await mem.consolidateMemberAsync({
      groupId: gid,
      userId: uid,
      llmConsolidate: async (args) => {
        capturedCurrentProfile = args.currentProfile;
        return {
          relation: '爱聊咖啡与夜骑的熟识群友',
          aliases: ['橘子'],
          tags: ['手冲咖啡', '公路车'],
          summary: '热爱手冲咖啡、胶片摄影，近期新入坑公路车夜骑并常在群里晒轨迹的活跃群友。',
          facts: [{ content: '小橘近期入坑了公路车夜骑', kind: 'episodic', category: '喜好', importance: 4 }],
          jokes: ['夜骑晒轨迹狂魔'],
          relations: [],
        };
      },
    });
    assert.equal(c2.ok, true);
    assert.equal(c2.summaryUpdated, true, 'AI summary must refresh when consolidating new preferences/jokes');
    assert.equal(c2.relationUpdated, true, 'AI relation must refresh on subsequent LLM consolidation');
    assert.deepEqual(capturedCurrentProfile?.jokes, ['周末必买新豆子']);
    prof = mem.listProfiles({ groupId: gid }).find((p) => p.userId === uid);
    assert.match(prof.summary, /公路车夜骑/);
    assert.equal(prof.summarySource, 'llm');

    // 4) Manual user edit marks summary_source='manual' and is strictly protected from non-forced consolidation
    mem.upsertProfile({
      groupId: gid,
      userId: uid,
      summary: '主人手写的专属备注摘要',
      relation: '主人钦定铁哥们',
    });
    prof = mem.listProfiles({ groupId: gid }).find((p) => p.userId === uid);
    assert.equal(prof.summarySource, 'manual');
    assert.equal(prof.relationSource, 'manual');

    const c3 = await mem.consolidateMemberAsync({
      groupId: gid,
      userId: uid,
      llmConsolidate: async () => ({
        relation: 'AI想覆盖的关系',
        aliases: [],
        tags: ['手冲咖啡'],
        summary: 'AI想覆盖的摘要',
        facts: [],
        jokes: [],
        relations: [],
      }),
    });
    assert.equal(c3.ok, true);
    assert.equal(c3.summaryUpdated, false, 'manual summary must not be overwritten without forceOverwrite');
    assert.equal(c3.relationUpdated, false, 'manual relation must not be overwritten without forceOverwrite');
    prof = mem.listProfiles({ groupId: gid }).find((p) => p.userId === uid);
    assert.equal(prof.summary, '主人手写的专属备注摘要');
    assert.equal(prof.relation, '主人钦定铁哥们');

    // 5) semantic-backend prompt passes currentProfile.jokes into 【现有画像参考】
    const semSrc = fs.readFileSync(path.join(ROOT, 'src', 'semantic-backend.js'), 'utf8');
    assert.ok(semSrc.includes('jokes: currentProfile?.jokes || []'));
  } finally {
    try { mem.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bug #7: Horizontal sub-tab switches never overlay .lg-tab-pop-exit ghosts or conflicting inner animations', () => {
  const routerSrc = fs.readFileSync(path.join(ROOT, 'public', 'views', 'router.js'), 'utf8');
  const lgCss = fs.readFileSync(path.join(ROOT, 'public', 'styles', 'liquid-glass.css'), 'utf8');

  const fnStart = routerSrc.indexOf('function transitionSubTabPanels(');
  const fnEnd = routerSrc.indexOf('window.transitionSubTabPanels = transitionSubTabPanels;');
  assert.ok(fnStart >= 0 && fnEnd > fnStart);
  const fnBody = routerSrc.slice(fnStart, fnEnd);

  assert.equal(fnBody.includes("classList?.add('lg-tab-pop-exit')"), false, 'transitionSubTabPanels must not overlay exiting ghost panels');
  assert.equal(fnBody.includes('staggerRevealCards('), false, 'horizontal sub-tab switch must not stack competing vertical staggerRevealCards');
  assert.ok(fnBody.includes("classList?.add('is-lg-tab-enter')"));
  assert.equal(lgCss.includes('@keyframes lgTabInnerFollow'), false, 'conflicting lgTabInnerFollow child shift should be removed');
  assert.match(lgCss, /@keyframes\s+lgTabSpringEnter\s*\{\s*0%\s*\{\s*opacity:\s*0;\s*transform:\s*translate3d\(var\(--lg-tab-shift/);
});

test('Bug #8: Liquid Glass white-flash prevention, zero-jump bottom dock, and compositor performance', () => {
  const baseCss = fs.readFileSync(path.join(ROOT, 'public', 'styles', 'base.css'), 'utf8');
  const lgCss = fs.readFileSync(path.join(ROOT, 'public', 'styles', 'liquid-glass.css'), 'utf8');
  const lgJs = fs.readFileSync(path.join(ROOT, 'public', 'views', 'liquid-glass.js'), 'utf8');
  const wpJs = fs.readFileSync(path.join(ROOT, 'public', 'views', 'wallpaper-prism.js'), 'utf8');
  const segJs = fs.readFileSync(path.join(ROOT, 'public', 'views', 'social-v2-proactive-and-groups.js'), 'utf8');

  // 1) White-flash & caustic spill guards
  assert.match(lgCss, /section\.card\.is-lg-tab-enter\s*\{[^}]*overflow:\s*clip;/s, 'is-lg-tab-enter must clip ::after caustic sweep inside card bounds');
  assert.ok(lgJs.includes("document.getElementById('customBgWebFrame')"), 'syncCustomWallpaperTexture must detect active web wallpaper iframe');
  assert.ok(lgJs.includes("document.getElementById('customBgVideo')"), 'syncCustomWallpaperTexture must detect active video wallpaper');
  assert.ok(lgJs.includes('bgImg.hidden'), 'syncCustomWallpaperTexture must ignore hidden #customBgImg');
  assert.ok(wpJs.includes('delete root.dataset.lgWebglWp;') && wpJs.includes("els.img.removeAttribute('src');"), 'web/video wallpaper must clear stale img src and data-lg-webgl-wp');
  assert.ok(lgJs.includes("document.querySelector('.lg-fixed-lens')"), 'pointermove must skip redundant WebGL custom wallpaper FBO redraws when no .lg-fixed-lens panels exist');

  // 2) Bottom dock zero-jump contracts
  assert.match(baseCss, /html\s*\{[^}]*scrollbar-gutter:\s*stable/s, 'html must reserve stable scrollbar gutter to avoid horizontal dock jump across tall/short tabs');
  assert.doesNotMatch(lgCss, /\.lg-bottom-dock:not\(\.is-dragging\):not\(\.is-droplet-live\)[^}]*scale:\s*1\.055/, 'bottom dock tab hover scale bounce must be removed');
  assert.match(lgCss, /\.lg-bottom-dock\s+:is\(\.v2-main-tab,\s*\.mem-top-tab,\s*\.slang-tab\)\.is-active\s*\{\s*font-weight:\s*590\s*!important;\s*\}/, 'active bottom dock tab must keep uniform font-weight to prevent fit-content width shift');
  assert.match(lgCss, /\.lg-bottom-dock\.v2-main-tabs\s*\{[^}]*contain:\s*layout style;[^}]*transition:\s*transform 0\.2s cubic-bezier\(0\.22, 1, 0\.36, 1\);/s);
  assert.ok(segJs.includes('st.tx < curSl + edgePad || (st.tx + st.tw) > curSl + cw - edgePad'), 'bottom dock sync should only scroll horizontally when active tab approaches edges');

  // 3) Overall Liquid Glass & bottom dock GPU performance optimizations
  assert.match(lgCss, /html:not\(\[data-theme-variant\^="google-"\]\)\s+\.lg-bottom-dock\s+\.lg-seg-thumb\s*\{\s*backdrop-filter:\s*none\s*!important;\s*-webkit-backdrop-filter:\s*none\s*!important;\s*\}/, 'bottom dock thumb must not stack nested backdrop-filter');
  assert.ok(segJs.includes("const isBottomDock = Boolean(track.classList?.contains?.('lg-bottom-dock'));"), 'bottom dock clicks must skip heavy software SVG droplet text lens');
  assert.doesNotMatch(lgCss, /button,\s*\.update-pill-btn,\s*\.icon-button\s*\{[^}]*will-change:\s*transform;/s, 'global buttons must not permanently promote GPU layers via will-change: transform');
  assert.doesNotMatch(lgCss, /\.mem-member-item\s*\{[^}]*will-change:\s*transform;/s, 'memory member list items must not permanently promote GPU layers');
  assert.ok(lgJs.includes("document.documentElement.classList.contains('is-lg-scrolling')"), 'pointermove card spotlight must skip repaints while page is scrolling');
  assert.ok(lgJs.includes('function setCardSpotlightIfChanged('), 'card spotlight must quantize and cache --lx/--ly writes');
});
