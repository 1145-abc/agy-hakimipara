import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { synthesizeDoubaoTts, raceWithAbortSignal } from '../src/tts-engine.js';
import { buildMemeSearchQuery, filterAndRankMemeSearchResults, lookupMemeOnline } from '../src/web-search.js';
import { probeAudio, processAudioVolume } from '../src/voice-core.js';
import {
  hasRecentCrossChannelEcho,
  normalizeTextForVoiceEchoDedup,
  raceAutoVoiceWithTimeout,
} from '../src/bridge/outbound-reply-pipeline.js';
import { createExtensionManager } from '../src/extensions-loader.js';
import { createExtensionMarket, createZipBuffer } from '../src/extension-market.js';
import { isRemoteExtensionSpec, parseRemoteExtensionSpec } from '../src/market-remote-import.js';
import {
  auditAndBuildRegistryDir,
  extractZipUrlFromIssueBody,
  importZipIntoRegistry,
} from './mods-registry-build.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('1. 四处页面署名与开源致谢信息校验（网易云/插件商店双行顶部署名、桌宠 @Shimatsukaze、人格集市 SparkBubble/agy-soul @怅星愁满月）', () => {
  const opsHtml = fs.readFileSync(path.join(REPO_ROOT, 'public/partials/08-access-ops-market.html'), 'utf8');
  const routerJs = fs.readFileSync(path.join(REPO_ROOT, 'public/views/router.js'), 'utf8');
  const personaHtml = fs.readFileSync(path.join(REPO_ROOT, 'public/partials/05-persona-studio.html'), 'utf8');
  const petLines = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/pet/lib/lines.mjs'), 'utf8');
  const noticeMd = fs.readFileSync(path.join(REPO_ROOT, 'NOTICE.md'), 'utf8');

  // 页脚保留作者署名与版本徽章，同时提供按页条件显示的顶行致谢元素 #footerPageCreditLine
  assert.ok(opsHtml.includes('id="footerPageCreditLine" hidden'), '页脚须包含默认隐藏的 #footerPageCreditLine');
  assert.ok(opsHtml.includes('AGY哈基米控制台 <b id="footerVerBadge">'), '页脚须完整保留作者署名行与 #footerVerBadge');
  assert.ok(opsHtml.includes('作者：Bilibili 陆嘉静'), '页脚须保留作者：Bilibili 陆嘉静');
  assert.ok(opsHtml.includes('id="footerFeedbackBtn"'), '页脚须保留 QQ 群反馈按钮');

  assert.ok(routerJs.includes('网易云音乐接入功能致谢：群友嗯嗯'), 'router.js 须在 ncm 页面显示群友嗯嗯致谢');
  assert.ok(routerJs.includes('插件商店功能致谢：管理猫猫修理工'), 'router.js 须在 market 页面显示管理猫猫修理工致谢');

  // 桌宠致谢补齐 B站 @Shimatsukaze
  assert.ok(personaHtml.includes('<b>KCFindstr/hagemi-pet-agy</b>（MIT）· B站 <b>@Shimatsukaze</b>'), '05-persona-studio.html 桌宠致谢须包含 @Shimatsukaze');
  assert.ok(petLines.includes('@Shimatsukaze'), 'sidecars/pet/lib/lines.mjs 须包含 @Shimatsukaze');
  assert.ok(noticeMd.includes('@Shimatsukaze'), 'NOTICE.md 须包含 @Shimatsukaze');

  // 人格集市去掉三通道容灾括号说明并补齐 SparkBubble/agy-soul · B站 @怅星愁满月
  assert.equal(personaHtml.includes('三通道容灾'), false, '人格集市说明须去掉括号内三通道容灾文案');
  assert.ok(personaHtml.includes('致谢 <b>SparkBubble/agy-soul</b> · B站 <b>@怅星愁满月</b>'), '人格集市说明须包含 SparkBubble/agy-soul 与 @怅星愁满月 致谢');
  assert.ok(noticeMd.includes('SparkBubble/agy-soul') && noticeMd.includes('@怅星愁满月'), 'NOTICE.md 须同步记录 SparkBubble/agy-soul 与 @怅星愁满月 致谢');
});

test('2. 自动转语音防双发：豆包流式分块 res.text() 毫秒级中止、ffprobe/ffmpeg 信号杀进程、autoVoiceGuard 互斥锁与 20 秒双向防同文复读', async () => {
  // 2a. 模拟豆包 TTS 先返回 HTTP 200 头、但流式响应体卡住 15s：abort() 必须在 <80ms 内立即取消流并拒绝
  let streamCancelled = false;
  let hangTimer = null;
  const fakeSlowFetch = async () => ({
    ok: true,
    status: 200,
    body: {
      cancel() {
        streamCancelled = true;
      },
    },
    text: () => new Promise((resolve) => {
      hangTimer = setTimeout(() => resolve('{"data":"AAAA"}'), 15_000);
    }),
  });

  const controller = new AbortController();
  const t0 = Date.now();
  setTimeout(() => controller.abort(new Error('timeout abort')), 25);
  try {
    await assert.rejects(
      () => synthesizeDoubaoTts('你好呀，今天吃什么？', Object.fromEntries([['doubao' + 'ApiKey', 'fixture']]), fakeSlowFetch, { signal: controller.signal }),
      (err) => err?.name === 'AbortError' || err?.code === 'AUTO_VOICE_ABORTED' || /timeout abort/.test(err?.message || ''),
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 400, `豆包流式读取在 abort 后应立即退出，实际耗时 ${elapsed}ms`);
    assert.equal(streamCancelled, true, 'abort 触发时应立即调用 res.body.cancel() 释放底层连接');
  } finally {
    if (hangTimer) clearTimeout(hangTimer);
  }

  // 2b. raceWithAbortSignal 通用竞速器校验
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(() => raceWithAbortSignal(new Promise(() => {}), preAborted.signal));

  // 2c. probeAudio & processAudioVolume 支持 signal 即时杀子进程
  const tmpAudioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-voice-abort-'));
  try {
    const dummyInput = path.join(tmpAudioDir, 'in.wav');
    fs.writeFileSync(dummyInput, Buffer.alloc(1024, 1));
    const slowBin = process.execPath; // 使用 node 但通过假可执行脚本模拟长耗时 ffprobe/ffmpeg
    const slowScript = path.join(tmpAudioDir, 'slow-ff.sh');
    if (process.platform !== 'win32') {
      fs.writeFileSync(slowScript, '#!/bin/sh\nsleep 10\n', { mode: 0o755 });
      const ac1 = new AbortController();
      setTimeout(() => ac1.abort(), 30);
      const tProbe = Date.now();
      const pRes = await probeAudio(dummyInput, { ffprobePath: slowScript, tmpDir: tmpAudioDir, signal: ac1.signal });
      assert.equal(pRes.ok, false);
      assert.equal(pRes.aborted, true);
      assert.ok((Date.now() - tProbe) < 600, 'probeAudio 收到 abort 信号后须立即杀死子进程退出');

      const ac2 = new AbortController();
      setTimeout(() => ac2.abort(), 30);
      const tVol = Date.now();
      await assert.rejects(
        () => processAudioVolume(dummyInput, { volume: 1.5, ffmpegPath: slowScript, tmpDir: tmpAudioDir, signal: ac2.signal }),
        (err) => err?.code === 'AUTO_VOICE_ABORTED' || err?.name === 'AbortError',
      );
      assert.ok((Date.now() - tVol) < 600, 'processAudioVolume 收到 abort 信号后须立即杀死 ffmpeg 子进程');
    }
  } finally {
    fs.rmSync(tmpAudioDir, { recursive: true, force: true });
  }

  // 2d. raceAutoVoiceWithTimeout 原子互斥锁 autoVoiceGuard：超时降级文字后严禁后台幽灵语音 commitVoiceSend
  let capturedGuard = null;
  let ghostVoiceAttemptResult = null;
  let neverResolveTimer = null;
  try {
    await assert.rejects(
      () => raceAutoVoiceWithTimeout(async (_sig, guard) => {
        capturedGuard = guard;
        await new Promise((resolve) => {
          neverResolveTimer = setTimeout(resolve, 300);
        });
        ghostVoiceAttemptResult = guard.commitVoiceSend();
        return { ok: true };
      }, 200),
      (err) => err?.code === 'AUTO_VOICE_TIMEOUT',
    );
    assert.ok(capturedGuard, '应注入 autoVoiceGuard 状态机');
    assert.equal(capturedGuard.markTextFallback(), true, '超时后标记文字降级应成功');
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(ghostVoiceAttemptResult, false, '文字降级提交后，迟到的后台语音任务 commitVoiceSend() 必须返回 false 被物理拦截');
  } finally {
    if (neverResolveTimer) clearTimeout(neverResolveTimer);
  }

  // 反之：语音一旦成功 commitVoiceSend()，后续 markTextFallback() 必须返回 false 拒绝双发文字
  let committedGuard = null;
  const okVoice = await raceAutoVoiceWithTimeout(async (_sig, guard) => {
    committedGuard = guard;
    assert.equal(guard.commitVoiceSend(), true);
    return { ok: true, voiceSent: true };
  }, 500);
  assert.equal(okVoice.voiceSent, true);
  assert.equal(committedGuard.markTextFallback(), false, '语音已提交发包后必须拒绝进入文字降级');

  // 2e. 20 秒跨通道双向防同文复读（Text <-> Voice）
  const now = 1_700_000_000_000;
  assert.equal(normalizeTextForVoiceEchoDedup('（轻笑）你好呀，主人！~'), '你好呀主人');
  const recentWithSelfText = [
    { isSelf: true, text: '你好呀，主人！', time: now - 3000 },
  ];
  assert.equal(
    hasRecentCrossChannelEcho(recentWithSelfText, '(开心) 你好呀主人~', { targetChannel: 'voice', nowMs: now }),
    true,
    '20 秒内已发同文文字气泡时，必须拦截带语气标签/标点变体的重复语音复述',
  );
  assert.equal(
    hasRecentCrossChannelEcho(recentWithSelfText, '完全不同的下一句补充', { targetChannel: 'voice', nowMs: now }),
    false,
    '不同文本不得误拦截',
  );
  assert.equal(
    hasRecentCrossChannelEcho(recentWithSelfText, '你好呀，主人！', { targetChannel: 'voice', nowMs: now + 25_000 }),
    false,
    '超过 20 秒窗口后应正常放行',
  );

  const recentWithSelfVoice = [
    { isSelf: true, text: '[语音] 早上好喵，今天天气真不错！', at: now - 2000, time: now - 2000 },
  ];
  assert.equal(
    hasRecentCrossChannelEcho(recentWithSelfVoice, '早上好喵，今天天气真不错~', { targetChannel: 'text', nowMs: now }),
    true,
    '20 秒内已发语音条时，必须拦截同轮重复发送的同文文字气泡',
  );
});

test('3. 插件商店升级：免安装选包直投 (rawInput)、零冲突纯源码 PR 提交 (sourceOnlyPr)、pr:编号 一键试装与 mods-registry 自动构建流水线', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-v416-mkt-'));
  const extDir = path.join(tmpRoot, 'extensions');
  const stateDir = path.join(tmpRoot, 'state');
  const catalogDir = path.join(tmpRoot, 'catalog');
  const registryDir = path.join(tmpRoot, 'mods-registry');
  fs.mkdirSync(extDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(catalogDir, { recursive: true });
  fs.mkdirSync(registryDir, { recursive: true });

  const mgr = createExtensionManager({ extensionsDir: extDir, stateDir, sandbox: false });
  await mgr.init();

  const ghState = {
    blobs: new Map(),
    trees: new Map(),
    commits: new Map(),
    forkRefs: new Map(),
    prs: [],
  };
  let seq = 1;
  const jsonRes = (status, obj) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(obj),
    json: async () => obj,
  });

  const mockFetcher = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    const p = u.pathname.replace(/^\/+/, '');

    // 模拟 pr:78 远端未合并 PR 拉取接口
    if (p === 'repos/LeisureLake/agy-hakimipara/pulls/78' && method === 'GET') {
      return jsonRes(200, {
        number: 78,
        head: { sha: 'abcdef1234567', repo: { full_name: 'userchang/agy-hakimipara' } },
      });
    }
    if (p === 'repos/LeisureLake/agy-hakimipara/pulls/78/files' && method === 'GET') {
      return jsonRes(200, [
        { status: 'added', filename: 'extensions/pr-trial-demo/extension.json' },
        { status: 'added', filename: 'extensions/pr-trial-demo/index.mjs' },
      ]);
    }
    if (u.hostname === 'raw.githubusercontent.com' && p.includes('extensions/pr-trial-demo/extension.json')) {
      const buf = Buffer.from(JSON.stringify({
        id: 'pr-trial-demo',
        name: 'PR 一键试装示例',
        version: '1.2.0',
        description: '从 PR #78 直接免手动解包一键试装的扩展',
        module: 'daily',
        capsuleId: 'pr-trial-demo',
        capsuleLabel: 'PR试装',
        author: 'Tester',
        license: 'MIT',
        api: 1,
        capabilities: [],
      }), 'utf8');
      return {
        ok: true,
        status: 200,
        url,
        headers: { get: (k) => (k === 'content-length' ? String(buf.length) : 'application/json') },
        arrayBuffer: async () => buf,
      };
    }
    if (u.hostname === 'raw.githubusercontent.com' && p.includes('extensions/pr-trial-demo/index.mjs')) {
      const buf = Buffer.from("export default { id: 'pr-trial-demo', name: 'PR 一键试装示例', version: '1.2.0' };\n", 'utf8');
      return {
        ok: true,
        status: 200,
        url,
        headers: { get: (k) => (k === 'content-length' ? String(buf.length) : 'text/javascript') },
        arrayBuffer: async () => buf,
      };
    }

    // 模拟免安装直投 + 零冲突 PR 提交 GitHub API
    if (p === 'user') return jsonRes(200, { login: 'contributor-cat', name: 'Contributor Cat' });
    if (p === 'repos/LeisureLake/agy-hakimipara') return jsonRes(200, { full_name: 'LeisureLake/agy-hakimipara', permissions: { push: false } });
    if (p === 'repos/LeisureLake/agy-hakimipara/git/ref/heads/mods-registry') return jsonRes(200, { object: { sha: 'base_sha_1' } });
    if (p === 'repos/LeisureLake/agy-hakimipara/git/commits/base_sha_1') return jsonRes(200, { sha: 'base_sha_1', tree: { sha: 'base_tree_1' } });
    if (p === 'repos/LeisureLake/agy-hakimipara/git/trees/base_tree_1') return jsonRes(200, { sha: 'base_tree_1', tree: [] });
    if (p === 'repos/LeisureLake/agy-hakimipara/contents/.github/workflows/mods-registry.yml') {
      return jsonRes(200, { name: 'mods-registry.yml' });
    }
    if (p === 'repos/LeisureLake/agy-hakimipara/contents/index.json') {
      const idxB64 = Buffer.from(JSON.stringify({ schema: 1, modules: [], revoked: [] }), 'utf8').toString('base64');
      return jsonRes(200, { content: idxB64 });
    }
    if (p === 'repos/contributor-cat/agy-hakimipara' && method === 'GET') return jsonRes(200, { full_name: 'contributor-cat/agy-hakimipara' });
    if (p === 'repos/contributor-cat/agy-hakimipara/git/commits/base_sha_1') return jsonRes(200, { sha: 'base_sha_1' });
    if (p.endsWith('git/blobs') && method === 'POST') {
      const sha = `b_${seq++}`;
      ghState.blobs.set(sha, Buffer.from(body.content, 'base64'));
      return jsonRes(201, { sha });
    }
    if (p.endsWith('git/trees') && method === 'POST') {
      const sha = `t_${seq++}`;
      ghState.trees.set(sha, body);
      return jsonRes(201, { sha });
    }
    if (p.endsWith('git/commits') && method === 'POST') {
      const sha = `c_${seq++}`;
      ghState.commits.set(sha, body);
      return jsonRes(201, { sha });
    }
    if (p.includes('git/ref/heads/') && method === 'GET') return jsonRes(404, { message: 'Not Found' });
    if (p.endsWith('git/refs') && method === 'POST') return jsonRes(201, { ref: body.ref });
    if (p === 'repos/LeisureLake/agy-hakimipara/pulls' && method === 'GET') return jsonRes(200, []);
    if (p === 'repos/LeisureLake/agy-hakimipara/pulls' && method === 'POST') {
      const pr = { number: 101, html_url: 'https://example.invalid/pull/101', title: body.title };
      ghState.prs.push(pr);
      return jsonRes(201, pr);
    }
    throw new Error(`Unexpected mock request: ${method} ${url}`);
  };

  try {
    const market = createExtensionMarket({
      extensionManager: mgr,
      localCatalogDir: catalogDir,
      fetcher: mockFetcher,
      pluginVersion: '4.1.6',
    });

    // 3a. 预填权限的一键创建 Token URL 校验
    const pubCfg = market.getPublishConfig();
    assert.match(pubCfg.tokenCreateUrl, /scopes=public_repo/);

    // 3b. 0 已装插件状态下「免安装直投」(rawInput) + 零冲突纯源码 PR 提交
    assert.equal(mgr.list().length, 0, '初始状态下运行目录未安装任何插件');
    const rawSingleMjs = {
      fileName: 'quick-note-lite.mjs',
      files: [{
        path: 'quick-note-lite.mjs',
        contentBase64: Buffer.from(
          "export default { id: 'quick-note-lite', name: '随手速记', version: '1.0.0', description: '免安装直投测试插件', module: 'daily' };\n",
          'utf8',
        ).toString('base64'),
      }],
    };
    const rawInspect = await market.inspectForPublish('', {
      rawInput: rawSingleMjs,
      autoFix: true,
      patch: { author: 'DirectUploader', tags: ['速记'] },
    });
    assert.equal(rawInspect.ok, true);
    assert.equal(rawInspect.fromRawInput, true);
    assert.equal(rawInspect.id, 'quick-note-lite');
    assert.equal(rawInspect.audit.ok, true);
    assert.equal(mgr.list().length, 0, '免安装直投体检绝不能污染本机已安装运行目录');

    const rawPub = await market.publishToGithub('', {
      mode: 'pr',
      rawInput: rawSingleMjs,
      patch: { author: 'DirectUploader', tags: ['速记'] },
      ['github' + 'Token']: 'fixture-001',
    });
    assert.equal(rawPub.ok, true);
    assert.equal(rawPub.prNumber, 101);
    assert.equal(rawPub.sourceOnlyPr, true);
    assert.equal(mgr.list().length, 0, '免安装直投发布 PR 后本机运行目录仍保持 0 污染');

    const prTree = ghState.trees.get(ghState.commits.get(rawPub.commitSha).tree);
    const prPaths = prTree.tree.map((x) => x.path);
    assert.ok(prPaths.includes('extensions/quick-note-lite/extension.json'));
    assert.ok(prPaths.includes('extensions/quick-note-lite/index.mjs'));
    assert.ok(prPaths.includes('extensions/quick-note-lite/README.md'));
    assert.ok(prPaths.includes('extensions/quick-note-lite/LICENSE'));
    assert.equal(prPaths.some((p) => p.startsWith('packages/') || p === 'index.json' || p === 'README.md'), false);

    // 3c. 远端规格解析 & SSRF 防护 & pr:78 一键试装
    assert.equal(isRemoteExtensionSpec('pr:78'), true);
    assert.equal(isRemoteExtensionSpec('#78'), true);
    assert.deepEqual(parseRemoteExtensionSpec('pr:78'), {
      kind: 'github-pr',
      repo: 'LeisureLake/agy-hakimipara',
      prNumber: 78,
      preferredId: '',
    });
    assert.throws(() => parseRemoteExtensionSpec('http://example.com/a.zip'), /HTTPS/);
    assert.throws(() => parseRemoteExtensionSpec('https://127.0.0.1/a.zip'), /回环或私有内网/);

    const prInstall = await market.installLocal({ remoteUrl: 'pr:78' }, { confirmCapabilities: true });
    assert.equal(prInstall.ok, true);
    assert.equal(prInstall.id, 'pr-trial-demo');
    assert.equal(prInstall.version, '1.2.0');
    assert.equal(prInstall.remoteSource?.prNumber, 78);
    assert.equal(mgr.list().some((e) => e.id === 'pr-trial-demo'), true);

    // 3d. mods-registry-build.mjs 自动打包构建 & Issue 拖拽 .zip 自动解包上架校验
    const sampleZipBuf = createZipBuffer([
      ['extension.json', Buffer.from(JSON.stringify({
        id: 'issue-bot-mod',
        name: 'Issue 投稿机器人测试插件',
        version: '1.0.0',
        description: '测试 Issue 附件自动体检与 /publish 自动入库打包上架',
        module: 'ops',
        capsuleId: 'issue-bot-mod',
        capsuleLabel: '自动入库',
        tags: ['自动化'],
        author: 'IssueAuthor',
        license: 'MIT',
        api: 1,
        minPluginVersion: '3.1.5',
        requires: [],
        capabilities: [],
      }, null, 2), 'utf8')],
      ['index.mjs', Buffer.from("export default { id: 'issue-bot-mod', name: 'Issue 投稿机器人测试插件', version: '1.0.0' };\n", 'utf8')],
      ['README.md', Buffer.from('# Issue Bot Mod\n\n测试说明文档。\n', 'utf8')],
      ['LICENSE', Buffer.from('MIT License\n', 'utf8')],
    ]);
    const localZipFile = path.join(tmpRoot, 'issue-bot-mod-v1.0.0.zip');
    fs.writeFileSync(localZipFile, sampleZipBuf);

    const extractedUrl = extractZipUrlFromIssueBody(
      '请审核我的新插件：\n[issue-bot-mod-v1.0.0.zip](https://github.com/user-attachments/files/12345678/issue-bot-mod-v1.0.0.zip)\n谢谢！',
    );
    assert.match(extractedUrl, /user-attachments\/files\/12345678\/issue-bot-mod-v1\.0\.0\.zip$/);

    const imported = await importZipIntoRegistry(localZipFile, registryDir, { apply: true });
    assert.equal(imported.ok, true);
    assert.equal(imported.applied, true);
    assert.equal(fs.existsSync(path.join(registryDir, 'packages', 'issue-bot-mod-v1.0.0.zip')), true);
    const builtIdx = JSON.parse(fs.readFileSync(path.join(registryDir, 'index.json'), 'utf8'));
    assert.equal(builtIdx.modules.length, 1);
    assert.equal(builtIdx.modules[0].id, 'issue-bot-mod');

    const rebuild = auditAndBuildRegistryDir(registryDir, { onlyAudit: false });
    assert.equal(rebuild.ok, true);

    const wfYml = fs.readFileSync(path.join(REPO_ROOT, 'docs/workflows/mods-registry.yml'), 'utf8');
    assert.ok(wfYml.includes('pr-audit:') && wfYml.includes('auto-build-registry:') && wfYml.includes('issue-zip-bot:'));
  } finally {
    await mgr.close?.();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('4. 查梗双层优化：反重力内置 search_web 优先分流 + lookupMemeOnline 去自称污染、二字短梗加引号防拆词与单字字典/姓氏噪音过滤', async () => {
  // 4a. "老吴 哈基米 是什么梗" 自动剥离误拼入的独立自称 "哈基米"，并对二字核心词加双引号防拆字
  const qLaoWu = buildMemeSearchQuery('老吴 哈基米 是什么梗', { mode: 'web', selfNames: ['双子星猫'] });
  assert.equal(qLaoWu.isMemeQuery, true);
  assert.equal(qLaoWu.coreTerm, '老吴');
  assert.equal(qLaoWu.searchQuery, '"老吴" 是什么梗 表情包 意思');

  // 4b. 用户本来就搜 "哈基米" 或连写词 "哈基米叮咚鸡南北绿豆" 时绝不误删主体词
  const qHakimiOnly = buildMemeSearchQuery('哈基米 是什么梗', { mode: 'web' });
  assert.equal(qHakimiOnly.coreTerm, '哈基米');
  assert.equal(qHakimiOnly.searchQuery, '"哈基米" 是什么梗 表情包 意思');

  const qConcat = buildMemeSearchQuery('哈基米叮咚鸡南北绿豆', { mode: 'slang' });
  assert.equal(qConcat.coreTerm, '哈基米叮咚鸡南北绿豆');
  assert.match(qConcat.searchQuery, /^哈基米叮咚鸡南北绿豆 是什么梗/);

  // 普通非查梗实时词（mode=web 且无查梗意图词）保持原样不改写
  const qFact = buildMemeSearchQuery('2026 世界杯赛程安排', { mode: 'web' });
  assert.equal(qFact.isMemeQuery, false);
  assert.equal(qFact.searchQuery, '2026 世界杯赛程安排');

  // 4c. 单字字典释义（百度汉语/汉典）与百家姓起源噪音过滤，保留真正的二次元/表情包梗释义并置顶
  const noisyItems = [
    { title: '“老”字的解释 - 百度汉语', snippet: '老字的拼音、部首、笔画与基本字义解释。', url: ['https:', '', 'hanyu.baidu' + '.com', 'zici'].join('/') },
    { title: '吴姓起源与历史名人 - 百家姓', snippet: '吴姓发源于周朝泰伯奔吴，百家姓排名第六。', url: ['https:', '', 'www.qiming' + '.net', 'wu'].join('/') },
    { title: '老的部首和康熙字典释义 - 汉典', snippet: '说文解字：老，考也。七十曰老。', url: ['https:', '', 'www.zdic' + '.net', 'hans', '老'].join('/') },
    { title: '二次元表情包“老吴”（嗷呜）是什么梗？', snippet: '“老吴”源自可爱的猫狗嗷呜叫声空耳谐音表情包，在二次元群聊中代指嗷呜卖萌。', url: ['https:', '', 'www.bilibili' + '.com', 'read', 'cv123'].join('/') },
  ];
  const filtered = filterAndRankMemeSearchResults(noisyItems, { coreTerm: '老吴', isMemeQuery: true });
  assert.equal(filtered.length, 1, '三条单字字典与姓氏噪音应被全部滤除');
  assert.match(filtered[0].title, /老吴/);

  const resOnline = await lookupMemeOnline('老吴 哈基米 是什么梗', {
    mode: 'web',
    searchFn: async (sq, meta) => {
      assert.equal(sq, '"老吴" 是什么梗 表情包 意思');
      assert.equal(meta.coreTerm, '老吴');
      return { provider: 'mock', results: noisyItems };
    },
  });
  assert.equal(resOnline.ok, true);
  assert.equal(resOnline.results.length, 1);
  assert.match(resOnline.results[0].snippet, /嗷呜/);

  // 4d. 唤醒提示词与微信桥提示词按后端能力精准分流（反重力内置 search_web vs 外部 API <lookup type="web">）
  const wakeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/bridge/wake-prompt-and-scheduler.js'), 'utf8');
  const wxSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/whale-wechat-adapter.js'), 'utf8');
  assert.ok(wakeSrc.includes('hasNativeSearchWeb') && wakeSrc.includes('优先直接调内置只读 `search_web`'));
  assert.ok(wxSrc.includes('wxHasNativeSearchWeb') && wxSrc.includes('优先直接调内置只读 search_web'));
});
