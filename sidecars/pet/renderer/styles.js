HAGEMI.css = `
:host { all: initial; }
.stage { position: fixed; left: 0; top: 0; pointer-events: none; will-change: transform; }
.layer { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
/* Clipped to her outline (rig.js), so clicks anywhere else pass straight through to the app. */
.hit { position: absolute; pointer-events: auto; cursor: grab; touch-action: none; user-select: none; -webkit-user-select: none; clip-path: polygon(0 0, 0 0, 0 0); }
.hit:active { cursor: grabbing; }

.bubble {
  position: fixed; left: 0; top: 0; max-width: 248px; min-width: 40px; padding: 9px 13px 10px;
  background: #fffdfb; color: #2a1b3d; border: 2px solid #a78bfa; border-radius: 15px;
  font: 500 13px/1.5 "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif;
  box-shadow: 0 6px 22px rgba(46, 24, 104, 0.28); pointer-events: auto; cursor: pointer;
  opacity: 0; visibility: hidden; transition: opacity 0.16s ease, visibility 0.16s; word-break: break-word; white-space: pre-wrap;
}
.bubble.show { opacity: 1; visibility: visible; }
.bubble::after {
  content: ''; position: absolute; width: 11px; height: 11px; background: inherit;
  border-right: 2px solid #a78bfa; border-bottom: 2px solid #a78bfa; left: var(--tail-x, 50%); bottom: -7.5px;
  transform: translateX(-50%) rotate(45deg); border-bottom-right-radius: 3px;
}
.bubble[data-side="right"]::after { left: -7.5px; top: 18px; bottom: auto; transform: rotate(135deg); }
.bubble[data-side="left"]::after { left: auto; right: -7.5px; top: 18px; bottom: auto; transform: rotate(-45deg); }
.mark { color: #8b5cf6; font-weight: 700; margin-right: 4px; }
.mark:empty { display: none; }

.hud {
  position: fixed; left: 0; top: 0; min-width: 214px; max-width: min(268px, calc(100vw - 16px)); padding: 9px 11px 10px; display: grid; gap: 5px;
  background: rgba(32, 24, 58, 0.93); color: #efe9ff; border: 1px solid rgba(167, 139, 250, 0.55); border-radius: 11px;
  font: 500 11.5px/1.35 "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif;
  box-shadow: 0 6px 22px rgba(10, 4, 30, 0.42); pointer-events: none; opacity: 0; visibility: hidden; transition: opacity 0.14s ease;
}
.hud.show { opacity: 1; visibility: visible; }
.row { display: flex; align-items: center; gap: 7px; white-space: nowrap; }
.label { color: #c3b6ee; flex: 0 0 auto; }
.value { margin-left: auto; font-variant-numeric: tabular-nums; }
.meter { flex: 1 1 42px; min-width: 42px; height: 5px; border-radius: 3px; background: rgba(255, 255, 255, 0.16); overflow: hidden; }
.fill { display: block; height: 100%; border-radius: 3px; background: #fbbf24; }
.fill[data-tone="warn"] { background: #fb923c; }
.fill[data-tone="bad"] { background: #f43f5e; }
.fill[data-tone="info"] { background: #a78bfa; }
.head {
  margin-top: 3px; padding-top: 7px; border-top: 1px solid rgba(167, 139, 250, 0.24); color: #a99be0;
  font-size: 9.5px; font-weight: 700; letter-spacing: 0.07em; text-transform: uppercase; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.head:first-child { margin-top: 0; padding-top: 0; border-top: 0; }
.rule { height: 1px; margin: 2px 0 1px; background: rgba(167, 139, 250, 0.24); }
.tiles { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; }
.tile { display: flex; flex-direction: column; align-items: center; padding: 4px 2px 3px; border-radius: 7px; background: rgba(255, 255, 255, 0.07); min-width: 0; }
.tile-value { color: #fff; font-size: 13px; font-weight: 700; line-height: 1.25; font-variant-numeric: tabular-nums; }
.tile-label { color: #b9adea; font-size: 9.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }

.menu {
  position: fixed; left: 0; top: 0; min-width: 214px; padding: 6px; background: #fffdfb; color: #2a1b3d;
  border: 1px solid #c4b5fd; border-radius: 14px; box-shadow: 0 10px 30px rgba(46, 24, 104, 0.32);
  font: 500 12.5px/1.3 "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif;
  pointer-events: auto; display: none;
}
.menu.show { display: block; animation: hagemi-pop 0.14s ease-out; }
.item { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 10px; border: 0; background: none; color: inherit; font: inherit; text-align: left; border-radius: 8px; cursor: pointer; }
.item:hover, .item:focus-visible { background: #ede9fe; outline: none; }
.item .icon { width: 18px; flex: 0 0 18px; text-align: center; font-size: 13px; }
.item .check { margin-left: auto; color: #8b5cf6; font-weight: 700; }
.item.lead { font-weight: 700; color: #5b21b6; background: linear-gradient(120deg, #f3edff, #fdf0f7); }
.item.lead:hover { background: linear-gradient(120deg, #e9e0ff, #fbe4f1); }
.divider { height: 1px; margin: 5px 6px; background: #e9e3fb; }
.seg { display: flex; align-items: center; gap: 4px; padding: 3px 6px 3px 10px; }
.seg .icon { width: 18px; flex: 0 0 18px; text-align: center; font-size: 13px; margin-right: 4px; }
.seg button { flex: 1 1 auto; padding: 4px 8px; border: 1px solid #e4dbfb; background: #faf8ff; color: inherit; font: inherit; font-size: 11.5px; border-radius: 999px; cursor: pointer; white-space: nowrap; }
.seg button:hover { background: #ede9fe; }
.seg button[aria-pressed="true"] { background: #8b5cf6; border-color: #8b5cf6; color: #fff; font-weight: 700; }

.panel {
  position: fixed; left: 0; top: 0; width: min(306px, calc(100vw - 44px)); max-height: min(78vh, 480px); padding: 10px 13px 8px; display: none; flex-direction: column;
  background: #fffdfb; color: #2a1b3d; border: 1px solid #c4b5fd; border-radius: 13px; box-shadow: 0 12px 36px rgba(46, 24, 104, 0.34);
  font: 500 12.5px/1.35 "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif; pointer-events: auto;
}
.panel.show { display: flex; }
.panel-body { flex: 1 1 auto; min-height: min(250px, 50vh); overflow: auto; margin-right: -6px; padding: 0 6px 6px 0; scrollbar-width: thin; scrollbar-color: #d9cffb transparent; }
.pane[hidden], .tab[hidden] { display: none; }
.tabs { display: flex; gap: 3px; padding: 3px; margin: 2px 0 6px; background: #f1ebff; border-radius: 12px; flex: 0 0 auto; }
.tab {
  flex: 1 1 0; min-width: 0; position: relative; display: flex; flex-direction: column; align-items: center; gap: 1px; padding: 4px 2px 3px;
  border: 0; border-radius: 9px; background: transparent; color: #6b5b95; font: inherit; font-size: 10.5px; font-weight: 600; cursor: pointer; white-space: nowrap;
  transition: background 0.15s, color 0.15s, transform 0.15s;
}
.tab:hover { background: #e7defd; }
.tab:focus-visible { outline: 2px solid #8b5cf6; outline-offset: 1px; }
.tab-icon { font-size: 14px; line-height: 1.2; }
.tab[aria-selected="true"] { background: #fff; color: #5b32c8; box-shadow: 0 1px 5px rgba(91, 50, 200, 0.2); }
.tab[aria-selected="true"] .tab-icon { transform: translateY(-1px) scale(1.12); }
.tab[data-news="true"]::after { content: ""; position: absolute; top: 3px; right: 20%; width: 7px; height: 7px; border-radius: 50%; background: #ff7a9c; box-shadow: 0 0 0 2px #f1ebff; animation: hagemi-pulse 1.6s ease-in-out infinite; }
.tab[aria-selected="true"][data-news="true"]::after { box-shadow: 0 0 0 2px #fff; }
.panel-head { display: flex; align-items: center; justify-content: space-between; font-size: 13.5px; margin-bottom: 4px; }
.panel-close { border: 0; background: none; color: inherit; font-size: 18px; line-height: 1; padding: 0 4px; cursor: pointer; border-radius: 6px; }
.panel-close:hover { background: #ede9fe; }
.panel-section { margin: 11px 0 5px; font-size: 11px; font-weight: 700; letter-spacing: 0.04em; color: #7c5cd6; }
.field { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 3px 0; }
.field > span { flex: 1 1 auto; }
.field select, .field input[type="number"], .field textarea {
  font: inherit; color: inherit; background: #faf8ff; border: 1px solid #d9cffb; border-radius: 7px; padding: 3px 6px; max-width: 148px;
}
.field input[type="number"] { width: 70px; }
.field input[type="checkbox"] { accent-color: #8b5cf6; width: 15px; height: 15px; }
.field textarea { width: 148px; resize: vertical; }
.model-list { display: flex; flex-direction: column; gap: 4px; margin-bottom: 4px; }
.model-row { display: flex; align-items: center; gap: 4px; padding: 3px 4px 3px 6px; border: 1px solid #e4dafc; border-radius: 9px; background: #faf8ff; cursor: grab; touch-action: none; user-select: none; -webkit-user-select: none; position: relative; }
.model-row:focus-visible { outline: 2px solid #a78bfa; outline-offset: 1px; }
.model-row.dragging { z-index: 1; cursor: grabbing; background: #fff; border-color: #a78bfa; box-shadow: 0 6px 16px rgba(91, 33, 182, 0.22); }
.model-grip { flex: 0 0 auto; color: #a78bfa; font-size: 13px; line-height: 1; }
.model-row.unknown .model-name { color: #b45309; text-decoration: underline dotted; }
.model-rank { flex: 0 0 16px; height: 16px; border-radius: 50%; background: #ede4ff; color: #6d28d9; font-size: 10px; font-weight: 700; line-height: 16px; text-align: center; }
.model-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.model-btn { flex: 0 0 auto; width: 22px; height: 22px; border: 0; border-radius: 6px; background: transparent; color: #6b4fa0; font: inherit; line-height: 1; cursor: pointer; }
.model-btn:hover:not(:disabled) { background: #ede4ff; }
.model-btn:disabled { opacity: 0.3; cursor: default; }
.model-add { font: inherit; color: inherit; background: #faf8ff; border: 1px dashed #c4b5fd; border-radius: 9px; padding: 3px 6px; }
.panel-note { color: #6b5b95; }
.panel-note + .panel-note { margin-top: 5px; }
.panel-link { color: #7c3aed; margin-right: 12px; }
.update-card, .desk-card { margin: 10px 0; padding: 10px; border: 1px solid #dfd3fa; border-radius: 12px; background: linear-gradient(135deg, #f3edff, #fff3f7); }
.desk-card { background: linear-gradient(135deg, #eef4ff, #f6efff 55%, #fff3f7); }
.update-title { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; }
.update-paw { font-size: 17px; }
.update-version { margin-left: auto; font-size: 10px; color: #786493; }
.update-status { margin: 5px 0 8px; }
.update-reason { margin-bottom: 8px; font-size: 11px; }
.update-button { width: 100%; border: 1px solid #bba0ec; border-radius: 16px; padding: 7px 10px; background: #ede0ff; color: #58308e; font: inherit; font-weight: 700; cursor: pointer; }
.update-button:hover:not(:disabled) { background: #e3cefc; }
.update-button:focus-visible { outline: 2px solid #8b5cf6; outline-offset: 2px; }
.update-button:disabled { cursor: default; opacity: .7; }
.update-button.soft { margin-top: 6px; background: transparent; border-color: #d9cffb; color: #6b4fa0; font-weight: 600; }
.update-button.soft:hover:not(:disabled) { background: #f3edff; }
.desk-progress { position: relative; height: 8px; margin: 4px 0 8px; border-radius: 99px; background: #e9e1fb; overflow: hidden; }
.desk-progress > span { position: absolute; inset: 0 auto 0 0; border-radius: 99px; background: repeating-linear-gradient(-45deg, #a78bfa 0 8px, #c4b5fd 8px 16px); background-size: 22px 22px; animation: hagemi-stripes 0.8s linear infinite; transition: width 0.3s ease; }
.desk-cmd { display: flex; align-items: center; gap: 6px; margin-top: 6px; }
.desk-cmd code { flex: 1 1 auto; min-width: 0; padding: 5px 7px; border-radius: 7px; background: #2a1b3d; color: #efe9ff; font: 10.5px/1.4 Consolas, "Cascadia Mono", Menlo, monospace; word-break: break-all; user-select: all; -webkit-user-select: all; }
.desk-cmd button { flex: 0 0 auto; border: 1px solid #d9cffb; background: #fff; color: #5b21b6; font: inherit; font-size: 11px; font-weight: 700; padding: 4px 8px; border-radius: 8px; cursor: pointer; }
.desk-cmd button:hover { background: #f3edff; }
.desk-hint { margin-top: 6px; font-size: 10.5px; color: #8a78b3; }
.desk-hint kbd { font: 600 10px/1 Consolas, Menlo, monospace; padding: 2px 4px; border: 1px solid #d9cffb; border-bottom-width: 2px; border-radius: 4px; background: #fff; }

/* Chat with her. Light and soft like her speech bubble; it stays open while you work elsewhere. */
.chat {
  position: fixed; left: 0; top: 0; width: min(330px, calc(100vw - 16px)); height: min(470px, calc(100vh - 16px)); display: none; flex-direction: column;
  background: linear-gradient(180deg, #f5f0ff 0, #fffdfb 92px); color: #2a1b3d; border: 1px solid #c4b5fd; border-radius: 20px;
  box-shadow: 0 16px 44px rgba(46, 24, 104, 0.32), 0 2px 0 rgba(255, 255, 255, 0.8) inset; overflow: hidden;
  font: 500 12.5px/1.45 "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif; pointer-events: auto;
}
.chat.show { display: flex; animation: hagemi-pop 0.18s ease-out; }
.chat-head { position: relative; display: flex; align-items: center; gap: 9px; padding: 10px 10px 9px 12px; cursor: grab; user-select: none; -webkit-user-select: none; touch-action: none; }
.chat-head:active { cursor: grabbing; }
.chat-head::after { content: '✦'; position: absolute; left: 44px; top: 6px; color: #f472b6; font-size: 9px; animation: hagemi-twinkle 2.6s ease-in-out infinite; }
.chat-avatar { position: relative; flex: 0 0 40px; width: 40px; height: 40px; border-radius: 50%; background: radial-gradient(circle at 50% 35%, #fff, #ede4ff); box-shadow: 0 0 0 2px #c4b5fd, 0 3px 8px rgba(91, 33, 182, 0.2); overflow: hidden; }
.chat-avatar canvas { width: 100%; height: 100%; display: block; }
.chat-dot { position: absolute; left: 41px; top: 39px; width: 9px; height: 9px; border-radius: 50%; background: #34d399; box-shadow: 0 0 0 2px #fff; }
.chat-dot[data-busy="true"] { background: #fbbf24; animation: hagemi-pulse 1s ease-in-out infinite; }
.chat-who { flex: 1 1 auto; min-width: 0; }
.chat-name { font-size: 14px; font-weight: 700; color: #3b1d73; }
.chat-model { position: relative; display: inline-flex; align-items: center; gap: 4px; max-width: 100%; margin-top: 2px; padding: 1px 7px 1px 6px; border-radius: 999px; background: #ede4ff; color: #6d28d9; font-size: 10.5px; font-weight: 600; white-space: nowrap; overflow: hidden; box-sizing: border-box; cursor: pointer; }
.chat-model:hover, .chat-model:focus-within { background: #e0d2ff; box-shadow: 0 0 0 1.5px #c4b5fd; }
.chat-model-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.chat-model-caret { flex: 0 0 auto; font-size: 9px; opacity: 0.75; }
.chat-model-pick { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; font: inherit; font-size: 12px; }
.chat-model.changed { animation: hagemi-flash 0.9s ease-out; }
.chat-btn { flex: 0 0 auto; width: 28px; height: 28px; border: 0; border-radius: 50%; background: transparent; color: #6b4fa0; font: inherit; font-size: 14px; line-height: 1; cursor: pointer; }
.chat-btn:hover:not(:disabled) { background: #ede4ff; }
.chat-btn:disabled { opacity: 0.4; cursor: default; }
.chat-btn.close { font-size: 19px; }
.chat-log { flex: 1 1 auto; overflow-y: auto; padding: 4px 12px 10px; display: flex; flex-direction: column; gap: 8px; user-select: text; -webkit-user-select: text; scrollbar-width: thin; scrollbar-color: #d9cffb transparent; }
.msg { max-width: 84%; padding: 7px 11px 8px; border-radius: 15px; white-space: pre-wrap; word-break: break-word; cursor: text; }
.msg.her { align-self: flex-start; background: #fff; border: 1.5px solid #ddd0fb; border-bottom-left-radius: 5px; box-shadow: 0 2px 6px rgba(91, 33, 182, 0.06); }
.msg.you { align-self: flex-end; background: linear-gradient(135deg, #8b5cf6, #a78bfa); color: #fff; border-bottom-right-radius: 5px; box-shadow: 0 3px 10px rgba(124, 58, 237, 0.25); }
.msg.oops { align-self: flex-start; background: #fff1f4; border: 1.5px dashed #fda4af; color: #9f1239; border-bottom-left-radius: 5px; }
.msg .badge { display: inline-block; margin-top: 4px; padding: 1px 7px; border-radius: 999px; background: rgba(255, 255, 255, 0.24); font-size: 10.5px; font-weight: 600; }
.msg .badge:first-child { margin-top: 0; }
.note { align-self: center; max-width: 92%; padding: 2px 9px; border-radius: 999px; background: #f6f1ff; color: #7c6aa8; font-size: 10.5px; text-align: center; }
.typing { align-self: flex-start; display: flex; align-items: center; gap: 4px; padding: 9px 12px; background: #fff; border: 1.5px solid #ddd0fb; border-radius: 15px; border-bottom-left-radius: 5px; }
.typing span { width: 6px; height: 6px; border-radius: 50%; background: #a78bfa; animation: hagemi-hop 1s ease-in-out infinite; }
.typing span:nth-child(2) { animation-delay: 0.15s; }
.typing span:nth-child(3) { animation-delay: 0.3s; }
.typing em { margin-left: 4px; font-style: normal; font-size: 10.5px; color: #8a78b3; }
.chat-empty { margin: auto 0; display: flex; flex-direction: column; align-items: center; text-align: center; gap: 8px; padding: 4px 6px 0; color: #6b5b95; }
.chat-empty canvas { width: 92px; height: 104px; animation: hagemi-float 3.2s ease-in-out infinite; }
.chips { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; }
.chip { border: 1px solid #ddd0fb; background: #fff; color: #5b21b6; font: inherit; font-size: 11.5px; padding: 4px 10px; border-radius: 999px; cursor: pointer; }
.chip:hover { background: #f3edff; border-color: #c4b5fd; }
.chat-compose { padding: 8px 10px 10px; border-top: 1px solid #efe8fd; background: #fffdfb; }
.chat-tools { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.look { display: inline-flex; align-items: center; gap: 5px; border: 1.5px solid #ddd0fb; background: #faf8ff; color: #6b4fa0; font: inherit; font-size: 11.5px; font-weight: 600; padding: 3px 10px 3px 8px; border-radius: 999px; cursor: pointer; transition: background .15s, color .15s, box-shadow .15s; }
.look:hover:not(:disabled) { background: #f0e9ff; }
.look[aria-pressed="true"] { background: linear-gradient(135deg, #8b5cf6, #c084fc); border-color: #8b5cf6; color: #fff; box-shadow: 0 0 0 3px rgba(167, 139, 250, 0.3); animation: hagemi-glow 1.6s ease-in-out infinite; }
.look:disabled { opacity: 0.5; cursor: not-allowed; }
.chat-hint { margin-left: auto; font-size: 10px; color: #a597c8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.chat-row { display: flex; align-items: flex-end; gap: 7px; }
.chat-row textarea { flex: 1 1 auto; min-height: 20px; max-height: 110px; resize: none; padding: 8px 11px; border: 1.5px solid #ddd0fb; border-radius: 16px; background: #fff; color: inherit; font: inherit; line-height: 1.4; outline: none; transition: border-color .15s, box-shadow .15s; }
.chat-row textarea:focus { border-color: #a78bfa; box-shadow: 0 0 0 3px rgba(167, 139, 250, 0.2); }
.send { flex: 0 0 36px; width: 36px; height: 36px; border: 0; border-radius: 50%; background: linear-gradient(135deg, #8b5cf6, #c084fc); color: #fff; cursor: pointer; display: grid; place-items: center; box-shadow: 0 4px 10px rgba(124, 58, 237, 0.3); transition: transform .12s, opacity .12s; }
.send:hover:not(:disabled) { transform: scale(1.07) rotate(-6deg); }
.send:disabled { opacity: 0.45; cursor: default; box-shadow: none; }
.send svg { width: 19px; height: 19px; fill: currentColor; }
.chat button:focus-visible, .menu button:focus-visible { outline: 2px solid #8b5cf6; outline-offset: 2px; }

@keyframes hagemi-pop { from { opacity: 0; transform-origin: top left; scale: 0.96; } to { opacity: 1; scale: 1; } }
@keyframes hagemi-hop { 0%, 60%, 100% { transform: translateY(0); opacity: 0.55; } 30% { transform: translateY(-4px); opacity: 1; } }
@keyframes hagemi-float { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-6px); } }
@keyframes hagemi-twinkle { 0%, 100% { opacity: 0.25; } 50% { opacity: 1; } }
@keyframes hagemi-pulse { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.3); } }
@keyframes hagemi-glow { 0%, 100% { box-shadow: 0 0 0 3px rgba(167, 139, 250, 0.3); } 50% { box-shadow: 0 0 0 5px rgba(192, 132, 252, 0.25); } }
@keyframes hagemi-flash { from { background: #f9a8d4; color: #fff; } to { background: #ede4ff; color: #6d28d9; } }
@keyframes hagemi-stripes { from { background-position: 0 0; } to { background-position: 22px 0; } }
@media (prefers-reduced-motion: reduce) {
  .chat.show, .menu.show, .chat-empty canvas, .typing span, .look[aria-pressed="true"], .chat-head::after, .desk-progress > span, .chat-dot[data-busy="true"], .tab[data-news="true"]::after, .tab-icon { animation: none; }
}
`;
