// Talks to Antigravity's local language server. Sidecars get its address and CSRF token from
// the host through the environment; outside a sidecar (npm run dev) they are discovered from the
// running process and its daemon hub file. The token stays in memory and is never logged, stored
// or sent to a page.
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { hagemiPaths } from './paths.mjs';

const exec = promisify(execFile);
const SERVICE = '/exa.language_server_pb.LanguageServerService/';

function post(host, port, csrf, method, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = request({
      hostname: host, port, method: 'POST', path: SERVICE + method,
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-codeium-csrf-token': csrf, 'Content-Length': Buffer.byteLength(data) },
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          const error = new Error(`${method} returned ${res.statusCode}`);
          error.status = res.statusCode;
          // Connect puts a code and a message in the body, which say why: quota, a missing model...
          try {
            const body = JSON.parse(text);
            if (typeof body.code === 'string') error.code = body.code;
            if (typeof body.message === 'string') error.detail = body.message.slice(0, 400);
          } catch { /* Not JSON: the status is all there is. */ }
          reject(error);
          return;
        }
        try { resolve(text ? JSON.parse(text) : {}); } catch { reject(new Error(`${method} returned malformed JSON`)); }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`${method} timed out`)));
    req.end(data);
  });
}

// Antigravity v2.38+ passes the CSRF token on stdin and writes pid, httpPort and csrfToken to
// ~/.gemini/antigravity/daemon/hub_<port>.json. Old files are left behind, so match a live pid.
export async function discoverFromHub(daemonDir, pids, transport = post) {
  let files;
  try { files = await readdir(daemonDir); } catch { return null; }
  const live = new Set(pids);
  for (const name of files) {
    if (!/^hub_.*\.json$/.test(name)) continue;
    let hub;
    try { hub = JSON.parse(await readFile(join(daemonDir, name), 'utf8')); } catch { continue; }
    const pid = Number(hub?.pid), port = Number(hub?.httpPort), csrf = hub?.csrfToken;
    if (!live.has(pid) || !port || typeof csrf !== 'string' || !csrf) continue;
    try {
      await transport('127.0.0.1', port, csrf, 'GetStatus', {}, 2500);
      return { host: '127.0.0.1', port, csrf };
    } catch { /* Stale or wrong port; keep looking. */ }
  }
  return null;
}

async function discover(env = process.env, transport = post) {
  const platform = process.platform;
  let rows = [];
  if (platform === 'win32') {
    const script = "Get-CimInstance Win32_Process -Filter \"Name='language_server.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 8000, maxBuffer: 1 << 20 });
    rows = stdout.trim() ? [JSON.parse(stdout)].flat().map(r => ({ pid: r.ProcessId, command: r.CommandLine || '' })) : [];
  } else {
    const { stdout } = await exec('ps', ['-ww', '-axo', 'pid=,args='], { timeout: 8000, maxBuffer: 1 << 22 });
    rows = stdout.split('\n').map(line => line.trim().match(/^(\d+)\s+(.*)$/)).filter(Boolean).map(m => ({ pid: Number(m[1]), command: m[2] })).filter(r => /language_server/.test(r.command));
  }
  const standalone = rows.filter(r => /--standalone\b/.test(r.command));
  if (!standalone.length) throw new Error('Antigravity is not running');

  const { geminiDir, appDataDir } = hagemiPaths(env);
  const daemonDirs = new Set([join(appDataDir, 'daemon')]);
  for (const entry of standalone) {
    const match = entry.command.match(/--app_data_dir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/);
    const dir = match?.[1] || match?.[2] || match?.[3];
    if (dir) daemonDirs.add(join(resolve(geminiDir, dir), 'daemon'));
  }
  const pids = standalone.map(r => r.pid);
  for (const dir of daemonDirs) {
    const found = await discoverFromHub(dir, pids, transport);
    if (found) return found;
  }

  // Fallback for older Antigravity builds that still pass --csrf_token on the command line.
  const row = standalone.find(r => /--csrf_token(?:=|\s+)/.test(r.command));
  const csrf = row?.command.match(/--csrf_token(?:=|\s+)"?([^\s"]+)/)?.[1];
  if (!csrf) throw new Error('Language server exposes no CSRF token');
  const listing = platform === 'win32'
    ? (await exec('netstat.exe', ['-ano', '-p', 'tcp'], { windowsHide: true, timeout: 5000, maxBuffer: 1 << 22 })).stdout
    : (await exec('lsof', ['-nP', '-a', '-p', String(row.pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], { timeout: 5000 })).stdout;
  const ports = platform === 'win32'
    ? [...listing.matchAll(/TCP\s+127\.0\.0\.1:(\d+)\s+\S+\s+\S+\s+(\d+)/g)].filter(m => Number(m[2]) === row.pid).map(m => Number(m[1]))
    : [...listing.matchAll(/:(\d+)\s*$/gm)].map(m => Number(m[1]));
  for (const port of new Set(ports)) {
    try {
      await transport('127.0.0.1', port, csrf, 'GetStatus', {}, 2500);
      return { host: '127.0.0.1', port, csrf };
    } catch { /* The TLS and extension ports reject this; keep looking. */ }
  }
  throw new Error('Language server port not found');
}

export class LanguageServer {
  constructor({ env = process.env, discoverFn, transport = post } = {}) {
    this.transport = transport;
    this.discoverFn = discoverFn || (() => discover(env, transport));
    this.endpoint = null;
    const address = env.ANTIGRAVITY_LS_ADDRESS, csrf = env.ANTIGRAVITY_CSRF_TOKEN;
    if (address && csrf) {
      const index = address.lastIndexOf(':');
      this.endpoint = { host: address.slice(0, index) || '127.0.0.1', port: Number(address.slice(index + 1)), csrf };
      this.fromHost = true;
    }
  }

  async call(method, body = {}, timeoutMs = 12000) {
    if (!this.endpoint) this.endpoint = await this.discoverFn();
    try {
      return await this.transport(this.endpoint.host, this.endpoint.port, this.endpoint.csrf, method, body, timeoutMs);
    } catch (error) {
      // A language server restart invalidates both the port and the token. The host restarts
      // sidecars when that happens; in dev mode, look again next time.
      if (!this.fromHost && (error.status === 401 || error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET')) this.endpoint = null;
      throw error;
    }
  }
}
