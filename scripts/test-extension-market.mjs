// 插件市场、模块分类规范、目录扩展加载与 PR 检查器单测 (scripts/test-extension-market.mjs)
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CONSOLE_MODULES,
  FALLBACK_MODULE_ID,
  isKnownConsoleModule,
  normalizeCapabilities,
  normalizeExtensionModule,
} from '../src/extension-modules.js';
import { createExtensionManager } from '../src/extensions-loader.js';
import {
  SOURCE_FILE,
  compareVersions,
  createExtensionMarket,
  createZipBuffer,
  readZipBuffer,
} from '../src/extension-market.js';
import { createExtensionsAndStickersRoutes } from '../src/routes/extensions-and-stickers.js';
import { checkAllExtensionPackages, checkExtensionPackageDir } from './market-check.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function buildMockExtensionFiles({
  id,
  name = id,
  version = '1.0.0',
  module = 'overview',
  capabilities = [],
  command = `/${id}`,
  replyPrefix = 'ok',
  extraFiles = {},
}) {
  const manifest = {
    id,
    name,
    version,
    description: `${name} desc`,
    module,
    author: 'Test Author',
    license: 'MIT',
    api: 1,
    minPluginVersion: '3.1.5',
    capabilities,
  };
  const indexCode = `export default {
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(name)},
  version: ${JSON.stringify(version)},
  module: ${JSON.stringify(module)},
  commands: {
    ${JSON.stringify(command)}: async ({ args }) => ({
      handled: true,
      reply: ${JSON.stringify(replyPrefix)} + (args ? ':' + args : ''),
    }),
  },
};
`;
  return new Map([
    ['extension.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')],
    ['index.mjs', Buffer.from(indexCode, 'utf8')],
    ['README.md', Buffer.from(`# ${name}\n`, 'utf8')],
    ['LICENSE', Buffer.from('MIT\n', 'utf8')],
    ...Object.entries(extraFiles).map(([k, v]) => [k, Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8')]),
  ]);
}

test('extension-modules: 四大模块归一化、历史胶囊别名映射与兜底到 ops', () => {
  assert.equal(CONSOLE_MODULES.length, 4);
  assert.equal(isKnownConsoleModule('daily'), true);
  assert.equal(isKnownConsoleModule('behavior'), true);
  assert.equal(isKnownConsoleModule('channels'), true);
  assert.equal(isKnownConsoleModule('ops'), true);
  assert.equal(isKnownConsoleModule('unknown-cat'), false);

  assert.equal(normalizeExtensionModule('daily').module, 'daily');
  assert.equal(normalizeExtensionModule('overview').module, 'daily');
  assert.equal(normalizeExtensionModule('daily-watch').module, 'daily');
  assert.equal(normalizeExtensionModule('roles').module, 'daily');
  assert.equal(normalizeExtensionModule('slang').module, 'behavior');
  assert.equal(normalizeExtensionModule('bilibili').module, 'channels');
  assert.equal(normalizeExtensionModule('operations').module, 'ops');

  const fb1 = normalizeExtensionModule('');
  assert.equal(fb1.module, FALLBACK_MODULE_ID);
  assert.equal(fb1.fellBack, true);

  const fb2 = normalizeExtensionModule('brand-new-category');
  assert.equal(fb2.module, 'ops');
  assert.equal(fb2.moduleLabel, '管理与运维');
  assert.equal(fb2.fellBack, true);

  assert.deepEqual(normalizeCapabilities(['network', 'unknown', 'network', 'onebot']), ['network', 'onebot']);
});

test('extensions-loader: 目录式扩展加载、多文件快照热重载、脚手架与状态清理', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ext-dir-'));
  const extDir = path.join(tmpDir, 'extensions');
  const stateDir = path.join(tmpDir, 'state');
  let mgr = null;
  try {
    mgr = createExtensionManager({ extensionsDir: extDir, stateDir });
    await mgr.init();

    // 1. 通过脚手架新建标准目录扩展（历史胶囊名 overview 自动归入 daily）
    const sc = await mgr.createScaffold({
      id: 'demo-helper',
      name: '总览演示插件',
      description: '测试目录式热重载',
      module: 'overview',
    });
    assert.equal(sc.ok, true);
    assert.equal(sc.module, 'daily');
    assert.ok(fs.existsSync(path.join(extDir, 'demo-helper', 'extension.json')));
    assert.ok(fs.existsSync(path.join(extDir, 'demo-helper', 'index.mjs')));
    assert.ok(fs.existsSync(path.join(extDir, 'demo-helper', 'README.md')));
    assert.ok(fs.existsSync(path.join(extDir, 'demo-helper', 'LICENSE')));

    const list1 = mgr.list();
    assert.equal(list1.length, 1);
    assert.equal(list1[0].module, 'daily');
    assert.equal(list1[0].moduleLabel, '日常工作台');
    assert.equal(list1[0].source, 'local');
    assert.equal(list1[0].isDirectory, true);

    const cmd1 = await mgr.runCommand('/demo-helper hello', { sessionKey: 'group:1' });
    assert.equal(cmd1.handled, true);
    assert.match(cmd1.reply, /总览演示插件/);

    // 2. 多文件编辑热重载（修改子文件 helper.mjs 并重新加载）
    fs.writeFileSync(path.join(extDir, 'demo-helper', 'helper.mjs'), 'export const tag = "v2-sub";\n', 'utf8');
    fs.writeFileSync(
      path.join(extDir, 'demo-helper', 'index.mjs'),
      `import { tag } from './helper.mjs';
export default {
  id: 'demo-helper',
  name: '总览演示插件',
  version: '1.0.1',
  module: 'overview',
  commands: { '/demo-helper': async () => ({ handled: true, reply: tag }) },
};
`,
      'utf8',
    );
    await mgr.reload();
    const cmd2 = await mgr.runCommand('/demo-helper', { sessionKey: 'group:1' });
    assert.equal(cmd2.reply, 'v2-sub');

    // 3. purgeState 清理停用与配置
    mgr.setEnabled('demo-helper', false);
    await mgr.updateConfig('demo-helper', { foo: 'bar' });
    assert.equal(mgr.purgeState('demo-helper'), true);
    await mgr.reload();
    assert.equal(mgr.list()[0].enabled, true);
  } finally {
    mgr.close?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extension-market: ZIP 打包校验与恶意路径/CRC/加密拦截', () => {
  const zip = createZipBuffer([
    ['extension.json', '{"id":"a","version":"1.0.0"}'],
    ['sub/helper.mjs', 'export const x = 1;'],
  ]);
  const files = readZipBuffer(zip);
  assert.equal(files.get('extension.json').toString('utf8'), '{"id":"a","version":"1.0.0"}');
  assert.equal(files.get('sub/helper.mjs').toString('utf8'), 'export const x = 1;');

  assert.throws(() => createZipBuffer([['../evil.mjs', 'x']]), /非法/);

  // 篡改 ZIP 数据字节（跳过 30B local header + 14B 文件名 'extension.json'）应触发 CRC/解压校验失败
  const corrupted = Buffer.from(zip);
  corrupted[45] ^= 0xff;
  assert.throws(() => readZipBuffer(corrupted));

  // 构造恶意路径穿越 Central Directory 条目名（验证 readZipBuffer 拒绝）
  const badBuf = Buffer.from(zip);
  const idx = badBuf.lastIndexOf(Buffer.from('sub/helper.mjs'));
  assert.ok(idx > 0);
  badBuf.write('../evil.mjs'.padEnd(14, 'x').slice(0, 14), idx, 14, 'utf8');
  assert.throws(() => readZipBuffer(badBuf), /不安全/);

  assert.equal(compareVersions('1.2.0', '1.1.9'), 1);
  assert.equal(compareVersions('1.2.0-beta.1', '1.2.0'), 0);
});

test('extension-market: 完整安装、权限确认、升级、撤回提示、保护自写扩展与安全卸载', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-mkt-'));
  const extDir = path.join(tmpDir, 'extensions');
  const stateDir = path.join(tmpDir, 'state');
  let mgr = null;
  try {
    mgr = createExtensionManager({ extensionsDir: extDir, stateDir });
    await mgr.init();

    // 预置一个用户自己手写的同名扩展 hand-written
    fs.mkdirSync(path.join(extDir, 'hand-written'), { recursive: true });
    fs.writeFileSync(
      path.join(extDir, 'hand-written', 'index.mjs'),
      `export default { id: 'hand-written', name: '手写插件', commands: {} };`,
      'utf8',
    );
    await mgr.reload();

    // 构建远端模拟市场包（1 个带 network 权限的 persona 插件，1 个 overview 插件，1 个同名手写冲突插件，1 个未分类插件）
    const pkgPersonaV1 = createZipBuffer(buildMockExtensionFiles({
      id: 'cat-weather',
      name: '猫猫天气',
      version: '1.0.0',
      module: 'persona',
      capabilities: ['network'],
      command: '/cw',
      replyPrefix: 'sunny-v1',
    }));
    const pkgPersonaV2 = createZipBuffer(buildMockExtensionFiles({
      id: 'cat-weather',
      name: '猫猫天气',
      version: '1.1.0',
      module: 'persona',
      capabilities: ['network'],
      command: '/cw',
      replyPrefix: 'sunny-v2',
    }));
    const pkgUncategorized = createZipBuffer(buildMockExtensionFiles({
      id: 'mystery-tool',
      name: '未知分类工具',
      version: '1.0.0',
      module: 'future-experimental-tab',
      capabilities: [],
      command: '/mys',
      replyPrefix: 'mys-ok',
    }));
    const pkgHand = createZipBuffer(buildMockExtensionFiles({
      id: 'hand-written',
      name: '同名市场插件',
      version: '1.0.0',
      module: 'overview',
      capabilities: [],
    }));

    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
    let useV2 = false;
    let injectRevoked = false;
    let failRemote = false;

    const mockFetcher = async (url) => {
      if (failRemote) throw new TypeError('fetch failed');
      const u = String(url);
      if (u.endsWith('/index.json')) {
        const indexObj = {
          schema: 1,
          generatedAt: '2026-12-10T00:00:00Z',
          assetsBase: 'https://example.invalid/assets/',
          modules: [
            {
              id: 'cat-weather',
              name: '猫猫天气',
              version: useV2 ? '1.1.0' : '1.0.0',
              description: '看天气',
              module: 'persona',
              author: 'Tester',
              license: 'MIT',
              api: 1,
              minPluginVersion: '3.1.5',
              capabilities: ['network'],
              path: useV2 ? 'cat-weather-v1.1.0.zip' : 'cat-weather-v1.0.0.zip',
              sha256: sha(useV2 ? pkgPersonaV2 : pkgPersonaV1),
            },
            {
              id: 'mystery-tool',
              name: '未知分类工具',
              version: '1.0.0',
              description: '应自动兜底到调试与运维',
              module: 'future-experimental-tab',
              author: 'Tester',
              license: 'MIT',
              api: 1,
              minPluginVersion: '3.1.5',
              capabilities: [],
              path: 'mystery-tool-v1.0.0.zip',
              sha256: sha(pkgUncategorized),
            },
            {
              id: 'hand-written',
              name: '同名市场插件',
              version: '1.0.0',
              description: '不能覆盖用户手写目录',
              module: 'overview',
              author: 'Tester',
              license: 'MIT',
              api: 1,
              minPluginVersion: '3.1.5',
              capabilities: [],
              path: 'hand-written-v1.0.0.zip',
              sha256: sha(pkgHand),
            },
          ],
          revoked: injectRevoked ? [{ id: 'cat-weather', versions: ['1.0.0'], reason: '发现缺陷' }] : [],
        };
        return { ok: true, status: 200, json: async () => indexObj };
      }
      if (u.endsWith('cat-weather-v1.0.0.zip')) return { ok: true, status: 200, arrayBuffer: async () => pkgPersonaV1 };
      if (u.endsWith('cat-weather-v1.1.0.zip')) return { ok: true, status: 200, arrayBuffer: async () => pkgPersonaV2 };
      if (u.endsWith('mystery-tool-v1.0.0.zip')) return { ok: true, status: 200, arrayBuffer: async () => pkgUncategorized };
      return { ok: false, status: 404 };
    };

    let marketCfg = { sourceMode: 'auto', registryUrl: 'https://example.invalid/registry/index.json' };
    const market = createExtensionMarket({
      extensionManager: mgr,
      localCatalogDir: path.join(ROOT, 'market-catalog'),
      getConfig: () => ({ extensions: { market: marketCfg } }),
      saveMarketConfig: (next) => { marketCfg = next; },
      pluginVersion: '3.1.5',
      fetcher: mockFetcher,
      retryMs: 10,
    });

    // 1. 列表校验：未知模块兜底归为 ops；手写同名扩展标为 foreign
    const listed = await market.list({ force: true });
    const mysItem = listed.list.find((x) => x.id === 'mystery-tool');
    assert.equal(mysItem.module, 'ops');
    assert.equal(mysItem.fellBackToOperations, true);
    const handItem = listed.list.find((x) => x.id === 'hand-written');
    assert.equal(handItem.foreign, true);

    // 2. 禁止覆盖手写扩展
    const foreignRes = await market.install('hand-written');
    assert.equal(foreignRes.ok, false);
    assert.match(foreignRes.error, /手写/);

    // 3. 声明敏感能力时需先确认
    const needConfirm = await market.install('cat-weather');
    assert.equal(needConfirm.ok, false);
    assert.equal(needConfirm.needConfirm, true);
    assert.deepEqual(needConfirm.capabilities, ['network']);

    // 4. 确认后原子安装并立即可执行命令
    const installed = await market.install('cat-weather', { confirmCapabilities: true, approvalId: needConfirm.approvalId });
    assert.equal(installed.ok, true);
    assert.equal(installed.module, 'daily');
    assert.ok(fs.existsSync(path.join(extDir, 'cat-weather', SOURCE_FILE)));
    assert.equal((await mgr.runCommand('/cw bj')).reply, 'sunny-v1:bj');

    // 5. 模拟撤回版本检测
    injectRevoked = true;
    const revList = await market.list({ force: true });
    assert.equal(revList.revoked.length, 1);
    assert.equal(revList.revoked[0].id, 'cat-weather');

    // 6. 新版本发布后通过 updateAll 一键升级（权限未扩大自动放行）
    injectRevoked = false;
    useV2 = true;
    const updRes = await market.updateAll();
    assert.equal(updRes.ok, true);
    assert.equal(updRes.updated.length, 1);
    assert.equal((await mgr.runCommand('/cw sh')).reply, 'sunny-v2:sh');

    // 7. 卸载后源码归档到 .trash 并可重新安装
    const remRes = await market.remove('cat-weather', { purge: true });
    assert.equal(remRes.ok, true);
    assert.ok(fs.existsSync(path.join(extDir, '.trash')));
    assert.equal(fs.existsSync(path.join(extDir, 'cat-weather')), false);
    assert.equal((await mgr.runCommand('/cw sh')).handled, false);

    // 8. 远端不可达时，auto 模式自动回退随插件附带的本地示例市场，并能直接安装内置示例插件
    failRemote = true;
    const fbList = await market.list({ force: true });
    assert.equal(fbList.sourceInfo.fallbackUsed, true);
    assert.equal(fbList.list.length >= 4, true);

    const localInstall = await market.install('persona-fortune');
    assert.equal(localInstall.ok, true);
    const fortuneRes = await mgr.runCommand('/fortune', { sessionKey: 'group:1', userId: '100' });
    assert.equal(fortuneRes.handled, true);
    assert.match(fortuneRes.reply, /今日签/);

    // 9. HTTP 路由鉴权与操作闭环
    const router = createExtensionsAndStickersRoutes({ extensionManager: mgr, extensionMarket: market });
    const callRoute = async (method, urlPath, body = {}, headers = {}) => {
      let status = 200;
      let payload = null;
      await router(
        { method, headers },
        {},
        new URL(`http://127.0.0.1:3120${urlPath}`),
        { readBody: async () => body, sendJson: (p, code = 200) => { payload = p; status = code; } },
      );
      return { status, payload };
    };
    assert.equal((await callRoute('GET', '/api/extensions/market/list', {}, { 'x-agent-token': 't' })).status, 403);
    const rList = await callRoute('GET', '/api/extensions/market/list');
    assert.equal(rList.status, 200);
    assert.equal(rList.payload.ok, true);
    assert.equal(rList.payload.byModuleCounts.daily.installed, 1);

    const rScaf = await callRoute('POST', '/api/extensions/scaffold', {
      id: 'route-demo',
      name: '路由生成演示',
      module: 'live',
    });
    assert.equal(rScaf.status, 200);
    assert.equal(rScaf.payload.ok, true);
    assert.equal(rScaf.payload.module, 'daily');
  } finally {
    mgr.close?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

async function mockMarketRoutes(t, sandbox, fetcher) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-market-upgrade-'));
  const dir = path.join(tmp, 'extensions');
  const mgr = createExtensionManager({ extensionsDir: dir, stateDir: path.join(tmp, 'state'), sandbox });
  t.after(async () => {
    await mgr.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });
  await mgr.init();
  const packages = new Map();
  const requests = [];
  function publish(id, version, { broken = false, unavailable = false, capabilities = [], declared = capabilities } = {}) {
    const files = buildMockExtensionFiles({ id, version, replyPrefix: version, capabilities });
    if (broken) files.set('index.mjs', Buffer.from("throw new Error('fixture initialization failed');"));
    const zip = createZipBuffer(files);
    const entry = { id, version, capabilities: declared, path: id + '.zip', sha256: crypto.createHash('sha256').update(zip).digest('hex') };
    packages.set(id, { entry, zip, unavailable });
  }
  let config = { sourceMode: 'custom', registryUrl: 'https://fixture.invalid/index.json' };
  const market = createExtensionMarket({
    extensionManager: mgr,
    getConfig: () => ({ extensions: { market: config } }),
    saveMarketConfig: (next) => { config = next; },
    fetcher: fetcher || (async (url) => {
      const resource = new URL(url).pathname.slice(1);
      requests.push(resource);
      if (resource === 'index.json') {
        const modules = [...packages.values()].map(({ entry }) => entry);
        return { ok: true, json: async () => ({ schema: 1, modules }) };
      }
      const pkg = packages.get(resource.replace(/\.zip$/, ''));
      if (!pkg || pkg.unavailable) return { ok: false, status: 503 };
      return { ok: true, arrayBuffer: async () => pkg.zip };
    }),
  });
  const router = createExtensionsAndStickersRoutes({ extensionManager: mgr, extensionMarket: market });
  async function request(method, action, body = {}) {
    let result;
    await router(
      { method, headers: {} }, {},
      new URL('http://127.0.0.1/api/extensions/market/' + action),
      { readBody: async () => body, sendJson: (payload, status = 200) => { result = { status, payload }; } },
    );
    return result;
  }
  const post = (action, body) => request('POST', action, body);
  const list = (force = false) => request('GET', force ? 'list?force=1' : 'list');
  return { mgr, dir, requests, publish, post, list };
}

// 手动释放每个网络响应，不用真实网络或依赖机器速度的耗时阈值。
async function controlledRegistry(t) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const { list, post } = await mockMarketRoutes(t, false, (url) => {
    const { promise, resolve } = Promise.withResolvers();
    calls.push({
      url,
      fail: () => resolve({ ok: false, status: 503 }),
      reply: (generatedAt, revoked = []) => resolve({
        ok: true,
        json: async () => ({ schema: 1, generatedAt, modules: [{ id: 'demo', version: '1.0.0' }], revoked }),
      }),
    });
    return promise;
  });
  return { calls, list, post, advance: (ms) => { now += ms; } };
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test('extension-market: 同源并发只拉一次；过期浏览不等网络，强刷和安装等新撤回清单', async (t) => {
  const { calls, list, post, advance } = await controlledRegistry(t);
  const batch = () => Promise.all(Array.from({ length: 12 }, () => list()));
  const cold = batch();
  assert.equal(calls.length, 1);
  calls[0].reply('old');
  assert.ok((await cold).every((res) => res.payload.sourceInfo.generatedAt === 'old'));
  await batch();
  assert.equal(calls.length, 1);

  advance(5 * 60_000 + 1);
  const stale = await Promise.race([batch(), nextTurn()]);
  assert.ok(stale?.every((res) => res.payload.sourceInfo.stale && res.payload.sourceInfo.refreshing));
  assert.equal(calls.length, 2);
  const fresh = list(true);
  const install = post('install', { id: 'demo' });
  assert.equal(await Promise.race([fresh, install, nextTurn()]), undefined);
  assert.equal(calls.length, 2);
  calls[1].reply('new', [{ id: 'demo', versions: ['1.0.0'], reason: '撤回测试' }]);
  assert.match((await install).payload.error, /撤回测试/);
  assert.equal((await fresh).payload.sourceInfo.generatedAt, 'new');
  assert.equal((await list()).payload.sourceInfo.stale, false);
  const update = post('update-all');
  await nextTurn();
  assert.equal(calls.length, 3);
  calls[2].reply('latest');
  assert.equal((await update).status, 200);
  assert.equal((await list()).payload.sourceInfo.generatedAt, 'latest');
});

test('extension-market: A → B → A 不复用旧请求，迟到的响应不能覆盖新索引或授权安装', async (t) => {
  const { calls, list, post } = await controlledRegistry(t);
  const old = list();
  const install = post('install', { id: 'demo' });
  await nextTurn();
  await post('config', { registryUrl: 'https://other.invalid/index.json' });
  const other = list();
  assert.equal(calls[1].url, 'https://other.invalid/index.json');
  calls[1].reply('other');
  assert.equal((await other).payload.sourceInfo.generatedAt, 'other');

  await post('config', { registryUrl: calls[0].url });
  const current = list();
  assert.equal(calls.length, 3);
  calls[2].reply('current');
  assert.equal((await current).payload.sourceInfo.generatedAt, 'current');
  calls[0].reply('obsolete');
  assert.equal((await old).status, 502);
  assert.match((await install).payload.error, /市场源已更改/);
  assert.equal((await list()).payload.sourceInfo.generatedAt, 'current');
  assert.equal(calls.length, 3);
});

test('extension-market: 下载期间切换市场源，旧包不能落位', async (t) => {
  const id = 'demo';
  const zip = createZipBuffer(buildMockExtensionFiles({ id }));
  const entry = { id, version: '1.0.0', path: 'demo.zip', sha256: crypto.createHash('sha256').update(zip).digest('hex') };
  const download = Promise.withResolvers();
  const { post, dir } = await mockMarketRoutes(t, false, (url) => {
    if (url.endsWith('index.json')) return { ok: true, json: async () => ({ schema: 1, modules: [entry] }) };
    return download.promise;
  });
  const install = post('install', { id });
  await nextTurn();
  await post('config', { registryUrl: 'https://other.invalid/index.json' });
  download.resolve({ ok: true, arrayBuffer: async () => zip });
  assert.match((await install).payload.error, /市场源已更改/);
  assert.equal(fs.existsSync(path.join(dir, id)), false);
});

test('extension-market: 后台刷新失败短暂退避，强刷绕过退避，超龄目录不再直接展示', async (t) => {
  const { calls, list, advance } = await controlledRegistry(t);
  const cold = list();
  calls[0].reply('old');
  await cold;
  advance(6 * 60_000);
  const stale = list();
  const force = list(true);
  calls[1].fail();
  assert.equal((await stale).status, 200);
  assert.equal((await force).status, 502);
  assert.equal((await list()).payload.sourceInfo.refreshing, false);
  assert.equal(calls.length, 2);

  const retry = list(true);
  calls[2].fail();
  assert.equal((await retry).status, 502);
  advance(60 * 60_000);
  const expired = list();
  calls[3].fail();
  assert.equal((await expired).status, 502);
});

for (const sandbox of [true, false]) {
  test('extension-market: 升级加载失败时恢复旧命令与来源，首次安装失败不留残包 (sandbox=' + sandbox + ')', async (t) => {
    const { mgr, dir, publish, post } = await mockMarketRoutes(t, sandbox);
    const id = 'restore-me';
    publish(id, '1.0.0');
    assert.equal((await post('install', { id })).status, 200);
    const servingPid = sandbox && mgr.getStats().diagnostics.hosts[0].pid;
    const source = path.join(dir, id, SOURCE_FILE);
    const original = fs.readFileSync(source, 'utf8');
    publish(id, '2.0.0', { broken: true });
    const failed = await post('install', { id });
    assert.equal(failed.status, 500);
    assert.match(failed.payload.error, /已回滚/);
    if (sandbox) assert.equal(mgr.getStats().diagnostics.hosts[0].pid, servingPid);
    assert.equal(fs.readFileSync(source, 'utf8'), original);
    assert.equal((await mgr.runCommand('/restore-me')).reply, '1.0.0');

    publish('new-plugin', '1.0.0', { broken: true });
    assert.equal((await post('install', { id: 'new-plugin' })).status, 500);
    assert.equal(fs.existsSync(path.join(dir, 'new-plugin')), false);
    assert.equal(mgr.list().some((item) => item.id === 'new-plugin'), false);

    // 除了返回 loadFailed，宿主 reload() 也可能直接拒绝。
    const reload = mgr.reload;
    mgr.reload = async () => {
      mgr.reload = reload;
      throw new Error('fixture reload rejected');
    };
    publish(id, '2.0.0');
    const rejected = await post('install', { id });
    assert.match(rejected.payload.error, /fixture reload rejected/);
    assert.equal(fs.readFileSync(source, 'utf8'), original);
    assert.equal((await mgr.runCommand('/restore-me')).reply, '1.0.0');
    assert.equal((await post('install', { id })).status, 200);
    assert.equal((await mgr.runCommand('/restore-me')).reply, '2.0.0');
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('.restore-me.')), []);

    // 停用插件只有来源记录随升级更新，不能为了验收而主动启用它。
    mgr.setEnabled(id, false);
    publish(id, '3.0.0');
    const disabled = await post('install', { id });
    assert.equal(disabled.status, 200);
    const item = disabled.payload.extensions.find((ext) => ext.id === id);
    assert.equal(item.enabled, false);
    assert.equal(item.marketSource.version, '3.0.0');
  });
}

test('extension-market: 一批只拉一次索引，失败独立回滚，新增权限仍跳过，后续项继续', async (t) => {
  const { mgr, publish, post, requests } = await mockMarketRoutes(t, false);
  for (const id of ['offline', 'broken', 'new-permission', 'healthy']) {
    publish(id, '1.0.0');
    assert.equal((await post('install', { id })).status, 200);
  }
  publish('offline', '2.0.0', { unavailable: true });
  publish('broken', '2.0.0', { broken: true });
  publish('new-permission', '2.0.0', { capabilities: ['network'] });
  publish('healthy', '2.0.0');
  requests.length = 0;
  const { status, payload } = await post('update-all');
  assert.equal(status, 500);
  assert.equal(payload.ok, false);
  assert.deepEqual(requests, ['index.json', 'offline.zip', 'broken.zip', 'healthy.zip']);
  assert.deepEqual(payload.failed.map((item) => item.id), ['offline', 'broken']);
  assert.match(payload.failed[0].message, /503/);
  assert.match(payload.failed[1].message, /已回滚/);
  assert.deepEqual(payload.skipped.map((item) => item.id), ['new-permission']);
  assert.deepEqual(payload.updated.map((item) => item.id), ['healthy']);
  assert.equal((await mgr.runCommand('/broken')).reply, '1.0.0');
  assert.equal((await mgr.runCommand('/healthy')).reply, '2.0.0');
});

test('market-check: 随仓示例目录全过，且拦截缺失 module 与未声明敏感能力', async () => {
  const catalogRes = await checkAllExtensionPackages(path.join(ROOT, 'market-catalog', 'src'));
  assert.equal(catalogRes.length >= 4, true);
  for (const r of catalogRes) {
    assert.equal(r.ok, true, `${r.id} 应通过 check: ${r.errors.join('; ')}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-chk-'));
  try {
    const badDir = path.join(tmpDir, 'bad-proc');
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'README.md'), '# bad\n', 'utf8');
    fs.writeFileSync(path.join(badDir, 'LICENSE'), 'MIT\n', 'utf8');
    fs.writeFileSync(
      path.join(badDir, 'extension.json'),
      JSON.stringify({
        id: 'bad-proc',
        name: 'Bad',
        version: '1.0.0',
        description: 'bad',
        author: 'A',
        license: 'MIT',
        api: 1,
        capabilities: [],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(badDir, 'index.mjs'),
      `import { execSync } from 'node:child_process';
export default { id: 'bad-proc', version: '1.0.0', actions: { x: () => execSync('echo 1') } };`,
      'utf8',
    );
    const badRes = await checkExtensionPackageDir(badDir);
    assert.equal(badRes.ok, false);
    assert.ok(badRes.errors.some((e) => e.includes('module')));
    assert.ok(badRes.errors.some((e) => e.includes('process')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('setupGuide + capsuleId/capsuleLabel + extensionDir + action timeoutMs work in sandbox and in-process', async () => {
  for (const useSandbox of [true, false]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-guide-'));
    const extDir = path.join(tmpDir, 'extensions');
    const stateDir = path.join(tmpDir, 'state');
    const pluginDir = path.join(extDir, 'guide-demo');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'README.md'), '# Guide Demo\n', 'utf8');
    fs.writeFileSync(path.join(pluginDir, 'LICENSE'), 'MIT\n', 'utf8');
    fs.writeFileSync(
      path.join(pluginDir, 'extension.json'),
      JSON.stringify({
        id: 'guide-demo',
        name: '引导演示插件',
        version: '1.0.0',
        description: '演示 capsuleLabel 与 setupGuide',
        module: 'daily',
        capsuleId: 'guide-demo',
        capsuleLabel: '引导胶囊',
        author: 'Test',
        license: 'MIT',
        api: 1,
        capabilities: [],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(pluginDir, 'index.mjs'),
      `export default {
  id: 'guide-demo',
  name: '引导演示插件',
  version: '1.0.0',
  module: 'daily',
  capsuleId: 'guide-demo',
  capsuleLabel: '引导胶囊',
  settings: [{ key: 'tag', label: 'Tag', type: 'text', default: 'init' }],
  setupGuide({ config, extensionDir }) {
    return {
      title: '演示引导',
      summary: 'tag=' + (config?.tag || ''),
      notice: '注意核对授权',
      checks: [{ id: 'dir', label: '插件目录', status: 'ok', detail: extensionDir || '' }],
      steps: [
        { title: '安全链接', detail: '仅允许 https', url: 'https://example.com/docs', urlLabel: '官网' },
        { title: '拦截 XSS 链接', detail: '非法协议会被过滤', url: 'javascript:alert(1)', urlLabel: '恶意' },
      ],
      links: [
        { label: '有效链接', url: 'https://example.com/ok', license: 'MIT' },
        { label: '无效协议', url: 'file:///etc/passwd', license: 'BAD' },
      ],
    };
  },
  actions: {
    inspectDir: {
      label: '检查目录',
      timeoutMs: 45000,
      run: async ({ extensionDir }) => ({ ok: true, dir: extensionDir || '' }),
    },
  },
};
`,
      'utf8',
    );

    const mgr = createExtensionManager({
      extensionsDir: extDir,
      stateDir,
      sandbox: useSandbox,
    });
    try {
      await mgr.init();
      const listed = mgr.list();
      const item = listed.find((x) => x.id === 'guide-demo');
      assert.ok(item);
      assert.equal(item.capsuleId, 'guide-demo');
      assert.equal(item.capsuleLabel, '引导胶囊');
      assert.equal(item.hasSetupGuide, true);
      assert.equal(item.actions[0].timeoutMs, 45000);

      const guideRes = await mgr.getSetupGuide('guide-demo');
      assert.equal(guideRes.ok, true);
      assert.equal(guideRes.hasSetupGuide, true);
      assert.equal(guideRes.guide.summary, 'tag=init');
      assert.equal(guideRes.guide.checks[0].detail, pluginDir);
      assert.equal(guideRes.guide.steps[0].url, 'https://example.com/docs');
      assert.equal(guideRes.guide.steps[1].url, '');
      assert.equal(guideRes.guide.links.length, 1);
      assert.equal(guideRes.guide.links[0].label, '有效链接');

      const actRes = await mgr.runAction('guide-demo', 'inspectDir');
      assert.equal(actRes.ok, true);
      assert.equal(actRes.result.dir, pluginDir);

      const router = createExtensionsAndStickersRoutes({ extensionManager: mgr });
      let status = 200;
      let payload = null;
      await router(
        { method: 'GET', headers: {} },
        {},
        new URL('http://127.0.0.1:3120/api/extensions/setup-guide?id=guide-demo'),
        { readBody: async () => ({}), sendJson: (p, code = 200) => { payload = p; status = code; } },
      );
      assert.equal(status, 200);
      assert.equal(payload.ok, true);
      assert.equal(payload.guide.title, '演示引导');
    } finally {
      mgr.close?.();
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
    }
  }
});

test('build-mods-registry: deterministic packaging, test-* placeholder pruning, and exact sha256/sizeBytes', async () => {
  const { buildModsRegistry } = await import('./build-mods-registry.mjs');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-reg-build-'));
  const upstreamMock = path.join(tmpRoot, 'upstream');
  const catalogMock = path.join(tmpRoot, 'market-catalog');
  try {
    // 1. 构造含 2 个 test-* 占位包 + 1 个真实 fluidsynth-composer 风格扩展的模拟上游仓库
    for (const testId of ['test-daily-extra-1', 'test-ops-dummy-2']) {
      const d = path.join(upstreamMock, 'extensions', testId);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'extension.json'), JSON.stringify({ id: testId, name: testId, version: '0.0.1', module: 'ops', api: 1, capabilities: [] }), 'utf8');
    }
    const realDir = path.join(upstreamMock, 'extensions', 'fluidsynth-composer');
    fs.mkdirSync(realDir, { recursive: true });
    fs.writeFileSync(path.join(realDir, 'README.md'), '# FluidSynth Composer\n', 'utf8');
    fs.writeFileSync(path.join(realDir, 'LICENSE'), 'MIT\n', 'utf8');
    fs.writeFileSync(
      path.join(realDir, 'extension.json'),
      JSON.stringify({
        id: 'fluidsynth-composer',
        name: 'AI 编曲工坊 · FluidSynth',
        version: '1.0.0',
        description: '离线 MIDI 合成器与编曲渲染扩展',
        module: 'daily',
        capsuleLabel: 'AI 编曲工坊',
        author: 'Community',
        license: 'MIT',
        api: 1,
        capabilities: ['process', 'filesystem'],
      }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(realDir, 'index.mjs'),
      `import fs from 'node:fs';
import { execFile } from 'node:child_process';
export default {
  id: 'fluidsynth-composer',
  name: 'AI 编曲工坊 · FluidSynth',
  version: '1.0.0',
  module: 'daily',
  capsuleLabel: 'AI 编曲工坊',
  commands: { '/synth': async () => ({ handled: true, reply: String(Boolean(fs && execFile)) }) },
};
`,
      'utf8',
    );

    const r1 = await buildModsRegistry({
      catalogDir: catalogMock,
      importDirs: [upstreamMock],
      generatedAt: '2026-12-13T00:00:00.000Z',
    });
    assert.deepEqual(r1.modules.map((m) => m.id), ['fluidsynth-composer']);
    assert.equal(r1.skippedPlaceholders.length, 2);
    assert.equal(r1.localIndex.assetsBase, '');
    assert.match(r1.remoteIndex.assetsBase, /LeisureLake\/agy-hakimipara\/mods-registry\/$/);

    // 2. 二次构建字节级 SHA-256 完全一致（100% 确定性 ZIP）
    const r2 = await buildModsRegistry({
      catalogDir: catalogMock,
      generatedAt: '2026-12-13T00:00:00.000Z',
    });
    assert.equal(r1.modules[0].sha256, r2.modules[0].sha256);
    assert.equal(r1.modules[0].sizeBytes, r2.modules[0].sizeBytes);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('安装确认绑定包和权限，不可重放，清单冲突拒绝落位', async t => {
  const { publish, post, dir } = await mockMarketRoutes(t, true);
  const id = 'approval-fixture';
  const install = approvalId => post('install', { id, confirmCapabilities: Boolean(approvalId), approvalId });
  publish(id, '1.0.0', { capabilities: ['network'] });
  const a = (await install()).payload.approvalId;
  assert.ok(a);
  publish(id, '2.0.0', { capabilities: ['network'] });
  assert.equal((await install(a)).status, 409);
  publish(id, '2.0.0', { capabilities: ['network'], declared: [] });
  assert.equal((await install()).payload.ok, false);
  assert.equal(fs.existsSync(path.join(dir, id)), false);
  publish(id, '2.0.0', { capabilities: ['future-capability'] });
  assert.equal((await install()).status, 400);
  publish(id, '2.0.0', { capabilities: ['network'] });
  const b = (await install()).payload.approvalId;
  assert.equal((await install(b)).payload.ok, true);
  assert.equal((await install(b)).status, 409);
});

test('宿主超时后十次调用共享恢复，保留禁用项，诊断不含消息内容', async t => {
  const { createSandboxedPluginHost } = await import('../src/plugin-host.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'market-recover-'));
  const host = createSandboxedPluginHost({ extensionsDir: root });
  t.after(async () => { await host.close(); fs.rmSync(root, { recursive: true, force: true }); });
  for (const id of ['active', 'disabled']) {
    fs.writeFileSync(path.join(root, id + '.mjs'), `export default {id:'${id}',name:'${id}',hooks:{
      async onMessage(ctx){ if(ctx.delay) await new Promise(r=>setTimeout(r,1000));
        if(ctx.fail) throw Error('private-fixture'); return {reply:'ok'} }
    }}`);
  }
  await host.init({ disabledIds: ['disabled'] });
  const run = (ctx, timeoutMs) => host.runHook('onMessage', { ctx, timeoutMs });
  assert.deepEqual((await run({})).hits, ['active']);
  await assert.rejects(run({ delay: true }, 200), /timed out/);
  const replies = await Promise.all(Array.from({ length: 10 }, () => run({})));
  for (const reply of replies) assert.deepEqual(reply.hits, ['active']);
  await run({ fail: true });
  const d = host.diagnostics();
  assert.equal(d.timeouts, 1);
  assert.equal(d.recoveries, 1);
  assert.equal(d.plugins[0].count, 12);
  assert.equal(d.plugins[0].errors, 1);
  assert.ok(d.plugins[0].p95 >= d.plugins[0].p50);
  await Promise.all(Array.from({ length: 130 }, () => run({})));
  assert.equal(host.diagnostics().plugins[0].count, 128);
  assert.equal(host.diagnostics().plugins[0].errors, 0);
  await assert.rejects(run({ delay: true }, 200), /timed out/);
  fs.unlinkSync(path.join(root, 'active.mjs'));
  await assert.rejects(run({}), /清单不一致/);
  assert.equal(host.diagnostics().state, 'backoff');
  await assert.rejects(run({}), /暂不可用/);
  assert.doesNotMatch(JSON.stringify(d), /private-fixture/);
  await host.close();
  await assert.rejects(run({}));
});

async function waitForObservation(mgr, predicate) {
  const until = Date.now() + 4000;
  while (!predicate(mgr.getStats().chatDiagnostics)) {
    assert.ok(Date.now() < until, JSON.stringify(mgr.getStats().chatDiagnostics));
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

for (const sandbox of [true, false]) {
  test('后台观察与消息决策分离、保序、超时和停用清队列 sandbox=' + sandbox, async t => {
    const { mgr, dir } = await mockMarketRoutes(t, sandbox);
    fs.writeFileSync(path.join(dir, 'watcher.mjs'), `
      const seen = [];
      export default { id:'watcher', name:'watcher', observeMessages:true,
        hooks:{async onMessage({text}) {
          if (text === 'hang') await new Promise(()=>{});
          if (text === 'error') throw Error('expected');
          seen.push(text);
          return {block:true,skip:true,reply:'unexpected'};
        }},
        commands:{'/seen':async()=>({handled:true,reply:seen.join(',')})}
      };`);
    fs.writeFileSync(path.join(dir, 'normal.mjs'), `
      export default { id:'normal',name:'normal',hooks:{
        onMessage:async({text})=>({block:text==='block',reply:'normal'}),
        onBeforeWake:async()=>({skip:true}),
      }};`);
    await mgr.reload();
    const send = text => mgr.runHook('onMessage', { text });
    assert.deepEqual(await send('one'), { blocked:false,skip:false,replies:[{extensionId:'normal',reply:'normal'}] });
    assert.equal((await send('block')).blocked, true);
    await send('error');
    await waitForObservation(mgr, s => s.completed === 2 && s.errors === 1);
    assert.equal((await mgr.runCommand('/seen')).reply, 'one,block');
    assert.equal((await mgr.runHook('onBeforeWake')).skip, true);
    await send('hang');
    await waitForObservation(mgr, s => s.active === 1);
    assert.equal((await send('two')).blocked, false);
    await waitForObservation(mgr, s => s.timeouts === 1 && s.dropped === 1);
    assert.equal((await mgr.runCommand('/seen')).reply, 'one,block');
    mgr.setEnabled('normal', false);
    await Promise.all(Array.from({length:40}, () => send('sample')));
    assert.equal(mgr.getStats().chatDiagnostics.queued, 32);
    mgr.setEnabled('watcher', false);
    const stats = mgr.getStats().chatDiagnostics;
    assert.equal(stats.queued, 0);
    assert.equal(stats.dropped, 41);
    mgr.setEnabled('watcher', true);
    await send('x'.repeat(32769));
    assert.equal(mgr.getStats().chatDiagnostics.dropped, 42);
    await send('pre-reload');
    await mgr.reload();
    assert.equal(mgr.getStats().chatDiagnostics.queued, 0);
    assert.equal(mgr.getStats().chatDiagnostics.dropped, 43);
    assert.equal(stats.stages.find(s=>s.name==='command').count, 2);
    assert.doesNotMatch(JSON.stringify(stats), /sample|one,block/);
  });
}

test('本地安装关键词哨兵 1.1.0 后异步命中，不产生聊天回复', async t => {
  const { mgr } = await mockMarketRoutes(t, true);
  const market = createExtensionMarket({
    extensionManager: mgr, localCatalogDir: path.join(ROOT, 'market-catalog'),
    getConfig: () => ({ extensions: { market: { sourceMode:'local' } } }),
  });
  const id = 'live-keyword-watch';
  const result = await market.install(id);
  assert.equal(result.version, '1.1.0', result.error);
  const response = await mgr.runHook('onMessage', { sessionKey:'test', text:'更新' });
  assert.deepEqual(response, { blocked:false, skip:false, replies:[] });
  await waitForObservation(mgr, s => s.completed === 1);
  assert.equal((await mgr.runAction(id, 'inspect')).result.totalBuffered, 1);
});

test('编曲进程同步阻塞时普通命令仍可执行，跨进程钩子按原顺序执行', async t => {
  const { mgr, dir, publish, post } = await mockMarketRoutes(t, true);
  const id = 'fluidsynth-composer';
  const folder = path.join(dir, id);
  const marker = path.join(dir, '.started');
  const release = path.join(dir, '.release');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'extension.json'), JSON.stringify({ id, version: '1.0.0' }));
  fs.writeFileSync(path.join(folder, 'index.mjs'), `
    import fs from 'node:fs';
    let last = '';
    export default {
      id: '${id}', name: 'composer',
      hooks: { onMessage({text}) { last = text; return {reply:'middle'}; } },
      commands: { '/middle': () => last, '/same': () => 'middle' },
      actions: { render: { label:'render', run(){
        fs.writeFileSync(${JSON.stringify(marker)}, 'ready');
        const until = Date.now() + 4000;
        const control = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < until) Atomics.wait(control,0,0,10);
        return { pid:process.pid, released:fs.existsSync(${JSON.stringify(release)}), last };
      } } }
    };`);
  for (const name of ['aaa','zzz']) {
    fs.writeFileSync(path.join(dir, name + '.mjs'), `
      export default { id:'${name}', name:'${name}', hooks:{ onMessage:()=>({reply:'${name}'}) },
        commands:{ '/same':()=>({handled:false}), '/${name}':()=> String(process.pid) } };`);
  }
  await mgr.reload();
  const hosts = () => mgr.getStats().diagnostics.hosts;
  const [shared, composer] = hosts();
  assert.ok(shared.pid && composer.pid && shared.pid !== composer.pid);
  assert.ok(composer.resources.rss > 0 && composer.resources.cpuMs >= 0);
  const hook = await mgr.runHook('onMessage', {text:'fixture'});
  assert.deepEqual(hook.replies.map(r=>r.reply), ['aaa','middle','zzz']);
  assert.equal((await mgr.runCommand('/same')).reply, 'middle');
  assert.equal((await mgr.runCommand('/middle')).reply, 'fixture');
  const rendering = mgr.runAction(id, 'render');
  try {
    const until = Date.now() + 2500;
    while (!fs.existsSync(marker) && Date.now() < until) await new Promise(r=>setTimeout(r,10));
    assert.ok(fs.existsSync(marker));
    assert.equal((await mgr.runCommand('/aaa')).reply, String(shared.pid));
    publish('extra', '1.0.0');
    assert.equal((await post('install', { id:'extra' })).status, 200);
    publish('extra', '2.0.0', { broken:true });
    assert.equal((await post('install', { id:'extra' })).status, 500);
    assert.equal((await mgr.runCommand('/extra')).reply, '1.0.0');
    assert.equal(hosts()[1].pid, composer.pid);
    assert.equal(hosts()[1].pending, 1);
  } finally {
    fs.writeFileSync(release, 'go');
  }
  assert.deepEqual((await rendering).result, {pid:composer.pid,released:true,last:'fixture'});
  mgr.setEnabled(id, false);
  await mgr.hasHook('onMessage');
  assert.equal(hosts()[1].pid, 0);
  assert.equal((await mgr.runCommand('/middle')).handled, false);
});

test('编曲动作超时只恢复编曲宿主，共享宿主状态不丢失', async t => {
  const { createPluginHosts } = await import('../src/plugin-hosts.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'market-hosts-'));
  const dir = path.join(root,'extensions');
  const id = 'fluidsynth-composer';
  const folder = path.join(dir,id);
  fs.mkdirSync(folder, {recursive:true});
  const hosts = createPluginHosts({ extensionsDir:dir, sandboxHomeDir:path.join(root,'home') });
  t.after(async()=>{ await hosts.close(); fs.rmSync(root,{recursive:true,force:true,maxRetries:4}); });
  fs.writeFileSync(path.join(dir,'counter.mjs'), `let count=0; export default {id:'counter',name:'counter',
    actions:{next:{label:'next',run:()=> ++count}}}`);
  fs.writeFileSync(path.join(folder,'index.mjs'), `export default {id:'${id}',name:'composer',
    actions:{delay:{label:'delay',run:()=>new Promise(()=>{})},ping:{label:'ping',run:()=> 'ok'}}}`);
  await hosts.reload();
  const before = hosts.diagnostics().hosts;
  assert.equal((await hosts.runAction('counter','next')).result,1);
  await assert.rejects(hosts.runAction(id,'delay',{timeoutMs:220}),/timed out/);
  assert.equal((await hosts.runAction('counter','next')).result,2);
  const responses = await Promise.all(Array.from({length:5},()=>hosts.runAction(id,'ping')));
  assert.ok(responses.every(r=>r.result === 'ok'));
  const [shared, composer] = hosts.diagnostics().hosts;
  assert.equal(shared.pid,before[0].pid);
  assert.equal(shared.recoveries,0);
  assert.equal(composer.timeouts,1);
  assert.equal(composer.recoveries,1);
  assert.equal((await hosts.runAction('counter','next')).result,3);
});

test('本地编曲工坊安装后可在独立宿主读取提示词，卸载后释放专用进程', async t => {
  const { mgr, dir } = await mockMarketRoutes(t, true);
  fs.writeFileSync(path.join(dir,'keep.mjs'), "let n=0; export default {id:'keep',name:'keep',commands:{'/keep':()=>String(++n)}}");
  await mgr.reload();
  const pid = mgr.getStats().diagnostics.hosts[0].pid;
  assert.equal((await mgr.runCommand('/keep')).reply, '1');
  const market = createExtensionMarket({
    extensionManager: mgr, localCatalogDir: path.join(ROOT, 'market-catalog'), pluginVersion: '3.5.0-beta.80',
    getConfig: () => ({ extensions: { market: { sourceMode: 'local' } } }),
  });
  const id = 'fluidsynth-composer';
  const approval = await market.install(id);
  assert.equal(approval.needConfirm, true);
  const installed = await market.install(id, { confirmCapabilities:true, approvalId:approval.approvalId });
  assert.ok(installed.ok, installed.error);
  const hosts = () => mgr.getStats().diagnostics.hosts;
  assert.equal(hosts()[0].pid, pid);
  assert.ok(hosts()[1].pid);
  const rule = await mgr.runAction(id, 'getScorePromptRule');
  assert.ok(rule.ok, rule.error);
  assert.match(rule.result.promptSnippet, /HAKIMI_SCORE/);
  assert.equal((await market.remove(id)).ok, true);
  assert.equal((await mgr.runCommand('/keep')).reply, '2');
  assert.equal(hosts().length, 1);
  assert.equal(hosts()[0].pid, pid);
});

test('文件监听合并普通插件变动，加载期间编曲动作可立即返回', async t => {
  const { mgr, dir } = await mockMarketRoutes(t, true);
  const id = 'fluidsynth-composer';
  const folder = path.join(dir, id);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'extension.json'), JSON.stringify({id, version:'1.0.0'}));
  fs.writeFileSync(path.join(folder, 'index.mjs'), `
    export default {id:'${id}',name:'composer',actions:{ping:{label:'ping',run:()=>process.pid}}};`);
  await mgr.reload();
  const pid = mgr.getStats().diagnostics.hosts[1].pid;
  const marker = path.join(dir, '.loading');
  const release = path.join(dir, '.continue');
  mgr.startWatch();
  mgr.pauseWatch(id);
  try {
    fs.writeFileSync(path.join(dir,'slow.mjs'), `
      import fs from 'node:fs';
      fs.appendFileSync(${JSON.stringify(marker)}, 'x');
      const until = Date.now()+3500;
      while (!fs.existsSync(${JSON.stringify(release)}) && Date.now()<until)
        await new Promise(r=>setTimeout(r,10));
      export default {id:'slow',name:'slow',commands:{'/slow':()=> 'loaded'}};`);
    fs.writeFileSync(path.join(dir,'other.mjs'), "export default {id:'other',name:'other'}");
    await new Promise(resolve => setTimeout(resolve, 60));
    mgr.resumeWatch();
    const until = Date.now()+4000;
    while (!fs.existsSync(marker) && Date.now()<until) await new Promise(r=>setTimeout(r,10));
    assert.ok(fs.existsSync(marker));
    const ping = await mgr.runAction(id,'ping');
    assert.equal(ping.result, pid);
    assert.equal(mgr.getStats().diagnostics.preparing, 1);
  } finally {
    mgr.stopWatch();
    fs.writeFileSync(release, 'ok');
  }
  assert.equal((await mgr.runCommand('/slow')).reply, 'loaded');
  assert.equal(fs.readFileSync(marker,'utf8'), 'x');
});

test('同宿主热切换期间旧命令可用，切换后旧动作完成再退出', async t => {
  const { mgr, dir } = await mockMarketRoutes(t, true);
  const entry = 'rolling.mjs';
  const source = path.join(dir, entry);
  const gate = name => path.join(dir, '.' + name);
  const release = name => fs.writeFileSync(gate(name), 'ok');
  async function waitFor(check) {
    const until = Date.now() + 3000;
    while (!check() && Date.now() < until) await new Promise(r => setTimeout(r, 10));
    assert.ok(check());
  }
  function write(version) {
    fs.writeFileSync(source, `
      import fs from 'node:fs';
      async function hold(name) {
        const file = ${JSON.stringify(dir)} + '/.' + name;
        fs.writeFileSync(file, 'started');
        const until = Date.now()+5000;
        while (!fs.existsSync(file+'-go') && Date.now()<until) await new Promise(r=>setTimeout(r,10));
      }
      if (${version} === 2) await hold('init');
      export default {id:'rolling',name:'rolling',commands:{'/version':()=> '${version}'},
        actions:{long:{label:'long',async run(){await hold('action');return process.pid}}}};
    `);
  }
  write(1);
  await mgr.reload();
  const stats = () => mgr.getStats().diagnostics;
  const pid = stats().hosts[0].pid;
  const action = mgr.runAction('rolling','long');
  try {
    await waitFor(()=>fs.existsSync(gate('action')));
    write(2);
    const reload = mgr.reload({changedEntry:entry});
    await waitFor(()=>fs.existsSync(gate('init')));
    assert.equal((await mgr.runCommand('/version')).reply,'1');
    release('init-go');
    await reload;
    assert.equal((await mgr.runCommand('/version')).reply,'2');
    assert.notEqual(stats().hosts[0].pid,pid);
    assert.equal(stats().draining,1);
  } finally {
    release('init-go');
    release('action-go');
  }
  assert.equal((await action).result,pid);
  await waitFor(()=>stats().draining===0);
  fs.writeFileSync(source, "throw new Error('broken update')");
  const failed = mgr.reload({changedEntry:entry});
  const pending = mgr.testCommand('rolling','/version');
  await assert.rejects(failed);
  assert.equal((await pending).reply, '2');
  assert.equal(stats().preparing, 0);
});
