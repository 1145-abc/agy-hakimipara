// Where her files live, shared by the sidecar, the main bridge and the desktop setup script.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');
const SAFE_CROSSPET_REL_RE = /^(?:(?:blink|cut|tail|under)\/)?[a-z0-9_-]{1,40}\.(?:webp|json|png)$/i;

export function readDataDirRedirect(home = homedir(), geminiDir = '') {
  const candidates = [...new Set([
    geminiDir ? join(geminiDir, 'agy-hakimipara-datadir.json') : '',
    home ? join(home, '.gemini', 'agy-hakimipara-datadir.json') : '',
  ].filter(Boolean))];
  for (const pointerFile of candidates) {
    try {
      if (!existsSync(pointerFile)) continue;
      const raw = JSON.parse(readFileSync(pointerFile, 'utf8').replace(/^\uFEFF/, ''));
      const target = String(raw?.dataDir || '').trim();
      if (target) return resolve(target);
    } catch {}
  }
  return '';
}

export function hagemiPaths(env = process.env, home = homedir()) {
  const geminiDir = env.ANTIGRAVITY_GEMINI_DIR || join(home, '.gemini');
  const appDataDir = resolve(geminiDir, env.ANTIGRAVITY_APP_DATA_DIR || 'antigravity');
  const rawQqCatDataDir = env.QQ_CAT_DATA_DIR ? resolve(env.QQ_CAT_DATA_DIR) : '';
  const defaultHomeDataDir = resolve(join(home, '.gemini', 'agy-hakimipara'));
  const redirectedDataDir = readDataDirRedirect(home, geminiDir);
  const qqCatDataDir = rawQqCatDataDir
    ? (redirectedDataDir && env.QQ_CAT_SIDECAR_MODE === '1' && rawQqCatDataDir.toLowerCase() === defaultHomeDataDir.toLowerCase()
      ? redirectedDataDir
      : rawQqCatDataDir)
    : redirectedDataDir;
  const dataDir = env.HAGEMI_DATA_DIR
    || env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
    || (qqCatDataDir
      ? join(qqCatDataDir, 'state', 'hagemi-pet')
      : join(appDataDir, 'sidecar_data', 'agy-hakimipara', 'pet', 'data'));
  // Reuse an already-downloaded Electron runtime from standalone hagemi-pet-agy or sandbox cache if present.
  const legacyDesktopRuntimeDir = [...new Set([
    qqCatDataDir ? join(qqCatDataDir, 'state', 'hagemi-pet', 'desktop-runtime') : '',
    join(appDataDir, 'sidecar_data', 'hagemi-pet-agy', 'pet', 'data', 'desktop-runtime'),
    join(home, '.gemini', 'users', 'user1', '.gemini', 'antigravity', 'sidecar_data', 'agy-hakimipara', 'pet', 'data', 'desktop-runtime'),
    join(REPO_ROOT, '.desktop-runtime'),
  ].filter(Boolean))];
  const bridgeStateDirs = [...new Set([
    qqCatDataDir ? join(qqCatDataDir, 'state') : '',
    rawQqCatDataDir ? join(rawQqCatDataDir, 'state') : '',
    redirectedDataDir ? join(redirectedDataDir, 'state') : '',
    join(geminiDir, 'agy-hakimipara', 'state'),
    join(appDataDir, 'sidecar_data', 'agy-hakimipara', 'cat_studio', 'data', 'state'),
    join(home, '.agy-hakimipara-data', 'state'),
    join(REPO_ROOT, 'state'),
  ].filter(Boolean))];
  const artInstallDir = qqCatDataDir
    ? join(qqCatDataDir, 'state', 'pet-assets', 'crosspet-art')
    : join(geminiDir, 'agy-hakimipara', 'state', 'pet-assets', 'crosspet-art');
  const strictStateOnly = env.HAGEMI_STRICT_STATE_ART === '1';
  const artSearchDirs = [...new Set((strictStateOnly
    ? [
      env.HAGEMI_ART_DIR ? resolve(env.HAGEMI_ART_DIR) : '',
      artInstallDir,
      join(REPO_ROOT, 'sidecars', 'pet', 'art'),
    ]
    : [
      env.HAGEMI_ART_DIR ? resolve(env.HAGEMI_ART_DIR) : '',
      artInstallDir,
      ...bridgeStateDirs.map(d => join(d, 'pet-assets', 'crosspet-art')),
      join(dataDir, 'crosspet-art'),
      join(home, '.gemini', 'users', 'user1', '.gemini', 'agy-hakimipara', 'state', 'pet-assets', 'crosspet-art'),
      join(geminiDir, 'config', 'plugins', 'hagemi-pet-agy', 'sidecars', 'pet', 'art'),
      join(REPO_ROOT, 'sidecars', 'pet', 'art'),
    ]).filter(Boolean))];
  return {
    geminiDir,
    appDataDir,
    qqCatDataDir,
    redirectedDataDir,
    dataDir,
    desktopRuntimeDir: join(dataDir, 'desktop-runtime'),
    legacyDesktopRuntimeDir,
    bridgeStateDirs,
    artInstallDir,
    artSearchDirs,
    repoRoot: REPO_ROOT,
  };
}

function* artCandidates(rawName = '', {
  extraStateDir = '',
  strictStateOnly = false,
  env = process.env,
  home = homedir(),
} = {}) {
  const cleaned = String(rawName || '').trim().replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('..') || cleaned.includes('\\')) return null;
  if (!SAFE_CROSSPET_REL_RE.test(cleaned)) return null;

  const effectiveEnv = strictStateOnly ? { ...env, HAGEMI_STRICT_STATE_ART: '1' } : env;
  const hp = hagemiPaths(effectiveEnv, home);
  const candidateDirs = strictStateOnly
    ? [
      extraStateDir ? join(resolve(extraStateDir), 'pet-assets', 'crosspet-art') : hp.artInstallDir,
      ...(cleaned === 'rig.json' ? [join(REPO_ROOT, 'sidecars', 'pet', 'art')] : []),
    ]
    : [
      ...(extraStateDir ? [join(resolve(extraStateDir), 'pet-assets', 'crosspet-art')] : []),
      ...hp.artSearchDirs,
    ];

  for (const baseDir of candidateDirs) {
    if (!baseDir) continue;
    const absBase = resolve(baseDir);
    const target = resolve(absBase, ...cleaned.split('/'));
    if (!target.startsWith(absBase + sep)) continue;
    yield { filePath: target, baseDir: absBase, ext: extname(target).toLowerCase() };
  }
}

export function resolveCrossPetArtFile(rawName, options) {
  for (const hit of artCandidates(rawName, options)) {
    try { if (statSync(hit.filePath).isFile()) return hit; } catch {}
  }
  return null;
}

export async function resolveCrossPetArtFileAsync(rawName, options) {
  for (const hit of artCandidates(rawName, options)) {
    try { if ((await stat(hit.filePath)).isFile()) return hit; } catch {}
  }
  return null;
}

export function isCrossPetArtInstalled(options = {}) {
  return Boolean(
    resolveCrossPetArtFile('idle.webp', options)
    && resolveCrossPetArtFile('compact.webp', options),
  );
}
