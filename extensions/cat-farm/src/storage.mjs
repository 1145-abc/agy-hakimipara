/**
 * 单主人农场原子双备份存储 (src/storage.mjs)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInitialFarmState, normalizeFarmState } from './engine/state.mjs';

export function resolveFarmDataDir(customDir = '') {
  if (customDir) return path.resolve(String(customDir));
  return path.join(os.homedir(), 'cat-farm');
}

export function createFarmStorage({ dataDir = '' } = {}) {
  const rootDir = resolveFarmDataDir(dataDir);
  const savePath = path.join(rootDir, 'owner.json');
  const backupPath = path.join(rootDir, 'owner.bak.json');
  const photosDir = path.join(rootDir, 'photos');

  function readJsonIfValid(filePath) {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  }

  function loadOwnerFarm({ farmNameFallback = '哈基米的向阳小菜园', nowMs = Date.now() } = {}) {
    fs.mkdirSync(rootDir, { recursive: true });
    let loadedFrom = 'fresh';
    let parsed = null;

    try {
      parsed = readJsonIfValid(savePath);
      if (parsed) loadedFrom = 'primary';
    } catch {
      parsed = null;
    }

    if (!parsed) {
      try {
        parsed = readJsonIfValid(backupPath);
        if (parsed) loadedFrom = 'backup';
      } catch {
        parsed = null;
      }
    }

    const state = parsed
      ? normalizeFarmState(parsed, { farmNameFallback, nowMs })
      : createInitialFarmState({ farmName: farmNameFallback, nowMs });

    return { state, loadedFrom, savePath, backupPath, photosDir, rootDir };
  }

  function saveOwnerFarm(state) {
    fs.mkdirSync(rootDir, { recursive: true });
    const serialized = `${JSON.stringify(state, null, 2)}\n`;
    const tmp = `${savePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;

    if (fs.existsSync(savePath)) {
      try {
        const prevRaw = fs.readFileSync(savePath, 'utf8');
        if (prevRaw.trim().startsWith('{')) {
          const bakTmp = `${backupPath}.${process.pid}.tmp`;
          fs.writeFileSync(bakTmp, prevRaw, { encoding: 'utf8', mode: 0o600 });
          fs.renameSync(bakTmp, backupPath);
        }
      } catch {}
    }

    try {
      fs.writeFileSync(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, savePath);
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
    }
    return savePath;
  }

  return {
    rootDir,
    savePath,
    backupPath,
    photosDir,
    loadOwnerFarm,
    saveOwnerFarm,
  };
}
