/**
 * 猫猫农场自包含可互动 Web UI HTML 外壳 (src/web/ui-html.mjs)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SCRIPT = fs.readFileSync(path.join(__dirname, 'ui-client.js'), 'utf8').replace(/<\/script>/gi, '<\\/script>');

export function renderInteractiveFarmHtml({
  token = '',
  embedded = false,
  bridgeMode = 'http',
  standaloneUrl = '',
} = {}) {
  const safeTokenJson = JSON.stringify(String(token || ''));
  const bootConfigJson = JSON.stringify({
    token: String(token || ''),
    bridgeMode: bridgeMode === 'postMessage' ? 'postMessage' : 'http',
    standaloneUrl: String(standaloneUrl || ''),
  });
  const bodyInitialClass = embedded ? 'embedded' : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>🐾 猫猫农场 · 户外花园控制台</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    background: #0b1120;
    color: #f8fafc;
    font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans SC", system-ui, sans-serif;
    padding: 12px;
  }
  body.embedded { padding: 6px; }
  .app { max-width: 1440px; margin: 0 auto; }
  .iso-stage-card { position: relative; width: 100%; height: calc(100vh - 24px); min-height: 740px; border-radius: 22px; overflow: hidden; border: 1.5px solid rgba(255,255,255,0.2); box-shadow: 0 20px 44px rgba(0,0,0,0.42); background: linear-gradient(180deg, #bae6fd 0%, #dcfce7 55%, #fef3c7 100%); user-select: none; }
  body.night .iso-stage-card { background: linear-gradient(180deg, #0b1120 0%, #1e1b4b 55%, #064e3b 100%); }
  body.embedded .iso-stage-card { height: calc(100vh - 12px); min-height: 700px; }
  .cf-zen-bg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; pointer-events: none; z-index: 0; }
  .cf-zen-bg-scrim { position: absolute; inset: 0; background: linear-gradient(180deg, rgba(15,23,42,0.24) 0%, rgba(15,23,42,0.05) 30%, rgba(15,23,42,0.22) 100%); pointer-events: none; z-index: 1; }
  @keyframes cfBob { 0%,100% { transform: translateY(0px); } 50% { transform: translateY(-4px); } }
  @keyframes cfSway { 0%,100% { transform: translateX(-50%) rotate(-1.5deg); } 50% { transform: translateX(-50%) rotate(1.5deg); } }
  .cf-harvest-pop { animation: cfBob 1.7s ease-in-out infinite; }
  .cf-sway { transform-origin: bottom center; animation: cfSway 3.4s ease-in-out infinite; }
  .cf-hud-glass { background: rgba(15, 23, 42, 0.74); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); border: 1px solid rgba(255,255,255,0.18); border-radius: 14px; color: #f8fafc; box-shadow: 0 8px 24px rgba(0,0,0,0.28); }
  .cf-hud-topbar { position: absolute; top: 10px; left: 12px; right: 12px; padding: 6px 12px; display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; z-index: 6; }
  .cf-hud-topbar-left { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; min-width: 0; }
  .cf-hud-topbar-right { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; justify-content: flex-end; margin-left: auto; }
  .notice-slot { position: absolute; top: 56px; left: 50%; transform: translateX(-50%); height: 30px; max-width: calc(100% - 40px); padding: 0 14px; border-radius: 999px; display: flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 600; z-index: 12; backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); box-shadow: 0 6px 18px rgba(0,0,0,0.34); white-space: nowrap; overflow: hidden; transition: opacity .25s ease, visibility .25s ease; }
  .notice-slot.is-hidden { opacity: 0; visibility: hidden; pointer-events: none; }
  .notice-slot.is-ok { background: rgba(6, 78, 59, 0.92); border: 1px solid rgba(52, 211, 153, 0.65); color: #ecfdf5; }
  .notice-slot.is-err { background: rgba(127, 29, 29, 0.92); border: 1px solid rgba(248, 113, 113, 0.65); color: #fef2f2; }
  .notice-slot-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 560px; }
  .cf-zen-main { position: absolute; top: 60px; left: 12px; right: 12px; bottom: 12px; display: flex; gap: 12px; align-items: stretch; z-index: 4; }
  .cf-zen-stage { flex: 0 0 auto; width: clamp(460px, 54%, 590px); min-width: 0; display: flex; flex-direction: column; padding: 10px; border-radius: 18px; background: rgba(15, 23, 42, 0.28); backdrop-filter: blur(4px); -webkit-backdrop-filter: blur(4px); border: 1.5px solid rgba(255,255,255,0.24); box-shadow: inset 0 1px 0 rgba(255,255,255,0.16); }
  .cf-zen-grid { flex: 1; min-height: 0; display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); grid-template-rows: repeat(4, minmax(0, 1fr)); gap: 8px; }
  .cf-zen-cell { position: relative; border-radius: 12px; cursor: pointer; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; padding: 4px; overflow: hidden; transition: filter .14s ease, border-color .14s ease, box-shadow .14s ease; }
  .cf-zen-cell:hover { filter: brightness(1.09); box-shadow: 0 4px 12px rgba(251, 191, 36, 0.34); }
  .cf-zen-cell.is-sel { box-shadow: 0 0 0 2.5px #38bdf8, 0 6px 14px rgba(56, 189, 248, 0.45); }
  .cf-zen-cell.is-target { box-shadow: 0 0 0 2.5px #22c55e; }
  .cf-zen-cell.is-unlocked { background-size: cover; background-position: center; border: 1.5px solid rgba(180, 83, 9, 0.8); border-bottom: 4px solid #78350f; }
  .cf-zen-cell.is-locked { background: #334155; border: 1px solid rgba(226,232,240,0.28); justify-content: center; gap: 4px; }
  .cf-zen-cell.is-unlockable { background: #14532d; border: 1.5px dashed #fbbf24; justify-content: center; gap: 4px; }
  .cf-cell-grass-bg { position: absolute; inset: 0; background-size: cover; background-position: center; pointer-events: none; z-index: 0; }
  .cf-cell-grass-bg.is-gray { filter: grayscale(0.95) brightness(0.62) contrast(0.92); }
  .cf-cell-lock-pill { position: relative; z-index: 2; font-size: calc(var(--cf-crop-font, 13px) * 0.88); font-weight: 800; padding: 2px 7px; border-radius: 999px; }
  .cf-cell-top { position: absolute; top: 3px; left: 4px; right: 4px; display: flex; justify-content: space-between; align-items: center; gap: 2px; pointer-events: none; z-index: 3; }
  .cf-cell-coord { font-size: calc(var(--cf-crop-font, 13px) * 0.78); font-weight: 800; padding: 1px 4px; border-radius: 5px; background: rgba(15, 23, 42, 0.72); color: #f8fafc; line-height: 1.25; }
  .cf-cell-star { font-size: calc(var(--cf-crop-font, 13px) * 0.74); font-weight: 800; padding: 1px 3px; border-radius: 5px; background: rgba(255, 255, 255, 0.92); line-height: 1.25; }
  .cf-cell-badge { position: absolute; top: 21px; left: 50%; transform: translateX(-50%); font-size: calc(var(--cf-crop-font, 13px) * 0.8); font-weight: 800; padding: 1px 6px; border-radius: 999px; white-space: nowrap; z-index: 4; pointer-events: none; box-shadow: 0 2px 6px rgba(0,0,0,0.28); }
  .cf-cell-badge.ready { background: #fef08a; color: #c2410c; border: 1px solid #ea580c; }
  .cf-cell-badge.dry { background: #e0f2fe; color: #0369a1; border: 1px solid #0284c7; }
  .cf-cell-badge.wilted { background: #fee2e2; color: #b91c1c; border: 1px solid #ef4444; }
  .cf-cell-extras { position: absolute; bottom: 22px; left: 4px; right: 4px; display: flex; justify-content: space-between; pointer-events: none; z-index: 3; }
  .cf-cell-mini { width: 15px; height: 15px; border-radius: 999px; font-size: 8.5px; font-weight: 800; display: inline-flex; align-items: center; justify-content: center; color: #fff; border: 1px solid #fff; }
  .cf-cell-mini.irr { background: #0ea5e9; }
  .cf-cell-mini.leaf { background: #b45309; }
  .cf-cell-stage { position: relative; flex: 1; width: 100%; min-height: 0; display: flex; align-items: flex-end; justify-content: center; padding-bottom: 1px; pointer-events: none; z-index: 2; }
  .cf-cell-pot { width: 42px; height: 34px; object-fit: contain; z-index: 1; filter: drop-shadow(0 2px 3px rgba(0,0,0,0.35)); }
  .cf-cell-crop { position: absolute; bottom: 18px; left: 50%; transform: translateX(-50%); object-fit: contain; z-index: 2; filter: drop-shadow(0 2px 4px rgba(0,0,0,0.32)); }
  .cf-cell-crop.is-wilted { opacity: 0.62; filter: saturate(0.42); }
  .cf-cell-name { width: calc(100% - 4px); text-align: center; font-size: var(--cf-crop-font, 13px); font-weight: 800; padding: 2px 5px; border-radius: 6px; background: rgba(255,255,255,0.92); color: #0f172a; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; z-index: 3; }
  .cf-font-ctrl { display: inline-flex; align-items: center; gap: 3px; padding: 2px 6px; border-radius: 999px; background: rgba(255,255,255,0.12); font-size: 11px; font-weight: 700; }
  .cf-font-ctrl button { padding: 1px 6px; font-size: 11px; border-radius: 6px; line-height: 1.3; }
  .cf-zen-right-dock { flex: 1; min-width: 310px; min-height: 0; display: flex; flex-direction: column; gap: 8px; }
  .cf-dock-card { position: relative; z-index: 2; padding: 9px 11px; display: flex; flex-direction: column; gap: 7px; }
  .cf-dock-card.cf-dock-top { z-index: 12; overflow: visible; }
  .cf-tile-embedded { z-index: 1; flex: 1; min-height: 0; overflow: hidden; }
  .cf-kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
  .cf-kpi-box { border: 1px solid rgba(255,255,255,0.14); border-radius: 10px; padding: 5px 7px; background: rgba(255,255,255,0.06); display: flex; flex-direction: column; gap: 1px; cursor: default; }
  .cf-kpi-box.is-btn { cursor: pointer; transition: border-color .14s ease, background .14s ease; }
  .cf-kpi-box.is-btn:hover { border-color: rgba(251,191,36,0.72); background: rgba(255,255,255,0.11); }
  .cf-kpi-lbl { font-size: 10px; color: rgba(203,213,225,0.88); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .cf-kpi-val { font-size: 13px; font-weight: 800; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .cf-flat-grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 5px; }
  .cf-flat-btn { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px; padding: 6px 4px; border-radius: 10px; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.16); color: #f8fafc; cursor: pointer; font-size: 11px; font-weight: 700; transition: border-color .14s ease, background .14s ease; min-width: 0; }
  .cf-flat-btn:hover { border-color: rgba(251,191,36,0.8); background: rgba(255,255,255,0.12); transform: none; }
  .cf-flat-btn.is-open { border-color: #fbbf24; background: rgba(245,158,11,0.22); }
  .cf-flat-btn img { width: 24px; height: 24px; object-fit: contain; pointer-events: none; }
  .cf-flat-btn span.cf-flat-ico { font-size: 20px; line-height: 24px; }
  .cf-flat-lbl { font-size: 10.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
  .cf-tip-wrap { position: relative; display: inline-flex; align-items: center; }
  .cf-tip-bubble { position: absolute; right: 0; top: calc(100% + 6px); width: 256px; padding: 8px 10px; border-radius: 10px; background: rgba(15, 23, 42, 0.96); border: 1px solid rgba(52, 211, 153, 0.52); color: #e2e8f0; font-size: 11px; line-height: 1.48; box-shadow: 0 12px 28px rgba(0,0,0,0.45); opacity: 0; visibility: hidden; pointer-events: none; transition: opacity .15s ease; z-index: 30; white-space: normal; }
  .cf-tip-wrap:hover .cf-tip-bubble, .cf-tip-wrap:focus-within .cf-tip-bubble { opacity: 1; visibility: visible; }
  .row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .between { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
  .meta { font-size: 12px; color: #cbd5e1; }
  .pill { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; background: rgba(255,255,255,0.14); color: #f8fafc; }
  .pill.gold { background: rgba(245, 158, 11, 0.28); color: #fde68a; }
  .pill.green { background: rgba(34, 197, 94, 0.28); color: #bbf7d0; }
  .pill.blue { background: rgba(56, 189, 248, 0.28); color: #bae6fd; }
  .pill.warn { background: rgba(239, 68, 68, 0.24); color: #fecaca; }
  .progress-wrap { width: 76px; height: 6px; border-radius: 999px; background: rgba(255,255,255,0.22); overflow: hidden; display: inline-block; vertical-align: middle; }
  .progress-fill { height: 100%; background: linear-gradient(90deg, #34d399, #fbbf24); transition: width .25s ease; }
  button { font-family: inherit; font-size: 12px; border: 1px solid rgba(255,255,255,0.22); background: rgba(30, 41, 59, 0.85); color: #f8fafc; padding: 5px 10px; border-radius: 10px; font-weight: 700; cursor: pointer; transition: transform .12s ease, background .12s ease; }
  button:hover:not(:disabled) { transform: translateY(-1px); background: rgba(51, 65, 85, 0.95); }
  button:disabled { opacity: 0.48; cursor: not-allowed; }
  button.primary { background: linear-gradient(135deg, #f59e0b, #ea580c); border: none; color: #fff; }
  button.green { background: linear-gradient(135deg, #22c55e, #16a34a); border: none; color: #fff; }
  button.blue { background: linear-gradient(135deg, #0ea5e9, #0284c7); border: none; color: #fff; }
  button.danger { background: rgba(153, 27, 27, 0.8); border-color: rgba(248, 113, 113, 0.45); color: #fecaca; }
  button.small { padding: 4px 9px; font-size: 12px; border-radius: 9px; }
  .cf-modal-backdrop { position: absolute; inset: 0; background: rgba(2, 6, 23, 0.48); backdrop-filter: blur(4px); z-index: 16; display: flex; align-items: stretch; justify-content: center; padding: 62px 22px 18px 22px; }
  .cf-modal-sheet { width: 100%; max-width: 820px; height: 100%; max-height: 100%; display: flex; flex-direction: column; padding: 14px 16px; gap: 10px; overflow: hidden; }
  .cf-drawer-scroll { overflow-y: auto; flex: 1; min-height: 0; display: flex; flex-direction: column; justify-content: flex-start; align-items: stretch; gap: 8px; padding-right: 4px; }
  .cf-patrol-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; align-items: end; }
  .cf-field { display: flex; flex-direction: column; gap: 5px; font-size: 11.5px; color: #cbd5e1; min-width: 0; }
  .cf-field .inline-input { width: 100%; height: 34px; box-sizing: border-box; }
  .cf-patrol-actions-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding-top: 2px; }
  .cf-check-group { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
  .cf-check-item { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: #cbd5e1; cursor: pointer; margin: 0; line-height: 1.2; }
  .cf-check-item input[type="checkbox"] { margin: 0; flex-shrink: 0; }
  .subbox { border: 1px solid rgba(148,163,184,0.22); border-radius: 12px; padding: 9px 11px; background: rgba(255,255,255,0.05); display: flex; flex-direction: column; gap: 7px; }
  .catalog-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(146px, 1fr)); gap: 7px; }
  .item-card { border: 1px solid rgba(148,163,184,0.22); border-radius: 10px; padding: 7px 8px; background: rgba(255,255,255,0.05); display: flex; flex-direction: column; gap: 4px; justify-content: space-between; }
  .item-card.locked-item { opacity: 0.52; }
  .cf-subtabs { display: flex; gap: 6px; padding: 4px; border-radius: 11px; background: rgba(15,23,42,0.52); border: 1px solid rgba(255,255,255,0.14); }
  .cf-subtab-btn { flex: 1; padding: 6px 12px; border-radius: 8px; border: none; background: transparent; color: #cbd5e1; font-size: 12.5px; font-weight: 800; cursor: pointer; }
  .cf-subtab-btn.is-active { background: linear-gradient(135deg, #f59e0b, #ea580c); color: #fff; }
  .poster-preview { max-width: 420px; width: 100%; border-radius: 14px; border: 1px solid rgba(148,163,184,0.3); }
  .inline-input { font-family: inherit; font-size: 12.5px; padding: 4px 8px; border-radius: 8px; border: 1px solid rgba(148,163,184,0.5); background: rgba(15, 23, 42, 0.78); color: #f8fafc; outline: none; }
  .toast { display: none; }
  @media (max-width: 960px) {
    .iso-stage-card { height: auto; min-height: 760px; }
    .cf-zen-main { position: relative; top: auto; left: auto; right: auto; bottom: auto; margin: 68px 10px 12px 10px; flex-direction: column; }
    .cf-zen-stage { width: 100%; min-height: 400px; }
    .cf-zen-right-dock { width: 100%; min-width: 0; }
  }
</style>
</head>
<body class="${bodyInitialClass}">
<div class="app">
  <div class="iso-stage-card" id="farmStage">
    <div style="padding:24px" class="meta">🐾 正在唤醒猫猫户外花园控制台…</div>
  </div>
</div>
<div class="toast" id="toast"></div>
<script>window.__CAT_FARM_TOKEN__ = ${safeTokenJson}; window.__CAT_FARM_BOOT__ = ${bootConfigJson};</script>
<script>${CLIENT_SCRIPT}</script>
</body>
</html>`;
}
