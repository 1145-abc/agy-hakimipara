// Source-only updates from the public upstream's GitHub Releases. Git does the final fast-forward,
// so local work and divergent history are never replaced. A background check installs a new
// release by itself when that is turned on (the default), so nobody is left on an old version.
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const REPO_SLUG = 'LeisureLake/agy-hakimipara';
export const UPDATE_REPO = `https://github.com/${REPO_SLUG}.git`;
const API = `https://api.github.com/repos/${REPO_SLUG}`;
const SHA = /^[a-f0-9]{40}$/;
// Release tags go into an API path, so only ordinary tag characters are accepted.
const TAG = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
export const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
// Git reports a folder by its real path, so a path through a symlink (macOS's /var is one) must be
// compared the same way or the plugin would not recognise its own checkout.
const real = path => { try { return realpathSync.native(resolve(path)); } catch { return resolve(path); } };
// Windows paths ignore case, and the same folder can arrive as C:\ from one place and c:\ from another.
export const samePath = (a, b, platform = process.platform) => {
  const left = real(a), right = real(b);
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
};

export async function runGit(root, args) {
  const { stdout } = await exec('git', ['-C', root, ...args], {
    windowsHide: true, timeout: 120000, maxBuffer: 1 << 20,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no' },
  });
  return stdout.trim();
}

export class Updater {
  constructor({ root, installedRoot, git = runGit, fetchFn = fetch, autoInstall = () => false, onChange = () => {}, onInstalled = () => {}, log = () => {}, platform = process.platform }) {
    this.root = resolve(root);
    this.platform = platform;
    this.isInstalled = samePath(this.root, installedRoot, platform);
    this.git = args => git(this.root, args);
    this.fetch = fetchFn;
    this.onChange = onChange;
    this.onInstalled = onInstalled;
    this.autoInstall = autoInstall;
    this.log = log;
    this.state = { phase: 'idle', currentVersion: '', currentSha: '', latestSha: '', latestVersion: '', canInstall: false, reason: '' };
    this.pending = null;
    this.checkedAt = 0;
  }

  publish(change) {
    this.state = { ...this.state, ...change };
    this.onChange(this.state);
    return this.state;
  }

  async local() {
    try { this.state.currentVersion = JSON.parse(await readFile(resolve(this.root, 'plugin.json'), 'utf8')).version || ''; } catch {}
    try {
      // A copied plugin must not accidentally find a parent checkout and update that instead.
      const top = await this.git(['rev-parse', '--show-toplevel']);
      if (!samePath(top, this.root, this.platform)) throw new Error('not the plugin checkout');
      const sha = await this.git(['rev-parse', 'HEAD']);
      if (!SHA.test(sha)) throw new Error('invalid local commit');
      const dirty = !!await this.git(['status', '--porcelain', '--untracked-files=all']);
      return { currentSha: sha, canInstall: this.isInstalled && !dirty, reason: !this.isInstalled ? 'checkout' : dirty ? 'local_changes' : '' };
    } catch {
      return { currentSha: '', canInstall: false, reason: this.isInstalled ? 'no_git' : 'checkout' };
    }
  }

  async json(url) {
    const response = await this.fetch(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Hagemi-Pet-Updater' },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(response.status === 403 || response.status === 429 ? 'rate_limited' : response.status === 404 ? 'not_found' : 'network');
    return response.json();
  }

  // The newest published release (drafts and pre-releases never count), or null before the first.
  async latestRelease() {
    let release;
    try { release = await this.json(`${API}/releases/latest`); } catch (error) {
      if (error.message === 'not_found') return null;
      throw error;
    }
    if (typeof release?.tag_name !== 'string' || !TAG.test(release.tag_name)) throw new Error('network');
    const commit = await this.json(`${API}/commits/${encodeURIComponent(release.tag_name)}`);
    if (!SHA.test(commit?.sha)) throw new Error('network');
    return { sha: commit.sha, version: release.tag_name.replace(/^v(?=\d)/i, '') };
  }

  // auto: a background check, which installs a release by itself when autoInstall() allows it.
  check({ auto = false } = {}) {
    let run;
    if (this.pending) run = this.pending;
    else if (this.state.phase === 'installed') return Promise.resolve(this.state);
    // Coalesce clicks across app windows and avoid spending GitHub's anonymous rate limit.
    else if (['current', 'available'].includes(this.state.phase) && this.state.canInstall && this.checkedAt && Date.now() - this.checkedAt < 60000) run = Promise.resolve(this.state);
    else run = this.pending = this.checkNow().finally(() => { this.pending = null; });
    if (!auto) return run;
    return run.then(state => (state.phase === 'available' && state.canInstall && this.autoInstall() ? this.install() : state));
  }

  async checkNow() {
    this.publish({ phase: 'checking' });
    try {
      const local = await this.local();
      const latest = await this.latestRelease();
      if (!latest) {
        // Nothing released yet, so there is nothing newer to offer.
        this.checkedAt = Date.now();
        return this.publish({ ...local, phase: 'current', latestSha: '', latestVersion: '' });
      }
      let phase = local.currentSha ? 'available' : 'manual';
      if (local.currentSha === latest.sha) phase = 'current';
      else if (local.currentSha) {
        // A different hash could also be a newer commit than the release, or a separate branch.
        let comparison;
        try { comparison = await this.json(`${API}/compare/${local.currentSha}...${latest.sha}`); } catch (error) {
          // GitHub has never seen this commit: it was made here, so the copy has its own history.
          if (error.message !== 'not_found') throw error;
          comparison = { status: 'diverged' };
        }
        if (comparison.status === 'behind' || comparison.status === 'identical') phase = 'current';
        else if (comparison.status === 'diverged') { local.canInstall = false; local.reason = 'diverged'; }
        else if (comparison.status !== 'ahead') throw new Error('network');
      }
      this.checkedAt = Date.now();
      return this.publish({ ...local, phase, latestSha: latest.sha, latestVersion: latest.version });
    } catch (error) {
      this.log(`update check: ${error.message}`);
      return this.publish({ phase: 'error', reason: error.message === 'rate_limited' ? 'rate_limited' : 'network', canInstall: false });
    }
  }

  install() {
    if (this.pending) return this.pending;
    if (this.state.phase !== 'available' || !this.state.canInstall || !SHA.test(this.state.latestSha)) return Promise.resolve(this.state);
    this.pending = this.installNow().finally(() => { this.pending = null; });
    return this.pending;
  }

  // `agy plugin install` makes a one-commit shallow clone. Ancestry usually still resolves after the
  // fetch, so the full history (all the art it ever had) is only fetched when it does not.
  async isAncestor(target) {
    try { await this.git(['merge-base', '--is-ancestor', 'HEAD', target]); return true; } catch { /* Maybe just shallow. */ }
    let shallow = false;
    try { shallow = await this.git(['rev-parse', '--is-shallow-repository']) === 'true'; } catch { /* Old Git: treat as complete. */ }
    if (!shallow) return false;
    await this.git(['fetch', '--unshallow', '--no-tags', UPDATE_REPO, target]);
    try { await this.git(['merge-base', '--is-ancestor', 'HEAD', target]); return true; } catch { return false; }
  }

  async installNow() {
    const target = this.state.latestSha;
    this.publish({ phase: 'installing' });
    try {
      const local = await this.local();
      if (!local.canInstall) return this.publish({ ...local, phase: 'available' });
      // Fetch the exact reviewed commit from the fixed upstream, never an editable remote URL.
      await this.git(['fetch', '--no-tags', UPDATE_REPO, target]);
      if (await this.git(['status', '--porcelain', '--untracked-files=all'])) return this.publish({ phase: 'available', reason: 'local_changes', canInstall: false });
      if (!await this.isAncestor(target)) return this.publish({ phase: 'available', reason: 'diverged', canInstall: false });
      await this.git(['-c', `core.hooksPath=${resolve(this.root, '.git', 'hagemi-no-hooks')}`, 'merge', '--ff-only', '--no-edit', target]);
      if (await this.git(['rev-parse', 'HEAD']) !== target) throw new Error('update did not reach the requested commit');
      const state = this.publish({ phase: 'installed', currentSha: target, canInstall: false, reason: '' });
      this.onInstalled(state);
      return state;
    } catch (error) {
      this.log(`update install: ${error.message}`);
      this.checkedAt = 0;
      return this.publish({ phase: 'error', reason: 'install_failed', canInstall: false });
    }
  }
}
