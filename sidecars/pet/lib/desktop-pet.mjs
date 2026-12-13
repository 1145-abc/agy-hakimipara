// Her floating body: a transparent Electron window over the whole desktop (desktop/main.mjs).
// The sidecar starts it, and it talks to the sidecar exactly as the side pane does, over the
// loopback panel server with the same token. It watches the sidecar's process and leaves with it,
// so closing Antigravity, disabling the plugin or an update restart never strands her.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { DESKTOP_APP_DIR, findElectron, installElectron } from './electron-setup.mjs';
import { isCrossPetArtInstalled, resolveCrossPetArtFile } from './paths.mjs';

// What Electron inherits: the desktop session it needs, none of the host's secrets, and never the
// switch (ELECTRON_RUN_AS_NODE, set for sidecars run by Antigravity's own Electron) that would
// turn it into plain Node.
const HIDDEN = /^(ELECTRON_|ANTIGRAVITY_|NODE_OPTIONS$|NODE_CHANNEL)/i;
export function desktopEnvironment(env, extra = {}) {
  const out = {};
  for (const [key, value] of Object.entries(env)) if (!HIDDEN.test(key) && !/^HAGEMI_/i.test(key)) out[key] = value;
  return { ...out, ...extra };
}

export function setupCommand(scriptPath, runtimeDir, platform = process.platform) {
  const quote = platform === 'win32' ? text => `"${text}"` : text => `'${String(text).replace(/'/g, `'\\''`)}'`;
  return `node ${quote(scriptPath)} --dir ${quote(runtimeDir)}`;
}

const CRASH_WINDOW_MS = 2 * 60000, MAX_CRASHES = 3, LOG_LINES = 60;

export class DesktopPet {
  constructor({
    runtimeDir, legacyRuntimeDir = '', dataDir, scriptPath, appDir = DESKTOP_APP_DIR, getSettings, log = () => {}, onChange = () => {},
    spawnFn = spawn, find = findElectron, install = installElectron, platform = process.platform, env = process.env, hostPid = process.pid, now = Date.now,
  }) {
    Object.assign(this, { runtimeDir, legacyRuntimeDir, dataDir, scriptPath, appDir, getSettings, log, onChange, spawnFn, find, install, platform, env, hostPid, now });
    this.port = 0;
    this.token = '';
    this.child = null;
    this.connected = false;
    this.crashes = [];
    this.gaveUp = false;
    this.installing = null;
    this.progress = null;
    this.error = '';
  }

  executable() { return this.find({ runtimeDir: this.runtimeDir, legacyRuntimeDir: this.legacyRuntimeDir, appDir: this.appDir, env: this.env, platform: this.platform }); }
  artReady() { return isCrossPetArtInstalled({ env: this.env }); }
  get supported() { return !!this.port && ['win32', 'darwin', 'linux'].includes(this.platform); }
  get wanted() { return this.supported && this.getSettings().masterEnabled !== false && !!this.getSettings().desktopFloat && this.artReady() && !this.installing && !this.gaveUp; }

  status() {
    return {
      supported: this.supported, installed: !!this.executable(), artInstalled: this.artReady(),
      masterEnabled: this.getSettings().masterEnabled !== false,
      enabled: this.getSettings().masterEnabled !== false && !!this.getSettings().desktopFloat,
      running: !!this.child, connected: this.connected, installing: !!this.installing, progress: this.progress,
      error: this.error, setupCommand: setupCommand(this.scriptPath, this.runtimeDir, this.platform),
    };
  }

  // Brings the window in line with the settings: started when wanted and installed, else stopped.
  sync() {
    if (this.wanted && !this.child && this.executable()) this.start();
    else if (!this.wanted && this.child) this.stop();
  }

  start() {
    const executable = this.executable();
    if (!executable || !this.artReady() || this.child) return;
    const trayHit = resolveCrossPetArtFile('logo.png', { env: this.env });
    const args = [...(this.platform === 'linux' ? ['--ozone-platform=x11'] : []), this.appDir];
    const env = desktopEnvironment(this.env, {
      HAGEMI_PANEL_PORT: String(this.port), HAGEMI_PANEL_TOKEN: this.token, HAGEMI_HOST_PID: String(this.hostPid),
      HAGEMI_DATA_DIR: this.dataDir, HAGEMI_DESKTOP_DISPLAY: String(this.getSettings().desktopDisplay ?? ''),
      ...(trayHit ? { HAGEMI_TRAY_ICON: trayHit.filePath } : {}),
    });
    let child;
    try {
      child = this.spawnFn(executable, args, { cwd: this.dataDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      this.log(`desktop: could not start: ${error.message}`);
      this.crashed();
      return;
    }
    this.child = child;
    this.connected = false;
    let lines = 0;
    const echo = chunk => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim() || lines >= LOG_LINES) continue;
        lines++;
        this.log(`desktop: ${line.slice(0, 300)}`);
      }
    };
    child.stdout?.on('data', echo);
    child.stderr?.on('data', echo);
    child.on('error', error => this.log(`desktop: ${error.message}`));
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.connected = false;
      if (!child.stopping) { this.log(`desktop: exited (${signal || code})`); this.crashed(); }
      this.onChange();
    });
    this.log(`desktop: floating window started (${executable})`);
    this.onChange();
  }

  // A window that keeps dying would flicker forever; after a few tries she stays in the pane.
  crashed() {
    const now = this.now();
    this.crashes = [...this.crashes.filter(at => now - at < CRASH_WINDOW_MS), now];
    if (this.crashes.length >= MAX_CRASHES) {
      this.gaveUp = true;
      this.error = 'crashed';
      this.log('desktop: the floating window keeps closing; staying in the side pane');
      this.onChange();
      return;
    }
    const retry = setTimeout(() => this.sync(), 3000);
    retry.unref?.();
  }

  async stop() {
    const child = this.child;
    if (!child) return;
    child.stopping = true;
    const exited = new Promise(resolve => child.once('exit', resolve));
    try { child.kill(); } catch { /* Already gone. */ }
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 2000).unref?.())]);
    if (this.child === child) { this.child = null; this.connected = false; this.onChange(); }
  }

  // Resume after giving up, or after the user changed something.
  retry() {
    this.gaveUp = false;
    this.crashes = [];
    if (this.error === 'crashed') this.error = '';
    this.sync();
  }

  setup({ mirror } = {}) {
    if (this.installing) return this.installing;
    this.error = '';
    this.gaveUp = false;
    this.progress = { phase: 'download', received: 0, total: 0 };
    let lastShown = 0;
    this.installing = this.install({
      runtimeDir: this.runtimeDir, appDir: this.appDir, mirror, log: this.log,
      onProgress: progress => {
        this.progress = progress;
        if (progress.phase !== 'download' || this.now() - lastShown > 400) { lastShown = this.now(); this.onChange(); }
      },
    }).then(() => {
      this.log('desktop: Electron is ready');
      this.progress = null;
    }).catch(error => {
      this.log(`desktop: setup failed: ${error.message}`);
      this.progress = null;
      this.error = 'setup_failed';
    }).finally(() => {
      this.installing = null;
      // Setting her up is asking her to float.
      this.onChange();
      this.sync();
    });
    this.onChange();
    return this.installing;
  }
}

export const DESKTOP_SCRIPT = join(DESKTOP_APP_DIR, '..', 'scripts', 'setup-desktop.mjs');
