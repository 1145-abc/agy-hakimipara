#!/usr/bin/env node
// 守护桥接：DSH 桌面版每次重启都会换一个随机端口（57775 → 58273 → 61102 → 64274…），
// 而 config.json 的 dsh.baseUrl 是写死的。端口一变，桥接就收不到任何 DSH 事件，
// 表现是「群里发消息她不理」——消息其实进来了，只是回合根本不会启动。
//
// 这个脚本做两件事：
//   1. 每 5 秒探测一次 DSH 实际监听的端口；变了就改写 config.json 并重启桥接。
//   2. 桥接进程意外退出时 5 秒后自动拉起。
//
// 用法：node scripts/supervise.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CONFIG = path.join(ROOT, 'config.json');
const LOCK = path.join(ROOT, 'state', 'bridge.lock');
const LOG = path.join(ROOT, 'state', 'supervisor.log');
const CHECK_MS = 5000;
const RESTART_DELAY_MS = 5000;

function log(msg) {
  const line = `${new Date().toLocaleString('zh-CN', { hour12: false })} ${msg}`;
  try { fs.appendFileSync(LOG, line + '\n'); } catch {}
  console.log(line);
}

function readBaseUrl() {
  try { return String(JSON.parse(fs.readFileSync(CONFIG, 'utf8'))?.dsh?.baseUrl ?? ''); } catch { return ''; }
}
function portOf(baseUrl) {
  const m = /:(\d+)\/?$/.exec(baseUrl || '');
  return m ? Number(m[1]) : null;
}
function writeBaseUrl(port) {
  const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  cfg.dsh = { ...(cfg.dsh ?? {}), baseUrl: `http://127.0.0.1:${port}` };
  fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2) + '\n');
}

/** 探测 DSH 桌面版正在监听的本地端口。找不到就返回 null（不误杀）。 */
function detectDshPort() {
  try {
    const out = execFileSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 4000 });
    const ports = [];
    for (const line of out.split('\n')) {
      const m = /^(\S+).*?\sTCP\s+(?:127\.0\.0\.1|\[::1\]):(\d+)\s+\(LISTEN\)/.exec(line);
      if (!m) continue;
      if (!/DeepSeek/i.test(m[1])) continue;
      ports.push(Number(m[2]));
    }
    if (!ports.length) return null;
    return ports.sort((a, b) => b - a)[0];
  } catch { return null; }
}

let child = null;
let stopping = false;
let intentionalStop = false;
let restartTimer = null;
let lastPort = null;

function clearRestartTimer() {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
}

function startBridge(why) {
  if (stopping) return;
  clearRestartTimer();
  if (child) {
    log(`桥接已在运行（PID ${child.pid}），跳过启动（${why || ''}）`);
    return;
  }
  try { fs.rmSync(LOCK, { force: true }); } catch {}
  log(`启动桥接${why ? `（${why}）` : ''}，DSH 端口 ${lastPort ?? '未知'}`);
  child = spawn(process.execPath, [path.join(ROOT, 'src', 'bridge.js')], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      QQ_CAT_SUPERVISED: '1',
      QQ_CAT_OWNER_KIND: 'supervise',
      QQ_CAT_OWNER_PID: String(process.pid),
    },
  });
  child.stdout.on('data', (d) => process.stdout.write(d));
  child.stderr.on('data', (d) => process.stderr.write(d));
  child.on('exit', (code, signal) => {
    child = null;
    if (stopping || intentionalStop) return;
    log(`桥接退出（code=${code} signal=${signal}），${RESTART_DELAY_MS / 1000} 秒后重启`);
    clearRestartTimer();
    restartTimer = setTimeout(() => {
      restartTimer = null;
      startBridge('崩溃重启');
    }, RESTART_DELAY_MS);
  });
}

function stopBridge() {
  clearRestartTimer();
  if (!child) return Promise.resolve();
  intentionalStop = true;
  const c = child;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { c.kill('SIGKILL'); } catch {}
      intentionalStop = false;
      resolve();
    }, 4000);
    c.once('exit', () => {
      clearTimeout(timer);
      intentionalStop = false;
      resolve();
    });
    try { c.kill('SIGTERM'); } catch {
      clearTimeout(timer);
      intentionalStop = false;
      resolve();
    }
  });
}

async function checkOnce() {
  const port = detectDshPort();
  if (!port || port === lastPort) return;
  const previous = lastPort;
  lastPort = port;
  if (portOf(readBaseUrl()) === port) {
    if (previous === null) log(`DSH 端口 ${port}，与配置一致`);
    return;
  }
  log(`检测到 DSH 端口变化：${previous ?? portOf(readBaseUrl()) ?? '?'} → ${port}，改写 config.json 并重启桥接`);
  try { writeBaseUrl(port); } catch (error) { log(`写入 config.json 失败：${error?.message ?? error}`); }
  if (child) { await stopBridge(); startBridge('端口变化'); }
}

process.on('SIGINT', async () => { stopping = true; await stopBridge(); process.exit(0); });
process.on('SIGTERM', async () => { stopping = true; await stopBridge(); process.exit(0); });

lastPort = detectDshPort();
if (lastPort && portOf(readBaseUrl()) !== lastPort) {
  try { writeBaseUrl(lastPort); log(`启动时对齐 DSH 端口 ${lastPort}`); } catch {}
}
startBridge('守护启动');
setInterval(() => { checkOnce().catch((error) => log(`检查失败：${error?.message ?? error}`)); }, CHECK_MS);
