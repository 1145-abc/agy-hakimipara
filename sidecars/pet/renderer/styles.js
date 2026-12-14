HAGEMI.css = `
:host {
  all: initial;
  --lg-surface: rgba(255, 255, 255, 0.84);
  --lg-surface-soft: rgba(248, 250, 252, 0.72);
  --lg-surface-inset: rgba(15, 23, 42, 0.055);
  --lg-text: #0f172a;
  --lg-muted: #64748b;
  --lg-accent: #2563eb;
  --lg-accent-2: #3b82f6;
  --lg-accent-soft: rgba(37, 99, 235, 0.11);
  --lg-divider: rgba(15, 23, 42, 0.08);
  --lg-rim: inset 0 0.75px 0.6px rgba(255, 255, 255, 0.9), inset 0 0 0 0.5px rgba(15, 23, 42, 0.09);
  --lg-shadow: 0 14px 36px -6px rgba(15, 23, 42, 0.24);
  --lg-font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "PingFang SC", system-ui, sans-serif;
  --lg-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, "PingFang SC", monospace;
}
@media (prefers-color-scheme: dark) {
  :host {
    --lg-surface: rgba(15, 23, 42, 0.84);
    --lg-surface-soft: rgba(15, 23, 42, 0.66);
    --lg-surface-inset: rgba(255, 255, 255, 0.07);
    --lg-text: #f1f5f9;
    --lg-muted: #94a3b8;
    --lg-accent: #3b82f6;
    --lg-accent-2: #60a5fa;
    --lg-accent-soft: rgba(59, 130, 246, 0.18);
    --lg-divider: rgba(255, 255, 255, 0.085);
    --lg-rim: inset 0 0.75px 0.6px rgba(255, 255, 255, 0.18), inset 0 0 0 0.5px rgba(255, 255, 255, 0.10);
    --lg-shadow: 0 16px 40px -6px rgba(0, 0, 0, 0.54);
  }
}
:host([data-home="desktop"]), :host([data-home="window"]) {
  --lg-surface: rgba(252, 253, 255, 0.95);
  --lg-surface-soft: rgba(244, 247, 252, 0.92);
}
@media (prefers-color-scheme: dark) {
  :host([data-home="desktop"]), :host([data-home="window"]) {
    --lg-surface: rgba(15, 23, 42, 0.94);
    --lg-surface-soft: rgba(22, 32, 56, 0.90);
  }
}
:host([data-home="desktop"]) :is(.bubble, .hud, .menu, .panel, .chat, .balance-panel) {
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
}
:host([data-home="window"]) :is(.bubble, .hud, .menu, .panel, .chat, .balance-panel) {
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
}
:is(.bubble:not(.show), .hud:not(.show), .menu:not(.show), .panel:not(.show), .chat:not(.show), .balance-panel:not(.show)) {
  box-shadow: none !important;
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
}
:host([data-dragging="1"]) :is(.bubble:not(.show), .hud:not(.show)) {
  transition: none !important;
  opacity: 0 !important;
  visibility: hidden !important;
}
.stage { position: fixed; left: 0; top: 0; pointer-events: none; }
.layer { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
/* Clipped to her outline (rig.js), so clicks anywhere else pass straight through to the app. */
.hit { position: absolute; pointer-events: auto; cursor: grab; touch-action: none; user-select: none; -webkit-user-select: none; clip-path: polygon(0 0, 0 0, 0 0); }
.hit:active { cursor: grabbing; }

.bubble {
  position: fixed; left: 0; top: 0; box-sizing: border-box; max-width: min(calc(252px * var(--bubble-scale, 1)), calc(100vw - 16px)); min-width: 40px;
  padding: calc(9px * var(--bubble-scale, 1)) calc(13px * var(--bubble-scale, 1)) calc(10px * var(--bubble-scale, 1));
  background: var(--lg-surface); color: var(--lg-text); border: 0; border-radius: calc(17px * var(--bubble-scale, 1));
  backdrop-filter: blur(22px) saturate(175%); -webkit-backdrop-filter: blur(22px) saturate(175%);
  font: 500 calc(13px * var(--bubble-scale, 1))/1.5 var(--lg-font);
  box-shadow: var(--lg-rim), var(--lg-shadow); pointer-events: auto; cursor: pointer;
  opacity: 0; visibility: hidden; transition: opacity 0.16s ease, visibility 0.16s; word-break: break-word; white-space: pre-wrap;
}
.bubble.show { opacity: 1; visibility: visible; }
.bubble::after {
  content: ''; position: absolute; width: 10px; height: 10px; background: var(--lg-surface);
  left: var(--tail-x, 50%); bottom: -5px;
  transform: translateX(-50%) rotate(45deg); border-bottom-right-radius: 2.5px;
}
.bubble[data-side="right"]::after { left: -5px; top: 18px; bottom: auto; transform: rotate(135deg); }
.bubble[data-side="left"]::after { left: auto; right: -5px; top: 18px; bottom: auto; transform: rotate(-45deg); }
.mark { color: var(--lg-accent); font-weight: 700; margin-right: 4px; }
.mark:empty { display: none; }
.bubble-reply {
  display: none; position: absolute; right: 5px; top: 4px; border: 0; box-shadow: inset 0 0 0 0.5px var(--lg-divider);
  background: var(--lg-surface-soft); color: var(--lg-accent); font: inherit; font-size: 11px; line-height: 1; padding: 2px 5px; border-radius: 999px; cursor: pointer; opacity: 0.94;
}
.bubble[data-ai="true"]:hover .bubble-reply, .bubble[data-ai="true"]:focus-within .bubble-reply { display: inline-flex; align-items: center; }
.bubble-reply:hover { background: var(--lg-accent-soft); }

.hud {
  position: fixed; left: 0; top: 0; min-width: 214px; max-width: min(268px, calc(100vw - 16px)); padding: 10px 12px; display: grid; gap: 5px;
  background: rgba(12, 18, 34, 0.86); color: #f1f5f9; border: 0; border-radius: 15px;
  backdrop-filter: blur(22px) saturate(175%); -webkit-backdrop-filter: blur(22px) saturate(175%);
  font: 500 11.5px/1.35 var(--lg-font);
  box-shadow: inset 0 0.75px 0.6px rgba(255, 255, 255, 0.18), inset 0 0 0 0.5px rgba(255, 255, 255, 0.09), 0 12px 30px rgba(2, 6, 23, 0.48);
  pointer-events: none; opacity: 0; visibility: hidden; transition: opacity 0.14s ease;
}
.hud.show { opacity: 1; visibility: visible; }
.row { display: flex; align-items: center; gap: 7px; white-space: nowrap; }
.label { color: #94a3b8; flex: 0 0 auto; }
.value { margin-left: auto; font-variant-numeric: tabular-nums; }
.meter { flex: 1 1 42px; min-width: 42px; height: 5px; border-radius: 99px; background: rgba(255, 255, 255, 0.14); overflow: hidden; }
.fill { display: block; height: 100%; border-radius: 99px; background: #3b82f6; }
.fill[data-tone="warn"] { background: #f59e0b; }
.fill[data-tone="bad"] { background: #ef4444; }
.fill[data-tone="info"] { background: #60a5fa; }
.head {
  margin-top: 3px; padding-top: 7px; border-top: 0.5px solid rgba(255, 255, 255, 0.12); color: #94a3b8;
  font-size: 11px; font-weight: 700; letter-spacing: 0.07em; text-transform: uppercase; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.head:first-child { margin-top: 0; padding-top: 0; border-top: 0; }
.rule { height: 0.5px; margin: 2px 0 1px; background: rgba(255, 255, 255, 0.12); }
.tiles { display: grid; grid-template-columns: repeat(3, 1fr); gap: 5px; }
.tile { display: flex; flex-direction: column; align-items: center; padding: 5px 2px 4px; border-radius: 9px; background: rgba(255, 255, 255, 0.06); min-width: 0; }
.tile-value { color: #fff; font-size: 13px; font-weight: 700; line-height: 1.25; font-variant-numeric: tabular-nums; }
.tile-label { color: #94a3b8; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }

.menu {
  position: fixed; left: 0; top: 0; min-width: 216px; padding: 6px; background: var(--lg-surface); color: var(--lg-text);
  border: 0; border-radius: 16px;
  backdrop-filter: blur(24px) saturate(180%); -webkit-backdrop-filter: blur(24px) saturate(180%);
  box-shadow: var(--lg-rim), var(--lg-shadow);
  font: 500 12.5px/1.3 var(--lg-font);
  pointer-events: auto; display: none;
}
.menu.show { display: block; animation: hagemi-pop 0.14s cubic-bezier(.22,1,.36,1); }
.item { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6.5px 10px; border: 0; background: none; color: inherit; font: inherit; text-align: left; border-radius: 10px; cursor: pointer; }
.item:hover, .item:focus-visible { background: var(--lg-accent-soft); outline: none; }
.item .icon { width: 18px; flex: 0 0 18px; text-align: center; font-size: 13px; }
.item .check { margin-left: auto; color: var(--lg-accent); font-weight: 700; }
.item.lead { font-weight: 650; color: var(--lg-accent); background: var(--lg-accent-soft); }
.item.lead:hover { background: rgba(37, 99, 235, 0.18); }
.divider { height: 0.5px; margin: 5px 6px; background: var(--lg-divider); }
.seg { display: flex; align-items: center; gap: 4px; padding: 3px 6px 3px 10px; }
.seg .icon { width: 18px; flex: 0 0 18px; text-align: center; font-size: 13px; margin-right: 4px; }
.seg button { flex: 1 1 auto; padding: 4px 8px; border: 0; background: var(--lg-surface-inset); color: inherit; font: inherit; font-size: 11.5px; border-radius: 999px; cursor: pointer; white-space: nowrap; }
.seg button:hover { background: var(--lg-accent-soft); }
.seg button[aria-pressed="true"] { background: linear-gradient(135deg, var(--lg-accent), var(--lg-accent-2)); color: #fff; font-weight: 650; box-shadow: inset 0 0.5px 0.5px rgba(255, 255, 255, 0.4); }

.panel {
  position: fixed; left: 0; top: 0; width: min(312px, calc(100vw - 44px)); max-height: min(78vh, 484px); padding: 11px 14px 10px; display: none; flex-direction: column;
  background: var(--lg-surface); color: var(--lg-text); border: 0; border-radius: 18px;
  backdrop-filter: blur(24px) saturate(180%); -webkit-backdrop-filter: blur(24px) saturate(180%);
  box-shadow: var(--lg-rim), var(--lg-shadow);
  font: 500 12.5px/1.38 var(--lg-font); pointer-events: auto;
}
.panel.show { display: flex; }
.panel-body { flex: 1 1 auto; min-height: min(250px, 50vh); overflow: auto; margin-right: -6px; padding: 0 6px 6px 0; scrollbar-width: thin; scrollbar-color: rgba(148, 163, 184, 0.35) transparent; }
.pane[hidden], .tab[hidden] { display: none; }
.tabs { display: flex; gap: 3px; padding: 3px; margin: 2px 0 8px; background: var(--lg-surface-inset); border-radius: 12px; flex: 0 0 auto; }
.tab {
  flex: 1 1 0; min-width: 0; position: relative; display: flex; flex-direction: column; align-items: center; gap: 1px; padding: 4px 2px 3px;
  border: 0; border-radius: 9px; background: transparent; color: var(--lg-muted); font: inherit; font-size: 11px; font-weight: 600; cursor: pointer; white-space: nowrap;
  transition: background 0.15s, color 0.15s, transform 0.15s;
}
.tab:hover { background: var(--lg-accent-soft); }
.tab:focus-visible { outline: 2px solid var(--lg-accent); outline-offset: 1px; }
.tab-icon { font-size: 13.5px; line-height: 1.2; }
.tab[aria-selected="true"] { background: var(--lg-surface); color: var(--lg-accent); box-shadow: var(--lg-rim), 0 2px 6px rgba(15, 23, 42, 0.10); }
.tab[aria-selected="true"] .tab-icon { transform: translateY(-1px) scale(1.08); }
.tab[data-news="true"]::after { content: ""; position: absolute; top: 3px; right: 20%; width: 7px; height: 7px; border-radius: 50%; background: #3b82f6; box-shadow: 0 0 0 2px var(--lg-surface); animation: hagemi-pulse 1.6s ease-in-out infinite; }
.panel-head { display: flex; align-items: center; justify-content: space-between; font-size: 13.5px; font-weight: 650; margin-bottom: 4px; }
.panel-close { border: 0; background: none; color: inherit; font-size: 18px; line-height: 1; padding: 0 5px; cursor: pointer; border-radius: 7px; opacity: 0.72; }
.panel-close:hover { background: var(--lg-surface-inset); opacity: 1; }
.panel-section { margin: 11px 0 5px; font-size: 11px; font-weight: 650; letter-spacing: 0.03em; color: var(--lg-muted); }
.field { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 4px 0; border-bottom: 0.5px solid var(--lg-divider); }
.field:last-child { border-bottom: 0; }
.field > span { flex: 1 1 auto; }
.field select, .field input[type="number"], .field input[type="text"], .field input[type="password"], .field textarea {
  font: inherit; color: inherit; background: var(--lg-surface-inset); border: 0; box-shadow: inset 0 0 0 0.5px var(--lg-divider); border-radius: 8px; padding: 4px 7px; max-width: 150px;
}
.field input[type="text"], .field input[type="password"] { width: 150px; box-sizing: border-box; }
.field input[type="number"] { width: 70px; font-variant-numeric: tabular-nums; }
.field input[type="checkbox"] { accent-color: var(--lg-accent); width: 15px; height: 15px; }
.field textarea { width: 150px; resize: vertical; }
.model-list { display: flex; flex-direction: column; gap: 4px; margin-bottom: 4px; }
.model-row { display: flex; align-items: center; gap: 4px; padding: 4px 5px 4px 7px; border: 0; box-shadow: inset 0 0 0 0.5px var(--lg-divider); border-radius: 10px; background: var(--lg-surface-soft); cursor: grab; touch-action: none; user-select: none; -webkit-user-select: none; position: relative; }
.model-row:focus-visible { outline: 2px solid var(--lg-accent); outline-offset: 1px; }
.model-row.dragging { z-index: 1; cursor: grabbing; background: var(--lg-surface); box-shadow: var(--lg-rim), 0 6px 16px rgba(15, 23, 42, 0.18); }
.model-grip { flex: 0 0 auto; color: var(--lg-muted); font-size: 13px; line-height: 1; }
.model-row.unknown .model-name { color: #d97706; }
.model-rank { flex: 0 0 16px; height: 16px; border-radius: 50%; background: var(--lg-accent-soft); color: var(--lg-accent); font-size: 11px; font-weight: 700; line-height: 16px; text-align: center; }
.model-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.model-btn { flex: 0 0 auto; width: 22px; height: 22px; border: 0; border-radius: 6px; background: transparent; color: var(--lg-muted); font: inherit; line-height: 1; cursor: pointer; }
.model-btn:hover:not(:disabled) { background: var(--lg-accent-soft); color: var(--lg-accent); }
.model-btn:disabled { opacity: 0.3; cursor: default; }
.model-add { font: inherit; color: inherit; background: var(--lg-surface-inset); border: 1px solid var(--lg-divider); border-radius: 9px; padding: 4px 7px; }
.slider-block { margin: 6px 0 10px; }
.slider-head { display: flex; align-items: center; gap: 10px; margin-bottom: 7px; }
.slider-label { flex: 1 1 auto; font-size: 12.5px; color: var(--lg-text); }
.slider-val { font-size: 12px; font-variant-numeric: tabular-nums; color: var(--lg-muted); }
.slider-default { border: 0; background: none; padding: 2px 5px; font: inherit; font-size: 12px; color: var(--lg-muted); cursor: pointer; border-radius: 6px; }
.slider-default:hover { background: var(--lg-accent-soft); color: var(--lg-accent); }
.slider-default:focus-visible { outline: 2px solid var(--lg-accent); outline-offset: 1px; }
.slider-track {
  -webkit-appearance: none; appearance: none; width: 100%; height: 6px; border-radius: 999px; outline: none; cursor: pointer;
  background: linear-gradient(to right, var(--lg-accent) 0%, var(--lg-accent) var(--pct, 50%), var(--lg-divider) var(--pct, 50%), var(--lg-divider) 100%);
}
.slider-track:focus-visible { outline: 2px solid var(--lg-accent); outline-offset: 2px; }
.slider-track::-webkit-slider-thumb {
  -webkit-appearance: none; appearance: none; width: 15px; height: 15px; border-radius: 50%; background: var(--lg-accent); border: 1.5px solid #fff;
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.28); cursor: pointer; transition: transform 0.12s ease;
}
.slider-track::-webkit-slider-thumb:hover { transform: scale(1.12); background: var(--lg-accent-2); }
.size-reset { border: 0; box-shadow: inset 0 0 0 0.5px var(--lg-divider); border-radius: 7px; padding: 2px 8px; background: var(--lg-surface-soft); color: var(--lg-text); font: inherit; font-size: 11px; cursor: pointer; }
.size-reset:hover { background: var(--lg-accent-soft); color: var(--lg-accent); }
.menu-sliders { padding: 4px 8px 2px; }
.menu-sliders .slider-block { margin: 4px 0 8px; }
.menu-sliders .slider-head { margin-bottom: 6px; }
.balance-panel {
  position: fixed; left: 0; top: 0; width: min(286px, calc(100vw - 42px)); max-height: min(72vh, 480px); overflow: auto; padding: 11px 14px 12px; display: none;
  background: var(--lg-surface); color: var(--lg-text); border: 0; border-radius: 18px;
  backdrop-filter: blur(24px) saturate(180%); -webkit-backdrop-filter: blur(24px) saturate(180%);
  box-shadow: var(--lg-rim), var(--lg-shadow); font: 500 12.5px/1.36 var(--lg-font); pointer-events: auto;
}
.balance-panel.show { display: block; animation: hagemiPopoverSpringIn 0.21s cubic-bezier(0.22, 1.09, 0.36, 1) backwards; }
.balance-list { display: grid; gap: 6px; margin: 8px 0 10px; }
.balance-group { margin-top: 4px; font-size: 11px; font-weight: 700; color: var(--lg-muted); }
.balance-row { display: flex; align-items: center; gap: 7px; font-size: 12px; }
.balance-row .label { color: var(--lg-muted); }
.balance-row .meter { background: var(--lg-surface-inset); }
.balance-row .fill { background: var(--lg-accent); }
.balance-row .fill[data-tone="warn"] { background: #f59e0b; }
.balance-row .fill[data-tone="bad"] { background: #ef4444; }
.balance-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 6px; }
.balance-meta { font-size: 11px; color: var(--lg-muted); }
.panel-note { color: var(--lg-muted); font-size: 11.5px; }
.panel-note + .panel-note { margin-top: 5px; }
.panel-link { color: var(--lg-accent); margin-right: 12px; }
.update-card, .desk-card { margin: 10px 0; padding: 11px; border: 0; box-shadow: var(--lg-rim); border-radius: 14px; background: var(--lg-surface-inset); }
.update-title { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; }
.update-paw { font-size: 16px; }
.update-version { margin-left: auto; font-size: 11px; color: var(--lg-muted); font-variant-numeric: tabular-nums; }
.update-status { margin: 5px 0 8px; }
.update-reason { margin-bottom: 8px; font-size: 11px; }
.update-button { width: 100%; border: 0; border-radius: 999px; padding: 7px 12px; background: linear-gradient(135deg, var(--lg-accent), var(--lg-accent-2)); color: #fff; font: inherit; font-weight: 650; cursor: pointer; box-shadow: inset 0 0.75px 0.5px rgba(255, 255, 255, 0.42); }
.update-button:hover:not(:disabled) { filter: brightness(1.05); }
.update-button:focus-visible { outline: 2px solid var(--lg-accent); outline-offset: 2px; }
.update-button:disabled { cursor: default; opacity: .65; }
.update-button.soft { margin-top: 6px; background: var(--lg-surface-inset); color: var(--lg-text); font-weight: 600; box-shadow: inset 0 0 0 0.5px var(--lg-divider); }
.update-button.soft:hover:not(:disabled) { background: var(--lg-accent-soft); }
.desk-progress { position: relative; height: 7px; margin: 4px 0 8px; border-radius: 99px; background: var(--lg-surface-inset); overflow: hidden; }
.desk-progress > span { position: absolute; inset: 0 auto 0 0; border-radius: 99px; background: linear-gradient(90deg, var(--lg-accent), var(--lg-accent-2)); transition: width 0.3s ease; }
.desk-cmd { display: flex; align-items: center; gap: 6px; margin-top: 6px; }
.desk-cmd code { flex: 1 1 auto; min-width: 0; padding: 5px 8px; border-radius: 8px; background: rgba(15, 23, 42, 0.88); color: #e2e8f0; font: 11px/1.45 var(--lg-mono); word-break: break-all; user-select: all; -webkit-user-select: all; }
.desk-cmd button { flex: 0 0 auto; border: 0; box-shadow: inset 0 0 0 0.5px var(--lg-divider); background: var(--lg-surface); color: var(--lg-accent); font: inherit; font-size: 11px; font-weight: 650; padding: 4px 9px; border-radius: 8px; cursor: pointer; }
.desk-cmd button:hover { background: var(--lg-accent-soft); }
.desk-hint { margin-top: 6px; font-size: 11px; color: var(--lg-muted); }
.desk-hint kbd { font: 600 11px/1.15 var(--lg-mono); padding: 2px 5px; border: 0.5px solid var(--lg-divider); border-radius: 5px; background: var(--lg-surface-soft); }

/* Chat with her: Apple Liquid Glass floating companion window */
.chat {
  position: fixed; left: 0; top: 0; width: min(334px, calc(100vw - 16px)); height: min(474px, calc(100vh - 16px)); display: none; flex-direction: column;
  background: var(--lg-surface); color: var(--lg-text); border: 0; border-radius: 22px;
  backdrop-filter: blur(26px) saturate(180%); -webkit-backdrop-filter: blur(26px) saturate(180%);
  box-shadow: var(--lg-rim), var(--lg-shadow); overflow: hidden;
  font: 500 12.5px/1.46 var(--lg-font); pointer-events: auto;
}
.chat.show { display: flex; animation: hagemi-pop 0.18s cubic-bezier(.22,1,.36,1); }
.chat-head { position: relative; display: flex; align-items: center; gap: 9px; padding: 11px 11px 9px 13px; border-bottom: 0.5px solid var(--lg-divider); cursor: grab; user-select: none; -webkit-user-select: none; touch-action: none; }
.chat-head:active { cursor: grabbing; }
.chat-avatar { position: relative; flex: 0 0 38px; width: 38px; height: 38px; border-radius: 50%; background: var(--lg-surface-inset); box-shadow: var(--lg-rim); overflow: hidden; }
.chat-avatar canvas { width: 100%; height: 100%; display: block; }
.chat-dot { position: absolute; left: 40px; top: 38px; width: 8.5px; height: 8.5px; border-radius: 50%; background: #10b981; box-shadow: 0 0 0 2px var(--lg-surface); }
.chat-dot[data-busy="true"] { background: #f59e0b; animation: hagemi-pulse 1s ease-in-out infinite; }
.chat-who { flex: 1 1 auto; min-width: 0; }
.chat-name { font-size: 13.5px; font-weight: 650; color: var(--lg-text); }
.chat-model { position: relative; display: inline-flex; align-items: center; gap: 4px; max-width: 100%; margin-top: 2px; padding: 1.5px 8px 1.5px 7px; border-radius: 999px; background: var(--lg-accent-soft); color: var(--lg-accent); font-size: 11px; font-weight: 600; white-space: nowrap; overflow: hidden; box-sizing: border-box; cursor: pointer; }
.chat-model:hover, .chat-model:focus-within { background: rgba(37, 99, 235, 0.18); }
.chat-model-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.chat-model-caret { flex: 0 0 auto; font-size: 11px; opacity: 0.75; }
.chat-model-pick { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; font: inherit; font-size: 12px; }
.chat-model.changed { animation: hagemi-flash 0.9s ease-out; }
.chat-btn { flex: 0 0 auto; width: 28px; height: 28px; border: 0; border-radius: 50%; background: transparent; color: var(--lg-muted); font: inherit; font-size: 14px; line-height: 1; cursor: pointer; }
.chat-btn:hover:not(:disabled) { background: var(--lg-surface-inset); color: var(--lg-text); }
.chat-btn:disabled { opacity: 0.4; cursor: default; }
.chat-btn.close { font-size: 19px; }
.chat-tabs { display: flex; gap: 3px; margin: 6px 10px 4px; padding: 3px; background: var(--lg-surface-inset); border-radius: 11px; flex: 0 0 auto; }
.chat-tab {
  position: relative; flex: 1 1 0; min-width: 0; border: 0; border-radius: 8px; padding: 4px 8px; background: transparent;
  color: var(--lg-muted); font: inherit; font-size: 11.5px; font-weight: 600; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  transition: background 0.15s, color 0.15s;
}
.chat-tab:hover { background: var(--lg-accent-soft); }
.chat-tab[aria-selected="true"] { background: var(--lg-surface); color: var(--lg-accent); box-shadow: var(--lg-rim), 0 1px 4px rgba(15, 23, 42, 0.12); }
.chat-tab[data-news="true"]::after { content: ""; position: absolute; top: 4px; right: 8px; width: 6px; height: 6px; border-radius: 50%; background: var(--lg-accent-2); animation: hagemi-pulse 1.6s ease-in-out infinite; }
.chat-log[hidden], .remarks-log[hidden], .chat-compose[hidden] { display: none; }
.chat-log, .remarks-log { flex: 1 1 auto; overflow-y: auto; padding: 8px 12px 10px; display: flex; flex-direction: column; gap: 8px; user-select: text; -webkit-user-select: text; scrollbar-width: thin; scrollbar-color: rgba(148, 163, 184, 0.35) transparent; }
.msg { max-width: 84%; padding: 7.5px 11.5px 8px; border-radius: 16px; white-space: pre-wrap; word-break: break-word; cursor: text; }
.msg.her { align-self: flex-start; background: var(--lg-surface-soft); border: 0; box-shadow: inset 0 0 0 0.5px var(--lg-divider); border-bottom-left-radius: 5px; }
.msg.her.from-remark { background: var(--lg-accent-soft); box-shadow: inset 0 0 0 0.5px rgba(59, 130, 246, 0.25); }
.msg-tag { font-size: 11px; font-weight: 700; color: var(--lg-accent); margin-bottom: 3px; }
.msg-ctx, .remark-ctx { margin-top: 6px; font-size: 11px; color: var(--lg-muted); }
.msg-ctx summary, .remark-ctx summary { cursor: pointer; color: var(--lg-accent); font-weight: 600; user-select: none; -webkit-user-select: none; }
.remark-ctx-body { margin-top: 4px; padding: 6px 8px; border-radius: 8px; background: var(--lg-surface-inset); box-shadow: inset 0 0 0 0.5px var(--lg-divider); display: flex; flex-direction: column; gap: 3px; white-space: pre-wrap; word-break: break-word; }
.remark-sit { font-weight: 650; color: var(--lg-text); }
.remark-fact { color: var(--lg-muted); font-size: 11px; line-height: 1.4; }
.remark-card { padding: 9px 11px; border-radius: 14px; background: var(--lg-surface-soft); box-shadow: inset 0 0 0 0.5px var(--lg-divider); display: flex; flex-direction: column; gap: 4px; }
.remark-meta { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--lg-muted); }
.remark-model { margin-left: auto; max-width: 65%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 1px 6px; border-radius: 999px; background: var(--lg-accent-soft); color: var(--lg-accent); font-size: 11px; font-weight: 600; }
.remark-text { color: var(--lg-text); font-size: 12.5px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; cursor: text; }
.remark-foot { display: flex; justify-content: flex-end; margin-top: 3px; }
.remark-reply { border: 0; box-shadow: inset 0 0 0 0.5px var(--lg-divider); background: var(--lg-surface); color: var(--lg-accent); font: inherit; font-size: 11px; font-weight: 600; padding: 3px 10px; border-radius: 999px; cursor: pointer; }
.remark-reply:hover:not(:disabled) { background: var(--lg-accent-soft); }
.remark-reply:disabled { opacity: 0.45; cursor: default; }
.msg.you { align-self: flex-end; background: linear-gradient(135deg, var(--lg-accent), var(--lg-accent-2)); color: #fff; border-bottom-right-radius: 5px; box-shadow: inset 0 0.75px 0.5px rgba(255, 255, 255, 0.4), 0 4px 12px rgba(37, 99, 235, 0.24); }
.msg.oops { align-self: flex-start; background: rgba(244, 63, 94, 0.10); border: 1px solid rgba(244, 63, 94, 0.28); color: #e11d48; border-bottom-left-radius: 5px; }
.msg .badge { display: inline-block; margin-top: 4px; padding: 1px 7px; border-radius: 999px; background: rgba(255, 255, 255, 0.22); font-size: 11px; font-weight: 600; }
.msg .badge:first-child { margin-top: 0; }
.note { align-self: center; max-width: 92%; padding: 2.5px 10px; border-radius: 999px; background: var(--lg-surface-inset); color: var(--lg-muted); font-size: 11px; text-align: center; }
.typing { align-self: flex-start; display: flex; align-items: center; gap: 4px; padding: 9px 12px; background: var(--lg-surface-soft); border: 0; box-shadow: inset 0 0 0 0.5px var(--lg-divider); border-radius: 15px; border-bottom-left-radius: 5px; }
.typing span { width: 6px; height: 6px; border-radius: 50%; background: var(--lg-accent-2); animation: hagemi-hop 1s ease-in-out infinite; }
.typing span:nth-child(2) { animation-delay: 0.15s; }
.typing span:nth-child(3) { animation-delay: 0.3s; }
.typing em { margin-left: 4px; font-style: normal; font-size: 11px; color: var(--lg-muted); }
.chat-empty { margin: auto 0; display: flex; flex-direction: column; align-items: center; text-align: center; gap: 8px; padding: 4px 6px 0; color: var(--lg-muted); }
.chat-empty canvas { width: 92px; height: 104px; animation: hagemi-float 3.2s ease-in-out infinite; }
.chips { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; }
.chip { border: 0; box-shadow: inset 0 0 0 0.5px var(--lg-divider); background: var(--lg-surface-soft); color: var(--lg-text); font: inherit; font-size: 11.5px; padding: 4px 10px; border-radius: 999px; cursor: pointer; }
.chip:hover { background: var(--lg-accent-soft); color: var(--lg-accent); }
.chat-compose { padding: 8px 10px 10px; border-top: 0.5px solid var(--lg-divider); background: transparent; }
.chat-tools { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.look { display: inline-flex; align-items: center; gap: 5px; border: 0; box-shadow: inset 0 0 0 0.5px var(--lg-divider); background: var(--lg-surface-soft); color: var(--lg-text); font: inherit; font-size: 11.5px; font-weight: 600; padding: 3.5px 10px 3.5px 8px; border-radius: 999px; cursor: pointer; transition: background .15s, color .15s, box-shadow .15s; }
.look:hover:not(:disabled) { background: var(--lg-accent-soft); color: var(--lg-accent); }
.look[aria-pressed="true"] { background: linear-gradient(135deg, var(--lg-accent), var(--lg-accent-2)); color: #fff; box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.26); animation: hagemi-glow 1.6s ease-in-out infinite; }
.look:disabled { opacity: 0.5; cursor: not-allowed; }
.chat-hint { margin-left: auto; font-size: 11px; color: var(--lg-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.chat-row { display: flex; align-items: flex-end; gap: 7px; }
.chat-row textarea { flex: 1 1 auto; min-height: 20px; max-height: 110px; resize: none; padding: 8px 11px; border: 0; box-shadow: inset 0 0 0 0.5px var(--lg-divider); border-radius: 16px; background: var(--lg-surface-soft); color: inherit; font: inherit; line-height: 1.4; outline: none; transition: box-shadow .15s, background .15s; }
.chat-row textarea:focus { background: var(--lg-surface); box-shadow: inset 0 0 0 1px var(--lg-accent), 0 0 0 3px rgba(59, 130, 246, 0.18); }
.send { flex: 0 0 36px; width: 36px; height: 36px; border: 0; border-radius: 50%; background: linear-gradient(135deg, var(--lg-accent), var(--lg-accent-2)); color: #fff; cursor: pointer; display: grid; place-items: center; box-shadow: inset 0 0.75px 0.5px rgba(255, 255, 255, 0.42), 0 4px 12px rgba(37, 99, 235, 0.28); transition: transform .12s, opacity .12s; }
.send:hover:not(:disabled) { transform: scale(1.06); }
.send:disabled { opacity: 0.45; cursor: default; box-shadow: none; }
.send svg { width: 18px; height: 18px; fill: currentColor; }
.chat button:focus-visible, .menu button:focus-visible { outline: 2px solid var(--lg-accent); outline-offset: 2px; }

@keyframes hagemi-pop { from { opacity: 0; transform-origin: top left; scale: 0.96; } to { opacity: 1; scale: 1; } }
@keyframes hagemi-hop { 0%, 60%, 100% { transform: translateY(0); opacity: 0.55; } 30% { transform: translateY(-4px); opacity: 1; } }
@keyframes hagemi-float { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-6px); } }
@keyframes hagemi-twinkle { 0%, 100% { opacity: 0.25; } 50% { opacity: 1; } }
@keyframes hagemi-pulse { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.25); } }
@keyframes hagemi-glow { 0%, 100% { box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.28); } 50% { box-shadow: 0 0 0 5px rgba(96, 165, 250, 0.22); } }
@keyframes hagemi-flash { from { background: #3b82f6; color: #fff; } to { background: var(--lg-accent-soft); color: var(--lg-accent); } }
@keyframes hagemi-stripes { from { background-position: 0 0; } to { background-position: 22px 0; } }
@media (prefers-reduced-motion: reduce) {
  .chat.show, .menu.show, .chat-empty canvas, .typing span, .look[aria-pressed="true"], .desk-progress > span, .chat-dot[data-busy="true"], .tab[data-news="true"]::after, .tab-icon { animation: none; }
}

/* v3.5.0-beta.61 — 悬浮桌宠独立 scale 弹簧（零覆盖内联 translate3d 定位）与零透明瓦片残影 */
@media (prefers-reduced-motion: no-preference) {
  @keyframes hagemiPopoverSpringIn {
    0% {
      opacity: 0;
      scale: 0.94;
    }
    100% {
      opacity: 1;
      scale: 1;
    }
  }
  @keyframes hagemiMsgSlideIn {
    0% {
      opacity: 0;
      transform: translate3d(0, 4px, 0);
    }
    100% {
      opacity: 1;
      transform: translate3d(0, 0, 0);
    }
  }
  .bubble {
    transform-origin: var(--tail-x, 50%) calc(100% + 5px);
    scale: 0.91;
    transition:
      opacity 0.14s ease,
      scale 0.14s cubic-bezier(0.32, 0, 0.67, 0),
      visibility 0s linear 0.14s;
  }
  .bubble.show {
    scale: 1;
    transition:
      opacity 0.18s cubic-bezier(0.22, 1, 0.36, 1),
      scale 0.24s cubic-bezier(0.22, 1.12, 0.36, 1),
      visibility 0s;
  }
  .hud {
    transform-origin: 50% 100%;
    scale: 0.95;
    transition:
      opacity 0.135s ease,
      scale 0.135s cubic-bezier(0.32, 0, 0.67, 0),
      visibility 0s linear 0.135s;
  }
  .hud.show {
    scale: 1;
    transition:
      opacity 0.17s cubic-bezier(0.22, 1, 0.36, 1),
      scale 0.21s cubic-bezier(0.22, 1.09, 0.36, 1),
      visibility 0s;
  }
  .menu.show,
  .panel.show,
  .chat.show {
    animation: hagemiPopoverSpringIn 0.21s cubic-bezier(0.22, 1.09, 0.36, 1) backwards;
  }
  .msg {
    animation: hagemiMsgSlideIn 0.165s cubic-bezier(0.22, 1, 0.36, 1) both;
  }
  .item,
  .seg button,
  .chip,
  .look,
  .send,
  .update-button {
    transition:
      transform 0.21s cubic-bezier(0.22, 1.08, 0.36, 1),
      background-color 0.15s ease,
      color 0.15s ease,
      box-shadow 0.15s ease;
  }
  .item:active,
  .seg button:active,
  .chip:active,
  .look:active:not(:disabled),
  .send:active:not(:disabled),
  .update-button:active:not(:disabled) {
    transform: scale(0.95);
    transition-duration: 0.095s;
  }
}
`;
