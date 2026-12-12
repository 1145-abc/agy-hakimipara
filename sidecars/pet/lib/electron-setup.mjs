// Fetches the Electron runtime her floating desktop window runs on. No npm and no Node install
// is needed: the sidecar runs this itself when you press the setup button, and
// scripts/setup-desktop.mjs runs the same code from a terminal. The archive is checked against
// the SHA-256 list Electron publishes on GitHub before anything is unpacked.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
export const DESKTOP_APP_DIR = join(HERE, '..', '..', '..', 'desktop');
const GITHUB = 'https://github.com/electron/electron/releases/download/';
// Used when GitHub cannot be reached, as is common in mainland China.
const FALLBACK_MIRROR = 'https://npmmirror.com/mirrors/electron/';
const CONNECT_MS = 20000, STALL_MS = 60000;

export function electronVersion(appDir = DESKTOP_APP_DIR) {
  const pinned = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')).devDependencies?.electron;
  if (!/^\d+\.\d+\.\d+$/.test(pinned || '')) throw new Error('desktop/package.json pins no exact Electron version');
  return pinned;
}

const ARCHES = { x64: 'x64', arm64: 'arm64', ia32: 'ia32' };
export function archiveName(version, platform = process.platform, arch = process.arch) {
  if (!['win32', 'darwin', 'linux'].includes(platform) || !ARCHES[arch]) throw new Error(`no Electron build for ${platform}-${arch}`);
  return `electron-v${version}-${platform}-${ARCHES[arch]}.zip`;
}

// The executable inside an unpacked archive.
export function executableIn(folder, platform = process.platform) {
  const relative = platform === 'win32' ? 'electron.exe' : platform === 'darwin' ? join('Electron.app', 'Contents', 'MacOS', 'Electron') : 'electron';
  return join(folder, relative);
}

// The runtime to launch: the pinned version if present, else any other one already unpacked,
// else one a developer installed with npm in desktop/ or pointed to with HAGEMI_ELECTRON.
export function findElectron({ runtimeDir, legacyRuntimeDir, appDir = DESKTOP_APP_DIR, env = process.env, platform = process.platform, arch = process.arch } = {}) {
  const isFile = path => { try { return statSync(path).isFile(); } catch { return false; } };
  if (env.HAGEMI_ELECTRON && isFile(env.HAGEMI_ELECTRON)) return env.HAGEMI_ELECTRON;
  let pinned = null;
  try { pinned = archiveName(electronVersion(appDir), platform, arch).replace(/\.zip$/, ''); } catch { /* Unsupported platform. */ }
  const searchDirs = [
    runtimeDir,
    ...(Array.isArray(legacyRuntimeDir) ? legacyRuntimeDir : [legacyRuntimeDir]),
  ].filter(Boolean);
  for (const dir of searchDirs) {
    if (!existsSync(dir)) continue;
    const folders = readdirSync(dir).filter(name => /^electron-v\d+\.\d+\.\d+-/.test(name) && !name.endsWith('.partial'));
    folders.sort((a, b) => (b === pinned) - (a === pinned) || b.localeCompare(a, 'en', { numeric: true }));
    for (const folder of folders) {
      const executable = executableIn(join(dir, folder), platform);
      if (isFile(executable)) return executable;
    }
  }
  const npmBuild = executableIn(join(appDir, 'node_modules', 'electron', 'dist'), platform);
  return isFile(npmBuild) ? npmBuild : null;
}

export function parseChecksums(text) {
  const sums = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const match = line.match(/^([a-f0-9]{64})\s+\*?(\S+)$/i);
    if (match) sums.set(match[2], match[1].toLowerCase());
  }
  return sums;
}

async function unzip(archive, target, platform) {
  if (platform === 'win32') {
    // Windows 10 and later ship bsdtar, which reads zip files. Git's GNU tar would not.
    const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    await exec(tar, ['-xf', archive, '-C', target], { windowsHide: true, timeout: 600000 });
  } else if (platform === 'darwin') {
    // ditto keeps the framework symlinks Electron.app needs.
    await exec('ditto', ['-x', '-k', archive, target], { timeout: 600000 });
  } else {
    try { await exec('unzip', ['-q', '-o', archive, '-d', target], { timeout: 600000 }); } catch {
      await exec('python3', ['-m', 'zipfile', '-e', archive, target], { timeout: 600000 });
      for (const name of ['electron', 'chrome_crashpad_handler', 'chrome-sandbox']) if (existsSync(join(target, name))) chmodSync(join(target, name), 0o755);
    }
  }
}

// onProgress({ phase: 'download' | 'verify' | 'unpack' | 'done', received, total })
export async function installElectron({ runtimeDir, appDir = DESKTOP_APP_DIR, platform = process.platform, arch = process.arch, mirror = process.env.ELECTRON_MIRROR, fetchFn = fetch, onProgress = () => {}, log = () => {} }) {
  const version = electronVersion(appDir), file = archiveName(version, platform, arch);
  const target = join(runtimeDir, file.replace(/\.zip$/, ''));
  if (existsSync(executableIn(target, platform))) { onProgress({ phase: 'done' }); return executableIn(target, platform); }
  mkdirSync(runtimeDir, { recursive: true });
  let sources = mirror ? [mirror] : [GITHUB, FALLBACK_MIRROR];
  const urlFor = (base, name) => (base === GITHUB ? `${GITHUB}v${version}/${name}` : `${base.replace(/\/?$/, '/')}${version}/${name}`);

  // Checksums come from GitHub when it answers, so a mirror cannot vouch for its own download.
  let sums = null, answered = null;
  for (const base of [GITHUB, ...sources.filter(source => source !== GITHUB)]) {
    try {
      const response = await fetchFn(urlFor(base, 'SHASUMS256.txt'), { signal: AbortSignal.timeout(CONNECT_MS) });
      if (response.ok) { sums = parseChecksums(await response.text()); answered = base; break; }
    } catch (error) { log(`electron checksums from ${base}: ${error.message}`); }
  }
  const expected = sums?.get(file);
  if (!expected) throw new Error('could not get Electron checksums');
  // Where GitHub cannot be reached (often a firewall that drops packets), go straight to the source
  // that answered instead of waiting on GitHub again.
  if (answered !== GITHUB && sources.includes(answered)) sources = [answered, ...sources.filter(source => source !== answered)];

  const archive = join(runtimeDir, `${file}.download`);
  let lastError = null;
  for (const base of sources) {
    // Three clocks: an answer within 20 seconds, no 60-second silence while it flows, 30 minutes in all.
    const controller = new AbortController();
    const stop = reason => controller.abort(new Error(reason));
    let waiting = setTimeout(stop, CONNECT_MS, 'no answer within 20 seconds');
    const overall = setTimeout(stop, 30 * 60000, 'the download took over 30 minutes');
    try {
      const response = await fetchFn(urlFor(base, file), { signal: controller.signal });
      if (!response.ok || !response.body) throw new Error(`download returned ${response.status}`);
      clearTimeout(waiting);
      waiting = setTimeout(stop, STALL_MS, 'the download stalled');
      const total = Number(response.headers.get('content-length')) || 0, hash = createHash('sha256');
      let received = 0, reported = 0;
      const meter = new Transform({
        transform(chunk, encoding, done) {
          clearTimeout(waiting);
          waiting = setTimeout(stop, STALL_MS, 'the download stalled');
          hash.update(chunk);
          received += chunk.length;
          if (received - reported > 512 * 1024 || received === total) { reported = received; onProgress({ phase: 'download', received, total }); }
          done(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(archive));
      onProgress({ phase: 'verify', received, total });
      if (hash.digest('hex') !== expected) throw new Error('the download did not match its checksum');
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
      log(`electron download from ${base}: ${controller.signal.aborted ? controller.signal.reason.message : error.message}`);
      rmSync(archive, { force: true });
    } finally {
      clearTimeout(waiting);
      clearTimeout(overall);
    }
  }
  if (lastError) throw lastError;

  const partial = `${target}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true });
  try {
    onProgress({ phase: 'unpack' });
    await unzip(archive, partial, platform);
    if (!existsSync(executableIn(partial, platform))) throw new Error('the archive held no Electron executable');
    rmSync(target, { recursive: true, force: true });
    renameSync(partial, target);
  } finally {
    rmSync(archive, { force: true });
    rmSync(partial, { recursive: true, force: true });
  }
  // Older runtimes are dead weight once the new one is in place.
  for (const name of readdirSync(runtimeDir)) {
    if (name === file.replace(/\.zip$/, '') || !/^electron-v\d/.test(name)) continue;
    // One still running is in use on Windows; it goes next time.
    try { rmSync(join(runtimeDir, name), { recursive: true, force: true }); } catch { /* Busy. */ }
  }
  onProgress({ phase: 'done' });
  return executableIn(target, platform);
}
