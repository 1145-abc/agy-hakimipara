// Local loopback interop between Hagemi's floating sidecar and AGY Hakimipara's main bridge
// (猫的记忆 three-way recall/record across desktop:pet <-> Owner QQ <-> Owner WeChat, active
// role-card persona inheritance, bridge client-ls trajectory filtering, plus pet-sidecar.json
// discovery so the Console can install/launch/control the floating window).
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { cleanRoleCardForDesktopPet } from './persona.mjs';

export const PET_SIDECAR_MANIFEST = 'pet-sidecar.json';
export const PET_BRIDGE_MANIFEST = 'pet-host.json';
export const BRIDGE_CLIENT_LS_REGISTRY = 'client-ls-registry.json';

const registryCache = new Map();
const localPersonaCache = new Map();

function stripBom(raw) {
  return typeof raw === 'string' && raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
}

export function readBridgeConversationIds(bridgeStateDirs = []) {
  const ids = new Set();
  for (const stateDir of bridgeStateDirs) {
    if (!stateDir) continue;
    const regFile = join(stateDir, BRIDGE_CLIENT_LS_REGISTRY);
    try {
      if (!existsSync(regFile)) continue;
      const st = statSync(regFile);
      const cached = registryCache.get(regFile);
      let list;
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        list = cached.list;
      } else {
        const parsed = JSON.parse(stripBom(readFileSync(regFile, 'utf8')));
        list = Array.isArray(parsed?.conversationIds)
          ? parsed.conversationIds.map(v => String(v || '').trim()).filter(Boolean)
          : [];
        registryCache.set(regFile, { mtimeMs: st.mtimeMs, size: st.size, list });
      }
      for (const id of list) ids.add(id);
    } catch { /* Non-fatal if registry is mid-rotation or absent. */ }
  }
  return ids;
}

function sanitizeRoleFileStem(rawName) {
  const trimmed = String(rawName || '').trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) return '';
  return basename(trimmed).replace(/\.md$/i, '').trim();
}

export function readLocalBridgePersona(bridgeStateDirs = []) {
  for (const stateDir of bridgeStateDirs) {
    if (!stateDir) continue;
    try {
      const dataRoot = dirname(stateDir);
      const unifiedRoleFile = join(stateDir, 'role.json');
      const roleStateFile = join(stateDir, 'current-role.json');
      const sessionRolesFile = join(stateDir, 'session-roles.json');
      let roleName = '';
      let stateSig = '';
      if (existsSync(unifiedRoleFile)) {
        try {
          const urStat = statSync(unifiedRoleFile);
          stateSig += `ur:${urStat.mtimeMs}:${urStat.size}|`;
          const ur = JSON.parse(stripBom(readFileSync(unifiedRoleFile, 'utf8')));
          const ovPet = ur?.overrides?.['desktop:pet'];
          if (typeof ovPet === 'string' && ovPet.trim()) roleName = ovPet.trim();
          else if (typeof ur?.role === 'string' && ur.role.trim()) roleName = ur.role.trim();
        } catch {}
      }
      if (existsSync(sessionRolesFile)) {
        try {
          const srStat = statSync(sessionRolesFile);
          stateSig += `sr:${srStat.mtimeMs}:${srStat.size}|`;
          const sr = JSON.parse(stripBom(readFileSync(sessionRolesFile, 'utf8')));
          if (typeof sr?.['desktop:pet'] === 'string' && sr['desktop:pet'].trim()) {
            roleName = sr['desktop:pet'].trim();
          }
        } catch {}
      }
      if (!roleName && existsSync(roleStateFile)) {
        const rsStat = statSync(roleStateFile);
        stateSig += `rs:${rsStat.mtimeMs}:${rsStat.size}|`;
        const rs = JSON.parse(stripBom(readFileSync(roleStateFile, 'utf8')));
        if (typeof rs?.role === 'string' && rs.role.trim()) {
          roleName = rs.role.trim();
        }
      }
      const safeStem = sanitizeRoleFileStem(roleName);
      if (!safeStem) continue;
      const rolesDir = resolve(dataRoot, 'roles');
      const roleFile = resolve(rolesDir, `${safeStem}.md`);
      if (!roleFile.startsWith(rolesDir + sep) || !existsSync(roleFile)) continue;
      const roleStat = statSync(roleFile);
      const cfgFile = join(dataRoot, 'config.json');
      let cfgSig = '';
      if (existsSync(cfgFile)) {
        try {
          const cs = statSync(cfgFile);
          cfgSig = `${cs.mtimeMs}:${cs.size}`;
        } catch {}
      }
      const cacheKey = `${stateSig}rf:${roleStat.mtimeMs}:${roleStat.size}|cf:${cfgSig}`;
      const cached = localPersonaCache.get(stateDir);
      if (cached && cached.key === cacheKey) return cached.persona;

      const rawMd = stripBom(readFileSync(roleFile, 'utf8'));
      const roleCard = cleanRoleCardForDesktopPet(rawMd, 1400, { charName: safeStem, userName: '主人' });
      if (!roleCard) continue;

      let petName = '';
      if (cfgSig) {
        try {
          const cfg = JSON.parse(stripBom(readFileSync(cfgFile, 'utf8')));
          petName = String(cfg?.desktopPet?.petName || '').trim();
        } catch {}
      }
      const displayName = (petName && petName !== '哈基米') ? petName : safeStem;
      const persona = {
        roleName: safeStem,
        displayName,
        ownerName: '主人',
        roleCard,
      };
      localPersonaCache.set(stateDir, { key: cacheKey, persona });
      return persona;
    } catch { /* Try next candidate stateDir. */ }
  }
  return null;
}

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
      const host = JSON.parse(stripBom(readFileSync(hostFile, 'utf8')));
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
        if (existsSync(cfgFile)) token = String(JSON.parse(stripBom(readFileSync(cfgFile, 'utf8')))?.consoleToken || '').trim();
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

function normalizeBridgePersona(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const roleCard = cleanRoleCardForDesktopPet(String(raw.roleCard || ''), 1400);
  if (!roleCard) return null;
  const roleName = String(raw.roleName || '').trim();
  const displayName = String(raw.displayName || roleName || '').trim();
  const ownerName = String(raw.ownerName || '主人').trim() || '主人';
  return { roleName, displayName, ownerName, roleCard };
}

export async function recallPetBridgeContext({ bridgeStateDirs = [], query = '', language = 'zhs' } = {}) {
  const fallbackPersona = readLocalBridgePersona(bridgeStateDirs);
  const endpoint = discoverBridgeEndpoint(bridgeStateDirs);
  if (!endpoint) return { lines: [], persona: fallbackPersona };
  const res = await postBridgeJson(endpoint, '/api/pet/interop/recall', { query, language }, 650);
  if (!res?.ok) return { lines: [], persona: fallbackPersona };
  const lines = Array.isArray(res.lines)
    ? res.lines.filter((line) => typeof line === 'string' && line.trim()).slice(0, 14)
    : [];
  const persona = normalizeBridgePersona(res.persona) || fallbackPersona;
  return { lines, persona };
}

export async function recallCatMemoryForPet({ bridgeStateDirs = [], query = '', language = 'zhs' } = {}) {
  const ctx = await recallPetBridgeContext({ bridgeStateDirs, query, language });
  return ctx.lines;
}

export async function recordPetTurnToCatMemory({ bridgeStateDirs = [], userText = '', replyText = '', mood = '', model = '', hadImage = false, memories = [] } = {}) {
  const endpoint = discoverBridgeEndpoint(bridgeStateDirs);
  if (!endpoint) return false;
  const res = await postBridgeJson(endpoint, '/api/pet/interop/record', {
    userText,
    replyText,
    mood,
    model,
    hadImage: Boolean(hadImage),
    ...(Array.isArray(memories) && memories.length > 0 ? { memories: memories.slice(0, 3) } : {}),
  }, 900);
  return Boolean(res?.ok);
}

export function readBridgePetMasterEnabled(bridgeStateDirs = []) {
  for (const stateDir of bridgeStateDirs) {
    if (!stateDir) continue;
    try {
      const hostFile = join(stateDir, PET_BRIDGE_MANIFEST);
      if (existsSync(hostFile)) {
        const hostMeta = JSON.parse(stripBom(readFileSync(hostFile, 'utf8')));
        if (typeof hostMeta?.enabled === 'boolean') return hostMeta.enabled;
      }
    } catch {}
    try {
      const cfgFile = join(dirname(stateDir), 'config.json');
      if (existsSync(cfgFile)) {
        const cfg = JSON.parse(stripBom(readFileSync(cfgFile, 'utf8')));
        if (typeof cfg?.desktopPet?.enabled === 'boolean') return cfg.desktopPet.enabled;
      }
    } catch {}
  }
  return null;
}
