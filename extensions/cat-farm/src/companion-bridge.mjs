/**
 * 基米内置「猫猫形象」心情系统桥接层 (src/companion-bridge.mjs)
 *
 * - 直接复用 <DATA_DIR>/state/companion-state.json 的二维情感空间 (Valence × Arousal)
 * - 按 3 小时半衰期自动向基线衰减（深夜自动压低精力），与宿主 companion-state.js 保持一致
 * - 严格缩减农场对系统心情的影响幅度：喂猫薄荷 (+6/+4, 3h 冷却)，采收珍品/传世 (+2/+1, 每日至多 2 次)
 * - 系统心情反哺农场品质沉淀：兴高采烈 +10%、惬意舒心/精神亢奋 +5%、其余 +0%（负向零惩罚）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SYSTEM_MOOD_DEFAULTS = Object.freeze({
  moodHalfLifeHours: 3,
  baselineValence: 12,
  baselineArousal: 48,
});

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function resolveCompanionStateFile(customPath = '') {
  if (customPath) return path.resolve(String(customPath));
  const home = os.homedir();
  // 沙箱内 os.homedir() 为 <DATA_DIR>/state/plugin-sandbox-home
  const sandboxParentState = path.resolve(home, '..', 'companion-state.json');
  if (fs.existsSync(sandboxParentState)) return sandboxParentState;
  const standardState = path.join(home, '.gemini', 'agy-hakimipara', 'state', 'companion-state.json');
  if (fs.existsSync(standardState)) return standardState;
  // 若尚未生成文件，沙箱内优先落到父级 state 目录
  if (path.basename(home).toLowerCase() === 'plugin-sandbox-home') {
    return sandboxParentState;
  }
  return standardState;
}

export function classifySystemMood(valence = 12, arousal = 48) {
  const v = clampNum(valence, -100, 100, 12);
  const a = clampNum(arousal, 0, 100, 48);

  if (a < 30) return { key: 'sleepy', label: '犯困打盹', icon: '😪', color: '#6366f1' };
  if (v >= 42 && a >= 58) return { key: 'ecstatic', label: '兴高采烈', icon: '🤩', color: '#f59e0b' };
  if (v >= 18 && a < 58) return { key: 'cozy', label: '惬意舒心', icon: '😊', color: '#10b981' };
  if (v >= -10 && a >= 68) return { key: 'hyper', label: '精神亢奋', icon: '⚡', color: '#06b6d4' };
  if (v < -18 && a >= 56) return { key: 'annoyed', label: '有点烦躁', icon: '😤', color: '#ef4444' };
  if (v <= -30 && a < 56) return { key: 'down', label: '低落委屈', icon: '🥺', color: '#8b5cf6' };
  if (v < -12 && a < 56) return { key: 'gloomy', label: '小郁闷', icon: '😒', color: '#64748b' };
  return { key: 'calm', label: '平静自然', icon: '😌', color: '#0ea5e9' };
}

function getQualityBonusFromMood(moodKey) {
  if (moodKey === 'ecstatic') return { qualityBonusPct: 10, qualityMult: 1.10 };
  if (moodKey === 'cozy' || moodKey === 'hyper') return { qualityBonusPct: 5, qualityMult: 1.05 };
  return { qualityBonusPct: 0, qualityMult: 1.00 };
}

function computeDecayedValues(raw, nowMs) {
  const d = new Date(nowMs + 8 * 3600_000);
  const clockMin = d.getUTCHours() * 60 + d.getUTCMinutes();
  const isSleepHours = clockMin >= 30 && clockMin < 450; // 00:30 - 07:30
  const scar = clampNum(raw?.scar, 0, 1, 0);
  const targetValence = SYSTEM_MOOD_DEFAULTS.baselineValence - Math.round(scar * 8);
  const targetArousal = isSleepHours ? 24 : SYSTEM_MOOD_DEFAULTS.baselineArousal;

  let valence = clampNum(raw?.valence, -100, 100, targetValence);
  let arousal = clampNum(raw?.arousal, 0, 100, targetArousal);
  const updatedAt = Number(raw?.moodUpdatedAt) || nowMs;
  const elapsedMs = Math.max(0, nowMs - updatedAt);

  if (elapsedMs >= 60_000) {
    const factor = Math.pow(0.5, (elapsedMs / 3_600_000) / SYSTEM_MOOD_DEFAULTS.moodHalfLifeHours);
    valence = targetValence + (valence - targetValence) * factor;
    arousal = targetArousal + (arousal - targetArousal) * factor;
  }

  return {
    valence: Math.round(clampNum(valence, -100, 100, targetValence)),
    arousal: Math.round(clampNum(arousal, 0, 100, targetArousal)),
  };
}

export function readSystemMood({ stateFilePath = '', nowMs = Date.now() } = {}) {
  const fp = resolveCompanionStateFile(stateFilePath);
  let parsed = null;
  let source = 'baseline-fallback';
  try {
    if (fs.existsSync(fp)) {
      parsed = JSON.parse(fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object') source = 'companion-state';
    }
  } catch {
    parsed = null;
  }

  const { valence, arousal } = computeDecayedValues(parsed, nowMs);
  const mood = classifySystemMood(valence, arousal);
  const bonus = getQualityBonusFromMood(mood.key);

  return {
    valence,
    arousal,
    mood,
    qualityBonusPct: bonus.qualityBonusPct,
    qualityMult: bonus.qualityMult,
    lastReason: String(parsed?.lastReason || '').slice(0, 80),
    source,
    filePath: fp,
  };
}

export function nudgeSystemMood({
  dValence = 0,
  dArousal = 0,
  reason = '',
  stateFilePath = '',
  nowMs = Date.now(),
} = {}) {
  const fp = resolveCompanionStateFile(stateFilePath);
  let raw = {};
  try {
    if (fs.existsSync(fp)) {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed;
    }
  } catch {
    raw = {};
  }

  const decayed = computeDecayedValues(raw, nowMs);
  const dv = clampNum(dValence, -10, 10, 0);
  const da = clampNum(dArousal, -10, 10, 0);

  const nextValence = Math.round(clampNum(decayed.valence + dv, -100, 100, SYSTEM_MOOD_DEFAULTS.baselineValence));
  const nextArousal = Math.round(clampNum(decayed.arousal + da, 0, 100, SYSTEM_MOOD_DEFAULTS.baselineArousal));

  const nextObj = {
    valence: nextValence,
    arousal: nextArousal,
    moodUpdatedAt: nowMs,
    social: clampNum(raw.social, 0.05, 1.0, 0.88),
    socialUpdatedAt: Number(raw.socialUpdatedAt) || nowMs,
    scar: clampNum(raw.scar, 0, 1.0, 0),
    scarUpdatedAt: Number(raw.scarUpdatedAt) || nowMs,
    transientUserStates: raw.transientUserStates && typeof raw.transientUserStates === 'object' ? raw.transientUserStates : {},
    lastReason: String(reason || raw.lastReason || '猫猫农场互动').slice(0, 100),
    scheduleDate: String(raw.scheduleDate || ''),
    scheduleSeed: Number(raw.scheduleSeed) || 0,
    slots: Array.isArray(raw.slots) ? raw.slots : [],
    realActivity: raw.realActivity ?? null,
  };

  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(nextObj, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, fp);
  } catch {}

  const mood = classifySystemMood(nextValence, nextArousal);
  const bonus = getQualityBonusFromMood(mood.key);
  return {
    valence: nextValence,
    arousal: nextArousal,
    mood,
    qualityBonusPct: bonus.qualityBonusPct,
    qualityMult: bonus.qualityMult,
    lastReason: nextObj.lastReason,
    source: 'companion-state',
    filePath: fp,
  };
}
