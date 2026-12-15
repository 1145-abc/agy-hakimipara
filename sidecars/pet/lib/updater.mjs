// Smart 3-way Upstream Updater connected to KCFindstr/hagemi-pet-agy.
// Pulls newer upstream Hagemi releases (e.g. v0.2.6+), weaves in AGY Hakimipara's three-way
// Cat Memory sync (desktop:pet <-> Owner QQ <-> Owner WeChat), master switch dormancy, Liquid
// Glass adaptive theme, and single-canvas CPU-Skia compositing anti-artifact patch in an
// isolated temporary sandbox, verifies full ESM linkage + renderer bundle compilation, backs up
// previous files, and atomically commits + hot-restarts the pet sidecar.
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { PROTECTED_LOCAL_FILES, verifySandboxIntegrity, weaveHakimiInterop } from './interop-weaver.mjs';

const exec = promisify(execFile);
export const UPSTREAM_REPO_SLUG = 'KCFindstr/hagemi-pet-agy';
export const UPSTREAM_REPO_URL = `https://github.com/${UPSTREAM_REPO_SLUG}`;
export const UPSTREAM_RELEASES_URL = `${UPSTREAM_REPO_URL}/releases`;
export const UPDATE_REPO = `${UPSTREAM_REPO_URL}.git`;
export const HAGEMI_BASELINE_VERSION = '0.2.5';

const API = `https://api.github.com/repos/${UPSTREAM_REPO_SLUG}`;
const RAW_BASE = `https://raw.githubusercontent.com/${UPSTREAM_REPO_SLUG}`;
const JSDELIVR_BASE = `https://cdn.jsdelivr.net/gh/${UPSTREAM_REPO_SLUG}`;
const SHA = /^[a-f0-9]{40}$/;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
export const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;

const real = path => { try { return realpathSync.native(resolve(path)); } catch { return resolve(path); } };
export const samePath = (a, b, platform = process.platform) => {
  const left = real(a), right = real(b);
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
};

export function normalizeVersionTag(rawTag = '') {
  return String(rawTag || '').trim().replace(/^v(?=\d)/i, '');
}

export function compareHagemiSemver(a = '', b = '') {
  const cleanA = normalizeVersionTag(a).split('-')[0];
  const cleanB = normalizeVersionTag(b).split('-')[0];
  const pa = cleanA.split('.').map(n => Number.parseInt(n, 10) || 0);
  const pb = cleanB.split('.').map(n => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export async function runGit(root, args) {
  const { stdout } = await exec('git', ['-C', root, ...args], {
    windowsHide: true, timeout: 120000, maxBuffer: 1 << 20,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no' },
  });
  return stdout.trim();
}

export function readInstalledUpstreamBaseline({ root = '', dataDir = '', fallback = HAGEMI_BASELINE_VERSION } = {}) {
  const candidates = [
    dataDir ? join(resolve(dataDir), 'upstream-baseline.json') : '',
    root ? join(resolve(root), 'sidecars', 'pet', '.upstream-version.json') : '',
  ].filter(Boolean);
  let best = normalizeVersionTag(fallback) || HAGEMI_BASELINE_VERSION;
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue;
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      const ver = normalizeVersionTag(parsed?.version || '');
      if (ver && compareHagemiSemver(ver, best) > 0) best = ver;
    } catch {}
  }
  return best;
}

export class Updater {
  constructor({
    root,
    installedRoot = '',
    dataDir = '',
    baselineVersion = '',
    git = runGit,
    fetchFn = fetch,
    autoInstall = () => false,
    onChange = () => {},
    onInstalled = () => {},
    log = () => {},
    platform = process.platform,
  } = {}) {
    this.root = root ? resolve(root) : process.cwd();
    this.dataDir = dataDir ? resolve(dataDir) : '';
    this.platform = platform;
    const resolvedBase = baselineVersion
      ? normalizeVersionTag(baselineVersion)
      : readInstalledUpstreamBaseline({ root: this.root, dataDir: this.dataDir, fallback: HAGEMI_BASELINE_VERSION });
    this.baselineVersion = resolvedBase || HAGEMI_BASELINE_VERSION;
    this.isInstalled = installedRoot ? samePath(this.root, installedRoot, platform) : true;
    this.git = args => git(this.root, args);
    this.fetch = fetchFn;
    this.onChange = onChange;
    this.onInstalled = onInstalled;
    this.autoInstall = autoInstall;
    this.log = log;
    this.canSmartMerge = existsSync(join(this.root, 'sidecars', 'pet', 'main.mjs'));
    this.state = {
      phase: 'idle',
      repoSlug: UPSTREAM_REPO_SLUG,
      repoUrl: UPSTREAM_REPO_URL,
      releaseUrl: UPSTREAM_RELEASES_URL,
      currentVersion: this.baselineVersion,
      hostVersion: '',
      currentSha: '',
      latestSha: '',
      latestTagName: '',
      latestVersion: '',
      publishedAt: '',
      canInstall: this.canSmartMerge,
      reason: 'smart_merge',
    };
    this.pending = null;
    this.installing = null;
    this.checkedAt = 0;
  }

  publish(change) {
    this.state = { ...this.state, ...change };
    this.onChange(this.state);
    return this.state;
  }

  async local() {
    let hostVersion = '';
    try {
      hostVersion = JSON.parse(await readFile(resolve(this.root, 'plugin.json'), 'utf8')).version || '';
    } catch {}
    const currentVersion = readInstalledUpstreamBaseline({
      root: this.root,
      dataDir: this.dataDir,
      fallback: this.baselineVersion,
    });
    this.baselineVersion = currentVersion;
    this.canSmartMerge = existsSync(join(this.root, 'sidecars', 'pet', 'main.mjs'));
    return {
      repoSlug: UPSTREAM_REPO_SLUG,
      repoUrl: UPSTREAM_REPO_URL,
      releaseUrl: this.state.releaseUrl || UPSTREAM_RELEASES_URL,
      currentVersion,
      hostVersion,
      currentSha: this.state.currentSha || '',
      canInstall: this.canSmartMerge,
      reason: 'smart_merge',
    };
  }

  async json(url) {
    const response = await this.fetch(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Hagemi-Pet-Updater' },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      throw new Error(
        response.status === 403 || response.status === 429
          ? 'rate_limited'
          : response.status === 404
            ? 'not_found'
            : 'network',
      );
    }
    return response.json();
  }

  async text(url) {
    const response = await this.fetch(url, {
      headers: { 'User-Agent': 'Hagemi-Pet-Updater' },
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      throw new Error(response.status === 403 || response.status === 429 ? 'rate_limited' : 'network');
    }
    return response.text();
  }

  async fetchUpstreamFile(targetTag, item) {
    const encodedPath = item.path.split('/').map(encodeURIComponent).join('/');
    const encodedTag = encodeURIComponent(targetTag);
    const sources = [
      () => this.text(`${RAW_BASE}/${encodedTag}/${encodedPath}`),
      () => this.text(`${RAW_BASE}/${encodedTag}/${encodedPath}`),
      () => this.text(`${JSDELIVR_BASE}@${encodedTag}/${encodedPath}`),
      ...(SHA.test(item.sha || '')
        ? [async () => {
          const blob = await this.json(`${API}/git/blobs/${item.sha}`);
          if (!blob || typeof blob.content !== 'string') throw new Error('network');
          return Buffer.from(blob.content.replace(/\s+/g, ''), blob.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
        }]
        : []),
    ];
    let lastError = null;
    for (let i = 0; i < sources.length; i += 1) {
      try {
        return await sources[i]();
      } catch (err) {
        lastError = err;
        if (err?.message === 'rate_limited') throw err;
        if (i < sources.length - 1) {
          await new Promise(r => setTimeout(r, 250 * (i + 1)));
        }
      }
    }
    throw lastError || new Error('network');
  }

  // Checks KCFindstr/hagemi-pet-agy's latest published GitHub Release, falling back to latest tag if no formal Release exists.
  async latestRelease() {
    let release = null;
    try {
      release = await this.json(`${API}/releases/latest`);
    } catch (error) {
      if (error.message !== 'not_found') throw error;
    }
    if (release && typeof release.tag_name === 'string' && TAG.test(release.tag_name)) {
      let sha = '';
      try {
        const commit = await this.json(`${API}/commits/${encodeURIComponent(release.tag_name)}`);
        if (SHA.test(commit?.sha)) sha = commit.sha;
      } catch {}
      const htmlUrl = typeof release.html_url === 'string' && release.html_url.startsWith(UPSTREAM_REPO_URL)
        ? release.html_url
        : `${UPSTREAM_RELEASES_URL}/tag/${encodeURIComponent(release.tag_name)}`;
      return {
        sha,
        tagName: release.tag_name,
        version: normalizeVersionTag(release.tag_name),
        releaseUrl: htmlUrl,
        publishedAt: typeof release.published_at === 'string' ? release.published_at : '',
      };
    }

    // Fallback to tags endpoint when upstream repository tags versions without publishing GitHub Releases.
    let tags = null;
    try {
      tags = await this.json(`${API}/tags?per_page=1`);
    } catch (error) {
      if (error.message === 'not_found') return null;
      throw error;
    }
    const topTag = Array.isArray(tags) ? tags[0] : null;
    if (!topTag || typeof topTag.name !== 'string' || !TAG.test(topTag.name)) return null;
    const sha = SHA.test(topTag?.commit?.sha) ? topTag.commit.sha : '';
    return {
      sha,
      tagName: topTag.name,
      version: normalizeVersionTag(topTag.name),
      releaseUrl: `${UPSTREAM_RELEASES_URL}/tag/${encodeURIComponent(topTag.name)}`,
      publishedAt: '',
    };
  }

  check({ auto = false } = {}) {
    let run;
    if (this.installing) return this.installing;
    if (this.pending) run = this.pending;
    else if (['current', 'available'].includes(this.state.phase) && this.checkedAt && Date.now() - this.checkedAt < 60000) {
      run = Promise.resolve(this.state);
    } else {
      run = this.pending = this.checkNow().finally(() => { this.pending = null; });
    }
    if (auto) {
      return run.then(state => {
        if (state.phase === 'available' && state.canInstall && this.autoInstall()) {
          return this.install();
        }
        return state;
      });
    }
    return run;
  }

  async checkNow() {
    this.publish({ phase: 'checking' });
    try {
      const local = await this.local();
      const latest = await this.latestRelease();
      this.checkedAt = Date.now();
      if (!latest) {
        return this.publish({
          ...local,
          phase: 'current',
          latestSha: '',
          latestTagName: '',
          latestVersion: local.currentVersion,
          releaseUrl: UPSTREAM_REPO_URL,
          publishedAt: '',
        });
      }
      const isNewer = latest.version
        ? compareHagemiSemver(latest.version, local.currentVersion) > 0
        : false;
      return this.publish({
        ...local,
        phase: isNewer ? 'available' : 'current',
        latestSha: latest.sha,
        latestTagName: latest.tagName,
        latestVersion: latest.version || latest.tagName,
        releaseUrl: latest.releaseUrl || UPSTREAM_RELEASES_URL,
        publishedAt: latest.publishedAt || '',
      });
    } catch (error) {
      this.log(`upstream update check (${UPSTREAM_REPO_SLUG}): ${error.message}`);
      return this.publish({
        phase: 'error',
        repoSlug: UPSTREAM_REPO_SLUG,
        repoUrl: UPSTREAM_REPO_URL,
        releaseUrl: UPSTREAM_RELEASES_URL,
        reason: error.message === 'rate_limited' ? 'rate_limited' : 'network',
        canInstall: this.canSmartMerge,
      });
    }
  }

  // One-click smart 3-way merge installer: pulls upstream source files for sidecars/pet & desktop
  // (excluding bundled .webp binaries), weaves Hakimi three-way Cat Memory interop & Liquid Glass
  // anti-artifact patches in a temporary sandbox, validates syntax + ESM exports + renderer bundle,
  // backs up previous files, and atomically commits + triggers sidecar hot-restart.
  install() {
    if (this.installing) return this.installing;
    this.installing = this.installNow().finally(() => { this.installing = null; });
    return this.installing;
  }

  async installNow() {
    if (!['available'].includes(this.state.phase) || !this.state.latestVersion) {
      await this.checkNow();
    }
    if (this.state.phase !== 'available') return this.state;
    if (!existsSync(join(this.root, 'sidecars', 'pet', 'main.mjs'))) {
      return this.publish({ canInstall: false, reason: 'checkout' });
    }

    const targetTag = this.state.latestTagName || `v${normalizeVersionTag(this.state.latestVersion)}`;
    const targetVersion = normalizeVersionTag(this.state.latestVersion) || normalizeVersionTag(targetTag);
    if (!TAG.test(targetTag)) {
      return this.publish({ phase: 'error', reason: 'install_failed' });
    }

    this.publish({ phase: 'installing', reason: 'smart_merge' });
    const sandbox = mkdtempSync(join(tmpdir(), 'hagemi-smart-update-'));
    try {
      // 1) Fetch upstream file tree for the target tag
      const treeData = await this.json(`${API}/git/trees/${encodeURIComponent(targetTag)}?recursive=1`);
      const treeList = Array.isArray(treeData?.tree) ? treeData.tree : [];
      const syncItems = treeList.filter(item => {
        if (!item || item.type !== 'blob' || typeof item.path !== 'string') return false;
        const p = item.path;
        if (p.includes('..') || p.startsWith('/')) return false;
        if (!p.startsWith('sidecars/pet/') && !p.startsWith('desktop/')) return false;
        if (p.endsWith('.webp')) return false; // Keep main plugin package 0-art slim
        if (!/\.(?:mjs|js|cjs|json)$/i.test(p)) return false;
        if (PROTECTED_LOCAL_FILES.has(p)) return false;
        return true;
      });
      if (!syncItems.length) throw new Error('empty_upstream_tree');

      // 2) Download upstream source blobs with moderate concurrency + automatic retry / jsDelivr / API blob fallback
      const rawFiles = new Map();
      const CONCURRENCY = 3;
      for (let i = 0; i < syncItems.length; i += CONCURRENCY) {
        const batch = syncItems.slice(i, i + CONCURRENCY);
        await Promise.all(batch.map(async item => {
          const content = await this.fetchUpstreamFile(targetTag, item);
          rawFiles.set(item.path, content);
        }));
      }

      // 3) Stage into isolated temporary sandbox & weave Hakimi interop + Liquid Glass patches
      cpSync(join(this.root, 'sidecars', 'pet'), join(sandbox, 'sidecars', 'pet'), { recursive: true });
      if (existsSync(join(this.root, 'desktop'))) {
        cpSync(join(this.root, 'desktop'), join(sandbox, 'desktop'), { recursive: true });
      }
      const localStylesPath = join(this.root, 'sidecars', 'pet', 'renderer', 'styles.js');
      const localStylesSrc = existsSync(localStylesPath) ? readFileSync(localStylesPath, 'utf8') : '';
      const wovenFiles = weaveHakimiInterop(rawFiles, { localStylesSrc });

      for (const [relPath, content] of wovenFiles.entries()) {
        const sandboxFile = join(sandbox, ...relPath.split('/'));
        mkdirSync(dirname(sandboxFile), { recursive: true });
        writeFileSync(sandboxFile, content, 'utf8');
      }

      // 4) Run strict sandbox syntax, ESM linkage, interop contract & renderer bundle verification
      await verifySandboxIntegrity(sandbox);

      // 5) Back up overwritten files into <dataDir>/upstream-backups/ before atomic write
      const backupBase = this.dataDir
        ? join(this.dataDir, 'upstream-backups', `v${this.baselineVersion}-to-v${targetVersion}-${Date.now()}`)
        : '';
      if (backupBase) {
        try {
          for (const relPath of wovenFiles.keys()) {
            const orig = join(this.root, ...relPath.split('/'));
            if (!existsSync(orig)) continue;
            const bDst = join(backupBase, ...relPath.split('/'));
            mkdirSync(dirname(bDst), { recursive: true });
            cpSync(orig, bDst);
          }
        } catch (backupErr) {
          this.log(`backup warning: ${backupErr.message}`);
        }
      }

      // 6) Atomically write verified merged files into live plugin directory
      for (const [relPath, content] of wovenFiles.entries()) {
        const dst = join(this.root, ...relPath.split('/'));
        mkdirSync(dirname(dst), { recursive: true });
        const tmpFile = `${dst}.${process.pid}.tmp`;
        writeFileSync(tmpFile, content, 'utf8');
        renameSync(tmpFile, dst);
      }

      // 7) Persist updated upstream baseline version
      const stamp = JSON.stringify({
        version: targetVersion,
        tagName: targetTag,
        sha: this.state.latestSha || '',
        repoSlug: UPSTREAM_REPO_SLUG,
        updatedAt: Date.now(),
      }, null, 2);
      const stampTargets = [
        join(this.root, 'sidecars', 'pet', '.upstream-version.json'),
        this.dataDir ? join(this.dataDir, 'upstream-baseline.json') : '',
      ].filter(Boolean);
      for (const stampFile of stampTargets) {
        try {
          mkdirSync(dirname(stampFile), { recursive: true });
          writeFileSync(stampFile, stamp, 'utf8');
        } catch {}
      }

      this.baselineVersion = targetVersion;
      const done = this.publish({
        phase: 'installed',
        currentVersion: targetVersion,
        currentSha: this.state.latestSha || this.state.currentSha || '',
        reason: 'smart_merge',
        canInstall: true,
      });
      this.onInstalled(done);
      return done;
    } catch (error) {
      const code = String(error?.message || '');
      const causeCode = String(error?.cause?.code || error?.cause?.message || '');
      const detail = causeCode ? `${code} (${causeCode})` : code;
      this.log(`upstream smart update failed: ${detail}`);
      const isNetworkErr = code === 'network'
        || error?.name === 'TimeoutError'
        || error?.name === 'AbortError'
        || /fetch failed|timeout|aborted|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|TLS|UND_ERR/i.test(`${code} ${causeCode}`);
      const reason = code === 'rate_limited'
        ? 'rate_limited'
        : isNetworkErr
          ? 'network'
          : /missing|SyntaxError|ERR_MODULE|import|bundle/i.test(code)
            ? 'merge_conflict'
            : 'install_failed';
      return this.publish({
        phase: reason === 'merge_conflict' ? 'available' : 'error',
        reason,
        canInstall: reason !== 'merge_conflict',
      });
    } finally {
      try { rmSync(sandbox, { recursive: true, force: true }); } catch {}
    }
  }
}
