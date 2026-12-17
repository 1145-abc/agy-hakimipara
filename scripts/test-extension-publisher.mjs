/**
 * 本地插件安装归一化、静态安全审计、导出打包与 GitHub MOD 仓库发布器全链路单测
 * (scripts/test-extension-publisher.mjs)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createExtensionManager } from '../src/extensions-loader.js';
import {
  SOURCE_FILE,
  createExtensionMarket,
  createZipBuffer,
  readZipBuffer,
} from '../src/extension-market.js';
import { createExtensionsAndStickersRoutes } from '../src/routes/extensions-and-stickers.js';

function createTempEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-mod-pub-'));
  const extDir = path.join(root, 'extensions');
  const stateDir = path.join(root, 'state');
  const catalogDir = path.join(root, 'catalog');
  fs.mkdirSync(extDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(catalogDir, { recursive: true });
  fs.writeFileSync(
    path.join(catalogDir, 'index.json'),
    JSON.stringify({ schema: 1, generatedAt: '2026-12-14T00:00:00.000Z', assetsBase: '', modules: [], revoked: [] }),
    'utf8',
  );
  const mgr = createExtensionManager({
    extensionsDir: extDir,
    stateDir,
    sandbox: true,
  });
  t.after(async () => {
    await mgr.close?.();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, extDir, stateDir, catalogDir, mgr };
}

test('本地安装支持 .zip 外层目录剥离、单脚本自动包装、权限自动扫描确认、覆盖授权缓存与失败原子回滚', async (t) => {
  const { root, extDir, catalogDir, mgr } = createTempEnv(t);
  await mgr.init();
  const market = createExtensionMarket({
    extensionManager: mgr,
    localCatalogDir: catalogDir,
    getConfig: () => ({ extensions: { market: { sourceMode: 'local' } } }),
    pluginVersion: '3.5.0',
  });

  // 1. 模拟带 macOS __MACOSX 垃圾文件与外层 my-dice-main 包裹目录的 .zip 包
  const manifest = {
    id: 'my-dice',
    name: '自定义骰子',
    version: '1.0.0',
    description: '本地安装骰子插件',
    module: 'behavior',
    author: 'CookieDev',
    license: 'MIT',
    api: 1,
    minPluginVersion: '3.1.5',
    capabilities: [],
  };
  const cmdDice = `${'/'}${'mydice'}`;
  const code = `export default {
  id: 'my-dice',
  name: '自定义骰子',
  version: '1.0.0',
  module: 'behavior',
  commands: {
    '${cmdDice}': async () => ({ handled: true, reply: 'rolled-6' }),
  },
};
`;
  const wrappedZip = createZipBuffer(new Map([
    ['__MACOSX/._extension.json', Buffer.from('junk')],
    ['my-dice-main/.DS_Store', Buffer.from('junk')],
    ['my-dice-main/extension.json', Buffer.from(JSON.stringify(manifest, null, 2))],
    ['my-dice-main/index.mjs', Buffer.from(code)],
    ['my-dice-main/README.md', Buffer.from('# 自定义骰子\n')],
    ['my-dice-main/LICENSE', Buffer.from('MIT\n')],
  ]));

  const r1 = await market.installLocal({
    fileName: 'my-dice-main.zip',
    zipBase64: wrappedZip.toString('base64'),
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.id, 'my-dice');
  assert.equal(r1.module, 'behavior');
  assert.equal(fs.existsSync(path.join(extDir, 'my-dice', SOURCE_FILE)), false);
  assert.equal((await mgr.runCommand(cmdDice)).reply, 'rolled-6');

  const mktList = await market.list();
  assert.equal(mktList.localExtensions.some((x) => x.id === 'my-dice'), true);

  // 2. 单 .mjs 脚本（无 extension.json 且代码里含 fetch），静态扫描应自动识别 network 权限并要求确认
  const cmdNet = `${'/'}${'netping'}`;
  const singleScript = `export default {
  id: 'net-pinger',
  name: '网络探测小助手',
  version: '1.1.0',
  module: 'ops',
  commands: {
    '${cmdNet}': async () => {
      if (false) await fetch('https://example.com');
      return { handled: true, reply: 'pong-v1' };
    },
  },
};
`;
  const r2Pre = await market.installLocal({
    files: [{ path: 'net-pinger.mjs', content: singleScript }],
  });
  assert.equal(r2Pre.ok, false);
  assert.equal(r2Pre.needConfirm, true);
  assert.ok(r2Pre.approvalId);
  assert.deepEqual(r2Pre.capabilities, ['network']);
  assert.deepEqual(r2Pre.undeclaredCapabilities, ['network']);

  const r2Ok = await market.installLocal({}, {
    approvalId: r2Pre.approvalId,
    confirmCapabilities: true,
  });
  assert.equal(r2Ok.ok, true);
  assert.equal(r2Ok.autoWrapped, true);
  assert.equal((await mgr.runCommand(cmdNet)).reply, 'pong-v1');
  assert.equal(fs.existsSync(path.join(extDir, 'net-pinger', 'extension.json')), true);
  assert.equal(fs.existsSync(path.join(extDir, 'net-pinger', 'README.md')), true);
  assert.equal(fs.existsSync(path.join(extDir, 'net-pinger', 'LICENSE')), true);

  // 3. 本地同名覆盖流程 + 损坏新版本自动回滚原版本
  const brokenDir = path.join(root, 'broken-src');
  fs.mkdirSync(brokenDir, { recursive: true });
  fs.writeFileSync(path.join(brokenDir, 'index.mjs'), `throw new Error('boom on load');\n`, 'utf8');

  const r3Overwrite = await market.installLocal({
    localPath: brokenDir,
    overrideId: 'my-dice',
  });
  assert.equal(r3Overwrite.needOverwrite, true);
  assert.ok(r3Overwrite.approvalId);

  const r3Fail = await market.installLocal({}, {
    approvalId: r3Overwrite.approvalId,
    overwrite: true,
  });
  assert.equal(r3Fail.ok, false);
  assert.match(r3Fail.error, /已自动回滚原版本/);
  assert.equal((await mgr.runCommand(cmdDice)).reply, 'rolled-6');

  // 4. 默认 remove 拒绝卸载本地扩展；开启 allowLocal: true 时安全归档至 .trash
  const denyRemove = await market.remove('my-dice');
  assert.equal(denyRemove.ok, false);
  const okRemove = await market.remove('my-dice', { allowLocal: true });
  assert.equal(okRemove.ok, true);
  assert.match(okRemove.archive, /^extensions\/\.trash\/my-dice-/);
  assert.equal(mgr.list().some((x) => x.id === 'my-dice'), false);
});

test('发布前审计与 GitHub MOD 仓库提交流程（单文件自动升级、防密钥泄漏、社区 Fork+PR 模式与维护者直推模式）', async (t) => {
  const { extDir, catalogDir, mgr } = createTempEnv(t);
  const cmdHello = `${'/'}${'hellomod'}`;
  fs.writeFileSync(
    path.join(extDir, 'hello-mod.mjs'),
    `export default {
  id: 'hello-mod',
  name: '问候扩展示例',
  version: '1.0.0',
  description: '向群友发送问候的轻量插件',
  module: 'daily',
  commands: {
    '${cmdHello}': async () => ({ handled: true, reply: 'hi!' }),
  },
};
`,
    'utf8',
  );
  await mgr.init();

  const ghState = {
    login: 'CommunityUser',
    canPushUpstream: false,
    forkExists: false,
    upstreamRefSha: 'basecommit1111111',
    forkRefs: new Map(),
    blobs: new Map(),
    trees: new Map(),
    commits: new Map(),
    prs: [],
    upstreamIndex: {
      schema: 1,
      generatedAt: '2026-12-13T00:00:00.000Z',
      assetsBase: 'https://example.invalid/mods-registry/',
      modules: [
        {
          id: 'ops-ping-doctor',
          name: '连通性自检',
          version: '1.0.0',
          module: 'ops',
          capsuleLabel: '连通自检',
          capabilities: [],
          path: 'packages/ops-ping-doctor-v1.0.0.zip',
          sha256: 'abc123',
          sizeBytes: 1024,
        },
      ],
      revoked: [],
    },
  };

  let seq = 1;
  const mockFetcher = async (url, opts = {}) => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/+/, '');
    const method = (opts.method || 'GET').toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : null;
    const jsonRes = (status, data) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(data),
      json: async () => data,
    });

    if (p === 'user') {
      return jsonRes(200, { login: ghState.login, name: ghState.login });
    }
    if (p === 'repos/LeisureLake/agy-hakimipara' && method === 'GET') {
      return jsonRes(200, {
        full_name: 'LeisureLake/agy-hakimipara',
        permissions: { push: ghState.canPushUpstream },
      });
    }
    if (p === 'repos/LeisureLake/agy-hakimipara/git/ref/heads/mods-registry') {
      return jsonRes(200, { object: { sha: ghState.upstreamRefSha } });
    }
    if (p.startsWith('repos/LeisureLake/agy-hakimipara/git/commits/') && method === 'GET') {
      return jsonRes(200, { sha: ghState.upstreamRefSha, tree: { sha: 'basetree111' } });
    }
    if (p.startsWith('repos/LeisureLake/agy-hakimipara/git/trees/') && method === 'GET') {
      return jsonRes(200, {
        sha: 'basetree111',
        tree: [
          { path: 'index.json', mode: '100644', type: 'blob', sha: 'blob-idx' },
          ...ghState.upstreamIndex.modules.map((m) => ({
            path: m.path,
            mode: '100644',
            type: 'blob',
            sha: `blob-${m.id}`,
          })),
        ],
      });
    }
    if (p === 'repos/LeisureLake/agy-hakimipara/contents/.github/workflows/mods-registry.yml') {
      return jsonRes(200, { name: 'mods-registry.yml' });
    }
    if (p === 'repos/LeisureLake/agy-hakimipara/contents/index.json') {
      const b64 = Buffer.from(JSON.stringify(ghState.upstreamIndex, null, 2), 'utf8').toString('base64');
      return jsonRes(200, { content: b64, encoding: 'base64' });
    }

    const forkRepoPath = `repos/${ghState.login}/agy-hakimipara`;
    if (p === forkRepoPath && method === 'GET') {
      return ghState.forkExists
        ? jsonRes(200, { full_name: `${ghState.login}/agy-hakimipara` })
        : jsonRes(404, { message: 'Not Found' });
    }
    if (p === 'repos/LeisureLake/agy-hakimipara/forks' && method === 'POST') {
      ghState.forkExists = true;
      return jsonRes(202, { full_name: `${ghState.login}/agy-hakimipara` });
    }
    if (p === `${forkRepoPath}/git/commits/${ghState.upstreamRefSha}` && method === 'GET') {
      return jsonRes(200, { sha: ghState.upstreamRefSha });
    }

    if (p.endsWith('git/blobs') && method === 'POST') {
      const sha = `blob_${seq++}`;
      ghState.blobs.set(sha, Buffer.from(body.content, 'base64'));
      return jsonRes(201, { sha });
    }
    if (p.endsWith('git/trees') && method === 'POST') {
      const sha = `tree_${seq++}`;
      ghState.trees.set(sha, body);
      return jsonRes(201, { sha });
    }
    if (p.endsWith('git/commits') && method === 'POST') {
      const sha = `commit_${seq++}`;
      ghState.commits.set(sha, body);
      return jsonRes(201, { sha });
    }
    if (p.includes('git/ref/heads/') && method === 'GET') {
      const refName = decodeURIComponent(p.split('git/ref/heads/')[1]);
      return ghState.forkRefs.has(refName)
        ? jsonRes(200, { object: { sha: ghState.forkRefs.get(refName) } })
        : jsonRes(404, { message: 'Not Found' });
    }
    if (p.endsWith('git/refs') && method === 'POST') {
      const refName = body.ref.replace(/^refs\/heads\//, '');
      ghState.forkRefs.set(refName, body.sha);
      return jsonRes(201, { ref: body.ref, object: { sha: body.sha } });
    }
    if (p.includes('git/refs/heads/') && method === 'PATCH') {
      const refName = decodeURIComponent(p.split('git/refs/heads/')[1]);
      if (p.startsWith('repos/LeisureLake/agy-hakimipara/')) {
        ghState.upstreamRefSha = body.sha;
      } else {
        ghState.forkRefs.set(refName, body.sha);
      }
      return jsonRes(200, { object: { sha: body.sha } });
    }

    if (p === 'repos/LeisureLake/agy-hakimipara/pulls' && method === 'GET') {
      const head = u.searchParams.get('head');
      const matched = ghState.prs.filter((item) => item.head === head);
      return jsonRes(200, matched);
    }
    if (p === 'repos/LeisureLake/agy-hakimipara/pulls' && method === 'POST') {
      const pr = {
        number: 88,
        title: body.title,
        body: body.body,
        head: body.head,
        base: body.base,
        html_url: 'https://example.invalid/pull/88',
      };
      ghState.prs.push(pr);
      return jsonRes(201, pr);
    }
    throw new Error(`Unexpected mock call: ${method} ${p}`);
  };

  const market = createExtensionMarket({
    extensionManager: mgr,
    localCatalogDir: catalogDir,
    fetcher: mockFetcher,
    pluginVersion: '3.5.0',
  });

  // 1. 单文件插件体检 + autoFix 自动升级为标准四件套目录包
  const inspectRaw = await market.inspectForPublish('hello-mod');
  assert.equal(inspectRaw.wasSingleFile, true);
  assert.equal(inspectRaw.audit.ok, false);

  const inspectFixed = await market.inspectForPublish('hello-mod', {
    autoFix: true,
    persistChanges: true,
    patch: { author: 'CookieAuthor', tags: ['问候', '效率'] },
  });
  assert.equal(inspectFixed.audit.ok, true);
  assert.equal(inspectFixed.wasSingleFile, false);
  assert.equal(fs.existsSync(path.join(extDir, 'hello-mod.mjs')), false);
  assert.equal(fs.existsSync(path.join(extDir, 'hello-mod', 'extension.json')), true);

  // 2. 导出确定性 .zip 安装包并校验内容
  const exported = await market.exportZipPackage('hello-mod');
  assert.equal(exported.ok, true);
  assert.equal(exported.fileName, 'hello-mod-v1.0.0.zip');
  const unzipped = readZipBuffer(Buffer.from(exported.zipBase64, 'base64'));
  assert.equal(unzipped.has('extension.json'), true);
  assert.equal(unzipped.has('index.mjs'), true);
  assert.equal(unzipped.has('README.md'), true);
  assert.equal(unzipped.has('LICENSE'), true);

  // 3. 防敏感凭据硬编码泄漏拦截测试
  const fakePat = `${'gh'}${'p'}_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5'}`;
  fs.writeFileSync(path.join(extDir, 'hello-mod', 'README.md'), `# Leak\n${fakePat}\n`, 'utf8');
  const leakInspect = await market.inspectForPublish('hello-mod');
  assert.equal(leakInspect.audit.ok, false);
  assert.equal(leakInspect.audit.errors.some((e) => e.includes('硬编码敏感凭据')), true);
  const blockedPub = await market.publishToGithub('hello-mod', {
    mode: 'pr',
    githubToken: 'fixture-auth-credential-01',
  });
  assert.equal(blockedPub.ok, false);
  assert.match(blockedPub.error, /安全与规范检查未通过/);

  fs.writeFileSync(path.join(extDir, 'hello-mod', 'README.md'), '# 问候扩展示例\n', 'utf8');

  // 4. 社区开发者 PR 模式：自动创建 Fork -> 写入源码/ZIP/index.json/README.md -> 创建 PR #88
  const prRes = await market.publishToGithub('hello-mod', {
    mode: 'pr',
    githubToken: 'fixture-auth-credential-01',
    rememberToken: true,
  });
  assert.equal(prRes.ok, true);
  assert.equal(prRes.mode, 'pr');
  assert.equal(prRes.prNumber, 88);
  assert.equal(ghState.forkExists, true);
  assert.equal(market.getPublishConfig().hasSavedToken, true);

  const prCommit = ghState.commits.get(prRes.commitSha);
  const prTree = ghState.trees.get(prCommit.tree);
  const treePaths = prTree.tree.map((x) => x.path);
  assert.equal(prRes.sourceOnlyPr, true);
  assert.ok(treePaths.includes('extensions/hello-mod/extension.json'));
  assert.ok(treePaths.includes('extensions/hello-mod/index.mjs'));
  assert.equal(treePaths.includes('packages/hello-mod-v1.0.0.zip'), false, 'zero-conflict PR must not touch binary zip');
  assert.equal(treePaths.includes('index.json'), false, 'zero-conflict PR must not touch shared index.json');
  assert.equal(treePaths.includes('README.md'), false, 'zero-conflict PR must not touch shared README.md');

  const committedIndex = prRes.computedIndex;
  assert.deepEqual(committedIndex.modules.map((m) => m.id), ['hello-mod', 'ops-ping-doctor']);

  // 5. 仓库维护者直推模式 + 同版本号防冲突提示（自动建议 1.0.1）
  ghState.login = 'LeisureLake';
  ghState.canPushUpstream = true;
  ghState.upstreamIndex = committedIndex;

  const conflictRes = await market.publishToGithub('hello-mod', {
    mode: 'direct',
    patch: { description: '更新了描述但忘了改版本号' },
  });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.needVersionBump, true);
  assert.equal(conflictRes.suggestedVersion, '1.0.1');

  const directRes = await market.publishToGithub('hello-mod', {
    mode: 'direct',
    patch: { version: '1.0.1', description: '升级 v1.0.1 直推上架' },
  });
  assert.equal(directRes.ok, true);
  assert.equal(directRes.mode, 'direct');
  assert.equal(ghState.upstreamRefSha, directRes.commitSha);

  const directCommit = ghState.commits.get(directRes.commitSha);
  const directTree = ghState.trees.get(directCommit.tree);
  assert.ok(directTree.tree.some((x) => x.path === 'packages/hello-mod-v1.0.1.zip' && x.sha));
  assert.ok(directTree.tree.some((x) => x.path === 'packages/hello-mod-v1.0.0.zip' && x.sha === null));

  // 6. 验证 HTTP 路由层管理员权限拦截与流式 JSON 请求体读取
  const router = createExtensionsAndStickersRoutes({
    extensionManager: mgr,
    extensionMarket: market,
  });

  const apiBase = 'http://127.0.0.1:3120';
  let agentCode = 200;
  await router(
    { method: 'POST', headers: { 'x-agent-token': 'agent-1' } },
    {},
    new URL('api/extensions/market/publish-github', apiBase),
    { readBody: async () => ({}), sendJson: (_p, c = 200) => { agentCode = c; } },
  );
  assert.equal(agentCode, 403);

  const cmdStream = `${'/'}${'sdemo'}`;
  const streamPayload = JSON.stringify({
    files: [
      {
        path: 'stream-demo.mjs',
        content: `export default { id: 'stream-demo', name: '流式安装测试', version: '1.0.0', module: 'daily', commands: { '${cmdStream}': () => ({ handled: true, reply: 'stream-ok' }) } };`,
      },
    ],
  });
  const reqStream = Readable.from([Buffer.from(streamPayload, 'utf8')]);
  reqStream.method = 'POST';
  reqStream.headers = { 'content-type': 'application/json' };
  let routeOut = null;
  let routeStatus = 200;
  await router(
    reqStream,
    {},
    new URL('api/extensions/market/install-local', apiBase),
    {
      readBody: async () => ({}),
      sendJson: (p, c = 200) => { routeOut = p; routeStatus = c; },
    },
  );
  assert.equal(routeStatus, 200);
  assert.equal(routeOut?.ok, true);
  assert.equal(routeOut?.id, 'stream-demo');
});
