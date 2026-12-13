// User settings: validated on the way in, so a hand-edited or stale file can never break her.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULTS = Object.freeze({
  masterEnabled: true,
  language: 'auto',
  size: 'm',
  animation: 'balanced',
  followCursor: true,
  autoCheckUpdates: true,
  autoInstallUpdates: false,
  quotaHoverDelayMs: 650,
  hidden: false,
  hiddenUntil: 0,
  muted: false,
  chattiness: 'normal',
  position: null,
  panelPosition: null,
  // Float on the desktop in her own window once its runtime is set up; off keeps her in the pane.
  desktopFloat: true,
  desktopPosition: null,
  desktopDisplay: null,
  quota: Object.freeze({ lowAt: 0.25, criticalAt: 0.1, resetSoonMin: 20 }),
  ai: Object.freeze({
    enabled: true,
    // Tried in order for her comments and her chat: when one fails, the next answers.
    models: Object.freeze(['Gemini 4 Hydrogen (Low)']),
    // Once every listed model has failed, other Gemini models with quota may still answer.
    fallbackToOthers: true,
    minIntervalMin: 2,
    maxPerHour: 30,
    maxPerDay: 300,
    dailyTokenBudget: 200000,
    pauseBelowQuota: 0.1,
    contextLevel: 'minimal',
    onlyWhenFocused: true,
    personaExtra: '',
  }),
});

const oneOf = (value, options, fallback) => (options.includes(value) ? value : fallback);
const number = (value, low, high, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(high, Math.max(low, parsed)) : fallback;
};
const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
export const MAX_MODELS = 8;
// Model names in order, each once; an empty or unreadable list keeps what was there.
const names = (value, fallback) => {
  if (!Array.isArray(value)) return fallback;
  const list = [...new Set(value.filter(name => typeof name === 'string').map(name => name.trim().slice(0, 80)).filter(Boolean))].slice(0, MAX_MODELS);
  return list.length ? list : fallback;
};
// Where she sits, as fractions of the view, and the edge she is docked to if any.
const place = (value, fallback) => (value === null ? null : value && Number.isFinite(value.x) && Number.isFinite(value.y)
  ? { x: number(value.x, 0, 1, 0.8), y: number(value.y, 0, 1, 0.8), ...(value.dock === 'left' || value.dock === 'right' ? { dock: value.dock } : {}) } : fallback);

const SETTINGS_VERSION = 3;
// Version 1 saved every value, defaults included, which would have pinned them forever.
// Values still matching the old defaults were never chosen, so they follow the new ones.
const V1_AI_DEFAULTS = { minIntervalMin: 10, maxPerHour: 4, maxPerDay: 24, dailyTokenBudget: 12000, pauseBelowQuota: 0.15 };
// Models that were once the default and no longer exist: whoever has one follows the new default.
const RETIRED_MODELS = ['Gemini 3.8 Flash (Low)'];
function migrate(saved) {
  const ai = { ...saved.ai };
  // Before the list, there was one model.
  if (typeof ai.model === 'string' && !Array.isArray(ai.models) && !RETIRED_MODELS.includes(ai.model)) ai.models = [ai.model];
  delete ai.model;
  if (Array.isArray(ai.models)) ai.models = ai.models.filter(name => !RETIRED_MODELS.includes(name));
  if (!(saved.version >= 2)) for (const [key, value] of Object.entries(V1_AI_DEFAULTS)) if (ai[key] === value) delete ai[key];
  // Version 2 defaulted contextLevel to 'snippets'; migrate pre-v3 installs to privacy-safe 'minimal'.
  if (!(saved.version >= 3) && ai.contextLevel === 'snippets') delete ai.contextLevel;
  return { ...saved, ai };
}

// Only what differs from the defaults is stored, so improving a default reaches everyone.
function changedFrom(defaults, value) {
  const out = {};
  for (const [key, current] of Object.entries(value)) {
    const fallback = defaults[key];
    if (current && typeof current === 'object' && fallback && typeof fallback === 'object' && !Array.isArray(current)) {
      const nested = changedFrom(fallback, current);
      if (Object.keys(nested).length) out[key] = nested;
    } else if (JSON.stringify(current) !== JSON.stringify(fallback)) out[key] = current;
  }
  return out;
}

export function sanitize(input = {}, base = DEFAULTS) {
  const quota = input.quota || {}, ai = input.ai || {};
  return {
    masterEnabled: bool(input.masterEnabled, base.masterEnabled),
    language: oneOf(input.language, ['auto', 'en', 'zhs'], base.language),
    size: oneOf(input.size, ['xs', 's', 'm', 'l', 'xl'], base.size),
    animation: oneOf(input.animation, ['smooth', 'balanced', 'saver'], base.animation),
    followCursor: bool(input.followCursor, base.followCursor),
    autoCheckUpdates: bool(input.autoCheckUpdates, base.autoCheckUpdates),
    autoInstallUpdates: bool(input.autoInstallUpdates, base.autoInstallUpdates),
    quotaHoverDelayMs: Math.round(number(input.quotaHoverDelayMs, 0, 10000, base.quotaHoverDelayMs)),
    hidden: bool(input.hidden, base.hidden),
    hiddenUntil: number(input.hiddenUntil, 0, 8.64e15, base.hiddenUntil),
    muted: bool(input.muted, base.muted),
    chattiness: oneOf(input.chattiness, ['quiet', 'normal', 'chatty'], base.chattiness),
    position: place(input.position, base.position),
    panelPosition: place(input.panelPosition, base.panelPosition),
    desktopFloat: bool(input.desktopFloat, base.desktopFloat),
    desktopPosition: place(input.desktopPosition, base.desktopPosition),
    desktopDisplay: input.desktopDisplay === null || Number.isSafeInteger(input.desktopDisplay) ? input.desktopDisplay : base.desktopDisplay,
    quota: {
      lowAt: number(quota.lowAt, 0.01, 0.9, base.quota.lowAt),
      criticalAt: number(quota.criticalAt, 0.005, 0.5, base.quota.criticalAt),
      resetSoonMin: number(quota.resetSoonMin, 1, 180, base.quota.resetSoonMin),
    },
    ai: {
      enabled: bool(ai.enabled, base.ai.enabled),
      models: names(ai.models, [...base.ai.models]),
      fallbackToOthers: bool(ai.fallbackToOthers, base.ai.fallbackToOthers),
      minIntervalMin: number(ai.minIntervalMin, 1, 1440, base.ai.minIntervalMin),
      maxPerHour: number(ai.maxPerHour, 0, 60, base.ai.maxPerHour),
      maxPerDay: number(ai.maxPerDay, 0, 500, base.ai.maxPerDay),
      dailyTokenBudget: number(ai.dailyTokenBudget, 0, 500000, base.ai.dailyTokenBudget),
      pauseBelowQuota: number(ai.pauseBelowQuota, 0, 1, base.ai.pauseBelowQuota),
      contextLevel: oneOf(ai.contextLevel, ['minimal', 'titles', 'snippets'], base.ai.contextLevel),
      onlyWhenFocused: bool(ai.onlyWhenFocused, base.ai.onlyWhenFocused),
      personaExtra: typeof ai.personaExtra === 'string' ? ai.personaExtra.slice(0, 600) : base.ai.personaExtra,
    },
  };
}

export class SettingsStore {
  constructor(file) {
    this.file = file;
    let saved = {};
    try { saved = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { /* First run or unreadable: defaults. */ }
    this.value = sanitize(migrate(saved));
  }

  patch(change = {}) {
    const merged = { ...this.value, ...change, quota: { ...this.value.quota, ...change.quota }, ai: { ...this.value.ai, ...change.ai } };
    this.value = sanitize(merged, this.value);
    this.save();
    return this.value;
  }

  save() {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ version: SETTINGS_VERSION, ...changedFrom(DEFAULTS, this.value) }, null, 2));
      renameSync(temporary, this.file);
    } catch { /* Settings are a convenience; failing to save must not stop the pet. */ }
  }
}
