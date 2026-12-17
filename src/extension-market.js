/**
 * 零第三方依赖热插拔插件市场引擎 (src/extension-market.js)
 *
 * 参考 dsh-aurabot-qq 社区模块市场架构，使用 Node.js 原生内置模块实现：
 * - 支持自动回退（远程源不可达时自动使用随插件附带的本地示例市场）、GitHub、Gitee 镜像与自定义索引源
 * - 纯 Node 实现 ZIP 打包与解包校验（拒绝路径穿越、加密包、符号链接、异常膨胀与 CRC32/SHA-256 不匹配）
 * - 原子落位安装：在独立暂存目录解包，交换到 `<id>/`；加载校验成功才清理旧版，失败则复原
 * - 绝不覆盖用户手写的同名本地扩展（`.mjs` / `.js` 或无来源标记的目录）
 * - 安全卸载：归档到 `extensions/.trash/`，默认保留设置与状态，仅 `purge: true` 时彻底清理
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  CONSOLE_MODULES,
  EXTENSION_CAPABILITIES,
  FALLBACK_MODULE_ID,
  normalizeCapabilities,
  normalizeExtensionModule,
} from './extension-modules.js';
import { MARKET_SOURCE_FILE } from './extensions-loader.js';
import { createExtensionPublisher, normalizeLocalExtensionInput } from './extension-publisher.js';
import { isRemoteExtensionSpec, resolveRemoteExtensionInput } from './market-remote-import.js';
import { proxyAwareFetch } from './system-proxy.js';

export const MARKET_SCHEMA_VERSION = 1;
export const EXTENSION_API_VERSION = 1;
export const SOURCE_FILE = MARKET_SOURCE_FILE;
export const DEFAULT_GITHUB_REGISTRY_URL = 'https://raw.githubusercontent.com/LeisureLake/agy-hakimipara/mods-registry/index.json';
export const DEFAULT_GITEE_REGISTRY_URL = 'https://gitee.com/LeisureLake/agy-hakimipara/raw/mods-registry/index.json';
export const ID_RE = /^[a-z][a-z0-9-]{1,39}$/;
export const VALID_SOURCE_MODES = Object.freeze(['auto', 'local', 'github', 'gitee', 'custom']);

const MAX_ZIP_BYTES = 20 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 50 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 500;
const INDEX_TTL_MS = 5 * 60_000;
const INDEX_MAX_AGE_MS = 60 * 60_000; // 仅远端目录浏览可短暂使用旧索引
const INDEX_REFRESH_BACKOFF_MS = 30_000;
const RETRY_MS = 800;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isInsideDir(baseDir, targetPath) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function compareVersions(a, b) {
  const x = String(a || '').split('-')[0].split('.').map((n) => Number(n) || 0);
  const y = String(b || '').split('-')[0].split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0) ? 1 : -1;
  }
  return 0;
}

export function safeZipPath(name) {
  if (typeof name !== 'string' || !name) return false;
  if (name.includes('\\') || name.includes('\0') || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) {
    return false;
  }
  const trimmed = name.endsWith('/') ? name.slice(0, -1) : name;
  if (!trimmed) return false;
  return trimmed.split('/').every((seg) => Boolean(seg) && seg !== '.' && seg !== '..');
}

export function readZipBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('不是有效的 zip');
  }
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error('不是有效的 zip');
  const count = buf.readUInt16LE(end + 10);
  if (count > MAX_ZIP_ENTRIES) throw new Error(`zip 文件数量超过上限 (${MAX_ZIP_ENTRIES})`);
  let p = buf.readUInt32LE(end + 16);
  const files = new Map();
  let total = 0;

  for (let i = 0; i < count; i += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error('zip 目录损坏');
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const packed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const externalAttr = buf.readUInt32LE(p + 38);
    const local = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLen > buf.length) throw new Error('zip 文件名越界');
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;

    if (flags & 1) throw new Error('zip 不能加密');
    if (((externalAttr >>> 16) & 0o170000) === 0o120000) {
      throw new Error(`zip 不允许包含符号链接：${name}`);
    }
    if (name.endsWith('/')) continue;
    if (!safeZipPath(name)) throw new Error(`zip 里有不安全的路径：${name}`);
    if (method !== 0 && method !== 8) throw new Error(`zip 用了不支持的压缩方式：${name}`);

    total += size;
    if (total > MAX_UNPACKED_BYTES) throw new Error('解压后体积超过上限');
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) {
      throw new Error('zip 文件头损坏');
    }
    const localNameLen = buf.readUInt16LE(local + 26);
    const localExtraLen = buf.readUInt16LE(local + 28);
    const start = local + 30 + localNameLen + localExtraLen;
    if (start + packed > buf.length) throw new Error(`zip 数据越界：${name}`);
    const raw = buf.subarray(start, start + packed);
    const data = method === 8
      ? inflateRawSync(raw, { maxOutputLength: MAX_UNPACKED_BYTES })
      : Buffer.from(raw);
    if (data.length !== size || (crc32(data) >>> 0) !== crc) {
      throw new Error(`zip 校验失败：${name}`);
    }
    files.set(name, data);
  }
  return files;
}

export function createZipBuffer(entriesInput) {
  const entries = entriesInput instanceof Map
    ? [...entriesInput.entries()]
    : (Array.isArray(entriesInput) ? entriesInput : Object.entries(entriesInput || {}));

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [rawName, rawContent] of entries) {
    const name = String(rawName || '').replace(/\\/g, '/');
    if (!safeZipPath(name) || name.endsWith('/')) {
      throw new Error(`非法的 zip 条目路径：${rawName}`);
    }
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(String(rawContent ?? ''), 'utf8');
    const crc = crc32(dataBuf) >>> 0;
    const deflated = deflateRawSync(dataBuf);
    const useDeflate = deflated.length < dataBuf.length;
    const method = useDeflate ? 8 : 0;
    const bodyBuf = useDeflate ? deflated : dataBuf;

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHdr.writeUInt16LE(method, 8);
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(bodyBuf.length, 18);
    localHdr.writeUInt32LE(dataBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localParts.push(localHdr, nameBuf, bodyBuf);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(0x0800, 8);
    centralHdr.writeUInt16LE(method, 10);
    centralHdr.writeUInt16LE(0, 12);
    centralHdr.writeUInt16LE(0, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(bodyBuf.length, 20);
    centralHdr.writeUInt32LE(dataBuf.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);

    centralParts.push(centralHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + bodyBuf.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function isAllowedRemoteUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function readResponseBufferWithLimit(res, onBytes) {
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_ZIP_BYTES) throw new Error('安装包体积超过上限');
    onBytes?.(buf.length);
    return buf;
  }
  const chunks = [];
  let got = 0;
  for await (const chunk of res.body) {
    got += chunk.length;
    if (got > MAX_ZIP_BYTES) throw new Error('安装包体积超过上限');
    chunks.push(chunk);
    onBytes?.(got);
  }
  return Buffer.concat(chunks);
}

function isTransientNetError(err) {
  return err instanceof TypeError || err?.name === 'TimeoutError' || err?.name === 'AbortError' || Boolean(err?.cause?.code);
}

async function withRetry(fn, retryMs = RETRY_MS) {
  try {
    return await fn();
  } catch (err) {
    if (!isTransientNetError(err)) throw err;
    await new Promise((r) => setTimeout(r, retryMs));
    return await fn();
  }
}

function renameWithWinRetry(src, dst) {
  let lastErr = null;
  for (let i = 0; i < 6; i += 1) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err?.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1));
    }
  }
  throw lastErr;
}

/**
 * 创建热插拔插件市场控制器。
 * @param {object} opts
 */
export function createExtensionMarket({
  extensionManager,
  localCatalogDir = '',
  getConfig = () => ({}),
  saveMarketConfig = null,
  pluginVersion = '3.1.5',
  fetcher = proxyAwareFetch,
  retryMs = RETRY_MS,
  log = () => {},
} = {}) {
  const resolvedLocalCatalogDir = localCatalogDir ? path.resolve(localCatalogDir) : '';
  const extDir = () => extensionManager.extensionsDir;
  const dirOf = (id) => path.join(extDir(), id);

  let indexState = null; // 每次切源另建一代缓存和在途请求
  let busyChain = null;
  const approvals = new Map();
  function validCaps(caps = []) {
    return Array.isArray(caps) && caps.every(c => typeof c === 'string'
      && Object.hasOwn(EXTENSION_CAPABILITIES, c.trim().toLowerCase()));
  }
  function sameSet(a, b) {
    return Array.isArray(a) && Array.isArray(b) && a.every(x => b.includes(x)) && b.every(x => a.includes(x));
  }
  let progress = null;

  function getMarketConfig() {
    const raw = getConfig?.()?.extensions?.market || {};
    const mode = VALID_SOURCE_MODES.includes(raw.sourceMode) ? raw.sourceMode : 'auto';
    const customUrl = typeof raw.registryUrl === 'string' && isAllowedRemoteUrl(raw.registryUrl)
      ? raw.registryUrl.trim()
      : '';
    const envUrl = String(process.env.HAKIMIPARA_MARKET_URL || '').trim();
    const effectiveEnv = isAllowedRemoteUrl(envUrl) ? envUrl : '';

    let activeUrl = '';
    if (mode === 'local') activeUrl = 'local';
    else if (mode === 'github') activeUrl = DEFAULT_GITHUB_REGISTRY_URL;
    else if (mode === 'gitee') activeUrl = DEFAULT_GITEE_REGISTRY_URL;
    else if (mode === 'custom') activeUrl = customUrl || DEFAULT_GITHUB_REGISTRY_URL;
    else activeUrl = customUrl || effectiveEnv || DEFAULT_GITHUB_REGISTRY_URL;

    return {
      sourceMode: mode,
      registryUrl: customUrl,
      activeUrl,
      hasLocalCatalog: Boolean(resolvedLocalCatalogDir && fs.existsSync(path.join(resolvedLocalCatalogDir, 'index.json'))),
      defaultGithubUrl: DEFAULT_GITHUB_REGISTRY_URL,
      defaultGiteeUrl: DEFAULT_GITEE_REGISTRY_URL,
    };
  }

  function updateMarketConfig({ sourceMode, registryUrl } = {}) {
    const prev = getMarketConfig();
    const nextMode = sourceMode !== undefined
      ? (VALID_SOURCE_MODES.includes(sourceMode) ? sourceMode : null)
      : prev.sourceMode;
    if (!nextMode) {
      return { ok: false, status: 400, error: `无效的源模式，允许值：${VALID_SOURCE_MODES.join(', ')}` };
    }
    let nextUrl = prev.registryUrl;
    if (registryUrl !== undefined) {
      const trimmed = String(registryUrl || '').trim();
      if (!trimmed) {
        nextUrl = '';
      } else if (!isAllowedRemoteUrl(trimmed)) {
        return { ok: false, status: 400, error: '自定义市场索引地址必须以 https:// 开头（本地测试允许 http://127.0.0.1 或 http://localhost）' };
      } else {
        nextUrl = trimmed;
      }
    }
    if (nextMode === 'custom' && !nextUrl) {
      return { ok: false, status: 400, error: '切换到「自定义源」时必须填写有效的索引 URL' };
    }
    const persisted = { sourceMode: nextMode, registryUrl: nextUrl };
    if (typeof saveMarketConfig === 'function') {
      saveMarketConfig(persisted);
    }
    indexState = null;
    return { ok: true, config: getMarketConfig() };
  }

  function readSource(id) {
    try {
      const p = path.join(dirOf(id), SOURCE_FILE);
      if (!fs.existsSync(p)) return null;
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function hasAnyExtensionTarget(id) {
    return fs.existsSync(dirOf(id))
      || fs.existsSync(path.join(extDir(), `${id}.mjs`))
      || fs.existsSync(path.join(extDir(), `${id}.js`));
  }

  function readLocalCatalogIndex() {
    if (!resolvedLocalCatalogDir) {
      throw new Error('未配置本地示例市场目录');
    }
    const idxFile = path.join(resolvedLocalCatalogDir, 'index.json');
    if (!fs.existsSync(idxFile)) {
      throw new Error('本地示例市场索引 index.json 不存在');
    }
    const index = JSON.parse(fs.readFileSync(idxFile, 'utf8').replace(/^\uFEFF/, ''));
    if (index?.schema !== MARKET_SCHEMA_VERSION) {
      throw new Error('本地市场索引 schema 版本不兼容');
    }
    return {
      index,
      origin: 'local',
      resolvedUrl: 'local://market-catalog',
      fallbackUsed: false,
      fallbackReason: '',
    };
  }

  async function loadRemoteIndex(targetUrl) {
    const index = await withRetry(async () => {
      const r = await fetcher(targetUrl, { signal: AbortSignal.timeout(15_000), cache: 'no-store' });
      if (!r.ok) throw new Error(`拉取市场索引失败（HTTP ${r.status}）`);
      return r.json();
    }, retryMs);
    if (index?.schema !== MARKET_SCHEMA_VERSION) {
      throw new Error(`市场索引格式版本不支持（需要 schema=${MARKET_SCHEMA_VERSION}），请先更新主插件`);
    }
    return {
      index,
      origin: 'remote',
      resolvedUrl: targetUrl,
      fallbackUsed: false,
      fallbackReason: '',
    };
  }

  async function readIndex(mcfg) {
    if (mcfg.sourceMode === 'local') return readLocalCatalogIndex();
    try {
      return await loadRemoteIndex(mcfg.activeUrl);
    } catch (err) {
      if (mcfg.sourceMode !== 'auto' || !mcfg.hasLocalCatalog) throw err;
      return {
        ...readLocalCatalogIndex(),
        fallbackUsed: true,
        fallbackReason: err?.message || String(err),
      };
    }
  }

  function currentIndexState() {
    const config = getMarketConfig();
    const key = `${config.sourceMode}:${config.activeUrl}`;
    if (indexState?.key !== key
      || indexState.config.registryUrl !== config.registryUrl
      || indexState.config.hasLocalCatalog !== config.hasLocalCatalog) {
      indexState = { key, config, cached: null, pending: null, retryAt: 0 };
    }
    return indexState;
  }

  function assertCurrentSource(loaded) {
    // 比较配置对象身份而不只比较 URL，防止 A → B → A 时旧请求回写。
    if (loaded.config !== currentIndexState().config) {
      throw new Error('插件市场源已更改，请刷新后重试');
    }
  }

  function refreshIndex(state) {
    if (!state.pending) {
      state.pending = readIndex(state.config)
        .then((data) => {
          const loaded = { ...data, config: state.config };
          assertCurrentSource(loaded);
          state.cached = { at: Date.now(), loaded };
          state.retryAt = 0;
          return loaded;
        })
        .catch((err) => {
          state.retryAt = Date.now() + INDEX_REFRESH_BACKOFF_MS;
          throw err;
        })
        .finally(() => { state.pending = null; });
    }
    return state.pending;
  }

  async function loadIndex({ force = false } = {}) {
    const state = currentIndexState();
    const { cached } = state;
    // 强刷、安装、升级只能共用实际在途的读取，绝不使用已完成的缓存授权。
    if (force || !cached) return refreshIndex(state);
    const now = Date.now();
    const age = now - cached.at;
    if (age >= 0 && age < INDEX_TTL_MS) return cached.loaded;
    if (cached.loaded.origin !== 'remote' || age < 0 || age >= INDEX_MAX_AGE_MS) {
      return refreshIndex(state);
    }
    if (!state.pending && now >= state.retryAt) {
      void refreshIndex(state).catch((err) => {
        if (state === indexState) log(`[market] 后台刷新索引失败: ${err?.message || String(err)}`);
      });
    }
    return { ...cached.loaded, stale: true, refreshing: Boolean(state.pending) };
  }

  function revokedReason(index, id, version) {
    const hit = (index?.revoked || []).find(
      (r) => r && r.id === id && Array.isArray(r.versions) && r.versions.includes(version),
    );
    return hit ? String(hit.reason || '该版本已被官方撤回') : '';
  }

  function getBlockedReason(index, entry, installedMap) {
    if (!validCaps(entry.capabilities)) return '存在未知权限声明，请检查插件或升级主程序';
    if (entry.requires !== undefined && !Array.isArray(entry.requires)) return '插件依赖声明无效';
    if (Number(entry.api ?? 1) > EXTENSION_API_VERSION) {
      return `需要扩展接口 v${entry.api}，当前控制台仅支持 v${EXTENSION_API_VERSION}，请先更新主插件`;
    }
    if (entry.minPluginVersion && compareVersions(entry.minPluginVersion, pluginVersion) > 0) {
      return `需要主插件 ${entry.minPluginVersion} 以上（当前 ${pluginVersion}）`;
    }
    const rev = revokedReason(index, entry.id, entry.version);
    if (rev) return `该版本已撤回：${rev}`;
    const missing = (Array.isArray(entry.requires) ? entry.requires : []).filter((dep) => !installedMap.has(dep));
    if (missing.length > 0) return `需先安装依赖：${missing.join('、')}`;
    return '';
  }

  function formatEntry(index, rawEntry, installedMap) {
    const modNorm = normalizeExtensionModule(rawEntry.module);
    const caps = normalizeCapabilities(rawEntry.capabilities);
    const src = readSource(rawEntry.id);
    const loadedRec = installedMap.get(rawEntry.id) || null;
    const hasExisting = hasAnyExtensionTarget(rawEntry.id);
    const foreign = !src && hasExisting;
    const installedVer = src?.version || '';
    const update = Boolean(src && compareVersions(rawEntry.version, installedVer) > 0);
    const blocked = getBlockedReason(index, rawEntry, installedMap);
    const installedRevoked = installedVer ? revokedReason(index, rawEntry.id, installedVer) : '';

    return {
      id: rawEntry.id,
      name: String(rawEntry.name || rawEntry.id),
      version: String(rawEntry.version || '1.0.0'),
      description: String(rawEntry.description || ''),
      author: String(rawEntry.author || ''),
      license: String(rawEntry.license || 'MIT'),
      homepage: String(rawEntry.homepage || ''),
      module: modNorm.module,
      moduleLabel: modNorm.moduleLabel,
      capsuleId: String(rawEntry.capsuleId || ''),
      capsuleLabel: String(rawEntry.capsuleLabel || rawEntry.name || rawEntry.id),
      placeholder: Boolean(rawEntry.placeholder),
      rawModule: modNorm.rawModule,
      fellBackToOperations: modNorm.fellBack,
      tags: Array.isArray(rawEntry.tags) ? rawEntry.tags.slice(0, 10) : [],
      capabilities: caps,
      capabilityDetails: caps.map((c) => EXTENSION_CAPABILITIES[c]).filter(Boolean),
      api: Number(rawEntry.api ?? 1) || 1,
      minPluginVersion: String(rawEntry.minPluginVersion || ''),
      requires: Array.isArray(rawEntry.requires) ? rawEntry.requires : [],
      path: String(rawEntry.path || ''),
      sha256: String(rawEntry.sha256 || ''),
      sizeBytes: Number(rawEntry.sizeBytes) || 0,
      publishedAt: String(rawEntry.publishedAt || ''),
      updatedAt: String(rawEntry.updatedAt || ''),
      installed: installedVer,
      installedEnabled: Boolean(loadedRec?.enabled),
      installedLoadFailed: Boolean(loadedRec?.loadFailed),
      foreign,
      update,
      blocked,
      revokedReason: installedRevoked,
      delisted: false,
    };
  }

  async function list({ force = false, module = '' } = {}) {
    const loaded = await loadIndex({ force });
    const index = loaded.index;
    const currentInstalled = extensionManager.list();
    const installedMap = new Map(currentInstalled.map((item) => [item.id, item]));

    const entries = (Array.isArray(index.modules) ? index.modules : [])
      .filter((e) => e && ID_RE.test(String(e.id || '')))
      .map((e) => formatEntry(index, e, installedMap));

    const knownIds = new Set(entries.map((e) => e.id));
    const delisted = [];
    for (const rec of currentInstalled) {
      if (knownIds.has(rec.id)) continue;
      const src = readSource(rec.id);
      if (!src) continue;
      const modNorm = normalizeExtensionModule(rec.module);
      delisted.push({
        id: rec.id,
        name: rec.name || rec.id,
        version: src.version || rec.version || '1.0.0',
        description: rec.description || '已从当前索引下架',
        author: rec.author || '',
        license: rec.license || '',
        homepage: rec.homepage || '',
        module: modNorm.module,
        moduleLabel: modNorm.moduleLabel,
        rawModule: modNorm.module,
        fellBackToOperations: false,
        tags: rec.tags || [],
        capabilities: rec.capabilities || [],
        capabilityDetails: (rec.capabilities || []).map((c) => EXTENSION_CAPABILITIES[c]).filter(Boolean),
        api: rec.api || 1,
        minPluginVersion: '',
        requires: [],
        path: '',
        sha256: src.sha256 || '',
        sizeBytes: 0,
        publishedAt: '',
        updatedAt: '',
        installed: src.version || rec.version || '1.0.0',
        installedEnabled: Boolean(rec.enabled),
        installedLoadFailed: Boolean(rec.loadFailed),
        foreign: false,
        update: false,
        blocked: '',
        revokedReason: revokedReason(index, rec.id, src.version),
        delisted: true,
      });
    }

    const allItems = [...entries, ...delisted];
    const revoked = allItems
      .filter((e) => e.installed && e.revokedReason)
      .map((e) => ({ id: e.id, name: e.name, version: e.installed, reason: e.revokedReason }));

    const byModuleCounts = {};
    for (const mod of CONSOLE_MODULES) {
      byModuleCounts[mod.id] = { available: 0, installed: 0, updatable: 0, total: 0 };
    }
    for (const item of allItems) {
      const bucket = byModuleCounts[item.module] || byModuleCounts[FALLBACK_MODULE_ID];
      if (!bucket) continue;
      bucket.total += 1;
      if (item.installed) bucket.installed += 1;
      else if (!item.blocked && !item.foreign) bucket.available += 1;
      if (item.update && !item.blocked) bucket.updatable += 1;
    }

    const localExtensions = currentInstalled.filter((rec) => rec.source !== 'market');
    const requestedMod = module ? normalizeExtensionModule(module) : null;

    return {
      list: allItems,
      localExtensions,
      revoked,
      byModuleCounts,
      updatesCount: allItems.filter((e) => e.update && !e.blocked).length,
      modulesMeta: CONSOLE_MODULES,
      capabilitiesMeta: EXTENSION_CAPABILITIES,
      requestedModule: requestedMod,
      sourceInfo: {
        ...loaded.config,
        stale: Boolean(loaded.stale),
        refreshing: Boolean(loaded.refreshing),
        origin: loaded.origin,
        resolvedUrl: loaded.resolvedUrl,
        fallbackUsed: Boolean(loaded.fallbackUsed),
        fallbackReason: loaded.fallbackReason || '',
        generatedAt: index.generatedAt || '',
      },
    };
  }

  function resolvePackageDownloadUrl(loaded, entry) {
    if (entry.placeholder && !String(entry.path || '').trim()) {
      throw new Error('该条目为界面测试占位插件，已绑定左侧对应胶囊，无需下载安装包');
    }
    const pkgPath = String(entry.path || '').trim();
    if (!pkgPath) throw new Error('索引条目缺少安装包路径');
    if (loaded.origin === 'local') {
      const abs = path.resolve(resolvedLocalCatalogDir, pkgPath);
      if (!isInsideDir(resolvedLocalCatalogDir, abs)) {
        throw new Error('本地安装包路径越界');
      }
      return { localFile: abs };
    }
    if (isAllowedRemoteUrl(pkgPath)) {
      return { remoteUrl: pkgPath };
    }
    const base = String(loaded.index?.assetsBase || '').trim() || loaded.resolvedUrl;
    const resolved = new URL(pkgPath, base).href;
    if (!isAllowedRemoteUrl(resolved)) {
      throw new Error(`非法的远端安装包地址：${resolved}`);
    }
    return { remoteUrl: resolved };
  }

  async function fetchPackageBytes(loaded, entry) {
    const target = resolvePackageDownloadUrl(loaded, entry);
    let buf;
    if (target.localFile) {
      if (!fs.existsSync(target.localFile)) {
        throw new Error(`找不到本地安装包：${entry.path}`);
      }
      buf = fs.readFileSync(target.localFile);
      if (buf.length > MAX_ZIP_BYTES) throw new Error('安装包体积超过上限');
      progress = { ...(progress || {}), id: entry.id, name: entry.name, stage: 'download', received: buf.length, total: buf.length };
    } else {
      buf = await withRetry(async () => {
        progress = { ...(progress || {}), id: entry.id, name: entry.name, stage: 'download', received: 0, total: 0 };
        const r = await fetcher(target.remoteUrl, { signal: AbortSignal.timeout(120_000), redirect: 'follow' });
        if (!r.ok) throw new Error(`下载安装包失败（HTTP ${r.status}）`);
        progress.total = Number(r.headers?.get?.('content-length')) || 0;
        return readResponseBufferWithLimit(r, (received) => {
          if (progress) progress.received = received;
        });
      }, retryMs);
    }
    const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
    if (!entry.sha256 || actualSha !== String(entry.sha256).toLowerCase()) {
      throw new Error('安装包 SHA-256 校验失败，已丢弃');
    }
    return buf;
  }

  // 已停用的插件不会执行入口，宿主也可能沿用旧显示版本；以本次读取的来源记录校验。
  async function reloadAndVerify(id, expected) {
    await extensionManager.reload({
      changedEntry: id,
      validate(manifests) {
        const rec = manifests.find(item => item.id === id);
        if (!expected && !rec) return;
        if (!expected || !rec || rec.loadFailed || rec.marketSource?.version !== expected.version
          || rec.marketSource?.sha256 !== expected.sha256) {
          throw new Error(rec?.loadError || '候选宿主的插件来源与预期不一致');
        }
      },
    });
    const rec = extensionManager.list().find((item) => item.id === id);
    if (!expected) {
      if (rec) throw new Error('卸载失败版本后仍有注册记录');
      return;
    }
    if (!rec || rec.loadFailed) {
      throw new Error(rec?.lastError || '未找到已加载的扩展');
    }
    if (rec.marketSource?.version !== expected.version || rec.marketSource?.sha256 !== expected.sha256) {
      throw new Error('重新加载后的来源记录与预期版本不一致');
    }
  }

  async function placePackageAtomic(entry, files, sourceMeta) {
    const manifestRaw = files.get('extension.json')?.toString('utf8') || 'null';
    let manifest = null;
    try {
      manifest = JSON.parse(manifestRaw.replace(/^\uFEFF/, ''));
    } catch {
      throw new Error('安装包内的 extension.json 格式无效');
    }
    if (manifest?.id !== entry.id || manifest?.version !== entry.version) {
      throw new Error('安装包内 extension.json 的 id 或 version 与市场索引不匹配');
    }
    if (!validCaps(manifest.capabilities)
      || !sameSet(normalizeCapabilities(manifest.capabilities), entry.capabilities)
      || !sameSet(manifest.requires ?? [], entry.requires)
      || Number(manifest.api ?? 1) !== entry.api
      || (entry.rawModule && normalizeExtensionModule(manifest.module).rawModule !== entry.rawModule)
      || (entry.minPluginVersion && manifest.minPluginVersion !== entry.minPluginVersion)
      || (manifest.minPluginVersion && compareVersions(manifest.minPluginVersion, pluginVersion) > 0)) {
      throw new Error('安装包的权限、依赖、接口或模块声明与索引不一致或不兼容');
    }
    if (!files.has('index.mjs') && !files.has('index.js')) {
      throw new Error('安装包缺少入口文件 index.mjs 或 index.js');
    }

    const rootDir = extDir();
    fs.mkdirSync(rootDir, { recursive: true });
    // 与目标同一文件系统；唯一目录避免下次安装误删上一次恢复失败的备份。
    const work = fs.mkdtempSync(path.join(rootDir, `.${entry.id}.installing-`));
    const stage = path.join(work, 'candidate');
    const old = path.join(work, 'previous');
    const target = dirOf(entry.id);
    let keepBackup = false;
    try {
      fs.mkdirSync(stage);
      const stageRoot = path.resolve(stage);
      for (const [name, data] of files.entries()) {
        const dest = path.resolve(stage, name);
        if (!isInsideDir(stageRoot, dest)) {
          throw new Error(`安装包路径越界：${name}`);
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, data);
      }
      fs.writeFileSync(
        path.join(stage, SOURCE_FILE),
        `${JSON.stringify(sourceMeta, null, 2)}\n`,
        'utf8',
      );
      const previous = readSource(entry.id);
      if ((previous?.version || '') !== entry.installed || (!previous && hasAnyExtensionTarget(entry.id))) {
        throw new Error('本地插件在下载期间发生变化，请刷新商店后重试');
      }
      if (previous) renameWithWinRetry(target, old);
      let swapped = false;
      try {
        renameWithWinRetry(stage, target);
        swapped = true;
        progress.stage = 'start';
        await reloadAndVerify(entry.id, sourceMeta);
      } catch (err) {
        const detail = err?.message || String(err);
        try {
          if (swapped) renameWithWinRetry(target, stage);
          if (previous) renameWithWinRetry(old, target);
        } catch (restoreErr) {
          keepBackup = true;
          throw new Error(`安装失败：${detail}；目录回滚失败：${restoreErr.message}。已保留 ${path.basename(work)}`);
        }
        if (swapped && !err.retainedHost) {
          try {
            await reloadAndVerify(entry.id, previous);
          } catch (reloadErr) {
            throw new Error(`加载失败：${detail}；目录已复原，但重新加载失败：${reloadErr.message}`);
          }
        }
        throw new Error(`安装失败：${detail}；${previous ? '已回滚到旧版' : '已取消安装'}`);
      }
    } finally {
      if (!keepBackup) {
        try {
          fs.rmSync(work, { recursive: true, force: true });
        } catch (cleanupErr) {
          log(`[market] 暂存目录清理失败 ${path.basename(work)}: ${cleanupErr.message}`);
        }
      }
    }
  }

  function runExclusive(fn) {
    if (busyChain) {
      return Promise.resolve({ ok: false, status: 409, error: '当前已有商店安装或卸载任务正在执行，请稍后再试' });
    }
    busyChain = Promise.resolve()
      .then(fn)
      .catch((err) => {
        const msg = String(err?.message || err);
        log(`[market] 插件市场操作异常: ${msg}`);
        return { ok: false, status: 500, error: msg };
      })
      .finally(() => {
        busyChain = null;
        progress = null;
      });
    return busyChain;
  }

  async function installNow(id, { confirmCapabilities = false, approvalId } = {}) {
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      return { ok: false, status: 400, error: '无效的插件 ID' };
    }
    progress = { ...(progress || {}), id, name: id, stage: 'index', received: 0, total: 0 };
    const loaded = await loadIndex({ force: true });
    const index = loaded.index;
    const rawEntry = (Array.isArray(index.modules) ? index.modules : []).find((x) => x && x.id === id);
    if (!rawEntry) {
      return { ok: false, status: 404, error: `市场索引中不存在插件「${id}」` };
    }

    const currentInstalled = extensionManager.list();
    const installedMap = new Map(currentInstalled.map((item) => [item.id, item]));
    const entry = formatEntry(index, rawEntry, installedMap);

    if (entry.foreign) {
      return {
        ok: false,
        status: 409,
        error: `本地已存在手写扩展「${id}」，为防止覆盖自写代码已中止安装；如需改用市场版请先移除原文件。`,
      };
    }
    if (entry.blocked) {
      return { ok: false, status: 400, error: entry.blocked };
    }
    const binding = JSON.stringify([loaded.resolvedUrl, entry.id, entry.version, entry.sha256,
      entry.capabilities, entry.requires, entry.api, entry.rawModule, entry.minPluginVersion]);
    const now = Date.now();
    for (const [key, record] of approvals) if (record.until <= now) approvals.delete(key);
    if (confirmCapabilities) {
      const approval = approvals.get(approvalId);
      approvals.delete(approvalId);
      if (approval?.binding !== binding || approval.config !== loaded.config) {
        return { ok: false, status: 409, error: '安装确认已失效或插件信息已变化，请重新核对后安装' };
      }
    } else if (entry.capabilities.length > 0) {
      if (approvals.size >= 64) approvals.delete(approvals.keys().next().value);
      approvalId = crypto.randomUUID();
      approvals.set(approvalId, { binding, config: loaded.config, until: now + 300_000 });
      return {
        ok: false,
        status: 200,
        needConfirm: true,
        approvalId,
        id: entry.id,
        name: entry.name,
        version: entry.version,
        capabilities: entry.capabilities,
        capabilityDetails: entry.capabilityDetails,
        entry,
        message: `插件「${entry.name}」声明了额外权限，请确认后再安装`,
      };
    }

    return installEntry(loaded, entry);
  }

  // 仅安装已经检查过的条目，批量升级不再重复请求或更换索引。
  async function installEntry(loaded, entry) {
    assertCurrentSource(loaded);
    const zipBuf = await fetchPackageBytes(loaded, entry);
    assertCurrentSource(loaded);
    const files = readZipBuffer(zipBuf);

    progress = { ...(progress || {}), id: entry.id, name: entry.name, stage: 'install', received: zipBuf.length, total: zipBuf.length };
    extensionManager.pauseWatch?.(entry.id);
    try {
      await placePackageAtomic(entry, files, {
        id: entry.id,
        version: entry.version,
        sha256: entry.sha256,
        module: entry.module,
        capabilities: entry.capabilities,
        registryUrl: loaded.resolvedUrl,
        installedAt: new Date().toISOString(),
      });
    } finally {
      extensionManager.resumeWatch?.();
    }

    log(`[market] 已安装市场插件「${entry.name}」v${entry.version}（归属模块：${entry.moduleLabel}）`);
    return {
      ok: true,
      id: entry.id,
      version: entry.version,
      module: entry.module,
      moduleLabel: entry.moduleLabel,
      message: `插件「${entry.name}」v${entry.version} 安装成功（已挂载至「${entry.moduleLabel}」）`,
    };
  }

  const install = (id, opts = {}) => runExclusive(() => installNow(id, opts));

  const updateAll = () => runExclusive(async () => {
    const loaded = await loadIndex({ force: true });
    const index = loaded.index;
    const currentInstalled = extensionManager.list();
    const installedMap = new Map(currentInstalled.map((item) => [item.id, item]));

    const targets = [];
    const skipped = [];
    for (const rawEntry of Array.isArray(index.modules) ? index.modules : []) {
      if (!rawEntry || !ID_RE.test(String(rawEntry.id || ''))) continue;
      const entry = formatEntry(index, rawEntry, installedMap);
      if (!entry.installed || !entry.update) continue;
      if (entry.blocked) {
        skipped.push({ id: entry.id, name: entry.name, message: entry.blocked });
        continue;
      }
      const prevSrc = readSource(entry.id);
      const prevCaps = new Set(normalizeCapabilities(prevSrc?.capabilities));
      const newCaps = entry.capabilities.filter((c) => !prevCaps.has(c));
      if (newCaps.length > 0) {
        skipped.push({
          id: entry.id,
          name: entry.name,
          message: `新版本新增了权限声明 (${newCaps.join(', ')})，请在商店中手动确认更新`,
        });
        continue;
      }
      targets.push(entry);
    }

    const updated = [];
    const failed = [];
    for (let i = 0; i < targets.length; i += 1) {
      const entry = targets[i];
      progress = {
        id: entry.id,
        name: entry.name,
        stage: 'index',
        received: 0,
        total: 0,
        batch: { index: i + 1, total: targets.length },
      };
      try {
        // 远端索引固定，但此前的重载可能改变本机依赖，保留临安装前的依赖复核。
        if (entry.requires.length) {
          const current = new Map(extensionManager.list().map((item) => [item.id, item]));
          const blocked = getBlockedReason(index, entry, current);
          if (blocked) {
            skipped.push({ id: entry.id, name: entry.name, message: blocked });
            continue;
          }
        }
        await installEntry(loaded, entry);
        updated.push({ id: entry.id, name: entry.name, version: entry.version });
      } catch (err) {
        failed.push({ id: entry.id, name: entry.name, message: err?.message || String(err) });
      }
    }

    const parts = [];
    if (updated.length) parts.push(`更新 ${updated.length} 个`);
    if (failed.length) parts.push(`失败 ${failed.length} 个`);
    if (skipped.length) parts.push(`跳过 ${skipped.length} 个`);
    return {
      ok: failed.length === 0,
      updated,
      failed,
      skipped,
      message: parts.length ? parts.join('，') : '没有需要更新的插件',
    };
  });

  const localStagedApprovals = new Map();
  const publisher = createExtensionPublisher({
    extensionManager,
    fetcher,
    log,
  });

  function listExistingExtensionTargets(id) {
    const candidates = [
      dirOf(id),
      path.join(extDir(), `${id}.mjs`),
      path.join(extDir(), `${id}.js`),
    ];
    return candidates.filter((p) => fs.existsSync(p));
  }

  async function reloadAndVerifyLocal(id, shouldExist = true) {
    await extensionManager.reload({
      changedEntry: id,
      validate(manifests) {
        const rec = manifests.find((item) => item.id === id);
        if (!shouldExist) {
          if (rec) throw new Error('回滚移除后扩展仍存在注册记录');
          return;
        }
        if (!rec || rec.loadFailed) {
          throw new Error(rec?.loadError || '本地插件入口在沙箱中加载失败');
        }
      },
    });
    const rec = extensionManager.list().find((item) => item.id === id);
    if (!shouldExist) {
      if (rec) throw new Error('回滚移除后扩展仍存在注册记录');
      return;
    }
    if (!rec || rec.loadFailed) {
      throw new Error(rec?.lastError || '未找到已加载的本地插件');
    }
  }

  async function placeLocalPackageAtomic(normalized) {
    const rootDir = extDir();
    fs.mkdirSync(rootDir, { recursive: true });
    const work = fs.mkdtempSync(path.join(rootDir, `.${normalized.id}.local-installing-`));
    const stage = path.join(work, 'candidate');
    const backupDir = path.join(work, 'previous');
    const target = dirOf(normalized.id);
    const movedBackups = [];
    let keepBackup = false;

    try {
      fs.mkdirSync(stage, { recursive: true });
      fs.mkdirSync(backupDir, { recursive: true });
      const stageRoot = path.resolve(stage);
      for (const [name, data] of normalized.files.entries()) {
        const dest = path.resolve(stage, name);
        if (!isInsideDir(stageRoot, dest)) {
          throw new Error(`本地安装包路径越界：${name}`);
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, data);
      }

      const existingPaths = listExistingExtensionTargets(normalized.id);
      for (const origPath of existingPaths) {
        if (fs.lstatSync(origPath).isSymbolicLink()) {
          throw new Error(`目标扩展包含符号链接，已拒绝覆盖：${path.basename(origPath)}`);
        }
        const bakPath = path.join(backupDir, path.basename(origPath));
        renameWithWinRetry(origPath, bakPath);
        movedBackups.push({ origPath, bakPath });
      }

      let swapped = false;
      try {
        renameWithWinRetry(stage, target);
        swapped = true;
        progress = { ...(progress || {}), id: normalized.id, name: normalized.manifest.name, stage: 'start' };
        await reloadAndVerifyLocal(normalized.id, true);
      } catch (err) {
        const detail = err?.message || String(err);
        try {
          if (swapped && fs.existsSync(target)) renameWithWinRetry(target, stage);
          for (const item of movedBackups.reverse()) {
            renameWithWinRetry(item.bakPath, item.origPath);
          }
        } catch (restoreErr) {
          keepBackup = true;
          throw new Error(`本地安装失败：${detail}；回滚失败：${restoreErr.message}（备份保留在 ${path.basename(work)}）`);
        }
        if (swapped && !err.retainedHost) {
          try {
            await reloadAndVerifyLocal(normalized.id, movedBackups.length > 0);
          } catch (reloadErr) {
            throw new Error(`本地插件加载失败：${detail}；目录已复原但重载异常：${reloadErr.message}`);
          }
        }
        throw new Error(`本地插件安装失败：${detail}；${movedBackups.length > 0 ? '已自动回滚原版本' : '已取消安装'}`);
      }
    } finally {
      if (!keepBackup) {
        try {
          fs.rmSync(work, { recursive: true, force: true });
        } catch (cleanupErr) {
          log(`[market] 本地安装暂存清理失败 ${path.basename(work)}: ${cleanupErr.message}`);
        }
      }
    }
  }

  const installLocal = (input = {}, {
    confirmCapabilities = false,
    approvalId = '',
    overwrite = false,
  } = {}) => runExclusive(async () => {
    const now = Date.now();
    for (const [k, rec] of localStagedApprovals.entries()) {
      if (rec.until <= now) localStagedApprovals.delete(k);
    }

    let normalized = null;
    let staged = approvalId ? localStagedApprovals.get(approvalId) : null;
    let remoteSource = null;
    if (staged) {
      normalized = staged.normalized;
      remoteSource = staged.remoteSource || null;
    } else {
      try {
        let effectiveInput = { ...input };
        const remoteSpec = String(input?.remoteUrl || (isRemoteExtensionSpec(input?.localPath) ? input.localPath : '')).trim();
        if (remoteSpec) {
          const pubCfg = publisher.getPublishConfig();
          const fetched = await resolveRemoteExtensionInput(remoteSpec, {
            fetcher,
            defaultRepo: pubCfg?.repo,
            overrideId: input?.overrideId || '',
            overrideName: input?.overrideName || '',
          });
          remoteSource = fetched.remoteSource || { kind: 'remote', spec: remoteSpec };
          effectiveInput = { ...effectiveInput, ...fetched, localPath: '' };
        }
        normalized = normalizeLocalExtensionInput({ ...effectiveInput, pluginVersion });
      } catch (err) {
        return { ok: false, status: 400, error: err?.message || String(err) };
      }
    }

    progress = {
      id: normalized.id,
      name: normalized.manifest.name,
      stage: 'install',
      received: normalized.sizeBytes,
      total: normalized.sizeBytes,
    };

    const currentInstalled = extensionManager.list();
    const installedMap = new Map(currentInstalled.map((item) => [item.id, item]));
    const missingDeps = (Array.isArray(normalized.manifest.requires) ? normalized.manifest.requires : [])
      .filter((dep) => !installedMap.has(dep));
    if (missingDeps.length > 0) {
      return { ok: false, status: 400, error: `需先安装依赖扩展：${missingDeps.join('、')}` };
    }

    const existsAlready = hasAnyExtensionTarget(normalized.id);
    const existingMarketSrc = readSource(normalized.id);
    if (existsAlready && !overwrite) {
      const nextApprovalId = approvalId && staged ? approvalId : crypto.randomUUID();
      if (localStagedApprovals.size >= 16 && !localStagedApprovals.has(nextApprovalId)) {
        localStagedApprovals.delete(localStagedApprovals.keys().next().value);
      }
      localStagedApprovals.set(nextApprovalId, { normalized, remoteSource, until: now + 300_000 });
      return {
        ok: false,
        status: 200,
        needOverwrite: true,
        approvalId: nextApprovalId,
        id: normalized.id,
        name: normalized.manifest.name,
        version: normalized.manifest.version,
        existingSource: existingMarketSrc ? 'market' : 'local',
        capabilities: normalized.capabilities,
        capabilityDetails: normalized.capabilityDetails,
        message: existingMarketSrc
          ? `本地已安装同名商店插件「${normalized.id}」v${existingMarketSrc.version || ''}，确认用本地包覆盖并转为本地扩展吗？`
          : `本地已存在扩展「${normalized.id}」，确认覆盖更新并保留现有插件配置吗？`,
      };
    }

    if (normalized.capabilities.length > 0 && !confirmCapabilities) {
      const nextApprovalId = approvalId && staged ? approvalId : crypto.randomUUID();
      if (localStagedApprovals.size >= 16 && !localStagedApprovals.has(nextApprovalId)) {
        localStagedApprovals.delete(localStagedApprovals.keys().next().value);
      }
      localStagedApprovals.set(nextApprovalId, {
        normalized,
        remoteSource,
        overwriteApproved: Boolean(overwrite || !existsAlready),
        until: now + 300_000,
      });
      return {
        ok: false,
        status: 200,
        needConfirm: true,
        approvalId: nextApprovalId,
        id: normalized.id,
        name: normalized.manifest.name,
        version: normalized.manifest.version,
        capabilities: normalized.capabilities,
        capabilityDetails: normalized.capabilityDetails,
        undeclaredCapabilities: normalized.undeclaredCapabilities,
        overwrite: Boolean(overwrite),
        message: `本地插件「${normalized.manifest.name}」使用或声明了敏感运行权限，请确认信任后再安装`,
      };
    }

    if (confirmCapabilities && approvalId) {
      if (!staged) {
        return { ok: false, status: 409, error: '本地安装授权已过期，请重新选择安装包后再试' };
      }
      localStagedApprovals.delete(approvalId);
    } else if (approvalId) {
      localStagedApprovals.delete(approvalId);
    }

    extensionManager.pauseWatch?.(normalized.id);
    try {
      await placeLocalPackageAtomic(normalized);
    } finally {
      extensionManager.resumeWatch?.();
    }

    log(`[market] 已从本地安装扩展「${normalized.manifest.name}」(${normalized.id}@v${normalized.manifest.version}，归属模块：${normalized.moduleLabel})`);
    return {
      ok: true,
      id: normalized.id,
      name: normalized.manifest.name,
      version: normalized.manifest.version,
      module: normalized.module,
      moduleLabel: normalized.moduleLabel,
      autoWrapped: normalized.autoWrapped,
      ...(remoteSource ? { remoteSource } : {}),
      message: `本地插件「${normalized.manifest.name}」v${normalized.manifest.version} 安装成功（已挂载至「${normalized.moduleLabel}」）`,
    };
  });

  const remove = (id, { purge = false, allowLocal = false } = {}) => runExclusive(async () => {
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      return { ok: false, status: 400, error: '无效的插件 ID' };
    }
    const src = readSource(id);
    if (!src && !allowLocal) {
      return { ok: false, status: 400, error: `「${id}」不是通过插件商店安装的扩展，不可在此卸载` };
    }
    const targets = src ? [dirOf(id)] : listExistingExtensionTargets(id);
    if (!targets.length || !fs.existsSync(targets[0])) {
      return { ok: false, status: 404, error: `未找到待卸载的扩展「${id}」` };
    }
    const trashRoot = path.join(extDir(), '.trash');
    fs.mkdirSync(trashRoot, { recursive: true });

    if (fs.lstatSync(trashRoot).isSymbolicLink()) {
      throw new Error('回收站目录异常（含符号链接），已拒绝卸载');
    }
    for (const t of targets) {
      const st = fs.lstatSync(t);
      if (st.isSymbolicLink() || (src && !st.isDirectory())) {
        throw new Error('插件目录或文件异常（含符号链接），已拒绝卸载');
      }
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const archiveBase = `${id}-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
    const archiveRelList = [];

    extensionManager.pauseWatch?.(id);
    try {
      for (const t of targets) {
        const extSuffix = fs.lstatSync(t).isFile() ? path.extname(t) : '';
        const archiveName = `${archiveBase}${extSuffix}`;
        const archiveAbs = path.join(trashRoot, archiveName);
        renameWithWinRetry(t, archiveAbs);
        archiveRelList.push(`extensions/.trash/${archiveName}`);
      }
      if (purge) {
        extensionManager.purgeState?.(id);
      }
    } finally {
      extensionManager.resumeWatch?.();
    }

    await extensionManager.reload({ changedEntry: id, warm: false });
    const archiveRel = archiveRelList[0] || `extensions/.trash/${archiveBase}`;
    log(`[market] 已卸载${src ? '市场' : '本地'}插件「${id}」，源码已归档至 ${archiveRel}${purge ? '（已清理设置）' : ''}`);
    return {
      ok: true,
      id,
      archive: archiveRel,
      purged: Boolean(purge),
      message: `已卸载「${id}」，源码已归档至 ${archiveRel}${purge ? '（相关配置已清除）' : '（配置与启用状态已保留）'}`,
    };
  });

  return {
    getProgress: () => progress,
    getMarketConfig,
    updateMarketConfig,
    list,
    install,
    installLocal,
    updateAll,
    remove,
    getPublishConfig: publisher.getPublishConfig,
    updatePublishConfig: publisher.updatePublishConfig,
    verifyGithubAuth: publisher.verifyGithubAuth,
    inspectForPublish: publisher.inspectForPublish,
    exportZipPackage: publisher.exportZipPackage,
    publishToGithub: publisher.publishToGithub,
  };
}
