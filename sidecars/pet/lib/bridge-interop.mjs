// Local loopback interop between Hagemi's floating sidecar and AGY Hakimipara's main bridge
// (猫的记忆 three-way recall/record across desktop:pet <-> Owner QQ <-> Owner WeChat, plus
// pet-sidecar.json discovery so the Console can install/launch/control the floating window).
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join } from 'node:path';

export const PET_SIDECAR_MANIFEST = 'pet-sidecar.json';
export const PET_BRIDGE_MANIFEST = 'pet-host.json';

export function writePetSidecarManifest(dirs = [], payload = {}) {
  const text = `${JSON.stringify({ ...payload, updatedAt: Date.now() }, null, 2)}\n`;
  for (const dir of dirs) {
    if (!dir) continue;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, PET_SIDECAR_MANIFEST);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, file);
    } catch { /* Non-fatal if a secondary discovery dir is read-only. */ }
  }
}

export function clearPetSidecarManifest(dirs = [], pid = process.pid) {
  for (const dir of dirs) {
    if (!dir) continue;
    const file = join(dir, PET_SIDECAR_MANIFEST);
    try {
      if (!existsSync(file)) continue;
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (!parsed?.pid || parsed.pid === pid) unlinkSync(file);
    } catch { /* Ignore stale file. */ }
  }
}

export function discoverBridgeEndpoint(bridgeStateDirs = []) {
  for (const stateDir of bridgeStateDirs) {
    if (!stateDir) continue;
    const hostFile = join(stateDir, PET_BRIDGE_MANIFEST);
    if (!existsSync(hostFile)) continue;
    try {
      const host = JSON.parse(readFileSync(hostFile, 'utf8'));
      const port = Number(host?.port) || 0;
      if (!port) continue;
      let token = '';
      if (typeof host?.petUrl === 'string' && host.petUrl.includes('token=')) {
        const qIndex = host.petUrl.indexOf('?');
        if (qIndex >= 0) token = new URLSearchParams(host.petUrl.slice(qIndex + 1)).get('token') || '';
      }
      if (!token) {
        const tokFile = join(stateDir, 'console-token');
        if (existsSync(tokFile)) token = readFileSync(tokFile, 'utf8').trim();
      }
      if (!token) {
        const cfgFile = join(dirname(stateDir), 'config.json');
        if (existsSync(cfgFile)) token = String(JSON.parse(readFileSync(cfgFile, 'utf8'))?.consoleToken || '').trim();
      }
      return { port, token, stateDir };
    } catch { /* Try next candidate. */ }
  }
  return null;
}

function postBridgeJson(endpoint, pathName, bodyObj, timeoutMs = 600) {
  if (!endpoint?.port) return Promise.resolve(null);
  return new Promise((resolve) => {
    const data = JSON.stringify(bodyObj ?? {});
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(data),
    };
    if (endpoint.token) headers['x-console-token'] = endpoint.token;
    const req = request({
      hostname: '127.0.0.1',
      port: endpoint.port,
      method: 'POST',
      path: pathName,
      headers,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try { resolve(raw ? JSON.parse(raw) : null); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(null);
    });
    req.end(data);
  });
}

export async function recallCatMemoryForPet({ bridgeStateDirs = [], query = '', language = 'zhs' } = {}) {
  const endpoint = discoverBridgeEndpoint(bridgeStateDirs);
  if (!endpoint) return [];
  const res = await postBridgeJson(endpoint, '/api/pet/interop/recall', { query, language }, 550);
  if (!res?.ok || !Array.isArray(res.lines) || !res.lines.length) return [];
  return res.lines.filter((line) => typeof line === 'string' && line.trim()).slice(0, 10);
}

export async function recordPetTurnToCatMemory({ bridgeStateDirs = [], userText = '', replyText = '', mood = '', model = '', hadImage = false } = {}) {
  const endpoint = discoverBridgeEndpoint(bridgeStateDirs);
  if (!endpoint) return false;
  const res = await postBridgeJson(endpoint, '/api/pet/interop/record', {
    userText,
    replyText,
    mood,
    model,
    hadImage: Boolean(hadImage),
  }, 900);
  return Boolean(res?.ok);
}
