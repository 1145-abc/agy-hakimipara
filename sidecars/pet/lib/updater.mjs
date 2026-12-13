// Upstream release checker connected directly to KCFindstr/hagemi-pet-agy (the original Hagemi
// floating desktop pet repository). Because AGY Hakimipara deeply integrates three-way Cat Memory
// sync (desktop:pet <-> Owner QQ <-> Owner WeChat) and custom role-card persona hooks inside
// sidecars/pet/, direct Git fast-forward overwrite onto the host plugin checkout is intentionally
// disabled (`canInstall: false, reason: 'integrated_interop'`) while live upstream release checks
// and 1-click navigation to KCFindstr/hagemi-pet-agy & its Releases page work out of the box.
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const UPSTREAM_REPO_SLUG = 'KCFindstr/hagemi-pet-agy';
export const UPSTREAM_REPO_URL = `https://github.com/${UPSTREAM_REPO_SLUG}`;
export const UPSTREAM_RELEASES_URL = `${UPSTREAM_REPO_URL}/releases`;
export const UPDATE_REPO = `${UPSTREAM_REPO_URL}.git`;
export const HAGEMI_BASELINE_VERSION = '0.2.5';

const API = `https://api.github.com/repos/${UPSTREAM_REPO_SLUG}`;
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

export class Updater {
  constructor({
    root,
    installedRoot = '',
    baselineVersion = HAGEMI_BASELINE_VERSION,
    git = runGit,
    fetchFn = fetch,
    autoInstall = () => false,
    onChange = () => {},
    onInstalled = () => {},
    log = () => {},
    platform = process.platform,
  } = {}) {
    this.root = root ? resolve(root) : process.cwd();
    this.platform = platform;
    this.baselineVersion = normalizeVersionTag(baselineVersion) || HAGEMI_BASELINE_VERSION;
    this.isInstalled = installedRoot ? samePath(this.root, installedRoot, platform) : false;
    this.git = args => git(this.root, args);
    this.fetch = fetchFn;
    this.onChange = onChange;
    this.onInstalled = onInstalled;
    this.autoInstall = autoInstall;
    this.log = log;
    this.state = {
      phase: 'idle',
      repoSlug: UPSTREAM_REPO_SLUG,
      repoUrl: UPSTREAM_REPO_URL,
      releaseUrl: UPSTREAM_RELEASES_URL,
      currentVersion: this.baselineVersion,
      hostVersion: '',
      currentSha: '',
      latestSha: '',
      latestVersion: '',
      publishedAt: '',
      canInstall: false,
      reason: 'integrated_interop',
    };
    this.pending = null;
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
    return {
      repoSlug: UPSTREAM_REPO_SLUG,
      repoUrl: UPSTREAM_REPO_URL,
      releaseUrl: this.state.releaseUrl || UPSTREAM_RELEASES_URL,
      currentVersion: this.baselineVersion,
      hostVersion,
      currentSha: '',
      canInstall: false,
      reason: 'integrated_interop',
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
    if (this.pending) run = this.pending;
    else if (['current', 'available'].includes(this.state.phase) && this.checkedAt && Date.now() - this.checkedAt < 60000) {
      run = Promise.resolve(this.state);
    } else {
      run = this.pending = this.checkNow().finally(() => { this.pending = null; });
    }
    void auto;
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
          latestVersion: this.baselineVersion,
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
        canInstall: false,
      });
    }
  }

  // Protected no-op: never overwrites AGY Hakimipara's three-way Cat Memory interop files.
  install() {
    return Promise.resolve(this.state);
  }
}
