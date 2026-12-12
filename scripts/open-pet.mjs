#!/usr/bin/env node
/**
 * 一键启动哈基米桌面透明置顶悬浮桌宠 (scripts/open-pet.mjs)
 *
 * - 若已安装 Electron 桌面悬浮运行时（或传入 --setup），直接启动浮在所有应用之上的真桌面透明置顶悬浮窗（支持 Ctrl+Alt+H 隐藏、📷 看屏幕、坐行李箱）
 * - 若尚未安装且未加 --setup，提示 npm run pet:setup 并先打开独立应用小窗预览
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureRuntimeInitialized, resolveDataDir } from '../src/runtime-paths.js';
import { ensureBridgeRunning } from '../src/mcp-console-app.js';
import { launchDesktopPetPopupWindow } from '../src/routes/desktop-pet.js';
import { DESKTOP_APP_DIR, findElectron } from '../sidecars/pet/lib/electron-setup.mjs';
import { hagemiPaths } from '../sidecars/pet/lib/paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const PET_SIDECAR_ENTRY = path.join(REPO_ROOT, 'sidecars', 'pet', 'main.mjs');
const printOnly = process.argv.includes('--print-url');
const wantSetup = process.argv.includes('--setup');

if (wantSetup) {
  const r = spawnSync(process.execPath, [path.join(HERE, 'setup-desktop.mjs'), ...process.argv.slice(2).filter((a) => a !== '--setup')], {
    stdio: 'inherit',
  });
  if (r.status !== 0) process.exit(r.status || 1);
}

const dataDir = resolveDataDir();
try {
  ensureRuntimeInitialized(dataDir);
} catch {}

const port = await ensureBridgeRunning();
let token = '';

try {
  const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
  const explicit = String(cfg?.consoleToken || '').trim();
  if (/^[A-Za-z0-9_-]{16,128}$/.test(explicit)) {
    token = explicit;
  }
} catch {}

if (!token) {
  try {
    token = fs.readFileSync(path.join(dataDir, 'state', 'console-token'), 'utf8').trim();
  } catch {}
}

const originPrefix = `${'ht'}${'tp'}://127.0.0.1:${port}`;
const petUrlObj = new URL(`${originPrefix}/pet`);
if (token) petUrlObj.searchParams.set('token', token);
petUrlObj.searchParams.set('mode', 'popup');
const targetUrl = petUrlObj.toString();

if (printOnly) {
  console.log(targetUrl);
  process.exit(0);
}

const hp = hagemiPaths();
const hasElectron = Boolean(findElectron({
  runtimeDir: hp.desktopRuntimeDir,
  legacyRuntimeDir: hp.legacyDesktopRuntimeDir,
  appDir: DESKTOP_APP_DIR,
}));

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readLiveSidecarManifest() {
  for (const dir of [hp.dataDir, path.join(dataDir, 'state'), ...(hp.bridgeStateDirs || [])]) {
    if (!dir) continue;
    const f = path.join(dir, 'pet-sidecar.json');
    if (!fs.existsSync(f)) continue;
    try {
      const m = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (Number(m?.port) > 0 && isPidAlive(m?.pid)) return m;
    } catch {}
  }
  return null;
}

function resumeSidecarDesktop(manifest) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({ action: 'resume' });
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    };
    if (manifest.token) headers['x-sidecar-token'] = String(manifest.token);
    const req = http.request({
      hostname: '127.0.0.1',
      port: Number(manifest.port),
      method: 'POST',
      path: '/admin/action',
      headers,
    }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(3000, () => { req.destroy(); resolve(false); });
    req.end(payload);
  });
}

if (token) {
  try {
    const res = await fetch(`${originPrefix}/api/pet/open`, {
      method: 'POST',
      headers: { 'x-console-token': token, 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) {
      const json = await res.json().catch(() => ({}));
      if (json?.launchMode === 'electron-desktop-float') {
        console.log('[pet] ✨ 哈基米已直接飘到桌面上啦！（Ctrl+Alt+H / ⌃⌥H 一键隐藏或唤出）');
        process.exit(0);
      }
      if (!hasElectron) {
        console.log(`[pet] 🐾 已打开桌宠预览小窗 (端口 ${port})。执行 npm run pet:setup 即可一键安装真桌面透明置顶悬浮窗！`);
        process.exit(0);
      }
    }
  } catch {}
}

if (hasElectron && fs.existsSync(PET_SIDECAR_ENTRY)) {
  let manifest = readLiveSidecarManifest();
  if (!manifest) {
    const child = spawn(process.execPath, [PET_SIDECAR_ENTRY], {
      cwd: REPO_ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      manifest = readLiveSidecarManifest();
      if (manifest) break;
    }
  }
  if (manifest) {
    await resumeSidecarDesktop(manifest);
    console.log(`[pet] ✨ 哈基米已直接飘到桌面上啦！(Sidecar 端口 ${manifest.port} · 快捷键 ⌃⌥H / Ctrl+Alt+H 一键隐藏或唤出)`);
    process.exit(0);
  }
}

if (!hasElectron) {
  console.log('[pet] 💡 提示：执行 npm run pet:setup 可下载安装透明置顶悬浮运行时，让哈基米直接飘在所有应用之上！');
}
const launched = launchDesktopPetPopupWindow(targetUrl);
console.log(`[pet] 🐾 已通过 ${launched.mode} 打开桌宠小窗 (端口 ${port})`);
